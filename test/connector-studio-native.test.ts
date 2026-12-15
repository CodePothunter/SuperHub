import { mkdirSync, mkdtempSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ConnectorNative, installConnectorIsolation } from '../src/dsh/connector-studio-native.ts'
import type { ManagedConnectorMcp } from '../src/dsh/connector-studio-managed-mcp.ts'
import { connectorStudioRoutes } from '../src/dsh/connector-studio-routes.ts'
import { CONNECTOR_STUDIO_FOLDER, ConnectorStudioStore, type ConnectorCredentialRecord, type ConnectorCredentials, type ConnectorStudioOptions } from '../src/dsh/connector-studio-store.ts'
import type { Agent, HostContext, SessionEventLike, StudioAgentPresets, StudioUserQuestions } from '../src/dsh/ports.ts'

const sessionId = 'chief-connector-recovery-fixture'
const callId = 'call-recovery-fixture'
const questionId = 'list-choice'
const choice = '工作清单'
const text = (value: unknown) => [{ type: 'text', text: JSON.stringify(value) }]

function event(seq: number, type: string, data: unknown): SessionEventLike {
  return { seq, type, data, time: seq }
}

function pendingQuestion() {
  return [
    event(1, 'tool/call', { callId, name: 'ask_user_question', arguments: JSON.stringify({ questions: [
      { id: questionId, question: '要使用哪份清单？', options: [{ label: choice }, { label: '个人清单' }] },
    ] }) }),
    event(2, 'tool/result', { message: { content: text({ callId, pending: true }) } }),
  ]
}

function reply(call: string, answers: Parameters<StudioUserQuestions['answer']>[2]['answers']) {
  return { source: { kind: 'user-question-reply', callId: call }, content: text({ callId: call, answers }) }
}

