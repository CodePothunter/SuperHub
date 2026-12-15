import {summarizeObservation} from '../src/core/workspace-experience-observation.ts'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { StaffPortraitPicker } from '../src/client/workspace-staff-portrait.tsx'
import { CreateWorkOrder } from '../src/client/workspace-v2.tsx'
import { executionPatch, expectedRun, runLabel, StaffBoard, StaffForm } from '../src/client/workspace-staff.tsx'
import { canTakeOrder, isExperienceVersion, isSharedExperienceVersion, isStaffImpact, isStaffView, staffPath } from '../src/client/workspace-staff-response.ts'
import * as api from '../src/client/workspace-v2-api.ts'
import { MemberBadges } from '../src/client/workspace-group.tsx'
import type { StaffMemberView, StaffView } from '../src/core/workspace-staff.ts'
import type { ExperienceEvidence, ExperienceMaintenance } from '../src/core/workspace-experience.ts'
import type { V2WorkspaceView } from '../src/core/workspace-v2.ts'

const space = {id:'customer',name:'客户访谈',owner:'本人',goal:'准备访谈',createdAt:'2026-11-20'}
const view:V2WorkspaceView = {scope:'b',workspace:space,delegations:[],orders:[],sessions:[],decisions:[]}
const member = {id:'analyst',name:'研究员',brief:'研究使用体验',memberships:[{workspaceId:space.id,duty:'整理访谈'}]}
const global:StaffView = {scope:'b',members:[member],available:[],memories:[],received:[],shares:[]}
const local:StaffView = {...global,workspaceId:space.id,received:[{id:'g',staffId:member.id,text:'两种按钮容易混淆'}],memories:[
  {id:'m',staffId:member.id,workspaceId:space.id,text:'确认下一步',status:'active',version:1,at:'2026-11-20'},
]}
function card(staff:StaffView,workspace?:V2WorkspaceView) {
  vi.spyOn(api,'useV2Read').mockImplementation((path,valid)=>({data:path && valid(staff,path) ? staff : undefined,refresh:async()=>{},error:undefined}))
  return renderToStaticMarkup(<StaffBoard selected={member.id} workspace={workspace} spaces={[space]} select={()=>{}} openOrder={()=>{}}
    openMembership={()=>{}} assign={workspace ? ()=>{} : undefined}/>)
}
afterEach(()=>vi.restoreAllMocks())
it('validates the exact station for a roster and requires server counts and token before reset',()=>{
  expect(isStaffView(local,staffPath(space.id))).toBe(true)
  expect(isStaffView(global,staffPath(space.id))).toBe(false)
  expect(isStaffView(local,staffPath('other'))).toBe(false)
  expect(isStaffView({...local,received:[{}]},staffPath(space.id))).toBe(false)
  expect(isStaffImpact({scope:'b',impact:{token:'x',memories:1,shares:0,workspaceIds:['customer']}})).toBe(true)
  expect(isStaffImpact({scope:'b',impact:{token:'x',memories:1,workspaceIds:[]}})).toBe(false)
})
it('gives the global role card its membership list and whole-role reset',()=>{
  const html=card(global)
  expect(html).toContain('参与的工作区')
  expect(html).toContain('客户访谈')
  expect(html).toContain('重置全部记忆')
  expect(html).not.toContain('重置本区记忆')
})
it('shows the evidence reference on global growth records from legacy orders',()=>{
  const memory = {...local.memories[0]!,workspaceId:undefined,
    evidence:[{kind:'order' as const,id:'T-0001',version:'2026-11-20T08:00:00.000Z'}]}
  const html = card({...global,memories:[memory]})
  expect(html).toContain('来源工单')
  expect(html).toContain('来源编号 · T-0001 · 来源版本 2026-11-20T08:00:00.000Z')
})
it('shows the local duty, granted excerpt, and limited reset on the same card',()=>{
  const inherited = {...local.memories[0]!,id:'global-staff',workspaceId:undefined,text:'全局幕僚专属经验'}
  const html=card({...local,memories:[...local.memories,inherited]},view)
  for(const text of ['研究员','整理访谈','成长记录','确认下一步','两种按钮容易混淆','交给这位幕僚','共享经验','重置本区记忆']) expect(html).toContain(text)
  expect(html).not.toContain(inherited.text)
  expect(html).not.toContain('重置全部记忆')
  expect(card({...global,memories:[inherited]})).toContain(inherited.text)
})

