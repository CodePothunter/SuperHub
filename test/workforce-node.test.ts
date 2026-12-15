import { createHash } from 'node:crypto'
import { connect } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ToolOptions } from '../src/dsh/conditional-tools.ts'
import type { Agent, Tools, HostContext, NativePromptPart, NativeToolCall, PreToolDecision, SessionEventLike } from '../src/dsh/ports.ts'
import { cliHost } from './coding-cli-fake.ts'
import { WorkforceNode } from '../src/dsh/workforce-node.ts'
import { CodingMemberRunner } from '../src/dsh/workspace-group-coding-member.ts'
import { MemberInputError } from '../src/dsh/workspace-group-members.ts'
import type { WorkforceCheck, WorkforceCommand, WorkforceEvent, WorkforceInput } from '../src/dsh/workforce-protocol.ts'
import type { DeviceCapabilities } from '../src/core/device-capabilities.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})
const invitation = (url = 'https://example.test') => Buffer.from(JSON.stringify({url, code: 'single-use'})).toString('base64url')

function fixture(promptDelay?: Promise<void>, createDelay?: Promise<void>, steerWaitMs?: number) {
  const home = mkdtempSync(join(tmpdir(), 'workforce-node-'))
  const services = new Map<string, unknown>()
  const prompts: {mode: string; sessionId: string; requestId: string; content: NativePromptPart[]}[] = []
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
  const selections: {provider: string; model: string; reasoningEffort?: string}[] = []
  const agent = {get id() { return id }, status: 'running' as const,
    model: {current: () => selections.at(-1), select: (selection: typeof selections[number]) => { selections.push(selection) }}, session: {
    snapshotEvents: () => journal,
    append: (name: string, value: unknown) => { if (name === 'sandbox/mode') modes.push((value as {mode:string}).mode) },
  }}
  const tool = (name: string, args: object) => before({agent, name, arguments: args, callId: 'tool-id',
    signal: new AbortController().signal}, async () => ({kind: 'allow'}))
  const contexts: Record<string, unknown>[] = []
  let declaration: Parameters<Tools['register']>[0]
  let options: ToolOptions | undefined
  const register = (def: Parameters<Tools['register']>[0], scope?: ToolOptions) => {
    declaration = def
    options = scope
    return () => { options = undefined }
  }
  const context = (args: Record<string,unknown>, session = id, signal = new AbortController().signal) =>
    declaration.execute(args, {agent:{id:session} as Agent,signal})
  const visible = (session = id) => !!options?.when({agent:{id:session} as Agent})
  const ctx = {
    tools:{register},
    get: (name: string) => name === 'sandboxPolicy' ? {resolve: () => ({mode: 'workspace-write'})} : services.get(name),
    logger: {warn: vi.fn()},
    on: (name: string, handler: unknown) => {
      if (name === 'session/event') listener = handler as typeof listener
      if (name === 'tools/pre-execute') before = handler as typeof before
      return () => { if (handler === listener) listener = undefined }
    },
    agents: {get: () => agent},
    sessionController: {
      resolveAgent: async (session: string) => session === id ? {agent} : {error: {code: 'session/not-found'}},
      create: async ({sessionId, cwd}: {sessionId: string; cwd: string}) => { expect(cwd).toBe(home); await createDelay; id = sessionId },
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
  const transport = {credentials: [] as string[], headerIssues: [] as string[], polls: 0, pollOffline: false, joins: 0, joinOffline: false, offline: false, revoked: false, confirmed: true, orders: false, files: false, requestedFiles: false, requestedContext:false, coding:false,
    context: async () => Response.json({messages:[]}),
    check: async () => Response.json({decision: 'allow', reason: '已核验'}),
    /** Answers every non-join request, e.g. a reverse proxy in front of the center. */
    refuse: undefined as (() => Response) | undefined,
    /** Answers one reported event instead of the center accepting it. */
    event: undefined as ((event: WorkforceEvent) => Response | undefined) | undefined,
    /** This machine's capabilities as the node builds them, what each poll carried, and the digest the center answers. */
    local: {executors: [{id: 'dsh', models: [{id: 'p/m', name: 'm', efforts: []}]}], at: 1} as DeviceCapabilities,
    reports: [] as {capabilitiesHash?: string; capabilities?: DeviceCapabilities}[],
    acknowledge: undefined as ((hash?: string, sent?: DeviceCapabilities) => string | undefined) | undefined}
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    keys.add(body.key)
    // The center authenticates from headers before reading a body: both copies must agree on every request.
    const headers = new Headers(init.headers)
    const action = url.slice(url.lastIndexOf('/') + 1)
    transport.credentials.push(action)
    if (headers.get('authorization') !== 'Bearer ' + body.key ||
        headers.get('x-chief-workforce-device') !== (action === 'join' ? null : body.deviceId)) transport.headerIssues.push(action)
    if (url.endsWith('/join')) {
      transport.joins++
      if (transport.joinOffline) throw Error('sensitive network error')
      return Response.json({deviceId: 'device'})
    }
    if (transport.revoked) return Response.json({error: '工作节点凭据无效', code: 'workforce-credential'}, {status: 403})
    if (transport.refuse) return transport.refuse()
    if (url.endsWith('/poll')) {
      transport.polls++
      if (transport.pollOffline) throw Error('sensitive network error')
      transport.orders = body.orders
      transport.requestedContext = body.context
      transport.requestedFiles = body.files
      transport.coding = body.coding
      transport.reports.push({...body.capabilitiesHash && {capabilitiesHash: body.capabilitiesHash}, ...body.capabilities && {capabilities: body.capabilities}})
      const acknowledged = transport.acknowledge?.(body.capabilitiesHash, body.capabilities)
      await poll.promise
      if (init.signal?.aborted) throw Error('aborted')
      poll = Promise.withResolvers<WorkforceCommand[]>()
      return Response.json({confirmed: transport.confirmed, ...transport.files && {files:true}, ...acknowledged !== undefined && {capabilitiesHash: acknowledged}, commands: pending.splice(0)})
    }
    if (url.endsWith('/context')) {
      contexts.push(body)
      return transport.context()
    }
    if (url.endsWith('/check')) {
      checks.push(body.check)
      return transport.check()
    }
    if (transport.offline) throw Error('offline')
    const answer = transport.event?.(body.event)
    if (answer) return answer
    events.push(body.event)
    return Response.json({ok: true})
  })
  const nodeOptions = {pluginRoot:home, probe:async () => {}, capabilities: async () => transport.local, ...steerWaitMs !== undefined && {steerWaitMs}}
  let node = new WorkforceNode(ctx, home, nodeOptions)
  cleanups.push(async () => { await node.dispose(); rmSync(home, {recursive: true, force: true}); expect(transport.headerIssues).toEqual([]) })
  return {selections, warn: ctx.logger.warn as ReturnType<typeof vi.fn>, context, visible, contexts, definition: () => declaration, home, command, send, emit, events, prompts, keys, transport, cancel, checks, tool, modes, services,
    get node() { return node },
    async restart() { await node.dispose(); node = new WorkforceNode(ctx, home, nodeOptions); node.start() },
    seen: (deliveryId: string, kind: WorkforceEvent['kind']) => vi.waitFor(() =>
      expect(events.some(e => e.kind === kind && e.deliveryId === deliveryId)).toBe(true), {timeout: 3500}),
  }
}

