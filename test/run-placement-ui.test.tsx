import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import type { DeviceCapabilities, RunOptions } from '../src/core/device-capabilities.ts'
import type { StaffMemberView, StaffView, WorkforceDevice } from '../src/core/workspace-staff.ts'
import type { V2WorkspaceView } from '../src/core/workspace-v2.ts'
import { executorChoices, isRunOptions, placementBaseline, placementExpected, placementPatch, reconcileRun, RunPlacementForm,
  runOptionsPath, type RunDraft, type RunPlacementState } from '../src/client/run-placement.tsx'
import { isDeviceList } from '../src/client/workforce-devices.ts'
import { executionPatch, placementRunLabel, runLabel, StaffBoard, StaffForm } from '../src/client/workspace-staff.tsx'
import { isStaffView, staffPath } from '../src/client/workspace-staff-response.ts'
import * as api from '../src/client/workspace-v2-api.ts'

const space = {id:'customer',name:'客户访谈',owner:'本人',goal:'准备访谈',createdAt:'2026-11-20'}
const view:V2WorkspaceView = {scope:'b',workspace:space,delegations:[],orders:[],sessions:[],decisions:[]}
const efforts = [{id:'low',name:'low'},{id:'high',name:'high'}]
const mac: DeviceCapabilities = {at:Date.parse('2026-12-15T08:00:00Z'),executors:[
  {id:'dsh',models:[{id:'local/qwen',name:'Qwen',efforts:[]}]},
  {id:'codex',models:[{id:'gpt-6',name:'GPT-6',efforts,defaultEffort:'low'},{id:'gpt-6-mini',name:'gpt-6-mini',efforts:[{id:'low',name:'low'}]}]},
]}
const nodeA: WorkforceDevice = {deviceId:'mac',name:'mac',online:true,orders:true,files:true,coding:true,capabilities:mac}
const nodeB: WorkforceDevice = {deviceId:'desk',name:'书房电脑',online:false,orders:true,coding:true,
  capabilities:{at:Date.parse('2026-12-14T02:30:00Z'),executors:[{id:'dsh',models:[]},{id:'codex',models:[{id:'gpt-6-mini',name:'gpt-6-mini',efforts:[{id:'low',name:'low'}]}]}]}}
const legacy: WorkforceDevice = {deviceId:'old',name:'旧电脑',online:true,orders:true}
const center: RunOptions & {scope:string} = {scope:'b',name:'中心本机',online:true,reportedAt:mac.at,executors:[
  {id:'dsh',models:[{id:'center/big',name:'Big',efforts}]},{id:'claude-code',models:[{id:'opus',name:'opus',efforts}]},
]}
const global = {id:'analyst',name:'研究员',brief:'研究使用体验',memberships:[{workspaceId:space.id,duty:'整理访谈'}]}
const staff = (members:StaffMemberView[],devices = [nodeA,nodeB,legacy]): StaffView =>
  ({scope:'b',workspaceId:space.id,devices,members,available:[],memories:[],received:[],shares:[]})

function mockReads(data: StaffView) {
  vi.spyOn(api,'useV2Read').mockImplementation((path,valid)=>{
    const found = path?.startsWith('/v2/run-options') ? path.includes('device=') ? undefined : center : data
    return {data:path && found && valid(found,path) ? found : undefined,refresh:async()=>{},error:undefined} as never
  })
}
const form = (action:'create'|'execution'|'location',who:StaffMemberView|undefined,data:StaffView) => {
  mockReads(data)
  return renderToStaticMarkup(<StaffForm operation={{action}} member={who} view={data} spaces={[space]} workspace={view}
    path={staffPath(space.id)} busy={false} close={()=>{}} save={async()=>true}/>)
}
const order = (html:string,...labels:string[]) => {
  const at = labels.map(label=>html.indexOf(label))
  expect(at.every(i=>i>=0)).toBe(true)
  expect([...at].sort((a,b)=>a-b)).toEqual(at)
}
afterEach(()=>vi.restoreAllMocks())

it('asks for the device first and offers only what that device reported',()=>{
  const own: StaffMemberView = {...global,id:'coder',homeWorkspaceId:space.id,executor:'codex',model:'gpt-6',reasoningEffort:'high',
    location:{deviceId:'mac',directory:'/Users/me/shop'},online:true,orders:true,coding:true}
  const html = form('execution',own,staff([own]))
  order(html,'所在设备','由谁执行','aria-label="模型"','aria-label="思考深度"','设备上的项目目录')
  // Executors of the node only: no Claude Code there.
  expect(html).toContain('<option value="codex" selected="">Codex</option>')
  expect(html).not.toContain('Claude Code</option>')
  expect(html).toContain('<option value="gpt-6" selected="">GPT-6（gpt-6）</option>')
  expect(html).toContain('<option value="">跟随该设备配置</option>')
  expect(html).toContain('<option value="high" selected="">high</option>')
  expect(html).toContain('模型默认（low）')
  // The center's models never appear for a node.
  expect(html).not.toContain('center/big')
  // A new member at the center: the center's own list.
  const created = form('create',undefined,staff([]))
  order(created,'所在设备','由谁执行','基础模型（Base Model）','思考深度')
  expect(created).toContain('<option value="claude-code">Claude Code</option>')
  expect(created).not.toContain('<option value="codex"')
  expect(created).toContain('重新检测中心本机')
  expect(created).not.toContain('设备上的项目目录')
})

