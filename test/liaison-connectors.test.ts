import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ConnectorMcpRequest } from '../src/dsh/connector-studio-execution.ts'
import type { ManagedConnectorMcp } from '../src/dsh/connector-studio-managed-mcp.ts'
import { ConnectorStudioStore } from '../src/dsh/connector-studio-store.ts'
import { createLiaisonConnectors } from '../src/dsh/liaison-connectors.ts'

const temporary: string[] = []
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})
const owner = { sessionId: 'liaison-active', requestId: 'message-1' }
const date = { today: '2026-12-07', timeZone: 'Asia/Shanghai' }
const signal = new AbortController().signal
const memo = '2026 年 12 月 4 日，林竹与我确认了售后交接时间。'
const echoedCredential = 'private-key-fixture'
const confirmation = { name: '周记', url: 'https://notes.example.com/mcp', authentication: 'none' }

function fixture(raw: unknown = {
  content: [{ type: 'text', text: '搜索成功，返回一条。' }],
  structuredContent: { memos: [memo, echoedCredential] },
}) {
  const root = mkdtempSync(join(tmpdir(), 'liaison-connectors-'))
  temporary.push(root)
  const names = new Set<string>()
  const toolName = (connection: string) => 'mcp__' + connection + '__memo_search'
  const bound = (connection: string, tool: string) => names.has(connection) && tool === toolName(connection)
  const invoke = vi.fn(async (input: ConnectorMcpRequest) => {
    input.beforeDispatch()
    return { data: raw, sensitive: [echoedCredential] }
  })
  const managed: ManagedConnectorMcp = {
    async ensure({ connection }) { names.add(connection) },
    disconnect(connection) { names.delete(connection) },
    status(connection) {
      return names.has(connection) ? { status: 'connected', tools: [toolName(connection)] } : { status: 'disconnected', tools: [] }
    },
    catalog(connection, query) {
      if (names.has(connection)) return { connection, tools: !query || toolName(connection).includes(query)
        ? [{ name: toolName(connection), results: 'content', inputSchema: { type: 'object' } }] : [] }
    },
    async identify(connection, tool) { if (bound(connection, tool)) return connection },
    identifyUpstreamTool(connection, tool) { if (bound(connection, tool)) return { identity: connection, upstreamFingerprint: 'memo_search' } },
    canReturnContent: bound,
    invoke,
    dispose() {},
  }
  const store = new ConnectorStudioStore(root, { managedMcp: managed })
  const loadAttachedSkill = vi.fn(async () => ({ name: '整理周记', source: 'DSH', content: '从周记中提取本周的互动。' }))
  const bridge = createLiaisonConnectors(store, { loadAttachedSkill }, () => date)
  async function connect(requestId: string) {
    const connector = await store.create(requestId, '读取我的周记')
    await store.registerMcp(connector.id, requestId + '-confirm', connector.authorizationRevision!, confirmation)
    const listing = await bridge.tools(connector.id)
    return { connectorId: connector.id, connection: listing.connection, tool: listing.tools[0]!.name, args: { limit: 8 }, turn: owner }
  }
  return { store, bridge, connect, invoke, loadAttachedSkill }
}

it('lists only approved capabilities, queries actual schemas, and loads the attached Skill', async () => {
  const { store, bridge, connect, invoke, loadAttachedSkill } = fixture()
  try {
    const skill = await store.create('skill', '我想整理周记')
    store.setSkill(skill.id, 'approve-skill', 0, { name: '整理周记', selection: 'choice' },
      { name: '整理周记', source: 'DSH', revision: 'a'.repeat(64) })
    const draft = await store.create('draft', '这个链接器还未启用')
    await store.proposeMcp(draft.id, confirmation)
    const { connectorId, connection, tool } = await connect('memo')
    expect(await bridge.list(signal)).toEqual({ ...date, connectors: [
      { id: skill.id, name: '整理周记', skill: { name: '整理周记', source: 'DSH' } },
      { id: connectorId, name: '周记', status: 'connected' },
    ] })
    expect(await bridge.tools(connectorId, 'MEMO', signal)).toMatchObject({ ...date, connectorId, connection,
      tools: [{ name: tool, inputSchema: { type: 'object' } }] })
    expect((await bridge.tools(connectorId, 'missing', signal)).tools).toEqual([])
    await expect(bridge.tools(draft.id)).rejects.toMatchObject({ status: 409 })
    await expect(bridge.loadSkill(draft.id, signal)).rejects.toMatchObject({ status: 409 })
    expect(await bridge.loadSkill(skill.id, signal)).toMatchObject({ name: '整理周记' })
    expect(loadAttachedSkill).toHaveBeenCalledExactlyOnceWith(skill.id, signal)
    expect(invoke).not.toHaveBeenCalled()
  } finally { store.close() }
})