it('keeps nothing when the center cannot be reached before joining', async () => {
  const home = mkdtempSync(join(tmpdir(), 'workforce-probe-'))
  const node = new WorkforceNode({logger:{warn() {}, info() {}, error() {}}} as never, home,
    {pluginRoot:home, probe:async () => { throw Object.assign(new Error('中心的 HTTPS 证书不受信任'), {status:422}) }})
  try {
    await expect(node.join(invitation(), '设备')).rejects.toThrow('证书不受信任')
    expect(node.status()).toBeUndefined()
    expect(existsSync(join(home, 'workforce-node.json'))).toBe(false)
  } finally { await node.dispose(); rmSync(home, {recursive: true, force: true}) }
})
it('shows only the center host and wakes the existing join attempt without regenerating the key', async () => {
  const f = fixture()
  f.transport.joinOffline = true
  f.transport.confirmed = false
  const before = Date.now()
  await f.node.join(invitation('https://hub.example.test:444/private/route'), '测试电脑')
  await vi.waitFor(() => expect(f.node.status()?.retryAt).toBeGreaterThanOrEqual(before + 2000))
  expect(f.node.status()).toEqual({name:'测试电脑', centerHost:'hub.example.test:444', pendingEvents:0,
    active:0, confirmed:false, connected:false, retryAt:expect.any(Number), issue:'暂时无法连接中心，请检查网络和中心服务'})
  expect(JSON.stringify(f.node.status())).not.toContain('sensitive')
  f.transport.joinOffline = false
  f.node.retry()
  f.node.retry()
  f.send(f.command('run','pending'))
  await vi.waitFor(() => expect(f.node.status()?.connected).toBe(true))
  expect(f.node.status()?.confirmed).toBe(false)
  expect(f.node.status()?.issue).toBeUndefined()
  expect(f.node.status()?.lastSeenAt).toBeGreaterThanOrEqual(before)
  expect(f.node.status()?.retryAt).toBeUndefined()
  expect(f.prompts).toHaveLength(0)
  expect(f.keys.size).toBe(1)
  expect(f.transport.joins).toBe(2)
  expect(f.transport.polls).toBe(1)
})

it('bounds failed poll retries, never duplicates a listener and resets online state on restart', async () => {
  const f = fixture()
  f.transport.pollOffline = true
  await f.node.join(invitation(), '设备')
  for (const delay of [2000,4000,8000,16000,30000,30000]) {
    await vi.waitFor(() => expect(f.node.status()?.retryAt).toBeDefined())
    const remaining = f.node.status()!.retryAt! - Date.now()
    expect(remaining).toBeLessThanOrEqual(delay)
    expect(remaining).toBeGreaterThan(delay - 1000)
    f.node.retry()
    f.node.retry()
  }
  f.transport.pollOffline = false
  const run = f.command('run', 'run')
  f.send(run)
  await f.seen('run','accepted')
  const lastSeenAt = f.node.status()?.lastSeenAt
  expect(lastSeenAt).toBeDefined()
  expect(f.node.status()?.connected).toBe(true)
  await vi.waitFor(() => expect(f.transport.polls).toBe(8))
  f.node.retry()
  f.node.start()
  expect(f.transport.polls).toBe(8)
  await f.restart()
  expect(f.node.status()).toMatchObject({connected:false,confirmed:true,lastSeenAt,active:1})
  expect(f.node.status()?.retryAt).toBeUndefined()
  f.send(run)
  await vi.waitFor(() => expect(f.node.status()?.connected).toBe(true))
  expect(f.prompts).toHaveLength(1)
})

it('recovers queued replies without duplicating a prompt or letting a healthy poll hide event failure', async () => {
  const f = fixture()
  f.transport.offline = true
  await f.node.join(invitation(), '设备')
  const run = f.command('run', 'run')
  f.send(run)
  await vi.waitFor(() => expect(f.node.status()?.retryAt).toBeDefined())
  const pending = f.node.status()!.pendingEvents
  expect(pending).toBeGreaterThan(0)
  f.send(run)
  await vi.waitFor(() => expect(f.transport.polls).toBeGreaterThanOrEqual(3))
  expect(f.node.status()).toMatchObject({pendingEvents:pending,connected:false,active:1})
  f.transport.offline = false
  f.node.retry()
  f.node.retry()
  await f.seen('run','accepted')
  expect(f.node.status()).toMatchObject({pendingEvents:0,connected:true,active:1})
  expect(f.node.status()?.retryAt).toBeUndefined()
  expect(f.prompts).toHaveLength(1)
  expect(new Set(f.events.map(e => e.eventId)).size).toBe(pending)
  expect(f.events).toHaveLength(pending!)
})

it('cannot reconnect a revoked or deliberately disconnected node via retry', async () => {
  const f = fixture()
  f.transport.pollOffline = true
  await f.node.join(invitation(),'设备')
  await vi.waitFor(() => expect(f.node.status()?.retryAt).toBeDefined())
  f.transport.revoked = true
  f.node.retry()
  await vi.waitFor(() => expect(f.node.status()).toBeUndefined())
  f.node.retry()
  await f.restart()
  expect(f.node.status()).toBeUndefined()
  f.transport.revoked = false
  await f.node.join(invitation(),'另一台')
  await vi.waitFor(() => expect(f.node.status()?.retryAt).toBeDefined())
  await f.node.disconnect()
  f.node.retry()
  await f.restart()
  expect(f.node.status()).toBeUndefined()
  expect(f.transport.polls).toBe(2)
})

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
  expect(f.events.filter(e => e.deliveryId === id + '1' && e.kind !== 'received')).toHaveLength(1)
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

