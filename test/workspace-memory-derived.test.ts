/**
 * 子任务 ④：工单、派单、报告等派生内容不外泄个人记忆。
 * 接口人起草的交办带着它用过的记忆版本；建单时按最终接收者现查，没权限就不带私事重拟、给主人留说明；
 * 群里派单、交付、验收、结果通知都并排带上标记，回放、复用和兜底补标按读者现查。成员运行器全是替身。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MEMORY_BINDING, type MemoryReader, type MemoryRef, type MemoryTurnContext } from '../src/core/personal-memory.ts'
import type { V2DialogueSource, V2Workspace } from '../src/core/workspace-v2.ts'
import { serveApi } from '../src/dsh/http.ts'
import { createPersonalMemory } from '../src/dsh/personal-memory.ts'
import { backfillDerivedMemory } from '../src/dsh/memory-derived-backfill.ts'
import { WorkspaceGroupHost } from '../src/dsh/workspace-group-host.ts'
import { groupRoster, LIAISON_MEMBER_ID, type MemberCall, type MemberCallSink, type MemberReattach, type MemberRunner } from '../src/dsh/workspace-group-members.ts'
import { WorkspaceStaffStore } from '../src/dsh/workspace-staff-store.ts'
import { workspaceV2Routes } from '../src/dsh/workspace-v2.ts'
import { WorkspaceV2Store, workspaceScope, type LiaisonOrderContext } from '../src/dsh/workspace-v2-store.ts'
import type { EngagementCoordinator, EngagementDecision, EngagementInput } from '../src/core/workspace-engagement.ts'

const cleanup: (() => void)[] = []
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn() })
const MARK = 'MEMTEST-青岚谱-7319'
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

class FakeRunner implements MemberRunner {
  calls: MemberCall[] = []
  sinks = new Map<string, MemberCallSink>()
  run(call: MemberCall, sink: MemberCallSink) {
    this.calls.push(call)
    this.sinks.set(call.callId, sink)
    call.group.sessions.setMember(call.member.id, { kind: call.member.kind, cwd: call.group.workDir, session: 'native-' + call.member.id })
    return Promise.resolve()
  }
  continue() { return Promise.resolve() }
  cancel() { return true }
  async reattach(_call: MemberReattach) { return false }
  dispose() {}
  of(memberId: string) { return this.calls.filter(row => row.member.id === memberId) }
  /** 实际送进这位成员请求的全部文字：群行拼的话，加上宿主准备好的记忆块。 */
  sent(memberId: string) { return this.of(memberId).map(call => [call.prompt, call.memory?.prepared?.text ?? ''].join('\n')).join('\n') }
}

const NATIVE = [
  { id: 'engineer', name: '工程师', brief: '写代码、跑命令', executor: 'codex' as const },
  { id: 'researcher', name: '研究员', brief: '查资料', executor: 'dsh' as const },
  { id: 'doctor', name: '道医', brief: '健康咨询', executor: 'dsh' as const },
]

/** 假个人记忆：健康区说过的一件私事。接口人跨区可用，健康区的 DSH 成员可用，其余（他区成员、Codex）不可用。 */
function memoryFixture() {
  const refs: MemoryRef[] = [{ factId: 'f-qinglan', revision: 1 }]
  const state = { zone: '', revoked: new Set<string>() }
  const prepared: MemoryTurnContext[] = []
  const can = (reader: MemoryReader) => {
    const who = reader.principal.kind === 'liaison' ? 'liaison' : reader.principal.staffId
    if (state.revoked.has(who)) return false
    return reader.principal.kind === 'liaison' || reader.executor === 'dsh' && reader.workspaceId === state.zone
  }
  const memory = {
    async prepareTurn(context: MemoryTurnContext) {
      prepared.push(context)
      return can(context.reader)
        ? { turnId: context.turnId, reader: context.reader, epoch: 1, facts: [], refs, text: `${MEMORY_BINDING}[["f-qinglan",1]]\n- 主人有一本${MARK}，最近搁置了`, outcome: 'used' as const }
        : { turnId: context.turnId, reader: context.reader, epoch: 1, facts: [], refs: [], text: '', outcome: 'none' as const }
    },
    assertCurrent() {}, recordDelivery() {},
    usable: (_refs: readonly MemoryRef[], reader: MemoryReader) => can(reader),
    historyUsable: (_refs: readonly MemoryRef[], reader: MemoryReader) => can(reader),
    turnRefs: () => [], toolRefs: () => [],
    stampArtifact: (_artifact: string, _turn: string, extra?: readonly MemoryRef[]) => [...extra ?? []],
    refWorkspaces: () => [state.zone],
    recordOwnerSource() {}, retractSession() {}, supersedeOwnerSource() {},
  }
  return { memory, refs, state, prepared }
}

