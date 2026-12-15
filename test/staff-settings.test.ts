import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import type { StaffView, WorkforceDevice } from '../src/core/workspace-staff.ts'
import type { DeviceCapabilities } from '../src/core/device-capabilities.ts'
import { BrainRepo } from '../src/dsh/brain.ts'
import { runtimeRoutes, serveApi } from '../src/dsh/http.ts'
import { canonicalSelection } from '../src/dsh/models.ts'
import { updateStaffSettings, type CanonicalModel } from '../src/dsh/staff-settings.ts'
import { groupRoster } from '../src/dsh/workspace-group-members.ts'
import { WorkspaceStaffStore } from '../src/dsh/workspace-staff-store.ts'
import { workspaceV2Routes } from '../src/dsh/workspace-v2.ts'
import { mutationKey, WorkspaceV2Store } from '../src/dsh/workspace-v2-store.ts'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })
const catalog = {
  listProviders:() => [{id:'demo',name:'Demo'}], listModels:async () => ['one','two'].map(id => ({id,name:id})),
  resolveModelInfo:async () => ({reasoning:{efforts:[{id:'high',name:'高'}]}}),
} as unknown as Parameters<typeof canonicalSelection>[0]
const canonicalModel: CanonicalModel = (wanted,saved) => canonicalSelection(catalog,wanted,saved)

function fixture(devices: WorkforceDevice[] = [], centerCapabilities?: () => Promise<DeviceCapabilities>) {
  const root = mkdtempSync(join(tmpdir(),'chief-settings-'))
  const scope = 'test-brain'
  const brain = new BrainRepo(root)
  vi.spyOn(brain,'commit').mockImplementation(() => {})
  brain.saveStaff({id:'editor',name:'编辑',brief:'校对来稿',executor:'dsh',verifier:'audit'},'pencil')
  const save = vi.spyOn(brain,'saveStaff')
  const store = new WorkspaceV2Store(root,scope)
  const {workspace} = store.createWorkspace(mutationKey(['create'],{requestId:randomUUID()}),{name:'甲区'})
  const workspaceId = workspace.id
  let archived = false
  const open = () => new WorkspaceStaffStore(root,scope,() => brain.staff(),id => store.workspace(id),undefined,() => archived,() => devices)
  const staff = open()
  brain.assertStaffExecutor = (id,executor) => staff.assertNativeExecutor(id,executor)
  const membership = {action:'join',staffId:'editor',duty:'检查数据',requestId:randomUUID()}
  staff.apply(workspaceId,membership)
  const defaults = {liaisonPinned:true,liaison:{provider:'demo',model:'two'}}
  const route = workspaceV2Routes({staff,staffBrain:brain,canonicalModel,modelDefaults:() => defaults,store,centerCapabilities,
    source:{read:async () => ({messages:[]}),send:async () => {},attachment:async () => undefined}})
  cleanup.push(() => { route.dispose(); store.dispose(); rmSync(root,{recursive:true,force:true}) })
  const call = async (local: boolean, body?: Record<string,unknown>, space = workspaceId) => {
    const url = '/chief/api/v2' + (local ? '/workspaces/' + space : '') + '/staff?scope=' + scope
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify({requestId:randomUUID(),...body}))] : []),
      {method:body ? 'POST' : 'GET',url,headers:{'x-chief-request':'1'}}) as unknown as IncomingMessage
    let status = 0, data!: StaffView
    const res = {writeHead(code:number) {status=code},end(value:string) {data=JSON.parse(value)}} as unknown as ServerResponse
    await serveApi(req,res,'dsh',[route],true)
    return {status,data}
  }
  const refresh = vi.fn()
  const edit = {staff,brain,workspaceId,staffId:'editor',requestId:randomUUID(),assertCurrent:()=>{},canonicalModel,refresh,patch:{model:'one'}}
  const get = async (path: string) => {
    const req = Object.assign(Readable.from([]),{method:'GET',url:'/chief/api/v2' + path + (path.includes('?') ? '&' : '?') + 'scope=' + scope,
      headers:{'x-chief-request':'1'}}) as unknown as IncomingMessage
    let status = 0, data!: Record<string, unknown>
    const res = {writeHead(code:number) {status=code},end(value:string) {data=JSON.parse(value)}} as unknown as ServerResponse
    await serveApi(req,res,'dsh',[route],true)
    return {status,data}
  }
  return {call,get,save,staff,store,workspaceId,brain,open,defaults,edit,join:membership,archive:() => { archived=true }}
}