it('acknowledges a stop at once when the native runner has no record yet, with one terminal event', async () => {
  const created = Promise.withResolvers<void>()
  const f = fixture(undefined, created.promise)
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await vi.waitFor(() => expect(f.node.status()?.active).toBe(1))
  f.send(f.command('stop', 'stop'))
  await f.seen('stop', 'stopped')
  expect(f.node.status()?.active).toBe(0)
  created.resolve()
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(f.prompts).toHaveLength(0)
  expect(f.cancel).not.toHaveBeenCalled()
  expect(f.events.filter(e => e.kind === 'stopped' || e.kind === 'rejected' || e.kind === 'finished')).toHaveLength(1)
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
  expect(new Set(f.transport.credentials)).toEqual(new Set(['join','poll','check','event']))
  expect(f.transport.headerIssues).toEqual([])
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

function attachment(id: string, content: string, kind: 'image' | 'file' = 'file'): WorkforceInput {
  return {id, name: id + (kind === 'image' ? '.png' : '.txt'), kind, bytes: Buffer.byteLength(content),
    data: Buffer.from(content).toString('base64'), sha256: createHash('sha256').update(content).digest('hex'),
    mediaType: kind === 'image' ? 'image/png' : 'text/plain'}
}

it('uploads each current file and image to the native session once, including an in-flight steer', async () => {
  const f = fixture()
  f.transport.files = true
  const received: {sessionId: string; name: string; mediaType?: string; content: string}[] = []
  const stage = async ({sessionId, name, mediaType, data}: {sessionId:string; name:string; mediaType?:string; data:AsyncIterable<Uint8Array>}) => {
    const chunks = []
    for await (const chunk of data) chunks.push(chunk)
    received.push({sessionId, name, mediaType, content: Buffer.concat(chunks).toString()})
    return {receiptId:'upload-'+received.length, ...mediaType ? {image:{}} : {file:{}}}
  }
  f.services.set('fileUploads', {uploadImageStream:stage, uploadStream:stage})
  await f.node.join(invitation(), '设备')
  const inputs = [attachment('first','file-content'), attachment('second','pixel-value','image')]
  const run = {...f.command('run','run'), inputs}
  f.send(run,run)
  await f.seen('run','accepted')
  expect(f.transport.requestedFiles).toBe(true)
  const steer = {...f.command('steer','add'), inputs:[attachment('third','more')]}
  f.send(steer,steer)
  await f.seen('add','accepted')
  expect(received.map(r => r.content)).toEqual(['file-content','pixel-value','more'])
  expect(received[1]?.mediaType).toBe('image/png')
  expect(received.every(r => r.sessionId === f.prompts[0]?.sessionId)).toBe(true)
  expect(f.prompts.map(p => p.content.flatMap(part => part.type === 'file' ? part.receiptId : [])))
    .toEqual([['upload-1','upload-2'],['upload-3']])
  expect(JSON.stringify(f.prompts)).not.toContain('chief_read_attachment')
  const snapshot = readFileSync(join(f.home,'workforce-node.json'),'utf8')
  expect(snapshot).not.toContain(inputs[0]!.data)
  await f.restart()
  f.send(run)
  await vi.waitFor(() => expect(f.node.status()?.connected).toBe(true))
  expect(received).toHaveLength(3)
})

it('rejects malformed, oversized and unstaged inputs before prompting and reports a refused steer', async () => {
  const f = fixture()
  f.transport.files = true
  await f.node.join(invitation(), '设备')
  const input = attachment('sample','sample bytes')
  f.send({...f.command('run','invalid'), inputs:[{...input,sha256:'bad'}]},
    {...f.command('run','large'), inputs:[attachment('large','x'.repeat(512*1024+1))]},
    {...f.command('run','missing'), inputs:[input]})
  for (const id of ['invalid','large','missing']) await f.seen(id,'rejected')
  expect(f.prompts).toHaveLength(0)
  f.send(f.command('run','valid'))
  await f.seen('valid','accepted')
  f.send({...f.command('steer','add'), inputs:[input]})
  await f.seen('add','rejected')
  expect(f.prompts).toHaveLength(1)
})

it('keeps read-only historical material outside the project and the current owner file list', async () => {
  const f = fixture()
  f.transport.files = true
  const dir = mkdtempSync(join(tmpdir(),'node-dsh-assets-'))
  cleanups.push(async () => rmSync(dir,{recursive:true,force:true}))
  const path = join(dir,'original')
  const input = {...attachment('archive','historical'),readOnly:true}
  f.services.set('attachments',{
    async saveFileStream({data}: {data:AsyncIterable<Uint8Array>}) {
      for await (const chunk of data) writeFileSync(path,chunk,{mode:0o400})
      return {name:input.name,bytes:input.bytes,attachmentId:input.sha256}
    },
    fileHostPath: () => path,
  })
  await f.node.join(invitation(), '设备')
  f.send({...f.command('run','run'),inputs:[input]})
  await f.seen('run','accepted')
  expect(f.prompts[0]?.content.some(part => part.type === 'file')).toBe(false)
  expect(JSON.stringify(f.prompts[0]?.content)).toContain(path)
  f.emit('assistant/message',{message:{content:'材料 '+path}})
  f.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await f.seen('run','finished')
  expect(JSON.stringify(f.events)).not.toContain(path)
})

it.each([true,false])('freezes files=%s on dispatch, survives reboot and persists the first complete output', async files => {
  const f = fixture()
  f.transport.files = files
  await f.node.join(invitation(), '设备')
  f.send(f.command('run','run'))
  await f.seen('run','accepted')
  f.transport.files = !files
  await f.restart()
  f.send()
  await vi.waitFor(() => expect(f.node.status()?.connected).toBe(true))
  f.transport.offline = true
  const path = join(f.home,'result.md')
  writeFileSync(path,'first version')
  f.emit('assistant/message',{message:{content:'[结果](result.md)'}})
  f.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  writeFileSync(path,'changed')
  f.transport.offline = false
  await f.restart()
  await f.seen('run','finished')
  const event = f.events.at(-1)!
  expect(event.text).toBe('[结果](result.md)')
  if (files) expect(Buffer.from(event.files![0]!.data,'base64').toString()).toBe('first version')
  else expect(event.files).toBeUndefined()
  expect(JSON.stringify(f.events)).not.toContain(f.home)
})

it('按原生回合绑定背景工具，校验参数并只取本次中心授权的文字', async () => {
  const f = fixture()
  await f.node.join(invitation(), '节点')
  f.send({...f.command('run','first'),context:true})
  await f.seen('first','accepted')
  expect(f.transport.requestedContext).toBe(true)
  expect(f.definition().name).toBe('chief_workforce_context')
  expect(f.visible()).toBe(true)
  expect(f.visible('another')).toBe(false)
  await expect(f.context({},'another')).rejects.toThrow('无法读取')
  for (const invalid of [{deliveryId:'other'},{query:' '},{limit:13},{before:0}]) await expect(f.context(invalid)).rejects.toThrow()
  const controller = new AbortController()
  controller.abort()
  await expect(f.context({}, undefined, controller.signal)).rejects.toThrow('无法读取')
  expect(f.contexts).toHaveLength(0)
  const row = {seq:8,author:'主人',text:'背景样本'}
  f.transport.context = async () => Response.json({messages:[{...row,secret:'hidden'}],nextBefore:8,scope:'private'})
  const page = await f.context({query:' 原文 ',before:12,limit:2})
  expect(page).toEqual({messages:[row],nextBefore:8})
  expect(JSON.stringify(f.definition().output.render({},page))).toContain(row.text)
  expect(f.contexts[0]).toEqual({query:'原文',before:12,limit:2,executionId:'exec',deliveryId:'first',key:[...f.keys][0],deviceId:'device'})
  expect(readFileSync(join(f.home,'workforce-node.json'),'utf8')).not.toMatch(/背景样本|原文/)
  f.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await f.seen('first','finished')
  expect(f.visible()).toBe(false)
  await expect(f.context({})).rejects.toThrow('无法读取')
  f.send({...f.command('continue','next'),context:true})
  await f.seen('next','accepted')
  await f.context({})
  expect(f.contexts.at(-1)).toMatchObject({deliveryId:'next',limit:8})
  expect(JSON.stringify(f.events)).not.toMatch(/背景样本|原文/)
  const previous = f.definition()
  await f.restart()
  await vi.waitFor(() => expect(f.visible()).toBe(true))
  await expect(previous.execute({}, {agent:{id:f.prompts[0]!.sessionId} as Agent,signal:new AbortController().signal})).rejects.toThrow('无法读取')
  await f.context({})
  expect(f.contexts.at(-1)).toMatchObject({deliveryId:'next'})
  await f.node.disconnect()
  expect(f.visible()).toBe(false)
})

it('只读节点工单仍经权限复核，叫停后不接收迟到的背景', async () => {
  const f = fixture()
  await f.node.join(invitation(),'节点')
  f.send({...f.command('run','run'),context:true,order:{id:'order',memberId:'engineer',permission:'read-only'}})
  await f.seen('run','accepted')
  expect(await f.tool('chief_workforce_context',{})).toEqual({kind:'allow'})
  expect(f.checks).toHaveLength(2)
  f.transport.context = async () => { throw Error('private URL') }
  await expect(f.context({})).rejects.toThrow('无法读取')
  f.transport.context = async () => Response.json({messages:[{seq:3, author:'主人', text:'too new'}]})
  await expect(f.context({before:3})).rejects.toThrow('无法读取')
  const late = Promise.withResolvers<Response>()
  f.transport.context = () => late.promise
  const page = f.context({})
  await f.node.stop()
  expect(f.visible()).toBe(false)
  late.resolve(Response.json({messages:[{seq:3, author:'主人', text:'private'}]}))
  await expect(page).rejects.toThrow('无法读取')
})

it('旧中心和计划回合不开放背景工具', async () => {
  const f = fixture()
  await f.node.join(invitation(),'节点')
  f.send(f.command('run','run'))
  await f.seen('run','accepted')
  expect(f.visible()).toBe(false)
  await expect(f.context({})).rejects.toThrow('无法读取')
  f.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await f.seen('run','finished')
  f.send({...f.command('run','plan','other'),context:true,order:{id:'order',memberId:'engineer',permission:'read-only',planKey:'step'}})
  await f.seen('plan','accepted')
  expect(f.visible()).toBe(false)
  await expect(f.context({})).rejects.toThrow('无法读取')
  expect(f.contexts).toHaveLength(0)
})

function codingFixture(steerWaitMs?: number) {
  const f = fixture(undefined, undefined, steerWaitMs)
  mkdirSync(join(f.home,'lib'))
  writeFileSync(join(f.home,'lib','coding-gate-hook.js'),'')
  for (const name of ['codex','claude']) writeFileSync(join(f.home,name),'',{mode:0o700})
  vi.stubEnv('PATH',f.home)
  return f
}

function hook(env: NodeJS.ProcessEnv): Promise<{decision:string}> {
  return new Promise((resolve, reject) => {
    const socket = connect(env.SUPERHUB_GATE_SOCKET!, () => socket.write(JSON.stringify({
      token:env.SUPERHUB_GATE_TOKEN, tool_name:'Bash', tool_input:{command:'pwd'}, private:'ignore',
    }) + '\n'))
    let body = ''
    socket.on('data', chunk => { body += chunk })
    socket.on('error', reject)
    socket.on('end', () => resolve(JSON.parse(body)))
  })
}

it.each(['codex','claude-code'] as const)('runs %s under the node account, checks the exact order at the center and reports steers', async executor => {
  const f = codingFixture()
  const order = {id:'order', memberId:'engineer', permission:'ask' as const}
  const reply = Promise.withResolvers<string>()
  const h = cliHost(async (spec, _prompt, {say,take,nextSteer}) => {
    if (executor === 'claude-code') say({type:'system',subtype:'init',session_id:'claude-1'})
    try { reply.resolve((await hook(spec.env!)).decision) } catch (error) { reply.reject(error) }
    await nextSteer()
    if (executor === 'codex') {
      say({type:'item.completed',item:{id:'m',type:'agent_message',text:'核查完毕'}})
      say({type:'turn.completed'})
    } else {
      take()
      say({type:'result',subtype:'success',num_turns:1,session_id:'claude-1',result:'核查完毕'})
    }
    return 0
  })
  f.services.set('subprocess',h.subprocess)
  f.transport.check = async () => Response.json({decision:f.checks.at(-1)?.request ? 'deny' : 'allow',reason:'中心核验'})
  await f.node.join(invitation(),'设备')
  const start = {...f.command('run','start'),executor,order}
  f.send(start,start)
  await f.seen('start','accepted')
  expect(f.transport.coding).toBe(true)
  expect(await reply.promise).toBe('deny')
  expect(f.checks.at(-1)).toMatchObject({executionId:'exec',deliveryId:'start'})
  expect(f.checks.at(-1)?.request).toEqual({tool_name:'Bash',tool_input:{command:'pwd'}})
  expect(h.calls[0]?.spec.env?.SUPERHUB_GATE_REQUIRE_ORDER).toBe('1')
  expect(h.calls[0]?.spec.cwd).toBe(f.home)
  expect(h.calls[0]?.spec.argv[0]).toBe(join(f.home,executor === 'codex' ? 'codex':'claude'))
  expect(h.calls[0]?.prompt).toContain('工程师')
  f.send(f.command('steer','wrong'),{...f.command('steer','more'),executor,order})
  await f.seen('wrong','rejected')
  await f.seen('more','accepted')
  await f.seen('start','finished')
  expect(h.calls).toHaveLength(1)
  expect(f.prompts).toHaveLength(0)
  expect(f.events.at(-1)).toMatchObject({status:'completed',text:'核查完毕'})
})

it('never falls back to DSH for unknown executors or unavailable node tools', async () => {
  const f = fixture()
  await f.node.join(invitation(),'设备')
  f.send({...f.command('run','invalid'),executor:'other'} as unknown as WorkforceCommand,
    {...f.command('run','missing','other'),executor:'codex'})
  await f.seen('invalid','rejected')
  await f.seen('missing','rejected')
  expect(f.prompts).toHaveLength(0)
})

it('does not restart a CLI process for an active delivery recovered after a crash', async () => {
  const f = codingFixture()
  const h = cliHost(async (_spec,_prompt,{interrupted}) => { await interrupted; return 0 })
  f.services.set('subprocess',h.subprocess)
  await f.node.join(invitation(),'设备')
  const cmd = {...f.command('run','start'),executor:'codex' as const}
  f.send(cmd)
  await f.seen('start','accepted')
  await f.restart()
  f.send(cmd)
  await f.seen('start','unknown')
  expect(h.calls).toHaveLength(1)
  expect(f.prompts).toHaveLength(0)
})

it('retires a CLI delivery that cannot be reattached so a later stop is acknowledged at once', async () => {
  const f = codingFixture()
  const h = cliHost(async (_spec,_prompt,{interrupted}) => { await interrupted; return 0 })
  f.services.set('subprocess',h.subprocess)
  await f.node.join(invitation(),'设备')
  const cmd = {...f.command('run','start'),executor:'codex' as const}
  f.send(cmd)
  await f.seen('start','accepted')
  await f.restart()
  f.send(cmd)
  await f.seen('start','unknown')
  await vi.waitFor(() => expect(f.node.status()?.active).toBe(0))
  f.send({...cmd,kind:'stop',deliveryId:'stop'})
  await f.seen('stop','stopped')
  f.send({...cmd,kind:'steer',deliveryId:'late',text:'补充'},{...cmd,kind:'continue',deliveryId:'again',text:'继续'})
  await f.seen('late','rejected')
  await f.seen('again','stopped')
  expect(h.calls).toHaveLength(1)
  expect(f.node.status()?.active).toBe(0)
  expect(f.events.filter(e => e.kind === 'stopped')).toHaveLength(2)
})

it('acknowledges a stop recovered before the node restarted when the CLI process is gone', async () => {
  const f = codingFixture()
  const h = cliHost(async (_spec,_prompt,{interrupted}) => { await interrupted; return 0 })
  f.services.set('subprocess',h.subprocess)
  await f.node.join(invitation(),'设备')
  const cmd = {...f.command('run','start'),executor:'codex' as const}
  f.send(cmd)
  await f.seen('start','accepted')
  f.transport.offline = true
  await f.node.stop()
  await f.restart()
  f.transport.offline = false
  f.node.retry()
  await f.seen('start','stopped')
  expect(f.events.filter(e => e.deliveryId === 'start').map(e => e.kind)).not.toContain('unknown')
  expect(f.node.status()?.active).toBe(0)
})

it.each([true,false])('stages CLI files outside the project and rechecks authorization after storage (allow=%s)', async allow => {
  const f = codingFixture()
  f.transport.files = true
  const dir = mkdtempSync(join(tmpdir(),'node-cli-assets-'))
  cleanups.push(async () => rmSync(dir,{recursive:true,force:true}))
  const path = join(dir,'original')
  const input = attachment('report','immutable')
  f.services.set('attachments',{
    async saveFileStream({data}: {data:AsyncIterable<Uint8Array>}) {
      for await (const chunk of data) writeFileSync(path,chunk,{mode:0o400})
      return {name:input.name,bytes:input.bytes,attachmentId:input.sha256}
    },
    fileHostPath: () => path,
  })
  const h = cliHost((_spec, _prompt, {say}) => {
    say({type:'item.completed',item:{id:'m',type:'agent_message',text:'读完 '+path}})
    say({type:'turn.completed'})
    return 0
  })
  f.services.set('subprocess',h.subprocess)
  f.transport.check = async () => Response.json({decision:allow || f.checks.length === 1 ? 'allow' : 'deny',reason:'工单已变化'})
  await f.node.join(invitation(),'设备')
  const order = {id:'order',memberId:'engineer',permission:'read-only' as const}
  f.send({...f.command('run','run'),executor:'codex',inputs:[input],order})
  await f.seen('run',allow ? 'finished' : 'rejected')
  expect(f.checks).toHaveLength(2)
  expect(h.calls).toHaveLength(allow ? 1 : 0)
  expect(readFileSync(path,'utf8')).toBe('immutable')
  if (allow) {
    expect(h.calls[0]?.thread?.sandbox).toBe('read-only')
    expect(JSON.stringify(h.calls[0]?.inputs)).toContain(path)
    expect(f.events.at(-1)?.text).toContain('节点只读附件')
  }
  expect(JSON.stringify(f.events)).not.toContain(path)
})

it('stops only the selected coding delivery and ignores its duplicate', async () => {
  const f = codingFixture()
  const h = cliHost(async (_spec,_prompt,{interrupted}) => { await interrupted; return 0 })
  f.services.set('subprocess',h.subprocess)
  await f.node.join(invitation(),'设备')
  const cmd = {...f.command('run','start'),executor:'codex' as const}
  f.send(cmd)
  await f.seen('start','accepted')
  f.send({...cmd,kind:'stop',deliveryId:'stop'},cmd)
  await f.seen('stop','stopped')
  expect(h.calls).toHaveLength(1)
  expect(f.node.status()?.active).toBe(0)
  expect(f.events.some(e => e.kind === 'finished')).toBe(false)
})

it.each([true,false])('keeps the Claude steer receipt on process failure (replay=%s)', async replay => {
  const f = codingFixture()
  const h = cliHost(async (_spec, _prompt, {say,take,nextSteer}) => {
    say({type:'system',subtype:'init',session_id:'claude-1'})
    await nextSteer()
    if (replay) take()
    return 1
  })
  f.services.set('subprocess',h.subprocess)
  await f.node.join(invitation(),'设备')
  const executor = 'claude-code' as const
  f.send({...f.command('run','start'),executor})
  await f.seen('start','accepted')
  f.send({...f.command('steer','more'),executor,text:'追加要求'})
  await f.seen('start','finished')
  expect(f.events.filter(event => event.deliveryId === 'more').map(event => event.kind)).toEqual(['received', replay ? 'accepted' : 'unknown'])
  expect(f.events.at(-1)?.status).toBe('failed')
})

it('keeps an unconfirmed Claude steer unknown after a successful turn, since the CLI may have read it', async () => {
  const f = codingFixture()
  const h = cliHost(async (_spec, _prompt, {say,nextSteer}) => {
    say({type:'system',subtype:'init',session_id:'claude-1'})
    say({type:'assistant',session_id:'claude-1',message:{content:[{type:'text',text:'正在看'}]}})
    await nextSteer()
    say({type:'result',subtype:'success',session_id:'claude-1',num_turns:1,result:'看完了'})
    return 0
  }, {replay:false})
  f.services.set('subprocess',h.subprocess)
  await f.node.join(invitation(),'设备')
  const executor = 'claude-code' as const
  f.send({...f.command('run','start'),executor})
  await f.seen('start','accepted')
  f.send({...f.command('steer','more'),executor,text:'追加要求'})
  await f.seen('start','finished')
  expect(h.calls[0]?.steers).toEqual(['追加要求'])
  expect(f.events.at(-1)?.status).toBe('completed')
  expect(f.events.filter(event => event.deliveryId === 'more').map(event => event.kind)).toEqual(['received','unknown'])
})

it('reports a Claude steer the turn took as accepted even when its echo differs from the written words', async () => {
  const f = codingFixture()
  const h = cliHost(async (_spec, _prompt, {say,nextSteer}) => {
    say({type:'system',subtype:'init',session_id:'claude-1'})
    await nextSteer()
    say({type:'user',isReplay:true,session_id:'claude-1',message:{role:'user',content:[{type:'text',text:'改写过的追加要求'}]}})
    say({type:'result',subtype:'success',session_id:'claude-1',num_turns:1,result:'看完了'})
    return 0
  })
  f.services.set('subprocess',h.subprocess)
  await f.node.join(invitation(),'设备')
  const executor = 'claude-code' as const
  f.send({...f.command('run','start'),executor})
  await f.seen('start','accepted')
  f.send({...f.command('steer','more'),executor,text:'追加要求'})
  await f.seen('start','finished')
  expect(f.events.at(-1)?.status).toBe('completed')
  expect(f.events.filter(event => event.deliveryId === 'more').map(event => event.kind)).toEqual(['received','accepted'])
})

it.each([true,false])('distinguishes Codex steer refusal from a lost RPC response (lost=%s)', async lost => {
  const f = codingFixture()
  const h = cliHost(async (_spec, _prompt, {nextSteer,interrupted}) => {
    await (lost ? nextSteer() : interrupted)
    return 1
  }, {loseSteerReply:lost,refuseSteer:!lost})
  f.services.set('subprocess',h.subprocess)
  await f.node.join(invitation(),'设备')
  const executor = 'codex' as const
  f.send({...f.command('run','start'),executor})
  await f.seen('start','accepted')
  f.send({...f.command('steer','more'),executor,text:'追加要求'})
  await f.seen('more',lost ? 'unknown' : 'rejected')
  if (lost) await f.seen('start','finished')
  expect(f.events.filter(event => event.deliveryId === 'more').map(event => event.kind)).toEqual(['received', lost ? 'unknown' : 'rejected'])
})

it('does not resubmit a resumed Codex turn when turn/start has no acknowledgment', async () => {
  const f = codingFixture()
  const h = cliHost((_spec,_prompt,{say}) => {
    say({type:'turn.completed'})
    return 0
  })
  f.services.set('subprocess',h.subprocess)
  await f.node.join(invitation(),'设备')
  const executor = 'codex' as const
  f.send({...f.command('run','first'),executor})
  await f.seen('first','finished')
  const broken = cliHost(() => 1,{loseStartReply:true})
  f.services.set('subprocess',broken.subprocess)
  const next = {...f.command('continue','next'),executor}
  f.send(next,next)
  await f.seen('next','unknown')
  expect(broken.calls).toHaveLength(1)
  expect(broken.calls[0]?.resume).toBe('thread-1')
  expect(f.events.filter(event => event.deliveryId === 'next').map(event => event.kind)).toEqual(['received','unknown'])
})

/** A coding turn that ends when told to, with the runner's steer call under the test's control. */
function lingeringSteer(steerWaitMs?: number) {
  const f = codingFixture(steerWaitMs)
  const release = Promise.withResolvers<void>()
  const h = cliHost(async (_spec,_prompt,{say}) => {
    await release.promise
    say({type:'item.completed',item:{id:'m',type:'agent_message',text:'核查完毕'}})
    say({type:'turn.completed'})
    return 0
  })
  f.services.set('subprocess',h.subprocess)
  const called = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<'steered' | 'rejected'>()
  const spy = vi.spyOn(CodingMemberRunner.prototype,'steer').mockImplementation(() => { called.resolve(); return answer.promise })
  cleanups.push(async () => { spy.mockRestore() })
  const kinds = (deliveryId: string) => f.events.filter(event => event.deliveryId === deliveryId).map(event => event.kind)
  const start = async () => {
    await f.node.join(invitation(),'设备')
    f.send({...f.command('run','start'),executor:'codex'})
    await f.seen('start','accepted')
    f.send({...f.command('steer','more'),executor:'codex',text:'追加要求'})
    await called.promise
    await f.seen('more','received')
  }
  return {...f, h, release, answer, kinds, start, f}
}

const settle = () => new Promise(resolve => setTimeout(resolve, 50))

it.each(['steered','rejected'] as const)('a normal coding turn end waits for an in-flight steer to return (%s)', async outcome => {
  const t = lingeringSteer()
  await t.start()
  t.release.resolve()
  await t.seen('start','finished')
  await settle()
  expect(t.kinds('more')).toEqual(['received'])
  expect(t.node.status()?.active).toBe(0)
  t.answer.resolve(outcome)
  const kind = outcome === 'steered' ? 'accepted' : 'rejected'
  await t.seen('more',kind)
  await settle()
  expect(t.kinds('more')).toEqual(['received',kind])
  // The center releases the held end once this real outcome arrives.
  const order = t.events.map(event => event.deliveryId + ':' + event.kind)
  expect(order.indexOf('start:finished')).toBeLessThan(order.indexOf('more:' + kind))
})

it('bounds the wait for an in-flight steer after the turn end and ignores its late answer', async () => {
  const t = lingeringSteer(100)
  await t.start()
  t.release.resolve()
  await t.seen('start','finished')
  await t.seen('more','unknown')
  t.answer.resolve('steered')
  await settle()
  expect(t.kinds('more')).toEqual(['received','unknown'])
})

it('reports an in-flight steer left at a turn end as unknown after the node restarts, once', async () => {
  const t = lingeringSteer()
  await t.start()
  t.release.resolve()
  await t.seen('start','finished')
  await settle()
  await t.restart()
  await t.seen('more','unknown')
  t.answer.resolve('steered')
  await settle()
  expect(t.kinds('more')).toEqual(['received','unknown'])
  await t.restart()
  await settle()
  expect(t.kinds('more')).toEqual(['received','unknown'])
})

it('a stop settles an in-flight steer at once and its late answer adds nothing', async () => {
  const t = lingeringSteer()
  await t.start()
  t.send({...t.command('stop','stop'),executor:'codex'})
  await t.seen('stop','stopped')
  await settle()
  expect(t.kinds('more')).toEqual(['received','unknown'])
  t.answer.resolve('steered')
  await settle()
  expect(t.kinds('more')).toEqual(['received','unknown'])
  expect(t.events.filter(event => event.kind === 'stopped')).toHaveLength(1)
  expect(t.events.some(event => event.kind === 'finished')).toBe(false)
})

it.each([
  ['a failed call', () => Error('lost'), 'unknown'],
  ['refused input', () => new MemberInputError('附件无效'), 'rejected'],
] as const)('reports a steer whose runner call throws (%s) exactly once', async (_label, failure, kind) => {
  const t = lingeringSteer()
  await t.start()
  t.answer.reject(failure())
  await t.seen('more',kind)
  t.release.resolve()
  await t.seen('start','finished')
  await settle()
  expect(t.kinds('more')).toEqual(['received',kind])
})

it('confirms each recorded run, continuation and steer once, but not stops or deliveries refused at once', async () => {
  const f = fixture()
  await f.node.join(invitation(),'设备')
  const run = f.command('run','start')
  f.send(run,run)
  await f.seen('start','accepted')
  f.send(f.command('steer','more'),{...f.command('steer','wrong'),sessionKey:'other'})
  await f.seen('more','received')
  await f.seen('wrong','rejected')
  f.emit('assistant/message', {message: {content: '已完成'}})
  f.emit('turn/end', {turn: 1, reason: {kind: 'completed'}})
  await f.seen('start','finished')
  f.send(f.command('continue','next'))
  await f.seen('next','received')
  f.send(f.command('stop','stop','idle'))
  await f.seen('stop','stopped')
  const kinds = (deliveryId: string) => f.events.filter(event => event.deliveryId === deliveryId).map(event => event.kind)
  expect(kinds('start')[0]).toBe('received')
  expect(kinds('start').filter(kind => kind === 'received')).toHaveLength(1)
  expect(kinds('wrong')).toEqual(['rejected'])
  expect(kinds('stop')).toEqual(['stopped'])
  expect(kinds('next')[0]).toBe('received')
})

it('treats a 403 without the credential code, also a proxy page, as temporary and keeps the node state', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await f.seen('run', 'accepted')
  const file = join(f.home, 'workforce-node.json')
  for (const refuse of [
    () => Response.json({error: '缺少请求标记'}, {status: 403}),
    () => new Response('<html>Forbidden</html>', {status: 403, headers: {'content-type': 'text/html'}}),
  ]) {
    f.transport.refuse = refuse
    f.send()
    await vi.waitFor(() => expect(f.node.status()?.retryAt).toBeDefined())
    expect(f.node.status()).toMatchObject({connected: false, active: 1, issue: expect.stringContaining('反向代理')})
    expect(JSON.parse(readFileSync(file, 'utf8')).key).toBe([...f.keys][0])
    f.transport.refuse = undefined
    f.node.retry()
    f.send()
    await vi.waitFor(() => expect(f.node.status()?.connected).toBe(true))
    expect(f.node.status()?.issue).toBeUndefined()
  }
  // A refused event is retried in order, then the turn's reply still arrives.
  f.transport.refuse = () => new Response('maintenance', {status: 403})
  f.emit('assistant/message', {message: {content: '已完成'}})
  f.emit('turn/end', {turn: 1, reason: {kind: 'completed'}})
  await vi.waitFor(() => expect(f.node.status()?.issue).toContain('反向代理'))
  expect(f.node.status()?.pendingEvents).toBeGreaterThan(0)
  f.transport.refuse = undefined
  f.node.retry()
  await f.seen('run', 'finished')
  await vi.waitFor(() => expect(f.node.status()).toMatchObject({pendingEvents: 0, active: 0}))
  expect(f.keys.size).toBe(1)
  expect(f.prompts).toHaveLength(1)
})

it('only the credential code disconnects and deletes the node state', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await f.seen('run', 'accepted')
  f.transport.revoked = true
  f.send()
  await vi.waitFor(() => expect(f.node.status()).toBeUndefined())
  expect(existsSync(join(f.home, 'workforce-node.json'))).toBe(false)
  expect(f.cancel).toHaveBeenCalled()
})