it('reads and manages shared experience from a dedicated workspace projection',()=>{
  const common = {id:'common',audience:'shared',workspaceId:space.id,text:'复述访谈决定',status:'active',version:2,at:'2026-11-24',
    situation:'访谈收尾',taskTypes:['访谈'],evidence:[{kind:'owner',id:'message-id',quote:'以后要复述访谈决定'}]} as const
  const current = {...common,evidence:[...common.evidence],taskTypes:[...common.taskTypes],
    impact:{tasks:3,adopted:1,correctedAgain:1,misapplied:0,changed:0,firstPass:1,unknown:1}}
  const staff: StaffView = {...local,members:[],memories:[],received:[],
    sharedExperiences:[current,{...current,id:'candidate',status:'proposed',text:'访谈前复述提纲'},
      {...current,id:'retired',status:'retired',text:'旧的访谈安排',reason:'交接已统一',previousVersions:[1]},
      {...current,id:'inherited',workspaceId:undefined,text:'统一全局命名'}],
    sharedReceived:[{id:'borrowed',text:'获准参考实例',purpose:'编写访谈提纲'}]}
  const path = staffPath(space.id,true)
  expect(isStaffView(staff,path)).toBe(true)
  const read = vi.spyOn(api,'useV2Read').mockImplementation((resource,valid)=>({data:resource && valid(staff,resource) ? staff : undefined,refresh:async()=>{},error:undefined}))
  const html = renderToStaticMarkup(<StaffBoard workspace={view} experience spaces={[space]} select={()=>{}}
    openOrder={()=>{}} openMembership={()=>{}} openGlobal={()=>{}}/>)
  expect(read).toHaveBeenCalledWith(path,isStaffView,10000)
  for (const text of ['重复纠正率 1/3','错误套用率 0/3','本区共同经验','复述访谈决定','以后要复述访谈决定','任务类型 · 访谈','添加共同经验','已停用','交接已统一','历史版本',
    '全局共同经验','统一全局命名','到「我的幕僚」管理','获准参考实例','获准借入 · 只读','编写访谈提纲']) expect(html).toContain(text)
  // Candidates and the manual organizer have ended: an older host's candidate is not shown.
  for (const text of ['现在整理','待采纳','访谈前复述提纲','>采纳<']) expect(html).not.toContain(text)
  expect(html.match(/>更正<\/button>/g)).toHaveLength(1)
  expect(html).not.toContain(member.name)
  expect(html).not.toContain(local.memories[0]!.text)
  expect(html).not.toContain(local.received[0]!.text)
  expect(isStaffView({...staff,memories:local.memories},path)).toBe(false)
  expect(isStaffView({...staff,received:local.received},path)).toBe(false)
  expect(isStaffView({...staff,retiredMemories:[{...local.memories[0]!,audience:'staff',status:'retired'}]},path)).toBe(false)
  expect(isSharedExperienceVersion({scope:'b',memory:current})).toBe(true)
  expect(isSharedExperienceVersion({scope:'b',memory:{...local.memories[0]!,audience:'staff'}})).toBe(false)
})

