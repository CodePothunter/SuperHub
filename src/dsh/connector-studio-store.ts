import { randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONNECTOR_KEY_LABEL_MAX, CONNECTOR_SECRET_MAX, CONNECTOR_TEXT_MAX, connectorMayWrite, findConnectorSecrets, parseConnectorSpec } from '../core/connector-studio.ts'
import type { ConnectorCalendar, ConnectorContext, ConnectorKey, ConnectorReceipt, ConnectorRow, ConnectorSpec, ConnectorVersion, ConnectorView } from '../core/connector-studio.ts'
import { ownerText } from '../core/superhub-contract.ts'
import { CONNECTOR_STUDIO_FOLDER } from './brain-private.ts'
import { assertConnectorPublicHost, CONNECTOR_DOC_MAX_CHARS, CONNECTOR_TIMEOUT_MS, ConnectorExecutionError, ConnectorPublicHttpError, connectorAbortable, connectorMask, executeConnector, readConnectorDocumentation } from './connector-studio-execution.ts'
import type { ConnectorMask, ConnectorStudioTransport } from './connector-studio-execution.ts'
import { workspaceError, workspaceFingerprint } from './superhub-goals.ts'
import { workspaceScope } from './workspace-v2-store.ts'

export { CONNECTOR_STUDIO_FOLDER } from './brain-private.ts'

// rc.5 structured records are independent from process or .env fallback layers.
export type ConnectorCredentialRecord = { readonly kind: 'api-key'; readonly key?: string; readonly env?: Readonly<Record<string, string>> }
  | { readonly kind: 'grant'; readonly payload: unknown }
export interface ConnectorCredentials {
  readRecord(key: string): Promise<ConnectorCredentialRecord | undefined>
  describeRecord(key: string): Promise<{ configured: boolean; kind?: ConnectorCredentialRecord['kind']; writable: boolean }>
  modifyRecord(key: string, change: (current: ConnectorCredentialRecord | undefined) => Promise<ConnectorCredentialRecord | undefined>): Promise<ConnectorCredentialRecord | undefined>
  deleteRecord(key: string): Promise<void>
}

export interface ConnectorStudioOptions {
  credentials?: ConnectorCredentials
  transport?: ConnectorStudioTransport
  now?: () => Date
  onChange?: () => void
}

export interface ConnectorOwnerPrompt { requestId: string; text: string; delivered: boolean; questionCallId?: string }
interface Grant { id: string; keyId?: string; keyGeneration?: number; mcpIdentity?: string }
interface Slot { version: string; grant?: Grant }
interface Version { id: string; spec: ConnectorSpec }
interface ConnectorRecord {
  id: string
  title: string
  context?: ConnectorContext
  versions: Version[]
  candidate?: Slot
  active?: Slot
  nativeSessionId?: string
  prompts: ConnectorOwnerPrompt[]
  revision: number
  disabled: boolean
  updatedAt: string
}
interface StoredKey {
  id: string
  nonce: string
  label: string
  state: 'creating' | 'ready' | 'replacing' | 'deleting' | 'deleted'
  generation: number
}
interface Permit { connectorId: string; role: 'candidate' | 'active'; version: string; grant: Grant }
interface StoredRun {
  permit: Permit
  phase: 'prepared' | 'dispatched' | 'finished'
  writeFingerprint?: string
  resolution?: 'applied' | 'not-applied'
  receipt: ConnectorReceipt
}
interface StoredRequest { fingerprint: string; id: string; keyGeneration?: number }
interface StudioState {
  schema: 1
  connectors: ConnectorRecord[]
  keys: StoredKey[]
  requests: Record<string, StoredRequest>
  runs: StoredRun[]
}

export interface PublishedConnectorCalendar {
  connectorId: string
  version: string
  generation: string
  title: string
  service: string
  resource: string
  calendar: ConnectorCalendar
}

const keyRecordGeneration = 'CHIEF_CONNECTOR_GENERATION'
const permissionChanged = '本次授权已撤销或版本已变更。'
const pendingWrite = '请在服务端核对上一次操作是否已生效。'
const credentialUnavailable = '链接器密钥服务暂不可用。'
const authRequired = '请先确认本版本的服务、资源及操作权限。'
const storedRef = (key: StoredKey) => `dsh-chief/k-${key.nonce}`
const grantGeneration = (grant: Grant) => workspaceFingerprint([grant.id, grant.keyGeneration])

function keyValue(key: StoredKey, record: ConnectorCredentialRecord | undefined) {
  if (record?.kind === 'api-key' && record.env?.[keyRecordGeneration] === String(key.generation) && record.key) return record.key
}

