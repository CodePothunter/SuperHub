import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { Schedule } from '../src/core/schedules.ts'
import { createProfileImportService } from '../src/dsh/assistant-import.ts'
import { CONNECTOR_STUDIO_FOLDER, privateBrainData } from '../src/dsh/brain-private.ts'
import type { ManagedConnectorMcp } from '../src/dsh/connector-studio-managed-mcp.ts'
import { ConnectorStudioStore } from '../src/dsh/connector-studio-store.ts'
import { createLiaisonConnectors } from '../src/dsh/liaison-connectors.ts'
import { createScheduledConnectors } from '../src/dsh/scheduled-connectors.ts'
import { WorkspaceV2Store, mutationKey } from '../src/dsh/workspace-v2-store.ts'
import { WorkspaceFollowup } from '../src/dsh/workspace-followup.ts'
import { SuperhubGoals } from '../src/dsh/superhub-goals.ts'

type Deps = Parameters<typeof createScheduledConnectors>[0]
type ModelInput = { previousDay:string; workspaces:{id:string}[]; pages:{text:string}[]; slot:string }
const cleanups: (() => void)[] = []
afterEach(() => {for (const clean of cleanups.splice(0).reverse()) clean()})
const signal = new AbortController().signal
const slot = '2027-01-01T10:00'
const quote = '林秋与我讨论了年末维护。'
const actualTask = '待办：样片送审后，还要对照维修清单补交两份履历。'
const discussion = '编号不清楚，需要团队商量送件顺序。'
const scope = 'test-brain'
const target = {id:'station',name:'样片维护',goal:'样片维护'}
const request = '每天十点看前一天的工作日志，整理资料，有需要时请样片维护组开单或商量。'
const select = (input: ModelInput) => !input.pages.length ? {read:{from:input.previousDay,tag:'日志'}} : {actions:[
  {kind:'profile',page:1,quote}, {kind:'order',workspaceId:target.id,page:1,quote:actualTask,title:'补交履历',brief:'对照维修清单补交两份履历。'},
  {kind:'session',workspaceId:target.id,page:1,quote:discussion,title:'送件顺序',brief:'讨论送件顺序。'},
]}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(),'scheduled-reader-'))
  cleanups.push(() => rmSync(root,{recursive:true,force:true}))
  let connected = '', signature = 'shape-v1', readOnly: boolean | undefined = true
  const fullName = () => 'mcp__' + connected + '__find_entries'
  const definition = () => ({name:fullName(),results:'content' as const,description:'查阅已有的记录。',inputSchema:{type:'object'}})
  const invoke = vi.fn<ManagedConnectorMcp['invoke']>(async call => {
    call.beforeDispatch()
    return {data:{structuredContent:{notes:[{id:'n1',text:quote},{id:'n2',text:actualTask},{id:'n3',text:discussion}]}},sensitive:[]}
  })
  const managed: ManagedConnectorMcp = {
    async ensure(entry) { connected = entry.connection }, disconnect() { connected = '' }, dispose() {},
    status: () => ({status:'connected',tools:[fullName()]}), catalog: () => ({connection:connected,tools:[definition()]}),
    async identify(c,t) { if (connected === c && t === fullName()) return connected },
    identifyUpstreamTool(c,t) {if (connected === c && t === fullName()) return {identity:connected,upstreamFingerprint:'raw'}},
    scheduledDefinition(c,t) {if (connected === c && t === fullName()) return {...definition(),signature,readOnly}},
    canReturnContent:() => true,invoke,
  }
  const store = new ConnectorStudioStore(root,{managedMcp:managed})
  cleanups.push(() => store.close())
  const bridge = createLiaisonConnectors(store,{loadAttachedSkill: async () => ({name:'日常笔记',source:'DSH',content:'按档案日期读取。'})},
    () => ({today:'2030-06-15',timeZone:'Asia/Shanghai'}))
  const connector = await store.create('create','打开日常记录')
  await store.registerMcp(connector.id,'connect',0,{name:'日常记录',url:'https://daily.example.com/mcp',authentication:'none'})
  const profiles = createProfileImportService({root,scope,goals:new SuperhubGoals(root,() => {}),organize:async () => ({items:[]})})
  cleanups.push(() => profiles.dispose())
  const submit = vi.fn(profiles.submitConnector)
  const assign = vi.fn(() => ({workspace:target,session:{id:'room-order',title:'送审'},delegation:{id:'order-1',title:'补交履历'}}))
  const send = vi.fn(async (_source: unknown, _key: string) => ({workspace:target,session:{id:'room-talk',title:'讨论顺序'},state:'sent'}))
  const decide = vi.fn<(input:ModelInput) => unknown | Promise<unknown>>(select)
  let current: Schedule
  const deps: Deps = {root,scope,timeZone:'Asia/Shanghai',store,bridge,schedule:() => current,
    model:() => ({provider:'local-fixture',model:'fixture'}),submit,
    workspaces:{followupsIn:()=>[],list:() => [target] as ReturnType<Deps['workspaces']['list']>} as unknown as Deps['workspaces'],
    routes:{assign,scheduledDialogue:send} as unknown as Deps['routes'],
    llm:() => ({listProviders:() => [],listModels:async () => [],resolveModelInfo:async () => ({}),async *stream(input) {
      const next = await decide(JSON.parse(input.messages[0]!.content[0]!.text))
      yield {type:'text-delta',text:JSON.stringify(next)}
    }})}
  const runner = createScheduledConnectors(deps)
  const pin = await runner.bindConnector(connector.id,'find_entries',signal)
  current = {id:'read-daily',title:'日常记录',by:'owner',enabled:true,content:'connector',when:'daily 10:00',createdAt:'2026-01-01T00:00:00Z',
    connector:{...pin,ownerMessageId:'message-original',ownerRequestId:'owner-request',instruction:request,outputs:['profile','order','session']}}
  const run = () => runner.runConnector(current,slot,signal)
  return {root,current,run,deps,create:() => createScheduledConnectors(deps),pin,store,managed,runner,invoke,decide,submit,assign,send,
    changeTool:(newSignature:string) => {signature = newSignature}, hint:(value:boolean|undefined) => {readOnly = value}}
}