it('shows only the device for a global member at the center and the full form on a node',()=>{
  const atCenter = form('location',global,staff([global]))
  expect(atCenter).toContain('所在设备')
  expect(atCenter).toContain('在中心本机按全局执行设置运行')
  for (const text of ['由谁执行','aria-label="模型"','思考深度','设备上的项目目录']) expect(atCenter).not.toContain(text)
  expect(atCenter).toContain('disabled="">保存本区所在设备')
  const placed: StaffMemberView = {...global,executor:'claude-code',native:true,location:{deviceId:'mac',directory:'/Users/me/shop'},
    online:true,orders:true,coding:true,placementRun:{executor:'codex',model:'gpt-6-mini',reasoningEffort:'low'}}
  const onNode = form('location',placed,staff([placed]))
  order(onNode,'所在设备','由谁执行','aria-label="模型"','aria-label="思考深度"','设备上的项目目录')
  expect(onNode).toContain('<option value="codex" selected="">Codex</option>')
  expect(onNode).toContain('<option value="gpt-6-mini" selected="">gpt-6-mini</option>')
  expect(onNode).not.toContain('value="remote"')
  // The detail page reads the global card and this workspace's own settings separately.
  mockReads(staff([placed]))
  const card = renderToStaticMarkup(<StaffBoard selected={placed.id} workspace={view} spaces={[space]} select={()=>{}} openOrder={()=>{}} openMembership={()=>{}}/>)
  expect(card).toContain('执行：Claude Code（模型以它自己的配置为准）')
  expect(card).toContain('本区执行：Codex · gpt-6-mini（思考深度 low）')
  expect(placementRunLabel({...placed,placementRun:undefined})).toBe('本区执行：Claude Code · 跟随该设备配置')
  expect(runLabel({location:placed.location})).toBe('执行：DSH · 跟随该设备配置')
  expect(runLabel({executor:'codex',model:'gpt-6',reasoningEffort:'high'})).toBe('执行：Codex · gpt-6（思考深度 high）')
})

it('marks an offline device with its last report and an older node with the upgrade request',()=>{
  const offline: StaffMemberView = {...global,id:'o',homeWorkspaceId:space.id,executor:'codex',location:{deviceId:'desk',directory:'D:\\shop'},online:false}
  const html = form('execution',offline,staff([offline]))
  expect(html).toContain('书房电脑 · 离线')
  expect(html).toMatch(/设备离线，按上次上报的执行器和模型编辑 · 上次上报 · 12月14日 \d{2}:30/)
  expect(html).toContain('<option value="gpt-6-mini">gpt-6-mini</option>')
  const old: StaffMemberView = {...global,id:'l',homeWorkspaceId:space.id,location:{deviceId:'old',directory:'/srv'},online:true,orders:true}
  const legacyForm = form('execution',old,staff([old]))
  expect(legacyForm).toContain('请升级这台设备的 SuperHub 后再选')
  expect(legacyForm).toMatch(/<select disabled="" required=""><option value="dsh" selected="">DSH<\/option><\/select>/)
  expect(legacyForm).toMatch(/aria-label="模型" disabled=""/)
})

it('clears what the new device lacks, keeps what it has and says what to choose again',()=>{
  const baseline = {deviceId:'mac',executor:'codex' as const,model:'gpt-6',effort:'high'}
  const draft: RunDraft = {deviceId:'desk',directory:'',executor:'codex',model:'gpt-6',effort:'high'}
  const options = (device:WorkforceDevice): RunOptions => ({deviceId:device.deviceId,name:device.name,online:device.online,
    reportedAt:device.capabilities!.at,executors:device.capabilities!.executors})
  expect(reconcileRun('home',draft,options(nodeB),baseline,false)).toEqual({executor:'codex',model:'',effort:'',notices:['新设备上没有模型 gpt-6，请重选']})
  expect(reconcileRun('home',{...draft,model:'gpt-6-mini',effort:'high'},options(nodeB),baseline,false))
    .toEqual({executor:'codex',model:'gpt-6-mini',effort:'',notices:['新设备上的 gpt-6-mini 没有思考深度 high，请重选']})
  const noCodex: RunOptions = {...options(nodeB),executors:[{id:'dsh',models:[]}]}
  expect(reconcileRun('home',draft,noCodex,baseline,false).notices).toEqual(['新设备上没有 Codex，请重选'])
  // Back on the original device, the saved choice stands even if that device no longer lists it.
  expect(reconcileRun('home',{...draft,deviceId:'mac',model:'retired'},options(nodeA),{...baseline,model:'retired'},false).notices).toEqual([])
  // Still reading, or an older node: nothing is concluded here; the center checks on save.
  expect(reconcileRun('home',draft,undefined,baseline,false).model).toBe('gpt-6')
  const state = (run = reconcileRun('home',draft,noCodex,baseline,false)): RunPlacementState => ({mode:'home',draft,run,baseline,options:noCodex,loading:false,
    devices:[nodeA,nodeB],device:nodeB,native:false,create:false,centerOnly:false,incompatible:false,invalid:!run.executor,originalDirectory:'',
    pickDevice:()=>{},setDirectory:()=>{},setModel:()=>{},pickExecutor:()=>{},refresh:()=>{}})
  const html = renderToStaticMarkup(<RunPlacementForm state={state()} busy={false}/>)
  expect(html).toContain('新设备上没有 Codex，请重选')
  expect(html).toContain('<option value="" disabled="" selected="">请选择执行器</option>')
  expect(executorChoices('home',{deviceId:'desk'},noCodex,baseline,false).map(row=>row.id)).toEqual(['dsh'])
  expect(executorChoices('global',{deviceId:''},undefined,undefined,true).map(row=>row.id)).toEqual(['dsh','codex','claude-code','remote'])
})

