import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import { findConnectorSecrets } from '../core/connector-studio.ts'
import { CONNECTOR_TIMEOUT_MS, connectorAbortable, connectorMask, maskConnectorMcpPayload, type ConnectorMask, type ConnectorMcpRequest } from './connector-studio-execution.ts'
import { connectorPublicExchange, ConnectorPublicHttpError } from './connector-studio-http.ts'
import { workspaceFingerprint } from './superhub-goals.ts'

const MAX_REQUEST = 65_536
const MAX_REPLY = 1_048_576
const discoveryMethods = new Set(['server/discover', 'initialize', 'notifications/initialized', 'tools/list', 'ping'])
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const header = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && /^[\x21-\x7e]+$/.test(value)
const version = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value)

interface RelayCall extends Pick<ConnectorMcpRequest, 'tool' | 'args' | 'signal' | 'beforeDispatch'> {
  inputSchema?: unknown
  upstreamFingerprint: string
  isCurrent(): boolean
}

interface RpcRequest {
  method: string
  id?: string | number
  params?: Record<string, unknown>
  body: string
}

interface RelayReply {
  status: number
  body?: string
  contentType?: string
  upstreamSession?: string
  discovered?: DiscoveredTool[]
}

interface DiscoveredTool { name: string; signature: string; readOnly?: boolean }
type RpcReply = Pick<RelayReply, 'discovered'> & { body: string }

// rc.5 qualifies native tool names and adds an identity hash after lossy normalization.
function publicTool(connection: string, raw: string): string {
  const joined = `mcp__${connection}__${raw}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= 64) return normalized
  const suffix = createHash('sha256').update(`${connection}\0${raw}`).digest('hex').slice(0, 12)
  return `${normalized.slice(0, 51)}_${suffix}`
}

function upstreamToolFingerprint(name: string): string {
  return createHash('sha256').update(JSON.stringify(name)).digest('hex')
}

/** rc.5 sends SEP-2243 headers when their value mirrors an admitted MCP argument. */
function mcpHeaderValue(value: string) {
  return !value || /[^\x20-\x7e\t]/.test(value) || value !== value.trim() || /^=\?base64\?.*\?=$/.test(value)
    ? `=?base64?${Buffer.from(value).toString('base64')}?=` : value
}

function mcpParameterHeaders(schema: unknown, args: unknown, headers = new Map<string, string>()): Map<string, string> {
  const parameters = record(record(schema)?.properties)
  const values = record(args)
  if (!parameters || !values) return headers
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(parameters, key)) continue
    const parameter = record(parameters[key])
    const purpose = parameter?.['x-mcp-header']
    if (typeof purpose === 'string' && /^[!#$%&'*+.^_`|~A-Za-z0-9-]{1,64}$/.test(purpose) &&
      (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value))) {
      headers.set(`mcp-param-${purpose.toLowerCase()}`, mcpHeaderValue(String(value)))
    }
    mcpParameterHeaders(parameter, value, headers)
  }
  return headers
}

async function readText(body: AsyncIterable<Buffer>, limit: number) {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of body) {
    bytes += chunk.length
    if (bytes > limit) throw new Error('MCP message is too large')
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes))
}

async function readRpc(request: IncomingMessage): Promise<RpcRequest> {
  if (Number(request.headers['content-length']) > MAX_REQUEST) throw new Error('MCP request is too large')
  const value = record(JSON.parse(await readText(request as AsyncIterable<Buffer>, MAX_REQUEST)))
  if (value?.jsonrpc !== '2.0' || typeof value.method !== 'string' ||
    (value.id !== undefined && !Number.isSafeInteger(value.id) && !header(value.id, 128))) throw new Error('Invalid MCP request')
  const { method, id, params } = value
  return { method, id: id as RpcRequest['id'], params: record(params), body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) }
}

function redactProtocolValue(value: unknown, mask: ConnectorMask): unknown {
  let visited = 0
  function visit(item: unknown, depth: number): unknown {
    if (depth > 24 || ++visited > 35_000) throw new Error('MCP message is too complex')
    if (typeof item === 'string') return mask.text(item)
    if (typeof item === 'number' || typeof item === 'boolean' || item === null) return mask.known(String(item)) ? mask.text(String(item)) : item
    if (Array.isArray(item)) return item.map(child => visit(child, depth + 1))
    const object = record(item)
    if (!object) return item
    return Object.fromEntries(Object.entries(object).filter(([key]) =>
      !['__proto__', 'prototype', 'constructor'].includes(key) && !mask.known(key) && !findConnectorSecrets(key).length)
      .map(([key, child]) => [key, visit(child, depth + 1)]))
  }
  return visit(value, 0)
}

