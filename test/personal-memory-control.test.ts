/** 主人控制：列表、原话、写入更正、忘记与重新记住、收窄与归区；授权只认服务签发的页面凭据和登记过的主人原话。 */
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryOwnerSource, MemoryTurnContext, MemoryReader } from '../src/core/personal-memory.ts'
import { DEV, HEALTH, cleanup, daoyi, fakeModel, holdingFacts, liaison, openMemory, randomBook, retriever, tempRoot } from './personal-memory-fixtures.ts'

const dirs: string[] = []
afterEach(() => cleanup(dirs))
const clock = new Date('2026-12-03T08:00:00Z')
const now = () => clock

let turns = 0
const turn = (reader: MemoryReader, ownerText: string): MemoryTurnContext => {
  turns++
  return {reader, ownerText, turnId: `turn-${turns}`, sessionId: `session-${turns}`,
    currentSource: {sourceId: `group:session-${turns}:1`, channel: 'group', revision: 'r1', workspaceId: reader.workspaceId}}
}
const said = (book: string, patch: Partial<MemoryOwnerSource> = {}): MemoryOwnerSource => ({sourceId: `liaison:${book}`, revision: 'r1',
  channel: 'liaison', workspaceId: HEALTH, text: `我有一本${book}字帖，最近搁置了。`, at: '2026-12-03T07:00:00Z', ...patch})

function setup(books: string[], originals = new Map<string, string>()) {
  const fake = fakeModel({extract: input => {
    const book = books.find(name => input.text.includes(name))
    return {noRecord: false, facts: book ? holdingFacts(input.text, book) : []}
  }})
  const root = tempRoot(dirs)
  const memory = openMemory(root, fake.model, {now, readOriginal: source => {
    const text = originals.get(source.sourceId)
    return text === undefined ? undefined : {current: true, text}
  }})
  return {memory, root, ...fake}
}
async function settle(memory: ReturnType<typeof setup>['memory']) {
  memory.resume()
  await memory.drain()
  memory.pause()
}
const page = (memory: ReturnType<typeof setup>['memory'], action: Parameters<typeof memory.pageProof>[0], requestId?: string) =>
  ({kind: 'owner-page' as const, proof: memory.pageProof(action, requestId)})

describe('主人控制：列表与原话', () => {
  it('页面凭据才能看全部；伪造或用错动作的凭据什么也看不到；回合读者只看到自己能用的，原话只给引文', async () => {
    const [a, b] = [randomBook(), randomBook()]
    const originals = new Map([[`liaison:${a}`, said(a).text]])
    const {memory} = setup([a, b], originals)
    try {
      memory.recordOwnerSource(said(a))
      memory.recordOwnerSource(said(b, {workspaceId: DEV}))
      await settle(memory)
      const all = memory.list({}, {kind: 'owner-page', proof: memory.pageProof('read')})
      expect(all.items).toHaveLength(4)
      expect(memory.list({}, {kind: 'owner-page', proof: 'forged.proof'}).items).toEqual([])
      expect(memory.list({}, {kind: 'owner-page', proof: memory.pageProof('write', 'w1')}).items).toEqual([])
      const health = memory.list({workspaceId: HEALTH}, page(memory, 'read'))
      expect(health.items.every(item => item.workspaceId === HEALTH && item.readers.workspaceMembers === HEALTH)).toBe(true)
      const seen = memory.list({}, {kind: 'turn', reader: daoyi, turnId: 't-1'})
      expect(seen.items.map(item => item.text).join()).toContain(a)
      expect(seen.items.map(item => item.text).join()).not.toContain(b)

      const fact = all.items.find(item => item.text.includes(a) && item.kind === 'self')!
      const owner = await memory.source(fact.factId, page(memory, 'read'))
      expect(owner).toMatchObject({ok: true})
      const [original] = owner.ok ? owner.value.originals : []
      expect(original).toMatchObject({current: true, text: said(a).text, quote: `我有一本${a}字帖`})
      const asTurn = await memory.source(fact.factId, {kind: 'turn', reader: daoyi, turnId: 't-2'})
      expect(asTurn.ok && asTurn.value.originals[0]).toMatchObject({current: true, text: `我有一本${a}字帖`})
      const other = all.items.find(item => item.text.includes(b))!
      expect(await memory.source(other.factId, {kind: 'turn', reader: daoyi, turnId: 't-3'})).toMatchObject({ok: false, status: 404})

      // 原话被改稿：原件不再算数，不返回正文。
      memory.supersedeOwnerSource(`liaison:${a}`)
      const after = await memory.source(fact.factId, page(memory, 'read'))
      expect(after.ok ? after.value.originals[0] : undefined).toMatchObject({current: false})
      expect(JSON.stringify(after)).not.toContain('搁置')
    } finally { memory.close() }
  })
})