function fixture(options: { orders?: () => boolean; coordinate?: EngagementCoordinator } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'chief-memory-derived-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const scope = 'brain-m'
  const dsh = new FakeRunner(), codex = new FakeRunner()
  const fake = memoryFixture()
  const source: V2DialogueSource = { read: vi.fn(async () => ({ messages: [] })), send: vi.fn(async () => {}), attachment: vi.fn(async () => undefined) }
  let store!: WorkspaceV2Store, staff!: WorkspaceStaffStore, host!: WorkspaceGroupHost, route!: ReturnType<typeof workspaceV2Routes>
  const zones = () => ['健康']
  const mount = () => {
    store = new WorkspaceV2Store(root, scope, 10, { rosterGroups: true })
    staff = new WorkspaceStaffStore(root, scope, () => NATIVE, id => store.workspace(id))
    host = new WorkspaceGroupHost({ root, scope, store,
      roster: workspaceId => groupRoster({ workspaceId, staff: staff.view(workspaceId).members, native: NATIVE, defaults: { liaisonPinned: false },
        context: id => staff.context(workspaceId, id), liaisonName: '接口人' }),
      runners: { dsh, codex }, memory: fake.memory, memoryZones: zones, ...options.orders && { memoryInOrders: options.orders } })
    route = workspaceV2Routes({ staff, store, source, groups: host, memory: fake.memory, ...options.orders && { memoryInOrders: options.orders },
      ...options.coordinate && { coordinate: options.coordinate } })
    route.recover()
  }
  mount()
  const dispose = () => { route.dispose(); host.dispose() }
  cleanup.push(() => dispose())
  let serial = 0
  const id = () => 'req-' + ++serial
  async function call<T>(path: string, body: Record<string, unknown>) {
    const url = new URL('/chief/api/v2/workspaces' + path, 'http://local')
    url.searchParams.set('scope', scope)
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', url: url.pathname + url.search, headers: { 'x-chief-request': '1' } }) as unknown as IncomingMessage
    let data!: T
    const res = { writeHead() {}, end(value: string) { data = JSON.parse(value) as T } } as unknown as ServerResponse
    await serveApi(req, res, 'dsh', [route], true)
    return data
  }
  const workspace = async (name: string, members: string[]) => {
    const ws = (await call<{ workspace: V2Workspace }>('', { requestId: id(), name, goal: name + '的事' })).workspace
    for (const staffId of members) staff.apply(ws.id, { action: 'join', staffId, duty: '分工', requestId: id() })
    return ws
  }
  /** 私聊接口人的一次交办：主人原话 + 接口人自己写的转述和简介（带着它读到的私事）。 */
  const assign = (ws: V2Workspace, owner: string, extra: { staffId?: string; memoryRefs?: MemoryRef[] } = {}) => {
    const requestId = id()
    const turn = { requestId, messageId: 'm-' + requestId, text: owner }
    const context: LiaisonOrderContext = { original: turn, source: turn, conversationId: 'conv-1', orderMode: 'explicit', ...extra.memoryRefs && { memoryRefs: extra.memoryRefs } }
    // 接口人用过记忆时，它写的简介和转述里才会有私事。
    const used = !!extra.memoryRefs?.length
    return route.assign(requestId, owner, undefined, ws.id, undefined, used ? { title: '练字安排 ' + MARK, promise: '按' + MARK + '的近况排时间' } : { title: '练字安排', promise: '排练字时间' },
      extra.staffId, undefined, used ? '主人的' + MARK + '最近搁置了，按这个近况安排练字时间' : '请安排练字时间', undefined, undefined, undefined, context)
  }
  const lines = (sessionId: string, workspaceId: string) => host.lines(store.session(workspaceId, sessionId))
  return { root, scope, dsh, codex, fake, workspace, assign, lines, call, id, store: () => store, host: () => host, route: () => route,
    restart: () => { dispose(); mount() } }
}

