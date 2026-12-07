import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectorHttpRequest } from '../src/dsh/connector-studio-http.ts'
import { startConnectorMcpRelay } from '../src/dsh/connector-studio-mcp-relay.ts'

type ReadReply = (response: { status: number; headers: IncomingHttpHeaders; body: AsyncIterable<Buffer> }) => Promise<unknown>
type Receive = (req: IncomingMessage, res: ServerResponse) => void
const wire = vi.hoisted(() => ({
  receive: undefined as Receive | undefined,
  exchange: vi.fn<(input: ConnectorHttpRequest, limit: number, dispatch: () => void, read: ReadReply, probe?: boolean) => Promise<unknown>>(),
}))

vi.mock('../src/dsh/connector-studio-http.ts', async load => ({
  ...await load<typeof import('../src/dsh/connector-studio-http.ts')>(), connectorPublicExchange: wire.exchange,
}))
vi.mock('node:http', async load => ({
  ...await load<typeof import('node:http')>(),
  createServer: (_options: object, receive: Receive) => {
    wire.receive = receive
    return Object.assign(new EventEmitter(), {
      listen(port: number, ip: string, ready: () => void) {
        expect(port).toBe(0)
        expect(ip).toBe('127.0.0.1')
        ready()
      },
      address: () => ({ address: '127.0.0.1', port: 43100, family: 'IPv4' }),
      unref() {}, close(done: () => void) { done() }, closeAllConnections() {},
    })
  },
}))

function request(relayUrl: string, { method = 'POST', id = 1, params = {}, headers = {}, path }: {
  method?: string; id?: number; params?: object; headers?: IncomingHttpHeaders; path?: string
} = {}) {
  const endpoint = new URL(relayUrl)
  const message = { jsonrpc: '2.0', id, method, params }
  const chunks = ['DELETE', 'GET'].includes(method) ? [] : [Buffer.from(JSON.stringify(message))]
  const input = Object.assign(Readable.from(chunks), { headers: { host: endpoint.host, ...headers },
    method: chunks.length ? 'POST' : method, url: path ?? endpoint.pathname })
  return new Promise<{ status: number; headers: Record<string, string>; body: string }>(resolve => {
    const events = new EventEmitter()
    const output = Object.assign(events, {
      status: 0, headers: {}, destroyed: false, headersSent: false,
      writeHead(status: number, headers: Record<string, string>) { this.status = status; this.headers = headers; return this },
      end(body: string) { resolve({ status: this.status, headers: this.headers, body }); events.emit('close'); return this },
    })
    wire.receive!(input as unknown as IncomingMessage, output as unknown as ServerResponse)
  })
}

const connection = 'test_notebook'
const url = new URL('https://example.com/exact?tenant=notebook')
const secret = 'fixture-credential-588dea85fc'
const result = (id: number, value: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result: value })
const stream = (parts: string[]) => Readable.from(parts.map(part => Buffer.from(part)))
const upstreamFingerprint = (name: string) => createHash('sha256').update(JSON.stringify(name)).digest('hex')