it('reads the preceding local date, routes sourced items, and returns receipts only for committed destinations', async () => {
  const f = await fixture()
  const receipt = await f.run()
  expect(f.invoke).toHaveBeenCalledTimes(1)
  expect(f.invoke.mock.calls[0]![0].args).toEqual({from:'2026-12-31',tag:'日志'})
  expect(f.submit.mock.calls[0]![0]).toMatchObject({connectorId:f.pin.connectorId,receiptId:expect.stringMatching(/^run-/),text:quote,ownerRequest:request})
  expect(f.assign).toHaveBeenCalledTimes(1)
  expect(f.send).toHaveBeenCalledTimes(1)
  expect(receipt.profileImports[0]?.importId).toMatch(/^profile-/)
  expect(receipt.workspaces).toMatchObject([{id:'station',delegationId:'order-1'},{id:'station',sessionId:'room-talk'}])
  const folder = ['ops',CONNECTOR_STUDIO_FOLDER,'scheduled-slots']
  expect(privateBrainData(folder)).toBe(true)
  const dir = join(f.root,...folder)
  expect(readFileSync(join(dir,readdirSync(dir)[0]!),'utf8')).not.toContain(quote)
  expect(await f.create().runConnector(f.current,slot,signal)).toEqual(receipt)
  expect(f.invoke).toHaveBeenCalledTimes(1)
  expect(f.assign).toHaveBeenCalledTimes(1)
})

it.each([true, false])('waits for native tool discovery and rechecks the grant after a host restart (enabled %s)', async enabled => {
  const f = await fixture()
  const ready = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  f.managed.awaitConnected = async () => { waiting.resolve(); await ready.promise }
  const result = f.run()
  await waiting.promise
  expect(f.decide).not.toHaveBeenCalled()
  if (!enabled) f.store.disable(f.pin.connectorId,'disable-during-discovery')
  ready.resolve()
  if (enabled) await expect(result).resolves.toMatchObject({profileImports:[{importId:expect.any(String)}]})
  else {
    await expect(result).rejects.toThrow()
    expect(f.invoke).not.toHaveBeenCalled()
  }
})

