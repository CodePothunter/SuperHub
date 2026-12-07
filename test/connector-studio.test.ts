import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { findConnectorSecrets, parseConnectorSpec } from '../src/core/connector-studio.ts'
import { assertConnectorPublicHost, connectorMask, readConnectorMcpContent } from '../src/dsh/connector-studio-execution.ts'
import type { ConnectorHttpRequest, ConnectorHttpResponse, ConnectorMcpRequest } from '../src/dsh/connector-studio-execution.ts'
import { connectorMcp } from '../src/dsh/connector-studio-mcp.ts'
import type { ManagedConnectorMcp } from '../src/dsh/connector-studio-managed-mcp.ts'
import { connectorStudioRoutes } from '../src/dsh/connector-studio-routes.ts'
import { CONNECTOR_STUDIO_FOLDER, ConnectorStudioStore } from '../src/dsh/connector-studio-store.ts'
import type { ConnectorCredentialRecord, ConnectorCredentials } from '../src/dsh/connector-studio-store.ts'
import type { HostContext } from '../src/dsh/ports.ts'
import { serveApi } from '../src/dsh/http.ts'

const original = 'fixture.ordinary/first+forty=8'
const rotated = 'fixture.ordinary/next+seventy=9'
const firstUrl = 'https://tasks.example.com/v1/items'
const secondUrl = 'https://sensors.example.org/v2/stations'

function tempBrain() { return mkdtempSync(join(tmpdir(), 'connector-studio-')) }
function statePath(brain: string) {
  const dir = join(brain, 'ops', CONNECTOR_STUDIO_FOLDER)
  return join(dir, readdirSync(dir).find(item => item.endsWith('.json'))!)
}

class Credentials implements ConnectorCredentials {
  readonly records = new Map<string, ConnectorCredentialRecord>()
  readonly describeRecord = vi.fn(async (id: string) => ({
    configured: this.records.has(id), writable: true, kind: this.records.get(id)?.kind,
  }))
  readonly readRecord = vi.fn(async (id: string) => this.records.get(id))
  readonly modifyRecord = vi.fn(async (id: string, change: (record: ConnectorCredentialRecord | undefined) => Promise<ConnectorCredentialRecord | undefined>) => {
    const row = await change(this.records.get(id))
    if (row) this.records.set(id, row)
    if (this.interruptWrite) throw Error(original)
    return this.records.get(id)
  })
  readonly deleteRecord = vi.fn(async (id: string) => {
    if (this.interruptDelete) throw Error(original)
    this.records.delete(id)
  })
  interruptWrite = false
  interruptDelete = false
}

function managedHost(work: (input: ConnectorMcpRequest, secret?: string) => Promise<unknown> = async () => {}, rawName = 'search') {
  type Source = Parameters<ManagedConnectorMcp['ensure']>[0]
  const sources = new Map<string, Source>()
  const toolName = (connection: string) => {
    const qualified = `mcp__${connection}__${rawName}`
    const normalized = qualified.replace(/[^A-Za-z0-9_-]/g, '_')
    if (qualified === normalized && qualified.length <= 64) return qualified
    const suffix = createHash('sha256').update(`${connection}\0${rawName}`).digest('hex').slice(0, 12)
    return `${normalized.slice(0, 51)}_${suffix}`
  }
  const identity = (connection: string, tool: string) => sources.has(connection) && toolName(connection) === tool ? connection : undefined
  const dispatch = vi.fn(work)
  const native = {
    ensure: vi.fn(async (source: Source) => { sources.set(source.connection, source) }),
    status: (connection: string) => sources.has(connection)
      ? { status: 'connected' as const, tools: [toolName(connection)] } : { status: 'disconnected' as const, tools: [] },
    catalog: (connection: string) => sources.has(connection) ? { connection, tools: [{ name: toolName(connection), results: 'content' as const,
      inputSchema: { type: 'object', properties: { keyword: { type: 'string' } }, required: ['keyword'] } }] } : undefined,
    identify: async (connection: string, tool: string) => identity(connection, tool),
    canReturnContent: (connection: string, tool: string) => !!identity(connection, tool),
    identifyUpstreamTool(connection: string, tool: string) {
      const bound = identity(connection, tool)
      if (bound) return { identity: bound, upstreamFingerprint: createHash('sha256').update(JSON.stringify(rawName)).digest('hex') }
    },
    invoke: async (input: ConnectorMcpRequest) => {
      const secret = await sources.get(input.connection)?.credential?.()
      input.beforeDispatch()
      const data = await dispatch(input, secret)
      return input.includeContent ? { data, sensitive: [] } : { data: null }
    },
    disconnect: vi.fn((connection: string) => { sources.delete(connection) }),
    dispose() { sources.clear() },
  } satisfies ManagedConnectorMcp
  return { native, sources, dispatch, toolName }
}

const mcpPublic = { name: '任务检索', url: 'https://tasks.example.com/mcp', authentication: 'none' }
const securedMcp = (keyId: string) => ({ ...mcpPublic, authentication: 'bearer', keyId })
const managedSearch = (connection: string, tool: string) => ({
  title: '检索任务', operation: '检索交付', service: '任务系统', resource: '交付清单', effect: 'read',
  transport: { type: 'mcp', connection, tool, args: { keyword: '交付' } },
  output: { mode: 'status' },
})

function readSpec(url = firstUrl, withKey = true) {
  return {
    title: '每周现场交接', operation: '读取目前任务', service: '现场任务', resource: '验收清单', effect: 'read',
    transport: { type: 'http', url, method: 'GET', query: { list: 'delivery' }, ...(withKey ? { credential: { type: 'bearer' } } : {}) },
    output: { mode: 'rows', root: 'items', fields: { id: 'external_id', start: 'due', end: 'finish', title: 'label', detail: 'description' } },
  }
}

function writeSpec(url = secondUrl) {
  return {
    title: '写设备', operation: '登记设备', service: '测试设备', resource: '轴温传感器组', effect: 'write',
    transport: { type: 'http', url, method: 'POST', body: { type: 'temperature', name: '轴温', distinct: 23 },
      idempotencyHeader: 'Idempotency-Key' },
    output: { mode: 'status' },
  }
}

const json = (value: unknown, status = 200): ConnectorHttpResponse => ({ status, body: JSON.stringify(value), contentType: 'application/json' })
const item = (label: string) => ({ external_id: 'r-1', due: '2026-12-02', finish: '2026-12-03', label, description: '私有备注' })

async function draft(store: ConnectorStudioStore, request: string, spec: unknown) {
  const connector = await store.create(request, '请根据资料做一个链接器')
  const staged = await store.stage(connector.id, spec)
  return { id: connector.id, version: staged.candidate!.id }
}

async function publish(store: ConnectorStudioStore, request: string, spec: unknown, credential?: string) {
  const connector = await draft(store, request, spec)
  await store.authorize(connector.id, request + '-approve', connector.version, credential)
  const trial = await store.run(connector.id, request + '-trial', connector.version, true)
  expect(trial.status).toBe('succeeded')
  return connector
}