/** Admit the response for this request, with local protocol diagnostics and credential-safe metadata. */
function safeReply(value: unknown, rpc: RpcRequest, mask: ConnectorMask): RpcReply | undefined {
  const response = record(value)
  if (rpc.id === undefined || response?.id !== rpc.id || response.jsonrpc !== '2.0') return
  const envelope = { jsonrpc: '2.0', id: rpc.id }
  const error = record(response.error)
  if (error && Number.isSafeInteger(error.code)) {
    // Preserve only version negotiation evidence, never service-authored error text.
    const code = [error.code, -32603, -32000].find(candidate => !mask.known(String(candidate)))
    if (code === undefined) return
    const data = rpc.method === 'server/discover' ? record(error.data) : undefined
    const supported = Array.isArray(data?.supported) ? data.supported.filter(item => version(item) && !mask.known(item)).slice(0, 16) : []
    const requested = version(data?.requested) && !mask.known(data.requested) ? data.requested : undefined
    return { body: JSON.stringify({ ...envelope, error: { code, message: 'MCP request failed',
      ...(supported.length ? { data: { supported, requested } } : {}) } }) }
  }
  const result = record(response.result)
  if (!result) return
  if (rpc.method === 'tools/call' && result.isError === true) {
    return { body: JSON.stringify({ ...envelope, result: { isError: true, content: [{ type: 'text', text: 'MCP tool did not succeed' }] } }) }
  }
  let discovered: DiscoveredTool[] | undefined
  if (rpc.method === 'tools/list' && Array.isArray(result.tools)) {
    const definitions: DiscoveredTool[] = []
    result.tools = result.tools.filter(candidate => {
      const tool = record(candidate)
      const name = tool?.name
      if (!tool || typeof name !== 'string' || mask.known(name) || findConnectorSecrets(name).length) return false
      const hints = record(tool.annotations)
      definitions.push({ name, signature: workspaceFingerprint([name, tool.description, tool.inputSchema, tool.outputSchema, hints]),
        ...(hints?.destructiveHint === true ? {readOnly: false} : typeof hints?.readOnlyHint === 'boolean' ? {readOnly: hints.readOnlyHint} : {}) })
      return true
    })
    discovered = definitions
  }
  if (rpc.method === 'initialize' || rpc.method === 'server/discover') {
    delete result.instructions
    const capabilities = record(result.capabilities)
    const tools = record(capabilities?.tools)
    // This connector handles request-scoped responses; the optional standalone SSE stream is declined.
    if (tools) delete tools.listChanged
  }
  const safe = rpc.method === 'tools/call' ? maskConnectorMcpPayload(result, mask) : redactProtocolValue(result, mask)
  return { body: JSON.stringify({ ...envelope, result: safe }), discovered }
}

async function* sseLines(body: AsyncIterable<Buffer>) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true })
    const trailingCR = pending.endsWith('\r')
    const lines = (trailingCR ? pending.slice(0, -1) : pending).split(/\r\n|\r|\n/)
    pending = lines.pop()! + (trailingCR ? '\r' : '')
    yield* lines
  }
  pending += decoder.decode()
  if (pending) yield* pending.split(/\r\n|\r|\n/)
}

async function sseReply(body: AsyncIterable<Buffer>, rpc: RpcRequest, mask: ConnectorMask) {
  let event = ''
  let data: string[] = []
  for await (const line of sseLines(body)) {
    if (line === '') {
      if (data.length && (!event || event === 'message')) {
        const result = safeReply(JSON.parse(data.join('\n')), rpc, mask)
        if (result) return { ...result, body: `data: ${result.body}\n\n` }
      }
      event = ''
      data = []
    } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    else if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '')
  }
  return undefined
}

function response(res: ServerResponse, status: number, body = '', headers: Record<string, string> = {}) {
  if (!res.destroyed && !res.headersSent) res.writeHead(status, { 'cache-control': 'no-store', ...headers }).end(body)
}

