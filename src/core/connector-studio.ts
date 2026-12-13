export type ConnectorContext = 'calendar'
export type ConnectorCalendar = 'busy' | 'details'
export type ConnectorEffect = 'read' | 'write'
export type ConnectorScalar = string | number | boolean | null
export type ConnectorJson = ConnectorScalar | ConnectorJson[] | { [key: string]: ConnectorJson }
export type ConnectorRow = Record<string, ConnectorScalar>

export interface ConnectorVersion {
  id: string
  title: string
  operation: string
  service: string
  target: string
  resource: string
  method: string
  effect: ConnectorEffect
  outputMode?: 'content'
  inputs?: ConnectorJson
  needsKey: boolean
  keyId?: string
  credentialLabel?: string
  credentialHeader?: string
  authorized: boolean
  calendar: ConnectorCalendar | false
}

export interface ConnectorView {
  id: string
  title: string
  context?: ConnectorContext
  authorizationRevision?: number
  candidate?: ConnectorVersion
  active?: ConnectorVersion
  lastRun?: ConnectorReceipt
  pendingWrites?: ConnectorReceipt[]
  disabled: boolean
  updatedAt: string
  mcpStatus?: ConnectorMcpStatus | 'proposed'
  mcpName?: string
  skillName?: string
}

export interface ConnectorMessage {
  id: string
  role: 'owner' | 'dsh'
  text: string
  options?: string[]
}

export interface ConnectorKey {
  id: string
  label: string
  configured: boolean
  bindings: { id: string; title: string }[]
}

export type ConnectorMcpAuthentication = 'none' | 'bearer'
export type ConnectorMcpStatus = 'connecting' | 'connected' | 'failed' | 'disconnected'

export interface ConnectorMcpProposal {
  name: string
  url: string
  authentication: ConnectorMcpAuthentication
  credentialLabel?: string
}

export interface ConnectorMcpConnection extends ConnectorMcpProposal {
  connection: string
  keyId?: string
  status: ConnectorMcpStatus
  direct?: boolean
  tools: string[]
  problem?: string
}

export interface ConnectorMcpSetup {
  available: boolean
  proposal?: ConnectorMcpProposal
  connection?: ConnectorMcpConnection
}

export interface ConnectorReceipt {
  schedule?: {id:string; slot:string; fingerprint:string; effect:'verified-read'|'unknown'}
  failure?: {phase:'prepared'|'dispatched'; category:'authorization'|'timeout'|'service'|'interrupted'}
  id: string
  version: string
  operation: string
  service?: string
  resource?: string
  credentialLabel?: string
  status: 'running' | 'succeeded' | 'failed' | 'uncertain' | 'cancelled'
  at: string
  outputMode?: 'content'
  count?: number
  sample?: ConnectorRow[]
  message?: string
}

export type ConnectorHttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
export type ConnectorHttpCredential = { type: 'bearer' } | { type: 'header'; name: string }
export interface ConnectorHttpOperation {
  type: 'http'
  url: string
  method: ConnectorHttpMethod
  body?: ConnectorJson
  credential?: ConnectorHttpCredential
  idempotencyHeader?: string
}
export interface ConnectorMcpOperation {
  type: 'mcp'
  connection: string
  tool: string
  args?: { [key: string]: ConnectorJson }
}
export type ConnectorOutput = { mode: 'status' } | { mode: 'content' } | {
  mode: 'rows' | 'record'
  root?: string
  fields: Record<string, string>
}

export interface ConnectorSpec {
  title: string
  operation: string
  service: string
  resource: string
  effect: ConnectorEffect
  transport: ConnectorHttpOperation | ConnectorMcpOperation
  output: ConnectorOutput
  calendar?: ConnectorCalendar
}

/** DSH rc.5 supplies no trusted read-only metadata for MCP operations. */
export function connectorMayWrite(method: ConnectorVersion['method'], effect: ConnectorEffect): boolean {
  return method !== 'GET' || effect === 'write'
}

export const CONNECTOR_TEXT_MAX = 24_000
export const CONNECTOR_SECRET_MAX = 8_192
export const CONNECTOR_KEY_LABEL_MAX = 100

