import { connectorHttpsUrl, connectorSecretField, findConnectorSecrets } from '../core/connector-studio.ts'
import type { ConnectorJson, ConnectorMcpOperation, ConnectorOutput, ConnectorRow, ConnectorScalar, ConnectorSpec } from '../core/connector-studio.ts'
import { REDACTED } from '../core/redact.ts'
import { assertConnectorPublicHost, connectorPublicRequest } from './connector-studio-http.ts'
import type { ConnectorHttpRequest, ConnectorHttpResponse } from './connector-studio-http.ts'

export { assertConnectorPublicHost, ConnectorPublicHttpError } from './connector-studio-http.ts'
export type { ConnectorHttpRequest, ConnectorHttpResponse } from './connector-studio-http.ts'

export interface ConnectorMcpRequest {
  connection: string
  tool: string
  args: Record<string, ConnectorJson>
  identity: string
  signal: AbortSignal
  includeContent?: boolean
  beforeDispatch(): void
}
export interface ConnectorMcpBridge {
  identify(connection: string, tool: string): Promise<string | undefined>
  canProject?(connection: string, tool: string): boolean
  canReturnContent?(connection: string, tool: string): boolean
  /** Withhold sensitive when the upstream login is opaque. Such calls can publish receipt status. */
  invoke(input: ConnectorMcpRequest): Promise<{ data: unknown; sensitive?: readonly string[] }>
}
export interface ConnectorStudioTransport {
  /** Injected by trusted hosts and tests. Drafts cannot set this transport. */
  http?(input: ConnectorHttpRequest): Promise<ConnectorHttpResponse>
  documents?(url: URL, signal: AbortSignal): Promise<string>
  mcp?: ConnectorMcpBridge
}

const MAX_REPLY_BYTES = 1_048_576
const MAX_DOC_BYTES = 256_000
const MAX_ROWS = 500
const MAX_CELL_CHARS = 2_000
const MAX_CONTENT_EXCERPTS = 5
export const CONNECTOR_DOC_MAX_CHARS = 28_000
export const CONNECTOR_TIMEOUT_MS = 15_000

/** Only adapter-authored messages may become public diagnostics. */
export class ConnectorExecutionError extends Error {}

export interface ConnectorMask {
  known(text: string): boolean
  text(text: string, mode?: 'known-only'): string
}

export function connectorMask(values: readonly string[]): ConnectorMask {
  const variants = new Set<string>()
  for (const value of values) {
    if (!value) continue
    variants.add(value)
    variants.add(JSON.stringify(value).slice(1, -1))
    if (value.length < 6) continue
    if (value.isWellFormed()) {
      const encoded = encodeURIComponent(value)
      variants.add(encoded)
      variants.add(encoded.replace(/%[0-9A-F]{2}/g, part => part.toLowerCase()))
      variants.add(new URLSearchParams([['v', value]]).toString().slice(2))
    }
    const bytes = Buffer.from(value)
    variants.add(bytes.toString('base64'))
    variants.add(bytes.toString('base64url'))
    variants.add(bytes.toString('hex'))
  }
  const needles = [...variants].sort((left, right) => right.length - left.length)
  return {
    known: text => needles.some(value => text.includes(value)),
    text(text, mode) {
      for (const value of needles) text = text.replaceAll(value, REDACTED)
      if (mode !== 'known-only') {
        for (const match of findConnectorSecrets(text).reverse()) text = text.slice(0, match.start) + REDACTED + text.slice(match.end)
      }
      return text
    },
  }
}

