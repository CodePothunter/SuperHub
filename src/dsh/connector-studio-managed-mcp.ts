import { connectorFailure, ConnectorAuthorizationError } from './connector-recovery.ts'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { connectorHttpsUrl, type ConnectorMcpStatus } from '../core/connector-studio.ts'
import { CONNECTOR_TIMEOUT_MS, ConnectorExecutionError, connectorAbortable, type ConnectorMcpBridge } from './connector-studio-execution.ts'
import { assertConnectorPublicHost } from './connector-studio-http.ts'
import { startConnectorMcpRelay } from './connector-studio-mcp-relay.ts'
import type { HostContext, StudioMcpManager } from './ports.ts'
import { DSH_HOST } from './host-version.ts'

interface ManagedEntry {
  connection: string
  url: string
  credential?: () => Promise<string | undefined>
}

interface ManagedStatus { status: ConnectorMcpStatus; tools: string[]; problem?: string }
interface ManagedTool { name: string; results: 'status' | 'content'; description?: string; inputSchema?: unknown }

export interface ManagedConnectorMcp extends ConnectorMcpBridge {
  ensure(entry: ManagedEntry): Promise<void>
  awaitConnected?(connection: string, signal: AbortSignal): Promise<void>
  status(connection: string): ManagedStatus
  catalog(connection: string, query?: string): { connection: string; tools: ManagedTool[]; hasMore?: boolean } | undefined
  identifyUpstreamTool(connection: string, tool: string): { identity: string; upstreamFingerprint: string } | undefined
  scheduledDefinition?(connection: string, tool: string): { signature: string; readOnly?: boolean; description?: string; inputSchema: unknown } | undefined
  disconnect(connection: string): Promise<void> | void
  dispose(): Promise<void> | void
}

interface NativeFiber { await(): Promise<unknown>; dispose(): Promise<void> }
interface NativeManager extends StudioMcpManager {
  watch(signal: AbortSignal): AsyncIterable<ReturnType<StudioMcpManager['list']>>
  register(name: string, config: { transport: 'streamable-http'; url: string; startupTimeoutMs: number; toolCallTimeoutMs: number; reconnect: { maxAttempts: number } }): () => void
}
interface NativeContext {
  isolate(name: string): NativeContext
  plugin(plugin: unknown): NativeFiber
  provide(name: string, service: object): () => void
  get(name: 'mcpManager'): NativeManager | undefined
  get(name: 'profileContext'): { installAnchor: string } | undefined
}
interface NativeDefinition {
  name: string
  description?: string
  parameters?: unknown
  execute(args: unknown, execution: { name: string; callId: string; rootCallId: string; arguments: unknown; token: symbol; signal: AbortSignal }): Promise<unknown>
}
type NativeTool = {
  definition: NativeDefinition
  identity: string
  upstreamFingerprint: string
  acceptsArguments?: (args: unknown) => boolean
}
interface NativeArgumentSchemas {
  assertSupportedJsonSchema?: (schema: unknown) => void
  validateJsonSchemaValue?: (schema: unknown, value: unknown) => string[]
}
interface MountedEntry {
  source: ManagedEntry
  target: URL
  lifetime: AbortController
  tools: Map<string, NativeTool>
  ready: Promise<void>
  owner?: NativeFiber
  manager?: NativeManager
  relay?: Awaited<ReturnType<typeof startConnectorMcpRelay>>
}

async function loadNativeManager(scope: NativeContext) {
  const anchor = scope.get('profileContext')?.installAnchor
  if (!anchor || !isAbsolute(anchor)) return
  const installation = createRequire(anchor)
  const web = createRequire(installation.resolve('@deepseek-ai/dsh-web-app/package.json'))
  const manifest = web('@deepseek-ai/dsh-mcp-manager/package.json') as { version?: string }
  if (manifest.version !== DSH_HOST) return
  const entry = web.resolve('@deepseek-ai/dsh-mcp-manager')
  const loaded = await import(pathToFileURL(entry).href) as { default?: unknown }
  if (typeof loaded.default !== 'function') return
  const tools = createRequire(entry).resolve('@deepseek-ai/dsh-tools')
  const schemas = await import(pathToFileURL(tools).href) as NativeArgumentSchemas
  return { plugin: loaded.default, schemas }
}

function nativeArgumentValidator(schemas: NativeArgumentSchemas, schema: unknown): ((args: unknown) => boolean) | undefined {
  const { assertSupportedJsonSchema, validateJsonSchemaValue } = schemas
  if (!assertSupportedJsonSchema || !validateJsonSchemaValue) return
  try { assertSupportedJsonSchema(schema) } catch { return }
  // If rc.5 does not implement the provider's schema vocabulary, the MCP server validates the exact arguments.
  return args => validateJsonSchemaValue(schema, args).length === 0
}

const unavailable = '未能启动 DSH MCP 连接，请核对宿主状态并重新确认服务。'
const failed = '无法完成 MCP 连接和工具发现，请核对 HTTPS 地址、密钥和服务状态后重试。'

