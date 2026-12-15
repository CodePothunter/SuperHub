import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import * as client from '../src/client/workspace-v2-api.ts'
import { isMemoryList, isMemoryReceipt, isMemorySource, isOrderOriginal } from '../src/client/workspace-v2-response.ts'
import { SETTINGS_GROUPS, SETTINGS_SECTIONS } from '../src/client/workspace-settings-sections.ts'
import { isWorkspaceSettings, WorkspaceSettings } from '../src/client/workspace-settings.tsx'

const safe = {scope:'brain', timeZone:'Asia/Shanghai', concurrency:2, activeModel:'local/model'}
const liaisonTools = {guardInstalled:true, requestAudit:'unavailable', boundary:'llm/stream-before-adapter', sessions:[
  {sessionId:'liaison',maskedGlobal:[],maskFailed:[],registeredDenied:null},
]}
/** 手机密码入口拿到的：主人在任一入口都能改的字段，没有 admin。 */
const remote = {...safe, liaisonModel:'', liaisonReasoningEffort:'', notifyUrl:'https://push.example/topic', liaisonTools}
const desktop = {...remote, admin:{staff:[{id:'editor',name:'项目编辑',executor:'dsh',brief:'负责核对文稿。'}],settings:{
  timeZone:safe.timeZone, concurrency:safe.concurrency, brain:'/example/private-brain', git:true, dev:false, notifyUrl:remote.notifyUrl,
  mobile:{enabled:true, port:20000, host:'127.0.0.1', running:true, hasPassword:true, addresses:['http://127.0.0.1:20000']},
  liaisonTools,
}}}
function render(configure:boolean, value:typeof remote = desktop) {
  vi.spyOn(client, 'useV2Read').mockImplementation((path,valid) => ({
    data: path && valid(value,path) ? value : undefined, error:undefined, refresh:async () => {},
  }))
  return renderToStaticMarkup(<WorkspaceSettings configure={configure} openStaff={()=>{}} openConnectors={()=>{}}
    reloadBrain={async () => {}} section="team" selectSection={()=>{}}/>)
}
afterEach(() => vi.restoreAllMocks())
it('can read only the current runtime settings or its properly formed admin detail', () => {
  expect(isWorkspaceSettings(safe)).toBe(true)
  expect(isWorkspaceSettings(remote)).toBe(true)
  expect(isWorkspaceSettings(desktop)).toBe(true)
  expect(isWorkspaceSettings({...remote,notifyUrl:1})).toBe(false)
  const reminders={quietFrom:'23:00',quietUntil:'06:00',digestMinutes:30,dailyLimit:0,urgentDuringQuiet:true}
  expect(isWorkspaceSettings({...remote,reminders})).toBe(true)
  expect(isWorkspaceSettings({...remote,reminders:{...reminders,digestMinutes:-1}})).toBe(false)
  expect(isWorkspaceSettings({...remote,backgroundModels:{quick:{model:'deepseek/flash',effort:'low'},review:{model:'zhipu/glm'}}})).toBe(true)
  expect(isWorkspaceSettings({...remote,backgroundModels:{nightly:{model:'a/b'}}})).toBe(false)
  expect(isWorkspaceSettings({...remote,backgroundModels:{quick:{model:1}}})).toBe(false)
  expect(isWorkspaceSettings({...remote,liaisonTools:{...liaisonTools,sessions:[{sessionId:'x'}]}})).toBe(false)
  expect(isWorkspaceSettings({...remote,liaisonTools:{...liaisonTools,guardInstalled:'false'}})).toBe(false)
  expect(isWorkspaceSettings({...remote,liaisonTools:{...liaisonTools,requestAudit:'unknown'}})).toBe(false)
  expect(isWorkspaceSettings({...desktop,concurrency:5})).toBe(false)
  expect(isWorkspaceSettings({...desktop,admin:{...desktop.admin,settings:{...desktop.admin.settings,git:'yes'}}})).toBe(false)
  expect(isWorkspaceSettings({...desktop,admin:{...desktop.admin,settings:{
    ...desktop.admin.settings,mobile:{...desktop.admin.settings.mobile,host:undefined},
  }}})).toBe(false)
  expect(isWorkspaceSettings({...safe,scope:undefined})).toBe(false)
  expect(isWorkspaceSettings({...safe,admin:{...desktop.admin,staff:[{...desktop.admin.staff[0],brief:undefined}]}})).toBe(false)
})
it('lets the password entry edit team and reminder settings but keeps entry and host settings on the desktop', () => {
  const admin = render(true)
  expect(admin).toContain('我的幕僚')
  expect(admin).toContain('/example/private-brain')
  expect(admin).toContain('保存团队设置')
  expect(admin).toContain('查看诊断')
  expect(admin).toContain('执行守卫已启用')
  expect(admin).toContain('更换手机密码')
  expect(admin).toContain('切换第二大脑')
  expect(admin).toContain('aria-current="page"')
  expect(admin).toContain('管理工作节点')
  expect(admin).toContain('改作工作节点')
  expect(render(false,{...remote,liaisonTools:{...liaisonTools,guardInstalled:false}})).toContain('执行守卫未启用')
  for (const mobile of [render(false, remote), render(false)]) {
    expect(mobile).toContain('我的幕僚')
    expect(mobile).toContain('local/model')
    expect(mobile).toContain('Asia/Shanghai')
    expect(mobile).toContain('保存团队设置')
    for (const name of ['快速判断','提取与摘要','整合','审查']) {
      expect(mobile).toContain(`aria-label="${name}模型"`)
      expect(mobile).toContain(`aria-label="${name}思考深度"`)
    }
    expect(mobile).toContain('>沿用接口人模型<')
    expect(mobile).toContain('建议：轻量快速模型')
    expect(mobile).toContain('建议：中等性能模型')
    expect(mobile.match(/建议：强模型/g)).toHaveLength(2)
    expect(mobile).toContain('保存时间与提醒')
    for(const label of ['勿扰开始','勿扰结束','非紧急提醒频次','每日非紧急推送上限','勿扰期间仍提醒 15 分钟内到期的审批']) expect(mobile).toContain(label)
    expect(mobile).toContain('https://push.example/topic')
    expect(mobile).toContain('查看诊断')
    expect(mobile).toContain('href="/logout"')
    expect(mobile).toContain('在电脑上的 DSH 里')
    expect(mobile).toContain('管理工作节点')
    expect(mobile).not.toContain('改作工作节点')
    expect(mobile).not.toMatch(/项目编辑|private-brain|保存密码|保存手机访问|更换手机密码|>切换第二大脑<|name="port"|20000/)
  }
})
it('requires the original message to come from the opened work order and preserves a partial source', () => {
  const path = '/v2/workspaces/a/orders/b/original'
  const saved = {scope:'brain',workspaceId:'a',orderId:'b',original:{text:'当时的原话',complete:false}}
  expect(isOrderOriginal(saved,path)).toBe(true)
  expect(isOrderOriginal({...saved,orderId:'c'},path)).toBe(false)
  expect(isOrderOriginal({...saved,workspaceId:'other'},path)).toBe(false)
  expect(isOrderOriginal({...saved,original:{text:'丢失来源'}},path)).toBe(false)
})