it('drops an event the center refuses for good and keeps sending the rest in order', async () => {
  const f = fixture()
  let transient = 0
  f.transport.event = event => {
    if (event.deliveryId === 'run' && event.kind === 'received') return Response.json({error: '事件与节点投递不符',code:'workforce-event-rejected'}, {status: 409})
    // A gateway's 400 page is not the center's verdict: retry it.
    if (event.kind === 'accepted' && transient++ === 0) return new Response('<html>Bad Request</html>', {status: 400})
  }
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await vi.waitFor(() => expect(f.node.status()?.retryAt).toBeDefined())
  f.node.retry()
  await f.seen('run', 'accepted')
  expect(f.events.filter(event => event.deliveryId === 'run').map(event => event.kind)).not.toContain('received')
  expect(transient).toBe(2)
  expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('中心拒收'))
  f.emit('assistant/message', {message: {content: '已完成'}})
  f.emit('turn/end', {turn: 1, reason: {kind: 'completed'}})
  await f.seen('run', 'finished')
  await vi.waitFor(() => expect(f.node.status()?.pendingEvents).toBe(0))
})

it('resends a final reply without its files once the center refuses their size', async () => {
  const f = fixture()
  f.transport.files = true
  const refused: WorkforceEvent[] = []
  f.transport.event = event => {
    if (event.kind !== 'finished' || !event.files) return
    refused.push(event)
    return Response.json({error:'请求体过大',code:'workforce-event-rejected'}, {status:413})
  }
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await f.seen('run', 'accepted')
  writeFileSync(join(f.home, 'result.md'), '报告')
  f.emit('assistant/message', {message: {content: '[结果](result.md)'}})
  f.emit('turn/end', {turn: 1, reason: {kind: 'completed'}})
  await f.seen('run', 'finished')
  expect(refused).toHaveLength(1)
  const final = f.events.find(event => event.kind === 'finished')!
  expect(final).toMatchObject({text: '[结果](result.md)', status: 'completed'})
  expect(final.files).toBeUndefined()
  expect(final.deliveryIssues).toEqual([expect.stringContaining('超出中心接收上限')])
  expect(final.eventId).not.toBe(refused[0]!.eventId)
  await vi.waitFor(() => expect(f.node.status()?.pendingEvents).toBe(0))
})

