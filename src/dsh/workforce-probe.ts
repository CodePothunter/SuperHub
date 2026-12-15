/**
 * 节点加入前试连中心。只发一个不带凭据的轮询：不消耗邀请码，中心按协议回 426（缺少凭据），
 * 由此确认地址、证书和反向代理都通到了 SuperHub 的节点接口。原因只用固定文案，不回显地址或底层报错。
 */
import { WORKFORCE_UPGRADE } from './workforce-protocol.ts'

const PROBE_TIMEOUT_MS = 10_000

const CERTIFICATE = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID'])

/** 试连失败：文案可以直接给主人看。 */
export class CenterUnreachable extends Error {
  readonly status = 422
}

function codeOf(error: unknown): string | undefined {
  // undici 把底层错误放在 cause 里，偶尔再包一层
  for (let current = error, depth = 0; current && depth < 4; current = (current as {cause?: unknown}).cause, depth++) {
    const code = (current as {code?: unknown}).code
    if (typeof code === 'string' && code !== 'UND_ERR_SOCKET') return code
  }
}

export function transportIssue(error: unknown): string {
  if ((error as {name?: unknown})?.name === 'TimeoutError') return '连接中心超时，请检查中心地址和网络'
  const code = codeOf(error)
  if (code && CERTIFICATE.has(code)) return '中心的 HTTPS 证书不受信任（自签名、过期或与地址不符）。请在中心用有正式证书的域名重新生成邀请码'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '找不到中心地址，请检查邀请码里的域名'
  if (code === 'ECONNREFUSED') return '中心地址拒绝连接，请检查端口和中心服务是否开着'
  if (code === 'ECONNRESET' || code === 'EPROTO' || code === 'ERR_SSL_WRONG_VERSION_NUMBER') return '与中心的 HTTPS 连接被中断，请确认地址和端口提供的是 HTTPS'
  return '暂时无法连接中心，请检查网络和中心地址'
}

export function responseIssue(status: number, code?: unknown): string | undefined {
  if (status === 426 && code === WORKFORCE_UPGRADE) return
  if (status === 401) return '这个地址要求登录，没有把工作节点请求交给 SuperHub。请把中心升级到最新版，或换用中心的网页入口地址'
  if (status === 403) return '这个地址拒绝了工作节点请求，请检查中心地址或反向代理设置'
  if (status === 404) return '这个地址上没有找到 SuperHub 中心，请检查邀请码里的地址'
  if (status === 503) return '中心还没就绪，请稍后再试'
  if (status >= 300 && status < 400) return '这个地址发生了跳转，请在中心填写跳转后的 HTTPS 地址重新生成邀请码'
  return `中心没有按预期回应（HTTP ${status}），请检查中心版本和反向代理设置`
}

/** 通过返回；不通时抛出 CenterUnreachable。 */
export async function probeCenter(url: string, request: typeof fetch = fetch): Promise<void> {
  let response: Response
  try {
    response = await request(url + '/chief/api/workforce/poll', {method: 'POST', redirect: 'manual',
      headers: {'x-chief-request': '1'}, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)})
  } catch (error) { throw new CenterUnreachable(transportIssue(error)) }
  const body = await response.json().catch(() => undefined) as {code?: unknown} | undefined
  const issue = responseIssue(response.status, body?.code)
  if (issue) throw new CenterUnreachable(issue)
}