function safePayload(value: unknown, mask: ConnectorMask): unknown {
  let nodes = 0
  function visit(item: unknown, depth: number): unknown {
    if (depth > 20 || ++nodes > 30_000) throw new ConnectorExecutionError('服务返回的结构超过读取上限。')
    if (typeof item === 'string') return mask.text(item).slice(0, MAX_CELL_CHARS)
    if (item === null || typeof item === 'boolean') return mask.known(String(item)) ? REDACTED : item
    if (typeof item === 'number') return Number.isFinite(item) ? mask.known(String(item)) ? REDACTED : (item || 0) : undefined
    if (Array.isArray(item)) {
      if (item.length > MAX_ROWS) throw new ConnectorExecutionError('服务返回的列表超过 500 条，请收窄资源范围。')
      return Array.from(item, (_value, index) => visit(ownData(item, index), depth + 1))
    }
    if (!item || typeof item !== 'object') return undefined
    if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return undefined
    const entries: [string, unknown][] = []
    for (const key of Object.keys(item)) {
      if (connectorSecretField(key) || mask.known(key) || findConnectorSecrets(key).length) continue
      entries.push([key, visit(ownData(item, key), depth + 1)])
    }
    return Object.fromEntries(entries)
  }
  return visit(value, 0)
}

function ownData(container: unknown, key: string | number): unknown {
  if (!container || typeof container !== 'object') return undefined
  const descriptor = Object.getOwnPropertyDescriptor(container, key)
  return descriptor && 'value' in descriptor ? descriptor.value : undefined
}

const scalar = (value: unknown): value is ConnectorScalar => value === null || ['string', 'number', 'boolean'].includes(typeof value)

/** Mask all values and keys before selecting approved, literal result fields. */
export function projectConnectorRows(spec: ConnectorSpec, value: unknown, mask: ConnectorMask): ConnectorRow[] {
  const { output, calendar } = spec
  if (output.mode !== 'rows' && output.mode !== 'record') return []
  const safe = safePayload(value, mask)
  const source = output.root === undefined ? safe : ownData(safe, output.root)
  const array = output.mode === 'rows' ? source : [source]
  if (!Array.isArray(array)) throw new ConnectorExecutionError('服务响应中找不到已指定的结果列表。')
  const rows: ConnectorRow[] = []
  for (const item of array) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ConnectorExecutionError('服务返回的结果项格式与映射不符。')
    const fields: [string, ConnectorScalar][] = []
    for (const [key, field] of Object.entries(output.fields)) {
      if (mask.known(key) || calendar === 'busy' && !['id', 'start', 'end'].includes(key)) continue
      const value = ownData(item, field)
      if (scalar(value)) fields.push([key, value])
    }
    if (!fields.length) throw new ConnectorExecutionError('服务返回的结果项缺少可公开的已指定字段。')
    rows.push(Object.fromEntries(fields))
  }
  return rows
}

/** Avoid changing provider business values except actual credentials known to the host. */
export function maskConnectorMcpPayload(value: unknown, mask: ConnectorMask): ConnectorJson | undefined {
  let visited = 0
  function visit(item: unknown, depth: number): ConnectorJson | undefined {
    if (depth > 24 || ++visited > 35_000) throw new ConnectorExecutionError('服务返回的结构超过读取上限。')
    if (typeof item === 'string') {
      // MCP providers may return JSON as a text block. Check its decoded strings for escaped credential echoes.
      if ((item.includes('\\') || mask.known(item)) && /^\s*[\[{"]/.test(item)) {
        let parsed: unknown
        try { parsed = JSON.parse(item) } catch { return mask.text(item, 'known-only') }
        const safe = visit(parsed, depth + 1)
        if (JSON.stringify(safe) !== JSON.stringify(parsed)) return JSON.stringify(safe) ?? ''
      }
      return mask.text(item, 'known-only')
    }
    if (typeof item === 'number' || typeof item === 'boolean' || item === null) {
      return mask.known(String(item)) ? mask.text(String(item), 'known-only') : item
    }
    if (Array.isArray(item)) return Array.from(item, (_child, index) => visit(ownData(item, index), depth + 1) ?? null)
    if (!item || typeof item !== 'object') return undefined
    if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return undefined
    const entries: [string, ConnectorJson][] = []
    for (const key of Object.keys(item)) {
      const child = visit(ownData(item, key), depth + 1)
      if (child !== undefined) entries.push([mask.text(key, 'known-only'), child])
    }
    return Object.fromEntries(entries)
  }
  return visit(value, 0)
}

export function readConnectorMcpContent(value: unknown, mask: ConnectorMask): { content: ConnectorJson[]; structuredContent?: ConnectorJson } {
  const blocks = maskConnectorMcpPayload(ownData(value, 'content'), mask)
  const structuredContent = maskConnectorMcpPayload(ownData(value, 'structuredContent'), mask)
  const result = { content: Array.isArray(blocks) ? blocks : [], ...(structuredContent === undefined ? {} : { structuredContent }) }
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_REPLY_BYTES) throw new ConnectorExecutionError('服务返回的内容超过读取上限。')
  return result
}

/** Show excerpts in existing fixed-version receipts. Direct callers can use the full result. */
function projectConnectorContent(value: unknown, mask: ConnectorMask): ConnectorRow[] {
  const { content, structuredContent } = readConnectorMcpContent(value, mask)
  const results = structuredContent != null ? [JSON.stringify(structuredContent)] : content.flatMap(block => {
    const text = ownData(block, 'text')
    return ownData(block, 'type') === 'text' && typeof text === 'string' ? [text] : []
  })
  const excerpts: ConnectorRow[] = []
  for (const text of results) {
    if (!text.trim()) continue
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + MAX_CELL_CHARS, text.length)
      // Keep surrogate pairs intact when cutting between two adjacent excerpts.
      if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--
      excerpts.push({ text: text.slice(start, end).toWellFormed() })
      if (excerpts.length === MAX_CONTENT_EXCERPTS) return excerpts
      start = end
    }
  }
  return excerpts
}

