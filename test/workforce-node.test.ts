import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { HostContext, NativeToolCall, PreToolDecision, SessionEventLike } from '../src/dsh/ports.ts'
import { WorkforceNode } from '../src/dsh/workforce-node.ts'
import type { WorkforceCheck, WorkforceCommand, WorkforceEvent } from '../src/dsh/workforce-protocol.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.unstubAllGlobals()
})
const invitation = (url = 'https://example.test') => Buffer.from(JSON.stringify({url, code: 'single-use'})).toString('base64url')

function fixture(promptDelay?: Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'workforce-node-'))
  const prompts: {mode: string; sessionId: string; requestId: string}[] = []
  const events: WorkforceEvent[] = []
  const journal: SessionEventLike[] = []
  const keys = new Set<string>()
  let listener: ((source: {id: string}, event: SessionEventLike) => void) | undefined
  let before: (call: NativeToolCall, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>
  const checks: WorkforceCheck[] = []
  const modes: string[] = []
  let id = ''
  const emit = (type: string, data: unknown) => {
    const event = {type, data, seq: journal.length + 1, time: Date.now()}
    journal.push(event)
    listener?.({id}, event)
  }
  const cancel = vi.fn()
  const agent = {get id() { return id }, status: 'running' as const, session: {
    snapshotEvents: () => journal,
    append: (name: string, value: unknown) => { if (name === 'sandbox/mode') modes.push((value as {mode:string}).mode) },
  }}
  const tool = (name: string, args: object) => before({agent, name, arguments: args, callId: 'tool-id',
    signal: new AbortController().signal}, async () => ({kind: 'allow'}))
  const ctx = {
    get: (name: string) => name === 'sandboxPolicy' ? {resolve: () => ({mode: 'workspace-write'})} : undefined,
    logger: {warn: vi.fn()},
    on: (name: string, handler: unknown) => {
      if (name === 'session/event') listener = handler as typeof listener
      if (name === 'tools/pre-execute') before = handler as typeof before
      return () => { if (handler === listener) listener = undefined }
    },
    agents: {get: () => agent},
    sessionController: {
      resolveAgent: async (session: string) => session === id ? {agent} : {error: {code: 'session/not-found'}},
      create: async ({sessionId, cwd}: {sessionId: string; cwd: string}) => { expect(cwd).toBe(home); id = sessionId },
      rename: async () => {},
      prompt: async (request: typeof prompts[number]) => {
        prompts.push(request)
        if (request.mode === 'queue') emit('turn/start', {turn: prompts.length})
        emit('user/message', {source: {kind: 'user', rpcId: request.requestId}})
        await promptDelay
      },
      cancel,
    },
  } as unknown as HostContext
  const command = (kind: WorkforceCommand['kind'], deliveryId: string, executionId = 'exec'): WorkforceCommand => ({
    executionId, deliveryId, kind, sessionKey: 'session', directory: home, identity: '工程师', text: '查看项目',
  })
  let poll = Promise.withResolvers<WorkforceCommand[]>()
  const pending: WorkforceCommand[] = []
  const send = (...cmds: WorkforceCommand[]) => { pending.push(...cmds); poll.resolve(pending) }
  const transport = {offline: false, revoked: false, confirmed: true, orders: false,
    check: async () => Response.json({decision: 'allow', reason: '已核验'})}
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    keys.add(body.key)
    if (url.endsWith('/join')) return Response.json({deviceId: 'device'})
    if (transport.revoked) return Response.json({}, {status: 403})
    if (url.endsWith('/poll')) {
      transport.orders = body.orders
      await poll.promise
      if (init.signal?.aborted) throw Error('aborted')
      poll = Promise.withResolvers<WorkforceCommand[]>()
      return Response.json({confirmed: transport.confirmed, commands: pending.splice(0)})
    }
    if (url.endsWith('/check')) {
      checks.push(body.check)
      return transport.check()
    }
    if (transport.offline) throw Error('offline')
    events.push(body.event)
    return Response.json({ok: true})
  })
  let node = new WorkforceNode(ctx, home)
  cleanups.push(async () => { await node.dispose(); rmSync(home, {recursive: true, force: true}) })
  return {home, command, send, emit, events, prompts, keys, transport, cancel, checks, tool, modes,
    get node() { return node },
    async restart() { await node.dispose(); node = new WorkforceNode(ctx, home); node.start() },
    seen: (deliveryId: string, kind: WorkforceEvent['kind']) => vi.waitFor(() =>
      expect(events.some(e => e.kind === kind && e.deliveryId === deliveryId)).toBe(true), {timeout: 3500}),
  }
}