function persist(file: string, state: StudioState): void {
  const parent = dirname(file)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  // Older brains already have a root .gitignore. Keep their studio data private on blanket Git adds.
  const ignore = join(parent, '.gitignore')
  if (!existsSync(ignore)) {
    try { writeFileSync(ignore, '*\n', { flag: 'wx', mode: 0o600 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const temp = join(parent, `.${randomUUID()}.tmp`)
  try {
    const fd = openSync(temp, 'wx', 0o600)
    try { writeFileSync(fd, JSON.stringify(state)); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temp, file)
    if (process.platform !== 'win32') {
      const directory = openSync(parent, 'r')
      try { fsyncSync(directory) } finally { closeSync(directory) }
    }
  } finally { rmSync(temp, { force: true }) }
}

function requestKey(requestId: string) {
  if (typeof requestId !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(requestId)) return workspaceError(400, '请提供有效的请求标识。')
  return `r-${workspaceFingerprint(requestId)}`
}

function verifyPlaintext(value: unknown, mask: ConnectorMask) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (mask.known(text) || findConnectorSecrets(text).length) return workspaceError(400, '发现可能包含凭据的内容，请先移到密钥区。')
}

function chooseConnector(state: StudioState, id: string): ConnectorRecord {
  return state.connectors.find(item => item.id === id) ?? workspaceError(404, '找不到该链接器。')
}

function chooseKey(state: StudioState, id: string): StoredKey {
  return state.keys.find(item => item.id === id) ?? workspaceError(404, '找不到该密钥。')
}

function chooseVersion(record: ConnectorRecord, id: string): Version {
  return record.versions.find(item => item.id === id) ?? workspaceError(409, '该链接器版本已变更，请回到当前版本。')
}

function chooseRun(state: StudioState, id: string): StoredRun {
  return state.runs.find(item => item.receipt.id === id) ?? workspaceError(404, '找不到该运行回执。')
}

function applicableGrant(state: StudioState, connector: ConnectorRecord, slot: Slot | undefined): Grant | undefined {
  if (!slot?.grant || connector.disabled) return undefined
  if (slot.grant.keyId) {
    const key = state.keys.find(item => item.id === slot.grant?.keyId)
    if (key?.state !== 'ready' || key.generation !== slot.grant.keyGeneration) return undefined
  }
  return slot.grant
}

function stillGranted(state: StudioState, permit: Permit): boolean {
  const connector = state.connectors.find(row => row.id === permit.connectorId)
  const slot = connector?.[permit.role]
  if (!connector || slot?.version !== permit.version) return false
  const grant = applicableGrant(state, connector, slot)
  return grant?.id === permit.grant.id && grant.keyGeneration === permit.grant.keyGeneration
}

function versionView(state: StudioState, record: ConnectorRecord, slot: Slot | undefined): ConnectorVersion | undefined {
  if (!slot) return undefined
  const { spec } = chooseVersion(record, slot.version)
  const { title, operation, service, resource, effect, transport } = spec
  const key = slot.grant?.keyId ? state.keys.find(item => item.id === slot.grant?.keyId) : undefined
  return {
    id: slot.version, title, operation, service, resource, effect,
    ...(transport.type === 'http' ? {
      target: transport.url, method: transport.method, needsKey: !!transport.credential,
      ...(transport.credential ? { credentialHeader: transport.credential.type === 'bearer' ? 'Authorization (Bearer)' : transport.credential.name } : {}),
      ...(transport.body === undefined ? {} : { inputs: structuredClone(transport.body) }),
    } : {
      target: `${transport.connection}/${transport.tool}`, method: 'MCP', needsKey: false,
      ...(transport.args === undefined ? {} : { inputs: structuredClone(transport.args) }),
    }),
    ...(key ? { keyId: key.id, credentialLabel: key.label } : {}),
    authorized: !!applicableGrant(state, record, slot), calendar: spec.calendar ?? false,
  }
}

function finish(run: StoredRun, status: ConnectorReceipt['status'], at: string, message?: string, rows?: ConnectorRow[]) {
  run.phase = 'finished'
  const { id, version, operation, service, resource, credentialLabel } = run.receipt
  run.receipt = {
    id, version, operation, status, at,
    ...(service ? { service } : {}), ...(resource ? { resource } : {}), ...(credentialLabel ? { credentialLabel } : {}),
    ...(message ? { message } : {}), ...(rows ? { count: rows.length, sample: rows.slice(0, 5) } : {}),
  }
}

function invalidate(run: StoredRun, at: string, reason: string) {
  if (run.phase === 'dispatched' && run.writeFingerprint) finish(run, 'uncertain', at, `${reason}${pendingWrite}`)
  else finish(run, 'cancelled', at, reason)
}

function writeAddress(spec: ConnectorSpec) {
  const { transport, effect } = spec
  if (!connectorMayWrite(transport.type === 'mcp' ? 'MCP' : transport.method, effect)) return undefined
  if (transport.type === 'mcp') return workspaceFingerprint([transport.type, transport.connection, transport.tool, transport.args ?? {}])
  const url = new URL(transport.url)
  url.hostname = url.hostname.replace(/\.$/, '')
  url.searchParams.sort()
  return workspaceFingerprint([transport.type, transport.method, url.href, transport.body])
}

function equalSecret(left: string, right: string): boolean {
  const a = Buffer.from(left), b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export class ConnectorStudioStore {
  private readonly file: string
  private state: StudioState
  private credentialRevision = 0
  private closed = false
  private readonly lifetime = new AbortController()
  private readonly current = new Map<AbortController, Permit>()
  private readonly credentialWork = new Map<string, Promise<unknown>>()
  private readonly inFlightSecrets = new Map<string, number>()
  private readonly replacedSecrets = new Map<string, NodeJS.Timeout>()

  constructor(brainDir: string, private readonly options: ConnectorStudioOptions = {}) {
    this.file = join(brainDir, 'ops', CONNECTOR_STUDIO_FOLDER, `${workspaceScope(brainDir)}.json`)
    this.state = existsSync(this.file) ? this.load() : { schema: 1, connectors: [], keys: [], requests: {}, runs: [] }
    const recovered = this.state.runs.filter(run => run.phase !== 'finished')
    if (recovered.length) {
      for (const run of recovered) invalidate(run, this.time(), '运行在宿主重启前中断。')
      persist(this.file, this.state)
    }
  }

  private load(): StudioState {
    try {
      const state = JSON.parse(readFileSync(this.file, 'utf8')) as StudioState
      if (state.schema !== 1 || !Array.isArray(state.connectors) || !Array.isArray(state.keys) || !Array.isArray(state.runs) || !state.requests) throw Error()
      return state
    } catch { throw Error('链接器登记无法读取，请从本脑备份恢复。') }
  }

  get credentialsAvailable(): boolean { return !this.closed && !!this.options.credentials }
  private time() { return (this.options.now?.() ?? new Date()).toISOString() }
  private open() { if (this.closed) workspaceError(409, '使用链接器的第二大脑已切换。') }
  private snapshot() { this.open(); return structuredClone(this.state) }

  private commit(next: StudioState): void {
    for (const run of next.runs) {
      if (run.phase !== 'finished' && (this.closed || !stillGranted(next, run.permit))) invalidate(run, this.time(), permissionChanged)
    }
    try { persist(this.file, next) }
    catch { return workspaceError(503, '暂时无法保存链接器状态。') }
    if (next.keys.length !== this.state.keys.length || next.keys.some((key, index) => {
      const current = this.state.keys[index]
      return key.generation !== current?.generation || key.state !== current.state
    })) this.credentialRevision++
    this.state = next
    for (const [controller, permit] of this.current) {
      if (this.closed || !stillGranted(next, permit)) controller.abort(new ConnectorExecutionError(permissionChanged))
    }
    try { this.options.onChange?.() } catch { /* The saved change is still committed. */ }
  }

  private replay(key: string, fingerprint: string): StoredRequest | undefined {
    const existing = this.state.requests[key]
    if (existing && existing.fingerprint !== fingerprint) return workspaceError(409, '同一请求标识已用于另一项操作。')
    return existing
  }

  list(): ConnectorView[] {
    this.open()
    return [...this.state.connectors].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(connector => this.view(connector.id))
  }

  view(id: string): ConnectorView {
    this.open()
    const connector = chooseConnector(this.state, id)
    const candidate = versionView(this.state, connector, connector.candidate)
    const active = versionView(this.state, connector, connector.active)
    const runs = this.state.runs.filter(run => run.permit.connectorId === id)
    const lastRun = runs.at(-1)?.receipt
    const pendingWrites = runs.filter(run => run.receipt.status === 'uncertain' && !run.resolution).map(run => run.receipt)
    return {
      id, title: active?.title ?? candidate?.title ?? connector.title, authorizationRevision: connector.revision,
      ...(connector.context ? { context: connector.context } : {}), ...(candidate ? { candidate } : {}), ...(active ? { active } : {}),
      ...(lastRun ? { lastRun: structuredClone(lastRun) } : {}), ...(pendingWrites.length ? { pendingWrites: structuredClone(pendingWrites) } : {}),
      disabled: connector.disabled, updatedAt: connector.updatedAt,
    }
  }

  async create(requestId: string, input: string, context?: ConnectorContext): Promise<ConnectorView> {
    this.open()
    const key = requestKey(requestId)
    if (context !== undefined && context !== 'calendar') return workspaceError(400, '未知的链接器入口。')
    const text = ownerText(input, '链接器需求', CONNECTOR_TEXT_MAX)
    const fingerprint = workspaceFingerprint(['create', text, context])
    const submitted = this.replay(key, fingerprint)
    if (submitted) return this.view(submitted.id)
    const mask = await this.knownMask()
    const next = this.snapshot()
    const existing = this.replay(key, fingerprint)
    if (existing) return this.view(existing.id)
    this.verifyOrdinaryInput(text, mask)
    const id = `connector-${randomUUID()}`
    const title = text.split(/\r?\n/, 1)[0]!.trim().slice(0, 64) || '链接器'
    next.connectors.push({ id, title, context, versions: [], prompts: [{ requestId: key, text, delivered: false }], revision: 0, disabled: false, updatedAt: this.time() })
    next.requests[key] = { fingerprint, id }
    this.commit(next)
    return this.view(id)
  }

  async appendOwnerMessage(id: string, requestId: string, input: string): Promise<ConnectorView> {
    this.open()
    const key = requestKey(requestId)
    const text = ownerText(input, '对话内容', CONNECTOR_TEXT_MAX)
    const fingerprint = workspaceFingerprint(['message', id, text])
    if (this.replay(key, fingerprint)) return this.view(id)
    const mask = await this.knownMask()
    const next = this.snapshot()
    const connector = chooseConnector(next, id)
    if (this.replay(key, fingerprint)) return this.view(id)
    this.verifyOrdinaryInput(text, mask)
    connector.prompts.push({ requestId: key, text, delivered: false })
    connector.updatedAt = this.time()
    next.requests[key] = { fingerprint, id }
    this.commit(next)
    return this.view(id)
  }

  ownerMessages(id: string): ConnectorOwnerPrompt[] {
    this.open()
    return structuredClone(chooseConnector(this.state, id).prompts)
  }

  setPromptQuestion(id: string, requestId: string, callId?: string): boolean {
    this.open()
    const prompts = chooseConnector(this.state, id).prompts
    const index = prompts.findIndex(row => row.requestId === requestId)
    const current = prompts[index]
    if (!current || current.delivered) return false
    if (current.questionCallId === callId) return true
    const next = this.snapshot()
    const prompt = chooseConnector(next, id).prompts[index]!
    if (callId === undefined) delete prompt.questionCallId
    else prompt.questionCallId = callId
    this.commit(next)
    return true
  }

  markPromptDelivered(id: string, requestId: string): void {
    const next = this.snapshot()
    const prompt = chooseConnector(next, id).prompts.find(row => row.requestId === requestId)
    if (!prompt || prompt.delivered) return
    prompt.delivered = true
    this.commit(next)
  }

  sessionId(id: string): string | undefined {
    this.open()
    return chooseConnector(this.state, id).nativeSessionId
  }

  findBySession(sessionId: string): string | undefined {
    if (this.closed) return undefined
    return this.state.connectors.find(row => row.nativeSessionId === sessionId)?.id
  }

  bindSession(id: string, sessionId: string): void {
    if (!sessionId || typeof sessionId !== 'string' || sessionId.length > 256) return workspaceError(400, '原生会话标识无效。')
    const next = this.snapshot()
    const connector = chooseConnector(next, id)
    if (connector.nativeSessionId === sessionId) return
    if (connector.nativeSessionId || this.findBySession(sessionId)) return workspaceError(409, '链接器已绑定其他原生会话。')
    connector.nativeSessionId = sessionId
    this.commit(next)
  }

  async stage(id: string, input: unknown): Promise<ConnectorView> {
    this.open()
    const revision = chooseConnector(this.state, id).revision
    const spec = parseConnectorSpec(input)
    if (spec.transport.type === 'http') assertConnectorPublicHost(new URL(spec.transport.url))
    const mask = await this.knownMask()
    this.verifyOrdinaryInput(spec, mask)
    const next = this.snapshot()
    const connector = chooseConnector(next, id)
    if (connector.revision !== revision || connector.disabled) return workspaceError(409, permissionChanged)
    const version = `v-${workspaceFingerprint(spec)}`
    if (connector.candidate?.version === version) return this.view(id)
    if (!connector.versions.some(row => row.id === version)) connector.versions.push({ id: version, spec })
    connector.candidate = { version }
    connector.revision++
    connector.updatedAt = this.time()
    this.commit(next)
    return this.view(id)
  }

  async authorize(id: string, requestId: string, version: string, keyId?: string, expectedRevision?: number): Promise<ConnectorView> {
    this.open()
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
      return workspaceError(400, '请提供授权页上的当前版本。')
    }
    const req = requestKey(requestId)
    const fingerprint = workspaceFingerprint(['authorize', id, version, keyId, ...(expectedRevision === undefined ? [] : [expectedRevision])])
    if (this.replay(req, fingerprint)) return this.view(id)
    const connector = chooseConnector(this.state, id)
    if (expectedRevision !== undefined && connector.revision !== expectedRevision) return workspaceError(409, permissionChanged)
    if ((connector.candidate ?? connector.active)?.version !== version) return workspaceError(409, '请重新打开当前待授权的版本。')
    const { spec } = chooseVersion(connector, version)
    const revision = connector.revision
    const grant: Grant = { id: randomUUID() }
    if (spec.transport.type === 'http' && spec.transport.credential) {
      if (!keyId) return workspaceError(400, '请选择此操作使用的密钥。')
      const key = chooseKey(this.state, keyId)
      if (key.state !== 'ready' || !await this.describeKey(key)) return workspaceError(409, '此密钥当前不可用，请前往密钥区检查。')
      grant.keyId = key.id
      grant.keyGeneration = key.generation
    } else if (keyId !== undefined) return workspaceError(400, '当前版本无需绑定命名密钥。')
    if (spec.transport.type === 'mcp') {
      let identity: string | undefined
      try { identity = await this.options.transport?.mcp?.identify(spec.transport.connection, spec.transport.tool) }
      catch { /* The underlying connection diagnostics can contain credentials. */ }
      if (!identity) return workspaceError(409, '该 MCP 工具当前不可用，请先核对已有连接及上游授权。')
      grant.mcpIdentity = identity
    }
    const next = this.snapshot()
    if (this.replay(req, fingerprint)) return this.view(id)
    const latest = chooseConnector(next, id)
    if (latest.revision !== revision || (latest.candidate ?? latest.active)?.version !== version) return workspaceError(409, permissionChanged)
    if (grant.keyId) {
      const key = chooseKey(next, grant.keyId)
      if (key.state !== 'ready' || key.generation !== grant.keyGeneration) return workspaceError(409, '密钥已变更，请重新核对后授权。')
    }
    latest.candidate = { version, grant }
    latest.disabled = false
    latest.revision++
    latest.updatedAt = this.time()
    next.requests[req] = { fingerprint, id }
    this.commit(next)
    return this.view(id)
  }

  unbind(id: string, requestId: string, keyId?: string): ConnectorView { return this.revoke(id, requestId, false, keyId) }
  disable(id: string, requestId: string): ConnectorView { return this.revoke(id, requestId, true) }

  private revoke(id: string, requestId: string, disable: boolean, keyId?: string): ConnectorView {
    const req = requestKey(requestId)
    const fingerprint = workspaceFingerprint([disable ? 'disable' : 'unbind', id, ...(keyId === undefined ? [] : [keyId])])
    const next = this.snapshot()
    if (this.replay(req, fingerprint)) return this.view(id)
    const connector = chooseConnector(next, id)
    const slots = [connector.active, connector.candidate].filter(slot => slot?.grant && (keyId === undefined || slot.grant.keyId === keyId))
    if (keyId !== undefined && !slots.length) return workspaceError(409, '该密钥已不再绑定此链接器。')
    for (const slot of slots) delete slot?.grant
    connector.disabled ||= disable
    connector.revision++
    connector.updatedAt = this.time()
    next.requests[req] = { fingerprint, id }
    this.commit(next)
    return this.view(id)
  }

  private permit(id: string, version: string, role: Permit['role']): { permit: Permit; spec: ConnectorSpec } {
    this.open()
    const connector = chooseConnector(this.state, id)
    const slot = connector[role]
    if (slot?.version !== version) return workspaceError(409, '该运行版本已变更，请打开当前版本。')
    const grant = applicableGrant(this.state, connector, slot)
    if (!grant) return workspaceError(409, authRequired)
    return { permit: { connectorId: id, role, version, grant: structuredClone(grant) }, spec: chooseVersion(connector, version).spec }
  }

  private checkPermit(permit: Permit) {
    if (this.closed || !stillGranted(this.state, permit)) return workspaceError(409, permissionChanged)
  }

  async run(id: string, requestId: string, version: string, trial: boolean, expectedRevision?: number): Promise<ConnectorReceipt> {
    this.open()
    if (typeof trial !== 'boolean') return workspaceError(400, '请指定是否试运行。')
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
      return workspaceError(400, '请提供链接器页上的当前版本。')
    }
    const req = requestKey(requestId)
    const fingerprint = workspaceFingerprint(['run', id, version, trial, ...(expectedRevision === undefined ? [] : [expectedRevision])])
    const existing = this.replay(req, fingerprint)
    if (existing) return structuredClone(chooseRun(this.state, existing.id).receipt)
    if (expectedRevision !== undefined && chooseConnector(this.state, id).revision !== expectedRevision) return workspaceError(409, permissionChanged)
    const { permit, spec } = this.permit(id, version, trial ? 'candidate' : 'active')
    const writeFingerprint = writeAddress(spec)
    if (writeFingerprint && this.state.runs.some(run => run.writeFingerprint
      && (run.permit.connectorId === id || run.writeFingerprint === writeFingerprint)
      && (run.phase !== 'finished' || run.receipt.status === 'uncertain' && !run.resolution))) {
      return workspaceError(409, '相同的写入正在进行或结果待核对。请先核对原运行回执。')
    }
    const runId = `run-${randomUUID()}`
    const next = this.snapshot()
    const credentialLabel = permit.grant.keyId ? chooseKey(next, permit.grant.keyId).label : undefined
    next.runs.push({ permit, phase: 'prepared', writeFingerprint, receipt: {
      id: runId, version, operation: spec.operation, service: spec.service, resource: spec.resource,
      ...(credentialLabel ? { credentialLabel } : {}), status: 'running', at: this.time(),
    } })
    next.requests[req] = { fingerprint, id: runId }
    chooseConnector(next, id).updatedAt = this.time()
    this.commit(next)
    try {
      const rows = await this.runOnPermit(spec, permit, runId, () => {
        const dispatched = this.snapshot()
        const run = chooseRun(dispatched, runId)
        if (run.phase !== 'prepared') return workspaceError(409, permissionChanged)
        run.phase = 'dispatched'
        this.commit(dispatched)
      })
      const finished = this.snapshot()
      const run = chooseRun(finished, runId)
      if (run.phase !== 'finished') {
        this.checkPermit(permit)
        const connector = chooseConnector(finished, id)
        if (trial) {
          connector.active = connector.candidate
          delete connector.candidate
          connector.revision++
        }
        connector.updatedAt = this.time()
        finish(run, 'succeeded', this.time(), undefined, spec.output.mode === 'status' ? undefined : rows)
        this.commit(finished)
      }
    } catch (error) {
      if (!this.closed && chooseRun(this.state, runId).phase !== 'finished') {
        const failed = this.snapshot()
        const run = chooseRun(failed, runId)
        const reason = error instanceof ConnectorExecutionError ? error.message : '未能取得服务的结果，请检查连接及操作范围。'
        if (run.phase === 'dispatched' && run.writeFingerprint) finish(run, 'uncertain', this.time(), `${reason}${pendingWrite}`)
        else finish(run, 'failed', this.time(), reason)
        this.commit(failed)
      }
    }
    return structuredClone(chooseRun(this.state, runId).receipt)
  }

  reconcileWrite(id: string, requestId: string, runId: string, outcome: 'applied' | 'not-applied'): ConnectorReceipt {
    if (outcome !== 'applied' && outcome !== 'not-applied') return workspaceError(400, '请确认服务端是否实际处理了写入。')
    const key = requestKey(requestId), fingerprint = workspaceFingerprint(['reconcile', id, runId, outcome])
    const next = this.snapshot(), run = chooseRun(next, runId)
    if (run.permit.connectorId !== id) return workspaceError(404, '找不到该运行回执。')
    if (this.replay(key, fingerprint)) return structuredClone(run.receipt)
    if (run.receipt.status !== 'uncertain' || run.resolution) return workspaceError(409, '该运行回执已确认或不需要核对。')
    run.resolution = outcome
    const connector = chooseConnector(next, id)
    if (outcome === 'applied' && run.permit.role === 'candidate' && stillGranted(next, run.permit)) {
      connector.active = connector.candidate
      delete connector.candidate
      connector.revision++
    }
    connector.updatedAt = this.time()
    finish(run, outcome === 'applied' ? 'succeeded' : 'failed', this.time(),
      outcome === 'applied' ? '主人已在服务端核对写入生效。' : '主人已在服务端核对写入未生效。')
    next.requests[key] = { fingerprint, id: runId }
    this.commit(next)
    return structuredClone(run.receipt)
  }

  private async runOnPermit(spec: ConnectorSpec, permit: Permit, runId: string, dispatch: () => void, caller?: AbortSignal): Promise<ConnectorRow[]> {
    const controller = new AbortController()
    const deadline = AbortSignal.timeout(CONNECTOR_TIMEOUT_MS)
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal, deadline, ...(caller ? [caller] : [])])
    this.current.set(controller, permit)
    let untrack: (() => void) | undefined
    try {
      this.checkPermit(permit)
      signal.throwIfAborted()
      let secret: string | undefined
      if (permit.grant.keyId) {
        const key = chooseKey(this.state, permit.grant.keyId)
        secret = keyValue(key, await connectorAbortable(this.readKeyRecord(key), signal))
        if (!secret) throw new ConnectorExecutionError('此密钥当前不可用，请前往密钥区检查。')
        untrack = this.trackSecret(secret)
      }
      this.checkPermit(permit)
      const mask = await connectorAbortable(this.knownMask(), signal)
      this.verifyOrdinaryInput(spec, mask)
      const result = await connectorAbortable(executeConnector(spec, {
        signal, runId, secret, mcpIdentity: permit.grant.mcpIdentity, transport: this.options.transport,
        mask: additional => this.knownMask(additional),
        beforeDispatch: () => {
          signal.throwIfAborted()
          this.checkPermit(permit)
          this.verifyOrdinaryInput(spec, mask)
          dispatch()
          this.checkPermit(permit)
        },
      }), signal)
      this.checkPermit(permit)
      signal.throwIfAborted()
      return result
    } catch (error) {
      if (deadline.aborted) throw new ConnectorExecutionError('等待服务回应超时。')
      if (this.lifetime.signal.aborted || controller.signal.aborted || caller?.aborted) throw new ConnectorExecutionError(permissionChanged)
      if (error instanceof ConnectorExecutionError) throw error
      if (error instanceof ConnectorPublicHttpError) throw new ConnectorExecutionError(error.message)
      throw new ConnectorExecutionError('未能取得服务结果，请核对连接、密钥和操作范围。')
    } finally {
      this.current.delete(controller)
      untrack?.()
    }
  }

  publishedCalendars(): PublishedConnectorCalendar[] {
    this.open()
    return this.state.connectors.flatMap(row => {
      const grant = applicableGrant(this.state, row, row.active)
      if (!row.active || !grant) return []
      const { id, spec } = chooseVersion(row, row.active.version)
      if (!spec.calendar || spec.transport.type !== 'http' || spec.transport.method !== 'GET') return []
      return [{ connectorId: row.id, version: id, generation: grantGeneration(grant), title: spec.title, service: spec.service, resource: spec.resource, calendar: spec.calendar }]
    })
  }

  async readCalendar(id: string, version: string, signal?: AbortSignal, expectedGeneration?: string): Promise<ConnectorRow[]> {
    const { permit, spec } = this.permit(id, version, 'active')
    if (!spec.calendar || spec.transport.type !== 'http' || connectorMayWrite(spec.transport.method, spec.effect)) {
      return workspaceError(403, '该版本未获准读取日历。')
    }
    if (expectedGeneration !== undefined && expectedGeneration !== grantGeneration(permit.grant)) return workspaceError(409, permissionChanged)
    return this.runOnPermit(spec, permit, `read-${randomUUID()}`, () => {}, signal)
  }

  private async describeKey(key: StoredKey): Promise<boolean> {
    try {
      const info = await this.options.credentials?.describeRecord(storedRef(key))
      return info?.configured === true && info.kind === 'api-key'
    } catch { return false }
  }

  private async readKeyRecord(key: StoredKey): Promise<ConnectorCredentialRecord | undefined> {
    try { return await this.options.credentials?.readRecord(storedRef(key)) }
    catch { throw new ConnectorExecutionError(credentialUnavailable) }
  }

  private async keyView(id: string): Promise<ConnectorKey> {
    this.open()
    const key = chooseKey(this.state, id)
    if (key.state === 'deleted') return workspaceError(404, '该密钥已删除。')
    const configured = key.state === 'ready' && await this.describeKey(key)
    this.open()
    const current = chooseKey(this.state, id)
    if (current.state === 'deleted') return workspaceError(404, '该密钥已删除。')
    return {
      id, label: current.label, configured: configured && current.generation === key.generation && current.state === 'ready',
      bindings: this.state.connectors.filter(row => [row.candidate, row.active].some(slot => slot?.grant?.keyId === id))
        .map(row => ({ id: row.id, title: this.view(row.id).title })),
    }
  }

  async keys(): Promise<ConnectorKey[]> {
    await this.restoreKeys()
    this.open()
    return Promise.all(this.state.keys.filter(key => key.state !== 'deleted').map(key => this.keyView(key.id)))
  }

  async restoreKeys(): Promise<void> {
    this.open()
    if (!this.options.credentials) return
    const pending = this.state.keys.filter(key => key.state !== 'ready' && key.state !== 'deleted')
    await Promise.all(pending.map(key => this.recoverKey(key)))
  }

  private async recoverKey(key: StoredKey): Promise<void> {
    if (key.state === 'creating' || key.state === 'replacing') {
      try {
        if (keyValue(key, await this.readKeyRecord(key))) this.confirmKeyWrite(key)
      } catch { /* An interrupted official write can be retried through the key form. */ }
    } else if (key.state === 'deleting' && !this.credentialWork.has(key.id)) {
      const credentials = this.options.credentials
      try {
        if (credentials && !(await credentials.describeRecord(storedRef(key))).configured) this.confirmKeyDelete(key)
      } catch { /* The local grant stays revoked even if the official store cannot be read. */ }
    }
  }

  private credentialService(): ConnectorCredentials {
    this.open()
    return this.options.credentials ?? workspaceError(503, credentialUnavailable)
  }

  private validSecret(value: string): void {
    if (typeof value !== 'string' || !value.trim() || value.length > CONNECTOR_SECRET_MAX || !value.isWellFormed()) {
      return workspaceError(400, `请输入有效的密钥，最长 ${CONNECTOR_SECRET_MAX} 字。`)
    }
  }

  private verifyCredentialValue(value: string): void {
    const mask = connectorMask([value])
    const publicData = this.state.connectors.flatMap(connector => [connector.title, ...connector.prompts.map(prompt => prompt.text), ...connector.versions.map(version => JSON.stringify(version.spec))])
    const receiptSamples = this.state.runs.flatMap(run => run.receipt.sample?.map(row => JSON.stringify(row)) ?? [])
    if ([...publicData, ...receiptSamples, ...this.state.keys.map(key => key.label)].some(mask.known)) {
      return workspaceError(400, '此密钥与已出现的普通内容重合，请从服务端换用一个新密钥。')
    }
  }

  async createKey(requestId: string, name: string, value: string): Promise<ConnectorKey> {
    this.credentialService()
    this.validSecret(value)
    const req = requestKey(requestId), label = ownerText(name, '密钥名称', CONNECTOR_KEY_LABEL_MAX)
    const fingerprint = workspaceFingerprint(['create-key', label])
    if (/[\u0000-\u001f\u007f]/.test(label) || connectorMask([value]).known(label)) return workspaceError(400, '请输入一个不含凭据的单行名称。')
    const mask = await this.knownMask()
    const existing = this.replay(req, fingerprint)
    if (existing) return this.writeKey(existing, value)
    this.verifyOrdinaryInput(label, mask)
    this.verifyCredentialValue(value)
    const next = this.snapshot()
    const key: StoredKey = { id: `key-${randomUUID()}`, nonce: randomUUID(), label, state: 'creating', generation: 1 }
    const recorded: StoredRequest = { fingerprint, id: key.id, keyGeneration: key.generation }
    next.keys.push(key)
    next.requests[req] = recorded
    this.commit(next)
    return this.writeKey(recorded, value)
  }

  async replaceKey(id: string, requestId: string, value: string): Promise<ConnectorKey> {
    this.credentialService()
    this.validSecret(value)
    const req = requestKey(requestId), fingerprint = workspaceFingerprint(['replace-key', id])
    const existing = this.replay(req, fingerprint)
    if (existing) return this.writeKey(existing, value)
    this.verifyCredentialValue(value)
    const next = this.snapshot(), key = chooseKey(next, id)
    if (key.state === 'deleted' || key.state === 'deleting') return workspaceError(404, '该密钥已移除。')
    key.state = 'replacing'
    key.generation++
    for (const connector of next.connectors) {
      if ([connector.active, connector.candidate].some(slot => slot?.grant?.keyId === id)) connector.revision++
    }
    const recorded: StoredRequest = { fingerprint, id, keyGeneration: key.generation }
    next.requests[req] = recorded
    this.commit(next)
    return this.writeKey(recorded, value)
  }

  private serializeKey<T>(id: string, action: () => Promise<T>): Promise<T> {
    const work = (this.credentialWork.get(id) ?? Promise.resolve()).then(action, action)
    this.credentialWork.set(id, work)
    return work.finally(() => { if (this.credentialWork.get(id) === work) this.credentialWork.delete(id) })
  }

  private async writeKey(request: StoredRequest, value: string): Promise<ConnectorKey> {
    const untrack = this.trackSecret(value, true)
    try {
      return await this.serializeKey(request.id, async () => {
        const service = this.credentialService(), key = chooseKey(this.state, request.id)
        if (key.state === 'deleted' || key.state === 'deleting') return workspaceError(404, '该密钥已移除。')
        if (key.generation !== request.keyGeneration) return this.keyView(key.id)
        if (key.state === 'ready') {
          const stored = keyValue(key, await this.readKeyRecord(key))
          if (stored === undefined || !equalSecret(stored, value)) return workspaceError(409, '同一请求标识已用于保存另一份密钥。')
          return this.keyView(key.id)
        }
        let stored: ConnectorCredentialRecord | undefined
        try {
          stored = await service.modifyRecord(storedRef(key), async current => {
            const latest = this.state.keys.find(item => item.id === key.id)
            if (this.closed || latest?.state !== key.state || latest.generation !== key.generation) return undefined
            if (current?.kind === 'grant' || keyValue(key, current)) return undefined
            if (current?.kind === 'api-key' && current.key) this.rememberReplaced(current.key)
            return { kind: 'api-key', key: value, env: { [keyRecordGeneration]: String(key.generation) } }
          })
        } catch { return workspaceError(503, '宿主未确认密钥已保存，请在密钥区重试。') }
        const committed = keyValue(key, stored)
        if (!committed || !equalSecret(value, committed)) return workspaceError(409, '宿主记录与当前密钥请求不符，请核对密钥区。')
        this.confirmKeyWrite(key)
        return this.keyView(key.id)
      })
    } finally { untrack() }
  }

  private confirmKeyWrite(pending: StoredKey): void {
    if (this.closed) return
    const next = this.snapshot(), key = chooseKey(next, pending.id)
    if (key.generation !== pending.generation || key.state !== pending.state || key.state !== 'creating' && key.state !== 'replacing') return
    key.state = 'ready'
    for (const connector of next.connectors) {
      for (const slot of [connector.active, connector.candidate]) {
        if (slot?.grant?.keyId === key.id) slot.grant.keyGeneration = key.generation
      }
    }
    this.commit(next)
  }

  async deleteKey(id: string, requestId: string): Promise<ConnectorKey[]> {
    const service = this.credentialService()
    const req = requestKey(requestId), fingerprint = workspaceFingerprint(['delete-key', id])
    const next = this.snapshot(), key = chooseKey(next, id)
    const existing = this.replay(req, fingerprint)
    if (!existing) {
      if (key.state !== 'deleted') {
        key.state = 'deleting'
        key.generation++
        for (const connector of next.connectors) {
          const slots = [connector.active, connector.candidate].filter(slot => slot?.grant?.keyId === id)
          if (slots.length) connector.revision++
          for (const slot of slots) delete slot?.grant
        }
      }
      next.requests[req] = { fingerprint, id, keyGeneration: key.generation }
      this.commit(next)
    }
    const pending = chooseKey(this.state, id)
    if (pending.state === 'deleted') return this.keys()
    await this.serializeKey(id, async () => {
      this.open()
      try {
        const current = await service.readRecord(storedRef(pending))
        if (current?.kind === 'api-key' && current.key) this.rememberReplaced(current.key)
        await service.deleteRecord(storedRef(pending))
      } catch { return workspaceError(503, '本脑已撤销绑定，宿主尚未确认删除。请在密钥区重试。') }
      this.confirmKeyDelete(pending)
    })
    return this.keys()
  }

  private confirmKeyDelete(pending: StoredKey): void {
    if (this.closed) return
    const next = this.snapshot(), key = chooseKey(next, pending.id)
    if (key.generation !== pending.generation || key.state !== 'deleting') return
    key.state = 'deleted'
    this.commit(next)
  }

  private trackSecret(value: string, writingCredential = false): () => void {
    this.inFlightSecrets.set(value, (this.inFlightSecrets.get(value) ?? 0) + 1)
    if (writingCredential) this.credentialRevision++
    return () => {
      const remaining = (this.inFlightSecrets.get(value) ?? 1) - 1
      if (remaining) this.inFlightSecrets.set(value, remaining)
      else this.inFlightSecrets.delete(value)
      // A backend can commit the value before it reports an interrupted write.
      if (writingCredential) this.credentialRevision++
    }
  }

  private rememberReplaced(value: string): void {
    const expiring = this.replacedSecrets.get(value)
    if (expiring) clearTimeout(expiring)
    this.replacedSecrets.set(value, setTimeout(() => this.replacedSecrets.delete(value), CONNECTOR_TIMEOUT_MS * 2).unref())
    if (this.replacedSecrets.size > 16) {
      const oldest = this.replacedSecrets.keys().next().value!
      clearTimeout(this.replacedSecrets.get(oldest))
      this.replacedSecrets.delete(oldest)
    }
  }

  private trackedSensitiveValues(): string[] {
    return [...this.state.keys.map(storedRef), ...this.inFlightSecrets.keys(), ...this.replacedSecrets.keys()]
  }

  private verifyOrdinaryInput(value: unknown, mask: ConnectorMask) {
    // A key form may start while reading the official records. Recheck its synchronized in-flight values.
    const tracked = connectorMask(this.trackedSensitiveValues())
    verifyPlaintext(value, { text: mask.text, known: text => tracked.known(text) || mask.known(text) })
  }

  private async knownMask(additional: readonly string[] = []): Promise<ConnectorMask> {
    for (;;) {
      this.open()
      const revision = this.credentialRevision
      const keys = this.state.keys.filter(key => key.state !== 'deleted')
      if (keys.length && !this.options.credentials) throw new ConnectorExecutionError(credentialUnavailable)
      const resolved = await Promise.all(keys.map(key => this.readKeyRecord(key)))
      this.open()
      if (revision !== this.credentialRevision) continue
      const mask = connectorMask([
        ...resolved.flatMap(item => item?.kind === 'api-key' && item.key ? [item.key] : []),
        ...this.trackedSensitiveValues(), ...additional,
      ])
      const check = () => {
        this.open()
        if (revision !== this.credentialRevision) throw new ConnectorExecutionError('密钥同时发生变更，请重试。')
      }
      return {
        known(text) { check(); return mask.known(text) },
        text(text) { check(); return mask.text(text) },
      }
    }
  }

  async knownSecretIn(text: string): Promise<boolean> { return (await this.knownMask()).known(text) }

  async safeText(text: string): Promise<string>
  async safeText(text: readonly string[]): Promise<string[]>
  async safeText(text: string | readonly string[]): Promise<string | string[]> {
    const mask = await this.knownMask()
    return typeof text === 'string' ? mask.text(text) : text.map(mask.text)
  }

  async readDocumentation(url: string, caller?: AbortSignal): Promise<string> {
    const timeout = AbortSignal.timeout(CONNECTOR_TIMEOUT_MS)
    const signal = AbortSignal.any([this.lifetime.signal, timeout, ...(caller ? [caller] : [])])
    const mask = await connectorAbortable(this.knownMask(), signal)
    this.verifyOrdinaryInput(url, mask)
    try {
      const result = await connectorAbortable(readConnectorDocumentation(url, signal, this.options.transport,
        () => this.verifyOrdinaryInput(url, mask)), signal)
      return (await connectorAbortable(this.knownMask(), signal)).text(result).slice(0, CONNECTOR_DOC_MAX_CHARS).trim()
    } catch (error) {
      if (error instanceof ConnectorExecutionError) throw error
      if (error instanceof ConnectorPublicHttpError) throw new ConnectorExecutionError(error.message)
      throw new ConnectorExecutionError('无法读取公开 HTTPS 文档，请核对地址或粘贴公开说明。')
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.lifetime.abort(new ConnectorExecutionError(permissionChanged))
    for (const controller of this.current.keys()) controller.abort(new ConnectorExecutionError(permissionChanged))
    this.inFlightSecrets.clear()
    for (const timeout of this.replacedSecrets.values()) clearTimeout(timeout)
    this.replacedSecrets.clear()
    if (this.state.runs.some(run => run.phase !== 'finished')) {
      const next = structuredClone(this.state)
      try { this.commit(next) } catch { /* The next runtime will recover the durable unfinished intents. */ }
    }
  }
}