it('网页从本区确认全局影响，原生卡保留其他字段、下一轮名册读到覆盖，清空后恢复跟随',async () => {
  const f = fixture()
  const before = f.brain.staff()[0]!
  const body = {action:'edit',staffId:'editor',model:'ONE',reasoningEffort:'高',requestId:randomUUID()}
  expect((await f.call(true,body)).status).toBe(403)
  expect(f.save).not.toHaveBeenCalled()
  const change = {...body,staffScope:'global'}
  const saved = await f.call(true,change)
  expect(saved.status).toBe(200)
  expect(saved.data.members[0]).toMatchObject({native:true,model:'demo/one',effectiveReasoningEffort:'high',modelSource:'幕僚卡'})
  expect(f.brain.staff()[0]).toEqual({...before,model:'demo/one',reasoningEffort:'high'})
  const members = f.open().view(f.workspaceId).members
  expect(members[0]).not.toHaveProperty('model')
  expect(groupRoster({staff:members,workspaceId:f.workspaceId,native:f.brain.staff(),defaults:f.defaults})[1]).toMatchObject({
    duty:'检查数据',model:{provider:'demo',model:'one',reasoningEffort:'high'}})
  expect((await f.call(true,{...change,model:'two'})).status).toBe(409)
  expect((await f.call(false,{action:'edit',staffId:'editor',model:null})).status).toBe(200)
  expect((await f.call(true,change)).status).toBe(200)
  expect(f.save).toHaveBeenCalledTimes(2)
  expect(f.brain.staff()[0]).toEqual(before)
  expect((await f.call(false)).data.members[0]).toMatchObject({modelSource:'跟随接口人',effectiveModel:'demo/two'})
})

it.each([true,false])('成员存储：增量设置、清除和跨范围拒绝，专属=%s',async local => {
  const f = fixture()
  const created = await f.call(local,{action:'create',name:'校验员',brief:'核实单据',model:'one',reasoningEffort:'high'})
  const member = created.data.members.find(row => row.name === '校验员')!
  expect(member.modelSource).toBe(local ? '专属幕僚配置' : '幕僚卡')
  const change = {action:'edit',staffId:member.id}
  expect((await f.call(!local,{...change,model:'two'})).status).not.toBe(200)
  expect((await f.call(local,{...change,reasoningEffort:'bad'})).status).toBe(400)
  expect((await f.call(local,{...change,executor:'remote'})).status).toBe(400)
  expect((await f.call(local,{...change,reasoningEffort:''})).status).toBe(200)
  const read = () => f.open().view().members.find(row => row.id === member.id)!
  expect(read().model).toBe('demo/one')
  expect(read().reasoningEffort).toBeUndefined()
  expect((await f.call(local,{...change,model:''})).status).toBe(200)
  expect(read().model).toBeUndefined()
  expect(f.save).not.toHaveBeenCalled()
})

it.each(['native','global','workspace'])('网页按打开时的配置拒绝过期档位，不阻止已保存请求重放：%s',async kind => {
  const f = fixture()
  const local = kind === 'workspace'
  const staffId = kind === 'native' ? 'editor' : (await f.call(local,{action:'create',name:'校验员',brief:'核实单据'}))
    .data.members.find(row => row.name === '校验员')!.id
  const edit = {action:'edit',staffId}
  const empty = {executor:'dsh',model:'',reasoningEffort:''}
  const first = {...edit,expectedRun:empty,model:'one',requestId:randomUUID()}
  expect((await f.call(local,first)).status).toBe(200)
  const expectedRun = {...empty,model:'demo/one'}
  expect((await f.call(local,{...edit,expectedRun,model:'two'})).status).toBe(200)
  expect((await f.call(local,{...edit,expectedRun,reasoningEffort:'high'})).status).toBe(409)
  const replay = await f.call(local,first)
  expect(replay.status).toBe(200)
  const current = replay.data.members.find(member => member.id === staffId)!
  expect(current.model).toBe('demo/two')
  expect(current.reasoningEffort).toBeUndefined()
  expect((await f.call(local,{...first,expectedRun})).status).toBe(409)
  expect((await f.call(local,{...edit,expectedRun:{...empty,model:'demo/two'},reasoningEffort:'high'})).status).toBe(200)
  expect((await f.call(local,{...edit,expectedRun:{...empty,model:'demo/two'},executor:'codex'})).status).toBe(409)
})