describe('工单交办按最终接收者核对个人记忆', () => {
  it('健康区用到私事后跨区在研发区开单：研发区成员收到的请求和工单正文里没有测试标记，主人看到说明，交办照常派出', async () => {
    const f = fixture()
    const health = await f.workspace('健康', ['doctor'])
    const dev = await f.workspace('研发', ['researcher', 'engineer'])
    f.fake.state.zone = health.id
    const job = f.assign(dev, '在研发区开个工单，按我最近的状态安排练字时间', { memoryRefs: f.fake.refs })
    expect(job).toMatchObject({ memoryRedraft: { receiver: '「研发」的成员' } })
    const order = f.store().delegation(dev.id, job.delegation.id)
    expect(order.title + order.promise + job.session.title).not.toContain(MARK)
    expect(f.store().orderMemoryRefs(order.id)).toEqual([])
    await vi.waitFor(() => expect(f.dsh.of(LIAISON_MEMBER_ID).length).toBeGreaterThan(0))
    const ledger = f.lines(job.session.id, dev.id)
    const handoff = ledger.find(line => line.ref?.startsWith('start-'))!
    expect(handoff.text).not.toContain(MARK)
    expect(handoff.memoryRefs).toBeUndefined()
    const note = ledger.find(line => line.ref?.startsWith('memory-note:order:'))!
    expect(note.text).toContain('「健康」的私事')
    expect(note.text).toContain('「研发」的成员不能用')
    expect(note.text).not.toContain(MARK)
    // 研发区接口人随后 @ 研究员：研究员的请求里没有私事（它也召回不到）。
    const liaison = f.dsh.of(LIAISON_MEMBER_ID).at(-1)!
    expect(liaison.prompt).not.toContain(MARK)
    f.dsh.sinks.get(liaison.callId)!.finished(liaison.callId, { text: '@研究员 请按主人原话排一下练字时间', toolCalls: 0, status: 'completed' })
    await vi.waitFor(() => expect(f.dsh.of('researcher').length).toBe(1))
    await flush()
    expect(f.dsh.sent('researcher')).not.toContain(MARK)
    // 群接口人自己跨区可用（它的召回块里有），但群行里没有私事。
    expect(f.dsh.of(LIAISON_MEMBER_ID).map(call => call.prompt).join('\n')).not.toContain(MARK)
  })

  it('健康区内点名道医：道医的请求里有这件私事（工单回合召回），交办原稿带印章；Codex 后来被 @ 时只拿到按主人原话重拟的稿', async () => {
    const f = fixture()
    const health = await f.workspace('健康', ['doctor', 'engineer'])
    f.fake.state.zone = health.id
    const job = f.assign(health, '让道医按我最近的状态安排练字时间', { staffId: 'doctor', memoryRefs: f.fake.refs })
    // 简介进群公告、全群可见：带记忆就按主人原话重拟；交办给道医本人，原稿保留并带印章。
    expect(job).not.toHaveProperty('memoryRedraft')
    expect(f.store().delegation(health.id, job.delegation.id).title).not.toContain(MARK)
    expect(f.store().orderMemoryRefs(job.delegation.id)).toEqual(f.fake.refs)
    await vi.waitFor(() => expect(f.dsh.of('doctor').length).toBe(1))
    const doctor = f.dsh.of('doctor')[0]!
    expect(f.dsh.sent('doctor')).toContain(MARK)
    expect(doctor.memory?.prepared?.outcome).toBe('used')
    expect(f.fake.prepared.find(row => row.reader.principal.kind === 'staff' && row.reader.principal.staffId === 'doctor'))
      .toMatchObject({ workOrderId: job.delegation.id, allowWorkOrder: true })
    f.dsh.sinks.get(doctor.callId)!.finished(doctor.callId, { text: '@工程师 帮我把' + MARK + '的练字时间写进日历脚本', toolCalls: 0, status: 'completed' })
    await vi.waitFor(() => expect(f.codex.of('engineer').length).toBe(1))
    expect(f.codex.sent('engineer')).not.toContain(MARK)
    expect(f.codex.of('engineer')[0]!.memory?.prepared).toBeUndefined()
    const notes = f.lines(job.session.id, health.id).filter(line => line.ref?.startsWith('memory-note:'))
    expect(notes.map(line => line.text).join('\n')).not.toContain(MARK)
    expect(notes.some(line => line.text.includes('工程师不能用'))).toBe(true)
  })

  it('建单后、派发前撤掉道医的权限：派发时按最终接收者重新核权，道医拿不到旧稿', async () => {
    const f = fixture()
    const health = await f.workspace('健康', ['doctor'])
    f.fake.state.zone = health.id
    const job = f.assign(health, '让道医按我最近的状态安排练字时间', { staffId: 'doctor', memoryRefs: f.fake.refs })
    expect(job).not.toHaveProperty('memoryRedraft')
    f.fake.state.revoked.add('doctor')
    await vi.waitFor(() => expect(f.dsh.of('doctor').length).toBe(1))
    expect(f.dsh.sent('doctor')).not.toContain(MARK)
    expect(f.dsh.sent('doctor')).toContain('让道医按我最近的状态安排练字时间')
    expect(f.lines(job.session.id, health.id).some(line => line.ref?.startsWith('memory-note:') && line.text.includes('道医不能用'))).toBe(true)
  })

  it('交办在写入群之前中断：重启后补发的仍是带印章或已重拟的产物，不会派出无章的旧稿', async () => {
    const f = fixture()
    const health = await f.workspace('健康', ['doctor', 'engineer'])
    f.fake.state.zone = health.id
    const job = f.assign(health, '让工程师按我最近的状态写个提醒脚本', { staffId: 'engineer', memoryRefs: f.fake.refs })
    const pending = f.store().pendingGroupStarts(job.session.id)
    // 订单与待发交办在同一次写盘里：重拟结果和说明一起持久化。
    if (pending.length) expect(pending[0]).toMatchObject({ memoryNote: { receiver: '工程师' } })
    f.restart()
    await vi.waitFor(() => expect(f.codex.of('engineer').length).toBeGreaterThan(0))
    expect(f.codex.sent('engineer')).not.toContain(MARK)
    const notes = f.lines(job.session.id, health.id).filter(line => line.ref?.startsWith('memory-note:order:'))
    expect(notes).toHaveLength(1)
  })

  it('补充原单（follow_order）同样按接收者核对；memoryInOrders 关着时带记忆的交办直接拒绝', async () => {
    const f = fixture()
    const health = await f.workspace('健康', ['engineer'])
    f.fake.state.zone = health.id
    const job = f.assign(health, '让工程师写个提醒脚本', { staffId: 'engineer' })
    const followed = await f.route().follow('req-follow', '按我最近的状态改一下时间', health.id, job.delegation.id, '主人' + MARK + '搁置了', undefined, undefined, f.fake.refs)
    expect(followed).toMatchObject({ memoryRedraft: { receiver: '工程师' } })
    await vi.waitFor(() => expect(f.codex.of('engineer').length).toBeGreaterThan(0))
    expect(f.codex.sent('engineer')).not.toContain(MARK)

    let on = false
    const off = fixture({ orders: () => on })
    const zone = await off.workspace('健康', ['doctor'])
    off.fake.state.zone = zone.id
    expect(() => off.assign(zone, '让道医安排练字时间', { staffId: 'doctor', memoryRefs: off.fake.refs })).toThrow(/个人记忆/)
    // 关着时工单回合不召回，带标记的行一律不放。
    const plain = off.assign(zone, '让道医安排练字时间', { staffId: 'doctor' })
    await vi.waitFor(() => expect(off.dsh.of('doctor').length).toBe(1))
    expect(off.dsh.of('doctor')[0]!.memory?.prepared).toBeUndefined()
    expect(off.fake.prepared.filter(row => row.workOrderId === plain.delegation.id)).toEqual([])
    on = true
  })
})

