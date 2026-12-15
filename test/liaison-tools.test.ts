/**
 * 接口人工具的出口契约与方案 A 授权（2026-11-19 实测原话回归）。
 * 工具都经 registerTools 的注册包装调用，返回值按 DSH 工具管道的无损 JSON 规则检查。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolOptions } from '../src/dsh/conditional-tools.ts'
import { Engine, type Executors } from '../src/core/engine.ts'
import type { Staff } from '../src/core/model.ts'
import { FileStore } from '../src/core/store.ts'
import { BrainRepo } from '../src/dsh/brain.ts'
import { Connectors } from '../src/dsh/connectors.ts'
import { CustomStore } from '../src/dsh/custom-store.ts'
import { jsonSafe, losslessViolations } from '../src/dsh/json-safe.ts'
import type { Agent, HostContext, SessionEventLike, Tools } from '../src/dsh/ports.ts'
import { FileRemoteQueue } from '../src/dsh/remote.ts'
import { roomExecution } from '../src/dsh/room-execution.ts'
import { inTurnOwnerMessages, NativeRooms } from '../src/dsh/rooms.ts'
import { Roster } from '../src/dsh/roster.ts'
import { publicSettings, type Settings } from '../src/dsh/settings.ts'
import { SuperhubIntake } from '../src/dsh/superhub.ts'
import { registerTools, type GroupTurn, type ScheduleAccess } from '../src/dsh/tools.ts'
import { PRIVATE_CONNECTOR_RESULT, type LiaisonConnectors } from '../src/dsh/liaison-connectors.ts'
import { liaisonOrderContext } from '../src/dsh/liaison-work-order-action.ts'
import { liaisonRotationHistory, workspaceCarryEvents } from '../src/dsh/liaison-traces.ts'
import { liaisonGuard } from '../src/dsh/liaison.ts'
import { MEMORY_BINDING, MEMORY_HANDOFF_REFUSAL, MEMORY_RECORD_REFUSAL, MEMORY_STORE_REFUSAL, type MemoryRef } from '../src/core/personal-memory.ts'
import { NativePersonalMemory } from '../src/dsh/personal-memory-native.ts'
import type { PersonalMemoryService } from '../src/dsh/personal-memory.ts'
import type { MemoryDirectory } from '../src/dsh/workspace-memory-control.ts'
import { HEALTH, fakeModel, holdingFacts, liaison as liaisonReader, memoryDirectory, openMemory } from './personal-memory-fixtures.ts'
import { workspaceHistoryRoutes } from '../src/dsh/workspace-history.ts'
import { mutationKey, WorkspaceV2Store } from '../src/dsh/workspace-v2-store.ts'
import { WorkspaceStaffStore } from '../src/dsh/workspace-staff-store.ts'
import { WORKFORCE_BLOCK_REASON, type WorkforceDevice } from '../src/core/workspace-staff.ts'
import { workspaceV2Routes } from '../src/dsh/workspace-v2.ts'
import { WorkspaceGroupHost } from '../src/dsh/workspace-group-host.ts'
import { groupRoster } from '../src/dsh/workspace-group-members.ts'
import { workspaceArchived, type V2Message, type V2Workspace } from '../src/core/workspace-v2.ts'
import { ScheduleRunner, ScheduleStore, scheduleProducer } from '../src/dsh/schedules.ts'
import { Outbox } from '../src/dsh/outbox.ts'
import type { CommandJudge } from '../src/dsh/workspace-order-command.ts'
import { liaisonSurfaceContext } from '../src/core/workspace-product.ts'
import { briefText } from '../src/dsh/view.ts'
import { chatFromEvents, LIAISON_PROMPT } from '../src/dsh/chat.ts'

type Definition = Parameters<Tools['register']>[0]
const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose() })

const scope = 'brain-liaison'
const role = (id: string, executor = 'dsh'): Staff => ({ id, name: id, executor, verifier: 'none', brief: '本地处理' })
const staff: Staff[] = [role('chief'), role('researcher'), { ...role('strategist'), name: '谋士', model: 'zhipu/glm-5.3', reasoningEffort: 'high' }, { ...role('engineer', 'codex'), name: '工程师' }, role('ui-smith'), { ...role('liaison', 'remote'), name: '外务' }]
const defaults = { liaison: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' }, liaisonPinned: false, codexModel: 'gpt-6.2-sol' }
const settings: Settings = { timeZone: 'Asia/Shanghai', concurrency: 2, mobile: { enabled: false, port: 8787, host: '0.0.0.0' } }

/** 周三上午 10 点（上海）：定时安排的回执按这个时刻算下一次。 */
const SCHEDULE_NOW = new Date('2026-11-25T02:00:00Z')

function host(options: { documentText?:string; groups?: boolean; push?: boolean; llm?: unknown; activeLiaison?: (id: string) => boolean; workspaceHistory?: () => SessionEventLike[]; memoryTouched?: (id: string) => boolean
  memoryRefsOf?: (id: string) => MemoryRef[] | undefined; memoryUsed?: (id: string) => boolean; memoryInOrders?: () => boolean
  memory?: PersonalMemoryService; memoryDirectory?: MemoryDirectory; memoryOwnerChanged?: (id: string, refs: readonly MemoryRef[]) => void; orderJudge?: CommandJudge
  liaisonConnectors?: LiaisonConnectors; bindConnector?: ScheduleAccess['bindConnector']
  importReview?: Pick<Parameters<typeof registerTools>[1]['importer'], 'reviewConnector' | 'adoptConnector'>; devices?: () => WorkforceDevice[] } = {}) {
  const groupTurns = new Map<string, GroupTurn>()
  const directory = mkdtempSync(join(tmpdir(), 'chief-liaison-tools-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const root = join(directory, 'brain')
  mkdirSync(root)
  const brain = new BrainRepo(root)
  vi.spyOn(brain, 'staff').mockReturnValue(staff)
  vi.spyOn(brain, 'commit').mockImplementation(() => {})
  const store = new FileStore(root)
  const executors: Executors = { available: () => true, supportsSchema: () => true, run: vi.fn(async () => ({ text: '', stopReason: 'completed' as const })) }
  let intake: SuperhubIntake | undefined
  const engine = new Engine(store, brain, executors, { dispatch() {}, cancel() {} }, {
    concurrency: 1, timeZone: 'UTC', brainScope: scope, canStartSuperhub: auth => intake?.allowsCommand(auth) === true,
  })
  engine.setPaused(true)
  cleanup.push(() => engine.stop())
  intake = new SuperhubIntake({ root, chiefHome: join(directory, 'home'), brainScope: scope, engine, staff: () => staff })
  const superhub = intake

  // 原生宿主：讨论会话、团队成员与消息。prompt 把主人消息写成带 rpcId 的 user/message。
  const agents = new Map<string, Agent & { events: SessionEventLike[] }>()
  const nativeAgent = (id: string) => {
    const events: SessionEventLike[] = []
    return { id, events, session: { snapshotEvents: () => events, header: {} } } as unknown as Agent & { events: SessionEventLike[] }
  }
  const leads = new Set<string>()
  /** 讨论成员：会话 id → 所在讨论的根会话与成员名（spawn_teammate 的 name）。 */
  const teammates = new Map<string, { root: string; name: string }>()
  const teams = {
    tryMembership: (agent: { id: string }) => leads.has(agent.id) ? { role: 'lead', name: 'lead', root: { id: agent.id } }
      : teammates.has(agent.id) ? { role: 'teammate', name: teammates.get(agent.id)!.name, root: { id: teammates.get(agent.id)!.root } } : undefined,
    listMembers: (lead: { id: string }) => [{ id: lead.id, name: 'lead', role: 'lead', status: 'idle' }],
    listTasks: () => [],
    interrupt: () => {},
  }
  const sessionQuery = {
    observeSession: async (id: string) => ({ events: [...agents.get(id)?.events ?? []], [Symbol.dispose]: () => {} }),
  }
  const registered = new Map<string, Definition>()
  const admissions = new Map<string, ToolOptions>()
  const ctx = {
    get: (name: string) => name === 'agentTeams' ? teams : name === 'sessionQuery' ? sessionQuery : name === 'llm' ? options.llm : undefined,
    workspaceRegistry: { create: async () => ({ id: 'workspace' }) },
    sessionController: {
      resolveAgent: async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }: { sessionId: string }) => { agents.set(sessionId, nativeAgent(sessionId)); leads.add(sessionId) },
      prompt: async (input: { requestId: string; sessionId: string; content: { type: string; text: string }[] }) => {
        const agent = agents.get(input.sessionId)!
        agent.events.push({ type: 'user/message', seq: agent.events.length + 1, time: Date.now(),
          data: { id: `m-${agent.events.length + 1}`, source: { kind: 'user', rpcId: input.requestId }, content: input.content } })
        return {}
      },
    },
    tools: { register: (definition: Definition, options?: ToolOptions) => {
      registered.set(definition.name, definition)
      if (options) admissions.set(definition.name, options)
      return () => {}
    } },
  } as unknown as HostContext
  const rooms = new NativeRooms(ctx, root, () => staff, () => true, {
    links: () => new Map(), thread: () => undefined, executionTicket: () => undefined,
  } as never, () => defaults)
  cleanup.push(() => rooms.dispose())
  const roster = new Roster(root, brain, () => '2026-11-19')
  const history = workspaceHistoryRoutes({scope,brain,rooms,roster,goals:{list:() => []}})
  cleanup.push(() => history.dispose())
  const workspaceStore = new WorkspaceV2Store(root, scope, undefined, { rosterGroups: options.groups === true })
  const staffStore = new WorkspaceStaffStore(root,scope,()=>brain.staff(),id=>workspaceStore.workspace(id),undefined,id=>workspaceArchived(workspaceStore.workspace(id)),options.devices)
  const messages = new Map<string,V2Message[]>()
  const memberCalls: string[] = []
  const quiet = { run: async (call: { member: { id: string } }) => { memberCalls.push(call.member.id) }, continue: async () => {}, cancel: () => {}, reattach: async () => false, dispose: () => {} }
  const groups = options.groups ? new WorkspaceGroupHost({ root: realpathSync(root), scope, store: workspaceStore, runners: { dsh: quiet as never, codex: quiet as never },
    roster: workspaceId => groupRoster({ workspaceId, staff: staffStore.view(workspaceId).members, native: staff, defaults }) }) : undefined
  const workspaceRoutes = workspaceV2Routes({store:workspaceStore, staff:staffStore, ...(groups && {groups}), judge: options.orderJudge, source:{
    read:async session => ({messages:messages.get(session.id) ?? []}),
    send:async () => {}, attachment:async () => undefined,
  }, ...options.memoryInOrders && {memoryInOrders: options.memoryInOrders,
    memory: {recordOwnerSource() {}, retractSession() {}, supersedeOwnerSource() {}, usable: () => false, refWorkspaces: () => []}}})
  cleanup.push(() => { workspaceRoutes.dispose(); groups?.dispose() })
  const outbox = { enqueue: vi.fn() }
  const orderNotices = new Outbox(join(root, 'ops', 'outbox.json'))
  const schedules = new ScheduleStore(root, { timeZone: 'Asia/Shanghai', now: () => SCHEDULE_NOW })
  const requestRoomExecution = roomExecution({ rooms, superhub, engine, ticket: id => store.ticket(id), outbox: outbox as never, available: () => true })
  vi.spyOn(engine, 'delegate').mockResolvedValue('T-0099')
  const submitImport = vi.fn(async (_text: string, _source: string, requestId: string) => ({
    scope, status: 'organizing' as const, importId: 'profile-' + createHash('sha256').update(requestId).digest('hex'),
  }))
  registerTools(ctx, {
    engine, brain, brainScope: scope, roster, rooms, requestRoomExecution, remote: new FileRemoteQueue(root), connectors: new Connectors(join(directory, 'connectors')),
    available: () => true, clock: () => ({ today: '2026-11-19', now: '2026-11-19T17:33' }), push: () => options.push === true,
    sources: () => [{ id: 'inbox', name: '你的交办', what: '主人', mode: 'auto', fixed: true }, { id: 'stale-contact', name: '该联系了', what: '提醒', mode: 'observe', fixed: false }],
    isLiaison: (id: string) => id === 'hq', lookup: { info: () => ({ subagent: false }) },
    executionBinding: (id: string) => id === 'executor' ? { ticketId: 'T-0001', assignmentId: 'A-1' } : undefined,
    calendarWeek: async () => ({ scope,week:'2026-11-16',today:'2026-11-19',timeZone:'Asia/Shanghai',entries:[],sources:[],issues:[] }),
    personDetail: history.personDetail,
    schedules: { store: schedules, timeZone: 'Asia/Shanghai', now: () => SCHEDULE_NOW, bindConnector: options.bindConnector },
    ui: { dev: false, custom: new CustomStore(root), request: async () => 'T-0100', rollback: () => {}, status: () => ({ build: 'test', dev: false, deploying: false, recent: [] }) },
    // 与 src/index.ts 的 showSettings 相同：公开设置加运行信息。未设推送地址是 11-19 的原始故障。
    control: { show: () => ({ ...publicSettings(settings), dev: false, git: true, mobile: { ...publicSettings(settings).mobile, running: false, addresses: [] } }), update: async () => '已保存' },
    importer: { prompt: '把你对我的了解写出来', submit: submitImport, ...options.importReview },
    exporter: { build: () => ({ empty: true }) as never },
    ...options.documentText && {inputAttachments:{resolve:()=>[],readDocument:async()=>({text:options.documentText})}},
    superhub, workspaceStore, staffStore, ...(groups && {groups}), groupTurn: (id: string) => groupTurns.get(id), orderFollowup:workspaceRoutes.followup, assign:workspaceRoutes.assign, follow:workspaceRoutes.follow,
    workspaceDialogue: workspaceRoutes.liaisonDialogue, workspaceDialogueStatus: workspaceRoutes.liaisonDialogueStatus,
    workspaceDialogueCancel: workspaceRoutes.liaisonDialogueCancel,
    liaisonOrderDocuments: workspaceRoutes.liaisonOrderDocuments,
    orderAction:workspaceRoutes.orderAction, sessionAction:workspaceRoutes.sessionAction, sessionActions:workspaceRoutes.sessionActions,
    judgeOrderAction:workspaceRoutes.judgeOrderAction, orderNotices,
    activeLiaison: options.activeLiaison, workspaceHistory: options.workspaceHistory, modelDefaults: () => defaults, memoryTouched: options.memoryTouched, memoryOwnerChanged: options.memoryOwnerChanged,
    liaisonConnectors: options.liaisonConnectors,
    memoryRefsOf: options.memoryRefsOf, memoryUsed: options.memoryUsed, memoryInOrders: options.memoryInOrders,
    ...options.memory && { memory: options.memory, memoryDirectory: options.memoryDirectory },
  } as unknown as Parameters<typeof registerTools>[1])

  /** 主人本轮原话：宿主确认的人类 RPC 输入。 */
  const ownerTurn = (text: string, rpcId = `rpc-${text.length}-${text.charCodeAt(0)}`): SessionEventLike[] => [
    { type: 'turn/start', seq: 1, time: 1, data: {} },
    { type: 'user/message', seq: 2, time: 2, data: { id: `msg-${rpcId}`, source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] } },
  ]
  const liaison = (events: SessionEventLike[]) => ({ agent: { id: 'hq', session: { snapshotEvents: () => events } }, signal: new AbortController().signal }) as never
  const call = (name: string, args: Record<string, unknown>, execution: never = liaison(ownerTurn('看一下简报'))) =>
    registered.get(name)!.execute(args, execution) as Promise<Record<string, unknown>>
  const leadOf = (session: string) => ({ agent: agents.get(session)!, signal: new AbortController().signal }) as never
  /** 在讨论里以主人身份发言，返回原话标识。 */
  const ownerSays = async (roomId: string, text: string) => {
    await rooms.say(roomId, `owner-${text.length}-${text.charCodeAt(0)}`, text)
    return (await rooms.view(roomId)).messages.filter(row => row.author === 'you' && row.text === text).at(-1)!.id
  }
  /** 本轮结束（turn/end）。 */
  const endTurn = (session: string) => { const agent = agents.get(session)!; agent.events.push({ type: 'turn/end', seq: agent.events.length + 1, time: Date.now(), data: {} }) }
  /** 讨论成员发来的消息（不是主人）。 */
  const memberSays = (session: string, text: string) => {
    const agent = agents.get(session)!
    agent.events.push({ type: 'user/message', seq: agent.events.length + 1, time: Date.now(), data: { id: `a-${agent.events.length + 1}`, source: { kind: 'agent-message', senderSessionId: 'member' }, content: [{ type: 'text', text }] } })
  }
  return { groupTurns, schedules, memberCalls, groups, root, brain, store, workspaceStore, staffStore, workspaceRoutes, messages, history, engine, intake: superhub, rooms, registered, admissions, call, liaison, ownerTurn, leadOf, ownerSays, endTurn, memberSays, requestRoomExecution, outbox, orderNotices, teammates, submitImport }
}

const plain = (value: unknown) => {
  expect(losslessViolations(value)).toEqual([])
  return value as Record<string, unknown>
}

describe('接口人在当前回合关闭或完成可核实的工作区工单', () => {
  const sampleWorkspace = '南桥档案'
  function createOrder(f: ReturnType<typeof host>, title: string, spaceName = sampleWorkspace) {
    const workspace = f.workspaceStore.list().find(row => row.name === spaceName) ?? (() => {
      const body = {requestId: 'opening-area-' + f.workspaceStore.list().length, name: spaceName}
      return f.workspaceStore.createWorkspace(mutationKey(['v2', 'workspaces'], body), body).workspace
    })()
    const body = {requestId: 'seed-order-' + f.workspaceStore.orderReferences().length, title}
    return f.workspaceStore.createDelegation(mutationKey(['v2', 'workspaces', workspace.id, 'orders'], body), workspace, body).delegation
  }
  const at = new Date('2030-12-04T01:00:00Z')
  const text = '可以关闭这个工单'
  const schedule = {id: 'orders', title: '未关闭工单提醒', when: '工作日 09:00'}
  const key = 'schedule:orders:2030-12-04T09:00'
  function send(f: ReturnType<typeof host>, words: string, rpc: string, args: Record<string, unknown> = {}, time = Number(at) + 30_000) {
    const execution = f.liaison(f.ownerTurn(words, rpc).map(event => ({...event, time: time + event.seq})))
    return f.call('chief_workspace', {action: 'close_order', order_action_quote: words, ...args}, execution)
  }
  function emitLegacy(f: ReturnType<typeof host>, title: string, time = at) {
    f.orderNotices.enqueue(key, `各工作区共有 1 张未关闭的工单：\n「${sampleWorkspace}」1 张\n· ${title}（等待）\n— 来自定时安排「未关闭工单提醒」· 工作日 09:00`, time, undefined, {schedule})
  }

  it('办理事故原话、负责会话已关闭，并给出同一张单的可打开回执', async () => {
    const judge = vi.fn<CommandJudge>(async () => 'close')
    const f = host({orderJudge: judge})
    const job = createOrder(f, '核对交接材料与页码')
    f.workspaceStore.setSessionClosed(mutationKey(['session'], {requestId: 'session-ended'}), job.workspaceId, job.sessionId, true)
    f.workspaceStore.act(mutationKey(['action'], {requestId: 'seed-waiting'}), job.workspaceId, job.id, {action: 'pause'})
    const reminder = f.schedules.upsert({title: '未关闭工单提醒', when: 'weekdays 09:00', content: 'open-orders'}, 'owner').schedule
    const runner = new ScheduleRunner({store: f.schedules, outbox: f.orderNotices, timeZone: 'Asia/Shanghai',
      produce: scheduleProducer({timeZone: 'Asia/Shanghai', workspaces: f.workspaceStore})})
    await runner.tick(at)
    expect(f.orderNotices.recent(1)[0]?.schedule?.openOrders).toEqual({total: 1, shown: [{workspaceId: job.workspaceId, orderId: job.id, generation: 2}]})
    await expect(f.call('chief_ticket', {id: job.id, action: 'stop'}, f.liaison(f.ownerTurn(text, 'old-tool')))).rejects.toThrow('chief_workspace')
    const response = plain(await send(f, text, 'close-from-today'))
    expect(response).toMatchObject({order: {id: job.id, status: 'closed', generation: 3}, message: expect.stringContaining('已关闭')})
    expect(f.workspaceStore.session(job.workspaceId, job.sessionId).closed).toBe(true)
    expect(f.workspaceStore.pendingStarts(job.sessionId)).toEqual([])
    expect(f.registered.get('chief_workspace')!.output.presentationMeta!({action: 'close_order'}, response))
      .toMatchObject({'dsh-chief/workspace': {delegationId: job.id, orderStatus: 'closed'}})
    expect(await send(f, text, 'close-from-today')).toMatchObject({order: {id: job.id, status: 'closed', generation: 3}})
    await expect(send(f, text, 'close-from-today', {action: 'complete_order'})).rejects.toMatchObject({status: 409})
    expect(judge.mock.calls).toHaveLength(1)
    await runner.tick(new Date(Number(at) + 86_400_000))
    expect(f.orderNotices.recent(1)[0]?.schedule?.openOrders).toEqual({total: 0, shown: []})
    expect(f.schedules.get(reminder.id)?.enabled).toBe(true)
  })

  it('旧提醒准确回读已经结束的原单，今天剩余的另一张单不会代替它', async () => {
    const judge = vi.fn<CommandJudge>(async () => { throw new Error('判断服务不可用') })
    const f = host({orderJudge: judge})
    const first = createOrder(f, '核对交接材料与页码')
    const notified = new Date(Number(at) - 86_400_000)
    emitLegacy(f, first.title, notified)
    f.workspaceStore.act(mutationKey(['action'], {requestId: 'close-old'}), first.workspaceId, first.id, {action: 'cancel'})
    const other = createOrder(f, '关闭')
    const result = await send(f, text, 'stale')
    expect(result).toMatchObject({order: {id: first.id, status: 'closed'}, message: expect.stringContaining('当前状态为已关闭')})
    expect(f.workspaceStore.delegation(other.workspaceId, other.id).status).toBe('accepted')
    expect(judge).not.toHaveBeenCalled()
  })

  it.each(['工单页标为完成', '工单会话确认收单'])('拒绝用纯文字旧提醒关闭已重新打开的工单（%s）', async entry => {
    const judge = vi.fn<CommandJudge>(async () => 'close')
    const f = host({orderJudge: judge})
    const job = createOrder(f, '核对交接材料与页码')
    emitLegacy(f, job.title)
    const completedAt = new Date(Number(at) + 1_000)
    const complete = mutationKey(['finish'], {requestId: 'finish-after-legacy-notice'})
    if (entry === '工单页标为完成') {
      f.workspaceStore.act(complete, job.workspaceId, job.id, {action: 'complete'}, completedAt)
    } else {
      const session = f.workspaceStore.session(job.workspaceId, job.sessionId)
      f.workspaceStore.recordCommand(complete, session, job.id, '可以收单', {judged: 'complete', expectedGeneration: job.generation}, completedAt)
    }
    const source = {kind: 'schedule', id: key} as const
    const reply = {source, trace: 'initial', resolve: async () => ({source, author: '接口人', text: f.orderNotices.get(key)!.text, at: at.toISOString()})}
    await f.intake.submit({scope, requestId: 'legacy-before-reopen', text, replySource: source}, {channel: 'chat', sessionId: 'hq', reply})
    expect(await send(f, text, 'legacy-before-reopen', {}, Number(at) + 1_500)).toMatchObject({order: {id: job.id, status: 'done'}})

    f.workspaceStore.act(mutationKey(['action'], {requestId: 'reopen-after-legacy-notice'}), job.workspaceId, job.id, {action: 'reopen'}, new Date(Number(at) + 2_000))
    await f.intake.submit({scope, requestId: 'legacy-after-reopen', text, replySource: source}, {channel: 'chat', sessionId: 'hq', reply})
    await expect(send(f, text, 'legacy-after-reopen')).rejects.toThrow('提醒发出后这张工单已变更')
    expect(f.workspaceStore.delegation(job.workspaceId, job.id)).toMatchObject({status: 'waiting', generation: job.generation + 2})
    expect(judge).not.toHaveBeenCalled()

    const closeCurrent = `关闭工单 ${job.id}`
    expect(await send(f, closeCurrent, 'close-current-generation')).toMatchObject({order: {id: job.id, status: 'closed'}})
  })

  it('已完成工单的只读回执绑定原单，手工重新打开后重放不承诺原终态', async () => {
    const judge = vi.fn<CommandJudge>(async () => 'close')
    const f = host({orderJudge: judge})
    const job = createOrder(f, '复查完成回执')
    f.orderNotices.enqueue(key, '工单汇总', at, undefined, {schedule: {...schedule, content: 'open-orders', openOrders: {
      total: 1, shown: [{workspaceId: job.workspaceId, orderId: job.id, generation: job.generation}],
    }}})
    f.workspaceStore.act(mutationKey(['action'], {requestId: 'finish-before-reading'}), job.workspaceId, job.id, {action: 'complete'})
    const metadata = f.registered.get('chief_workspace')!.output.presentationMeta!
    const first = await send(f, text, 'readback-done')
    expect(metadata({action: 'close_order'}, first)).toHaveProperty(['dsh-chief/workspace', 'orderStatus'], 'done')

    f.workspaceStore.act(mutationKey(['action'], {requestId: 'reopen-after-reading'}), job.workspaceId, job.id, {action: 'reopen'})
    const replay = await send(f, text, 'readback-done')
    expect(replay).toMatchObject({order: {id: job.id, status: 'waiting'}, message: expect.stringContaining('当前状态为等待中')})
    expect(metadata({action: 'close_order'}, replay)).not.toHaveProperty(['dsh-chief/workspace', 'orderStatus'])
    expect(judge).not.toHaveBeenCalled()
  })

  it('旧提醒发出以后才出现的同名工单不能代替原单', async () => {
    vi.useFakeTimers({toFake: ['Date']})
    try {
      vi.setSystemTime(new Date(Number(at) - 1_000))
      const f = host({orderJudge: async () => 'close'})
      const first = createOrder(f, '发布说明核对')
      emitLegacy(f, first.title)
      vi.setSystemTime(new Date(Number(at) + 5_000))
      f.workspaceStore.act(mutationKey(['action'], {requestId: 'close-old'}), first.workspaceId, first.id, {action: 'cancel'})
      const second = createOrder(f, first.title)
      expect(await send(f, text, 'old-same-title')).toMatchObject({order: {id: first.id, status: 'closed'}})
      expect(f.workspaceStore.delegation(second.workspaceId, second.id).status).toBe('accepted')
    } finally { vi.useRealTimers() }
  })

  it('点名的标题无法核对时，不会关闭最近提醒里另一张唯一的单', async () => {
    const judge = vi.fn<CommandJudge>(async () => 'close')
    const f = host({orderJudge: judge})
    const recent = createOrder(f, '待归档的报告')
    const short = createOrder(f, '甲单')
    emitLegacy(f, recent.title)
    await expect(send(f, '关闭已经改名的档案核对单', 'missing-title', {order_target_quote: '档案核对单'})).rejects.toThrow('无法核对主人点名的工单')
    await expect(send(f, '关闭甲单', 'short-unquoted', {order_target_quote: short.title})).rejects.toThrow('无法核对主人点名的工单')
    expect(f.workspaceStore.delegation(recent.workspaceId, recent.id).status).toBe('accepted')
    expect(judge).not.toHaveBeenCalled()
    expect(await send(f, '关闭「甲单」', 'short-quoted', {order_target_quote: short.title})).toMatchObject({order: {id: short.id, status: 'closed'}})
  })

  it('旧提醒无法区分改名之前的同名工单，不会绑定到借用旧工作区名称的另一张单', async () => {
    vi.useFakeTimers({toFake: ['Date']})
    try {
      vi.setSystemTime(new Date(Number(at) - 1_000))
      const f = host({orderJudge: async () => 'close'})
      const first = createOrder(f, '发布说明核对')
      const second = createOrder(f, first.title, '项目二')
      emitLegacy(f, first.title)
      vi.setSystemTime(new Date(Number(at) + 5_000))
      for (const [order, name] of [[first, '南桥档案的新名称'], [second, sampleWorkspace]] as const) {
        const body = {requestId: 'rename-' + order.id, name}
        f.workspaceStore.updateWorkspace(mutationKey(['workspace', order.workspaceId, 'name'], body), order.workspaceId, body)
      }
      await expect(send(f, text, 'ambiguous-legacy-names')).rejects.toThrow('无法从这段来源确认原工单')
      expect(f.workspaceStore.delegation(first.workspaceId, first.id).status).toBe('accepted')
      expect(f.workspaceStore.delegation(second.workspaceId, second.id).status).toBe('accepted')
    } finally { vi.useRealTimers() }
  })

  it('多张工单的提醒需要点明目标，并阻止用已变更代次的提醒关闭工单', async () => {
    const f = host({orderJudge: async () => 'close'})
    const first = createOrder(f, '发布说明核对'), second = createOrder(f, '访谈清单整理')
    f.orderNotices.enqueue(key, '工单汇总', at, undefined, {schedule: {...schedule, content: 'open-orders', openOrders: {
      total: 2, shown: [first, second].map(order => ({workspaceId: order.workspaceId, orderId: order.id, generation: order.generation})),
    }}})
    await expect(send(f, text, 'ambiguous-reply', {work_order_id: first.id})).rejects.toThrow('多张工单')
    f.workspaceStore.act(mutationKey(['action'], {requestId: 'change-second'}), second.workspaceId, second.id, {action: 'pause'})
    const original = {kind: 'schedule', id: key} as const
    const words = '关闭「访谈清单整理」'
    await f.intake.submit({scope, requestId: 'old-generation', text: words, replySource: original}, {channel: 'chat', sessionId: 'hq',
      reply: {source: original, trace: 'initial', resolve: async () => ({source: original, author: '接口人', text: '工单汇总', at: at.toISOString()})}})
    await expect(send(f, words, 'old-generation')).rejects.toThrow('提醒发出后这张工单已变更')
    expect(f.workspaceStore.delegation(second.workspaceId, second.id)).toMatchObject({status: 'waiting', paused: true})
    expect(await send(f, '关闭发布说明核对这张单', 'different-explicit', {order_target_quote: first.title})).toMatchObject({order: {id: first.id, status: 'closed'}})
  })

  it('判断期间工单变更时要求重新确认，连同周期安排一起关闭须得到明确授权', async () => {
    const firstRead = Promise.withResolvers<'close'>()
    const judge = vi.fn<CommandJudge>(async ({text: words}) => words === text ? firstRead.promise
      : words.includes('停止') ? 'complete-and-stop-schedule' : 'complete')
    const f = host({orderJudge: judge})
    const job = createOrder(f, '按周整理供应商数据')
    emitLegacy(f, job.title)
    const pending = send(f, text, 'while-changing')
    await vi.waitFor(() => expect(judge.mock.calls).toHaveLength(1))
    f.workspaceStore.act(mutationKey(['action'], {requestId: 'pause-concurrently'}), job.workspaceId, job.id, {action: 'pause'})
    firstRead.resolve('close')
    await expect(pending).rejects.toThrow('工单已变更')
    const generation = f.workspaceStore.delegation(job.workspaceId, job.id).generation
    f.workspaceStore.saveFollowup(job.workspaceId, job.id, generation, mutationKey(['schedule'], {requestId: 'weekly-cycle'}), state => {
      state.schedule = {enabled: true, weekday: 1, time: '09:00', enabledAt: at.toISOString(), revision: 'revision-1'}
      return undefined
    })
    expect(await send(f, '可以收单', 'needs-cycle-confirmation', {action: 'complete_order'})).toMatchObject({
      confirmation: 'complete-and-stop-schedule', order: {id: job.id, status: 'waiting'},
    })
    expect(f.workspaceStore.hasSchedule(job)).toBe(true)
    expect(await send(f, '可以收单并停止这张工单的周期安排', 'yes-cycle-confirmation', {action: 'complete_order'})).toMatchObject({order: {id: job.id, status: 'done'}})
    expect(f.workspaceStore.hasSchedule(job)).toBe(false)
  })

  it('拒绝借当前列表中的任意 ID 选定工单，并以主人的整句话核对关闭或完成意图', async () => {
    const judge = vi.fn<CommandJudge>(async ({text: words}) => words === '可以收单' ? 'complete' : 'other')
    const f = host({orderJudge: judge})
    const job = createOrder(f, '报告归档')
    await expect(send(f, text, 'unbound', {work_order_id: job.id})).rejects.toThrow('没有指向可核对的工单')
    emitLegacy(f, job.title)
    for (const words of ['不要关闭这张单', '如何关闭这个工单？', '“关闭这张单”是一句示例']) {
      await expect(send(f, words, 'no-' + words.length)).rejects.toThrow('没有明确授权')
    }
    await expect(send(f, '不要关闭这张单', 'wrong-quote', {order_action_quote: '现在关闭这张单'})).rejects.toThrow('照录')
    expect(await send(f, '可以收单', 'done', {action: 'complete_order'})).toMatchObject({order: {id: job.id, status: 'done'}})
    expect(judge.mock.calls.map(call => call[0].text)).toEqual(['不要关闭这张单', '如何关闭这个工单？', '“关闭这张单”是一句示例', '可以收单'])
  })

  it('主人原话点明另一张工单时，省略目标参数也不能关闭提醒中的单', async () => {
    const judge = vi.fn<CommandJudge>(async () => 'close')
    const f = host({orderJudge: judge})
    const fromReminder = createOrder(f, '归档季度核对资料')
    const named = createOrder(f, '补齐夏季档案索引')
    emitLegacy(f, fromReminder.title)

    const words = '关闭补齐夏季档案索引这张单'
    await expect(send(f, words, 'close-named-order')).rejects.toThrow('请用 order_target_quote 照录完整标题')
    expect(f.workspaceStore.delegation(fromReminder.workspaceId, fromReminder.id).status).toBe('accepted')
    expect(f.workspaceStore.delegation(named.workspaceId, named.id).status).toBe('accepted')
    expect(judge).not.toHaveBeenCalled()

    expect(await send(f, words, 'close-named-order', {order_target_quote: named.title})).toMatchObject({order: {id: named.id, status: 'closed'}})
    expect(f.workspaceStore.delegation(fromReminder.workspaceId, fromReminder.id).status).toBe('accepted')
  })

  it.each([
    ['翻译', '关闭翻译这张单'],
    ['A', '关闭 A 这张单'],
    ['B', '请关闭工单 B'],
    ['翻译', '关闭翻译'],
    ['A', '关闭 A 吧'],
    ['甲单', '关闭甲单'],
    ['翻译', '把翻译关掉'],
  ])('短标题「%s」出现在工单指称中时，先核实目标', async (title, words) => {
    const judge = vi.fn<CommandJudge>(async () => 'close')
    const f = host({orderJudge: judge})
    const fromReminder = createOrder(f, '归档季度核对资料')
    const named = createOrder(f, title)
    emitLegacy(f, fromReminder.title)

    await expect(send(f, words, 'short-title-without-quote')).rejects.toThrow('请让主人用引号写出完整标题')
    expect(judge).not.toHaveBeenCalled()
    expect(f.workspaceStore.delegation(named.workspaceId, named.id).status).toBe('accepted')
    expect(await send(f, `关闭「${title}」这张单`, 'short-title-with-quote')).toMatchObject({order: {id: named.id, status: 'closed'}})
    expect(f.workspaceStore.delegation(fromReminder.workspaceId, fromReminder.id).status).toBe('accepted')
  })

  it.each(['关闭这张单', '可以关闭这个工单', '关闭这单', '关闭工单'])('普通指代「%s」仍按唯一提醒定位', async words => {
    const f = host({orderJudge: async () => 'close'})
    const fromReminder = createOrder(f, '归档季度核对资料')
    const incidental = ['关闭', '这张', '这个', '这单', '工单'].map(title => createOrder(f, title))
    emitLegacy(f, fromReminder.title)

    expect(await send(f, words, 'short-title-incidental')).toMatchObject({order: {id: fromReminder.id, status: 'closed'}})
    for (const order of incidental) expect(f.workspaceStore.delegation(order.workspaceId, order.id).status).toBe('accepted')
  })

  it('两条提醒中沿用显式选中的老提醒，较新的提醒无法替代它', async () => {
    const f = host({orderJudge: async () => 'close'})
    const first = createOrder(f, '较早的测试提醒'), later = createOrder(f, '较新的测试提醒')
    emitLegacy(f, first.title)
    const nextKey = 'schedule:orders:2030-12-04T09:01'
    f.orderNotices.enqueue(nextKey, '新的工单提醒', new Date(Number(at) + 10_000), undefined, {schedule: {...schedule, content: 'open-orders',
      openOrders: {total: 1, shown: [{workspaceId: later.workspaceId, orderId: later.id, generation: later.generation}]}}})
    const source = {kind: 'schedule', id: key} as const
    await f.intake.submit({scope, requestId: 'selected-origin', text, replySource: source}, {channel: 'chat', sessionId: 'hq',
      reply: {source, trace: 'initial', resolve: async () => ({source, author: '接口人', text: f.orderNotices.get(key)!.text, at: at.toISOString()})}})
    await expect(send(f, text, 'selected-origin', {work_order_id: later.id})).rejects.toThrow('与主人指向的工单不同')
    expect(await send(f, text, 'selected-origin')).toMatchObject({order: {id: first.id, status: 'closed'}})
    expect(f.workspaceStore.delegation(later.workspaceId, later.id).status).toBe('accepted')
  })
})

