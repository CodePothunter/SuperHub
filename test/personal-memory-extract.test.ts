import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemoryOwnerSource, MemoryReader } from '../src/core/personal-memory.ts'
import type { Llm } from '../src/dsh/ports.ts'
import { EXTRACT_PROMPT, backgroundExtractTimeout, checkExtraction, llmMemoryModel, memorySourceWorkspace } from '../src/dsh/personal-memory.ts'
import {
  DEV, HEALTH, cleanup, daoyi, fakeModel, holdingFacts, liaison, openMemory, randomBook, retriever, said, staff, tempRoot,
} from './personal-memory-fixtures.ts'

const dirs: string[] = []
afterEach(() => cleanup(dirs))

let clock = new Date('2026-12-03T08:00:00Z')
const now = () => clock
afterEach(() => { clock = new Date('2026-12-03T08:00:00Z') })

const ownerSource = (text: string, patch: Partial<MemoryOwnerSource> = {}): MemoryOwnerSource =>
  ({sourceId: 'liaison:req-1', revision: 'r1', channel: 'liaison', workspaceId: HEALTH, text, at: clock.toISOString(), ...patch})

function bookModel(book: string, extra?: (text: string) => unknown) {
  return fakeModel({extract: input => extra?.(input.text) ?? {noRecord: false, facts: holdingFacts(input.text, book)}})
}