it('accepts a multiline note in a structured MCP block and lets the model repair a copied quotation before any write', async () => {
  const f = await fixture()
  const note = '#日志/2026/12月31日\n山谷里起雾了。'
  f.invoke.mockImplementationOnce(async call => {
    call.beforeDispatch()
    return {data:{content:[{type:'text',text:'找到一篇记录。'}],structuredContent:{note}},sensitive:[]}
  })
  f.decide.mockReturnValueOnce({read:{day:'2026-12-31'}})
    .mockReturnValueOnce({actions:[{kind:'profile',page:1,quote:'未经证实的改写'}]})
    .mockReturnValueOnce({actions:[{kind:'profile',page:1,quote:note}]})
  await expect(f.run()).resolves.toMatchObject({profileImports:[{importId:expect.any(String)}]})
  expect(f.invoke).toHaveBeenCalledOnce()
  expect(f.submit).toHaveBeenCalledOnce()
  expect(f.submit.mock.calls[0]![0].text).toBe(note)
})

it('resumes only the unfinished destination after a failed handoff without re-reading or duplicating the profile and order', async () => {
  const f = await fixture()
  f.send.mockResolvedValueOnce({workspace:target,session:{id:'room-talk',title:'讨论顺序'},state:'pending'})
  await expect(f.run()).rejects.toThrow(/已经落下 2 项.*未确认送达/)
  const receipt = await f.create().runConnector(f.current,slot,signal)
  expect(receipt.workspaces).toHaveLength(2)
  expect(f.invoke).toHaveBeenCalledTimes(1)
  expect(f.submit).toHaveBeenCalledTimes(1)
  expect(f.assign).toHaveBeenCalledTimes(1)
  expect(f.send.mock.calls[0]![1]).toEqual(f.send.mock.calls[1]![1])
})

it('replays a fully committed slot after service revocation without contacting the provider again', async () => {
  const f = await fixture()
  const receipt = await f.run()
  f.store.disable(f.pin.connectorId, 'revoke-after-completion')
  await expect(f.create().runConnector(f.current,slot,signal)).resolves.toEqual(receipt)
  expect(f.invoke).toHaveBeenCalledOnce()
  expect(f.submit).toHaveBeenCalledOnce()
  expect(f.assign).toHaveBeenCalledOnce()
  expect(f.send).toHaveBeenCalledOnce()
  f.current.enabled = false
  await expect(f.run()).rejects.toThrow('已更改')
})

it('retries a failed dispatched read when its pinned MCP definition explicitly declares read-only', async () => {
  const f = await fixture()
  f.invoke.mockImplementationOnce(async call => { call.beforeDispatch(); throw new Error('temporary service failure') })
  await expect(f.run()).rejects.toThrow('读取未成功')
  expect(f.store.view(f.pin.connectorId)).toMatchObject({lastRun:{status:'failed'}})
  expect(f.store.view(f.pin.connectorId).pendingWrites).toBeUndefined()
  await expect(f.run()).resolves.toMatchObject({profileImports:[{importId:expect.any(String)}]})
  expect(f.invoke).toHaveBeenCalledTimes(2)
  expect(f.submit).toHaveBeenCalledOnce()
})

it('retains the uncertain-write receipt when a pinned tool has no read-only declaration', async () => {
  const f = await fixture()
  f.hint(undefined)
  f.current.connector = {...f.current.connector!, ...await f.runner.bindConnector(f.pin.connectorId,f.pin.tool,signal)}
  f.invoke.mockImplementationOnce(async call => { call.beforeDispatch(); throw new Error('temporary service failure') })
  await expect(f.run()).rejects.toThrow('读取未成功')
  expect(f.store.view(f.pin.connectorId)).toMatchObject({lastRun:{status:'uncertain'},pendingWrites:[{status:'uncertain'}]})
  await expect(f.run()).rejects.toThrow('结果待核对')
  expect(f.invoke).toHaveBeenCalledOnce()
  expect(f.submit).not.toHaveBeenCalled()
})

