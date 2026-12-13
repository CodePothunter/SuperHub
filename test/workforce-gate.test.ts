import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { commandApprovals } from '../src/dsh/approvals.ts'
import { CodingGate, type GateOrder, type GateRequest, type Reviewer, type ReviewVerdict } from '../src/dsh/coding-gate.ts'
import type { HostContext } from '../src/dsh/ports.ts'
import { WorkforceGate } from '../src/dsh/workforce-gate.ts'
import type { WorkforceCheck, WorkforceCommand } from '../src/dsh/workforce-protocol.ts'
import { GroupMemberSessions, groupCallKey, type MemberCallSink, type MemberReattach } from '../src/dsh/workspace-group-members.ts'

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const tool = (command: string) => ({tool_name:'bash', tool_input:{command}, cwd:'D:\\project', tool_use_id:'step-1'})
const high = tool('rm private-example.txt')
const normal = tool('git status')

function setup(permission: GateOrder['permission'] = 'ask', review?: Reviewer, planKey?: string, executor?: WorkforceCommand['executor']) {
  const home = mkdtempSync(join(tmpdir(),'workforce-gate-'))
  const directory = 'D:\\project'
  const order: GateOrder = {
    title:'核查', promise:'检查工作电脑的项目', generation:1, revision:0, permission,
    project:'/center/project', projectWrite:'local-trust',
  }
  const state = {paused:false, live:true, traceId:'original'}
  const approvals = commandApprovals({logger:{warn:vi.fn()}} as unknown as HostContext, () => undefined)
  const gate = new CodingGate({
    scope:'brain', socketDir:home, hookScript:import.meta.filename, approvals, review,
    executionRefusal: turn => turn.traceId === state.traceId ? undefined : '对话已切换',
    order(workspaceId,orderId) {
      if (state.paused || workspaceId !== 'w' || orderId !== 'order') throw Error('工单已暂停')
      return {...order}
    },
  })
  const remote = new WorkforceGate(gate)
  const sink: MemberCallSink = {approval:vi.fn(), finished:vi.fn(), stepped:vi.fn(), touched:vi.fn(), tool:vi.fn()}
  const call: MemberReattach = {
    callId:'call', deliveryId:'d1', workOrderId:'order', identity:'工程师', planKey,
    member:{id:'member', kind:executor ?? 'dsh', name:'工程师', location:{deviceId:'node',directory}, deviceName:'工作电脑'},
    group:{scope:'brain', workspaceId:'w', groupId:'group', traceId:state.traceId, workDir:directory, workspaceName:'项目', title:'群',
      sessions:new GroupMemberSessions(home), commandsPath:join(home,'commands.jsonl'), canStart:() => state.live},
  }
  const executionId = groupCallKey(call.group,call.callId)
  const command: WorkforceCommand = {kind:'run', executionId, deliveryId:'d1', directory, sessionKey:executionId,
    executor, identity:call.identity, text:'检查项目', order:remote.snapshot(call)}
  const close = remote.bind(call,command,sink)
  cleanups.push(() => { gate.dispose(); approvals.dispose() })
  const check = (request?: GateRequest, extra:Partial<WorkforceCheck> = {}, deviceId = 'node', signal = new AbortController().signal) =>
    remote.check(deviceId, {executionId,deliveryId:'d1',requestId:randomUUID(),request,...extra},signal)
  return {gate, remote, command, close, call, sink, check, state, order}
}

it('跨机工单复用原群审批，展示执行设备与当地目录，历史只存决策和命令摘要', async () => {
  const {check,gate,sink,call} = setup()
  expect((await check()).decision).toBe('allow')
  expect((await check(normal)).decision).toBe('allow')
  const waiting = check(high,{requestId:'one'})
  const [card] = gate.pending()
  expect(card).toMatchObject({
    workspaceId:'w', sessionId:'group', traceId:'original', workOrderId:'order', memberId:'member',
    deviceId:'node', deviceName:'工作电脑', tool:'dsh', turnId:'call.d1', command:'rm private-example.txt', cwd:'D:\\project',
  })
  expect((await check(high,{requestId:'one'})).decision).toBe('deny')
  expect(gate.pending()).toHaveLength(1)
  expect(gate.answer(card!.id,true,{workspaceId:'other'})).toBe(false)
  expect(gate.answer(card!.id,true,{workspaceId:'w',sessionId:'group',orderId:'order'})).toBe(true)
  expect((await waiting).decision).toBe('allow')
  expect((await check(high,{requestId:'one'})).decision).toBe('deny')
  expect(sink.approval).toHaveBeenNthCalledWith(1,'call',true)
  expect(sink.approval).toHaveBeenNthCalledWith(2,'call',false)
  const history = readFileSync(call.group.commandsPath,'utf8')
  expect(history).not.toContain('private-example.txt')
  expect(history).toContain('"decision":"allowed"')
  expect(history).toContain('"decision":"auto"')
  expect(history).not.toContain('local-trust')
})

