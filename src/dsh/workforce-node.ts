import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import type { DeviceCapabilities } from '../core/device-capabilities.ts'
import { restrictedTools } from '../core/workspace-access.ts'
import { CODING_PERMISSIONS } from '../core/workspace-v2.ts'
import { commandApprovals } from './approvals.ts'
import type { CodexApprovalConfig } from './codex-approvals.ts'
import { CodingGate, type GateAnswer } from './coding-gate.ts'
import { buildCapabilities, CAPABILITIES_RETRY_MS, capabilitiesDigest, CapabilityCache } from './device-capabilities.ts'
import type { HostContext } from './ports.ts'
import { expandHome } from './settings.ts'
import { CONTEXT_HINT, registerContextTool } from './workforce-context-tool.ts'
import { collectWorkforceFiles } from './workforce-delivery.ts'
import { MAX_WORKFORCE_FILES, validateInputs } from './workforce-files.ts'
import { WorkforceNodeInputs } from './workforce-node-inputs.ts'
import { probeCenter } from './workforce-probe.ts'
import { WORKFORCE_CREDENTIAL, WORKFORCE_EVENT_REJECTED, workforceHeaders, type WorkforcePollReport, type WorkforceContextQuery, type WorkforceContextPage, type WorkforceInput, type WorkforceCheck, type WorkforceCommand as Command, type WorkforceEvent as Event, type WorkforceStatus } from './workforce-protocol.ts'
import { CodingDeliveryUnknown, CodingMemberRunner } from './workspace-group-coding-member.ts'
import { executable, type CodingTool } from './workspace-v2-coding.ts'
import { DshMemberRunner, NativeDeliveryUnknown } from './workspace-group-dsh-member.ts'
import { GroupMemberSessions, MemberInputError, MemberModelError, type MemberCall, type MemberCallSink } from './workspace-group-members.ts'
import { dialogueKey } from './workspace-speaker-id.ts'

type Payload = Pick<Event, 'text' | 'status' | 'toolCalls' | 'planUsage' | 'files' | 'deliveryIssues'>
interface Active {
  files?: boolean
  protectedPaths?: string[]
  command: Command
  stopping?: string
  steers?: string[]
}
interface NodeState {
  url: string
  lastSeenAt?: number
  name: string
  key: string
  code?: string
  deviceId?: string
  confirmed: boolean
  active: Active[]
  stopped: string[]
  received: string[]
  outbox: Event[]
  /** Steers whose runner call outlived a normal turn end. A restart cannot learn their outcome. */
  lingering?: Pick<Command, 'executionId' | 'deliveryId'>[]
}

function decode(invite: string) {
  try {
    const {url, code} = JSON.parse(Buffer.from(invite.trim(), 'base64url').toString())
    const address = new URL(url)
    if (address.protocol === 'https:' && !address.username && !address.password && !address.search && !address.hash &&
        typeof code === 'string' && code) return {url: address.href.replace(/\/+$/, ''), code}
  } catch { /* Don't echo a credential or URL in the UI. */ }
  throw Error('请输入中心生成的 HTTPS 邀请码')
}

/** The center refused this device's credential. The only failure that discards the key and the outbox. */
class Refused extends Error {}
/** A generic HTTP status or JSON error string cannot identify a permanent refusal. */
class CenterError extends Error {
  constructor(readonly status: number, readonly rejectedEvent: boolean) { super('工作节点连接失败') }
}

/** Receipt and stop lists keep this many recent entries, plus whatever active or unsent work still refers to. */
const RECENT_LIMIT = 1000

/** Readable, without the transport's own error text (which may contain the center URL). */
function issueOf(error: unknown) {
  if (!(error instanceof CenterError)) return '暂时无法连接中心，请检查网络和中心服务'
  if (error.status === 426) return '请升级工作节点插件，并检查反向代理是否保留凭据请求头'
  if (error.status === 403) return '中心拒绝了请求，请检查反向代理或网关设置'
  return error.status >= 500 ? `中心暂时无法处理请求（HTTP ${error.status}）` : `中心未接受请求（HTTP ${error.status}）`
}

/** The center's verdict on this very event, which a resend cannot change. A gateway's 400 page is retried. */
const permanent = (error: unknown): error is CenterError => error instanceof CenterError &&
  error.rejectedEvent && [400,409,413].includes(error.status)

/** Keep speech within the original HTTP envelope and collect only links in the transmitted text. */
function wireText(value: string) {
  return Buffer.byteLength(JSON.stringify(value)) > 250_000 ? value.slice(0, 40_000) + '\n（回话过长，已截短）' : value
}

/** One private file atomically couples receipt, stop tombstone, and unacknowledged replies.
 * The native session and command log stay on this machine. No brain or listening socket. */
