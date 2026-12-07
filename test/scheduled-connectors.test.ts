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
import { SuperhubGoals } from '../src/dsh/superhub-goals.ts'

type Deps = Parameters<typeof createScheduledConnectors>[0]
type ModelInput = { previousDay:string; workspaces:{id:string}[]; pages:{text:string}[]; slot:string }
const cleanups: (() => void)[] = []
afterEach(() => {for (const clean of cleanups.splice(0).reverse()) clean()})
const signal = new AbortController().signal
const slot = '2027-01-01T10:00'
const quote = '林秋与我讨论了年末维护。'
const actualTask = '样片送审后，还要对照维修清单补交两份履历。'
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
    return {data:{structuredContent:{notes:[quote,actualTask,discussion]}},sensitive:[]}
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
    workspaces:{list:() => [target] as ReturnType<Deps['workspaces']['list']>},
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
  return {root,current,run,create:() => createScheduledConnectors(deps),pin,store,managed,runner,invoke,decide,submit,assign,send,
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
