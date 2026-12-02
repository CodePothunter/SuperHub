import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ConnectorNative } from '../src/dsh/connector-studio-native.ts'
import { CONNECTOR_STUDIO_FOLDER, ConnectorStudioStore } from '../src/dsh/connector-studio-store.ts'
import type { Agent, HostContext, SessionEventLike, StudioUserQuestions } from '../src/dsh/ports.ts'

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
  const agent: Agent = { id: sessionId, session: { snapshotEvents: () => events }, ctx: { tools: { restrict } } }
  const services = {
    userQuestions: { answer },
    workingDirectory: { get: () => cwd },
    sessionQuery: { observeSession: async () => ({ events, [Symbol.dispose]() {} }) },
  }
  const ctx = {
    get: (name: keyof typeof services) => services[name],
    agents: { get: () => ({ session: { header: { agentPreset: 'superhub-connector' } } }) },
    sessionController: { resolveAgent: async () => ({ agent }), rename: async () => ({}), prompt },
    tools: { register: () => () => {} },
    on: () => () => {},
  } as unknown as HostContext
  return { ctx, answer, prompt, restrict }
}

async function conversation() {
  const root = mkdtempSync(join(tmpdir(), 'connector-native-'))
  const store = new ConnectorStudioStore(root)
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