it('uses a private key, a single native session for continuations and no tool payloads on the wire', async () => {
  const f = fixture()
  await expect(f.node.join(invitation('http://example.test'), '设备')).rejects.toThrow('HTTPS')
  await f.node.join(invitation(), '设备')
  const run = f.command('run', 'run')
  f.send(run, run)
  await f.seen('run', 'accepted')
  f.send(f.command('steer', 'add'), f.command('steer', 'add'))
  await f.seen('add', 'accepted')
  f.emit('assistant/message', {message: {content: '正在检查'}})
  f.emit('tool/call', {name: 'bash', arguments: {command: 'private-command'}})
  f.emit('tool/result', {message: {content: 'sensitive-output'}})
  f.emit('assistant/message', {message: {content: '已完成'}})
  f.emit('turn/end', {turn: 1, reason: {kind: 'completed'}})
  await f.seen('run', 'finished')
  expect(f.events).toContainEqual(expect.objectContaining({kind: 'finished', text: '已完成', toolCalls: 1}))
  expect(JSON.stringify(f.events)).not.toMatch(/private-command|sensitive-output/)
  f.send(f.command('continue', 'again'))
  await f.seen('again', 'accepted')
  expect(f.prompts.map(p => p.mode)).toEqual(['queue', 'steer', 'queue'])
  expect(new Set(f.prompts.map(p => p.requestId)).size).toBe(3)
  expect(new Set(f.prompts.map(p => p.sessionId)).size).toBe(1)
  expect(statSync(join(f.home, 'workforce-node.json')).mode & 0o777).toBe(0o600)
  expect(f.keys.size).toBe(1)
  expect(JSON.stringify(f.node.status())).not.toContain([...f.keys][0])
})

it('retains completed replies through loss and restart without reprompting the native host', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await f.seen('run', 'accepted')
  f.transport.offline = true
  f.emit('assistant/message', {message: {content: '本地完成'}})
  f.emit('turn/end', {turn: 1, reason: {kind: 'completed'}})
  const {outbox} = JSON.parse(readFileSync(join(f.home, 'workforce-node.json'), 'utf8'))
  f.transport.offline = false
  await f.restart()
  f.send(f.command('run', 'run'))
  await f.seen('run', 'finished')
  expect(f.events.at(-1)).toMatchObject({text: '本地完成', eventId: outbox.at(-1).eventId})
  expect(f.prompts).toHaveLength(1)
  expect(f.keys.size).toBe(1)
})

it('a stop overtakes dispatch, persists across restart and running stops wait for native acknowledgement', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'old'), f.command('stop', 'stop'))
  await f.seen('stop', 'stopped')
  await f.restart()
  f.send(f.command('run', 'late'), f.command('run', 'new', 'different'))
  await f.seen('new', 'accepted')
  expect(f.prompts).toHaveLength(1)
  f.send(f.command('stop', 'stop-new', 'different'))
  await vi.waitFor(() => expect(f.cancel).toHaveBeenCalledOnce())
  expect(f.events.some(e => e.deliveryId === 'stop-new')).toBe(false)
  f.emit('turn/end', {turn: 1, reason: {kind: 'aborted'}})
  await f.seen('stop-new', 'stopped')
  expect(f.node.status()?.active).toBe(0)
})

it('recovers a running native call and can stop it locally while disconnected', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await f.seen('run', 'accepted')
  await f.restart()
  f.send(f.command('run', 'run'))
  await vi.waitFor(() => expect(f.node.status()?.connected).toBe(true))
  f.transport.offline = true
  await f.node.stop()
  expect(f.cancel).toHaveBeenCalledOnce()
  f.emit('turn/end', {turn: 1, reason: {kind: 'aborted'}})
  f.transport.offline = false
  await f.seen('run', 'stopped')
  expect(f.prompts).toHaveLength(1)
  await f.node.disconnect()
  expect(f.node.status()).toBeUndefined()
})

it('correlates a simultaneous local and remote stop and rejects a late steer without a new prompt', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await f.seen('run', 'accepted')
  await f.node.stop()
  f.send(f.command('stop', 'stop'), f.command('steer', 'add'))
  await f.seen('add', 'rejected')
  expect(f.cancel).toHaveBeenCalledOnce()
  f.emit('turn/end', {turn: 1, reason: {kind: 'aborted'}})
  await f.seen('stop', 'stopped')
  expect(f.prompts).toHaveLength(1)
})

it('matches the complete delivery ID on a long steer and rejects misaddressed and invalid deliveries', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  f.send({...f.command('run', 'invalid'), directory: 'relative'})
  await f.seen('invalid', 'rejected')
  const id = 'x'.repeat(190)
  f.send(f.command('run', id))
  await f.seen(id, 'accepted')
  f.send({...f.command('steer', 'misaddressed'), sessionKey: 'another'}, f.command('steer', id + '1'), f.command('steer', id + '2'))
  await f.seen('misaddressed', 'rejected')
  await f.seen(id + '2', 'accepted')
  expect(new Set(f.prompts.map(p => p.requestId)).size).toBe(3)
  expect(f.prompts.every(p => p.requestId.length < 120)).toBe(true)
  expect(f.events.filter(e => e.deliveryId === id + '1')).toHaveLength(1)
})