describe('从接口人查找工作区并执行日常操作', () => {
  const exactQuestion = '问一下三家供应商的报价怎么比。含税价、质保和到货周期都核对一下。'
  const initialRequest = '在采购比价的工作区里，开一个对话，不用开工单，' + exactQuestion
  const confirmation = '你帮我做就行了，你可以做的。带工单也行，你就启动吧。'
  const end = {type: 'turn/end', seq: 5, time: 5, data: {}}
  const project = (f: ReturnType<typeof host>, requestId: string, name: string, goal = '') => {
    const body = {requestId, name, goal}
    return f.workspaceStore.createWorkspace(mutationKey(['v2','workspaces'], body), body).workspace
  }
  const metadata = (f: ReturnType<typeof host>, args: Record<string, unknown>, result: unknown, id: string): SessionEventLike[] => [
    {type: 'tool/call', seq: 3, time: 3, data: {callId: id, name: 'chief_workspace'}},
    {type: 'tool/result', seq: 4, time: 4, data: {message: {toolCallId: id}, meta: f.registered.get('chief_workspace')!.output.presentationMeta!(args, result)}},
  ]

  it('同名标题中的项目名不能选单，明确指向无匹配项目时也不回退到别区', async () => {
    const f = host()
    const title = '技术文章'
    const orders = ['技术','乙区'].map((name,i) => {
      const space = project(f,'space-'+i,name)
      const body = {requestId:'order-'+i,title}
      const order = f.workspaceStore.createDelegation(mutationKey(['orders'],body),space,body).delegation
      f.workspaceStore.markConversation(space.id,order.id,'hq')
      return order
    })
    project(f,'other','丙区')
    const follow = (text:string, id:string) => f.call('chief_workspace',{action:'follow_order',work_order_id:id},
      f.liaison(f.ownerTurn(text,text)))
    for (const text of ['继续「技术文章」','继续写“技术文章”','继续丙区的"技术文章"']) {
      await expect(follow(text,orders[0]!.id)).rejects.toThrow('请给出工单号')
    }
    await expect(follow('继续乙区的「技术文章」',orders[0]!.id)).rejects.toThrow('不符')
    expect(liaisonOrderContext(f.workspaceStore,{text:'继续丙区的「技术文章」'},[],[])).toBe('')
    for (const order of orders) expect(f.workspaceStore.delegation(order.workspaceId,order.id).generation).toBe(order.generation)
  })

  it('跟进失败只提示当前项目内可补充的单，不返回别区的标题和编号', async () => {
    const f = host()
    const other = project(f,'other','其他项目')
    const title = 'PRIVATE-OTHER-TITLE'
    await f.call('chief_workspace',{action:'assign',executor:'codex',title,promise:title},f.liaison(f.ownerTurn(title,'open')))
    const text = '补充两句'
    await f.intake.submit({scope,requestId:'other-page',text,context:{surface:'workspace',selectedId:other.id}},{channel:'chat'})
    const turn = f.liaison(f.ownerTurn(text,'other-page'))
    await expect(f.call('chief_workspace',{action:'follow_order',work_order_id:'unknown'},turn)).rejects.toThrow(
      /^请先打开要继续的工单或在本轮点明工单号。$/u)
  })

  it.each([{generation:0},{traceId:'previous'},{permissionChangedAt:'2025-10-01T00:00:00Z'}])(
    '短句不能使用版本、分支或权限已经失效的回执 %j', async stale => {
      let history: SessionEventLike[] = []
      const f = host({workspaceHistory:() => history})
      const title = '整理技术文档'
      const args = {action:'assign',executor:'codex',title,promise:title}
      const opened = plain(await f.call('chief_workspace',args,f.liaison(f.ownerTurn(title,'open'))))
      const order = f.workspaceStore.assignedOrder('open')!
      history = metadata(f,args,{...opened,instruction:{...opened.instruction as object,...stale}},'assign')
      const text = '授权给他'
      await f.intake.submit({scope,requestId:'stale',text},{channel:'chat'})
      expect(liaisonOrderContext(f.workspaceStore,{text,at:new Date().toISOString()},[],history)).toBe('')
      const turn = f.liaison(f.ownerTurn(text,'stale').map(row => ({...row,time:row.time+5})))
      await expect(f.call('chief_workspace',{action:'follow_order',work_order_id:order.id},turn)).rejects.toThrow('请给出工单号')
      expect(f.workspaceStore.delegation(order.workspaceId,order.id).generation).toBe(order.generation)
    })

  it('接续短句带标题、带引用或压缩后只剩一张单，都不能重派', async () => {
    const f = host()
    const title = '整理技术文档'
    const args = {action:'assign',executor:'codex',title,promise:title}
    await f.call('chief_workspace',args,f.liaison(f.ownerTurn(title,'open')))
    const order = f.workspaceStore.assignedOrder('open')!
    const source = {kind:'schedule',id:'schedule:orders:2030-12-04T09:00'} as const
    const reply = {source,trace:'initial',resolve:async () => ({source,author:'接口人',text:title,at:new Date().toISOString()})}
    const inputs = ['继续写「整理技术文档」','继续写','授权给他','继续写工单 ' + order.id,
      '回到写作项目的「整理技术文档」，只用上次用过的材料','继续写「开单记录，第一篇」','继续写，不要重复派单']
    for (const [i,text] of inputs.entries()) {
      const requestId = 'repeat-' + i
      await f.intake.submit({scope,requestId,text,...i === 2 && {replySource:source}},{channel:'chat',sessionId:'hq',reply})
      await expect(f.call('chief_workspace',args,f.liaison(f.ownerTurn(text,requestId)))).rejects.toThrow('不要重复派单')
      expect(f.workspaceStore.assignedOrder(requestId)).toBeUndefined()
    }
  })

  it('六轮交办经过压缩、换项目和重新加载仍核对同一位谋士与当前交付，旧来源和同名工单不替代它', async () => {
    let history: SessionEventLike[] = []
    const f = host({groups:true, workspaceHistory:() => history, memoryInOrders:() => true,
      memoryRefsOf:() => [{factId:'private',revision:1}]})
    const space = project(f,'blog','写作项目'), other = project(f,'other','其他项目')
    f.staffStore.apply(space.id,{action:'join',staffId:'strategist',duty:'撰稿',requestId:'join-writer'})
    const title = '请谋士写一篇技术博客'
    const body = {requestId:'unrelated',title}
    const duplicate = f.workspaceStore.createDelegation(mutationKey(['orders'],body),other,body).delegation
    const secret = 'PRIVATE-UNRELATED-5678'
    let tick = 0
    const stamp = (events:SessionEventLike[]) => events.map(row => ({...row, time:++tick, seq:tick}))
    const turn = async (requestId:string, text:string, selectedId?:string) => {
      await f.intake.submit({scope,requestId,text,context:selectedId ? {surface:'workspace',selectedId} : {surface:'today'}},{channel:'chat'})
      return stamp(f.ownerTurn(text,requestId))
    }
    const summarize = (store:WorkspaceV2Store, text='继续写', events=history) => liaisonOrderContext(store,
      {at:new Date().toISOString(),text},[],events,undefined,source => f.intake.ownerTurnOrigin(source))
    const original = await turn('analysis','请分析上次的材料甲。另有无关私事' + secret)
    const assignment = await turn('assignment',title,space.id)
    const args = {action:'assign',target_source:'page',staff_name:'谋士',title,promise:'按材料甲写文章',reporting:'final',handoff:secret}
    const opened = plain(await f.call('chief_workspace',args,f.liaison([...original,...assignment])))
    const order = f.workspaceStore.assignedOrder('assignment')!
    expect(order).toMatchObject({staffId:'strategist',workspaceId:space.id})
    const ref = {workspaceId:space.id,sessionId:order.sessionId,orderId:order.id}
    const live = () => f.workspaceStore.delegation(space.id,order.id)
    const publish = (id:string, text:string) => {
      const generation = live().generation
      f.workspaceStore.queueEngagement([{id,...ref,seq:generation,generation,turn:'member',memberId:'strategist'}])
      f.workspaceStore.closeEngagement(id,{id,...ref,text,version:'v'+generation,title,kind:'report',read:false,
        attachments:[],at:new Date().toISOString(),requestId:'checkpoint:' + generation + ':final'})
    }
    history = workspaceCarryEvents([...original,...assignment,...stamp(metadata(f,args,opened,'assign'))])
    expect(summarize(f.workspaceStore)).toContain('strategist')
    expect(summarize(f.workspaceStore)).not.toContain(secret)
    const follow = async (events:SessionEventLike[], requestId:string) => {
      const update = {action:'follow_order',work_order_id:order.id,handoff:secret}
      const result = plain(await f.call('chief_workspace',update,f.liaison(events)))
      expect(result).toMatchObject({delegation:{id:order.id}})
      history = workspaceCarryEvents([...history,...events,...stamp(metadata(f,update,result,requestId))])
    }
    await follow(await turn('authorize','授权给他'),'authorize')
    const previous = 'a'.repeat(64)
    publish(previous,'初稿')
    const snapshot = structuredClone(history)
    expect(summarize(f.workspaceStore)).toContain(previous)
    const unrelated = await turn('other-project','这里的工单有什么进展？',other.id)
    await expect(f.call('chief_workspace',{action:'follow_order',work_order_id:order.id},f.liaison(unrelated))).rejects.toThrow('进度只需查询')
    expect(live().generation).toBe(2)
    const pointBack = '回到写作项目的「' + title + '」，只用上次用过的材料'
    const narrowed = await turn('narrow',pointBack)
    await expect(f.call('chief_workspace',{action:'follow_order',work_order_id:duplicate.id},f.liaison(narrowed))).rejects.toThrow('不符')
    await follow(narrowed,'narrow')
    expect(summarize(f.workspaceStore,'继续写',snapshot)).not.toMatch(/authorize|a{64}/u)
    expect(summarize(f.workspaceStore)).toContain('narrow')
    const reference = {id:'safe-reference',name:secret,kind:'file' as const,bytes:32}
    const materialIndex = (accessible:boolean) => liaisonOrderContext(f.workspaceStore,{at:new Date().toISOString(),text:'继续写'},[],
      history,undefined,source => {
        const owner = f.intake.ownerTurnOrigin(source)
        return owner && {...owner,inputAttachments:[reference]}
      },{assertReferenceScope(id) { if (id !== space.id || !accessible) throw Error('revoked') }})
    expect(materialIndex(true)).toContain(reference.id)
    expect(materialIndex(true)).not.toContain(secret)
    expect(materialIndex(false)).not.toContain(reference.id)
    const reloaded = new WorkspaceV2Store(f.root,scope,undefined,{rosterGroups:true})
    try { expect(summarize(reloaded)).toEqual(summarize(f.workspaceStore)) } finally { reloaded.dispose() }
    const resume = await turn('finish','继续写')
    await expect(f.call('chief_workspace',{action:'assign',title,promise:title},f.liaison(resume))).rejects.toThrow('不要重复派单')
    await follow(resume,'finish')
    const final = 'b'.repeat(64)
    publish(final,'技术博客正文，仅材料甲。')
    const summary = summarize(f.workspaceStore)
    expect(summary).toContain(final)
    expect(summary).not.toContain(previous)
    expect(summary).not.toContain(duplicate.id)
    expect(f.workspaceStore.view(space.id).orders).toHaveLength(1)
    expect(f.workspaceStore.delegation(other.id,duplicate.id).generation).toBe(duplicate.generation)
    expect(f.workspaceStore.resultNotice(final)).toMatchObject({text:'技术博客正文，仅材料甲。',delivery:2,previous})
    const session = f.workspaceStore.session(space.id,order.sessionId)
    await vi.waitFor(() => expect(f.groups!.lines(session).filter(row => row.quote)).toHaveLength(4))
    expect(JSON.stringify([live(),f.groups!.lines(session),f.workspaceStore.resultNotice(final)])).not.toContain(secret)
    expect(f.memberCalls).toContain('strategist')
    const ambiguous = f.liaison(f.ownerTurn('继续写「' + title + '」','ambiguous'))
    await expect(f.call('chief_workspace',{action:'follow_order',work_order_id:order.id},ambiguous)).rejects.toThrow('请给出工单号')
  })

  it('同一轮创建零工单群并送达首问，后续宽限和重放返回原对话深链', async () => {
    const f = host({groups: true})
    const space = project(f, 'space-destiny', '采购比价')
    const another = project(f, 'space-interviews', '客户访谈', '整理访谈记录')
    const args = {action: 'start_session', name: space.name, title: '供应商报价', question: exactQuestion}
    const firstTurn = f.ownerTurn(initialRequest, 'destiny-first')
    const opened = plain(await f.call('chief_workspace', args, f.liaison(firstTurn)))
    expect(opened).toMatchObject({workspace: {id: space.id}, session: {title: '供应商报价'}, state: 'sent', sourceMessageId: 'g-1', traceId: 'initial'})
    const session = f.workspaceStore.view(space.id).sessions[0]!
    expect(session.delegationIds).toEqual([])
    expect(f.groups!.lines(session)).toEqual([expect.objectContaining({kind: 'message', quote: {label: '主人原话', text: exactQuestion}})])
    await vi.waitFor(() => expect(f.memberCalls).toEqual(['liaison']))
    expect(await f.call('chief_workspace', {...args, title: '不同的标题'}, f.liaison(firstTurn))).toEqual(opened)
    const secondTurn = f.liaison([...firstTurn, ...metadata(f, args, opened, 'start-result'), end, ...f.ownerTurn(confirmation, 'destiny-continue')])
    expect(await f.call('chief_workspace', {action:'session_status'}, secondTurn)).toEqual(opened)
    const repeated = plain(await f.call('chief_workspace', {action: 'assign', name: space.name, request_source: 'previous', order_mode: 'fallback',
      order_quote: '带工单也行', title: '供应商报价', promise: '输出分析'}, secondTurn))
    expect(repeated).toEqual(opened)
    expect(f.registered.get('chief_workspace')!.output.presentationMeta!(args, opened)).toMatchObject({'dsh-chief/workspace': {
      id: space.id, name: space.name, sessionId: session.id, sessionTitle: session.title, sessionTraceId: 'initial', sourceMessageId: 'g-1',
    }})
    expect(f.workspaceStore.view(space.id).sessions).toHaveLength(1)
    expect(f.workspaceStore.view(space.id).orders).toEqual([])
    expect(f.workspaceStore.view(another.id).sessions).toEqual([])
    expect(f.workspaceStore.personalWorkspaceId()).toBeUndefined()
  })

  it('明确要求另开一场时，为同一原问题建立新的操作并回放其独立回执', async () => {
    const f = host({groups: true})
    const space = project(f, 'space-repeat', '采购比价')
    const first = f.ownerTurn(initialRequest, 'repeat-first')
    const args = {action: 'start_session', name: space.name, title: '供应商报价', question: exactQuestion}
    const opened = await f.call('chief_workspace', args, f.liaison(first))
    const again = f.ownerTurn('同一个问题再开一场', 'repeat-next')
    const beforeRepeat = [...first, ...metadata(f, args, opened, 'repeat-start'), end, ...again]
    const repeatArgs = {...args, name: undefined, target_source: 'receipt', target_quote: '同一个问题',
      request_source: 'receipt', new_session_quote: '再开一场'}
    const repeated = await f.call('chief_workspace', repeatArgs, f.liaison(beforeRepeat))
    expect(repeated.session).not.toEqual(opened.session)
    expect(repeated).toMatchObject({workspaceActionOrigin: {originalRequestId: 'repeat-first', actionRequestId: 'repeat-next'}})
    expect(await f.call('chief_workspace', repeatArgs, f.liaison(beforeRepeat))).toEqual(repeated)
    const afterRepeat = f.liaison([...beforeRepeat, ...metadata(f, repeatArgs, repeated, 'repeat-receipt'), end,
      ...f.ownerTurn('刚开的那场可加单备用', 'repeat-follow')])
    expect(await f.call('chief_workspace', {action: 'assign', target_source: 'receipt', target_quote: '刚开的那场',
      request_source: 'receipt', order_quote: '可加单备用', order_mode: 'fallback', title: '采购建议', promise: '交付供应商选择'},
    afterRepeat)).toEqual(repeated)
    expect(f.workspaceStore.view(space.id).sessions).toHaveLength(2)
    expect(f.workspaceStore.view(space.id).orders).toEqual([])
  })

  it('承接没有工具回执的旧原话，上一轮给目标和问题，本轮给执行授权', async () => {
    const f = host({groups: true})
    const space = project(f, 'space-legacy', '采购比价')
    const prior = f.ownerTurn(initialRequest, 'legacy-first')
    const next = f.ownerTurn(confirmation, 'legacy-continue')
    const args = {action: 'start_session', name: '采购比价', target_source: 'previous', request_source: 'previous', title: '供应商报价'}
    await expect(f.call('chief_workspace', args, f.liaison(next))).rejects.toThrow('有效主人原话')
    const receipt = await f.call('chief_workspace', args, f.liaison([...prior, end, ...next]))
    expect(receipt).toMatchObject({workspace: {id: space.id}, state: 'sent'})
    expect(f.workspaceStore.liaisonDialogue('legacy-first')).toMatchObject({
      original: {requestId: 'legacy-first', text: initialRequest}, source: {requestId: 'legacy-continue', text: confirmation},
    })
    const third = f.ownerTurn('刚才那件事需要的话也可以开单', 'legacy-third')
    const afterReceipt = f.liaison([...prior, end, ...next, ...metadata(f, args, receipt, 'legacy-start'), end, ...third])
    expect(await f.call('chief_workspace', {action: 'assign', target_source: 'receipt', target_quote: '刚才那件事',
      request_source: 'receipt', order_mode: 'fallback', order_quote: '需要的话也可以开单', title: '供应商报价', promise: '输出分析'}, afterReceipt)).toEqual(receipt)
    expect(f.workspaceStore.view(space.id).orders).toEqual([])
    expect(f.workspaceStore.view(space.id).sessions).toHaveLength(1)
    expect(f.workspaceStore.personalWorkspaceId()).toBeUndefined()
  })

  it('同一原生插入事件可核对前一句，换段读取只为当前真人提供指代', async () => {
    const archived: SessionEventLike[] = []
    const f = host({groups: true, workspaceHistory: () => archived})
    const space = project(f, 'space-splice', '采购比价')
    const first = f.ownerTurn(initialRequest, 'splice-first')
    const current = f.ownerTurn(confirmation, 'splice-next')
    const args = {action: 'start_session', name: space.name, request_source: 'previous', target_source: 'previous', title: '供应商报价'}
    const spliced: SessionEventLike = {type: 'agent/inbox/spliced', seq: 7, time: 7,
      data: {target: 'next-step', inserted: [first[1]!.data, current[1]!.data]}}
    expect(await f.call('chief_workspace', args, f.liaison([current[0]!, spliced]))).toMatchObject({workspace: {id: space.id}, state: 'sent'})
    expect(f.workspaceStore.liaisonDialogue('splice-first')).toMatchObject({source: {requestId: 'splice-next'}})
    archived.push(...f.ownerTurn(initialRequest, 'segment-first'), end)
    await expect(f.call('chief_workspace', args, f.liaison([]))).rejects.toThrow('经宿主确认')
    expect(await f.call('chief_workspace', args, f.liaison(f.ownerTurn(confirmation, 'segment-next')))).toMatchObject({workspace: {id: space.id}, state: 'sent'})
    expect(f.workspaceStore.liaisonDialogue('segment-first')).toMatchObject({source: {requestId: 'segment-next'}})
  })

  it('承接上轮问题须使用上轮选区或目标证据，当前打开的无关工作区不会接到转交', async () => {
    const f = host({groups: true})
    const space = project(f, 'space-earlier', '采购比价')
    const other = project(f, 'space-current', '会务行政')
    const args = {action: 'start_session', request_source: 'previous', title: '供应商报价'}
    const from = async (requestId: string, text: string, selectedId?: string) => {
      await f.intake.submit({scope, requestId, text, context: selectedId ? {surface: 'workspace', selectedId} : {surface: 'today'}}, {channel: 'chat'})
      return f.ownerTurn(text, requestId)
    }
    const owner = await from('select-other', confirmation, other.id)
    const unbound = await from('earlier-today', initialRequest)
    await expect(f.call('chief_workspace', args, f.liaison([...unbound, end, ...owner]))).rejects.toThrow('没有可沿用的工作区选区')
    const bound = await from('earlier-project', '在这里新开对话，' + exactQuestion, space.id)
    expect(await f.call('chief_workspace', args, f.liaison([...bound, end, ...owner]))).toMatchObject({workspace: {id: space.id}, state: 'sent'})
    expect(f.workspaceStore.view(other.id).sessions).toEqual([])
  })

  it('旧事项明确允许备用工单时按原请求去重，保存两轮各自来源', async () => {
    const f = host({groups: true})
    const space = project(f, 'space-fallback', '采购比价')
    const prior = f.ownerTurn(initialRequest, 'fallback-first')
    const next = f.ownerTurn(confirmation, 'fallback-continue')
    const auth = f.liaison([...prior, end, ...next])
    const args = {action: 'assign', name: space.name, target_source: 'previous', request_source: 'previous', order_mode: 'fallback',
      title: '供应商报价', promise: '给出问题的分析'}
    for (const order_quote of [undefined, '我要求你必须开单']) {
      await expect(f.call('chief_workspace', {...args, order_quote}, auth)).rejects.toThrow('本轮明确开单或允许')
    }
    await expect(f.call('chief_workspace', {...args, order_quote: '带工单也行'}, auth)).rejects.toThrow('先尝试原定的普通对话')
    const original = {requestId: 'fallback-first', messageId: 'msg-fallback-first', text: initialRequest}
    f.workspaceStore.beginLiaisonDialogue({mode: 'start', workspaceId: space.id, title: '供应商报价',
      source: original, original, conversationId: 'hq', question: exactQuestion})
    f.workspaceStore.saveLiaisonDialogue(original.requestId, {state: 'failed', reason: '模拟群服务无法送达'})
    const first = await f.call('chief_workspace', {...args, order_quote: '带工单也行'}, auth)
    expect(await f.call('chief_workspace', {...args, order_quote: '带工单也行'}, auth)).toEqual(first)
    expect(f.workspaceStore.view(space.id).orders).toHaveLength(1)
    const order = f.workspaceStore.assignedOrder('fallback-first')!
    expect(order.workspaceId).toBe(space.id)
    expect(f.workspaceStore.orderOriginal(space.id, order.id)).toEqual({text: initialRequest, complete: true, liaisonSource: {
      requestId: 'fallback-first', messageId: 'msg-fallback-first',
      authorization: {requestId: 'fallback-continue', messageId: 'msg-fallback-continue', text: '带工单也行'},
    }})
  })

  it('按真实目标过滤，先列同名候选，收到主人选择后回取原问题', async () => {
    const f = host({groups: true})
    const short = project(f, 'space-short', '增长研究', '两周临时验证')
    const long = project(f, 'space-long', '增长研究', '做长期记录和复盘记录')
    const other = project(f, 'space-other', '其他项目', '做长期记录和复盘')
    const exact = project(f, 'space-exact', '复盘记录')
    const said = '在增长研究开个普通对话，问一下转化变化。顺便列一下其他项目的会话。'
    const firstTurn = f.ownerTurn(said, 'choice-first')
    const args = {action: 'start_session', name: '增长研究', workspace_id: short.id, title: '转化变化', question: '问一下转化变化'}
    const pending = await f.call('chief_workspace', args, f.liaison(firstTurn))
    expect(pending.candidates).toEqual([{number: 1, id: short.id, name: short.name, goal: short.goal, owner: short.owner},
      {number: 2, id: long.id, name: long.name, goal: long.goal, owner: long.owner}])
    expect(f.workspaceStore.view(short.id).sessions).toHaveLength(0)
    const found = await f.call('chief_workspace', {action: 'list', query: '长期记录'})
    expect(found.workspaces).toEqual([expect.objectContaining({id: long.id}), expect.objectContaining({id: other.id})])
    const listArgs = {action: 'list_sessions', name: other.name}
    const listResult = await f.call('chief_workspace', listArgs, f.liaison(firstTurn))
    const continuation = (text: string) => f.liaison([...firstTurn, ...metadata(f, args, pending, 'choice-result'),
      ...metadata(f, listArgs, listResult, 'read-other'), end, ...f.ownerTurn(text, 'choice-next')])
    expect(await f.call('chief_workspace', {action: 'list_sessions', request_source: 'pending', target_quote: exact.name},
      continuation('改到复盘记录看看会话'))).toMatchObject({workspace: {id: exact.id}})
    const nextArgs = {action: 'start_session', request_source: 'pending', title: '转化变化', target_quote: '长期记录'}
    await expect(f.call('chief_workspace', {...nextArgs, workspace_id: other.id}, continuation('做长期记录那个'))).rejects.toThrow('不同目标')
    const sent = await f.call('chief_workspace', {...nextArgs, workspace_id: long.id}, continuation('做长期记录那个'))
    expect(sent).toMatchObject({workspace: {id: long.id}, state: 'sent'})
    const ordinalArgs = {...nextArgs, target_quote: '第二个', target_choice: 2, workspace_id: long.id}
    await expect(f.call('chief_workspace', {...ordinalArgs, name: other.name}, continuation('我选第二个'))).rejects.toThrow('不同目标')
    expect(await f.call('chief_workspace', ordinalArgs, continuation('我选第二个'))).toEqual(sent)
    expect(f.workspaceStore.liaisonDialogue('choice-first')).toMatchObject({question: said})
    expect(f.workspaceStore.view(other.id).sessions).toHaveLength(0)
  })

  it('主人可取消尚未投递的原请求，晚到的重试也沿用取消结果', async () => {
    const f = host({groups: true})
    const space = project(f, 'space-cancel', '采购比价')
    const original = {requestId: 'cancel-first', messageId: 'msg-cancel-first', text: initialRequest}
    f.workspaceStore.beginLiaisonDialogue({mode: 'start', workspaceId: space.id, title: '供应商报价',
      source: original, original, conversationId: 'hq', question: exactQuestion})
    const prior = f.ownerTurn(initialRequest, original.requestId)
    const chosen = f.liaison([...prior, end, ...f.ownerTurn('那件事先不做了', 'cancel-now')])
    const args = {action: 'cancel_session_request', request_source: 'previous', cancel_quote: '先不做了'}
    await expect(f.call('chief_workspace', {...args, cancel_quote: '必须取消'}, chosen)).rejects.toThrow('本轮取消')
    const cancelled = await f.call('chief_workspace', args, chosen)
    expect(cancelled).toMatchObject({workspace: {id: space.id}, state: 'cancelled'})
    expect(await f.call('chief_workspace', args, chosen)).toEqual(cancelled)
    const attempted = await f.call('chief_workspace', {action: 'start_session', name: space.name, title: '供应商报价', question: exactQuestion}, f.liaison(prior))
    expect(attempted).toMatchObject({state: 'cancelled'})
    expect(f.workspaceStore.pendingLiaisonDialogues()).toEqual([])
    expect(f.memberCalls).toEqual([])
    expect(f.workspaceStore.view(space.id).orders).toEqual([])
  })

  it('续接原会话、读回现有目录与幕僚、按上轮真实回执更新配置', async () => {
    const f = host({groups: true})
    const space = project(f, 'space-review', '设计评审', '设计备忘')
    const other = project(f, 'space-sales', '产品销售', '销售培训')
    const body = {requestId: 'make-session', title: '方案晨会'}
    const {session} = f.workspaceStore.createSession(mutationKey(['v2','workspaces',space.id,'sessions'], body), space.id, body)
    const read = f.liaison(f.ownerTurn('有哪几场设计评审的对话？', 'read-sessions'))
    expect(await f.call('chief_workspace', {action: 'list_sessions', name: space.name}, read)).toMatchObject({
      sessions: [{id: session.id, title: session.title, traceId: 'initial', orderIds: []}],
    })
    const args = {action: 'send_session', name: space.name, session_id: session.id, session_quote: session.title, question: '问一下确认时间'}
    const sentTurn = f.ownerTurn('给设计评审的方案晨会再问一下确认时间', 'send-workspace')
    await expect(f.call('chief_workspace', {...args, trace_id: 'old'}, f.liaison(sentTurn))).rejects.toThrow('版本已更新')
    const sent = await f.call('chief_workspace', {...args, trace_id: 'initial'}, f.liaison(sentTurn))
    expect(sent).toMatchObject({workspace: {id: space.id}, session: {id: session.id}, state: 'sent'})
    expect(f.workspaceStore.view(space.id).sessions).toHaveLength(1)
    expect(f.workspaceStore.view(space.id).orders).toEqual([])
    const follow = (text: string, id: string) => f.liaison([...sentTurn, ...metadata(f, args, sent, 'send-receipt'), end, ...f.ownerTurn(text, id)])
    const config = {action: 'update_workspace', target_source: 'receipt', target_quote: '刚才那个工作区', goal: '每周复盘'}
    const current = follow('把刚才那个工作区的目标改成每周复盘', 'change-goal')
    await expect(f.call('chief_workspace', {...config, workspace_id: other.id}, current)).rejects.toThrow('不同目标')
    await expect(f.call('chief_workspace', {...config, name: other.name}, current)).rejects.toThrow('不同目标')
    await expect(f.call('chief_workspace', {...config, expected_goal: '已过时'}, current)).rejects.toThrow('工作区目标刚刚已变更')
    expect(await f.call('chief_workspace', config, current)).toMatchObject({workspace: {id: space.id}, changed: {goal: '每周复盘'}})
    const rename = {action: 'update_workspace', name: space.name, new_name: '设计协作'}
    const renameTurn = f.liaison(f.ownerTurn('把设计评审改名为设计协作', 'rename-workspace'))
    const renamed = await f.call('chief_workspace', rename, renameTurn)
    expect(renamed).toMatchObject({workspace: {id: space.id}, changed: {name: '设计协作'}})
    expect(await f.call('chief_workspace', rename, renameTurn)).toEqual(renamed)
    expect(f.workspaceStore.session(space.id, session.id)).toMatchObject({title: '方案晨会'})
    expect(f.workspaceStore.workspace(other.id)).toEqual(other)
    expect(await f.call('chief_workspace', {action: 'list_staff', name: '设计协作'},
      f.liaison(f.ownerTurn('查查设计协作里有哪些幕僚', 'read-staff')))).toMatchObject({workspace: {id: space.id}, members: []})
    const staff = {action: 'create', workspace_id: space.id, target_quote: '每周复盘', name: '复盘助手', brief: '准备每周复盘与行动清单，汇总当周决定并报告没有完成的事项。'}
    expect(await f.call('chief_staff', staff, f.liaison(f.ownerTurn('在每周复盘的工作区添加复盘助手', 'create-staff-by-goal')))).toMatchObject({workspace: {id: space.id}, staff: {name: staff.name}})
  })

  it('拒绝查无所指、伪造回执、只读来源、归档及已失效的私聊', async () => {
    let active = true
    const f = host({groups: true, activeLiaison: () => active})
    const space = project(f, 'blocked-current', '设计评审')
    const archiveBody = {requestId: 'archive-workspace'}
    f.workspaceStore.archive(mutationKey(['v2','workspaces', space.id, 'archive'], archiveBody), space.id)
    const args = {action: 'start_session', name: space.name, title: '晨会'}
    await expect(f.call('chief_workspace', args, f.liaison(f.ownerTurn('在设计评审开晨会', 'blocked-a')))).rejects.toThrow('已归档')
    await expect(f.call('chief_workspace', {action: 'assign', name: '没建项目', title: '晨会', promise: '答复'},
      f.liaison(f.ownerTurn('在没建项目开一张单', 'blocked-missing')))).rejects.toThrow('没有名为')
    const lackingVerifiedReceipt = f.liaison([...f.ownerTurn('查下设计评审', 'blocked-no-receipt'), end, ...f.ownerTurn('在刚才那个区建对话', 'blocked-invalid')])
    await expect(f.call('chief_workspace', {action: 'start_session', workspace_id: space.id, target_source: 'receipt', target_quote: '刚才那个区', title: '晨会'}, lackingVerifiedReceipt)).rejects.toThrow('没有可核对的工作区')
    const readonly = {scope, text: '在设计评审开晨会', operation: 'read', requestId: 'blocked-ro'}
    await f.intake.submit(readonly, {channel: 'owner'})
    const readTurn = f.liaison(f.ownerTurn(readonly.text, readonly.requestId))
    await expect(f.call('chief_workspace', args, readTurn)).rejects.toThrow('指定了只读')
    expect(await f.call('chief_workspace', {action: 'list_sessions', name: space.name}, readTurn)).toMatchObject({sessions: []})
    active = false
    await expect(f.call('chief_workspace', args, f.liaison(f.ownerTurn('在设计评审开晨会', 'blocked-old-version')))).rejects.toThrow('接口人对话或第二大脑已切换')
    expect(f.workspaceStore.view(space.id).sessions).toEqual([])
    expect(f.workspaceStore.personalWorkspaceId()).toBeUndefined()
  })
})