it('未知旧执行器只读，其他幕僚仍可查看和修改',async () => {
  const f = fixture()
  f.brain.saveStaff({id:'legacy',name:'旧成员',executor:'custom-tool',verifier:'audit',brief:'历史角色'})
  const view = await f.call(false)
  expect(view.status).toBe(200)
  const legacy = view.data.members.find(member => member.id === 'legacy')!
  expect(legacy).toMatchObject({unknownExecutor:'custom-tool',modelSource:'未知'})
  expect(legacy).not.toHaveProperty('executor')
  expect((await f.call(false,{action:'edit',staffId:'legacy',executor:'dsh'})).status).toBe(409)
  expect((await f.call(false,{action:'edit',staffId:'editor',model:'one'})).status).toBe(200)
  expect(f.brain.staff().find(card => card.id === 'legacy')?.executor).toBe('custom-tool')
})

it('目录校验期间全局卡被其他入口修改，不以旧卡覆盖；已有别名和职责不替换原卡',async () => {
  const f = fixture()
  f.staff.apply(undefined,{action:'edit',staffId:'editor',name:'甲区编辑',brief:'本地职责',requestId:randomUUID()})
  const original = f.brain.staff()[0]!
  await expect(updateStaffSettings({...f.edit,canonicalModel:async (wanted,saved) => {
    f.brain.saveStaff({...original,verifier:'other'})
    return canonicalModel(wanted,saved)
  }})).rejects.toThrow('已变化')
  expect(f.brain.staff()[0]).toEqual({...original,verifier:'other'})
  await updateStaffSettings(f.edit)
  expect(f.brain.staff()[0]).toEqual({...original,verifier:'other',model:'demo/one'})
  expect(f.open().view().members[0]).toMatchObject({name:'甲区编辑',brief:'本地职责'})
  await updateStaffSettings({...f.edit,workspaceId:undefined,requestId:randomUUID(),patch:{name:'新编辑',brief:'更新职责',verifier:'new'}})
  expect(f.open().view().members[0]).toMatchObject({name:'新编辑',brief:'更新职责'})
  expect(f.brain.staff()[0]).toMatchObject({name:'新编辑',brief:'更新职责',verifier:'new',model:'demo/one'})
})

it('校验后复核所属区、成员代次和调用来源；原生切换执行器后不误报 DSH 模型',async () => {
  const f = fixture()
  const race = (change:()=>void) => updateStaffSettings({...f.edit,canonicalModel:async (wanted,saved) => {
    change(); return canonicalModel(wanted,saved)
  }})
  await expect(race(() => {
    f.staff.apply(f.workspaceId,{action:'leave',staffId:'editor',requestId:randomUUID()})
    f.staff.apply(f.workspaceId,{...f.join,requestId:randomUUID()})
  })).rejects.toThrow('已变化')
  await expect(updateStaffSettings({...f.edit,assertCurrent:vi.fn().mockImplementationOnce(()=>{}).mockImplementation(()=>{throw new Error('已结束')})})).rejects.toThrow('已结束')
  expect(f.save).not.toHaveBeenCalled()
  await updateStaffSettings(f.edit)
  expect(f.edit.refresh).toHaveBeenCalledWith(undefined)
  const switched = await f.call(false,{action:'edit',staffId:'editor',executor:'codex'})
  expect(switched.data.members[0]).toMatchObject({executor:'codex',modelSource:'Codex 配置',model:'demo/one'})
  expect(switched.data.members[0]).not.toHaveProperty('effectiveModel')
  expect((await f.call(false,{action:'edit',staffId:'editor',model:'two'})).status).toBe(400)
  await expect(updateStaffSettings({...f.edit,requestId:randomUUID(),patch:{executor:'dsh',model:'two'},canonicalModel:async (wanted,saved)=>{
    f.archive(); return canonicalModel(wanted,saved)
  }})).rejects.toThrow('归档')
  expect(f.brain.staff()[0]?.executor).toBe('codex')
})