const secretName = '(?:(?:[a-z0-9]+[-_]){0,3}(?:(?:access|refresh|session|id|auth)[-_ ]?)?(?:token|api[-_ ]?key|client[-_ ]?secret|private[-_ ]?key|secret|password|passwd)|authorization|访问令牌|访问密钥|令牌|密钥|密码)'
const valuePattern = '(?:(?:Bearer|Basic)[ \\t]+)?(?:"(?<double>(?:\\\\.|[^"\\\\\\r\\n])+)"|\'(?<single>(?:\\\\.|[^\'\\\\\\r\\n])+)\'|(?<bare>[^\\s"\'`,;&|<>，。；）]+))'
const assignments = new RegExp(`(?<![\\w.-])(?:"${secretName}"|'${secretName}'|${secretName})[ \\t]*[=:：][ \\t]*${valuePattern}`, 'dgiu')
const flags = new RegExp(`--?${secretName}(?:=|[ \\t]+)${valuePattern}`, 'dgiu')
const bearer = /\bBearer[ \t]+(?<bare>[A-Za-z0-9._~+/=-]{6,})/dgi
const providerToken = /(?<![\w-])(?<bare>(?:(?:gh[pousr]_|github_pat_|xox[baprs]-|sk[-_](?:proj-|live_|test_)?)[A-Za-z0-9_-]{12,}|dp_[A-Fa-f0-9]{32}))(?![\w-])/dg
const urlPassword = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"`]+:(?<bare>[^\s@/'"`]+)@/dgi
const placeholder = /^(?:<[^>]*>|\[[^\]]*\]|\{\{.*\}\}|\$\{.*\}|\$[a-z_][a-z0-9_]*|‹[^›]*›|(?:your|example|dummy|placeholder|replace[-_]me|insert|changeme)(?:[-_][a-z0-9_-]+)?|bearer|redacted|null|undefined|\*+|…|\.{3}|x{3,})$/i

export interface ConnectorSecretMatch { start: number; end: number; value: string }

/** Locate credential-shaped values so the caller can remove them from ordinary text before sending. */
export function findConnectorSecrets(text: string): ConnectorSecretMatch[] {
  const matches: ConnectorSecretMatch[] = []
  for (const pattern of [assignments, flags, bearer, providerToken, urlPassword]) {
    for (const match of text.matchAll(pattern)) {
      const indices = match.indices?.groups
      const range = indices?.double ?? indices?.single ?? indices?.bare
      if (!range) continue
      const [from, end] = range
      const prefix = /^(?:Bearer|Basic)[ \t]+/i.exec(text.slice(from, end))
      const start = from + (prefix?.[0].length ?? 0)
      const value = text.slice(start, end)
      if (placeholder.test(value) || !value.trim()) continue
      if (pattern === assignments && indices?.bare && /^\p{Script=Han}+$/u.test(value)
        && /^(?:密钥|密码|令牌)[ \t]*[：:]/.test(match[0])) continue
      matches.push({ start, end, value })
    }
  }
  const merged: ConnectorSecretMatch[] = []
  for (const item of matches.sort((left, right) => left.start - right.start || right.end - left.end)) {
    const previous = merged.at(-1)
    if (!previous || item.start >= previous.end) merged.push(item)
    else if (item.end > previous.end) {
      previous.end = item.end
      previous.value = text.slice(previous.start, previous.end)
    }
  }
  return merged
}

const secretField = new RegExp(`^${secretName}$`, 'i')
export const connectorSecretField = (value: string) => secretField.test(value)
const urlCredentialField = (key: string) => connectorSecretField(key)
  || /^(?:key|sig|signature|awsaccesskeyid|x-amz-(?:credential|signature|security-token)|x-goog-(?:credential|signature))$/i.test(key)

function object(value: unknown, label: string, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`${label}须为 JSON 对象。`)
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw Error(`${label}须为 JSON 对象。`)
  const names = Object.keys(value)
  if (Reflect.ownKeys(value).length !== names.length || names.some(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return !descriptor || !('value' in descriptor) || (keys && !keys.includes(key))
  })) throw Error(`${label}含有不支持的字段。`)
  return value as Record<string, unknown>
}

function label(value: unknown, field: string, max = 160): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw Error(`${field}须为有效的单行文字，最多 ${max} 字。`)
  }
  const text = value.trim()
  if (findConnectorSecrets(text).length) throw Error('凭据请使用密钥区。')
  return text
}

function choice<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  const item = allowed.find(candidate => candidate === value)
  if (!item) throw Error(`${field}不受支持。`)
  return item
}

function literalKey(value: unknown, labelText: string): string {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,79}$/u.test(value)
    || ['__proto__', 'constructor', 'prototype'].includes(value) || connectorSecretField(value)) {
    throw Error(`${labelText}须为一个普通字段名。`)
  }
  return value
}

function scalar(value: unknown): value is ConnectorScalar {
  return value === null || typeof value === 'boolean' || typeof value === 'string'
    || typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
}

function fixedJson(value: unknown, business = false): ConnectorJson {
  let nodes = 0
  function visit(item: unknown, depth: number): ConnectorJson {
    if (depth > 8 || ++nodes > 256) throw Error('固定输入的层级或字段数过多。')
    if (scalar(item)) {
      if (typeof item === 'string' && (item.length > 4_096 || !business && findConnectorSecrets(item).length)) {
        throw Error('固定输入过长或包含凭据，请使用密钥区。')
      }
      return item
    }
    if (Array.isArray(item)) {
      if (Reflect.ownKeys(item).length !== item.length + 1 || item.length > 100) throw Error('固定输入须为普通 JSON 数组。')
      return Array.from(item, (_child, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(item, index)
        if (!descriptor || !('value' in descriptor)) throw Error('固定输入须为普通 JSON 数组。')
        return visit(descriptor.value, depth + 1)
      })
    }
    return Object.fromEntries(Object.entries(object(item, '固定输入')).map(([key, child]) => {
      if (business) {
        if (!key || key.length > 160 || /[\u0000-\u001f\u007f]/.test(key)
          || ['__proto__', 'constructor', 'prototype'].includes(key)) throw Error('工具参数字段无效。')
      } else literalKey(key, '固定输入字段')
      return [key, visit(child, depth + 1)]
    }))
  }
  const result = visit(value, 0)
  if (JSON.stringify(result).length > 24_000) throw Error('固定输入过长。')
  return result
}

export function connectorMcpArguments(value: unknown): Record<string, ConnectorJson> {
  return fixedJson(object(value, 'MCP 工具参数'), true) as Record<string, ConnectorJson>
}

/** Parse the exact approved endpoint. The host separately validates and pins its network address. */
export function connectorHttpsUrl(value: unknown): URL {
  if (typeof value !== 'string' || value.length > 2_048 || !/^https:\/\/[^/@?#]+/i.test(value)
    || /[\u0000-\u0020\u007f\\#]/.test(value)) throw Error('请使用完整、不含身份信息的 HTTPS 地址。')
  const authority = value.slice(8).split(/[/?]/, 1)[0]
  let url: URL
  try { url = new URL(value) } catch { throw Error('HTTPS 地址无效。') }
  if (url.protocol !== 'https:' || !url.hostname || authority?.includes('@') || url.username || url.password) {
    throw Error('请使用完整、不含身份信息的 HTTPS 地址。')
  }
  for (const [key, item] of url.searchParams) {
    if (urlCredentialField(key) || findConnectorSecrets(item).length) {
      throw Error('请求地址的查询参数不能携带凭据，请使用密钥区。')
    }
  }
  let path: string
  try { path = decodeURIComponent(url.pathname) } catch { throw Error('HTTPS 地址的路径编码无效。') }
  if (findConnectorSecrets(path).length) throw Error('请求地址不能携带凭据，请使用密钥区。')
  return url
}

const managedHeaders = new Set(['accept', 'accept-encoding', 'content-type', 'user-agent', 'host', 'connection',
  'content-length', 'expect', 'origin', 'referer', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'via', 'cookie', 'set-cookie'])
function headerName(value: unknown, purpose: string): string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/i.test(value)) throw Error(`${purpose}须为 HTTP 请求头名。`)
  const name = value.toLowerCase()
  if (managedHeaders.has(name) || /^(?:proxy-|sec-|forwarded$|x-forwarded-)/.test(name)) throw Error(`${purpose}不能使用宿主保留的请求头。`)
  return name
}

function httpOperation(input: Record<string, unknown>, effect: ConnectorEffect): ConnectorHttpOperation {
  object(input, 'HTTP 操作', ['type', 'url', 'method', 'query', 'body', 'credential', 'idempotencyHeader'])
  const url = connectorHttpsUrl(input.url)
  const method = choice(input.method, ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] as const, 'HTTP 方法')
  if ((effect === 'write' && method === 'GET') || (effect === 'read' && !['GET', 'POST'].includes(method))) {
    throw Error('请求方法与声明的读取或写入范围不符。')
  }
  if (input.query !== undefined) {
    const query = object(input.query, '固定查询参数')
    if (Object.keys(query).length > 40) throw Error('固定查询参数过多。')
    for (const [key, value] of Object.entries(query)) {
      literalKey(key, '查询参数')
      if (url.searchParams.has(key) || urlCredentialField(key) || !scalar(value) || value === null
        || (typeof value === 'string' && (value.length > 500 || findConnectorSecrets(value).length))) {
        throw Error('固定查询参数重复、无效或包含凭据。')
      }
      url.searchParams.append(key, String(value))
    }
    connectorHttpsUrl(url.href)
  }
  const operation: ConnectorHttpOperation = { type: 'http', url: url.href, method }
  if (input.body !== undefined) {
    if (method === 'GET') throw Error('GET 读取不接受请求正文。')
    operation.body = fixedJson(input.body)
  }
  if (input.credential !== undefined) {
    const credential = object(input.credential, '认证方式')
    if (credential.type === 'bearer') {
      object(credential, 'Bearer 认证方式', ['type'])
      operation.credential = { type: 'bearer' }
    } else if (credential.type === 'header') {
      object(credential, '请求头认证方式', ['type', 'name'])
      operation.credential = { type: 'header', name: headerName(credential.name, '凭据请求头') }
    } else throw Error('HTTP 操作仅支持公开调用、Bearer 或固定请求头认证。')
  }
  if (input.idempotencyHeader !== undefined) {
    const name = headerName(input.idempotencyHeader, '幂等请求头')
    if (effect !== 'write' || name === 'authorization' || operation.credential?.type === 'header' && operation.credential.name === name) {
      throw Error('幂等请求头须用于写入且和凭据请求头不同。')
    }
    operation.idempotencyHeader = name
  }
  return operation
}

export function parseConnectorSpec(value: unknown): ConnectorSpec {
  const input = object(value, '链接器草稿', ['title', 'operation', 'service', 'resource', 'effect', 'transport', 'output', 'calendar'])
  const effect: ConnectorEffect = choice(input.effect, ['read', 'write'], '读写范围')
  const transportInput = object(input.transport, '调用方式')
  let transport: ConnectorSpec['transport']
  if (transportInput.type === 'http') transport = httpOperation(transportInput, effect)
  else if (transportInput.type === 'mcp') {
    object(transportInput, 'MCP 操作', ['type', 'connection', 'tool', 'args'])
    const connection = label(transportInput.connection, 'MCP 连接', 120)
    const tool = label(transportInput.tool, 'MCP 工具', 120)
    if (!/^[a-z0-9_-]+$/i.test(connection) || !/^[a-z0-9_.-]+$/i.test(tool)) throw Error('MCP 连接或工具名无效。')
    transport = { type: 'mcp', connection, tool }
    if (transportInput.args !== undefined) transport.args = fixedJson(object(transportInput.args, 'MCP 固定参数')) as ConnectorMcpOperation['args']
  } else throw Error('调用方式须为 JSON HTTP 或已有宿主 MCP。')

  const outputInput = object(input.output, '结果映射', ['mode', 'root', 'fields'])
  const mode = choice(outputInput.mode, ['rows', 'record', 'status', 'content'] as const, '结果类型')
  let output: ConnectorOutput
  if (mode === 'status') {
    object(outputInput, '状态回执', ['mode'])
    output = { mode }
  } else if (mode === 'content') {
    object(outputInput, '结果正文', ['mode'])
    if (transport.type !== 'mcp' || effect !== 'read') throw Error('只有远程 MCP 读取方案可以返回结果正文。')
    output = { mode }
  } else {
    const pairs = Object.entries(object(outputInput.fields, '结果字段'))
    if (!pairs.length || pairs.length > 16) throw Error('请指定 1 到 16 个获准的结果字段。')
    output = { mode, fields: Object.fromEntries(pairs.map(([key, field]) => [literalKey(key, '输出名称'), literalKey(field, '服务端字段')])) }
    if (outputInput.root !== undefined) output.root = literalKey(outputInput.root, '结果所在字段')
  }

  const spec: ConnectorSpec = {
    title: label(input.title, '链接器名称'), operation: label(input.operation, '操作名称'),
    service: label(input.service, '服务名称'), resource: label(input.resource, '资源范围', 300), effect, transport, output,
  }
  if (input.calendar !== undefined) {
    const calendar = choice(input.calendar, ['busy', 'details'] as const, '日历可见范围')
    if (transport.type !== 'http' || transport.method !== 'GET') throw Error('链接器日历只接受公开 HTTPS GET 读取。')
    if (effect !== 'read' || output.mode !== 'rows'
      || !Object.hasOwn(output.fields, 'id') || !Object.hasOwn(output.fields, 'start')
      || calendar === 'details' && !Object.hasOwn(output.fields, 'title')) {
      throw Error('日历需要只读条目列表，并须映射编号、开始时间及详情模式所需的标题。')
    }
    spec.calendar = calendar
  }
  return spec
}