it('shows the organizer\'s own reasons, hides candidates and review flags, and leaves paused, expired and retired records manageable',()=>{
  const expiresAt = '2026-11-25T16:00:00.000Z'
  const maintenance = (action:ExperienceMaintenance['action'],actor:ExperienceMaintenance['actor'],reason?:string) => ({action,actor,at:expiresAt,reason})
  const artifact: ExperienceEvidence = {kind:'artifact',id:'source-1',workspaceId:space.id,orderId:'first',resultId:'result-first',
    fileId:'quote-1',version:'revision-1',quote:'是按段号引用'}
  const second: ExperienceEvidence = {...artifact,id:'source-2',orderId:'second',quote:'是按行号引用'}
  const record = {...local.memories[0]!,audience:'staff' as const,version:2}
  const staff: StaffView = {...local,timeZone:'Asia/Shanghai',memories:[
    {...record,text:'已经核实的做法',maintenance:maintenance('accept','system','两次交付都按时间戳复核过引文'),evidence:[artifact]},
    {...record,id:'candidate',status:'proposed',text:'还在核对的做法',pendingReason:'另一场访谈的同类结果'},
    {...record,id:'undecided',status:'proposed',text:'刚提出的做法'},
    {...record,id:'old',text:'很少提供的做法',reviewSuggested:true,maintenance:maintenance('accept','manual')},
    {...record,id:'flagged',text:'与主人原话重复的做法',reviewSuggested:true,reviewNote:{at:expiresAt,reason:'和主人记下的那条说的是同一件事'}},
    {...record,id:'corrected',text:'本次采用段号',previousVersions:[1],maintenance:maintenance('revise','system','按新规范更正')},
    {...record,id:'replacement',text:'稍后确认的新摘录方式',replacementPending:true},
  ],retiredMemories:[
    {...record,id:'paused',status:'retired',text:'有争议的引用方式',conflict:[artifact,second],
      previousVersions:[1],maintenance:maintenance('pause','system')},
    {...record,id:'expired',status:'retired',text:'试行期旧规则',expiresAt,maintenance:maintenance('expire','system','到达有效期')},
    {...record,id:'dropped',status:'retired',text:'一次测试的计数',previousVersions:[1],
      maintenance:maintenance('retire','system','一次性的测试计数，需要时可重读测试输出')},
  ]}
  const html = card(staff,view)
  expect(html).not.toContain('独立工单')
  for (const text of ['还在核对的做法','刚提出的做法','还缺：','下次整理时再判断','待采纳','建议复核','仍可使用','>采纳<'])
    expect(html).not.toContain(text)
  for (const text of ['自动采纳','两次交付都按时间戳复核过引文','手动采纳','很少提供的做法','与主人原话重复的做法','自动停用','一次性的测试计数，需要时可重读测试输出','恢复停用前的版本','自动更正','按新规范更正','历史版本',
    '暂停使用 · 待裁决','查看冲突依据','确认停用','是按段号引用','是按行号引用','查看交付原件','自动过期','更新期限','到达有效期',
    '来源已更新 · 暂停使用','正在核对替代材料及适用范围。',
    'dateTime="2026-11-25T16:00:00.000Z">2026-11-25</time> 当天结束']) expect(html).toContain(text)
  const path = staffPath(space.id)
  expect(isStaffView(staff,path)).toBe(true)
  expect(isStaffView({...staff,timeZone:'invalid/time-zone'},path)).toBe(false)
  expect(isStaffView({...staff,memories:[{...record,pendingReason:3 as unknown as string}]},path)).toBe(false)
  expect(isStaffView({...staff,memories:[{...record,reviewNote:{at:'昨天',reason:'x'}}]},path)).toBe(false)
  expect(isStaffView({...staff,memories:[{...record,maintenance:{action:'accept',actor:'unknown',at:expiresAt}}]},path)).toBe(false)
  expect(isExperienceVersion({scope:'b',memory:staff.retiredMemories?.[0]})).toBe(true)
  expect(isExperienceVersion({scope:'b',memory:{...record,expiresAt:'昨天晚上'}})).toBe(false)
})

it('offers the approved ten objects and seven colors with a static saved portrait in the owner view',()=>{
  const portrait = {shape:'fan',color:'violet'} as const
  const saved = {...member,portrait}
  expect(isStaffView({...global,members:[{...saved,portrait:{shape:'bird',color:'violet'}}]},staffPath())).toBe(false)
  const summary = card({...global,members:[saved]})
  expect(summary).toContain('data-shape="fan" data-color="violet"')
  expect(summary).toContain('更换头像')
  expect(card({...local,members:[saved]},view)).not.toContain('更换头像')
  const picker = renderToStaticMarkup(<StaffPortraitPicker member={saved} busy={false} close={()=>{}} save={()=>{}}/>)
  expect(picker.match(/type="radio"/g)).toHaveLength(17)
  expect(picker.match(/checked=""/g)).toHaveLength(2)
  for(const label of ['折扇','指南针','双叶书签','纸飞机','钴蓝','莓红','鸢紫','恢复默认头像','保存头像','预览动效']) expect(picker).toContain(label)
})