it('全局原生幕僚按工作区分别选址，编辑、重启、撤销和重新加入互不串区',async () => {
  const laptop = {deviceId:'laptop',name:'电脑甲',online:true,orders:true,coding:true}
  const office = {deviceId:'office',name:'电脑乙',online:false}
  const devices = [laptop,office]
  const f = fixture(devices)
  const second = f.store.createWorkspace(mutationKey(['create'],{requestId:randomUUID()}),{name:'乙区'}).workspace.id
  f.staff.apply(second,{...f.join,requestId:randomUUID()})
  const original = f.brain.staff()
  const editor = {action:'edit',staffId:'editor',staffScope:'workspace'}
  const expectedRun = {executor:'dsh',model:'',reasoningEffort:''}
  const a = {deviceId:'laptop',directory:'/private/a'}
  const b = {deviceId:'office',directory:'/private/b'}
  const change = {...editor,expectedRun,location:a,requestId:randomUUID()}
  expect((await f.call(false,change)).status).toBe(400)
  expect((await f.call(true,{...change,executor:'codex'})).status).toBe(400)
  expect((await f.call(true,{...change,staffScope:'global'})).status).toBe(400)
  const initial = await f.call(true,change)
  expect(initial.status).toBe(200)
  expect(initial.data.devices).toEqual(devices)
  expect(initial.data.members[0]).toMatchObject({location:a,online:true,coding:true,orders:true})
  expect((await f.call(true,change)).status).toBe(200)
  expect((await f.call(true,{...editor,expectedRun,location:null})).status).toBe(409)
  expect((await f.call(true,{...editor,expectedRun,location:b},second)).status).toBe(200)
  expect(f.save).not.toHaveBeenCalled()
  expect(f.brain.staff()).toEqual(original)
  const staff = f.open()
  expect(JSON.stringify(staff.view(f.workspaceId))).not.toContain(b.directory)
  expect(JSON.stringify(staff.view(second))).not.toContain(a.directory)
  expect(JSON.stringify(staff.view())).not.toContain('/private/')
  expect(staff.view(second).members[0]).toMatchObject({location:b,online:false,deviceName:office.name})
  const spaces = new Map([[f.workspaceId,'甲区'],[second,'乙区']])
  expect(staff.deviceAssignments(spaces).get(laptop.deviceId)).toEqual([{workspace:'甲区',member:'编辑'}])
  expect(staff.deviceAssignments(spaces).get(office.deviceId)).toEqual([{workspace:'乙区',member:'编辑'}])
  expect(() => staff.context(f.workspaceId,'editor',true)).toThrow('工作区群聊工单')
  expect(staff.context(f.workspaceId,'editor','group-order')).toMatchObject({staffId:'editor'})
  expect(() => staff.context(second,'editor','group-order')).toThrow('离线')
  expect(staff.view(second).members[0]?.removed).toBeUndefined()
  devices.shift()
  expect(staff.view(f.workspaceId).members[0]).toMatchObject({location:a,online:false,removed:true})
  expect(staff.view(f.workspaceId).members[0]?.deviceName).toBeUndefined()
  expect(() => staff.context(f.workspaceId,'editor','group-order')).toThrow('已从中心移除')
  expect((await f.call(true,{...editor,expectedRun:{...expectedRun,location:a},location:null})).status).toBe(200)
  expect(staff.view(f.workspaceId).members[0]?.location).toBeUndefined()
  expect(staff.view(second).members[0]?.location).toEqual(b)
  staff.apply(second,{action:'leave',staffId:'editor',requestId:randomUUID()})
  staff.apply(second,{...f.join,requestId:randomUUID()})
  expect(staff.view(second).members[0]?.location).toBeUndefined()
})

it('工作区专属及全局 CLI 必须选中支持该协议的节点，旧节点不可借用另一台能力',async () => {
  const old = {deviceId:'old',name:'旧版',online:true,orders:true}
  const current = {deviceId:'new',name:'新版',online:true,orders:true,coding:true}
  const f = fixture([old,current])
  const location = {deviceId:'new',directory:'/work'}
  const legacy = {...location,deviceId:'old'}
  const create = {action:'create',name:'开发',brief:'核对版本',executor:'claude-code',location}
  expect((await f.call(true,{...create,location:legacy})).status).toBe(400)
  const created = await f.call(true,create)
  expect(created.status).toBe(200)
  expect(created.data.members.find(row => row.name === '开发')).toMatchObject({location,coding:true,executor:'claude-code'})
  const editor = {action:'edit',staffId:'editor'}
  expect((await f.call(true,{...editor,staffScope:'global',executor:'codex'})).status).toBe(200)
  expect((await f.call(true,{...editor,staffScope:'workspace',location:legacy})).status).toBe(400)
  expect((await f.call(true,{...editor,staffScope:'workspace',location})).status).toBe(200)
  const global = {...editor,staffScope:'global',expectedRun:{executor:'codex',model:'',reasoningEffort:''}}
  expect((await f.call(true,{...global,executor:'remote'})).status).toBe(409)
  expect((await f.call(true,{...global,executor:'claude-code'})).status).toBe(200)
  expect(f.staff.view(f.workspaceId).members[0]?.location).toEqual(location)
  current.coding = false
  expect(() => f.staff.context(f.workspaceId,'editor','group-order')).toThrow('执行器')
})