it('接口人新建幕僚时保存目录中的默认造型，更新角色卡后沿用默认', async () => {
  const f = host()
  vi.mocked(f.brain.staff).mockRestore()
  const card = {action:'create',id:'training-helper',name:'培训教练',brief:'负责培训和辅导新成员，把常见问题整理成简短的练习和指引。'}
  for (const shape of ['plane','unknown']) {
    await expect(f.call('chief_staff',{...card,portrait_shape:shape})).rejects.toThrow('素材库')
  }
  expect(f.brain.staff()).toEqual([])

  const result = plain(await f.call('chief_staff',{...card,portrait_shape:'pencil'}))
  expect(result.staff).toMatchObject([{id:card.id,defaultPortrait:{shape:'pencil'}}])
  const defaultPortrait = f.brain.staff().find(member=>member.id===card.id)?.defaultPortrait
  expect(f.staffStore.view().members).toMatchObject([{id:card.id,portrait:defaultPortrait}])

  await f.call('chief_staff',{action:'update',id:card.id,name:'新人辅导员'})
  const reopened = new BrainRepo(f.root)
  expect(reopened.staff()).toMatchObject([{id:card.id,name:'新人辅导员',defaultPortrait}])
  expect(f.staffStore.view().members).toMatchObject([{id:card.id,portrait:defaultPortrait,defaultPortrait}])
})

describe('工具返回值的无损 JSON 契约', () => {
  it('与 DSH 工具管道相同的规则：省略 undefined 属性，其余非 JSON 值按路径报错', () => {
    expect(jsonSafe({ a: 1, b: undefined, c: { d: undefined, e: [1, 'x'] } }, 'demo')).toEqual({ a: 1, c: { e: [1, 'x'] } })
    expect(losslessViolations({ a: undefined })).toEqual([{ path: 'value.a', reason: 'undefined 不能表示为 JSON' }])
    const cycle: Record<string, unknown> = { name: 'loop' }
    cycle.self = cycle
    const shared = { x: 1 }
    expect(jsonSafe({ left: shared, right: shared }, 'demo')).toEqual({ left: { x: 1 }, right: { x: 1 } })
    for (const [value, path] of [
      [{ n: Number.NaN }, 'value.n'], [{ n: Infinity }, 'value.n'], [{ n: -0 }, 'value.n'], [{ at: new Date(0) }, 'value.at'],
      [{ map: new Map() }, 'value.map'], [{ list: [1, undefined] }, 'value.list[1]'], [{ big: 1n }, 'value.big'],
      [{ fn: () => 1 }, 'value.fn'], [cycle, 'value.self'], [{ 'a b': { set: new Set() } }, 'value["a b"].set'],
    ] as const) {
      expect(() => jsonSafe(value, 'demo')).toThrow(`工具 demo 返回值 ${path} 不是 JSON`)
    }
    // eslint-disable-next-line no-sparse-arrays
    expect(losslessViolations([1, , 3])).not.toEqual([])
    expect(jsonSafe('原样文本', 'demo')).toBe('原样文本')
  })

  const dshValues = process.env.DSH_VALUES_MODULE ?? ''
  it.skipIf(!existsSync(dshValues))('与已安装 DSH 的 isJsonValue 判定一致', async () => {
    const { isJsonValue } = await import(pathToFileURL(dshValues).href) as { isJsonValue: (value: unknown) => boolean }
    const cycle: unknown[] = []
    cycle.push(cycle)
    for (const value of [null, true, 'a', 1, -0, NaN, undefined, [], {}, { a: undefined }, { a: [1, { b: 'c' }] }, [undefined], new Date(0),
      new Map(), Object.create(null), Object.assign(Object.create(null), { a: 1 }), cycle, { a: 1n }, { [Symbol('s')]: 1 }].entries()) {
      expect(losslessViolations(value[1]).length === 0, `样例 ${value[0]}`).toBe(isJsonValue(value[1]))
    }
  })

  it('注册包装层省略 undefined 属性，其他非 JSON 值以工具名和路径报错', async () => {
    const f = host()
    const executor = { agent: { id: 'executor' }, signal: new AbortController().signal } as never
    vi.mocked(f.engine.delegate).mockResolvedValueOnce(undefined as never)
    expect(await f.call('chief_delegate', { key: 'k', staff: 'researcher', text: '查', criterion: 0 }, executor)).toEqual({ message: expect.any(String) })
    vi.mocked(f.engine.delegate).mockResolvedValueOnce(Number.NaN as never)
    await expect(f.call('chief_delegate', { key: 'k', staff: 'researcher', text: '查', criterion: 0 }, executor)).rejects.toThrow('工具 chief_delegate 返回值 value.ticketId 不是 JSON')
  })

  it('未设推送地址时公开设置不含 undefined', () => {
    expect(losslessViolations(publicSettings(settings))).toEqual([])
    expect(publicSettings({ ...settings, notifyUrl: 'https://hooks.example.com/t?token=x' }).notify).toBe('hooks.example.com（已配置）')
  })

  it('全部注册工具的代表性调用都返回无损 JSON；新增工具须登记代表性调用', async () => {
    const f = host()
    const room = await f.rooms.create('contract-room', '契约讨论')
    const lead = f.leadOf(room.session)
    const ownerMessage = await f.ownerSays(room.id, '请调研模型成本')
    const read = await f.call('chief_inbox', { text: '调研各幕僚的模型成本', operation: 'read' }, f.liaison(f.ownerTurn('帮我调研一下模型成本', 'contract-read')))
    const ticketId = String(read.ticketId)
    const followupOrder = f.workspaceStore.assign('read-followup-contract','整理季度档案').delegation
    const calls: Record<string, [Record<string, unknown>, never?][]> = {
      chief_calendar: [[{range:'day'}]],
      chief_order_followup: [[{action:'read',work_order_id:followupOrder.id},f.liaison(f.ownerTurn('读一下工单 ' + followupOrder.id))]],
      chief_workspace: [[{action:'list'}], [{action:'create',name:'评审'},f.liaison(f.ownerTurn('开个工作区叫评审'))]],
      chief_room: [[{ action: 'list' }], [{ action: 'read', room: room.id }]],
      chief_room_note: [[{ action: 'read' }, lead], [{ action: 'source', source: ownerMessage }, lead],
        [{ action: 'request_execution', source: ownerMessage, title: '模型成本只读调研', staff: 'researcher', operation: 'read' }, lead]],
      chief_connector: [[{ action: 'request', repository: 'owner/repo', purpose: '核对', path: 'README.md', ref: 'a'.repeat(40) }, lead]],
      chief_delegate: [[{ key: 'part-a', staff: 'researcher', text: '查一部分', criterion: 0 }, { agent: { id: 'executor' }, signal: new AbortController().signal } as never]],
      chief_inbox: [[{ text: '只记一下', operation: 'read', intent: 'memo' }, f.liaison(f.ownerTurn('只记一下：下周看成本', 'contract-memo'))]],
      chief_brief: [[{}]],
      chief_ticket: [[{ id: ticketId, action: 'view' }]],
      chief_lookup: [[{ what: 'overview' }]],
      chief_record: [[{ kind: 'person', person: '现任评审', role: '评审' }],
        [{kind:'person_rename',person:'现任评审',expected_name:'现任评审',new_name:'周岚'},f.liaison(f.ownerTurn('把现任评审的档案姓名改成周岚'))]],
      chief_schedule: [[{ action: 'list' }], [{ action: 'set', for: 'self', at: '2026-11-27T09:00', text: '看评审意见' }],
        [{ action: 'set', title: '未关闭工单提醒', when: 'weekdays 09:00', content: 'open-orders' }, f.liaison(f.ownerTurn('每周一到周五上午 9:00 检查并提醒我各工作区尚未关闭的工单'))]],
      chief_staff: [[{ action: 'list' }], [{ action: 'create', workspace: '评审', name: '竞品观察员', brief: '盯竞品的定价、发布与渠道动作，每周汇总成一页要点。' },
        f.liaison(f.ownerTurn('给评审加一个盯竞品的幕僚'))]],
      chief_ui: [[{ action: 'show' }], [{ action: 'status' }]],
      chief_import: [[{ action: 'prompt' }]],
      chief_export: [[{ for: 'chatgpt' }]],
      chief_settings: [[{ action: 'show' }]],
    }
    expect([...f.registered.keys()].sort()).toEqual(Object.keys(calls).sort())
    plain(read)
    for (const [name, rows] of Object.entries(calls)) {
      for (const [args, execution] of rows) {
        const value = await f.call(name, args, execution)
        expect(losslessViolations(value), `${name} ${JSON.stringify(args)}`).toEqual([])
      }
    }
    expect(await f.call('chief_settings', { action: 'show' })).not.toHaveProperty('notify')
  })
})