it('keeps the recent receipt lists bounded without losing active, lingering or unsent work', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await f.seen('run', 'accepted')
  await f.node.dispose()
  const file = join(f.home, 'workforce-node.json')
  const state = JSON.parse(readFileSync(file, 'utf8'))
  const filler = (prefix: string) => Array.from({length: 1500}, (_, i) => prefix + i)
  state.received = ['out-d', 'linger-d', ...state.received, ...filler('r-')]
  state.stopped = ['out-e', 'linger-e', 'exec', ...filler('s-')]
  state.outbox.push({eventId: 'unsent', executionId: 'out-e', deliveryId: 'out-d', kind: 'stopped'})
  state.lingering = [{executionId: 'linger-e', deliveryId: 'linger-d'}]
  writeFileSync(file, JSON.stringify(state))
  f.transport.offline = true
  await f.restart()
  const saved = () => JSON.parse(readFileSync(file, 'utf8')) as {received: string[]; stopped: string[]; active: unknown[]}
  await vi.waitFor(() => expect(saved().received.length).toBeLessThan(1100))
  const {received, stopped, active} = saved()
  expect(active).toHaveLength(1)
  expect(received).toEqual(expect.arrayContaining(['run', 'out-d', 'linger-d', 'r-1499']))
  expect(received).not.toContain('r-0')
  expect(stopped).toEqual(expect.arrayContaining(['out-e', 'linger-e', 'exec', 's-1499']))
  expect(stopped).not.toContain('s-0')
  // A redelivered recent or active delivery is still recognized.
  f.send(f.command('run', 'run'), {...f.command('run', 'r-1499'), executionId: 'gone'})
  f.send(f.command('stop', 'halt', 'idle'))
  await vi.waitFor(() => expect(saved().received).toContain('halt'))
  expect(saved().active).toHaveLength(1)
  expect(f.prompts).toHaveLength(1)
  f.transport.offline = false
  f.node.retry()
  await f.seen('halt', 'stopped')
  await f.seen('out-d', 'stopped')
  expect(f.events.some(event => event.deliveryId === 'r-1499')).toBe(false)
  expect(f.events.filter(event => event.deliveryId === 'run' && event.kind === 'rejected')).toHaveLength(0)
})