it('edits execution separately from duties and reads back configured and inherited models',()=>{
  const own: StaffMemberView = {...member,id:'liuyao',name:'六爻卦师',homeWorkspaceId:space.id,model:'openai-codex/gpt-6.1-sol',reasoningEffort:'high'}
  expect(runLabel(own)).toBe('执行：DSH · openai-codex/gpt-6.1-sol（思考深度 high）')
  expect(runLabel({executor:'codex'})).toBe('执行：Codex（模型以它自己的配置为准）')
  expect(runLabel({})).toBe('执行：DSH · 沿用接口人的模型')
  const staff:StaffView = {...local,members:[own,member]}
  vi.spyOn(api,'useV2Read').mockImplementation((path,valid)=>({data:path && valid(staff,path) ? staff : undefined,refresh:async()=>{},error:undefined}))
  const detail = renderToStaticMarkup(<StaffBoard selected={own.id} workspace={view} spaces={[space]} select={()=>{}} openOrder={()=>{}} openMembership={()=>{}}/>)
  expect(detail).toContain('执行：DSH · openai-codex/gpt-6.1-sol（思考深度 high）')
  const form = (action:'create'|'edit'|'execution',who?:StaffMemberView,workspace?:V2WorkspaceView) => renderToStaticMarkup(
    <StaffForm operation={{action}} member={who} view={workspace ? staff : global} spaces={[space]} workspace={workspace}
      path={staffPath(workspace?.workspace.id)} busy={false} close={()=>{}} save={async()=>true}/>)
  for (const html of [form('create'),form('create',undefined,view),form('execution',own,view),form('execution',member),form('execution',member,view)]) {
    expect(html).toContain('由谁执行')
    expect(html).toContain('>Codex</option>')
    expect(html).toContain('aria-label="基础模型（Base Model）"')
    expect(html).toContain('沿用接口人模型')
    expect(html).not.toContain('value="remote"')
  }
  expect(form('execution',own,view)).toContain('仅适用于本工作区')
  expect(form('execution',own,view)).toContain('value="high" selected=""')
  expect(form('edit',own,view)).not.toContain('由谁执行')
  const native = {...member,native:true,effectiveModel:'test/one',effectiveReasoningEffort:'low',modelSource:'跟随接口人'}
  const globalForm = form('execution',native,view)
  expect(globalForm).toContain('适用于这位幕僚参与的所有工作区')
  expect(globalForm).toContain('保存全局执行设置')
  expect(globalForm).toContain('value="remote"')
  expect(globalForm).not.toContain('test/one')
  expect(globalForm).not.toContain('name="brief"')
  for (const html of [card({...global,members:[native]}),card({...local,members:[native]},view)]) {
    expect(html).toContain('编辑全局执行设置')
    expect(html).toContain('执行：DSH · test/one（思考深度 low） · 来源：跟随接口人')
  }
  for (const executor of ['claude-code','codex','remote'] as const) {
    const html = form('execution',{...native,executor,model:'hidden/model'})
    // A DSH provider/model kept across the switch is never offered as the coding tool's model.
    expect(html).not.toContain('hidden/model')
    if (executor === 'remote') {
      expect(html).toContain('不使用这里的 DSH 模型设置')
      expect(html).not.toContain('aria-label="思考深度"')
    } else {
      expect(html).toContain('aria-label="模型"')
      expect(html).toContain('<option value="" selected="">跟随该设备配置</option>')
    }
  }
})

it('keeps unsupported historical executors visible but read-only without blocking other members',()=>{
  for (const executor of ['legacy-runner','remote','constructor']) {
    const roster = {...global,members:[{...member,unknownExecutor:executor},{...member,id:'another'}]}
    expect(isStaffView(roster,staffPath())).toBe(true)
    const html = card(roster)
    expect(html).toContain(`执行：${executor}（暂不支持此执行器，执行设置只读）`)
    expect(html).not.toContain('编辑全局执行设置')
    expect(html).toContain('编辑职责')
  }
})

it('guards the edit with configured values from opening, not inherited effective values',()=>{
  expect(expectedRun({...member,effectiveModel:'test/a',effectiveReasoningEffort:'high'}))
    .toEqual({executor:'dsh',model:'',reasoningEffort:''})
  expect(expectedRun({...member,executor:'codex',model:'test/b',reasoningEffort:'low'}))
    .toEqual({executor:'codex',model:'test/b',reasoningEffort:'low'})
})

it('sends only execution changes, including explicit clears, never hidden draft values',()=>{
  const saved = {...member,model:'test/a',reasoningEffort:'high'}
  const same = {model:'test/a',effort:'high'}
  expect(executionPatch(saved,'dsh',same)).toEqual({})
  expect(executionPatch(saved,'dsh',{...same,effort:''})).toEqual({reasoningEffort:''})
  expect(executionPatch(saved,'dsh',{model:'',effort:''})).toEqual({model:''})
  expect(executionPatch(saved,'dsh',{...same,model:'test/b'})).toEqual({model:'test/b',reasoningEffort:'high'})
  expect(executionPatch(saved,'codex',{model:'test/b',effort:'low'})).toEqual({executor:'codex'})
  expect(executionPatch({...saved,executor:'codex'},'dsh',same)).toEqual({executor:'dsh'})
  for (const invalid of [{executor:3},{executor:'remote'},{unknownExecutor:3},{executor:'dsh',unknownExecutor:'old'},{native:1},{model:3},{modelSource:{}},{effectiveReasoningEffort:[]}]) {
    expect(isStaffView({...global,members:[{...member,...invalid}]},staffPath())).toBe(false)
  }
})