it('网页创建的全局幕僚只在本区成员关系保存设备，调整职责时保留位置',async () => {
  const f = fixture([{deviceId:'node',name:'工作电脑',online:true,coding:true}])
  const location = {deviceId:'node',directory:'/private/local-project'}
  const create = {action:'create',name:'核对员',brief:'核对版本',executor:'codex'}
  expect((await f.call(false,{...create,location})).status).toBe(400)
  const created = await f.call(false,create)
  const staffId = created.data.members.find(row => row.name === create.name)!.id
  const join = {action:'join',staffId,duty:'本区核对'}
  expect((await f.call(true,join)).status).toBe(200)
  const edit = {action:'edit',staffScope:'workspace',staffId,location}
  expect((await f.call(true,edit)).status).toBe(200)
  const changed = await f.call(true,{...join,duty:'换职责'})
  const local = changed.data.members.find(row => row.id === staffId)
  expect(local).toMatchObject({location,executor:'codex',memberships:[{workspaceId:f.workspaceId,duty:'换职责'}]})
  expect(JSON.stringify((await f.call(false)).data)).not.toContain(location.directory)
  f.archive()
  expect((await f.call(true,{...edit,location:null})).status).toBe(409)
  expect(f.open().view(f.workspaceId).members.find(row => row.id === staffId)?.location).toEqual(location)
})

it('旧幕僚接口只允许主人写入，保留手机访问，所有原生卡写入都核对当前工作区的设备绑定',async () => {
  const f = fixture([{deviceId:'node',name:'工作电脑',online:true}])
  const original = f.brain.staff()[0]!
  const route = runtimeRoutes({brain:f.brain} as Parameters<typeof runtimeRoutes>[0])
  const post = async (path:string,via:'public'|'dsh',owner?:boolean) => {
    const body = {...original,executor:'remote'}
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),
      {method:'POST',url:'/chief/api'+path,headers:{'x-chief-request':'1'}}) as unknown as IncomingMessage
    let status = 0
    const res = {writeHead(code:number) {status=code},end() {}} as unknown as ServerResponse
    await serveApi(req,res,via,[route],owner)
    return status
  }
  expect(await post('/staff','dsh',false)).toBe(403)
  expect(await post('//%73taff/editor/assign','dsh',false)).toBe(403)
  expect(f.save).not.toHaveBeenCalled()
  const edit = {action:'edit',staffId:'editor',staffScope:'workspace'}
  expect((await f.call(true,{...edit,location:{deviceId:'node',directory:'/work'}})).status).toBe(200)
  expect(await post('/staff','dsh',true)).toBe(409)
  expect(await post('/staff','public')).toBe(409)
  expect(f.brain.staff()[0]).toEqual(original)
  expect((await f.call(true,{...edit,location:null})).status).toBe(200)
  expect(await post('/staff','public')).toBe(200)
  expect(f.brain.staff()[0]?.executor).toBe('remote')
})

it('旧版留下的 SSH 与工作节点冲突允许仅清除本区位置',async () => {
  const f = fixture([{deviceId:'node',name:'工作电脑',online:true}])
  const location = {deviceId:'node',directory:'/work'}
  const edit = {action:'edit',staffId:'editor',staffScope:'workspace'}
  expect((await f.call(true,{...edit,location})).status).toBe(200)
  const old = new BrainRepo(f.brain.root)
  vi.spyOn(old,'commit').mockImplementation(()=>{})
  old.saveStaff({...old.staff()[0]!,executor:'remote'})
  expect((await f.call(true,{...edit,location})).status).toBe(400)
  const expectedRun = {executor:'remote',model:'',reasoningEffort:'',location}
  expect((await f.call(true,{...edit,expectedRun,location:null})).status).toBe(200)
  expect(f.open().view(f.workspaceId).members[0]?.location).toBeUndefined()
  expect(f.brain.staff()[0]?.executor).toBe('remote')
})