it('resends a final reply once without files or delivery issues when the center took no files for this delivery', async () => {
  const f = fixture()
  f.transport.files = true
  const refused: WorkforceEvent[] = []
  f.transport.event = event => {
    if (event.kind !== 'finished' || !event.files && !event.deliveryIssues) return
    refused.push(event)
    return Response.json({error: '这次投递未启用文件传递',code:'workforce-event-rejected'}, {status: 409})
  }
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await f.seen('run', 'accepted')
  writeFileSync(join(f.home, 'result.md'), '报告')
  f.emit('assistant/message', {message: {content: '[结果](result.md)'}})
  f.emit('turn/end', {turn: 1, reason: {kind: 'completed'}})
  await f.seen('run', 'finished')
  expect(refused).toHaveLength(1)
  const final = f.events.find(event => event.kind === 'finished')!
  expect(final.files).toBeUndefined()
  expect(final.deliveryIssues).toBeUndefined()
  expect(final.text).toMatch(/^\[结果\]\(result\.md\)\n\n（交付文件未能带回/)
  expect(final.eventId).not.toBe(refused[0]!.eventId)
  await vi.waitFor(() => expect(f.node.status()).toMatchObject({pendingEvents: 0, connected: true}))
  expect(f.node.status()?.issue).toBeUndefined()
})