it('can stop during a slow native prompt acknowledgement and cannot restart after revocation', async () => {
  const slow = Promise.withResolvers<void>()
  const f = fixture(slow.promise)
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await f.seen('run', 'touched')
  await f.node.stop()
  expect(f.cancel).toHaveBeenCalledOnce()
  slow.resolve()
  f.emit('turn/end', {turn: 1, reason: {kind: 'aborted'}})
  await f.seen('run', 'stopped')
  f.transport.revoked = true
  f.send()
  await vi.waitFor(() => expect(f.node.status()).toBeUndefined(), {timeout: 3000})
  await f.restart()
  expect(f.node.status()).toBeUndefined()
  expect(f.prompts).toHaveLength(1)
})

it('checks every order delivery and tool against the center, keeping ordinary file inputs on the node', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  const order = {id: 'order', memberId: 'engineer', permission: 'ask' as const}
  f.send({...f.command('run', 'run'), order})
  await f.seen('run', 'accepted')
  expect(f.transport.orders).toBe(true)
  expect(f.checks).toEqual([{executionId: 'exec', deliveryId: 'run', requestId: expect.any(String)}])
  expect(await f.tool('read', {file_path: 'local.md'})).toEqual({kind: 'allow'})
  expect(f.checks[1]?.request).toBeUndefined()
  expect(await f.tool('bash', {command: 'pwd'})).toEqual({kind: 'allow'})
  expect(f.checks[2]?.request).toEqual({tool_name: 'bash', tool_input: {command: 'pwd'}, cwd: f.home, tool_use_id: 'tool-id'})
  f.transport.check = async () => Response.json({decision: 'deny', reason: '主人拒绝'})
  expect(await f.tool('mcp__local__send', {to: 'peer'})).toEqual({kind: 'deny', reason: '主人拒绝'})
  expect(await f.tool('edit', {file_path: 'secret.md'})).toMatchObject({kind: 'deny'})
  expect(JSON.stringify(f.checks)).not.toMatch(/local.md|secret.md/)
  f.emit('turn/end', {turn: 1, reason: {kind: 'completed'}})
  await f.seen('run', 'finished')
  f.send({...f.command('continue', 'next'), order})
  await f.seen('next', 'rejected')
  expect(f.checks.at(-1)).toMatchObject({deliveryId: 'next', executionId: 'exec'})
  expect(new Set(f.checks.map(check => check.requestId)).size).toBe(6)
  expect(f.prompts).toHaveLength(1)
})

it('denies unavailable checks without replay, and discards approval received after stop', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  const order = {id: 'order', memberId: 'engineer', permission: 'full-access' as const}
  f.send({...f.command('run', 'run'), order})
  await f.seen('run', 'accepted')
  f.transport.check = async () => { throw Error('offline') }
  expect(await f.tool('read', {})).toMatchObject({kind: 'deny'})
  expect(await f.tool('bash', {command: 'pwd'})).toMatchObject({kind: 'deny'})
  expect(f.checks).toHaveLength(3)
  const late = Promise.withResolvers<Response>()
  f.transport.check = () => late.promise
  const result = f.tool('bash', {command: 'pwd'})
  await f.node.stop()
  late.resolve(Response.json({decision: 'allow', reason: 'approved'}))
  expect(await result).toMatchObject({kind: 'deny'})
  expect(f.checks).toHaveLength(4)
})

it('retains read-only DSH restrictions after a restart without importing a center project grant', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  const order = {id: 'order', memberId: 'engineer', permission: 'read-only' as const, projectWrite: 'granted'}
  f.send({...f.command('run', 'run'), order})
  await f.seen('run', 'accepted')
  await f.restart()
  f.send()
  await vi.waitFor(() => expect(f.node.status()?.connected).toBe(true))
  expect(f.modes).toEqual(['read-only', 'read-only'])
  expect(await f.tool('write', {file_path: 'target.txt'})).toMatchObject({kind: 'deny'})
  expect(await f.tool('bash', {command: 'pwd'})).toMatchObject({kind: 'deny'})
  expect(await f.tool('read', {file_path: 'target.txt'})).toMatchObject({kind: 'allow'})
  expect(f.checks).toHaveLength(2)
  expect(f.prompts).toHaveLength(1)
})

it('permits only the designated performance test once and forwards native plan counters', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  const order = {id: 'order', memberId: 'engineer', permission: 'ask' as const, planKey: 'plan', performanceFile: 'check.mjs'}
  writeFileSync(join(f.home, 'check.mjs'), 'export {}')
  f.send({...f.command('run', 'run'), order})
  await f.seen('run', 'accepted')
  expect(await f.tool('bash', {command: 'pwd'})).toMatchObject({kind: 'deny'})
  const command = 'node --test check.mjs'
  expect(await f.tool('bash', {command})).toMatchObject({kind: 'allow'})
  expect(await f.tool('bash', {command})).toMatchObject({kind: 'deny'})
  f.emit('tool/call', {name: 'bash', callId: 'tool-id'})
  f.emit('tool/result', {message: {toolCallId: 'tool-id'}})
  f.emit('assistant/message', {message: {content: '已完成'}})
  f.emit('turn/end', {turn: 1, reason: {kind: 'completed'}})
  await f.seen('run', 'finished')
  expect(f.events.at(-1)?.planUsage).toEqual({calls: 1, tools: 1, actions: 1})
})