describe('登记和后台抽取', () => {
  it('“我有……，最近搁置了”拆成持有与状态两条，引文逐字对上原话', async () => {
    const book = randomBook()
    const {model, calls} = bookModel(book)
    const memory = openMemory(tempRoot(dirs), model, {now})
    try {
      const text = `我有一本${book}字帖，最近搁置了。`
      memory.recordOwnerSource(ownerSource(text))
      expect(memory.store!.counts()).toMatchObject({pending: 1, facts: 0})
      memory.resume()
      await memory.drain()
      const facts = memory.store!.allFacts()
      expect(facts.map(row => row.kind).sort()).toEqual(['self', 'state'])
      for (const row of facts) {
        const [support] = memory.store!.factSourceIds(row.factId, row.revision)
        expect(support).toMatchObject({sourceId: 'liaison:req-1', revision: 'r1'})
        expect(text.slice(support!.quoteStart, support!.quoteEnd)).toBe(row.kind === 'self' ? `我有一本${book}字帖` : '最近搁置了')
      }
      expect(calls.extract).toHaveLength(1)
      expect(calls.extract[0]!.text).toBe(text)
      expect(memory.store!.sourceRow('liaison:req-1', 'r1')).toMatchObject({state: 'done'})
    } finally { memory.close() }
  })

  it('假设、第三人、引文、助手建议和对不上原话的引文都被宿主丢弃，只记本人直述', async () => {
    const text = '如果我有一本松烟谱字帖就好了。我朋友说他有一本石鼓谱。“我有一本兰亭序”是书里的话。你建议我练灵飞经。我有一本青岚谱字帖。'
    const fact = (quote: string, patch: Record<string, unknown>) => ({...said(text, quote, {kind: 'self', subject: quote, aspect: '持有', topic: quote.slice(-5), text: `主人：${quote}`}), ...patch})
    const {model} = fakeModel({extract: () => ({facts: [
      fact('如果我有一本松烟谱字帖就好了', {modality: 'hypothetical'}),
      fact('他有一本石鼓谱', {speaker: 'other'}),
      fact('我有一本兰亭序', {modality: 'quote'}),
      fact('你建议我练灵飞经', {speaker: 'assistant'}),
      {...fact('我有一本青岚谱字帖', {}), quote: '我有一本石鼓谱', quoteStart: 3},
      {...fact('我有一本青岚谱字帖', {}), kind: 'practice'},
      fact('我有一本青岚谱字帖', {}),
    ]})})
    const memory = openMemory(tempRoot(dirs), model, {now})
    try {
      memory.recordOwnerSource(ownerSource(text))
      memory.resume()
      await memory.drain()
      expect(memory.store!.allFacts().map(row => row.text)).toEqual(['主人：我有一本青岚谱字帖'])
    } finally { memory.close() }
  })

  it('模型给错位置但引文逐字存在时按原话定位；不存在则丢弃', () => {
    const text = '最近搁置了。我有一本青岚谱字帖，最近搁置了。'
    const result = checkExtraction({facts: [
      {kind: 'state', subject: '青岚谱字帖', aspect: '练习状态', topic: '青岚谱字帖', text: '主人最近搁置了', quote: '最近搁置了', quoteStart: 17, quoteEnd: 20, speaker: 'owner', modality: 'assert'},
      {kind: 'self', topic: '石鼓谱', text: '主人有石鼓谱', quote: '我有一本石鼓谱', quoteStart: 0, speaker: 'owner', modality: 'assert'},
    ]}, {text})
    expect(result.facts).toHaveLength(1)
    expect(result.dropped).toBe(1)
    expect(text.slice(result.facts[0]!.quoteStart, result.facts[0]!.quoteEnd)).toBe('最近搁置了')
    expect(result.facts[0]!.quoteStart).toBe(text.lastIndexOf('最近搁置了'))
    expect(() => checkExtraction('不是 JSON 对象', {text})).toThrow()
  })

  it('“搁置”之后说“恢复练习了”：状态出新版本，旧版本被替代；较早的陈述不能替代较新的现状', async () => {
    const book = randomBook()
    const {model} = bookModel(book)
    const memory = openMemory(tempRoot(dirs), model, {now})
    try {
      memory.resume()
      memory.recordOwnerSource(ownerSource(`我有一本${book}字帖，最近搁置了。`))
      await memory.drain()
      const state = memory.store!.allFacts().find(row => row.kind === 'state')!
      clock = new Date('2026-12-05T08:00:00Z')
      memory.recordOwnerSource(ownerSource(`${book}字帖已经恢复练习了。`, {sourceId: 'group:s1:4', channel: 'group', at: clock.toISOString()}))
      await memory.drain()
      const revisions = memory.store!.factRevisions(state.factId)
      expect(revisions.map(row => [row.revision, row.status])).toEqual([[1, 'superseded'], [2, 'active']])
      expect(revisions[1]!.text).toContain('恢复练习')
      expect(memory.store!.visibleFacts(daoyi, 10).map(row => row.text).sort()).toEqual([`主人已经恢复练习${book}字帖`, `主人有一本${book}字帖`])
      // 历史回填一样的旧说法（发言时间更早）只能作证据，不能把状态改回去。
      memory.recordOwnerSource(ownerSource(`我有一本${book}字帖，最近搁置了。`, {sourceId: 'legacy:old', channel: 'legacy', at: '2026-11-20T08:00:00Z'}))
      await memory.drain()
      expect(memory.store!.factRevisions(state.factId).map(row => row.status)).toEqual(['superseded', 'active'])
      expect(memory.store!.allFacts()).toHaveLength(2)
    } finally { memory.close() }
  })

  it('同一来源只记一次：重复登记、重复排队、重启后续跑都不重复写', async () => {
    const book = randomBook()
    const root = tempRoot(dirs)
    const first = bookModel(book)
    let memory = openMemory(root, first.model, {now})
    const source = ownerSource(`我有一本${book}字帖，最近搁置了。`)
    memory.recordOwnerSource(source)
    memory.recordOwnerSource(source)
    expect(memory.store!.counts().sources).toBe(1)
    memory.close()
    // 账本已登记、抽取未完成时重启：pending 继续处理。
    const second = bookModel(book)
    memory = openMemory(root, second.model, {now})
    try {
      memory.recordOwnerSource(source)
      memory.resume()
      await memory.drain()
      await memory.drain()
      expect(second.calls.extract).toHaveLength(1)
      expect(memory.store!.allFacts()).toHaveLength(2)
    } finally { memory.close() }
    const third = bookModel(book)
    memory = openMemory(root, third.model, {now})
    try {
      memory.resume()
      await memory.drain()
      memory.recordOwnerSource(source)
      await memory.drain()
      expect(third.calls.extract).toHaveLength(0)
      expect(memory.store!.allFacts()).toHaveLength(2)
    } finally { memory.close() }
  })

  it('“这句别记”：宿主标记或字面识别的来源不调模型；模型判出的别记清掉库里的原话，后台补扫也遵守', async () => {
    const {model, calls} = fakeModel({extract: input => input.text.includes('勿录') ? {noRecord: true, facts: []} : {facts: []}})
    const memory = openMemory(tempRoot(dirs), model, {now})
    try {
      memory.recordOwnerSource(ownerSource('我有一本青岚谱字帖', {sourceId: 'liaison:nr-flag', noRecord: true}))
      // 宿主按字面先判定，模型漏判也不会记下。
      memory.recordOwnerSource(ownerSource('这句别记：我有一本青岚谱字帖。', {sourceId: 'liaison:nr-words'}))
      memory.recordOwnerSource(ownerSource('我有一本青岚谱字帖，此事勿录。', {sourceId: 'liaison:nr-model'}))
      memory.resume()
      await memory.drain()
      expect(calls.extract.map(row => row.text)).toEqual(['我有一本青岚谱字帖，此事勿录。'])
      for (const id of ['liaison:nr-flag', 'liaison:nr-words', 'liaison:nr-model']) {
        const row = memory.store!.sourceRow(id, 'r1')!
        expect(row).toMatchObject({noRecord: true, state: 'skipped'})
        expect(row.text).toBeUndefined()
      }
      await memory.drain()
      expect(calls.extract).toHaveLength(1)
      expect(memory.store!.allFacts()).toHaveLength(0)
    } finally { memory.close() }
  })

  it('主人改了原话：旧版本作废，只靠它的记忆停用，按新原话重算', async () => {
    const {model} = fakeModel({extract: input => ({facts: ['甲', '乙'].flatMap(book => input.text.includes(`我有一本${book}字帖`)
      ? [said(input.text, `我有一本${book}字帖`, {kind: 'self', subject: `${book}字帖`, aspect: '持有', topic: `${book}字帖`, text: `主人有一本${book}字帖`})] : [])})})
    const memory = openMemory(tempRoot(dirs), model, {now})
    try {
      memory.resume()
      memory.recordOwnerSource(ownerSource('我有一本甲字帖'))
      await memory.drain()
      const before = memory.store!.epoch()
      memory.recordOwnerSource(ownerSource('我有一本乙字帖', {revision: 'r2', traceId: 'trace-2'}))
      expect(memory.store!.epoch()).toBeGreaterThan(before)
      expect(memory.store!.visibleFacts(liaison, 10)).toEqual([])
      expect(memory.store!.sourceRow('liaison:req-1', 'r1')).toMatchObject({state: 'superseded'})
      await memory.drain()
      expect(memory.store!.visibleFacts(liaison, 10).map(row => row.text)).toEqual(['主人有一本乙字帖'])
      expect(memory.store!.allFacts().find(row => row.text === '主人有一本甲字帖')).toMatchObject({status: 'stopped'})
      // 原话被删除：只靠它的记忆也停用，库里不留正文。
      memory.retractOwnerSource('liaison:req-1')
      expect(memory.store!.visibleFacts(liaison, 10)).toEqual([])
      expect(memory.store!.sourceRow('liaison:req-1', 'r2')!.text).toBeUndefined()
    } finally { memory.close() }
  })

  it('落盘前回读原话：已删除或已改稿的来源不产生记忆', async () => {
    const book = randomBook()
    const {model} = bookModel(book)
    const memory = openMemory(tempRoot(dirs), model, {now, readOriginal: () => ({current: false})})
    try {
      memory.recordOwnerSource(ownerSource(`我有一本${book}字帖，最近搁置了。`))
      memory.resume()
      await memory.drain()
      expect(memory.store!.allFacts()).toEqual([])
      expect(memory.store!.sourceRow('liaison:req-1', 'r1')).toMatchObject({state: 'deleted'})
    } finally { memory.close() }
  })

  it('命中忘记标记的说法不会被重新记住', async () => {
    const book = randomBook()
    const {model} = bookModel(book)
    const memory = openMemory(tempRoot(dirs), model, {now})
    try {
      memory.resume()
      memory.recordOwnerSource(ownerSource(`我有一本${book}字帖，最近搁置了。`))
      await memory.drain()
      for (const row of memory.store!.allFacts()) memory.store!.forgetFact(row.factId)
      memory.recordOwnerSource(ownerSource(`我有一本${book}字帖，最近搁置了！`, {sourceId: 'group:s2:1', channel: 'group'}))
      await memory.drain()
      expect(memory.store!.allFacts().filter(row => !row.forgotten)).toEqual([])
    } finally { memory.close() }
  })

  it('原话里的范围收窄：只让接口人知道、别让某位成员知道；称呼解析不出时按只给接口人处理', async () => {
    const text = '我有一本甲字帖，只让接口人知道。我有一本乙字帖，别让道医知道。我有一本丙字帖，别让阿某知道。'
    const fact = (book: string, restrict: unknown) => ({...said(text, `我有一本${book}字帖`, {kind: 'self', subject: `${book}字帖`, aspect: '持有',
      topic: `${book}字帖`, text: `主人有一本${book}字帖`}), restrict})
    const {model} = fakeModel({extract: () => ({facts: [fact('甲', {liaisonOnly: true}), fact('乙', {excludeNames: ['道医']}), fact('丙', {excludeNames: ['阿某']})]})})
    const memory = openMemory(tempRoot(dirs), model, {now, resolveStaff: (workspaceId, name) => workspaceId === HEALTH && name === '道医' ? 'daoyi' : undefined})
    try {
      memory.recordOwnerSource(ownerSource(text))
      memory.resume()
      await memory.drain()
      const texts = (reader: MemoryReader) => memory.store!.visibleFacts(reader, 10).map(row => row.text).sort()
      expect(texts(liaison)).toEqual(['主人有一本丙字帖', '主人有一本乙字帖', '主人有一本甲字帖'].sort())
      expect(texts(daoyi)).toEqual([])
      expect(texts(retriever)).toEqual(['主人有一本乙字帖'])
    } finally { memory.close() }
  })

  it('模型不可用：来源保持可重试并退避；连续 5 次失败暂停自动轮询，模型恢复后可续跑', async () => {
    let broken = true
    const book = randomBook()
    const {model, calls} = fakeModel({extract: input => {
      if (broken) throw new Error('model down')
      return {facts: holdingFacts(input.text, book)}
    }})
    const memory = openMemory(tempRoot(dirs), model, {now})
    try {
      for (let index = 0; index < 6; index++) memory.recordOwnerSource(ownerSource(`我有一本${book}字帖，最近搁置了。`, {sourceId: `liaison:f${index}`}))
      memory.resume()
      await memory.drain()
      expect(calls.extract).toHaveLength(5)
      expect(memory.diagnostics()).toMatchObject({suspended: true, pending: 6})
      expect(memory.store!.sourceRow('liaison:f0', 'r1')).toMatchObject({state: 'pending', attempts: 1})
      broken = false
      clock = new Date(clock.getTime() + 2 * 3600_000)
      memory.resume()
      await memory.drain()
      expect(memory.diagnostics()).toMatchObject({suspended: false, pending: 0})
      expect(memory.store!.allFacts()).toHaveLength(2)
    } finally { memory.close() }
  })

  it('暂停后冷却期满自动试一句：模型恢复了就继续轮询并清空排队', async () => {
    let failing = 5
    const book = randomBook()
    const logs: {message: string; level?: string}[] = []
    const {model, calls} = fakeModel({extract: input => {
      if (failing-- > 0) throw new Error('model down')
      return {facts: holdingFacts(input.text, book)}
    }})
    const memory = openMemory(tempRoot(dirs), model, {now, suspendCooldown: 20, problem: (message, _detail, level) => { logs.push({message, level}) }})
    try {
      for (let index = 0; index < 6; index++) memory.recordOwnerSource(ownerSource(`我有一本${book}字帖，最近搁置了。`, {sourceId: `liaison:c${index}`}))
      memory.resume()
      await memory.drain()
      expect(calls.extract).toHaveLength(5)
      expect(memory.diagnostics()).toMatchObject({suspended: true, pending: 6})
      expect(logs).toContainEqual({message: '个人记忆抽取连续失败，已暂停自动轮询', level: 'warn'})
      // 单句退避（30 秒起）过了，冷却期满的试抽才有句子可做。
      clock = new Date(clock.getTime() + 2 * 3600_000)
      await vi.waitFor(() => expect(memory.diagnostics()).toMatchObject({suspended: false, pending: 0}), {timeout: 3000})
      expect(logs).toContainEqual({message: '个人记忆抽取暂停期满，自动再试', level: 'warn'})
      expect(logs).toContainEqual({message: '个人记忆抽取已恢复，继续自动轮询', level: 'warn'})
      expect(memory.store!.allFacts()).toHaveLength(2)
    } finally { memory.close() }
  })

  it('冷却期满的试抽仍失败：立刻回到暂停、等下一个冷却期；pause 之后不再自试', async () => {
    const book = randomBook()
    const logs: string[] = []
    const {model, calls} = fakeModel({extract: () => { throw new Error('model down') }})
    const memory = openMemory(tempRoot(dirs), model, {now, suspendCooldown: 20, problem: message => { logs.push(message) }})
    try {
      for (let index = 0; index < 8; index++) memory.recordOwnerSource(ownerSource(`我有一本${book}字帖，最近搁置了。`, {sourceId: `liaison:p${index}`}))
      memory.resume()
      await memory.drain()
      expect(calls.extract).toHaveLength(5)
      clock = new Date(clock.getTime() + 2 * 3600_000)
      // 每次试抽只试一句就回到暂停，不会一口气把排队打一遍。
      await vi.waitFor(() => expect(logs.filter(message => message === '个人记忆抽取暂停期满，自动再试').length).toBeGreaterThanOrEqual(2), {timeout: 3000})
      const probes = logs.filter(message => message === '个人记忆抽取暂停期满，自动再试').length
      expect(calls.extract.length).toBeLessThanOrEqual(5 + probes)
      expect(memory.diagnostics()).toMatchObject({suspended: true})
      expect(logs).not.toContain('个人记忆抽取已恢复，继续自动轮询')
      memory.pause()
      const frozen = calls.extract.length
      await new Promise(resolve => setTimeout(resolve, 120))
      expect(calls.extract).toHaveLength(frozen)
    } finally { memory.close() }
  })

  it('暂停时排队已空也定时自试：暂停期间新登记的来源不会一直卡住', async () => {
    let failing = 5
    const book = randomBook()
    const {model} = fakeModel({extract: input => {
      if (failing-- > 0) throw new Error('model down')
      return {facts: holdingFacts(input.text, book)}
    }})
    const memory = openMemory(tempRoot(dirs), model, {now, suspendCooldown: 20})
    try {
      for (let index = 0; index < 5; index++) memory.recordOwnerSource(ownerSource(`我有一本${book}字帖，最近搁置了。`, {sourceId: `liaison:e${index}`}))
      memory.resume()
      await memory.drain()
      expect(memory.diagnostics()).toMatchObject({suspended: true, pending: 5})
      // 失败的原话被主人删掉后排队为空；再排一次（drain → schedule）时也要定好冷却期满的自试。
      for (let index = 0; index < 5; index++) memory.store!.retireSourceRevision(`liaison:e${index}`, 'r1', 'deleted')
      await memory.drain()
      expect(memory.diagnostics()).toMatchObject({suspended: true, pending: 0})
      memory.recordOwnerSource(ownerSource(`我有一本${book}字帖，最近搁置了。`, {sourceId: 'liaison:e-new'}))
      await vi.waitFor(() => expect(memory.diagnostics()).toMatchObject({suspended: false, pending: 0}), {timeout: 3000})
      expect(memory.store!.allFacts().length).toBeGreaterThan(0)
    } finally { memory.close() }
  })

  it('后台抽取时限随原话长度放宽，最多 4 倍；失败诊断写明超时、字数与时限，不含原话', async () => {
    expect(backgroundExtractTimeout(30_000, 0)).toBe(30_000)
    expect(backgroundExtractTimeout(30_000, 1626)).toBe(62_520)
    expect(backgroundExtractTimeout(30_000, 100_000)).toBe(120_000)
    const details: Record<string, unknown>[] = []
    const {model} = fakeModel({extract: () => new Promise(() => {})})
    const memory = openMemory(tempRoot(dirs), model, {now, timeouts: {extract: 20},
      problem: (message, detail) => { if (message === '个人记忆抽取失败，稍后重试' && detail) details.push(detail) }})
    try {
      const long = '我最近在练字。'.repeat(430)
      memory.recordOwnerSource(ownerSource('我有一本字帖。', {sourceId: 'liaison:short'}))
      memory.recordOwnerSource(ownerSource(long, {sourceId: 'liaison:long'}))
      memory.resume()
      await memory.drain()
      expect(details).toEqual([
        expect.objectContaining({sourceId: 'liaison:short', reason: 'timeout', chars: 7, limitMs: 20}),
        expect.objectContaining({sourceId: 'liaison:long', reason: 'timeout', chars: long.length, limitMs: backgroundExtractTimeout(20, long.length)}),
      ])
      expect(backgroundExtractTimeout(20, long.length)).toBeGreaterThan(20)
      expect(JSON.stringify(details)).not.toContain('字帖')
    } finally { memory.close() }
  })

  it('personalMemory 关闭时不登记、不抽取', async () => {
    const {model, total} = fakeModel()
    const memory = openMemory(tempRoot(dirs), model, {now, enabled: () => false})
    try {
      memory.recordOwnerSource(ownerSource('我有一本青岚谱字帖'))
      memory.resume()
      await memory.drain()
      expect(memory.store!.counts().sources).toBe(0)
      expect(total()).toBe(0)
    } finally { memory.close() }
  })
})