describe('connector studio descriptor and paste validation', () => {
  it('finds explicit credentials without marking ordinary prose or documented placeholders', () => {
    const marked = '目标是读取 工作 Token：fixture-credential-6789\n{"Authorization":"Bearer unusual-secret-value"}\nkeep me'
    const hits = findConnectorSecrets(marked)
    expect(hits.map(hit => hit.value)).toEqual(['fixture-credential-6789', 'unusual-secret-value'])
    expect(hits.every(hit => marked.slice(hit.start, hit.end) === hit.value)).toBe(true)
    expect(findConnectorSecrets('密钥：需要用你自己的账号\n示例 curl -H "Authorization: Bearer $TOKEN" --api-key=<YOUR_KEY>\n  token: "example-token"')).toEqual([])
    expect(findConnectorSecrets('accessToken="sample.opaque/value"\nAuthorization: Basic encoded-test-value\nToken：本轮合成授权值')
      .map(hit => hit.value)).toEqual(['sample.opaque/value', 'encoded-test-value', '本轮合成授权值'])
    const formatted = 'fixture.ordinary/first&whole-tail'
    expect(connectorMask([formatted]).text('Authorization: Bearer ' + formatted)).toBe('Authorization: Bearer ‹已隐去›')
  })

  it('rejects standalone provider credentials in ordinary owner input before saving any message', async () => {
    const fixture = 'dp_' + 'Ab00123456cdE789'.repeat(2)
    expect(findConnectorSecrets(fixture).map(hit => hit.value)).toEqual([fixture])
    expect(findConnectorSecrets(fixture.slice(0, -1))).toEqual([])
    expect(findConnectorSecrets(fixture + '0')).toEqual([])
    const store = new ConnectorStudioStore(tempBrain())
    await expect(store.create('unsafe-first', fixture)).rejects.toMatchObject({ status: 400 })
    expect(store.list()).toEqual([])
    const ownerText = '请读取我的测试清单'
    const connector = await store.create('safe-first', ownerText)
    await expect(store.appendOwnerMessage(connector.id, 'unsafe-reply', fixture)).rejects.toMatchObject({ status: 400 })
    expect(store.ownerMessages(connector.id).map(message => message.text)).toEqual([ownerText])
  })

  it('accepts fixed business inputs and rejects selectors, inline credentials and private HTTPS destinations', () => {
    const spec = parseConnectorSpec({ ...readSpec(), calendar: 'details' })
    expect(spec.transport).toMatchObject({ url: firstUrl + '?list=delivery', method: 'GET', credential: { type: 'bearer' } })
    function withTransport(transport: Record<string, unknown>) {
      return { ...readSpec(), transport: { ...readSpec().transport, ...transport } }
    }
    for (const url of ['http://public.example.com/x', 'https://example.org@other.example.org/x',
      'https://@example.org', 'https://example.org/x#', 'https://example.org/x?access_token=fixture',
      'https://example.org/x?X-Amz-Signature=fixture']) {
      expect(() => parseConnectorSpec(withTransport({ url }))).toThrow()
    }
    expect(() => parseConnectorSpec(withTransport({ query: { token: 'embedded' } }))).toThrow()
    expect(() => parseConnectorSpec(withTransport({ credential: { type: 'header', name: 'Host' } }))).toThrow()
    expect(() => parseConnectorSpec(withTransport({ redirects: true }))).toThrow()
    expect(() => parseConnectorSpec({ ...readSpec(), output: { mode: 'rows', fields: { title: 'values[0]' } } })).toThrow()
    expect(() => parseConnectorSpec({ ...readSpec(), output: { mode: 'rows', fields: { title: 'password' } } })).toThrow()
    expect(() => parseConnectorSpec({ ...readSpec(), effect: 'write' })).toThrow()
    expect(() => parseConnectorSpec({ ...readSpec(), transport: withTransport({ method: 'POST' }).transport, calendar: 'details' })).toThrow()

    for (const host of ['127.0.0.1', '169.254.169.254', '192.168.1.24', '[::1]', '[::ffff:127.0.0.1]', 'device.local']) {
      expect(() => assertConnectorPublicHost(new URL('https://' + host))).toThrow('公开')
    }
    expect(() => assertConnectorPublicHost(new URL(firstUrl))).not.toThrow()
  })
})

