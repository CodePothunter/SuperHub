import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import * as client from '../src/client/workspace-v2-api.ts'
import { isOrderOriginal } from '../src/client/workspace-v2-response.ts'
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
  expect(render(false,{...remote,liaisonTools:{...liaisonTools,guardInstalled:false}})).toContain('执行守卫未启用')
  for (const mobile of [render(false, remote), render(false)]) {
    expect(mobile).toContain('我的幕僚')
    expect(mobile).toContain('local/model')
    expect(mobile).toContain('Asia/Shanghai')
    expect(mobile).toContain('保存团队设置')
    expect(mobile).toContain('保存时间与提醒')
    expect(mobile).toContain('https://push.example/topic')
    expect(mobile).toContain('查看诊断')
    expect(mobile).toContain('href="/logout"')
    expect(mobile).toContain('在电脑上的 DSH 里')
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