const nodeCapabilities: DeviceCapabilities = {at:1, executors:[
  {id:'dsh', models:[{id:'local/a', name:'A', efforts:[{id:'high', name:'高'}]}]},
  {id:'codex', models:[{id:'gpt-5.5', name:'GPT-5.5', efforts:[{id:'high', name:'high'}, {id:'low', name:'low'}]}]},
]}

it('节点上的全局幕僚：按那台设备校验，各区一份执行设置，回到中心本机后按全局设置',async () => {
  const mac = {deviceId:'mac',name:'mac',online:true,orders:true,coding:true,capabilities:nodeCapabilities}
  const f = fixture([mac])
  const second = f.store.createWorkspace(mutationKey(['create'],{requestId:randomUUID()}),{name:'乙区'}).workspace.id
  f.staff.apply(second,{...f.join,requestId:randomUUID()})
  const place = {action:'edit',staffId:'editor',staffScope:'workspace'}
  const a = {deviceId:'mac',directory:'/a'}
  // Not placed here yet: there are no workspace settings to change.
  expect((await f.call(true,{...place,model:'local/a'})).status).toBe(409)
  const missing = await f.call(true,{...place,location:a,executor:'codex',model:'gpt-4'})
  expect(missing.status).toBe(400)
  expect(JSON.stringify(missing.data)).toContain('没有模型 gpt-4')
  expect((await f.call(true,{...place,location:a,executor:'claude-code'})).status).toBe(400)
  expect((await f.call(true,{...place,location:a,executor:'codex',reasoningEffort:'high'})).status).toBe(400)
  const placed = await f.call(true,{...place,location:a,executor:'codex',model:'GPT-5.5',reasoningEffort:'high'})
  expect(placed.status).toBe(200)
  expect(placed.data.members[0]).toMatchObject({location:a,placementRun:{executor:'codex',model:'gpt-5.5',reasoningEffort:'high'},executor:'dsh'})
  expect(f.save).not.toHaveBeenCalled()
  expect(f.staff.view(second).members[0]).not.toHaveProperty('placementRun')
  expect(JSON.stringify(f.staff.view())).not.toContain('gpt-5.5')
  const roster = (space: string) => groupRoster({staff:f.open().view(space).members,workspaceId:space,native:f.brain.staff(),defaults:f.defaults})[1]
  expect(roster(f.workspaceId)).toMatchObject({kind:'codex',codingModel:'gpt-5.5',codingEffort:'high',strictModel:true})
  expect(roster(f.workspaceId)).not.toHaveProperty('model')
  expect(roster(second)).toMatchObject({kind:'dsh',model:{provider:'demo',model:'two'}})
  expect(roster(second)).not.toHaveProperty('strictModel')
  // An edit opened before this change is refused; the current one changes only the effort.
  const expectedRun = {executor:'codex',model:'gpt-5.5',reasoningEffort:'high',location:a}
  expect((await f.call(true,{...place,expectedRun:{...expectedRun,reasoningEffort:''},reasoningEffort:'low'})).status).toBe(409)
  expect((await f.call(true,{...place,expectedRun,reasoningEffort:'low'})).status).toBe(200)
  expect(f.staff.view(f.workspaceId).members[0]?.placementRun).toEqual({executor:'codex',model:'gpt-5.5',reasoningEffort:'low'})
  // Switching the executor drops choices that belonged to the old one.
  expect((await f.call(true,{...place,executor:'dsh'})).status).toBe(200)
  expect(f.staff.view(f.workspaceId).members[0]?.placementRun).toEqual({executor:'dsh'})
  // On a node a DSH member without a chosen model runs the node's own default, never the center's.
  expect(roster(f.workspaceId)).toMatchObject({kind:'dsh'})
  expect(roster(f.workspaceId)).not.toHaveProperty('model')
  expect((await f.call(true,{...place,model:'local/a',reasoningEffort:'high'})).status).toBe(200)
  expect(roster(f.workspaceId)).toMatchObject({kind:'dsh',model:{provider:'local',model:'a',reasoningEffort:'high'},strictModel:true})
  // Back at the center: the global settings apply again, and nothing else can be set with that change.
  expect((await f.call(true,{...place,location:null,model:'local/a'})).status).toBe(400)
  expect((await f.call(true,{...place,location:null})).status).toBe(200)
  expect(f.staff.view(f.workspaceId).members[0]).not.toHaveProperty('placementRun')
  expect(roster(f.workspaceId)).toMatchObject({kind:'dsh',model:{provider:'demo',model:'two'}})
  // Placed again: the global executor, with the device's own model. A device that does not offer that executor is refused.
  const pc = {deviceId:'pc',name:'pc',online:true,orders:true,coding:true,capabilities:{at:1,executors:[{id:'codex' as const,models:[]}]}}
  const onlyCodex = fixture([pc])
  const refused = await onlyCodex.call(true,{...place,location:{deviceId:'pc',directory:'/p'}})
  expect(refused.status).toBe(400)
  expect(JSON.stringify(refused.data)).toContain('没有 DSH')
  expect((await f.call(true,{...place,location:a})).status).toBe(200)
  expect(f.staff.view(f.workspaceId).members[0]).not.toHaveProperty('placementRun')
  expect(roster(f.workspaceId)).not.toHaveProperty('model')
})

