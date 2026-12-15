import { connectorFailure, ConnectorBlocked, ConnectorAuthorizationError } from './connector-recovery.ts'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONNECTOR_KEY_LABEL_MAX, CONNECTOR_SECRET_MAX, CONNECTOR_TEXT_MAX, connectorHttpsUrl, connectorMayWrite, connectorMcpArguments, findConnectorSecrets, parseConnectorSpec } from '../core/connector-studio.ts'
import type { ConnectorCalendar, ConnectorContext, ConnectorKey, ConnectorMcpProposal, ConnectorMcpSetup, ConnectorReceipt, ConnectorRow, ConnectorSpec, ConnectorVersion, ConnectorView } from '../core/connector-studio.ts'
import { ownerText } from '../core/superhub-contract.ts'
import { CONNECTOR_STUDIO_FOLDER } from './brain-private.ts'
import { assertConnectorPublicHost, CONNECTOR_DOC_MAX_CHARS, CONNECTOR_TIMEOUT_MS, ConnectorExecutionError, ConnectorPublicHttpError, connectorAbortable, connectorMask, executeConnector, readConnectorDocumentation, readConnectorMcpContent } from './connector-studio-execution.ts'
import type { ConnectorMask, ConnectorStudioTransport } from './connector-studio-execution.ts'
import type { ManagedConnectorMcp } from './connector-studio-managed-mcp.ts'
import type { ConnectorSkillChoice, ConnectorSkillPin } from './connector-studio-skill.ts'
import { workspaceError, workspaceFingerprint } from './superhub-goals.ts'
import { workspaceScope } from './workspace-v2-store.ts'
import { DSH_VERSION } from './dsh-version.ts'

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
  managedMcp?: ManagedConnectorMcp
  now?: () => Date
  onChange?: () => void
}

interface RequestedMcpCall { connection: string; tool: string; arguments: ReturnType<typeof connectorMcpArguments> }
export interface ConnectorOwnerPrompt { requestId: string; text: string; delivered: boolean; questionCallId?: string; mcpCall?: RequestedMcpCall }
interface Grant {
  id: string
  keyId?: string
  keyGeneration?: number
  mcpIdentity?: string
  managedMcp?: string
  mcpUpstreamFingerprint?: string
}
interface Slot { version: string; grant?: Grant }
interface Version { id: string; spec: ConnectorSpec }
interface StoredMcpConnection extends Omit<ConnectorMcpProposal, 'credentialLabel'> {
  connection: string
  enabled: boolean
  direct?: boolean
  keyId?: string
  keyGeneration?: number
}
interface ConnectorRecord {
  id: string
  title: string
  context?: ConnectorContext
  versions: Version[]
  candidate?: Slot
  active?: Slot
  nativeSessionId?: string
  mcpProposal?: ConnectorMcpProposal
  mcpConnection?: StoredMcpConnection
  skill?: ConnectorSkillPin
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
interface Permit { connectorId: string; role: 'candidate' | 'active' | 'connection'; version: string; grant: Grant }
interface StoredRun {
  permit: Permit
  phase: 'prepared' | 'dispatched' | 'finished'
  writeFingerprint?: string
  uncertainAt?: string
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
const mcpUnsupported = `当前 DSH 未启用远程 MCP。请检查 DSH ${DSH_VERSION} 网页宿主。`
const mcpUnavailable = '该工具在当前对话的 MCP 连接中不可用。请核对连接及已发现的工具。'
const mcpMountProblem = '无法启动 DSH MCP 连接。请检查宿主后重新确认服务。'
const mcpMetadataUnavailable = '密钥核验暂不可用，请稍后重新读取工具。'
const mcpPrefix = 'chiefstudio_'
const managedMcpName = (connection: string) => /^chiefstudio_[a-f0-9]{20}$/.test(connection)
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

function mcpLabel(value: unknown, field: string) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value) || !value.isWellFormed()) return workspaceError(400, `请填写有效的${field}。`)
  return ownerText(value, field, CONNECTOR_KEY_LABEL_MAX)
}