describe('主人控制：写入与更正', () => {
  it('凭据绑定请求号；主人原话授权只认登记过的来源；同号同内容重放、不同内容 409；工作做法不能在这里写', async () => {
    const book = randomBook()
    const {memory} = setup([book])
    try {
      const wrongId = await memory.write({requestId: 'w-1', authority: page(memory, 'write', 'w-other'), text: `主人在学${book}`})
      expect(wrongId).toMatchObject({ok: false, status: 409})
      const unregistered = await memory.write({requestId: 'w-2', text: `主人在学${book}`,
        authority: {kind: 'owner-words', turnId: 't', source: {sourceId: 'liaison:nobody', channel: 'liaison', revision: 'r1'}}})
      expect(unregistered).toMatchObject({ok: false, status: 409})
      expect(await memory.write({requestId: 'w-3', authority: page(memory, 'write', 'w-3'), text: '按清单发布', kind: 'practice'}))
        .toMatchObject({ok: false, status: 409})

      const proof = page(memory, 'write', 'w-4')
      const written = await memory.write({requestId: 'w-4', authority: proof, text: `主人在学${book}`, workspaceId: HEALTH})
      expect(written).toMatchObject({ok: true, value: {revision: 1}})
      const again = await memory.write({requestId: 'w-4', authority: proof, text: `主人在学${book}`, workspaceId: HEALTH})
      expect(again).toMatchObject({ok: true, replayed: true})
      expect(await memory.write({requestId: 'w-4', authority: proof, text: '别的内容', workspaceId: HEALTH})).toMatchObject({ok: false, status: 409})

      const factId = written.ok ? written.value.factId : ''
      const stale = await memory.write({requestId: 'w-5', authority: page(memory, 'write', 'w-5'), text: `主人不学${book}了`, replaces: {factId, expectedRevision: 9}})
      expect(stale).toMatchObject({ok: false, status: 409})
      const fixed = await memory.write({requestId: 'w-6', authority: page(memory, 'write', 'w-6'), text: `主人暂停学${book}`, replaces: {factId, expectedRevision: 1}})
      expect(fixed).toMatchObject({ok: true, value: {factId, revision: 2}})
      // 被替代的旧版本重放时不再给正文。
      const replay = await memory.write({requestId: 'w-4', authority: proof, text: `主人在学${book}`, workspaceId: HEALTH})
      expect(replay.ok && replay.value.fact).toBeUndefined()

      memory.recordOwnerSource(said(book))
      const words = await memory.write({requestId: 'w-7', text: `主人周末练字`,
        authority: {kind: 'owner-words', turnId: 't-7', source: {sourceId: `liaison:${book}`, channel: 'liaison', revision: 'r1'}}})
      expect(words).toMatchObject({ok: true})
    } finally { memory.close() }
  })
})