it('drops a final reply the center keeps refusing after one resend without files', async () => {
  const f = fixture()
  f.transport.files = true
  const attempts: WorkforceEvent[] = []
  // The center already holds a different final reply for this delivery: every other content conflicts.
  f.transport.event = event => {
    if (event.kind !== 'finished') return
    attempts.push(event)
    return Response.json({error: '同一投递的交付内容已改变',code:'workforce-event-rejected'}, {status: 409})
  }
  await f.node.join(invitation(), '设备')
  f.send(f.command('run', 'run'))
  await f.seen('run', 'accepted')
  writeFileSync(join(f.home, 'result.md'), '报告')
  f.emit('assistant/message', {message: {content: '[结果](result.md)'}})
  f.emit('turn/end', {turn: 1, reason: {kind: 'completed'}})
  await vi.waitFor(() => expect(f.node.status()?.pendingEvents).toBe(0))
  expect(attempts.map(event => !!event.files)).toEqual([true, false])
  expect(f.warn).toHaveBeenCalledWith(expect.stringContaining('中心拒收'))
  f.send(f.command('run', 'next', 'other'))
  await f.seen('next', 'accepted')
})

it.each([400,409,413,426])('keeps the complete final reply across gateway HTTP %i and restart', async status => {
  const f = fixture()
  f.transport.files = true
  const attempts: WorkforceEvent[] = []
  f.transport.event = event => {
    if (event.kind !== 'finished') return
    attempts.push(event)
    if (attempts.length === 1) return Response.json({error:'gateway',code:'other'}, {status})
  }
  await f.node.join(invitation(), '设备')
  f.send(f.command('run','run'))
  await f.seen('run','accepted')
  writeFileSync(join(f.home,'result.md'),'原始文件')
  f.emit('assistant/message',{message:{content:'[结果](result.md)'}})
  f.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await vi.waitFor(() => expect(f.node.status()?.retryAt).toBeDefined())
  expect(attempts).toHaveLength(1)
  expect(attempts[0]?.files).toHaveLength(1)
  expect(JSON.parse(readFileSync(join(f.home,'workforce-node.json'),'utf8')).outbox[0]).toEqual(attempts[0])
  await f.restart()
  await f.seen('run','finished')
  expect(attempts).toEqual([attempts[0],attempts[0]])
  expect(f.keys.size).toBe(1)
  expect(f.prompts).toHaveLength(1)
})