it('handles pagination and a real empty result without creating work', async () => {
  const f = await fixture()
  f.decide.mockImplementation(input => input.pages.length < 2 ? {read:{from:input.previousDay,cursor:input.pages.length}} : {actions:[]})
  const result = await f.run()
  expect(result.text).toContain('2 页')
  expect(result.text).toContain('没有需要分发')
  expect(result.workspaces).toEqual([])
  expect(result.profileImports).toEqual([])
  expect(f.invoke).toHaveBeenCalledTimes(2)
  expect(f.submit).not.toHaveBeenCalled()
})

it('retains the verified original of a matching non-actionable entry in private imports when the owner asks to import the journal', async () => {
  const f = await fixture()
  const original = '今天在山间数到了七种叶子。'
  f.current.connector!.instruction = '每天导入前一天的自然日志并给我小结。'
  f.current.connector!.outputs = ['profile']
  f.invoke.mockImplementationOnce(async call => {
    call.beforeDispatch()
    return {data:{structuredContent:{notes:[original]}},sensitive:[]}
  })
  f.decide.mockImplementation(input => input.pages.length ? {actions:[{kind:'profile',page:1,quote:original}],summary:'自然观察记录已收录。'} : {read:{day:input.previousDay}})
  const result = await f.run()
  expect(result.profileImports).toHaveLength(1)
  expect(result.summary).toBe('自然观察记录已收录。')
  expect(result.text).not.toContain(result.summary)
  const dir = join(f.root,'ops','profile-imports')
  expect(JSON.parse(readFileSync(join(dir,readdirSync(dir)[0]!),'utf8')).records[0]).toMatchObject({text:original,connector:{tool:f.pin.tool}})
  expect(f.assign).not.toHaveBeenCalled()
  expect(f.send).not.toHaveBeenCalled()
})

it('keeps partial completion visible if the service is revoked before a resumable delivery is retried', async () => {
  const f = await fixture()
  f.send.mockResolvedValueOnce({workspace:target,session:{id:'room-talk',title:'讨论顺序'},state:'pending'})
  await expect(f.run()).rejects.toThrow('已经落下 2 项')
  f.store.disable(f.pin.connectorId,'revoke-before-retry')
  await expect(f.run()).rejects.toThrow(/已经落下 2 项.*读取工具/)
  expect(f.invoke).toHaveBeenCalledTimes(1)
  expect(f.send).toHaveBeenCalledTimes(1)
})

it.each(['forged quote','destination','workspace','no read'] as const)('refuses a fabricated source or out-of-scope route before any writes (%s)', async which => {
  const f = await fixture()
  f.current.connector!.outputs = ['profile','order']
  f.decide.mockImplementation(input => !input.pages.length && which !== 'no read' ? {read:{from:input.previousDay}} : {
    actions:[{kind:which === 'destination' ? 'session' : 'order',page:1,quote:which === 'forged quote' ? '无此原句' : quote,
      title:'样片',brief:'核实样片',workspaceId:which === 'workspace' ? 'another-brain' : target.id}]})
  await expect(f.run()).rejects.toThrow('可核对的来源或获准去向')
  expect(f.assign).not.toHaveBeenCalled()
  expect(f.send).not.toHaveBeenCalled()
  expect(f.submit).not.toHaveBeenCalled()
})

it('rejects a connector or tool that changed before the slot, during planning, or after it was explicitly declared writable', async () => {
  const f = await fixture()
  f.changeTool('changed')
  await expect(f.run()).rejects.toThrow('已更改')
  f.changeTool('shape-v1')
  f.hint(false)
  await expect(f.runner.bindConnector(f.pin.connectorId,f.pin.tool,signal)).rejects.toThrow('读取工具')
  f.hint(undefined)
  f.decide.mockImplementation(async () => {f.store.disable(f.pin.connectorId,'disable'); return {read:{}}})
  await expect(f.run()).rejects.toThrow()
  expect(f.invoke).not.toHaveBeenCalled()
  expect(f.assign).not.toHaveBeenCalled()
})

it('stops before routing after the schedule was disabled during an actual read', async () => {
  const f = await fixture()
  f.invoke.mockImplementationOnce(async call => {
    call.beforeDispatch()
    f.current.enabled = false
    return {data:{structuredContent:{notes:[actualTask]}},sensitive:[]}
  })
  await expect(f.run()).rejects.toThrow('已更改')
  expect(f.invoke).toHaveBeenCalledTimes(1)
  expect(f.assign).not.toHaveBeenCalled()
  expect(f.submit).not.toHaveBeenCalled()
})