it('拒绝跨设备、跨投递、跨会话、失效绑定以及不完整的命令', async () => {
  const {check, remote, call, command, sink, state} = setup()
  expect((await check(normal,{},'other')).decision).toBe('deny')
  expect((await check(normal,{deliveryId:'another'})).decision).toBe('deny')
  expect((await check(normal,{executionId:'another'})).decision).toBe('deny')
  expect((await check({tool_name:'bash'})).decision).toBe('deny')
  expect(() => remote.bind(call,{...command,directory:'/other'},sink)).toThrow()
  const changed = {...call,deliveryId:'d2'}
  remote.bind(changed,{...command,deliveryId:'d2',kind:'continue'},sink)
  expect((await check(normal)).decision).toBe('deny')
  expect((await check(normal,{deliveryId:'d2'})).decision).toBe('allow')
  state.traceId = 'new'
  expect((await check(undefined,{deliveryId:'d2'})).decision).toBe('deny')
  expect(() => remote.snapshot(call)).toThrow()
})

it.each(['pause','withdraw','generation','revision','permission','stop','disconnect'])('审批中 %s 使卡片及等待结果失效', async reason => {
  const {check,gate,state,order,close} = setup()
  const controller = new AbortController()
  const waiting = check(high,{},'node',controller.signal)
  const [card] = gate.pending()
  if (reason === 'pause') state.paused = true
  if (reason === 'withdraw') state.live = false
  if (reason === 'generation') order.generation = 2
  if (reason === 'revision') order.revision = 1
  if (reason === 'permission') order.permission = 'full-access'
  if (reason === 'stop') close()
  if (reason === 'disconnect') controller.abort()
  expect(gate.answer(card!.id,true,{workspaceId:'w'})).toBe(false)
  expect((await waiting).decision).toBe('deny')
  expect(gate.pending()).toEqual([])
  if (reason !== 'disconnect') expect((await check()).decision).toBe('deny')
})

it('代审后再核对分工与权限，中心的同名项目写授权不会带到节点', async () => {
  const review = Promise.withResolvers<ReviewVerdict>()
  const t = setup('approve-for-me',async () => review.promise)
  const waiting = t.check(high)
  t.state.live = false
  review.resolve({decision:'allow', reason:'已核对'})
  expect((await waiting).decision).toBe('deny')
  const limited = setup('read-only')
  limited.order.project = limited.command.directory
  expect((await limited.check()).decision).toBe('allow')
  expect((await limited.check(normal)).decision).toBe('deny')
  const lease = limited.gate.open({workspaceId:'w', sessionId:'group', orderId:'order', turnId:'t', traceId:'original', cwd:limited.command.directory,
    tool:'dsh', workforce:{deviceId:'node', live:() => true}},vi.fn())
  expect(lease.readOnly).toBe(true)
  expect(lease.projectWrite).toBe(false)
  lease.close()
})

it('远程计划只允许研究，重启恢复到过期代次只能对账', async () => {
  const t = setup('full-access',undefined,'step-1')
  expect((await t.check()).decision).toBe('allow')
  expect((await t.check(normal)).decision).toBe('deny')
  t.close()
  t.order.generation = 2
  t.remote.bind(t.call,t.command,t.sink)
  expect((await t.check()).decision).toBe('deny')
  expect(() => t.remote.snapshot({...t.call,performanceFile:'perf.js'})).toThrow()
})

it('MCP 请求逐条询问主人，审批结束后也不能让晚到的结果越过续推', async () => {
  const t = setup('approve-for-me')
  const request = {tool_name:'mcp__synthetic__post',tool_input:{channel:'mock-channel',body:'mock-message'}}
  const first = t.check(request)
  const [card] = t.gate.pending()
  expect(card?.command).toContain('mock-channel')
  expect(t.gate.answer(card!.id,false,{workspaceId:'w'})).toBe(true)
  expect((await first).decision).toBe('deny')
  const second = t.check(request)
  const [next] = t.gate.pending()
  expect(next?.id).not.toBe(card?.id)
  expect(t.gate.answer(next!.id,true,{workspaceId:'w'})).toBe(true)
  t.remote.bind({...t.call,deliveryId:'next'},{...t.command,kind:'continue',deliveryId:'next'},t.sink)
  expect((await second).decision).toBe('deny')
  expect(readFileSync(t.call.group.commandsPath,'utf8')).not.toMatch(/mock-channel|mock-message/)
})

it.each(['codex','claude-code'] as const)('跨机 %s 工单按实际执行器审批，旧绑定与异机请求不得通行', async executor => {
  const t = setup('ask', undefined, undefined, executor)
  const request = executor === 'codex' ? {tool_name:'exec_command',tool_input:{cmd:'rm private-example.txt'}} : {...high,tool_name:'Bash'}
  expect((await t.check(request,{},'another')).decision).toBe('deny')
  expect((await t.check({...request,tool_input:{}})).decision).toBe('deny')
  expect(() => t.remote.bind(t.call,{...t.command,executor:undefined},t.sink)).toThrow()
  const waiting = t.check(request)
  const [card] = t.gate.pending()
  expect(card).toMatchObject({tool:executor,deviceId:'node',memberId:'member'})
  t.order.revision = 2
  expect(t.gate.answer(card!.id,true,{workspaceId:'w'})).toBe(false)
  expect((await waiting).decision).toBe('deny')
  const plan = setup('full-access', undefined, 'step', executor)
  const read = {tool_name:executor === 'codex' ? 'read_file' : 'Read',tool_input:{path:'file'}}
  expect((await plan.check(read)).decision).toBe('allow')
  expect((await plan.check(request)).decision).toBe('deny')
  expect((await plan.check({tool_name:'Write',tool_input:{path:'file'}})).decision).toBe('deny')
})
