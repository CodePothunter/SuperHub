import { lookup } from 'node:dns/promises'
import { addAbortListener } from 'node:events'
import { readFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { checkServerIdentity } from 'node:tls'
import type { ConnectorHttpMethod } from '../core/connector-studio.ts'

export interface ConnectorHttpRequest {
  url: URL
  method: ConnectorHttpMethod
  headers: Record<string, string>
  body?: string
  signal: AbortSignal
}

export interface ConnectorHttpResponse {
  status: number
  body: string
  contentType?: string
}

interface ConnectorPublicResponse {
  status: number
  headers: IncomingMessage['headers']
  body: AsyncIterable<Buffer>
}

const reservedV4 = new BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) reservedV4.addSubnet(address, bits, 'ipv4')

const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const reservedV6 = new BlockList()
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  reservedV6.addSubnet(address, bits, 'ipv6')
}

export class ConnectorPublicHttpError extends Error {}

const blockedTarget = () => new ConnectorPublicHttpError('只允许连接公开的 HTTPS 服务。')
const hostName = (url: URL) => url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')

function publicAddress(address: string, family: number, own?: BlockList): boolean {
  if (family === 4) return isIP(address) === 4 && !reservedV4.check(address, 'ipv4') && !own?.check(address, 'ipv4')
  return family === 6 && isIP(address) === 6 && globalV6.check(address, 'ipv6') && !reservedV6.check(address, 'ipv6') && !own?.check(address, 'ipv6')
}

function localAddresses(): BlockList {
  const own = new BlockList()
  try {
    for (const interfaces of Object.values(networkInterfaces())) {
      for (const item of interfaces ?? []) own.addAddress(item.address, item.family === 'IPv6' ? 'ipv6' : 'ipv4')
    }
    return own
  } catch {
    // When a Linux sandbox blocks netlink, the same namespace exposes its local route table in procfs.
    if (process.platform !== 'linux') throw new ConnectorPublicHttpError('暂时无法核实服务地址的网络范围。')
  }
  try {
    const routes = readFileSync('/proc/net/fib_trie', 'utf8')
    for (const match of routes.matchAll(/^[^\r\n]*\|--[ \t]+(\d+(?:\.\d+){3})\r?\n[ \t]+\/32 host LOCAL/gm)) {
      own.addAddress(match[1]!, 'ipv4')
    }
    let ipv6 = ''
    try { ipv6 = readFileSync('/proc/net/if_inet6', 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    for (const match of ipv6.matchAll(/^([a-f0-9]{32})[ \t]/gm)) {
      own.addAddress(match[1]!.match(/.{4}/g)!.join(':'), 'ipv6')
    }
  } catch {
    throw new ConnectorPublicHttpError('暂时无法核实服务地址的网络范围。')
  }
  return own
}

export function assertConnectorPublicHost(url: URL): void {
  const host = hostName(url)
  if (!host || url.protocol !== 'https:' || url.username || url.password || url.hash) throw blockedTarget()
  const family = isIP(host)
  if (family) {
    if (!publicAddress(host, family)) throw blockedTarget()
    return
  }
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i.test(host)
    || /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa|test|invalid)$/i.test(host)) throw blockedTarget()
}

async function resolvePublicHost(host: string, signal: AbortSignal) {
  let listener: Disposable | undefined
  try {
    const aborted = new Promise<never>((_resolve, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason))
    })
    return await Promise.race([lookup(`${host}.`, { all: true, order: 'ipv4first' }), aborted])
  } finally { listener?.[Symbol.dispose]() }
}

/** Resolve and verify every candidate first, then dial a verified address without resolving again. */
async function pinPublicAddress(url: URL, signal: AbortSignal) {
  assertConnectorPublicHost(url)
  signal.throwIfAborted()
  const host = hostName(url)
  const literal = isIP(host)
  let addresses: { address: string; family: number }[]
  try { addresses = literal ? [{ address: host, family: literal }] : await resolvePublicHost(host, signal) }
  catch {
    signal.throwIfAborted()
    throw new ConnectorPublicHttpError('无法解析该服务地址。')
  }
  signal.throwIfAborted()
  const own = localAddresses()
  const selected = addresses[0]
  if (!selected || addresses.some(({ address, family }) => !publicAddress(address, family, own))) throw blockedTarget()
  return { host, ...selected }
}

async function* publicBody(response: IncomingMessage, limit: number): AsyncIterable<Buffer> {
  let size = 0
  try {
    for await (const chunk of response.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      size += chunk.length
      if (size > limit) throw new ConnectorPublicHttpError('服务返回的内容超过读取上限。')
      yield chunk
    }
  } catch (error) {
    if (error instanceof ConnectorPublicHttpError) throw error
    throw new ConnectorPublicHttpError('未完整收到服务的响应。')
  }
}

/** No redirects, OS proxy, ambient authentication, or connection reuse. TLS still checks the approved hostname. */
export async function connectorPublicExchange<Result>(input: ConnectorHttpRequest, limit: number, beforeDispatch: () => void,
  read: (response: ConnectorPublicResponse) => Promise<Result>, includeBadRequest = false): Promise<Result> {
  const { url, signal } = input
  const { host, address, family } = await pinPublicAddress(url, signal)
  signal.throwIfAborted()
  beforeDispatch()
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: address, family, port: url.port || 443, method: input.method,
      path: url.pathname + url.search,
      headers: { ...input.headers, host: url.host, 'accept-encoding': 'identity',
        ...(input.body === undefined ? {} : { 'content-length': Buffer.byteLength(input.body) }) },
      servername: isIP(host) ? '' : host, checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert),
      rejectUnauthorized: true, agent: false, signal,
    }, response => {
      const status = response.statusCode ?? 0
      // Only the MCP negotiation probe can read a bounded HTTP 400 protocol envelope.
      const readable = (status >= 200 && status <= 299) || (includeBadRequest && status === 400)
      const encoding = response.headers['content-encoding']?.toLowerCase()
      const declared = Number(response.headers['content-length'])
      if (readable && ((encoding && encoding !== 'identity') || declared > limit)) {
        response.destroy()
        reject(new ConnectorPublicHttpError('服务返回的内容过大或编码不受支持。'))
        return
      }
      const body = publicBody(response, readable ? limit : 0)
      void read({ status, headers: response.headers, body: readable ? body : (async function* () {})() }).then(resolve, reject).finally(() => response.destroy())
    })
    req.once('error', () => reject(new ConnectorPublicHttpError('未能完成与服务的 HTTPS 请求。')))
    req.end(input.body)
  })
}

export function connectorPublicRequest(input: ConnectorHttpRequest, limit: number, beforeDispatch: () => void): Promise<ConnectorHttpResponse> {
  return connectorPublicExchange(input, limit, beforeDispatch, async ({ status, headers, body }) => {
    const chunks: Buffer[] = []
    for await (const chunk of body) chunks.push(chunk)
    return { status, contentType: headers['content-type'], body: Buffer.concat(chunks).toString('utf8') }
  })
}