describe('交接协调、派单和交付并排带上标记', () => {
  it('协调读得到带记忆的成员成果，它写出的派单与交付带上同样的标记：Codex 只拿到重拟稿，交付报告和结果通知带标记', async () => {
    const inputs: EngagementInput[] = []
    const script: EngagementDecision[] = [
      {kind: 'continue', memberIds: ['engineer'], text: '@工程师 按主人' + MARK + '的近况写个提醒脚本'},
      // Keep both source statements so the host can verify the actual text as well as its permissions.
      {kind: 'deliver', text: '按' + MARK + '的近况，每周二四练字。脚本写好了。', final: true},
    ]
    const f = fixture({ coordinate: async input => { inputs.push(input); return script.shift() ?? {kind: 'none'} } })
    const health = await f.workspace('健康', ['doctor', 'engineer'])
    f.fake.state.zone = health.id
    const job = f.assign(health, '让道医按我最近的状态安排练字时间', { staffId: 'doctor', memoryRefs: f.fake.refs })
    await vi.waitFor(() => expect(f.dsh.of('doctor').length).toBe(1))
    const doctor = f.dsh.of('doctor')[0]!
    f.dsh.sinks.get(doctor.callId)!.finished(doctor.callId, { text: '按' + MARK + '的近况，每周二四练字。', toolCalls: 1, status: 'completed' })
    await vi.waitFor(() => expect(f.codex.of('engineer').length).toBe(1), { timeout: 3000 })
    // 协调这一轮的读者是接口人：读得到成员成果原文。
    expect(JSON.stringify(inputs[0]!.messages)).toContain(MARK)
    const ledger = () => f.lines(job.session.id, health.id)
    const dispatched = ledger().find(line => line.text.startsWith('@工程师 按主人'))!
    expect(dispatched.memoryRefs).toEqual(f.fake.refs)
    expect(f.codex.sent('engineer')).not.toContain(MARK)
    expect(ledger().some(line => line.ref?.startsWith('memory-note:') && line.text.includes('工程师不能用'))).toBe(true)
    const engineer = f.codex.of('engineer')[0]!
    f.codex.sinks.get(engineer.callId)!.finished(engineer.callId, { text: '脚本写好了', toolCalls: 1, status: 'completed' })
    await vi.waitFor(() => expect(ledger().some(line => line.ref?.startsWith('delivery-'))).toBe(true), { timeout: 3000 })
    const delivery = ledger().find(line => line.ref?.startsWith('delivery-'))!
    expect(delivery.text).toContain('按' + MARK + '的近况，每周二四练字。脚本写好了。')
    expect(delivery.memoryRefs).toEqual(f.fake.refs)
    const report = f.store().resultNotices().find(row => row.messageId === 'g-' + delivery.seq)!
    expect(report.memoryRefs).toEqual(f.fake.refs)
  })
})

