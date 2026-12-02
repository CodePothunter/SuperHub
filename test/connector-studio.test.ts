import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { findConnectorSecrets, parseConnectorSpec } from '../src/core/connector-studio.ts'
import { assertConnectorPublicHost, connectorMask } from '../src/dsh/connector-studio-execution.ts'
import type { ConnectorHttpRequest, ConnectorHttpResponse, ConnectorMcpRequest } from '../src/dsh/connector-studio-execution.ts'
import { connectorMcp } from '../src/dsh/connector-studio-mcp.ts'
import { CONNECTOR_STUDIO_FOLDER, ConnectorStudioStore } from '../src/dsh/connector-studio-store.ts'
import type { ConnectorCredentialRecord, ConnectorCredentials } from '../src/dsh/connector-studio-store.ts'
import type { HostContext } from '../src/dsh/ports.ts'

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