export async function createManagedConnectorMcp(ctx: HostContext): Promise<ManagedConnectorMcp | undefined> {
  // Resolve the class from the running Web host. Its plugins must share the host Cordis runtime.
  const root = ctx as unknown as NativeContext
  if (typeof root.isolate !== 'function' || typeof root.plugin !== 'function') return
  const native = await loadNativeManager(root).catch(() => undefined)
  if (!native) return
  const { plugin, schemas } = native

  const entries = new Map<string, MountedEntry>()
  const retirements = new Set<Promise<void>>()
  let stopped = false

  async function release(entry: MountedEntry) {
    entry.lifetime.abort()
    entry.tools.clear()
    await Promise.allSettled([entry.owner?.dispose(), entry.relay?.close()])
  }

  async function mount(entry: MountedEntry) {
    const signal = entry.lifetime.signal
    try {
      entry.relay = await startConnectorMcpRelay({ ...entry.source, url: entry.target }, signal)
      signal.throwIfAborted()
      const relayUrl = entry.relay.url
      // DSH 0.3's manager also provides its own `mcpClientHost`; keep it apart from the host's manager.
      const scope = root.isolate('tools').isolate('mcpManager').isolate('mcpClientHost').isolate('systemPrompt').isolate('mcpResources').isolate('attachments')
      entry.owner = scope.plugin({ name: 'chief-connector-mcp', async apply(inner: NativeContext) {
        await inner.plugin({ name: 'chief-connector-mcp-tools', apply(provider: NativeContext) {
          provider.provide('tools', { register(definition: NativeDefinition) {
            signal.throwIfAborted()
            if (entry.tools.has(definition.name)) throw new Error('Duplicate native MCP tool')
            const upstreamFingerprint = entry.relay?.toolFingerprint(definition.name)
            if (!upstreamFingerprint) throw new Error('Native MCP tool is absent from the verified discovery response')
            const tool = { definition, identity: randomUUID(), upstreamFingerprint,
              acceptsArguments: nativeArgumentValidator(schemas, definition.parameters),
            }
            entry.tools.set(definition.name, tool)
            return () => { if (entry.tools.get(definition.name) === tool) entry.tools.delete(definition.name) }
          } })
        } }).await()
        await inner.plugin(plugin).await()
        signal.throwIfAborted()
        const manager = inner.get('mcpManager')
        if (!manager) throw new Error('Private DSH MCP manager is unavailable')
        manager.register(entry.source.connection, { transport: 'streamable-http', url: relayUrl,
          startupTimeoutMs: CONNECTOR_TIMEOUT_MS, toolCallTimeoutMs: CONNECTOR_TIMEOUT_MS, reconnect: { maxAttempts: 3 } })
        entry.manager = manager
      } })
      await connectorAbortable(entry.owner.await(), AbortSignal.any([signal, AbortSignal.timeout(5_000)]))
    } catch {
      await release(entry)
      throw new ConnectorExecutionError(unavailable)
    }
  }

  function nativeStatus(entry: MountedEntry) {
    return entry.manager?.list().find(row => row.name === entry.source.connection && row.configured)?.status
  }

  function connected(entry: MountedEntry) {
    return !entry.lifetime.signal.aborted && nativeStatus(entry)?.state === 'connected'
  }

  function boundTool(connection: string, name: string) {
    const entry = entries.get(connection)
    if (entry && connected(entry)) return entry.tools.get(name)
  }

  function disconnect(connection: string) {
    const entry = entries.get(connection)
    if (!entry) return
    entries.delete(connection)
    const finish = Promise.allSettled([release(entry), entry.ready]).then(() => { retirements.delete(finish) })
    retirements.add(finish)
    return finish
  }

  return {
    async ensure(source) {
      if (stopped || !/^[A-Za-z0-9_-]{1,32}$/.test(source.connection)) throw new ConnectorExecutionError(unavailable)
      const target = connectorHttpsUrl(source.url)
      assertConnectorPublicHost(target)
      const previous = entries.get(source.connection)
      if (previous) {
        if (previous.target.href !== target.href) throw new ConnectorExecutionError('MCP 地址已变更，请重新确认连接。')
        return previous.ready
      }
      const entry: MountedEntry = { source, target, lifetime: new AbortController(), tools: new Map(), ready: Promise.resolve() }
      entries.set(source.connection, entry)
      return entry.ready = mount(entry)
    },
    async awaitConnected(connection, caller) {
      const entry = entries.get(connection)
      if (!entry) throw new ConnectorExecutionError(unavailable)
      const signal = AbortSignal.any([caller, entry.lifetime.signal, AbortSignal.timeout(CONNECTOR_TIMEOUT_MS)])
      await connectorAbortable(entry.ready, signal)
      signal.throwIfAborted()
      if (connected(entry)) return
      if (!entry.manager) throw new ConnectorExecutionError(unavailable)
      for await (const servers of entry.manager.watch(signal)) {
        const status = servers.find(server => server.name === connection && server.configured)?.status.state
        if (status === 'connected') return
        if (status === 'waiting-credentials' || entry.relay?.needsCredentials()) throw new ConnectorAuthorizationError('请核对 MCP 凭据和权限。')
        if (!status || status === 'failed') break
      }
      caller.throwIfAborted()
      throw new ConnectorExecutionError(failed)
    },
    status(connection) {
      const entry = entries.get(connection)
      if (!entry) return { status: 'disconnected', tools: [] }
      const state = nativeStatus(entry)?.state
      if (!entry.lifetime.signal.aborted && state === 'connected') return { status: 'connected', tools: [...entry.tools.keys()].slice(0, 35) }
      if (entry.lifetime.signal.aborted || state === 'failed' || state === 'waiting-credentials') {
        return { status: 'failed', tools: [], problem: entry.relay?.problem() ?? failed }
      }
      return { status: 'connecting', tools: [] }
    },
    catalog(connection, query) {
      const entry = entries.get(connection)
      if (!entry || !connected(entry)) return
      let remainingBytes = 16_384
      const matching = [...entry.tools.values()].filter(({ definition }) => !query ||
        definition.name.toLowerCase().includes(query) || (typeof definition.description === 'string' && definition.description.toLowerCase().includes(query)))
      const tools = matching.slice(0, 35).map(({ definition }): ManagedTool => {
        const { name, parameters, description } = definition
        const tool: ManagedTool = { name, results: 'content',
          ...(typeof description === 'string' && description ? { description: description.slice(0, 320).toWellFormed() } : {}) }
        const json = JSON.stringify(parameters)
        if (json === undefined) return tool
        const bytes = Buffer.byteLength(json)
        if (bytes <= 4_096 && bytes <= remainingBytes) {
          remainingBytes -= bytes
          tool.inputSchema = JSON.parse(json) as unknown
        }
        return tool
      })
      return { connection, tools, ...(matching.length > tools.length ? { hasMore: true } : {}) }
    },
    async identify(connection, tool) { return boundTool(connection, tool)?.identity },
    identifyUpstreamTool(connection, tool) {
      const bound = boundTool(connection, tool)
      if (bound) return { identity: bound.identity, upstreamFingerprint: bound.upstreamFingerprint }
    },
    scheduledDefinition(connection, name) {
      const native = boundTool(connection, name)
      const definition = entries.get(connection)?.relay?.scheduledDefinition(name)
      if (!native || !definition || !native.definition.parameters) return
      return {signature:definition.signature, readOnly:definition.readOnly, description:native.definition.description,
        inputSchema:native.definition.parameters}
    },
    canReturnContent(connection, tool) { return !!boundTool(connection, tool) },
    async invoke(input) {
      const entry = entries.get(input.connection)
      const tool = boundTool(input.connection, input.tool)
      if (!entry || !tool || input.identity !== tool.identity || !entry.relay) {
        throw new ConnectorExecutionError('已确认的 MCP 工具已变更，请核对连接并重新授权。')
      }
      const signal = AbortSignal.any([input.signal, entry.lifetime.signal])
      signal.throwIfAborted()
      if (tool.acceptsArguments?.(input.args) === false) {
        throw new ConnectorExecutionError('调用参数不符合此 MCP 工具声明的结构。')
      }
      const isCurrent = () => boundTool(input.connection, input.tool) === tool
      const permit = entry.relay.acquire({ ...input, signal, isCurrent, inputSchema: tool.definition.parameters,
        upstreamFingerprint: tool.upstreamFingerprint })
      if (!permit) throw new ConnectorExecutionError('该 MCP 连接已有操作在执行，请稍后重试。')
      try {
        const callId = randomUUID()
        const result = await connectorAbortable(tool.definition.execute(input.args, {
          name: input.tool, callId, rootCallId: callId, arguments: input.args, signal, token: Symbol(),
        }), signal)
        signal.throwIfAborted()
        const reply = result as { content?: unknown; structuredContent?: unknown; isError?: unknown } | undefined
        if (!permit.sent() || !isCurrent() || !Array.isArray(reply?.content) || reply?.isError === true) {
          throw new Error('MCP result does not confirm success for the active tool')
        }
        if (!input.includeContent) return { data: null }
        // The private relay redacts the credential used for this exact request before rc.5 receives this result.
        return { data: { content: reply.content, structuredContent: reply.structuredContent }, sensitive: [] }
      } catch (error) {
        signal.throwIfAborted()
        if (permit.denied() || connectorFailure(error) === 'authorization') throw new ConnectorAuthorizationError('请核对 MCP 凭据和权限。')
        if (connectorFailure(error) === 'timeout') throw new DOMException('MCP 请求超时','TimeoutError')
        throw new ConnectorExecutionError('MCP 业务调用未取得成功结果，请核对服务状态和操作范围。')
      } finally { permit.release() }
    },
    disconnect,
    async dispose() {
      stopped = true
      for (const connection of entries.keys()) disconnect(connection)
      await Promise.all(retirements)
    },
  }
}