describe('主人控制：忘记、重新记住、收窄与归区', () => {
  it('忘记一条后召回不到、也不能写回；“重新记住”后从仍在的原话重新抽取', async () => {
    const book = randomBook()
    const originals = new Map([[`liaison:${book}`, said(book).text]])
    const {memory} = setup([book], originals)
    try {
      memory.recordOwnerSource(said(book))
      await settle(memory)
      const items = memory.list({}, page(memory, 'read')).items
      const self = items.find(item => item.kind === 'self')!
      const forgot = memory.forget({requestId: 'f-1', authority: page(memory, 'forget', 'f-1'), factId: self.factId, expectedRevision: self.revision})
      expect(forgot).toMatchObject({ok: true})
      const used = await memory.prepareTurn(turn(daoyi, '我有哪本字帖？'))
      expect(used.text).not.toContain(`有一本${book}`)
      expect(await memory.write({requestId: 'f-2', authority: page(memory, 'write', 'f-2'), text: self.text})).toMatchObject({ok: false, status: 409})
      const listed = memory.forgotten({}, page(memory, 'read')).items
      expect(listed).toHaveLength(1)
      expect(JSON.stringify(listed)).not.toContain(book)
      expect(memory.forgotten({}, {kind: 'turn', reader: daoyi, turnId: 't'}).items).toEqual([])
      expect(memory.forgotten({}, {kind: 'turn', reader: liaison, turnId: 't'}).items).toHaveLength(1)

      const fingerprintId = forgot.ok ? forgot.value.fingerprintId : ''
      expect(memory.rememberAgain({requestId: 'r-1', fingerprintId, authority: page(memory, 'forget', 'r-1')})).toMatchObject({ok: false, status: 409})
      expect(memory.rememberAgain({requestId: 'r-2', fingerprintId, authority: page(memory, 'remember-again', 'r-2')})).toMatchObject({ok: true})
      expect(memory.rememberAgain({requestId: 'r-3', fingerprintId, authority: page(memory, 'remember-again', 'r-3')})).toMatchObject({ok: false, status: 409})
      await new Promise(resolve => setTimeout(resolve, 20))
      await settle(memory)
      const back = await memory.prepareTurn(turn(daoyi, '我有哪本字帖？'))
      expect(back.text).toContain(`有一本${book}`)
    } finally { memory.close() }
  })

  it('按原话的一段忘记：只停这一段支撑的命题，其余照常', async () => {
    const book = randomBook()
    const {memory} = setup([book])
    try {
      memory.recordOwnerSource(said(book))
      await settle(memory)
      const text = said(book).text
      const span: [number, number] = [text.indexOf('最近搁置了'), text.indexOf('最近搁置了') + 5]
      const result = memory.forget({requestId: 'span-1', authority: page(memory, 'forget', 'span-1'),
        source: {sourceId: `liaison:${book}`, channel: 'liaison', revision: 'r1'}, span})
      expect(result).toMatchObject({ok: true})
      const kinds = memory.list({}, page(memory, 'read')).items.map(item => item.kind)
      expect(kinds).toEqual(['self'])
    } finally { memory.close() }
  })

  it('收窄要带当前代次；排除道医后检索官仍可用；已有区的事不能改区，没归区的可以归区', async () => {
    const [a, b] = [randomBook(), randomBook()]
    const {memory} = setup([a, b])
    try {
      memory.recordOwnerSource(said(a))
      memory.recordOwnerSource(said(b, {workspaceId: undefined}))
      await settle(memory)
      const listed = memory.list({}, page(memory, 'read'))
      const fact = listed.items.find(item => item.text.includes(a) && item.kind === 'self')!
      const loose = listed.items.find(item => item.text.includes(b) && item.kind === 'self')!
      const narrow = {exclude: [{kind: 'staff' as const, staffId: 'daoyi'}]}
      expect(memory.changeScope({requestId: 's-1', authority: page(memory, 'scope', 's-1'), factId: fact.factId, expectedRevision: fact.revision,
        expectedEpoch: listed.epoch - 1, narrow})).toMatchObject({ok: false, status: 409})
      const done = memory.changeScope({requestId: 's-2', authority: page(memory, 'scope', 's-2'), factId: fact.factId, expectedRevision: fact.revision,
        expectedEpoch: listed.epoch, narrow})
      expect(done).toMatchObject({ok: true})
      const ref = [{factId: fact.factId, revision: fact.revision}]
      expect(memory.usable(ref, daoyi)).toBe(false)
      expect(memory.usable(ref, retriever)).toBe(true)
      const epoch = done.ok ? done.value.epoch : 0
      expect(memory.changeScope({requestId: 's-3', authority: page(memory, 'scope', 's-3'), factId: fact.factId, expectedRevision: fact.revision,
        expectedEpoch: epoch, assignWorkspace: DEV})).toMatchObject({ok: false, status: 409})
      const looseRef = [{factId: loose.factId, revision: loose.revision}]
      expect(memory.usable(looseRef, daoyi)).toBe(false)
      expect(memory.changeScope({requestId: 's-4', authority: page(memory, 'scope', 's-4'), factId: loose.factId, expectedRevision: loose.revision,
        expectedEpoch: epoch, assignWorkspace: HEALTH})).toMatchObject({ok: true})
      expect(memory.usable(looseRef, daoyi)).toBe(true)
    } finally { memory.close() }
  })
})

describe('密钥缺失', () => {
  it('库里已有数据而密钥文件丢了：不悄悄重建，个人记忆整体关闭并在诊断里说明', async () => {
    const book = randomBook()
    const {memory, root} = setup([book])
    memory.recordOwnerSource(said(book))
    await settle(memory)
    memory.close()
    const key = join(root, 'ops', 'superhub-memory', 'key')
    expect(existsSync(key)).toBe(true)
    rmSync(key)
    const reopened = openMemory(root, fakeModel().model, {now})
    try {
      expect(reopened.diagnostics()).toMatchObject({available: false, reason: 'key-missing'})
      expect(existsSync(key)).toBe(false)
      expect((await reopened.prepareTurn(turn(daoyi, '我有哪本字帖？'))).text).toBe('')
    } finally { reopened.close() }
  })
})