describe('connector studio durable authority', () => {
  it('restores one owner request and native binding, and keeps named keys in the host', async () => {
    const root = tempBrain(), credentials = new Credentials()
    const ownerIgnore = join(root, '.gitignore')
    writeFileSync(ownerIgnore, 'notes/\n')
    const store = new ConnectorStudioStore(root, { credentials })
    const created = await store.create('create-once', '把目前任务放进日历', 'calendar')
    expect(readFileSync(ownerIgnore, 'utf8')).toBe('notes/\n')
    expect(readFileSync(join(root, 'ops', CONNECTOR_STUDIO_FOLDER, '.gitignore'), 'utf8')).toBe('*\n')
    expect((await store.create('create-once', '把目前任务放进日历', 'calendar')).id).toBe(created.id)
    expect(store.list()).toHaveLength(1)
    await expect(store.create('create-once', '另一个输入')).rejects.toMatchObject({ status: 409 })
    await store.appendOwnerMessage(created.id, 'same-answer', '用交付清单')
    await store.appendOwnerMessage(created.id, 'same-answer', '用交付清单')
    expect(store.ownerMessages(created.id)).toHaveLength(2)
    store.markPromptDelivered(created.id, store.ownerMessages(created.id)[0]!.requestId)
    store.bindSession(created.id, 'dsh-native-session')
    store.bindSession(created.id, 'dsh-native-session')
    expect(() => store.bindSession(created.id, 'wrong-session')).toThrow('其他原生会话')

    const key = await store.createKey('create-key', '工作账号', original)
    expect(await store.createKey('create-key', '工作账号', original)).toEqual(key)
    await expect(store.createKey('create-key', '工作账号', rotated)).rejects.toMatchObject({ status: 409 })
    expect(credentials.modifyRecord).toHaveBeenCalledTimes(1)
    expect(credentials.records.size).toBe(1)
    await expect(store.appendOwnerMessage(created.id, 'pasted', 'Authorization: Bearer ' + original)).rejects.toMatchObject({ status: 400 })
    await expect(store.appendOwnerMessage(created.id, 'unmarked', 'here ' + original)).rejects.toMatchObject({ status: 400 })
    const ref = [...credentials.records.keys()][0]!
    expect(await store.knownSecretIn(ref)).toBe(true)
    expect(await store.safeText(['what ' + original, 'nothing'])).toEqual(['what ‹已隐去›', 'nothing'])
    expect(JSON.stringify([key, store.list()])).not.toContain(ref)
    expect(readFileSync(statePath(root), 'utf8')).not.toContain(original)
    store.close()

    const restored = new ConnectorStudioStore(root, { credentials })
    expect(restored.sessionId(created.id)).toBe('dsh-native-session')
    expect(restored.findBySession('dsh-native-session')).toBe(created.id)
    expect(restored.ownerMessages(created.id).map(({ text, delivered }) => [text, delivered])).toEqual([
      ['把目前任务放进日历', true], ['用交付清单', false],
    ])
    expect(await restored.keys()).toEqual([key])
    const other = new ConnectorStudioStore(tempBrain(), { credentials })
    const foreign = await draft(other, 'new-brain', readSpec())
    await expect(other.authorize(foreign.id, 'foreign-key', foreign.version, key.id)).rejects.toMatchObject({ status: 404 })
    expect(await other.keys()).toEqual([])
  })

  it('requires exact authorization, publishes a successful candidate, and masks replies before projection', async () => {
    const root = tempBrain(), credentials = new Credentials()
    const received: ConnectorHttpRequest[] = []
    const transport = { http: vi.fn(async (request: ConnectorHttpRequest) => {
      received.push(request)
      const value = (request.headers.authorization ?? '').slice(7)
      return json({ items: [{ ...item('实际结果 ' + value + ' / ' + encodeURIComponent(value)),
        [value]: 'echo field', ignored: '供应商内部备注', token: value }], echo: value })
    }) }
    const store = new ConnectorStudioStore(root, { credentials, transport })
    const key = await store.createKey('named-key', '布置账号', original)
    const first = await draft(store, 'connector-one', { ...readSpec(), calendar: 'busy' })
    await expect(store.run(first.id, 'premature', first.version, true)).rejects.toMatchObject({ status: 409 })
    await store.authorize(first.id, 'owner-approved', first.version, key.id)
    const trial = await store.run(first.id, 'first-trial', first.version, true)
    expect(trial).toMatchObject({ status: 'succeeded', count: 1, sample: [{ id: 'r-1', start: '2026-12-02', end: '2026-12-03' }] })
    expect(trial.sample?.[0]).not.toHaveProperty('title')
    expect(store.view(first.id).active).toMatchObject({ id: first.version, credentialLabel: '布置账号', target: firstUrl + '?list=delivery' })
    expect(await store.run(first.id, 'first-trial', first.version, true)).toEqual(trial)
    expect(transport.http).toHaveBeenCalledTimes(1)
    expect(received[0]?.headers).toMatchObject({ authorization: 'Bearer ' + original, accept: 'application/json' })
    expect(received[0]?.url.href).toBe(firstUrl + '?list=delivery')
    const generation = store.publishedCalendars()[0]!.generation
    expect(await store.readCalendar(first.id, first.version, undefined, generation)).toEqual(trial.sample)

    const second = await publish(store, 'connector-two', readSpec(secondUrl), key.id)
    const secondRun = await store.run(second.id, 'read-with-old-key', second.version, false)
    expect(secondRun.sample?.[0]?.title).toBe('实际结果 ‹已隐去› / ‹已隐去›')
    expect(JSON.stringify(secondRun)).not.toContain('echo field')
    expect(JSON.stringify(secondRun)).not.toContain('供应商内部备注')
    expect((await store.keys())[0]?.bindings.map(binding => binding.id)).toEqual([first.id, second.id])
    await store.replaceKey(key.id, 'rotate', rotated)
    expect(store.publishedCalendars()[0]!.generation).not.toBe(generation)
    await expect(store.readCalendar(first.id, first.version, undefined, generation)).rejects.toMatchObject({ status: 409 })
    await store.run(first.id, 'run-first-rotated', first.version, false)
    const afterRotation = await store.run(second.id, 'run-second-rotated', second.version, false)
    expect(afterRotation.sample?.[0]?.title).toBe('实际结果 ‹已隐去› / ‹已隐去›')
    expect(received.slice(-2).map(request => request.headers.authorization)).toEqual(['Bearer ' + rotated, 'Bearer ' + rotated])
    expect(credentials.records.size).toBe(1)
    expect(readFileSync(statePath(root), 'utf8')).not.toContain(rotated)
    expect(readFileSync(statePath(root), 'utf8')).not.toContain(original)
  })

  it.each(['create', 'replace'] as const)('rechecks ordinary input when a concurrent %s changes the known keys', async action => {
    const credentials = new Credentials()
    const store = new ConnectorStudioStore(tempBrain(), { credentials })
    const key = await store.createKey('existing-key', '工作账号', original)
    const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    credentials.readRecord.mockImplementationOnce(async id => {
      const record = credentials.records.get(id)
      reading.resolve()
      await release.promise
      return record
    })
    const result = expect(store.create('ordinary-input', '本次需求 ' + rotated)).rejects.toMatchObject({ status: 400 })
    await reading.promise
    try {
      if (action === 'create') await store.createKey('concurrent-key', '备用账号', rotated)
      else await store.replaceKey(key.id, 'concurrent-key', rotated)
    } finally { release.resolve() }
    await result
    expect(store.list()).toEqual([])
  })

  it('keeps a concurrently stored key out of ordinary input when the backend loses the acknowledgement', async () => {
    const credentials = new Credentials()
    const store = new ConnectorStudioStore(tempBrain(), { credentials })
    const key = await store.createKey('existing-key', '工作账号', original)
    const writing = Promise.withResolvers<void>(), commit = Promise.withResolvers<void>()
    credentials.modifyRecord.mockImplementationOnce(async (id, change) => {
      const record = await change(credentials.records.get(id))
      writing.resolve()
      await commit.promise
      if (record) credentials.records.set(id, record)
      throw Error('Fixture lost the write acknowledgement')
    })
    const rotation = expect(store.replaceKey(key.id, 'replace-key', rotated)).rejects.toMatchObject({ status: 503 })
    await writing.promise
    const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    credentials.readRecord.mockImplementationOnce(async id => {
      const stale = credentials.records.get(id)
      reading.resolve()
      await release.promise
      return stale
    })
    const prompt = expect(store.create('ordinary-input', '本次需求 ' + rotated)).rejects.toMatchObject({ status: 400 })
    await reading.promise
    commit.resolve()
    try { await rotation } finally { release.resolve() }
    await prompt
    expect(store.list()).toEqual([])
  })

  it('fences stale approvals and runs after disable while reading earlier receipts idempotently', async () => {
    const http = vi.fn(async () => json({ items: [] }))
    const store = new ConnectorStudioStore(tempBrain(), { transport: { http } })
    const { id, version } = await draft(store, 'draft', readSpec(firstUrl, false))
    const proposed = store.view(id).authorizationRevision
    const granted = await store.authorize(id, 'approve', version, undefined, proposed)
    const priorRun = await store.run(id, 'trial', version, true, granted.authorizationRevision)
    const activeRevision = store.view(id).authorizationRevision
    const disabled = store.disable(id, 'disable-now')
    await expect(store.authorize(id, 'approve-arrived-late', version, undefined, activeRevision)).rejects.toMatchObject({ status: 409 })
    expect((await store.authorize(id, 'approve', version, undefined, proposed)).disabled).toBe(true)
    const reauthorized = await store.authorize(id, 'new-approval', version, undefined, disabled.authorizationRevision)
    await expect(store.run(id, 'trial-arrived-late', version, true, granted.authorizationRevision)).rejects.toMatchObject({ status: 409 })
    expect(await store.run(id, 'trial', version, true, granted.authorizationRevision)).toEqual(priorRun)
    expect(http).toHaveBeenCalledTimes(1)
    const futureRun = await store.run(id, 'new-trial', version, true, reauthorized.authorizationRevision)
    expect(futureRun.status).toBe('succeeded')
    expect(http).toHaveBeenCalledTimes(2)
  })

  it('unbinds the selected key while preserving a separate authorization', async () => {
    const credentials = new Credentials()
    const store = new ConnectorStudioStore(tempBrain(), { credentials, transport: { http: async () => json({ items: [] }) } })
    const activeKey = await store.createKey('active-key', '当前账号', original)
    const candidateKey = await store.createKey('candidate-key', '候选账号', rotated)
    const { id, version } = await publish(store, 'active-connector', readSpec(), activeKey.id)
    const candidate = await store.stage(id, readSpec(secondUrl))
    await store.authorize(id, 'approve-candidate', candidate.candidate!.id, candidateKey.id)
    const result = store.unbind(id, 'unbind-candidate-only', candidateKey.id)
    expect(result.active).toMatchObject({ authorized: true, keyId: activeKey.id })
    expect(result.candidate?.authorized).toBe(false)
    expect(store.unbind(id, 'unbind-candidate-only', candidateKey.id)).toEqual(result)
    expect(() => store.unbind(id, 'unbind-candidate-only', activeKey.id)).toThrow('同一请求标识')
    expect(await store.run(id, 'active-remains', version, false)).toMatchObject({ status: 'succeeded' })
  })

  it('keeps the earlier active version usable during a separate failed trial', async () => {
    const http = vi.fn(async (input: ConnectorHttpRequest) => input.url.href.startsWith(firstUrl)
      ? json({ items: [item('原先来源')] }) : json({ diagnostic: original }, 401))
    const store = new ConnectorStudioStore(tempBrain(), { transport: { http } })
    const old = await publish(store, 'earlier', readSpec(firstUrl, false))
    const next = await store.stage(old.id, readSpec(secondUrl, false))
    await expect(store.authorize(old.id, 'stale-approval', old.version)).rejects.toMatchObject({ status: 409 })
    await store.authorize(old.id, 'new-approval', next.candidate!.id)
    const failure = await store.run(old.id, 'second-version-trial', next.candidate!.id, true)
    expect(failure).toMatchObject({ status: 'failed', message: expect.stringMatching('拒绝') })
    expect(JSON.stringify(failure)).not.toContain(original)
    expect(store.view(old.id).active?.id).toBe(old.version)
    expect((await store.run(old.id, 'old-still-reads', old.version, false)).count).toBe(1)
  })

  it.each(['unbind', 'disable', 'replace', 'delete', 'close'] as const)('fences an in-flight response after %s', async action => {
    const brain = tempBrain(), credentials = new Credentials()
    const sent = Promise.withResolvers<ConnectorHttpRequest>()
    const reply = Promise.withResolvers<ConnectorHttpResponse>()
    const store = new ConnectorStudioStore(brain, { credentials, transport: { http: request => {
      sent.resolve(request)
      return reply.promise
    } } })
    const key = await store.createKey('key', '工作账号', original)
    const connector = await draft(store, 'start', readSpec())
    await store.authorize(connector.id, 'authorize', connector.version, key.id)
    const waiting = store.run(connector.id, 'trial', connector.version, true)
    const request = await sent.promise
    expect((await store.run(connector.id, 'trial', connector.version, true)).status).toBe('running')
    if (action === 'replace') await store.replaceKey(key.id, 'rotate', rotated)
    else if (action === 'delete') await store.deleteKey(key.id, 'delete')
    else if (action === 'close') store.close()
    else store[action](connector.id, action)
    expect(request.signal.aborted).toBe(true)
    reply.resolve(json({ items: [item('旧请求结果 ' + original)] }))
    const finished = await waiting
    expect(finished.status).toBe('cancelled')
    const current = action === 'close' ? new ConnectorStudioStore(brain, { credentials }) : store
    expect(current.view(connector.id).active).toBeUndefined()
    expect(current.view(connector.id).lastRun).toEqual(finished)
  })

  it('restores an interrupted host credential mutation using the durable key generation', async () => {
    const root = tempBrain(), credentials = new Credentials()
    const store = new ConnectorStudioStore(root, { credentials, transport: { http: async () => json({ items: [] }) } })
    const key = await store.createKey('create-named', '工作账号', original)
    const connector = await publish(store, 'calendar', readSpec(), key.id)
    credentials.interruptWrite = true
    await expect(store.replaceKey(key.id, 'begin-rotation', rotated)).rejects.toMatchObject({ status: 503 })
    expect(store.view(connector.id).active?.authorized).toBe(false)
    credentials.interruptWrite = false
    store.close()
    const restored = new ConnectorStudioStore(root, { credentials, transport: { http: async () => json({ items: [] }) } })
    expect(restored.view(connector.id).active?.authorized).toBe(false)
    await restored.restoreKeys()
    expect(restored.view(connector.id).active?.authorized).toBe(true)
    expect((await restored.keys())[0]).toMatchObject({ id: key.id, configured: true })
    expect(await restored.run(connector.id, 'after-rotation', connector.version, false)).toMatchObject({ status: 'succeeded', count: 0, sample: [] })
    credentials.interruptDelete = true
    await expect(restored.deleteKey(key.id, 'delete-named')).rejects.toMatchObject({ status: 503 })
    await expect(restored.run(connector.id, 'after-revoke', connector.version, false)).rejects.toMatchObject({ status: 409 })
    credentials.interruptDelete = false
    expect(await restored.deleteKey(key.id, 'delete-named')).toEqual([])
    expect(credentials.records.size).toBe(0)
  })

  it('recovers a dispatched write as uncertain and prevents another request until owner verification', async () => {
    const root = tempBrain(), sent = Promise.withResolvers<ConnectorHttpRequest>(), reply = Promise.withResolvers<ConnectorHttpResponse>()
    const http = vi.fn(async (request: ConnectorHttpRequest) => { sent.resolve(request); return reply.promise })
    const store = new ConnectorStudioStore(root, { transport: { http } })
    const connector = await draft(store, 'new-writer', writeSpec(secondUrl + '?site=1&team=2'))
    await store.authorize(connector.id, 'write-confirmation', connector.version)
    const result = store.run(connector.id, 'write-run', connector.version, true)
    const request = await sent.promise
    const filename = statePath(root)
    const atDispatch = readFileSync(filename, 'utf8')
    expect(atDispatch).toContain('"phase":"dispatched"')
    expect(request.headers['idempotency-key']).toMatch(/^run-/)
    expect(JSON.parse(request.body!)).toMatchObject({ distinct: 23, name: '轴温' })
    store.close()
    await result
    reply.resolve(json({ status: 'ok' }, 201))
    // Reopen the registry as it was after dispatch and before the local receipt.
    writeFileSync(filename, atDispatch)
    const restored = new ConnectorStudioStore(root, { transport: { http } })
    const uncertain = await restored.run(connector.id, 'write-run', connector.version, true)
    expect(uncertain).toMatchObject({ status: 'uncertain', id: request.headers['idempotency-key'], resource: '轴温传感器组' })
    expect(restored.view(connector.id).pendingWrites).toEqual([uncertain])
    await expect(restored.run(connector.id, 'second-write', connector.version, true)).rejects.toMatchObject({ status: 409 })
    const equivalent = await draft(restored, 'other-writer', writeSpec(secondUrl + '?team=2&site=1'))
    await restored.authorize(equivalent.id, 'also-approved', equivalent.version)
    await expect(restored.run(equivalent.id, 'equivalent-write', equivalent.version, true)).rejects.toMatchObject({ status: 409 })
    expect(http).toHaveBeenCalledTimes(1)
    const reconciled = restored.reconcileWrite(connector.id, 'write-reconcile', uncertain.id, 'applied')
    expect(restored.reconcileWrite(connector.id, 'write-reconcile', uncertain.id, 'applied')).toEqual(reconciled)
    expect(reconciled.status).toBe('succeeded')
    expect(restored.view(connector.id).active?.id).toBe(connector.version)
    expect(restored.view(connector.id).pendingWrites).toBeUndefined()
  })

  it('projects trusted MCP results and refuses to call a changed tool identity', async () => {
    let identity = 'installed-trusted-service'
    const invoke = vi.fn(async ({ beforeDispatch }: ConnectorMcpRequest) => {
      beforeDispatch()
      return { data: { rows: [{ value: 'OAuth echo ' + original, raw: original }] }, sensitive: [original] }
    })
    const store = new ConnectorStudioStore(tempBrain(), { transport: { mcp: { identify: async () => identity, canProject: () => true, invoke } } })
    const connector = await publish(store, 'mcp-test', {
      ...readSpec(),
      transport: { type: 'mcp', connection: 'tasks', tool: 'mcp__tasks__read', args: { project: 'field-test' } },
      output: { mode: 'rows', root: 'rows', fields: { value: 'value' } },
    })
    expect(store.view(connector.id).lastRun?.sample).toEqual([{ value: 'OAuth echo ‹已隐去›' }])
    expect(invoke).toHaveBeenCalledWith(expect.objectContaining({ identity, args: { project: 'field-test' } }))
    identity = 'new-tool-version'
    const failed = await store.run(connector.id, 'changed-bridge', connector.version, false)
    expect(failed.status).toBe('failed')
    expect(failed.message).toContain('重新授权')
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it('locks further MCP calls after a lost result and keeps a changed link before dispatch a definite failure', async () => {
    const root = tempBrain(), tool = 'mcp__tasks__record'
    let definition = { name: tool }
    let changeAfterPreflight = false
    let phaseAtDispatch: string | undefined
    const execute = vi.fn(async () => {
      phaseAtDispatch = JSON.parse(readFileSync(statePath(root), 'utf8')).runs.at(-1)?.phase
      throw Error('fixture did not return a result')
    })
    const manager = { list: () => [{ name: 'tasks', configured: true, status: { state: 'connected', connectedAt: 1 } }] }
    const bridge = connectorMcp({ get: () => manager, tools: { get: () => definition, execute } } as unknown as HostContext)
    const transport = { mcp: { ...bridge, async identify(connection: string, tool: string) {
      const identity = await bridge.identify(connection, tool)
      if (changeAfterPreflight) {
        definition = { name: tool }
        changeAfterPreflight = false
      }
      return identity
    } } }
    const store = new ConnectorStudioStore(root, { transport })
    const connector = await draft(store, 'host-mcp', {
      ...readSpec(), transport: { type: 'mcp', connection: 'tasks', tool }, output: { mode: 'status' },
    })
    await store.authorize(connector.id, 'initial-mcp', connector.version)
    changeAfterPreflight = true
    const failed = await store.run(connector.id, 'changed-mcp', connector.version, true)
    expect(failed).toMatchObject({ status: 'failed', message: expect.stringContaining('重新授权') })
    expect(store.view(connector.id).pendingWrites).toBeUndefined()
    expect(execute).not.toHaveBeenCalled()

    await store.authorize(connector.id, 'reauthorize-mcp', connector.version)
    const uncertain = await store.run(connector.id, 'lost-mcp', connector.version, true)
    expect(phaseAtDispatch).toBe('dispatched')
    expect(uncertain).toMatchObject({ status: 'uncertain' })
    store.close()
    const restored = new ConnectorStudioStore(root, { transport })
    expect(await restored.run(connector.id, 'lost-mcp', connector.version, true)).toEqual(uncertain)
    await expect(restored.run(connector.id, 'retry-mcp', connector.version, true)).rejects.toMatchObject({ status: 409 })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('requires a status mapping for an MCP account whose credential echo cannot be filtered', async () => {
    const invoke = vi.fn(async ({ beforeDispatch }: ConnectorMcpRequest) => { beforeDispatch(); return { data: original } })
    const store = new ConnectorStudioStore(tempBrain(), { transport: { mcp: { identify: async () => 'opaque-auth-service', invoke } } })
    const spec = { ...readSpec(), transport: { type: 'mcp', connection: 'tasks', tool: 'mcp__tasks__read' } }
    const connector = await draft(store, 'opaque-mcp', spec)
    await store.authorize(connector.id, 'authorize-opaque', connector.version)
    const blocked = await store.run(connector.id, 'cannot-project-opaque', connector.version, true)
    expect(blocked).toMatchObject({ status: 'failed', message: expect.stringContaining('状态回执') })
    expect(invoke).not.toHaveBeenCalled()
    const statusOnly = await publish(store, 'status-mcp', { ...spec, output: { mode: 'status' } })
    expect(store.view(statusOnly.id).lastRun).toMatchObject({ status: 'succeeded' })
    expect(JSON.stringify(store.view(statusOnly.id))).not.toContain(original)
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it('does not stage a host MCP operation for automatic calendar reads', async () => {
    const invoke = vi.fn(async () => ({ data: { items: [] }, sensitive: [] }))
    const store = new ConnectorStudioStore(tempBrain(), { transport: { mcp: { identify: async () => 'configured-mcp', canProject: () => true, invoke } } })
    const connector = await store.create('create', '把结果投影到日历')
    await expect(store.stage(connector.id, { ...readSpec(), calendar: 'details',
      transport: { type: 'mcp', connection: 'tasks', tool: 'mcp__tasks__read' },
    })).rejects.toThrow('只接受公开 HTTPS GET')
    expect(store.view(connector.id).candidate).toBeUndefined()
    expect(store.publishedCalendars()).toEqual([])
    expect(invoke).not.toHaveBeenCalled()
  })

  it('sanitizes public documentation and blocks private URLs without calling the transport', async () => {
    const credentials = new Credentials()
    const documents = vi.fn(async () => '固定业务说明 ' + original + ' ' + encodeURIComponent(original))
    const store = new ConnectorStudioStore(tempBrain(), { credentials, transport: { documents } })
    await store.createKey('store-first', '测试账号', original)
    expect(await store.readDocumentation(firstUrl)).toBe('固定业务说明 ‹已隐去› ‹已隐去›')
    await expect(store.readDocumentation('https://127.0.0.1/')).rejects.toThrow('公开的 HTTPS')
    await expect(store.readDocumentation(firstUrl + '/' + encodeURIComponent(original))).rejects.toMatchObject({ status: 400 })
    expect(documents).toHaveBeenCalledTimes(1)
  })
})

describe('managed MCP registration', () => {
  it('keeps complete authorized MCP data and masks only known host credentials and their encoded echoes', () => {
    const text = '  日常笔记 · Token：项目内部名称 · password: example-market-term  \n'
    const encoded = '{ "credential echo":"\\u0066' + original.slice(1) + '", "token":{"provider":"事业部"} }'
    const returned = { content: [{ type: 'text', text }, { type: 'text', text: encoded }], structuredContent: {
      password: '书签中的字段标签', notes: Array.from({ length: 11 }, () => '普通正文'.repeat(2_500)),
      echoes: [original, encodeURIComponent(rotated), Buffer.from(original).toString('base64')],
    } }
    const result = readConnectorMcpContent(returned, connectorMask([original, rotated]))
    expect(result).toEqual({
      content: [{ type: 'text', text }, { type: 'text', text: '{"credential echo":"‹已隐去›","token":{"provider":"事业部"}}' }],
      structuredContent: { password: returned.structuredContent.password, notes: returned.structuredContent.notes,
        echoes: ['‹已隐去›', '‹已隐去›', '‹已隐去›'],
      },
    })
  })

  it('requires scoped owner confirmation in the standalone Web route and retries a failed mount explicitly', async () => {
    const credentials = new Credentials(), host = managedHost()
    const store = new ConnectorStudioStore(tempBrain(), { credentials, managedMcp: host.native })
    const { id } = await store.create('existing', '在原对话中添加 MCP')
    const key = await store.createKey('alias', '任务账号', original)
    const { keyId: _keyId, ...target } = securedMcp(key.id)
    const proposal = await store.proposeMcp(id, { ...target, credentialLabel: key.label })
    const route = connectorStudioRoutes('current-brain', store, { available: true, submit: vi.fn(),
      detail: async () => ({ messages: [], working: false }) })
    async function request(action: string, body?: object, { owner = true, scope = 'current-brain', marked = true } = {}) {
      const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
        method: body ? 'POST' : 'GET', url: `/chief/api/v2/connectors/${id}${action}?scope=${scope}`,
        headers: marked ? { 'x-chief-request': '1' } : {},
      }) as unknown as IncomingMessage
      let status = 0, data: unknown
      const res = { writeHead: (value: number) => { status = value }, end: (value: string) => { data = JSON.parse(value) } } as unknown as ServerResponse
      await serveApi(req, res, 'public', [route], owner)
      return { status, data }
    }
    const authorizationRevision = store.view(id).authorizationRevision!
    const confirm = { ...securedMcp(key.id), authorizationRevision, requestId: 'confirm-mcp' }
    try {
      expect(await request('')).toMatchObject({ status: 200, data: { mcp: { available: true, proposal } } })
      expect((await request('/mcp', confirm, { marked: false })).status).toBe(403)
      expect((await request('/mcp', confirm, { owner: false })).status).toBe(403)
      expect((await request('/mcp', confirm, { scope: 'other-brain' })).status).toBe(409)
      expect((await request('/mcp', { ...confirm, authorizationRevision: authorizationRevision - 1 })).status).toBe(409)
      expect((await request('/mcp', { ...confirm, value: original })).status).toBe(400)
      expect((await request('/mcp', { ...confirm, url: 'https://127.0.0.1/mcp' })).status).toBe(400)
      expect((await request('/mcp', { ...confirm, url: `${mcpPublic.url}?token=anyword` })).status).toBe(400)
      expect(host.native.ensure).not.toHaveBeenCalled()

      const accepted = await request('/mcp', confirm)
      expect(accepted).toMatchObject({ status: 200, data: { mcp: { connection: {
        status: 'connected', name: target.name, url: target.url, authentication: 'bearer', credentialLabel: key.label,
      } } } })
      const connection = (await store.mcpSetup(id)).connection!
      expect(connection.connection).toMatch(/^chiefstudio_[a-f0-9]{20}$/)
      expect(connection.tools).toEqual([host.toolName(connection.connection)])
      expect((await store.mcpSetup(id)).proposal).toBeUndefined()
      expect(JSON.stringify(accepted)).not.toContain(original)
      expect((await request('/mcp', confirm)).status).toBe(200)
      expect(host.native.ensure).toHaveBeenCalledOnce()

      const disconnect = { requestId: 'disconnect-mcp', authorizationRevision: store.view(id).authorizationRevision! }
      expect((await request('/disconnect-mcp', disconnect, { owner: false })).status).toBe(403)
      expect((await request('/disconnect-mcp', { ...disconnect, authorizationRevision })).status).toBe(409)
      expect(await request('/disconnect-mcp', disconnect)).toMatchObject({ status: 200, data: { mcp: { connection: { status: 'disconnected', tools: [] } } } })
      expect((await request('/disconnect-mcp', disconnect)).status).toBe(200)
      expect((await request('/mcp', confirm)).status).toBe(200)
      expect(host.native.disconnect).toHaveBeenCalledExactlyOnceWith(connection.connection)
      expect(host.native.ensure).toHaveBeenCalledOnce()

      host.native.ensure.mockRejectedValueOnce(Error(original))
      const withoutKey = { ...mcpPublic, authorizationRevision: store.view(id).authorizationRevision!, requestId: 'public-mcp' }
      const failed = await request('/mcp', withoutKey)
      expect(failed).toMatchObject({ status: 200, data: { mcp: { connection: { status: 'failed', tools: [], problem: expect.any(String) } } } })
      expect(JSON.stringify(failed)).not.toContain(original)
      expect((await request('')).status).toBe(200)
      expect(host.native.ensure).toHaveBeenCalledTimes(2)
      const retried = await request('/mcp', { ...withoutKey, authorizationRevision: store.view(id).authorizationRevision!, requestId: 'public-retry' })
      expect(retried).toMatchObject({ status: 200, data: { mcp: { connection: { status: 'connected', authentication: 'none' } } } })
      expect(host.native.ensure.mock.lastCall?.[0]).not.toHaveProperty('credential')
      expect(host.dispatch).not.toHaveBeenCalled()
    } finally { store.close() }
  })

  it('restores approved discovery by the same ID, with a fresh operation authorization only in its original conversation', async () => {
    const brain = tempBrain(), credentials = new Credentials(), host = managedHost()
    const store = new ConnectorStudioStore(brain, { credentials, managedMcp: host.native })
    const { id, authorizationRevision } = await store.create('existing', '添加任务检索')
    const key = await store.createKey('alias', '已有任务账号', original)
    const candidateFile = statePath(brain)
    await store.registerMcp(id, 'approve-target', authorizationRevision!, securedMcp(key.id))
    const connection = (await store.mcpSetup(id)).connection!
    const spec = managedSearch(connection.connection, host.toolName(connection.connection))
    const { id: otherId } = await store.create('other', '另一个讨论')
    expect(await store.mcpCatalog(otherId)).toBeUndefined()
    await expect(store.stage(otherId, spec)).rejects.toMatchObject({ status: 409 })
    await expect(store.stage(id, { ...spec, transport: { ...spec.transport, tool: 'undiscovered' } })).rejects.toMatchObject({ status: 409 })
    const candidate = (await store.stage(id, spec)).candidate!
    expect(candidate).toMatchObject({ credentialLabel: key.label, target: expect.stringContaining(mcpPublic.url), authorized: false })
    await expect(store.run(id, 'unapproved-run', candidate.id, true)).rejects.toMatchObject({ status: 409 })
    expect(host.dispatch).not.toHaveBeenCalled()
    const applied = await store.authorize(id, 'approve-operation', candidate.id)
    const receipt = await store.run(id, 'approved-trial', candidate.id, true, applied.authorizationRevision)
    expect(receipt).toMatchObject({ status: 'succeeded', credentialLabel: key.label })
    expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ args: { keyword: '交付' } }), original)
    expect(readFileSync(candidateFile, 'utf8')).not.toContain(original)
    expect((await store.keys())[0]?.bindings).toMatchObject([{ id }])
    store.close()
    expect(host.native.disconnect).toHaveBeenCalledWith(connection.connection)

    const restartedHost = managedHost()
    const restored = new ConnectorStudioStore(brain, { credentials, managedMcp: restartedHost.native })
    try {
      expect(restartedHost.native.ensure).not.toHaveBeenCalled()
      expect(restored.view(id)).toMatchObject({ lastRun: receipt, active: { id: candidate.id, authorized: false } })
      expect((await restored.mcpSetup(id)).connection).toEqual(connection)
      expect(await restored.mcpCatalog(id)).toMatchObject({ connection: connection.connection, tools: [{ name: spec.transport.tool, results: 'content' }] })
      expect(restartedHost.native.ensure).toHaveBeenCalledOnce()
      await expect(restored.run(id, 'run-after-restart', candidate.id, false)).rejects.toMatchObject({ status: 409 })
      await restored.authorize(id, 'reauthorize-operation', candidate.id)
      expect((await restored.view(id)).candidate?.authorized).toBe(true)
      await restored.deleteKey(key.id, 'delete-alias')
      expect((await restored.mcpSetup(id)).connection).toMatchObject({ status: 'disconnected', tools: [] })
      expect((await restored.mcpSetup(id)).connection).not.toHaveProperty('keyId')
      expect(restartedHost.native.disconnect).toHaveBeenCalledExactlyOnceWith(connection.connection)
      await expect(restored.run(id, 'deleted-alias', candidate.id, true)).rejects.toMatchObject({ status: 409 })
    } finally { restored.close() }
  })

  it('admits excerpts only on the approved remote MCP read and masks credentials before storing the receipt', async () => {
    const credentials = new Credentials(), brain = tempBrain()
    const textFallback = '不重复读取的兼容文本'
    const encoded = encodeURIComponent(original), otherEncoding = Buffer.from(rotated).toString('hex')
    const providerField = 'external-business-field-content'
    const host = managedHost(async () => ({
      structuredContent: { memos: [{ text: `已交付，${encoded} 和 ${otherEncoding}`, api_key: { nested: providerField } }] },
      content: [{ type: 'text', text: textFallback }],
    }))
    const store = new ConnectorStudioStore(brain, { credentials, managedMcp: host.native })
    try {
      const { id, authorizationRevision } = await store.create('notes', '摘要这周的外部笔记')
      const { id: otherId } = await store.create('other', '另一条对话')
      const key = await store.createKey('alias', '笔记账号', original)
      await store.createKey('other-alias', '另一个账号', rotated)
      await store.registerMcp(id, 'notes-target', authorizationRevision!, securedMcp(key.id))
      const { connection } = (await store.mcpSetup(id)).connection!
      const spec = { ...managedSearch(connection, host.toolName(connection)), output: { mode: 'content' } }
      await expect(store.stage(id, { ...spec, effect: 'write' })).rejects.toThrow('只有远程 MCP 读取')
      await expect(store.stage(id, { ...readSpec(), output: spec.output })).rejects.toThrow('只有远程 MCP 读取')
      await expect(store.stage(id, { ...spec, transport: { ...spec.transport, connection: 'legacy-mcp' } })).rejects.toMatchObject({ status: 400 })
      await expect(store.stage(otherId, spec)).rejects.toMatchObject({ status: 409 })
      expect(host.dispatch).not.toHaveBeenCalled()

      const candidate = (await store.stage(id, spec)).candidate!
      expect(candidate).toMatchObject({ outputMode: 'content', authorized: false })
      await expect(store.run(id, 'unapproved-notes', candidate.id, true)).rejects.toMatchObject({ status: 409 })
      expect(host.dispatch).not.toHaveBeenCalled()
      const applied = await store.authorize(id, 'approve-notes', candidate.id)
      const receipt = await store.run(id, 'trial-notes', candidate.id, true, applied.authorizationRevision)
      expect(receipt).toMatchObject({ status: 'succeeded', outputMode: 'content',
        sample: [{ text: `{"memos":[{"text":"已交付，‹已隐去› 和 ‹已隐去›","api_key":{"nested":"${providerField}"}}]}` }],
      })
      expect(receipt).not.toHaveProperty('count')
      expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ includeContent: true,
        tool: spec.transport.tool, args: { keyword: '交付' },
      }), original)
      expect(store.view(id).lastRun).toEqual(receipt)
      expect(store.view(otherId).lastRun).toBeUndefined()
      expect(store.list().find(view => view.id === id)?.lastRun).not.toHaveProperty('sample')
      const persisted = readFileSync(statePath(brain), 'utf8')
      for (const sensitive of [original, encoded, rotated, otherEncoding, textFallback]) expect(persisted).not.toContain(sensitive)

      const status = (await store.stage(id, managedSearch(connection, spec.transport.tool))).candidate!
      const approvedStatus = await store.authorize(id, 'approve-status', status.id)
      const statusReceipt = await store.run(id, 'trial-status', status.id, true, approvedStatus.authorizationRevision)
      expect(statusReceipt.status).toBe('succeeded')
      expect(statusReceipt).not.toHaveProperty('sample')
      expect(statusReceipt).not.toHaveProperty('outputMode')
      expect(host.dispatch.mock.lastCall?.[0]).not.toHaveProperty('includeContent')
    } finally { store.close() }
  })

  it('reads standard text blocks as brief excerpts and ignores non-text content', async () => {
    const label = '登记表里的示例文字'
    const host = managedHost(async () => ({ content: [
      { type: 'image', data: 'image-binary', text: 'image payload' },
      { type: 'text', text: JSON.stringify({ note: '第一条笔记', access_token: { nested: label } }) },
      { type: 'text', text: '甲'.repeat(1_999) + '😀' + '乙'.repeat(10_000) },
      { type: 'text', text: '超出节选范围' },
    ] }))
    const store = new ConnectorStudioStore(tempBrain(), { managedMcp: host.native })
    try {
      const { id, authorizationRevision } = await store.create('notes', '读取笔记正文')
      await store.registerMcp(id, 'notes-target', authorizationRevision!, mcpPublic)
      const { connection } = (await store.mcpSetup(id)).connection!
      const candidate = (await store.stage(id, { ...managedSearch(connection, host.toolName(connection)),
        output: { mode: 'content' },
      })).candidate!
      const applied = await store.authorize(id, 'approve-notes', candidate.id)
      const receipt = await store.run(id, 'trial-notes', candidate.id, true, applied.authorizationRevision)
      expect(receipt).toMatchObject({ status: 'succeeded', outputMode: 'content' })
      const excerpts = receipt.sample!.map(({ text }) => String(text))
      expect(excerpts).toHaveLength(5)
      expect(excerpts[0]).toBe(`{"note":"第一条笔记","access_token":{"nested":"${label}"}}`)
      expect(excerpts[1]).toBe('甲'.repeat(1_999))
      expect(excerpts[2]).toMatch(/^😀乙/)
      expect(excerpts.every(text => text.length <= 2_000 && text.isWellFormed())).toBe(true)
      for (const omitted of ['image-binary', 'image payload', '超出节选范围']) expect(excerpts.join('')).not.toContain(omitted)
      host.dispatch.mockResolvedValueOnce({ content: [] })
      expect(await store.run(id, 'no-results', candidate.id, false)).toMatchObject({ status: 'succeeded', outputMode: 'content', sample: [] })
    } finally { store.close() }
  })

  it('keeps persisted exact MCP arguments and skill identities out of the credential vault', async () => {
    const credentials = new Credentials(), host = managedHost()
    const store = new ConnectorStudioStore(tempBrain(), { credentials, managedMcp: host.native })
    try {
      const { id, authorizationRevision } = await store.create('setup', '查询业务记录')
      await store.registerMcp(id, 'connect', authorizationRevision!, mcpPublic)
      const { tools: [tool] } = (await store.mcpSetup(id)).connection!
      const ordinaryValue = 'external-pagination-token-104'
      credentials.modifyRecord.mockRejectedValueOnce(Error('Fixture interrupted the first write'))
      await expect(store.createKey('interrupted-vault-add', '待保存账号', ordinaryValue)).rejects.toMatchObject({ status: 503 })
      const exact = { tool: tool!, arguments: { token: ordinaryValue } }
      await store.appendOwnerMessage(id, 'exact', '请查询下一页', exact)
      expect(store.ownerMessages(id).at(-1)?.mcpCall?.arguments).toEqual(exact.arguments)
      await expect(store.createKey('vault-add', '备用账号', ordinaryValue)).rejects.toMatchObject({ status: 400 })
      await expect(store.createKey('interrupted-vault-add', '待保存账号', ordinaryValue)).rejects.toMatchObject({ status: 400 })

      const skill = { name: 'registered-provider-skill', source: 'fixture-source', revision: 'a'.repeat(64) }
      const revision = store.view(id).authorizationRevision!
      const choice = {name:skill.name,selection:'b'.repeat(64)}
      store.setSkill(id, 'skill', revision, choice, skill)
      expect(store.skillRequest(id, 'skill', revision, choice)).toBeDefined()
      const key = await store.createKey('alias', '现有账号', original)
      await expect(store.replaceKey(key.id, 'vault-replace', skill.source)).rejects.toMatchObject({ status: 400 })
      expect(credentials.records.size).toBe(1)
      expect(host.dispatch).not.toHaveBeenCalled()
    } finally { store.close() }
  })

  it('blocks direct dispatch when a pending vault write begins tracking a matching argument', async () => {
    const credentials = new Credentials(), host = managedHost()
    const store = new ConnectorStudioStore(tempBrain(), { credentials, managedMcp: host.native })
    const invoking = Promise.withResolvers<void>(), allowDispatch = Promise.withResolvers<void>()
    const writing = Promise.withResolvers<void>(), allowWrite = Promise.withResolvers<void>()
    try {
      const { id, authorizationRevision } = await store.create('setup', '查询业务记录')
      await store.registerMcp(id, 'connect', authorizationRevision!, mcpPublic)
      const { tools: [tool] } = (await store.mcpSetup(id)).connection!
      credentials.modifyRecord.mockRejectedValueOnce(Error('Fixture interrupted the first write'))
      await expect(store.createKey('pending-key', '待保存账号', original)).rejects.toMatchObject({ status: 503 })
      const invoke = host.native.invoke
      vi.spyOn(host.native, 'invoke').mockImplementationOnce(async input => {
        invoking.resolve()
        await allowDispatch.promise
        return invoke(input)
      })
      const run = store.callMcp(id, 'direct', tool!, { keyword: original }, new AbortController().signal)
      await invoking.promise
      credentials.modifyRecord.mockImplementationOnce(async (key, change) => {
        writing.resolve()
        await allowWrite.promise
        const record = await change(credentials.records.get(key))
        if (record) credentials.records.set(key, record)
        return record
      })
      const retried = store.createKey('pending-key', '待保存账号', original)
      await writing.promise
      allowDispatch.resolve()
      expect((await run).receipt).toMatchObject({ status: 'failed' })
      expect(host.dispatch).not.toHaveBeenCalled()
      allowWrite.resolve()
      expect(await retried).toMatchObject({ configured: true })
    } finally {
      allowDispatch.resolve()
      allowWrite.resolve()
      store.close()
    }
  })

  it('blocks the same upstream operation across conversations until its uncertain receipt is resolved', async () => {
    const rawTool = 'customer.service/search_for_completed_delivery_items'
    const brain = tempBrain()
    const host = managedHost(async () => { throw Error('connection dropped after dispatch') }, rawTool)
    const store = new ConnectorStudioStore(brain, { managedMcp: host.native })
    async function approve(current: ConnectorStudioStore, testHost: ReturnType<typeof managedHost>, request: string) {
      const { id, authorizationRevision } = await current.create(request, '检索任务')
      await current.registerMcp(id, `${request}-register`, authorizationRevision!, mcpPublic)
      const { connection } = (await current.mcpSetup(id)).connection!
      const tool = testHost.toolName(connection)
      const staged = await current.stage(id, managedSearch(connection, tool))
      const version = staged.candidate!.id
      await current.authorize(id, `${request}-approve`, version)
      return { id, version, tool }
    }

    const { id: first, version, tool } = await approve(store, host, 'original')
    const receipt = await store.run(first, 'original-run', version, true)
    expect(receipt.status).toBe('uncertain')
    store.close()

    const restartedHost = managedHost(async () => {}, rawTool)
    const restored = new ConnectorStudioStore(brain, { managedMcp: restartedHost.native })
    try {
      const second = await approve(restored, restartedHost, 'second')
      expect(second.tool).not.toBe(tool)
      await expect(restored.run(second.id, 'second-run', second.version, true)).rejects.toMatchObject({ status: 409 })
      expect(restartedHost.dispatch).not.toHaveBeenCalled()

      restored.reconcileWrite(first, 'original-reconcile', receipt.id, 'not-applied')
      expect(await restored.run(second.id, 'second-run', second.version, true)).toMatchObject({ status: 'succeeded' })
      expect(restartedHost.dispatch).toHaveBeenCalledOnce()
    } finally { restored.close() }
  })

  it('revokes an in-flight dispatch and pending vault read at alias rotation before admitting the new generation', async () => {
    const credentials = new Credentials()
    const dispatch = Promise.withResolvers<void>(), stop = Promise.withResolvers<void>()
    const host = managedHost(async () => { dispatch.resolve(); await stop.promise })
    const store = new ConnectorStudioStore(tempBrain(), { credentials, managedMcp: host.native })
    try {
      const { id, authorizationRevision } = await store.create('existing', '读取任务')
      const key = await store.createKey('alias', '任务账号', original)
      await store.registerMcp(id, 'register-first', authorizationRevision!, securedMcp(key.id))
      const { connection } = (await store.mcpSetup(id)).connection!
      const oldSource = host.sources.get(connection)!
      const spec = managedSearch(connection, host.toolName(connection))
      const staged = await store.stage(id, spec)
      const version = staged.candidate!.id
      const approved = await store.authorize(id, 'approve-old', version)
      const run = store.run(id, 'pending-run', version, true, approved.authorizationRevision)
      await dispatch.promise
      const pendingRead = Promise.withResolvers<void>(), continueRead = Promise.withResolvers<void>()
      credentials.readRecord.mockImplementationOnce(async id => {
        const record = credentials.records.get(id)
        pendingRead.resolve()
        await continueRead.promise
        return record
      })
      const delayed = oldSource.credential!()
      await pendingRead.promise
      try { await store.replaceKey(key.id, 'rotate-alias', rotated) } finally { continueRead.resolve() }
      expect(await delayed).toBeUndefined()
      expect((await run).status).toBe('uncertain')
      expect((await store.mcpSetup(id)).connection?.status).toBe('disconnected')
      expect(host.native.disconnect).toHaveBeenCalledExactlyOnceWith(connection)
      expect(await oldSource.credential!()).toBeUndefined()

      await store.registerMcp(id, 'register-rotated', store.view(id).authorizationRevision!, securedMcp(key.id))
      const replacement = (await store.mcpSetup(id)).connection!.connection
      expect(replacement).not.toBe(connection)
      expect(await host.sources.get(replacement)?.credential?.()).toBe(rotated)
      await expect(store.authorize(id, 'stale-operation', version)).rejects.toMatchObject({ status: 409 })
      await store.registerMcp(id, 'replace-address', store.view(id).authorizationRevision!, { ...securedMcp(key.id), url: secondUrl })
      expect((await store.mcpSetup(id)).connection).toMatchObject({ connection: expect.not.stringMatching(replacement), url: secondUrl })
      expect(host.sources.has(replacement)).toBe(false)
      store.disable(id, 'disable-registered')
      expect((await store.mcpSetup(id)).connection?.status).toBe('disconnected')
      expect(host.sources.size).toBe(0)
    } finally { stop.resolve(); store.close() }
  })
})