it('keeps the same destination across days and reordered pages, without swallowing a second item from the same entry', async () => {
  const f = await fixture()
  const another = '待办：请补齐片头名单。'
  const first = {id:'one',text:actualTask + another}
  const second = {id:'two',text:quote + discussion}
  let pages = [first,second]
  f.invoke.mockImplementation(async call => {
    call.beforeDispatch()
    return {data:{structuredContent:{notes:[pages[Number(call.args.cursor)]]}},sensitive:[]}
  })
  f.decide.mockImplementation(input => {
    if (input.pages.length < 2) return {read:{cursor:input.pages.length}}
    const [profile,order,talk] = select({...input}).actions!
    return {actions:[{...order,page:pages.indexOf(first)+1},{...order,page:pages.indexOf(first)+1,quote:another},
      {...profile,page:pages.indexOf(second)+1},{...talk,page:pages.indexOf(second)+1}]}
  })
  await f.run()
  pages = [second,first]
  await f.create().runConnector(f.current,'2027-01-12T10:00',signal)
  expect(f.assign).toHaveBeenCalledTimes(2)
  expect(f.send).toHaveBeenCalledOnce()
  expect(f.submit).toHaveBeenCalledOnce()
})

it('keeps ambiguous sources and suggestions for review, without dispatching work', async () => {
  const f = await fixture()
  const idea = '也许以后可以写篇文章。'
  f.invoke.mockImplementation(async call => {
    call.beforeDispatch()
    return {data:{structuredContent:{notes:[{text:actualTask},{id:'idea',text:idea}]}},sensitive:[]}
  })
  f.decide.mockImplementation(input => !input.pages.length ? {read:{}} :
    {actions:[{...select(input).actions![1],quote:idea},select(input).actions![1]]})
  expect((await f.run()).text).toContain('待核对')
  expect(f.assign).not.toHaveBeenCalled()
})

const item = '请研究员整理对照表'
const promised = '小舟答应周五给我索引资料。收到后，' + item + '。'
const evidence = '已收到小舟的索引资料，原文：甲对应 A，乙对应 B。'
async function daily(rosterGroups = false) {
  const f = await fixture()
  let board = new WorkspaceV2Store(f.root,scope,40,{rosterGroups})
  cleanups.push(() => board.dispose())
  const workspaceId = board.createWorkspace(mutationKey(['workspace'],{requestId:'new-space'}),{name:'档案'}).workspace.id
  f.current.connector = {...f.current.connector!,workspaceId,outputs:['order'],instruction:'每天读日志，明确交办才建工单。收到资料后请继续。'}
  const follow = vi.fn(async (key:string,text:string,id:string,order:string,handoff?:string) => {
    const state = rosterGroups ? board.groupFollow(key,text,id,order,handoff,undefined,'final') :
      board.queueFollow(key,text,id,order,undefined,handoff)
    const delegation = board.delegation(id,order)
    return {state,delegation,session:board.session(id,delegation.sessionId),workspace:board.workspace(id)}
  })
  vi.useFakeTimers({toFake:['Date']})
  cleanups.push(()=>vi.useRealTimers())
  const run = async (day:number, action?:Record<string,unknown>) => {
    const date = '2027-01-' + String(day).padStart(2,'0')
    vi.setSystemTime(new Date(date+'T02:00:00Z'))
    f.invoke.mockImplementation(async call => {
      call.beforeDispatch()
      return {data:{structuredContent:{notes:action ? [{id:action.entryId,created_at:'2027-01-04',text:action.quote,revision:day}] : []}},sensitive:[]}
    })
    f.decide.mockImplementation(input => !input.pages.length ? {read:{}} :
      {actions:action ? [{...action,workspaceId,page:1}] : []})
    const runner = createScheduledConnectors({...f.deps,workspaces:board,routes:{...f.deps.routes,follow} as Deps['routes']})
    return runner.runConnector(f.current,date+'T10:00',signal)
  }
  const wait = {kind:'order',entryId:'monday',item,quote:promised,title:'整理对照表',brief:'按收到的索引资料整理对照表。',
    wait:{person:'小舟',material:'索引资料',owner:'研究员',dueAt:'2027-01-08'}}
  const arrived = {kind:'received',entryId:'thursday',forEntry:'monday',item,quote:evidence}
  return {f,run,wait,arrived,follow,workspaceId,board:()=>board,
    restart(){board.dispose(); board = new WorkspaceV2Store(f.root,scope,40,{rosterGroups})},
    records:()=>board.followupsIn(workspaceId),
    friday:()=>new WorkspaceFollowup(board,async()=>({messages:[]}),()=>{},'Asia/Shanghai',()=>new Date('2027-01-08T02:00Z')).workspaceView(workspaceId)}
}

