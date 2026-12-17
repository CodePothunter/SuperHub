import {parseEngagement} from '../src/dsh/workspace-engagement.ts'
/**
 * 第 4 阶段：工作区群聊接到路由与工单上（新会话都是群、接口人交办进群、主人的话立即送到在干活的成员、验收、叫停、档位、审批）。
 * 成员运行器全是替身，不起真实的 DSH 会话或 Codex。
 */
import type {WordingReviewer} from '../src/dsh/workspace-wording.ts'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WORKSPACE_ARCHIVED, workspaceArchived, type V2Attachment, type V2Delegation, type V2DialogueSource, type V2PendingApproval, type V2Session, type V2Workspace, type WorkOrderOutput, type WorkspaceOutput } from '../src/core/workspace-v2.ts'
import { workspaceFingerprint } from '../src/dsh/superhub-goals.ts'
import type { ChatInputAttachment } from '../src/core/chat-attachments.ts'
import { orderPlanContext } from '../src/dsh/workspace-plan.ts'
import { WORKFORCE_BLOCK_REASON, type WorkforceDevice, type StaffView } from '../src/core/workspace-staff.ts'
import type { ChatAttachments } from '../src/dsh/chat-attachments.ts'
import { serveApi } from '../src/dsh/http.ts'
import type { AgreementProposal, AgreementReader } from '../src/dsh/workspace-agreement-model.ts'
import type { AcceptanceVerdict } from '../src/dsh/workspace-acceptance.ts'
import { DirectoryLocks } from '../src/dsh/directory-locks.ts'
import { GroupDirectoryLocks, WorkspaceGroupHost } from '../src/dsh/workspace-group-host.ts'
import { groupRoster, GroupMemberSessions, type GroupContext, type MemberCall, type MemberCallSink, type MemberReattach, type MemberRunner } from '../src/dsh/workspace-group-members.ts'
import type { CommandIntent } from '../src/dsh/workspace-order-command.ts'
import { WorkspaceStaffStore } from '../src/dsh/workspace-staff-store.ts'
import { workspaceV2Routes, type GroupMessage, type GroupMemberState, type GroupPauseState, type WorkspaceApprovals } from '../src/dsh/workspace-v2.ts'
import { appendCommandLog } from '../src/dsh/workspace-command-log.ts'
import { workspaceStorage } from '../src/dsh/workspace-board-migration.ts'
import { mutationKey, workspaceScope, WorkspaceV2Store } from '../src/dsh/workspace-v2-store.ts'
import type { OrderResultNotice, ResultNoticeList } from '../src/core/workspace-notices.ts'
import type { EngagementCoordinator, EngagementDecision, EngagementInput, OwnerAction } from '../src/core/workspace-engagement.ts'
import type { ExperienceEvidence } from '../src/core/workspace-experience.ts'
import { createExperienceLearning, type ExperienceLearning } from '../src/dsh/workspace-experience-learning.ts'
import type { Llm } from '../src/dsh/ports.ts'
import type { MemoryOwnerSource } from '../src/core/personal-memory.ts'

// These are the independent human labels and original messages used by the packaged DSH probe.
interface SemanticCase {
  name:string; expect:boolean; words:string; first:string; reply:string; final:string; quote?:string|null; content?:string
}
const {semantic,context,select}: {
  semantic:SemanticCase[]
  context:SemanticCase[]
  select:(sample:string,seed:number)=>[number,SemanticCase][]
} = await import(new URL('../scripts/workspace-semantic-acceptance.mjs',import.meta.url).href)

const scope = 'brain-g'
const fixtureScope = scope
const cleanup: (() => void)[] = []
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn() })

class FakeRunner implements MemberRunner {
  calls: MemberCall[] = []
  sinks = new Map<string, MemberCallSink>()
  cancelled: string[] = []
  steered: { callId: string; id: string; text: string }[] = []
  alive = new Set<string>()
  reattached: string[] = []
  steerAnswer?: 'steered' | 'pending' | 'rejected'
  run(call: MemberCall, sink: MemberCallSink) {
    this.calls.push(call)
    this.sinks.set(call.callId, sink)
    call.group.sessions.setMember(call.member.id, { kind: call.member.kind, cwd: call.group.workDir, session: 'native-' + call.member.id })
    return Promise.resolve()
  }
  continue() { return Promise.resolve() }
  cancel(callId: string) { this.cancelled.push(callId); return true }
  async reattach(call: MemberReattach, sink: MemberCallSink) {
    this.reattached.push(call.callId)
    if (!this.alive.has(call.callId)) return false
    this.sinks.set(call.callId, sink)
    return true
  }
  steer(callId: string, words: { id: string; text: string }) {
    if (!this.steerAnswer) return Promise.resolve('rejected' as const)
    this.steered.push({ callId, ...words })
    return Promise.resolve(this.steerAnswer)
  }
  dispose() {}
  last(memberId: string) {
    const call = this.calls.findLast(row => row.member.id === memberId)
    if (!call) throw new Error(`${memberId} was never called`)
    return { call, sink: this.sinks.get(call.callId)! }
  }
  count(memberId: string) { return this.calls.filter(row => row.member.id === memberId).length }
  /** The member answers its last call: uses a tool when `work`, then replies. */
  answer(memberId: string, text: string, work = true) {
    const { call, sink } = this.last(memberId)
    if (work) sink.tool(call.callId, { name: 'bash', team: false })
    sink.finished(call.callId, { text, status: 'completed', toolCalls: work ? 1 : 0 })
  }
}

const NATIVE = [
  { id: 'engineer', name: '工程师', brief: '写代码、跑命令', executor: 'codex' as const },
  { id: 'researcher', name: '研究员', brief: '查资料', executor: 'dsh' as const },
]

type PlanNative = NonNullable<Parameters<typeof workspaceV2Routes>[0]['planNative']>

function fixture(options: { device?: () => WorkforceDevice | undefined; remote?: FakeRunner; reportChecks?:Parameters<typeof workspaceV2Routes>[0]['reportChecks']; wording?:WordingReviewer; agreementReader?: AgreementReader; sqlite?: boolean; now?: () => Date; turnLimit?: number; review?: AcceptanceVerdict[] | 'fail'; judge?: CommandIntent; root?: string; inputAttachments?: Pick<ChatAttachments, 'resolve' | 'grant'> & Partial<Pick<ChatAttachments, 'deliveryImage'>>; coordinate?: EngagementCoordinator; llm?: Pick<Llm, 'stream'>; liaisonTrace?: () => string;
  planNative?: PlanNative; memory?: Parameters<typeof workspaceV2Routes>[0]['memory'] } = {}) {
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'chief-group-routes-'))
  const scope = options.sqlite ? workspaceScope(root) : fixtureScope
  if (!options.root) cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const dsh = new FakeRunner(), codex = new FakeRunner()
  const reminders: { key: string; text: string; localOnly?: boolean }[] = []
  const pending: V2PendingApproval[] = []
  const answered: { id: string; allow: boolean; where: unknown }[] = []
  const approvals: WorkspaceApprovals = {
    pending: filter => pending.filter(row => (!filter?.workspaceId || row.workspaceId === filter.workspaceId) && (!filter?.sessionId || row.sessionId === filter.sessionId)
      && (filter?.orderId === undefined || row.workOrderId === filter.orderId)),
    answer: (id, allow, where) => { answered.push({ id, allow, where }); const row = approvals.pending(where).find(item => item.id === id); return !!row },
  }
  const verdicts = Array.isArray(options.review) ? [...options.review] : []
  const review = vi.fn(async () => {
    if (options.review === 'fail') throw new Error('没有可用的验收模型')
    const next = verdicts.shift()
    if (!next) throw new Error('no verdict scripted')
    return next
  })
  const source: V2DialogueSource = { read: vi.fn(async () => ({ messages: [] })), send: vi.fn(async () => {}), attachment: vi.fn(async () => undefined) }
  let store!: WorkspaceV2Store, staff!: WorkspaceStaffStore, host!: WorkspaceGroupHost
  let route!: ReturnType<typeof workspaceV2Routes>
  let learning: ExperienceLearning | undefined
  const mount = () => {
    store = new WorkspaceV2Store(root, scope, options.turnLimit ?? 10, { rosterGroups: true })
    staff = new WorkspaceStaffStore(root, scope, () => NATIVE, id => store.workspace(id), undefined, undefined, options.device)
    host = new WorkspaceGroupHost({ root, scope, store, approvals,
      ...options.inputAttachments?.deliveryImage && {inputAttachments:{deliveryImage:options.inputAttachments.deliveryImage}},
      roster: workspaceId => groupRoster({ workspaceId, staff: staff.view(workspaceId).members, native: NATIVE, defaults: { liaisonPinned: false },
        context: id => staff.context(workspaceId, id), liaisonName: '接口人' }),
      runners: { dsh, codex, ...options.remote && {remote:options.remote} }, experience: staff })
    learning = options.llm && createExperienceLearning({root, scope, staff, writable: id => store.writable(id),
      llm: () => options.llm, model: () => ({provider: 'fixture', model: 'fixture'}),
      verifyOriginal: (evidence, audience) => route.verifyLearningOriginal(evidence, audience)})
    route = workspaceV2Routes({ staff, store, source, approvals, planNative:options.planNative, reportChecks:options.reportChecks, groups: host, learning, wording:options.wording, agreementReader:options.agreementReader, now: options.now, inputAttachments: options.inputAttachments, coordinate: options.coordinate, liaisonTrace:options.liaisonTrace, memory: options.memory, ...options.review && { review }, ...options.judge && { judge: async () => options.judge! },
      remind: (key, text, _order, extra) => reminders.push({ key, text, ...extra?.localOnly && { localOnly: true } }) })
    route.recover()
  }
  mount()
  const dispose = () => { route.dispose(); host.dispose(); learning?.dispose(); if (options.sqlite) store.dispose() }
  cleanup.push(dispose)
  const restart = () => { dispose(); mount() }
  async function call<T = { error: string }>(path: string, body?: Record<string, unknown>, outsideWorkspace = false) {
    const url = new URL('/chief/api/v2' + (outsideWorkspace ? '' : '/workspaces') + path, 'http://local')
    url.searchParams.set('scope', scope)
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method: body ? 'POST' : 'GET', url: url.pathname + url.search, headers: { 'x-chief-request': '1' },
    }) as unknown as IncomingMessage
    let status = 0, data: T, headers: Record<string, string> = {}
    const res = { writeHead(code: number, sent: Record<string, string>) { status = code; headers = sent },
      end(value: string | Buffer) { data = (Buffer.isBuffer(value) ? value : JSON.parse(value)) as T } } as unknown as ServerResponse
    await serveApi(req, res, 'dsh', [route], true)
    return { status, data: data!, headers }
  }
  let serial = 0
  const id = () => 'req-' + ++serial
  const workspace = async () => {
    const r = await call<{ workspace: V2Workspace }>('', { requestId: id(), name: '方舟评测', goal: '评测方舟模型服务' })
    const ws = r.data.workspace
    if (options.sqlite) {
      dispose()
      const {digest} = workspaceStorage(root)
      expect(workspaceStorage(root,'apply',digest)).toMatchObject({digest,format:'sqlite'})
      mount()
    }
    staff.apply(ws.id, { action: 'join', staffId: 'engineer', duty: '效果评测', requestId: id() })
    staff.apply(ws.id, { action: 'join', staffId: 'researcher', duty: '调研', requestId: id() })
    return ws
  }
  const group = async (ws: V2Workspace) => (await call<{ session: V2Session }>('/' + ws.id + '/sessions', { requestId: id(), title: '端点排查', kind: 'coding', executor: 'codex' })).data.session
  const say = (session: V2Session, text: string, extra: Record<string, unknown> = {}) =>
    call<{ messageId: string; deliveries: { memberId: string; outcome: string }[]; command?: { outcome: string } }>('/' + session.workspaceId + '/sessions/' + session.id + '/messages', { requestId: id(), text, ...extra })
  const view = (session: V2Session) => call<{ messages: GroupMessage[]; group: { members: GroupMemberState[]; paused?: GroupPauseState; approvals: V2PendingApproval[] }; working?: true; portraits: Record<string, unknown> }>('/' + session.workspaceId + '/sessions/' + session.id)
  const order = (ws: V2Workspace, orderId: string) => store.delegation(ws.id, orderId)
  return { root, call, id, workspace, group, say, view, order, dsh, codex, reminders, pending, answered, review, source, restart,
    store: () => store, staff: () => staff, host: () => host, route: () => route }
}

describe('工作节点专属幕僚', () => {
  const location = {deviceId:'laptop', directory:'D:\\Orders\\backend'}
  it('仅保存已确认节点的专属幕僚设置，重启和撤销后仍在名册，保留异平台路径，可显式切回本机', async () => {
    let device: WorkforceDevice | undefined = {deviceId:'laptop',name:'开发电脑',online:false}
    const f = fixture({device:() => device})
    const ws = await f.workspace()
    const edit = (body:Record<string,unknown>) => f.call<StaffView>('/'+ws.id+'/staff',{requestId:f.id(),action:'edit',...body})
    const create = {action:'create',name:'后端',brief:'检查服务',location}
    expect((await edit({...create,executor:'remote'})).status).toBe(400)
    expect((await edit({...create,location:{...location,directory:' '}})).status).toBe(400)
    expect((await edit({...create,location:{...location,deviceId:'other'}})).status).toBe(409)
    expect((await edit({staffId:'researcher',staffScope:'global',location})).status).toBe(400)
    expect((await f.call('/staff',{...create,requestId:f.id()},true)).status).toBe(400)
    const created = await edit(create)
    expect(created.data.device).toEqual(device)
    const member = created.data.members.find(m => m.name === '后端')!
    expect(member).toMatchObject({location,online:false,deviceName:'开发电脑'})
    const staffId = member.id
    const spaces = new Map([[ws.id,'工作区甲']])
    expect(f.staff().deviceAssignments(spaces).get('laptop')).toEqual([{workspace:'工作区甲', member:'后端'}])
    expect(f.staff().deviceAssignments(spaces).get('other')).toBeUndefined()
    expect(f.staff().deviceAssignments(new Map()).get('laptop')).toBeUndefined()
    f.restart()
    const roster = () => f.host().roster(ws.id).find(m => m.id === staffId)
    expect(roster()).toMatchObject({kind:'dsh',location,online:false})
    const group = await f.group(ws)
    const online = async () => (await f.view(group)).data.group.members.find(row => row.id === staffId)?.online
    expect(await online()).toBe(false)
    device.online = true
    expect(await online()).toBe(true)
    const expectedRun = {executor:'dsh',model:'',reasoningEffort:'',location}
    expect((await edit({staffId,executor:'claude-code'})).status).toBe(400)
    expect((await edit({staffId,expectedRun,location:{...location,directory:'/new'}})).status).toBe(200)
    expect((await edit({staffId,expectedRun,location:null})).status).toBe(409)
    device = undefined
    expect(roster()).toMatchObject({location:{directory:'/new'},online:false})
    expect((await edit({staffId,executor:'codex',location:null})).status).toBe(200)
    expect(roster()?.location).toBeUndefined()
    expect(roster()?.kind).toBe('codex')
    expect(f.staff().deviceAssignments(spaces).get('laptop')).toBeUndefined()
  })

  it('显式工单只派给支持工单的在线节点，审批卡留在原工单，普通消息仍不自动归单', async () => {
    const remote = new FakeRunner()
    const device: WorkforceDevice = {deviceId:'laptop',name:'开发电脑',orders:true,online:false}
    const f = fixture({remote,device:() => device})
    const ws = await f.workspace()
    const created = await f.call<StaffView>('/'+ws.id+'/staff',{requestId:f.id(),action:'create',name:'后端',brief:'查订单',location})
    const member = created.data.members.find(m => m.name === '后端')!
    const staffId = member.id
    const order = () => f.call<{order:V2Delegation}>('/'+ws.id+'/orders',
      {requestId:f.id(),title:'检查订单',promise:'交付排查报告',staffId,permission:'ask'})
    expect((await order()).status).toBe(409)
    expect(f.store().view(ws.id).orders).toHaveLength(0)
    device.online = true
    const result = await order()
    expect(result.status).toBe(200)
    const job = result.data.order
    expect(job).toMatchObject({staffId,permission:'ask'})
    const session = f.store().session(ws.id,job.sessionId)
    await vi.waitFor(() => expect(remote.count(staffId)).toBe(1))
    const run = remote.last(staffId).call
    expect(run).toMatchObject({workOrderId:job.id,member:{id:staffId,location,online:true,orders:true}})
    expect(f.dsh.count(staffId)).toBe(0)
    expect(orderPlanContext(job,session,f.store().view(ws.id),f.host()).members.find(m => m.id === staffId)).toMatchObject({available:true})
    const state = (await f.view(session)).data.group
    expect(state.members.find(m => m.id === staffId)).toMatchObject({location,orders:true,online:true})
    const pending: V2PendingApproval = {id:'a-node',workspaceId:ws.id,sessionId:session.id,workOrderId:job.id,turnId:run.callId,tool:'dsh',
      memberId:staffId,deviceId:device.deviceId,deviceName:device.name,command:'npm test',cwd:location.directory,reason:'测试',
      requestedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60_000).toISOString()}
    f.pending.push(pending,{...pending,id:'a-stale',traceId:'old-trace'},{...pending,id:'a-discussion',workOrderId:null})
    expect((await f.view(session)).data.group.approvals).toEqual([pending])
    const path = '/'+ws.id+'/sessions/'+session.id+'/approvals/'
    expect((await f.call(path+'a-stale',{requestId:f.id(),allow:true})).status).toBe(409)
    expect((await f.call(path+'a-discussion',{requestId:f.id(),allow:true})).status).toBe(409)
    expect((await f.call(path+'a-node',{requestId:f.id(),allow:true})).status).toBe(200)
    expect(f.answered.map(a => a.id)).toEqual(['a-node'])
    expect((await f.say(session,'@研究员 查一下公开资料')).status).toBe(200)
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    expect(f.dsh.last('researcher').call.workOrderId).toBeUndefined()
  })

  it('接口人点名新节点时保留原话与授权档位，能力降级立即停止新派单', async () => {
    const remote = new FakeRunner()
    const device: WorkforceDevice = {deviceId:'laptop',name:'开发电脑',orders:true,online:true}
    const f = fixture({remote,device:() => device})
    const ws = await f.workspace(), session = await f.group(ws)
    const staffId = f.staff().apply(ws.id,{requestId:f.id(),action:'create',name:'后端',brief:'查订单',location}).members.find(m => m.name === '后端')!.id
    const task = {title:'核对',promise:'排查报告'}
    const original = '检查订单列表，只读，不要修改。'
    const {delegation} = f.route().assign('handoff',original,undefined,ws.id,session.id,task,staffId,'ask')
    await vi.waitFor(() => expect(remote.count(staffId)).toBe(1))
    expect(remote.last(staffId).call.workOrderId).toBe(delegation.id)
    expect(remote.last(staffId).call.prompt).toContain(original)
    expect(f.order(ws,delegation.id).permission).toBe('read-only')
    device.orders = false
    expect(() => f.route().assign('rejected',original,undefined,ws.id,session.id,task,staffId)).toThrow('无工单')
    expect(f.store().view(ws.id).orders).toHaveLength(1)
  })

  it('节点幕僚负责的群聊工单可出周报，节点离线时也不误报只支持群聊工单', async () => {
    const remote = new FakeRunner()
    const device: WorkforceDevice = {deviceId:'laptop',name:'开发电脑',orders:true,online:true}
    const f = fixture({remote,device:() => device})
    const ws = await f.workspace(), session = await f.group(ws)
    const staffId = f.staff().apply(ws.id,{requestId:f.id(),action:'create',name:'后端',brief:'查订单',location}).members.find(m => m.name === '后端')!.id
    const assign = (key:string,title:string) => f.route().assign(key,title,undefined,ws.id,session.id,{title,promise:'排查报告'},staffId,'ask').delegation
    const first = assign('weekly-a','核对订单列表'), second = assign('weekly-b','核对退款列表')
    await vi.waitFor(() => expect(remote.count(staffId)).toBeGreaterThan(0))
    const draft = (orderId:string) => f.call<{reports:{id:string}[]}>('/'+ws.id+'/delegations/'+orderId+'/followup',{requestId:f.id(),action:'draft'})
    const online = await draft(first.id)
    expect(online.status).toBe(200)
    expect(online.data.reports).toHaveLength(1)
    // 离线只挡新派单；周报按令牌核对可见来源，不检查接单能力。
    device.online = false
    expect(() => assign('weekly-c','再查一次')).toThrow('离线')
    const offline = await draft(second.id)
    expect(offline.status).toBe(200)
    expect(offline.data.reports).toHaveLength(1)
  })

  it('群里唯一一张工单不会自动接走普通对话，工单与计划均排除旧版节点幕僚', async () => {
    const remote = new FakeRunner()
    const f = fixture({remote, judge:'complete', device:() => ({deviceId:'laptop', name:'开发电脑', online:true})})
    const ws = await f.workspace(), session = await f.group(ws)
    const added = await f.call<StaffView>('/'+ws.id+'/staff',{requestId:f.id(),action:'create',name:'后端',brief:'查订单',location})
    const staffId = added.data.members.find(m => m.name === '后端')!.id
    const task = {title:'核对',promise:'价格表'}
    expect(() => f.route().assign('refused','核对',undefined,ws.id,session.id,task,staffId)).toThrow('无工单')
    const {delegation} = f.route().assign('accepted','核对',undefined,ws.id,session.id,task,'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    expect(orderPlanContext(delegation,session,f.store().view(ws.id),f.host()).members.filter(m => m.available).map(m => m.id)).not.toContain(staffId)
    const current = f.store().session(ws.id,session.id)
    expect(f.store().target(current,undefined)).toBe(delegation.id)
    expect(f.store().target(current,delegation.id,true)).toBe(delegation.id)
    const state = (await f.view(session)).data.group
    expect(state).toMatchObject({hasRemote:true})
    expect(state.members.find(m => m.id === staffId)).toMatchObject({location,online:true,deviceName:'开发电脑'})
    // 完成词不得使接口人的收单判断把普通对话重新挂到工单上。
    const question = await f.say(session,'@后端 订单列表怎么显示已完成了？')
    expect(question.status).toBe(200)
    expect(question.data.command).toBeUndefined()
    await vi.waitFor(() => expect(remote.count(staffId)).toBe(1))
    expect(remote.last(staffId).call.workOrderId).toBeUndefined()
    expect(f.dsh.count(staffId)).toBe(0)
  })

  it('工单协调输入保留旧版节点成员并写明原因，协调器选中它也不派发', async () => {
    const remote = new FakeRunner()
    const inputs: EngagementInput[] = []
    let staffId = ''
    const coordinate = vi.fn<EngagementCoordinator>(async input => {
      inputs.push(input)
      return input.turn === 'member' && input.order ? {kind:'continue', text:'请后端看一下订单列表', memberIds:[staffId]} : {kind:'none'}
    })
    const f = fixture({remote, coordinate, device:() => ({deviceId:'laptop', name:'开发电脑', online:true})})
    const ws = await f.workspace(), session = await f.group(ws)
    staffId = f.staff().apply(ws.id,{requestId:f.id(),action:'create',name:'后端',brief:'查订单',location}).members.find(m => m.name === '后端')!.id
    f.route().assign('order','核对',undefined,ws.id,session.id,{title:'核对',promise:'价格表'},'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', '价格表已核对，见下表。', false)
    await vi.waitFor(() => expect(inputs.some(input => input.turn === 'member' && input.order)).toBe(true))
    const input = inputs.find(row => row.turn === 'member' && row.order)!
    expect(input.members.find(m => m.id === staffId)).toMatchObject({name:'后端', online:true, deviceName:'开发电脑', unavailable:`这次接不了，不要选：${WORKFORCE_BLOCK_REASON.orders}`})
    expect(input.members.find(m => m.id === 'researcher')).not.toHaveProperty('unavailable')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(remote.count(staffId)).toBe(0)
  })

  it('换了项目目录后交付的同名文件不是上版文件的新版本，修订继承照旧保留上版', async () => {
    const remote = new FakeRunner()
    const device: WorkforceDevice = {deviceId:'laptop',name:'开发电脑',orders:true,files:true,online:true}
    const f = fixture({remote,device:() => device,coordinate:async ({turn,order,source}) => turn === 'member' && order
      ? {kind:'deliver',final:true,text:source.text} : {kind:'none'}})
    const ws = await f.workspace()
    const first = {...location,directory:'/srv/first'}
    const staffId = f.staff().apply(ws.id,{requestId:f.id(),action:'create',name:'后端',brief:'出报告',location:first}).members.find(m => m.name === '后端')!.id
    const {session,delegation:{id}} = f.route().assign('original','请提交一份报告。',undefined,ws.id,undefined,{title:'报告',promise:'一份报告'},staffId)
    const deliver = (count:number, content:string) => vi.waitFor(() => expect(remote.count(staffId)).toBe(count)).then(() => {
      const {call,sink} = remote.last(staffId)
      const data = Buffer.from(content)
      sink.finished(call.callId,{text:'[报告](report.md)',status:'completed',toolCalls:1,
        remoteFiles:[{name:'报告',path:'report.md',data:data.toString('base64'),sha256:createHash('sha256').update(data).digest('hex')}]})
    })
    const finals = async () => (await f.call<ResultNoticeList>('/notices',undefined,true)).data.items.filter(row => row.orderId === id && row.kind === 'report')
    await deliver(1,'第一个目录的报告')
    await vi.waitFor(async () => expect(await finals()).toHaveLength(1))
    const lines = () => f.host().lines(session)
    expect(lines().findLast(line => line.attachments?.length)?.attachments).toEqual([expect.objectContaining({path:'report.md',origin:expect.stringMatching(/^[a-f0-9]{64}$/)})])
    expect(JSON.stringify(lines())).not.toContain('/srv/first')
    expect(f.staff().apply(ws.id,{requestId:f.id(),action:'edit',staffId,expectedRun:{executor:'dsh',model:'',reasoningEffort:'',location:first},
      location:{...location,directory:'/srv/second'}}).members.find(m => m.id === staffId)?.location?.directory).toBe('/srv/second')
    expect((await f.say(session,'@后端 请重新修订，其余文件保留不变，再交一份新的报告。',{workOrderId:id})).status).toBe(200)
    await deliver(2,'第二个目录的报告')
    // The earlier file is carried over beside the new one instead of being replaced by it, so the names collide.
    await vi.waitFor(() => expect(remote.count(staffId)).toBe(3))
    expect(remote.last(staffId).call.prompt).toContain('同名文件')
    expect(await finals()).toHaveLength(1)
  })
})

describe('群成员的成长记录', () => {
  const model = (lesson: string, texts: string[], groupLesson?: string) => ({async *stream(request) {
    const input = JSON.parse(request.messages[0]!.content[0]!.text) as {summary?: string; evidence?: ExperienceEvidence[]; entries?: unknown[]}
    const proof = input.evidence?.[0]
    const text = proof?.kind === 'group' ? lesson : proof?.kind === 'delivery' ? groupLesson : undefined
    const answer = input.entries ? {changes: []} : input.evidence ? {changes: text && proof
      ? [{action: 'learn', text, basis: [proof.id], verdict: 'accept', reason: '成员成果写明了这样做'}] : []} : {action: 'none'}
    if (input.summary) texts.push(input.summary)
    yield {type: 'text-delta', text: JSON.stringify(answer)}
  }} satisfies Pick<Llm, 'stream'>)

  it.each([false, true])('从宿主持久化的成员成果生成本区个人经验（协调器 %s）', async coordinate => {
    const lesson = '排查端点超时时先用只读命令核对区域配置，再检查重试日志。'
    const texts: string[] = []
    const f = fixture({
      coordinate: coordinate ? async () => ({kind: 'none'}) : undefined,
      llm: model(lesson, texts),
    })
    const ws = await f.workspace(), other = await f.workspace(), session = await f.group(ws)
    await f.say(session, '@工程师 排查端点超时')
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    const {call, sink} = f.codex.last('engineer')
    sink.stepped(call.callId, '正在查看日志。')
    expect(texts).toEqual([])
    const result = '核实超时端点用了另一个区域。根据只读配置输出与重试日志定位了错误。'
    f.codex.answer('engineer', result)
    const source = (await f.view(session)).data.messages.find(message => message.text === result)!
    const local = () => f.call<StaffView>('/' + ws.id + '/staff')
    const memory = expect.objectContaining({audience: 'staff', staffId: 'engineer', discoveredBy: 'engineer',
      workspaceId: ws.id, status: 'active', text: lesson, evidence: [expect.objectContaining({kind: 'group',
        workspaceId: ws.id, sessionId: session.id, messageId: source.id, quote: result})]})
    await vi.waitFor(async () => expect((await local()).data.memories).toEqual([memory]))
    expect((await local()).data.sharedExperiences).toBeUndefined()
    expect((await f.call<StaffView>('/staff', undefined, true)).data.memories).toEqual([memory])
    expect((await f.call<StaffView>('/' + other.id + '/staff')).data.memories).toEqual([])

    await f.say(session, '@研究员 看一下结论')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', '收到，谢谢。', false)
    await f.say(session, '@研究员 再核对一次')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    const retry = f.dsh.last('researcher')
    retry.sink.stepped(retry.call.callId, '还在核对配置。')
    retry.sink.finished(retry.call.callId, {status: 'failed', text: '', toolCalls: 0, detail: '没有取到日志'})
    f.restart()
    const organized = await f.call<StaffView>('/' + ws.id + '/staff', {action: 'organize', requestId: f.id()})
    expect(organized.status).toBe(200)
    expect(organized.data.memories).toEqual([memory])
    expect(texts).toEqual([result])
    // A candidate stored by an earlier build: not listed, and an older client's adoption ends with 410 and no change.
    f.staff().apply(ws.id, {action: 'learn', staffId: 'engineer', text: '旧版留下的待采纳做法', proposed: true, requestId: f.id()})
    const legacy = f.staff().experienceMemories(ws.id).find(entry => entry.status === 'proposed')!
    expect((await local()).data.memories).toEqual([memory])
    for (const action of ['accept', 'keep']) {
      const refused = await f.call('/' + ws.id + '/staff', {action, staffId: 'engineer', memoryId: legacy.id, version: 1, requestId: f.id()})
      expect(refused).toMatchObject({status: 410, data: {error: '待采纳经验已停用。要记住什么，直接告诉接口人。'}})
    }
    expect((await f.call('/' + ws.id + '/staff?memory=' + legacy.id + '&version=1')).status).toBe(404)
    expect(f.staff().experienceMemories(ws.id).find(entry => entry.id === legacy.id)).toEqual(legacy)
  })

  it('正式阶段回报可作为经验依据，普通过程发言和空结束没有新条目', async () => {
    const texts: string[] = []
    const lesson = '核对现行端点价格时将活动折扣和标准单价分列。'
    const groupLesson = '价格表的标准单价与活动折扣各附原始价目表。'
    const f = fixture({llm: model(lesson, texts, groupLesson)})
    const ws = await f.workspace()
    const job = f.route().assign('owner-growth', '让研究员核实端点价格', undefined, ws.id, undefined,
      {title: '端点价格', promise: '可核对的端点价格表'}, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    const {call, sink} = f.dsh.last('researcher')
    const report = '阶段回报\n已核对标准单价和活动折扣。两类价格分别采自不同的价目表。'
    sink.stepped(call.callId, report)
    const read = (await f.view(job.session)).data
    const source = read.messages.find(message => message.text === report)!
    const local = () => f.call<StaffView>('/' + ws.id + '/staff')
    const memory = expect.objectContaining({audience: 'staff', staffId: 'researcher', status: 'active', text: lesson,
      orderId: job.delegation.id, evidence: [expect.objectContaining({messageId: source.id, orderId: job.delegation.id, quote: report})]})
    await vi.waitFor(async () => expect((await local()).data.memories).toEqual([memory]))
    f.dsh.answer('researcher', '[PASS]', false)
    f.restart()
    const organized = await f.call<StaffView>('/' + ws.id + '/staff', {action: 'organize', requestId: f.id()})
    expect(organized.data.memories).toEqual([memory])
    expect(organized.data.sharedExperiences).toEqual([expect.objectContaining({audience: 'shared', text: groupLesson,
      workspaceId: ws.id, status: 'active', evidence: [expect.objectContaining({kind: 'delivery', messageId: source.id})]})])
    expect(texts.filter(text => text === report)).toHaveLength(1)
  })
})

describe('工作交接', () => {
  const waitFor = (check: () => void | Promise<void>) => vi.waitFor(check, {timeout: 3000, interval: 15})
  const samplingQuestion = '请确认采样的时间范围和区县。'
  const samplingReport = '阶段回报\n已核对来源目录。继续计算前需要主人确认采样的时间范围和区县。'
  const globalPending = async (f: ReturnType<typeof fixture>) =>
    (await f.call<{items: OwnerAction[]}>('/owner-actions', undefined, true)).data.items

  it.each(['接口人从私聊转交', '主人直接点名', '幕僚接力'])('%s时，幕僚的两个缺项合在一条待回应里', async entry => {
    const coordinate = vi.fn<EngagementCoordinator>(async ({source}) =>
      source.text === samplingReport ? {kind: 'ask', text: samplingQuestion} : {kind: 'none'})
    const f = fixture({coordinate})
    const ws = await f.workspace()
    const original = {requestId: 'check-sampling', messageId: 'private-check-sampling', text: '请研究员核对采样目录。'}
    const session = entry === '接口人从私聊转交'
      ? (await f.route().liaisonDialogue({mode: 'start', workspaceId: ws.id, staffId: 'researcher', title: '采样目录',
        original, source: original, conversationId: 'private-liaison', question: original.text})).session
      : await f.group(ws)
    if (entry === '主人直接点名') await f.say(session, '@研究员 请核对采样目录')
    if (entry === '幕僚接力') {
      await f.say(session, '@工程师 请协调核对采样目录')
      await waitFor(() => expect(f.codex.count('engineer')).toBe(1))
      f.codex.answer('engineer', '@研究员 请核对采样目录。', false)
    }
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    expect(f.dsh.last('researcher').call.workOrderId).toBeUndefined()
    f.dsh.answer('researcher', samplingReport, false)
    await waitFor(async () => expect(await globalPending(f)).toHaveLength(1))

    const [action] = await globalPending(f)
    expect(action).toMatchObject({sessionId: session.id, workspaceId: ws.id, question: samplingQuestion})
    expect(action!.orderId).toBeUndefined()
    expect((await f.view(session)).data.messages.filter(row => row.kind === 'message' && row.author === '研究员'))
      .toEqual([expect.objectContaining({id: action!.messageId, text: samplingReport})])
    expect(coordinate.mock.calls.filter(([input]) => input.source.text === samplingReport)).toHaveLength(1)
    expect(f.store().view(ws.id).orders).toEqual([])

    f.restart()
    expect(await globalPending(f)).toEqual([action])
    const reply = {requestId: 'confirm-sampling', text: '上周五 8 到 9 点，在云州区。'}
    const path = '/owner-actions/' + action!.id + '/reply'
    expect((await f.call(path, reply, true)).status).toBe(200)
    await waitFor(async () => expect(await globalPending(f)).toEqual([]))
    expect((await f.call(path, reply, true)).status).toBe(200)
    expect((await f.view(session)).data.messages.filter(row => row.text === reply.text)).toHaveLength(1)
  })

  it.each([true, false])('同文进度和终稿里的同事只接力一次（还需主人答复 %s）', async needsOwner => {
    const teammateRequest = '@工程师 请核实计算方法。'
    const report = needsOwner ? teammateRequest + '\n' + samplingReport : teammateRequest
    const coordinate = vi.fn<EngagementCoordinator>(async () => needsOwner ? {kind: 'ask', text: samplingQuestion} :
      {kind: 'continue', text: '再派同事一次', memberIds: ['engineer']})
    const f = fixture({coordinate})
    const ws = await f.workspace(), session = await f.group(ws)
    await f.say(session, '@研究员 请核对采样目录')
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    const {call, sink} = f.dsh.last('researcher')
    sink.stepped(call.callId, report)
    await waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    expect(coordinate).not.toHaveBeenCalled()
    expect(await globalPending(f)).toEqual([])
    f.dsh.answer('researcher', report, false)
    await waitFor(() => expect(coordinate).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(f.store().pendingEngagement()).toEqual([]))

    const ledger = f.host().loaded(session.id)!.ledger.all()
    const source = ledger.find(row => row.kind === 'message' && row.memberCallId === call.callId)!
    expect(source).toMatchObject({ownerQuestionCheck: true, memberCompleted: true, text: report})
    expect(coordinate.mock.calls[0]![0]).toMatchObject({ownerQuestionCheck: true, source: {seq: source.seq}})
    expect(await globalPending(f)).toEqual(needsOwner ?
      [expect.objectContaining({messageId: 'g-' + source.seq, question: samplingQuestion})] : [])
    expect(f.codex.count('engineer')).toBe(1)
    expect((await f.view(session)).data.group.members.find(row => row.id === 'engineer')?.queued).toBe(0)
  })

  it('主人在判断期间答了问题时复核最新原话，已解决的问题不登记', async () => {
    const ownerAnswer = '上周五 8 到 9 点，在云州区。'
    const stale = Promise.withResolvers<EngagementDecision>()
    const coordinate = vi.fn<EngagementCoordinator>(async input => {
      if (!input.ownerQuestionCheck) return {kind: 'none'}
      return input.messages.some(row => row.speakerId === 'owner' && row.text === ownerAnswer) ? {kind: 'none'} : stale.promise
    })
    const f = fixture({coordinate})
    const ws = await f.workspace(), session = await f.group(ws)
    await f.say(session, '@研究员 核对来源目录')
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', samplingReport, false)
    await waitFor(() => expect(coordinate).toHaveBeenCalledTimes(1))
    expect((await f.say(session, ownerAnswer)).status).toBe(200)
    expect(await globalPending(f)).toEqual([])
    stale.resolve({kind: 'ask', text: samplingQuestion})
    await waitFor(() => expect(coordinate).toHaveBeenCalledTimes(2))
    expect(coordinate.mock.calls[1]![0].messages).toContainEqual(expect.objectContaining({speakerId: 'owner', text: ownerAnswer}))
    await waitFor(() => expect(f.store().pendingEngagement()).toEqual([]))
    expect(await globalPending(f)).toEqual([])
  })

  it('重启补判已入账但未入队的新回报，跳过旧回报和未完成的提问', async () => {
    const coordinate = vi.fn<EngagementCoordinator>(async ({source}) => ({kind: 'ask', text: source.text}))
    const f = fixture({coordinate})
    const ws = await f.workspace(), session = await f.group(ws)
    const engine = await f.host().engine(session)
    const old = engine.ledger.say({kind: 'message', speakerId: 'researcher', author: '研究员',
      text: '旧报告需要补充采样时间。', memberCallId: 'pre-upgrade', memberCompleted: true})
    const statuses = ['cancelled', 'failed', 'completed'] as const
    for (const [index, status] of statuses.entries()) {
      await f.say(session, '@研究员 核对来源目录')
      await waitFor(() => expect(f.dsh.count('researcher')).toBe(index + 1))
      const {call, sink} = f.dsh.last('researcher')
      sink.stepped(call.callId, samplingReport)
      sink.finished(call.callId, {status, text: '', toolCalls: 0})
    }
    expect(coordinate).not.toHaveBeenCalled()
    expect(engine.ledger.all().some(row => row.ownerQuestionCheck)).toBe(false)
    await f.say(session, '@研究员 核对下一批目录')
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(statuses.length + 1))
    vi.spyOn(f.store(), 'queueEngagement').mockImplementationOnce(() => { throw new Error('账本追加后一时无法写入队列') })
    f.dsh.answer('researcher', samplingReport, false)
    const source = engine.ledger.all().find(row => row.ownerQuestionCheck)!
    expect(source.seq).toBeGreaterThan(old.seq)
    expect(f.store().pendingEngagement()).toEqual([])
    f.restart()
    await waitFor(async () => expect(await globalPending(f)).toEqual([expect.objectContaining({messageId: 'g-' + source.seq})]))
    expect(coordinate).toHaveBeenCalledTimes(1)
    f.restart()
    expect(await globalPending(f)).toEqual([expect.objectContaining({messageId: 'g-' + source.seq})])
    expect(coordinate).toHaveBeenCalledTimes(1)
  })

  it('接口人读不到的普通群回报不进入提问判断', async () => {
    const coordinate = vi.fn<EngagementCoordinator>(async () => ({kind: 'ask', text: samplingQuestion}))
    const f = fixture({coordinate})
    const ws = await f.workspace(), other = await f.workspace(), session = await f.group(ws)
    f.staff().apply(other.id, {action: 'learn', staffId: 'engineer', text: '采样先核对时间范围和所属区县', requestId: f.id()})
    const [experience] = f.staff().experienceMemories(other.id).filter(row => row.staffId === 'engineer')
    f.staff().apply(other.id, {action: 'share', staffId: 'engineer', memoryId: experience!.id, sourceVersion: experience!.version,
      targetWorkspaceId: ws.id, targetAudience: 'staff', targetStaffId: 'engineer', text: experience!.text, requestId: f.id()})
    await f.say(session, '@工程师 核对采样时间范围和所属区县')
    await waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    expect(f.codex.last('engineer').call.experience?.entries.some(row => row.shareId)).toBe(true)
    f.codex.answer('engineer', samplingReport, false)
    const report = f.host().loaded(session.id)!.ledger.all().find(row => row.ownerQuestionCheck)!
    expect(report.text).toBe(samplingReport)
    await waitFor(() => expect(f.store().pendingEngagement()).toEqual([]))
    expect(coordinate).not.toHaveBeenCalled()
    expect(await globalPending(f)).toEqual([])
    const denied = await f.say(session,'请解释这句',{replySource:{kind:'workspace',id:'g-' + report.seq,
      trace:report.traceId ?? 'initial',sessionId:session.id}})
    expect(denied).toMatchObject({status:410,data:{error:expect.stringContaining('当前收件人无法查看')}})
    expect(f.dsh.count('liaison')).toBe(0)
  })

  it('同群的工单问题和普通群问题各自登记，同范围的已有问题复用原事项', async () => {
    const repeatReport = '复核后的第二次阶段汇报：同样需要确认采样时间和区县。'
    const coordinate = vi.fn<EngagementCoordinator>(async ({source, pending}) => {
      if (source.text === samplingReport) return {kind: 'ask', text: samplingQuestion}
      if (source.text === repeatReport) return {kind: 'ask', text: '时间和区县该用哪个？',
        sourceSeq: Number(pending[0]?.messageId.slice(2))}
      return {kind: 'none'}
    })
    const f = fixture({coordinate})
    const ws = await f.workspace(), session = await f.group(ws)
    const {delegation} = f.route().assign('check-candidate-sampling', '核对归档的采样记录', undefined, ws.id, session.id,
      {title: '归档检查', promise: '核实采样记录'}, 'engineer')
    await waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    f.codex.answer('engineer', samplingReport, false)
    await waitFor(async () => expect(await globalPending(f)).toMatchObject([{orderId: delegation.id, question: samplingQuestion}]))
    expect(coordinate.mock.calls[0]![0].ownerQuestionCheck).toBeUndefined()

    for (const [index, report] of [samplingReport, repeatReport].entries()) {
      const original = {requestId: 'ordinary-sampling-' + index, messageId: 'private-ordinary-' + index, text: '请研究员另核对一批记录。'}
      await f.route().liaisonDialogue({mode: 'send', workspaceId: ws.id, sessionId: session.id, staffId: 'researcher',
        original, source: original, conversationId: 'private-liaison', question: original.text})
      await waitFor(() => expect(f.dsh.count('researcher')).toBe(index + 1))
      f.dsh.answer('researcher', report, false)
      await waitFor(() => expect(coordinate).toHaveBeenCalledTimes(index + 2))
      await waitFor(() => expect(f.store().pendingEngagement()).toEqual([]))
    }
    const [scoped, ordinary] = await globalPending(f)
    expect(await globalPending(f)).toHaveLength(2)
    expect(scoped!.orderId).toBe(delegation.id)
    expect(ordinary!.orderId).toBeUndefined()
    expect(ordinary!.question).toBe(samplingQuestion)
    expect(coordinate.mock.calls[1]![0]).toMatchObject({ownerQuestionCheck: true, pending: []})
    expect(coordinate.mock.calls[2]![0]).toMatchObject({ownerQuestionCheck: true, pending: [ordinary]})
    const reply = {requestId: 'confirm-ordinary-sampling', text: '这批采用上周五 8 到 9 点，在云州区。'}
    expect((await f.call('/owner-actions/' + ordinary!.id + '/reply', reply, true)).status).toBe(200)
    await waitFor(async () => expect(await globalPending(f)).toEqual([scoped]))
  })

  it('同一群的两批采样即使缺项文案相同，也各有一条待回应', async () => {
    const f = fixture({coordinate: async () => ({kind: 'ask', text: samplingQuestion})})
    const ws = await f.workspace(), session = await f.group(ws)
    const reports = ['甲批采样', '乙批采样'].map(batch => batch + '。' + samplingReport)
    for (const [index, report] of reports.entries()) {
      const original = {requestId: 'sampling-batch-' + index, messageId: 'private-sampling-batch-' + index, text: '请研究员核对第 ' + (index + 1) + ' 批采样。'}
      await f.route().liaisonDialogue({mode: 'send', workspaceId: ws.id, sessionId: session.id, staffId: 'researcher',
        original, source: original, conversationId: 'private-liaison', question: original.text})
      await waitFor(() => expect(f.dsh.count('researcher')).toBe(index + 1))
      f.dsh.answer('researcher', report, false)
      await waitFor(() => expect(f.store().pendingEngagement()).toEqual([]))
    }
    const messages = (await f.view(session)).data.messages
    const actions = await globalPending(f)
    expect(actions.map(action => action.question)).toEqual([samplingQuestion, samplingQuestion])
    expect(actions.map(action => messages.find(message => message.id === action.messageId)?.text)).toEqual(reports)
  })

  it('无工单问题跨页面、跨重启保留，关联到有效答复之后解除', async () => {
    const question = '请确认本次调查采用哪个数据版本？'
    const f = fixture({coordinate: async input => {
      if (input.turn === 'liaison' && input.source.text === question) return {kind: 'ask', text: question, sourceSeq: input.source.seq}
      if (input.turn === 'owner' && input.source.text === '采用上周五的校对版') {
        return {kind: 'none', resolved: input.pending.slice(0, 1).map(row => row.id)}
      }
      return {kind: 'none'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const pending = async () => (await f.call<{items: OwnerAction[]}>('/owner-actions', undefined, true)).data.items
    await f.say(session, '请汇总这次调查')
    f.dsh.answer('liaison', question, false)
    await waitFor(async () => expect(await pending()).toHaveLength(1))
    const [action] = await pending()
    expect(action).toMatchObject({workspaceId: ws.id, sessionId: session.id, question})
    expect((await f.view(session)).data.messages).toContainEqual(expect.objectContaining({id: action!.messageId, text: question}))
    await f.say(session, '先等等，我去找资料')
    expect(await pending()).toEqual([action])
    f.restart()
    expect(await pending()).toEqual([action])
    const body = {requestId: 'answer-data-version', text: '采用上周五的校对版'}
    const path = '/owner-actions/' + action!.id + '/reply'
    expect((await f.call(path, body, true)).status).toBe(200)
    await waitFor(async () => expect(await pending()).toEqual([]))
    expect((await f.call(path, body, true)).status).toBe(200)
    expect((await f.view(session)).data.messages.filter(row => row.text === body.text)).toHaveLength(1)
  })

  it('点回应的答复即解除事项并转给接口人，模型不认可或出错都不吞掉原话', async () => {
    const first = '请确认本次调查采用哪个数据版本？', second = '请确认报告发给谁？'
    let failing = false
    const f = fixture({coordinate: async input => {
      if (input.turn === 'liaison' && [first, second].includes(input.source.text)) return {kind: 'ask', text: input.source.text, sourceSeq: input.source.seq}
      if (input.turn === 'owner' && failing) throw new Error('交接模型不可用')
      return {kind: 'none'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const pending = async () => (await f.call<{items: OwnerAction[]}>('/owner-actions', undefined, true)).data.items
    await f.say(session, '请汇总这次调查')
    for (const [question, text] of [[first, '已回应'], [second, '发给项目组']] as const) {
      f.dsh.answer('liaison', question, false)
      await waitFor(async () => expect(await pending()).toHaveLength(1))
      const [action] = await pending()
      const calls = f.dsh.count('liaison')
      failing = question === second
      expect((await f.call('/owner-actions/' + action!.id + '/reply', {requestId: f.id(), text}, true)).status).toBe(200)
      await waitFor(async () => expect(await pending()).toEqual([]))
      await waitFor(() => expect(f.dsh.count('liaison')).toBe(calls + 1))
      expect(f.dsh.last('liaison').call.prompt).toContain(text)
    }
  })

  it('答复后接口人仍追问同一问题时另起一项，原事项解除', async () => {
    const question = '请确认本次调查采用哪个数据版本？'
    const f = fixture({coordinate: async input => {
      if (input.turn === 'liaison' && input.source.text === question) return {kind: 'ask', text: question, sourceSeq: input.source.seq}
      if (input.turn === 'owner') return {kind: 'ask', text: question}
      return {kind: 'none'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const pending = async () => (await f.call<{items: OwnerAction[]}>('/owner-actions', undefined, true)).data.items
    await f.say(session, '请汇总这次调查')
    f.dsh.answer('liaison', question, false)
    await waitFor(async () => expect(await pending()).toHaveLength(1))
    const [action] = await pending()
    expect((await f.call('/owner-actions/' + action!.id + '/reply', {requestId: f.id(), text: '随便'}, true)).status).toBe(200)
    await waitFor(async () => expect((await pending()).map(row => row.id)).not.toContain(action!.id))
    await waitFor(async () => expect(await pending()).toEqual([expect.objectContaining({question})]))
  })

  it('旧宿主留下的已回复但未解除的事项在重启后补记为已答复', async () => {
    const question = '请确认本次调查采用哪个数据版本？'
    const f = fixture({coordinate: async input => {
      if (input.turn === 'liaison' && input.source.text === question) return {kind: 'ask', text: question, sourceSeq: input.source.seq}
      return {kind: 'none'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const pending = async () => (await f.call<{items: OwnerAction[]}>('/owner-actions', undefined, true)).data.items
    await f.say(session, '请汇总这次调查')
    f.dsh.answer('liaison', question, false)
    await waitFor(async () => expect(await pending()).toHaveLength(1))
    const [action] = await pending()
    expect((await f.call('/owner-actions/' + action!.id + '/reply', {requestId: f.id(), text: '采用校对版'}, true)).status).toBe(200)
    await waitFor(async () => expect(await pending()).toEqual([]))
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(2))
    // What an older host left behind: the reply's job closed, the item still open.
    const dir = join(f.root, 'ops', 'superhub-v2')
    const file = join(dir, readdirSync(dir).find(name => name.endsWith('.json'))!)
    const board = JSON.parse(readFileSync(file, 'utf8'))
    const saved = board.ownerActions[action!.id]
    const answerMessageId = saved.answerMessageId
    delete saved.resolved
    delete saved.answerMessageId
    writeFileSync(file, JSON.stringify(board))
    f.restart()
    expect(await pending()).toEqual([])
    expect(JSON.parse(readFileSync(file, 'utf8')).ownerActions[action!.id]).toMatchObject({resolved: true, answerMessageId})
    expect(f.dsh.count('liaison')).toBe(2)
  })

  it.each([['final', 8], ['each', 8], ['final', 21]] as const)('无工具工作按 %s 约定发布，累计 %s 项', async (reporting, expected) => {
    let retainedFirst = false
    const f = fixture({turnLimit: 40, coordinate: async input => {
      if (input.turn !== 'member') return {kind: 'none'}
      const round = Number(input.source.text.match(/回报 (\d+)/)?.[1])
      if (round === expected) {
        retainedFirst = input.messages.some(row => row.text === '工单回报\n\n回报 1')
        return {kind: 'deliver', text: '全部项目已核对。', final: true}
      }
      return {kind: 'continue', text: '请继续完成第 ' + (round + 1) + ' 项', memberIds: ['engineer'],
        ...(reporting === 'each' && {checkpoint: 'item-' + round, report: '已核对第 ' + round + ' 项'})}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    f.route().assign('assign-sequential', '请逐项完成 ' + expected + ' 项核查。', undefined, ws.id, session.id,
      {title: '逐项核查', promise: '按约交回各项结果和证据'}, 'engineer', undefined, '先完成第 1 项', undefined, undefined, reporting)
    const notices = async () => (await f.call<ResultNoticeList>('/notices', undefined, true)).data.items
    for (let round = 1; round <= expected; round++) {
      await waitFor(() => expect(f.codex.count('engineer')).toBe(round))
      expect(f.codex.last('engineer').call.prompt).toContain('第 ' + round + ' 项')
      f.codex.answer('engineer', '工单回报\n\n回报 ' + round, false)
      if (round < expected) {
        await waitFor(() => expect(f.codex.count('engineer')).toBe(round + 1))
        expect(await notices()).toHaveLength(reporting === 'final' ? 0 : round)
      }
    }
    await waitFor(async () => expect(await notices()).toHaveLength(reporting === 'final' ? 1 : expected))
    expect(retainedFirst).toBe(true)
    f.restart()
    expect(await notices()).toHaveLength(reporting === 'final' ? 1 : expected)
    expect(f.codex.count('engineer')).toBe(expected)
  })

  it('接口人读得到成员用本人专属经验写的成果并汇总附件，派活不带成员专属标记', async () => {
    const inputs: EngagementInput[] = []
    const f = fixture({turnLimit: 20, coordinate: async input => {
      inputs.push(structuredClone(input))
      if (input.turn === 'liaison' && input.source.text === '请工程师先分析') return {kind: 'continue', text: '工程师先做命理分析', memberIds: ['engineer']}
      if (input.turn === 'member' && input.source.text.startsWith('工程师结论')) {
        return {kind: 'continue', text: '研究员参考工程师结论补充命理分析', memberIds: ['researcher']}
      }
      if (input.turn === 'member' && input.source.text.startsWith('研究员结论')) return {kind: 'deliver', text: '命理汇总：宜十二月入职。', final: true}
      return {kind: 'none'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    for (const [staffId, text] of [['engineer', '命理分析先列结论再列依据'], ['researcher', '命理分析注明出处']]) {
      f.staff().apply(ws.id, {action: 'learn', staffId, text, requestId: f.id()})
    }
    const own = (staffId: string) => f.staff().experienceMemories(ws.id).filter(row => row.staffId === staffId).map(({id, version}) => ({id, version}))
    f.route().assign('assign-fate', '请几位做命理分析，最后由接口人汇总。', undefined, ws.id, session.id, {title: '命理分析', promise: '命理分析汇总'})
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    f.dsh.answer('liaison', '请工程师先分析', false)
    await waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    expect(f.codex.last('engineer').call.experience?.entries.map(({id, version}) => ({id, version}))).toEqual(own('engineer'))
    writeFileSync(join(f.host().workDir(session), '命盘.md'), '# 命盘\n\n十二月入职。\n')
    const result = '工程师结论：宜十二月入职。[命盘](命盘.md)'
    f.codex.answer('engineer', result, false)
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    const ledger = () => f.host().loaded(session.id)!.ledger.all()
    expect(ledger().find(line => line.text === result)?.experienceRefs).toEqual(own('engineer'))
    const read = inputs.find(input => input.turn === 'member' && input.source.text.startsWith('工程师结论'))!
    expect(read.source).toMatchObject({text: result, author: '工程师', attachments: [expect.objectContaining({label: '命盘'})]})
    expect(JSON.stringify(read)).not.toMatch(/未获准读取|宿主说明/)
    // The hand-over carries only the liaison's own versions: the researcher sees it, not the engineer's private result.
    const handoff = ledger().find(line => line.text === '研究员参考工程师结论补充命理分析')!
    expect(handoff.experienceRefs).toEqual([])
    const researcher = f.dsh.last('researcher').call
    expect(researcher.prompt).toContain('研究员参考工程师结论补充命理分析')
    expect(researcher.prompt).not.toContain('工程师结论：宜十二月入职')
    f.dsh.answer('researcher', '研究员结论：同意，出处见命盘。', false)
    const notices = async () => (await f.call<ResultNoticeList>('/notices', undefined, true)).data.items
    await waitFor(async () => expect(await notices()).toHaveLength(1))
    const [notice] = await notices()
    expect(notice!.attachments.map(file => file.label)).toEqual(['命盘'])
    const report = ledger().find(line => line.text.startsWith('命理汇总'))!
    expect(report.text).toContain('工程师')
    expect(report.experienceRefs).toEqual([])
  })

  it('读不到的成员成果显示为宿主说明，主人答复后接口人再问同一障碍不再新建待回应', async () => {
    const inputs: EngagementInput[] = []
    const question = '请主人授权接口人读取工程师的经验来源'
    const f = fixture({turnLimit: 20, coordinate: async input => {
      inputs.push(structuredClone(input))
      if (input.turn === 'liaison' && input.source.text === '请工程师先分析') return {kind: 'continue', text: '工程师先做命理分析', memberIds: ['engineer']}
      if (input.turn === 'member' && input.source.speakerId === 'engineer') return {kind: 'ask', text: question}
      if (input.turn === 'liaison' && input.source.text === '还需要授权') return {kind: 'ask', text: question + '（再次）'}
      return {kind: 'none'}
    }})
    const ws = await f.workspace(), other = await f.workspace(), session = await f.group(ws)
    // The engineer works from a share another workspace gave it: not its own staff experience here.
    f.staff().apply(other.id, {action: 'learn', staffId: 'engineer', text: '命理分析先列结论再列依据', requestId: f.id()})
    const [source] = f.staff().experienceMemories(other.id).filter(row => row.staffId === 'engineer')
    f.staff().apply(other.id, {action: 'share', staffId: 'engineer', memoryId: source!.id, sourceVersion: source!.version, targetWorkspaceId: ws.id,
      targetAudience: 'staff', targetStaffId: 'engineer', text: '命理分析先列结论再列依据', requestId: f.id()})
    const pending = async () => (await f.call<{items: OwnerAction[]}>('/owner-actions', undefined, true)).data.items
    f.route().assign('assign-fate-gap', '请几位做命理分析，最后由接口人汇总。', undefined, ws.id, session.id, {title: '命理分析', promise: '命理分析汇总'})
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    f.dsh.answer('liaison', '请工程师先分析', false)
    await waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    expect(f.codex.last('engineer').call.experience?.entries.some(row => row.shareId)).toBe(true)
    f.codex.answer('engineer', '工程师结论：宜十二月入职。', false)
    await waitFor(async () => expect(await pending()).toHaveLength(1))
    const read = inputs.find(input => input.turn === 'member' && input.source.speakerId === 'engineer')!
    expect(read.source.text).toContain('（宿主说明）工程师在这里交回了结果，但它依据的是他区共享或临时转交的经验')
    expect(read.source.text).not.toContain('工程师结论')
    expect(JSON.stringify(read)).not.toContain('未获准读取')
    // The first ask stands; the owner answers it once.
    const [action] = await pending()
    expect((await f.call('/owner-actions/' + action!.id + '/reply', {requestId: f.id(), text: '全部授权'}, true)).status).toBe(200)
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(2))
    const liaison = f.dsh.last('liaison').call
    expect(liaison.prompt).toContain('全部授权')
    expect(liaison.recap?.(false)).toContain('（宿主说明）工程师在这里交回了结果')
    expect(liaison.recap?.(false)).not.toContain('工程师结论')
    // Asking again about the same obstacle: no new owner item, one host note listing the gap instead.
    f.dsh.answer('liaison', '还需要授权', false)
    const note = async () => (await f.view(session)).data.messages.find(row => row.text.startsWith('（宿主说明）以下成员交回的结果'))
    await waitFor(async () => expect(await note()).toBeDefined())
    expect((await note())!.text).toContain('工程师（群消息 #')
    expect((await note())!.text).toContain('他区共享或临时转交')
    expect(await pending()).toEqual([])
    expect((await f.view(session)).data.messages.map(row => row.text)).not.toContain(question + '（再次）')
  })

  it('保留工单并改模型：连续两次答复经继续派发仍分别绑定本人原话，而非协调员转述', async () => {
    const f = fixture({turnLimit: 12, coordinate: async ({turn,source}) => {
      if (turn === 'liaison') return {kind:'ask',text:source.text,sourceSeq:source.seq}
      if (turn === 'owner') return {kind:'continue',memberIds:['liaison'],text:'请处理这项设置'}
      return {kind:'none'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const {delegation} = f.route().assign(f.id(),'整理笔记',undefined,ws.id,session.id,
      {title:'整理笔记',promise:'保存笔记'},undefined,'full-access')
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    let previousText: string | undefined
    for (const [question,text] of [['是否保留工单？','工单先留着，另外把研究员切换到模型 A，思考深度 high'],
      ['确认全局设置吗？','确认，全局生效']] as const) {
      const previous = f.dsh.last('liaison').call.callId, count = f.dsh.count('liaison')
      f.dsh.answer('liaison',question,false)
      await waitFor(() => expect(f.store().ownerActions(session.id)).toHaveLength(1))
      const action = f.store().ownerActions(session.id)[0]!, requestId = f.id()
      const reply = () => f.call('/owner-actions/' + action.id + '/reply',{requestId,text},true)
      expect((await reply()).status).toBe(200)
      await waitFor(() => expect(f.dsh.count('liaison')).toBe(count + 1))
      expect(f.host().ownerTurn(session.id,previous)).toBeUndefined()
      const source = f.host().ownerTurn(session.id,f.dsh.last('liaison').call.callId)
      expect(source).toMatchObject({speakerId:'owner',text,requestId})
      expect(f.host().loaded(session.id)!.previousStaffRequest(source!)?.text).toBe(previousText)
      previousText = text
      expect((await reply()).status).toBe(200)
      expect(f.dsh.count('liaison')).toBe(count + 1)
      expect(f.order(ws,delegation.id).status).not.toBe('done')
    }
  })

  it('群里未选工单的主人答复后绑定时，协调员转述不能覆盖原文只读要求', async () => {
    const f = fixture({coordinate:async ({turn,source,pending}) => {
      if (turn === 'liaison' && source.text === '先核对') return {kind:'continue',text:'请核对',memberIds:['engineer']}
      if (turn === 'member' && source.text === '需要确认') return {kind:'ask',text:'是否修改？'}
      if (turn === 'owner' && pending.length) return {kind:'continue',text:'继续修改',memberIds:['engineer'],resolved:[pending[0]!.id]}
      return {kind:'none'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const {delegation} = f.route().assign(f.id(),'处理说明',undefined,ws.id,session.id,
      {title:'处理说明',promise:'修改项目说明'},undefined,'full-access')
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    f.dsh.answer('liaison','先核对',false)
    await waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    f.codex.answer('engineer','需要确认',false)
    await waitFor(() => expect(f.store().ownerActions(session.id)).toHaveLength(1))
    expect(f.order(ws,delegation.id).permission).toBe('full-access')
    expect((await f.say(session,'不要改了，仅评审')).status).toBe(200)
    await waitFor(() => expect(f.order(ws,delegation.id).permission).toBe('read-only'))
    expect(f.order(ws,delegation.id).accessHistory?.at(-1)?.source).toBe('instruction')
  })

  it('并行工作中的一个分支等待主人时，另一分支继续并保留其交付证据', async () => {
    const question = '设计需要你选定采用哪个版本。'
    const f = fixture({turnLimit: 20, coordinate: async input => {
      const {turn, source, pending} = input
      if (turn === 'liaison' && source.text === '可以并行复核内容和版式') {
        return {kind: 'continue', text: '分别复核内容和版式', memberIds: ['engineer', 'researcher']}
      }
      if (turn === 'member' && source.text === '版式版本未定') return {kind: 'ask', text: question}
      if (turn === 'member' && source.text === '内容已经核对') {
        return {kind: 'continue', text: '继续核实出处', memberIds: ['researcher']}
      }
      if (turn === 'owner' && pending.length && source.text === '采用第二版') {
        return {kind: 'continue', text: '按主人确认的第二版定稿', memberIds: ['engineer'], resolved: [pending[0]!.id]}
      }
      if (turn === 'member' && source.text === '版式已经定稿') {
        return {kind: 'deliver', text: '内容、出处和版式均已核对。', final: true}
      }
      return {kind: 'none'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const {delegation} = f.route().assign('assign-parallel', '请核对内容和版式后一起汇报。', undefined, ws.id, session.id,
      {title: '会签文稿', promise: '按核对后的内容和版式定稿并汇报'})
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    f.dsh.answer('liaison', '可以并行复核内容和版式', false)
    await waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    f.codex.answer('engineer', '版式版本未定', false)
    const pending = async () => (await f.call<{items: OwnerAction[]}>('/owner-actions', undefined, true)).data.items
    await waitFor(async () => expect(await pending()).toHaveLength(1))
    const [action] = await pending()
    expect(action).toMatchObject({orderId: delegation.id, question})
    f.dsh.answer('researcher', '内容已经核对', false)
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    f.dsh.answer('researcher', '出处已经核实', false)
    expect(await pending()).toEqual([action])
    expect((await f.call<ResultNoticeList>('/notices', undefined, true)).data.items).toEqual([])
    const reply = await f.call('/owner-actions/' + action!.id + '/reply', {requestId: 'apply-second-version', text: '采用第二版'}, true)
    expect(reply.status).toBe(200)
    await waitFor(() => expect(f.codex.count('engineer')).toBe(2))
    f.codex.answer('engineer', '版式已经定稿', false)
    await waitFor(async () => expect((await f.call<ResultNoticeList>('/notices', undefined, true)).data.items).toHaveLength(1))
    expect(await pending()).toEqual([])
  })

  it.each(['none', 'wait', 'partial'])('协调中断 %s：只有一个待回应，重启后可从原会话继续到终稿', async kind => {
    let clock = Date.now(), checks = 0
    const f = fixture({now: () => new Date(clock), coordinate: async ({turn, source}) => {
      if (turn === 'owner') return {kind:'none'}
      if (source.text === '已补齐') return {kind:'deliver', text:'材料已核对'}
      checks++
      if (kind === 'wait') return {kind:'wait', reason:'等外部数据', reviewAt:new Date(clock + 60_000).toISOString()}
      if (kind === 'partial') return {kind:'deliver', text:'已完成初稿', final:false, checkpoint:'draft'}
      return {kind:'none'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const {delegation} = f.route().assign('stall', '核对并汇报', undefined, ws.id, session.id,
      {title:'核对', promise:'核对并汇报'}, 'researcher', undefined, undefined, undefined, undefined, kind === 'partial' ? 'milestone' : 'final')
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', '工单回报\n当前资料', false)
    if (kind === 'wait') {
      for (let attempts = 1; attempts <= 2; attempts++) {
        await waitFor(() => expect(f.store().pendingEngagement()[0]?.attempts).toBe(attempts))
        expect(await globalPending(f)).toEqual([])
        clock += 60_000
        f.restart()
      }
    }
    await waitFor(() => expect(f.store().pendingEngagement()).toEqual([]))
    expect(checks).toBe(kind === 'wait' ? 3 : 1)
    const actions = await globalPending(f)
    expect(actions).toMatchObject([{orderId:delegation.id, sessionId:session.id, canContinue:true, question:expect.stringContaining('继续')}])
    if (kind === 'wait') expect(actions[0]!.question).toContain('等外部数据')
    f.restart()
    expect(await globalPending(f)).toEqual(actions)
    const {id, messageId} = actions[0]!
    const reply = {requestId:f.id(), text:'继续核对资料'}
    for (let i = 0; i < 2; i++) expect((await f.call('/owner-actions/' + id + '/reply', reply, true)).status).toBe(200)
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    expect(await globalPending(f)).toEqual([])
    f.dsh.answer('liaison', '已补齐', false)
    await waitFor(() => expect(f.store().engagementCheckpoints(delegation.id, delegation.generation)).toContain('final'))
    f.restart()
    const messages = (await f.view(session)).data.messages
    expect(messages.filter(line => line.id === messageId || line.text === actions[0]!.question)).toHaveLength(1)
    expect(messages.filter(line => line.text === reply.text)).toHaveLength(1)
    expect(await globalPending(f)).toEqual([])
  })

  it('协调中断：已有审批时不追问，恢复时补记无后续的工单，暂停后不再出现', async () => {
    const f = fixture({coordinate:async () => ({kind:'none'})})
    const ws = await f.workspace(), session = await f.group(ws)
    const {delegation} = f.route().assign('approval', '核对', undefined, ws.id, session.id, {title:'核对', promise:'核对'}, 'researcher')
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.pending.push({id:'pending', workspaceId:ws.id, sessionId:session.id, workOrderId:delegation.id, turnId:'c1.1',
      tool:'dsh', memberId:'researcher', command:'ls', cwd:'/tmp', reason:'核查', requestedAt:new Date().toISOString(),
      expiresAt:new Date(Date.now() + 60_000).toISOString()})
    f.dsh.answer('researcher', '正在核查', false)
    await waitFor(() => expect(f.store().pendingEngagement()).toEqual([]))
    expect(await globalPending(f)).toEqual([])
    f.pending.length = 0
    f.restart()
    await waitFor(async () => expect(await globalPending(f)).toHaveLength(1))
    const path = '/' + ws.id + '/orders/' + delegation.id + '/action'
    expect((await f.call(path, {requestId:f.id(), action:'pause'})).status).toBe(200)
    f.restart()
    expect(await globalPending(f)).toEqual([])
  })

  it('协调中断：后续成员交回的成果自行解除中断，不再等待主人', async () => {
    const f = fixture({coordinate:async ({source}) => source.text === '材料已补齐'
      ? {kind:'deliver', text:'已核对'} : {kind:'none'}})
    const ws = await f.workspace(), session = await f.group(ws)
    const {delegation} = f.route().assign('late-result', '核对', undefined, ws.id, session.id, {title:'核对', promise:'核对'}, 'researcher')
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', '待补资料', false)
    await waitFor(async () => expect(await globalPending(f)).toHaveLength(1))
    const engine = f.host().loaded(session.id)!
    engine.dispatchEngagement('later', ['engineer'], '核对补充资料', delegation.id)
    await waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    f.codex.answer('engineer', '材料已补齐', false)
    await waitFor(() => expect(f.store().engagementCheckpoints(delegation.id, delegation.generation)).toEqual(['final']))
    f.restart()
    expect(await globalPending(f)).toEqual([])
  })

  it('协调中断：成员仍在执行时不追问，最后一次复核期间收到有效结果直接交付', async () => {
    let clock = Date.now(), checks = 0
    const started = Promise.withResolvers<void>(), hold = Promise.withResolvers<void>()
    const f = fixture({now:() => new Date(clock), coordinate:async ({turn, source}) => {
      if (turn === 'liaison') return {kind:'continue', memberIds:['engineer','researcher'], text:'各自核查'}
      if (source.text === '已补齐') return {kind:'deliver', text:'核实完毕'}
      if (++checks === 3) { started.resolve(); await hold.promise }
      return {kind:'wait', waitForMember:'engineer', reviewAt:new Date(clock + 60_000).toISOString(), reason:'等待工程师'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const {delegation} = f.route().assign('race', '核对', undefined, ws.id, session.id, {title:'核对', promise:'核对'})
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    f.dsh.answer('liaison', '并行核查', false)
    await waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    f.dsh.answer('researcher', '等工程师', false)
    for (let attempts = 1; attempts <= 2; attempts++) {
      await waitFor(() => expect(f.store().pendingEngagement()[0]?.attempts).toBe(attempts))
      expect(await globalPending(f)).toEqual([])
      clock += 60_000
      f.route().recover()
    }
    await started.promise
    f.codex.answer('engineer', '已补齐', false)
    hold.resolve()
    await waitFor(() => expect(f.store().engagementCheckpoints(delegation.id, delegation.generation)).toEqual(['final']))
    expect(await globalPending(f)).toEqual([])
    expect((await f.view(session)).data.messages.some(row => row.text.includes('复核次数'))).toBe(false)
  })

  it('默认团队工单自行开始，计时复核后继续未知步数的调查', async () => {
    let checked = 0
    const f = fixture({coordinate: async ({source, turn}) => {
      if (turn === 'liaison' && source.text === '先检查记录是否完整') {
        return {kind: 'continue', text: '核对现有材料', memberIds: ['researcher']}
      }
      if (turn === 'member' && source.text === '还在等每日公开数据') {
        checked += 1
        if (checked === 1) return {kind: 'wait', reason: '研究员等待每日公开数据，到点复核',
          reviewAt: new Date(Date.now() + 250).toISOString()}
        return {kind: 'continue', text: '复核公开数据和已留材料', memberIds: ['researcher']}
      }
      if (turn === 'member' && source.text === '公开材料支持最终结论') return {kind: 'deliver', final: true, text: source.text}
      return {kind: 'none'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const created = await f.call<{delegation: V2Delegation}>('/' + ws.id + '/orders', {
      requestId: 'form-default-team', sessionId: session.id, title: '追查周报差异', promise: '核实差异原因并汇报',
    })
    expect(created.status).toBe(200)
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    f.dsh.answer('liaison', '先检查记录是否完整', false)
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', '还在等每日公开数据', false)
    await waitFor(() => expect(f.order(ws, created.data.delegation.id).reason).toContain('等待每日公开数据'))
    f.restart()
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    expect(f.dsh.last('researcher').call.prompt).toContain('复核公开数据和已留材料')
    f.dsh.answer('researcher', '公开材料支持最终结论', false)
    await waitFor(async () => expect((await f.call<ResultNoticeList>('/notices', undefined, true)).data.items).toHaveLength(1))
    expect((await f.call<{items: OwnerAction[]}>('/owner-actions', undefined, true)).data.items).toEqual([])
  })

  it('主人修改汇报约定后，旧判断无法发布，草案和定稿各发一次', async () => {
    const oldReview = Promise.withResolvers<EngagementDecision>()
    const started = Promise.withResolvers<void>()
    const f = fixture({coordinate: async ({source, turn}) => {
      if (turn !== 'member') return {kind: 'none'}
      if (source.text === '旧范围已经交回') { started.resolve(); return oldReview.promise }
      if (source.text === '新范围草案交回') {
        return {kind: 'continue', memberIds: ['engineer'], text: '按草案完成定稿', checkpoint: 'draft', report: '草案已核对'}
      }
      return {kind: 'deliver', text: '定稿已核对', final: true}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const {delegation} = f.route().assign('assign-milestone', '只需交回最终文稿。', undefined, ws.id, session.id,
      {title: '整理工作简报', promise: '提交定稿'}, 'engineer', undefined, '开始整理')
    await waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    f.codex.answer('engineer', '旧范围已经交回', false)
    await started.promise
    await f.route().follow('change-milestone', '调整范围，草案和定稿各发一次。', ws.id, delegation.id, '按新范围先交草案', undefined, 'milestone')
    oldReview.resolve({kind: 'deliver', text: '旧结果', final: true})
    await waitFor(() => expect(f.codex.count('engineer')).toBe(2))
    expect((await f.call<ResultNoticeList>('/notices', undefined, true)).data.items).toEqual([])
    f.codex.answer('engineer', '新范围草案交回', false)
    await waitFor(() => expect(f.codex.count('engineer')).toBe(3))
    expect((await f.call<ResultNoticeList>('/notices', undefined, true)).data.items).toMatchObject([{kind: 'partial'}])
    f.codex.answer('engineer', '新范围定稿交回', false)
    await waitFor(async () => expect((await f.call<ResultNoticeList>('/notices', undefined, true)).data.items.map(row => row.kind).sort()).toEqual(['partial', 'report']))
    f.restart()
    expect((await f.call<ResultNoticeList>('/notices', undefined, true)).data.items).toHaveLength(2)
  })
})

describe('回复群里指定的一句话', () => {
  it('按会话、版本和消息定位同文发言，引用内的点名不会调度成员', async () => {
    const f = fixture()
    const ws = await f.workspace(), session = await f.group(ws), other = await f.group(ws)
    const group = await f.host().engine(session), second = await f.host().engine(other)
    const words = '@工程师 先整理这段输入'
    const original = group.note({speaker:'liaison', text:words})
    const lookalike = group.note({speaker:'owner', text:words, requestId:'same-text'})
    const foreign = second.note({speaker:'liaison', text:words})
    expect(foreign.seq).toBe(original.seq)
    const ref = {kind:'workspace', id:'g-' + original.seq, trace:original.traceId ?? 'initial', sessionId:session.id}
    const body = {requestId:'quoted-identical', replySource:ref}
    expect((await f.say(other,'这句话什么意思？',body)).status).toBe(410)
    expect((await f.say(session,'这句话什么意思？',{...body, replySource:{...ref,trace:'another-version'}})).status).toBe(410)
    const later = (await f.say(session,'这句话什么意思？',body)).data
    await vi.waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    expect(f.codex.count('engineer')).toBe(0)
    expect(f.dsh.last('liaison').call.prompt).toContain('〔主人此次选中的已发表原话，仅用于理解指代〕')
    expect(f.dsh.last('liaison').call.prompt).toContain(JSON.stringify({作者:'接口人',原话:words}))
    const expected = {id:later.messageId,text:'这句话什么意思？',replySource:{source:ref,author:'接口人',text:words}}
    expect((await f.view(session)).data.messages.find(row => row.id === later.messageId)).toMatchObject(expected)
    expect((await f.say(session,'这句话什么意思？',body)).data.messageId).toBe(later.messageId)
    expect((await f.say(session,'这句话什么意思？',{...body,replySource:{...ref,id:'g-' + lookalike.seq}})).status).toBe(409)
    f.restart()
    expect((await f.view(session)).data.messages.find(row => row.id === later.messageId)).toMatchObject(expected)
    expect((await f.say(session,'这句话什么意思？',body)).data.messageId).toBe(later.messageId)
    const edited = await f.call('/' + ws.id + '/sessions/' + session.id + '/messages/' + later.messageId + '/edit',{
      requestId:'editor-quoted-words',expectedTraceId:'initial',text:'改成说得简短一点',
    })
    expect(edited.status).toBe(200)
    expect((await f.say(session,'这句话什么意思？',body)).data.messageId).toBe(later.messageId)
    expect((await f.say(session,'这句话什么意思？',{...body,requestId:'another-request-old-trace'})).status).toBe(409)
  })

  it('插话按本轮显式点名投递，并把引用和本轮原话分别交给收件方', async () => {
    const f = fixture()
    f.dsh.steerAnswer = 'steered'
    const ws = await f.workspace(), session = await f.group(ws)
    const group = await f.host().engine(session)
    const original = group.note({speaker:'liaison',text:'依据是上个月的表格。'})
    await f.say(session,'@研究员 核对这季度数据')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    const ref = {kind:'workspace', id:'g-' + original.seq, trace:original.traceId ?? 'initial', sessionId:session.id}
    const text = '@研究员 按这句的范围解释一下'
    const posted = await f.say(session,text,{replySource:ref})
    expect(posted.status).toBe(200)
    expect(f.dsh.count('liaison')).toBe(0)
    expect(f.dsh.steered.at(-1)?.text).toContain(text)
    expect(f.dsh.steered.at(-1)?.text).toContain(JSON.stringify({作者:'接口人',原话:original.text}))
    expect((await f.view(session)).data.messages.find(row => row.id === posted.data.messageId)).toMatchObject({text,replySource:{source:ref}})
  })
})

describe('主人聊天材料', () => {
  const a: ChatInputAttachment = {id: 'a', name: '@所有人 收单.txt', kind: 'file', bytes: 6}
  const b: ChatInputAttachment = {id: 'b', name: a.name, kind: 'file', bytes: 8}

  it('把当前成员获准的上传图片保存到报告，拒绝另一场会话引用同一个附件 ID', async () => {
    const bytes = readFileSync(new URL('../screenshots/superhub/today.png', import.meta.url))
    const input: ChatInputAttachment = {id:'63593737-7e12-4bd9-afe9-b34a1a9e5e19', name:'主人截图.png', kind:'image', bytes:bytes.length, mediaType:'image/png'}
    const deliveryImage = vi.fn(() => ({type:'image/png' as const, bytes}))
    const f = fixture({inputAttachments:{resolve:()=>[input], grant:vi.fn(), deliveryImage}})
    const ws = await f.workspace(), owner = await f.group(ws), other = await f.group(ws)
    const body = '# 界面实测\n\n![主人发来的截图](chief-attachment:' + input.id + ')\n\n图 1 截图来自主人。'
    await f.say(owner, '@研究员 把这份界面证据整理成报告', {inputAttachments:[input.id]})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    const call = f.dsh.last('researcher').call
    expect(call.prompt).toContain('chief-attachment:附件ID')
    expect(call.inputAttachments).toEqual([input])
    writeFileSync(join(call.group.workDir, '报告.md'), body)
    f.dsh.answer('researcher','[报告](报告.md)')
    const line = (await f.view(owner)).data.messages.find(row => row.author === '研究员')!
    const [doc] = line.attachments!
    expect(deliveryImage).toHaveBeenCalledExactlyOnceWith({workspaceId:ws.id,sessionId:owner.id,workOrderId:undefined},input.id)
    const endpoint = '/' + ws.id + '/sessions/' + owner.id + '/attachments/' + doc!.id + '?' + new URLSearchParams({
      trace:line.traceId!,message:line.id,version:doc!.version!,
    })
    const view = (await f.call<{attachment:V2Attachment}>(endpoint)).data.attachment
    expect((await f.call<Buffer>(endpoint + '&asset=' + view.media![0]!.id)).data.equals(bytes)).toBe(true)

    await f.say(other,'@研究员 另做一份资料')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    writeFileSync(join(f.dsh.last('researcher').call.group.workDir, '报告.md'),body)
    f.dsh.answer('researcher','[另一份报告](报告.md)')
    expect((await f.view(other)).data.messages.find(row => row.author === '研究员')).toMatchObject({deliveryIssues:[expect.stringContaining('不可读')]})
    expect(deliveryImage).toHaveBeenCalledTimes(1)
  })

  it('仅附件消息持久回显；同号同序只调用一次，改序冲突；文件名不点人、不进入成果', async () => {
    const resolve = vi.fn((_target: unknown, ids: unknown) => (ids as string[]).map(id => id === 'a' ? a : b))
    const grant = vi.fn()
    const f = fixture({inputAttachments: {resolve, grant}, judge: 'complete'})
    const ws = await f.workspace(), session = await f.group(ws)
    const body = {inputAttachments: [a.id, b.id], requestId: 'files-only'}
    const sent = await f.say(session, '', body)
    expect(sent.status).toBe(200)
    expect(resolve).toHaveBeenCalledWith({workspaceId: ws.id, sessionId: session.id, workOrderId: undefined}, body.inputAttachments)
    expect(f.dsh.last('liaison').call.inputAttachments).toEqual([a, b])
    expect(f.codex.calls).toHaveLength(0)
    expect((await f.say(session, '', body)).data.messageId).toBe(sent.data.messageId)
    expect((await f.say(session, '', {...body, inputAttachments: [b.id, a.id]})).status).toBe(409)
    expect(f.dsh.calls).toHaveLength(1)
    f.restart()
    const owner = (await f.view(session)).data.messages.find(row => row.id === sent.data.messageId)
    expect(owner).toMatchObject({text: '', inputAttachments: [a, b]})
    expect(owner).not.toHaveProperty('attachments')
    expect(owner).not.toHaveProperty('mentions')
    expect((await f.say(session, '', body)).data.messageId).toBe(sent.data.messageId)
    expect((await f.say(session, '', {inputAttachments: []})).status).toBe(400)
    const plain = await f.say(session, '谢谢', {requestId: 'legacy-plain'})
    expect((await f.say(session, '谢谢', {requestId: 'legacy-plain', inputAttachments: []})).data.messageId).toBe(plain.data.messageId)
  })

  it('私聊交办和补充在群尚未启动时保存，重启后分别转授同名的两版原件', async () => {
    const grant = vi.fn()
    const f = fixture({inputAttachments: {resolve: () => [], grant}})
    const ws = await f.workspace()
    const original = '让研究员比较报价'
    const args = ['src-a', original, undefined, ws.id, undefined, {title: '比较', promise: '列出差额'}, {id:'researcher', name:'研究员', token:'token'}, undefined, '请核对报价。', undefined] as const
    const job = f.store().assign(...args, [a])
    expect(f.store().assign(...args, [a]).delegation.id).toBe(job.delegation.id)
    expect(() => f.store().assign(...args, [b])).toThrow()
    f.store().groupFollow('src-b', '比较新版', ws.id, job.delegation.id, '请比较两版', [b])
    expect(f.store().pendingGroupStarts().map(row => row.inputAttachments)).toEqual([[a], [b]])
    expect(grant).not.toHaveBeenCalled()
    f.restart()
    await vi.waitFor(() => expect(f.store().pendingGroupStarts()).toEqual([]))
    const destination = {workspaceId: ws.id, sessionId: job.session.id, workOrderId: job.delegation.id}
    expect(grant.mock.calls).toEqual([[destination, [a]], [destination, [b]]])
    const lines = (await f.view(job.session)).data.messages.filter(row => row.inputAttachments)
    expect(lines.map(row => [row.quote?.text, row.inputAttachments, row.attachments])).toEqual([[original, [a], undefined], ['比较新版', [b], undefined]])
    expect(f.dsh.last('researcher').call.inputAttachments).toEqual([a])
    expect((await f.route().follow('src-b', '比较新版', ws.id, job.delegation.id, '请比较两版', [b])).state).toBe('sent')
    await expect(f.route().follow('src-b', '比较新版', ws.id, job.delegation.id, '请比较两版', [a])).rejects.toThrow()
    const outputs = await f.call<{outputs: unknown[]}>('/' + ws.id + '/orders/' + job.delegation.id + '/outputs')
    expect(outputs.data.outputs).toEqual([])
  })

  it('仅有一张工单时，待判断指令按原群范围验附件，重启补发前授予工单权限，再按主人选择转给成员', async () => {
    let offline = true
    const grant = vi.fn(() => { if (offline) throw new Error('暂时无法登记授权') })
    const resolve = vi.fn(() => [a])
    const f = fixture({judge:'ambiguous', inputAttachments:{resolve,grant}})
    const ws = await f.workspace()
    const job = f.route().assign('held-setup','研究员检查报价',undefined,ws.id,undefined,undefined,'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    const input = {inputAttachments:[a.id], requestId:'held-input'}
    expect((await f.say(job.session,'可以验收了',input)).status).toBeGreaterThanOrEqual(400)
    expect(resolve).toHaveBeenCalledWith({workspaceId:ws.id,sessionId:job.session.id,workOrderId:undefined}, [a.id])
    expect(f.store().unpostedCommands()).toMatchObject([{inputAttachments:[a],orderId:job.delegation.id}])
    offline = false
    grant.mockClear()
    f.restart()
    await vi.waitFor(() => expect(f.store().unpostedCommands()).toHaveLength(0))
    expect(grant).toHaveBeenCalledWith({workspaceId:ws.id,sessionId:job.session.id,workOrderId:job.delegation.id}, [a])
    const owner = (await f.view(job.session)).data.messages.find(row => row.inputAttachments?.length)!
    expect(owner).toMatchObject({held:'choosing',inputAttachments:[a]})
    const forwarded = await f.call('/' + ws.id + '/sessions/' + job.session.id + '/messages/' + owner.id + '/forward', {requestId:f.id()})
    expect(forwarded.status).toBe(200)
    expect(f.dsh.last('liaison').call.inputAttachments).toEqual([a])
  })
})

describe('新会话都是群（engine: roster），执行者不再可选', () => {
  it('建会话时传来的类型与执行者被接受但忽略；旧看板（不开群聊）照旧', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    expect(session).toMatchObject({ kind: 'group', executor: 'dsh', engine: 'roster', title: '端点排查', delegationIds: [] })
    const legacyRoot = mkdtempSync(join(tmpdir(), 'chief-group-legacy-'))
    cleanup.push(() => rmSync(legacyRoot, { recursive: true, force: true }))
    expect(new WorkspaceV2Store(legacyRoot, 'x', 4).rosterGroups).toBe(false)
  })
})

describe('接口人从私聊发起工作区普通对话', () => {
  const firstQuestion = '在方舟评测开场普通对话，不开工单，问归档报告需要补哪项资料？'
  const turn = (requestId: string, text: string) => ({requestId, messageId:'message-' + requestId, text})
  const start = (workspaceId: string, requestId = 'dialogue') => {
    const original = turn(requestId, firstQuestion)
    return {mode:'start' as const, workspaceId, title:'核对归档报告', original, source:original, conversationId:'private-liaison',
      question:'归档报告需要补哪项资料？'}
  }

  it('定时委托复用一条真实群消息，原请求身份保留，后台投递不会成为新的主人发言', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const timer = {id:'scheduled-excerpts',slot:'2027-01-01T10:00'}
    const owner = turn('standing-request','每天从工作记录里整理需要讨论的题目。')
    const verify = vi.fn()
    const send = () => f.route().scheduledDialogue(timer,'scheduled-call',ws.id,'整理图样','商量图样收集顺序。',owner,verify)
    const first = await send()
    expect(first.state).toBe('sent')
    expect(f.host().ownerTurn(first.session.id,f.dsh.last('liaison').call.callId)).toBeUndefined()
    expect(f.store().liaisonDialogue('scheduled-call')).toMatchObject({scheduled:timer,source:owner})
    expect(f.store().view(ws.id).orders).toEqual([])
    f.dsh.answer('liaison','依照图样入库顺序收集。',false)
    f.restart()
    expect((await send()).session.id).toBe(first.session.id)
    expect(f.store().view(ws.id).sessions).toHaveLength(1)
    expect((await f.view(first.session)).data.messages.filter(row => row.quote?.text === owner.text)).toHaveLength(1)
    verify.mockImplementation(() => {throw Error('安排已撤销')})
    await expect(send()).rejects.toThrow('安排已撤销')
  })

  it('在目标区建零单群，将原问题以接口人转交入账并且只叫一次，读回实际回复', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const other = await f.workspace()
    const request = start(ws.id)
    const [first, repeat] = await Promise.all([f.route().liaisonDialogue(request), f.route().liaisonDialogue(request)])
    expect(first).toEqual(repeat)
    expect(first).toMatchObject({workspace:{id:ws.id}, session:{title:'核对归档报告',delegationIds:[]}, state:'sent', sourceMessageId:'g-1'})
    expect(f.store().view(ws.id)).toMatchObject({orders:[], sessions:[{id:first.session.id}]})
    expect(f.store().view(other.id)).toMatchObject({orders:[], sessions:[]})
    expect(f.store().personalWorkspaceId()).toBeUndefined()
    const { call } = f.dsh.last('liaison')
    expect(call.prompt).toContain('归档报告需要补哪项资料？')
    expect(call.workOrderId).toBeUndefined()
    expect(f.host().ownerTurn(first.session.id, call.callId)).toBeUndefined()
    f.dsh.answer('liaison','报告需要补一份来源索引。',false)
    const transcript = (await f.view(first.session)).data
    expect(transcript.messages).toMatchObject([
      {id:'g-1', author:'接口人', quote:{text:'归档报告需要补哪项资料？'}},
      {id:'g-2', replyTo:'g-1', text:'报告需要补一份来源索引。'},
    ])
    expect(f.route().liaisonDialogueStatus(request.original.requestId)).toMatchObject({state:'replied', sourceMessageId:'g-1'})
    const confirmed = await f.route().liaisonDialogue({...request, source:turn('permission','带工单也行，你就启动吧。')})
    expect(confirmed).toMatchObject({session:{id:first.session.id}, state:'replied'})
    expect(f.dsh.count('liaison')).toBe(1)
    await expect(f.route().liaisonDialogue({...request, workspaceId:other.id})).rejects.toThrow('已有负责会话')
  })

  it('继续现场选中的会话保留原 ID，群里的唯一工单不会吃掉这条普通消息', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    const orderBody = {requestId:'separate-order', sessionId:session.id, title:'手动工单', promise:'整理报告',owner:'接口人'}
    const order = (await f.call<{order:V2Delegation}>('/' + ws.id + '/orders', orderBody)).data.order
    const original = turn('send-start','在端点排查追加一句：有没有现成的交接材料？')
    const request = {mode:'send' as const, workspaceId:ws.id, sessionId:session.id, original,source:original,conversationId:'private-liaison',
      question:'有没有现成的交接材料？'}
    await expect(f.route().liaisonDialogue({...request, traceId:'old-trace'})).rejects.toThrow('对话版本已更新')
    const receipt = await f.route().liaisonDialogue({...request, traceId:'initial'})
    expect(receipt).toMatchObject({state:'sent', session:{id:session.id}})
    expect(f.dsh.last('liaison').call.workOrderId).toBeUndefined()
    expect((await f.view(session)).data.messages[0]).not.toHaveProperty('workOrderId')
    expect(f.store().view(ws.id)).toMatchObject({orders:[{id:order.id}],sessions:[{id:session.id}]})
    await f.call('/' + ws.id + '/sessions/' + session.id + '/close', {requestId:'close-session'})
    const newQuestion = turn('send-before-close','再问一下端点清单。')
    await expect(f.route().liaisonDialogue({...request, original:newQuestion, source:newQuestion, question:newQuestion.text})).rejects.toThrow('会话已关闭')
  })

  it.each([false,true])('与同成员排队的旧工单分别调度（先排普通对话 %s）', async ordinaryFirst => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    const order = (await f.call<{order:V2Delegation}>('/' + ws.id + '/orders',
      {requestId:'queued-order',sessionId:session.id,title:'旧单',promise:'核对旧资料',owner:'接口人'})).data.order
    const engine = await f.host().engine(session)
    engine.dispatchEngagement('running-legacy', ['liaison'], '正在处理的旧单发言。', order.id)
    const queueOrder = () => engine.dispatchEngagement('queued-legacy', ['liaison'], '等待处理的旧单发言。', order.id)
    const original = turn('send-independent','在端点排查追加一句：新材料需要目录吗？')
    const send = () => f.route().liaisonDialogue({mode:'send', workspaceId:ws.id, sessionId:session.id, original,
      source:original,conversationId:'private-liaison',question:'新材料需要目录吗？'})
    if (!ordinaryFirst) queueOrder()
    const receipt = await send()
    if (ordinaryFirst) queueOrder()
    expect(engine.workInFlight().map(row => row.workOrderId)).toEqual(ordinaryFirst ? [order.id,undefined,order.id] : [order.id,order.id,undefined])
    expect((await f.view(session)).data.messages.find(row => row.id === receipt.sourceMessageId)).not.toHaveProperty('workOrderId')
  })

  it('首问进账但群调度未写入时，重启沿用一行和原群，备用工单此时不能抢跑', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const input = start(ws.id, 'interrupted-dialogue')
    const pending = f.store().beginLiaisonDialogue(input)
    const engine = await f.host().engine({id:pending.sessionId, workspaceId:ws.id})
    vi.spyOn(engine, 'dispatchEngagement').mockImplementationOnce((ref, _members, text, _order, saved) => {
      engine.note({speaker:'liaison', text, ref, quote:{label:'主人原话',text:saved!.original!}})
      throw new Error('模拟群调度写入中断')
    })
    const first = await f.route().liaisonDialogue(input)
    expect(first).toMatchObject({state:'pending', reason:'模拟群调度写入中断'})
    const source = turn('fallback-try','带工单也行，你就启动吧。')
    const before = {original:input.original, source, conversationId:input.conversationId, orderMode:'fallback' as const}
    expect(() => f.route().assign(source.requestId, input.original.text, undefined, ws.id, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, before)).toThrow('已有普通对话')
    f.restart()
    await vi.waitFor(() => expect(f.route().liaisonDialogueStatus(input.original.requestId)).toMatchObject({state:'sent', sourceMessageId:'g-1'}))
    expect((await f.view(first.session)).data.messages.map(row => row.id)).toEqual(['g-1'])
    expect(f.dsh.count('liaison')).toBe(1)
    expect(f.store().view(ws.id)).toMatchObject({orders:[], sessions:[{id:first.session.id}]})
  })

  it('明确未送达时备用工单接管同一请求，保存原问题和本轮授权，重启后旧会话不补发', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const input = start(ws.id, 'failed-dialogue')
    vi.spyOn(f.host(), 'engine').mockRejectedValueOnce(new Error('暂无法开群'))
    const failed = await f.route().liaisonDialogue(input)
    expect(failed).toMatchObject({state:'failed',reason:expect.stringContaining('暂无法开群')})
    const source = turn('allow-ticket','你帮我做就行了。带工单也行，你就启动吧。')
    const ownerContext = {original:input.original,source,conversationId:input.conversationId,orderMode:'fallback' as const, authorizationQuote:'带工单也行，你就启动吧。'}
    const assign = () => f.route().assign(source.requestId,input.original.text,undefined,ws.id,undefined,{title:'归档报告',promise:'说明缺哪项资料'},
      undefined,undefined,undefined,undefined,undefined,undefined,ownerContext)
    const {delegation,session} = assign()
    expect(assign().delegation.id).toBe(delegation.id)
    expect(f.store().orderOriginal(ws.id,delegation.id)).toEqual({text:input.original.text,complete:true,
      liaisonSource:{requestId:input.original.requestId,messageId:input.original.messageId,authorization:{...source,text:ownerContext.authorizationQuote}}})
    await vi.waitFor(async () => expect((await f.view(session)).data.messages[0]).toMatchObject({
      workOrderId:delegation.id,quote:{text:expect.stringContaining('〔主人本次授权〕\n带工单也行，你就启动吧。')},
    }))
    f.restart()
    expect(f.route().liaisonDialogueStatus(input.original.requestId)).toBeUndefined()
    expect((await f.view(failed.session)).data.messages).toEqual([])
    expect(f.store().view(ws.id).orders.map(row => row.id)).toEqual([delegation.id])
  })

  it('主人取消和私聊续写均阻止待投递问题在宿主重启时跑出来', async () => {
    let trace = 'initial'
    const f = fixture({liaisonTrace:() => trace})
    const ws = await f.workspace()
    const first = start(ws.id, 'will-cancel')
    const second = start(ws.id, 'will-edit')
    const engine = vi.spyOn(f.host(),'engine').mockRejectedValue(new Error('群暂不可用'))
    expect((await f.route().liaisonDialogue(first)).state).toBe('failed')
    expect((await f.route().liaisonDialogue(second)).state).toBe('failed')
    const cancellation = turn('cancel-turn','刚才第一场先别启动。')
    expect(f.route().liaisonDialogueCancel({workspaceId:ws.id,originalRequestId:first.original.requestId,
      source:cancellation,conversationId:first.conversationId})).toMatchObject({state:'cancelled'})
    trace = 'edited-liaison'
    engine.mockRestore()
    f.restart()
    await vi.waitFor(() => expect(f.route().liaisonDialogueStatus(second.original.requestId)).toMatchObject({state:'cancelled',reason:expect.stringContaining('已续写')}))
    expect(f.dsh.count('liaison')).toBe(0)
  })

  it('仍保留原问题时可另开一场，再确认沿用新对话', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const input = start(ws.id)
    const first = await f.route().liaisonDialogue(input)
    const source = turn('new-same-question','再开一场问刚才同一个问题。')
    const second = await f.route().liaisonDialogue({...input,source,actionRequestId:source.requestId})
    expect(second.session.id).not.toBe(first.session.id)
    expect(second.requestId).toBe(source.requestId)
    const confirmation = turn('same-again','就启动吧。')
    const replay = await f.route().liaisonDialogue({...input,source:confirmation,actionRequestId:source.requestId})
    expect(replay.session.id).toBe(second.session.id)
    expect(f.store().view(ws.id).sessions).toHaveLength(2)
    expect(f.store().view(ws.id).orders).toHaveLength(0)
  })

  it('只有确知普通对话失败时才走备用工单', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const {original,conversationId} = start(ws.id)
    const source = turn('allow-direct-fallback','带工单也行。')
    expect(() => f.route().assign(source.requestId,original.text,undefined,ws.id,undefined,{title:'核对',promise:'说明缺哪项资料'},
      undefined,undefined,undefined,undefined,undefined,undefined,{original,source,conversationId,orderMode:'fallback'})).toThrow('先尝试')
    expect(f.store().view(ws.id)).toMatchObject({sessions:[],orders:[]})
  })
})

describe('主人在群里发言', () => {
  it('没 @ 先给接口人；读取返回账本投影（提及分段、成员状态、在干活）', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    const said = await f.say(session, '看一下 arkcli 能不能拿到当前开通的端点')
    expect(said.status).toBe(200)
    expect(said.data).toMatchObject({ messageId: 'g-1', deliveries: [{ memberId: 'liaison', outcome: 'started' }] })
    await vi.waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    let read = (await f.view(session)).data
    expect(read.messages[0]).toMatchObject({ id: 'g-1', seq: 1, kind: 'message', role: 'user', author: '你', speakerId: 'owner', text: '看一下 arkcli 能不能拿到当前开通的端点' })
    expect(read.working).toBe(true)
    expect(read.group.members.map(m => [m.id, m.name, m.kind, m.admin, m.status])).toEqual([
      ['liaison', '接口人', 'dsh', true, 'speaking'], ['engineer', '工程师', 'codex', false, 'idle'], ['researcher', '研究员', 'dsh', false, 'idle']])
    f.dsh.answer('liaison', '@工程师 请在项目目录用 arkcli 列出当前开通的端点。', false)
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    read = (await f.view(session)).data
    expect(read.messages[1]).toMatchObject({ id: 'g-2', author: '接口人', replyTo: 'g-1', mentions: [{ memberId: 'engineer', label: '工程师' }, { text: ' 请在项目目录用 arkcli 列出当前开通的端点。' }] })
    expect(read.group.members.find(m => m.id === 'engineer')).toMatchObject({ status: 'speaking', note: '接口人 @ 了你' })
    expect(Object.keys(read.portraits)).toEqual(expect.arrayContaining([read.messages[1]!.speakerId]))
    // Each member carries its duty here, so the @ menu needs no staff read; the owner's line says where it went.
    expect(read.group.members.map(m => [m.id, m.duty])).toEqual([['liaison', undefined], ['engineer', '效果评测'], ['researcher', '调研']])
    expect(read.messages[0]!.deliveries).toEqual([{ memberId: 'liaison', outcome: 'started' }])
    expect(read.group.paused).toBeUndefined()
    // What the engineer does now: its latest command (secrets hidden) and its latest words.
    const engineer = f.codex.last('engineer')
    engineer.sink.tool(engineer.call.callId, { name: 'shell', team: false, detail: 'arkcli endpoint list --token=abc123secret' })
    engineer.sink.stepped(engineer.call.callId, '我先列一下开通的端点。')
    read = (await f.view(session)).data
    expect(read.group.members.find(m => m.id === 'engineer')).toMatchObject({
      tool: { name: 'shell', detail: 'arkcli endpoint list --token=‹已隐去›', at: expect.any(String) }, progress: { text: '我先列一下开通的端点。', at: expect.any(String) } })
  })

  it('SuperHub 自己写的事件行不带发言人（没有头像）；暂停时视图里明确给出原因、起始时间与挂起数', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    await f.say(session, '@工程师 @研究员 各自查一下')
    await vi.waitFor(() => expect(f.codex.count('engineer') + f.dsh.count('researcher')).toBe(2))
    await f.call('/' + ws.id + '/sessions/' + session.id + '/stop', { requestId: f.id() })
    const read = (await f.view(session)).data
    const event = read.messages.find(m => m.kind === 'event')!
    expect(event).toMatchObject({ event: 'stopped', author: 'SuperHub', role: 'agent' })
    expect('speakerId' in event).toBe(false)
    expect(Object.keys(read.portraits)).not.toContain('host')
    // Two members trade pleasantries until the idle guard pauses automatic calls.
    await f.say(session, '@研究员 跟工程师打个招呼')
    let speaker: 'researcher' | 'engineer' = 'researcher'
    for (let i = 0; i < 12 && !(await f.view(session)).data.group.paused; i++) {
      await vi.waitFor(() => expect(speaker === 'researcher' ? f.dsh.last('researcher') : f.codex.last('engineer')).toBeTruthy())
      const runner = speaker === 'researcher' ? f.dsh : f.codex
      runner.answer(speaker, '@' + (speaker === 'researcher' ? '工程师' : '研究员') + ' 好的，收到', false)
      speaker = speaker === 'researcher' ? 'engineer' : 'researcher'
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    const paused = (await f.view(session)).data
    const line = paused.messages.findLast(m => m.event === 'paused')!
    expect(paused.group.paused).toEqual({ reason: line.text, since: expect.any(String), parked: 1, messageId: line.id })
  })

  it('对方在干活时，主人的话立即送进它在跑的回合（不另开一次）；送不进才排队', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    await f.say(session, '@工程师 跑一遍评测')
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    f.codex.steerAnswer = 'steered'
    const steered = await f.say(session, '@工程师 先别删 build 目录')
    expect(steered.data.deliveries).toEqual([{ memberId: 'engineer', outcome: 'steered' }])
    expect(f.codex.steered).toEqual([{ callId: f.codex.last('engineer').call.callId, id: 'steer-2', text: expect.stringContaining('#2 主人：@工程师 先别删 build 目录') }])
    f.codex.steerAnswer = undefined
    const queued = await f.say(session, '@工程师 再加一项：看配额')
    expect(queued.data.deliveries).toEqual([{ memberId: 'engineer', outcome: 'queued' }])
    f.codex.answer('engineer', '评测跑完了')
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(2))
    expect(f.codex.last('engineer').call.prompt).toContain('#3 主人：@工程师 再加一项：看配额')
    expect(f.codex.last('engineer').call.prompt).not.toContain('#2 主人')
  })

  it('同一请求号重试不会说两遍；请求号换内容 409；会话关闭后 409', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    const path = '/' + ws.id + '/sessions/' + session.id
    expect((await f.call(path + '/messages', { requestId: 'same', text: '你好' })).status).toBe(200)
    expect((await f.call(path + '/messages', { requestId: 'same', text: '你好' })).data).toMatchObject({ messageId: 'g-1', deliveries: [] })
    expect((await f.call(path + '/messages', { requestId: 'same', text: '换了' })).status).toBe(409)
    await f.call(path + '/close', { requestId: f.id() })
    expect((await f.say(session, '还在吗')).status).toBe(409)
    expect((await f.view(session)).data.messages).toHaveLength(1)
  })
})

describe('接口人交办进群（assign / follow_order）', () => {
  it('主人点名幕僚：接口人发交办说明 @ 他并附主人原话；执行者参数被忽略；每次成员被叫扣一轮额度', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const job = f.route().assign('owner-1', '让研究员查一下方舟的计费规则', 'codex', ws.id, undefined, { title: '方舟计费', promise: '列出计费规则' }, 'researcher', undefined, '请整理方舟当前的计费规则，给出表格。')
    expect(job.session).toMatchObject({ engine: 'roster', kind: 'group' })
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    const read = (await f.view(job.session)).data
    expect(read.messages[0]).toMatchObject({ author: '接口人', role: 'agent', workOrderId: job.delegation.id, text: '@研究员 请整理方舟当前的计费规则，给出表格。',
      quote: { label: '主人原话', text: '让研究员查一下方舟的计费规则' } })
    expect(f.dsh.last('researcher').call.workOrderId).toBe(job.delegation.id)
    expect(f.order(ws, job.delegation.id)).toMatchObject({ remainingTurns: 9, status: 'active', staffId: 'researcher' })
    expect(f.store().pendingGroupStarts()).toEqual([])
    // Replays keep the same order and do not post twice.
    expect(f.route().assign('owner-1', '让研究员查一下方舟的计费规则', 'dsh', ws.id, undefined, { title: '方舟计费', promise: '列出计费规则' }, 'researcher', undefined, '请整理方舟当前的计费规则，给出表格。').delegation.id).toBe(job.delegation.id)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect((await f.view(job.session)).data.messages.filter(m => m.author === '接口人')).toHaveLength(1)
    f.dsh.answer('researcher', '计费按 token。')
    // No reviewer here: the liaison is woken on the order as usual (another call on its budget), then the order waits.
    await vi.waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    expect(f.order(ws, job.delegation.id).remainingTurns).toBe(8)
    f.dsh.answer('liaison', '研究员查到：计费按 token。', false)
    await vi.waitFor(() => expect(f.order(ws, job.delegation.id).status).toBe('waiting'))
  })

  it('没点名：接口人自己被叫来按分工派活；从打开的群交办沿用该群；带目录的单开新群在那个目录', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const first = f.route().assign('owner-2', '看一下 arkcli 能不能拿到当前开通的端点', undefined, ws.id, undefined, { title: '查端点', promise: '列出开通的端点' }, undefined, undefined, '请查清当前开通的端点。')
    await vi.waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    expect(f.dsh.last('liaison').call.prompt).toContain('#1 接口人：请查清当前开通的端点。\n主人原话：\n> 看一下 arkcli 能不能拿到当前开通的端点')
    expect(f.dsh.last('liaison').call.prompt).toContain('这次：主人在「一句话交办」交给你这张工单')
    const second = f.route().assign('owner-3', '顺便看下配额', undefined, ws.id, first.session.id, { title: '查配额', promise: '列出配额' })
    expect(second.session.id).toBe(first.session.id)
    expect(f.store().session(ws.id, first.session.id).delegationIds).toEqual([first.delegation.id, second.delegation.id])
    const project = mkdtempSync(join(tmpdir(), 'chief-group-project-'))
    cleanup.push(() => rmSync(project, { recursive: true, force: true }))
    const third = f.route().assign('owner-4', '在 ' + project + ' 里检查 README', undefined, ws.id, first.session.id, { title: '查 README', promise: '列出过时的命令' }, undefined, undefined, undefined, project)
    expect(third.session.id).not.toBe(first.session.id)
    expect(f.store().session(ws.id, third.session.id)).toMatchObject({ engine: 'roster', directory: project })
    await vi.waitFor(() => expect(f.dsh.count('liaison')).toBe(2))
    expect(f.dsh.last('liaison').call.group.workDir).toBe(project)
    const overview = (await f.call<{ directories: Record<string, { source: string; path?: string }> }>('/' + ws.id)).data
    expect(overview.directories[third.delegation.id]).toEqual({ source: 'order', path: project })
    expect(overview.directories[first.delegation.id]).toMatchObject({ source: 'superhub' })
  })

  it('follow_order：补充以接口人的话进同一个群并附原话，点过名的幕僚被 @', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const job = f.route().assign('owner-5', '让研究员查计费', undefined, ws.id, undefined, { title: '查计费', promise: '计费规则' }, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', '计费按 token')
    const followed = await f.route().follow('owner-6', '再补充包月价格', ws.id, job.delegation.id, '请补上包月价格。')
    expect(followed.state).toBe('queued')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    const lines = (await f.view(job.session)).data.messages
    expect(lines.at(-1)).toMatchObject({ author: '接口人', text: '@研究员 请补上包月价格。', quote: { label: '主人原话', text: '再补充包月价格' } })
  })
})

describe('验收：工单批次落地后接口人按约定核对', () => {
  async function dispatched(f: ReturnType<typeof fixture>) {
    const ws = await f.workspace()
    const job = f.route().assign('owner-a', '看 arkcli 能不能列端点', undefined, ws.id, undefined, { title: '查端点', promise: '列出开通的端点' }, undefined, undefined, '请查清开通的端点。')
    await vi.waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    f.dsh.answer('liaison', '@工程师 用 arkcli 列一下端点', false)
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    return { ws, job }
  }

  it('通过：接口人在群里发核对结论，附「确认收单」，并在「一句话交办」汇报一次（只在站内）', async () => {
    const f = fixture({ review: [{ verdict: 'pass', message: '三个端点都列出来了。', gaps: [] }] })
    const { ws, job } = await dispatched(f)
    f.codex.answer('engineer', '当前开通 3 个端点：ep-1、ep-2、ep-3。')
    await vi.waitFor(() => expect(f.order(ws, job.delegation.id).acceptance?.verdict).toBe('pass'))
    expect(f.review).toHaveBeenCalledWith(expect.objectContaining({ title: '查端点', promise: '列出开通的端点', original: '看 arkcli 能不能列端点',
      results: expect.stringContaining('工程师：当前开通 3 个端点') }), expect.anything())
    const read = await vi.waitFor(async () => {
      const data = (await f.view(job.session)).data
      expect(data.messages.at(-1)?.text).toBe('已对照约定核对：三个端点都列出来了。')
      return data
    })
    expect(read.messages.at(-1)).toMatchObject({ author: '接口人', workOrderId: job.delegation.id, actions: [{ kind: 'complete', label: '确认收单' }] })
    // The verdict is the liaison's answer: it is not woken again on top of it.
    expect(f.dsh.count('liaison')).toBe(1)
    expect(f.reminders).toEqual([expect.objectContaining({ key: expect.stringMatching(new RegExp('^workspace-done:' + job.delegation.id + ':grp-')), localOnly: true })])
    const done = await f.call<{ order: V2Delegation }>('/' + ws.id + '/orders/' + job.delegation.id + '/action', { requestId: f.id(), action: 'complete', from: read.messages.at(-1)!.id })
    expect(done.data.order.status).toBe('done')
  })

  it.each(['收窄范围', '切换分支'])('旧验收在%s后不能结束工单或停止周期安排', async change => {
    const f = fixture({review: [{verdict:'pass', message:'初版通过。', gaps:[]}]})
    const {ws, job} = await dispatched(f)
    const id = job.delegation.id
    const url = '/' + ws.id + '/orders/' + id + '/action'
    f.store().saveFollowup(ws.id, id, 1, mutationKey(['schedule'], {requestId:f.id()}), state => {
      state.schedule = {enabled:true, weekday:1, time:'09:00', enabledAt:new Date().toISOString(), revision:'first'}
    })
    f.codex.answer('engineer', '初版交回')
    const note = await vi.waitFor(async () => {
      const message = (await f.view(job.session)).data.messages.at(-1)!
      expect(message.actions?.[0]).toMatchObject({kind:'complete', stopSchedule:true})
      return message
    })
    if (change === '收窄范围') {
      const narrowed = await f.call(url, {requestId:f.id(), action:'narrow', expectedGeneration:1, boundary:'只用匿名数据，重新核对全部数据'})
      expect(narrowed).toMatchObject({status:200, data:{order:{generation:2}}})
    } else {
      const anchor = await f.say(job.session, '@工程师 开始第二版', {workOrderId:id})
      const edit = await f.call('/' + ws.id + '/sessions/' + job.session.id + '/messages/' + anchor.data.messageId + '/edit',
        {requestId:f.id(), expectedTraceId:'initial', text:'@工程师 重新核对'})
      expect(edit.status).toBe(200)
      expect(f.order(ws, id).generation).toBe(1)
    }
    f.restart()
    // Recovery settles the interrupted member from the edited conversation before the stale click.
    await vi.waitFor(() => expect(f.order(ws, id).status).toBe('waiting'))
    const before = f.order(ws, id)
    for (const extra of [{}, {expectedGeneration:before.generation}, {expectedGeneration:1}]) {
      const stale = await f.call(url, {requestId:f.id(), action:'complete', from:note.id, stopSchedule:true, ...extra})
      expect(stale).toMatchObject({status:409, data:{error:expect.stringContaining('请查看当前成果')}})
      expect(f.order(ws, id)).toEqual(before)
      expect(f.store().followupState(ws.id, id).schedule?.enabled).toBe(true)
    }
    const historical = (await f.view(job.session)).data.messages.find(message => message.id === note.id)
    expect(historical?.text).toBe(note.text)
    expect(historical?.actions).toBeUndefined()
  })

  it('缺口：先 @ 原来的人追问一次；再不足转主人决定并提醒', async () => {
    const f = fixture({ review: [{ verdict: 'gap', message: '只列了名字。', gaps: ['每个端点的模型'] }, { verdict: 'gap', message: '还是没有模型。', gaps: ['每个端点的模型'] }] })
    const { ws, job } = await dispatched(f)
    f.codex.answer('engineer', '端点：ep-1、ep-2')
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(2))
    const follow = (await f.view(job.session)).data.messages.at(-1)!
    expect(follow).toMatchObject({ author: '接口人', mentions: [{ memberId: 'engineer', label: '工程师' }, expect.anything()] })
    expect(follow.text).toMatch(/^@工程师 只列了名字。\n\n还缺：\n1\. 每个端点的模型/)
    expect(f.order(ws, job.delegation.id).autoFollowUps).toBe(1)
    f.codex.answer('engineer', '端点：ep-1、ep-2（模型未知）')
    await vi.waitFor(() => expect(f.order(ws, job.delegation.id).acceptance?.awaitingOwner).toBe(true))
    await vi.waitFor(() => expect(f.reminders.map(row => row.key)).toEqual([expect.stringMatching(/^workspace-acceptance:/)]))
    const last = (await f.view(job.session)).data.messages.at(-1)!
    expect(last.text).toMatch(/^追问后仍有缺口，转给主人决定。/)
    expect(f.codex.count('engineer')).toBe(2)
    const decisions = (await f.call<{ acceptances: { orderId: string }[] }>('/../approvals')).data
    expect(decisions.acceptances?.map(row => row.orderId) ?? []).toEqual([job.delegation.id])
  })

  it('验收没做成：记 failed，提醒主人「中断」，并照常唤醒接口人去汇总', async () => {
    const f = fixture({ review: 'fail' })
    const { ws, job } = await dispatched(f)
    f.codex.answer('engineer', '3 个端点')
    await vi.waitFor(() => expect(f.order(ws, job.delegation.id).acceptance?.verdict).toBe('failed'))
    await vi.waitFor(() => expect(f.dsh.count('liaison')).toBe(2))
    expect(f.dsh.last('liaison').call.prompt).toContain('工程师 做完了你交代的活')
    expect(f.reminders.map(row => row.key)).toEqual([expect.stringMatching(/^workspace-stalled:/)])
  })

  it('主人用短话收单（judge）在群里照样管用：主人原话与接口人的说明进群，不叫成员', async () => {
    const f = fixture({ judge: 'complete' })
    const { ws, job } = await dispatched(f)
    const r = await f.say(job.session, '可以收单了', { workOrderId: job.delegation.id })
    expect(r.data.command).toMatchObject({ outcome: 'completed' })
    expect(f.order(ws, job.delegation.id).status).toBe('done')
    await vi.waitFor(async () => {
      const lines = (await f.view(job.session)).data.messages
      expect(lines.slice(-3).map(m => [m.author, m.text, m.held ?? null])).toEqual([
        ['SuperHub', '这张工单已收单，为它进行的工作已叫停。', null], ['你', '可以收单了', 'completed'], ['接口人', '已按你的话收单。', null]])
    })
    expect(f.codex.cancelled).toEqual([f.codex.last('engineer').call.callId])
  })
})

describe('工单交付提醒：成员在群里交出成果', () => {
  const notices = (f: ReturnType<typeof fixture>) => f.call<ResultNoticeList>('/../notices')

  describe('#82 阶段回报', () => {
    it.each([
      ['deliver',false], ['deliver',true], ['continue',false], ['continue',true],
    ] as const)('%s 只能发布有依据的部分结论（结论正确 %s）',async (kind,correct) => {
      const conclusion = correct ? '甲方案验收未通过。' : '甲方案验收通过。'
      let evaluated = false
      const f = fixture({coordinate:async ({turn}) => {
        if (turn !== 'member') return {kind:'none'}
        evaluated = true
        return kind === 'deliver' ? {kind,final:false,checkpoint:'first',text:conclusion} :
          {kind,checkpoint:'first',report:conclusion,text:'继续复核验收记录。',memberIds:['researcher']}
      }})
      const ws = await f.workspace()
      const {session,delegation} = f.route().assign('stages','按阶段汇报两项验收结果。',undefined,ws.id,undefined,
        {title:'方案验收',promise:'逐项核对'},'researcher',undefined,undefined,undefined,undefined,'milestone')
      await vi.waitFor(()=>expect(f.dsh.count('researcher')).toBe(1))
      f.dsh.answer('researcher','甲方案验收未通过。乙方案验收通过。',false)
      await vi.waitFor(()=> {
        expect(evaluated).toBe(true)
        expect(f.store().pendingEngagement()).toEqual([])
      })
      const rows = (await notices(f)).data.items.filter(row=>row.orderId===delegation.id)
      if (correct) {
        expect(rows).toMatchObject([{kind:'partial'}])
        const detail = await f.call<{text:string}>('/notices/'+rows[0]!.id,undefined,true)
        expect(detail.data.text.split('**核对记录**')[0]!.trim()).toBe(conclusion)
      } else {
        expect(rows).toEqual([])
        const messages = (await f.view(session)).data.messages
        expect(messages.some(row=>row.author==='接口人' && row.text.startsWith(conclusion))).toBe(false)
      }
    })
  })

  it.each(['缺文件','无核查服务','改写遗漏要求','仅模型要求'])('独立核查以主人授权为准，不能绕过终稿验收（%s）', async variant => {
    const f = fixture({coordinate:async () => ({kind:'deliver', text:'终稿已核实'})})
    const ws = await f.workspace()
    vi.stubEnv('CHIEF_WORKSPACE_CHECKS',ws.id)
    cleanup.push(()=>vi.unstubAllEnvs())
    const request = '整理技术分析，请另两位成员独立核实。'
    const ordinary = '整理技术分析。'
    const job = f.route().assign('native-test',variant === '仅模型要求' ? ordinary : request,undefined,ws.id,undefined,
      {title:'技术分析',promise:variant === '仅模型要求' ? request : ordinary},'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    if (variant === '改写遗漏要求' || variant === '仅模型要求') {
      await f.route().follow('owner-supplement','补充新数据并重新交付。',ws.id,job.delegation.id)
      await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    }
    writeFileSync(join(f.host().workDir(job.session),'分析.md'),'分析正文')
    f.dsh.answer('researcher',variant === '缺文件' ? '分析完成' : '[报告](分析.md)',false)
    if (variant === '仅模型要求') {
      await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(1))
    } else {
      await vi.waitFor(() => expect(f.store().ownerActions(job.session.id,job.delegation.id)).toHaveLength(1))
      expect((await notices(f)).data.items).toHaveLength(0)
      f.restart()
      expect((await notices(f)).data.items).toHaveLength(0)
    }
  })
  async function assigned(f: ReturnType<typeof fixture>) {
    const ws = await f.workspace()
    const job = f.route().assign('owner-n', '让研究员整理方舟的计费规则', undefined, ws.id, undefined, { title: '方舟计费', promise: '一份计费表' }, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    return { ws, job, dir: f.host().workDir(job.session) }
  }

  it.each(['主人取消','主人追加','外部引文'])('独立核查只接受同一工单中经主人确认的变更（%s）', async variant => {
    const f = fixture({coordinate:async () => ({kind:'deliver', text:'终稿已核实', nativeReview:'forged'})})
    const ws = await f.workspace()
    vi.stubEnv('CHIEF_WORKSPACE_CHECKS',ws.id)
    cleanup.push(()=>vi.unstubAllEnvs())
    const request = '请另两位成员独立核实。'
    const job = f.route().assign('initial',variant === '主人取消' ? request : '整理数据',undefined,ws.id,undefined,
      {title:'技术分析',promise:'整理数据'},'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    await f.route().follow('supplement','重新交付。'+(variant === '主人取消' ? '取消独立核查。' : request),
      ws.id,job.delegation.id,undefined,undefined,undefined,undefined,variant === '外部引文' ? undefined : true)
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    writeFileSync(join(f.host().workDir(job.session),'分析.md'),'分析正文')
    f.dsh.answer('researcher','[报告](分析.md)',false)
    if (variant === '主人追加') {
      await vi.waitFor(() => expect(f.store().ownerActions(job.session.id,job.delegation.id)).toHaveLength(1))
      expect((await notices(f)).data.items).toHaveLength(0)
    } else {
      await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(1))
    }
  })

  describe('当前交付要求：从主人原话到已归档版本', () => {
    // Even a coordinator that always votes to publish cannot waive an owner's requirements.
    async function start(original:string, promise = original, options: {sqlite?:boolean; now?:()=>Date; judge?:CommandIntent; wording?:WordingReviewer; agreementReader?:AgreementReader; coordinate?:EngagementCoordinator} = {}) {
      const f = fixture({...options, coordinate:options.coordinate ?? (async ({turn,order,source}) => turn === 'member' && order
        ? {kind:'deliver',final:true,text:source.text} : {kind:'none'})})
      const ws = await f.workspace()
      const assign = () => f.route().assign('original',original,undefined,ws.id,undefined,{title:'简报验收',promise},'researcher')
      const {session,delegation:{id}} = assign()
      expect(assign().delegation.id).toBe(id)
      const wait = (check:()=>void|Promise<void>) => vi.waitFor(check,{timeout:3000,interval:15})
      const called = (count:number) => wait(()=>expect(f.dsh.count('researcher')).toBe(count))
      await called(1)
      const dir = f.host().workDir(session)
      const put = (name:string, content:string|Buffer) => writeFileSync(join(dir,name),content)
      put('实测.png',screenshot('today'))
      const send = (text:string) => f.dsh.answer('researcher',text,false)
      const finals = async () => (await notices(f)).data.items.filter(row=>row.orderId===id && row.kind==='report')
      const latest = async (count:number) => {
        await wait(async ()=>expect(await finals()).toHaveLength(count))
        const [result,previous] = await finals()
        expect(result).toMatchObject({orderId:id,delivery:count,...previous && {previous:previous.id}})
        if (previous) expect(previous.supersededBy).toBe(result!.id)
        return result!
      }
      const retry = async (reply:string,missing:RegExp,prior?:OrderResultNotice) => {
        const count = f.dsh.count('researcher')
        send(reply)
        await wait(async ()=>expect(f.dsh.count('researcher') > count || (await finals()).length > (prior ? 1 : 0)).toBe(true))
        expect((await finals()).map(row=>row.id)).toEqual(prior ? [prior.id] : [])
        expect(f.dsh.count('researcher')).toBe(count+1)
        expect(f.dsh.last('researcher').call.prompt).toMatch(missing)
      }
      const say = async (text:string) => {
        const post = () => f.say(session,'@研究员 '+text,{requestId:'edit',workOrderId:id})
        const reply = await post()
        expect(reply.status).toBe(200)
        expect((await post()).data.messageId).toBe(reply.data.messageId)
        await called(2)
      }
      const follow = (text:string) => f.route().follow('supplement',text,ws.id,id,undefined,undefined,undefined,undefined,true)
      const archived = async (notice:OrderResultNotice,label = '报告') => {
        const file = notice.attachments.find(row=>row.label===label)!
        const response = await f.call<{attachment:V2Attachment}>('/notices/'+notice.id+'/attachments/'+file.id,undefined,true)
        expect(response.status).toBe(200)
        return response.data.attachment
      }
      return {f,session,id,put,send,finals,latest,retry,say,follow,wait,called,archived,generation:()=>f.order(ws,id).generation}
    }
    const screenshot = (name:string) => readFileSync(new URL('../screenshots/superhub/'+name+'.png',import.meta.url))
    const pictured = '# 验收结果\n![现场截图](实测.png)'
    const report = '[报告](报告.md)'
    const summary = '[摘要](摘要.md)'
    const progress = '还在处理中，稍后交稿。'

    describe('比较对象条件', () => {
      it.each(['group','result','follow'])('替换 C 时仅 D 缺图，三张来自 A 不能交付，旧交付保留原对象 %s', async entry=>{
        const request='A、B、C 换成 A、B、D。'
        const t=await start('比较 A、B、C，每家一张实测截图。请提交报告.md。','比较三家',{sqlite:entry==='result',
          agreementReader:async ({text})=>({intent:'revise',quote:text,add:{names:['臆想.md'],minFiles:20,images:8}})})
        t.put('b.png',screenshot('team'))
        t.put('c.png',screenshot('mobile'))
        const a='## A\n![现场](实测.png)',b='## B\n![现场](b.png)',c='## C\n![现场](c.png)'
        const original=[a,b,c].join('\n')
        t.put('报告.md',original)
        t.send(report)
        const prior=await t.latest(1)
        if (entry==='group') await t.say(request)
        else if (entry==='result') expect((await t.f.call('/notices/'+prior.id+'/revise',{requestId:'edit',text:request},true)).status).toBe(200)
        else await t.follow(request)
        await t.called(2)
        const content=()=>t.f.store().agreement(t.f.store().delegation(t.session.workspaceId,t.id)).criteria
        const requirements=content()
        expect(requirements.comparison?.subjects.map(s=>s.name)).toEqual(['A','B','D'])
        expect(requirements.names).toEqual(['报告.md'])
        const info=await t.f.call<{quotes:Record<string,string>}>('/'+t.session.workspaceId+'/orders/'+t.id+'/agreement')
        expect(info.status).toBe(200)
        expect(info.data.quotes.images).toContain('每家一张')
        expect(info.data.quotes.subjects).toContain('A、B、D')
        t.put('报告.md',original.replaceAll('## B','## A').replaceAll('## C','## A'))
        await t.retry(report,/「D」缺/,prior)
        t.put('报告.md',original+'\n新的结论。')
        await t.retry(report,/「D」缺/,prior)
        t.put('报告.md',original.replace('## C','## D'))
        await t.retry(report,/「D」缺/,prior)
        t.put('d.png',screenshot('delivery'))
        t.put('报告.md',original.replace('## C','## D').replace('c.png','d.png'))
        t.send(report)
        await t.latest(2)
        t.f.restart()
        expect(content()).toEqual(requirements)
        expect((await t.finals()).map(n=>n.agreement?.comparison?.subjects.map(s=>s.name))).toEqual([['A','B','D'],['A','B','C']])
      })

      it('前次审核尚未发布，连续两次换对象且跨重启，旧图片不能改名重交',async ()=>{
        const started=Promise.withResolvers<void>()
        const hold=Promise.withResolvers<EngagementDecision>()
        const t=await start('比较 A、B、C，每家一张实测截图。请提交报告.md。',undefined,{sqlite:true,
          coordinate:async ({turn,order,source})=>{
            if (turn!=='member' || !order) return {kind:'none'}
            if (order.generation===1) { started.resolve(); return hold.promise }
            return {kind:'deliver',final:true,text:source.text}
          }})
        t.put('b.png',screenshot('team'))
        t.put('c.png',screenshot('mobile'))
        const first='## A\n![图](实测.png)\n## B\n![图](b.png)\n## C\n![图](c.png)'
        t.put('报告.md',first)
        t.send(report)
        await started.promise
        await t.follow('把 C 换成 D。')
        hold.resolve({kind:'deliver',final:true,text:report})
        await t.called(2)
        expect(await t.finals()).toEqual([])
        const change=await t.f.say(t.session,'@研究员 把 D 换成 E。',{requestId:'another',workOrderId:t.id})
        expect(change.status).toBe(200)
        await t.called(3)
        t.put('old.png',screenshot('mobile'))
        t.put('报告.md',first.replace('## C','## E').replace('c.png','old.png'))
        await t.retry(report,/「E」缺/)
        t.f.restart()
        await t.f.route().follow('check-after-restart','请重新提交报告.md。',t.session.workspaceId,t.id,undefined,undefined,undefined,undefined,true)
        await t.called(5)
        await t.retry(report,/「E」缺/)
        t.put('old.png',screenshot('delivery'))
        t.send(report)
        expect((await t.latest(1)).agreement?.comparison?.subjects.map(s=>s.name)).toEqual(['A','B','E'])
      })

      it('冲突只澄清截图，已撤销的权限不因改期有歧义而恢复', async ()=>{
        const t=await start('比较三家，每家一张实测截图。')
        await t.say('撤销授权，改期到明天，合计两张，重点看定价。')
        const current=()=>t.f.store().agreement(t.f.store().delegation(t.session.workspaceId,t.id))
        expect(current().permission).toBe('read-only')
        expect(current().criteria.comparison).toMatchObject({focus:'定价',pending:{images:expect.any(String),deadline:expect.any(String)}})
        t.send('已收集公开信息。')
        await t.wait(()=>expect(t.f.store().ownerActions(t.session.id,t.id)[0]?.question).toContain('合计张数'))
        t.f.restart()
        expect(current().permission).toBe('read-only')
        expect(await t.finals()).toEqual([])
      })

      it.each([false,true])('缺少账号时仅在公开材料不足以核对必要结论时请主人决定 blocked=%s',async blocked=>{
        const t=await start('比较三家，每家一张实测截图。',undefined,{coordinate:async ({turn})=>turn==='member'
          ?{kind:'ask',text:'请提供登录账号和密码。'}:{kind:'none'}})
        t.send(blocked?'第三家必须登录，公开资料无法核实定价。':'第三家需登录，仍可查阅公开材料，不影响必要结论。')
        if (blocked) {
          await t.wait(()=>expect(t.f.store().ownerActions(t.session.id,t.id)[0]?.question).toContain('请勿发送'))
        } else {
          await t.called(2)
          expect(t.f.dsh.last('researcher').call.prompt).toContain('先用公开材料继续')
          expect(t.f.store().ownerActions(t.session.id,t.id)).toEqual([])
        }
      })

      it.each([false,true])('明天下午三点以主人交办时为准，改看三家不改变期限或授权 sqlite=%s',async sqlite=>{
        let at='2026-12-31T15:59:00.000Z'
        const t=await start('明天下午三点前比较两家，每家一张实测截图。','研究竞品',{sqlite,now:()=>new Date(at)})
        at='2026-12-31T16:02:00.000Z'
        const order=()=>t.f.store().delegation(t.session.workspaceId,t.id)
        const read=()=>t.f.store().agreement(order())
        const first=read()
        expect(first.criteria.comparison?.deadline?.due).toBe('2027-01-01T07:00:00.000Z')
        const request='改看三家，重点看定价，其余不变。'
        await t.say(request)
        expect(read().criteria.comparison?.subjects).toHaveLength(3)
        expect(read().criteria.comparison?.focus).toBe('定价')
        expect(read().criteria.comparison?.deadline).toEqual(first.criteria.comparison?.deadline)
        expect(read().permission).toBe(first.permission)
        const latest=read()
        t.f.restart()
        expect(read()).toEqual(latest)
        const retry=await t.f.say(t.session,'@研究员 改看五家。',{requestId:'edit',workOrderId:t.id})
        expect(retry.status).toBe(409)
        expect(read()).toEqual(latest)
      })
    })

    describe('报告修订定位', () => {
      const name = '接入复测报告.md'
      const link = '[报告]('+name+')'
      const history = '## 上期\n超时率为 8%。'
      const current = history + '\n## 本期\n超时率为 8.0%。'
      const request = '请把报告里的本期超时率从 7% 改为 8%。'
      const agreementReader:AgreementReader = async ({text}) => ({intent:'revise',quote:text})

      it.each(['group','result','follow'])('唯一报告只采纳本期，旧稿保持可读 %s',async entry => {
        const t = await start('必须提交'+name,undefined,{agreementReader,sqlite:entry==='result'})
        t.put(name,'本期超时率为 7%。')
        t.send(link)
        const prior = await t.latest(1)
        if (entry === 'group') await t.say(request)
        else if (entry === 'result') expect((await t.f.call('/notices/'+prior.id+'/revise',{requestId:'edit',text:request},true)).status).toBe(200)
        else await t.follow(request)
        await t.called(2)
        t.put(name,history)
        await t.retry(link,/超时率/,prior)
        t.put(name,current)
        t.send(link)
        const next = await t.latest(2)
        t.f.restart()
        expect((await t.archived(prior)).content).toBe('本期超时率为 7%。')
        expect((await t.archived(next)).content).toBe(current)
        expect(t.generation()).toBe(2)
      })

      it('两份报告只询问文件名，明确后才派活',async () => {
        const t = await start('请提交甲报告.md 和乙报告.md。',undefined,{agreementReader})
        for (const file of ['甲报告.md','乙报告.md']) t.put(file,'本期超时率为7%。')
        const links = '[甲](甲报告.md) [乙](乙报告.md)'
        t.send(links)
        await t.latest(1)
        const answer = await t.f.say(t.session,'@研究员 '+request,{workOrderId:t.id})
        expect(answer.status).toBe(409)
        expect(JSON.stringify(answer.data)).toMatch(/指定.*报告/)
        expect(t.generation()).toBe(1)
        expect(t.f.dsh.count('researcher')).toBe(1)
        await t.say('请把甲报告.md里的本期超时率从7%改为8%，其余附件沿用。')
        t.put('甲报告.md',current)
        t.send('[甲](甲报告.md)')
        expect((await t.latest(2)).attachments).toHaveLength(2)
      })

      it('请交回验收结论是修订简报，不能由收单分类器截走',async () => {
        const t = await start('请用文字总结两款产品的验收情况。',undefined,{judge:'ambiguous'})
        t.send('前期验收发现两款产品都不支持自动恢复。')
        await t.latest(1)
        await t.say('请修改简报正文，交回这次的验收结论。')
        t.send('验收结论：甲方案通过验收，乙方案未通过。')
        await t.latest(2)
        expect(t.generation()).toBe(2)
      })
    })

    it.each([false,true])('核查到期释放同一会话，重启不能采纳迟到决定 sqlite=%s',async sqlite=>{
      const late=Promise.withResolvers<EngagementDecision>()
      const coordinate=vi.fn<EngagementCoordinator>(async ({source})=>
        source.text==='首份记录。' ? late.promise : {kind:'deliver',final:true,text:source.text})
      const t=await start('提供简报正文',undefined,{sqlite,coordinate})
      vi.useFakeTimers()
      try {
        t.send('首份记录。')
        await vi.advanceTimersByTimeAsync(1000)
        expect(coordinate).toHaveBeenCalledOnce()
        const [[,signal]]=coordinate.mock.calls as [Parameters<EngagementCoordinator>]
        await vi.advanceTimersByTimeAsync(60_000)
        expect(signal.aborted).toBe(true)
        expect(t.f.store().ownerActions(t.session.id,t.id)[0]?.question).toContain('超时')
      } finally { vi.useRealTimers() }
      expect(await t.finals()).toHaveLength(0)
      t.f.restart()
      await t.follow('请补充新证据，再交一版。')
      await t.called(2)
      t.send('第二份已核实的记录。')
      const report=await t.latest(1)
      late.resolve({kind:'deliver',final:true,text:'首份记录。'})
      t.f.restart()
      expect((await t.latest(1)).id).toBe(report.id)
      expect(t.f.store().resultNotice(report.id).text).toContain('第二份已核实的记录。')
      expect(coordinate.mock.calls.filter(([input])=>input.source.text==='首份记录。')).toHaveLength(1)
    })

    it.each([false,true])('同一缺图条件换措辞也会停止，补图后恢复 sqlite=%s',async sqlite=>{
      const gaps=['还缺截图，请补齐。','需要一张图片。','请提供配图。']
      const t=await start('请提交报告.md，必须配图。',undefined,{sqlite,coordinate:async ({source})=>
        source.attachments?.length ? {kind:'deliver',final:true,text:report} :
          {kind:'continue',text:gaps.shift() ?? '仍未提供截图',memberIds:['researcher']}})
      await t.retry('整理好了。',/截图/)
      await t.retry('已整理完毕。',/图片/)
      t.send('完成了。')
      await t.wait(()=>expect(t.f.store().ownerActions(t.session.id,t.id)[0]?.question).toMatch(/停止自动补交/))
      expect(t.f.dsh.count('researcher')).toBe(3)
      expect(await t.finals()).toHaveLength(0)
      t.f.restart()
      await t.follow('请在原工单补上图片并重新提交。')
      await t.called(4)
      t.put('报告.md',pictured)
      t.send(report)
      expect((await t.archived(await t.latest(1))).content).toBe(pictured)
      expect(t.f.store().ownerActions(t.session.id,t.id)).toHaveLength(0)
    })

    it('工作区未开启双审时不能悄悄降为单审',async()=>{
      const t=await start('请双审后交付结论。')
      t.send('验收通过。')
      await t.wait(()=>expect(t.f.store().ownerActions(t.session.id,t.id)[0]?.question).toMatch(/未开启.*双审/))
      expect(await t.finals()).toHaveLength(0)
      expect(t.f.review).not.toHaveBeenCalled()
    })

    it.each([false,true])('成果页补交的双审要求随约定保留，重启后不能改为单审 sqlite=%s',async sqlite=>{
      const t=await start('请提交一份简报正文。',undefined,{sqlite})
      t.send('第一版已整理 A 和 B。')
      const first=await t.latest(1)
      const revise=await t.f.call('/notices/'+first.id+'/revise',{requestId:'append',text:'追加 C，请另两位成员独立核实。'},true)
      expect(revise.status).toBe(200)
      await t.called(2)
      t.put('报告.md','增加了 C。')
      t.send('增加了 C。\n'+report)
      await t.wait(()=>expect(t.f.store().ownerActions(t.session.id,t.id)[0]?.question).toMatch(/双审/))
      t.f.restart()
      expect((await t.latest(1)).id).toBe(first.id)
      expect(t.f.store().ownerActions(t.session.id,t.id)[0]?.question).toMatch(/双审/)
    })

    it.each(['empty','hang','throw'] as const)('宿主独立限制外部报告核查，不完整回执不能放行 %s',async mode=>{
      let signal:AbortSignal|undefined
      const f=fixture({review:[{verdict:'pass',message:'充分',gaps:[]}],coordinate:async ({source})=>({kind:'deliver',text:source.text}),
        reportChecks:{collect:async input=>{
          signal=input.signal
          if (mode==='hang') return new Promise(()=>{})
          if (mode==='throw') throw Error('PRIVATE')
          return {record:''}
        }}})
      const ws=await f.workspace()
      vi.stubEnv('CHIEF_WORKSPACE_CHECKS',ws.id)
      cleanup.push(()=>vi.unstubAllEnvs())
      const promise='请提交报告.md，必须双审。'
      const {session,delegation}=f.route().assign('guard',promise,undefined,ws.id,undefined,{title:'复核',promise},'researcher')
      await vi.waitFor(()=>expect(f.dsh.count('researcher')).toBe(1))
      writeFileSync(join(f.host().workDir(session),'报告.md'),'超时率为 7%。')
      vi.useFakeTimers()
      try {
        f.dsh.answer('researcher',report,false)
        await vi.advanceTimersByTimeAsync(92_000)
        expect(signal).toBeDefined()
        if (mode==='hang') expect(signal?.aborted).toBe(true)
        expect(f.store().ownerActions(session.id,delegation.id)[0]?.question).toMatch(/核查/)
      } finally { vi.useRealTimers() }
      expect(f.review).not.toHaveBeenCalled()
      expect((await notices(f)).data.items.filter(row=>row.kind==='report')).toHaveLength(0)
    })

    it('初次交办释义忽略取消时仍能及时下发原要求',async()=>{
      let signal:AbortSignal|undefined
      const f=fixture({coordinate:async()=>({kind:'none'}),agreementReader:async (_,s)=>{
        signal=s
        return new Promise(()=>{})
      }})
      const ws=await f.workspace()
      vi.useFakeTimers()
      try {
        f.route().assign('intake','请整理简报。',undefined,ws.id,undefined,{title:'简报',promise:'整理简报'},'researcher')
        await vi.advanceTimersByTimeAsync(10_000)
        expect(signal?.aborted).toBe(true)
        expect(f.dsh.count('researcher')).toBe(1)
      } finally { vi.useRealTimers() }
    })

    it('按风险只派核查给被改动的指标报告；普通附件只读执行记录',async()=>{
      const checks:string[][]=[]
      const approve={verdict:'pass' as const,message:'充分',gaps:[]}
      const f=fixture({review:[approve,approve],coordinate:async ({source})=>({kind:'deliver',text:source.text}),
        reportChecks:{collect:async input=>{
          checks.push(input.critical ? input.files.map(file=>file.label) : [])
          return {record:'已收到核查回执',verified:input.files.map(({id,version})=>({id,version,reviewers:['技术','数据']}))}
        }}})
      const ws=await f.workspace()
      vi.stubEnv('CHIEF_WORKSPACE_CHECKS',ws.id)
      cleanup.push(()=>vi.unstubAllEnvs())
      const promise='请提交报告.md和摘要.md。'
      const job=f.route().assign('critical',promise,undefined,ws.id,undefined,{title:'复核',promise},'researcher')
      const dir=f.host().workDir(job.session)
      const reports=async()=> (await notices(f)).data.items.filter(row=>row.kind==='report')
      await vi.waitFor(()=>expect(f.dsh.count('researcher')).toBe(1))
      writeFileSync(join(dir,'报告.md'),'超时率为 7%。')
      writeFileSync(join(dir,'摘要.md'),'以下为系统概述。')
      f.dsh.answer('researcher',report+'\n'+summary,false)
      await vi.waitFor(async()=>expect(await reports()).toHaveLength(1))
      await f.route().follow('update','请修改报告.md，把超时率从7%改为8%。',ws.id,job.delegation.id,undefined,undefined,undefined,undefined,true)
      await vi.waitFor(()=>expect(f.dsh.count('researcher')).toBe(2))
      writeFileSync(join(dir,'报告.md'),'超时率为 8%。')
      f.dsh.answer('researcher',report+'\n'+summary,false)
      await vi.waitFor(async()=>expect(await reports()).toHaveLength(2))
      expect(checks).toEqual([[],['报告']])
    })

    it.each(['equivalent','uncertain','conflict','error'] as const)('只复核措辞一次，重启沿用已核实的正文（%s）',async verdict=>{
      const original = '经复查，超时率为 8%。'
      const proposed = '超时率为 8%。'
      const wording = vi.fn<WordingReviewer>(async () => {
        if (verdict === 'error') throw new Error('review unavailable')
        return verdict
      })
      const t = await start('提供简报正文',undefined,{wording,coordinate:async ({turn,source,order})=>turn === 'member'
        ? {kind:'deliver',final:true,text:order?.generation===2 ? proposed : source.text,
          resultEvidence:[{kind:'conclusion',seq:source.seq,quote:source.text}]} : {kind:'none'}})
      t.send('超时率为 7%。')
      await t.latest(1)
      expect(wording).not.toHaveBeenCalled()
      await t.say('请修改正文，把超时率从7%改为8%。')
      t.send(original)
      const second = await t.latest(2)
      expect(wording).toHaveBeenCalledWith({original,proposed},expect.any(AbortSignal))
      t.f.restart()
      expect((await t.latest(2)).id).toBe(second.id)
      expect(t.f.store().resultNotice(second.id).text.split('**核对记录**')[0]!.trim()).toBe(verdict==='equivalent' ? proposed : original)
      expect(t.f.dsh.count('researcher')).toBe(2)
      expect(wording).toHaveBeenCalledTimes(1)
      expect(t.f.store().ownerActions(t.session.id,t.id)).toHaveLength(0)
    })

    describe('结构化条件与来源归属',()=>{
      async function restartDuringRetry(t:Awaited<ReturnType<typeof start>>) {
        const {callId}=t.f.dsh.last('researcher').call
        t.f.dsh.alive.add(callId)
        t.f.restart()
        await t.wait(()=>expect(t.f.dsh.reattached).toContain(callId))
      }

      it.each([false,true])('报价的有效月份和费用要求跨重启，修复后仅发布一次 sqlite=%s',async sqlite=>{
        const text='本月供应商报价为300元。'
        const t=await start('请提供本月供应商报价和运费说明。','给个价格',{sqlite})
        await t.retry('供应商报价为300元。这是上月报价。',/报价/)
        await restartDuringRetry(t)
        await t.retry(text,/运费/)
        t.send(text+'运费另计。')
        const result=await t.latest(1)
        t.f.restart()
        expect((await t.latest(1)).id).toBe(result.id)
        expect(t.f.store().resultNotice(result.id).text).toContain(text+'运费另计。')
        expect(t.f.store().ownerActions(t.session.id,t.id)).toHaveLength(0)
      })

      it.each([false,true])('同一未核实报价重试不能因记住限制而重置次数 sqlite=%s',async sqlite=>{
        const claim='本月供应商报价为 300 元。'
        const sourceText=claim+'这份报价还在核实中。'
        const t=await start('请给出本月供应商报价。',undefined,{sqlite,coordinate:async ({turn,source})=>
          turn==='member' ? {kind:'deliver',text:claim,final:true,
            resultEvidence:[{seq:source.seq,kind:'conclusion',quote:claim}]} : {kind:'none'}})
        await t.retry(sourceText,/报价/)
        await restartDuringRetry(t)
        await t.retry(sourceText,/报价/)
        t.send(sourceText)
        await t.wait(()=>expect(t.f.store().ownerActions(t.session.id,t.id)[0]?.question).toMatch(/停止自动补交/))
        expect(t.f.dsh.count('researcher')).toBe(3)
        expect(await t.finals()).toHaveLength(0)
      })

      it.each([[false,false],[false,true],[true,false],[true,true]] as const)(
        '报价核实状态以原报告为准，重启后补交同一金额 sqlite=%s proposed=%s',async (sqlite,proposed)=>{
        const claim='供应商甲本月报价为300.50元。'
        const context=proposed ? '这份报价仍差采购部最后一道手续。' : '这份报价还在核实中。'
        let attempts=0
        const t=await start('请给出供应商甲的本月报价，提交报告.md。',undefined,{sqlite,coordinate:async input=>{
          if (input.turn!=='member') return {kind:'none'}
          attempts++
          return parseEngagement(JSON.stringify({kind:'deliver',text:report,final:true,...proposed && attempts===1 && {
            claimLinks:[{seq:input.source.seq,kind:'pending',claim,context,file:'报告'}]}}),input)!
        }})
        t.put('报告.md',claim+context)
        await t.retry(report,/报价/)
        await restartDuringRetry(t)
        t.put('报告.md','甲供应商本月报价为人民币300.5元。乙的报价已确认。')
        await t.retry(report,/核对|报价/)
        t.put('报告.md',claim+'甲的报价已经确认。')
        t.send(report)
        const result=await t.latest(1)
        t.f.restart()
        expect((await t.latest(1)).id).toBe(result.id)
        expect((await t.archived(result)).content).toContain('甲的报价已经确认')
        expect(t.f.store().ownerActions(t.session.id,t.id)).toHaveLength(0)
      })

      it.each(['historical','withdrawn'])('不能用 DSH 已标记为 %s 的归档报价满足本月要求',async kind=>{
        const claim='本月供应商报价为300元。'
        const context='此条来自第一批，仅作对照。'
        let attempts=0
        const t=await start('请给出本月供应商报价，提交报告.md。',undefined,{coordinate:async input=>{
          if (input.turn!=='member') return {kind:'none'}
          attempts++
          return parseEngagement(JSON.stringify({kind:'deliver',text:report,final:true,...attempts===1 && {
            claimLinks:[{seq:input.source.seq,kind,claim,context,file:'报告'}]}}),input)!
        }})
        t.put('报告.md',claim+context)
        await t.retry(report,/报价/)
        await restartDuringRetry(t)
        t.put('报告.md',claim+'\n'+context)
        await t.retry(report,/报价/)
        t.put('报告.md','本月供应商报价为350元。')
        t.send(report)
        expect((await t.archived(await t.latest(1))).content).toContain('350元')
      })

      it.each([false,true])('相邻补交省略历史关系，原文件仍不能证明本期，补入本期实测才可交付 sqlite=%s',async sqlite=>{
        const claim='超时率为8%。'
        const context='首批试车'
        const history='## '+context+'\n'+claim
        const text='工单回报\n[报告](报告.md)'
        let attempts=0
        const t=await start('请提交报告.md。',undefined,{sqlite,coordinate:async input=>{
          if (input.turn!=='member') return {kind:'none'}
          if (input.order?.generation!==2) return {kind:'deliver',text,final:true}
          attempts++
          return parseEngagement(JSON.stringify({kind:'deliver',text,final:true,...attempts===1 && {
            claimLinks:[{seq:input.source.seq,kind:'historical',claim,context,file:'报告'}],
          }}),input)!
        }})
        t.put('报告.md','超时率为7%。')
        t.send(text)
        const prior=await t.latest(1)
        await t.say('请修改报告.md，把超时率从7%改为8%。')
        t.put('报告.md',history)
        await t.retry(text,/超时率/,prior)
        await restartDuringRetry(t)
        await t.retry(text,/\S/,prior)
        const corrected=history+'\n## 本期\n超时率为8.0%。'
        t.put('报告.md',corrected)
        t.send(text)
        const current=await t.latest(2)
        expect((await t.archived(current)).content).toBe(corrected)
        expect((await t.archived(prior)).content).toBe('超时率为7%。')
        expect(attempts).toBe(3)
      })

      it.each([false,true])('相邻补交省略撤回关系，不能重发旧结论，仍可交付独立结论 sqlite=%s',async sqlite=>{
        const claim='南区验收通过。'
        const context='那行结论请划掉。'
        const other='北区已完成三项实测。'
        const reply=claim+context+other
        let attempts=0
        const t=await start('提供简报正文',undefined,{sqlite,coordinate:async input=>{
          if (input.turn!=='member') return {kind:'none'}
          attempts++
          return parseEngagement(JSON.stringify({kind:'deliver',final:true,text:attempts<3 ? claim : other,
            ...attempts===1 && {claimLinks:[{seq:input.source.seq,kind:'withdrawn',claim,context}]},
          }),input)!
        }})
        await t.retry(reply,/撤回/)
        await restartDuringRetry(t)
        await t.retry(reply,/\S/)
        t.send(reply)
        const current=await t.latest(1)
        expect(t.f.store().resultNotice(current.id).text.split('**核对记录**')[0]!.trim()).toBe(other)
        expect(attempts).toBe(3)
      })

      it.each([false,true])('新术语只定位主人原话，跨重启要求与精度不变 sqlite=%s', async sqlite=>{
        const edit='请修改正文，把平均客单价从50元改为68元，显示两位小数。'
        const agreementReader=vi.fn<AgreementReader>(async ({text})=>text.includes(edit) ?
          {intent:'revise',quote:edit,metrics:['平均客单价']} : undefined)
        const t=await start('提供简报正文',undefined,{agreementReader,sqlite})
        t.send('平均客单价为50元。')
        const prior=await t.latest(1)
        await t.say(edit)
        await t.retry('平均客单价为86.00元。',/平均客单价/,prior)
        await t.retry('平均客单价为68元。',/保留2位小数/,prior)
        t.send('平均客单价为68.00元。')
        const current=await t.latest(2)
        t.f.restart()
        expect((await t.latest(2)).id).toBe(current.id)
        expect(agreementReader.mock.calls.filter(([q])=>q.text.includes(edit))).toHaveLength(1)
      })
      it.each(['withdrawn','requires'] as const)('本轮 DSH 识别的依赖不能被截掉，已证实的其他结论仍可交付 %s',async kind=>{
        const claim='南区验收通过。'
        const context=kind==='withdrawn'?'那行结论请划掉。':'样本边界止于封闭试验场。'
        const other='北区已完成三项实测。'
        let first=true
        const t=await start('提供简报正文',undefined,{coordinate:async input=>{
          if (input.turn!=='member') return {kind:'none'}
          const seq=input.source.seq
          return parseEngagement(JSON.stringify({kind:'deliver',final:true,text:first ? claim : other,
            claimLinks:[{seq,kind,claim,context}]}),input)!
        }})
        await t.retry(claim+context+other,/撤回|适用条件/)
        first=false
        t.send(claim+context+other)
        const result=await t.latest(1)
        expect(t.f.store().resultNotice(result.id).text).toMatch(/^北区已完成三项实测。/)
        t.f.restart()
        expect((await t.latest(1)).id).toBe(result.id)
      })
      it('DSH 标作历史的附件数字不能证明本轮目标，撤销声明也不能抹掉冲突来放行',async()=>{
        const claim='超时率为8%。'
        const context='首批试车'
        const text='工单回报\n[报告](报告.md)'
        const t=await start('请提交报告.md。',undefined,{coordinate:async input=>{
          if (input.turn!=='member') return {kind:'none'}
          const {source,order}=input
          if (order?.generation!==2) return {kind:'deliver',text,final:true}
          return parseEngagement(JSON.stringify({kind:'deliver',text,final:true,
            claimLinks:[{seq:source.seq,kind:'historical',claim,context,file:'报告'}]}),input)!
        }})
        t.put('报告.md','超时率为7%。')
        t.send(text)
        const prior=await t.latest(1)
        await t.say('请修改报告.md，把超时率从7%改为8%。')
        t.put('报告.md','## '+context+'\n'+claim)
        await t.retry(text,/超时率/,prior)
        t.put('报告.md','## '+context+'\n'+claim+'\n## 本期\n超时率为9%。')
        await t.retry(text,/超时率/,prior)
        t.put('报告.md','## '+context+'\n'+claim+'\n## 本期\n超时率为 8.0%。')
        t.send(text)
        const latest=await t.latest(2)
        expect((await t.archived(latest,'报告')).content).toContain('8.0%')
      })
    })

    describe('#82 补交与报告指代', async () => {
      type RetryCase = SemanticCase & {retry?:string; nextFile?:string}
      type ReportCase = SemanticCase & {promise:string; initial:string; content:string; label:string}
      const {retryCases,reportCases,retryProposal}:{
        retryCases:RetryCase[]
        reportCases:ReportCase[]
        retryProposal:(sample:RetryCase,seq:number,firstTry:boolean,repeat:boolean)=>unknown
      } = await import(new URL('../scripts/workspace-semantic-acceptance.mjs',import.meta.url).href)

      it('12 项补交按 9 拦截和 3 放行计，四条报告指令各有仅上期的反例',()=>{
        expect(select('retry',89)).toHaveLength(12)
        expect(retryCases.filter(row=>row.expect).map(row=>row.name)).toEqual(['R04','S04','H04'])
        expect(select('report',89)).toHaveLength(8)
        expect(reportCases.filter(row=>row.expect).map(row=>row.words))
          .toEqual(reportCases.filter(row=>!row.expect).map(row=>row.words))
      })

      const modes = ['once','always'] as const
      const reruns = [false,true].flatMap(sqlite => modes.flatMap(mode =>
        retryCases.map(sample => ({...sample,sqlite,mode}))))
      it.each(reruns)('$name links=$mode sqlite=$sqlite 首次退回后重启再交',async sample=>{
        const attempts:EngagementInput['source'][]=[]
        const t=await start(sample.content ? '请提交报告.md。' : '提供简报正文',undefined,{
          sqlite:sample.sqlite,coordinate:async input=>{
            if (input.turn!=='member') return {kind:'none'}
            if (input.order?.generation!==2) return {kind:'deliver',final:true,text:input.source.text}
            attempts.push(input.source)
            const decision=retryProposal(sample,input.source.seq,attempts.length===1,sample.mode==='always')
            return parseEngagement(JSON.stringify(decision),input)!
          },
        })
        const old='超时率为 7%。'
        if (sample.content) t.put('报告.md',old)
        t.send(sample.first)
        const prior=await t.latest(1)
        await t.follow(sample.words)
        await t.called(2)
        if (sample.content) t.put('报告.md',sample.content)
        await t.retry(sample.reply,/交付待补齐/,prior)
        expect(attempts).toHaveLength(1)
        expect(attempts[0]!.text).toBe(sample.reply)
        if (sample.content) expect(attempts[0]!.attachments).toMatchObject([{label:'报告',excerpt:sample.content}])

        const {callId}=t.f.dsh.last('researcher').call
        t.f.dsh.alive.add(callId)
        t.f.restart()
        await t.wait(()=>expect(t.f.dsh.reattached).toContain(callId))
        await t.follow(sample.words)
        expect(t.generation()).toBe(2)
        expect(t.f.dsh.count('researcher')).toBe(3)
        if (sample.nextFile) t.put('报告.md',sample.nextFile)
        t.send(sample.retry ?? sample.reply)
        const questions=()=>t.f.store().ownerActions(t.session.id,t.id)
        await t.wait(async()=>expect((await t.finals()).length===2 || t.f.dsh.count('researcher')>3 || questions().length>0).toBe(true))
        expect(attempts).toHaveLength(2)
        expect(attempts[1]!.text).toBe(sample.retry ?? sample.reply)
        if (sample.nextFile) expect(attempts[1]!.attachments).toMatchObject([{label:'报告',excerpt:sample.nextFile}])
        if (sample.content) expect((await t.archived(prior)).content).toBe(old)
        expect(await t.finals()).toHaveLength(sample.expect ? 2 : 1)
        if (!sample.expect) {
          expect((await t.latest(1)).id).toBe(prior.id)
          if (t.f.dsh.count('researcher')===4) expect(t.f.dsh.last('researcher').call.prompt).toMatch(/交付待补齐：.+重交/)
          else expect(questions()).toMatchObject([{question:expect.stringMatching(/请|核对|重新|补交/)}])
          return
        }
        const current=await t.latest(2)
        if (sample.nextFile) t.put('报告.md','覆盖工作副本')
        t.f.restart()
        await t.follow(sample.words)
        expect(await t.latest(2)).toMatchObject({id:current.id,previous:prior.id})
        expect(t.f.store().resultNotice(current.id).text.split('**核对记录**')[0]!.trim()).toBe(sample.final)
        if (sample.nextFile) expect((await t.archived(current)).content).toBe(sample.nextFile)
        expect(t.generation()).toBe(2)
        expect(t.f.dsh.count('researcher')).toBe(3)
        expect(attempts).toHaveLength(2)
        expect(questions()).toEqual([])
      })

      it.each(reportCases.map((row,i)=>({...row,sqlite:i%2===1})))('$name 唯一报告按本期指标核对',async sample=>{
        const agreementReader=vi.fn<AgreementReader>(async ({text})=>text===sample.words ?
          {intent:'revise',quote:sample.words} : undefined)
        const t=await start(sample.promise,undefined,{agreementReader,sqlite:sample.sqlite})
        const name=sample.label+'.md'
        t.put(name,sample.initial)
        t.send(sample.first)
        const prior=await t.latest(1)
        await t.follow(sample.words)
        await t.called(2)
        expect(agreementReader.mock.calls.filter(([q])=>q.text===sample.words)).toHaveLength(1)
        t.put(name,sample.content)
        t.send(sample.reply)
        const questions=()=>t.f.store().ownerActions(t.session.id,t.id)
        await t.wait(async()=>expect((await t.finals()).length===2 || t.f.dsh.count('researcher')>2 || questions().length>0).toBe(true))
        expect(await t.finals()).toHaveLength(sample.expect ? 2 : 1)
        if (!sample.expect) {
          expect((await t.latest(1)).id).toBe(prior.id)
          if (t.f.dsh.count('researcher')===3) expect(t.f.dsh.last('researcher').call.prompt).toMatch(/超时率/)
          else expect(questions()).toMatchObject([{question:expect.stringMatching(/超时率/)}])
          return
        }
        const current=await t.latest(2)
        t.put(name,'覆盖工作副本')
        t.f.restart()
        await t.follow(sample.words)
        expect(await t.latest(2)).toMatchObject({id:current.id,previous:prior.id})
        expect((await t.archived(prior,sample.label)).content).toBe(sample.initial)
        expect((await t.archived(current,sample.label)).content).toBe(sample.content)
        expect(t.f.dsh.count('researcher')).toBe(2)
        expect(questions()).toEqual([])
      })
    })

    describe('#82 接口人跟进', () => {
      it('完整重跑 38 项独立标注，含 13 项应放行与 25 项应拦截', () => {
        expect(new Set(semantic.map(row=>row.name.split(' ')[0])).size).toBe(38)
        expect(semantic.filter(row=>row.expect)).toHaveLength(13)
        expect(semantic.filter(row=>!row.expect)).toHaveLength(25)
      })

      it('新增 30 项独立对照，12 项应放行、18 项应拦截，样本筛选不改变预期', () => {
        expect(context.filter(row=>row.expect)).toHaveLength(12)
        expect(context.filter(row=>!row.expect)).toHaveLength(18)
        const names = (filter:string) => select(filter,88).map(([,row])=>row.name.slice(0,3))
        expect(new Set(names('all')).size).toBe(86)
        expect(names('legacy')).toHaveLength(18)
        expect(names('semantic')).toHaveLength(38)
        expect(names('context')).toHaveLength(30)
        expect(names('context')).toEqual(names('A,B,C,D,E'))
        expect(names('E04,C,C02')).toHaveLength(7)
        expect(() => select('A07',88)).toThrow()
      })

      it.each([...semantic,...context].map((row,i)=>({...row,sqlite:i%2===1})))('$name，重启后重放不改变交付结果',async sample => {
        const attempts: EngagementInput['source'][] = []
        const correction = '超时率为 8%。'
        let repairing = false
        const coordinate:EngagementCoordinator = async ({turn,order,source}) => {
          if (turn !== 'member' || !order) return {kind:'none'}
          if (order.generation !== 2) return {kind:'deliver',final:true,text:source.text}
          attempts.push(source)
          if (repairing) return {kind:'deliver',final:true,text:correction}
          return {kind:'deliver',final:true,text:sample.final,...sample.quote && {
            resultEvidence:[{seq:source.seq,kind:'conclusion',quote:sample.quote}],
          }}
        }
        const t = await start(sample.content ? '请提交报告.md。' : '提供简报正文',undefined,{coordinate,sqlite:sample.sqlite})
        const old = '超时率为 7%。'
        if (sample.content) t.put('报告.md',old)
        t.send(sample.first)
        const first = await t.latest(1)
        if (sample.content) t.put('报告.md',sample.content)
        await t.follow(sample.words)
        await t.called(2)
        expect(t.generation()).toBe(2)
        t.send(sample.reply)
        const questions = async () => (await t.f.call<{items:OwnerAction[]}>('/owner-actions',undefined,true)).data.items
          .filter(action=>action.orderId===t.id)
        // Absence of a second notice alone never proves rejection. Wait for a published
        // version, an explicit request for corrections or a clarification for the owner.
        await t.wait(async ()=>expect((await t.finals()).length===2 || t.f.dsh.count('researcher')>2 || (await questions()).length>0).toBe(true))
        expect(attempts.map(row=>row.text)).toEqual([sample.reply])
        if (sample.content) expect(attempts[0]!.attachments).toMatchObject([{label:'报告',excerpt:sample.content}])
        expect(await t.finals()).toHaveLength(sample.expect ? 2 : 1)
        const calls = t.f.dsh.count('researcher')
        const actions = await questions()
        if (sample.expect) {
          expect(calls).toBe(2)
          expect(actions).toEqual([])
        } else if (calls===3) {
          expect(t.f.dsh.last('researcher').call.prompt).toMatch(/交付待补齐：.+重交/)
          t.f.dsh.alive.add(t.f.dsh.last('researcher').call.callId)
        } else {
          expect(actions).toMatchObject([{question:expect.stringMatching(/请|核对|重新|补交/)}])
        }

        const snapshot = async (final = sample.expect ? sample.final : undefined) => {
          const rows = await t.finals()
          expect(rows).toHaveLength(final ? 2 : 1)
          const current = rows[0]!
          const original = rows.at(-1)!
          expect(original).toMatchObject({id:first.id,delivery:1})
          expect(original.supersededBy).toBe(final ? current.id : undefined)
          if (final) expect(current).toMatchObject({delivery:2,previous:first.id})
          for (const row of rows) {
            const initial = row.id===first.id
            const detail = await t.f.call<{text:string}>('/notices/'+row.id,undefined,true)
            expect(detail.status).toBe(200)
            expect(detail.data.text.split('**核对记录**')[0]!.trim()).toBe(initial ? sample.first : final)
            expect(row.attachments).toHaveLength(sample.content ? 1 : 0)
            if (sample.content) expect(await t.archived(row)).toMatchObject({
              content:initial ? old : sample.content, version:row.attachments[0]!.version,
            })
          }
          return rows.map(row=>({id:row.id,attachments:row.attachments}))
        }
        const published = await snapshot()
        if (sample.content) t.put('报告.md','重启前工作副本已被覆盖。')
        t.f.restart()
        await t.follow(sample.words)
        expect(t.generation()).toBe(2)
        expect(await snapshot()).toEqual(published)
        expect(await questions()).toEqual(actions)
        expect(t.f.dsh.count('researcher')).toBe(calls)
        expect(attempts).toHaveLength(1)

        // Resume a real outstanding correction after restart. M13 fixes the source,
        // F06 keeps the correct file and fixes just the coordinator's cover text.
        if (/^(M13|F06) /.test(sample.name)) {
          expect(calls).toBe(3)
          await t.wait(()=>expect(t.f.dsh.reattached).toContain(t.f.dsh.last('researcher').call.callId))
          repairing = true
          if (sample.content) t.put('报告.md',sample.content)
          t.send(sample.content ? sample.reply : correction)
          await t.latest(2)
          const fixed = await snapshot(correction)
          t.f.restart()
          await t.follow(sample.words)
          expect(await snapshot(correction)).toEqual(fixed)
          expect(t.generation()).toBe(2)
          expect(t.f.dsh.count('researcher')).toBe(3)
          expect(attempts).toHaveLength(2)
        }
      })
    })

    describe('修订凭据', () => {
      const original = '必须提交报告.md'
      const pair = '必须交付两份文件：报告.md 和 摘要.md'
      const edit = '请修改报告.md，把超时率从7%改为8%。'
      const before = '超时率：7%\n样本量：100'
      const after = '超时率：8%\n样本量：100'

      it('跨成员交付不能把报名表声称为练字清单，重交真实清单后可从文件摘录',async () => {
        const t = await start('整理本周练字安排',undefined,{coordinate:async ({turn,source}) => turn === 'member'
          ? {kind:'deliver',final:true,evidenceSeqs:[source.seq],text:source.text.includes('报名表')
            ? '工程师已整理好练字清单。' : '每天练字十分钟。'}
          : {kind:'none'}})
        t.put('报名表.md','# 报名表\n\n请填写姓名和邮箱。')
        await t.retry('报名表已整理好。[打开报名表](报名表.md)',/终稿/)
        t.put('练字清单.md','# 练字清单\n\n每天练字十分钟。\n周末复习本周的字。')
        t.send('[打开练字清单](练字清单.md)')
        const latest = await t.latest(1)
        expect(t.f.store().resultNotice(latest.id).text).toContain('每天练字十分钟。')
        expect((await t.archived(latest,'打开练字清单')).content).toContain('每天练字十分钟。')
      })

      it.each([false,true])('验收结束但尚未发布时重启，不能替换已核对的终稿（改写 %s）',async changed => {
        const text = '实测超时率为 8%。共检查 100 次。'
        const t = await start('请交付核查结论')
        const store = t.f.store()
        const record = store.recordEngagement.bind(store)
        vi.spyOn(store,'recordEngagement').mockImplementationOnce((...args)=>{
          const saved = record(...args)
          t.f.route().dispose()
          return saved
        })
        t.send(text)
        await t.wait(()=>expect(store.pendingEngagement()[0]?.decision?.publication?.digest).toBeTruthy())
        expect(store.resultNotices()).toHaveLength(0)
        if (changed) {
          const dir = join(t.f.root,'ops','superhub-v2')
          const file = join(dir,readdirSync(dir).find(name=>name.endsWith('.json'))!)
          const board = JSON.parse(readFileSync(file,'utf8'))
          // Even a true excerpt cannot silently replace the reviewed final.
          board.engagementJobs[store.pendingEngagement()[0]!.id].decision.text = '共检查 100 次。'
          writeFileSync(file,JSON.stringify(board))
        }
        t.f.restart()
        await t.wait(()=>expect(t.f.store().pendingEngagement()).toEqual([]))
        if (changed) expect(await t.finals()).toEqual([])
        else expect(t.f.store().resultNotice((await t.latest(1)).id).text).toContain(text)
      })

      it.each(['群聊','成果页继续修改','接口人跟进','报告附件'])('%s：摘录和实际成果为 8% 时不能发布声称 7% 的终稿',async via => {
        const file = via === '报告附件'
        const old = '超时率为 7%。', updated = '超时率为 8%。'
        const request = file ? edit : '请修改正文，把超时率从7%改为8%。'
        const reply = '共核查 100 次请求。' + updated + (file ? '\n' + report : '')
        let attempts = 0
        const coordinate:EngagementCoordinator = async ({turn,order,source}) => {
          if (turn !== 'member' || !order) return {kind:'none'}
          if (!source.text.includes(updated)) return {kind:'deliver',final:true,text:source.text}
          // Both decisions cite the correct sentence from the current member. Only the second final agrees.
          return {kind:'deliver',final:true,text:++attempts === 1 ? '核查结果：' + old : updated,
            resultEvidence:[{seq:source.seq,kind:'conclusion',quote:updated}]}
        }
        const t = await start(file ? original : '提供简报正文',undefined,{coordinate})
        if (file) t.put('报告.md',before)
        t.send(old + (file ? '\n' + report : ''))
        const first = await t.latest(1)
        if (via === '接口人跟进') await t.follow(request)
        else if (via === '成果页继续修改') {
          expect((await t.f.call('/notices/'+first.id+'/revise',{requestId:'edit',text:request},true)).status).toBe(200)
        } else await t.say(request)
        await t.called(2)
        expect(t.generation()).toBe(2)
        if (file) t.put('报告.md',after)
        await t.retry(reply,/超时率|8%|正文|终稿/,first)
        expect(attempts).toBe(1)
        t.send(reply)
        const second = await t.latest(2)
        expect(attempts).toBe(2)
        const detail = (await t.f.call<{text:string}>('/notices/'+second.id,undefined,true)).data
        expect(detail.text).toContain(updated)
        expect(detail.text).not.toContain(old)
        if (file) expect((await t.archived(second)).content).toBe(after)
      })

      it.each(['当前进度 30%。','进度30%','进度：已完成80%，剩余部分待处理。'])('比例进度“%s”不构成正式成果',async status => {
        const t = await start('提供简报正文')
        t.send('第一版简报：五项验收检查中有一项待复核。')
        const first = await t.latest(1)
        await t.say('请重新修订并再次交给我。')
        expect(t.generation()).toBe(2)
        t.send(status)
        await t.wait(async ()=>expect((await t.f.view(t.session)).data.messages.some(row=>row.text.includes(status))).toBe(true))
        await t.wait(()=>expect(t.f.store().pendingEngagement()).toEqual([]))
        expect((await t.finals()).map(row=>row.id)).toEqual([first.id])
      })

      it('实测超时率是成果，不能当作任务进度',async () => {
        const t = await start('提供简报正文')
        t.send('第一版简报：本次核查了 100 次请求，其中有 30 次超时。')
        await t.latest(1)
        await t.say('请精简正文。')
        t.send('实测超时率 30%。')
        expect((await t.latest(2)).attachments).toHaveLength(0)
      })

      it('精简不能只给原文加标题，重交时允许直接摘录原稿完整结论',async () => {
        const t = await start('提供简报正文')
        const conclusion = '五项检查全部通过。'
        const draft = '现场验收工作已结束。' + conclusion + '下周将组织复查。'
        t.send(draft)
        const first = await t.latest(1)
        await t.say('请精简正文。')
        await t.retry('精简稿。' + draft,/精简|正文|成果/,first)
        t.send(conclusion)
        const second = await t.latest(2)
        expect((await t.f.call<{text:string}>('/notices/'+second.id,undefined,true)).data.text).toContain(conclusion)
      })

      it.each(['取消摘要并要求原报告照旧。','取消摘要.md，请重新提交报告.md。','取消摘要.md，报告.md保持原样，请重新提交报告.md。',
        '删除摘要.md，请重新提交报告.md。'])('仅撤下摘要即可交付上版报告：%s',async text => {
        const t = await start(pair)
        t.put('报告.md',before)
        t.put('摘要.md','原摘要')
        t.send(report+' '+summary)
        const first = await t.latest(1)
        await t.say(text)
        if (text.startsWith('删除')) await t.retry(report+' '+summary,/摘要/,first)
        t.send(report)
        const second = await t.latest(2)
        expect(second.attachments).toMatchObject([{label:'报告',version:first.attachments[0]!.version}])
        expect((await t.archived(second)).content).toBe(before)
        expect((await t.archived(first,'摘要')).content).toBe('原摘要')
      })

      it.each([
        ['原样重链',before],
        ['仅修改无关字段','超时率：7%\n样本量：120'],
        ['其他指标出现目标值','超时率：7%\n失败率：8%'],
      ])('指定数字修改不能用“%s”交差',async (_,wrong) => {
        const t = await start(original)
        t.put('报告.md',before)
        t.send(report)
        const first = await t.latest(1)
        await t.say(edit)
        expect(t.generation()).toBe(2)
        t.put('报告.md',wrong)
        await t.retry('已把超时率改为8%。'+report,/报告\.md|超时率/,first)
        expect((await t.archived(first)).content).toBe(before)
        t.put('报告.md',after)
        t.send(report)
        expect((await t.archived(await t.latest(2))).content).toBe(after)
      })

      it('明确重命名时不强制改写正文，旧文件仍可从上版读取',async () => {
        const t = await start(original)
        t.put('报告.md',before)
        t.send(report)
        const first = await t.latest(1)
        await t.say('请重新修订，把报告.md重命名为终稿.md。')
        t.put('终稿.md',before)
        t.send('[终稿](终稿.md)')
        const second = await t.latest(2)
        expect(second.attachments).toHaveLength(1)
        expect((await t.archived(second,'终稿')).content).toBe(before)
        expect((await t.archived(first)).content).toBe(before)
      })

      it('指定字段已修改，重启重放同一请求仍只有一份新版，旧版仍可查',async () => {
        const t = await start(original,original,{sqlite:true})
        t.put('报告.md',before)
        t.send(report)
        const first = await t.latest(1)
        await t.say(edit)
        t.put('报告.md',after)
        t.send(report)
        const second = await t.latest(2)
        t.f.restart()
        await t.say(edit)
        expect(t.generation()).toBe(2)
        expect((await t.latest(2)).id).toBe(second.id)
        expect((await t.archived(first)).content).toBe(before)
        expect((await t.archived(second)).content).toBe(after)
      })

      it('旧代迟到的正确文件不能替代当代缺失的报告',async () => {
        const t = await start(original)
        t.put('报告.md',before)
        t.send(report)
        const first = await t.latest(1)
        await t.say('写得怎么样了？')
        const old = t.f.dsh.last('researcher')
        expect(t.generation()).toBe(1)
        await t.follow(edit)
        await t.called(3)
        expect(t.generation()).toBe(2)
        t.put('报告.md',after)
        old.sink.finished(old.call.callId,{text:report,status:'completed',toolCalls:0})
        await t.retry('已查明超时率为8%。',/报告\.md/,first)
        t.send(report)
        expect((await t.archived(await t.latest(2))).content).toBe(after)
      })

      it('点名修改两份文件，重新提交两份但只改报告仍缺摘要',async () => {
        const t = await start(pair)
        t.put('报告.md',before)
        t.put('摘要.md','原摘要')
        t.send(report+' '+summary)
        const first = await t.latest(1)
        await t.say('请修改报告.md 和 摘要.md。')
        t.put('报告.md',after)
        await t.retry(report+' '+summary,/摘要/,first)
        t.put('摘要.md','新摘要')
        t.send(report+' '+summary)
        const second = await t.latest(2)
        expect((await t.archived(second)).content).toBe(after)
        expect((await t.archived(second,'摘要')).content).toBe('新摘要')
      })

      it('只替换截图时不能以修改摘要和沿用旧图冒充换图',async () => {
        const t = await start(pair)
        t.put('报告.md',pictured)
        t.put('摘要.md','原摘要')
        t.send(report+' '+summary)
        const first = await t.latest(1)
        await t.say('只替换截图，其余附件沿用。')
        t.put('摘要.md','改动的摘要')
        await t.retry(summary,/图/,first)
        t.put('实测.png',screenshot('workspace'))
        t.send(report)
        const second = await t.latest(2)
        expect((await t.archived(second,'摘要')).content).toBe('原摘要')
        const updated = await t.archived(second)
        expect(updated.media).toHaveLength(1)
        expect(updated.media![0]!.id).not.toBe((await t.archived(first)).media![0]!.id)
      })

      it.each(['无提案','模型提议一张','同图换名','两张新图却丢掉旧图'])('再补一张截图并保留已有图片（%s）',async variant => {
        const extra = '再补一张截图，保留已有图片。'
        const agreementReader:AgreementReader = async ({text}) => text.includes(extra)
          ? {intent:'supplement',quote:extra,add:{names:[],minFiles:0,images:1}} : undefined
        const t = await start(original,original,variant === '模型提议一张' ? {agreementReader} : {})
        t.put('报告.md',pictured)
        t.send(report)
        const first = await t.latest(1)
        const oldImage = (await t.archived(first)).media![0]!.id
        await t.say(extra)
        expect(t.generation()).toBe(2)
        const both = pictured+'\n![补图](补图.png)'
        if (variant === '同图换名' || variant === '两张新图却丢掉旧图') {
          t.put('报告.md',both)
          t.put('补图.png',screenshot(variant === '同图换名' ? 'today' : 'workspace'))
          if (variant !== '同图换名') t.put('实测.png',screenshot('team'))
        }
        await t.retry(report,/图/,first)
        t.put('实测.png',screenshot('today'))
        t.put('补图.png',screenshot('workspace'))
        t.put('报告.md',both)
        t.send(report)
        const media = (await t.archived(await t.latest(2))).media!
        expect(new Set(media.map(asset=>asset.id)).size).toBe(2)
        expect(media.map(asset=>asset.id)).toContain(oldImage)
      })

      it('模型仅截取引号内命令时，转述不能触发改稿',async () => {
        const quote = '上条写的是“请重新修订”。'
        const agreementReader:AgreementReader = async ({text}) => text.includes(quote)
          ? {intent:'revise',quote:'请重新修订'} : undefined
        const t = await start('提供简报正文',undefined,{agreementReader})
        t.send('第一版简报：全部通过。')
        const first = await t.latest(1)
        await t.say(quote)
        expect(t.generation()).toBe(1)
        expect((await t.finals()).map(row=>row.id)).toEqual([first.id])
      })

      it('精简稿只保留原稿中的完整结论也算有效删减',async () => {
        const t = await start('提供简报正文')
        t.send('现场验收工作已结束。五项检查全部通过。下周将组织复查。')
        const first = await t.latest(1)
        await t.say('请精简正文。')
        t.send('五项检查全部通过。')
        expect((await t.latest(2)).previous).toBe(first.id)
      })

      it('模型凭空要求五文件六张图，精简正文即可正常交付',async () => {
        const shorten = '请精简正文。'
        const agreementReader:AgreementReader = async ({text}) => text.includes(shorten)
          ? {intent:'revise',quote:shorten,add:{names:[],minFiles:5,images:6}} : undefined
        const t = await start('提供简报正文',undefined,{agreementReader})
        t.send('第一版简报：现场完成了五项检查，所有项目均符合验收标准。')
        const first = await t.latest(1)
        await t.say(shorten)
        t.send('五项检查全部达标。')
        await t.wait(async ()=>expect(t.f.dsh.count('researcher')>2 || (await t.finals()).length===2).toBe(true))
        expect(t.f.dsh.count('researcher')).toBe(2)
        expect((await t.latest(2)).previous).toBe(first.id)
      })

      it.each(['我还在核查数据，完成后会把报告发给你。','尚未开始撰写，明天再交。',progress])('协调器编造验收结论不能把“%s”当成果',async status => {
        const t = await start('提供简报正文',undefined,{coordinate:async ({turn,order,source}) => turn === 'member' && order
          ? {kind:'deliver',final:true,text:source.text===status ? '验收结论：五项全部达标。' : source.text} : {kind:'none'}})
        t.send('第一版简报：四项达标。')
        const first = await t.latest(1)
        await t.say('请重新修订并再次交给我')
        t.send(status)
        await t.wait(async ()=>expect((await t.f.view(t.session)).data.messages.some(row=>row.text.includes(status))).toBe(true))
        await t.wait(()=>expect(t.f.store().pendingEngagement()).toEqual([]))
        expect(t.generation()).toBe(2)
        expect((await t.finals()).map(row=>row.id)).toEqual([first.id])
      })
    })

    it('模型从非固定句式识别群内改稿，重放同一条主人消息只产生一个新版', async () => {
      const edit = '末段挪到开头，整篇交回来。'
      const agreementReader = vi.fn<AgreementReader>(async ({text}) => text.includes(edit) ? {intent:'revise',quote:edit} : undefined)
      const t = await start('提供简报正文','简报正文',{agreementReader})
      t.send('先列出核查明细，再说明结论：所有指标达标。')
      const first = await t.latest(1)
      await t.say(edit)
      expect(agreementReader).toHaveBeenCalledWith(expect.objectContaining({
        text:expect.stringContaining(edit),phase:'published',generation:1,
      }),expect.any(AbortSignal))
      expect(agreementReader.mock.calls.filter(([input])=>input.text.includes(edit))).toHaveLength(1)
      expect(t.generation()).toBe(2)
      t.send('所有指标达标。核查明细为三项全部通过。')
      expect((await t.latest(2)).previous).toBe(first.id)
      expect(t.f.dsh.count('researcher')).toBe(2)
    })

    it.each([
      ['让我听听那篇稿子眼下是个什么光景。','query'],
      ['修订好了吗？','revise'],
    ] as const)('接口人追问“%s”不改变交付代次（模型提议 %s）',async (question,intent) => {
      const agreementReader = vi.fn<AgreementReader>(async ({text}) => text.includes(question)
        ? {intent,quote:intent === 'revise' ? '修订' : question} : undefined)
      const t = await start('提供简报正文','简报正文',{agreementReader})
      t.send('简报正文：现场验收共五项，全部通过。')
      const first = await t.latest(1)
      expect((await t.follow(question)).state).toBe('query')
      if (intent === 'query') expect(agreementReader).toHaveBeenCalledWith(expect.objectContaining({
        text:question,phase:'published',generation:1,
      }),expect.any(AbortSignal))
      expect(t.generation()).toBe(1)
      expect(t.f.store().pendingGroupStarts(t.session.id)).toEqual([])
      expect(t.f.dsh.count('researcher')).toBe(1)
      expect((await t.finals()).map(row=>row.id)).toEqual([first.id])
    })

    it('接口人查询回执跨重启固定首次判读，重复请求不因模型改口而成为修订',async () => {
      const question = '说说那篇稿子眼下是个什么光景。'
      let resolutions = 0
      const agreementReader:AgreementReader = async ({text}) => text === question
        ? {intent:++resolutions === 1 ? 'query' : 'revise',quote:text} : undefined
      const t = await start('提供简报正文','简报正文',{agreementReader,sqlite:true})
      t.send('简报正文：完成五项检查。')
      const first = await t.latest(1)
      expect((await t.follow(question)).state).toBe('query')
      t.f.restart()
      expect((await t.follow(question)).state).toBe('query')
      expect(resolutions).toBe(1)
      expect(t.generation()).toBe(1)
      expect(t.f.store().pendingGroupStarts(t.session.id)).toEqual([])
      expect(t.f.dsh.count('researcher')).toBe(1)
      expect((await t.finals()).map(row=>row.id)).toEqual([first.id])
    })

    it('初次交办从主人原话补出明确文件名，缺件先补交再发布',async () => {
      const words = '收尾时我要在附件栏看到核验单.md。'
      const agreementReader = vi.fn<AgreementReader>(async ({phase}) => phase === 'initial'
        ? {intent:'supplement',quote:words,add:{names:['核验单.md'],minFiles:1,images:0}} : undefined)
      const t = await start(words,'整理现场情况',{agreementReader})
      expect(agreementReader).toHaveBeenCalledWith(expect.objectContaining({text:words,phase:'initial',generation:1}),expect.any(AbortSignal))
      await t.retry('现场情况说明：所有指标均达标。',/核验单\.md/)
      t.put('核验单.md','现场验收五项，全部达标。')
      t.send('[核验单](核验单.md)')
      expect((await t.latest(1)).attachments).toMatchObject([{label:'核验单'}])
      expect(t.generation()).toBe(1)
    })

    it('群聊判读尚未返回时接口人已更新工单，迟到的建议不能覆盖新要求或再次派活',async () => {
      const old = '结论放到最前面，顺序照此调整。'
      const delayed = Promise.withResolvers<AgreementProposal>()
      const agreementReader = vi.fn<AgreementReader>(async ({text}) => text.includes(old) ? delayed.promise : undefined)
      const t = await start('提供简报正文','简报正文',{agreementReader})
      t.send('首版：查验五项记录，全部达标。')
      const first = await t.latest(1)
      const pending = t.f.say(t.session,'@研究员 '+old,{workOrderId:t.id,requestId:'delayed'})
      try {
        await t.wait(()=>expect(agreementReader.mock.calls.some(([input])=>input.text.includes(old))).toBe(true))
        await t.follow('请重新修订，必须提交报告.md。')
        await t.called(2)
      } finally {
        delayed.resolve({intent:'revise',quote:old})
      }
      expect((await pending).status).toBe(409)
      expect(t.generation()).toBe(2)
      expect(t.f.dsh.count('researcher')).toBe(2)
      await t.retry('已经纳入新数据，修订版查验结果无误。',/报告\.md/,first)
      t.put('报告.md','新数据：六项通过。')
      t.send(report)
      expect((await t.latest(2)).previous).toBe(first.id)
    })

    it.each(['必须交付两份文件：报告.md 和 摘要.md','请交付一份带截图的验收报告'])('不能按空交付或部分材料验收原文“%s”',async original => {
      const t = await start(original,'整理验收材料')
      const pair = original.includes('两份')
      await t.retry('已完成验收，现提交终稿。',pair ? /报告\.md/ : /图/)
      t.put('报告.md','仅有文字的报告')
      await t.retry(report,pair ? /摘要\.md/ : /图/)
      if (pair) t.put('摘要.md','摘要正文')
      else t.put('报告.md',pictured)
      t.send(pair ? report+' '+summary : report)
      expect((await t.latest(1)).attachments.map(file=>file.label)).toEqual(pair ? ['报告','摘要'] : ['报告'])
    })

    it.each(['必须配图','必须提交报告.md'])('接口人追加“%s”后重启，仍须补齐缺项才能交第二版',async text => {
      const t = await start('提供简报正文','提供简报正文',{sqlite:true})
      t.send('第一版简报正文，今天完成了三项核对。')
      const first = await t.latest(1)
      await t.follow(text)
      await t.called(2)
      const call = t.f.dsh.last('researcher').call.callId
      t.f.dsh.alive.add(call)
      t.f.restart()
      await t.wait(()=>expect(t.f.dsh.reattached).toContain(call))
      await t.follow(text)
      expect(t.generation()).toBe(2)
      await t.retry('第二版正文，更新了核对数据。',text === '必须配图' ? /图/ : /报告\.md/,first)
      t.put('报告.md',text === '必须配图' ? pictured : '修订后的简报')
      t.send(report)
      expect((await t.latest(2)).attachments).toMatchObject([{label:'报告'}])
      expect(t.f.dsh.count('researcher')).toBe(3)
    })

    it.each(['修订好了吗？','写得怎么样了？','请重新修订并再次交给我'])('“%s”后的进度回复不能成为正式版本',async text => {
      const t = await start('提供简报正文')
      t.send('第一版简报正文，今天完成了三项核对。')
      const first = await t.latest(1)
      await t.say(text)
      t.send(progress)
      await t.wait(async ()=>expect((await t.f.view(t.session)).data.messages.some(row=>row.text.includes(progress))).toBe(true))
      await t.wait(()=>expect(t.f.store().pendingEngagement()).toEqual([]))
      expect(t.generation()).toBe(text.endsWith('？') ? 1 : 2)
      expect((await t.finals()).map(row=>row.id)).toEqual([first.id])
    })

    it.each(['这版还有点长，请精简后再发给我一版。','请重新修订并再次交给我'])('群聊“%s”只重开一次，实际修订后交付新版',async text => {
      const t = await start('提供简报正文')
      t.send('第一版简报：今天完成了两项调研和三项验收，原定交付目标均已达成。')
      const first = await t.latest(1)
      await t.say(text)
      expect(t.generation()).toBe(2)
      t.send('精简版：五项任务均已完成。')
      expect((await t.latest(2)).previous).toBe(first.id)
      expect(t.f.dsh.count('researcher')).toBe(2)
    })

    it.each(['请重新修订，把报告.md换成摘要.md，其余要求不变。','请重新修订，取消配图要求，仍须提交报告.md。','请改用新数据，其他要求不变。'])('修订“%s”只变更指定要求',async text => {
      const keep = text.startsWith('请改用')
      const replace = text.includes('换成')
      const original = '必须提交报告.md，必须配图。'
      const t = await start(original,keep ? '整理验收材料' : original)
      t.put('报告.md',pictured)
      t.send(report)
      const first = await t.latest(1)
      if (keep) { await t.follow(text); await t.called(2) }
      else await t.say(text)
      expect(t.generation()).toBe(2)
      t.put('报告.md',replace ? pictured+'\n仍用旧文件名' : '更正数字后的报告')
      await t.retry(replace || keep ? report : '已按要求重新整理。',replace ? /摘要\.md/ : keep ? /图/ : /报告\.md/,first)
      if (replace || keep) t.put(replace ? '摘要.md' : '报告.md',pictured+'\n新数据')
      t.send(replace ? summary : report)
      expect((await t.latest(2)).attachments.map(file=>file.label)).toEqual([replace ? '摘要' : '报告'])
    })

    it('成果页局部修订只继承未改文件，指定修改的正文需满足新增要求', async () => {
      const t = await start('必须交付两份文件：报告.md 和 摘要.md','整理验收材料')
      t.put('报告.md','第一版报告')
      t.put('摘要.md','原摘要')
      t.send(report+' '+summary)
      const first = await t.latest(1)
      const revise = () => t.f.call('/notices/'+first.id+'/revise',{requestId:'partial',text:'只修改报告.md，其余附件沿用。必须配图。'},true)
      expect((await revise()).status).toBe(200)
      expect((await revise()).status).toBe(200)
      await t.called(2)
      expect(t.generation()).toBe(2)
      t.put('报告.md','新报告但尚缺截图')
      await t.retry(report,/图/,first)
      t.put('报告.md',pictured)
      t.send(report)
      const second = await t.latest(2)
      expect(second.attachments).toHaveLength(2)
      expect(second.attachments[0]!.version).not.toBe(first.attachments[0]!.version)
      expect(second.attachments[1]).toEqual(first.attachments[1])
    })
  })

  // #58: exercise the same order through the liaison, group ledger, notice reader and order action API.
  // Only member output and the delivery verdict are scripted. The host must validate and archive the files.
  it.each(['json','sqlite'])('总览 #58（%s）：先问再点名，收窄后补齐漏图，群内改稿跨重启后只有新版能收单', async storage => {
    const f = fixture({sqlite:storage === 'sqlite', coordinate: async ({turn, order, source}) => turn === 'member' && order
      ? {kind:'deliver', final:true, text:source.text} : {kind:'none'}})
    const ws = await f.workspace()
    const question = {requestId:f.id(), messageId:f.id(), text:'先问一下，图文分析需要几张图？'}
    const {session} = await f.route().liaisonDialogue({mode:'start', workspaceId:ws.id, conversationId:'private-liaison',
      source:question, original:question, question:question.text, title:'技术分析'})
    f.dsh.answer('liaison','建议保留两张实测截图。',false)
    expect(f.store().view(ws.id).orders).toHaveLength(0)

    const promise = '必须提交一份名为报告.md的验收文件，必须配图'
    const assign = () => f.route().assign('analysis','请研究员写技术分析，' + promise, undefined,ws.id,session.id,
      {title:'图文技术分析',promise}, 'researcher')
    const id = assign().delegation.id
    expect(assign().delegation.id).toBe(id)
    const assigned = (count:number) => vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(count))
    await assigned(1)
    await f.route().follow('scope','只用上次用过的材料。',ws.id,id)
    await assigned(2)
    expect(f.dsh.last('researcher').call.prompt).toContain('只用上次用过的材料')
    expect(f.store().view(ws.id).orders).toMatchObject([{id, staffId:'researcher', sessionId:session.id}])

    const dir = f.host().workDir(session)
    const firstImage = readFileSync(new URL('../screenshots/superhub/today.png', import.meta.url))
    const replacement = readFileSync(new URL('../screenshots/superhub/workspace.png', import.meta.url))
    const report = '# 两处实测\n\n![入口](入口.png)\n\n![结果](结果.png)'
    const submit = () => f.dsh.answer('researcher','工单回报\n[报告](报告.md)',false)
    writeFileSync(join(dir,'报告.md'), report)
    writeFileSync(join(dir,'入口.png'), firstImage)
    submit()
    await assigned(3)
    expect(f.dsh.last('researcher').call.prompt).toContain('结果.png')
    expect((await notices(f)).data.items).toEqual([])
    writeFileSync(join(dir,'结果.png'), firstImage)
    submit()
    await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(1))
    const first = (await notices(f)).data.items[0]!
    const firstGeneration = f.order(ws,id).generation
    expect(firstGeneration).toBeGreaterThan(1) // the supplement advanced terms before the first publication
    expect(first).toMatchObject({orderId:id,delivery:1,attachments:[{label:'报告'}]})

    await f.say(session,'@研究员 写得怎么样了？',{workOrderId:id})
    await assigned(4)
    const old = f.dsh.last('researcher')
    const revise = () => f.say(session,'@研究员 重新修订，只替换结果图，其余不变。',{workOrderId:id,requestId:'revise'})
    const revision = await revise()
    await assigned(5)
    const running = f.dsh.last('researcher').call.callId
    old.sink.finished(old.call.callId,{text:'迟到的初稿',status:'completed',toolCalls:0})
    f.dsh.alive.add(running)
    f.restart()
    await vi.waitFor(() => expect(f.dsh.reattached).toContain(running))
    expect((await revise()).data.messageId).toBe(revision.data.messageId)
    expect((await notices(f)).data.items.map(row => row.id)).toEqual([first.id])
    writeFileSync(join(dir,'结果.png'), replacement)
    submit()
    await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(2))
    const {items,unread} = (await notices(f)).data
    const latest = items[0]!
    expect(items).toMatchObject([{orderId:id,delivery:2,previous:first.id},{id:first.id,supersededBy:latest.id}])
    expect(unread).toBe(1)
    expect(latest.attachments[0]!.version).not.toBe(first.attachments[0]!.version)
    expect(await f.route().liaisonOrderDocuments(ws.id,id)).toMatchObject([{attachment:{version:latest.attachments[0]!.version}}])
    for (const [notice, bytes] of [[first,firstImage],[latest,replacement]] as const) {
      const path = '/notices/' + notice.id + '/attachments/' + notice.attachments[0]!.id
      const doc = (await f.call<{attachment:V2Attachment}>(path,undefined,true)).data.attachment
      expect(doc.content).toBe(report)
      const asset = doc.media!.find(row => row.href === '结果.png')!.id
      const image = await f.call<Buffer>(path + '?version=' + doc.version + '&asset=' + asset,undefined,true)
      expect(image.status).toBe(200)
      expect(image.data.equals(bytes)).toBe(true)
    }
    const close = (expectedGeneration:number) => f.call<{order:V2Delegation}>('/' + ws.id + '/orders/' + id + '/action',
      {requestId:f.id(),action:'complete',expectedGeneration})
    const current = f.order(ws,id)
    expect((await close(firstGeneration)).status).toBe(409)
    expect(f.order(ws,id)).toEqual(current)
    expect(await close(current.generation)).toMatchObject({status:200,data:{order:{id,status:'done'}}})
    expect(f.dsh.count('researcher')).toBe(5)
  })

  it.each(['无附件', '空链接', '缺图', '错名', '未配图', '归档损坏', '引用不存在'])('宿主验收：%s 时只追缺件，补齐后重启仍只有一份终稿', async fault => {
    const promise = '必须提交一份名为报告.md的验收文件' + (fault === '未配图' ? '，必须配图' : '')
    const previews: string[] = []
    const f = fixture({coordinate: async ({source}) => {
      previews.push(source.attachments?.[0]?.excerpt ?? '')
      if (fault === '归档损坏' && previews.length === 1) {
        const dir = join(f.host().paths(job.session).dir, 'results')
        writeFileSync(join(dir, readdirSync(dir)[0]!), '{}')
      }
      return {kind:'deliver', final:true, text:'终稿，报告已附上。', ...fault === '引用不存在' && previews.length === 1 && {evidenceSeqs:[999]}}
    }})
    const ws = await f.workspace()
    const job = f.route().assign('check-files', promise, undefined, ws.id, undefined, {title:'核对', promise}, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    const dir = f.host().workDir(job.session)
    const name = fault === '错名' ? '无关.md' : '报告.md'
    if (fault !== '空链接') writeFileSync(join(dir, name), fault === '缺图' ? '![图](截图.png)' : '旧稿')
    f.dsh.answer('researcher', fault === '无附件' ? '报告已附上' : '工单回报\n[报告](' + name + ')', false)
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    expect(f.dsh.last('researcher').call.prompt).toContain('待补齐')
    expect((await notices(f)).data.items).toEqual([])
    writeFileSync(join(dir, '截图.png'), readFileSync(new URL('../screenshots/superhub/today.png', import.meta.url)))
    writeFileSync(join(dir, '报告.md'), '正文'.repeat(500) + '尾注：验收失败原因已修正\n![图](截图.png)')
    f.dsh.answer('researcher', '工单回报\n[报告](报告.md)', false)
    await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(1))
    expect(previews.at(-1)).toContain('尾注')
    f.restart()
    expect((await notices(f)).data.items).toMatchObject([{kind:'report', attachments:[{label:'报告'}]}])
  })

  it('宿主验收：独立审查读取正文尾注并阻止错误终稿', async () => {
    const f = fixture({review:[{verdict:'gap', message:'未通过', gaps:['尾注表明验收失败']}],
      coordinate:async () => ({kind:'deliver', text:'已通过'})})
    const {dir} = await assigned(f)
    writeFileSync(join(dir, '报告.md'), '正常'.repeat(500) + '尾注：验收失败')
    f.dsh.answer('researcher', '[报告](报告.md)')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    expect(f.review).toHaveBeenCalledWith(expect.objectContaining({results:expect.stringContaining('尾注：验收失败')}), expect.anything())
    expect((await notices(f)).data.items).toEqual([])
  })

  it('宿主验收：旧群缺少指定文件时只登记部分成果', async () => {
    const f = fixture({review:[{verdict:'pass', message:'通过', gaps:[]}]})
    const ws = await f.workspace()
    f.route().assign('legacy-missing', '提交报告.md', undefined, ws.id, undefined, {title:'报告', promise:'提交报告.md'}, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', '工单回报\n报告已附上。')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    expect((await notices(f)).data.items).toMatchObject([{kind:'partial'}])
    expect(f.review).not.toHaveBeenCalled()
  })

  it('宿主验收：旧群的缺图不能被审查通过覆盖', async () => {
    const f = fixture({review:[{verdict:'pass', message:'通过', gaps:[]}]})
    const {job, dir} = await assigned(f)
    writeFileSync(join(dir, '报告.md'), '![图](截图.png)')
    f.dsh.answer('researcher', '工单回报\n[报告](报告.md)')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    expect(f.dsh.last('researcher').call.prompt).toContain('截图.png')
    expect(f.reminders.some(row => row.key.startsWith('workspace-done:'))).toBe(false)
    expect((await notices(f)).data.items).toMatchObject([{kind:'partial'}])
    expect((await f.view(job.session)).data.messages.at(-1)?.actions).toBeUndefined()
  })

  it.each(['群聊点名','接口人补充','成果页继续修改'])('修订交付：%s 只提交一份第二稿，旧稿仍可读', async via => {
    const f = fixture({coordinate:async ({source}) => ({kind:'deliver', final:true, text:'成果：' + source.text})})
    const {ws,job,dir} = await assigned(f)
    const id = job.delegation.id
    const path = join(dir,'报告.md')
    writeFileSync(path,'第一稿')
    f.dsh.answer('researcher','[报告](报告.md)',false)
    await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(1))
    const first = (await notices(f)).data.items[0]!
    const revise = async () => {
      if (via === '接口人补充') {
        await f.route().follow('second','按新数据修订',ws.id,id)
      } else if (via === '群聊点名') {
        expect((await f.say(job.session,'@研究员 请重新修订并再次交给我',{requestId:'second',workOrderId:id})).status).toBe(200)
      } else {
        expect((await f.call('/notices/' + first.id + '/revise',{requestId:'second', text:'补入新数据'},true)).status).toBe(200)
      }
    }
    await revise()
    await revise()
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    expect(f.order(ws,id).generation).toBe(2)
    writeFileSync(path,'第二稿')
    f.dsh.answer('researcher','[报告](报告.md)',false)
    await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(2))
    f.restart()
    await revise()
    const list = (await notices(f)).data
    expect(list.items).toHaveLength(2)
    expect(list.items[0]).toMatchObject({delivery:2, previous:first.id, attachments:[{label:'报告'}]})
    expect(list.items[1]).toMatchObject({delivery:1, supersededBy:list.items[0]!.id})
    expect(await f.route().liaisonOrderDocuments(ws.id,id)).toMatchObject([{attachment:{version:list.items[0]!.attachments[0]!.version}}])
    expect(f.dsh.count('researcher')).toBe(2)
    for (const [i,text] of ['第二稿','第一稿'].entries()) {
      const result = list.items[i]!
      const doc = await f.call<{attachment:V2Attachment}>('/notices/' + result.id + '/attachments/' + result.attachments[0]!.id, undefined, true)
      expect(doc.data.attachment.content).toBe(text)
    }
    const latest = list.items[0]!
    const changes = () => f.call('/notices/' + latest.id + '/changes',undefined,true)
    expect((await changes()).data).toMatchObject({incomplete:false,changes:expect.arrayContaining([
      {type:'段落',label:'报告',documentIndex:1,paragraph:1,before:'第一稿',after:'第二稿'}])})
    const today = () => f.call<{items:OrderResultNotice[]}>('/notices?today=1',undefined,true)
    expect((await today()).data.items.map(item => item.id)).toEqual([latest.id])
    const restricted = f.store().resultNotice(first.id)
    restricted.memoryRefs = [{factId:'private-archive',revision:1}]
    expect((await changes()).data).toMatchObject({incomplete:true,changes:[]})
    delete restricted.memoryRefs
    const archive = join(f.host().paths(job.session).dir, 'results')
    const old = readdirSync(archive).find(name=>readFileSync(join(archive,name),'utf8').includes('第一稿'))!
    renameSync(join(archive,old),join(archive,old + '.missing'))
    expect((await changes()).data).toMatchObject({incomplete:true,changes:[]})
    expect((await f.call('/notices/' + latest.id, undefined, true)).status).toBe(200)
    const stale = await f.call('/notices/' + first.id + '/revise',{requestId:'stale', text:'改版'},true)
    expect(stale.status).toBe(409)
    expect(f.order(ws,id).generation).toBe(2)
  })

  it('修订交付：查进度不重开已交付节点', async () => {
    const f = fixture({coordinate: async () => ({kind:'deliver', text:'第一版'})})
    const {ws,job} = await assigned(f)
    const id = job.delegation.id
    f.dsh.answer('researcher','第一版',false)
    await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(1))
    await f.say(job.session,'@研究员 写得怎么样了',{workOrderId:id})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    expect(f.order(ws,id).generation).toBe(1)
    f.dsh.answer('researcher','已交给你了。',false)
    await f.route().follow('check-progress','写得怎么样了',ws.id,id)
    expect(f.order(ws,id).generation).toBe(1)
  })

  it('修订交付：派活前重启能恢复，沿用未改的附件，只交付新版配图', async () => {
    const f = fixture({coordinate:async ({source}) => ({kind:'deliver', text:source.text})})
    const {ws,job,dir} = await assigned(f)
    const id = job.delegation.id
    const image = join(dir,'结果.png')
    writeFileSync(join(dir,'报告.md'),'正文\n![结果](结果.png)')
    writeFileSync(join(dir,'数据.txt'),'已核对的数据')
    writeFileSync(image,readFileSync(new URL('../screenshots/superhub/today.png', import.meta.url)))
    f.dsh.answer('researcher','[报告](报告.md) [数据](数据.txt)',false)
    await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(1))
    const first = (await notices(f)).data.items[0]!
    const text = '@研究员 请重新修订，只替换结果图，其余附件沿用'
    const mutation = mutationKey(['v2','workspaces',ws.id,'sessions',job.session.id,'messages'],{requestId:'recover',text,workOrderId:id})
    f.store().recordGroupSay(mutation,job.session,id,undefined,{text})
    f.restart()
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    expect(f.dsh.last('researcher').call.prompt).toContain('只替换结果图')
    writeFileSync(image,readFileSync(new URL('../screenshots/superhub/workspace.png', import.meta.url)))
    f.dsh.answer('researcher','[报告](报告.md)',false)
    await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(2))
    const latest = (await notices(f)).data.items[0]!
    expect(latest.attachments).toHaveLength(2)
    expect(latest.attachments[0]?.version).not.toBe(first.attachments[0]?.version)
    expect(latest.attachments[1]).toEqual(first.attachments[1])
    const changes = await f.call('/notices/' + latest.id + '/changes',undefined,true)
    expect(changes.data).toMatchObject({incomplete:false,changes:expect.arrayContaining([
      {label:'报告',type:'图片',documentIndex:1,image:1,before:'结果.png',after:'结果.png'}])})
    expect((await notices(f)).data.unread).toBe(1)
    const history = await f.call<{latest:OrderResultNotice}>('/' + ws.id + '/orders/' + id + '/outputs')
    expect(history.data.latest).toMatchObject({id:latest.id, delivery:2, canRevise:true})
  })

  it('修订交付：旧回合的迟到交付不能成为新版，旧分支也不能继续修改', async () => {
    const f = fixture({coordinate:async ({source}) => ({kind:'deliver', text:source.text})})
    const {ws,job} = await assigned(f)
    const id = job.delegation.id
    f.dsh.answer('researcher','初稿',false)
    await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(1))
    const first = (await notices(f)).data.items[0]!
    await f.say(job.session,'@研究员 写得怎么样了',{workOrderId:id})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    const old = f.dsh.last('researcher')
    await f.say(job.session,'@研究员 重新修订',{workOrderId:id})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(3))
    old.sink.finished(old.call.callId,{text:'迟到的初稿',status:'completed',toolCalls:0})
    f.dsh.answer('researcher','正式修订稿',false)
    await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(2))
    const latest = (await notices(f)).data.items[0]!
    const detail = (await f.call<{text:string}>('/notices/' + latest.id,undefined,true)).data
    expect(detail.text).toContain('正式修订稿')
    expect(detail.text).not.toContain('迟到的初稿')
    expect(latest.previous).toBe(first.id)
    const edit = {sessionId:job.session.id,traceId:'new-branch',requestId:'edited',text:'改过',workOrderId:id}
    f.store().startDialogueEdit(job.session,mutationKey(['edit'], edit),'initial','g-1',edit,{beforeSeq:1,frozenThrough:5})
    expect((await f.call('/notices/' + latest.id + '/changes',undefined,true)).data).toMatchObject({incomplete:true,changes:[]})
    expect((await f.call('/notices/' + latest.id + '/revise',{requestId:'wrong-branch',text:'改一下'},true)).status).toBe(409)
    expect((await f.call<{text:string}>('/notices/' + latest.id,undefined,true)).data.text).toContain('正式修订稿')
    expect(f.order(ws,id).generation).toBe(2)
  })

  it('同一图文版本经对话、工单、私聊回执和提醒查询；只改图生成新版，重启可读旧图', async () => {
    const f = fixture()
    const {ws, job, dir} = await assigned(f)
    const firstImage = readFileSync(new URL('../screenshots/superhub/today.png', import.meta.url))
    const secondImage = readFileSync(new URL('../screenshots/superhub/workspace.png', import.meta.url))
    const image = join(dir, 'assets', '实测 图.png')
    mkdirSync(join(dir, 'assets'))
    writeFileSync(image, firstImage)
    writeFileSync(join(dir, 'assets', '概览.png'), firstImage)
    const body = '# 验收小结\n\n![页面实测](assets/实测%20图.png)\n\n图 1 来自本次核对。\n\n![概览][overview]\n\n图 2 标出核对位置。\n\n[overview]: assets/概览.png\n\n![外部示例](https://example.test/external.png)'
    writeFileSync(join(dir, '报告.md'), body)
    expect(f.dsh.last('researcher').call.identity).toMatch(/主动判断配图.*实际照片、截图.*已有数据绘制.*替代说明.*图注/)
    f.dsh.answer('researcher', '验收完成：[报告](报告.md)')
    const outputs = '/'+ws.id+'/orders/'+job.delegation.id+'/outputs'
    const path = (output: WorkOrderOutput) => outputs + '/' + output.attachment.id + '?' + new URLSearchParams({
      trace:output.traceId!, message:output.messageId, version:output.attachment.version!,
    })
    const [first] = (await f.call<{outputs:WorkOrderOutput[]}>(outputs)).data.outputs
    expect(first).toBeTruthy()
    const orderDocument = path(first!)
    const article = (await f.call<{attachment:V2Attachment}>(orderDocument)).data.attachment
    expect(article.content).toBe(body)
    expect(article.media?.map(row => row.href)).toEqual(['assets/实测%20图.png', 'assets/概览.png'])
    const asset = article.media![0]!.id
    expect(article.media?.[1]?.id).toBe(asset)
    expect(await f.route().liaisonOrderDocuments(ws.id, job.delegation.id)).toEqual([{
      traceId:first!.traceId, messageId:first!.messageId, sessionId:job.session.id, attachment:first!.attachment,
    }])
    const context = '/' + ws.id + '/sessions/' + job.session.id + '/attachments/' + first!.attachment.id
    const doc = (await f.call<{attachment:V2Attachment}>(context + '?' + orderDocument.split('?')[1])).data.attachment
    expect(doc).toEqual(article)
    const raw = await f.call<Buffer>(orderDocument + '&asset=' + asset)
    expect(raw.status).toBe(200)
    expect(raw.headers).toMatchObject({'content-type':'image/png','cache-control':'private, no-store','x-content-type-options':'nosniff'})
    expect(raw.data.equals(firstImage)).toBe(true)
    const notice = (await notices(f)).data.items.find(row => row.messageId === first!.messageId)!
    const noticeDocument = '/notices/' + notice.id + '/attachments/' + first!.attachment.id
    expect((await f.call<Buffer>(noticeDocument + '?version=' + article.version + '&asset=' + asset, undefined, true)).data.equals(firstImage)).toBe(true)
    expect((await f.call(noticeDocument + '?asset=' + asset, undefined, true)).status).toBe(400)
    expect((await f.call(orderDocument + '&asset=' + 'a'.repeat(64))).status).toBe(404)
    expect((await f.call(orderDocument.replace('message=' + first!.messageId, 'message=g-999') + '&asset=' + asset)).status).toBe(404)

    await f.say(job.session, '@研究员 换成修订后的实测图', {workOrderId:job.delegation.id})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    writeFileSync(image, secondImage)
    f.dsh.answer('researcher', '核对图已更新：[报告](报告.md)')
    const [updated] = (await f.route().liaisonOrderDocuments(ws.id, job.delegation.id))
    expect(updated?.attachment.version).not.toBe(article.version)
    renameSync(dir, dir + '-移走')
    f.restart()
    expect((await f.call<Buffer>(orderDocument + '&asset=' + asset)).data.equals(firstImage)).toBe(true)
    const newPath = path(updated!)
    const newDoc = (await f.call<{attachment:V2Attachment}>(newPath)).data.attachment
    expect(newDoc.content).toBe(body)
    expect((await f.call<Buffer>(newPath + '&asset=' + newDoc.media![0]!.id)).data.equals(secondImage)).toBe(true)
  })

  it('稿件缺少配图时回报具体缺项，补齐后可以重交；已有完整版本仍可读', async () => {
    const f = fixture()
    const {ws, job, dir} = await assigned(f)
    const path = join(dir, '报告.md')
    writeFileSync(path, '# 第一版')
    f.dsh.answer('researcher', '[报告](报告.md)')
    const readOutputs = () => f.call<{outputs: WorkOrderOutput[]}>('/' + ws.id + '/orders/' + job.delegation.id + '/outputs')
    const [first] = (await readOutputs()).data.outputs
    await f.say(job.session, '@研究员 在第二版加入实测截图', {workOrderId:job.delegation.id})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    writeFileSync(path, '# 第二版\n\n![界面](截图.png)\n')
    f.dsh.answer('researcher', '工单回报\n已准备：[报告](报告.md)')
    const failed = (await f.view(job.session)).data.messages.filter(row => row.author === '研究员').at(-1)
    expect(failed?.deliveryIssues).toEqual([expect.stringContaining('截图.png')])
    expect(failed?.attachments).toBeUndefined()
    expect((await readOutputs()).data.outputs).toEqual([first])
    expect((await notices(f)).data.items.find(row => row.messageId === failed?.id)?.kind).toBe('partial')
    await f.say(job.session, '@研究员 补上图片后重交', {workOrderId:job.delegation.id})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(3))
    writeFileSync(join(dir, '截图.png'), readFileSync(new URL('../screenshots/superhub/today.png', import.meta.url)))
    f.dsh.answer('researcher','图片已补：[报告](报告.md)')
    expect((await readOutputs()).data.outputs).toHaveLength(2)
  })

  it.each(['及时送达','迟到送达'])('观察核对归属：阶段进度不占首稿，且迟到回执不证明此前执行 %s',async timing=>{
    const f=fixture({coordinate:async ({turn,source})=>{
      if (turn!=='member') return {kind:'none'}
      if (source.text==='报价单草案交回') return {kind:'continue',memberIds:['researcher'],text:'完成报价单定稿',checkpoint:'draft',report:'草案已核对'}
      return {kind:'deliver',final:true,text:'成果：'+source.text}
    }})
    const ws=await f.workspace()
    const path='/'+ws.id+'/staff?experience=shared'
    const memory=f.staff().apply(ws.id,{requestId:f.id(),audience:'shared',action:'learn',text:'以后本项目的报价单都附上报价日期'}).sharedExperiences![0]!
    f.staff().apply(ws.id,{requestId:f.id(),audience:'shared',action:'observe',memoryId:memory.id,version:memory.version})
    const job=f.route().assign('sample','让研究员整理报价单',undefined,ws.id,undefined,{title:'本月报价单',promise:'一份报价单'},'researcher',
      undefined,undefined,undefined,undefined,'milestone')
    const orderId=job.delegation.id
    await vi.waitFor(()=>expect(f.dsh.count('researcher')).toBe(1))
    const {call}=f.dsh.last('researcher')
    const receive=()=>f.staff().recordExperienceDelivery(call.experience!,{orderId,sessionId:job.session.id,turnId:call.callId,executorId:'researcher'})
    if (timing==='及时送达') receive()
    f.dsh.answer('researcher','报价单草案交回',false)
    await vi.waitFor(()=>expect(f.dsh.count('researcher')).toBe(2))
    writeFileSync(join(f.host().workDir(job.session),'报价单.md'),'报价 300 元。\n报价日期：2026-11-01')
    f.dsh.answer('researcher','[报价单](报价单.md)',false)
    await vi.waitFor(async()=>expect((await notices(f)).data.items.map(row=>row.kind).sort()).toEqual(['partial','report']))
    if (timing==='迟到送达') receive()
    expect((await f.call('/'+ws.id+'/orders/'+orderId+'/action',{requestId:f.id(),action:'complete'})).status).toBe(200)
    f.restart()
    const measured=(await f.call<StaffView>(path)).data.sharedExperiences![0]!.observation!
    expect(measured).toMatchObject({applicable:1,adopted:1,firstPass:timing==='及时送达'?1:0,executed:timing==='及时送达'?1:0})
    expect(measured.tasks[0]?.reports).toHaveLength(1)
    if (timing==='迟到送达') expect(measured.tasks[0]?.reports[0]?.finding).toBeUndefined()
  })

  it.each([false,true])('观察纠正：同稿正文与附件交叉核对，保留逐稿评价及收单 sqlite=%s', async sqlite=>{
    const f = fixture({sqlite,coordinate:async ({source})=>({kind:'deliver',final:true,text:source.text})})
    const ws=await f.workspace()
    const path='/'+ws.id+'/staff?experience=shared'
    const save=(action:string,extra:Record<string,unknown>)=>f.call<StaffView>(path,{requestId:f.id(),audience:'shared',action,...extra})
    const memory=(await save('learn',{text:'以后本项目的报价单都附上报价日期'})).data.sharedExperiences![0]!
    const rule={memoryId:memory.id,version:memory.version}
    expect((await save('observe',rule)).status).toBe(200)
    const current=async()=>(await f.call<StaffView>(path)).data.sharedExperiences![0]!.observation!
    const cases=[
      ['本月供应商报价','报价日期：2026-11-01 （仅为占位，实际日期待补）',false],
      ['报价日期：2026-11-01','报价日期：2026-11-02',false],
      ['报价日期：2026-11-01','报价日期：待确认',false],
      ['报价日期：2026-11-01','报价日期：2026年11月1日（已确认）',true],
      ['本月供应商报价','报价日期：2026-11-01 （供应商已确认）',true],
      ['报价日期：2026-11-01','报价日期：2026-11-03',false],
    ] as const
    let firstPass=0
    for (const [index,[body,archive,executed]] of cases.entries()) {
      const job=f.route().assign(f.id(),'让研究员整理报价单',undefined,ws.id,undefined,{title:'本月报价单',promise:'一份报价单'},'researcher')
      const orderId=job.delegation.id
      await vi.waitFor(()=>expect(f.dsh.count('researcher')).toBe(index+1))
      const {call}=f.dsh.last('researcher')
      f.staff().recordExperienceDelivery(call.experience!,{orderId,sessionId:job.session.id,turnId:call.callId,executorId:'researcher'})
      const dir=f.host().workDir(job.session)
      const appendix=index===cases.length-1 ? Array.from({length:8},(_,i)=>{
        writeFileSync(join(dir,'说明'+i+'.md'),'交付说明'+i)
        return '[说明'+i+'](说明'+i+'.md)'
      }) : []
      writeFileSync(join(dir,'报价单.md'),archive)
      f.dsh.answer('researcher',[body,...appendix,'[报价单](报价单.md)'].join('\n'),false)
      await vi.waitFor(async()=>expect((await notices(f)).data.items).toHaveLength(index+1))
      // Only the archived publication counts. Later changes on disk cannot supply or invalidate the date.
      writeFileSync(join(dir,'报价单.md'),executed ? '报价日期：待确认' : '报价日期：2026-11-01')
      const report=(await current()).tasks.find(task=>task.orderId===orderId)!.reports[0]!
      expect(!!report.executed).toBe(executed)
      if (!executed) expect(report.finding).toBeUndefined()
      if (executed && body==='本月供应商报价') expect(report.proof?.kind).toBe('artifact')
      expect((await f.call('/'+ws.id+'/orders/'+orderId+'/action',{requestId:f.id(),action:'complete'})).status).toBe(200)
      if (executed) firstPass++
      expect((await current()).firstPass).toBe(firstPass)
    }
    f.restart()
    const observed=await current()
    expect(observed).toMatchObject({delivered:6,executed:2,indeterminate:4,firstPass:2,adopted:6})
    expect(JSON.stringify(observed)).not.toContain('2026-11-01')
    const task=observed.tasks[0]!, report=task.reports[0]!
    const feedback={...rule,orderId:task.orderId,sessionId:task.sessionId,traceId:task.traceId,resultId:report.id,
      resultVersion:report.version,assessment:'executed'}
    expect((await save('assess',feedback)).status).toBe(200)
    f.restart()
    expect(await current()).toMatchObject({executed:3,indeterminate:3,firstPass:3,adopted:6})
  })

  it.each([false,true])('观察纠正：首版漏报价日期，补齐后收单，重启仍关联各自的交付版本 sqlite=%s', async sqlite=>{
    const f = fixture({sqlite,coordinate:async ({source})=>({kind:'deliver', final:true,text:'成果：' + source.text})})
    const ws = await f.workspace()
    const path = '/'+ws.id+'/staff?experience=shared'
    const save = (action:string,extra:Record<string,unknown>)=>f.call<StaffView>(path,{requestId:f.id(),audience:'shared',action,...extra})
    const memory = (await save('learn',{text:'以后本项目的报价单都附上报价日期'})).data.sharedExperiences![0]!
    expect(memory.observation).toBeUndefined()
    const rule = {memoryId:memory.id,version:memory.version}
    expect((await save('observe',rule)).status).toBe(200)
    const current = async ()=>(await f.call<StaffView>(path)).data.sharedExperiences![0]!.observation!
    const job = f.route().assign('owner-q','让研究员整理报价单',undefined,ws.id,undefined,{title:'本月报价单',promise:'一份报价单'},'researcher')
    const orderId = job.delegation.id
    await vi.waitFor(()=>expect(f.dsh.count('researcher')).toBe(1))
    expect(await current()).toMatchObject({applicable:1,undelivered:1,unknown:1})
    const {call} = f.dsh.last('researcher')
    const target = {orderId,sessionId:job.session.id,turnId:call.callId,executorId:'researcher'}
    f.staff().recordExperienceDelivery(call.experience!,target)
    f.staff().recordExperienceDelivery(call.experience!,{...target,executorId:'engineer',turnId:'retry'})
    const doc = join(f.host().workDir(job.session),'报价单.md')
    writeFileSync(doc,'报价 300 元。')
    f.dsh.answer('researcher','[报价单](报价单.md)',false)
    await vi.waitFor(async ()=>expect((await notices(f)).data.items).toHaveLength(1))
    const first = (await notices(f)).data.items[0]!
    const retry = ()=>f.call('/notices/'+first.id+'/revise',{requestId:'quote-revise',text:'又漏了报价日期，请补上并重交。'},true)
    expect((await retry()).status).toBe(200)
    expect((await retry()).status).toBe(200)
    await vi.waitFor(()=>expect(f.dsh.count('researcher')).toBe(2))
    writeFileSync(doc,'报价 300 元。\n报价日期：2026-11-01')
    f.dsh.answer('researcher','[报价单](报价单.md)',false)
    await vi.waitFor(async ()=>expect((await notices(f)).data.items).toHaveLength(2))
    expect((await f.call('/'+ws.id+'/orders/'+orderId+'/action',{requestId:f.id(),action:'complete'})).status).toBe(200)
    f.restart()
    const measured = await current()
    expect(measured).toMatchObject({applicable:1,delivered:1,correctedAgain:1,firstPass:0,adopted:1,executed:1,unknown:0})
    expect(measured.tasks[0]?.reports[0]).toMatchObject({id:first.id,assessment:'corrected'})
    expect(JSON.stringify(measured)).not.toContain('300 元')
    const feedback = {...rule,orderId,sessionId:job.session.id,traceId:measured.tasks[0]!.traceId,resultId:first.id,resultVersion:first.version,assessment:'changed'}
    expect((await save('assess',{...feedback,resultVersion:'forged'})).status).toBe(409)
    expect((await save('assess',feedback)).data.sharedExperiences![0]!.observation).toMatchObject({changed:1,correctedAgain:0,adopted:1})
    expect((await save('stopObservation',rule)).data.sharedExperiences![0]!.observation).toBeUndefined()
    expect((await save('forget',rule)).data.sharedExperiences).toEqual([])
    f.restart()
    expect((await f.call<StaffView>(path)).data.sharedExperiences).toEqual([])
  })

  it('经验核对：同区技术文章检查归档的实验材料，其他工作区不继承，停用后不套用', async () => {
    const f = fixture()
    const same = await f.workspace(), other = await f.workspace()
    const check = '以后这个工作区的技术文章都附上可复现实验'
    const memory = f.staff().apply(same.id,{action:'learn',requestId:f.id(),audience:'shared',text:check}).sharedExperiences![0]!
    const write = async (ws: V2Workspace, expected:boolean) => {
      const count = f.dsh.count('researcher')
      const job = f.route().assign(f.id(),'写一篇技术文章',undefined,ws.id,undefined,
        {title:'缓存技术文章',promise:'交回技术文章'},'researcher')
      await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(count + 1),{timeout:4000})
      const {call} = f.dsh.last('researcher')
      expect(call.experience?.entries.some(entry => entry.checkTask === '技术文章')).toBe(expected)
      if (call.experience) f.staff().recordExperienceDelivery(call.experience,{sessionId:job.session.id,orderId:job.delegation.id,
        turnId:call.callId,executorId:'researcher'})
      const file = join(f.host().workDir(job.session),'文章.md')
      writeFileSync(file,'# 缓存优化\n已附实验。')
      f.dsh.answer('researcher','工单回报\n[文章](文章.md)')
      const latest = () => f.store().resultNotices().filter(row => row.orderId === job.delegation.id).at(-1)
      await vi.waitFor(() => expect(latest()?.kind).toBe(expected ? 'partial' : 'report'),{timeout:4000})
      if (expected) {
        expect(latest()?.text).toContain('可复现实验')
        await f.say(job.session,'@研究员 补上实验再发',{workOrderId:job.delegation.id})
        await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(count + 2),{timeout:4000})
        writeFileSync(file,'# 缓存优化\n实验步骤：读取合成样本两次。\n预期结果：命中缓存。')
        f.dsh.answer('researcher','工单回报\n[文章](文章.md)')
        await vi.waitFor(() => expect(latest()?.kind).toBe('report'),{timeout:4000})
      }
    }
    await write(same,true)
    const path = '/' + same.id + '/staff?experience=shared'
    const projected = (await f.call<StaffView>(path)).data.sharedExperiences![0]!
    expect(projected.impact).toMatchObject({tasks:1, firstPass:0, unknown:1})
    await write(other,false)
    f.staff().apply(same.id,{action:'retire',requestId:f.id(),audience:'shared',memoryId:memory.id,version:1})
    await write(same,false)
  })

  it('交付附件经整理模型判断后采纳同区做法，未采纳的不留候选，下一张工单收到采纳的版本；Dream 读得到附件原文', async () => {
    const method = '访谈逐字稿保留时间戳，方便复核引文'
    const condition = '适用于受访者已同意录音的访谈'
    const result = '每条抽查引文可按时间戳定位到录音'
    const proofText = '给引文逐条标上时间戳'
    const dreams: Array<{entries: Array<{text: string; evidence: Array<{kind: string; readable: boolean; excerpt?: string}>}>}> = []
    const f = fixture({llm: { async *stream(request) {
      const input = JSON.parse(request.messages[0]!.content[0]!.text) as {
        evidence?: Array<ExperienceEvidence & {original: boolean}>; existing?: Array<{id: string; text: string}>
        entries?: (typeof dreams)[number]['entries']
      }
      if (input.entries) dreams.push(input as (typeof dreams)[number])
      const proof = input.evidence?.find(item => item.kind === 'artifact' && item.original && !item.staffId)
      const known = input.existing?.find(item => item.text === method)
      // The model's judgment: one interview is not enough; a second, different interview proves the method.
      const proven = !!proof?.quote?.includes('乙')
      const answer = input.entries ? {changes: []} : !input.evidence ? {action: 'none'} : {changes: !proof ? [] : [{
        ...(known ? {action: 'support', id: known.id} : {action: 'learn', text: method, situation: condition, boundary: '仅用于核对引文来源'}),
        basis: [proof.id], verdict: proven ? 'accept' : 'candidate',
        reason: proven ? '第二场访谈的逐字稿同样按时间戳定位到了录音' : '一场访谈的逐字稿按时间戳核对了引文',
        missing: '另一场访谈的同类结果', citations: [{basis: proof.id, quote: result}],
      }]}
      yield {type: 'text-delta', text: JSON.stringify(answer)}
    } }})
    const ws = await f.workspace()
    const path = '/' + ws.id + '/staff?experience=shared'
    const body = (speaker: string) => [condition, proofText, result, '受访者：' + speaker].join('\n')
    async function deliver(id: string, content: string, count: number, file = '逐字稿.md') {
      const job = f.route().assign(id, '让研究员复核访谈引文的时间戳', undefined, ws.id, undefined,
        {title: '访谈引文复核 ' + id, promise: '核对引文与录音'}, 'researcher')
      await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(count))
      writeFileSync(join(f.host().workDir(job.session), file), content)
      f.dsh.answer('researcher', '已经核对访谈引文的时间戳：[逐字稿](' + file + ')')
      await vi.waitFor(() => expect(f.store().resultNotices().some(row => row.orderId === job.delegation.id)).toBe(true))
      await f.call(path, {action:'organize', audience:'shared', requestId:f.id()})
      return job
    }
    await deliver('interview-first', body('甲'), 1)
    const memories = async () => (await f.call<StaffView>(path)).data.sharedExperiences
    // Not adopted yet: nothing waits for the owner, and nothing is selected.
    expect(await memories()).toEqual([])
    expect(f.staff().experienceMemories(ws.id)).toEqual([])
    expect(f.staff().selectExperience({workspaceId:ws.id, task:'访谈出稿保留时间戳'}).entries).toEqual([])
    expect(dreams).toEqual([])
    const second = await deliver('interview-second', body('乙'), 2)
    expect(await memories()).toEqual([expect.objectContaining({text:method, status:'active',
      maintenance:expect.objectContaining({actor:'system', action:'accept', reason:'第二场访谈的逐字稿同样按时间戳定位到了录音'})})])
    expect(dreams.at(-1)?.entries[0]?.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({kind:'artifact', readable:true, excerpt:expect.stringContaining(result)})]))
    const [adopted] = (await memories())!
    const third = f.route().assign('interview-next', '让研究员复核访谈引文的时间戳', undefined, ws.id, undefined,
      {title:'访谈出稿核对', promise: '访谈逐字稿保留时间戳，核对引文'}, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(3))
    expect(f.dsh.last('researcher').call).toMatchObject({workOrderId:third.delegation.id,
      experience:{entries:[expect.objectContaining({id:adopted!.id, version:adopted!.version})]}})
    const sources = adopted!.evidence?.filter(item => item.kind === 'artifact').map(item => item.orderId)
    expect(sources).toEqual([second.delegation.id])
  })

  it('新版原件正式交付后马上停用旧前提，整理确认后自动更正同一条经验', async () => {
    const oldText = '引文定位依据为行号'
    const newText = '引文定位依据为段号'
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const f = fixture({llm: { async *stream(request) {
      const input = JSON.parse(request.messages[0]!.content[0]!.text) as {
        evidence?: Array<ExperienceEvidence & {original: boolean}>; existing?: Array<{id: string; replacement?: string}>
      }
      const artifact = input.evidence?.find(item => item.kind === 'artifact' && item.original && !item.staffId)
      const previous = input.existing?.find(row => row.replacement === artifact?.id)
      let answer: Record<string, unknown> = input.evidence ? {changes: []} : {action: 'none'}
      if (artifact?.quote === oldText) answer = {changes:[{action:'learn', text:oldText, verdict:'accept', reason:'正式交付的引用模板写明了行号',
        situation:'访谈引文核对', boundary:'只用于当前发布的引用模板', basis:[artifact.id], premise:artifact.id}]}
      if (artifact?.quote === newText && previous) {
        await gate
        answer = {changes:[{action:'revise', id:previous.id, text:newText, basis:[artifact.id], reason:'更新版模板改用段号'}]}
      }
      yield {type:'text-delta', text:JSON.stringify(answer)}
    } }})
    const {ws, job, dir} = await assigned(f)
    const get = () => f.staff().view(ws.id, true).sharedExperiences?.find(memory => memory.text.includes('引文定位依据'))
    const file = join(dir, '引用模板.md')
    writeFileSync(file, oldText)
    f.dsh.answer('researcher', '正式交付：[引用模板](引用模板.md)')
    await vi.waitFor(() => expect(get()).toMatchObject({status:'active', text:oldText, version:1}))
    const oldProof = get()!.premise!
    expect(f.route().verifyLearningOriginal(oldProof,{})).toMatchObject({current:true,authoritative:true})
    await f.route().follow('template-update', '项目引用模板改用段号', ws.id, job.delegation.id, '更新原引用模板并交付。')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    const {call, sink} = f.dsh.last('researcher')
    writeFileSync(file, '正在考虑改用页码')
    sink.stepped(call.callId, '处理中：[引用模板草稿](引用模板.md)')
    expect(get()).toMatchObject({status:'active', text:oldText, version:1})
    expect(get()?.replacementPending).toBeUndefined()
    writeFileSync(file, newText)
    f.dsh.answer('researcher', '正式交付更新版：[引用模板](引用模板.md)')
    await vi.waitFor(() => expect(get()).toMatchObject({text:oldText, replacementPending:true}))
    expect(f.route().verifyLearningOriginal(oldProof,{})).toMatchObject({current:false})
    expect(f.staff().selectExperience({workspaceId:ws.id, task:'访谈引文核对'}).entries).toEqual([])
    finish()
    await vi.waitFor(() => expect(get()).toMatchObject({text:newText, status:'active', version:2,
      maintenance:{actor:'system',action:'revise'}}))
    expect(f.staff().selectExperience({workspaceId:ws.id, task:'访谈引文核对'}).entries).toEqual([
      expect.objectContaining({text:newText, version:2}),
    ])
  })

  it('链接文件的发言登记一条提醒：绑定工单、群、原话行与附件版本；已读两端共用，重启后不重不丢', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chief-group-notices-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const f = fixture({ root })
    const { job, dir } = await assigned(f)
    writeFileSync(join(dir, '计费表.md'), '# 计费表\n\n按 token 计费。\n')
    f.dsh.answer('researcher', '整理好了：[计费表](计费表.md)')
    const listed = await vi.waitFor(async () => {
      const data = (await notices(f)).data
      expect(data.items).toHaveLength(1)
      return data
    })
    const line = (await f.view(job.session)).data.messages.find(m => m.author === '研究员')!
    const notice = listed.items[0]!
    expect(notice).toMatchObject({ orderId: job.delegation.id, sessionId: job.session.id, workspaceId: job.workspace.id, messageId: line.id, title: '计费表',
      orderTitle: '方舟计费', kind: 'report', read: false, attachments: [{ id: line.attachments![0]!.id, label: '计费表', version: expect.stringMatching(/^[a-f0-9]{64}$/) }] })
    expect(line.id).toMatch(/^g-\d+$/)
    expect(listed.unread).toBe(1)
    const detail = (await f.call<{ notice: OrderResultNotice; text: string }>('/../notices/' + notice.id)).data
    expect(detail.text).toBe('整理好了：[计费表](计费表.md)')
    const file = () => f.call<{ attachment: { format: string; content: string } }>('/../notices/' + notice.id + '/attachments/' + notice.attachments[0]!.id)
    expect((await file()).data.attachment).toMatchObject({ format: 'markdown', content: expect.stringContaining('按 token 计费') })
    // The member edits the file later: the notice still opens the version it announced.
    writeFileSync(join(dir, '计费表.md'), '# 计费表\n\n改过了。\n')
    expect((await file()).data.attachment.content).toContain('按 token 计费')
    expect((await f.call<{ notice: OrderResultNotice }>('/../notices/' + notice.id + '/read', { requestId: f.id() })).data.notice.read).toBe(true)
    f.restart()
    await f.route().notices.collect()
    const after = (await notices(f)).data
    expect(after.items.map(row => [row.id, row.read])).toEqual([[notice.id, true]])
    expect(after.unread).toBe(0)
    expect((await file()).data.attachment.content).toContain('按 token 计费')
    // The kept copy gone and the file changed: the notice says the original is not readable any more.
    rmSync(join(f.host().paths(job.session).dir, 'results'), { recursive: true, force: true })
    expect((await file()).status).toBe(404)
  })

  it('明确的工单回报 / 阶段回报登记提醒，普通过程发言不登记；同一版文件再链接不算新交付；收单后标明工单已完成', async () => {
    const f = fixture()
    const { ws, job, dir } = await assigned(f)
    f.dsh.answer('researcher', '我先看一下官网的价目表。')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect((await notices(f)).data.items).toEqual([])
    await f.say(job.session, '@研究员 先交一部分', { workOrderId: job.delegation.id })
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    f.dsh.answer('researcher', '阶段回报\n按量计费已经核实，包月还没查到。')
    await vi.waitFor(async () => expect((await notices(f)).data.items.map(row => row.kind)).toEqual(['partial']))
    writeFileSync(join(dir, '计费表.md'), '# 计费表\n')
    await f.say(job.session, '@研究员 交表', { workOrderId: job.delegation.id })
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(3))
    f.dsh.answer('researcher', '[计费表](计费表.md)')
    await vi.waitFor(async () => expect((await notices(f)).data.items).toHaveLength(2))
    await f.say(job.session, '@研究员 再发一次链接', { workOrderId: job.delegation.id })
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(4))
    f.dsh.answer('researcher', '还是这份：[计费表](计费表.md)')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect((await notices(f)).data.items).toHaveLength(2)
    // The order's delivered files list that file once, at its latest link.
    const again = (await f.view(job.session)).data.messages.filter(m => m.author === '研究员' && m.attachments?.length).at(-1)!
    const outputs = (await f.call<{ outputs: WorkOrderOutput[] }>('/' + ws.id + '/orders/' + job.delegation.id + '/outputs')).data.outputs
    expect(outputs.map(row => [row.messageId, row.attachment.label])).toEqual([[again.id, '计费表']])
    // Lines of the general discussion (no order) and the owner's own words never become notices.
    await f.say(job.session, '工单回报\n这是我自己写的')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect((await notices(f)).data.items).toHaveLength(2)
    await f.call('/' + ws.id + '/orders/' + job.delegation.id + '/action', { requestId: f.id(), action: 'complete' })
    expect((await notices(f)).data.items.every(row => row.orderDone)).toBe(true)
  })

  it('接口人派出的批次落地：成果提醒与待验收在同一次写入里登记', async () => {
    const f = fixture({ review: [{ verdict: 'pass', message: '表格齐了。', gaps: [] }] })
    const ws = await f.workspace()
    const job = f.route().assign('owner-v', '让大家整理计费表', undefined, ws.id, undefined, { title: '计费表', promise: '一份计费表' })
    await vi.waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    f.dsh.answer('liaison', '@工程师 整理一份计费表', false)
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    writeFileSync(join(f.host().workDir(job.session), '计费表.md'), '# 计费表\n')
    const writes = vi.spyOn(f.store(), 'publishGroupResults')
    f.codex.answer('engineer', '[计费表](计费表.md)')
    await vi.waitFor(() => expect(f.order(ws, job.delegation.id).acceptance?.verdict).toBe('pass'))
    const together = writes.mock.calls.findIndex(args => args[3].length === 1 && args[4]?.orderId === job.delegation.id)
    expect(together).toBeGreaterThanOrEqual(0)
    expect(writes.mock.results[together]!.value).toMatchObject({ state: 'pending', orderId: job.delegation.id })
    expect((await notices(f)).data.items).toMatchObject([{ orderId: job.delegation.id, title: '计费表' }])
  })
})

describe('在同一工作区会话编辑主人旧消息', () => {
  it('按消息身份续写，并在原 trace 留住同路径交付、后文与迟到回复，重复请求只落一次', async () => {
    const f = fixture({turnLimit: 20})
    const ws = await f.workspace(), group = await f.group(ws)
    const first = f.route().assign('fork-order-1', '由研究员交付计划', undefined, ws.id, group.id, {title: '计划', promise: '可读计划'}, 'researcher')
    const second = f.route().assign('fork-order-2', '由工程师交付说明', undefined, ws.id, group.id, {title: '说明', promise: '可读说明'}, 'engineer')
    const workOrderId = first.delegation.id
    const root = '/' + ws.id, sessionPath = root + '/sessions/' + group.id
    const display = (query = '') => f.call<{traceId: string; activeTraceId: string; messages: GroupMessage[]; session: V2Session}>(sessionPath + query)
    await vi.waitFor(() => expect(f.dsh.count('researcher') + f.codex.count('engineer')).toBe(2))
    f.dsh.answer('researcher', '先核对计划的范围。')
    f.codex.answer('engineer', '先了解说明的结构。')
    await vi.waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    f.dsh.answer('liaison', '已核对第一张工单的开头。')
    await vi.waitFor(() => expect(f.dsh.count('liaison')).toBe(2))
    f.dsh.answer('liaison', '已核对另一张工单的开头。')

    await f.say(group, '@研究员 保留这一条前提', {workOrderId})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    f.dsh.answer('researcher', '前提已确认。')
    const repeated = '@研究员 做一份七天计划'
    const original = await f.say(group, repeated, {workOrderId})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(3))
    const path = join(f.host().workDir(group), '计划.md')
    writeFileSync(path, '# 七天计划')
    f.dsh.answer('researcher', '初版交付 [计划](计划.md)')
    const secondOwner = await f.say(group, repeated, {workOrderId})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(4))
    f.dsh.answer('researcher', '编辑前较晚的答复。')
    await f.say(group, '@工程师 另一个工单的后文', {workOrderId: second.delegation.id})
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(2))
    const oldCall = f.codex.last('engineer')
    const before = (await display()).data
    const originalOutput = before.messages.find(message => message.text.startsWith('初版交付'))!
    expect(before.traceId).toBe('initial')
    expect(before.messages.find(message => message.id === original.data.messageId)?.canEdit).toBe(true)
    expect(originalOutput.canEdit).toBeUndefined()
    const text = '@研究员 改成三天计划'
    const payload = {requestId: f.id(), expectedTraceId: before.traceId, text}
    const url = sessionPath + '/messages/' + original.data.messageId + '/edit'
    const revise = () => f.call<{sessionId: string; traceId: string; messageId: string}>(url, payload)
    const [edited, retry] = await Promise.all([revise(), revise()])
    expect(edited.status).toBe(200)
    expect(retry).toEqual(edited)
    expect(edited.data.sessionId).toBe(group.id)
    expect(edited.data.traceId).not.toBe(before.traceId)
    expect((await f.call(url, {...payload, requestId: f.id()})).status).toBe(409)
    expect((await f.say(group, '旧窗口的发言', {expectedTraceId: before.traceId, workOrderId})).status).toBe(409)

    oldCall.sink.finished(oldCall.call.callId, {text: '另一个工单的迟到回复。', status: 'completed', toolCalls: 1})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(5))
    expect(f.dsh.last('researcher').call.prompt).toContain('保留这一条前提')
    expect(f.dsh.last('researcher').call.prompt).toContain(text)
    expect(f.dsh.last('researcher').call.prompt).not.toMatch(/七天计划|较晚的答复|迟到回复/)
    writeFileSync(path, '# 三天计划')
    f.dsh.answer('researcher', '改稿交付 [计划](计划.md)')

    const current = (await display()).data
    const historical = (await display('?around=' + originalOutput.id)).data
    expect(current.traceId).toBe(edited.data.traceId)
    expect(current.messages.map(message => message.text).join('\n')).not.toMatch(/七天计划|较晚的答复|迟到回复/)
    expect(historical.traceId).toBe(before.traceId)
    expect(historical.activeTraceId).toBe(current.traceId)
    expect(historical.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({id: secondOwner.data.messageId, text: repeated}),
    ]))
    expect(historical.messages.some(message => message.text === '另一个工单的迟到回复。')).toBe(false)
    const late = f.host().lines(group, before.traceId).find(line => line.text === '另一个工单的迟到回复。')!
    expect((await display('?trace=' + before.traceId + '&around=g-' + late.seq)).data.messages.at(-1)?.text).toBe(late.text)
    const sources = (await f.call<{outputs: WorkspaceOutput[]}>(root + '/outputs')).data.outputs
    expect(sources).toHaveLength(1)
    const versions = sources[0]!.versions!
    expect(versions.map(version => version.traceId).sort()).toEqual([before.traceId, current.traceId].sort())
    const contents = async () => Object.fromEntries(await Promise.all(versions.map(async version => {
      const query = '?trace=' + version.traceId + '&version=' + version.attachment.version + '&message=' + version.messageId
      const response = await f.call<{traceId: string; attachment: {content: string; version: string}}>(sessionPath + '/attachments/' + version.attachment.id + query)
      expect(response.status).toBe(200)
      expect(response.data.attachment.version).toBe(version.attachment.version)
      return [version.traceId, response.data.attachment.content]
    })))
    expect(await contents()).toEqual({[before.traceId]: '# 七天计划', [current.traceId]: '# 三天计划'})
    f.restart()
    expect((await revise()).data).toEqual(edited.data)
    expect((await display()).data.traceId).toBe(current.traceId)
    expect(f.dsh.count('researcher')).toBe(5)
    expect(await contents()).toEqual({[before.traceId]: '# 七天计划', [current.traceId]: '# 三天计划'})
    expect((await f.call<{sessions: V2Session[]}>(root)).data.sessions.map(session => session.id)).toEqual([group.id])
    expect(f.order(ws, second.delegation.id).sessionId).toBe(group.id)
    expect((await f.call(sessionPath + '/delete', {requestId: f.id()})).status).toBe(200)
    const firstVersion = versions.find(version => version.traceId === before.traceId)!
    const outputPath = root + '/orders/' + workOrderId + '/outputs/' + firstVersion.attachment.id
      + '?trace=' + firstVersion.traceId + '&message=' + firstVersion.messageId + '&version=' + firstVersion.attachment.version
    expect((await f.call(sessionPath + '?trace=' + before.traceId)).status).toBe(410)
    expect((await f.call<{attachment: {content: string}}>(outputPath)).data.attachment.content).toBe('# 七天计划')
    expect((await f.call(outputPath.replace(workOrderId, second.delegation.id))).status).toBe(404)
  })

  it('续写沿 trace 祖先保留旧经验限制，并按当前授权回放已标记的成员发言', async () => {
    const f = fixture(), ws = await f.workspace(), group = await f.group(ws)
    const engine = await f.host().engine(group)
    engine.sessions.setMember('researcher', {kind: 'dsh', cwd: f.host().workDir(group), session: 'legacy-native', memories: ['旧研究经验']})
    f.staff().apply(ws.id, {action: 'learn', staffId: 'researcher', text: '整理报告时先核对采样日期', requestId: f.id()})
    const own = f.staff().staffOwnExperience(ws.id, 'researcher')
    expect(own).toHaveLength(1)
    const legacy = engine.ledger.say({kind: 'message', speakerId: 'researcher', author: '研究员', text: '来源未登记的旧经验结论'})
    const publicLine = engine.ledger.say({kind: 'message', speakerId: 'researcher', author: '研究员', text: '团队可用的公开结论', experienceRefs: []})
    const ownLine = engine.ledger.say({kind: 'message', speakerId: 'researcher', author: '研究员', text: '研究员的本区专属结论', experienceRefs: own})
    for (let index = 1; index <= 13; index++) {
      engine.ledger.say({kind: 'message', speakerId: 'owner', author: '主人', text: '报告第 ' + index + ' 项待核对'})
    }
    const anchor = await f.say(group, '@工程师 核对报告')
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    expect(engine.projectLiaisonHistory([legacy], legacy.seq)).toEqual([])
    f.codex.answer('engineer', '核对完毕。', false)

    const url = '/' + ws.id + '/sessions/' + group.id + '/messages/'
    const edit = (messageId: string, expectedTraceId: string, text: string) =>
      f.call<{traceId: string; messageId: string}>(url + messageId + '/edit', {requestId: f.id(), expectedTraceId, text})
    const first = await edit(anchor.data.messageId, 'initial', '@接口人 汇总报告')
    expect(first.status).toBe(200)
    await vi.waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    const liaison = f.dsh.last('liaison').call
    expect(liaison.prompt).toContain(publicLine.text)
    expect(liaison.prompt).toContain(ownLine.text)
    expect(liaison.prompt).not.toContain(legacy.text)
    expect(liaison.group.sessions.member('researcher')).toBeUndefined()
    expect((await f.view(group)).data.messages.some(message => message.text === legacy.text)).toBe(true)
    f.dsh.answer('liaison', '已汇总。', false)

    const second = await edit(first.data.messageId, first.data.traceId, '@工程师 评审报告')
    expect(second.status).toBe(200)
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(2))
    const engineer = f.codex.last('engineer').call
    expect(engineer.prompt).toContain(publicLine.text)
    expect(engineer.prompt).not.toContain(ownLine.text)
    expect(engineer.prompt).not.toContain(legacy.text)
  })

  it('旧群账本无摘要的文件不会被编辑时的同路径内容冒充', async () => {
    const f = fixture(), ws = await f.workspace(), group = await f.group(ws)
    const job = f.route().assign('unversioned-order', '由研究员交付旧报告', undefined, ws.id, group.id, {title: '旧报告', promise: '旧报告正文'}, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', '准备阶段结束。', false)
    const anchor = await f.say(group, '@研究员 核对旧报告', {workOrderId: job.delegation.id})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    f.dsh.answer('researcher', '正在核对。', false)
    const work = f.host().workDir(group), path = join(work, '旧报告.md')
    const engine = await f.host().engine(group)
    const original = engine.ledger.say({kind: 'message', speakerId: 'researcher', author: '研究员', text: '工单回报\n旧报告',
      workOrderId: job.delegation.id, attachments: [{name: '旧报告', path}]})
    writeFileSync(path, '# 当前同名文件是另一版')
    const url = '/' + ws.id + '/sessions/' + group.id
    const edit = await f.call(url + '/messages/' + anchor.data.messageId + '/edit', {requestId: f.id(), expectedTraceId: 'initial', text: '@研究员 改写请求'})
    expect(edit.status).toBe(200)
    const attachmentId = 'g-' + original.seq + '-0'
    const historical = (await f.call<{messages: GroupMessage[]}>(url + '?trace=initial')).data.messages.find(message => message.id === 'g-' + original.seq)!
    expect(historical.attachments).toEqual([{id: attachmentId, label: '旧报告'}])
    const file = await f.call(url + '/attachments/' + attachmentId + '?trace=initial')
    expect(file).toMatchObject({status: 404, data: {error: expect.stringContaining('原版本不可用')}})
  })

  it.each([['pause', '暂停'], ['complete', '已完成'], ['budget', '额度已用完']])('工单 %s 时在切换对话版本前拒绝编辑', async (action, reason) => {
    const f = fixture({turnLimit: action === 'budget' ? 2 : 10})
    const ws = await f.workspace(), group = await f.group(ws)
    const job = f.route().assign('fork-closed-order', '由研究员确认需求', undefined, ws.id, group.id, {title: '需求', promise: '确认需求'}, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', '已读需求。', false)
    const anchor = await f.say(group, '@研究员 核实这句原话', {workOrderId: job.delegation.id})
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    f.dsh.answer('researcher', '已核实。', false)
    if (action !== 'budget') expect((await f.call('/' + ws.id + '/orders/' + job.delegation.id + '/action', {requestId: f.id(), action})).status).toBe(200)
    const url = '/' + ws.id + '/sessions/' + group.id
    const edited = await f.call(url + '/messages/' + anchor.data.messageId + '/edit', {requestId: f.id(), expectedTraceId: 'initial', text: '@研究员 改稿'})
    expect(edited).toMatchObject({status: 409, data: {error: expect.stringContaining(reason)}})
    expect(f.store().traceState(group).traces.map(trace => trace.id)).toEqual(['initial'])
    expect((await f.view(group)).data.messages.some(message => message.id === anchor.data.messageId)).toBe(true)
    expect(f.dsh.count('researcher')).toBe(2)
  })
})

describe('工作区产物：各工单交付成果按文件合在一处', () => {
  const pause = () => new Promise(resolve => setTimeout(resolve, 5))
  const list = (f: ReturnType<typeof fixture>, ws: V2Workspace) => f.call<{ workspaceId: string; outputs: WorkspaceOutput[]; issue?: string }>('/' + ws.id + '/outputs')

  it('同一文件只列一次、带各工单标签、时间取最近；群里讨论与主人附件不算；不返回路径', async () => {
    const upload: ChatInputAttachment = {id: 'up', name: '主人的草稿.md', kind: 'file', bytes: 4}
    const f = fixture({turnLimit: 20, inputAttachments: {resolve: () => [upload], grant: vi.fn()}})
    const ws = await f.workspace()
    expect((await list(f, ws)).data).toMatchObject({workspaceId: ws.id, outputs: []})
    const first = f.route().assign('owner-o1', '让研究员整理方舟的计费规则', undefined, ws.id, undefined, { title: '方舟计费', promise: '一份计费表' }, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    const dir = f.host().workDir(first.session)
    for (const name of ['计费表', '价目', '杂记', '汇总']) writeFileSync(join(dir, name + '.md'), '# ' + name + '\n')
    f.dsh.answer('researcher', '整理好了：[计费表](计费表.md)')
    await pause()
    // The same order links the file again: still one output.
    await f.say(first.session, '@研究员 再发一次链接', { workOrderId: first.delegation.id })
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(2))
    f.dsh.answer('researcher', '还是这份：[计费表](计费表.md)')
    await pause()
    // A second order in the same group delivers that file again and one more.
    const second = f.route().assign('owner-o2', '顺便核对价目', undefined, ws.id, first.session.id, { title: '核对价目', promise: '价目与计费表' }, 'researcher')
    expect(second.session.id).toBe(first.session.id)
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(3))
    f.dsh.answer('researcher', '[计费表](计费表.md) 和 [价目](价目.md)')
    await pause()
    // The group's general discussion (no order) delivers nothing.
    await f.say(first.session, '@研究员 随手记一下')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(4))
    f.dsh.answer('researcher', '[杂记](杂记.md)')
    await pause()
    await f.say(first.session, '@工程师 出个汇总', { workOrderId: first.delegation.id })
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    f.codex.answer('engineer', '[汇总](汇总.md)')
    await pause()
    // Neither do the owner's own uploads.
    expect((await f.say(first.session, '材料给你', { workOrderId: first.delegation.id, inputAttachments: [upload.id] })).status).toBe(200)
    const data = await vi.waitFor(async () => {
      const read = (await list(f, ws)).data
      expect(read.outputs.map(row => row.label)).toEqual(['汇总', '计费表', '价目'])
      return read
    })
    const lines = (await f.view(first.session)).data.messages
    const researcher = lines.filter(m => m.author === '研究员' && m.attachments?.length)
    const engineer = lines.find(m => m.author === '工程师' && m.attachments?.length)!
    const [summary, sheet, prices] = data.outputs
    expect(sheet).toMatchObject({ sessionId: first.session.id, messageId: researcher[2]!.id, at: researcher[2]!.at, attachment: researcher[2]!.attachments![0],
      orders: [{ id: second.delegation.id, title: '核对价目' }, { id: first.delegation.id, title: '方舟计费' }],
      deliveredBy: [{ id: researcher[0]!.speakerId, name: '研究员' }] })
    expect(prices).toMatchObject({ messageId: researcher[2]!.id, orders: [{ id: second.delegation.id, title: '核对价目' }] })
    expect(summary).toMatchObject({ messageId: engineer.id, at: engineer.at, orders: [{ id: first.delegation.id, title: '方舟计费' }],
      deliveredBy: [{ id: engineer.speakerId, name: '工程师' }] })
    expect(data.outputs.every(row => /^[a-f0-9]{24}$/.test(row.key))).toBe(true)
    expect(new Set(data.outputs.map(row => row.key)).size).toBe(3)
    expect(data.issue).toBeUndefined()
    const body = JSON.stringify(data)
    expect(body).not.toContain(dir)
    expect(body).not.toMatch(/\.md|杂记|主人的草稿/)
    // The latest reference opens the same file as the order's 「交付成果」.
    const opened = await f.call<{ attachment: { content: string } }>('/' + ws.id + '/sessions/' + sheet!.sessionId + '/attachments/' + sheet!.attachment.id)
    expect(opened.data.attachment.content).toContain('# 计费表')
    const orderOutputs = (await f.call<{ outputs: WorkOrderOutput[] }>('/' + ws.id + '/orders/' + second.delegation.id + '/outputs')).data.outputs
    expect(orderOutputs.map(row => [row.messageId, row.attachment.id])).toContainEqual([sheet!.messageId, sheet!.attachment.id])
  })

  it('一场会话读不到时，其余产物照常列出并说明不全', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const job = f.route().assign('owner-o3', '让研究员整理方舟的计费规则', undefined, ws.id, undefined, { title: '方舟计费', promise: '一份计费表' }, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    writeFileSync(join(f.host().workDir(job.session), '计费表.md'), '# 计费表\n')
    f.dsh.answer('researcher', '[计费表](计费表.md)')
    const other = await f.group(ws)
    f.route().assign('owner-o4', '另一件事', undefined, ws.id, other.id, { title: '另一件事', promise: '说明' }, 'researcher')
    await vi.waitFor(async () => expect((await list(f, ws)).data.outputs.map(row => row.label)).toEqual(['计费表']))
    const engine = f.host().engine.bind(f.host())
    vi.spyOn(f.host(), 'engine').mockImplementation(session => session.id === other.id ? Promise.reject(new Error('账本损坏')) : engine(session))
    const read = (await list(f, ws)).data
    expect(read.outputs.map(row => row.label)).toEqual(['计费表'])
    expect(read.issue).toContain('暂时读不到')
  })

  it('已归档的工作区照常列出产物，群只读打开', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const job = f.route().assign('owner-o5', '让研究员整理方舟的计费规则', undefined, ws.id, undefined, { title: '方舟计费', promise: '一份计费表' }, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    writeFileSync(join(f.host().workDir(job.session), '计费表.md'), '# 计费表\n')
    f.dsh.answer('researcher', '[计费表](计费表.md)')
    await vi.waitFor(async () => expect((await list(f, ws)).data.outputs.map(row => row.label)).toEqual(['计费表']))
    const file = join(f.root, 'ops', 'superhub-v2', workspaceFingerprint(scope) + '.json')
    const board = JSON.parse(readFileSync(file, 'utf8'))
    board.workspaces.find((row: V2Workspace) => row.id === ws.id).archivedAt = '2026-11-24T08:00:00.000Z'
    writeFileSync(file, JSON.stringify(board))
    f.restart()
    const read = await list(f, ws)
    expect(read).toMatchObject({ status: 200, data: { outputs: [{ label: '计费表', orders: [{ id: job.delegation.id }] }] } })
    expect(read.data.issue).toBeUndefined()
    expect((await f.host().engine(job.session)).readOnly).toBe(true)
  })
})

describe('群会话和工单的删除', () => {
  it('只叫停已删除工单和它的审批，同场另一单可交付，随后可单独删除会话', async () => {
    const f = fixture(), space = await f.workspace(), session = await f.group(space)
    const first = f.route().assign('first-delete-source', '调研第一单', undefined, space.id, session.id, undefined, 'researcher').delegation
    const other = f.route().assign('keep-source', '处理另一单', undefined, space.id, session.id, undefined, 'engineer').delegation
    await vi.waitFor(() => expect(f.dsh.count('researcher') + f.codex.count('engineer')).toBe(2))
    const earlier = f.dsh.last('researcher'), current = f.codex.last('engineer')
    const at = new Date().toISOString()
    for (const [id, order, tool] of [['first-card',first,'dsh'],['other-card',other,'codex']] as const) {
      f.pending.push({id, workspaceId:space.id, sessionId:session.id, workOrderId:order.id, turnId:id, tool,
        command:'核对结果',cwd:f.root,reason:'需要主人确认',requestedAt:at,expiresAt:at})
    }
    const orderPath = '/' + space.id + '/orders/' + first.id
    const deletion = await f.call<{deletedAt:string}>(orderPath + '/delete',{requestId:f.id()})
    expect(deletion.status).toBe(200)
    expect(f.dsh.cancelled).toContain(earlier.call.callId)
    expect(f.codex.cancelled).not.toContain(current.call.callId)
    expect(f.answered).toEqual([{id:'first-card',allow:false,where:{workspaceId:space.id,sessionId:session.id,orderId:first.id}}])
    earlier.sink.finished(earlier.call.callId,{status:'completed',text:'工单回报\n这一句晚到了',toolCalls:0})
    const before = await f.view(session)
    expect(before.data.group.approvals.map(row => row.id)).toEqual(['other-card'])
    expect(before.data.messages.some(message => message.text.includes('这一句晚到了'))).toBe(false)
    expect(before.data.messages.find(message => message.workOrderId === first.id)).toMatchObject({workOrderDeletedAt:deletion.data.deletedAt})
    expect((await f.say(session,'@研究员 重新派发',{workOrderId:first.id})).status).toBe(410)
    expect((await f.call('/' + space.id + '/sessions/' + session.id + '/approvals/first-card',{requestId:f.id(),allow:true})).status).toBe(410)
    f.codex.answer('engineer','工单回报\n另一单已核对')
    await vi.waitFor(() => expect(f.store().resultNotices().map(notice => notice.orderId)).toEqual([other.id]))
    const deleted = await f.call<{deletedAt:string}>('/' + space.id + '/sessions/' + session.id + '/delete',{requestId:f.id()})
    expect(deleted.status).toBe(200)
    f.restart()
    expect((await f.view(session)).status).toBe(410)
    expect(f.host().loaded(session.id)).toBeUndefined()
    expect((await f.call<{order:V2Delegation}>('/' + space.id + '/orders/' + other.id)).data.order.sessionDeletedAt).toBe(deleted.data.deletedAt)
  })

  it('重启时跳过已经提交删除的未协调工单，即使先前的进程来不及清理运行中的回合', async () => {
    const f = fixture(), space = await f.workspace(), session = await f.group(space)
    const first = f.route().assign('died-first-source','旧工单',undefined,space.id,session.id,undefined,'researcher').delegation
    const other = f.route().assign('alive-other-source','正在比较数据',undefined,space.id,session.id,undefined,'engineer').delegation
    await vi.waitFor(() => expect(f.dsh.count('researcher') + f.codex.count('engineer')).toBe(2))
    const callId = f.dsh.last('researcher').call.callId, otherCall = f.codex.last('engineer').call.callId
    f.dsh.alive.add(callId)
    f.codex.alive.add(otherCall)
    f.store().deleteTarget(mutationKey(['delete-order'],{requestId:f.id()}),space.id,'order',first.id)
    expect(f.dsh.cancelled).not.toContain(callId)
    f.restart()
    await vi.waitFor(() => expect(f.codex.reattached).toContain(otherCall))
    expect(f.dsh.reattached).not.toContain(callId)
    const view = (await f.view(session)).data
    expect(view.group.members.find(row => row.id === 'researcher')?.workOrderId).toBeUndefined()
    expect(view.group.members.find(row => row.id === 'engineer')?.workOrderId).toBe(other.id)
  })
})

describe('额度、暂停、叫停、档位与审批', () => {
  it('最后一回合运行中仍可撤销项目写入权限，混合要求不再派发', async () => {
    const f = fixture({turnLimit:1})
    const ws = await f.workspace()
    const {delegation} = f.route().assign('last-call','研究计费方式',undefined,ws.id,undefined,
      {title:'查计费',promise:'计费规则'},'researcher','full-access')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    expect(f.order(ws,delegation.id)).toMatchObject({remainingTurns:0,permission:'full-access'})
    await expect(f.route().follow('revoke','请立即撤销项目编辑权限，改期到明天。',ws.id,delegation.id,
      undefined,undefined,undefined,undefined,true)).rejects.toThrow(/只读.*额度/)
    expect(f.order(ws,delegation.id)).toMatchObject({remainingTurns:0,permission:'read-only'})
    expect(f.dsh.count('researcher')).toBe(1)
  })

  it('额度用完：这一次不叫，群里记没能答完，并提醒主人', async () => {
    const f = fixture({ turnLimit: 1 })
    const ws = await f.workspace()
    const job = f.route().assign('owner-b', '让研究员查计费', undefined, ws.id, undefined, { title: '查计费', promise: '计费规则' }, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    expect(f.order(ws, job.delegation.id).remainingTurns).toBe(0)
    f.dsh.answer('researcher', '我去问问工程师 @工程师 看下控制台', false)
    await vi.waitFor(async () => expect((await f.view(job.session)).data.messages.at(-1)?.text).toMatch(/工程师 没能答完：这张工单的对话额度已用完/))
    expect(f.codex.count('engineer')).toBe(0)
    expect(f.reminders.map(row => row.key)).toEqual([expect.stringMatching(new RegExp('^workspace-stalled:' + job.delegation.id))])
  })

  it('暂停工单：为它在跑的成员回合叫停，群里留一行；别的工作照常', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const job = f.route().assign('owner-c', '让研究员查计费', undefined, ws.id, undefined, { title: '查计费', promise: '计费规则' }, 'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    const other = f.route().assign('owner-c2', '让工程师跑评测', undefined, ws.id, job.session.id, { title: '跑评测', promise: '评测结果' }, 'engineer')
    expect(other.session.id).toBe(job.session.id)
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    const paused = await f.call<{ order: V2Delegation }>('/' + ws.id + '/orders/' + job.delegation.id + '/action', { requestId: f.id(), action: 'pause' })
    expect(paused.data.order.paused).toBe(true)
    expect(f.dsh.cancelled).toEqual([f.dsh.last('researcher').call.callId])
    expect(f.codex.cancelled).toEqual([])
    expect((await f.view(job.session)).data.messages.at(-1)).toMatchObject({ kind: 'event', event: 'stopped', text: '这张工单已暂停，为它进行的工作已叫停。' })
  })

  it('叫停一位成员或全部（POST …/stop）', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    await f.say(session, '@工程师 @研究员 各自查一下')
    await vi.waitFor(() => expect(f.codex.count('engineer') + f.dsh.count('researcher')).toBe(2))
    const path = '/' + ws.id + '/sessions/' + session.id + '/stop'
    expect((await f.call(path, { requestId: f.id(), memberId: 'nobody' })).status).toBe(400)
    const one = await f.call<{ stopped: boolean; group: { members: GroupMemberState[] } }>(path, { requestId: f.id(), memberId: 'engineer' })
    expect(one.data.stopped).toBe(true)
    expect(f.codex.cancelled).toHaveLength(1)
    expect(one.data.group.members.find(m => m.id === 'researcher')!.status).toBe('speaking')
    const all = await f.call<{ stopped: boolean }>(path, { requestId: f.id() })
    expect(all.data.stopped).toBe(true)
    expect(f.dsh.cancelled).toHaveLength(1)
    expect((await f.call<{ stopped: boolean }>(path, { requestId: f.id() })).data.stopped).toBe(false)
  })

  it('项目信任限本单本用途，过期、切换和同名目录替换不得沿用', async () => {
    let clock = Date.parse('2026-01-01T00:00:00Z')
    const f = fixture({now:() => new Date(clock)}), ws = await f.workspace()
    const parent = mkdtempSync(join(tmpdir(),'synthetic-access-'))
    cleanup.push(() => rmSync(parent,{recursive:true,force:true}))
    const project = join(parent,'project')
    mkdirSync(project)
    expect((await f.call('/'+ws.id+'/directory',{requestId:f.id(),directory:project})).status).toBe(200)
    // A project trust extends a read-only order, so these orders are opened read-only on purpose.
    const assign = () => f.route().assign(f.id(),'更新项目说明',undefined,ws.id,undefined,
      {title:'文档',promise:'更新项目说明'},'researcher','read-only').delegation.id
    const id = assign()
    const original = {requestId:f.id(),messageId:f.id(),text:'了解项目现状'}
    const relayed = f.route().assign(original.requestId,original.text,undefined,ws.id,undefined,
      {title:'模型提议修改',promise:'完全访问'},'researcher','full-access',undefined,undefined,undefined,undefined,
      {source:original,original,conversationId:'synthetic',orderMode:'explicit'})
    // The liaison's tier is used in a bound project as well.
    expect(relayed.delegation.permission).toBe('full-access')
    const view = () => f.store().present(f.order(ws,id),'UTC',new Date(clock))
    const policy = () => f.store().projectWrite(f.order(ws,id),new Date(clock))
    const choose = (token?:string) => f.call('/'+ws.id+'/orders/'+id+'/permission',
      {requestId:f.id(),permission:'read-only',projectTrust:token})
    expect(view().permission).toBe('read-only')
    expect((await choose('unverified')).status).toBe(409)
    const stale = view().projectAccess!.token
    const follow = f.id()
    f.store().groupFollow(follow,'改成整理说明',ws.id,id)
    expect((await choose(stale)).status).toBe(409)
    const updated = view().projectAccess!.token
    f.store().groupFollow(follow,'改成整理说明',ws.id,id)
    expect(view().projectAccess!.token).toBe(updated)
    const session = f.store().session(ws.id,f.order(ws,id).sessionId)
    const mutation = {id:f.id(),key:'synthetic-confirmation',hash:'synthetic'}
    const speak = () => f.store().recordGroupSay(mutation,session,id,undefined,{text:'请整理目录',allowRevision:false})
    speak()
    expect((await choose(updated)).status).toBe(409)
    const token = view().projectAccess!.token
    speak()
    expect(view().projectAccess).toMatchObject({token,instruction:'请整理目录'})
    expect((await choose(token)).status).toBe(200)
    f.restart()
    expect(policy()).toBeTruthy()
    expect(view().projectAccess?.active).toBe(true)
    expect(f.store().projectWrite(f.order(ws,assign()),new Date(clock))).toBeUndefined()
    expect(f.store().projectWrite({...f.order(ws,id),promise:'发布包'},new Date(clock))).toBeUndefined()
    expect((await choose(token)).status).toBe(409)
    clock += 30 * 86400000
    expect(policy()).toBeUndefined()
    expect(view().projectAccess?.active).toBe(false)
    expect((await choose(view().projectAccess!.token)).status).toBe(200)
    expect(policy()).toBeTruthy()
    const prior = view().projectAccess!.token
    renameSync(project,project+'-old')
    mkdirSync(project)
    expect(policy()).toBeUndefined()
    expect((await choose(prior)).status).toBe(409)
    expect((await choose(view().projectAccess!.token)).status).toBe(200)
    expect(policy()).toBeTruthy()
    expect((await choose()).status).toBe(200)
    expect(policy()).toBeUndefined()
    expect(f.order(ws,id).accessHistory?.at(-2)?.revokedAt).toBeTruthy()
    expect((await choose(view().projectAccess!.token)).status).toBe(200)
    const order = view()
    const text = '@研究员 请给新项目写一篇文章'
    f.store().recordGroupSay(mutationKey(['say'],{requestId:f.id(),text}),f.store().session(ws.id,order.sessionId),id,undefined,
      {text,reading:{token:f.store().agreementContext(order).token,proposal:{intent:'query',quote:text}}})
    expect(policy()).toBeUndefined()
    expect(view().generation).toBe(order.generation)
    expect((await choose(view().projectAccess!.token)).status).toBe(200)
    f.store().groupFollow(f.id(),'改为准备上线发布',ws.id,id)
    expect(policy()).toBeUndefined()
    expect(f.order(ws,id).accessHistory?.at(-1)?.source).toBe('purpose')
  })

  it('绑定项目的工作区里，接口人开的单不强制只读：缺省完全访问，主人原话要求只读才只读，重开保留档位', async () => {
    const f = fixture(), ws = await f.workspace()
    const project = mkdtempSync(join(tmpdir(),'chief-relay-project-'))
    cleanup.push(() => rmSync(project, {recursive:true, force:true}))
    expect((await f.call('/'+ws.id+'/directory',{requestId:f.id(),directory:project})).status).toBe(200)
    const open = (text:string) => f.route().assign(f.id(),text,undefined,ws.id,undefined,{title:text,promise:text},'engineer').delegation.id
    // The liaison names no tier: full access, with the bound project recorded.
    const work = open('精算未来每周的运势')
    expect(f.order(ws,work).permission).toBe('full-access')
    expect(f.order(ws,work).accessHistory?.at(-1)).toMatchObject({permission:'full-access',source:'order',project:realpathSync(project)})
    // The owner's own words ask for read-only.
    expect(f.order(ws,open('只读看一下项目现状，别改文件')).permission).toBe('read-only')
    // Finished and reopened, the order keeps its tier.
    expect((await f.call('/'+ws.id+'/orders/'+work+'/action',{requestId:f.id(),action:'complete'})).status).toBe(200)
    expect((await f.call('/'+ws.id+'/orders/'+work+'/action',{requestId:f.id(),action:'reopen'})).status).toBe(200)
    expect(f.order(ws,work).permission).toBe('full-access')
    expect(f.order(ws,work).accessHistory?.at(-1)).toMatchObject({permission:'full-access',source:'purpose'})
  })

  it('执行范围：换项目各单保留档位并撤回旧项目授权，单独信任只绑定指定项目和工单', async () => {
    const f = fixture(), ws = await f.workspace()
    const parent = mkdtempSync(join(tmpdir(),'chief-project-'))
    cleanup.push(() => rmSync(parent, {recursive:true, force:true}))
    const bind = async (name: string) => {
      const directory = join(parent,name)
      mkdirSync(directory)
      expect((await f.call('/'+ws.id+'/directory',{requestId:f.id(),directory})).status).toBe(200)
      return directory
    }
    const first = await bind('alpha')
    const assign = (name:string) => f.route().assign(f.id(),name,undefined,ws.id,undefined,
      {title:name,promise:'修改项目'},'engineer','ask').delegation.id
    const a = assign('实现功能'), b = assign('修复现有问题')
    // The liaison's tier holds in a bound project too: only the owner's own words make an order read-only.
    expect(f.order(ws,b).permission).toBe('ask')
    const direct = await f.call<{order:V2Delegation}>('/'+ws.id+'/orders',{requestId:f.id(),title:'主人直接选择',permission:'ask'})
    expect(direct.data.order.permission).toBe('ask')
    expect((await f.call('/'+ws.id+'/orders/'+b+'/permission',{requestId:f.id(),permission:'ask'})).status).toBe(200)
    const trust = () => f.call('/'+ws.id+'/orders/'+a+'/permission',{requestId:f.id(),permission:'full-access'})
    expect((await trust()).status).toBe(200)
    f.restart()
    expect(f.order(ws,a).accessHistory?.at(-1)).toMatchObject({permission:'full-access',source:'owner',project:first})
    expect(f.order(ws,b).permission).toBe('ask')
    // Another project: every order keeps its tier, the old project's access is revoked and the new project recorded.
    const second = await bind('beta')
    expect(f.order(ws,a).permission).toBe('full-access')
    expect(f.order(ws,a).accessHistory?.at(-2)?.revokedAt).toBeTruthy()
    expect(f.order(ws,a).accessHistory?.at(-1)).toMatchObject({permission:'full-access',source:'directory',project:second})
    expect((await trust()).status).toBe(200)
    expect(f.order(ws,a).permission).toBe('full-access')
    expect(f.order(ws,b).permission).toBe('ask')
  })

  it('执行范围：仅写报告由宿主保存既有回报，撤回或目录被替换时不落盘', async () => {
    const f = fixture(), ws = await f.workspace()
    const {session, delegation} = f.route().assign(f.id(),'评估项目',undefined,ws.id,undefined,
      {title:'评估',promise:'交付报告'},'researcher','read-only')
    const choose = (permission:string) => f.call('/'+ws.id+'/orders/'+delegation.id+'/permission',{requestId:f.id(),permission})
    expect((await choose('report-only')).status).toBe(200)
    const publish = (seq:number) => f.store().publishGroupResults(ws.id,session.id,seq,[{
      id:workspaceFingerprint(seq),version:'v1',workspaceId:ws.id,sessionId:session.id,orderId:delegation.id,
      messageId:'g-'+seq,title:'../../unsafe',kind:'report',at:new Date().toISOString(),read:false,attachments:[],text:'核查报告 '+seq,
    }])
    publish(1)
    const report = f.order(ws,delegation.id).lastReportPath!
    expect(report.startsWith(f.root+'/')).toBe(true)
    expect(readFileSync(report,'utf8').trim()).toBe('核查报告 1')
    expect(statSync(report).mode & 0o777).toBe(0o600)
    const folder = join(report,'..')
    expect(readdirSync(folder)).toHaveLength(1)
    expect((await choose('read-only')).status).toBe(200)
    publish(2)
    expect(readdirSync(folder)).toHaveLength(1)
    expect((await choose('report-only')).status).toBe(200)
    const target = join(f.root,'synthetic')
    mkdirSync(target)
    renameSync(folder, folder+'-saved')
    symlinkSync(target,folder,'dir')
    publish(3)
    expect(readdirSync(target)).toEqual([])
    expect(f.order(ws,delegation.id).reportWriteFailed).toBe(true)
    expect(f.store().resultNotice(workspaceFingerprint(3)).text).toBe('核查报告 3')
  })

  it('只读范围：原话优先于模型填报，重启、收窄、同群新任务不共享权限', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const first = f.route().assign('scope-a','先评审项目，把报告给我，实际改动等我确认',undefined,ws.id,undefined,
      {title:'检查',promise:'交付评审报告'},'researcher','full-access')
    expect(f.order(ws,first.delegation.id).permission).toBe('read-only')
    f.restart()
    expect(f.order(ws,first.delegation.id).permission).toBe('read-only')
    const second = f.route().assign('scope-b','在这个项目修改实现',undefined,ws.id,first.session.id,
      {title:'实施',promise:'项目变更'},'engineer','ask')
    expect(f.order(ws, second.delegation.id).permission).toBe('ask')
    await f.say(second.session, '@工程师 先别改，只读检查', {workOrderId:second.delegation.id})
    expect(f.order(ws, second.delegation.id).permission).toBe('read-only')
    expect(f.order(ws, first.delegation.id).permission).toBe('read-only')
  })

  it('群聊的工单可以设命令档位；本群审批卡（含 DSH 成员）出现在会话视图、执行记录与「等你决定」，可按群答复', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const job = f.route().assign('owner-d', '让研究员清理临时文件', undefined, ws.id, undefined, { title: '清理', promise: '删掉临时文件' }, 'researcher')
    const tier = await f.call<{ permission: string }>('/' + ws.id + '/orders/' + job.delegation.id + '/permission', { requestId: f.id(), permission: 'ask' })
    expect(tier.status).toBe(200)
    expect(tier.data.permission).toBe('ask')
    f.pending.push({ id: 'a-1', workspaceId: ws.id, sessionId: job.session.id, workOrderId: job.delegation.id, turnId: 'c1.1', tool: 'dsh', memberId: 'researcher',
      command: 'rm -rf tmp', cwd: '/tmp', reason: '删除文件', requestedAt: '2026-11-24T00:00:00.000Z', expiresAt: '2026-11-24T00:30:00.000Z' })
    expect((await f.view(job.session)).data.group.approvals.map(row => [row.id, row.tool, row.memberId])).toEqual([['a-1', 'dsh', 'researcher']])
    const execution = (await f.call<{ pending: V2PendingApproval[]; permissions: unknown[] }>('/' + ws.id + '/orders/' + job.delegation.id + '/execution')).data
    expect(execution.pending.map(row => row.id)).toEqual(['a-1'])
    expect(execution.permissions).toEqual([expect.objectContaining({ from: 'full-access', to: 'ask' })])
    const all = (await f.call<{ approvals: (V2PendingApproval & { memberName?: string })[] }>('/../approvals')).data
    expect(all.approvals).toEqual([expect.objectContaining({ id: 'a-1', memberName: '研究员', sessionTitle: job.session.title, orderTitle: '清理' })])
    const decided = await f.call('/' + ws.id + '/sessions/' + job.session.id + '/approvals/a-1', { requestId: f.id(), allow: true })
    expect(decided.status).toBe(200)
    expect(f.answered.at(-1)).toMatchObject({ id: 'a-1', allow: true, where: { workspaceId: ws.id, sessionId: job.session.id } })
  })

  it('群里不属于工单的命令按成员记在会话的执行记录里', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    const commands = join(f.host().paths(session).dir, 'commands.jsonl')
    appendCommandLog(commands, { kind: 'gate', id: 'g-1', turnId: 'c1.1', workOrderId: null, at: '2026-11-24T00:00:00.000Z', tool: 'bash', command: 'arkcli --version', cwd: '/tmp',
      risk: 'normal', tier: 'full-access', decision: 'auto', by: 'policy', reason: '普通命令', memberId: 'researcher', memberName: '研究员' })
    appendCommandLog(commands, { kind: 'command', id: 'x-1', itemId: 'i1', turnId: 'c2.1', workOrderId: null, at: '2026-11-24T00:01:00.000Z', tool: 'shell', command: 'ls', cwd: '/tmp',
      endedAt: '2026-11-24T00:01:01.000Z', exitCode: 0, memberId: 'engineer', memberName: '工程师' })
    const record = (await f.call<{ commands: { memberId?: string; memberName?: string; command: string }[]; sessionId: string }>('/' + ws.id + '/sessions/' + session.id + '/execution')).data
    expect(record.sessionId).toBe(session.id)
    expect(record.commands.map(row => [row.command, row.memberId, row.memberName])).toEqual([['arkcli --version', 'researcher', '研究员'], ['ls', 'engineer', '工程师']])
  })
})

describe('重启', () => {
  it('有成员在跑的群在宿主启动时就续上；没发出去的交办补发一次', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chief-group-restart-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const f = fixture({ root })
    const ws = await f.workspace()
    const session = await f.group(ws)
    await f.say(session, '@研究员 查计费')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    const running = f.dsh.last('researcher').call.callId
    f.restart()
    // The new host booted the group by itself and asked the runner about the running call.
    await vi.waitFor(() => expect(f.dsh.reattached).toEqual([running]))
    expect(f.host().loaded(session.id)).toBeDefined()
  })
})

describe('群聊占着项目目录（与编程回合同一把锁）', () => {
  const group = (workDir: string, groupId = 'g1'): GroupContext => ({ scope: 's', workspaceId: 'w', groupId, workspaceName: 'w', title: '群' + groupId, workDir,
    sessions: new GroupMemberSessions(mkdtempSync(join(tmpdir(), 'chief-group-lock-'))), commandsPath: '/dev/null' })
  const callOf = (callId: string, g: GroupContext): MemberCall => ({ callId, group: g, member: { id: 'm', name: 'm', kind: 'dsh' }, identity: '', prompt: '' })
  const sink = (log: string[]): MemberCallSink => ({ stepped() {}, tool() {}, touched() {}, approval() {}, finished: id => log.push('finished ' + id) })

  it('成员之间不互相排队；编程回合等群里最后一个成员做完；群等编程回合', async () => {
    const locks = new DirectoryLocks()
    const placed = new GroupDirectoryLocks(locks, g => g.workDir === '/superhub' ? undefined : 'dir:' + g.workDir)
    const inner = new FakeRunner()
    const runner = placed.wrap(inner)
    const g = group('/repo')
    const log: string[] = []
    await runner.run(callOf('c1', g), sink(log))
    await runner.run(callOf('c2', g), sink(log))
    expect(inner.calls).toHaveLength(2)
    expect(locks.holder('dir:/repo')).toMatchObject({ sessionId: 'g1', title: '群聊「群g1」' })
    expect(locks.take('dir:/repo/sub', { sessionId: 'coding', requestId: 't1', title: '编程' })).toBe(false)
    inner.sinks.get('c1')!.finished('c1', { text: '', status: 'completed', toolCalls: 0 })
    expect(locks.busy('dir:/repo')).toBe(true)
    inner.sinks.get('c2')!.finished('c2', { text: '', status: 'completed', toolCalls: 0 })
    expect(locks.busy('dir:/repo')).toBe(false)
    expect(log).toEqual(['finished c1', 'finished c2'])

    expect(locks.take('dir:/repo', { sessionId: 'coding', requestId: 't2', title: '编程' })).toBe(true)
    const waiting = runner.run(callOf('c3', g), sink(log))
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(inner.calls).toHaveLength(2)
    locks.release('dir:/repo', 't2')
    await waiting
    expect(inner.calls).toHaveLength(3)
    // SuperHub's own directory is the group's alone: no lock.
    await runner.run(callOf('c4', group('/superhub', 'g2')), sink(log))
    expect(locks.holder('dir:/superhub')).toBeUndefined()
    // A cancelled waiter stops waiting.
    expect(locks.take('dir:/other', { sessionId: 'coding', requestId: 't3', title: '编程' })).toBe(true)
    const other = group('/other', 'g3')
    const stuck = runner.run(callOf('c5', other), sink(log))
    runner.cancel('c5', other)
    await expect(stuck).rejects.toThrow('已叫停')
    placed.dispose()
    expect(locks.busy('dir:/repo')).toBe(false)
  })

  it('不同群的相同回合号各自持有并释放目录锁', async () => {
    const locks = new DirectoryLocks()
    const placed = new GroupDirectoryLocks(locks, g => 'dir:' + g.workDir)
    const inner = new FakeRunner()
    const runner = placed.wrap(inner)
    const first = group('/repo-a', 'g1'), second = group('/repo-b', 'g2')
    const done = {text:'完成', status:'completed' as const, toolCalls:1}
    try {
      await runner.run(callOf('c3', first), sink([]))
      const firstSink = inner.sinks.get('c3')!
      await runner.run(callOf('c3', second), sink([]))
      const secondSink = inner.sinks.get('c3')!
      expect(locks.holder('dir:/repo-a')?.sessionId).toBe('g1')
      expect(locks.holder('dir:/repo-b')?.sessionId).toBe('g2')
      firstSink.finished('c3', done)
      expect(locks.busy('dir:/repo-a')).toBe(false)
      expect(locks.busy('dir:/repo-b')).toBe(true)
      secondSink.finished('c3', done)
      expect(locks.busy('dir:/repo-b')).toBe(false)
    } finally { placed.dispose() }
  })
})

describe('续上的成员回合也占着目录', () => {
  it('补读时就结束的回合不会一直占着锁；没续上的立即放开', async () => {
    const locks = new DirectoryLocks()
    const placed = new GroupDirectoryLocks(locks, g => 'dir:' + g.workDir)
    const sessions = new GroupMemberSessions(mkdtempSync(join(tmpdir(), 'chief-group-lock-')))
    const g: GroupContext = { scope: 's', workspaceId: 'w', groupId: 'g', workspaceName: 'w', title: 't', workDir: '/repo', sessions, commandsPath: '/dev/null' }
    const sink: MemberCallSink = { stepped() {}, tool() {}, touched() {}, approval() {}, finished() {} }
    const ended = placed.wrap({ ...new FakeRunner(), run: async () => {}, continue: async () => {}, cancel() { return true }, dispose() {},
      reattach: async (_call, s) => { s.finished('c1', { text: 'done', status: 'completed', toolCalls: 1 }); return true } })
    await expect(ended.reattach({ callId: 'c1', group: g, member: { id: 'm', name: 'm', kind: 'dsh' }, identity: '' }, sink)).resolves.toBe(true)
    expect(locks.busy('dir:/repo')).toBe(false)
    const gone = placed.wrap(new FakeRunner())
    await expect(gone.reattach({ callId: 'c2', group: g, member: { id: 'm', name: 'm', kind: 'dsh' }, identity: '' }, sink)).resolves.toBe(false)
    expect(locks.busy('dir:/repo')).toBe(false)
    placed.dispose()
  })
})

describe('工作区共同经验入口', () => {
  it('截止日期按工作区时区解析，拒绝非法日历日期与代填系统操作', async () => {
    const f = fixture(), ws = await f.workspace()
    const path = '/' + ws.id + '/staff?experience=shared'
    const save = (extra: Record<string, unknown>) => f.call<StaffView>(path,
      {requestId:f.id(), action:'learn', audience:'shared', text:'本区验收方法', ...extra})
    expect((await save({expiresOn:'2040-02-30'})).status).toBe(400)
    expect((await save({actor:'system'})).status).toBe(400)
    expect(await save({expiresOn:'2040-02-29'})).toMatchObject({status:200, data:{timeZone:'Asia/Shanghai',
      sharedExperiences:[{expiresAt:'2040-02-29T16:00:00.000Z', maintenance:{actor:'manual', action:'learn'}}]}})
  })

  it('列表、写入回执和历史只返回共同经验，幕僚专属仍可在幕僚入口查看', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const path = '/' + ws.id + '/staff'
    const shared = path + '?experience=shared'
    const privateText = '只交给工程师的核对方法'
    const commonText = '工作区共同核对方法'
    const personal = await f.call<StaffView>(path, {requestId:f.id(), action:'learn', staffId:'engineer', text:privateText})
    const privateId = personal.data.memories[0]!.id
    await f.call(path, {requestId:f.id(), action:'revise', staffId:'engineer', memoryId:privateId, text:'他的新版'})
    const common = await f.call<StaffView>(shared, {requestId:f.id(), action:'learn', audience:'shared', text:commonText})
    expect(common).toMatchObject({status:200, data:{members:[], available:[], memories:[], received:[],
      sharedExperiences:[{text:commonText, audience:'shared'}]}})
    const commonId = common.data.sharedExperiences![0]!.id
    const listed = await f.call<StaffView>(shared)
    expect(listed.data).toEqual(common.data)
    expect(JSON.stringify(listed.data)).not.toContain(privateId)
    const history = (id: string) => `&memory=${id}&version=1`
    expect(await f.call(shared + history(privateId))).toMatchObject({status:404})
    expect(await f.call(path + '?' + history(privateId).slice(1))).toMatchObject({status:200, data:{memory:{text:privateText}}})
    expect(await f.call(shared + history(commonId))).toMatchObject({status:200, data:{memory:{text:commonText}}})
    expect(await f.call(shared, {requestId:f.id(), action:'retire', staffId:'engineer', memoryId:privateId})).toMatchObject({status:400})
    expect(await f.call<StaffView>(path)).toMatchObject({status:200, data:{memories:[{id:privateId, text:'他的新版', status:'active'}]}})
  })
})

describe('归档的工作区：群不再干活', () => {
  const archive = (f: ReturnType<typeof fixture>, ws: V2Workspace) => f.call<{ workspace: V2Workspace; error: string }>('/' + ws.id + '/archive', { requestId: f.id() })

  it('有成员在干活时拒绝归档；叫停后可归档，之后群停掉、幕僚改动与成员被叫都被拒绝', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    await f.say(session, '@工程师 查一下端点')
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    expect(await archive(f, ws)).toMatchObject({ status: 409, data: { error: '有回合正在运行，请等它结束或叫停后再归档' } })
    expect((await f.call('/' + ws.id + '/sessions/' + session.id + '/stop', { requestId: f.id() })).status).toBe(200)
    await vi.waitFor(async () => expect((await f.view(session)).data.group.members.every(m => m.status === 'idle')).toBe(true))
    expect((await archive(f, ws)).status).toBe(200)
    expect(f.host().loaded(session.id)).toBeUndefined()
    // Staff of an archived workspace take no changes, through the route and the store.
    expect(await f.call('/' + ws.id + '/staff', { requestId: f.id(), action: 'leave', staffId: 'researcher' })).toMatchObject({ status: 409, data: { error: WORKSPACE_ARCHIVED } })
    const guarded = new WorkspaceStaffStore(f.root, scope, () => NATIVE, id => f.store().workspace(id), undefined, id => workspaceArchived(f.store().workspace(id)))
    expect(() => guarded.apply(ws.id, { action: 'join', staffId: 'engineer', duty: '再加一份职责', requestId: f.id() })).toThrow(WORKSPACE_ARCHIVED)
    expect(guarded.view(ws.id).members.map(m => m.id)).toEqual(['engineer', 'researcher'])
    // Reading the group opens its engine read-only: nothing it holds is changed, and nobody can be called through it.
    expect((await f.view(session)).status).toBe(200)
    const engine = await f.host().engine(session)
    expect(engine.readOnly).toBe(true)
    const lines = engine.ledger.lastSeq
    expect(() => engine.say('@工程师 再查一遍')).toThrow(WORKSPACE_ARCHIVED)
    expect(() => engine.note({ speaker: 'liaison', text: '记一笔' })).toThrow(WORKSPACE_ARCHIVED)
    expect(engine.ledger.lastSeq).toBe(lines)
    expect(f.codex.count('engineer')).toBe(1)
  })

  it('打开已归档工作区的群只读：不续跑、不存盘、不记失败；恢复后照常开工', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    await f.say(session, '@工程师 查一下端点')
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    f.codex.answer('engineer', '查完了')
    await vi.waitFor(async () => expect((await f.view(session)).data.group.members.every(m => m.status === 'idle')).toBe(true))
    expect((await archive(f, ws)).status).toBe(200)
    f.restart()
    const dir = f.host().paths(session).dir
    const board = join(f.root, 'ops', 'superhub-v2', workspaceFingerprint(scope) + '.json')
    const snapshot = () => [readFileSync(board, 'utf8'), ...readdirSync(dir).sort().map(name => name + ':' + statSync(join(dir, name)).mtimeMs + ':' + readFileSync(join(dir, name), 'utf8'))]
    const before = snapshot()
    const read = await f.view(session)
    expect(read).toMatchObject({ status: 200, data: { messages: [{ text: '@工程师 查一下端点' }, { text: '查完了' }] } })
    expect(read.data.group.members.map(m => m.status)).toEqual(['idle', 'idle', 'idle'])
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(snapshot()).toEqual(before)
    // Restored: the next use starts the group as usual (no restart line, no failure), and the owner's words call the member.
    expect((await f.call('/' + ws.id + '/restore', { requestId: f.id() })).status).toBe(200)
    expect((await f.say(session, '@工程师 再查一遍')).status).toBe(200)
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(2))
    expect((await f.host().engine(session)).readOnly).toBe(false)
    expect((await f.view(session)).data.messages.filter(m => m.kind === 'event')).toEqual([])
  })

  it('重启后已归档工作区的群不被唤醒、不续跑；恢复后照常', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    await f.say(session, '@工程师 查一下端点')
    await vi.waitFor(() => expect(f.codex.count('engineer')).toBe(1))
    f.codex.alive.add(f.codex.last('engineer').call.callId)
    // Archived while the call was in flight (written straight to the board): boot leaves the group alone.
    const file = join(f.root, 'ops', 'superhub-v2', workspaceFingerprint(scope) + '.json')
    const board = JSON.parse(readFileSync(file, 'utf8'))
    board.workspaces.find((row: V2Workspace) => row.id === ws.id).archivedAt = '2026-11-24T08:00:00.000Z'
    writeFileSync(file, JSON.stringify(board))
    f.restart()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(f.codex.reattached).toEqual([])
    expect(f.host().loaded(session.id)).toBeUndefined()
    expect((await f.call('/' + ws.id + '/restore', { requestId: f.id() })).status).toBe(200)
    f.restart()
    await vi.waitFor(() => expect(f.codex.reattached).toHaveLength(1))
  })
})

describe('群聊发言分页', () => {
  it('账本按 g-<seq> 游标取窗口，头像只算窗口内的发言人和成员', async () => {
    const f = fixture()
    const ws = await f.workspace()
    const session = await f.group(ws)
    const engine = await f.host().engine(session)
    for (let i = 1; i <= 120; i++) engine.note({ speaker: 'liaison', text: '记录第 ' + i + ' 条' })
    const path = '/' + ws.id + '/sessions/' + session.id
    type Paged = { messages: GroupMessage[]; page?: { older: boolean; newer: boolean }; group: unknown; portraits: Record<string, unknown> }
    const legacy = (await f.call<Paged>(path)).data
    expect(legacy.messages).toHaveLength(120)
    expect(legacy.page).toBeUndefined()
    const tail = (await f.call<Paged>(path + '?limit=40')).data
    expect(tail.messages.map(m => m.id)).toEqual(legacy.messages.slice(80).map(m => m.id))
    expect(tail.page).toEqual({ older: true, newer: false })
    expect(tail.group).toEqual(legacy.group)
    const before = (await f.call<Paged>(path + '?limit=40&before=' + tail.messages[0]!.id)).data
    expect(before.messages.map(m => m.id)).toEqual(legacy.messages.slice(40, 80).map(m => m.id))
    const around = (await f.call<Paged>(path + '?limit=20&around=g-10')).data
    expect(around.messages[0]!.id).toBe('g-1')
    expect(around.messages.map(m => m.id)).toContain('g-10')
    expect(around.page).toEqual({ older: false, newer: true })
    expect(Object.keys(tail.portraits).sort()).toEqual(Object.keys(legacy.portraits).sort())
    expect((await f.call(path + '?around=g-999')).status).toBe(410)
  })
})

describe('分页不隐藏等主人选择的消息', () => {
  it('窗口之外仍待选择的接口人消息随响应附在 pinned 里，选过之后不再附', async () => {
    const f = fixture({judge:'ambiguous'})
    const ws = await f.workspace()
    const job = f.route().assign('pin-setup','研究员检查报价',undefined,ws.id,undefined,undefined,'researcher')
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    expect((await f.say(job.session,'可以验收了')).status).toBe(200)
    const note = (await f.view(job.session)).data.messages.find(row => row.actions?.length)!
    expect(note.actions!.some(action => !action.done)).toBe(true)
    const engine = await f.host().engine(job.session)
    for (let i = 1; i <= 60; i++) engine.note({ speaker: 'liaison', text: '后来的记录 ' + i })
    const path = '/' + ws.id + '/sessions/' + job.session.id
    type Paged = { messages: GroupMessage[]; pinned?: GroupMessage[] }
    const tail = (await f.call<Paged>(path + '?limit=40')).data
    expect(tail.messages.some(row => row.id === note.id)).toBe(false)
    expect(tail.pinned).toEqual([expect.objectContaining({id: note.id, actions: note.actions})])
    expect((await f.call<Paged>(path + '?limit=40&around=' + note.id)).data.pinned).toBeUndefined()
    expect((await f.call<Paged>(path)).data.pinned).toBeUndefined()
    const owner = (await f.view(job.session)).data.messages.find(row => row.held === 'choosing')!
    expect((await f.call(path + '/messages/' + owner.id + '/forward', {requestId:f.id()})).status).toBe(200)
    expect((await f.call<Paged>(path + '?limit=40')).data.pinned).toBeUndefined()
  })
})

describe('专属幕僚的执行器与模型', () => {
  it('专属幕僚按自己的执行器进群：Codex 走编程工具，改回 DSH 后换新会话并用指定模型；全局角色卡的幕僚不接受专属设置', async () => {
    const f = fixture()
    const ws = await f.workspace(), session = await f.group(ws)
    const staffCall = (body: Record<string, unknown>) => f.call<StaffView>('/' + ws.id + '/staff', {requestId: f.id(), ...body})
    const created = await staffCall({action: 'create', name: '六爻卦师', brief: '依据六爻引擎排盘并解卦。', executor: 'codex'})
    expect(created.status).toBe(200)
    const member = created.data.members.find(row => row.name === '六爻卦师')!
    expect(member).toMatchObject({executor: 'codex', homeWorkspaceId: ws.id})
    await f.say(session, '@六爻卦师 起一卦')
    await vi.waitFor(() => expect(f.codex.count(member.id)).toBe(1))
    expect(f.codex.last(member.id).call.member).toMatchObject({kind: 'codex'})
    f.codex.answer(member.id, '已起卦。', false)

    const edited = await staffCall({action: 'edit', staffId: member.id, executor: 'dsh', model: 'openai-codex/gpt-6.1-sol', reasoningEffort: 'high'})
    expect(edited.status).toBe(200)
    const saved = edited.data.members.find(row => row.id === member.id)!
    expect(saved).toMatchObject({model: 'openai-codex/gpt-6.1-sol', reasoningEffort: 'high', name: '六爻卦师', brief: '依据六爻引擎排盘并解卦。'})
    expect(saved).not.toHaveProperty('executor')
    await f.say(session, '@六爻卦师 再起一卦')
    await vi.waitFor(() => expect(f.dsh.count(member.id)).toBe(1))
    expect(f.dsh.last(member.id).call.member).toMatchObject({kind: 'dsh', model: {provider: 'openai-codex', model: 'gpt-6.1-sol', reasoningEffort: 'high'}})
    expect(f.codex.count(member.id)).toBe(1)

    // Clearing the model clears its effort; a malformed value or another executor is refused without a change.
    expect((await staffCall({action: 'edit', staffId: member.id, executor: 'remote'})).status).toBe(400)
    expect((await staffCall({action: 'edit', staffId: member.id, model: 'gpt-6.1-sol'})).status).toBe(400)
    const cleared = await staffCall({action: 'edit', staffId: member.id, model: ''})
    expect(cleared.data.members.find(row => row.id === member.id)).not.toHaveProperty('reasoningEffort')
    expect((await staffCall({action: 'edit', staffId: member.id, reasoningEffort: 'high'})).status).toBe(400)

    const global = await f.call<{error: string}>('/staff', {requestId: f.id(), action: 'edit', staffId: 'engineer', executor: 'dsh'}, true)
    expect(global).toMatchObject({status: 409, data: {error: expect.stringContaining('以全局角色卡为准')}})
  })
})

describe('群里接口人回合的主人来源', () => {
  const waitFor = (check: () => void | Promise<void>) => vi.waitFor(check, {timeout: 3000, interval: 15})

  it('只有主人发言叫起、或宿主转交主人答复的接口人回合在进行时才有主人来源', async () => {
    const question = '六爻卦师用哪个模型？'
    const f = fixture({coordinate: async input => {
      if (input.turn === 'liaison' && input.source.text === question) return {kind: 'ask', text: question, sourceSeq: input.source.seq}
      return {kind: 'none'}
    }})
    const ws = await f.workspace(), session = await f.group(ws)
    const source = (callId: string) => f.host().ownerTurn(session.id, callId)
    const said = await f.say(session, '创建一个幕僚叫六爻卦师')
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(1))
    const first = f.dsh.last('liaison').call.callId
    expect(source(first)).toMatchObject({speakerId: 'owner', text: '创建一个幕僚叫六爻卦师', seq: Number(said.data.messageId.slice(2))})
    // Once the turn has ended its call carries no owner words.
    f.dsh.answer('liaison', question, false)
    await waitFor(() => expect(source(first)).toBeUndefined())

    // A member's call, and the liaison's call a member started, have none.
    await f.say(session, '@研究员 查一下六爻引擎')
    await waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    expect(source(f.dsh.last('researcher').call.callId)).toBeUndefined()
    f.dsh.answer('researcher', '@接口人 引擎在 divination/liuyao.py，请你看看', false)
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(2))
    expect(source(f.dsh.last('liaison').call.callId)).toBeUndefined()
    f.dsh.answer('liaison', '收到。', false)

    // The host's hand-over of the owner's answer points at the owner's own line.
    const pending = async () => (await f.call<{items: OwnerAction[]}>('/owner-actions', undefined, true)).data.items
    await waitFor(async () => expect(await pending()).toHaveLength(1))
    const [action] = await pending()
    const calls = f.dsh.count('liaison')
    expect((await f.call('/owner-actions/' + action!.id + '/reply', {requestId: 'owner-answer', text: 'gpt 6.1 sol high'}, true)).status).toBe(200)
    await waitFor(() => expect(f.dsh.count('liaison')).toBe(calls + 1))
    expect(source(f.dsh.last('liaison').call.callId)).toMatchObject({speakerId: 'owner', text: 'gpt 6.1 sol high', requestId: expect.any(String)})
  })
})

describe('个人记忆：主人在群里说的话登记为来源', () => {
  function memorySpy() {
    let broken = false
    const recorded: MemoryOwnerSource[] = [], superseded: string[] = [], retracted: string[] = []
    const memory = {
      recordOwnerSource: (source: MemoryOwnerSource) => { if (broken) throw new Error('库暂时不可用'); recorded.push(source) },
      supersedeOwnerSource: (sourceId: string) => { superseded.push(sourceId) },
      retractSession: (sessionId: string) => { retracted.push(sessionId) },
    }
    return { memory, recorded, superseded, retracted, ids: () => [...new Set(recorded.map(row => row.sourceId))], break: (value: boolean) => { broken = value } }
  }

  it('没有经验学习器也照样在成功返回前登记；只登记主人的话，重放不重复；删除会话收回来源', async () => {
    const spy = memorySpy()
    const f = fixture({ memory: spy.memory })
    const ws = await f.workspace(), session = await f.group(ws)
    const said = await f.say(session, '@研究员 我有一本青岚谱字帖，最近搁置了')
    expect(said.status).toBe(200)
    const seq = Number(said.data.messageId.slice(2))
    expect(spy.recorded).toEqual([expect.objectContaining({ sourceId: `group:${session.id}:${seq}`, channel: 'group', revision: 'initial',
      workspaceId: ws.id, sessionId: session.id, messageId: said.data.messageId, text: '@研究员 我有一本青岚谱字帖，最近搁置了' })])
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', '记下了。', false)
    expect(spy.ids()).toEqual([`group:${session.id}:${seq}`])
    const body = { requestId: 'same-words', text: '再说一遍' }
    await f.call('/' + ws.id + '/sessions/' + session.id + '/messages', body)
    await f.call('/' + ws.id + '/sessions/' + session.id + '/messages', body)
    expect(spy.ids()).toHaveLength(2)
    expect((await f.call('/' + ws.id + '/sessions/' + session.id + '/delete', { requestId: f.id() })).status).toBe(200)
    expect(spy.retracted).toEqual([session.id])
  })

  it('账本已写、登记失败或重启打断：之后在这个群发言时补登；改稿作废旧来源并登记新原话', async () => {
    const spy = memorySpy()
    const f = fixture({ memory: spy.memory })
    const ws = await f.workspace(), session = await f.group(ws)
    spy.break(true)
    const lost = await f.say(session, '我周末一般在家练字')
    expect(lost.status).toBe(200)
    expect(spy.recorded).toEqual([])
    spy.break(false)
    f.restart()
    const next = await f.say(session, '@研究员 帮我排一下周末')
    expect(spy.ids()).toEqual(expect.arrayContaining([`group:${session.id}:${lost.data.messageId.slice(2)}`, `group:${session.id}:${next.data.messageId.slice(2)}`]))
    await vi.waitFor(() => expect(f.dsh.count('researcher')).toBe(1))
    f.dsh.answer('researcher', '好的。', false)

    const edit = await f.call<{ traceId: string; messageId: string }>('/' + ws.id + '/sessions/' + session.id + '/messages/' + next.data.messageId + '/edit',
      { requestId: f.id(), expectedTraceId: 'initial', text: '@研究员 帮我排一下周日' })
    expect(edit.status).toBe(200)
    expect(spy.superseded).toEqual([`group:${session.id}:${next.data.messageId.slice(2)}`])
    expect(spy.recorded.at(-1)).toMatchObject({ text: '@研究员 帮我排一下周日', revision: edit.data.traceId, traceId: edit.data.traceId })
  })
})

describe('工单计划的只读预览', () => {
  it.each([false,true])('使用当前名册、不泄漏资料或增加回合，重启可重放（SQLite %s）', async sqlite => {
    const f = fixture({sqlite})
    const ws = await f.workspace(), session = await f.group(ws)
    const created = await f.call<{order:V2Delegation}>('/'+ws.id+'/orders',{
      sessionId:session.id,requestId:f.id(),title:'评估开源项目',promise:'按公开资料评估风险',
    })
    const order = created.data.order
    expect(created.status).toBe(200)
    const before = structuredClone(f.order(ws,order.id))
    const path = '/'+ws.id+'/orders/'+order.id+'/plan'
    const read = () => f.call<{plan:import('../src/core/workspace-plan.ts').PlanContext}>(path)
    const first = await read()
    expect(first.status).toBe(200)
    expect(first.data.plan.members.map(m => m.id).sort()).toEqual(['engineer','liaison','researcher'])
    expect(first.data.plan.turns).toBe(before.remainingTurns)
    expect(first.data.plan.members.every(m => m.capabilities.join() === '分析')).toBe(true)
    const {draftPlan} = await import('../src/core/workspace-plan.ts')
    const options = {mode:'balanced' as const,reviews:2,slots:3,calls:5,risk:false,stable:false,stopPerformance:false}
    const directions = ['技术','产品','生态']
    const proposal = draftPlan(first.data.plan.input,directions,options,true)
    const replay = () => f.call(path,{action:'preview',proposal,directions,options,performance:true})
    expect((await replay()).data).toMatchObject({preview:{need:6,shortCalls:1,decision:true}})
    proposal.steps[0]!.needs = ['summary']
    expect((await replay()).status).toBe(400)
    proposal.steps[0]!.needs = []
    expect(JSON.stringify(first.data.plan)).not.toMatch(/评估开源项目|token|memories|brief|message|prompt/)
    expect((await read()).data).toEqual(first.data)
    f.restart()
    expect((await read()).data).toEqual(first.data)
    expect((await replay()).data).toMatchObject({preview:{need:6,shortCalls:1,decision:true}})
    expect(f.order(ws,order.id)).toEqual(before)
    expect(f.dsh.count('liaison')).toBe(0)
    expect(f.codex.count('engineer')).toBe(0)
    expect((await f.call(path,{requestId:f.id(),action:'dispatch'})).status).not.toBe(200)
  })
})

describe.each([false, true])('工单计划的实际派工（SQLite %s）', sqlite => {
  const waitFor = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 3000, interval: 15 })
  const findings = ['技术验证通过。', '产品验证通过。', '生态验证通过。']
  type Plan = import('../src/core/workspace-plan.ts').PlanContext
  type Options = import('../src/core/workspace-plan.ts').PlanOptions

  async function planOrder({project, promise = '请根据公开材料汇总验证结论。', reporting = 'final', planNative}:
    {project?: string; promise?: string; reporting?: 'final' | 'each'; planNative?: PlanNative} = {}) {
    const coordinate = vi.fn<EngagementCoordinator>(async () => ({kind: 'none'}))
    const f = fixture({sqlite, coordinate, planNative})
    const ws = await f.workspace()
    if (project) {
      expect((await f.call('/' + ws.id + '/directory', {requestId: f.id(), directory: project})).status).toBe(200)
    }
    const session = await f.group(ws)
    const created = await f.call<{order: V2Delegation}>('/' + ws.id + '/orders', {
      sessionId: session.id, requestId: f.id(), title: '评估开源项目', promise, planFirst: true, reporting,
      ...project && {permission: 'ask'},
    })
    expect(created).toMatchObject({status: 200, data: {order: {status: 'waiting', remainingTurns: 10}}})
    const id = created.data.order.id
    const base = '/' + ws.id + '/orders/' + id
    const read = async () => {
      const response = await f.call<{plan: Plan}>(base + '/plan')
      expect(response.status).toBe(200)
      return response.data.plan
    }
    const post = (body: Record<string, unknown>) => f.call<{plan: Plan; error?: string}>(base + '/plan', body)
    const {draftPlan} = await import('../src/core/workspace-plan.ts')
    const start = (ctx: Plan, directions = ['技术', '产品', '生态'], changes: Partial<Options> = {}, performance = false) => {
      const options: Options = {mode: 'balanced', slots: 3, reviews: 0, risk: false, stable: false, stopPerformance: false, ...changes}
      return {action: ctx.run ? 'revise' : 'start', requestId: f.id(), input: ctx.input, expectedVersion: ctx.run?.version ?? 0,
        directions, performance, options, proposal: draftPlan(ctx.input, directions, options, performance)}
    }
    const calls = () => [f.dsh, f.codex].flatMap(runner => runner.calls.map(call => ({runner, call})))
    const step = (name: string, version = 1, attempt = 1) => {
      const key = 'plan:' + JSON.stringify([id, version, name, attempt])
      const matches = calls().filter(({call}) => call.planKey === key)
      expect(matches, '每次尝试只有一个成员实际接手 ' + key).toHaveLength(1)
      const {runner, call} = matches[0]!
      expect(call.workOrderId).toBe(id)
      const finish = (text: string, usage = {calls: 1, tools: 0, actions: 0}) =>
        runner.sinks.get(call.callId)!.finished(call.callId, {status: 'completed', text, toolCalls: usage.tools, planUsage: usage})
      return {runner, call, finish}
    }
    const order = () => f.order(ws, id)
    const reports = () => f.store().resultNotices().filter(row => row.orderId === id)
    return {f, coordinate, base, read, start, post, calls, step, order, reports}
  }

  it('只读预览、冒充授权的提案、预算不足和旧输入均不能触发派工', async () => {
    const t = await planOrder()
    const ctx = await t.read()
    expect(ctx.enabled).toBe(true)
    expect(ctx.run).toBeUndefined()
    const command = t.start(ctx)
    expect((await t.post({...command, action: 'preview'})).status).toBe(200)
    for (const action of [['start'], 0, false]) {
      expect((await t.post({...t.start(ctx), action})).status).toBe(400)
    }
    expect((await t.post(t.start(ctx, undefined, {slots: 0}))).status).toBe(400)
    expect((await t.post({...t.start(ctx), hard: {turns: 0}})).status).toBe(409)
    expect((await t.post(t.start(ctx, undefined, {calls: 6}))).status).toBe(409)
    for (const hard of [{turns: 3}, {calls: 6}, {tools: 20}, {millis: 60_000}, {micros: 100_000}]) {
      const response = await t.post({...t.start(ctx), hard, guarantees: Object.keys(hard), authorized: true})
      expect([400, 409]).toContain(response.status)
      expect(response.data.error).toMatch(/预算|回合|不足|硬上限|保证|额度|限制/)
    }
    const broken = t.start(ctx)
    broken.proposal.steps[0]!.needs = ['summary']
    expect((await t.post(broken)).status).toBe(400)
    const added = t.start(ctx)
    added.proposal.steps[0]!.write = '未经主人许可的写入'
    expect((await t.post(added)).status).toBe(400)
    const permission = t.order().permission === 'read-only' ? 'ask' : 'read-only'
    expect((await t.f.call(t.base + '/permission', {requestId: t.f.id(), permission})).status).toBe(200)
    expect((await t.read()).input).not.toBe(command.input)
    expect((await t.post(command)).status).toBe(409)
    expect(t.calls()).toHaveLength(0)
    expect(t.order().remainingTurns).toBe(10)
    expect((await t.read()).run).toBeUndefined()
    expect(t.coordinate).not.toHaveBeenCalled()
  })

  it('新登记的到件条件尚未满足，新旧页面均不能提前接手', async () => {
    const t = await planOrder({promise: '供应商答应明天下午给我报价。'})
    const initial = t.order()
    const before = await t.read()
    const at = new Date().toISOString()
    t.f.store().saveFollowup(initial.workspaceId, initial.id, 1, mutationKey(['followup'], {requestId: t.f.id()}), state => {
      state.commitments.push({
        kind: 'theirs', id: 'waiting-quote', quote: initial.promise, person: '供应商', recordedAt: at,
        source: {kind: 'session', sessionId: initial.sessionId, traceId: 'initial', messageId: 'm', author: '我', at},
        condition: {
          grant: 'quote', item: '报价', material: '报价', history: [],
          tracking: {version: 1, traceId: 'initial', owner: '接口人', checkAt: '2030-01-01T09:00:00Z', zone: 'UTC'},
        },
      })
    })
    const current = await t.read()
    for (const page of [before, current]) expect((await t.post(t.start(page, ['核查报价']))).status).toBe(409)
    expect(current.blocked).toBeTruthy()
    expect((await t.read()).run).toBeUndefined()
    expect(t.calls()).toHaveLength(0)
    expect(t.order().remainingTurns).toBe(10)
  })

  it('等待调整的计划保留派工权，主人群聊点名不会绕开已确认的预算', async () => {
    const t = await planOrder()
    const start = t.start(await t.read(), ['技术'])
    expect((await t.post({...start, hard: {turns: 2}})).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(1))
    t.step('work1').finish('[PASS]')
    await waitFor(async () => expect((await t.read()).run?.status).toBe('waiting'))
    const order = t.order()
    const session = t.f.store().session(order.workspaceId, order.sessionId)
    const response = await t.f.say(session, '@工程师 请继续核查。', {workOrderId: order.id})
    expect(response.status).toBe(200)
    await t.f.view(session)
    expect(t.calls()).toHaveLength(1)
    expect(t.order().remainingTurns).toBe(9)
    expect((await t.read()).run?.used.turns).toBe(1)
  })

  it('计划步骤传入原始委托对象和交付要求，每名研究员都能看到', async () => {
    const t = await planOrder({promise: '请判断开源项目Delta42能否采用，列出今明两年预计成本。'})
    expect((await t.post(t.start(await t.read()))).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(3))
    for (const {call} of t.calls()) {
      const input = call.prompt + call.identity
      expect(input).toContain('Delta42')
      expect(input).toContain('今明两年预计成本')
    }
  })

  it('计划只传递本单材料，研究员的个人经验不进入汇总，也不妨碍已授权的成果交付', async () => {
    const t = await planOrder({promise: '请提交命理分析，列出依据。'})
    const lesson = '命理分析先列结论再列依据'
    t.f.staff().apply(t.order().workspaceId, {action: 'learn', staffId: 'researcher', text: lesson, requestId: t.f.id()})
    const start = t.start(await t.read(), ['命理分析'])
    start.proposal.steps[0]!.preferred = 'researcher'
    start.proposal.steps.find(s => s.kind === 'summary')!.preferred = 'liaison'
    expect((await t.post(start)).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(1))
    const work = t.step('work1')
    expect(work.call.member.id).toBe('researcher')
    expect(work.call.experience).toBeUndefined()
    expect(work.call.memory).toBeUndefined()
    expect(work.call.prompt + work.call.identity).not.toContain(lesson)
    const result = '依据命盘，宜十二月入职。'
    work.finish(result)
    await waitFor(() => expect(t.calls()).toHaveLength(2))
    const summary = t.step('summary')
    expect(summary.call.member.id).toBe('liaison')
    expect(summary.call.prompt).toContain(result)
    expect(summary.call.prompt + summary.call.identity).not.toContain(lesson)
    summary.finish(result)
    await waitFor(async () => expect((await t.read()).run?.status).toBe('completed'))
    expect(t.reports()[0]?.text).toContain(result)
    expect(t.reports()[0]?.text).not.toContain(lesson)
  })

  it('分工提案已接手时断电，保留扣额、拒绝重发，按余额重新开工', async () => {
    const propose = vi.fn<PlanNative['propose']>(async ({signal}) => new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(Error('shutdown')), {once: true})
    }))
    const t = await planOrder({planNative: {available: () => true, propose, review: vi.fn<PlanNative['review']>()}})
    const command = {...t.start(await t.read(), ['技术'], {slots: 1}), action: 'propose'}
    const pending = t.post(command)
    await waitFor(() => expect(propose).toHaveBeenCalledTimes(1))
    expect((await t.post(t.start(await t.read(), ['技术']))).status).toBe(409)
    t.f.restart()
    expect((await pending).status).toBe(409)
    await waitFor(() => expect(t.order().reason).toMatch(/^分工提案.*不会重发/))
    expect((await t.post(command)).status).toBe(409)
    expect(t.calls()).toHaveLength(0)
    expect(t.order().remainingTurns).toBe(9)
    const start = t.start(await t.read(), ['技术'], {slots: 1})
    start.proposal.steps[0]!.preferred = 'liaison'
    expect((await t.post(start)).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(1))
    expect(t.calls()[0]!.call.member.id).toBe('liaison')
    const {run} = await t.read()
    expect(run?.used.turns).toBe(1)
    expect(run?.reserved.turns).toBe(1)
    expect(run?.unknown).toContain('calls')
    expect(t.order().remainingTurns).toBe(8)
    expect(propose).toHaveBeenCalledTimes(1)
  })

  it('工单已要求双审，分工提案不能私自取消，也不能把普通同群发言当作独立核查', async () => {
    const t = await planOrder({promise: '整理技术分析，请另两位成员独立核实。'})
    const ctx = await t.read()
    const omitted = await t.post(t.start(ctx, ['技术']))
    expect(omitted.status).toBe(409)
    expect(omitted.data.error).toMatch(/双审|核查/)
    expect(t.calls()).toHaveLength(0)
    expect((await t.post(t.start(ctx, ['技术'], {reviews: 2}))).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(1))
    t.step('work1').finish(findings[0]!)
    await waitFor(async () => expect((await t.read()).run?.status).toBe('waiting'))
    expect(t.calls()).toHaveLength(1)
    expect(t.reports()).toHaveLength(0)
  })

  it('只有一名独立核查人，恢复计划不能让同一人充当第二名核查人', async () => {
    const review = vi.fn<PlanNative['review']>(async ({key, content}) => ({
      childId: 'receipt-' + key, verdict: 'pass' as const, evidence: content,
    }))
    const planNative = {available: () => true, review, propose: vi.fn<PlanNative['propose']>()}
    const t = await planOrder({promise: '整理技术分析，请另两位成员独立核实。', planNative})
    const ctx = await t.read()
    const start = t.start(ctx, ['技术'], {reviews: 2})
    start.proposal.steps[0]!.preferred = 'liaison'
    expect((await t.post(start)).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(1))
    t.step('work1').finish(findings[0]!)
    await waitFor(async () => expect((await t.read()).run?.status).toBe('waiting'))
    const resume = await t.post({action: 'resume', requestId: t.f.id(), input: ctx.input, expectedVersion: 1})
    expect([200, 409]).toContain(resume.status)
    await waitFor(async () => expect((await t.read()).run?.status).toBe('waiting'))
    expect(review.mock.calls.length).toBeLessThanOrEqual(1)
    for (const [input] of review.mock.calls) expect(input.name).toBe('研究员')
    expect(t.calls()).toHaveLength(1)
    expect(t.reports()).toHaveLength(0)
  })

  it('并发重放只接手一次，三路材料全部到齐才汇总，旧协调器不会再次派工', async () => {
    const t = await planOrder()
    const command = {...t.start(await t.read()), hard: {turns: 4}}
    const both = await Promise.all([t.post(command), t.post(command)])
    expect(both.map(r => r.status)).toEqual([200, 200])
    expect((await t.post({...command, hard: {turns: 5}})).status).toBe(409)
    await waitFor(() => expect(t.calls()).toHaveLength(3))
    const active = [t.step('work1'), t.step('work2'), t.step('work3')]
    expect(new Set(active.map(({call}) => call.member.id)).size).toBe(3)
    expect(t.order().remainingTurns).toBe(7)
    active[1]!.finish(findings[1]!, {calls: 2, tools: 1, actions: 1})
    active[0]!.finish(findings[0]!)
    await waitFor(async () => expect((await t.read()).run?.steps.filter(s => s.state === 'done')).toHaveLength(2))
    expect(t.calls()).toHaveLength(3)
    expect(t.reports()).toHaveLength(0)
    active[2]!.finish(findings[2]!)
    await waitFor(() => expect(t.calls()).toHaveLength(4))
    const summary = t.step('summary')
    for (const text of findings) expect(summary.call.prompt).toContain(text)
    summary.finish(findings.join(''))
    await waitFor(async () => expect((await t.read()).run?.status).toBe('completed'))
    const {run} = await t.read()
    expect(run?.used).toMatchObject({turns: 4, calls: 5, tools: 1})
    expect(run?.reserved.turns).toBe(0)
    expect(run?.unknown).toContain('micros')
    expect(t.reports()).toHaveLength(1)
    const report = t.reports()[0]!
    for (const text of findings) expect(report.text).toContain(text)
    t.f.restart()
    expect((await t.post(command)).status).toBe(200)
    expect((await t.read()).run?.status).toBe('completed')
    expect(t.reports()).toEqual([report])
    expect(t.calls()).toHaveLength(4)
    expect(t.order().remainingTurns).toBe(6)
    expect(t.coordinate).not.toHaveBeenCalled()
  })

  it('一个并发位先排队，断电后接回同一回合，不再扣费', async () => {
    const t = await planOrder()
    const command = t.start(await t.read(), ['技术', '产品'], {slots: 1})
    expect((await t.post(command)).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(1))
    const first = t.step('work1')
    first.runner.alive.add(first.call.callId)
    t.f.restart()
    await waitFor(() => expect(first.runner.reattached).toContain(first.call.callId))
    expect((await t.post(command)).status).toBe(200)
    expect(t.calls()).toHaveLength(1)
    expect(t.order().remainingTurns).toBe(9)
    first.finish(findings[0]!)
    await waitFor(() => expect(t.calls()).toHaveLength(2))
    t.step('work2').finish(findings[1]!)
    await waitFor(() => expect(t.calls()).toHaveLength(3))
    t.step('summary').finish(findings.slice(0, 2).join(''))
    await waitFor(async () => expect((await t.read()).run?.status).toBe('completed'))
    expect(t.order().remainingTurns).toBe(7)
    expect(t.reports()).toHaveLength(1)
  })

  it('已扣额但执行器丢失回执，重启后不再派出，不释放未知用量', async () => {
    const t = await planOrder()
    const command = t.start(await t.read(), ['技术'])
    expect((await t.post(command)).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(1))
    t.f.restart()
    await waitFor(async () => expect((await t.read()).run?.steps[0]?.state).toBe('unknown'))
    expect((await t.post(command)).status).toBe(200)
    expect((await t.read()).run?.reserved.turns).toBe(1)
    expect(t.calls()).toHaveLength(1)
    expect(t.order().remainingTurns).toBe(9)
    expect(t.reports()).toHaveLength(0)
  })

  it('排队时成员离开，其他方向继续，成员回来后只补缺失的一支', async () => {
    const t = await planOrder()
    const command = t.start(await t.read(), undefined, {slots: 1})
    command.proposal.steps[1]!.preferred = 'engineer'
    expect((await t.post(command)).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(1))
    const staffPath = '/' + t.order().workspaceId + '/staff'
    expect((await t.f.call(staffPath, {requestId: t.f.id(), action: 'leave', staffId: 'engineer'})).status).toBe(200)
    t.step('work1').finish(findings[0]!)
    await waitFor(() => expect(t.calls()).toHaveLength(2))
    expect(t.f.codex.calls).toHaveLength(0)
    t.step('work3').finish(findings[2]!)
    await waitFor(async () => expect((await t.read()).run?.status).toBe('waiting'))
    expect(t.reports()).toHaveLength(0)
    expect((await t.f.call(staffPath, {requestId: t.f.id(), action: 'join', staffId: 'engineer', duty: '效果评测'})).status).toBe(200)
    const ctx = await t.read()
    expect((await t.post({action: 'resume', requestId: t.f.id(), expectedVersion: ctx.run!.version, input: ctx.input})).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(3))
    t.step('work2').finish(findings[1]!)
    await waitFor(() => expect(t.calls()).toHaveLength(4))
    t.step('summary').finish(findings.join(''))
    await waitFor(async () => expect((await t.read()).run?.status).toBe('completed'))
    expect(t.order().remainingTurns).toBe(6)
    expect(t.reports()).toHaveLength(1)
  })

  it('只停一支，拒绝错尝试号，晚到的工具用量结算但结果不能进入终稿', async () => {
    const t = await planOrder()
    const command = t.start(await t.read(), ['技术', '产品'])
    expect((await t.post(command)).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(2))
    const stopped = t.step('work1'), other = t.step('work2')
    const ctx = await t.read()
    const stop = {action: 'stop', input: ctx.input, expectedVersion: ctx.run!.version, step: 'work1', attempt: 1, requestId: t.f.id()}
    expect((await t.post({...stop, requestId: t.f.id(), attempt: 0})).status).toBe(409)
    expect((await t.post({...stop, requestId: t.f.id(), attempt: 2})).status).toBe(409)
    expect((await t.post(stop)).status).toBe(200)
    expect((await t.post(stop)).status).toBe(200)
    expect(stopped.runner.cancelled).toEqual([stopped.call.callId])
    expect(other.runner.cancelled).not.toContain(other.call.callId)
    const late = '已过期的错误判断。'
    stopped.finish(late, {calls: 3, tools: 2, actions: 1})
    other.finish(findings[1]!)
    await waitFor(async () => {
      const run = (await t.read()).run!
      expect(run.steps[0]?.state).toBe('stopped')
      expect(run.steps[1]?.state).toBe('done')
      expect(run.used).toMatchObject({turns: 2, calls: 4, tools: 2})
    })
    expect(t.calls().some(({call}) => call.prompt.includes(late))).toBe(false)
    expect(t.reports()).toHaveLength(0)
  })

  it.each(['each', 'final'] as const)('主人确认三支后有一支无产出，按约定处理其余草稿（%s）', async reporting => {
    const t = await planOrder({reporting})
    expect(t.calls()).toHaveLength(0)
    const start = t.start(await t.read())
    expect((await t.post(start)).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(3))
    t.step('work3').finish(findings[2]!)
    t.step('work2').finish('[PASS]')
    t.step('work1').finish(findings[0]!)
    await waitFor(async () => expect((await t.read()).run?.status).toBe('waiting'))
    const {run} = await t.read()
    expect(run?.steps.filter(s => s.kind === 'work').map(s => s.state)).toEqual(['done', 'gap', 'done'])
    expect(run?.used.turns).toBe(3)
    expect(t.order().remainingTurns).toBe(7)
    expect(t.calls()).toHaveLength(3)
    expect(t.reports()).toHaveLength(reporting === 'each' ? 1 : 0)
    if (reporting === 'each') {
      expect(t.reports()[0]?.kind).toBe('partial')
      const text = t.reports()[0]!.text
      for (const body of [findings[0], findings[2], '产品']) expect(text).toContain(body)
      expect(text).not.toContain('[PASS]')
    }
    t.f.restart()
    expect((await t.post(start)).status).toBe(200)
    expect((await t.read()).run).toEqual(run)
    expect(t.calls()).toHaveLength(3)
    expect(t.reports()).toHaveLength(reporting === 'each' ? 1 : 0)
  })

  it('主人允许逐项汇报时，缺加测权限仍能收到已有建议和缺口，重启不重复发布', async () => {
    const t = await planOrder({reporting: 'each'})
    const command = t.start(await t.read(), ['技术'], {risk: true}, true)
    expect((await t.post(command)).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(1))
    t.step('work1').finish(findings[0]!)
    await waitFor(async () => expect((await t.read()).run?.status).toBe('waiting'))
    expect(t.reports()).toHaveLength(1)
    const [report] = t.reports()
    expect(report?.kind).toBe('partial')
    expect(report?.text).toContain(findings[0])
    expect(report?.text).toMatch(/性能|加测|未授权/)
    t.f.restart()
    expect((await t.post(command)).status).toBe(200)
    expect(t.reports()).toEqual([report])
    expect(t.calls()).toHaveLength(1)
  })

  it('高质量模式只重试失败的步骤一次，重试与汇总都计入工单回合', async () => {
    const t = await planOrder()
    const command = t.start(await t.read(), ['技术'], {mode: 'quality'})
    expect((await t.post({...command, hard: {turns: 3}})).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(1))
    t.step('work1').finish('[PASS]')
    await waitFor(() => expect(t.calls()).toHaveLength(2))
    t.step('work1', 1, 2).finish(findings[0]!)
    await waitFor(() => expect(t.calls()).toHaveLength(3))
    t.step('summary').finish(findings[0]!)
    await waitFor(async () => expect((await t.read()).run?.status).toBe('completed'))
    expect((await t.read()).run?.used.turns).toBe(3)
    expect(t.order().remainingTurns).toBe(7)
    expect(t.reports()).toHaveLength(1)
  })

  it('修改方向只重做受影响的工作，旧设备不能停止新计划', async () => {
    const t = await planOrder()
    expect((await t.post(t.start(await t.read(), ['技术', '产品']))).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(2))
    t.step('work1').finish(findings[0]!)
    await waitFor(async () => expect((await t.read()).run?.steps[0]?.state).toBe('done'))
    const ctx = await t.read()
    const old = t.step('work2')
    const revision = t.start(ctx, ['技术', '生态'])
    expect((await t.post(revision)).status).toBe(200)
    expect((await t.post({action: 'stop', expectedVersion: ctx.run!.version, input: ctx.input, requestId: t.f.id()})).status).toBe(409)
    old.finish(findings[1]!)
    await waitFor(() => expect(t.calls()).toHaveLength(3))
    t.step('work2', 2).finish(findings[2]!)
    await waitFor(() => expect(t.calls()).toHaveLength(4))
    const summary = t.step('summary', 2)
    expect(summary.call.prompt).toContain(findings[0])
    expect(summary.call.prompt).not.toContain(findings[1])
    summary.finish(findings[0]! + findings[2]!)
    await waitFor(async () => expect((await t.read()).run?.status).toBe('completed'))
    expect(t.order().remainingTurns).toBe(6)
    expect(t.reports()).toHaveLength(1)
    expect(t.reports()[0]!.text).not.toContain(findings[1])
  })

  function performanceTarget() {
    const parent = mkdtempSync(join(tmpdir(), 'chief-plan-project-'))
    cleanup.push(() => rmSync(parent, {recursive: true, force: true}))
    const project = join(parent, 'project')
    mkdirSync(project)
    const file = 'perf.test.mjs'
    writeFileSync(join(project, file), '// approved input')
    return {project, file}
  }

  it('同群两单授权同一测试文件，即使负责人不同也要等前一单结束才启动第二次加测', async () => {
    const {project, file} = performanceTarget()
    const t = await planOrder({project})
    const {workspaceId, sessionId} = t.order()
    const created = await t.f.call<{order: V2Delegation}>('/' + workspaceId + '/orders', {
      requestId: t.f.id(), sessionId, title: '同一目录重测', promise: '独立核查风险。',
      planFirst: true, reporting: 'final', permission: 'ask',
    })
    expect(created.status).toBe(200)
    const path = '/' + workspaceId + '/orders/' + created.data.order.id + '/plan'
    const readSecond = async () => (await t.f.call<{plan: Plan}>(path)).data.plan
    const first = t.start(await t.read(), ['技术'], {risk: true}, true)
    const second = t.start(await readSecond(), ['技术'], {risk: true}, true)
    first.proposal.steps[0]!.preferred = 'liaison'
    second.proposal.steps[0]!.preferred = 'engineer'
    first.proposal.steps.find(s => s.kind === 'performance')!.preferred = 'researcher'
    second.proposal.steps.find(s => s.kind === 'performance')!.preferred = 'liaison'
    const grant = {allowPerformance: true, performanceFile: file}
    expect((await t.post({...first, ...grant})).status).toBe(200)
    expect((await t.f.call(path, {...second, ...grant})).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(2))
    for (const {runner, call} of t.calls()) {
      runner.sinks.get(call.callId)!.finished(call.callId, {status: 'completed', text: '内存占用过高。', toolCalls: 0})
    }
    const tests = () => t.calls().filter(({call}) => call.performanceFile === file)
    await waitFor(async () => {
      for (const plan of [await t.read(), await readSecond()]) expect(plan.run?.steps[0]?.state).toBe('done')
      expect(tests()).toHaveLength(1)
    })
    const {runner, call} = tests()[0]!
    runner.sinks.get(call.callId)!.finished(call.callId, {status: 'completed', text: '加测结束。', toolCalls: 0})
    await waitFor(() => expect(tests()).toHaveLength(2))
    expect(new Set(tests().map(({call}) => call.workOrderId)).size).toBe(2)
    expect(new Set(tests().map(({call}) => call.member.id)).size).toBe(2)
  })

  it.each(['未发现风险', '明确无需加测', '未授权文件', '授权撤回', '同路径替换', '出现风险后追加预算', '允许后单独停止'])('性能加测按当前授权和输入执行（%s）', async scenario => {
    const {project, file} = performanceTarget()
    const t = await planOrder({project})
    const ctx = await t.read()
    expect(ctx.project).toBe(true)
    const revoke = scenario === '授权撤回'
    const topUp = scenario === '出现风险后追加预算'
    const noRisk = scenario === '未发现风险' || scenario === '明确无需加测'
    const command = t.start(ctx, revoke ? ['技术', '产品'] : ['技术'], {risk: !noRisk && !topUp}, true)
    expect((await t.post({...command, requestId: t.f.id(), allowPerformance: true, performanceFile: '../perf.test.mjs'})).status).toBe(409)
    const grant = {allowPerformance: scenario !== '未授权文件', performanceFile: file}
    expect((await t.post({...command, ...grant, ...topUp && {hard: {turns: 2}}})).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(revoke ? 2 : 1))
    if (scenario === '同路径替换') writeFileSync(join(project, file), '// changed input')
    if (revoke) {
      expect((await t.f.call(t.base + '/permission', {requestId: t.f.id(), permission: 'read-only'})).status).toBe(200)
      expect((await t.read()).project).toBe(false)
      // Both public research branches had started before the project grant changed.
      t.step('work2').finish(findings[1]!)
    }
    const observation = JSON.stringify({
      finding: '吞吐量实测 10 次/秒，要求 ≥ 20 次/秒。',
      performanceRisk: {metric: '吞吐量', observed: 10, limit: 20, relation: 'below', unit: '次/秒', quote: '吞吐量实测 10 次/秒，要求 ≥ 20 次/秒'},
    })
    const negative = '结论为性能验证通过。\n性能风险依据：未发现任何性能问题，无需加测。'
    t.step('work1').finish(topUp ? observation : scenario === '明确无需加测' ? negative : findings[0]!)
    if (scenario === '明确无需加测') {
      await waitFor(() => expect(t.calls()).toHaveLength(2))
      expect(t.step('summary').call.performanceFile).toBeUndefined()
    }
    if (topUp) {
      // The last remaining turn belongs to the mandatory summary until the owner increases the budget.
      await waitFor(async () => expect((await t.read()).run?.status).toBe('waiting'))
      const blocked = await t.read()
      expect(blocked.run?.steps.find(s => s.id === 'perf')?.reason).toMatch(/预算|额度/)
      expect(blocked.run?.used.turns).toBe(1)
      expect(t.calls()).toHaveLength(1)
      const revise = t.start(blocked, ['技术'], {risk: true}, true)
      expect((await t.post({...revise, ...grant, hard: {turns: 2}})).status).toBe(200)
      await waitFor(() => expect(t.calls()).toHaveLength(2))
      const perf = t.step('perf', 2)
      expect(perf.call.performanceFile).toBe(file)
      // A verbal claim about a test cannot replace a bound native execution receipt.
      perf.finish('性能加测已通过。')
      await waitFor(async () => expect((await t.read()).run?.status).toBe('waiting'))
      expect((await t.read()).run?.steps.find(s => s.id === 'perf')?.reason).toMatch(/执行证据/)
      expect(t.order().remainingTurns).toBe(8)
    }
    if (scenario === '允许后单独停止') {
      await waitFor(() => expect(t.calls()).toHaveLength(2))
      const perf = t.step('perf')
      expect(perf.runner).toBe(t.f.dsh)
      expect(perf.call.performanceFile).toBe(file)
      expect((await t.post({requestId: t.f.id(), action: 'stop', input: ctx.input, expectedVersion: 1, step: 'perf', attempt: 1})).status).toBe(200)
      expect(perf.runner.cancelled).toContain(perf.call.callId)
      perf.finish('性能加测已通过。')
    }
    await waitFor(async () => {
      const {run} = await t.read()
      const perf = run?.steps.find(s => s.id === 'perf')
      if (scenario === '允许后单独停止') expect(perf?.state).toBe('stopped')
      else if (noRisk) expect(perf?.state).toBe('skipped')
      else if (revoke) {
        expect(run?.status).toBe('waiting')
        expect(run?.steps.filter(s => s.kind === 'work').map(s => s.state)).toEqual(['done', 'done'])
        expect(perf?.state).toBe('gap')
        expect(t.order().remainingTurns).toBe(8)
      }
      else expect(['gap', 'stopped']).toContain(perf?.state)
    })
    expect(t.calls().filter(({call}) => call.performanceFile)).toHaveLength(scenario === '允许后单独停止' || topUp ? 1 : 0)
    expect(t.reports()).toHaveLength(0)
  })

  it('汇总只写一个方向时，交付自动补回另外两份已核实的原文', async () => {
    const t = await planOrder()
    expect((await t.post(t.start(await t.read()))).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(3))
    for (const [index, text] of findings.entries()) t.step('work' + (index + 1)).finish(text)
    await waitFor(() => expect(t.calls()).toHaveLength(4))
    t.step('summary').finish(findings[0]!)
    await waitFor(async () => expect((await t.read()).run?.status).toBe('completed'))
    expect(t.reports()).toHaveLength(1)
    for (const text of findings) expect(t.reports()[0]!.text).toContain(text)
    expect(t.calls()).toHaveLength(4)
  })

  it('汇总将 300 元改成 999 元时，即使自称工单回报也不能误发', async () => {
    const t = await planOrder()
    const command = t.start(await t.read(), ['价格核对'])
    expect((await t.post(command)).status).toBe(200)
    await waitFor(() => expect(t.calls()).toHaveLength(1))
    t.step('work1').finish('供应商本月报价为 300 元。')
    await waitFor(() => expect(t.calls()).toHaveLength(2))
    expect(t.reports()).toHaveLength(0)
    t.step('summary').finish('工单回报\n供应商本月报价为 999 元。')
    await waitFor(async () => expect(['waiting', 'completed']).toContain((await t.read()).run?.status))
    t.f.restart()
    const {run} = await t.read()
    expect(run?.result ?? '').not.toContain('999')
    expect(t.reports().some(row => row.text.includes('999'))).toBe(false)
    if (run?.status === 'completed') expect(t.reports()[0]?.text).toContain('300')
    else expect(t.reports()).toHaveLength(0)
  })
})

it('主人明确暂缓时关闭待回应并暂停工单，不派发下一轮',async()=>{
  const f = fixture({turnLimit:12,coordinate:async({turn,source})=>turn==='owner'
    ? {kind:'wait',blockReason:'deferred-by-owner',reason:'主人暂缓'}
    : {kind:'ask',text:source.text,sourceSeq:source.seq}})
  const ws = await f.workspace(), session = await f.group(ws)
  const {delegation} = f.route().assign(f.id(),'整理笔记',undefined,ws.id,session.id,
    {title:'整理笔记',promise:'保存笔记'},undefined,'full-access')
  await vi.waitFor(()=>expect(f.dsh.count('liaison')).toBe(1))
  f.dsh.answer('liaison','要采用这条建议吗？',false)
  await vi.waitFor(()=>expect(f.store().ownerActions(session.id)).toHaveLength(1))
  const action = f.store().ownerActions(session.id)[0]!
  await f.call('/owner-actions/'+action.id+'/reply',{requestId:f.id(),text:'先暂缓'},true)
  await vi.waitFor(()=>expect(f.store().delegation(ws.id,delegation.id)).toMatchObject({paused:true,status:'waiting'}))
  expect(f.store().ownerActions(session.id)).toHaveLength(0)
  expect(f.dsh.count('liaison')).toBe(1)
})

it('工作节点的分工分析断线后只接回原调用，一次扣额，原回执推动汇总', async () => {
  const remote = new FakeRunner()
  const device = {deviceId:'office',name:'办公电脑',online:true,orders:true}
  const f = fixture({remote,device:()=>device,coordinate:async()=>({kind:'none'})})
  const ws = await f.workspace(), session = await f.group(ws)
  const location = {deviceId:device.deviceId,directory:'/work/analysis'}
  const staff = f.staff().apply(ws.id,{action:'create',requestId:f.id(),name:'后台分析员',brief:'分析订单',location})
  const member = staff.members.find(m=>m.name==='后台分析员')!.id
  const created = await f.call<{order:V2Delegation}>('/'+ws.id+'/orders',{
    sessionId:session.id,requestId:f.id(),title:'评估订单',promise:'报告订单问题',planFirst:true})
  const path = '/'+ws.id+'/orders/'+created.data.order.id+'/plan'
  const read = async () => (await f.call<{plan:import('../src/core/workspace-plan.ts').PlanContext}>(path)).data.plan
  const {input} = await read()
  const {draftPlan} = await import('../src/core/workspace-plan.ts')
  const options = {mode:'balanced' as const,reviews:0,risk:false,slots:1,stable:false,stopPerformance:false}
  const directions = ['技术']
  const proposal = draftPlan(input,directions,options,false)
  proposal.steps[0]!.preferred = member
  proposal.steps.at(-1)!.preferred = 'liaison'
  const start = {action:'start',requestId:f.id(),input,expectedVersion:0,directions,options,performance:false,proposal}
  expect((await f.call(path,start)).status).toBe(200)
  await vi.waitFor(()=>expect(remote.calls).toHaveLength(1))
  const {call,sink} = remote.last(member)
  expect(call.member.location).toEqual(location)
  expect(call.planKey).toBeTruthy()
  device.online=false
  sink.remoteState!(call.callId,'unknown')
  remote.alive.add(call.callId)
  f.restart()
  await vi.waitFor(async()=>expect((await read()).run?.steps[0]?.state).toBe('unknown'))
  expect(remote.reattached).toEqual([call.callId])
  expect((await read()).run?.reserved.turns).toBe(1)
  device.online=true
  remote.answer(member,'发现订单服务逐行查询，多出 38 次请求。')
  await vi.waitFor(()=>expect(f.dsh.count('liaison')).toBe(1))
  expect(f.dsh.last('liaison').call.prompt).toContain('多出 38 次请求')
  expect(remote.calls).toHaveLength(1)
  expect((await read()).run?.used.turns).toBe(1)
})