it('retries a text-only reply after a temporary JSON gateway error', async () => {
  const f = fixture()
  const attempts: WorkforceEvent[] = []
  f.transport.event = event => {
    if (event.kind !== 'finished') return
    attempts.push(event)
    if (attempts.length === 1) return Response.json({error:'temporary gateway error'}, {status:400})
  }
  await f.node.join(invitation(), '设备')
  f.send(f.command('run','run'))
  await f.seen('run','accepted')
  f.emit('assistant/message',{message:{content:'唯一回话'}})
  f.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await vi.waitFor(() => expect(f.node.status()?.retryAt).toBeDefined())
  f.node.retry()
  await f.seen('run','finished')
  expect(attempts).toEqual([attempts[0],attempts[0]])
  expect(f.events.filter(event => event.kind === 'finished')).toHaveLength(1)
})

it('reports its capabilities once confirmed, then only their digest until they change, the center forgets them or the node restarts', async () => {
  const f = fixture()
  let stored: string | undefined
  f.transport.acknowledge = (hash, sent) => { if (sent) stored = hash; return stored }
  await f.node.join(invitation(), '设备')
  const release = async (count: number) => {
    await vi.waitFor(() => expect(f.transport.reports).toHaveLength(count))
    f.send()
  }
  await release(1)
  // Not yet known to be confirmed: never the full report.
  expect(f.transport.reports[0]).not.toHaveProperty('capabilities')
  await release(2)
  const hash = f.transport.reports[1]!.capabilitiesHash
  expect(hash).toMatch(/^[0-9a-f]{64}$/)
  expect(f.transport.reports[1]!.capabilities).toEqual(f.transport.local)
  await release(3)
  expect(f.transport.reports[2]).toEqual({capabilitiesHash: hash})
  // The center lost what it stored: send again.
  stored = 'f'.repeat(64)
  await release(4)
  await release(5)
  expect(f.transport.reports[4]!.capabilities).toEqual(f.transport.local)
  await release(6)
  expect(f.transport.reports[5]).toEqual({capabilitiesHash: hash})
  // An older center answers without a digest: the report goes out once, not on every poll.
  f.transport.acknowledge = undefined
  await f.restart()
  // The first poll after a restart may leave before the local list is built.
  let count = 7
  while (count < 10 && !f.transport.reports[count - 2]?.capabilities) await release(count++)
  expect(f.transport.reports[count - 2]!.capabilities).toEqual(f.transport.local)
  await release(count)
  expect(f.transport.reports[count - 1]).toEqual({capabilitiesHash: hash})
  f.send()
})

it('reports again when a center upgraded after the node answers that it holds nothing', async () => {
  const f = fixture()
  await f.node.join(invitation(), '设备')
  const release = async (count: number) => {
    await vi.waitFor(() => expect(f.transport.reports).toHaveLength(count))
    f.send()
  }
  // An older center: no digest in its answers, so the report goes out once.
  await release(1)
  await release(2)
  expect(f.transport.reports[1]!.capabilities).toEqual(f.transport.local)
  const hash = f.transport.reports[1]!.capabilitiesHash
  await release(3)
  expect(f.transport.reports[2]).toEqual({capabilitiesHash: hash})
  // The center was upgraded and has nothing stored: it answers an empty digest, and the node sends the report again.
  let stored = ''
  f.transport.acknowledge = (claimed, sent) => { if (sent) stored = claimed!; return stored }
  await release(4)
  await release(5)
  expect(f.transport.reports[4]!.capabilities).toEqual(f.transport.local)
  await release(6)
  expect(f.transport.reports[5]).toEqual({capabilitiesHash: hash})
  f.send()
})

it('runs the DSH model the owner chose for this device and refuses the turn when the device lacks it', async () => {
  const f = fixture()
  f.services.set('llm', {
    listProviders: () => [{id: 'demo', name: 'Demo'}],
    listModels: async () => [{id: 'one', name: 'One'}],
    resolveModelInfo: async () => ({reasoning: {efforts: [{id: 'high', name: '高'}]}}),
  })
  await f.node.join(invitation(), '设备')
  // Chosen and present: the session switches to it.
  f.send({...f.command('run', 'ok', 'e1'), model: {provider: 'demo', model: 'one', reasoningEffort: 'high'}, strict: true})
  await f.seen('ok', 'accepted')
  expect(f.selections).toEqual([{provider: 'demo', model: 'one', reasoningEffort: 'high'}])
  // Chosen but missing here: the turn is refused with the reason, nothing is prompted.
  const prompts = f.prompts.length
  f.send({...f.command('run', 'missing', 'e2'), sessionKey: 'other', model: {provider: 'demo', model: 'gone'}, strict: true})
  await f.seen('missing', 'rejected')
  expect(f.events.find(e => e.deliveryId === 'missing' && e.kind === 'rejected')?.text).toContain('没有所选模型 demo/gone')
  f.send({...f.command('run', 'effort', 'e3'), sessionKey: 'third', model: {provider: 'demo', model: 'one', reasoningEffort: 'max'}, strict: true})
  await f.seen('effort', 'rejected')
  expect(f.events.find(e => e.deliveryId === 'effort' && e.kind === 'rejected')?.text).toContain('思考深度 max')
  expect(f.prompts).toHaveLength(prompts)
  // An older center sent its liaison's model as a hint: run on, as before.
  f.send({...f.command('run', 'hint', 'e4'), sessionKey: 'fourth', model: {provider: 'demo', model: 'gone'}})
  await f.seen('hint', 'accepted')
})

it.each(['codex', 'claude-code'] as const)('passes the chosen %s model and effort to the tool on the node', async executor => {
  const f = codingFixture()
  const h = cliHost(async (_spec, _prompt, {say}) => {
    if (executor === 'codex') { say({type:'item.completed',item:{id:'m',type:'agent_message',text:'好'}}); say({type:'turn.completed'}) }
    else { say({type:'system',subtype:'init',session_id:'c-1'}); say({type:'result',subtype:'success',num_turns:1,session_id:'c-1',result:'好'}) }
    return 0
  })
  f.services.set('subprocess', h.subprocess)
  await f.node.join(invitation(), '设备')
  const model = executor === 'codex' ? 'gpt-5.5' : 'opus'
  f.send({...f.command('run', 'start'), executor, model: {provider: executor, model}, effort: 'high', strict: true})
  await f.seen('start', 'finished')
  if (executor === 'codex') {
    expect(h.calls[0]!.thread).toMatchObject({model})
    expect(h.calls[0]!.turn).toMatchObject({effort: 'high'})
  } else {
    const argv = h.calls[0]!.spec.argv
    expect(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 4)).toEqual(['--model', 'opus', '--effort', 'high'])
  }
  // Follow the device's configuration: nothing is passed.
  f.send({...f.command('run', 'plain', 'other'), sessionKey: 'plain', executor})
  await f.seen('plain', 'finished')
  if (executor === 'codex') {
    expect(h.calls[1]!.thread).not.toHaveProperty('model')
    expect(h.calls[1]!.turn).not.toHaveProperty('effort')
  } else expect(h.calls[1]!.spec.argv).not.toContain('--model')
})
