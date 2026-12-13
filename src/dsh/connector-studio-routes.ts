import type { IncomingMessage } from 'node:http'
import type { TLSSocket } from 'node:tls'
import type { ConnectorNative } from './connector-studio-native.ts'
import type { ConnectorStudioStore } from './connector-studio-store.ts'
import { json, type Route } from './http.ts'
import { workspaceError } from './superhub-goals.ts'

function field(value:unknown, message:string) {
  if (typeof value !== 'string' || !value) return workspaceError(400,message)
  return value
}

function authorizationRevision(value:unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return workspaceError(400,'请重新读取当前方案和授权范围。')
  return value
}

function mcpFields(body: Record<string,unknown>, ...fields: string[]) {
  if (Object.keys(body).some(key => !['scope','requestId','authorizationRevision',...fields].includes(key))) {
    return workspaceError(400,'请从表单确认 MCP 服务。密钥原文应由密钥区提交。')
  }
}

/**
 * Plain HTTP on the separate LAN port can carry approved actions and aliases. The write-only form requires a secure hop:
 * TLS on this socket, a same-machine localhost page, or HTTPS terminated by a reverse proxy on this machine.
 */
export function credentialTransport(request:IncomingMessage | undefined, writing = false) {
  if ((request?.socket as TLSSocket | undefined)?.encrypted === true) return true
  const loopbacks = ['127.0.0.1','::1','::ffff:127.0.0.1']
  const socket = request?.socket
  if (!socket || !loopbacks.includes(socket.remoteAddress ?? '') || !loopbacks.includes(socket.localAddress ?? '')) return false
  // Only a loopback peer (the local proxy) may claim HTTPS; remote clients cannot reach this branch to spoof the header.
  if (request.headers['x-forwarded-proto'] === 'https') {
    const proxied = URL.parse(`https://${request.headers.host ?? ''}`)
    if (!proxied?.hostname) return false
    return !writing || request.headers.origin === proxied.origin
  }
  const address = URL.parse(`http://${request.headers.host ?? ''}`)
  if (!address || !['localhost','127.0.0.1','[::1]'].includes(address.hostname) || Number(address.port || 80) !== socket.localPort) return false
  return !writing || request.headers.origin === address.origin
}

export function connectorStudioRoutes(scope:string, store:ConnectorStudioStore,
  native:Pick<ConnectorNative,'available'|'detail'|'submit'> & Partial<Pick<ConnectorNative,'skillOptions'|'connectSkill'>>):Route {
  return async ({method,seg,url,body,owner,request},res) => {
    if (seg[0] !== 'v2' || (seg[1] !== 'connectors' && seg[1] !== 'connector-keys')) return false
    if (owner !== true) return workspaceError(403,'请用主人的连接打开链接器。')
    if (url.searchParams.get('scope') !== scope || body.scope !== undefined && body.scope !== scope) return workspaceError(409,'第二大脑已切换，请重新打开。')
    const ok = (data:object) => {json(res,200,{...data,scope});return true}
    const [, area, id, action] = seg
    if (seg.length > 4) return false
    if (method === 'GET') {
      if (area === 'connector-keys' && !id) return ok({keys:await store.keys(),available:store.credentialsAvailable,secure:credentialTransport(request)})
      if (area === 'connectors' && !id) return ok({connectors:store.list(),available:native.available})
      if (area === 'connectors' && id && action === 'skills' && native.skillOptions) return ok(await native.skillOptions(id))
      if (area === 'connectors' && id && !action) {
        const [detail,mcp] = await Promise.all([native.detail(id),store.mcpSetup(id)])
        return ok({connector:store.view(id),...detail,mcp})
      }
      return false
    }
    const requestId = field(body.requestId,'请提供请求标识。')
    if (area === 'connector-keys') {
      if (!id || action === 'replace') {
        if (!credentialTransport(request,true)) return workspaceError(403,'请从本机 DSH 或直接使用 HTTPS 的页面录入密钥。')
        const value = field(body.value,'请填写密钥。')
        const key = id ? await store.replaceKey(id,requestId,value) : await store.createKey(requestId,field(body.label,'请为密钥命名。'),value)
        return ok({key})
      }
      if (action === 'delete') return ok({keys:await store.deleteKey(id,requestId)})
      return false
    }
    if (!id || action === 'messages') {
      if (!native.available) return workspaceError(503,'请使用启用了制作会话的 DSH 0.2.2-rc.5 Web。')
      const text = field(body.text,'请填写你想连接的服务和用途。')
      if (!id && body.context !== undefined && body.context !== 'calendar') return workspaceError(400,'链接器入口无效。')
      let mcpCall: {tool:string;arguments:unknown} | undefined
      if (body.mcpCall !== undefined) {
        if (!id || !body.mcpCall || typeof body.mcpCall !== 'object' || Array.isArray(body.mcpCall)) return workspaceError(400,'工具使用范围无效。')
        const call = body.mcpCall as Record<string,unknown>
        if (Object.keys(call).some(key => key !== 'tool' && key !== 'arguments')) return workspaceError(400,'工具使用范围无效。')
        mcpCall = {tool:field(call.tool,'请选择要调用的 MCP 工具。'),arguments:call.arguments ?? {}}
      }
      const connector = id ? await store.appendOwnerMessage(id,requestId,text,mcpCall)
        : await store.create(requestId,text,body.context === 'calendar' ? 'calendar' : undefined)
      native.submit(connector.id)
      return ok({connector})
    }
    if (action === 'mcp' || action === 'disconnect-mcp') {
      const revision = authorizationRevision(body.authorizationRevision)
      if (action === 'mcp') {
        mcpFields(body,'name','url','authentication','keyId')
        await store.registerMcp(id,requestId,revision,body)
      } else {
        mcpFields(body)
        store.disconnectMcp(id,requestId,revision)
      }
      const mcp = await store.mcpSetup(id)
      return ok({connector:store.view(id),mcp})
    }
    if ((action === 'skills' || action === 'disconnect-skill') && native.connectSkill) {
      const revision = authorizationRevision(body.authorizationRevision)
      if (action === 'skills') {
        mcpFields(body,'name','selection')
        await native.connectSkill(id,requestId,revision,{
          name:field(body.name,'请选择 DSH Skill。'),
          selection:field(body.selection,'请重新读取 DSH Skill 目录。'),
        })
      } else {
        mcpFields(body)
        await native.connectSkill(id,requestId,revision)
      }
      return ok({connector:store.view(id)})
    }
    if (action === 'authorization') {
      return ok({connector:await store.authorize(id,requestId,field(body.version,'请选择要授权的方案。'),
        body.keyId === undefined ? undefined : field(body.keyId,'请选择有效的密钥。'),authorizationRevision(body.authorizationRevision))})
    }
    if (action === 'unbind') return ok({connector:store.unbind(id,requestId,body.keyId === undefined ? undefined : field(body.keyId,'请选择有效的密钥。'))})
    if (action === 'disable') return ok({connector:store.disable(id,requestId)})
    if (action === 'runs' && typeof body.trial === 'boolean') {
      const receipt = await store.run(id,requestId,field(body.version,'请选择要执行的方案。'),body.trial,authorizationRevision(body.authorizationRevision))
      return ok({connector:store.view(id),receipt})
    }
    if (action === 'reconcile' && (body.outcome === 'applied' || body.outcome === 'not-applied')) {
      const receipt = store.reconcileWrite(id,requestId,field(body.runId,'请选择待核对的回执。'),body.outcome)
      return ok({connector:store.view(id),receipt})
    }
    return false
  }
}