function host(cwd: string, events: readonly SessionEventLike[], onAnswer: StudioUserQuestions['answer'] = () => false) {
  const answer = vi.fn(onAnswer)
  const prompt = vi.fn(async () => ({ accepted: true }))
  const restrict = vi.fn(() => () => {})
  const preset = vi.fn(async (_definition: Parameters<StudioAgentPresets['register']>[0]) => async () => {})
  const tools = new Map<string, Parameters<HostContext['tools']['register']>[0]>()
  const agent: Agent = { id: sessionId, session: { snapshotEvents: () => events }, ctx: { tools: { restrict } } }
  const services = {
    agentPresets: { register: preset },
    userQuestions: { answer },
    workingDirectory: { get: () => cwd },
    sessionQuery: { observeSession: async () => ({ events, [Symbol.dispose]() {} }) },
  }
  const ctx = {
    get: (name: keyof typeof services) => services[name],
    agents: { get: () => ({ session: { header: { agentPreset: 'superhub-connector' } } }) },
    sessionController: { resolveAgent: async () => ({ agent }), rename: async () => ({}), prompt },
    tools: { guard: () => () => {},
      register: (definition: Parameters<HostContext['tools']['register']>[0]) => {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
      // Studio tools are gated to their authoring session, so they arrive as inclusions (see agent-tools.ts).
      include: (source: Parameters<HostContext['tools']['include']>[0]) => {
        const [definition] = source.getAll()
        tools.set(definition!.name, definition!)
        return () => tools.delete(definition!.name)
      } },
    on: () => () => {},
  } as unknown as HostContext
  return { ctx, agent, answer, prompt, restrict, preset, tools }
}

async function conversation(options?: ConnectorStudioOptions) {
  const root = mkdtempSync(join(tmpdir(), 'connector-native-'))
  const store = new ConnectorStudioStore(root, options)
  const { id } = await store.create('opening', '读取一份清单')
  store.markPromptDelivered(id, store.ownerMessages(id)[0]!.requestId)
  store.bindSession(id, sessionId)
  const cwd = join(root, 'ops', CONNECTOR_STUDIO_FOLDER, 'sessions', id)
  mkdirSync(cwd, { recursive: true })
  await store.appendOwnerMessage(id, 'answer', choice)
  return { root, cwd, id, store, requestId: store.ownerMessages(id).at(-1)!.requestId }
}

it('recovers an admitted native question reply after restart without delivering it again', async () => {
  const { root, cwd, id, store, requestId } = await conversation()
  const journal = pendingQuestion()
  let recordedCall: string | undefined
  const first = host(cwd, journal, (_agent, call, payload) => {
    const written = new ConnectorStudioStore(root)
    recordedCall = written.ownerMessages(id).at(-1)?.questionCallId
    written.close()
    // The native journal receives the reply before the application's event callback can persist its receipt.
    journal.push(event(3, 'user/message', reply(call, payload.answers)))
    return true
  })
  const before = new ConnectorNative(first.ctx, store, root, 'fixture', true, async () => ({}))
  before.submit(id)
  await vi.waitFor(() => expect(first.answer).toHaveBeenCalledOnce())
  expect(recordedCall).toBe(callId)
  expect(store.ownerMessages(id).at(-1)).toMatchObject({ requestId, questionCallId: callId, delivered: false })
  expect(first.prompt).not.toHaveBeenCalled()
  before.dispose()
  store.close()

  const restored = new ConnectorStudioStore(root)
  const second = host(cwd, journal)
  const after = new ConnectorNative(second.ctx, restored, root, 'fixture', true, async () => ({}))
  try {
    const answer = [{ id: questionId, selected: [choice] }]
    expect(await after.acceptInput(sessionId, [reply('different-call', answer)])).toBe(false)
    expect(await after.acceptInput(sessionId, [reply(callId, [{ id: questionId, selected: [], custom: '另一份清单' }])])).toBe(false)
    await after.detail(id)
    await vi.waitFor(() => expect(restored.ownerMessages(id).at(-1)).toMatchObject({ requestId, questionCallId: callId, delivered: true }))
    expect(await after.acceptInput(sessionId, [reply(callId, answer)])).toBe(false)
    expect((await after.detail(id)).messages.filter(message => message.id === requestId)).toEqual([{ id: requestId, role: 'owner', text: choice }])
    expect(second.answer).not.toHaveBeenCalled()
    expect(second.prompt).not.toHaveBeenCalled()
  } finally { after.dispose(); restored.close() }
})

it('clears a rejected question correlation before sending the reply as an ordinary prompt', async () => {
  const { root, cwd, id, store, requestId } = await conversation()
  const fixture = host(cwd, pendingQuestion())
  const native = new ConnectorNative(fixture.ctx, store, root, 'fixture', true, async () => ({}))
  try {
    native.submit(id)
    await vi.waitFor(() => expect(fixture.prompt).toHaveBeenCalledOnce())
    expect(fixture.answer).toHaveBeenCalledOnce()
    expect(store.ownerMessages(id).at(-1)?.questionCallId).toBeUndefined()
    expect(fixture.prompt).toHaveBeenCalledWith({ requestId: `${id}-${requestId}`, sessionId, mode: 'queue', content: [{type: 'text', text: choice}] }, expect.any(AbortSignal))
  } finally { native.dispose(); store.close() }
})

it('refuses to resume a native session whose directory belongs outside the connector', async () => {
  const { root, id, store } = await conversation()
  const fixture = host(root, [])
  const native = new ConnectorNative(fixture.ctx, store, root, 'fixture', true, async () => ({}))
  try {
    await native.detail(id)
    await vi.waitFor(async () => expect((await native.detail(id)).messages.some(message => message.id === 'dispatch-fault')).toBe(true))
    expect(store.sessionId(id)).toBe(sessionId)
    expect(fixture.restrict).not.toHaveBeenCalled()
    expect(fixture.answer).not.toHaveBeenCalled()
    expect(fixture.prompt).not.toHaveBeenCalled()
  } finally { native.dispose(); store.close() }
})

it('resumes an old authoring conversation and stages an MCP connection proposal without mounting it', async () => {
  const { root, cwd, id, store: original } = await conversation()
  original.close()
  const ensure = vi.fn(async () => {})
  const managedMcp: ManagedConnectorMcp = {
    ensure, status: () => ({ status: 'disconnected', tools: [] }), catalog: () => undefined,
    identify: async () => undefined, identifyUpstreamTool: () => undefined, invoke: vi.fn(), disconnect() {}, dispose() {},
  }
  const store = new ConnectorStudioStore(root, { managedMcp })
  const fixture = host(cwd, [])
  let native: ConnectorNative | undefined
  const isolation = await installConnectorIsolation(fixture.ctx, () => native)
  native = new ConnectorNative(fixture.ctx, store, root, 'fixture', isolation.available, async () => ({}))
  const name = 'superhub_connector_propose_mcp'
  const args = { name: '任务', url: 'https://tasks.example.com/mcp', authentication: 'bearer', credentialLabel: '工作账号' }
  try {
    native.submit(id)
    await vi.waitFor(() => expect(fixture.restrict).toHaveBeenCalledWith({ allow: expect.arrayContaining([name]) }))
    const { prefix: currentPersona } = fixture.preset.mock.calls[0]![0].plugins[0]!.config as { prefix: string }
    const oldPersona = currentPersona.split('\n').slice(0, 3).join('\n')
    const previousPersona = currentPersona.split('\n').slice(0, 4).join('\n')
    expect(currentPersona).not.toBe(oldPersona)
    const modelRequest = { sessionId, system: currentPersona, tools: [{ name }],
      messages: [{ role: 'system', content: [{ type: 'text', text: oldPersona }] }] }
    expect(await native.acceptModelRequest(modelRequest)).toBe(true)
    expect(await native.acceptModelRequest({ ...modelRequest, system: oldPersona })).toBe(true)
    expect(await native.acceptModelRequest({ ...modelRequest, system: previousPersona })).toBe(true)
    expect(await native.acceptModelRequest({ ...modelRequest, system: '未授权提示' })).toBe(false)
    expect(await native.acceptModelRequest({ ...modelRequest, tools: [{ name: 'mcp__foreign__search' }] })).toBe(false)
    const execute = fixture.tools.get(name)!.execute
    const signal = new AbortController().signal
    expect(await execute(args, { signal, agent: { id: 'foreign' } })).toHaveProperty('error')
    expect((await store.mcpSetup(id)).proposal).toBeUndefined()
    expect(await execute(args, { signal, agent: fixture.agent })).toEqual({ proposal: args })
    expect(await store.mcpSetup(id)).toEqual({ available: true, proposal: args })
    expect(ensure).not.toHaveBeenCalled()
    expect(store.sessionId(id)).toBe(sessionId)
  } finally { native.dispose(); store.close(); await isolation.dispose() }
})

it('keeps the owner’s scoped connection and revocation available during a vault read outage', async () => {
  const key = 'synthetic-vault-value-958232'
  const tool = 'mcp__fixture__search'
  let record: ConnectorCredentialRecord | undefined
  let unavailable = false
  const credentials: ConnectorCredentials = {
    async readRecord() {
      if (unavailable) throw Error(key)
      return record
    },
    async describeRecord() { return { configured: !!record, kind: record?.kind, writable: true } },
    async modifyRecord(_id, change) { record = await change(record); return record },
    async deleteRecord() { record = undefined },
  }
  const disconnect = vi.fn()
  const managedMcp: ManagedConnectorMcp = {
    ensure: async () => {}, status: () => ({ status: 'connected', tools: [tool] }), catalog: () => undefined,
    identify: async () => undefined, identifyUpstreamTool: () => undefined, invoke: vi.fn(), disconnect, dispose() {},
  }
  const { root, cwd, id, store, requestId } = await conversation({ credentials, managedMcp })
  store.markPromptDelivered(id, requestId)
  const fixture = host(cwd, [event(1, 'assistant/message', { message: { content: text(`一条合成对话 ${key}`) } })])
  const native = new ConnectorNative(fixture.ctx, store, root, 'fixture', true, async () => ({}))
  const route = connectorStudioRoutes('fixture', store, native)
  async function request(action?: string, body: Record<string, unknown> = {}, scope = 'fixture') {
    let status = 0, raw = ''
    const res = { writeHead: (value: number) => { status = value }, end: (value: string) => { raw = value } } as unknown as ServerResponse
    const url = new URL(`http://local/chief/api/v2/connectors/${id}?scope=${scope}`)
    await route({ method: action ? 'POST' : 'GET', url, path: url.pathname, via: 'dsh',
      seg: ['v2','connectors',id,...action ? [action] : []], body, owner: true }, res)
    return { status, raw, data: JSON.parse(raw) }
  }

  try {
    const saved = await store.createKey('existing-alias', '合成别名', key)
    await store.registerMcp(id, 'connect', store.view(id).authorizationRevision!,
      { name: '合成服务', url: 'https://example.com/mcp', authentication: 'bearer', keyId: saved.id })
    const healthy = await request()
    expect(healthy).toMatchObject({ status: 200, data: { mcp: { connection: { status: 'connected', tools: [tool] } } } })
    expect(healthy.raw).toContain('一条合成对话')
    expect(healthy.raw).not.toContain(key)

    unavailable = true
    const degraded = await request()
    expect(degraded).toMatchObject({ status: 200, data: {
      messages: [{ id: 'transcript-unavailable' }], mcp: { connection: { status: 'connected', tools: [], problem: expect.any(String) } },
    } })
    expect(degraded.raw).not.toContain('一条合成对话')
    expect(degraded.raw).not.toContain(key)
    await expect(request(undefined, {}, 'stale')).rejects.toMatchObject({ status: 409 })

    const stopped = await request('disconnect-mcp', { requestId: 'revoke', authorizationRevision: degraded.data.connector.authorizationRevision })
    expect(stopped).toMatchObject({ status: 200, data: { mcp: { connection: { status: 'disconnected', tools: [] } } } })
    expect(disconnect).toHaveBeenCalledExactlyOnceWith(degraded.data.mcp.connection.connection)
  } finally { native.dispose(); store.close() }
})