export function connectorAbortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    function aborted() { reject(signal.reason) }
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted))
  })
}

function statusProblem(status: number): string | undefined {
  if ([200, 201, 204].includes(status)) return undefined
  if (status === 202) return '服务已接收请求，尚未返回最终结果。'
  if (status === 401 || status === 403) return '服务拒绝了本次授权，请核对密钥或账号范围。'
  if (status === 404) return '服务找不到已指定的地址或资源。'
  if (status === 429) return '服务限制了请求频率，请稍后再试。'
  if (status >= 300 && status < 400) return '服务要求重定向，请核对并重新确认最终地址。'
  return `服务未返回可核对的结果${Number.isInteger(status) && status >= 100 && status <= 599 ? `（HTTP ${status}）` : ''}。`
}

export interface ExecuteConnectorOptions {
  signal: AbortSignal
  runId: string
  secret?: string
  mcpIdentity?: string
  transport?: ConnectorStudioTransport
  beforeDispatch(): void
  mask(additional?: readonly string[]): Promise<ConnectorMask>
}

function httpInput(operation: Extract<ConnectorSpec['transport'], { type: 'http' }>, options: ExecuteConnectorOptions): ConnectorHttpRequest {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (operation.credential) {
    const secret = options.secret
    if (!secret || /[^\u0020-\u007e\u0080-\u00ff]/.test(secret) || secret !== secret.trim()) {
      throw new ConnectorExecutionError('该密钥缺失或不能作为 HTTP 请求头发送，请检查密钥区。')
    }
    if (operation.credential.type === 'bearer') headers.authorization = `Bearer ${secret}`
    else headers[operation.credential.name] = secret
  }
  if (operation.idempotencyHeader) headers[operation.idempotencyHeader] = options.runId
  const body = operation.body === undefined ? undefined : JSON.stringify(operation.body)
  if (body !== undefined) headers['content-type'] = 'application/json'
  return { url: connectorHttpsUrl(operation.url), headers, method: operation.method, body, signal: options.signal }
}

