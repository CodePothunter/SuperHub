import { afterEach, describe, expect, it } from 'vitest'
import { MEMORY_BINDING, MemoryStaleError, type MemoryOwnerSource, type MemoryReader, type MemoryTurnContext } from '../src/core/personal-memory.ts'
import {
  DEV, HEALTH, barrier, claudeMember, cleanup, codexEngineer, daoyi, defaultIntent, devMember, fakeModel, holdingFacts, liaison, openMemory,
  randomBook, retriever, staff, tempRoot, type FakeModelOptions,
} from './personal-memory-fixtures.ts'

const dirs: string[] = []
afterEach(() => cleanup(dirs))
const clock = new Date('2026-12-03T08:00:00Z')
const now = () => clock

let turns = 0
const turn = (reader: MemoryReader, ownerText: string, patch: Partial<MemoryTurnContext> = {}): MemoryTurnContext => {
  turns++
  return {reader, ownerText, turnId: `turn-${turns}`, sessionId: `session-${turns}`, nativeSessionId: `native-${turns}`,
    currentSource: {sourceId: `group:session-${turns}:1`, channel: 'group', revision: 'r1', workspaceId: reader.workspaceId}, ...patch}
}
const said1 = (book: string, patch: Partial<MemoryOwnerSource> = {}): MemoryOwnerSource => ({sourceId: `liaison:${book}`, revision: 'r1',
  channel: 'liaison', workspaceId: HEALTH, text: `我有一本${book}字帖，最近搁置了。`, at: '2026-12-03T07:00:00Z', ...patch})

function setup(options: FakeModelOptions & {books?: string[]} = {}, extra: Parameters<typeof openMemory>[2] = {}) {
  const fake = fakeModel({extract: input => {
    const book = (options.books ?? []).find(name => input.text.includes(name))
    return {noRecord: false, facts: book ? holdingFacts(input.text, book) : []}
  }, ...options})
  const memory = openMemory(tempRoot(dirs), fake.model, {now, ...extra})
  return {memory, ...fake}
}
async function settle(memory: ReturnType<typeof setup>['memory']) {
  memory.resume()
  await memory.drain()
  memory.pause()
}