it('每条规则单独开启观察，以适用任务和实际使用分别显示反馈分母',()=>{
  const observation=summarizeObservation('2026-11-01','2026-11-10',Array.from({length:10},(_,i)=>({
    orderId:String(i),sessionId:'s',traceId:'initial',difficulty:i<2?'simple':'complex',scope:'applicable',...i<2 && {delivered:true},
    reports:i<2 ? [{id:String(i),version:'v',assessment:'executed',finding:'列出了报价日期'}] : [],
  })))
  const html=card({...local,memories:[{...local.memories[0]!,observation}]},view)
  for (const text of ['送达覆盖 2/10','未选中 8','已执行 2','适用任务反馈覆盖 2/10','实际使用反馈覆盖 2/2',
    '未知 8','重复纠正率 0/2','错误套用率 0/2','停止并清除观察','永久清除','逐单核对成果与反馈','列出了报价日期','复杂','再次纠正']) expect(html).toContain(text)
  expect(isStaffView({...local,memories:[{...local.memories[0]!,observation:{...observation,tasks:[{}]}}]},staffPath(space.id))).toBe(false)
})

it('keeps location separate from the executor and scopes device choices to workspace members',()=>{
  const device = {deviceId:'node1',name:'工作电脑',online:false}
  const location = {deviceId:device.deviceId,directory:'D:\\projects\\team'}
  const own = {...member,homeWorkspaceId:space.id,location,deviceName:device.name,online:false}
  const data:StaffView = {...local,device,members:[own]}
  const run = {model:'',effort:''}
  expect(executionPatch(undefined,'dsh',run,location)).toEqual({location})
  expect(executionPatch(own,'dsh',run,location)).toEqual({})
  expect(executionPatch(own,'dsh',run,null)).toEqual({location:null})
  expect(executionPatch(own,'codex',run)).toEqual({executor:'codex'})
  expect(expectedRun(own)).toMatchObject({location,executor:'dsh'})
  expect(isStaffView({...data,device:{...device,online:'offline'}},staffPath(space.id))).toBe(false)
  expect(card(data,view)).not.toContain('交给这位幕僚')
  const form = (who?:StaffMemberView) => renderToStaticMarkup(
    <StaffForm operation={{action:who?'execution':'create'}} member={who} view={data} spaces={[space]} workspace={view}
      path={staffPath(space.id)} busy={false} close={()=>{}} save={async()=>true}/>)
  expect(form()).toContain('工作电脑 · 离线')
  expect(form(own)).toContain(location.directory)
  expect(form(member)).not.toContain('所在设备')
  expect(form({...member,homeWorkspaceId:space.id,executor:'codex'})).toContain('所在设备')
})

it('enables remote assignment only for an online node advertising order support in a roster group',()=>{
  const own = {...member,homeWorkspaceId:space.id,deviceName:'项目电脑',location:{deviceId:'n',directory:'/work/demo'},online:true,orders:true}
  const data = {...local,members:[own]}
  expect(canTakeOrder(own)).toBe(true)
  expect(canTakeOrder({})).toBe(true)
  expect(canTakeOrder({...own,online:false})).toBe(false)
  expect(canTakeOrder({...own,orders:undefined})).toBe(false)
  expect(isStaffView({...data,members:[{...own,orders:'yes'}]},staffPath(space.id))).toBe(false)
  expect(card(data,view)).toContain('交给这位幕僚')
  const form = (inSession?:string) => renderToStaticMarkup(
    <CreateWorkOrder staff={own} view={{...view,sessions:[{id:'legacy',workspaceId:space.id,title:'旧会话',kind:'group',executor:'dsh',delegationIds:[],closed:false,createdAt:space.createdAt}]}}
      inSession={inSession} close={()=>{}} done={async()=>{}}/>)
  expect(form()).toContain('执行设备 · 项目电脑')
  expect(form()).toContain('/work/demo')
  expect(form('legacy')).toContain('所选幕僚当前无法接单')
  own.online = false
  expect(form()).toContain('所选幕僚当前无法接单')
  expect(form()).toContain('disabled="">交给团队')
})