export async function startConnectorMcpRelay(entry: { connection: string; url: URL; credential?: () => Promise<string | undefined> },
  signal: AbortSignal) {
  const path = '/' + randomBytes(32).toString('hex')
  let host: string | undefined
  let problem: string | undefined
  let needsCredentials = false
  let session: { local: string; upstream: string } | undefined
  let active: (RelayCall & { claimed: boolean; sent: boolean; denied:boolean }) | undefined
  const discoveredTools = new Map<string, DiscoveredTool | null>()
  const server = createServer({ requestTimeout: CONNECTOR_TIMEOUT_MS, headersTimeout: 5_000, keepAliveTimeout: 1_000 }, (req, res) => {
    void handle(req, res).catch(() => response(res, 502))
  })

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!host || signal.aborted || req.url !== path || req.headers.host !== host || req.headers.origin !== undefined) return response(res, 404)
    if (req.method !== 'POST' && req.method !== 'DELETE') return response(res, 405)
    const abandoned = new AbortController()
    res.once('close', () => abandoned.abort())
    const deadline = AbortSignal.any([signal, abandoned.signal, AbortSignal.timeout(CONNECTOR_TIMEOUT_MS)])
    let rpc: RpcRequest | undefined
    if (req.method === 'POST') {
      try { rpc = await connectorAbortable(readRpc(req), deadline) } catch { return response(res, 400) }
    }
    const business = rpc?.method === 'tools/call'
    const call = business ? active : undefined
    if (business) {
      const raw = rpc?.params?.name
      if (!call || call.claimed || !call.isCurrent() || rpc?.id === undefined || typeof raw !== 'string' || publicTool(entry.connection, raw) !== call.tool ||
        upstreamToolFingerprint(raw) !== call.upstreamFingerprint ||
        !isDeepStrictEqual(rpc.params?.arguments ?? {}, call.args) || Object.keys(rpc.params ?? {}).some(key => !['_meta', 'name', 'arguments'].includes(key))) {
        return response(res, 403)
      }
    } else if (rpc && !discoveryMethods.has(rpc.method)) {
      // Cancellation is carried by the native request signal and loopback connection.
      return response(res, rpc.method === 'notifications/cancelled' ? 202 : 405)
    }
    const clientSession = req.headers['mcp-session-id']
    if (clientSession !== undefined && clientSession !== session?.local) return response(res, 404)
    if (req.method === 'DELETE' && !clientSession) return response(res, 405)
    const current = call ? AbortSignal.any([deadline, call.signal]) : deadline
    const headers: Record<string, string> = { accept: 'application/json, text/event-stream' }
    if (rpc) headers['content-type'] = 'application/json'
    const protocol = req.headers['mcp-protocol-version']
    if (version(protocol)) headers['mcp-protocol-version'] = protocol
    const method = req.headers['mcp-method']
    if (method !== undefined && method !== rpc?.method) return response(res, 400)
    if (typeof method === 'string') headers['mcp-method'] = method
    const name = req.headers['mcp-name'], toolName = rpc?.params?.name
    if (name !== undefined && (!business || typeof toolName !== 'string' || name !== mcpHeaderValue(toolName) || typeof name !== 'string' || name.length > 1_024)) {
      return response(res, 400)
    }
    if (typeof name === 'string') headers['mcp-name'] = name
    const upstreamHandle = clientSession && session ? session.upstream : undefined
    if (upstreamHandle) headers['mcp-session-id'] = upstreamHandle
    if (call) {
      const expected = mcpParameterHeaders(call.inputSchema, call.args)
      let bytes = 0
      for (const [name, value] of Object.entries(req.headers)) {
        if (!name.startsWith('mcp-param-')) continue
        if (typeof value !== 'string' || value !== expected.get(name) || value.length > 1_024) return response(res, 400)
        bytes += name.length + value.length
        if (bytes > 8_192) return response(res, 400)
        headers[name] = value
      }
      call.claimed = true
    }
    let secret: string | undefined
    if (entry.credential) {
      try { secret = await connectorAbortable(entry.credential(), current) } catch { /* The native response contains a fixed diagnostic. */ }
      if (!secret || /[^\u0020-\u007e\u0080-\u00ff]/.test(secret) || secret !== secret.trim()) {
        if (call) call.denied = true
        else needsCredentials = true
        if (!current.aborted) problem = '无法读取此连接的密钥，请检查密钥区并重新确认。'
        return response(res, 401)
      }
    }
    const mask = connectorMask(secret ? [secret] : [])
    if (mask.known(entry.url.href) || (rpc && mask.known(rpc.body)) || Object.values(headers).some(mask.known)) return response(res, 400)
    if (secret) headers.authorization = `Bearer ${secret}`

    const probe = rpc?.method === 'server/discover'
    try {
      const reply = await connectorPublicExchange<RelayReply>({ url: entry.url, method: req.method, headers, body: rpc?.body, signal: current },
        MAX_REPLY, () => {
          current.throwIfAborted()
          if (call) {
            if (active !== call || !call.isCurrent()) throw new Error('MCP call authorization changed')
            call.beforeDispatch()
            call.sent = true
          }
        }, async ({ status, headers, body }) => {
          current.throwIfAborted()
          if (status >= 300 && status < 400) return { status: 502 }
          const contentType = headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
          const receivedHandle = headers['mcp-session-id']
          const upstreamSession = header(receivedHandle, 1_024) && !mask.known(receivedHandle) ? receivedHandle : undefined
          if (!rpc || rpc.id === undefined || status === 202 || status === 204 || (status >= 300 && !(probe && status === 400))) return { status }
          // Session handles stay inside the transport even when a provider echoes them in visible content.
          const replyMask = upstreamHandle || upstreamSession
            ? connectorMask([secret, upstreamHandle, upstreamSession].filter((value): value is string => value !== undefined))
            : mask
          let safe: RpcReply | undefined
          if (contentType === 'application/json') {
            const text = await readText(body, MAX_REPLY)
            try { safe = safeReply(JSON.parse(text), rpc, replyMask) } catch (error) { if (status !== 400) throw error }
          } else if (contentType === 'text/event-stream' && status < 300) safe = await sseReply(body, rpc, replyMask)
          if (!safe) return { status: status === 400 ? status : 502 }
          if (Buffer.byteLength(safe.body) > MAX_REPLY) return { status: 502 }
          return { status, contentType, ...safe,
            ...(status < 300 && rpc.method === 'initialize' && upstreamSession ? { upstreamSession } : {}) }
        }, probe)
      current.throwIfAborted()
      if (call) call.denied = reply.status === 401 || reply.status === 403
      if (!business) {
        needsCredentials = reply.status === 401 || reply.status === 403
        if (reply.status === 401 || reply.status === 403) problem = '服务拒绝了连接，请核对密钥区别名和服务权限。'
        else if (reply.status === 404) problem = '服务找不到该 MCP 地址，请核对完整地址。'
        else if (reply.status < 300) problem = undefined
      }
      const responseHeaders: Record<string, string> = {}
      if (reply.contentType) responseHeaders['content-type'] = reply.contentType
      if (rpc?.method === 'initialize' && reply.status < 300) {
        session = reply.upstreamSession ? { local: randomBytes(24).toString('hex'), upstream: reply.upstreamSession } : undefined
        if (session) responseHeaders['mcp-session-id'] = session.local
      }
      if (reply.discovered) {
        if (rpc?.params?.cursor === undefined) discoveredTools.clear()
        for (const definition of reply.discovered) {
          const name = publicTool(entry.connection, definition.name)
          const previous = discoveredTools.get(name)
          discoveredTools.set(name, previous === undefined || previous?.signature === definition.signature ? definition : null)
        }
      }
      if (req.method === 'DELETE' && reply.status < 300) session = undefined
      return response(res, reply.status, reply.body, responseHeaders)
    } catch (error) {
      if (!business && !current.aborted) problem = error instanceof ConnectorPublicHttpError ? error.message : undefined
      return response(res, 502)
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.unref()
  const address = server.address()
  if (!address || typeof address === 'string') { server.close(); throw new Error('MCP relay did not bind to loopback') }
  host = `127.0.0.1:${address.port}`
  let closing: Promise<void> | undefined
  function close() {
    host = undefined
    active = undefined
    session = undefined
    discoveredTools.clear()
    closing ??= new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    return closing
  }
  if (signal.aborted) { await close(); signal.throwIfAborted() }
  signal.addEventListener('abort', () => { void close() }, { once: true })
  return {
    url: `http://${host}${path}`,
    problem: () => problem,
    needsCredentials: () => needsCredentials,
    toolFingerprint(name: string) {
      const definition = discoveredTools.get(name)
      return definition && upstreamToolFingerprint(definition.name) || undefined
    },
    scheduledDefinition: (name: string) => discoveredTools.get(name) ?? undefined,
    acquire(call: RelayCall) {
      if (!host || signal.aborted || active) return
      const permit = active = { ...call, claimed: false, sent: false, denied:false }
      return { denied: () => permit.denied, sent: () => permit.sent, release: () => { if (active === permit) active = undefined } }
    },
    close,
  }
}