describe('召回：要不要、找什么、给谁', () => {
  it('研究里的四个问句：直问和“那本”能接上，排期和计数不注入，意图调用也读不到私有书名', async () => {
    const book = randomBook()
    const {memory, calls} = setup({books: [book]})
    try {
      memory.recordOwnerSource(said1(book))
      await settle(memory)
      const direct = await memory.prepareTurn(turn(daoyi, '我有哪本描红字帖？'))
      expect(direct.outcome).toBe('used')
      expect(direct.text).toContain(`${book}字帖`)
      expect(direct.text.startsWith(MEMORY_BINDING)).toBe(true)
      expect(direct.refs).toHaveLength(2)
      const that = await memory.prepareTurn(turn(retriever, '上次说的那本呢？'))
      expect(that.outcome).toBe('used')
      expect(that.text).toContain(book)
      const schedule = await memory.prepareTurn(turn(daoyi, '下周研发工期怎么排？'))
      expect(schedule).toMatchObject({outcome: 'not-needed', text: '', refs: []})
      const intents = calls.intent.length
      const count = await memory.prepareTurn(turn(daoyi, '请给『描红字帖』这几个字计数'))
      expect(count).toMatchObject({outcome: 'not-needed', text: ''})
      expect(calls.intent).toHaveLength(intents + 1)
      expect(JSON.stringify(calls.intent.at(-1))).not.toContain(book)
      expect(calls.pick).toHaveLength(0)
    } finally { memory.close() }
  })

  it('“那本”能对上多个可见对象时向主人确认，只列读者有权知道的主题', async () => {
    const [a, b, c] = [randomBook(), randomBook(), randomBook()]
    const {memory, calls} = setup({books: [a, b, c], pick: input => ({picks: [], ambiguous: [...input.candidates.map(row => row.topic), `${c}字帖`]})})
    try {
      memory.recordOwnerSource(said1(a))
      memory.recordOwnerSource(said1(b, {at: '2026-12-03T07:10:00Z'}))
      memory.recordOwnerSource(said1(c, {workspaceId: DEV}))
      await settle(memory)
      const asked = await memory.prepareTurn(turn(daoyi, '上次那本呢？'))
      expect(asked.outcome).toBe('ask')
      expect(asked.text).toBe('')
      expect(asked.clarify).toContain(`${a}字帖`)
      expect(asked.clarify).toContain(`${b}字帖`)
      expect(asked.clarify).not.toContain(c)
      expect(JSON.stringify(calls.pick)).not.toContain(c)
    } finally { memory.close() }
  })

  it('真空库、只有本轮提问、只有无权或“别记”的来源：零次召回模型调用，结果里不透露存在', async () => {
    const {memory, total} = setup({extract: () => ({noRecord: true, facts: []})})
    try {
      expect(await memory.prepareTurn(turn(daoyi, '上次那本叫什么？'))).toMatchObject({outcome: 'none', text: '', refs: []})
      const question = turn(daoyi, '上次那本叫什么？')
      memory.recordOwnerSource({...question.currentSource!, text: question.ownerText, at: clock.toISOString()})
      expect((await memory.prepareTurn(question)).outcome).toBe('none')
      memory.recordOwnerSource(said1('乙区', {workspaceId: DEV}))
      memory.recordOwnerSource(said1('无区', {workspaceId: undefined}))
      memory.recordOwnerSource(said1('别记', {noRecord: true}))
      memory.recordOwnerSource(said1('很久以前', {at: '2026-11-01T00:00:00Z'}))
      // 同一句追问（排除本次发言）：别区、未归区、别记、7 天以前的来源都不合格。
      const result = await memory.prepareTurn({...question, turnId: 'turn-again'})
      expect(result).toMatchObject({outcome: 'none', text: ''})
      expect(result.clarify).toBeUndefined()
      expect(total()).toBe(0)
      // 接口人跨区、能用未归区的事：同一组来源对它是合格的，才会去问模型（这里模型判为别记，所以仍然没有内容）。
      expect((await memory.prepareTurn({...question, turnId: 'turn-liaison', reader: liaison})).outcome).toBe('none')
      expect(total()).toBeGreaterThan(0)
    } finally { memory.close() }
  })

  it('有可见待抽来源但只问排期或计数：只有一次意图调用，不抽取、不注入', async () => {
    const book = randomBook()
    const {memory, calls} = setup({books: [book]})
    try {
      memory.recordOwnerSource(said1(book))
      expect((await memory.prepareTurn(turn(daoyi, '下周排期怎么排？'))).outcome).toBe('not-needed')
      expect((await memory.prepareTurn(turn(daoyi, `请给『${book}』计数`))).outcome).toBe('not-needed')
      expect(calls.intent).toHaveLength(2)
      expect(calls.extract).toHaveLength(0)
      expect(memory.store!.counts().pending).toBe(1)
    } finally { memory.close() }
  })

  it('Codex、Claude Code、别区成员、被排除的成员拿不到；同区检索官能用；工单回合默认 blocked', async () => {
    const book = randomBook()
    const {memory, total} = setup({books: [book]})
    try {
      memory.recordOwnerSource(said1(book))
      await settle(memory)
      const before = total()
      for (const reader of [codexEngineer, claudeMember, {...liaison, executor: 'codex' as const}]) {
        expect(await memory.prepareTurn(turn(reader, '上次那本叫什么？'))).toMatchObject({outcome: 'disabled', text: ''})
      }
      expect(await memory.prepareTurn(turn(devMember, '上次那本叫什么？'))).toMatchObject({outcome: 'none', text: ''})
      expect(await memory.prepareTurn(turn(daoyi, '上次那本叫什么？', {workOrderId: 'order-1'}))).toMatchObject({outcome: 'blocked', blockedBy: 'work-order', text: ''})
      expect(await memory.prepareTurn(turn(daoyi, '上次那本叫什么？', {noRecall: true}))).toMatchObject({outcome: 'disabled'})
      expect(total()).toBe(before)
      expect(await memory.prepareTurn(turn(daoyi, '这次别用记忆，上次那本叫什么？'))).toMatchObject({outcome: 'disabled', text: ''})
      expect((await memory.prepareTurn(turn(retriever, '上次那本叫什么？'))).text).toContain(book)
      expect((await memory.prepareTurn(turn(liaison, '上次那本叫什么？'))).text).toContain(book)
      expect((await memory.prepareTurn(turn({...liaison, workspaceId: DEV}, '上次那本叫什么？'))).text).toContain(book)
      expect((await memory.prepareTurn(turn(daoyi, '上次那本叫什么？', {workOrderId: 'order-1', allowWorkOrder: true}))).outcome).toBe('used')
      // 被主人排除的成员。
      const [fact] = memory.store!.allFacts()
      memory.store!.tx(() => { memory.store!.setFactLimit(fact!.factId, {exclude: [{kind: 'staff', staffId: 'daoyi'}]}); memory.store!.bumpEpoch() })
      const excluded = await memory.prepareTurn(turn(daoyi, '上次那本叫什么？'))
      expect(excluded.refs.map(ref => ref.factId)).not.toContain(fact!.factId)
      // 名册说该成员已不在本区：当作无权。
      const strict = setup({books: [book]}, {readerValid: reader => reader.principal.kind === 'liaison'})
      try {
        strict.memory.recordOwnerSource(said1(book))
        expect((await strict.memory.prepareTurn(turn(retriever, '上次那本叫什么？'))).outcome).toBe('disabled')
        expect(strict.total()).toBe(0)
      } finally { strict.memory.close() }
    } finally { memory.close() }
  })

  it('prepareTurn 不返回工作做法；工作做法的 usable 不套执行器规则', async () => {
    const book = randomBook()
    const {memory} = setup({books: [book]})
    try {
      memory.recordOwnerSource(said1(book))
      await settle(memory)
      const practice = memory.store!.seedFact({kind: 'practice', topic: `${book}字帖`, text: `练${book}字帖前先磨墨`, workspaceId: HEALTH, observedAt: clock.toISOString()})
      const result = await memory.prepareTurn(turn(daoyi, `我那本${book}字帖怎么样了？`))
      expect(result.outcome).toBe('used')
      expect(result.facts.every(fact => fact.kind !== 'practice')).toBe(true)
      expect(result.text).not.toContain('磨墨')
      expect(memory.usable([practice], codexEngineer)).toBe(true)
      expect(memory.usable(result.refs, codexEngineer)).toBe(false)
      expect(memory.usable(result.refs, retriever)).toBe(true)
      expect(memory.usable(result.refs, devMember)).toBe(false)
      expect(memory.usable([], codexEngineer)).toBe(true)
    } finally { memory.close() }
  })
})

