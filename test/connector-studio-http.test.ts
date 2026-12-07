import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import type { RequestOptions } from 'node:https'
import { PassThrough } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { connectorPublicExchange, connectorPublicRequest } from '../src/dsh/connector-studio-http.ts'

const network = vi.hoisted(() => ({
  lookup: vi.fn<() => Promise<{ address: string; family: number }[]>>(),
  request: vi.fn<(options: RequestOptions, onResponse: (response: IncomingMessage) => void) => EventEmitter>(),
}))

vi.mock('node:dns/promises', async load => ({ ...await load<typeof import('node:dns/promises')>(), lookup: network.lookup }))
vi.mock('node:https', async load => ({ ...await load<typeof import('node:https')>(), request: network.request }))

function upstream(statusCode: number, headers: IncomingMessage['headers'] = {}) {
  const message = Object.assign(new PassThrough(), { statusCode, headers })
  network.request.mockImplementationOnce((_options, accept) => Object.assign(new EventEmitter(), {
    end() { accept(message as unknown as IncomingMessage) },
  }))
  return message
}

function request(signal = new AbortController().signal) {
  return { url: new URL('https://example.com:9443/exact?a=b'), method: 'POST' as const, headers: { authorization: 'Bearer fixture' }, body: '{}', signal }
}

const publicIp = { address: '93.184.216.34', family: 4 }

describe('pinned connector HTTPS exchange', () => {
  beforeEach(() => {
    network.lookup.mockReset().mockResolvedValue([publicIp])
    network.request.mockReset()
  })

  it('rejects a mixed DNS answer and an aborted lookup before dispatch', async () => {
    const before = vi.fn()
    network.lookup.mockResolvedValueOnce([publicIp, { address: '127.0.0.1', family: 4 }])
    await expect(connectorPublicRequest(request(), 128, before)).rejects.toThrow('公开的 HTTPS')
    const life = new AbortController()
    let completeLookup: (value: [typeof publicIp]) => void = () => undefined
    network.lookup.mockReturnValueOnce(new Promise(resolve => { completeLookup = resolve }))
    const pending = connectorPublicRequest(request(life.signal), 128, before)
    life.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    completeLookup([publicIp])
    expect(before).not.toHaveBeenCalled()
    expect(network.request).not.toHaveBeenCalled()
  })

  it('pins the dial, preserves the approved HTTPS hostname, and declines a redirect body', async () => {
    const before = vi.fn()
    const message = upstream(302, { location: 'https://elsewhere.invalid/no', 'content-type': 'text/plain' })
    message.end('private upstream redirect text')
    await expect(connectorPublicRequest(request(), 128, before)).resolves.toEqual({ status: 302, body: '', contentType: 'text/plain' })
    expect(before).toHaveBeenCalledOnce()
    expect(network.request).toHaveBeenCalledOnce()
    expect(network.request.mock.calls[0]?.[0]).toMatchObject({ hostname: publicIp.address, family: 4, port: '9443',
      path: '/exact?a=b', headers: { host: 'example.com:9443', authorization: 'Bearer fixture', 'accept-encoding': 'identity', 'content-length': 2 },
      servername: 'example.com', rejectUnauthorized: true, agent: false })
    await vi.waitFor(() => expect(message.destroyed).toBe(true))
  })

  it('bounds chunked bodies and closes an SSE response when its consumer returns', async () => {
    const tooLarge = upstream(200, { 'content-type': 'application/json' })
    tooLarge.end('oversized reply')
    await expect(connectorPublicRequest(request(), 4, () => {})).rejects.toThrow('超过读取上限')
    await vi.waitFor(() => expect(tooLarge.destroyed).toBe(true))

    const sse = upstream(200, { 'content-type': 'text/event-stream' })
    sse.write('data: completed\n\n')
    const first = await connectorPublicExchange(request(), 64, () => {}, async ({ body }) => {
      for await (const chunk of body) return chunk.toString('utf8')
    })
    expect(first).toBe('data: completed\n\n')
    await vi.waitFor(() => expect(sse.destroyed).toBe(true))
  })
})