it('旧版节点：已保存的设置照常运行，不能为它新选执行器或模型；换设备时重新核对已选的值',async () => {
  const old = {deviceId:'old',name:'旧电脑',online:true,orders:true,coding:true}
  const mac = {deviceId:'mac',name:'mac',online:true,orders:true,coding:true,capabilities:nodeCapabilities}
  const f = fixture([old,mac])
  const place = {action:'edit',staffId:'editor',staffScope:'workspace'}
  expect((await f.call(true,{...place,location:{deviceId:'old',directory:'/o'}})).status).toBe(200)
  const refused = await f.call(true,{...place,model:'local/a'})
  expect(refused.status).toBe(400)
  expect(JSON.stringify(refused.data)).toContain('升级这台设备')
  expect((await f.call(true,{...place,executor:'codex'})).status).toBe(400)
  expect((await f.call(true,{...place,location:{deviceId:'mac',directory:'/m'},model:'local/a'})).status).toBe(200)
  // Moving a chosen model to a device that cannot confirm it is refused, not silently dropped.
  expect((await f.call(true,{...place,location:{deviceId:'old',directory:'/o'}})).status).toBe(400)
  expect((await f.call(true,{...place,location:{deviceId:'old',directory:'/o'},model:''})).status).toBe(200)
  expect(f.staff.view(f.workspaceId).members[0]).toMatchObject({location:{deviceId:'old',directory:'/o'},placementRun:{executor:'dsh'}})
})

it('专属幕僚在节点上按那台设备的模型目录校验，Codex 可选设备上的模型',async () => {
  const mac = {deviceId:'mac',name:'mac',online:true,orders:true,coding:true,capabilities:nodeCapabilities}
  const f = fixture([mac])
  const location = {deviceId:'mac',directory:'/m'}
  const create = {action:'create',name:'开发',brief:'核对版本',executor:'codex',location}
  expect((await f.call(true,{...create,model:'gpt-4'})).status).toBe(400)
  const created = await f.call(true,{...create,model:'gpt-5.5',reasoningEffort:'high'})
  expect(created.status).toBe(200)
  const member = created.data.members.find(row => row.name === '开发')!
  expect(member).toMatchObject({executor:'codex',model:'gpt-5.5',reasoningEffort:'high',location})
  const staffId = member.id
  expect((await f.call(true,{action:'edit',staffId,model:'demo/one'})).status).toBe(400)
  expect((await f.call(true,{action:'edit',staffId,executor:'dsh',model:'local/a'})).status).toBe(200)
  const roster = groupRoster({staff:f.open().view(f.workspaceId).members,workspaceId:f.workspaceId,native:f.brain.staff(),defaults:f.defaults})
  expect(roster.find(row => row.id === staffId)).toMatchObject({kind:'dsh',model:{provider:'local',model:'a'},strictModel:true})
})