describe('第一次说完就开新对话', () => {
  it('后台暂停、只有待抽来源：新开的道医会话现场补查，答出随机书名；后台恢复与重启后每个命题仍只有一版', async () => {
    const book = randomBook()
    const {memory, calls} = setup({books: [book]})
    try {
      memory.recordOwnerSource(said1(book))
      expect(memory.store!.counts()).toMatchObject({facts: 0, pending: 1, deliveries: 0})
      expect(memory.store!.rawFtsHits(book)).toBe(0)
      const asked = turn(daoyi, '我上次说的那本叫什么？')
      expect(JSON.stringify(asked)).not.toContain(book)
      const result = await memory.prepareTurn(asked)
      expect(result.outcome).toBe('used')
      expect(result.text).toContain(`${book}字帖`)
      expect(result.facts.map(fact => fact.kind).sort()).toEqual(['self', 'state'])
      expect(JSON.stringify(calls.intent)).not.toContain(book)
      memory.recordDelivery(result, {turnId: asked.turnId, sessionId: asked.sessionId, nativeSessionId: asked.nativeSessionId, executorId: 'daoyi'}, 'delivered')
      expect(memory.deliveries({turnId: asked.turnId})).toHaveLength(2)
      await settle(memory)
      expect(calls.extract).toHaveLength(1)
      const facts = memory.store!.allFacts()
      expect(facts).toHaveLength(2)
      for (const fact of facts) expect(memory.store!.factRevisions(fact.factId)).toHaveLength(1)
    } finally { memory.close() }
  })

  it('首句直接发给健康区道医（群发言），另开道医会话同样接上', async () => {
    const book = randomBook()
    const {memory} = setup({books: [book]})
    try {
      memory.recordOwnerSource({sourceId: 'group:health-1:3', channel: 'group', workspaceId: HEALTH, sessionId: 'health-1', messageId: '3',
        revision: 'initial', text: `我有一本${book}字帖，最近搁置了。`, at: '2026-12-03T07:30:00Z'})
      const result = await memory.prepareTurn(turn(daoyi, '上次那本叫什么？'))
      expect(result.outcome).toBe('used')
      expect(result.text).toContain(book)
      expect((await memory.prepareTurn(turn(devMember, '上次那本叫什么？'))).text).toBe('')
    } finally { memory.close() }
  })

  it('后台已领取尚未提交：前台自己抽并提交，后台提交作废，每个命题一版', async () => {
    const book = randomBook()
    const gate = barrier()
    let extracts = 0
    const {memory, calls} = setup({books: [book], extract: async input => {
      if (extracts++ === 0) await gate.promise
      return {facts: holdingFacts(input.text, book)}
    }})
    try {
      memory.recordOwnerSource(said1(book))
      memory.resume()
      while (calls.extract.length < 1) await new Promise(resolve => setTimeout(resolve, 1))
      const result = await memory.prepareTurn(turn(daoyi, '我上次说的那本叫什么？'))
      expect(result.outcome).toBe('used')
      expect(result.text).toContain(book)
      gate.release()
      await memory.drain()
      expect(calls.extract).toHaveLength(2)
      const facts = memory.store!.allFacts()
      expect(facts).toHaveLength(2)
      for (const fact of facts) expect(memory.store!.factRevisions(fact.factId)).toHaveLength(1)
    } finally { memory.close() }
  })

  it('入口探测后后台抢先提交：前台复用胜出的提交，现抽零 FTS 词项也能送入本轮', async () => {
    const book = randomBook()
    let memoryRef: ReturnType<typeof setup>['memory'] | undefined
    const {memory, calls} = setup({books: [book], intent: async () => {
      memoryRef!.resume()
      await memoryRef!.drain()
      memoryRef!.pause()
      return {need: 'history', optOut: false, topics: [], terms: [], refers: []}
    }})
    memoryRef = memory
    try {
      memory.recordOwnerSource(said1(book))
      const result = await memory.prepareTurn(turn(daoyi, '那个呢？'))
      expect(calls.extract).toHaveLength(1)
      expect(result.outcome).toBe('used')
      expect(result.text).toContain(book)
      expect(memory.store!.allFacts()).toHaveLength(2)
    } finally { memory.close() }
  })

  it('只有待抽来源而抽取超时：本轮 unavailable，请求不含猜测；模型恢复后下一轮限时内补上', async () => {
    const book = randomBook()
    let slow = true
    const {memory} = setup({books: [book], extract: async input => {
      if (slow) await new Promise(resolve => setTimeout(resolve, 500))
      return {facts: holdingFacts(input.text, book)}
    }}, {timeouts: {frontline: 50}})
    try {
      memory.recordOwnerSource(said1(book))
      const timedOut = await memory.prepareTurn(turn(daoyi, '上次那本叫什么？'))
      expect(timedOut).toMatchObject({outcome: 'unavailable', text: '', refs: []})
      expect(memory.store!.counts()).toMatchObject({pending: 1, facts: 0})
      slow = false
      const recovered = await memory.prepareTurn(turn(daoyi, '上次那本叫什么？'))
      expect(recovered.outcome).toBe('used')
      expect(recovered.text).toContain(book)
    } finally { memory.close() }
  })

  it('“这次别用记忆”按字面先判定：不调意图模型，本轮不注入并标记 optOut', async () => {
    const book = randomBook()
    const {memory, calls} = setup({books: [book], intent: () => ({need: 'history', optOut: false, topics: [], terms: ['字帖'], refers: ['那本']})})
    try {
      memory.recordOwnerSource(said1(book))
      await settle(memory)
      for (const words of ['这次别用记忆，我上次说的那本叫什么？', '先不要翻以前的事，那本字帖叫什么？']) {
        expect(await memory.prepareTurn(turn(daoyi, words))).toMatchObject({outcome: 'disabled', optOut: true, text: '', refs: []})
      }
      expect(calls.intent).toHaveLength(0)
      expect((await memory.prepareTurn(turn(daoyi, '我上次说的那本叫什么？'))).outcome).toBe('used')
    } finally { memory.close() }
  })

  it('意图模型超时或不可用：本轮不用记忆，普通聊天照常', async () => {
    const book = randomBook()
    const {memory} = setup({books: [book], intent: () => new Promise(() => {})}, {timeouts: {intent: 30}})
    try {
      memory.recordOwnerSource(said1(book))
      expect(await memory.prepareTurn(turn(daoyi, '上次那本叫什么？'))).toMatchObject({outcome: 'unavailable', text: ''})
    } finally { memory.close() }
    const none = openMemory(tempRoot(dirs), undefined, {now})
    try {
      none.recordOwnerSource(said1(book))
      expect((await none.prepareTurn(turn(daoyi, '上次那本叫什么？'))).outcome).toBe('unavailable')
    } finally { none.close() }
  })
})

