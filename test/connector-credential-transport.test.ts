import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { credentialTransport } from '../src/dsh/connector-studio-routes.ts'

function request(headers: Record<string, string>, socket: { remoteAddress?: string; localAddress?: string; localPort?: number; encrypted?: boolean }) {
  return { headers, socket: { localAddress: '127.0.0.1', localPort: 50388, ...socket } } as unknown as IncomingMessage
}

const proxied = { host: 'superhub.example.test', 'x-forwarded-proto': 'https' }

describe('credentialTransport', () => {
  it('accepts HTTPS terminated by a reverse proxy on this machine', () => {
    const peer = { remoteAddress: '127.0.0.1' }
    expect(credentialTransport(request(proxied, peer))).toBe(true)
    expect(credentialTransport(request({ ...proxied, origin: 'https://superhub.example.test' }, peer), true)).toBe(true)
    expect(credentialTransport(request(proxied, peer), true)).toBe(false)
    expect(credentialTransport(request({ ...proxied, origin: 'https://evil.example.test' }, peer), true)).toBe(false)
  })

  it('ignores a forwarded HTTPS claim from a remote peer or for plain HTTP', () => {
    expect(credentialTransport(request({ ...proxied, origin: 'https://superhub.example.test' }, { remoteAddress: '203.0.113.9', localAddress: '10.0.0.3' }), true)).toBe(false)
    expect(credentialTransport(request({ host: 'superhub.example.test', 'x-forwarded-proto': 'http' }, { remoteAddress: '127.0.0.1' }))).toBe(false)
    expect(credentialTransport(request({ host: 'superhub.example.test' }, { remoteAddress: '127.0.0.1' }))).toBe(false)
  })

  it('keeps direct TLS and same-machine localhost pages working', () => {
    expect(credentialTransport(request({ host: 'anything' }, { remoteAddress: '203.0.113.9', encrypted: true }), true)).toBe(true)
    expect(credentialTransport(request({ host: '127.0.0.1:50388', origin: 'http://127.0.0.1:50388' }, { remoteAddress: '127.0.0.1' }), true)).toBe(true)
  })
})