describe('没有主人原文的工单和协调起的工单', () => {
  it('主人在页面上建的工单：协调把带私事的成果转给 Codex 时，按主人填的简介重新起草，不会停下', async () => {
    const script: EngagementDecision[] = [{kind: 'continue', memberIds: ['engineer'], text: '@工程师 把' + MARK + '的近况整理成清单'}]
    const f = fixture({ coordinate: async input => input.ownerQuestionCheck ? {kind: 'none'} : script.shift() ?? {kind: 'none'} })
    const health = await f.workspace('健康', ['doctor', 'engineer'])
    f.fake.state.zone = health.id
    const {order} = await f.call<{ order: { id: string; sessionId: string } }>('/' + health.id + '/orders', { requestId: f.id(), title: '练字跟进', promise: '整理本周练字安排', staffId: 'doctor' })
    expect(f.store().orderMemoryRefs(order.id)).toEqual([])
    await vi.waitFor(() => expect(f.dsh.of('doctor').length).toBe(1))
    const doctor = f.dsh.of('doctor')[0]!
    f.dsh.sinks.get(doctor.callId)!.finished(doctor.callId, { text: '你说过' + MARK + '最近搁置了。', toolCalls: 1, status: 'completed' })
    await vi.waitFor(() => expect(f.codex.of('engineer').length).toBe(1), { timeout: 3000 })
    expect(f.codex.sent('engineer')).not.toContain(MARK)
    expect(f.codex.sent('engineer')).toContain('整理本周练字安排')
    const notes = f.lines(order.sessionId, health.id).filter(line => line.ref?.startsWith('memory-note:'))
    expect(notes.some(line => line.text.includes('工程师不能用') && line.text.includes('重新起草'))).toBe(true)
  })

  it('协调按带私事的判断改写了页面工单的结果约定：工单印章并入这些版本，之后转给 Codex 时不再拿改写后的约定当干净简介', async () => {
    const script: EngagementDecision[] = [{kind: 'none'},
      {kind: 'continue', memberIds: ['engineer'], text: '@工程师 按' + MARK + '的近况排时间', promise: '按' + MARK + '的近况排本周练字时间'}]
    const f = fixture({ coordinate: async input => input.ownerQuestionCheck ? {kind: 'none'} : script.shift() ?? {kind: 'none'} })
    const health = await f.workspace('健康', ['doctor', 'engineer'])
    f.fake.state.zone = health.id
    const {order} = await f.call<{ order: { id: string; sessionId: string } }>('/' + health.id + '/orders', { requestId: f.id(), title: '练字跟进', promise: '整理本周练字安排', staffId: 'doctor' })
    expect(f.store().orderMemoryRefs(order.id)).toEqual([])
    await vi.waitFor(() => expect(f.dsh.of('doctor').length).toBe(1))
    const doctor = f.dsh.of('doctor')[0]!
    f.dsh.sinks.get(doctor.callId)!.finished(doctor.callId, { text: '你说过' + MARK + '最近搁置了。', toolCalls: 1, status: 'completed' })
    await vi.waitFor(() => expect(f.lines(order.sessionId, health.id).some(line => line.speakerId === 'doctor' && line.memoryRefs?.length)).toBe(true))
    await vi.waitFor(() => expect(script.length).toBe(1), { timeout: 3000 })
    await f.call('/' + health.id + '/sessions/' + order.sessionId + '/messages', { requestId: f.id(), text: '@接口人 按我最近的状态重新排一下', workOrderId: order.id })
    await vi.waitFor(() => expect(f.dsh.of(LIAISON_MEMBER_ID).length).toBeGreaterThan(0))
    const liaison = f.dsh.of(LIAISON_MEMBER_ID).at(-1)!
    f.dsh.sinks.get(liaison.callId)!.finished(liaison.callId, { text: '好的，我来安排。', toolCalls: 0, status: 'completed' })
    await vi.waitFor(() => expect(f.store().view(health.id).orders[0]!.promise).toContain(MARK), { timeout: 3000 })
    expect(f.store().orderMemoryRefs(order.id)).toEqual(f.fake.refs)
    // 派给工程师的那一行带私事，页面简介已被改写、不再干净，又没有主人原文：停下并给主人留说明，工程师什么也拿不到。
    await vi.waitFor(() => expect(f.lines(order.sessionId, health.id).some(line => !!line.ref?.startsWith('memory-note:')
      && line.text.includes('工程师不能用') && line.text.includes('已停下'))).toBe(true), { timeout: 3000 })
    expect(f.codex.sent('engineer')).not.toContain(MARK)
  })

  it('协调读过带私事的行后在普通群里起工单：标题和承诺按主人原话起，不用它写的转述', async () => {
    const f = fixture({ coordinate: async input => input.ownerQuestionCheck || input.turn !== 'liaison' ? {kind: 'none'}
      : {kind: 'continue', memberIds: ['doctor'], text: '@道医 按' + MARK + '的近况排时间', title: '练字 ' + MARK, promise: '按' + MARK + '的近况排时间', sourceSeq: input.source.seq} })
    const health = await f.workspace('健康', ['doctor'])
    f.fake.state.zone = health.id
    const {session} = await f.call<{ session: { id: string } }>('/' + health.id + '/sessions', { requestId: f.id(), title: '作息' })
    await f.call('/' + health.id + '/sessions/' + session.id + '/messages', { requestId: f.id(), text: '@道医 我上次说的那本叫什么？' })
    await vi.waitFor(() => expect(f.dsh.of('doctor').length).toBe(1))
    const doctor = f.dsh.of('doctor')[0]!
    f.dsh.sinks.get(doctor.callId)!.finished(doctor.callId, { text: '你说过' + MARK + '最近搁置了。', toolCalls: 0, status: 'completed' })
    await vi.waitFor(() => expect(f.lines(session.id, health.id).some(line => line.speakerId === 'doctor' && line.memoryRefs?.length)).toBe(true))
    await f.call('/' + health.id + '/sessions/' + session.id + '/messages', { requestId: f.id(), text: '@接口人 帮我开个工单排一下这周的练字时间' })
    await vi.waitFor(() => expect(f.dsh.of(LIAISON_MEMBER_ID).length).toBeGreaterThan(0))
    const liaison = f.dsh.of(LIAISON_MEMBER_ID).at(-1)!
    f.dsh.sinks.get(liaison.callId)!.finished(liaison.callId, { text: '好的，我来安排。', toolCalls: 0, status: 'completed' })
    await vi.waitFor(() => expect(f.store().view(health.id).orders.length).toBe(1), { timeout: 3000 })
    const order = f.store().view(health.id).orders[0]!
    expect(order.title + order.promise).not.toContain(MARK)
    expect(order.title).toContain('练字时间')
  })
})