describe('接口人模型与归区', () => {
  it('llmMemoryModel 用接口人模型发结构化请求，读出答复里的 JSON', async () => {
    const requests: {system: string; input: unknown}[] = []
    const llm = {async *stream(request) {
      expect(request.tools).toEqual([])
      requests.push({system: request.system, input: JSON.parse(request.messages[0]!.content[0]!.text)})
      yield {type: 'text-delta', text: '好的：{"noRecord":false,'}
      yield {type: 'text-delta', text: '"facts":[]}'}
    }} satisfies Pick<Llm, 'stream'>
    const model = llmMemoryModel(() => llm, () => ({provider: 'fixture', model: 'fixture'}))
    expect(await model.extract({text: '原话', at: '2026-12-03', known: []}, AbortSignal.timeout(1000))).toEqual({noRecord: false, facts: []})
    expect(requests[0]).toEqual({system: EXTRACT_PROMPT, input: {text: '原话', at: '2026-12-03', known: []}})
    const failing = {async *stream() { yield {type: 'finish', reason: {kind: 'error'}} }} satisfies Pick<Llm, 'stream'>
    await expect(llmMemoryModel(() => failing, () => ({provider: 'p', model: 'm'})).intent({question: 'q', recent: []}, AbortSignal.timeout(1000))).rejects.toThrow()
    await expect(llmMemoryModel(() => undefined, () => undefined).pick({question: 'q', recent: [], candidates: []}, AbortSignal.timeout(1000))).rejects.toThrow()
  })

  it('llmMemoryModel：抽取用后台“提取与摘要”，召回的判断与挑选用“快速判断”', async () => {
    const used: string[] = []
    const llm = {async *stream(request) {
      used.push(request.model)
      yield {type: 'text-delta', text: '{}'}
    }} satisfies Pick<Llm, 'stream'>
    const model = llmMemoryModel(() => llm, () => ({provider: 'p', model: 'extract'}), () => ({provider: 'p', model: 'quick'}))
    await model.extract({text: '原话', at: '2026-12-03', known: []}, AbortSignal.timeout(1000))
    await model.intent({question: 'q', recent: []}, AbortSignal.timeout(1000))
    await model.pick({question: 'q', recent: [], candidates: []}, AbortSignal.timeout(1000))
    expect(used).toEqual(['extract', 'quick', 'quick'])
  })

  it('memorySourceWorkspace：有工作区上下文就归该区，没有就留空', () => {
    const focus = (context: {selectedId?: string} | undefined) => context?.selectedId ? {workspace: {id: context.selectedId}} : undefined
    expect(memorySourceWorkspace({surface: 'workspace', selectedId: HEALTH}, focus)).toBe(HEALTH)
    expect(memorySourceWorkspace({surface: 'liaison'}, focus)).toBeUndefined()
    expect(memorySourceWorkspace(undefined, focus)).toBeUndefined()
  })

  it('私聊未归区的事只有接口人能用；群里说的事归本区', async () => {
    const book = randomBook()
    const {model} = bookModel(book)
    const memory = openMemory(tempRoot(dirs), model, {now})
    try {
      memory.resume()
      memory.recordOwnerSource(ownerSource(`我有一本${book}字帖，最近搁置了。`, {workspaceId: undefined}))
      await memory.drain()
      expect(memory.store!.visibleFacts(liaison, 10)).toHaveLength(2)
      expect(memory.store!.visibleFacts(daoyi, 10)).toHaveLength(0)
      memory.recordOwnerSource(ownerSource('我有一本丁字帖', {sourceId: 'group:dev:1', channel: 'group', workspaceId: DEV}))
      expect(memory.store!.sourceRow('group:dev:1', 'r1')).toMatchObject({workspaceId: DEV})
      expect(memory.store!.visibleFacts(staff('planner', DEV), 10)).toHaveLength(0)
    } finally { memory.close() }
  })
})