it('中心本机的 Codex 幕僚按中心自己的列表选模型，名册把模型与深度交给编程工具',async () => {
  const center = vi.fn(async () => ({at:9,executors:[{id:'dsh' as const,models:[]},{id:'codex' as const,models:[{id:'gpt-5.5',name:'GPT',efforts:[{id:'high',name:'high'}]}]}]}))
  const f = fixture([],center)
  const global = {action:'edit',staffId:'editor',staffScope:'global'}
  expect((await f.call(true,{...global,executor:'codex',model:'gpt-4'})).status).toBe(400)
  expect((await f.call(true,{...global,executor:'codex',model:'gpt-5.5',reasoningEffort:'high'})).status).toBe(200)
  expect(f.brain.staff()[0]).toMatchObject({executor:'codex',model:'gpt-5.5',reasoningEffort:'high'})
  const roster = groupRoster({staff:f.open().view(f.workspaceId).members,workspaceId:f.workspaceId,native:f.brain.staff(),defaults:f.defaults})
  expect(roster[1]).toMatchObject({kind:'codex',codingModel:'gpt-5.5',codingEffort:'high'})
  expect(roster[1]).not.toHaveProperty('strictModel')
})

it('执行选项：中心本机现算，节点给最近一次上报（离线也可读），旧节点提示升级，不存在的设备 404',async () => {
  const center = vi.fn(async (refresh?: boolean) => ({at:refresh ? 2 : 1,executors:[{id:'dsh' as const,models:[]}]}))
  const mac = {deviceId:'mac',name:'mac',online:false,capabilities:{...nodeCapabilities,at:5}}
  const old = {deviceId:'old',name:'旧电脑',online:true}
  const f = fixture([mac,old],center)
  expect(await f.get('/run-options')).toEqual({status:200,data:{scope:'test-brain',name:'中心本机',online:true,reportedAt:1,executors:[{id:'dsh',models:[]}]}})
  expect((await f.get('/run-options?refresh=1')).data.reportedAt).toBe(2)
  expect(center).toHaveBeenLastCalledWith(true)
  expect((await f.get('/run-options?device=mac')).data).toEqual({scope:'test-brain',deviceId:'mac',name:'mac',online:false,reportedAt:5,executors:nodeCapabilities.executors})
  expect((await f.get('/run-options?device=old')).data).toMatchObject({deviceId:'old',legacy:true,executors:[],message:expect.stringContaining('升级')})
  expect((await f.get('/run-options?device=gone')).status).toBe(404)
})

it('只换执行器时编程工具自己的模型不带到别的执行器，DSH 的模型仍为切回时保留',async () => {
  const center = vi.fn(async () => ({at:9,executors:[{id:'dsh' as const,models:[]},
    {id:'codex' as const,models:[{id:'gpt-5.5',name:'GPT',efforts:[{id:'high',name:'high'}]}]},
    {id:'claude-code' as const,models:[{id:'opus',name:'opus',efforts:[{id:'max',name:'max'}]}]}]}))
  const f = fixture([],center)
  const global = {action:'edit',staffId:'editor',staffScope:'global'}
  expect((await f.call(true,{...global,model:'demo/one'})).status).toBe(200)
  expect((await f.call(true,{...global,executor:'codex'})).status).toBe(200)
  // The DSH choice stays dormant while Codex runs with its own configuration.
  expect(f.brain.staff()[0]).toMatchObject({executor:'codex',model:'demo/one'})
  expect((await f.call(true,{...global,model:'gpt-5.5',reasoningEffort:'high'})).status).toBe(200)
  // The liaison names only the new executor: Codex's model must not reach Claude Code as `--model gpt-5.5`.
  expect((await f.call(true,{...global,executor:'claude-code'})).status).toBe(200)
  expect(f.brain.staff()[0]).toMatchObject({executor:'claude-code'})
  expect(f.brain.staff()[0]).not.toHaveProperty('model')
  expect(f.brain.staff()[0]).not.toHaveProperty('reasoningEffort')
  expect((await f.call(true,{...global,model:'opus',reasoningEffort:'max'})).status).toBe(200)
  expect((await f.call(true,{...global,executor:'dsh'})).status).toBe(200)
  expect(f.brain.staff()[0]).toMatchObject({executor:'dsh'})
  expect(f.brain.staff()[0]).not.toHaveProperty('model')
  const roster = groupRoster({staff:f.open().view(f.workspaceId).members,workspaceId:f.workspaceId,native:f.brain.staff(),defaults:f.defaults})
  expect(roster[1]).toMatchObject({kind:'dsh',model:f.defaults.liaison})
})