it('sends this workspace\'s own settings for a node and only the location back to the center',()=>{
  const placed: StaffMemberView = {...global,executor:'claude-code',model:'opus',location:{deviceId:'mac',directory:'/a'},
    placementRun:{executor:'codex',model:'gpt-6',reasoningEffort:'high'}}
  expect(placementExpected(placed)).toEqual({executor:'codex',model:'gpt-6',reasoningEffort:'high',location:placed.location})
  expect(placementExpected({...placed,placementRun:undefined})).toEqual({executor:'claude-code',model:'',reasoningEffort:'',location:placed.location})
  expect(placementExpected({...placed,location:undefined})).toEqual({executor:'claude-code',model:'opus',reasoningEffort:''})
  expect(placementBaseline({...placed,placementRun:undefined})).toEqual({deviceId:'mac',executor:'claude-code',model:'',effort:''})
  const run = (patch:Partial<RunDraft>) => ({deviceId:'mac',directory:'/a',executor:'codex' as const,model:'gpt-6',effort:'high',notices:[],...patch})
  expect(placementPatch(placed,run({}))).toEqual({})
  expect(placementPatch(placed,run({effort:''}))).toEqual({executor:'codex',model:'gpt-6',reasoningEffort:''})
  expect(placementPatch(placed,run({deviceId:''}))).toEqual({location:null})
  // Moving with own settings sends all three, as the page shows them for the new device.
  expect(placementPatch(placed,run({deviceId:'desk',directory:'D:\\b',model:'',effort:''})))
    .toEqual({location:{deviceId:'desk',directory:'D:\\b'},executor:'codex',model:'',reasoningEffort:''})
  // A first placement that keeps the global executor and follows the device stores no settings of its own.
  const fresh = {...placed,location:undefined,placementRun:undefined}
  expect(placementPatch(fresh,run({executor:'claude-code',model:'',effort:'',directory:' /b '}))).toEqual({location:{deviceId:'mac',directory:'/b'}})
  expect(placementPatch(fresh,run({deviceId:''}))).toEqual({})
  // Coding tools take their own model ids; a DSH reference kept across a switch stays put.
  const card = {...global,executor:'codex' as const,model:'vendor/dsh-model',reasoningEffort:'high'}
  expect(executionPatch(card,'codex',{model:'gpt-6',effort:'low'})).toEqual({model:'gpt-6',reasoningEffort:'low'})
  expect(executionPatch(card,'codex',{model:'',effort:''})).toEqual({})
  expect(executionPatch({...card,model:'gpt-6'},'dsh',{model:'',effort:''})).toEqual({executor:'dsh',model:''})
})

it('accepts reported capabilities and placement settings, and rejects a response for another device',()=>{
  expect(isDeviceList([nodeA,nodeB,legacy])).toBe(true)
  expect(isDeviceList([{...nodeA,capabilities:{at:1,executors:[{id:'gemini',models:[]}]}}])).toBe(false)
  const placed = {...global,location:{deviceId:'mac',directory:'/a'},placementRun:{executor:'codex',model:'gpt-6'}}
  expect(isStaffView(staff([placed as StaffMemberView]),staffPath(space.id))).toBe(true)
  expect(isStaffView(staff([{...placed,placementRun:{executor:'remote'}} as never]),staffPath(space.id))).toBe(false)
  const node = {scope:'b',deviceId:'mac',name:'mac',online:true,reportedAt:1,executors:mac.executors}
  expect(isRunOptions(node,runOptionsPath('mac'))).toBe(true)
  expect(isRunOptions(node,runOptionsPath())).toBe(false)
  expect(isRunOptions(center,runOptionsPath(undefined,true))).toBe(true)
  const malformed = {...center,executors:[{id:'dsh',models:[{id:'x'}]}]}
  expect(isRunOptions(malformed,runOptionsPath())).toBe(false)
  const older = {scope:'b',deviceId:'old',name:'旧电脑',online:true,executors:[],legacy:true,message:'请升级'}
  expect(isRunOptions(older,runOptionsPath('old'))).toBe(true)
  expect(runOptionsPath('a b')).toBe('/v2/run-options?device=a+b')
})