describe('private DSH MCP relay', () => {
  beforeEach(() => wire.exchange.mockReset())

  it('forwards only the approved exact business call and marks dispatch at the pinned exchange', async () => {
    const lifetime = new AbortController(), credential = vi.fn(async () => secret)
    const relay = await startConnectorMcpRelay({ connection, url, credential }, lifetime.signal)
    const beforeDispatch = vi.fn()
    const args = { query: '合成笔记' }
    const call = { method: 'tools/call', params: { name: 'memo_search', arguments: args } }
    const queryHeader = `=?base64?${Buffer.from(args.query).toString('base64')}?=`
    try {
      expect((await request(relay.url, { ...call, path: '/wrong-capability' })).status).toBe(404)
      expect((await request(relay.url, { ...call, headers: { origin: 'https://example.com' } })).status).toBe(404)
      expect((await request(relay.url, { method: 'GET' })).status).toBe(405)
      expect((await request(relay.url, call)).status).toBe(403)
      expect(credential).not.toHaveBeenCalled()
      const permit = relay.acquire({ tool: `mcp__${connection}__memo_search`, args, signal: lifetime.signal,
        upstreamFingerprint: upstreamFingerprint('memo_search'), beforeDispatch, isCurrent: () => true,
        inputSchema: { properties: { query: { type: 'string', 'x-mcp-header': 'query' } } } })!
      expect((await request(relay.url, { method: 'tools/call', params: { name: 'memo_update', arguments: args } })).status).toBe(403)
      expect((await request(relay.url, { method: 'tools/call', params: { name: 'memo_search', arguments: { query: '其他笔记' } } })).status).toBe(403)
      expect((await request(relay.url, { ...call, headers: { 'mcp-name': 'memo_update' } })).status).toBe(400)
      expect((await request(relay.url, { ...call, headers: { 'mcp-param-query': '其他笔记' } })).status).toBe(400)
      expect(wire.exchange).not.toHaveBeenCalled()
      wire.exchange.mockImplementationOnce(async (input, limit, dispatch, read) => {
        expect(input.url.href).toBe(url.href)
        expect(input.headers).toMatchObject({ authorization: `Bearer ${secret}`, 'mcp-method': 'tools/call', 'mcp-param-query': queryHeader })
        expect(input.headers.cookie).toBeUndefined()
        expect(input.headers.host).toBeUndefined()
        expect(limit).toBe(1_048_576)
        expect(beforeDispatch).not.toHaveBeenCalled()
        expect(permit.sent()).toBe(false)
        dispatch()
        expect(beforeDispatch).toHaveBeenCalledTimes(1)
        return read({ status: 200, headers: { 'content-type': 'application/json' }, body: stream([result(1, { content: [] })]) })
      })
      const reply = await request(relay.url, { ...call, headers: { 'mcp-method': 'tools/call', 'mcp-param-query': queryHeader, cookie: 'ambient' } })
      expect(reply.status).toBe(200)
      expect(permit.sent()).toBe(true)
      expect((await request(relay.url, call)).status).toBe(403)
      expect(wire.exchange).toHaveBeenCalledTimes(1)
      expect(credential).toHaveBeenCalledTimes(1)
    } finally { lifetime.abort(); await relay.close() }
  })

  it('pins the canonical schema, description and read hints for a scheduled tool across rediscovery', async () => {
    const lifetime = new AbortController()
    const relay = await startConnectorMcpRelay({connection,url},lifetime.signal)
    const name = `mcp__${connection}__entries`
    async function publish(inputSchema: object, annotations?: object) {
      wire.exchange.mockImplementationOnce(async (_input,_limit,dispatch,read) => {
        dispatch()
        return read({status:200,headers:{'content-type':'application/json'},body:stream([result(1,
          {tools:[{name:'entries',description:'Read entries.',inputSchema,annotations}]})])})
      })
      await request(relay.url,{method:'tools/list'})
      return relay.scheduledDefinition(name)!
    }
    try {
      const original = await publish({type:'object',properties:{}},{readOnlyHint:true})
      expect(original.readOnly).toBe(true)
      expect((await publish({properties:{},type:'object'},{readOnlyHint:true})).signature).toBe(original.signature)
      expect((await publish({type:'object',required:['archive']},{readOnlyHint:true})).signature).not.toBe(original.signature)
      expect(await publish({type:'object'},{readOnlyHint:false})).toMatchObject({readOnly:false})
      expect(await publish({type:'object'},{destructiveHint:true})).toMatchObject({readOnly:false})
      expect((await publish({type:'object'})).readOnly).toBeUndefined()
    } finally { await relay.close() }
  })

  it('binds a native qualified name to the exact upstream name in the verified discovery result', async () => {
    const lifetime = new AbortController()
    const relay = await startConnectorMcpRelay({ connection, url, credential: async () => secret }, lifetime.signal)
    const rawName = 'customer.service/search_a_long_named_tool'
    const qualified = `mcp__${connection}__${rawName}`.replace(/[^A-Za-z0-9_-]/g, '_')
    const suffix = createHash('sha256').update(`${connection}\0${rawName}`).digest('hex').slice(0, 12)
    const tool = `${qualified.slice(0, 51)}_${suffix}`
    const call = { method: 'tools/call', params: { name: rawName } }
    const beforeDispatch = vi.fn()
    try {
      expect(relay.toolFingerprint(tool)).toBeUndefined()
      wire.exchange.mockImplementationOnce(async (_input, _limit, dispatch, read) => {
        dispatch()
        const tools = [rawName, secret].map(name => ({ name, inputSchema: { type: 'object' } }))
        return read({ status: 200, headers: { 'content-type': 'application/json' }, body: stream([result(1, { tools })]) })
      })
      const discovery = await request(relay.url, { method: 'tools/list' })
      expect(JSON.parse(discovery.body).result.tools.map((value: { name: string }) => value.name)).toEqual([rawName])
      const fingerprint = relay.toolFingerprint(tool)!
      expect(fingerprint).toBe(upstreamFingerprint(rawName))
      expect(relay.toolFingerprint(`mcp__${connection}__${secret}`)).toBeUndefined()

      const approved = { tool, args: {}, signal: lifetime.signal, beforeDispatch, isCurrent: () => true }
      const another = relay.acquire({ ...approved, upstreamFingerprint: upstreamFingerprint('a-different-tool') })!
      expect((await request(relay.url, call)).status).toBe(403)
      expect(beforeDispatch).not.toHaveBeenCalled()
      another.release()

      relay.acquire({ ...approved, upstreamFingerprint: fingerprint })
      wire.exchange.mockImplementationOnce(async (_input, _limit, dispatch, read) => {
        dispatch()
        return read({ status: 200, headers: { 'content-type': 'application/json' }, body: stream([result(1, { content: [] })]) })
      })
      expect((await request(relay.url, call)).status).toBe(200)
      expect(beforeDispatch).toHaveBeenCalledOnce()
    } finally { lifetime.abort(); await relay.close() }
  })

  it('keeps diagnostics and the session capability private, and masks split SSE replies before the native client', async () => {
    const lifetime = new AbortController()
    const relay = await startConnectorMcpRelay({ connection, url, credential: async () => secret }, lifetime.signal)
    const upstreamSession = 'opaque-upstream-session'
    const encoded = Buffer.from(secret).toString('base64')
    try {
      wire.exchange.mockImplementationOnce(async (_input, _limit, dispatch, read, probe) => {
        expect(probe).toBe(true)
        dispatch()
        return read({ status: 400, headers: { 'content-type': 'application/json', 'www-authenticate': secret },
          body: stream([JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: secret, data: { secret } } })]) })
      }).mockImplementationOnce(async (_input, _limit, dispatch, read) => {
        dispatch()
        return read({ status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': upstreamSession, 'set-cookie': [secret] },
          body: stream([result(1, { capabilities: { tools: { listChanged: true } }, instructions: secret,
            serverInfo: { name: upstreamSession, version: '1' },
          })]) })
      })
      const probe = await request(relay.url, { method: 'server/discover' })
      expect(probe).toMatchObject({ status: 400, body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'MCP request failed' } }) })
      expect(JSON.stringify(probe)).not.toContain(secret)
      const initialized = await request(relay.url, { method: 'initialize' })
      expect(JSON.stringify(initialized)).not.toContain(secret)
      expect(initialized.body).not.toContain(upstreamSession)
      const session = initialized.headers['mcp-session-id']
      expect(session).toBeTruthy()
      expect(session).not.toBe(upstreamSession)
      expect((await request(relay.url, { method: 'tools/list', headers: { 'mcp-session-id': upstreamSession } })).status).toBe(404)

      const beforeDispatch = vi.fn()
      relay.acquire({ tool: `mcp__${connection}__memo_search`, args: {}, signal: lifetime.signal,
        upstreamFingerprint: upstreamFingerprint('memo_search'), beforeDispatch, isCurrent: () => true })
      const closed = vi.fn()
      const message = result(1, {
        content: [{ type: 'text', text: `echo ${secret} · ${encoded} · ${upstreamSession}\nToken：本周项目代号` }],
        structuredContent: { password: '记录字段' },
      }).replace(secret, '\\u0066' + secret.slice(1))
      async function* openSse() {
        try {
          yield Buffer.from('event: message\r')
          yield Buffer.from(`\ndata: ${message.slice(0, 64)}`)
          yield Buffer.from(`${message.slice(64)}\r\n\r\n`)
          throw new Error('A stream must close as soon as the matched result is read')
        } finally { closed() }
      }
      wire.exchange.mockImplementationOnce(async (input, _limit, dispatch, read) => {
        expect(input.headers['mcp-session-id']).toBe(upstreamSession)
        dispatch()
        return read({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: openSse() })
      })
      const reply = await request(relay.url, { method: 'tools/call', params: { name: 'memo_search', arguments: {} }, headers: { 'mcp-session-id': session } })
      expect(reply).toMatchObject({ status: 200, headers: { 'content-type': 'text/event-stream' } })
      expect(reply.body).toContain('echo ‹已隐去› · ‹已隐去› · ‹已隐去›')
      expect(reply.body).not.toContain(secret)
      expect(reply.body).not.toContain(encoded)
      expect(reply.body).not.toContain(upstreamSession)
      expect(reply.body).toContain('Token：本周项目代号')
      expect(reply.body).toContain('"password":"记录字段"')
      expect(closed).toHaveBeenCalledOnce()
    } finally { lifetime.abort(); await relay.close() }
  })

  it.each([
    { credential: '7819923198', code: 7819923198, expectedCode: -32603, versions: undefined },
    { credential: '2081-11-19', code: -32022, expectedCode: -32022, versions: ['2081-11-19', '2026-07-28'] },
  ])('keeps a known credential out of protocol negotiation diagnostics ($expectedCode)', async ({ credential, code, expectedCode, versions }) => {
    const lifetime = new AbortController()
    const relay = await startConnectorMcpRelay({ connection, url, credential: async () => credential }, lifetime.signal)
    try {
      wire.exchange.mockImplementationOnce(async (_input, _limit, dispatch, read) => {
        dispatch()
        const error = { code, message: credential, ...(versions ? { data: { supported: versions, requested: credential } } : {}) }
        return read({ status: 400, headers: { 'content-type': 'application/json' },
          body: stream([JSON.stringify({ jsonrpc: '2.0', id: 1, error })]) })
      })
      const reply = await request(relay.url, { method: 'server/discover' })
      expect(reply.status).toBe(400)
      expect(reply.body).not.toContain(credential)
      expect(JSON.parse(reply.body).error).toEqual({ code: expectedCode, message: 'MCP request failed',
        ...(versions ? { data: { supported: ['2026-07-28'] } } : {}) })
    } finally { lifetime.abort(); await relay.close() }
  })

  it('revokes a call while the upstream address is being resolved', async () => {
    const lifetime = new AbortController()
    const relay = await startConnectorMcpRelay({ connection, url }, lifetime.signal)
    const beforeDispatch = vi.fn()
    const permit = relay.acquire({ tool: `mcp__${connection}__memo_search`, args: {}, signal: lifetime.signal,
      upstreamFingerprint: upstreamFingerprint('memo_search'), beforeDispatch, isCurrent: () => true })!
    wire.exchange.mockImplementationOnce(async (input, _limit, dispatch) => {
      expect(input.headers.authorization).toBeUndefined()
      lifetime.abort()
      expect(input.signal.aborted).toBe(true)
      dispatch()
      throw new Error('A revoked request must not be dispatched')
    })
    try {
      const call = { method: 'tools/call', params: { name: 'memo_search', arguments: {} } }
      expect((await request(relay.url, call)).status).toBe(502)
      expect(permit.sent()).toBe(false)
      expect(beforeDispatch).not.toHaveBeenCalled()
      expect((await request(relay.url, call)).status).toBe(404)
    } finally { lifetime.abort(); await relay.close() }
  })
})