describe('发前核对、送达和印章', () => {
  it('assertCurrent：无关写入不作废，忘记、收窄或读者离开名册后抛 MemoryStaleError', async () => {
    const book = randomBook()
    let inRoster = true
    const {memory} = setup({books: [book]}, {readerValid: reader => reader.principal.kind === 'liaison' || inRoster})
    try {
      memory.recordOwnerSource(said1(book))
      await settle(memory)
      const result = await memory.prepareTurn(turn(daoyi, '上次那本叫什么？'))
      expect(result.outcome).toBe('used')
      expect(() => memory.assertCurrent(result)).not.toThrow()
      memory.store!.seedFact({kind: 'self', topic: '无关', text: '主人喜欢喝茶', workspaceId: DEV, observedAt: clock.toISOString()})
      expect(() => memory.assertCurrent(result)).not.toThrow()
      inRoster = false
      expect(() => memory.assertCurrent(result)).toThrow(MemoryStaleError)
      inRoster = true
      memory.store!.tx(() => { memory.store!.setFactLimit(result.refs[0]!.factId, {only: [{kind: 'liaison'}]}); memory.store!.bumpEpoch() })
      expect(() => memory.assertCurrent(result)).toThrow(MemoryStaleError)
      const again = await memory.prepareTurn(turn(daoyi, '上次那本叫什么？'))
      expect(again.refs).toHaveLength(1)
      memory.store!.forgetFact(again.refs[0]!.factId)
      expect(() => memory.assertCurrent(again)).toThrow(MemoryStaleError)
      expect(memory.refState(again.refs)).toEqual([{...again.refs[0]!, state: 'forgotten'}])
      expect(memory.refState([{factId: 'nope', revision: 1}])).toEqual([{factId: 'nope', revision: 1, state: 'missing'}])
      expect(() => memory.assertCurrent({...again, refs: [], facts: [], text: ''})).not.toThrow()
    } finally { memory.close() }
  })

  it('送达只按 ID 记录；turnRefs 合并本轮准备与工具读到的版本；产物印章可查回', async () => {
    const book = randomBook()
    const {memory, calls} = setup({books: [book], intent: input => input.question === '它呢？'
      ? {need: 'personal', optOut: false, topics: [], terms: [], refers: []} : defaultIntent(input)})
    try {
      memory.recordOwnerSource(said1(book))
      await settle(memory)
      const context = turn(daoyi, '上次那本叫什么？')
      const result = await memory.prepareTurn(context)
      memory.recordDelivery(result, {turnId: context.turnId, sessionId: context.sessionId, executorId: 'daoyi'}, 'delivered')
      const rows = memory.deliveries({turnId: context.turnId})
      expect(rows.map(row => [row.factId, row.revision, row.state])).toEqual(result.refs.map(ref => [ref.factId, ref.revision, 'delivered']))
      expect(JSON.stringify(rows)).not.toContain(book)
      memory.recordToolUse(context.turnId, [{factId: 'mem_tool', revision: 3}])
      const refs = memory.turnRefs(context.turnId)
      expect(refs).toEqual(expect.arrayContaining([...result.refs, {factId: 'mem_tool', revision: 3}]))
      expect(refs).toHaveLength(3)
      expect(memory.stampArtifact('group-line:health-1:9', context.turnId, [{factId: 'mem_extra', revision: 1}])).toHaveLength(4)
      expect(memory.artifactRefs('group-line:health-1:9')).toHaveLength(4)
      expect(memory.stampArtifact('group-line:health-1:10', 'turn-without-memory')).toEqual([])
      expect(memory.artifactRefs('group-line:health-1:10')).toEqual([])
      expect(memory.artifactRefs('group-line:unknown')).toBeUndefined()
      // 问句与主题毫无字面重合时，这位读者最近被送达过的事实也作候选，由挑选模型判断。
      const picks = calls.pick.length
      const recent = await memory.prepareTurn(turn(daoyi, '它呢？'))
      expect(recent.outcome).toBe('used')
      expect(calls.pick).toHaveLength(picks + 1)
      expect((await memory.prepareTurn(turn(retriever, '它呢？'))).outcome).toBe('none')
    } finally { memory.close() }
  })

  it('近期对话里的记忆块不进意图调用；同区成员在 7 天窗口外的来源不补查', async () => {
    const book = randomBook()
    const {memory, calls} = setup({books: [book]})
    try {
      memory.recordOwnerSource(said1(book))
      await memory.prepareTurn(turn(daoyi, '上次那本叫什么？', {recentLines: [`${MEMORY_BINDING}[["mem_x",1]]`, '主人：早上好', '道医：早上好']}))
      expect(calls.intent[0]!.recent).toEqual(['主人：早上好', '道医：早上好'])
      const old = setup({books: [book]})
      try {
        old.memory.recordOwnerSource(said1(book, {at: '2026-11-20T00:00:00Z'}))
        expect((await old.memory.prepareTurn(turn(daoyi, '上次那本叫什么？'))).outcome).toBe('none')
        expect(old.total()).toBe(0)
      } finally { old.memory.close() }
    } finally { memory.close() }
  })

  it('读者按稳定成员 ID 和所在区判定：同一成员 ID 在别区拿不到', async () => {
    const book = randomBook()
    const {memory} = setup({books: [book]})
    try {
      memory.recordOwnerSource(said1(book))
      await settle(memory)
      expect((await memory.prepareTurn(turn(staff('daoyi', DEV), '上次那本叫什么？'))).text).toBe('')
      expect((await memory.prepareTurn(turn(staff('daoyi', HEALTH), '上次那本叫什么？'))).text).toContain(book)
    } finally { memory.close() }
  })
})
