import { randomUUID } from 'node:crypto'
import { ConnectorExecutionError, type ConnectorMcpRequest } from './connector-studio-execution.ts'
import type { HostContext } from './ports.ts'

const connectionPattern = /^[A-Za-z0-9_-]{1,32}$/
const toolPattern = /^[A-Za-z0-9_-]{1,64}$/
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string,unknown> : undefined

/** A bridge to the account on a live, host-managed MCP connection. The studio creates no global MCP entries. */
export function connectorMcp(ctx:HostContext) {
  const definitions = new WeakMap<object,string>()
  const status = (connection:string) => ctx.get('mcpManager')?.list().find(row => row.name === connection && row.configured && row.status.state === 'connected')?.status
  function boundTool(connection:string, tool:string) {
    if (!connectionPattern.test(connection) || !toolPattern.test(tool) || !tool.startsWith(`mcp__${connection}__`)) return
    const connected = status(connection)
    const definition = ctx.tools.get?.(tool)
    if (!connected || !definition) return
    let generation = definitions.get(definition)
    if (!generation) { generation = randomUUID(); definitions.set(definition,generation) }
    return `${connected.connectedAt ?? ''}:${generation}`
  }
  function canProject(connection:string, tool:string) {
    if (!boundTool(connection,tool)) return false
    const entry = ctx.get('mcpManager')?.config?.servers.get()[connection]
    if (!entry || entry.transport !== 'streamable-http' || !entry.url || Object.keys(entry.headers ?? {}).length) return false
    const target = URL.parse(entry.url)
    // For plugin or stdio accounts the bridge cannot identify the upstream credential or reliably mask an echo.
    return !!target && !target.username && !target.password && !target.search && !entry.url.includes('${')
  }
  return {
    async identify(connection:string,tool:string) { return boundTool(connection,tool) },
    canProject,
    async invoke({connection,tool,args,identity,signal,beforeDispatch}:ConnectorMcpRequest) {
      if (!ctx.tools.execute || identity !== boundTool(connection,tool)) throw new ConnectorExecutionError('原 MCP 连接已变更，请确认账号后重新授权。')
      const call = {type:'tool-call' as const,id:randomUUID(),name:tool,arguments:JSON.stringify(args)}
      signal.throwIfAborted()
      beforeDispatch()
      const batch = await ctx.tools.execute({signal,calls:[call]})
      signal.throwIfAborted()
      if (identity !== boundTool(connection,tool)) throw new ConnectorExecutionError('MCP 连接在执行时已变化。')
      const response = batch.results[0]?.result
      if (!response || response.isError) throw new Error('MCP 业务调用失败，请检查原连接。')
      if (!canProject(connection,tool)) return {data:null}
      const value = record(response.value)
      if (value?.structuredContent !== undefined) return {data:value.structuredContent,sensitive:[]}
      if (Array.isArray(value?.content)) {
        const blocks = value.content.map(record).filter(block => block?.type === 'text' && typeof block.text === 'string')
        if (blocks.length === 1 && typeof blocks[0]?.text === 'string' && blocks[0].text.length < 512_000) {
          try { return {data:JSON.parse(blocks[0].text) as unknown,sensitive:[]} } catch { /* Text replies are not structured rows. */ }
        }
      }
      return {data:null}
    },
    async catalog() {
      const connections = ctx.get('mcpManager')?.list() ?? []
      const names = (ctx.tools.schemas?.() ?? []).map(tool => tool.name)
      return {connections:connections.filter(row => row.configured && row.status.state === 'connected' && connectionPattern.test(row.name))
        .slice(0,16).map(({name}) => ({connection:name,tools:names.filter(tool => !!boundTool(name,tool)).slice(0,35)
          .map(tool => ({name:tool,results:canProject(name,tool) ? 'selected-fields' : 'status'}))}))}
    },
  }
}