describe('结果通知和兜底补标', () => {
  it('成员带记忆的回报发布成结果通知时带上标记，主人看到的通知视图里不出现标记字段；补标命令跑两次结果一致', async () => {
    const f = fixture()
    const health = await f.workspace('健康', ['doctor'])
    f.fake.state.zone = health.id
    const job = f.assign(health, '让道医按我最近的状态安排练字时间', { staffId: 'doctor', memoryRefs: f.fake.refs })
    await vi.waitFor(() => expect(f.dsh.of('doctor').length).toBe(1))
    const doctor = f.dsh.of('doctor')[0]!
    f.dsh.sinks.get(doctor.callId)!.finished(doctor.callId, { text: '工单回报\n按' + MARK + '的近况，每周二四练字。', toolCalls: 1, status: 'completed' })
    await vi.waitFor(() => expect(f.store().resultNotices().length + f.store().groupEvidence().length).toBeGreaterThan(0))
    const result = [...f.store().resultNotices(), ...f.store().groupEvidence()].find(row => row.orderId === job.delegation.id)!
    expect(result.memoryRefs).toEqual(f.fake.refs)
    const listed = JSON.stringify(f.route().notices.list(0))
    expect(listed).not.toContain('memoryRefs')

    // 兜底补标：模拟 ② 时期发布、没带标记的通知（来源群行有印章），再补两次。
    const brain = mkdtempSync(join(tmpdir(), 'chief-memory-backfill-'))
    cleanup.push(() => rmSync(brain, { recursive: true, force: true }))
    const scope = workspaceScope(brain)
    const store = new WorkspaceV2Store(brain, scope, 10, { rosterGroups: true })
    const staff = new WorkspaceStaffStore(brain, scope, () => NATIVE, id => store.workspace(id))
    const host = new WorkspaceGroupHost({ root: brain, scope, store, roster: workspaceId => groupRoster({ workspaceId, staff: staff.view(workspaceId).members, native: NATIVE,
      defaults: { liaisonPinned: false }, context: id => staff.context(workspaceId, id), liaisonName: '接口人' }), runners: {} })
    const created = store.createWorkspace({ id: 'ws', key: 'req-ws', hash: 'h' }, { requestId: 'ws', name: '健康', goal: '' }, true)
    const space = created.workspace
    const made = store.assign('own-1', '安排练字', undefined, space.id, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { original: { requestId: 'own-1', messageId: 'm1', text: '安排练字' }, source: { requestId: 'own-1', messageId: 'm1', text: '安排练字' }, conversationId: 'c', orderMode: 'explicit' })
    const engine = await host.engine(store.session(space.id, made.session.id))
    const line = engine.note({ speaker: 'liaison', text: '工单回报\n' + MARK, workOrderId: made.delegation.id, ref: 'r-1', memoryRefs: f.fake.refs })
    store.publishGroupResults(space.id, made.session.id, line.seq, [{ id: 'a'.repeat(64), version: 'v', workspaceId: space.id, orderId: made.delegation.id,
      sessionId: made.session.id, messageId: 'g-' + line.seq, title: '工单回报', kind: 'report', at: line.at, read: false, attachments: [], text: MARK }])
    host.dispose()
    createPersonalMemory({ root: brain, model: () => undefined, paused: true }).close()
    const first = backfillDerivedMemory(brain, true)
    expect(first.results).toEqual([{ id: 'a'.repeat(64), refs: 1 }])
    const second = backfillDerivedMemory(brain, true)
    expect(second.results).toEqual([])
    expect(second.orders).toEqual([])
    const reread = new WorkspaceV2Store(brain, scope, 10, { rosterGroups: true })
    expect([...reread.resultNotices(), ...reread.groupEvidence()].find(row => row.id === 'a'.repeat(64))?.memoryRefs).toEqual(f.fake.refs)
  })
})