export class WorkforceNode {
  private readonly file: string
  private readonly materials: WorkforceNodeInputs
  private state?: NodeState
  private connected = false
  private eventFailed = false
  private pollIssue?: string
  private eventIssue?: string
  private savedContact?: number
  private readonly retries = new Map<AbortController, number>()
  private controller?: AbortController
  private runner?: DshMemberRunner
  private coding?: Record<CodingTool, CodingMemberRunner>
  private startGate?: () => Promise<void>
  private cleanup?: () => void
  private sending = false
  private readonly starting = new Map<string, Promise<void>>()
  private readonly calls = new Map<Active, MemberCall>()
  /** Settles a launched row through the same one-shot gate as its runner's own result. */
  private readonly ends = new Map<Active, (kind: 'finished' | 'retired') => void>()
  /** Steers whose runner call has not returned yet. In memory only: a restart loses the call itself. */
  private readonly inflight = new Set<string>()
  /** Steers left after their turn ended, each with its deadline. Cleared with the process that waits for them. */
  private readonly lingering = new Map<string, NodeJS.Timeout>()
  /** This machine's executors and models, and the digest the center last acknowledged. In memory only. */
  private readonly capabilities: CapabilityCache
  private local?: {value: DeviceCapabilities; hash: string}
  private acknowledged?: string
  private refreshTimer?: NodeJS.Timeout

  constructor(private readonly ctx: HostContext, private readonly home: string,
    private readonly options?: {pluginRoot: string; codex?: CodexApprovalConfig; steerWaitMs?: number; probe?: (url: string) => Promise<void>
      /** Tests: replaces the local capability build. */
      capabilities?: () => Promise<DeviceCapabilities>}) {
    this.capabilities = new CapabilityCache(options?.capabilities ?? (() => buildCapabilities({
      llm: () => ctx.get('llm'), subprocess: () => ctx.get('subprocess'),
      codex: () => executable(options?.codex?.executable || 'codex'), claude: () => executable('claude'),
    })))
    this.materials = new WorkforceNodeInputs(ctx)
    this.file = join(home, 'workforce-node.json')
    if (existsSync(this.file)) this.state = JSON.parse(readFileSync(this.file, 'utf8'))
  }

  status(): WorkforceStatus['node'] {
    const s = this.state
    if (!s) return
    const retryAt = Math.min(...this.retries.values())
    const issue = (this.eventFailed && this.eventIssue) || (!this.connected && this.pollIssue) || undefined
    return {
      name: s.name, connected: this.connected && !this.eventFailed, confirmed: s.confirmed, active: s.active.length,
      centerHost: new URL(s.url).host, pendingEvents: s.outbox.length,
      ...s.lastSeenAt !== undefined && {lastSeenAt: s.lastSeenAt},
      ...Number.isFinite(retryAt) && {retryAt},
      ...issue && {issue},
    }
  }

  /** Only shorten an existing backoff. Never start a second listener, resend an approval or cancel a running turn. */
  retry() {
    for (const timer of this.retries.keys()) timer.abort()
    this.retries.clear()
  }

  private async backoff(signal: AbortSignal, delay: number) {
    const timer = new AbortController()
    this.retries.set(timer, Date.now() + delay)
    try {
      await wait(delay, undefined, {signal: AbortSignal.any([signal, timer.signal])})
    } catch (error) {
      if (!signal.aborted && !timer.signal.aborted) throw error
    } finally {
      this.retries.delete(timer)
    }
  }

  private save() {
    if (this.state) this.prune(this.state)
    const tmp = this.file + '.' + randomUUID()
    mkdirSync(this.home, {recursive: true, mode: 0o700})
    writeFileSync(tmp, JSON.stringify(this.state), {mode: 0o600, flag: 'wx', flush: true})
    renameSync(tmp, this.file)
    this.savedContact = this.state?.lastSeenAt
  }

  /** Bound the dedupe lists. Never forget a delivery or execution that active, lingering or unsent work still refers to. */
  private prune(s: NodeState) {
    if (s.received.length <= RECENT_LIMIT && s.stopped.length <= RECENT_LIMIT) return
    const keep = new Set<string>()
    for (const {command, steers, stopping} of s.active) {
      keep.add(command.executionId).add(command.deliveryId)
      for (const id of steers ?? []) keep.add(id)
      if (stopping) keep.add(stopping)
    }
    for (const {executionId, deliveryId} of [...s.lingering ?? [], ...s.outbox]) keep.add(executionId).add(deliveryId)
    const trim = (list: string[]) => list.length <= RECENT_LIMIT ? list
      : list.filter((id, index) => index >= list.length - RECENT_LIMIT || keep.has(id))
    s.received = trim(s.received)
    s.stopped = trim(s.stopped)
  }