/** 记忆页：合成的虚构数据（字帖、练字），不碰真实脑。 */
const memoryRow = {factId:'f1', revision:2, kind:'state', topic:'字帖', text:'主人有一本青岚谱字帖', observedAt:'2026-12-01T08:00:00.000Z',
  workspaceId:'ws-health', workspaceName:'健康区', readersLabel:'接口人和「健康区」的 DSH 成员能用（不含检索官）', status:'active',
  limit:{exclude:['staff:retriever']}, limitNames:{exclude:[{key:'staff:retriever',name:'检索官'}]},
  sources:[{sourceId:'liaison:r1', channel:'liaison', revision:'r1'}]}
const memoryList = {scope:'brain', epoch:4, items:[memoryRow], workspaces:[{id:'ws-health',name:'健康区',archived:false},{id:'ws-old',name:'旧区',archived:true}],
  members:[{id:'retriever',name:'检索官',kind:'dsh',workspaceIds:['ws-health']}], forgotten:[{fingerprintId:'fp1',kind:'state',at:'2026-12-02T08:00:00.000Z'}]}
function renderMemory(value: { scope: string } & Record<string, unknown>) {
  vi.spyOn(client, 'useV2Read').mockImplementation((path,valid) => ({
    data: path?.startsWith('/v2/memory') && valid(value,path) ? value : undefined, error:undefined, refresh:async () => {},
  }) as never)
  return renderToStaticMarkup(<WorkspaceSettings configure={false} openStaff={()=>{}} openConnectors={()=>{}}
    reloadBrain={async () => {}} section="memory" selectSection={()=>{}}/>)
}
it('puts 记忆 in the 工作区 group right after the team, the same entry on desktop and phone', () => {
  expect(SETTINGS_GROUPS.map(group => [group.title, group.ids])).toEqual([
    ['工作区',['team','memory','time','schedules']], ['连接与维护',['mobile','connectors','data']]])
  expect(SETTINGS_GROUPS.flatMap(group => group.ids).sort()).toEqual(SETTINGS_SECTIONS.map(entry => entry.id).sort())
  const html = renderMemory(memoryList)
  expect(html).toContain('>记忆<')
  expect(html).toContain('查看记忆「主人有一本青岚谱字帖」')
  expect(html).toContain('（不含检索官）')
  expect(html).toContain('健康区')
  expect(html).toContain('旧区（已归档）')
  expect(html).toContain('记住一件事')
  expect(html).toContain('重新记住')
  expect(html).not.toContain('正在读取记忆')
})
it('shows one quiet line when nothing is remembered and only accepts well-formed memory replies', () => {
  const empty = renderMemory({...memoryList, items:[], forgotten:[]})
  expect(empty).toContain('还没有记住你的私事。')
  expect(empty).not.toContain('aria-label="记忆"')
  expect(isMemoryList(memoryList)).toBe(true)
  expect(isMemoryList({...memoryList, items:[{...memoryRow, kind:'secret'}]})).toBe(false)
  expect(isMemoryList({...memoryList, members:[{...memoryList.members[0], kind:'shell'}]})).toBe(false)
  expect(isMemoryList({...memoryList, epoch:undefined})).toBe(false)
  expect(isMemorySource({scope:'brain', factId:'f1', originals:[{sourceId:'liaison:r1', channel:'liaison', text:'我有一本青岚谱字帖', quote:'青岚谱字帖', quoteStart:4, quoteEnd:9}]})).toBe(true)
  expect(isMemorySource({scope:'brain', factId:'f1', originals:[{sourceId:'liaison:r1', text:'缺频道'}]})).toBe(false)
  expect(isMemoryReceipt({scope:'brain', epoch:5, receipt:{action:'forget', epoch:5, fingerprintId:'fp2'}})).toBe(true)
  expect(isMemoryReceipt({scope:'brain', epoch:5, receipt:{action:'correct', epoch:5}, item:{...memoryRow, sources:undefined}})).toBe(false)
})
