import { connectorMcpArguments } from '../core/connector-studio.ts'
import { IMPORT_MAX } from '../core/onboarding.ts'
import { connectorAbortable, type readConnectorMcpContent } from './connector-studio-execution.ts'
import type { ConnectorNative } from './connector-studio-native.ts'
import type { ConnectorStudioStore } from './connector-studio-store.ts'
import type { SessionEventLike } from './ports.ts'
import { workspaceError, workspaceFingerprint } from './superhub-goals.ts'

export interface LiaisonConnectorTurn { sessionId: string; requestId: string }
export const PRIVATE_CONNECTOR_RESULT = 'dsh-chief/private-connector-result'

export function hasPrivateConnectorResult(events: readonly SessionEventLike[]): boolean {
  return events.some(event => event.type === 'tool/result' &&
    (event.data as {meta?: Record<string, unknown>} | undefined)?.meta?.[PRIVATE_CONNECTOR_RESULT] === true)
}

export interface LiaisonConnectorEvidence {
  connectorId: string
  receiptId: string
  service: string
  tool: string
  at: string
  text: string
  ownerRequest?: string
}

interface LiaisonConnectorCall {
  connectorId: string
  connection: string
  tool: string
  args: unknown
  turn: LiaisonConnectorTurn
}

interface RetainedEvidence {
  turn: LiaisonConnectorTurn
  connection: string
  source: Omit<LiaisonConnectorEvidence, 'text'>
  text?: string
  issue?: 'empty' | 'too-large'
}

const MAX_EVIDENCE = 16
const changed = '链接器已更改或撤销，请重新查询已启用的链接器。'

export function connectorResultText(result: ReturnType<typeof readConnectorMcpContent>): string {
  const paragraphs = result.content.flatMap(block => {
    if (!block || typeof block !== 'object' || Array.isArray(block) || block.type !== 'text' || typeof block.text !== 'string' || !block.text.trim()) return []
    return [block.text]
  })
  const structure = result.structuredContent
  if (structure != null) {
    const serialized = typeof structure === 'string' ? structure : JSON.stringify(structure, null, 2)
    const fingerprint = workspaceFingerprint(structure)
    const alreadyIncluded = paragraphs.some(text => {
      if (text === serialized) return true
      if (typeof structure !== 'object') return false
      try { return workspaceFingerprint(JSON.parse(text)) === fingerprint }
      catch { return false }
    })
    if (!alreadyIncluded) paragraphs.push(serialized)
  }
  return paragraphs.join('\n\n')
}

/** Bridge for an already authenticated owner turn. Authorization, credentials, and execution remain in the studio store. */
export function createLiaisonConnectors(store: ConnectorStudioStore, native: Pick<ConnectorNative, 'loadAttachedSkill'>,
  localDate: () => { today: string; timeZone: string }) {
  const receipts = new Map<string, RetainedEvidence>()

  function approved(id: string, expected?: string) {
    const connector = store.approvedConnector(id)
    if (!connector?.mcp || expected !== undefined && expected !== connector.mcp.connection) return workspaceError(409, changed)
    return { name: connector.name, ...connector.mcp }
  }

  async function checked<T>(value: T, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    const matches = store.knownSecretIn(JSON.stringify(value))
    if (await (signal ? connectorAbortable(matches, signal) : matches)) {
      return workspaceError(409, '链接器结果含有宿主凭据。请到设置中核对链接器。')
    }
    signal?.throwIfAborted()
    return value
  }

  return {
    list(signal?: AbortSignal) {
      const connectors = store.approvedConnectors().map(({ id, name, mcp, skill }) => ({
        id, name, ...(mcp && { status: mcp.status }), ...(skill && { skill }),
      }))
      return checked({ ...localDate(), connectors }, signal)
    },

    async tools(connectorId: string, query?: string, signal?: AbortSignal) {
      const { connection } = approved(connectorId)
      signal?.throwIfAborted()
      const found = store.mcpCatalog(connectorId, query?.trim().slice(0, 100).toLowerCase())
      const catalog = await (signal ? connectorAbortable(found, signal) : found)
      const current = approved(connectorId, connection)
      if (current.status !== 'connected' || catalog?.connection !== connection || !catalog.direct) {
        if (current.status === 'connecting') return workspaceError(409, '链接器还在连接，请稍后重试。')
        return workspaceError(409, '暂时无法发现链接器工具，请在设置中检查其连接状态。')
      }
      const result = await checked({ ...localDate(), connectorId, connection, tools: catalog.tools,
        ...(catalog.hasMore && { hasMore: true }) }, signal)
      approved(connectorId, connection)
      return result
    },

    async call({ connectorId, connection, tool, args, turn }: LiaisonConnectorCall, signal: AbortSignal) {
      approved(connectorId, connection)
      signal.throwIfAborted()
      let fixedArgs: ReturnType<typeof connectorMcpArguments>
      try { fixedArgs = connectorMcpArguments(args ?? {}) }
      catch { return workspaceError(400, '工具参数超出支持的 JSON 格式或大小。') }
      const requestId = 'liaison-mcp-' + workspaceFingerprint([turn.sessionId, turn.requestId, connectorId, connection, tool, fixedArgs])
      const run = await store.callMcp(connectorId, requestId, tool, fixedArgs, signal, { connection, tool, arguments: fixedArgs })
      await checked(run, signal)
      if (run.receipt.status === 'succeeded' && 'result' in run && run.result) {
        const { name } = approved(connectorId, connection)
        const body = connectorResultText(run.result)
        const source = { connectorId, receiptId: run.receipt.id, service: name, tool, at: run.receipt.at }
        receipts.set(run.receipt.id, { turn: { ...turn }, connection, source,
          ...(body.length > IMPORT_MAX ? { issue: 'too-large' } : body.trim() ? { text: body } : { issue: 'empty' }) })
        if (receipts.size > MAX_EVIDENCE) receipts.delete(receipts.keys().next().value!)
      }
      return run
    },

    async loadSkill(connectorId: string, signal: AbortSignal) {
      const selected = store.skill(connectorId)
      if (!selected) return workspaceError(409, '此链接器没有已启用的 Skill。')
      const result = await checked(await native.loadAttachedSkill(connectorId, signal), signal)
      if (store.skill(connectorId)?.revision !== selected.revision) return workspaceError(409, changed)
      return result
    },

    async evidence(turn: LiaisonConnectorTurn, receiptId: string, signal?: AbortSignal, ownerRequest?: string): Promise<LiaisonConnectorEvidence> {
      const entry = receipts.get(receiptId)
      if (!entry || entry.turn.sessionId !== turn.sessionId || entry.turn.requestId !== turn.requestId) {
        return workspaceError(409, '请使用本轮成功读取的链接器回执整理资料。')
      }
      approved(entry.source.connectorId, entry.connection)
      if (entry.issue === 'too-large') return workspaceError(409, '本次返回超过资料核对支持的长度，请缩小查询范围再整理。')
      if (!entry.text) return workspaceError(409, '链接器本次没有返回可供核对的原文。')
      const result = await checked({ ...entry.source, text: entry.text, ...(ownerRequest && {ownerRequest}) }, signal)
      approved(entry.source.connectorId, entry.connection)
      return result
    },
  }
}

export type LiaisonConnectors = ReturnType<typeof createLiaisonConnectors>