  private async post<T>(s: NodeState, action: 'join' | 'poll' | 'event' | 'check' | 'context', signal: AbortSignal,
    payload: {event?: Event; check?: WorkforceCheck; context?: WorkforceContextQuery & Pick<Command,'executionId'|'deliveryId'>; report?: WorkforcePollReport} = {}): Promise<T> {
    // Owner approvals can remain open for up to 24 hours. A closed transport always denies.
    const timeout = payload.check?.request ? 25 * 3600_000 : action === 'poll' ? 25_000 : 12_000
    const response = await fetch(s.url + '/chief/api/workforce/' + action, {
      method: 'POST', redirect: 'error',
      // The header credential lets the center refuse before reading the body. The body keeps its copy.
      headers: {'content-type': 'application/json', 'x-chief-request': '1', ...workforceHeaders(s.key, action === 'join' ? undefined : s.deviceId)},
      body: JSON.stringify(action === 'join' ? {key: s.key, code: s.code, name: s.name} : {deviceId: s.deviceId, key: s.key, event: payload.event, check: payload.check, ...payload.context, ...action === 'poll' && {orders: true, files: true, context: true, coding: true, ...payload.report}}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    })
    if (action === 'join' && response.status >= 400 && response.status < 500) throw new Refused('中心已拒绝接入，请重新生成邀请码')
    if (!response.ok) {
      const body = await response.json().catch(() => undefined) as {error?: unknown; code?: unknown} | undefined
      // A reverse proxy, WAF or maintenance page may also answer 403. Only the center's explicit code is final.
      if (response.status === 403 && body?.code === WORKFORCE_CREDENTIAL) throw new Refused('中心已移除本设备，请重新生成邀请码')
      throw new CenterError(response.status, action === 'event' && body?.code === WORKFORCE_EVENT_REJECTED)
    }
    return await response.json() as T
  }

  /** Never retry an authorization: a stale approval cannot grant a later tool invocation. */
  private async authorize(s: NodeState, row: Active, signal?: AbortSignal, request?: WorkforceCheck['request']): Promise<GateAnswer> {
    const denied = {decision: 'deny' as const, reason: '无法确认中心工单授权，未执行操作。'}
    const connection = this.controller?.signal
    const live = () => s === this.state && !row.stopping && this.calls.has(row) && !connection?.aborted && !signal?.aborted
    if (!connection || !live()) return denied
    const {executionId, deliveryId} = row.command
    try {
      const check = {executionId, deliveryId, requestId: randomUUID(), request}
      const result = await this.post<GateAnswer>(s, 'check', signal ? AbortSignal.any([signal, connection]) : connection, {check})
      if (live() && (result.decision === 'allow' || result.decision === 'deny') && typeof result.reason === 'string') return result
    } catch { /* Do not echo private transport errors or tool arguments into the dialogue. */ }
    return denied
  }

  async join(invite: string, name: string) {
    if (this.state) throw Error('请先断开当前工作节点')
    name = name.trim()
    if (!name || name.length > 100) throw Error('请填写不超过 100 字的设备名')
    const center = decode(invite)
    // Prove the address, certificate and proxy reach the center before keeping anything. The probe spends no code.
    await (this.options?.probe ?? probeCenter)(center.url)
    if (this.state) throw Error('请先断开当前工作节点')
    // A lost response may already have consumed the code. Retry with the very same key.
    this.state = {...center, name, key: randomBytes(32).toString('base64url'),
      confirmed: false, active: [], stopped: [], received: [], outbox: []}
    this.save()
    this.start()
  }

  /** Rebuild this machine's capabilities. A changed digest goes out with the next poll. */
  private refreshCapabilities(force = false) {
    void this.capabilities.get(force).then(value => {
      const hash = capabilitiesDigest(value)
      if (this.local?.hash !== hash) this.local = {value, hash}
    }, () => this.ctx.logger.warn('工作节点未能读取本机的执行器和模型'))
  }

  /** The digest always; the full report only while the center has not acknowledged it, and only once confirmed. */
  private pollReport(s: NodeState): WorkforcePollReport {
    const local = this.local
    if (!local) return {}
    return {capabilitiesHash: local.hash, ...s.confirmed && this.acknowledged !== local.hash && {capabilities: local.value}}
  }

  start() {
    const s = this.state
    if (!s || this.controller) return
    this.controller = new AbortController()
    const {signal} = this.controller
    this.refreshCapabilities()
    // The cache decides when to rebuild: every 10 minutes, sooner after a failed Codex listing.
    this.refreshTimer = setInterval(() => this.refreshCapabilities(), CAPABILITIES_RETRY_MS)
    this.refreshTimer.unref?.()
    void this.listen(s, signal).catch(() => {
      if (!signal.aborted) this.ctx.logger.warn('工作节点连接已停止，请检查节点存储')
    })
  }

  private async listen(s: NodeState, signal: AbortSignal) {
    let delay = 2000
    while (!signal.aborted) {
      try {
        if (!s.deviceId) {
          const {deviceId} = await this.post<{deviceId: string}>(s, 'join', signal)
          if (signal.aborted) return
          if (!deviceId) throw Error('中心未提供设备编号')
          s.lastSeenAt = Date.now()
          s.deviceId = deviceId
          delete s.code
          this.save()
          // Joined: make sure a list is (being) built for the first confirmed poll.
          this.refreshCapabilities()
        }
        if (!this.runner) await this.open(s)
        if (signal.aborted) return
        this.flush(s)
        const report = this.pollReport(s)
        const {confirmed, commands, files, capabilitiesHash} = await this.post<{confirmed: boolean; commands: Command[]; files?: boolean; capabilitiesHash?: unknown}>(s, 'poll', signal, {report})
        if (signal.aborted) return
        if (typeof confirmed !== 'boolean' || !Array.isArray(commands)) throw Error('中心未返回有效的轮询结果')
        // An older center answers without a digest, and a refused report would be refused again: send it once.
        this.acknowledged = typeof capabilitiesHash === 'string' ? capabilitiesHash : report.capabilities ? report.capabilitiesHash : this.acknowledged
        const changed = !this.connected || s.confirmed !== confirmed
        this.connected = true
        this.pollIssue = undefined
        delay = 2000
        s.confirmed = confirmed
        s.lastSeenAt = Date.now()
        // Idle heartbeats need not rewrite the receipt journal on every poll.
        if (changed || s.lastSeenAt - (this.savedContact ?? 0) >= 60_000) this.save()
        if (confirmed === true) {
          // A stop wins even if it overtook the original delivery in the same response.
          for (const cmd of commands.sort((a, b) => Number(b.kind === 'stop') - Number(a.kind === 'stop'))) {
            void this.receive(s, cmd, files === true).catch(() => this.ctx.logger.warn('工作节点未能记录投递，请检查节点存储'))
          }
        }
        if (!confirmed || commands.length) await wait(confirmed ? 150 : 1500, undefined, {signal})
      } catch (error) {
        if (signal.aborted) return
        this.connected = false
        if (error instanceof Refused) { await this.disconnect(); return }
        this.pollIssue = issueOf(error)
        await this.backoff(signal, delay)
        delay = Math.min(30_000, delay * 2)
      }
    }
  }

  private async open(s: NodeState) {
    const scope = 'node-' + s.deviceId
    // Let the center's configured approval window decide the timeout.
    const approvals = commandApprovals(this.ctx, () => undefined, {timeoutMinutes:24 * 60})
    // DSH checks stay in-process. Only a coding delivery needs the private local hook socket.
    const bundled = fileURLToPath(new URL('./coding-gate-hook.js', import.meta.url))
    const hookScript = existsSync(bundled) ? bundled : this.options ? join(this.options.pluginRoot, 'lib', 'coding-gate-hook.js') : ''
    const gate = new CodingGate({scope, socketDir: join(this.home,'run'), hookScript, approvals,
      order() { throw Error('节点工单必须在中心核权') }, logger: this.ctx.logger})
    let starting: Promise<void> | undefined
    this.startGate = () => starting ??= gate.start()
    const coding = (tool: CodingTool) => new CodingMemberRunner({
      tool, gate, logger:this.ctx.logger, subprocess: () => this.ctx.get('subprocess'), inputAttachments:this.materials,
      executable: () => executable(tool === 'codex' ? this.options?.codex?.executable || 'codex' : 'claude'),
      ...tool === 'codex' && this.options?.codex?.model && {model:this.options.codex.model},
      nodeOrder: call => {
        const row = s.active.find(item => this.calls.get(item) === call)
        const order = row?.command.order
        if (!row || !order || row.command.executor !== tool || order.id !== call.workOrderId || order.memberId !== call.member.id)
          throw Error('工作节点编程工单已变化')
        return {
          readOnly: !!order.planKey || restrictedTools(order.permission),
          check: signal => this.authorize(s, row, signal),
          decide: (request, signal) => this.authorize(s, row, signal, request),
        }
      },
    })
    const runners = this.coding = {codex:coding('codex'), 'claude-code':coding('claude-code')}
    const runner = this.runner = new DshMemberRunner(this.ctx, {
      scope, gate, durableDeliveries: true, logger: this.ctx.logger, hostRecords: [this.home],
      nodeInputs: (session, refs, signal) => this.materials.parts(session, refs, signal),
      openOrder: call => {
        const row = s.active.find(item => item.command.deliveryId === call.callId)
        const order = row?.command.order
        if (!row || !order || order.id !== call.workOrderId || order.memberId !== call.member.id) throw Error('工作节点工单已变化')
        const lease = new AbortController()
        return {
          readOnly: restrictedTools(order.permission),
          check: signal => this.authorize(s, row, AbortSignal.any([signal, lease.signal])),
          decide: (request, signal) => this.authorize(s, row, signal ? AbortSignal.any([signal, lease.signal]) : lease.signal, request),
          close: () => lease.abort(),
        }
      },
    })
    const connection = this.controller!.signal
    const unregister = registerContextTool(this.ctx.tools, sessionId => {
      if (this.state !== s || connection.aborted || !s.confirmed || this.runner !== runner) return
      const active = runner.callOf(sessionId)
      if (!active || active.workspaceId !== scope) return
      const row = s.active.find(({command}) => command.deliveryId === active.callId && command.sessionKey === active.groupId)
      if (row && this.calls.has(row) && !row.stopping && row.command.context === true && !row.command.order?.planKey) return row.command
    }, ({executionId, deliveryId}, query, signal) => this.post<WorkforceContextPage>(s, 'context',
      AbortSignal.any([signal,connection]), {context:{...query,executionId,deliveryId}}))
    this.cleanup = () => {
      unregister()
      runner.dispose()
      for (const coding of Object.values(runners)) coding.dispose()
      gate.dispose()
      approvals.dispose()
    }
    // The calls that would have answered these steers died with the previous process.
    if (s.lingering?.length) {
      for (const {executionId, deliveryId} of s.lingering) s.outbox.push({eventId: randomUUID(), executionId, deliveryId, kind: 'unknown'})
      delete s.lingering
      this.save()
    }
    for (const row of [...s.active]) {
      if (this.runner !== runner) return
      await this.launch(s, row, true)
      if (row.stopping && s.active.includes(row)) this.cancel(row)
    }
  }

  private flush(s: NodeState) {
    const signal = this.controller?.signal
    if (!signal || signal.aborted || this.sending || !s.outbox.length || s !== this.state) return
    this.sending = true
    const send = async () => {
      let delay = 1500
      while (!signal.aborted && s.outbox.length) {
        const event = s.outbox[0]!
        try {
          const {ok} = await this.post<{ok: boolean}>(s, 'event', signal, {event})
          if (signal.aborted) return
          if (!ok) throw Error('尚未确认回执')
          this.eventFailed = false
          this.eventIssue = undefined
          delay = 1500
          s.lastSeenAt = Date.now()
          s.outbox.shift()
          this.save()
        } catch (error) {
          if (signal.aborted) return
          if (error instanceof Refused) { this.eventFailed = true; await this.disconnect(); return }
          if (permanent(error) && s.outbox[0] === event) {
            // A permanent refusal must not hold back every later receipt of this device. The center did answer.
            this.eventFailed = false
            this.eventIssue = undefined
            this.refused(s, event, error.status)
            continue
          }
          this.eventFailed = true
          this.eventIssue = issueOf(error)
          await this.backoff(signal, delay)
          delay = Math.min(30_000, delay * 2)
        }
      }
    }
    void send().catch(() => this.ctx.logger.warn('工作节点回执发送失败')).finally(() => {
      if (signal === this.controller?.signal) { this.sending = false; this.flush(s) }
    })
  }

  /** Resend a final reply once without the files the center would not take, otherwise drop the event.
   * Safe against double entry: a refused event left no record on the center, and once the center holds a final reply
   * for this delivery, any other content is refused again ("同一投递的交付内容已改变") or counted as a duplicate. */
  private refused(s: NodeState, event: Event, status: number) {
    const {files, deliveryIssues, ...rest} = event
    if (event.kind === 'finished' && files?.length && (status === 413 || status === 400)) {
      const note = status === 413 ? '交付文件超出中心接收上限，未能带回。' : '交付文件未通过中心校验，未能带回。'
      // A new event ID: the center keeps no fingerprint of a refused request, but a fresh one never collides.
      s.outbox[0] = {...rest, eventId: randomUUID(), deliveryIssues: [...deliveryIssues ?? [], note].slice(-MAX_WORKFORCE_FILES)}
    } else if (event.kind === 'finished' && status === 409 && (files?.length || deliveryIssues?.length)) {
      // E.g. "这次投递未启用文件传递": such a delivery takes neither files nor delivery issues, so the note goes into the text.
      const text = wireText((rest.text ? rest.text + '\n\n' : '') + '（交付文件未能带回：中心未接收这次投递的文件。）')
      s.outbox[0] = {...rest, eventId: randomUUID(), text}
    } else {
      this.ctx.logger.warn(`中心拒收了一条工作节点回执（${event.kind}，HTTP ${status}），已跳过以免阻塞后续回执`)
      s.outbox.shift()
    }
    this.save()
  }

  private emit(s: NodeState, {executionId, deliveryId}: Pick<Command, 'executionId' | 'deliveryId'>, kind: Event['kind'],
    extra: Payload = {}) {
    if (s !== this.state || !this.controller) return
    const event = {eventId: randomUUID(), executionId, deliveryId, kind, ...extra}
    if (event.text) event.text = wireText(event.text)
    s.outbox.push(event)
    this.save()
    this.flush(s)
  }

  private prepare(row: Active, inputs: WorkforceInput[]) {
    return this.materials.prepare(inputs, expandHome(row.command.directory), path => {
      if (!this.calls.has(row) || row.stopping) throw Error('工作节点回合已经结束')
      row.protectedPaths ??= []
      if (!row.protectedPaths.includes(path)) {
        row.protectedPaths.push(path)
        this.save()
      }
    })
  }

  private async receive(s: NodeState, {inputs: raw, ...cmd}: Command, files: boolean) {
    const {executionId, deliveryId, kind} = cmd
    const row = s.active.find(r => r.command.executionId === executionId)
    if (s.received.includes(deliveryId)) return
    s.received.push(deliveryId)
    if (row && (cmd.sessionKey !== row.command.sessionKey || cmd.directory !== row.command.directory)) return this.emit(s, cmd, 'rejected')
    if (kind === 'stop') {
      if (!row) {
        if (!s.stopped.includes(executionId)) s.stopped.push(executionId)
        return this.emit(s, cmd, 'stopped')
      }
      return this.stopOne(s, row, deliveryId)
    }
    if (cmd.executor !== undefined && cmd.executor !== 'codex' && cmd.executor !== 'claude-code')
      return this.emit(s, cmd, 'rejected', {text:'工作节点不支持指定执行器'})
    if (row && cmd.executor !== row.command.executor) return this.emit(s, cmd, 'rejected')
    if (s.stopped.includes(executionId)) return this.emit(s, cmd, kind === 'steer' ? 'rejected' : 'stopped')
    let inputs: WorkforceInput[] = []
    if (raw !== undefined) {
      if (!files || cmd.order?.planKey || row?.command.order?.planKey || kind === 'continue')
        return this.emit(s, cmd, 'rejected', {text: '本次投递不支持附件'})
      try { inputs = validateInputs(raw) }
      catch { return this.emit(s, cmd, 'rejected', {text: '工作节点附件校验失败'}) }
    }
    if (kind === 'steer' && row) {
      row.steers ??= []
      row.steers.push(deliveryId)
      this.save()
      // Recorded: the center stops resending, but still holds the turn's end until the steer settles.
      this.emit(s, cmd, 'received')
      // A normal turn end leaves this steer to its own call, which reports the real outcome.
      this.inflight.add(deliveryId)
      try {
        await this.starting.get(executionId)
        const call = this.calls.get(row)
        if (!call || row.stopping) return this.settleSteer(s, row, deliveryId, 'rejected')
        if (inputs.length && row.command.order && (await this.authorize(s, row)).decision !== 'allow')
          return this.settleSteer(s, row, deliveryId, 'rejected')
        const result = await this.runnerFor(row)!.steer(call.callId, {id: deliveryId, text: cmd.text, ...this.prepare(row, inputs)}, call.group)
        if (result !== 'pending') this.settleSteer(s, row, deliveryId, result)
        // The turn already ended without acknowledging the words: nothing will report them any more.
        else if (!this.calls.has(row)) this.settleSteer(s, row, deliveryId, 'unknown')
      } catch (error) {
        this.settleSteer(s, row, deliveryId, error instanceof MemberInputError ? 'rejected' : 'unknown')
      } finally {
        this.inflight.delete(deliveryId)
      }
      return
    }
    if (row || (kind !== 'run' && kind !== 'continue')) return this.emit(s, cmd, 'rejected')
    const active = {command: cmd, files: files && !cmd.order?.planKey}
    s.active.push(active)
    this.save()
    this.emit(s, cmd, 'received')
    await this.launch(s, active, false, inputs)
  }

  /** One terminal event per steer. After its turn ended, only a steer this process still waits for may settle. */
  private settleSteer(s: NodeState, row: Active, deliveryId: string, outcome: 'steered' | 'rejected' | 'unknown') {
    if (!row.steers?.includes(deliveryId)) return
    if (!s.active.includes(row) && !this.lingering.has(deliveryId)) return
    row.steers = row.steers.filter(id => id !== deliveryId)
    if (this.lingering.has(deliveryId)) {
      clearTimeout(this.lingering.get(deliveryId))
      this.lingering.delete(deliveryId)
      s.lingering = s.lingering?.filter(item => item.deliveryId !== deliveryId)
      if (!s.lingering?.length) delete s.lingering
    }
    this.emit(s, {executionId: row.command.executionId, deliveryId}, outcome === 'steered' ? 'accepted' : outcome)
  }

  private runnerFor(row: Active) {
    const executor = row.command.executor
    return executor === undefined ? this.runner : this.coding?.[executor]
  }

  private async launch(s: NodeState, row: Active, recovering: boolean, inputs: WorkforceInput[] = []) {
    const {command: cmd} = row
    const {executionId, deliveryId, sessionKey, identity, text, model} = cmd
    const scope = 'node-' + s.deviceId
    const workDir = expandHome(cmd.directory)
    const dir = join(this.home, 'workforce-sessions', dialogueKey(scope, sessionKey, workDir))
    const sessions = new GroupMemberSessions(dir)
    const call: MemberCall = {
      callId: deliveryId, identity: !cmd.executor && cmd.context === true && !cmd.order?.planKey ? identity + '\n' + CONTEXT_HINT : identity, prompt: text,
      workOrderId: cmd.order?.id, planKey: cmd.order?.planKey, performanceFile: cmd.order?.performanceFile,
      member: {id: cmd.order?.memberId ?? 'member', name: '工作节点幕僚', kind: cmd.executor ?? 'dsh',
        ...cmd.executor ? {...cmd.model?.model && {codingModel: cmd.model.model}, ...cmd.effort && {codingEffort: cmd.effort}} : model && {model},
        ...cmd.strict === true && {strictModel: true as const}},
      group: {scope, workspaceId: scope, groupId: sessionKey, workspaceName: '工作节点', title: '群聊', workDir,
        sessions, commandsPath: join(dir, 'commands.jsonl'),
        canStart: () => this.calls.has(row) && !row.stopping},
    }
    this.calls.set(row, call)
    const publicText = (value: string) => {
      for (const path of row.protectedPaths ?? []) value = value.replaceAll(path, '〔节点只读附件〕')
      return value
    }
    // 'retired': nothing runs here any more (not reattached, or the runner has no record of it).
    // Only a requested stop is acknowledged; otherwise the row leaves a tombstone so the execution cannot resume.
    const finish = (kind: 'finished' | 'rejected' | 'retired', extra?: Payload) => {
      if (!this.calls.delete(row)) return
      if (this.ends.get(row) === finish) this.ends.delete(row)
      const waiting = sessions.live(deliveryId)?.inputSteers ?? []
      // A normal end leaves steers whose runner call is still out to that call (bounded wait). The center holds
      // this turn's end until they settle. A stop or retirement is final: nothing here answers them any more.
      const linger = kind !== 'retired' && !row.stopping ? (row.steers ?? []).filter(id => this.inflight.has(id)) : []
      for (const id of row.steers ?? []) {
        if (linger.includes(id)) continue
        // CLI acknowledgements are recorded as soon as observed. A crash can lose a reply after accepting input.
        // A CLI steer still open at a normal end was written but never confirmed: Claude Code ends a successful turn only
        // after echoing every message, so it either failed or cannot echo; Codex lost the RPC answer. Either may have read it.
        this.settleSteer(s, row, id, cmd.executor || waiting.some(item => item.id === id) ? 'unknown' : 'rejected')
      }
      if (linger.length) {
        s.lingering = [...s.lingering ?? [], ...linger.map(id => ({executionId, deliveryId: id}))]
        for (const id of linger) {
          const timer = setTimeout(() => this.settleSteer(s, row, id, 'unknown'), this.options?.steerWaitMs ?? 30_000)
          timer.unref()
          this.lingering.set(id, timer)
        }
      }
      s.active = s.active.filter(item => item !== row)
      if (row.stopping) this.emit(s, {executionId, deliveryId: row.stopping}, 'stopped')
      else if (kind === 'retired') {
        if (!s.stopped.includes(executionId)) s.stopped.push(executionId)
        this.save()
      } else this.emit(s, cmd, kind, extra)
      sessions.clearLive(deliveryId)
    }
    this.ends.set(row, finish)
    let last = 0
    const sink: MemberCallSink = {
      recoveredSteer: (_, id, outcome) => this.settleSteer(s, row, id, outcome),
      stepped: (_, text) => this.emit(s, cmd, 'stepped', {text: publicText(text)}),
      tool: () => this.emit(s, cmd, 'tool'),
      touched: () => {
        if (Date.now() - last < 10_000) return
        last = Date.now()
        this.emit(s, cmd, 'touched')
      },
      approval() {},
      finished: (_, {status, text, toolCalls, planUsage}) => {
        text = wireText(publicText(text))
        // Capabilities belong to this delivery. A later poll cannot opt an old command into file transfer.
        const delivery = row.files && !row.stopping && status === 'completed' && !cmd.order?.planKey
          ? collectWorkforceFiles(text, workDir) : {}
        if (row.protectedPaths?.length && delivery.files?.some(file => {
          const body = Buffer.from(file.data, 'base64').toString()
          return publicText(body) !== body
        })) {
          delete delivery.files
          delivery.deliveryIssues = ['交付内容含节点附件存储路径，请改用原文件名。']
        }
        if (cmd.executor && cmd.order?.planKey) planUsage = {tools:toolCalls}
        finish('finished', {status, text, toolCalls, planUsage, ...delivery})
      },
    }
    const submit = async () => {
      try {
        if (recovering) {
          // Reconcile the exact request against the native journal, never prompt again.
          const attached = await this.runnerFor(row)!.reattach(call, sink)
          const waiting = sessions.live(deliveryId)?.inputSteers ?? []
          for (const id of row.steers ?? []) {
            if (!attached) this.settleSteer(s, row, id, 'unknown')
            // The request is recorded before prompt() and its receipt before the binding is removed.
            else if (!waiting.some(item => item.id === id)) this.settleSteer(s, row, id, 'rejected')
          }
          if (!this.calls.has(row)) {
            // Stopped and retired while reattaching: never leave a recovered turn running unobserved.
            if (attached) this.runnerFor(row)?.cancel(call.callId, call.group)
            return
          }
          if (!attached) return this.unreachable(s, row, finish)
        } else {
          if (!isAbsolute(workDir) || !statSync(workDir, {throwIfNoEntry: false})?.isDirectory()) return finish('rejected', {text: '节点项目目录不可用'})
          if (cmd.order !== undefined) {
            if (!cmd.order?.id || !cmd.order.memberId || !CODING_PERMISSIONS.includes(cmd.order.permission))
              return finish('rejected', {text: '节点工单权限无效'})
            const answer = await this.authorize(s, row)
            if (answer.decision !== 'allow') return finish('rejected', {text: answer.reason})
          }
          if (cmd.executor) {
            if (cmd.order?.performanceFile) return finish('rejected', {text:'工作节点不支持性能测试'})
            await this.startGate!()
            if (row.stopping || this.state !== s || !this.calls.has(row)) return finish('rejected')
          }
          Object.assign(call, this.prepare(row, inputs))
          await this.runnerFor(row)!.run(call, sink)
          if (!this.calls.has(row) && row.stopping) this.runnerFor(row)?.cancel(call.callId, call.group)
        }
        if (this.calls.has(row) && !row.stopping) this.emit(s, cmd, 'accepted')
      } catch (error) {
        if (recovering || error instanceof NativeDeliveryUnknown || error instanceof CodingDeliveryUnknown) {
          // Already settled (a stop found nothing to cancel). Never follow a terminal event with 'unknown'.
          if (!this.calls.has(row)) return
          for (const id of row.steers ?? []) this.settleSteer(s, row, id, 'unknown')
          // A failed reattachment or a CLI that exited unacknowledged leaves no local call. A pending
          // native delivery still has its runner record, which a later stop cancels.
          if (recovering || error instanceof CodingDeliveryUnknown) return this.unreachable(s, row, finish)
          this.emit(s, cmd, 'unknown')
        } else finish('rejected', {text: error instanceof MemberModelError ? error.message : error instanceof MemberInputError ? '节点未能投递本次附件' :
          cmd.executor ? '节点未能启动 ' + (cmd.executor === 'codex' ? 'Codex' : 'Claude Code') + '，请检查节点本机安装、登录和命令把关配置' : '节点未能启动 DSH 回合'})
      }
    }
    const task = submit()
    this.starting.set(executionId, task)
    try { await task } finally {
      if (this.starting.get(executionId) === task) this.starting.delete(executionId)
    }
  }

  /** The outcome may be unknown, but nothing runs here any more. A requested stop is acknowledged at once. */
  private unreachable(s: NodeState, row: Active, finish: (kind: 'finished' | 'retired') => void) {
    if (!row.stopping) this.emit(s, row.command, 'unknown')
    finish('retired')
  }

  private cancel(row: Active) {
    const call = this.calls.get(row)
    // Not launched yet: open() cancels it right after reattaching.
    if (!call) return
    // The runner has no record of it (never registered or already gone): nothing is left to stop.
    if (this.runnerFor(row)?.cancel(call.callId, call.group) === false) this.ends.get(row)?.('retired')
  }

  private async stopOne(s: NodeState, row: Active, stopId: string) {
    const cancelling = !!row.stopping
    row.stopping = stopId
    if (!s.stopped.includes(row.command.executionId)) s.stopped.push(row.command.executionId)
    this.save()
    // A slow prompt acknowledgement must not delay cancellation. If the session
    // is still being created, canStart() blocks its first submission instead.
    if (!cancelling) this.cancel(row)
  }

  async stop() {
    const s = this.state
    if (s) await Promise.all(s.active.map(row => this.stopOne(s, row, row.stopping ?? row.command.deliveryId)))
  }

  async disconnect() {
    this.controller?.abort()
    await this.stop()
    await this.dispose()
    this.state = undefined
    if (existsSync(this.file)) unlinkSync(this.file)
  }

  async dispose() {
    this.controller?.abort()
    this.controller = undefined
    clearInterval(this.refreshTimer)
    this.refreshTimer = undefined
    this.acknowledged = undefined
    this.retries.clear()
    this.connected = this.sending = this.eventFailed = false
    this.pollIssue = this.eventIssue = undefined
    this.cleanup?.()
    this.cleanup = undefined
    this.runner = undefined
    this.startGate = undefined
    this.coding = undefined
    this.calls.clear()
    this.ends.clear()
    this.starting.clear()
    // The persisted list settles these as unknown once the node opens again.
    for (const timer of this.lingering.values()) clearTimeout(timer)
    this.lingering.clear()
    this.inflight.clear()
  }
}