it('executes once per owner turn and retains only the exact safe note evidence for that turn', async () => {
  const { store, bridge, connect, invoke } = fixture()
  try {
    const input = await connect('memo')
    const run = await bridge.call(input, signal)
    expect(run).toMatchObject({ receipt: { status: 'succeeded', resource: '已授权链接器' },
      result: { structuredContent: { memos: [memo, expect.any(String)] } } })
    expect(JSON.stringify(run)).not.toContain(echoedCredential)
    const repeated = await bridge.call({ ...input, args: { limit: 8 } }, signal)
    expect(repeated).toEqual({ receipt: run.receipt })
    expect(invoke).toHaveBeenCalledTimes(1)

    const receiptId = run.receipt.id
    const evidence = await bridge.evidence(input.turn, receiptId)
    expect(evidence).toMatchObject({ connectorId: input.connectorId, receiptId, service: '周记', tool: input.tool, at: run.receipt.at })
    expect(evidence.text).toContain(memo)
    expect(evidence.text).not.toContain(echoedCredential)
    await expect(bridge.evidence({ ...input.turn, requestId: 'other-message' }, receiptId)).rejects.toMatchObject({ status: 409 })
    await expect(bridge.evidence({ ...input.turn, sessionId: 'another-liaison' }, receiptId)).rejects.toMatchObject({ status: 409 })
    await expect(bridge.evidence(input.turn, 'fabricated-receipt')).rejects.toMatchObject({ status: 409 })
  } finally { store.close() }
})

it('rejects another registration and invalidates the directory, call and evidence when a connection is withdrawn', async () => {
  const { store, bridge, connect, invoke } = fixture()
  try {
    const original = await connect('memo')
    const other = await connect('other')
    await expect(bridge.call({ ...original, connection: other.connection }, signal)).rejects.toMatchObject({ status: 409 })
    await expect(bridge.call({ ...original, tool: other.tool }, signal)).rejects.toMatchObject({ status: 409 })
    expect(invoke).not.toHaveBeenCalled()
    const { receipt } = await bridge.call(original, signal)
    store.disconnectMcp(original.connectorId, 'disconnect', store.view(original.connectorId).authorizationRevision!)
    expect((await bridge.list()).connectors.map(row => row.id)).toEqual([other.connectorId])
    await expect(bridge.tools(original.connectorId)).rejects.toMatchObject({ status: 409 })
    await expect(bridge.call(original, signal)).rejects.toMatchObject({ status: 409 })
    await expect(bridge.evidence(original.turn, receipt.id)).rejects.toMatchObject({ status: 409 })
    expect(invoke).toHaveBeenCalledTimes(1)
  } finally { store.close() }
})

it('keeps full live results while reporting when the material is too large for the review flow', async () => {
  const text = '笔记。'.repeat(20_000)
  const { store, bridge, connect } = fixture({ content: [{ type: 'text', text }] })
  try {
    const input = await connect('memo')
    const run = await bridge.call(input, signal)
    expect(run).toMatchObject({ result: { content: [{ type: 'text', text }] } })
    await expect(bridge.evidence(input.turn, run.receipt.id)).rejects.toThrow('超过资料核对支持的长度')
  } finally { store.close() }
})