function mcpTarget(input: Record<string, unknown>): ConnectorMcpProposal {
  const name = mcpLabel(input.name, 'MCP 服务名')
  const url = connectorHttpsUrl(input.url)
  assertConnectorPublicHost(url)
  const { authentication } = input
  if (authentication !== 'none' && authentication !== 'bearer') return workspaceError(400, '请选择 MCP 的认证方式。')
  return { name, url: url.href, authentication }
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

function enabledMcp(state: StudioState, connector: ConnectorRecord): StoredMcpConnection | undefined {
  const mcp = connector.mcpConnection
  if (!mcp?.enabled || connector.disabled || !managedMcpName(mcp.connection)) return
  if (mcp.authentication === 'bearer') {
    const key = state.keys.find(item => item.id === mcp.keyId)
    if (key?.state !== 'ready' || key.generation !== mcp.keyGeneration) return
  }
  return mcp
}

function dropManagedGrants(connector: ConnectorRecord, connection: string) {
  let changed = false
  for (const slot of [connector.candidate, connector.active]) {
    if (slot?.grant?.managedMcp === connection) {
      delete slot.grant
      changed = true
    }
  }
  return changed
}

function revokeMcp(connector: ConnectorRecord): boolean {
  const mcp = connector.mcpConnection
  if (!mcp?.enabled) return false
  connector.mcpConnection = { connection: mcp.connection, name: mcp.name, url: mcp.url, authentication: mcp.authentication, enabled: false }
  dropManagedGrants(connector, mcp.connection)
  return true
}

function applicableGrant(state: StudioState, connector: ConnectorRecord, slot: Slot | undefined): Grant | undefined {
  if (!slot?.grant || connector.disabled) return undefined
  if (slot.grant.managedMcp && (!slot.grant.mcpUpstreamFingerprint || enabledMcp(state, connector)?.connection !== slot.grant.managedMcp)) return undefined
  if (slot.grant.keyId) {
    const key = state.keys.find(item => item.id === slot.grant?.keyId)
    if (key?.state !== 'ready' || key.generation !== slot.grant.keyGeneration) return undefined
  }
  return slot.grant
}

function stillGranted(state: StudioState, permit: Permit): boolean {
  const connector = state.connectors.find(row => row.id === permit.connectorId)
  if (permit.role === 'connection') {
    const mcp = connector && enabledMcp(state, connector)
    return mcp?.direct === true && mcp.connection === permit.grant.managedMcp
      && mcp.keyId === permit.grant.keyId && mcp.keyGeneration === permit.grant.keyGeneration
  }
  const slot = connector?.[permit.role]
  if (!connector || slot?.version !== permit.version) return false
  const grant = applicableGrant(state, connector, slot)
  return grant?.id === permit.grant.id && grant.keyGeneration === permit.grant.keyGeneration
}

function versionView(state: StudioState, record: ConnectorRecord, slot: Slot | undefined): ConnectorVersion | undefined {
  if (!slot) return undefined
  const { spec } = chooseVersion(record, slot.version)
  const { title, operation, service, resource, effect, transport, output } = spec
  const managed = transport.type === 'mcp' && record.mcpConnection?.connection === transport.connection ? record.mcpConnection : undefined
  const keyId = slot.grant?.keyId ?? managed?.keyId
  const key = keyId ? state.keys.find(item => item.id === keyId) : undefined
  return {
    id: slot.version, title, operation, service, resource, effect,
    ...(output.mode === 'content' ? { outputMode: output.mode } : {}),
    ...(transport.type === 'http' ? {
      target: transport.url, method: transport.method, needsKey: !!transport.credential,
      ...(transport.credential ? { credentialHeader: transport.credential.type === 'bearer' ? 'Authorization (Bearer)' : transport.credential.name } : {}),
      ...(transport.body === undefined ? {} : { inputs: structuredClone(transport.body) }),
    } : {
      target: managed ? `${managed.url} · ${transport.tool}` : `${transport.connection}/${transport.tool}`, method: 'MCP', needsKey: false,
      ...(transport.args === undefined ? {} : { inputs: structuredClone(transport.args) }),
    }),
    ...(key ? { keyId: key.id, credentialLabel: key.label } : {}),
    authorized: !!applicableGrant(state, record, slot), calendar: spec.calendar ?? false,
  }
}

function finish(run: StoredRun, status: ConnectorReceipt['status'], at: string, message?: string, rows?: ConnectorRow[]) {
  run.phase = 'finished'
  const { id, version, operation, service, resource, credentialLabel, outputMode } = run.receipt
  run.receipt = {
    id, version, operation, status, at,
    ...run.receipt.schedule && {schedule:run.receipt.schedule},
    ...run.receipt.failure && {failure:run.receipt.failure},
    ...(service ? { service } : {}), ...(resource ? { resource } : {}), ...(credentialLabel ? { credentialLabel } : {}),
    ...(outputMode ? { outputMode } : {}),
    ...(message ? { message } : {}),
    ...(rows ? { sample: rows.slice(0, 5), ...(outputMode ? {} : { count: rows.length }) } : {}),
  }
}

function invalidate(run: StoredRun, at: string, reason: string) {
  if (run.receipt.schedule && run.phase!=='finished') run.receipt.failure = {phase:run.phase,category:'interrupted'}
  if (run.phase === 'dispatched' && run.writeFingerprint) finish(run, 'uncertain', at, `${reason}${pendingWrite}`)
  else finish(run, 'cancelled', at, reason)
}

function writeAddress(spec: ConnectorSpec, grant: Grant, managed?: StoredMcpConnection) {
  const { transport, effect } = spec
  if (!connectorMayWrite(transport.type === 'mcp' ? 'MCP' : transport.method, effect)) return undefined
  if (transport.type === 'mcp') {
    if (managed?.connection === transport.connection && grant.mcpUpstreamFingerprint) {
      return workspaceFingerprint([transport.type, managed.url, grant.mcpUpstreamFingerprint, transport.args ?? {}])
    }
    return workspaceFingerprint([transport.type, transport.connection, transport.tool, transport.args ?? {}])
  }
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
  private readonly mountedMcp = new Map<string, Promise<boolean>>()

  constructor(brainDir: string, private readonly options: ConnectorStudioOptions = {}) {
    this.file = join(brainDir, 'ops', CONNECTOR_STUDIO_FOLDER, `${workspaceScope(brainDir)}.json`)
    this.state = existsSync(this.file) ? this.load() : { schema: 1, connectors: [], keys: [], requests: {}, runs: [] }
    const recovered = this.state.runs.filter(run => run.phase !== 'finished')
    for (const run of recovered) invalidate(run, this.time(), '运行在宿主重启前中断。')
    let reauthorization = false
    for (const connector of this.state.connectors) {
      if (connector.mcpConnection && dropManagedGrants(connector, connector.mcpConnection.connection)) {
        connector.revision++
        reauthorization = true
      }
    }
    if (recovered.length || reauthorization) persist(this.file, this.state)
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
    if (this.mountedMcp.size) {
      const retained = new Set(next.connectors.map(connector => enabledMcp(next, connector)?.connection))
      for (const connection of this.mountedMcp.keys()) if (!retained.has(connection)) this.unmountMcp(connection)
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
    return [...this.state.connectors].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(connector => {
      const view = this.view(connector.id)
      if (view.lastRun?.outputMode === 'content') delete view.lastRun.sample
      return view
    })
  }

  view(id: string): ConnectorView {
    this.open()
    const connector = chooseConnector(this.state, id)
    const candidate = versionView(this.state, connector, connector.candidate)
    const active = versionView(this.state, connector, connector.active)
    const runs = this.state.runs.filter(run => run.permit.connectorId === id)
    const lastRun = runs.at(-1)?.receipt
    const pendingWrites = runs.filter(run => run.receipt.status === 'uncertain' && !run.resolution).map(run => run.receipt)
    const mcp = connector.mcpConnection
    const current = enabledMcp(this.state, connector)
    const mcpStatus = current ? this.mcpAvailability(current) : mcp ? 'disconnected' : connector.mcpProposal ? 'proposed' : undefined
    const mcpName = mcp?.name ?? connector.mcpProposal?.name
    return {
      id, title: active?.title ?? candidate?.title ?? connector.title, authorizationRevision: connector.revision,
      ...(connector.context ? { context: connector.context } : {}), ...(candidate ? { candidate } : {}), ...(active ? { active } : {}),
      ...(lastRun ? { lastRun: structuredClone(lastRun) } : {}), ...(pendingWrites.length ? { pendingWrites: structuredClone(pendingWrites) } : {}),
      ...(mcpStatus && mcpName ? { mcpStatus, mcpName } : {}), ...(connector.skill ? { skillName: connector.skill.name } : {}),
      disabled: connector.disabled, updatedAt: connector.updatedAt,
    }
  }

  private mcpAvailability(mcp: StoredMcpConnection) {
    const managed = this.options.managedMcp
    if (!managed) return 'failed'
    return this.mountedMcp.has(mcp.connection) ? managed.status(mcp.connection).status : 'connecting'
  }

  private approvedCapability(connector: ConnectorRecord) {
    if (connector.disabled) return
    const linked = enabledMcp(this.state, connector)
    const mcp = linked?.direct
      ? { connection: linked.connection, status: this.mcpAvailability(linked) }
      : undefined
    const skill = connector.skill && { name: connector.skill.name, source: connector.skill.source }
    const name = (mcp && linked?.name) ?? skill?.name
    if (name) return { id: connector.id, name, ...(mcp && { mcp }), ...(skill && { skill }) }
  }

  approvedConnectors() {
    this.open()
    return this.state.connectors.flatMap(connector => {
      const approved = this.approvedCapability(connector)
      return approved ? [approved] : []
    })
  }

  approvedConnector(id: string) {
    this.open()
    return this.approvedCapability(chooseConnector(this.state, id))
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

  async appendOwnerMessage(id: string, requestId: string, input: string, fixedCall?: {tool:string;arguments:unknown}): Promise<ConnectorView> {
    this.open()
    const key = requestKey(requestId)
    const text = ownerText(input, '对话内容', CONNECTOR_TEXT_MAX)
    let constrained: Omit<RequestedMcpCall, 'connection'> | undefined
    if (fixedCall) {
      if (!/^[a-z0-9_-]{1,64}$/i.test(fixedCall.tool)) return workspaceError(400, '请选择这个链接器已发现的工具。')
      try { constrained = { tool: fixedCall.tool, arguments: connectorMcpArguments(fixedCall.arguments) } }
      catch { return workspaceError(400, '工具参数超出支持的 JSON 格式或大小。') }
    }
    const fingerprint = workspaceFingerprint(['message', id, text, ...(constrained ? [constrained] : [])])
    if (this.replay(key, fingerprint)) return this.view(id)
    const mask = await this.knownMask()
    const next = this.snapshot()
    const connector = chooseConnector(next, id)
    if (this.replay(key, fingerprint)) return this.view(id)
    this.verifyOrdinaryInput(text, mask)
    const mcp = constrained && enabledMcp(next, connector)
    if (constrained && (!mcp?.direct || !this.options.managedMcp?.identifyUpstreamTool(mcp.connection, constrained.tool))) {
      return workspaceError(409, '此对话的指定 MCP 工具当前不可用。')
    }
    if (constrained && this.containsKnownCredential(JSON.stringify(constrained), mask)) {
      return workspaceError(400, '请使用宿主密钥别名。')
    }
    const mcpCall = constrained && mcp ? { ...constrained, connection: mcp.connection } : undefined
    connector.prompts.push({ requestId: key, text, delivered: false, ...(mcpCall ? { mcpCall } : {}) })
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

  async proposeMcp(id: string, input: Record<string, unknown>): Promise<ConnectorMcpProposal> {
    this.open()
    if (!this.options.managedMcp) return workspaceError(503, mcpUnsupported)
    const revision = chooseConnector(this.state, id).revision
    const proposal = mcpTarget(input)
    if (proposal.authentication === 'bearer' && input.credentialLabel !== undefined) {
      proposal.credentialLabel = mcpLabel(input.credentialLabel, '密钥别名')
    }
    this.verifyMcpTarget(input.url, proposal, await this.knownMask())
    const next = this.snapshot()
    const connector = chooseConnector(next, id)
    if (connector.revision !== revision || connector.disabled) return workspaceError(409, permissionChanged)
    if (connector.mcpProposal && workspaceFingerprint(connector.mcpProposal) === workspaceFingerprint(proposal)) return proposal
    connector.mcpProposal = proposal
    connector.revision++
    connector.updatedAt = this.time()
    this.commit(next)
    return proposal
  }

  async registerMcp(id: string, requestId: string, revision: number, input: Record<string, unknown>): Promise<void> {
    this.open()
    const request = requestKey(requestId)
    const target = mcpTarget(input)
    const keyId = input.keyId
    if (target.authentication === 'bearer' ? typeof keyId !== 'string' || !keyId : keyId !== undefined) {
      return workspaceError(400, '请按认证方式选择已有密钥别名。')
    }
    const fingerprint = workspaceFingerprint(['register-mcp', id, revision, target, keyId])
    if (this.replay(request, fingerprint)) return
    if (!this.options.managedMcp) return workspaceError(503, mcpUnsupported)
    if (chooseConnector(this.state, id).revision !== revision) return workspaceError(409, permissionChanged)
    const key = typeof keyId === 'string' ? chooseKey(this.state, keyId) : undefined
    if (key && (key.state !== 'ready' || !await this.describeKey(key))) {
      return workspaceError(409, '此密钥当前不可用，请前往密钥区检查。')
    }
    this.verifyMcpTarget(input.url, target, await this.knownMask())
    const next = this.snapshot()
    const connector = chooseConnector(next, id)
    if (this.replay(request, fingerprint)) return
    if (connector.revision !== revision) return workspaceError(409, permissionChanged)
    if (key) {
      const current = chooseKey(next, key.id)
      if (current.state !== 'ready' || current.generation !== key.generation) return workspaceError(409, '密钥已变更，请重新核对此连接。')
    }
    revokeMcp(connector)
    const connection = mcpPrefix + randomUUID().replaceAll('-', '').slice(0, 20)
    const mcp = { ...target, connection, enabled: true, direct: true, ...(key ? { keyId: key.id, keyGeneration: key.generation } : {}) }
    connector.mcpConnection = mcp
    connector.disabled = false
    delete connector.mcpProposal
    connector.revision++
    connector.updatedAt = this.time()
    next.requests[request] = { fingerprint, id }
    this.commit(next)
    await this.mountMcp(id, mcp)
  }

  disconnectMcp(id: string, requestId: string, revision: number): void {
    const request = requestKey(requestId)
    const fingerprint = workspaceFingerprint(['disconnect-mcp', id, revision])
    const next = this.snapshot()
    if (this.replay(request, fingerprint)) return
    const connector = chooseConnector(next, id)
    if (connector.revision !== revision) return workspaceError(409, permissionChanged)
    if (!revokeMcp(connector)) return workspaceError(409, '此对话的 MCP 连接已断开。')
    connector.revision++
    connector.updatedAt = this.time()
    next.requests[request] = { fingerprint, id }
    this.commit(next)
  }

  async mcpSetup(id: string): Promise<ConnectorMcpSetup> {
    this.open()
    const managed = this.options.managedMcp
    const initial = this.currentMcp(id)
    const mounted = initial ? await this.mountMcp(id, initial) : false
    const observed = managed && initial && mounted ? await this.mcpStatus(managed, initial.connection) : undefined
    this.open()
    const connector = chooseConnector(this.state, id)
    const setup: ConnectorMcpSetup = { available: !!managed }
    if (connector.mcpProposal) setup.proposal = { ...connector.mcpProposal }
    const mcp = connector.mcpConnection
    if (!mcp) return setup
    const { name, url, authentication, connection, keyId } = mcp
    const label = keyId ? chooseKey(this.state, keyId).label : undefined
    const active = enabledMcp(this.state, connector)
    let details: ReturnType<ManagedConnectorMcp['status']> = { status: 'disconnected', tools: [] }
    if (active) {
      if (!managed) details = { status: 'failed', tools: [], problem: mcpUnsupported }
      else if (initial?.connection !== connection) details = { status: 'connecting', tools: [] }
      else details = observed ?? { status: 'failed', tools: [], problem: mcpMountProblem }
    }
    setup.connection = {
      name, url, authentication, connection, ...(keyId ? { keyId } : {}), ...(label ? { credentialLabel: label } : {}),
      ...(active?.direct ? { direct: true } : {}),
      ...details,
    }
    return setup
  }

  private async mcpStatus(managed: ManagedConnectorMcp, connection: string): Promise<ReturnType<ManagedConnectorMcp['status']>> {
    try {
      const mask = await this.knownMask()
      const { status, tools, problem } = managed.status(connection)
      return { status, tools: tools.filter(tool => !mask.known(tool) && !findConnectorSecrets(tool).length),
        ...(problem ? { problem: mask.text(problem) } : {}) }
    } catch (error) {
      if (!(error instanceof ConnectorExecutionError)) throw error
      return { status: managed.status(connection).status, tools: [], problem: mcpMetadataUnavailable }
    }
  }

  async mcpCatalog(id: string, query?: string) {
    const mcp = this.currentMcp(id)
    if (!mcp || !await this.mountMcp(id, mcp) || !this.currentMcp(id, mcp.connection)) return
    const tools = this.options.managedMcp?.catalog(mcp.connection, query)
    if (tools) return { ...tools, name: mcp.name, ...(mcp.direct ? { direct: true } : {}) }
  }

  async awaitMcpReady(id: string, connection: string, signal: AbortSignal) {
    const mcp = this.currentMcp(id, connection)
    const managed = this.options.managedMcp
    if (!mcp?.direct || !managed) throw new ConnectorAuthorizationError('定时读取工具已停用，请核对链接器授权。')
    const mounted = this.mountMcp(id,mcp)
    if (!await connectorAbortable(mounted,signal)) {
      if (this.mountedMcp.get(connection)===mounted) this.unmountMcp(connection)
      return workspaceError(409, '定时读取工具的连接已停用或尚未就绪，请核对链接器。')
    }
    try {
      await managed.awaitConnected?.(connection, signal)
    } catch (error) {
      // The native manager has exhausted its own reconnect attempts. Discover afresh on the next scheduled retry.
      if (!signal.aborted && !(error instanceof ConnectorAuthorizationError) && managed.status(connection).status==='failed'
        && this.currentMcp(id,connection) && !this.state.runs.some(run=>run.permit.connectorId===id && run.phase!=='finished')) {
        this.unmountMcp(connection)
      }
      throw error
    }
    signal.throwIfAborted()
    if (!this.currentMcp(id, connection)?.direct) return workspaceError(409, mcpUnavailable)
  }

  scheduledTool(id: string, tool: string) {
    this.open()
    const connector = chooseConnector(this.state, id)
    const mcp = enabledMcp(this.state, connector)
    const definition = mcp?.direct && this.options.managedMcp?.scheduledDefinition?.(mcp.connection, tool)
    if (!mcp || !definition || definition.readOnly === false) {
      return workspaceError(409, '定时读取需要当前已连接服务的读取工具。请核对服务、工具及使用范围。')
    }
    const toolFingerprint = workspaceFingerprint([mcp.connection, mcp.keyGeneration, definition.signature, connector.skill?.revision])
    return {connection:mcp.connection, toolFingerprint, declaredReadOnly:definition.readOnly === true, service:mcp.name, inputSchema:definition.inputSchema,
      ...(definition.description && {description:definition.description}), ...(connector.skill && {hasSkill:true})}
  }

  restoreMcp(): void {
    for (const connector of this.state.connectors) {
      const mcp = enabledMcp(this.state, connector)
      if (mcp) void this.mountMcp(connector.id, mcp)
    }
  }

  skill(id: string): ConnectorSkillPin | undefined {
    this.open()
    const connector = chooseConnector(this.state, id)
    if (!connector.disabled && connector.skill) return { ...connector.skill }
  }

  skillRequest(id: string, requestId: string, revision: number, choice?: ConnectorSkillChoice) {
    this.open()
    const fingerprint = workspaceFingerprint(['connector-skill', id, revision, choice])
    return this.replay(requestKey(requestId), fingerprint)
  }

  setSkill(id: string, requestId: string, revision: number, choice?: ConnectorSkillChoice, skill?: ConnectorSkillPin): void {
    const key = requestKey(requestId)
    const fingerprint = workspaceFingerprint(['connector-skill', id, revision, choice])
    const next = this.snapshot()
    if (this.replay(key, fingerprint)) return
    const connector = chooseConnector(next, id)
    if (connector.revision !== revision) return workspaceError(409, permissionChanged)
    if (skill) {
      connector.skill = { ...skill }
      connector.disabled = false
    } else delete connector.skill
    connector.revision++
    connector.updatedAt = this.time()
    next.requests[key] = { fingerprint, id }
    this.commit(next)
  }

  isMcpAddress(id: string, url: string): boolean {
    this.open()
    const connector = chooseConnector(this.state, id)
    return connector.mcpProposal?.url === url || connector.mcpConnection?.url === url
  }

  private verifyMcpTarget(rawUrl: unknown, target: ConnectorMcpProposal, mask: ConnectorMask) {
    const url = new URL(target.url)
    this.verifyOrdinaryInput([rawUrl, target, decodeURIComponent(url.pathname), [...url.searchParams]], mask)
  }

  private currentMcp(id: string, connection?: string): StoredMcpConnection | undefined {
    if (this.closed) return
    const connector = this.state.connectors.find(record => record.id === id)
    const active = connector && enabledMcp(this.state, connector)
    if (active && (connection === undefined || active.connection === connection)) return active
  }

  private mountMcp(id: string, mcp: StoredMcpConnection): Promise<boolean> {
    const managed = this.options.managedMcp
    const existing = this.mountedMcp.get(mcp.connection)
    if (existing) return existing
    if (!managed) return Promise.resolve(false)
    const { connection, url } = mcp
    const mounted = Promise.resolve().then(async () => {
      if (!this.currentMcp(id, connection)) return false
      const credential = mcp.authentication === 'bearer' ? async () => {
        const active = this.currentMcp(id, connection)
        const key = active && this.state.keys.find(item => item.id === active.keyId)
        if (!key) return
        const stored = await this.readKeyRecord(key)
        if (this.currentMcp(id, connection)) return keyValue(key, stored)
      } : undefined
      await managed.ensure({ connection, url, ...(credential ? { credential } : {}) })
      return !!this.currentMcp(id, connection)
    }).catch(() => false)
    this.mountedMcp.set(connection, mounted)
    return mounted
  }

  private unmountMcp(connection: string): void {
    this.mountedMcp.delete(connection)
    try {
      void Promise.resolve(this.options.managedMcp?.disconnect(connection)).catch(() => undefined)
    } catch { /* Registration permissions have already been revoked. */ }
  }

  private bridge(id: string, connection: string) {
    if (!managedMcpName(connection)) return this.options.transport?.mcp
    if (this.currentMcp(id, connection)) return this.options.managedMcp
  }

  async stage(id: string, input: unknown): Promise<ConnectorView> {
    this.open()
    const revision = chooseConnector(this.state, id).revision
    const spec = parseConnectorSpec(input)
    if (spec.transport.type === 'http') assertConnectorPublicHost(new URL(spec.transport.url))
    if (spec.transport.type === 'mcp') {
      const { connection, tool } = spec.transport
      if (managedMcpName(connection)) {
      const catalog = await this.mcpCatalog(id, tool.toLowerCase())
        const selected = catalog?.connection === connection && catalog.tools.find(entry => entry.name === tool)
        if (!selected) return workspaceError(409, mcpUnavailable)
        if (spec.output.mode !== 'status' && (spec.output.mode !== 'content' || selected.results !== 'content')) {
          return workspaceError(400, '请为此 MCP 连接选择状态回执，或为支持正文的读取工具选择结果正文。')
        }
      } else if (spec.output.mode === 'content') return workspaceError(400, '结果正文需要在本对话中确认的远程 MCP 连接。')
    }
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
      const { connection, tool } = spec.transport
      if (managedMcpName(connection)) {
        const mcp = this.currentMcp(id, connection)
        if (!mcp || !await this.mountMcp(id, mcp)) return workspaceError(409, mcpUnavailable)
        const bound = this.options.managedMcp?.identifyUpstreamTool(connection, tool)
        if (!bound) return workspaceError(409, mcpUnavailable)
        grant.managedMcp = connection
        grant.mcpIdentity = bound.identity
        grant.mcpUpstreamFingerprint = bound.upstreamFingerprint
        if (mcp.keyId) {
          grant.keyId = mcp.keyId
          grant.keyGeneration = mcp.keyGeneration
        }
      } else {
        try { grant.mcpIdentity = await this.options.transport?.mcp?.identify(connection, tool) }
        catch { /* The underlying connection diagnostics can contain credentials. */ }
        if (!grant.mcpIdentity) return workspaceError(409, '该 MCP 工具当前不可用，请先核对已有连接及上游授权。')
      }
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
    const revokedMcp = (keyId === undefined || connector.mcpConnection?.keyId === keyId) && revokeMcp(connector)
    if (keyId !== undefined && !slots.length && !revokedMcp) return workspaceError(409, '该密钥已不再绑定此链接器。')
    for (const slot of slots) delete slot?.grant
    connector.disabled ||= disable
    connector.revision++
    connector.updatedAt = this.time()
    next.requests[req] = { fingerprint, id }
    this.commit(next)
    return this.view(id)
  }

  private permit(id: string, version: string, role: 'candidate' | 'active'): { permit: Permit; spec: ConnectorSpec } {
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
    const { receipt } = await this.runOperation(req, fingerprint, permit, spec,
      (runId, dispatch) => this.runOnPermit(spec, permit, runId, dispatch),
      {trial, sample: spec.output.mode === 'status' ? undefined : rows => rows})
    return receipt
  }

  async callMcp(id: string, requestId: string, tool: string, input: unknown, caller: AbortSignal, exact?: RequestedMcpCall, scheduledFingerprint?: string, job?: {id:string; slot:string}) {
    this.open()
    const mcp = this.currentMcp(id)
    const bridge = this.options.managedMcp
    if (!mcp?.direct || !bridge) return workspaceError(409, '请先在对话中确认此 MCP 服务的使用范围。')
    if (!/^[a-z0-9_-]{1,64}$/i.test(tool)) return workspaceError(400, '请选择这个链接器已发现的工具。')
    let args: ReturnType<typeof connectorMcpArguments>
    try { args = connectorMcpArguments(input) }
    catch { return workspaceError(400, '工具参数超出支持的 JSON 格式或大小。') }
    if (exact && (exact.connection !== mcp.connection || exact.tool !== tool
      || workspaceFingerprint(exact.arguments) !== workspaceFingerprint(args))) {
      return workspaceError(403, '这个请求只允许指定的 MCP 工具和参数。')
    }
    const checkScheduled = () => {
      if (scheduledFingerprint === undefined) return
      const selected = this.scheduledTool(id, tool)
      if (selected.toolFingerprint !== scheduledFingerprint) {
        workspaceError(409, '定时安排绑定的工具定义或授权已变更，请重新设置。')
      }
      return selected
    }
    const scheduled = checkScheduled()
    const req = requestKey(requestId)
    const fingerprint = workspaceFingerprint(['connected-mcp', id, mcp.connection, tool, args])
    const existing = this.replay(req, fingerprint)
    if (existing) return { receipt: structuredClone(chooseRun(this.state, existing.id).receipt) }
    caller.throwIfAborted()
    if (!await connectorAbortable(this.mountMcp(id, mcp), caller)) return workspaceError(409, mcpUnavailable)
    const bound = bridge.identifyUpstreamTool(mcp.connection, tool)
    if (!bound || !bridge.canReturnContent?.(mcp.connection, tool)) return workspaceError(409, mcpUnavailable)
    const mask = await connectorAbortable(this.knownMask(), caller)
    const inputText = JSON.stringify([tool, args])
    if (this.containsKnownCredential(inputText, mask)) return workspaceError(400, '请通过链接器的密钥别名使用宿主凭据。')
    const spec: ConnectorSpec = {
      title: mcp.name, operation: tool, service: mcp.name, resource: '已授权链接器', effect: scheduledFingerprint === undefined ? 'write' : 'read',
      transport: { type: 'mcp', connection: mcp.connection, tool, args }, output: { mode: 'status' },
    }
    const permit: Permit = {
      connectorId: id, role: 'connection', version: mcp.connection,
      grant: { id: mcp.connection, managedMcp: mcp.connection, mcpIdentity: bound.identity, mcpUpstreamFingerprint: bound.upstreamFingerprint,
        ...(mcp.keyId ? { keyId: mcp.keyId, keyGeneration: mcp.keyGeneration } : {}) },
    }
    caller.throwIfAborted()
    const repeated = this.replay(req, fingerprint)
    if (repeated) return { receipt: structuredClone(chooseRun(this.state, repeated.id).receipt) }
    this.checkPermit(permit)
    return this.runOperation(req, fingerprint, permit, spec, (_runId, dispatch) => this.withPermit(permit, caller, async signal => {
      const reply = await connectorAbortable(bridge.invoke({ connection: mcp.connection, tool, args, identity: bound.identity, includeContent: true, signal,
        beforeDispatch: () => {
          this.checkPermit(permit)
          checkScheduled()
          signal.throwIfAborted()
          if (this.containsKnownCredential(inputText, mask)) throw new ConnectorExecutionError('请通过链接器的密钥别名使用宿主凭据。')
          dispatch()
        },
      }), signal)
      if (reply.sensitive === undefined || await bridge.identify(mcp.connection, tool) !== bound.identity) {
        throw new ConnectorExecutionError('MCP 连接在执行时已变化。')
      }
      checkScheduled()
      return readConnectorMcpContent(reply.data, await this.knownMask(reply.sensitive))
    }), {declaredReadOnly: scheduled?.declaredReadOnly, schedule: job && scheduled && {
      ...job, fingerprint:scheduled.toolFingerprint, effect:scheduled.declaredReadOnly ? 'verified-read' : 'unknown'}})
  }

  private async runOperation<T>(req: string, fingerprint: string, permit: Permit, spec: ConnectorSpec,
    execute: (runId: string, dispatch: () => void) => Promise<T>,
    {trial = false, sample, schedule, declaredReadOnly = false}: {schedule?:ConnectorReceipt['schedule']; trial?: boolean; sample?: (value: T) => ConnectorRow[]; declaredReadOnly?: boolean} = {}) {
    const { connectorId: id, version } = permit
    const writeFingerprint = declaredReadOnly ? undefined : writeAddress(spec, permit.grant, this.currentMcp(id))
    const blocker = writeFingerprint && this.state.runs.find(run => run.writeFingerprint
      && (run.permit.connectorId === id || run.writeFingerprint === writeFingerprint)
      && (run.phase !== 'finished' || run.receipt.status === 'uncertain' && !run.resolution))
    if (blocker) {
      const prior = blocker.receipt
      if (schedule && prior.status === 'uncertain') {
        throw new ConnectorBlocked(prior.id, prior.at, prior.operation, prior.schedule?.id === schedule.id && prior.schedule.fingerprint===schedule.fingerprint ? prior.schedule.slot : undefined)
      }
      return workspaceError(409, '相同的写入正在进行或结果待核对。请先核对原运行回执。')
    }
    const runId = `run-${randomUUID()}`
    const next = this.snapshot()
    const credentialLabel = permit.grant.keyId ? chooseKey(next, permit.grant.keyId).label : undefined
    next.runs.push({ permit, phase: 'prepared', writeFingerprint, receipt: {
      ...schedule && {schedule}, id: runId, version, operation: spec.operation, service: spec.service, resource: spec.resource,
      ...(spec.output.mode === 'content' ? { outputMode: spec.output.mode } : {}),
      ...(credentialLabel ? { credentialLabel } : {}), status: 'running', at: this.time(),
    } })
    next.requests[req] = { fingerprint, id: runId }
    chooseConnector(next, id).updatedAt = this.time()
    this.commit(next)
    let value: T | undefined
    try {
      value = await execute(runId, () => {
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
        finish(run, 'succeeded', this.time(), undefined, sample?.(value))
        this.commit(finished)
      }
    } catch (error) {
      if (!this.closed && chooseRun(this.state, runId).phase !== 'finished') {
        const failed = this.snapshot()
        const run = chooseRun(failed, runId)
        const category = connectorFailure(error)
        if (schedule && run.phase !== 'finished') run.receipt.failure = {phase:run.phase,category}
        const reason = category === 'authorization' ? '请核对服务凭据和权限。' : category === 'timeout' ? '服务请求超时。' : error instanceof ConnectorExecutionError ? error.message : '未能取得服务的结果，请检查连接及操作范围。'
        if (run.phase === 'dispatched' && run.writeFingerprint) finish(run, 'uncertain', this.time(), `${reason}${pendingWrite}`)
        else finish(run, 'failed', this.time(), reason)
        this.commit(failed)
      }
    }
    const receipt = structuredClone(chooseRun(this.state, runId).receipt)
    return { receipt, ...(receipt.status === 'succeeded' && value !== undefined ? { result: value } : {}) }
  }

  legacyBlock(id:string, connection:string, tool:string, failedAt:string) {
    const matches = this.state.runs.filter(run => run.permit.connectorId === id && run.permit.version === connection
      && !run.receipt.schedule && run.receipt.operation === tool && (run.receipt.status === 'uncertain' || run.uncertainAt)
      && Date.parse(run.uncertainAt ?? run.receipt.at) <= Date.parse(failedAt))
    const run = matches.length === 1 && matches[0]
    if (run) return new ConnectorBlocked(run.receipt.id,run.uncertainAt ?? run.receipt.at,tool)
  }

  reconciliation(runId: string) {
    return this.state.runs.find(run => run.receipt.id === runId)?.resolution
  }

  reconcileWrite(id: string, requestId: string, runId: string, outcome: 'applied' | 'not-applied'): ConnectorReceipt {
    if (outcome !== 'applied' && outcome !== 'not-applied') return workspaceError(400, '请确认服务端是否实际处理了写入。')
    const key = requestKey(requestId), fingerprint = workspaceFingerprint(['reconcile', id, runId, outcome])
    const next = this.snapshot(), run = chooseRun(next, runId)
    if (run.permit.connectorId !== id) return workspaceError(404, '找不到该运行回执。')
    if (this.replay(key, fingerprint)) return structuredClone(run.receipt)
    if (run.receipt.status !== 'uncertain' || run.resolution) return workspaceError(409, '该运行回执已确认或不需要核对。')
    run.uncertainAt = run.receipt.at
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
    return this.withPermit(permit, caller, async signal => {
      let untrack: (() => void) | undefined
      try {
        let secret: string | undefined
        if (permit.grant.keyId && spec.transport.type === 'http') {
          const key = chooseKey(this.state, permit.grant.keyId)
          secret = keyValue(key, await connectorAbortable(this.readKeyRecord(key), signal))
          if (!secret) throw new ConnectorExecutionError('此密钥当前不可用，请前往密钥区检查。')
          untrack = this.trackSecret(secret)
        }
        this.checkPermit(permit)
        const mask = await connectorAbortable(this.knownMask(), signal)
        this.verifyOrdinaryInput(spec, mask)
        const transport = spec.transport.type === 'mcp' ? { mcp: this.bridge(permit.connectorId, spec.transport.connection) } : this.options.transport
        return await connectorAbortable(executeConnector(spec, {
          signal, runId, secret, mcpIdentity: permit.grant.mcpIdentity, transport,
          mask: additional => this.knownMask(additional),
          beforeDispatch: () => {
            signal.throwIfAborted()
            this.checkPermit(permit)
            this.verifyOrdinaryInput(spec, mask)
            dispatch()
            this.checkPermit(permit)
          },
        }), signal)
      } finally { untrack?.() }
    })
  }

  private async withPermit<T>(permit: Permit, caller: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    const deadline = AbortSignal.timeout(CONNECTOR_TIMEOUT_MS)
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal, deadline, ...(caller ? [caller] : [])])
    this.current.set(controller, permit)
    try {
      this.checkPermit(permit)
      signal.throwIfAborted()
      const result = await connectorAbortable(work(signal), signal)
      this.checkPermit(permit)
      signal.throwIfAborted()
      return result
    } catch (error) {
      if (deadline.aborted || connectorFailure(error)==='timeout') throw new DOMException('等待服务回应超时。','TimeoutError')
      if (this.lifetime.signal.aborted || controller.signal.aborted || caller?.aborted) throw new ConnectorExecutionError(permissionChanged)
      if (connectorFailure(error)==='authorization') throw new ConnectorAuthorizationError('请核对服务凭据和权限。')
      if (error instanceof ConnectorExecutionError) throw error
      if (error instanceof ConnectorPublicHttpError) throw new ConnectorExecutionError(error.message)
      throw new ConnectorExecutionError('未能取得服务结果，请核对连接、密钥和操作范围。')
    } finally {
      this.current.delete(controller)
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
      bindings: this.state.connectors.filter(row => enabledMcp(this.state, row)?.keyId === id || [row.candidate, row.active].some(slot => slot?.grant?.keyId === id))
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
    const publicData = this.state.connectors.flatMap(connector => [
      connector.title,
      ...connector.prompts.flatMap(prompt => prompt.mcpCall ? [prompt.text, JSON.stringify(prompt.mcpCall)] : [prompt.text]),
      ...connector.versions.map(version => JSON.stringify(version.spec)),
      ...(connector.skill ? [JSON.stringify(connector.skill)] : []),
      ...[connector.mcpProposal, connector.mcpConnection].flatMap(mcp => mcp
        ? [JSON.stringify(mcp), decodeURIComponent(new URL(mcp.url).pathname), ...new URL(mcp.url).searchParams.values()] : []),
    ])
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
      const grant = [connector.active, connector.candidate].some(slot => slot?.grant?.keyId === id)
      const registration = connector.mcpConnection?.keyId === id && revokeMcp(connector)
      if (grant || registration) connector.revision++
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
        this.verifyCredentialValue(value)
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
          const registration = connector.mcpConnection?.keyId === id && revokeMcp(connector)
          if (slots.length || registration) connector.revision++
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
    verifyPlaintext(value, { text: mask.text, known: text => this.containsKnownCredential(text, mask) })
  }

  private containsKnownCredential(text: string, mask: ConnectorMask): boolean {
    // A key form can resume an unfinished write after the credential snapshot was taken.
    return mask.known(text) || connectorMask(this.trackedSensitiveValues()).known(text)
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
        text(text, mode) { check(); return mask.text(text, mode) },
      }
    }
  }

  async knownSecretIn(text: string): Promise<boolean> { return (await this.knownMask()).known(text) }

  async safeText(text: string, mode?: 'known-only'): Promise<string>
  async safeText(text: readonly string[], mode?: 'known-only'): Promise<string[]>
  async safeText(text: string | readonly string[], mode?: 'known-only'): Promise<string | string[]> {
    const mask = await this.knownMask()
    return typeof text === 'string' ? mask.text(text, mode) : text.map(value => mask.text(value, mode))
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
      if (connectorFailure(error)==='authorization') throw new ConnectorAuthorizationError('请核对服务凭据和权限。')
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
    for (const connection of this.mountedMcp.keys()) this.unmountMcp(connection)
    this.inFlightSecrets.clear()
    for (const timeout of this.replacedSecrets.values()) clearTimeout(timeout)
    this.replacedSecrets.clear()
    if (this.state.runs.some(run => run.phase !== 'finished')) {
      const next = structuredClone(this.state)
      try { this.commit(next) } catch { /* The next runtime will recover the durable unfinished intents. */ }
    }
  }
}