it('waits on the original order until actual matching material arrives, with one follow-up after restart', async () => {
  const d = await daily()
  const receipt = await d.run(4,d.wait)
  await d.run(4,d.wait)
  d.restart()
  await d.run(5,d.wait)
  expect(d.records()).toHaveLength(1)
  const order = d.records()[0]!.order
  expect(order).toMatchObject({id:receipt.workspaces[0]?.delegationId,status:'waiting',owner:'研究员'})
  expect(d.board().pendingStarts(order.sessionId)).toHaveLength(0)
  await d.run(6,{...d.arrived,quote:'尚未收到小舟的索引资料。'})
  expect(d.follow).not.toHaveBeenCalled()
  await d.run(7,d.arrived)
  d.restart()
  const friday = await d.run(8,d.arrived)
  expect(d.follow).toHaveBeenCalledOnce()
  expect(d.follow.mock.calls[0]![3]).toBe(order.id)
  expect(d.follow.mock.calls[0]![1]).toContain('甲对应 A')
  expect(d.friday().items).toHaveLength(0)
  expect(friday.summary ?? '').not.toContain('尚未收到')
  expect(d.records()[0]?.commitments[0]).toMatchObject({source:{kind:'connector',messageId:'monday'},
    condition:{history:[{event:'received',source:{messageId:'thursday'},quote:evidence}]}})
  expect(d.f.assign).not.toHaveBeenCalled()
})

it('shows one actionable due item and keeps waiting if the authorized read lacks matching evidence', async () => {
  const d = await daily()
  await d.run(4,d.wait)
  await d.run(6,{...d.arrived,quote:'已收到小舟的考勤资料。'})
  await d.run(7,{...d.arrived,quote:'已收到小明的索引资料。'})
  expect((await d.run(8)).summary).toContain('尚未收到')
  expect((await d.run(9)).summary ?? '').not.toContain('尚未收到')
  expect(d.friday().items).toMatchObject([{commitment:{dueState:'today',person:'小舟'}}])
  expect(d.follow).not.toHaveBeenCalled()
})

it('edits dates on the same commitment, retains evidence and stops after cancellation', async () => {
  const d = await daily()
  await d.run(4,d.wait)
  const revised = {...d.wait,quote:promised.replace('周五','下周一'),wait:{...d.wait.wait,dueAt:'2027-01-11'}}
  await d.run(5,revised)
  await d.run(6,d.wait)
  expect(d.friday().items).toMatchObject([{commitment:{dueAt:'2027-01-11',dueState:'upcoming'}}])
  await d.run(7,{kind:'cancel',entryId:'monday',item,quote:'取消“'+item+'”的安排。'})
  await d.run(8,d.arrived)
  expect(d.records()).toMatchObject([{order:{status:'closed'},commitments:[{condition:{history:[{event:'revised',quote:promised},{event:'cancelled'}]}}]}])
  expect(d.friday().total).toBe(0)
  expect(d.follow).not.toHaveBeenCalled()
})

it.each(['archive','disable','unbind'])('checks the live authorization before reading again (%s)', async action => {
  const d = await daily()
  await d.run(4,d.wait)
  if (action === 'archive') {
    d.board().act(mutationKey(['cancel'],{requestId:'cancel'}),d.workspaceId,d.records()[0]!.order.id,{action:'cancel'},new Date())
    expect(d.friday().total).toBe(0)
    d.board().archive(mutationKey(['archive'],{requestId:'archive'}),d.workspaceId)
  }
  if (action === 'disable') d.f.store.disable(d.f.pin.connectorId,'off')
  if (action === 'unbind') delete d.f.current.connector
  await expect(d.run(7,d.arrived)).rejects.toThrow()
  expect(d.f.invoke).toHaveBeenCalledOnce()
  expect(d.follow).not.toHaveBeenCalled()
})

