import {createServer} from 'node:net'
import {expect, it} from 'vitest'
import {CenterUnreachable, probeCenter} from '../src/dsh/workforce-probe.ts'

const answer = (status: number, body?: object) => (async () => new Response(body ? JSON.stringify(body) : null, {status})) as unknown as typeof fetch
const failing = (cause: object) => (async () => { throw new TypeError('fetch failed', {cause}) }) as unknown as typeof fetch
const reason = async (request: typeof fetch, url = 'https://hub.example.test') => {
  try { await probeCenter(url, request); return 'ok' } catch (error) {
    expect(error).toBeInstanceOf(CenterUnreachable)
    expect((error as CenterUnreachable).status).toBe(422)
    return (error as Error).message
  }
}

it('accepts only the center answer to an unauthenticated poll', async () => {
  const seen: string[] = []
  const request = (async (url: string, init: RequestInit) => {
    seen.push(url)
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('authorization')).toBeNull()
    return Response.json({code:'workforce-upgrade'}, {status:426})
  }) as unknown as typeof fetch
  expect(await reason(request, 'https://hub.example.test:8443')).toBe('ok')
  expect(seen).toEqual(['https://hub.example.test:8443/chief/api/workforce/poll'])
  expect(await reason(answer(426))).toMatch(/没有按预期回应/)
})

it('names the transport failure without echoing the address or the raw error', async () => {
  expect(await reason(failing({code:'DEPTH_ZERO_SELF_SIGNED_CERT'}))).toMatch(/证书不受信任/)
  expect(await reason(failing({code:'ERR_TLS_CERT_ALTNAME_INVALID'}))).toMatch(/证书不受信任/)
  expect(await reason(failing({cause:{code:'ENOTFOUND'}}))).toMatch(/找不到中心地址/)
  expect(await reason((async () => { throw Object.assign(new Error('x'), {name:'TimeoutError'}) }) as unknown as typeof fetch)).toMatch(/超时/)
  expect(await reason(failing({code:'SOMETHING_ELSE', message:'https://hub.example.test secret'}))).not.toMatch(/hub\.example|secret/)
  // A real refused connection, through the platform fetch: a port that was just released
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const {port} = server.address() as {port: number}
  await new Promise(resolve => server.close(resolve))
  expect(await reason(fetch, `http://127.0.0.1:${port}`)).toMatch(/拒绝连接/)
})

it('explains an address that does not hand node requests to SuperHub', async () => {
  expect(await reason(answer(401))).toMatch(/要求登录/)
  expect(await reason(answer(403))).toMatch(/拒绝了工作节点请求/)
  expect(await reason(answer(404))).toMatch(/没有找到 SuperHub/)
  expect(await reason(answer(503))).toMatch(/还没就绪/)
  expect(await reason(answer(302))).toMatch(/跳转/)
})