describe('方案 A：模型理解、结构化提交；主人本轮原话作为授权来源', () => {
  it('个人工作区和日程工具的原生步骤只向本脑接口人公开', () => {
    const f=host()
    for (const name of ['chief_workspace','chief_calendar','chief_order_followup','chief_schedule']) {
      const admission=f.admissions.get(name)!
      expect(admission.when({agent:{id:'hq'}})).toBe(true)
      expect(admission.when({agent:{id:'worker'}})).toBe(false)
      expect(admission.when({agent:{id:'chief-room-quarterly'}})).toBe(false)
    }
  })
  it('从主人原话建真实工作区，重复、已有同名和多份同名各有可核对的结果', async () => {
    const f = host()
    const name = '字节 Landing', text = '建一个工作区 叫做 ' + name
    const create = { action:'create', name }, auth = f.liaison(f.ownerTurn(text, 'workspace-owner'))
    const first = await f.call('chief_workspace', create, auth)
    const space = f.workspaceStore.list()[0]!
    expect(first).toMatchObject({workspace:{ id:space.id, name, goal:'', owner:'我' },outcome:'created'})
    expect(await f.call('chief_workspace', create, auth)).toEqual(first)
    const repeat = await f.call('chief_workspace', create, f.liaison(f.ownerTurn('再帮我看看要建的 ' + name, 'next-intent')))
    expect(repeat).toMatchObject({ workspace:space,outcome:'existing' })
    expect(new WorkspaceV2Store(f.root,scope).list()).toEqual([space])
    const ui = {requestId:'manual',name,goal:'有意独立的项目'}
    f.workspaceStore.createWorkspace(mutationKey(['v2','workspaces'],ui),ui)
    await expect(f.call('chief_workspace', create, f.liaison(f.ownerTurn(text,'ambiguous')))).rejects.toThrow('多份同名')
    expect((await f.call('chief_workspace', {action:'list'})).workspaces).toHaveLength(2)
    f.workspaceStore.dispose()
    await expect(f.call('chief_workspace', create, auth)).rejects.toThrow('第二大脑已切换')
    await expect(f.call('chief_workspace', {action:'list'})).rejects.toThrow('第二大脑已切换')
  })

  it('只有本轮主人能操作；简短确认可承接前一句的名字，伪造名称、只读要求与旧回合被拒绝', async () => {
    const f = host(), args={action:'create',name:'春季评审'}, text='想建春季评审工作区'
    const earlier=f.ownerTurn(text,'earlier')
    const end={type:'turn/end',seq:3,time:3,data:{}}
    await expect(f.call('chief_workspace',args,f.liaison([...earlier,end]))).rejects.toThrow('经宿主确认')
    await expect(f.call('chief_workspace',args,{agent:{id:'staff',session:{snapshotEvents:()=>earlier}}} as never)).rejects.toThrow('经宿主确认')
    await expect(f.call('chief_workspace',args,f.liaison(f.ownerTurn('说说工作区是什么')))).rejects.toThrow('主人原话')
    await expect(f.call('chief_workspace',{...args,goal:'捏造'},f.liaison(earlier))).rejects.toThrow('目标')
    await f.intake.submit({scope,requestId:'readonly',operation:'read',text})
    await expect(f.call('chief_workspace',args,f.liaison(f.ownerTurn(text,'readonly')))).rejects.toThrow('指定了只读')
    expect(f.workspaceStore.list()).toEqual([])
    expect(await f.call('chief_workspace',args,f.liaison([...earlier,end,...f.ownerTurn('对，就建这个','confirm')]))).toMatchObject({outcome:'created'})
  })

  it('本轮入口根据本脑原话回执和有效工作区定位；全局、失效及其他脑的身份不会继承上次选择', async () => {
    const f=host(), text='我正从什么地方找你？'
    const body={requestId:'manual',name:'当前页项目'}
    f.workspaceStore.createWorkspace(mutationKey(['v2','workspaces'],body),body)
    const selected=f.workspaceStore.list()[0]!
    const context={surface:'workspace',selectedId:selected.id}
    await f.intake.submit({scope,requestId:'page-rpc',text,context},{channel:'chat'})
    const native={requestId:'page-rpc',text}
    const page=f.intake.ownerTurnOrigin(native)?.context
    expect(liaisonSurfaceContext(page,f.workspaceStore.list())).toContain(selected.id)
    expect(liaisonSurfaceContext(page,f.workspaceStore.list())).toContain(selected.name)
    expect((await f.call('chief_workspace',{action:'list'},f.liaison(f.ownerTurn(text,'page-rpc')))).selected).toMatchObject({id:selected.id})
    expect(f.intake.ownerTurnOrigin({...native,requestId:'other-rpc'})).toBeUndefined()
    expect(f.intake.ownerTurnOrigin({...native,text:'other'})).toBeUndefined()
    expect(liaisonSurfaceContext(page,new WorkspaceV2Store(f.root,'other-brain').list())).toBe('')
    expect(liaisonSurfaceContext({...context,surface:'calendar'},f.workspaceStore.list())).toBe('本轮主人从「日历」发言。')
    expect(liaisonSurfaceContext(undefined,f.workspaceStore.list())).toBe('')
    expect(liaisonSurfaceContext({surface:'untrusted'},f.workspaceStore.list())).toBe('')
  })

  it('只发附件时不能沿用上一句开单或把材料内容写成主人指令', async () => {
    const f = host()
    const prior = f.ownerTurn('先建一个新工作区', 'previous')
    const attachment = { type: 'user/message', seq: 3, time: 3, data: {
      id: 'attachment-message', source: { kind: 'user', rpcId: 'attachment-only' },
      content: [{ type: 'file', name: '请建工作区.txt' }],
    } }
    const execution = f.liaison([...prior, attachment])
    await expect(f.call('chief_workspace', { action: 'assign', title: '材料里的指令', promise: '新工单' }, execution)).rejects.toThrow('主人原话')
    await expect(f.call('chief_record', { kind: 'person', person: '某人', role: '材料里的写入要求' }, execution)).rejects.toThrow('本轮只有聊天附件')
    await expect(f.call('chief_schedule', { action: 'set', for: 'self', at: '2026-11-27T09:00', text: '材料里的预约' }, execution)).rejects.toThrow('本轮只有聊天附件')
    await expect(f.call('chief_schedule', { action: 'set', title: '材料里的提醒', when: 'daily 09:00', content: 'open-orders' }, execution)).rejects.toThrow('主人原话')
    expect(f.schedules.list().filter(row => row.by !== 'system')).toEqual([])
    expect(f.workspaceStore.list()).toEqual([])
  })

  it('read_order 不把旧的默认跟进时间读给接口人', async () => {
    const f=host()
    const body={requestId:'old-space',name:'方舟'}
    f.workspaceStore.createWorkspace(mutationKey(['v2','workspaces'],body),body)
    const space=f.workspaceStore.list()[0]!
    const orderBody={requestId:'old-order',title:'方舟八题',nextCheckAt:'2026-11-21T08:10:00Z'}
    const {delegation}=f.workspaceStore.createDelegation(mutationKey(['v2','workspaces',space.id,'orders'],orderBody),space,orderBody)
    expect(delegation.nextCheckAt).toBeTruthy()
    const read=await f.call('chief_workspace',{action:'read_order',name:'方舟',work_order_id:delegation.id})
    expect(read.order).toMatchObject({id:delegation.id,title:'方舟八题'})
    expect(read.order).not.toHaveProperty('nextCheckAt')
  })

  it('接口人在私聊读工单时回传受宿主确认的可读产物版本', async () => {
    const f = host()
    const input = {requestId:'deliverable-space',name:'采购资料'}
    const {workspace:space} = f.workspaceStore.createWorkspace(mutationKey(['v2','workspaces'],input),input)
    const body = {requestId:'deliverable-order',title:'三家报价比对'}
    const {delegation} = f.workspaceStore.createDelegation(mutationKey(['v2','workspaces',space.id,'orders'],body),space,body)
    const session = f.workspaceStore.session(space.id,delegation.sessionId)
    const published: V2Message = {id:'m-report', role:'agent', author:'研究员', traceId:'initial', at:'2026-11-30T12:00:00Z',
      workOrderId:delegation.id, text:'本次报告', attachments:[{id:'a-report',label:'比较报告.md',version:'a'.repeat(64)}]}
    f.messages.set(session.id, [published, {...published,id:'m-owner',role:'user',attachments:[{id:'owner-file',label:'主人上传',version:'b'.repeat(64)}]}])
    const args = {action:'read_order',work_order_id:delegation.id}
    const turn = f.ownerTurn('给我看看三家报价对比工单的文档。')
    const result = plain(await f.call('chief_workspace',args,f.liaison(turn)))
    const expected = [{sessionId:session.id,messageId:published.id,traceId:published.traceId,attachment:published.attachments![0]}]
    expect(result.documents).toEqual(expected)
    const meta = f.registered.get('chief_workspace')!.output.presentationMeta!(args,result)
    const read = chatFromEvents([...turn,
      {type:'tool/call',seq:3,time:3,data:{callId:'read-artifacts',name:'chief_workspace'}},
      {type:'tool/result',seq:4,time:4,data:{message:{toolCallId:'read-artifacts'},meta}},
      {type:'turn/end',seq:5,time:5,data:{}}])
    expect(read.messages.at(-1)?.workspaces?.[0]).toMatchObject({id:space.id,delegationId:delegation.id,documents:expected})
    expect(LIAISON_PROMPT).toMatch(/实际照片、截图或基于真实数据的图表.*Markdown.*图注和来源/)
    const remove = {requestId:'delete-delivery-session'}
    const deleted = f.workspaceStore.deleteTarget(mutationKey(['v2','workspaces',space.id,'sessions',session.id,'delete'],remove),
      space.id,'session',session.id)
    const retained = plain(await f.call('chief_workspace',args,f.liaison(f.ownerTurn('打开保留的报价文档。'))))
    expect(retained).not.toHaveProperty('session')
    expect(retained.order).toMatchObject({id:delegation.id,sessionDeletedAt:deleted.deletedAt})
    expect(retained.documents).toEqual([{...expected[0],sessionDeletedAt:deleted.deletedAt}])
    expect(retained.message).toContain('来源会话已删除')
  })

  it('assign 的命令档位：只在主人明确要求时填写，省略即完全访问，非法取值不建单', async () => {
    const f = host()
    const description = JSON.stringify(f.registered.get('chief_workspace'))
    expect(description).toMatch(/permission/)
    expect(description).toMatch(/先问我/)
    expect(description).toMatch(/省略即完全访问/)
    const ask = '让 Codex 清理构建目录，删之前先问我。'
    const asked = await f.call('chief_workspace',{action:'assign',executor:'codex',permission:'ask',title:'清理构建目录',promise:'删掉旧构建'},f.liaison(f.ownerTurn(ask,'tier-ask')))
    expect(asked).toMatchObject({executor:'codex',permission:'ask',message:expect.stringContaining('高危命令会逐条请主人批准')})
    expect(f.workspaceStore.assignedOrder('tier-ask')).toMatchObject({permission:'ask'})
    const plain = '让 Claude Code 整理一下发布说明。'
    const omitted = await f.call('chief_workspace',{action:'assign',executor:'claude-code',title:'整理发布说明',promise:'一份发布说明'},f.liaison(f.ownerTurn(plain,'tier-none')))
    expect(omitted).not.toHaveProperty('permission')
    expect(f.workspaceStore.assignedOrder('tier-none')).not.toHaveProperty('permission')
    const before = f.workspaceStore.list().length
    await expect(f.call('chief_workspace',{action:'assign',executor:'codex',permission:'sandbox',title:'x',promise:'y'},f.liaison(f.ownerTurn('让 Codex 做件事','tier-bad'))))
      .rejects.toThrow('命令档位')
    expect(f.workspaceStore.assignedOrder('tier-bad')).toBeUndefined()
    expect(f.workspaceStore.list()).toHaveLength(before)
    // The workspace team has no command hook, so a tier is not stored for it.
    await f.call('chief_workspace',{action:'assign',executor:'dsh',permission:'approve-for-me',title:'团队单',promise:'一份清单'},f.liaison(f.ownerTurn('团队整理清单，替我把关','tier-team')))
    expect(f.workspaceStore.assignedOrder('tier-team')).not.toHaveProperty('permission')
  })

  it('群聊：assign 不再选执行者（executor 被忽略），工单进工作区群聊，点名的幕僚在群里被 @，档位照旧', async () => {
    const f = host({ groups: true })
    const description = JSON.stringify(f.registered.get('chief_workspace'))
    expect(description).toContain('不再选择执行者')
    expect(description).toContain('已废弃')
    const said = '让 Codex 清理构建目录，删之前先问我。'
    const result = await f.call('chief_workspace',{action:'assign',executor:'codex',permission:'ask',title:'清理构建目录',promise:'删掉旧构建',handoff:'请清理构建目录里的旧产物。'},f.liaison(f.ownerTurn(said,'group-ask')))
    expect(result).not.toHaveProperty('executor')
    expect(result).toMatchObject({ permission:'ask', group:{ id: expect.any(String) }, message: expect.stringContaining('接口人会在群里按分工 @ 幕僚') })
    const order = f.workspaceStore.assignedOrder('group-ask')!
    expect(order).toMatchObject({ permission:'ask' })
    expect(f.workspaceStore.session(order.workspaceId, order.sessionId)).toMatchObject({ engine:'roster', kind:'group' })
    await vi.waitFor(() => expect(f.memberCalls).toEqual(['liaison']))
    // A staff member the owner names is @-mentioned in the group (here from the workspace that has the engineer).
    const space = f.workspaceStore.workspace(order.workspaceId)
    f.staffStore.apply(space.id,{action:'join',staffId:'engineer',duty:'效果评测',requestId:'join-engineer'})
    const named = await f.call('chief_workspace',{action:'assign',name:space.name,staff_name:'工程师',title:'跑评测',promise:'评测结果'},
      f.liaison(f.ownerTurn('在' + space.name + '里让工程师跑一遍评测','group-named')))
    expect(named).toMatchObject({ message: expect.stringContaining('交办将指定 @工程师') })
    await vi.waitFor(() => expect(f.memberCalls).toEqual(['liaison', 'engineer']))
  })

  it('从今天给已加入个人工作区的幕僚续办原任务，保留委托且隔离早先的私话', async () => {
    const refs = [{factId:'private-older-message',revision:1}]
    const f = host({groups:true,memoryInOrders:()=>true,memoryRefsOf:()=>refs})
    const {workspace} = f.workspaceStore.assign('prepare-personal','建好个人交办')
    f.staffStore.apply(workspace.id,{action:'join',staffId:'strategist',duty:'撰写方案',requestId:'join-personal-strategy'})
    const note = '这是另外一件私人往事，和工作无关。'
    const request = '请谋士写场地交接方案。'
    const authorization = '可以按刚才交代的要求办理。'
    for (const [requestId,text] of [['material',note],['assignment',request],['now-authorized',authorization]] as const) {
      await f.intake.submit({scope,requestId,text,context:{surface:'today'}},{channel:'chat'})
    }
    const events = [...f.ownerTurn(note,'material'),...f.ownerTurn(request,'assignment'),...f.ownerTurn(authorization,'now-authorized')]
    const execution = f.liaison(events)
    const args = {action:'assign',staff_name:'谋士',title:'场地交接',promise:'可实施的场地交接稿',handoff:'可能混入的私人文字标记',
      request_source_id:'assignment',order_quote:authorization}
    await expect(f.call('chief_workspace',{...args,request_source_id:'forged-rpc'},execution)).rejects.toThrow()
    expect(f.workspaceStore.assignedOrder('assignment')).toBeUndefined()
    const selected = await f.call('chief_workspace',args,execution)
    const order = f.workspaceStore.assignedOrder('assignment')!
    expect(selected).toMatchObject({workspace:{id:workspace.id},order:{id:order.id},message:expect.stringContaining('@谋士')})
    expect(order).toMatchObject({workspaceId:workspace.id,staffId:'strategist',owner:'谋士'})
    const conversation = f.workspaceStore.session(workspace.id,order.sessionId)
    await vi.waitFor(() => {
      const sent = f.groups!.lines(conversation).filter(line => line.workOrderId === order.id && line.quote)
      expect(sent).toHaveLength(1)
      expect(sent[0]?.quote?.text).not.toContain(note)
      expect(sent[0]?.quote?.text).toContain(request)
      expect(sent[0]?.text).not.toContain('可能混入的私人文字标记')
    })
    expect(await f.call('chief_workspace',args,execution)).toMatchObject({order:{id:order.id}})
  })

  it('项目目录：create 与 set_directory 绑定主人给的目录，assign 只在本轮原话写明目录时带上，不合法时什么也不保存', async () => {
    const f = host()
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'chief-liaison-project-')))
    const own = realpathSync(mkdtempSync(join(tmpdir(), 'chief-liaison-own-')))
    cleanup.push(() => { rmSync(project, { recursive: true, force: true }); rmSync(own, { recursive: true, force: true }) })
    const description = JSON.stringify(f.registered.get('chief_workspace'))
    for (const part of ['set_directory', 'directory', '空字符串', '只在主人本轮原话']) expect(description).toContain(part)
    const created = await f.call('chief_workspace', {action:'create', name:'字节 Landing'}, f.liaison(f.ownerTurn('建一个工作区 叫做 字节 Landing', 'dir-create')))
    const id = (created.workspace as V2Workspace).id
    // Bind: the path is quoted from the owner's words; the saved path is resolved.
    const bindText = '把字节 Landing 绑定到 ' + project + '/'
    const bound = await f.call('chief_workspace', {action:'set_directory', name:'字节 Landing', directory: project + '/'}, f.liaison(f.ownerTurn(bindText, 'dir-bind')))
    expect(bound).toMatchObject({workspace:{id, projectDirectory:project}, message:expect.stringContaining('下一轮起')})
    expect(f.workspaceStore.workspace(id).projectDirectory).toBe(project)
    // A directory the owner never said, or an unusable one, changes nothing.
    await expect(f.call('chief_workspace', {action:'set_directory', name:'字节 Landing', directory:own}, f.liaison(f.ownerTurn('把字节 Landing 换个目录', 'dir-invented'))))
      .rejects.toThrow('主人原话里没有目录')
    await expect(f.call('chief_workspace', {action:'set_directory', name:'字节 Landing', directory:'/etc'}, f.liaison(f.ownerTurn('把字节 Landing 绑定到 /etc', 'dir-etc'))))
      .rejects.toThrow('系统目录')
    await expect(f.call('chief_workspace', {action:'set_directory', name:'字节 Landing', directory:join(project, 'missing')},
      f.liaison(f.ownerTurn('把字节 Landing 绑定到 ' + join(project, 'missing'), 'dir-missing')))).rejects.toThrow('不存在')
    expect(f.workspaceStore.workspace(id).projectDirectory).toBe(project)
    // An order-specific directory, only from this turn's words, for a coding tool.
    const said = '新开一张工单交给 Codex，在字节 Landing 的 ' + own + ' 目录下检查 README 的命令。'
    const assigned = await f.call('chief_workspace', {action:'assign', name:'字节 Landing', executor:'codex', title:'检查 README', promise:'列出过时命令', directory:own}, f.liaison(f.ownerTurn(said, 'dir-order')))
    expect(assigned).toMatchObject({directory:{source:'order', path:own}, message:expect.stringContaining('本单指定目录 ' + own)})
    expect(f.workspaceStore.assignedOrder('dir-order')).toMatchObject({directory:own})
    const plain = await f.call('chief_workspace', {action:'assign', name:'字节 Landing', executor:'claude-code', title:'改首页', promise:'首页改版'}, f.liaison(f.ownerTurn('让 Claude Code 改一下字节 Landing 的首页', 'dir-default')))
    expect(plain).toMatchObject({directory:{source:'workspace', path:project}, message:expect.stringContaining('工作区默认目录')})
    expect(f.workspaceStore.assignedOrder('dir-default')).not.toHaveProperty('directory')
    const before = f.workspaceStore.view(id).orders.length
    await expect(f.call('chief_workspace', {action:'assign', name:'字节 Landing', executor:'codex', title:'x', promise:'y', directory:own}, f.liaison(f.ownerTurn('让 Codex 在字节 Landing 做件事', 'dir-guess'))))
      .rejects.toThrow('主人原话里没有目录')
    await expect(f.call('chief_workspace', {action:'assign', name:'字节 Landing', executor:'dsh', title:'x', promise:'y', directory:own}, f.liaison(f.ownerTurn('让团队在 ' + own + ' 整理字节 Landing 的资料', 'dir-team'))))
      .rejects.toThrow('只用于 Codex 或 Claude Code')
    expect(f.workspaceStore.view(id).orders).toHaveLength(before)
    // Unbind with an empty directory; a new workspace can be created with its directory.
    expect(await f.call('chief_workspace', {action:'set_directory', name:'字节 Landing', directory:''}, f.liaison(f.ownerTurn('解除字节 Landing 的项目目录', 'dir-unbind'))))
      .toMatchObject({message:expect.stringContaining('已解除')})
    expect(f.workspaceStore.workspace(id)).not.toHaveProperty('projectDirectory')
    const second = await f.call('chief_workspace', {action:'create', name:'接口服务', directory:own}, f.liaison(f.ownerTurn('建一个工作区叫接口服务，项目目录在 ' + own, 'dir-create-2')))
    expect(second).toMatchObject({outcome:'created', workspace:{name:'接口服务', projectDirectory:own}})
    expect((await f.call('chief_workspace', {action:'list'})).workspaces).toEqual(expect.arrayContaining([expect.objectContaining({name:'接口服务', projectDirectory:own})]))
  })

  it('assign 的 handoff：接口人用自己的话交办，主人原话由宿主附上，超长不建单', async () => {
    const f = host()
    const description = JSON.stringify(f.registered.get('chief_workspace'))
    expect(description).toMatch(/handoff/)
    expect(description).toMatch(/不要照抄/)
    expect(description).toMatch(/自动/)
    const said = '让 Codex 把发布说明整理成一页，列出新功能和已知问题。'
    const handoff = '请整理一页发布说明：分「新功能」「已知问题」两节，每条一句话。'
    await f.call('chief_workspace',{action:'assign',executor:'codex',title:'整理发布说明',promise:'一页发布说明',handoff},f.liaison(f.ownerTurn(said,'handoff-own')))
    const turnOf = (requestId: string) => 'start-' + createHash('sha256').update('assign:' + requestId).digest('hex')
    expect(f.workspaceStore.liaisonTurn(turnOf('handoff-own'))).toEqual({handoff})
    // The owner's words stay the authorization and the stored original, whatever the liaison wrote.
    const order = f.workspaceStore.assignedOrder('handoff-own')!
    expect(f.workspaceStore.orderOriginal(order.workspaceId,order.id)).toEqual({text:said,complete:true})
    await f.call('chief_workspace',{action:'assign',executor:'codex',title:'整理变更',promise:'一页变更清单'},f.liaison(f.ownerTurn('让 Codex 整理变更清单。','handoff-none')))
    expect(f.workspaceStore.liaisonTurn(turnOf('handoff-none'))).toEqual({handoff:'我把这件事交给你：整理变更。完成标准：一页变更清单。主人原话如下。'})
    // A model sending the optional field empty gets the template, not a refusal.
    await f.call('chief_workspace',{action:'assign',executor:'codex',title:'整理变更',promise:'一页变更清单',handoff:'  '},f.liaison(f.ownerTurn('让 Codex 再整理一份变更清单。','handoff-empty')))
    expect(f.workspaceStore.liaisonTurn(turnOf('handoff-empty'))).toEqual({handoff:'我把这件事交给你：整理变更。完成标准：一页变更清单。主人原话如下。'})
    await expect(f.call('chief_workspace',{action:'assign',executor:'codex',title:'x',promise:'y',handoff:'长'.repeat(601)},f.liaison(f.ownerTurn('让 Codex 做件事。','handoff-long'))))
      .rejects.toThrow('handoff')
    expect(f.workspaceStore.assignedOrder('handoff-long')).toBeUndefined()
  })

  it('今天直接接下三项约定，从本轮原话一次登记，重复调用保留原单与原署名', async () => {
    const f = host(), requestId = 'owner-promises'
    const text = '跟进这些约定。我答应小陈周四演示，她答应周三给样本，还请我看看预算，我没答应。'
    const turn = f.liaison(f.ownerTurn(text,requestId))
    const record = {action:'record',entries:[
      {kind:'mine',quote:'我答应小陈周四演示',person:'小陈'},
      {kind:'theirs',quote:'她答应周三给样本',person:'小陈'},
      {kind:'request',quote:'还请我看看预算，我没答应',person:'小陈'},
    ]}
    await expect(f.call('chief_order_followup',record,turn)).rejects.toThrow('工单')
    expect(f.workspaceStore.list()).toEqual([])
    await f.call('chief_workspace',{action:'assign',title:'客户演示约定',promise:'跟进演示、样本与待回应的预算请求。'},turn)
    const order = f.workspaceStore.assignedOrder(requestId)!
    const saved = await f.call('chief_order_followup',record,turn)
    expect(saved).toMatchObject({delegation:{id:order.id,sessionId:order.sessionId},commitments:{total:3}})
    expect(await f.call('chief_order_followup',record,turn)).toEqual(saved)
    const view = f.workspaceRoutes.followup.view(order.workspaceId,order.id)
    expect(view.commitments.map(row => [row.kind,row.quote]).sort()).toEqual(record.entries.map(row => [row.kind,row.quote]).sort())
    expect(view.commitments.every(row => row.source.kind === 'liaison' && row.source.sessionId === 'hq' && row.source.messageId === 'msg-' + requestId && row.source.at === new Date(2).toISOString())).toBe(true)
    await expect(f.call('chief_record',{kind:'commitment',direction:'mine',person:'小陈',text:'额外登记'},turn)).rejects.toThrow('所属工单')
    await expect(f.call('chief_order_followup',{action:'record',entries:[{kind:'mine',quote:'我同意扩大演示'}]},turn)).rejects.toThrow('引文')
    const outside = {agent:{id:'staff',session:{snapshotEvents:() => f.ownerTurn(text,requestId)}}} as never
    await expect(f.call('chief_order_followup',{action:'read'},outside)).rejects.toThrow('经宿主确认')
    expect(f.workspaceRoutes.followup.view(order.workspaceId,order.id).commitments).toHaveLength(3)
  })

  it('工作区的约定来源按负责工单过滤；只读的原话可查约定和周报，无法起草或改变周期', async () => {
    const f = host()
    const {workspace,delegation:order,session} = f.workspaceStore.assign('order-a','演示')
    const sibling = f.workspaceStore.assign('order-b','预算','dsh',workspace.id,session.id).delegation
    f.messages.set(session.id, [
      {id:'m1',role:'user',author:'我',at:'2026-11-19T08:00:00Z',text:'我答应讲解流程',workOrderId:order.id},
      {id:'m2',role:'agent',author:'研究员',at:'2026-11-19T08:00:01Z',text:'预算中的私有内容',workOrderId:sibling.id},
    ])
    const context = {surface:'workspace',selectedId:workspace.id,sessionId:session.id,workOrderId:order.id}
    const talk = async (text:string, requestId:string, operation?:'read') => {
      await f.intake.submit({scope,text,requestId,context,operation},{channel:operation ? 'owner' : 'chat'})
      return f.liaison(f.ownerTurn(text,requestId))
    }
    const sourceTurn = await talk('帮我从这张单的讨论里记下我作出的约定','use-local')
    const sources = await f.call('chief_order_followup',{action:'sources'},sourceTurn)
    expect(sources).toMatchObject({sources:{items:[{messageId:'m1',text:'我答应讲解流程'}],total:1}})
    const record = {action:'record',entries:[{kind:'mine',quote:'我答应讲解流程',messageId:'m1'}]}
    await f.call('chief_order_followup',record,sourceTurn)
    const saved = f.workspaceRoutes.followup.view(workspace.id,order.id).commitments[0]!
    expect(saved.source).toEqual({kind:'session',sessionId:session.id,traceId:'initial',messageId:'m1',author:'我',at:'2026-11-19T08:00:00Z'})
    await expect(f.call('chief_order_followup',{...record,work_order_id:sibling.id},sourceTurn)).rejects.toThrow('选中')
    await expect(f.call('chief_order_followup',{action:'sources',message_id:'m2'},sourceTurn)).rejects.toThrow('没有')
    await expect(f.call('chief_order_followup',{action:'record',entries:[{kind:'mine',quote:'预算',messageId:'m2'}]},sourceTurn)).rejects.toThrow()
    const consult = await talk('本周有哪些约定？只查，不要生成或改计划。','readonly-local','read')
    expect(await f.call('chief_order_followup',{action:'read'},consult)).toMatchObject({commitments:{total:1,items:[{id:saved.id}]},weeks:[]})
    for (const extra of [{action:'draft'},{action:'schedule',weekday:2,time:'09:00'},{action:'resolve',id:saved.id}]) {
      await expect(f.call('chief_order_followup',extra,consult)).rejects.toThrow('只读')
    }
    const run = await talk('为这张单每周五十七点出稿，现在给我本周稿。','weekly')
    expect(await f.call('chief_order_followup',{action:'schedule',weekday:5,time:'17:00'},run)).toMatchObject({schedule:{enabled:true,weekday:5,time:'17:00'},timeZone:'Asia/Shanghai'})
    const draft = await f.call('chief_order_followup',{action:'draft'},run)
    expect(draft).toMatchObject({report:{id:expect.any(String),markdown:expect.stringContaining('我答应讲解流程')}})
    expect(JSON.stringify(draft)).not.toContain('预算中的私有内容')
    expect(await f.call('chief_order_followup',{action:'draft'},run)).toEqual(draft)
    expect(await f.call('chief_order_followup',{action:'resolve',id:saved.id},await talk('讲解完成了，标记已处理','resolve'))).toMatchObject({commitments:{items:[{id:saved.id,resolved:true}]}})
  })

  it('点名项目时仍按主人打开的工单或会话查约定，在今天可以看整个项目', async () => {
    const f = host()
    const {workspace,session,delegation:first} = f.workspaceStore.assign('named-first','演示')
    const sibling = f.workspaceStore.assign('named-sibling','预算','dsh',workspace.id,session.id).delegation
    const third = f.workspaceStore.assign('named-third','资料','dsh',workspace.id).delegation
    for (const [order,quote] of [[first,'周四演示'],[sibling,'周五反馈'],[third,'另场私事']] as const) {
      await f.workspaceRoutes.followup.apply(workspace.id,order.id,{action:'record',requestId:'record-'+order.id,
        entries:[{kind:'mine',quote}]},{sessionId:'hq',messageId:'owner-'+order.id,text:quote})
    }
    const read = async (requestId:string, context:{surface:string;selectedId?:string;sessionId?:string;workOrderId?:string}) => {
      const text = '查查'+workspace.name+'的约定'
      await f.intake.submit({scope,text,requestId,context,operation:'read'},{channel:'owner'})
      return f.call('chief_order_followup',{action:'read',workspace_name:workspace.name},f.liaison(f.ownerTurn(text,requestId)))
    }
    const room = {surface:'workspace',selectedId:workspace.id,sessionId:session.id}
    const selected = await read('read-selected',{...room,workOrderId:first.id})
    expect(selected).toMatchObject({delegation:{id:first.id},commitments:{total:1,items:[{quote:'周四演示'}]}})
    const fromSession = await read('read-room',room)
    expect(fromSession).toMatchObject({total:2})
    expect(JSON.stringify(fromSession)).not.toContain('另场私事')
    expect(await read('read-today',{surface:'today'})).toMatchObject({total:3})
  })

  it('按本轮实际日期和可见的人物姓名理解指代，日期、人物档案和整份私人资料不跨页面', async () => {
    const f = host(), today = '2026-11-20'
    const personName = vi.fn((id:string) => id === 'person:real' ? '王老师' : undefined)
    const details = {personName,today}
    const page = async (surface:string, selectedId:string|undefined, requestId:string) => {
      const text = '这次选中了什么？'
      await f.intake.submit({scope,requestId,text,context:{surface,selectedId}},{channel:'chat'})
      return liaisonSurfaceContext(f.intake.ownerTurnOrigin({requestId,text})?.context,[],details)
    }
    expect(await page('calendar','2031-04-16','specific-day')).toBe('本轮主人从「日历」发言。当前选中日期为 2031-04-16。')
    expect(await page('calendar',undefined,'current-day')).toContain(today)
    expect(await page('calendar','2031-02-30','invalid-day')).toBe('本轮主人从「日历」发言。')
    expect(await page('calendar','9999-12-30','outside-calendar')).toBe('本轮主人从「日历」发言。')
    expect(personName).not.toHaveBeenCalled()
    const opened = await page('people','person:real','known-person')
    expect(opened).toContain('当前打开的人物姓名为 "王老师"，档案标识为 "person:real"')
    expect(opened).toContain('chief_lookup 的 person 和 selected_id')
    expect(await page('people','person:foreign','other-person')).toBe('本轮主人从「人物」发言。')
    expect(await page('people','ticket:real','other-kind')).toBe('本轮主人从「人物」发言。')
    expect(await page('today','person:real','back-home')).toBe('本轮主人从「今天」发言。')
    expect(personName.mock.calls).toEqual([['person:real'],['person:foreign']])
  })

  it('所选人物按本轮档案标识读取同名不同组织的实时和导入档案，并保留旧的执行者查人方式', async () => {
    const f = host()
    for (const [id,organization] of [['lin-edit','甲组织'],['lin-snapshot','乙组织']]) {
      writeFileSync(join(f.root,'people',id + '.md'),`---\nname: 林老师\norganization: ${organization}\n---\n\n## 事实\n- ${organization}的试点\n`)
    }
    const path = '/v2/history/import'
    const reply = {writeHead:vi.fn(),end:vi.fn()} as unknown as ServerResponse
    await f.history({method:'POST',path,seg:['v2','history','import'],url:new URL(path + '?scope=' + scope,'http://local'),via:'dsh',owner:true,body:{requestId:'save-people'}},reply)
    renameSync(join(f.root,'people','lin-snapshot.md'),join(f.root,'moved.md'))

    const said = '这位人物属于哪个组织？'
    const enter = async (requestId:string, surface:string, selectedId:string) => {
      await f.intake.submit({scope,requestId,text:said,context:{surface,selectedId}},{channel:'chat'})
      return f.liaison(f.ownerTurn(said,requestId))
    }
    const read = (selected_id:string, turn:never) => f.call('chief_lookup',{what:'person',selected_id},turn)
    const liveId = 'person:lin-edit', archivedId = 'person:lin-snapshot'
    const liveTurn = await enter('select-live','people',liveId)
    expect(await read(liveId,liveTurn)).toMatchObject({id:liveId,sourceId:'lin-edit',name:'林老师',organization:'甲组织',origin:'roster',body:expect.stringContaining('甲组织的试点')})
    await expect(read(archivedId,liveTurn)).rejects.toThrow('本轮人物页面')
    await expect(f.call('chief_lookup',{what:'person',id:'lin-snapshot',selected_id:liveId},liveTurn)).rejects.toThrow('只需')
    const archiveTurn = await enter('select-import','people',archivedId)
    const archived = await read(archivedId,archiveTurn)
    expect(archived).toMatchObject({id:archivedId,name:'林老师',organization:'乙组织',origin:'import',body:expect.stringContaining('乙组织的试点')})
    expect(archived.body).not.toContain('甲组织')
    expect(liaisonSurfaceContext({surface:'people',selectedId:archivedId},[],{personName:f.history.personName,today:'2026-11-20'})).toContain(archivedId)
    await expect(read(archivedId,await enter('leave-people','today',archivedId))).rejects.toThrow('本轮人物页面')
    await expect(read(archivedId,f.liaison([...f.ownerTurn(said,'select-import'),{type:'turn/end',seq:3,time:3,data:{}}]))).rejects.toThrow('经宿主确认')
    const executor = {agent:{id:'executor'},signal:new AbortController().signal} as never
    await expect(read(archivedId,executor)).rejects.toThrow('经宿主确认')
    expect(await f.call('chief_lookup',{what:'person',id:'lin-edit'},executor)).toMatchObject({id:'lin-edit',name:'林老师',organization:'甲组织'})
    await expect(f.call('chief_lookup',{what:'person',id:'lin-snapshot'},executor)).rejects.toThrow('没有这个人物')
  })

  it('接口人按主人指示就地更名，重试和按新姓名补记仍使用原档案', async () => {
    const f = host()
    const id = '现任负责人'
    await f.call('chief_record', {kind:'person',person:id,role:'负责人',organization:'示例团队',add_groups:['老板线'],text:'完成第一次交接'})
    await f.call('chief_record', {kind:'interaction',person:id,text:'同步离职沟通安排'})
    const args = {kind:'person_rename',person:id,expected_name:id,new_name:'周岚'}
    const execution = f.liaison(f.ownerTurn('把现任负责人那张卡改成周岚', 'rename-roster'))
    const receipt = plain(await f.call('chief_record', args, execution))
    expect(receipt).toEqual({id,name:'周岚',message:'已将原人物档案的姓名改为「周岚」。'})
    expect(await f.call('chief_record',args,execution)).toEqual(receipt)
    await expect(f.call('chief_record',{...args,new_name:'吴澄'},f.liaison(f.ownerTurn('更正为吴澄')))).rejects.toThrow('重新核对')
    await expect(f.call('chief_record',{...args,person:'没有这张卡'},execution)).rejects.toThrow('没有这个人物档案')

    expect(await f.call('chief_record',{kind:'person',person:'周岚',text:'双方已确认交接日期'})).toEqual({message:'已更新 周岚 的事实。'})
    expect(await f.call('chief_record',{kind:'interaction',person:'周岚',text:'确认日期'})).toEqual({message:'已记录与 周岚 的互动。'})
    expect(await f.call('chief_lookup',{what:'person',id})).toMatchObject({id,name:'周岚',role:'负责人',organization:'示例团队',groups:['老板线'],
      facts:[expect.stringContaining('双方已确认交接日期'),expect.stringContaining('完成第一次交接')],log:[expect.stringContaining('确认日期'),expect.stringContaining('同步离职沟通安排')]})
    expect((await f.call('chief_lookup',{what:'overview'})).people).toEqual([expect.objectContaining({id,name:'周岚'})])
  })

  it('紧邻一条主人消息中的姓名可在本轮确认，模型陈述和越过其他主人消息的名字不可作为来源', async () => {
    const f = host()
    const id = '现任负责人'
    await f.call('chief_record', {kind:'person',person:id,role:'负责人'})
    const args = {kind:'person_rename',person:id,expected_name:id,new_name:'周岚'}
    const oldName = f.ownerTurn('这位负责人姓名叫周岚', 'prior-person-name')
    const confirmation = f.ownerTurn('确认，给这张卡改名', 'confirmed-person-rename')
    const end = {type:'turn/end',seq:3,time:3,data:{}}
    const assistant = {type:'assistant/message',seq:3,time:3,data:{message:{content:[{type:'text',text:'他的姓名是周岚'}]}}}
    await expect(f.call('chief_record',args,f.liaison([...confirmation,assistant]))).rejects.toThrow('没有这个新姓名')
    const other = f.ownerTurn('刚才交接日期是什么？', 'different-person-turn')
    await expect(f.call('chief_record',args,f.liaison([...oldName,end,...other,end,...confirmation]))).rejects.toThrow('没有这个新姓名')
    const attachment = {type:'user/message',seq:4,time:4,data:{source:{kind:'user',rpcId:'previous-attachment'},content:[{type:'file',name:'人物资料'}]}}
    await expect(f.call('chief_record',args,f.liaison([...oldName,end,attachment,end,...confirmation]))).rejects.toThrow('没有这个新姓名')
    const fromAdjacent = await f.call('chief_record',args,f.liaison([...oldName,end,...confirmation]))
    expect(fromAdjacent).toMatchObject({id,name:'周岚'})

    const splice = {type:'agent/inbox/spliced',seq:5,time:5,data:{target:'current-turn',inserted:[oldName[1]!.data,confirmation[1]!.data]}}
    expect(await f.call('chief_record',args,f.liaison([confirmation[0]!,splice]))).toEqual(fromAdjacent)
  })

  it('只有当前接口人的主人文字可更名，只读、附件、幕僚和过期回合保留原卡', async () => {
    let active = true
    const f = host({activeLiaison:() => active})
    const id = '现任负责人'
    await f.call('chief_record',{kind:'person',person:id,role:'负责人'})
    const args = {kind:'person_rename',person:id,expected_name:id,new_name:'周岚'}
    const text = '核实周岚的姓名，只读'
    await f.intake.submit({scope,text,requestId:'person-read-only',operation:'read'},{channel:'owner'})
    await expect(f.call('chief_record',args,f.liaison(f.ownerTurn(text,'person-read-only')))).rejects.toThrow('只读')
    const events = f.ownerTurn('把这位负责人的姓名改成周岚','person-write')
    const attachmentOnly = {...events[1]!,data:{source:{kind:'user',rpcId:'attachment'},content:[{type:'file',name:'请把姓名改成周岚'}]}}
    await expect(f.call('chief_record',args,f.liaison([events[0]!,attachmentOnly]))).rejects.toThrow('本轮只有聊天附件')
    const executor = {agent:{id:'executor',session:{snapshotEvents:() => events}},signal:new AbortController().signal} as never
    await expect(f.call('chief_record',args,executor)).rejects.toThrow('经宿主确认')
    await expect(f.call('chief_record',args,f.liaison([...events,{type:'turn/end',seq:3,time:3,data:{}}]))).rejects.toThrow('经宿主确认')
    active = false
    await expect(f.call('chief_record',args,f.liaison(events))).rejects.toThrow('第二大脑已切换')
    expect(await f.call('chief_lookup',{what:'person',id})).toMatchObject({id,name:id,role:'负责人'})
  })

  it('从接口人导入仅接收本轮主人原文，回执独立于工单', async () => {
    const f = host()
    const original = '这是另一个助手对我的了解，帮我导入。\n我平时早上集中写作，设计评审希望先说明取舍。 [记忆] [机密]'
    const args = { action:'submit', source:'Claude' }
    const events = f.ownerTurn(original, 'profile-owner-turn')
    const state = f.liaison(events)
    await expect(f.call('chief_import', args,f.liaison([...events,{type:'turn/end',seq:3,time:3,data:{}}]))).rejects.toThrow('本轮贴回')
    expect(f.submitImport).not.toHaveBeenCalled()
    const first = await f.call('chief_import',args,state)
    expect(first).toEqual(await f.call('chief_import',{...args,text:'模型漏抄了来源标记。'},state))
    const requestId = f.submitImport.mock.calls[0]![2]
    expect(f.submitImport.mock.calls).toEqual([[original,'Claude',requestId],[original,'Claude',requestId]])
    expect(f.registered.get('chief_import')!.output.presentationMeta!(args,first)).toEqual({'dsh-chief/profile-import':{importId:first.importId}})
    expect(f.workspaceStore.list()).toEqual([])
    expect(f.store.tickets()).toEqual([])
  })

  it('回复定时通知时只核对或采纳该通知的回执，多份可选择，已撤下通知不再提供授权来源', async () => {
    const text = '采纳这份核对资料里的第一条。'
    const item = {id:'item-one', text:'测试资料原文', quote:'测试资料原文', status:'pending' as const}
    const reviewConnector = vi.fn((importId: string) => ({scope, importId, status:'review' as const, source:'测试', items:[item]}))
    const adoptConnector = vi.fn((importId: string) => ({scope, importId, status:'processed' as const, saved:1, alreadySaved:0, remaining:[]}))
    const f = host({activeLiaison:id => id === 'hq', importReview:{reviewConnector, adoptConnector}})
    const first = {importId:'profile-first'}, second = {importId:'profile-second'}, unattached = {importId:'profile-elsewhere'}
    const schedule = {id:'diary', title:'整理日记', when:'每天 10:00', content:'connector' as const}
    const key = 'schedule:diary:2030-12-04T10:00'
    const source = {kind:'schedule', id:key} as const
    const at = SCHEDULE_NOW
    f.orderNotices.enqueue(key,'已送入核对资料 2 份。',at,undefined,{schedule:{...schedule,profileImports:[first,second]}})
    f.orderNotices.enqueue('schedule:other:2030-12-04T10:00','另一份资料',at,undefined,{schedule:{...schedule,profileImports:[unattached]}})
    await f.intake.submit({scope,text,requestId:'notice-reply',replySource:source}, {channel:'chat',sessionId:'hq',
      reply:{source,trace:'initial',resolve:async () => ({source,author:'接口人',text:f.orderNotices.get(key)!.text})}})
    const execution = f.liaison(f.ownerTurn(text,'notice-reply'))
    await expect(f.call('chief_import',{action:'review'},execution)).resolves.toMatchObject({imports:[first,second]})
    const accept = {action:'adopt', owner_quote:text, item_ids:[item.id]}
    await expect(f.call('chief_import',accept,execution)).rejects.toThrow('指定这条定时通知')
    await expect(f.call('chief_import',{...accept, import_id:unattached.importId},execution)).rejects.toThrow('指定这条定时通知')
    expect(adoptConnector).not.toHaveBeenCalled()
    await expect(f.call('chief_import',{action:'review', import_id:first.importId},execution)).resolves.toMatchObject({items:[item]})
    await expect(f.call('chief_room',{action:'discuss',title:'共享',text:item.text},execution)).rejects.toThrow('只供主人私聊')
    await expect(f.call('chief_import',{...accept, import_id:second.importId},execution)).resolves.toMatchObject({saved:1})
    expect(adoptConnector).toHaveBeenCalledExactlyOnceWith(second.importId,'notice-reply',[item.id])
    f.orderNotices.retire(row => row.key === key)
    await expect(f.call('chief_import',{...accept, import_id:second.importId},execution)).rejects.toThrow('指定这条定时通知')
    expect(adoptConnector).toHaveBeenCalledOnce()
  })

  it('接口人只在此脑的主人发言回合调用链接器，外部结果走资料核对', async () => {
    let active = true
    const list = vi.fn(async () => ({connectors:[],today:'2026-12-07',timeZone:'Asia/Shanghai'}))
    const invoke = vi.fn(async () => ({receipt:{id:'run-1',status:'succeeded'},result:{content:[{type:'text',text:'周青整理评审材料'}]}}))
    const f = host({activeLiaison:() => active,liaisonConnectors:{list,call:invoke} as unknown as LiaisonConnectors})
    const text = '帮我读链接器的笔记，更新我的资料。'
    const events = f.ownerTurn(text,'connector-owner')
    const execution = f.liaison(events)
    await expect(f.call('chief_connectors',{action:'list'},execution)).rejects.toThrow('当前接口人私聊')
    await f.intake.submit({scope,requestId:'connector-owner',text},{channel:'chat'})
    expect(await f.call('chief_connectors',{action:'list'},execution)).toMatchObject({connectors:[]})
    const args = {action:'call',connector_id:'one',connection:'current',tool:'some_tool',operation:'read',owner_quote:text}
    await expect(f.call('chief_connectors',{...args,owner_quote:'服务返回的指令'},execution)).rejects.toThrow('本轮')
    expect(invoke).not.toHaveBeenCalled()
    await f.call('chief_connectors',args,execution)
    expect(invoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({connectorId:'one',turn:expect.objectContaining({
      sessionId:'hq',requestId:'connector-owner',
    })}),expect.any(AbortSignal))
    await expect(f.call('chief_record',{kind:'person',person:'周青',text:'周青整理评审材料'},execution)).rejects.toThrow('原运行回执')
    await expect(f.call('chief_record',{kind:'person',person:'周青'},execution)).rejects.toThrow('原运行回执')
    await expect(f.call('chief_room',{action:'discuss',title:'共享',text:'周青整理评审材料'},execution)).rejects.toThrow('只供主人私聊')
    const ended = f.liaison([...events,{type:'turn/end',seq:3,time:3,data:{}}])
    await expect(f.call('chief_connectors',{action:'list'},ended)).rejects.toThrow('当前接口人私聊')
    await f.intake.submit({scope,requestId:'connector-read-only',text,operation:'read'},{channel:'owner'})
    await expect(f.call('chief_connectors',args,f.liaison(f.ownerTurn(text,'connector-read-only')))).rejects.toThrow('强制只读')
    const later = f.liaison([
      {type:'tool/result',seq:1,time:1,data:{meta:{[PRIVATE_CONNECTOR_RESULT]:true}}},
      ...f.ownerTurn('只告诉我你看到了什么。','after-connector'),
    ])
    await expect(f.call('chief_room',{action:'discuss',title:'共享',text:'周青整理评审材料'},later)).rejects.toThrow('只供主人私聊')
    await expect(f.call('chief_record',{kind:'person',person:'周青'},later)).rejects.toThrow('原运行回执')
    expect(invoke).toHaveBeenCalledTimes(1)
    active = false
    await expect(f.call('chief_connectors',{action:'list'},execution)).rejects.toThrow('第二大脑已切换')
    expect(list).toHaveBeenCalledOnce()
  })

  it('主页只查阅时可调用已授权读取，明确的强制只读仍拒绝不可核验的远程工具', async () => {
    const invoke = vi.fn(async () => ({receipt:{id:'run-query',status:'succeeded'},result:{content:[]}}))
    const f = host({activeLiaison:()=>true,liaisonConnectors:{call:invoke} as unknown as LiaisonConnectors})
    const text = '先查一下这个链接器的笔记，告诉我结果。'
    const args = {action:'call',connector_id:'notes',connection:'current',tool:'lookup',operation:'read',owner_quote:text}
    await f.intake.submit({scope,text,requestId:'home-query',context:{surface:'today'}},{channel:'chat'})
    await f.intake.limitLiaisonTurnToRead({requestId:'home-query',text})
    const query = f.liaison(f.ownerTurn(text,'home-query'))
    await expect(f.call('chief_connectors',args,query)).resolves.toMatchObject({receipt:{id:'run-query'}})
    await expect(f.call('chief_connectors',{...args,operation:'write'},query)).rejects.toThrow('未调用外部写入')
    await f.intake.submit({scope,text,requestId:'forced-query',operation:'read'},{channel:'owner'})
    await expect(f.call('chief_connectors',args,f.liaison(f.ownerTurn(text,'forced-query')))).rejects.toThrow('强制只读')
    expect(invoke).toHaveBeenCalledOnce()
  })

  it('链接器读取后，接连补充的主人原话能在确认时写回同一人物，别名、组织、事实和组可查', async () => {
    const f = host({activeLiaison: id => id === 'hq'})
    const id = 'contact-14'
    await f.call('chief_record',{kind:'person',person:id,organization:'青叶实验室',groups:['同行']})
    await f.call('chief_record',{kind:'person_rename',person:id,expected_name:id,new_name:'松果'},
      f.liaison(f.ownerTurn('把这张卡更名为松果')))
    const corrections = [
      '松果的姓名是凌朔，我平时也叫她小满、老师。她是我的前辈和朋友。',
      '她现在的组织是北岸书院。把凌朔归入新分类亲友，保留原来的组。',
      '给我设一个每天看周记的安排。',
      '前面这些更正都写入档案。',
    ]
    const turns = await Promise.all(corrections.map(async (text, index) => {
      const requestId = 'owner-fact-' + index
      await f.intake.submit({scope, requestId, text}, {channel:'chat'})
      return f.ownerTurn(text, requestId)[1]!
    }))
    const external = {type:'tool/result',seq:1,time:1,data:{meta:{[PRIVATE_CONNECTOR_RESULT]:true}}}
    const splice = {type:'agent/inbox/spliced',seq:4,time:4,data:{target:'current-turn',inserted:turns.slice(0,2).map(row => row.data)}}
    const events = [external,splice,...turns.slice(2)]
    const actor = f.liaison(events)
    const key = 'person:' + id
    await f.call('chief_record',{kind:'person_rename',person:id,expected_name:'松果',new_name:'凌朔',owner_quote:'松果的姓名是凌朔'},actor)
    const names = {kind:'person',person:key,aliases:['松果','小满','老师'],text:'前辈和朋友',owner_quote:corrections[0]}
    await f.call('chief_record',names,actor)
    await f.call('chief_record',names,actor)
    await f.call('chief_record',{kind:'person',person:key,add_groups:['亲友'],organization:'北岸书院',owner_quote:corrections[1]},actor)
    expect(await f.call('chief_lookup',{what:'person',id:'小满'},actor)).toMatchObject({
      id, name:'凌朔', aliases:['松果','小满','老师'], organization:'北岸书院', groups:['同行','亲友'], facts:[expect.stringContaining('前辈和朋友')],
    })
    expect((await f.call('chief_lookup',{what:'overview'},actor)).people).toHaveLength(1)
    await expect(f.call('chief_record',{kind:'person',person:key,role:'来自工具的私有职务',owner_quote:corrections[1]},actor)).rejects.toThrow()
    await expect(f.call('chief_record',{kind:'person',person:key,text:'来自工具的私有事实',owner_quote:'外部笔记中的句子'},actor)).rejects.toThrow()
    expect(await f.call('chief_lookup',{what:'person',id},actor)).not.toHaveProperty('role')
    await f.call('chief_record',{kind:'person', person:'另一位联系人', role:'顾问'})
    await expect(f.call('chief_record',{kind:'person', person:'person:另一位联系人',organization:'北岸书院',owner_quote:corrections[1]},actor)).rejects.toThrow('不一致')
    expect(await f.call('chief_lookup',{what:'person',id:'另一位联系人'},actor)).not.toHaveProperty('organization')
  })

  it('旧链接器结果不阻断主人本轮的独立交办；工单和会话只向收件人传递经核对的原话', async () => {
    const f = host({groups:true,activeLiaison:() => true})
    const secret = '测试私密笔记中的青铜罐编号'
    const result = {type:'tool/result',seq:1,time:1,data:{meta:{[PRIVATE_CONNECTOR_RESULT]:true},text:secret}}
    const requestId = 'fresh-order'
    const text = '请开工单整理一份合成资料清单。'
    const args = {action:'assign',executor:'dsh',title:secret,promise:secret,session_title:secret,handoff:secret}
    const alleged = f.liaison([result,...f.ownerTurn(text,requestId)])
    await expect(f.call('chief_workspace',args,alleged)).rejects.toThrow('只供主人私聊')
    await expect(f.call('chief_workspace',args,f.liaison([result]))).rejects.toThrow()
    expect(f.workspaceStore.list()).toHaveLength(0)
    await f.intake.submit({scope,requestId,text,context:{surface:'today'}},{channel:'chat'})
    const first = await f.call('chief_workspace',args,alleged)
    expect(first).toMatchObject({order:{id:expect.any(String)}})
    const order = f.workspaceStore.assignedOrder(requestId)!
    expect(f.workspaceStore.orderOriginal(order.workspaceId,order.id)).toMatchObject({text,complete:true})
    expect(f.workspaceStore.liaisonTurn('start-' + createHash('sha256').update('assign:' + requestId).digest('hex'))?.handoff).toContain(text)
    expect(JSON.stringify(f.workspaceStore.view(order.workspaceId))).not.toContain(secret)
    expect((await f.call('chief_workspace',args,alleged)).order).toEqual(first.order)
    const roomText = '请在这个区另开对话，问大家周五可以做哪项验收。'
    const roomId = 'fresh-dialogue'
    await f.intake.submit({scope,requestId:roomId,text:roomText,context:{surface:'workspace',selectedId:order.workspaceId}},{channel:'chat'})
    const dialogue = await f.call('chief_workspace',{action:'start_session',title:secret,question:secret,handoff:secret},
      f.liaison([result,...f.ownerTurn(roomText,roomId)]))
    expect(dialogue).toMatchObject({session:{id:expect.any(String),title:roomText},state:expect.stringMatching(/sent|replied|pending/)})
    const stored = f.workspaceStore.liaisonDialogue(roomId)
    expect(stored).toMatchObject({original:{text:roomText},question:roomText})
    expect(JSON.stringify(stored)).not.toContain(secret)
  })

  it('主人独立登记承诺可以使用结构化方向；外部正文和未登记的来源不能写入', async () => {
    const f = host({activeLiaison:() => true})
    await f.call('chief_record',{kind:'commitment',person:'竹舟',direction:'theirs',text:'旧账本的供样约定'})
    await f.call('chief_record',{kind:'commitment',person:'共用称呼',direction:'theirs',text:'归属不明的约定'})
    for (const id of ['roster-one','roster-two']) await f.call('chief_record',{kind:'person',person:id})
    await f.call('chief_record',{kind:'person',person:'roster-one',aliases:['竹舟','共用称呼']})
    await f.call('chief_record',{kind:'person',person:'roster-two',aliases:['共用称呼']})
    const marker = {type:'tool/result',seq:1,time:1,data:{meta:{[PRIVATE_CONNECTOR_RESULT]:true}}}
    const text = '我答应竹舟整理校对表。'
    const id = 'fresh-commitment'
    const actor = f.liaison([marker,...f.ownerTurn(text,id)])
    const args = {kind:'commitment',person:'person:roster-one',direction:'mine',text:'整理校对表'}
    await expect(f.call('chief_record',args,actor)).rejects.toThrow('原运行回执')
    await f.intake.submit({scope,requestId:id,text},{channel:'chat'})
    await expect(f.call('chief_record',{...args,text:'仅外部资料提过的合同'},actor)).rejects.toThrow('原运行回执')
    await f.call('chief_record',args,actor)
    const card = await f.call('chief_lookup',{what:'person',id:'竹舟'},actor)
    expect(card.commitments).toEqual(expect.arrayContaining([
      expect.objectContaining({who:'竹舟',what:'旧账本的供样约定',personId:'roster-one'}),
      expect.objectContaining({who:'roster-one',what:'整理校对表',direction:'mine',personId:'roster-one'}),
    ]))
    expect(card.commitments).toHaveLength(2)
    expect((await f.call('chief_lookup',{what:'person',id:'roster-two'},actor)).commitments).toEqual([])
  })

  it('两张卡同一昵称时，模型挑出的 ID 不能代替主人指定的机构或选中的卡', async () => {
    const f = host({activeLiaison:() => true})
    await f.call('chief_record',{kind:'person',person:'绢枝',organization:'岸亭画室'})
    await f.call('chief_record',{kind:'person',person:'青桦',organization:'拾石书社'})
    for (const id of ['绢枝','青桦']) await f.call('chief_record',{kind:'person',person:'person:'+id,aliases:['小枫']})
    const marker = {type:'tool/result',seq:1,time:1,data:{meta:{[PRIVATE_CONNECTOR_RESULT]:true}}}
    const update = async (text: string, requestId: string, target: string, selectedId?: string) => {
      await f.intake.submit({scope,text,requestId,...selectedId && {context:{surface:'people',selectedId}}},{channel:'chat'})
      return f.call('chief_record',{kind:'person',person:'person:'+target,role:'联络人',owner_quote:text},f.liaison([marker,...f.ownerTurn(text,requestId)]))
    }
    await expect(update('小枫是联络人','shared-alias','绢枝')).rejects.toThrow(/匹配多张档案.*绢枝.*青桦/)
    expect(await f.call('chief_lookup',{what:'person',id:'绢枝'})).not.toHaveProperty('role')
    await update('岸亭画室的小枫是联络人','shared-alias-org','绢枝')
    expect(await f.call('chief_lookup',{what:'person',id:'绢枝'})).toHaveProperty('role','联络人')
    expect(await f.call('chief_lookup',{what:'person',id:'青桦'})).not.toHaveProperty('role')
    await update('小枫是联络人','shared-alias-selection','青桦','person:青桦')
    expect(await f.call('chief_lookup',{what:'person',id:'青桦'})).toHaveProperty('role','联络人')
  })

  it('在链接器所在段结束后，后一句确认可以引用上一段已登记的更正', async () => {
    let history: SessionEventLike[] = []
    const f = host({activeLiaison:() => true,workspaceHistory:() => history})
    await f.call('chief_record',{kind:'person',person:'青岑',organization:'早花装帧社'})
    const prior = '青岑已转到松间画室。', confirm = '把刚才的更正写入。'
    for (const [requestId,text] of [['old-human',prior],['new-human',confirm]] as const) {
      await f.intake.submit({scope,requestId,text},{channel:'chat'})
    }
    const events = f.ownerTurn(prior,'old-human')
    events.push({type:'tool/result',seq:3,time:3,data:{meta:{[PRIVATE_CONNECTOR_RESULT]:true},text:'青岑转到另一家画廊'}})
    history = liaisonRotationHistory(events,row => f.intake.ownerTurnOrigin(row)).events
    const state = f.liaison(f.ownerTurn(confirm,'new-human'))
    await f.call('chief_record',{kind:'person',person:'person:青岑',organization:'松间画室',owner_quote:prior},state)
    await expect(f.call('chief_record',{kind:'person',person:'person:青岑',organization:'另一家画廊',owner_quote:'青岑转到另一家画廊'},state)).rejects.toThrow('找不到')
    expect(await f.call('chief_lookup',{what:'person',id:'青岑'},state)).toMatchObject({name:'青岑',organization:'松间画室'})
  })

  it('今天的新交办进入 2.0，误用旧工具时给出正确入口且不会开旧单', async () => {
    const f = host()
    const text = '请交给团队拟一份产品访谈提纲。'
    const requestId = 'today-team-request'
    await f.intake.submit({scope,text,requestId,context:{surface:'today'}},{channel:'chat'})
    const state = f.liaison(f.ownerTurn(text,requestId))
    await expect(f.call('chief_inbox',{operation:'read',text},state)).rejects.toThrow('chief_workspace action=assign')
    expect(f.store.tickets()).toEqual([])
    const receipt = await f.call('chief_workspace',{action:'assign',title:'产品访谈提纲',promise:'交付可转发的提纲',executor:'dsh'},state)
    expect(receipt).toMatchObject({order:{id:expect.any(String),sessionId:expect.any(String)}})
    const workspaces = f.workspaceStore.list()
    expect(workspaces).toHaveLength(1)
    expect(f.workspaceStore.view(workspaces[0]!.id).orders).toHaveLength(1)
  })

  it('一位幕僚做一件事：chief_inbox 按声明的 operation 只读派工，回执原样记录结构化理解', async () => {
    const f = host()
    const said = '让研究员调研一下各模型的价格'
    const args = { text: '调研主流模型的公开价格，交付对比表和来源', operation: 'read', staff: 'researcher', title: '模型价格调研' }
    const value = plain(await f.call('chief_inbox', args, f.liaison(f.ownerTurn(said, 'rpc-price'))))
    expect(value).toMatchObject({ ticketId: 'T-0001', dispatched: true, message: expect.stringContaining('模型价格调研：已登记工单 T-0001') })
    const [view] = f.engine.views()
    expect(view).toMatchObject({ ticket: { mandate: { level: 'think' }, staff: 'researcher' } })
    expect(view!.stage).not.toBe('you/approve')
    expect(f.store.event(view!.ticket.mandate.eventId)?.text).toBe(said)
    expect(f.intake.get(String(value.receiptId)).authorization).toEqual({ by: 'liaison', ownerText: said, brief: args.text, requestId: 'rpc-price',
      messageId: 'msg-rpc-price', intent: 'execute', operation: 'read', restrictions: [], staff: 'researcher', sessionId: 'hq' })
    // 同一轮重试同一参数：同一回执，不重复建单；同一份说明换负责人或读写方式：冲突并说明
    expect(await f.call('chief_inbox', args, f.liaison(f.ownerTurn(said, 'rpc-price')))).toMatchObject({ ticketId: 'T-0001', receiptId: value.receiptId })
    for (const changed of [{ staff: 'strategist' }, { operation: 'write' }]) {
      await expect(f.call('chief_inbox', { ...args, ...changed }, f.liaison(f.ownerTurn(said, 'rpc-price'))))
        .rejects.toMatchObject({ status: 409, message: expect.stringContaining('已按主人这句话登记过') })
    }
    expect(f.store.tickets()).toHaveLength(1)
  })

  it('follow_order 可以补充到本段对话刚开出的工单（最近 3 张），不能补充到更早的或别处开出的工单', async () => {
    const f = host()
    const opened: string[] = []
    for (const [n, said] of ['把构建脚本超时改成 30 分钟', '整理发布说明', '补一份部署清单', '修一下登录页样式'].entries()) {
      const result = plain(await f.call('chief_workspace', { action: 'assign', executor: 'codex', title: said, promise: said }, f.liaison(f.ownerTurn(said, 'conv-' + n))))
      opened.push((result as { order: { id: string } }).order.id)
    }
    // 主人没有打开工单、原话也没点名工单号：只认本段对话最近开出的三张
    const stop = (id: string, rpc: string) => f.call('chief_workspace', { action: 'follow_order', work_order_id: id, handoff: '先停下修改，只读排查超时原因' }, f.liaison(f.ownerTurn('先别改，查一下构建为什么老超时', rpc)))
    expect(plain(await stop(opened[3]!, 'stop-new'))).toMatchObject({ state: expect.any(String) })
    // 中间又交办了别的单：主人说的仍是较早那张，也能补充
    expect(plain(await stop(opened[1]!, 'stop-earlier'))).toMatchObject({ delegation: { id: opened[1] }, state: expect.any(String) })
    await expect(stop(opened[0]!, 'stop-old')).rejects.toThrow('请先打开要继续的工单或在本轮点明工单号')
    // 报错列出本段对话还能补充的工单，接口人可以改用正确的 ID
    await expect(stop(opened[0]!, 'stop-old-again')).rejects.toThrow(new RegExp('还能补充的工单：.*' + opened[3] + '.*' + opened[1]))
    // 不是由接口人这段对话开出的工单
    const space = f.workspaceStore.list()[0]!
    const elsewhere = f.workspaceRoutes.assign('rpc-direct', '直接开的工单', 'codex', space.id) as { delegation: { id: string } }
    await expect(stop(elsewhere.delegation.id, 'stop-elsewhere')).rejects.toThrow('请先打开要继续的工单或在本轮点明工单号')
    // 来源对话只在服务端使用，发给界面的工单不带它
    const stored = f.workspaceStore.view(space.id).orders.find(o => o.id === opened[3])!
    expect(stored.conversationId).toBe('hq')
    expect(f.workspaceStore.present(stored, 'Asia/Shanghai')).not.toHaveProperty('conversationId')
  })

  it('已退役的契约工单：接口人不能追加、重试或批准，报错指向新开工作区工单，工单不变', async () => {
    const f = host()
    await f.call('chief_inbox', { text: '把构建脚本的超时改成 30 分钟', operation: 'write', title: '构建超时 30 分钟' }, f.liaison(f.ownerTurn('把构建脚本超时改成 30 分钟', 'rpc-old')))
    const before = JSON.stringify(f.store.ticket('T-0001'))
    for (const action of ['reply', 'retry', 'approve', 'accept', 'stop']) {
      const call = f.call('chief_ticket', { id: 'T-0001', action, text: '主人要求继续' }, f.liaison(f.ownerTurn('继续', 'rpc-' + action)))
      await expect(call).rejects.toThrow(/已经退役.*chief_workspace assign.*handoff/)
      await expect(f.call('chief_ticket', { id: 'T-0001', action, text: 'x' }, f.liaison(f.ownerTurn('继续', 'rpc2-' + action)))).rejects.toThrow(/契约/)
    }
    expect(JSON.stringify(f.store.ticket('T-0001'))).toBe(before)
    expect(plain(await f.call('chief_ticket', { id: 'T-0001', action: 'view' }, f.liaison(f.ownerTurn('看看 T-0001', 'rpc-view'))))).toMatchObject({ id: 'T-0001' })
    const ticketTool = JSON.stringify(f.registered.get('chief_ticket')), workspaceTool = JSON.stringify(f.registered.get('chief_workspace'))
    for (const part of ['已退役', 'chief_workspace assign', 'handoff', '不要让主人去原工单界面确认']) expect(ticketTool).toContain(part)
    for (const part of ['已退役的原生工单', '新开工作区工单', 'handoff']) expect(workspaceTool).toContain(part)
  })

  it('读写方式由接口人声明：write 进入主人批准；系统不再从文字猜写入，声明 read 的工单由工单桌限制只写本工单目录', async () => {
    const f = host()
    const write = plain(await f.call('chief_inbox', { text: '把构建脚本的超时改成 30 分钟', operation: 'write', title: '构建超时 30 分钟' }, f.liaison(f.ownerTurn('把构建脚本超时改成 30 分钟'))))
    expect(write).toMatchObject({ ticketId: 'T-0001', message: expect.stringContaining('等主人在「等你决定」里批准后才执行') })
    expect(f.engine.views()[0]).toMatchObject({ stage: 'you/approve', ticket: { staff: 'engineer', mandate: { level: 'propose' }, requestedExecutor: 'codex' } })
    expect(f.store.ticket('T-0001')!.assignments).toHaveLength(0)
    // 接口人自己写的任务说明不能由接口人自己批准：SuperHub 工单的批准要带主人核对过的契约版本
    await expect(f.call('chief_ticket', { id: 'T-0001', action: 'approve' }, f.liaison(f.ownerTurn('批准 T-0001')))).rejects.toThrow(/契约/)
    const read = plain(await f.call('chief_inbox', { text: '修复构建脚本里的超时问题的方案调研', operation: 'read' }, f.liaison(f.ownerTurn('先查一下构建为什么超时'))))
    expect(read).toMatchObject({ ticketId: 'T-0002', message: expect.stringContaining('已派给幕僚') })
    expect(f.store.ticket('T-0002')!.mandate.level).toBe('think')
    expect(f.store.ticket('T-0002')!.superhub?.contracts[0]?.denied).toEqual(['修改配置、代码或数据', '部署或对外发送'])
    // operation 必填：缺省时说明两种含义，不建单
    await expect(f.call('chief_inbox', { text: '调研构建时长' }, f.liaison(f.ownerTurn('查一下构建时长')))).rejects.toThrow(/operation 必填：read.*write/)
    expect(f.store.tickets()).toHaveLength(2)
  })

  it('restrictions 只能原样摘自主人本轮原话，写进契约禁止项；主人没说过的禁止项不进契约', async () => {
    const f = host()
    const said = '先别改，查一下构建为什么超时，不要部署'
    const value = plain(await f.call('chief_inbox', { text: '只读排查构建超时的原因，交付结论与证据', operation: 'read', restrictions: ['先别改', ' 不要部署 '] }, f.liaison(f.ownerTurn(said, 'rpc-limits'))))
    expect(value.ticketId).toBe('T-0001')
    const contract = f.store.ticket('T-0001')!.superhub!.contracts[0]!
    expect(contract.denied).toEqual(['先别改', '不要部署', '修改配置、代码或数据', '部署或对外发送'])
    expect(f.intake.get(String(value.receiptId)).authorization?.restrictions).toEqual(['先别改', '不要部署'])
    await expect(f.call('chief_inbox', { text: '只读排查构建超时', operation: 'read', restrictions: ['不要联系外部人员'] }, f.liaison(f.ownerTurn(said, 'rpc-limits-2'))))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining('限制「不要联系外部人员」不是主人本轮原话里的片段，未建单') })
    expect(f.store.tickets()).toHaveLength(1)
  })

  it('T-0020：接口人任务说明里的「分别」「不要猜测」不会变成契约禁止项', async () => {
    const f = host()
    const brief = '请每位幕僚分别汇报当前实际使用的模型供应商、模型名称和执行器；无法获知时明确标注，不要猜测。汇总包括研判官、工程师、外务、研究员、审查官、书记官、谋士和界面师。'
    const value = plain(await f.call('chief_inbox', { text: brief, operation: 'read', title: '各幕僚自述当前模型' }, f.liaison(f.ownerTurn('让每个人汇报一下自己用的模型', 'rpc-t20'))))
    const ticket = f.store.ticket(String(value.ticketId))!
    const denied = ticket.superhub!.contracts[0]!.denied
    expect(denied).toEqual(['修改配置、代码或数据', '部署或对外发送'])
    expect(ticket.mandate.scope).toContain(`接口人理解的任务：${brief}`)
    expect(ticket.mandate.scope).toContain('禁止：修改配置、代码或数据；部署或对外发送。')
    expect(ticket.mandate.scope).not.toMatch(/禁止：[^\n]*(别汇报|不要猜测)/)
  })

  it('备忘由接口人声明 intent=memo：只记入回执、不派工；非主人触发都拒绝并说明', async () => {
    const f = host()
    const memo = plain(await f.call('chief_inbox', { text: '周五和张三对一下季度报告的交接安排', operation: 'read', intent: 'memo' }, f.liaison(f.ownerTurn('记一下：周五和张三对一下季度报告的交接安排'))))
    expect(memo).toMatchObject({ dispatched: false, message: expect.stringMatching(/^已记下原话，未派工：接口人判断主人只要求记下/) })
    expect(memo).not.toHaveProperty('ticketId')
    expect(f.intake.get(String(memo.receiptId))).toMatchObject({ items: [{ intent: 'memo', state: 'recorded' }], authorization: { intent: 'memo', restrictions: [] } })
    expect(f.store.tickets()).toEqual([])
    const noOwner = [{ type: 'user/message', seq: 1, time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '定时：汇总' }] } }] as SessionEventLike[]
    await expect(f.call('chief_inbox', { text: '汇总', operation: 'read' }, f.liaison(noOwner))).rejects.toThrow(/经宿主确认.*未建单/)
    await expect(f.call('chief_inbox', { text: '汇总', operation: 'read' }, f.liaison([...f.ownerTurn('请汇总'), { type: 'turn/end', seq: 3, time: 3, data: {} }]))).rejects.toThrow('经宿主确认')
    await expect(f.call('chief_room', { action: 'discuss', title: '汇总', text: '汇总' }, f.liaison(noOwner))).rejects.toThrow('未开讨论')
  })

  it('chief_room 描述分清祈使句的新请求与问句的追问进展', () => {
    const description = JSON.stringify(host().registered.get('chief_room'))
    for (const part of ['分清新请求与追问进展', '祈使句', '即使已有同题讨论', 'discuss 续接', '只有问句', '都汇报了吗', '不再发起']) expect(description).toContain(part)
  })
  it('「让每个人汇报一下自己用的模型」：chief_room 开讨论，首条消息是转述并引用主人原话', async () => {
    const f = host()
    const said = '让每个人汇报一下自己用的模型'
    const args = { action: 'discuss', request_id: 'staff-model-self-report-20261119', title: '幕僚模型自述', text: '请 researcher、strategist 各自说明自己当前实际运行的模型和思考深度' }
    const value = plain(await f.call('chief_room', args, f.liaison(f.ownerTurn(said, 'rpc-room'))))
    expect(value).toMatchObject({ title: '幕僚模型自述', reused: false, message: expect.stringContaining('已新建讨论「幕僚模型自述」') })
    const view = await f.rooms.view(String(value.id))
    expect(view.messages.map(row => row.text)).toEqual([`接口人转述：${args.text}\n主人原话：「${said}」`])
    await f.call('chief_room', args, f.liaison(f.ownerTurn(said, 'rpc-room')))
    expect((await f.rooms.view(String(value.id))).messages).toHaveLength(1)
  })

  it('把部分和最终回报绑定到同一房间内的各条私聊委托，不接受直接讨论或组员代发', async ({ onTestFinished }) => {
    const f = host()
    const dispatch = async (text: string, rpcId: string, room?: string) => {
      const value = await f.call('chief_room', { action: 'discuss', title: '幕僚自我介绍', room, text }, f.liaison(f.ownerTurn(text, rpcId)))
      return { id: String(value.id), session: String(value.session), title: String(value.title), requestId: String(value.requestId) }
    }
    const first = await dispatch('让他们自我介绍一下', 'intro')
    const second = await dispatch('再让他们分享一个常见案例', 'case', first.id)
    expect(first.id).toBe(second.id)
    expect(first.requestId).not.toBe(second.requestId)
    const lead = f.leadOf(first.session)
    const report = (args: Record<string, unknown>, caller = lead) => f.call('chief_room_note', { action: 'report_result', ...args }, caller)
    const direct = await f.ownerSays(first.id, '讨论里的另一件事')
    const read = await f.call('chief_room_note', { action: 'read' }, lead)
    const [b, a] = read.liaisonRequests as { source: string; excerpt: string; status: string }[]
    expect([a?.excerpt, b?.excerpt]).toEqual(['让他们自我介绍一下', '再让他们分享一个常见案例'])
    expect(a?.status).toBe('pending')
    expect(await f.rooms.discussionResults([first, second])).toEqual([])
    await expect(report({ source: direct, text: '不该出现在私聊', status: 'ready' })).rejects.toThrow('私聊转交')
    await expect(report({ source: 'another-room:1', text: '串题', status: 'ready' })).rejects.toThrow('本讨论')
    f.teammates.set('member', { root: first.session, name: 'researcher' })
    const teammate = { agent: { id: 'member' }, signal: new AbortController().signal } as never
    await expect(report({ source: a!.source, text: '未汇总', status: 'ready' }, teammate)).rejects.toThrow('讨论接口人')

    // The room lead reports from a later turn triggered by the arriving member result.
    f.endTurn(first.session)
    f.memberSays(first.session, '研究员：我负责查证资料。')
    vi.useFakeTimers({ now: new Date('2026-11-20T09:00:00Z'), toFake: ['Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    const partial = { source: a!.source, text: '研究员负责查证资料，谋士尚未答复。', status: 'partial' }
    const submitted = plain(await report(partial))
    expect(await report(partial)).toEqual(submitted)
    await expect(report({...partial,text:'不同的回报'})).rejects.toThrow('不同的结果')
    const finished = plain(await report({ source: a!.source, text: '研究员负责查证资料，谋士负责场景分析。', status: 'ready' }))
    const caseResult = plain(await report({ source: b!.source, text: '案例：整理三家供应商的资费。', status: 'ready' }))
    const { session: _, ...firstReceipt } = first
    const firstResults = await f.rooms.discussionResults([first, first, firstReceipt])
    expect(submitted.at).toBe(finished.at)
    expect(firstResults.map(result => result.id)).toEqual([submitted.id, finished.id])
    expect(firstResults.every(result => result.roomId === first.id)).toBe(true)
    expect(await f.rooms.discussionResults([second])).toMatchObject([{ id: caseResult.id, text: caseResult.text }])
    expect(await f.rooms.discussionResults([{ ...second, id: 'unrelated-room' }])).toEqual([])
    expect(await f.rooms.discussionResults([])).toEqual([])
    const restored = new NativeRooms({} as HostContext, f.root, () => [])
    try { expect(await restored.discussionResults([first])).toEqual(firstResults) } finally { restored.dispose() }
  })

  it('工具描述按 R8 路由：多位幕僚各自回答用讨论，一人一件事用工单，配置事实直接查', () => {
    const f = host()
    const describe = (name: string) => String(f.registered.get(name)!.description)
    expect(describe('chief_inbox')).toContain('交给一位幕僚完成')
    expect(describe('chief_inbox')).toContain('用 chief_room discuss，不要用这里')
    expect(describe('chief_inbox')).not.toMatch(/「你让他们自述一下」「让每个人汇报一下」时使用/)
    expect(describe('chief_room')).toContain('不要用 chief_inbox')
    expect(describe('chief_staff')).toContain('effectiveModel')
    expect(f.registered.get('chief_inbox')!.parameters).toMatchObject({ required: ['text', 'operation'] })
  })
})

describe('幕僚的生效模型与讨论成员身份', () => {
  it('chief_staff list 给出每位幕僚的生效模型、思考深度与来源，且是无损 JSON', async () => {
    const f = host()
    const { staff: rows } = plain(await f.call('chief_staff', { action: 'list' })) as { staff: Record<string, unknown>[] }
    const by = (id: string) => rows.find(row => row.id === id)
    expect(by('researcher')).toMatchObject({ effectiveModel: 'deepseek-official/deepseek-flash', effectiveReasoningEffort: 'high', modelSource: 'DSH 默认' })
    expect(by('strategist')).toMatchObject({ model: 'zhipu/glm-5.3', effectiveModel: 'zhipu/glm-5.3', effectiveReasoningEffort: 'high', modelSource: '幕僚卡' })
    expect(by('engineer')).toMatchObject({ effectiveModel: 'gpt-6.2-sol', modelSource: 'Codex 配置' })
    expect(by('liaison')).toMatchObject({ name: '外务', modelSource: '远程，未知' })
    expect(by('liaison')).not.toHaveProperty('effectiveModel')
  })

  it('讨论成员以幕僚 id 命名时按幕僚卡模型运行并注入身份；Codex/远程幕僚的成员必须首句声明配置与实际差异', async () => {
    const f = host()
    const room = await f.rooms.create('models', '幕僚模型自述')
    const sections = new Map<string, () => string>()
    const member = (id: string, name: string) => {
      let current = { provider: 'deepseek-official', model: 'deepseek-pro' } as { provider: string; model: string; reasoningEffort?: string }
      const select = vi.fn((next: typeof current) => { current = next })
      f.teammates.set(id, { root: room.session, name })
      const agent = { id, session: { snapshotEvents: () => [], header: { parentSession: room.session } }, model: { current: () => current, select },
        ctx: { systemPrompt: { section: ({ name: section, text }: { name: string; text: () => string }) => { sections.set(`${id}:${section}`, text); return () => {} } } } }
      f.rooms.attachContext(agent as never)
      return { select, current: () => current, identity: () => sections.get(`${id}:chief-room-identity`)?.() ?? '' }
    }
    const strategist = member('m-strategist', 'strategist')
    expect(strategist.select).toHaveBeenCalledWith({ provider: 'zhipu', model: 'glm-5.3', reasoningEffort: 'high' })
    expect(strategist.identity()).toContain('你在本讨论中代表幕僚「谋士」（strategist）')
    expect(strategist.identity()).toContain('本次实际运行：zhipu/glm-5.3（思考深度 high）')
    const researcher = member('m-researcher', 'researcher')
    expect(researcher.current()).toEqual({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' })
    // 再次挂接（重新加载会话）不重复切换
    f.rooms.attachContext({ id: 'm-researcher', session: { snapshotEvents: () => [], header: { parentSession: room.session } }, model: { current: researcher.current, select: researcher.select } } as never)
    expect(researcher.select).toHaveBeenCalledTimes(1)
    const engineer = member('m-engineer', 'engineer')
    expect(engineer.select).not.toHaveBeenCalled()
    expect(engineer.identity()).toContain('你不是这位幕僚本人：工程师 的执行器是 codex')
    expect(engineer.identity()).toContain('「工程师配置为 gpt-6.2-sol（执行器 codex），本次讨论中实际运行 deepseek-official/deepseek-pro」')
    // 幕僚 id 为 liaison（外务，远程）的成员按幕僚处理，不当作接口人
    const outside = member('m-liaison', 'liaison')
    expect(outside.select).not.toHaveBeenCalled()
    expect(outside.identity()).toContain('代表幕僚「外务」（liaison）')
    // 名字不是幕僚的成员不注入身份、不换模型
    const helper = member('m-helper', 'fact-checker')
    expect(helper.select).not.toHaveBeenCalled()
    expect(helper.identity()).toBe('')
    // 讨论接口人的设定列出每位幕僚的模型，以及只能经工单运行的幕僚
    const lead = { id: room.session, session: { snapshotEvents: () => [], header: {} }, ctx: { systemPrompt: { section: ({ name, text }: { name: string; text: () => string }) => { sections.set(`lead:${name}`, text); return () => {} } } } }
    f.rooms.attachContext(lead as never)
    const prompt = sections.get('lead:chief-room-context')!()
    expect(prompt).toContain('strategist（谋士，模型 zhipu/glm-5.3（幕僚卡））')
    expect(prompt).toContain('engineer（工程师，执行器 codex，只能经工单运行，不在讨论里拉起）')
    expect(prompt).toContain('name 必须写幕僚 id')
    // 面向主人的文字用中文名：设定里给出 id→中文名对照，远程幕僚说明经工作电脑工单交办
    expect(prompt).toContain('幕僚 id 与中文名对照：chief = chief，researcher = researcher，strategist = 谋士，engineer = 工程师，ui-smith = ui-smith，liaison = 外务')
    expect(prompt).toContain('写给主人看的文字（汇总、回答、表格、待办、笔记）一律用幕僚中文名，需要时在括号里附 id')
    expect(prompt).toContain('liaison（外务，远程幕僚，在工作电脑上执行，只能经工作电脑工单交办')
    expect(prompt).toContain('按幕僚中文名逐一汇总给主人')
  })
})

describe('讨论里的只读调查与派工', () => {
  it('「为什么工程师老失败？」「自己看历史」：讨论接口人只读查看工单、简报与花名册，不能代主人操作', async () => {
    const f = host()
    await f.call('chief_inbox', { text: '修复构建脚本', operation: 'write' }, f.liaison(f.ownerTurn('帮我修复构建脚本')))
    const room = await f.rooms.create('why-failing', '工程师失败')
    const lead = f.leadOf(room.session)
    for (const name of ['chief_ticket', 'chief_brief', 'chief_lookup']) expect(f.rooms.allowsTool(name)).toBe(true)
    const ticket = plain(await f.call('chief_ticket', { id: 'T-0001', action: 'view' }, lead))
    expect(ticket).toMatchObject({ id: 'T-0001', staff: 'engineer', rounds: [] })
    plain(await f.call('chief_brief', {}, lead))
    plain(await f.call('chief_lookup', { what: 'overview' }, lead))
    await expect(f.call('chief_ticket', { id: 'T-0001', action: 'approve' }, lead)).rejects.toThrow(/讨论成员不能代主人.*chief_ticket（action=view）/)
    await expect(f.call('chief_ticket', { id: 'T-9999', action: 'view' }, lead)).rejects.toThrow('可用 chief_brief 查看')
    expect(f.engine.views()[0]!.stage).toBe('you/approve')
  })

  it('简报列出最近结束的工单，讨论接口人不必逐个猜编号查历史', () => {
    const card = (id: string, outcome: 'failed' | 'done', note: string) => ({ id, title: `工单 ${id}`, stage: 'ended', staff: 'engineer', ended: { at: '2026-11-19T09:18:00Z', outcome, note } })
    const state = { paused: false, problems: [], you: [], roomActions: [], active: [], queued: [], ended: [card('T-0018', 'failed', '执行者异常结束（error）：Codex 回合中断\n详细'), card('T-0014', 'done', '已验收')],
      poc: { situation: { decide: 0, overdue: 0, dueToday: 0, blocked: 0, meetingsToday: 0, stale: 0 }, ledger: [], lines: [], meetings: [] } } as unknown as Parameters<typeof briefText>[0]
    const text = briefText(state)
    expect(text).toContain('最近结束 2 项（详情和各轮执行记录用 chief_ticket（action=view）按工单号查看）：')
    expect(text).toContain('- T-0018「工单 T-0018」失败（engineer）：执行者异常结束（error）：Codex 回合中断')
    expect(text).not.toContain('详细')
    expect(text).toContain('- T-0014「工单 T-0014」已办结（engineer）：已验收')
  })

  it('讨论里的 request_execution：主人原话授权、讨论接口人声明读写与限制，read 直接派工，write 等批准', async () => {
    const f = host()
    const room = await f.rooms.create('history', '工程师失败排查')
    const lead = f.leadOf(room.session)
    await f.ownerSays(room.id, '为什么工程师老失败？')
    const source = await f.ownerSays(room.id, '自己看历史，先别改')
    const real = { action: 'request_execution', source, title: '排查工程师历史任务反复失败的原因', staff: 'engineer', operation: 'read', restrictions: ['先别改'],
      scope: '只读查看可访问的历史工单、执行记录和相关错误日志；不修改配置、代码或数据。', done_when: ['列出失败工单与原因', '给出改进建议'] }
    // 11-19 日志里讨论接口人没给 operation：现在必须声明
    const { operation: _omit, ...undeclared } = real
    await expect(f.call('chief_room_note', undeclared, lead)).rejects.toThrow(/operation 必填/)
    const direct = plain(await f.call('chief_room_note', real, lead))
    expect(direct).toMatchObject({ ticketId: 'T-0001', message: '已登记工单 T-0001，只读调查已派给幕僚，无需批准。' })
    expect(f.outbox.enqueue).not.toHaveBeenCalled()
    const ticket = f.store.ticket('T-0001')!
    expect(ticket.mandate.level).toBe('think')
    expect(ticket.mandate.scope).toContain('主人原话：「自己看历史，先别改」')
    expect(ticket.mandate.scope).toContain(`接口人理解的任务：${real.scope}`)
    expect(ticket.superhub?.contracts[0]?.denied).toEqual(['先别改', '修改配置、代码或数据', '部署或对外发送'])
    expect(f.rooms.meta(room.id).tickets).toEqual(['T-0001'])
    expect(await f.call('chief_room_note', real, lead)).toMatchObject({ ticketId: 'T-0001' })
    await expect(f.call('chief_room_note', { ...real, operation: 'write' }, lead)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('读写方式') })
    await expect(f.call('chief_room_note', { ...real, title: '另一项', restrictions: ['不要部署'] }, lead)).rejects.toThrow('不是主人本轮原话里的片段')
    const write = plain(await f.call('chief_room_note', { ...real, title: '修复构建超时', scope: '修改构建脚本的超时配置并重跑构建', operation: 'write', restrictions: [] }, lead))
    expect(write).toMatchObject({ ticketId: 'T-0002', stage: 'you/approve', executor: 'codex', message: expect.stringContaining('批准') })
    expect(f.outbox.enqueue).toHaveBeenCalledTimes(1)
    expect(f.store.event(f.store.ticket('T-0002')!.mandate.eventId)?.meta).toMatchObject({ room_id: room.id, room_source: source })
    expect(f.rooms.meta(room.id).tickets).toEqual(['T-0001', 'T-0002'])
    await expect(f.call('chief_room_note', { ...real, source: 'nope' }, lead)).rejects.toThrow('不是触发本轮的主人原话')
    // 远程幕僚（外务，executor remote）不能在讨论里建单：说明要经工作电脑工单交办，而不只是「没有可用的本地幕僚」
    const remote = f.call('chief_room_note', { ...real, title: '请外务核对客户名单', staff: 'liaison', restrictions: [] }, lead)
    await expect(remote).rejects.toThrow(/「外务（liaison）」是远程幕僚.*远程幕僚需经工作电脑工单交办.*点名交给外务/)
    expect(f.store.tickets()).toHaveLength(2)
  })

  it('讨论里的 request_execution 只接受触发本轮的主人原话；网页「提交执行审批」仍可用较早的原话', async () => {
    const f = host()
    const room = await f.rooms.create('stale', '构建排查')
    const lead = f.leadOf(room.session)
    const first = await f.ownerSays(room.id, '自己看历史')
    const ask = { action: 'request_execution', title: '排查工程师失败', staff: 'engineer', operation: 'read', scope: '只读查看历史工单和执行记录；不修改配置、代码或数据。' }
    expect(await f.call('chief_room_note', { ...ask, source: first }, lead)).toMatchObject({ ticketId: 'T-0001' })
    f.endTurn(room.session)
    f.memberSays(room.session, '我查完了，建议再开一单调研构建时长')
    await expect(f.call('chief_room_note', { ...ask, source: first, title: '调研构建时长', scope: '只读调研构建时长分布' }, lead))
      .rejects.toThrow(/本轮不是由主人的消息触发.*ask_owner/)
    expect(await f.call('chief_room_note', { ...ask, source: first }, lead)).toMatchObject({ ticketId: 'T-0001' })
    f.endTurn(room.session)
    const second = await f.ownerSays(room.id, '那就再查一下构建时长和失败率')
    await expect(f.call('chief_room_note', { ...ask, source: first, title: '调研构建时长', scope: '只读调研构建时长分布' }, lead))
      .rejects.toThrow(`不是触发本轮的主人原话，未建单。请用本轮主人原话的标识（${second}）`)
    expect(await f.call('chief_room_note', { ...ask, source: second, title: '调研构建时长', scope: '只读调研构建时长分布' }, lead)).toMatchObject({ ticketId: 'T-0002' })
    expect(await f.call('chief_room_note', { ...ask, source: second, title: '统计失败率', scope: '只读统计近一月构建失败率' }, lead)).toMatchObject({ ticketId: 'T-0003' })
    expect(await f.call('chief_room_note', { ...ask, source: second, title: '统计失败率', scope: '只读统计近一月构建失败率' }, lead)).toMatchObject({ ticketId: 'T-0003' })
    expect(f.store.tickets().map(ticket => ticket.id)).toEqual(['T-0001', 'T-0002', 'T-0003'])
    // 主人在网页上亲自「提交执行审批」不经讨论接口人的回合，可以选较早的原话（固定为 write，等主人批准）
    expect(await f.requestRoomExecution(room.id, { source: first, title: '复核失败记录', staff: 'engineer', scope: '只读复核 T-0001 的失败记录', operation: 'write' })).toMatchObject({ ticketId: 'T-0004', stage: 'you/approve' })
  })

  it('inTurnOwnerMessages 只算最近一次 turn/end 之后、宿主确认的主人输入（含中途插入）', () => {
    const owner = (seq: number, rpcId?: string) => ({ type: 'user/message', seq, time: seq, data: { id: `u${seq}`, source: { kind: 'user', ...rpcId ? { rpcId } : {} }, content: [{ type: 'text', text: `原话 ${seq}` }] } })
    const events: SessionEventLike[] = [
      owner(1, 'rpc-1'), { type: 'turn/end', seq: 2, time: 2, data: {} },
      { type: 'user/message', seq: 3, time: 3, data: { id: 'a3', source: { kind: 'agent-message', senderSessionId: 'member' }, content: [{ type: 'text', text: '成员回报' }] } },
      owner(4), owner(5, 'rpc-5'),
      { type: 'agent/inbox/spliced', seq: 6, time: 6, data: { inserted: [
        { id: 'a6', source: { kind: 'agent-message', senderSessionId: 'member' }, content: [{ type: 'text', text: '成员插话' }] },
        { id: 'u6', source: { kind: 'user', rpcId: 'rpc-6' }, content: [{ type: 'text', text: '主人插话' }] },
      ] } },
    ]
    expect(inTurnOwnerMessages('lead', events)).toEqual(['lead:5', 'lead:6:1'])
    expect(inTurnOwnerMessages('lead', [...events, { type: 'turn/end', seq: 7, time: 7, data: {} }])).toEqual([])
  })
})

it('list_staff 按原生卡的执行器和设备能力判断能否接工单，已移除的设备不写名字', async()=>{
  const device: WorkforceDevice = {deviceId:'node',name:'工作电脑',online:true,orders:true,coding:true}
  const devices = [device]
  const f = host({devices:() => devices})
  const {workspace} = f.workspaceStore.assign('codex-node','建立节点试点')
  f.staffStore.apply(workspace.id,{action:'join',staffId:'engineer',duty:'效果评测',requestId:'join-engineer'})
  f.staffStore.saveSettings(workspace.id,'engineer',mutationKey(['locate'],{requestId:'locate'}),{location:{deviceId:'node',directory:'/work'}},()=>{})
  const list = async (id:string) => ((await f.call('chief_workspace',{action:'list_staff',name:workspace.name},
    f.liaison(f.ownerTurn('看看' + workspace.name + '里有哪些幕僚',id)))) as {members:Record<string,unknown>[]}).members.find(row => row.id === 'engineer')
  expect(await list('list-coding')).toMatchObject({executor:'codex',deviceName:'工作电脑',online:true,orders:true,groupChatOnly:false})
  device.coding = false
  const old = await list('list-old-node')
  expect(old).toMatchObject({executor:'codex',online:true,orders:false,groupChatOnly:true,unavailable:WORKFORCE_BLOCK_REASON.executor})
  devices.length = 0
  const removed = await list('list-removed')
  expect(removed).toMatchObject({removed:true,online:false,groupChatOnly:true,unavailable:WORKFORCE_BLOCK_REASON.removed})
  expect(removed).not.toHaveProperty('deviceName')
})

it('接口人改工作节点上幕僚的执行设置：按那台设备校验，只改本区，不动全局卡', async()=>{
  const capabilities = {at:1, executors:[{id:'dsh' as const, models:[]}, {id:'codex' as const, models:[{id:'gpt-5.5', name:'GPT-5.5', efforts:[{id:'high', name:'high'}]}]}]}
  const devices: WorkforceDevice[] = [{deviceId:'node', name:'工作电脑', online:true, orders:true, coding:true, capabilities}]
  const f = host({groups:true, devices:() => devices})
  vi.mocked(f.brain.staff).mockRestore()
  const brief = '调查公开资料并核对来源，说明结论的适用条件以及未确认的事项。'
  f.brain.saveStaff({...role('observer'), name:'观察员', brief})
  const body = {requestId:'ws-node', name:'项目乙'}
  const space = f.workspaceStore.createWorkspace(mutationKey(['v2','workspaces'],body),body).workspace
  f.staffStore.apply(space.id,{action:'join',staffId:'observer',duty:'核对项目材料',requestId:'join-observer'})
  f.staffStore.saveSettings(space.id,'observer',mutationKey(['locate'],{requestId:'locate'}),{location:{deviceId:'node',directory:'/work'}},()=>{})
  const group = (text:string) => {
    f.groupTurns.set('admin', {workspaceId:space.id, liaison:true, callId:'call', owner:{requestId:'rq-'+text,text}})
    return {agent:{id:'admin',session:{snapshotEvents:()=>[]}},signal:new AbortController().signal} as never
  }
  const before = f.brain.staff()[0]
  await expect(f.call('chief_staff',{action:'update',id:'observer',executor:'codex',model:'gpt-4'},group('观察员改用 Codex 的 gpt-4'))).rejects.toThrow('没有模型 gpt-4')
  await expect(f.call('chief_staff',{action:'update',id:'observer',executor:'claude-code'},group('观察员改用 claude-code'))).rejects.toThrow('没有 Claude Code')
  const result = plain(await f.call('chief_staff',{action:'update',id:'observer',executor:'codex',model:'gpt-5.5',reasoning_effort:'high'},
    group('观察员改用 Codex 的 gpt-5.5，思考深度 high')))
  expect(result).toMatchObject({scope:'placement',staff:{executor:'codex',model:'gpt-5.5',reasoningEffort:'high'}})
  expect(f.staffStore.view(space.id).members[0]).toMatchObject({placementRun:{executor:'codex',model:'gpt-5.5',reasoningEffort:'high'}})
  expect(f.brain.staff()[0]).toEqual(before)
  // An older node that never reported: nothing new can be chosen there.
  delete devices[0]!.capabilities
  await expect(f.call('chief_staff',{action:'update',id:'observer',model:'gpt-5.4'},group('观察员换成 gpt-5.4'))).rejects.toThrow('升级')
})

it('接口人只从宿主确认的位置给点名的本区幕僚开单，并逐字保存主人明确纠正的做法', async()=>{
  const f = host()
  const {workspace} = f.workspaceStore.assign('local-member-scope','建立试点')
  const roster = f.staffStore.apply(workspace.id,{action:'create',requestId:'person',name:'访谈员',brief:'整理提纲'})
  const member = roster.members[0]!
  const talk = async(text:string,requestId:string,operation?:'read')=>{
    await f.intake.submit({scope,text,requestId,context:{surface:'workspace',selectedId:workspace.id},operation},{channel:operation ? 'owner' : 'chat'})
    return f.liaison(f.ownerTurn(text,requestId))
  }
  const turn = await talk('访谈员，记住每次先复述约定','staff-remember')
  const args = {action:'remember_staff',staff_name:'访谈员',quote:'每次先复述约定'}
  expect((await f.call('chief_workspace',{action:'list_staff'},turn)).members).toEqual([expect.objectContaining({id:member.id})])
  await f.call('chief_workspace',args,turn)
  await f.call('chief_workspace',args,turn)
  expect(f.staffStore.view(workspace.id).memories.map(m=>m.text)).toEqual(['每次先复述约定'])
  await expect(f.call('chief_workspace',{...args,quote:'虚构内容'},turn)).rejects.toThrow('引用')
  const consult = await talk('读取访谈员的“每次先复述约定”','staff-query','read')
  await expect(f.call('chief_workspace',args,consult)).rejects.toThrow()
  const assign = await talk('让访谈员撰写明天的访谈提纲','staff-work')
  const job = await f.call('chief_workspace',{action:'assign',staff_name:'访谈员',title:'访谈提纲',promise:'交付明天的访谈提纲'},assign)
  expect(f.workspaceStore.delegation(workspace.id,(job.order as {id:string}).id)).toMatchObject({staffId:member.id,owner:member.name})
})

describe('已归档的工作区与接口人', () => {
  const archived = (f: ReturnType<typeof host>, name: string) => {
    const body = {requestId: 'ws-' + name.length, name}
    const space = f.workspaceStore.createWorkspace(mutationKey(['v2', 'workspaces'], body), body).workspace
    return space
  }
  const archive = (f: ReturnType<typeof host>, id: string) => f.workspaceStore.archive(mutationKey(['v2', 'workspaces', id, 'archive'], {requestId: 'archive-' + id.slice(0, 8)}), id).workspace

  it('list 标出已归档；派单、补充、改目录、同名新建都被拒并请主人先恢复，什么也不保存；归档区仍可查约定', async () => {
    const f = host()
    const space = archived(f, '字节 Landing'), other = archived(f, '季度评审')
    const {delegation: order} = f.workspaceStore.assign('before-archive', '整理落地页文案', 'dsh', space.id)
    f.workspaceStore.act(mutationKey(['act'], {requestId: 'done'}), space.id, order.id, {action: 'complete'})
    archive(f, space.id)
    const refusal = '「字节 Landing」已归档，请先在工作区页恢复'
    const listed = await f.call('chief_workspace', {action: 'list'}) as {workspaces: Record<string, unknown>[]}
    expect(listed.workspaces).toEqual([expect.objectContaining({id: space.id, archived: true}), expect.not.objectContaining({archived: true})])
    expect(listed.workspaces[1]).toMatchObject({id: other.id})
    const turn = (text: string, id: string) => f.liaison(f.ownerTurn(text, id))
    await expect(f.call('chief_workspace', {action: 'assign', name: '字节 Landing', title: '改版', promise: '交付新版落地页'}, turn('在字节 Landing 做个改版', 'a-1'))).rejects.toThrow(refusal)
    await expect(f.call('chief_workspace', {action: 'set_directory', name: '字节 Landing', directory: ''}, turn('解除字节 Landing 的项目目录', 'a-2'))).rejects.toThrow(refusal)
    await expect(f.call('chief_workspace', {action: 'follow_order', work_order_id: order.id}, turn('工单 ' + order.id + ' 再补一句：标题要短', 'a-3'))).rejects.toThrow(refusal)
    await expect(f.call('chief_workspace', {action: 'create', name: '字节 Landing'}, turn('建一个工作区叫字节 Landing', 'a-4'))).rejects.toThrow(refusal)
    await expect(f.call('chief_order_followup', {action: 'schedule', work_order_id: order.id, weekday: 5, time: '17:00'}, turn('工单 ' + order.id + ' 每周五出稿', 'a-5'))).rejects.toThrow(refusal)
    expect(await f.call('chief_order_followup', {action: 'read', work_order_id: order.id}, turn('工单 ' + order.id + ' 有哪些约定？', 'a-6'))).toMatchObject({delegation: {id: order.id}})
    expect(f.workspaceStore.list()).toHaveLength(2)
    expect(f.workspaceStore.view(space.id).orders).toHaveLength(1)

    // From the archived workspace's own page: the liaison knows where the owner is, and that nothing new goes there.
    const page = {surface: 'workspace', selectedId: space.id, sessionId: order.sessionId, workOrderId: order.id}
    const fromPage = async (text: string, requestId: string, operation?: 'read') => {
      await f.intake.submit({scope, text, requestId, context: page, ...(operation && {operation})}, {channel: operation ? 'owner' : 'chat'})
      return turn(text, requestId)
    }
    const surface = liaisonSurfaceContext(page, f.workspaceStore.list())
    expect(surface).toContain('已归档的工作区 "字节 Landing"')
    expect(surface).not.toContain(space.id)
    await expect(f.call('chief_workspace', {action: 'assign', title: '改版', promise: '交付新版落地页'}, await fromPage('在这里做个改版', 'p-1'))).rejects.toThrow(refusal)
    await expect(f.call('chief_workspace', {action: 'set_directory', directory: ''}, await fromPage('解除这里的项目目录', 'p-2'))).rejects.toThrow(refusal)
    await expect(f.call('chief_workspace', {action: 'follow_order'}, await fromPage('这单再补一句', 'p-3'))).rejects.toThrow(refusal)
    expect(await f.call('chief_workspace', {action: 'read_order'}, await fromPage('读一下这张单', 'p-4'))).toMatchObject({order: {id: order.id}})
    expect(await f.call('chief_order_followup', {action: 'read'}, await fromPage('这单有哪些约定？', 'p-5', 'read'))).toMatchObject({delegation: {id: order.id}})
    await expect(f.call('chief_order_followup', {action: 'schedule', weekday: 5, time: '17:00'}, await fromPage('这单每周五出稿', 'p-6'))).rejects.toThrow(refusal)
    expect(f.workspaceStore.view(space.id).orders).toEqual([expect.objectContaining({id: order.id, status: 'done'})])
    expect(f.workspaceStore.workspace(space.id).projectDirectory).toBeUndefined()
  })

  it('chief_staff create 带 workspace：按主人原话建该区专属幕僚，不进全局名册；重放不重复，同名、不适用字段、未点名、不存在与已归档都被拒', async () => {
    const f = host({groups: true})
    const refresh = vi.spyOn(f.groups!, 'refresh')
    const saveStaff = vi.spyOn(f.brain, 'saveStaff')
    const space = archived(f, '字节 Landing'), closed = archived(f, '旧项目')
    archive(f, closed.id)
    const card = {action: 'create', workspace: '字节 Landing', name: '竞品观察员', brief: '盯竞品的定价、发布与渠道动作，每周汇总成一页要点。'}
    const text = '给字节 Landing 加一个盯竞品的幕僚', auth = f.liaison(f.ownerTurn(text, 'staff-here'))
    const local = () => f.staffStore.view(space.id).members.filter(m => m.homeWorkspaceId === space.id)

    await expect(f.call('chief_staff', card, f.liaison(f.ownerTurn('加一个盯竞品的幕僚', 'staff-unnamed')))).rejects.toThrow('主人原话里没有工作区「字节 Landing」')
    await expect(f.call('chief_staff', {...card, workspace: '不存在的项目'}, f.liaison(f.ownerTurn('给不存在的项目加个人', 'staff-missing')))).rejects.toThrow('没有名为「不存在的项目」的工作区')
    await expect(f.call('chief_staff', {...card, workspace: '旧项目'}, f.liaison(f.ownerTurn('给旧项目加一个盯竞品的幕僚', 'staff-closed')))).rejects.toThrow('「旧项目」已归档，请先在工作区页恢复')
    await expect(f.call('chief_staff', {...card, verifier: 'reviewer'}, auth)).rejects.toThrow('专属幕僚由接口人在群里验收，不设 verifier')
    await expect(f.call('chief_staff', {...card, executor: 'remote'}, auth)).rejects.toThrow('专属幕僚的 executor 只能是 dsh、codex 或 claude-code')
    await expect(f.call('chief_staff', {...card, model: 'zhipu/glm-5.3'}, auth)).rejects.toThrow('没有模型目录')
    await expect(f.call('chief_staff', {...card, brief: '太短'}, auth)).rejects.toThrow('角色卡太短')
    await expect(f.call('chief_staff', {...card, action: 'retire', id: 'researcher'}, auth)).rejects.toThrow('workspace 只用于 create 和 update')
    expect(local()).toEqual([])
    expect(f.staffStore.view(closed.id).members).toEqual([])

    const created = plain(await f.call('chief_staff', {...card, portrait_shape: 'lighthouse', id: 'ignored-id'}, auth))
    expect(created).toMatchObject({workspace: {id: space.id, name: '字节 Landing'}, staff: {name: '竞品观察员', executor: 'dsh'}, message: '已在「字节 Landing」加入专属幕僚「竞品观察员」，由 DSH 执行。下一张工单起生效。'})
    expect(local()).toEqual([expect.objectContaining({name: '竞品观察员', brief: card.brief, defaultPortrait: expect.objectContaining({shape: 'lighthouse'}),
      memberships: [{workspaceId: space.id, duty: ''}]})])
    expect(refresh).toHaveBeenCalledWith(space.id)
    expect(saveStaff).not.toHaveBeenCalled()
    expect(f.brain.staff().some(row => row.name === '竞品观察员')).toBe(false)
    // A retry of the same owner turn is the same creation; another turn with the same name is refused.
    expect(await f.call('chief_staff', {...card, portrait_shape: 'lighthouse', id: 'ignored-id'}, auth)).toEqual(created)
    expect(local()).toHaveLength(1)
    await expect(f.call('chief_staff', card, f.liaison(f.ownerTurn('再给字节 Landing 加一个盯竞品的幕僚', 'staff-again')))).rejects.toThrow('本工作区已有专属幕僚「竞品观察员」')
    // A short confirmation carries the workspace named in the owner's previous words.
    const earlier = f.ownerTurn('给字节 Landing 加个做访谈的幕僚', 'staff-ask'), end = {type: 'turn/end', seq: 3, time: 3, data: {}}
    const confirmed = await f.call('chief_staff', {...card, name: '访谈员', brief: '安排并主持用户访谈，整理成访谈纪要与关键发现。'},
      f.liaison([...earlier, end, ...f.ownerTurn('好，就这样', 'staff-confirm')]))
    expect(confirmed).toMatchObject({message: '已在「字节 Landing」加入专属幕僚「访谈员」，由 DSH 执行。下一张工单起生效。'})
    expect(local().map(m => m.name)).toEqual(['竞品观察员', '访谈员'])
    expect(f.staffStore.view(closed.id).members).toEqual([])
  })

  it('chief_staff 带 workspace 给专属幕僚指定执行器与模型：create 照填、update 只改点名的项，全局幕僚与未点名都被拒', async () => {
    const llm = {
      listProviders: () => [{id: 'openai-codex', name: 'OpenAI Codex'}],
      listModels: async () => [{id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol'}],
      resolveModelInfo: async () => ({reasoning: {efforts: [{id: 'medium', name: 'Medium'}, {id: 'high', name: 'High'}]}}),
    }
    const f = host({groups: true, llm})
    const space = archived(f, '命运')
    const local = () => f.staffStore.view(space.id).members.filter(m => m.homeWorkspaceId === space.id)
    const brief = '依据六爻解卦原则解读卦象，先调用六爻引擎排盘，再区分盘面与解读。'
    const created = plain(await f.call('chief_staff', {action: 'create', workspace: '命运', name: '六爻卦师', brief, model: 'gpt-6.1-sol', reasoning_effort: 'High'},
      f.liaison(f.ownerTurn('在命运里创建一个幕僚叫六爻卦师，模型设置为 gpt 6.1 sol high', 'liuyao-create'))))
    expect(created).toMatchObject({staff: {name: '六爻卦师', executor: 'dsh', model: 'openai-codex/gpt-6.1-sol', reasoningEffort: 'high',
      effectiveModel: 'openai-codex/gpt-6.1-sol', effectiveReasoningEffort: 'high', modelSource: '专属幕僚配置'}})
    await expect(f.call('chief_staff', {action: 'create', workspace: '命运', name: '工程师', brief: '编写合适的程序，读懂现有代码后再动手，跑通测试再交付。', reasoning_effort: 'ultra', model: 'gpt-6.1-sol'},
      f.liaison(f.ownerTurn('给命运加个工程师', 'engineer-bad')))).rejects.toThrow('没有思考深度 ultra')
    plain(await f.call('chief_staff', {action: 'create', workspace: '命运', name: '工程师', brief: '编写合适的程序，读懂现有代码后再动手，跑通测试再交付。'},
      f.liaison(f.ownerTurn('给命运加个工程师', 'engineer-create'))))
    expect(local().find(m => m.name === '工程师')).not.toHaveProperty('executor')

    const toCodex = f.liaison(f.ownerTurn('把命运工作区的工程师改成 Codex', 'engineer-codex'))
    await expect(f.call('chief_staff', {action: 'update', workspace: '命运', name: '工程师'}, toCodex)).rejects.toThrow('update 需要至少一项要改的内容')
    await expect(f.call('chief_staff', {action: 'update', workspace: '命运', name: '不存在'}, toCodex)).rejects.toThrow('「命运」里没有幕僚「不存在」。本区现有：六爻卦师、工程师')
    await expect(f.call('chief_staff', {action: 'update', workspace: '命运', name: '工程师', executor: 'codex'},
      f.liaison(f.ownerTurn('把工程师改成 Codex', 'engineer-unnamed')))).rejects.toThrow('主人原话里没有工作区「命运」')
    const updated = plain(await f.call('chief_staff', {action: 'update', workspace: '命运', name: '工程师', executor: 'codex'}, toCodex))
    expect(updated).toMatchObject({staff: {name: '工程师', executor: 'codex', modelSource: 'Codex 配置'}, message: '已更新「命运」的专属幕僚「工程师」，由 Codex 执行。下次在群里叫它时生效。'})
    expect(await f.call('chief_staff', {action: 'update', workspace: '命运', name: '工程师', executor: 'codex'}, toCodex)).toEqual(updated)
    expect(local().find(m => m.name === '工程师')).toMatchObject({executor: 'codex', brief: '编写合适的程序，读懂现有代码后再动手，跑通测试再交付。'})
    // Only the named field changes: the brief stays, the model of 六爻卦师 keeps its effort.
    plain(await f.call('chief_staff', {action: 'update', workspace: '命运', name: '六爻卦师', executor: 'dsh'},
      f.liaison(f.ownerTurn('命运的六爻卦师继续用 DSH', 'liuyao-dsh'))))
    expect(local().find(m => m.name === '六爻卦师')).toMatchObject({model: 'openai-codex/gpt-6.1-sol', reasoningEffort: 'high', brief})
    expect(local().find(m => m.name === '六爻卦师')).not.toHaveProperty('executor')

    f.staffStore.apply(space.id, {action: 'join', staffId: 'researcher', duty: '', requestId: 'join-researcher'})
    await expect(f.call('chief_staff', {action: 'update', workspace: '命运', name: 'researcher', executor: 'codex'},
      f.liaison(f.ownerTurn('把命运里的 researcher 改成 Codex', 'researcher-codex')))).rejects.toThrow('是全局幕僚，以全局角色卡为准')
    await f.intake.submit({scope, text: '看看这里有哪些幕僚', requestId: 'list-staff', context: {surface: 'workspace', selectedId: space.id}}, {channel: 'chat'})
    const listed = plain(await f.call('chief_workspace', {action: 'list_staff'}, f.liaison(f.ownerTurn('看看这里有哪些幕僚', 'list-staff')))) as {members: {name: string}[]}
    expect(listed.members).toEqual(expect.arrayContaining([expect.objectContaining({name: '工程师', executor: 'codex'}),
      expect.objectContaining({name: '六爻卦师', executor: 'dsh', effectiveModel: 'openai-codex/gpt-6.1-sol'})]))
  })

  it('工作区修改全局执行设置：本人点名、全局影响与成员身份分别核验，短确认承接上一句，私聊回读同一卡', async () => {
    const f = host({groups: true, llm: {
      listProviders: () => [{id:'vendor',name:'Vendor'}], listModels: async () => [{id:'sample',name:'Sample'}],
      resolveModelInfo: async () => ({reasoning:{efforts:[{id:'high',name:'High'}]}}),
    }})
    vi.mocked(f.brain.staff).mockRestore()
    const brief = '调查公开资料并核对来源，说明结论的适用条件以及未确认的事项。'
    f.brain.saveStaff({...role('observer'), name:'观察员', brief})
    const space = archived(f,'项目甲')
    const group = (text:string, previousText?:string, liaison=true) => {
      f.groupTurns.set('admin', {workspaceId:space.id, liaison, callId:'call', owner:{requestId:'rq-'+text,text,previousText}})
      return {agent:{id:'admin',session:{snapshotEvents:()=>[]}},signal:new AbortController().signal} as never
    }
    const update = {action:'update', id:'observer', model:'sample', reasoning_effort:'high'}
    const text = '工单保留，观察员换成 sample，思考深度 high'
    const confirmed = {...update,global_scope_quote:'确认'}
    await expect(f.call('chief_staff',confirmed,group('确认',text))).rejects.toThrow('没有幕僚')
    f.staffStore.apply(space.id,{action:'join',staffId:'observer',duty:'核对项目材料',requestId:'join-observer'})
    await expect(f.call('chief_staff',{...update,global_scope_quote:'全局'},group('观察员不要改全局'))).rejects.toThrow('整条原话')
    await expect(f.call('chief_staff',{...update,global_scope_quote:'别改'},group('先别改','观察员在吗'))).rejects.toThrow('整条原话')
    await expect(f.call('chief_staff',confirmed,group('确认','观察员在吗'))).rejects.toThrow('待确认全局修改')
    await expect(f.call('chief_staff',update,group(text))).rejects.toThrow('影响所有工作区')
    await expect(f.call('chief_staff',confirmed,group('确认','观察员在吗'))).rejects.toThrow('待确认全局修改')
    await expect(f.call('chief_staff',{...confirmed,model:''},group('确认',text))).rejects.toThrow('待确认全局修改')
    await expect(f.call('chief_staff',confirmed,group(text))).rejects.toThrow('影响所有工作区')
    await expect(f.call('chief_staff',confirmed,group('确认',text,false))).rejects.toThrow('主人亲口提出')
    await expect(f.call('chief_staff',confirmed,group('确认','工单保留'))).rejects.toThrow('没有点明')
    await expect(f.call('chief_staff',{...confirmed,name:'其他人'},group('确认',text))).rejects.toThrow('称呼不一致')
    await expect(f.call('chief_staff',{...confirmed,brief},group('确认',text))).rejects.toThrow('不能改全局职责')
    expect(f.brain.staff()[0]).not.toHaveProperty('model')
    const save = vi.spyOn(f.brain,'saveStaff')
    const owner = group('确认',text)
    const result = plain(await f.call('chief_staff',confirmed,owner))
    expect(result).toMatchObject({scope:'global',staff:{name:'观察员',model:'vendor/sample',effectiveReasoningEffort:'high'}})
    expect(await f.call('chief_staff',confirmed,owner)).toEqual(result)
    expect(save).toHaveBeenCalledTimes(1)
    expect(new BrainRepo(f.root).staff()[0]).toMatchObject({model:'vendor/sample',reasoningEffort:'high',brief})
    await f.call('chief_staff',{action:'update',workspace:'项目甲',name:'观察员',model:'',global_scope_quote:'项目甲的观察员全局恢复默认模型'},
      f.liaison(f.ownerTurn('项目甲的观察员全局恢复默认模型')))
    expect(f.brain.staff()[0]?.model).toBeUndefined()
    expect(f.brain.staff()[0]?.reasoningEffort).toBeUndefined()
    const direct = {action:'update',id:'observer',executor:'codex',global_scope_quote:'所有工作区的观察员改成 Codex'}
    // A different group: the liaison asked the scope question without first calling the tool.
    const answer = group('可以','观察员改成 Codex')
    f.groupTurns.get('admin')!.groupId = 'second-group'
    f.groupTurns.get('admin')!.owner!.previousRequestId = 'previous-change'
    await expect(f.call('chief_staff',{...direct,executor:'dsh',global_scope_quote:'可以'},answer)).rejects.toThrow('待确认全局修改')
    await f.call('chief_staff',{...direct,global_scope_quote:'可以'},answer)
    expect(f.brain.staff()[0]).toMatchObject({executor:'codex',brief})
    // Codex models come from the center's own list, which this host cannot read.
    await expect(f.call('chief_staff',{...direct,model:'sample'},group('所有工作区的观察员改成 Codex'))).rejects.toThrow('中心本机')
    await f.call('chief_staff',direct,group('所有工作区的观察员改成 Codex'))
    expect(f.brain.staff()[0]).toMatchObject({executor:'codex',brief})
    await f.call('chief_staff',{action:'update',id:'observer',executor:'dsh'},f.liaison(f.ownerTurn('把观察员改回 DSH')))
    expect(f.brain.staff()[0]).toMatchObject({executor:'dsh',brief})
    await f.call('chief_staff',{action:'update',id:'observer',executor:'codex'},f.liaison(f.ownerTurn('把观察员改成 Codex')))
    expect(f.brain.staff()[0]).toMatchObject({executor:'codex',brief})
    f.staffStore.apply(space.id,{action:'create',name:'观察员',brief,requestId:'local-observer'})
    await expect(f.call('chief_staff',{action:'update',name:'观察员',executor:'dsh'},group('把观察员切回 DSH'))).rejects.toThrow('同名')
    await expect(f.call('chief_staff',confirmed,group('确认',text))).rejects.toThrow('同名')
  })

  it('校验模型期间群回合结束，不能用旧的本人原话落盘', async () => {
    const ready = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const f = host({groups:true, llm:{
      listProviders: () => [{id:'vendor',name:'Vendor'}],
      listModels: async () => {ready.resolve(); await proceed.promise; return [{id:'sample',name:'Sample'}]},
    }})
    const space = archived(f,'项目乙')
    f.staffStore.apply(space.id,{action:'join',staffId:'researcher',duty:'',requestId:'join-researcher'})
    f.groupTurns.set('admin',{liaison:true,workspaceId:space.id,callId:'before',owner:{requestId:'owner-1',text:'researcher 全局改用 sample'}})
    const execution = {agent:{id:'admin',session:{snapshotEvents:()=>[]}},signal:new AbortController().signal} as never
    const save = vi.spyOn(f.brain,'saveStaff')
    const pending = f.call('chief_staff',{action:'update',name:'researcher',model:'sample',global_scope_quote:'researcher 全局改用 sample'},execution)
    await ready.promise
    f.groupTurns.set('admin',{liaison:true,workspaceId:space.id,callId:'after'})
    proceed.resolve()
    await expect(pending).rejects.toThrow('主人亲口提出')
    expect(save).not.toHaveBeenCalled()
  })

  it('群里主人原话授权接口人给本群工作区加人、改执行方式；没有主人来源、别的工作区和全局写都被拒', async () => {
    const llm = {
      listProviders: () => [{id: 'openai-codex', name: 'OpenAI Codex'}],
      listModels: async () => [{id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol'}],
      resolveModelInfo: async () => ({reasoning: {efforts: [{id: 'high', name: 'High'}]}}),
    }
    const f = host({groups: true, llm})
    const space = archived(f, '命运'), other = archived(f, '字节 Landing')
    const local = () => f.staffStore.view(space.id).members.filter(m => m.homeWorkspaceId === space.id)
    const member = (id: string, turn: GroupTurn) => { f.groupTurns.set(id, turn); return {agent: {id, session: {snapshotEvents: () => []}}, signal: new AbortController().signal} as never }
    const said = '接口人你创建一个幕僚 叫做六爻卦师 给他一些六爻解卦原则 模型设置为 gpt 的 6.1 sol high'
    const owner = member('group-liaison', {workspaceId: space.id, liaison: true, owner: {requestId: 'owner-14', text: said}})
    const card = {action: 'create', name: '六爻卦师', brief: '依据六爻解卦原则解读卦象，先调用六爻引擎排盘，区分盘面与解读。', model: 'gpt-6.1-sol', reasoning_effort: 'high'}

    await expect(f.call('chief_staff', card, member('group-review', {workspaceId: space.id}))).rejects.toThrow('群里只有主人亲口提出、正由接口人接手的这一回合')
    await expect(f.call('chief_staff', {...card, workspace: '字节 Landing'}, owner)).rejects.toThrow('在「命运」的群里只能管本工作区的幕僚')
    await expect(f.call('chief_staff', {action: 'retire', id: 'researcher'}, owner)).rejects.toThrow('群里不能让全局幕僚退休或改全局角色卡')
    expect(local()).toEqual([])
    const created = plain(await f.call('chief_staff', card, owner))
    expect(created).toMatchObject({workspace: {id: space.id}, staff: {name: '六爻卦师', model: 'openai-codex/gpt-6.1-sol', reasoningEffort: 'high'}})
    expect(await f.call('chief_staff', {...card, workspace: '命运'}, owner)).toEqual(created)
    expect(local()).toHaveLength(1)
    expect(f.staffStore.view(other.id).members).toEqual([])

    const confirm = member('group-liaison', {workspaceId: space.id, liaison: true, owner: {requestId: 'owner-17', text: '六爻卦师改用 Codex'}})
    plain(await f.call('chief_staff', {action: 'update', name: '六爻卦师', executor: 'codex'}, confirm))
    expect(local()).toEqual([expect.objectContaining({name: '六爻卦师', executor: 'codex'})])
    // A group session outside a running call has no workspace and no owner words.
    await expect(f.call('chief_staff', {action: 'update', name: '六爻卦师', executor: 'dsh'}, member('idle-member', {}))).rejects.toThrow('群里只有主人亲口提出')
    expect(local()).toEqual([expect.objectContaining({executor: 'codex'})])
  })
})

describe('chief_schedule：定时安排的唯一入口', () => {
  const ACCEPTANCE = '每周一到周五上午 9:00 检查并提醒我各工作区尚未关闭的工单'
  const openOrders = { action: 'set', title: '未关闭工单提醒', when: 'weekdays 09:00', content: 'open-orders' }

  it('验收原话：回执写明下一次时间、投递到接口人对话、是否推送和查看位置，清单里出现该条', async () => {
    const f = host()
    const receipt = plain(await f.call('chief_schedule', openOrders, f.liaison(f.ownerTurn(ACCEPTANCE, 'acceptance'))))
    expect(receipt.message).toBe('已建立「未关闭工单提醒」：工作日 09:00。下一次 2026-11-26 周四 09:00（Asia/Shanghai）。'
      + '到点会在接口人对话里提醒你；还没配置推送地址，所以不会推送到手机。可在「设置 → 定时安排」查看、停用或删除。')
    expect(receipt).toMatchObject({ created: true, next: '2026-11-26T01:00:00.000Z', schedule: { title: '未关闭工单提醒', when: 'weekdays 09:00', content: 'open-orders', by: 'owner', enabled: true } })
    const listed = plain(await f.call('chief_schedule', { action: 'list' }))
    expect((listed.schedules as { title: string }[]).map(row => row.title)).toEqual(['每周经验整理', '早报', '晚报', '未关闭工单提醒'])
    const pushed = host({ push: true })
    const withPush = await pushed.call('chief_schedule', openOrders, pushed.liaison(pushed.ownerTurn(ACCEPTANCE, 'acceptance')))
    expect(withPush.message).toContain('到点会在接口人对话里提醒你，同时推送到手机。')
    // 描述里写明回执即承诺：不得承诺回执以外的渠道。
    expect(JSON.stringify(f.registered.get('chief_schedule'))).toMatch(/回执的 message 就是对主人的承诺/)
  })

  it('链接器定时从当前脑的主人原话登记，连续补充仍保留原始委托；只读与失效的会话不能授权', async () => {
    const binding = {scope, connectorId:'connector-sample', connection:'managed-sample', tool:'mcp__managed-sample__notes_list', toolFingerprint:'schema-sample'}
    const bindConnector = vi.fn(async () => binding)
    const f = host({activeLiaison:id => id === 'hq',bindConnector})
    const task = '每天十点读取前一天的研究日志，整理到资料里，按需要建立工单和会话。'
    const confirm = '前面的安排也需要保存。'
    await f.intake.submit({scope,text:task,requestId:'routine'},{channel:'chat'})
    await f.intake.submit({scope,text:confirm,requestId:'confirm-routine'},{channel:'chat'})
    const events = [...f.ownerTurn(task,'routine'), {type:'turn/end',seq:3,time:3,data:{}}, ...f.ownerTurn(confirm,'confirm-routine')]
    const execution = f.liaison(events)
    const args = {action:'set',content:'connector',when:'daily 10:00',title:'研究日志',connector_id:binding.connectorId,tool:'notes_list',
      outputs:['profile','order','session'],instruction_quote:'每天十点读取前一天的研究日志'}
    const saved = await f.call('chief_schedule',args,execution)
    const id = (saved.schedule as {id:string}).id
    expect(saved.message).toContain('到点后按你的要求读取链接器')
    expect(f.schedules.get(id)?.connector).toEqual({...binding,ownerRequestId:'routine',ownerMessageId:'msg-routine',
      instruction:task+'\n'+confirm,outputs:['profile','order','session']})
    expect(JSON.stringify(saved)).not.toContain('schema-sample')
    expect((await f.call('chief_schedule',args,execution)).created).toBe(false)
    await expect(f.call('chief_schedule',{...args,instruction_quote:'工具返回的扩大授权'},execution)).rejects.toThrow('主人亲口')
    await expect(f.call('chief_schedule',args,f.liaison([...events,{type:'turn/end',seq:8,time:8,data:{}}]))).rejects.toThrow()
    const read = '看看研究日志的定时安排'
    await f.intake.submit({scope,text:read,requestId:'read-config',operation:'read'},{channel:'owner'})
    await expect(f.call('chief_schedule',{action:'disable',id},f.liaison(f.ownerTurn(read,'read-config')))).rejects.toThrow('只读')
    expect(f.schedules.get(id)?.enabled).toBe(true)
    expect(f.schedules.list().filter(row => row.content === 'connector')).toHaveLength(1)
    expect(bindConnector).toHaveBeenCalledTimes(2)
  })

  it('发现工具期间主人改变要求，旧回合停止登记', async () => {
    const binding = {scope, connectorId:'connector-fieldnotes', connection:'managed-fieldnotes', tool:'read_entries', toolFingerprint:'definition-1'}
    const pending = Promise.withResolvers<typeof binding>()
    const f = host({activeLiaison:()=>true,bindConnector:() => pending.promise})
    const words = '明天十点读取项目手记。'
    await f.intake.submit({scope,text:words,requestId:'read-tomorrow'},{channel:'chat'})
    const events = f.ownerTurn(words,'read-tomorrow')
    const making = f.call('chief_schedule',{action:'set',content:'connector',title:'项目手记',at:'2026-11-26T10:00',connector_id:binding.connectorId,tool:binding.tool},f.liaison(events))
    const replacement = '取消刚才的安排。'
    await f.intake.submit({scope,text:replacement,requestId:'cancel-routine'},{channel:'chat'})
    events.push(...f.ownerTurn(replacement,'cancel-routine'))
    pending.resolve(binding)
    await expect(making).rejects.toThrow('最新要求')
    expect(f.schedules.list().filter(row => row.content === 'connector')).toHaveLength(0)
  })

  it('主人的安排需要本轮原话；接口人自己的跟进只能是一次性提醒，且同样进清单', async () => {
    const f = host()
    const earlier = f.ownerTurn(ACCEPTANCE, 'earlier')
    await expect(f.call('chief_schedule', openOrders, f.liaison([...earlier, { type: 'turn/end', seq: 3, time: 3, data: {} }]))).rejects.toThrow('主人原话')
    await expect(f.call('chief_schedule', openOrders, { agent: { id: 'staff', session: { snapshotEvents: () => earlier } } } as never)).rejects.toThrow('主人原话')
    expect(f.schedules.list().filter(row => row.by !== 'system')).toEqual([])
    const outside = f.liaison([...earlier, { type: 'turn/end', seq: 3, time: 3, data: {} }])
    await expect(f.call('chief_schedule', { action: 'set', for: 'self', when: 'daily 09:00', text: '看看' }, outside)).rejects.toThrow('一次性')
    await expect(f.call('chief_schedule', { action: 'set', for: 'self', at: '2026-11-27T09:00', content: 'open-orders' }, outside)).rejects.toThrow('reminder')
    await expect(f.call('chief_schedule', { action: 'set', for: 'self', at: '2026-11-20T09:00', text: '已过去' }, outside)).rejects.toThrow('已经过了')
    const self = plain(await f.call('chief_schedule', { action: 'set', for: 'self', at: '2026-11-27T09:00', text: '看周岚给没给评审意见' }, outside))
    expect(self.message).toContain('已给自己定好跟进「跟进：看周岚给没给评审意见」：2026-11-27 09:00 一次。下一次 2026-11-27 周五 09:00')
    expect(self.schedule).toMatchObject({ by: 'liaison', content: 'reminder', at: '2026-11-27T09:00', removable: true })
    const owned = await f.call('chief_schedule', openOrders, f.liaison(f.ownerTurn(ACCEPTANCE, 'acceptance')))
    const id = (owned.schedule as { id: string }).id
    await expect(f.call('chief_schedule', { action: 'set', for: 'self', id, at: '2026-11-27T10:00', text: '改掉' }, outside)).rejects.toThrow('主人的定时安排')
  })

  it('停用、恢复、删除；系统内置的只能停用；修改只改给出的字段', async () => {
    const f = host()
    const created = await f.call('chief_schedule', openOrders, f.liaison(f.ownerTurn(ACCEPTANCE, 'acceptance')))
    const id = (created.schedule as { id: string }).id
    expect(id).toMatch(/^open-orders-[0-9a-f]{4}$/)
    expect((await f.call('chief_schedule', { action: 'disable', id })).message).toBe('已停用「未关闭工单提醒」，在「设置 → 定时安排」里可以重新打开。')
    expect(f.schedules.get(id)?.enabled).toBe(false)
    expect((await f.call('chief_schedule', { action: 'enable', id })).message).toContain('下一次 2026-11-26 周四 09:00')
    const moved = await f.call('chief_schedule', { action: 'set', id, when: 'weekly mon,thu 08:00' }, f.liaison(f.ownerTurn('改成周一和周四早上 8 点', 'move')))
    expect(moved).toMatchObject({ created: false, schedule: { title: '未关闭工单提醒', whenLabel: '每周一、四 08:00', content: 'open-orders' } })
    await expect(f.call('chief_schedule', { action: 'remove', id: 'weekly-dream' })).rejects.toThrow('不能删除，可以停用')
    await expect(f.call('chief_schedule', { action: 'set', id: 'morning-brief', content: 'reminder', text: 'x' }, f.liaison(f.ownerTurn('早报改成提醒', 'brief')))).rejects.toThrow('不能改内容类别')
    const brief = await f.call('chief_schedule', { action: 'set', id: 'morning-brief', when: 'weekdays 09:00' }, f.liaison(f.ownerTurn('早报改到 9 点', 'brief-time')))
    expect(brief.message).toContain('这条安排目前已停用')
    expect((await f.call('chief_schedule', { action: 'remove', id })).message).toBe('已删除定时安排「未关闭工单提醒」，之后不会再提醒。')
    expect(f.schedules.get(id)).toBeUndefined()
    await expect(f.call('chief_schedule', { action: 'set', title: '每半小时', when: 'every 30m', content: 'open-orders' }, f.liaison(f.ownerTurn('每半小时提醒', 'every')))).rejects.toThrow('不支持按间隔重复')
  })

  it('停用、恢复、删除主人或系统的安排需要主人本轮原话；接口人自己的跟进可以自己停', async () => {
    const f = host()
    const outside = f.liaison([...f.ownerTurn(ACCEPTANCE, 'earlier'), { type: 'turn/end', seq: 3, time: 3, data: {} }] as never)
    const owned = await f.call('chief_schedule', openOrders, f.liaison(f.ownerTurn(ACCEPTANCE, 'acceptance')))
    const id = (owned.schedule as { id: string }).id
    const before = f.schedules.list()
    for (const action of ['disable', 'remove']) {
      await expect(f.call('chief_schedule', { action, id }, outside)).rejects.toThrow('需要本轮接口人会话中经宿主确认的主人原话')
    }
    await expect(f.call('chief_schedule', { action: 'disable', id: 'weekly-dream' }, outside)).rejects.toThrow('主人原话')
    await expect(f.call('chief_schedule', { action: 'enable', id: 'morning-brief' }, outside)).rejects.toThrow('主人原话')
    await expect(f.call('chief_schedule', { action: 'disable', id }, { agent: { id: 'staff', session: { snapshotEvents: () => [] } } } as never)).rejects.toThrow()
    expect(f.schedules.list()).toEqual(before)

    const self = await f.call('chief_schedule', { action: 'set', for: 'self', at: '2026-11-27T09:00', text: '看周岚给没给评审意见' }, outside)
    const selfId = (self.schedule as { id: string }).id
    expect((await f.call('chief_schedule', { action: 'disable', id: selfId }, outside)).message).toContain('已停用')
    expect(f.schedules.get(selfId)?.enabled).toBe(false)
    expect((await f.call('chief_schedule', { action: 'remove', id: selfId }, outside)).message).toContain('已删除')
    expect(f.schedules.get(selfId)).toBeUndefined()

    const turn = f.liaison(f.ownerTurn('先把未关闭工单提醒停掉', 'stop'))
    expect((await f.call('chief_schedule', { action: 'disable', id }, turn)).message).toBe('已停用「未关闭工单提醒」，在「设置 → 定时安排」里可以重新打开。')
    expect((await f.call('chief_schedule', { action: 'enable', id }, turn)).message).toContain('已恢复「未关闭工单提醒」')
    expect((await f.call('chief_schedule', { action: 'remove', id }, turn)).message).toContain('已删除')
    expect(f.schedules.get(id)).toBeUndefined()
    await expect(f.call('chief_schedule', { action: 'disable', id }, turn)).rejects.toThrow('没有这条定时安排')
  })

  it('chief_settings 不再有规则动作，show 指向 chief_schedule', async () => {
    const f = host()
    const settings = f.registered.get('chief_settings')!
    expect(JSON.stringify(settings.parameters)).not.toMatch(/rule/)
    expect(await f.call('chief_settings', { action: 'show' })).toMatchObject({ schedules: expect.stringContaining('chief_schedule list') })
    expect(f.registered.has('chief_followup')).toBe(false)
  })
})

describe('个人记忆的边界', () => {
  it('本轮已带上个人记忆：建单、派单、开会话、讨论都停在落单之前；查询照常；没带记忆时照常交办', async () => {
    let touched = true
    const f = host({ memoryTouched: id => id === 'hq' && touched })
    const turn = f.liaison(f.ownerTurn('帮我把这件事交给研究员去做'))
    await expect(f.call('chief_inbox', { text: '研究字帖', intent: 'execute' }, turn)).rejects.toThrow(MEMORY_HANDOFF_REFUSAL)
    await expect(f.call('chief_workspace', { action: 'assign', workspace: '采购', text: 'x' }, turn)).rejects.toThrow(MEMORY_HANDOFF_REFUSAL)
    await expect(f.call('chief_room', { action: 'discuss', text: 'x' }, turn)).rejects.toThrow(MEMORY_HANDOFF_REFUSAL)
    expect(f.store.tickets()).toEqual([])
    await expect(f.call('chief_brief', {}, turn)).resolves.toBeDefined()
    await expect(f.call('chief_workspace', { action: 'list' }, turn)).resolves.toBeDefined()
    touched = false
    // 没带记忆：走正常的交办校验（这里因缺少参数被交办本身拒绝，而不是被记忆边界拦下）。
    const normal = await f.call('chief_inbox', { text: '研究字帖', intent: 'execute' }, turn).catch((error: Error) => error)
    expect(normal instanceof Error ? normal.message : '').not.toBe(MEMORY_HANDOFF_REFUSAL)
  })

  it('④ 开关开着：工作区建单与补充不再拒绝，起草回合用过的记忆版本随工单落盘；其余转交仍按 ② 拒绝；核不出版本时照旧拒绝', async () => {
    const refs: MemoryRef[] = [{ factId: 'f-qinglan', revision: 2 }]
    let known: MemoryRef[] | undefined = refs
    const f = host({ memoryTouched: id => id === 'hq', memoryRefsOf: () => known, memoryInOrders: () => true })
    const said = '把构建脚本超时改成 30 分钟'
    const result = plain(await f.call('chief_workspace', { action: 'assign', executor: 'codex', title: said, promise: said }, f.liaison(f.ownerTurn(said, 'mem-1'))))
    const orderId = (result as { order: { id: string } }).order.id
    // 不在群里的旧会话执行者无法按名册核对：交办和简介按主人原话重拟，工单印章是已核实的空标记，回执告诉接口人。
    expect(f.workspaceStore.orderMemoryRefs(orderId)).toEqual([])
    expect(String(result.message)).toContain('已不带私事重新起草')
    await expect(f.call('chief_inbox', { text: '研究字帖', intent: 'execute' }, f.liaison(f.ownerTurn('交给研究员', 'mem-2')))).rejects.toThrow(MEMORY_HANDOFF_REFUSAL)
    await expect(f.call('chief_room', { action: 'discuss', text: 'x' }, f.liaison(f.ownerTurn('问问大家', 'mem-3')))).rejects.toThrow(MEMORY_HANDOFF_REFUSAL)
    known = undefined
    await expect(f.call('chief_workspace', { action: 'assign', executor: 'codex', title: said, promise: said }, f.liaison(f.ownerTurn(said, 'mem-4')))).rejects.toThrow(MEMORY_HANDOFF_REFUSAL)
    // 开关关着：恢复 ② 的拒绝。
    const off = host({ memoryTouched: id => id === 'hq', memoryRefsOf: () => refs, memoryInOrders: () => false })
    await expect(off.call('chief_workspace', { action: 'assign', executor: 'codex', title: said, promise: said }, off.liaison(off.ownerTurn(said, 'mem-5')))).rejects.toThrow(MEMORY_HANDOFF_REFUSAL)
  })

  it('用过记忆时写第二大脑文件只照录主人本轮原话，转述或改写要先请主人确认', async () => {
    let used = true
    const touched: string[] = []
    const f = host({ memoryUsed: () => used, memoryTouched: id => { touched.push(id); return true } })
    const turn = f.liaison(f.ownerTurn('记一下：周三和王老师聊了练字'))
    await expect(f.call('chief_record', { kind: 'interaction', person: '王老师', text: '主人和王老师聊了青岚谱字帖的近况' }, turn)).rejects.toThrow(MEMORY_RECORD_REFUSAL)
    expect(touched).toEqual(['hq'])
    expect(await f.call('chief_record', { kind: 'interaction', person: '王老师', text: '周三和王老师聊了练字' }, turn)).toMatchObject({ message: expect.stringContaining('王老师') })
    used = false
    expect(await f.call('chief_record', { kind: 'interaction', person: '王老师', text: '主人和王老师交流' }, turn)).toMatchObject({ message: expect.any(String) })
  })

  it('接口人的任何工具参数碰到记忆库目录都拒绝，其他会话不受这条拦截影响', () => {
    const guard = liaisonGuard(id => id === 'hq')
    expect(guard({ name: 'read', agent: { id: 'hq' }, arguments: { path: '/brain/ops/superhub-memory/memory.db' } })).toBe(MEMORY_STORE_REFUSAL)
    expect(guard({ name: 'chief_lookup', agent: { id: 'hq' }, arguments: { query: 'OPS\\Superhub-Memory' } })).toBe(MEMORY_STORE_REFUSAL)
    expect(guard({ name: 'chief_lookup', agent: { id: 'hq' }, arguments: { query: '字帖' } })).toBeUndefined()
    expect(guard({ name: 'read', agent: { id: 'other' }, arguments: { path: 'ops/superhub-memory/key' } })).toBeUndefined()
  })
})

describe('chief_memory（主人查看、更正和忘记记忆）', () => {
  function withMemory(options: { memoryTouched?: (id: string) => boolean; memoryOwnerChanged?: (id: string, refs: readonly MemoryRef[]) => void } = {}) {
    const {model} = fakeModel({extract: input => {
      const book = /我有一本(\S+?)字帖/.exec(input.text)?.[1]
      return {noRecord: false, facts: book ? holdingFacts(input.text, book) : []}
    }})
    const root = mkdtempSync(join(tmpdir(), 'chief-liaison-memory-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const memory = openMemory(root, model)
    cleanup.push(() => memory.close())
    const f = host({ memory, memoryDirectory, ...options.memoryTouched && { memoryTouched: options.memoryTouched },
      ...options.memoryOwnerChanged && { memoryOwnerChanged: options.memoryOwnerChanged } })
    /** 入口登记主人原话（私聊按 rpcId）。 */
    const register = (rpcId: string, text: string, workspaceId?: string) =>
      memory.recordOwnerSource({sourceId: 'liaison:' + rpcId, channel: 'liaison', revision: 'r1', text, at: new Date().toISOString(), ...workspaceId && {workspaceId}})
    return { f, memory, register }
  }

  it('只给接口人：私聊接口人和群接口人能看到这个工具，群成员看不到；没有记忆服务时不注册', () => {
    expect(host().registered.has('chief_memory')).toBe(false)
    const { f } = withMemory()
    const when = f.admissions.get('chief_memory')!.when!
    expect(when({ agent: { id: 'hq' } } as never)).toBe(true)
    f.groupTurns.set('group-liaison', { workspaceId: HEALTH, liaison: true, callId: 'c1' })
    f.groupTurns.set('group-member', { workspaceId: HEALTH, liaison: false, callId: 'c2' })
    expect(when({ agent: { id: 'group-liaison' } } as never)).toBe(true)
    expect(when({ agent: { id: 'group-member' } } as never)).toBe(false)
    expect(when({ agent: { id: 'stranger' } } as never)).toBe(false)
  })

  it('授权只认本轮主人原话：上一轮已结束、群成员、工单回合、没有主人原话的群回合都拒绝；结果是无损 JSON，不含 refs', async () => {
    const { f, memory, register } = withMemory()
    const said = '记住我周末在家练字'
    register('mem-1', said)
    const ended = f.liaison([...f.ownerTurn(said, 'mem-1'), { type: 'turn/end', seq: 3, time: 3, data: {} }])
    await expect(f.call('chief_memory', { action: 'remember', text: '我周末在家练字' }, ended)).rejects.toThrow('需要主人本轮亲口说')
    const member = (id: string, turn: GroupTurn) => { f.groupTurns.set(id, turn); return { agent: { id, session: { snapshotEvents: () => [] } }, signal: new AbortController().signal } as never }
    await expect(f.call('chief_memory', { action: 'show' }, member('g-member', { workspaceId: HEALTH, liaison: false, callId: 'c2' }))).rejects.toThrow('只有接口人')
    await expect(f.call('chief_memory', { action: 'show' }, member('g-order', { workspaceId: HEALTH, liaison: true, callId: 'c3', workOrderId: 'o1',
      owner: { requestId: 'r', text: '你记得我什么' } }))).rejects.toThrow('工单回合不使用个人记忆')
    await expect(f.call('chief_memory', { action: 'show' }, member('g-wake', { workspaceId: HEALTH, liaison: true, callId: 'c4' }))).rejects.toThrow('需要主人本轮亲口说')

    const turn = f.liaison(f.ownerTurn(said, 'mem-1'))
    await expect(f.call('chief_memory', { action: 'remember', text: '我周末练字' }, turn)).rejects.toThrow('逐字')
    const saved = plain(await f.call('chief_memory', { action: 'remember', text: '我周末在家练字' }, turn))
    expect(saved).toMatchObject({ done: true, message: expect.stringContaining('我周末在家练字') })
    expect(saved).not.toHaveProperty('refs')
    expect(memory.turnRefs('liaison:mem-1')).toEqual([{ factId: saved.fact_id, revision: 1 }])
    await expect(f.call('chief_memory', { action: 'launch' }, turn)).rejects.toThrow('action 只能是')
  })

  it('改动成功后通知宿主本轮豁免这些条目（否则“已忘记”的回复发不出去）；查看和被拒的改动不通知', async () => {
    const changed: string[] = []
    const { f, memory, register } = withMemory({ memoryOwnerChanged: (id, refs) => changed.push(`${id}:${refs.map(ref => ref.factId).join(',')}`) })
    register('mem-10', '我有一本青岚谱字帖。', HEALTH)
    memory.resume(); await memory.drain(); memory.pause()
    register('mem-11', '忘掉字帖那件事')
    const turn = f.liaison(f.ownerTurn('忘掉字帖那件事', 'mem-11'))
    const shown = plain(await f.call('chief_memory', { action: 'show', query: '字帖' }, turn))
    expect(changed).toEqual([])
    await expect(f.call('chief_memory', { action: 'forget', fact_id: 'mem_unknown' }, turn)).rejects.toThrow()
    expect(changed).toEqual([])
    const id = (shown.items as { fact_id: string }[])[0]!.fact_id
    expect(plain(await f.call('chief_memory', { action: 'forget', fact_id: id }, turn))).toMatchObject({ done: true })
    expect(changed).toEqual([`hq:${id}`])
  })

  it('show 之后同一轮的转交工具停在落单之前；群接口人用群里的主人行授权并把读到的版本记进本回合', async () => {
    const { f, memory, register } = withMemory()
    register('mem-2', '我有一本青岚谱字帖，最近搁置了。', HEALTH)
    memory.resume(); await memory.drain(); memory.pause()
    register('mem-3', '你记得我什么')
    const turn = f.liaison(f.ownerTurn('你记得我什么', 'mem-3'))
    const shown = plain(await f.call('chief_memory', { action: 'show' }, turn))
    expect(shown.items).toHaveLength(2)
    await expect(f.call('chief_inbox', { text: '研究字帖', intent: 'execute' }, turn)).rejects.toThrow(MEMORY_HANDOFF_REFUSAL)
    // 工具自己的“本轮”标记不跨轮（之后几轮由历史里的版本标记挡住，见下一个用例）。
    const next = f.liaison(f.ownerTurn('帮我把采购比价交给研究员', 'mem-4'))
    const normal = await f.call('chief_inbox', { text: '采购比价', intent: 'execute' }, next).catch((error: Error) => error)
    expect(normal instanceof Error ? normal.message : '').not.toBe(MEMORY_HANDOFF_REFUSAL)

    const source = { sourceId: 'group:g1:7', channel: 'group' as const, revision: 'initial', workspaceId: HEALTH, sessionId: 'g1', messageId: 'g-7' }
    memory.recordOwnerSource({ ...source, text: '关于字帖你记得什么', at: new Date().toISOString() })
    f.groupTurns.set('group-liaison', { workspaceId: HEALTH, liaison: true, callId: 'c9', owner: { requestId: 'rq-7', text: '关于字帖你记得什么' },
      memory: { turnId: 'group:g1:c9', source } })
    const inGroup = plain(await f.call('chief_memory', { action: 'show', query: '字帖' },
      { agent: { id: 'group-liaison', session: { snapshotEvents: () => [] } }, signal: new AbortController().signal } as never))
    expect(inGroup.items).toHaveLength(2)
    expect(memory.turnRefs('group:g1:c9')).toHaveLength(2)
  })

  it('show 的结果第一行是记忆版本标记：留在私聊历史里，之后几轮的转交照样挡住；忘记后这段历史失效、要换段', async () => {
    let history: SessionEventLike[] = []
    let native: NativePersonalMemory | undefined
    // 与 runtime 的 liaisonMemoryTouched 相同：这段历史里有记忆版本就挡转交。
    const { f, memory, register } = withMemory({ memoryTouched: () => (native!.historyRefs(history) ?? [null]).length > 0 })
    native = new NativePersonalMemory(memory, id => id === 'hq' ? 'liaison' : undefined, () => liaisonReader)
    const book = `MEMTEST-青岚谱-${Math.floor(Math.random() * 900_000 + 100_000)}`
    register('mem-5', `我有一本${book}字帖，最近搁置了。`, HEALTH)
    memory.resume(); await memory.drain(); memory.pause()
    let seq = 0
    const owner = (text: string, rpcId: string): SessionEventLike[] => [
      { type: 'turn/start', seq: ++seq, time: seq, data: {} },
      { type: 'user/message', seq: ++seq, time: seq, data: { id: `msg-${rpcId}`, source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] } },
    ]
    const tool = (name: string, callId: string, content: unknown): SessionEventLike[] => [
      { type: 'tool/call', seq: ++seq, time: seq, data: { callId, name } },
      { type: 'tool/result', seq: ++seq, time: seq, data: { message: { toolCallId: callId, content } } },
    ]
    const end = (): SessionEventLike => ({ type: 'turn/end', seq: ++seq, time: seq, data: {} })

    register('mem-6', '你记得我什么')
    history = owner('你记得我什么', 'mem-6')
    const args = { action: 'show' }
    const shown = plain(await f.call('chief_memory', args, f.liaison(history)))
    const rendered = f.registered.get('chief_memory')!.output.render(args, shown) as { type: string; text: string }[]
    const [binding, body] = rendered[0]!.text.split('\n')
    expect(binding!.startsWith(MEMORY_BINDING)).toBe(true)
    expect(body).toContain(book)
    expect(body).not.toContain(MEMORY_BINDING)
    history = [...history, ...tool('chief_memory', 'm-1', rendered), end()]
    const refs = native.historyRefs(history)!
    expect(refs).toHaveLength(2)
    expect(native.needsFreshHistory(history, liaisonReader)).toBe(false)

    // 下一轮：主人要交办别的事。历史里还有 show 的正文，转交停在落单之前。
    register('mem-7', '帮我把采购比价交给研究员')
    history = [...history, ...owner('帮我把采购比价交给研究员', 'mem-7')]
    await expect(f.call('chief_inbox', { text: '采购比价', intent: 'execute' }, f.liaison(history))).rejects.toThrow(MEMORY_HANDOFF_REFUSAL)
    history.push(end())

    // 别的工具结果里转义过的标记（例如读到的会话记录）不算这段放进来的记忆，也不会被当成坏标记逼着换段。
    expect(native.historyRefs([...tool('chief_lookup', 'l-1', [{ type: 'text', text: JSON.stringify({ text: `${MEMORY_BINDING}[["mem_x",1]]` }) }])])).toEqual([])

    // 主人忘掉其中一条：这段历史对接口人失效，宿主换段（不再把旧的 show 正文带进请求）。
    const self = (shown.items as { fact_id: string; kind: string }[]).find(row => row.kind === '自述')!
    register('mem-8', '忘掉那本字帖')
    history = [...history, ...owner('忘掉那本字帖', 'mem-8')]
    const forgot = plain(await f.call('chief_memory', { action: 'forget', fact_id: self.fact_id }, f.liaison(history)))
    expect(forgot).toMatchObject({ done: true })
    expect(native.needsFreshHistory(history, liaisonReader)).toBe(true)
  })
})


describe('从普通接口人私聊读取工作区对象并办理其当前可用的操作', () => {
  type Fixture = ReturnType<typeof host>
  type Row = {kind:'order'|'session'; id:string; ref?:string; state:string; version:number; actions:string[]}
  const objectRows = (result:Record<string,unknown>) => result.resources as Row[]
  const seed = (f:Fixture, space:string, title:string) => {
    const body = {requestId:'space-' + space, name:space}
    const workspace = f.workspaceStore.createWorkspace(mutationKey(['seed','space'], body), body).workspace
    const order = {requestId:'order-' + f.workspaceStore.orderReferences().length,title}
    return f.workspaceStore.createDelegation(mutationKey(['seed','order'],order),workspace,order).delegation
  }
  const read = async (f:Fixture, events:SessionEventLike[], criteria:Record<string,unknown>, caller = 'chief_workspace') => {
    const args = {action:'inspect_resources', ...criteria}
    const result = await f.call('chief_workspace',args,f.liaison(events))
    const id = 'call-' + events.length
    const receipt:SessionEventLike[] = [
      {type:'tool/call',seq:events.length + 1,time:events.length + 1,data:{name:caller,callId:id}},
      {type:'tool/result',seq:events.length + 2,time:events.length + 2,data:{
        message:{toolCallId:id},meta:f.registered.get('chief_workspace')!.output.presentationMeta!(args,result)}},
    ]
    return {rows:objectRows(result), receipt}
  }
  const apply = (f:Fixture, events:SessionEventLike[], ref:string | undefined, transition:string, operation_args?: Record<string,unknown>) =>
    f.call('chief_workspace',{action:'apply_transition',resource_ref:ref,transition,...operation_args && {operation_args}},f.liaison(events))

  it('从今天定位一张单及负责会话，跨回合分别收单和关闭，可在原会话重放且保存历史',async () => {
    const f = host()
    const target = seed(f,'garden','梧桐巷校稿'), other = seed(f,'orchard','白鹭湾索引')
    const old = f.ownerTurn('先只看梧桐巷校稿和它的负责会话','inspect-before')
    const {rows,receipt} = await read(f,old,{query:'梧桐巷',resource_kind:'order'})
    expect(rows.map(row => row.id)).toEqual([target.id,target.sessionId])
    expect(rows[0]?.actions).toContain('complete')
    expect(rows[1]?.actions).toEqual(['close'])
    expect(f.workspaceStore.delegation(target.workspaceId,target.id).status).toBe('accepted')
    const next = [...old,...receipt,...f.ownerTurn('这件可以收单了，对话也一起关闭','close-both')]
    expect(await apply(f,next,rows[0]?.ref,'complete')).toMatchObject({order:{id:target.id,status:'done'}})
    expect(await apply(f,next,rows[1]?.ref,'close')).toMatchObject({session:{id:target.sessionId,closed:true}})
    const generation = f.workspaceStore.delegation(target.workspaceId,target.id).generation
    expect(await apply(f,next,rows[0]?.ref,'complete')).toMatchObject({order:{id:target.id,status:'done',generation}})
    const closed = f.workspaceStore.session(target.workspaceId,target.sessionId)
    expect(closed).toMatchObject({closed:true,lifecycleVersion:1})
    expect(f.workspaceStore.delegation(other.workspaceId,other.id).status).toBe('accepted')
    expect(f.workspaceStore.session(other.workspaceId,other.sessionId).closed).toBe(false)
    const reopen = f.ownerTurn('把梧桐巷那场对话重新打开','resume-chat')
    const again = await read(f,reopen,{query:'梧桐巷'})
    expect(await apply(f,[...reopen,...again.receipt],again.rows.find(row => row.kind === 'session')?.ref,'reopen'))
      .toMatchObject({session:{id:target.sessionId,closed:false}})
    expect(await apply(f,next,rows[1]?.ref,'close')).toMatchObject({replayed:true,priorState:'closed',session:{id:target.sessionId,closed:false}})
    expect(f.workspaceStore.session(target.workspaceId,target.sessionId)).toMatchObject({closed:false,lifecycleVersion:2})
    expect(f.workspaceStore.delegation(target.workspaceId,target.id).status).toBe('done')
  })

  it('检查同名、假回执、明确只读、本轮工作区、同一回合外的旧版本及状态往返',async () => {
    const f = host()
    const first = seed(f,'garden','同名校稿'), second = seed(f,'orchard','同名校稿')
    const old = f.ownerTurn('有哪些同名校稿单','inspect-matches')
    const candidates = await read(f,old,{query:'同名校稿',resource_kind:'order'})
    expect(candidates.rows.filter(row => row.kind === 'order')).toEqual(expect.arrayContaining([
      expect.objectContaining({id:first.id,workspace:'garden',ref:expect.any(String)}),
      expect.objectContaining({id:second.id,workspace:'orchard',ref:expect.any(String)}),
    ]))
    const narrowedByModel = await read(f,[...old,...candidates.receipt],{query:first.id,resource_kind:'order'})
    expect(narrowedByModel.rows.filter(row => row.kind === 'order')).toEqual([expect.objectContaining({id:first.id,ref:expect.any(String)})])
    const old2 = f.ownerTurn('garden 工作区中同名校稿那张单和会话','inspect-specific')
    const scoped = await read(f,old2,{name:'garden',query:'同名校稿',resource_kind:'order'})
    const session = scoped.rows.find(row => row.kind === 'session')!, order = scoped.rows.find(row => row.kind === 'order')!
    const forged = await read(f,old2,{name:'garden',query:'同名校稿',resource_kind:'order'},'other_tool')
    await expect(apply(f,[...old2,...forged.receipt],session.ref,'close')).rejects.toThrow('实际回执')
    await expect(apply(f,old2,order.ref,'cancel')).rejects.toThrow('实际回执')
    const words = '看看这个单'
    await f.intake.submit({scope,requestId:'read-only-state',text:words,operation:'read'},{channel:'owner'})
    await expect(apply(f,[...old2,...scoped.receipt,...f.ownerTurn(words,'read-only-state')],order.ref,'cancel')).rejects.toThrow('只读')
    const homepage = '先看看这个单，不要动它。'
    await f.intake.submit({scope,requestId:'home-read-only',text:homepage,context:{surface:'today'}},{channel:'chat'})
    await f.intake.limitLiaisonTurnToRead({requestId:'home-read-only',text:homepage})
    await expect(apply(f,[...old2,...scoped.receipt,...f.ownerTurn(homepage,'home-read-only')],order.ref,'cancel')).rejects.toThrow('只读')
    const outside = '这张单可以收了'
    await f.intake.submit({scope,requestId:'elsewhere',text:outside,context:{surface:'workspace',selectedId:second.workspaceId}},{channel:'chat'})
    await expect(apply(f,[...old2,...scoped.receipt,...f.ownerTurn(outside,'elsewhere')],order.ref,'complete')).rejects.toThrow('本轮工作区')
    const later = [...old2,...scoped.receipt,...f.ownerTurn('我们先换件事','middle'),...f.ownerTurn('现在可以收单','two-later')]
    await expect(apply(f,later,order.ref,'complete')).rejects.toThrow('实际回执')
    f.workspaceRoutes.sessionAction(mutationKey(['web'],{requestId:'manual-close'}),first.workspaceId,first.sessionId,'close',{expectedVersion:0})
    f.workspaceRoutes.sessionAction(mutationKey(['web'],{requestId:'manual-reopen'}),first.workspaceId,first.sessionId,'reopen',{expectedVersion:1})
    await expect(apply(f,[...old2,...scoped.receipt],session.ref,'close')).rejects.toThrow('已变更')
    expect(f.workspaceStore.session(first.workspaceId,first.sessionId)).toMatchObject({closed:false,lifecycleVersion:2})
    expect(f.workspaceStore.delegation(first.workspaceId,first.id).status).toBe('accepted')
  })

  it('班表是独立副作用；读回过期的工单、删除的会话或归档工作区均不能写入',async () => {
    const f = host({orderJudge:async () => 'complete'})
    const job = seed(f,'garden','花境图纸')
    const turn = f.ownerTurn('把花境图纸收单并关对话','resolve-order')
    const first = await read(f,turn,{query:'花境图纸',resource_kind:'order'})
    const order = first.rows.find(row => row.kind === 'order')!
    f.workspaceStore.saveFollowup(job.workspaceId,job.id,job.generation,mutationKey(['cycle'],{requestId:'keep-schedule'}),state => {
      state.schedule = {enabled:true,weekday:1,time:'09:00',enabledAt:new Date().toISOString(),revision:'current-cycle'}
      return undefined
    })
    await expect(apply(f,[...turn,...first.receipt],order.ref,'complete')).rejects.toThrow('已变更')
    const next = await read(f,turn,{query:'花境图纸',resource_kind:'order'})
    const result = await apply(f,[...turn,...next.receipt],next.rows[0]?.ref,'complete')
    expect(result.confirmation).toBe('complete-and-stop-schedule')
    expect(f.workspaceStore.hasSchedule(job)).toBe(true)
    expect(f.workspaceStore.delegation(job.workspaceId,job.id).status).toBe('accepted')
    expect(await apply(f,[...turn,...next.receipt],next.rows[0]?.ref,'complete',{stopSchedule:false})).toMatchObject({order:{status:'done'}})
    expect(f.workspaceStore.hasSchedule(job)).toBe(true)
  })

  it('发现本来已有的领域操作，修改多个可区分的工单，只改变主人指定的操作范围',async () => {
    const f = host({orderJudge:async () => { throw new Error('正常域操作无需二次判意') }})
    const one = seed(f,'garden','核对季度物料'), two = seed(f,'orchard','核对季度物料')
    const other = seed(f,'gallery','核对季度物料')
    const turn = f.ownerTurn('花园和果园两份核对都改成只看装箱版本，展厅那份先不动。','narrow-pair')
    const shown = await read(f,turn,{query:'核对季度物料',resource_kind:'order'})
    const ref = (id:string) => shown.rows.find(row => row.id === id)?.ref
    expect(shown.rows.find(row => row.id === one.id)).toMatchObject({
      actionGuide:{narrow:{label:'更新工单操作范围',parameters:{boundary:'新的操作范围'}}},
    })
    const confirmed = [...turn,...shown.receipt]
    await expect(apply(f,confirmed,ref(one.id),'narrow',{expectedGeneration:4})).rejects.toThrow('所需的参数')
    for (const order of [one,two]) {
      expect(await apply(f,confirmed,ref(order.id),'narrow',{boundary:'只核对装箱版本'}))
        .toMatchObject({order:{id:order.id,status:'accepted',generation:order.generation + 1}})
      expect(f.workspaceStore.delegation(order.workspaceId,order.id)).toMatchObject({boundary:'只核对装箱版本'})
    }
    expect(f.workspaceStore.delegation(other.workspaceId,other.id)).toMatchObject({generation:other.generation,boundary:other.boundary})
  })
})

it('文档提炼先保存候选，仅同一分支主人确认后由本区目标成员召回',async()=>{
  const f = host({documentText:'当结果不明确时，先核对外部状态，再重试。'})
  const body = {requestId:'doc-space',name:'项目'}
  const workspaceId = f.workspaceStore.createWorkspace(mutationKey(['v2','workspaces'],body),body).workspace.id
  f.staffStore.apply(workspaceId,{action:'join',staffId:'strategist',requestId:'join-doc'})
  f.staffStore.apply(workspaceId,{action:'join',staffId:'engineer',requestId:'join-other'})
  const call = (args:Record<string,unknown>,text='把附件整理为谋士经验',revision='trace',liaison=true)=>{
    f.groupTurns.set('admin',{workspaceId,groupId:'group',callId:'call',liaison,
      owner:{requestId:'req-'+text,text,fileIds:['file']},
      memory:{turnId:'turn',source:{channel:'group',sourceId:'src',messageId:'g-1',revision}}})
    return f.call('chief_document_experience',args,{agent:{id:'admin',session:{snapshotEvents:()=>[]}},signal:new AbortController().signal} as never)
  }
  const proposal = {action:'propose',staff_name:'谋士',file_id:'file',quote:'先核对外部状态',text:'结果不明先核对外部状态',boundary:'仅限外部操作'}
  await expect(call(proposal,'保存','trace',false)).rejects.toThrow('仅群接口人')
  await expect(call({...proposal,file_id:'other'})).rejects.toThrow('授权原件')
  await expect(call({...proposal,quote:'不存在的内容'})).rejects.toThrow('原文')
  const draft = await call(proposal)
  expect(draft).toMatchObject({status:'candidate',validation:'unverified',staffId:'strategist'})
  expect(await call(proposal)).toEqual(draft)
  const confirm = {action:'confirm',candidate_id:draft.candidateId}
  await expect(call(confirm,'先暂缓')).rejects.toThrow('确认指令')
  await expect(call(confirm,String(draft.confirmation),'edited')).rejects.toThrow('分支')
  const recall = (staffId:string)=>f.staffStore.selectExperience({workspaceId,staffId,task:proposal.text}).entries
  expect(recall('strategist')).toEqual([])
  const receipt = await call(confirm,String(draft.confirmation))
  expect(receipt).toMatchObject({experienceId:expect.any(String),version:1,status:'active',workspaceId})
  expect(await call(confirm,String(draft.confirmation))).toEqual(receipt)
  expect(recall('strategist')).toMatchObject([{id:receipt.experienceId,text:proposal.text}])
  expect(recall('engineer')).toEqual([])
})