it('shows a removed device and an executor the node cannot run the same way as the group badge',()=>{
  const location = {deviceId:'n',directory:'/work/demo'}
  const coding = {...member,native:true,executor:'codex' as const,deviceName:'项目电脑',location,online:true,orders:true}
  const badge = (row:StaffMemberView) => renderToStaticMarkup(<MemberBadges member={{admin:false,kind:row.executor === 'codex' ? 'codex' : 'dsh',
    location:row.location,deviceName:row.deviceName,online:row.online,orders:row.orders,removed:row.removed,coding:row.coding}}/>)
  const html = card({...local,members:[coding]},view)
  expect(html).toContain('项目电脑 · 需更新节点插件')
  expect(html).not.toContain('交给这位幕僚')
  expect(badge(coding)).toContain('项目电脑 · 需更新节点插件')
  expect(badge(coding)).not.toContain('仅讨论')
  const removed = {...member,location,online:false,orders:false,removed:true}
  expect(card({...local,members:[removed]},view)).toContain('工作节点 · 设备已移除')
  expect(badge(removed)).toContain('工作节点 · 设备已移除')
  const list = renderToStaticMarkup(<StaffBoard workspace={view} spaces={[space]} select={()=>{}} openOrder={()=>{}} openMembership={()=>{}}/>)
  expect(list).toContain('工作节点 · 设备已移除')
  expect(isStaffView({...local,members:[{...removed,removed:'yes'}]},staffPath(space.id))).toBe(false)
})

it('binds a global member in only the selected workspace and checks each node for CLI support',()=>{
  const first = {deviceId:'desk-1',name:'书房电脑',online:true,orders:true}
  const second = {deviceId:'desk-2',name:'项目电脑',online:true,orders:true,coding:true,files:true}
  const location = {deviceId:second.deviceId,directory:'/projects/customer'}
  const who = {...member,native:true,executor:'claude-code' as const,location,online:true,orders:true,coding:true}
  const data = {...local,device:first,devices:[first,second],members:[who]}
  const form = (action:'execution'|'location',selected:StaffMemberView=who) => renderToStaticMarkup(
    <StaffForm operation={{action}} member={selected} view={data} spaces={[space]} workspace={view}
      path={staffPath(space.id)} busy={false} close={()=>{}} save={async()=>true}/>)
  expect(card(data,view)).toContain('设置本区所在设备')
  expect(card({...global,members:[member]})).not.toContain('设置本区所在设备')
  const ssh = {...who,executor:'remote' as const}
  expect(card({...data,members:[ssh]},view)).toContain('清除本区工作节点')
  expect(card({...data,members:[{...ssh,location:undefined}]},view)).not.toContain('清除本区工作节点')
  expect(form('location',ssh)).toContain('保存后将清除本区工作节点')
  expect(form('location',ssh)).not.toContain('设备上的项目目录')
  expect(form('location',ssh)).not.toContain('disabled=""')
  expect(expectedRun(who,false)).not.toHaveProperty('location')
  expect(expectedRun(who)).toMatchObject({location})
  expect(form('execution')).not.toContain(location.directory)
  expect(form('execution')).not.toContain('所在设备')
  const localForm = form('location')
  for (const text of ['保存本区所在设备','书房电脑 · 需更新节点插件','项目电脑',location.directory,'安装并登录 Claude Code','512 KiB']) expect(localForm).toContain(text)
  // The placement on a node carries this workspace's own executor; an older node keeps what is saved.
  expect(localForm.indexOf('所在设备')).toBeLessThan(localForm.indexOf('由谁执行'))
  expect(localForm).toContain('请升级这台设备的 SuperHub 后再选')
  expect(localForm).toMatch(/<select disabled="" required=""><option value="claude-code" selected="">Claude Code<\/option><\/select>/)
  expect(form('location',{...who,location:{...location,deviceId:first.deviceId}})).toContain('请先更新节点插件')
  expect(form('location',{...who,location:{...location,deviceId:'gone'}})).toContain('设备已移除，请重新选择')
  expect(canTakeOrder(who)).toBe(true)
  expect(canTakeOrder({...who,coding:false})).toBe(false)
  expect(isStaffView(data,staffPath(space.id))).toBe(true)
  for (const devices of [[first,first],[first,{...second,coding:'true'}],false]) {
    expect(isStaffView({...data,devices},staffPath(space.id))).toBe(false)
  }
})