it.each([true,false])('recovers a committed handoff after the sender is interrupted (roster %s)', async roster => {
  const d = await daily(roster)
  await d.run(4,d.wait)
  const sessionId = d.records()[0]!.order.sessionId
  const pending = () => roster ? d.board().pendingGroupStarts(sessionId) : d.board().pendingStarts(sessionId)
  expect(pending()).toHaveLength(0)
  const perform = d.follow.getMockImplementation()!
  d.follow.mockImplementationOnce(async (...args) => {
    await perform(...args)
    throw Error('lost acknowledgement')
  })
  await expect(d.run(7,d.arrived)).rejects.toThrow('lost acknowledgement')
  expect(pending()).toHaveLength(1)
  d.restart()
  await d.run(7,d.arrived)
  expect(pending()).toHaveLength(1)
  expect(d.friday().total).toBe(0)
  expect(d.f.invoke).toHaveBeenCalledTimes(2)
})

it('resolves a fresh roster handoff even though posting to the roster advances the order generation', async () => {
  const d = await daily(true)
  await d.run(4,d.wait)
  const result = await d.run(7,d.arrived)
  expect(result.summary).toContain('交回原会话')
  expect(d.friday().total).toBe(0)
  expect(d.board().pendingGroupStarts()).toHaveLength(1)
})

it('does not authorize an arrival from an unrelated source ID, a similar name, or a different owner authorization', async () => {
  const d = await daily()
  await d.run(4,d.wait)
  await d.run(5,{...d.arrived,forEntry:'elsewhere'})
  await d.run(6,{...d.arrived,quote:'已收到小舟公司的索引资料。'})
  d.f.current.connector!.ownerRequestId = 'replacement-grant'
  await d.run(7,d.arrived)
  expect(d.follow).not.toHaveBeenCalled()
})

it('cannot strip the condition off an otherwise exact quotation to dispatch early', async () => {
  const f = await fixture()
  f.invoke.mockImplementation(async call => {
    call.beforeDispatch()
    return {data:{structuredContent:{notes:[{id:'note',text:promised}]}},sensitive:[]}
  })
  f.decide.mockImplementation(input => !input.pages.length ? {read:{}} :
    {actions:[{kind:'order',workspaceId:target.id,page:1,quote:item,title:'对照表',brief:'整理对照表。'}]})
  expect((await f.run()).text).toContain('待核对')
  expect(f.assign).not.toHaveBeenCalled()
})

it('anchors deadlines to the original entry, not the current window, another clause, or a model guess', async () => {
  const d = await daily()
  const wrong = {...d.wait,quote:d.wait.quote+'另一个项目下周一处理。',wait:{...d.wait.wait,dueAt:'2027-01-11'}}
  expect((await d.run(5,wrong)).text).toContain('待核对')
  expect(d.records()).toHaveLength(0)
  await d.run(11,d.wait)
  expect(d.records()[0]!.commitments[0]!.dueAt).toBe('2027-01-08')
})

it('rejects the wrong sibling source, an attributed fact and an owner taken from a separate sentence', async () => {
  const f = await fixture()
  const fact = '小舟负责汇总评审反馈。'
  f.invoke.mockImplementation(async call => {
    call.beforeDispatch()
    return {data:{structuredContent:{notes:[{id:'one',text:actualTask},{id:'two',text:fact}]}},sensitive:[]}
  })
  f.decide.mockImplementation(input => !input.pages.length ? {read:{}} :
    {actions:[{...select(input).actions![1],entryId:'two'},{...select(input).actions![1],quote:fact}]})
  expect((await f.run()).text).toContain('待核对')
  expect(f.assign).not.toHaveBeenCalled()
  const d = await daily()
  await d.run(4,{...d.wait,wait:{...d.wait.wait,owner:'小舟'}})
  expect(d.records()).toHaveLength(0)
})