async function invokeMcp(operation: ConnectorMcpOperation, options: ExecuteConnectorOptions, output: ConnectorOutput['mode']) {
  const { signal, transport, mcpIdentity, beforeDispatch } = options
  const { connection, tool, args } = operation
  const bridge = transport?.mcp
  if (!bridge || !mcpIdentity || await bridge.identify(connection, tool) !== mcpIdentity) {
    throw new ConnectorExecutionError('已确认的 MCP 工具已不可用，请核对服务状态并重新授权。')
  }
  if (output === 'content' && !bridge.canReturnContent?.(connection, tool)) {
    throw new ConnectorExecutionError('该连接暂不能安全地返回结果正文。')
  }
  if ((output === 'rows' || output === 'record') && !bridge.canProject?.(connection, tool)) {
    throw new ConnectorExecutionError('该 MCP 连接的上游凭据由原服务保管。请选择状态回执，或使用能过滤凭据回显的连接。')
  }
  signal.throwIfAborted()
  const result = await bridge.invoke({ connection, tool, args: structuredClone(args ?? {}), identity: mcpIdentity, signal, beforeDispatch,
    ...(output === 'content' ? { includeContent: true } : {}),
  })
  signal.throwIfAborted()
  if (await bridge.identify(connection, tool) !== mcpIdentity) throw new ConnectorExecutionError('调用期间 MCP 连接已变更。')
  return result
}

export async function executeConnector(spec: ConnectorSpec, options: ExecuteConnectorOptions): Promise<ConnectorRow[]> {
  const { transport, output } = spec
  options.signal.throwIfAborted()
  if (output.mode === 'content' && (transport.type !== 'mcp' || spec.effect !== 'read')) {
    throw new ConnectorExecutionError('只有远程 MCP 读取方案可以返回结果正文。')
  }
  if (transport.type === 'mcp') {
    const reply = await invokeMcp(transport, options, output.mode)
    if (output.mode === 'status') return []
    if (reply.sensitive === undefined) {
      throw new ConnectorExecutionError('本次连接未提供凭据回显过滤信息，已隐藏服务返回的内容。')
    }
    const mask = await options.mask(reply.sensitive)
    return output.mode === 'content' ? projectConnectorContent(reply.data, mask) : projectConnectorRows(spec, reply.data, mask)
  }

  const input = httpInput(transport, options)
  let response: ConnectorHttpResponse
  if (options.transport?.http) {
    options.beforeDispatch()
    response = await options.transport.http(input)
  } else response = await connectorPublicRequest(input, MAX_REPLY_BYTES, options.beforeDispatch)
  options.signal.throwIfAborted()
  const problem = statusProblem(response.status)
  if (problem) throw new ConnectorExecutionError(problem)
  if (spec.output.mode === 'status' || response.status === 204 && spec.output.mode === 'rows') return []
  if (typeof response.body !== 'string' || Buffer.byteLength(response.body) > MAX_REPLY_BYTES) {
    throw new ConnectorExecutionError('服务返回的内容超过读取上限。')
  }
  let data: unknown
  try { data = JSON.parse(response.body) } catch { throw new ConnectorExecutionError('服务未返回约定的 JSON 结果。') }
  return projectConnectorRows(spec, data, await options.mask())
}

export async function readConnectorDocumentation(input: string, signal: AbortSignal, transport: ConnectorStudioTransport | undefined,
  beforeDispatch: () => void): Promise<string> {
  const url = connectorHttpsUrl(input)
  assertConnectorPublicHost(url)
  if (transport?.documents) {
    signal.throwIfAborted()
    beforeDispatch()
    const text = await transport.documents(url, signal)
    if (Buffer.byteLength(text) > MAX_DOC_BYTES) throw new ConnectorExecutionError('文档超过读取上限，请粘贴所需的公开接口段落。')
    return text
  }
  const response = await connectorPublicRequest({ url, method: 'GET', headers: { accept: 'text/plain, text/markdown, text/html, application/json, application/yaml' }, signal }, MAX_DOC_BYTES, beforeDispatch)
  const contentType = response.contentType?.split(';')[0]?.trim().toLowerCase()
  if (response.status !== 200 || !contentType || !/^(?:text\/(?:plain|markdown|html|yaml)|application\/(?:json|yaml|x-yaml|vnd\.oai\.openapi(?:\+json)?))$/.test(contentType)) {
    throw new ConnectorExecutionError('该文档未返回可读取的文本，请在对话中粘贴公开接口片段。')
  }
  const text = contentType === 'text/html'
    ? response.body.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<!--[^]*?-->/g, ' ').replace(/<[^>]*>/g, ' ').replace(/[\t ]+/g, ' ')
    : response.body
  return text
}
