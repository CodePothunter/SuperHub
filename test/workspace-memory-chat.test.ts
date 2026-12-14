/**
 * 接口人的 chief_memory（子任务 ③）：只认本轮主人原话、放宽要逐字点名、歧义少做、群行带 memoryRefs 并按读者回放，
 * 以及每个写操作之后下一轮立即按新状态执行。合成数据：虚构字帖 MEMTEST-青岚谱-<随机号>。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStaleError, groupSourceId, type MemoryOwnerSource, type MemoryReader, type MemorySourceRef, type MemoryTurnContext } from '../src/core/personal-memory.ts'
import { GroupEngine } from '../src/dsh/workspace-group-engine.ts'
import { NativePersonalMemory } from '../src/dsh/personal-memory-native.ts'
import { LIAISON_MEMBER_ID, type GroupRosterMember, type MemberCall, type MemberCallSink, type MemberReattach, type MemberRunner } from '../src/dsh/workspace-group-members.ts'
import type { PersonalMemoryService } from '../src/dsh/personal-memory.ts'
import type { MemoryDirectory } from '../src/dsh/workspace-memory-control.ts'
import { MemoryChatState, memoryChatCommand, type MemoryChatTurn } from '../src/dsh/workspace-memory-chat.ts'
import { workspaceMemoryRoutes } from '../src/dsh/workspace-memory-routes.ts'
import { DEV, HEALTH, barrier, cleanup, codexEngineer, daoyi, devMember, fakeModel, holdingFacts, liaison, memoryDirectory, openMemory,
  retriever, tempRoot } from './personal-memory-fixtures.ts'

const dirs: string[] = []
const engines: GroupEngine[] = []
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose()
  cleanup(dirs)
})
const mark = () => `MEMTEST-青岚谱-${Math.floor(Math.random() * 900_000 + 100_000)}`
const flush = async (rounds = 20) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 400; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)) }
  throw new Error('等待超时：' + label)
}

let serial = 0
/** 一句主人原话：登记成来源（像入口那样），返回它的来源定位。 */
function ownerSays(memory: PersonalMemoryService, text: string, patch: Partial<MemoryOwnerSource> = {}): MemorySourceRef {
  const source: MemoryOwnerSource = {sourceId: `liaison:owner-${++serial}`, channel: 'liaison', revision: 'r1', text, at: new Date().toISOString(), ...patch}
  memory.recordOwnerSource(source)
  const {text: _text, at: _at, noRecord: _noRecord, ...ref} = source
  return ref
}
/** 宿主为私聊接口人这一轮核实出的回合（tools.ts 的 memoryTurn 做的事）。 */
function privateTurn(memory: PersonalMemoryService, text: string, previous?: {source: MemorySourceRef; text: string}, workspaceId?: string): MemoryChatTurn {
  const source = ownerSays(memory, text, workspaceId ? {workspaceId} : {})
  return {owner: {source, text}, ...previous && {previous}, turnId: source.sourceId, reader: liaison, ...workspaceId && {workspaceId}, sessionKey: 'liaison-native'}
}

function setup(options: {directory?: MemoryDirectory; hold?: boolean} = {}) {
  const gate = barrier()
  const fake = fakeModel({extract: async input => {
    const book = /我有一本(\S+?)字帖/.exec(input.text)?.[1]
    if (book && options.hold) await gate.promise
    return {noRecord: false, facts: book ? holdingFacts(input.text, book) : []}
  }})
  const root = tempRoot(dirs)
  const originals = new Map<string, string>()
  const open = () => openMemory(root, fake.model, {readOriginal: source => {
    const text = originals.get(source.sourceId)
    return text === undefined ? undefined : {current: true, text}
  }})
  const memory = open()
  const state = new MemoryChatState()
  const directory = options.directory ?? memoryDirectory
  const run = (turn: MemoryChatTurn, args: Record<string, unknown>) => memoryChatCommand(memory, directory, state, turn, args)
  /** 主人在私聊里说过一句带字帖的话，并已经被后台整理成两条（持有、状态）。 */
  const settled = async (book: string, workspaceId?: string) => {
    const text = `我有一本${book}字帖，最近搁置了。`
    const source = ownerSays(memory, text, workspaceId ? {workspaceId} : {})
    originals.set(source.sourceId, text)
    memory.resume(); await memory.drain(); memory.pause()
    return {source, text}
  }
  const ask = (reader: MemoryReader, question = '上次我说的那本字帖叫什么？'): Promise<string> => {
    const context: MemoryTurnContext = {reader, ownerText: question, turnId: `ask-${++serial}`, sessionId: `ask-${serial}`,
      currentSource: {sourceId: `group:ask:${serial}`, channel: 'group', revision: 'r1', ...reader.workspaceId && {workspaceId: reader.workspaceId}}}
    return memory.prepareTurn(context).then(prepared => prepared.text)
  }
  return {memory, state, run, settled, ask, gate, fake, root, open, originals, directory}
}

describe('chief_memory：授权只认本轮主人原话', () => {
  it('来源没登记（定时、成员或伪造的原话）时不改；“记住”要逐字摘自本轮原话', async () => {
    const t = setup()
    try {
      const book = mark()
      const fake: MemoryChatTurn = {owner: {source: {sourceId: 'liaison:never-said', channel: 'liaison', revision: 'r1'}, text: `记住我在练${book}`},
        turnId: 'liaison:never-said', reader: liaison, sessionKey: 's'}
      await expect(t.run(fake, {action: 'remember', text: `我在练${book}`})).rejects.toThrow('没有可核实的主人授权')
      const turn = privateTurn(t.memory, `记住我在练${book}`)
      await expect(t.run(turn, {action: 'remember', text: `主人在练${book}`})).rejects.toThrow('逐字')
      const saved = await t.run(turn, {action: 'remember', text: `我在练${book}`})
      expect(saved.message).toContain(book)
      expect(saved.message).toContain('接口人能用')
      // 同一轮重试不会记两次。
      const again = await t.run(turn, {action: 'remember', text: `我在练${book}`})
      expect(again.fact_id).toBe(saved.fact_id)
      expect(t.memory.list({}, {kind: 'owner-page', proof: t.memory.pageProof('read')}).items.filter(item => item.text.includes(book))).toHaveLength(1)
    } finally { t.memory.close() }
  })

  it('路由核对后原话被改稿：放宽被服务层拒绝；原话里没有区名或成员名就不放宽', async () => {
    const t = setup()
    try {
      const book = mark()
      await t.settled(book)
      const show = privateTurn(t.memory, '你记得我什么')
      const listed = await t.run(show, {action: 'show'})
      const self = (listed.items as {fact_id: string; kind: string}[]).find(row => row.kind === '自述')!
      const unsaid = privateTurn(t.memory, '这件事也给他们用吧', {source: show.owner.source, text: show.owner.text})
      await expect(t.run(unsaid, {action: 'assign_workspace', fact_id: self.fact_id, workspace: '健康区'})).rejects.toThrow('原话里没有「健康区」')
      const said = privateTurn(t.memory, '这件事健康区也可以用', {source: show.owner.source, text: show.owner.text})
      t.memory.supersedeOwnerSource(said.owner.source.sourceId)
      await expect(t.run(said, {action: 'assign_workspace', fact_id: self.fact_id, workspace: '健康区'})).rejects.toThrow('没有可核实的主人授权')
      expect(t.memory.usable([{factId: self.fact_id, revision: 1}], daoyi)).toBe(false)
    } finally { t.memory.close() }
  })
})

describe('chief_memory：目标与歧义', () => {
  it('“忘掉这件事”对上两条时不删，列出候选；fact_id 必须是本轮或上一轮 show 过的', async () => {
    const t = setup()
    try {
      const book = mark()
      await t.settled(book, HEALTH)
      const turn = privateTurn(t.memory, '忘掉字帖那件事')
      const asked = await t.run(turn, {action: 'forget', query: '字帖'})
      expect(asked.done).toBe(false)
      expect(asked.candidates).toHaveLength(2)
      expect(t.memory.list({}, {kind: 'owner-page', proof: t.memory.pageProof('read')}).items).toHaveLength(2)
      const stranger = privateTurn(t.memory, '忘掉那条')
      await expect(t.run({...stranger, sessionKey: 'other-session'}, {action: 'forget', fact_id: (asked.candidates as {fact_id: string}[])[0]!.fact_id}))
        .rejects.toThrow('show')
      // 主人选了“状态”那条：候选列在上一轮，这一轮可以直接按 fact_id 忘。
      const state = (asked.candidates as {fact_id: string; kind: string}[]).find(row => row.kind === '状态')!
      const pick = privateTurn(t.memory, '忘掉搁置那条')
      const forgot = await t.run(pick, {action: 'forget', fact_id: state.fact_id})
      expect(forgot.done).toBe(true)
      expect(forgot.message).not.toContain(book)
      expect(await t.ask(daoyi, '我最近在练那本字帖吗？')).not.toContain('搁置')
      expect(await t.ask(daoyi)).toContain(book)
    } finally { t.memory.close() }
  })

  it('同名成员：收窄时两个都排除并说明；放宽时不唯一就拒绝；Codex 成员不需要放宽', async () => {
    const twins: MemoryDirectory = {
      workspaces: memoryDirectory.workspaces,
      members: workspaceId => workspaceId === DEV ? [{id: 'retriever-dev', name: '检索官', kind: 'dsh'}, ...memoryDirectory.members(DEV)] : memoryDirectory.members(workspaceId),
    }
    const t = setup({directory: twins})
    try {
      const book = mark()
      await t.settled(book)
      const show = privateTurn(t.memory, '你记得我什么')
      const self = ((await t.run(show, {action: 'show'})).items as {fact_id: string; kind: string}[]).find(row => row.kind === '自述')!
      const narrow = privateTurn(t.memory, '别让检索官知道这件事', {source: show.owner.source, text: show.owner.text})
      const done = await t.run(narrow, {action: 'restrict', fact_id: self.fact_id, exclude: ['检索官']})
      expect(done.message).toContain('同名的几位都排除了')
      const item = t.memory.item(self.fact_id, {kind: 'owner-page', proof: t.memory.pageProof('read')})!
      expect(item.limit?.exclude?.map(row => row.kind === 'staff' ? row.staffId : 'liaison').sort()).toEqual(['retriever', 'retriever-dev'])
      const widen = privateTurn(t.memory, '检索官也可以知道了', {source: narrow.owner.source, text: narrow.owner.text})
      await expect(t.run(widen, {action: 'unrestrict', query: '字帖', staff: ['检索官']})).rejects.toThrow()
      await expect(t.run(widen, {action: 'unrestrict', fact_id: self.fact_id, staff: ['检索官']})).rejects.toThrow('2 位「检索官」')
      const codex = privateTurn(t.memory, '工程师也可以知道了', {source: widen.owner.source, text: widen.owner.text})
      await t.run(codex, {action: 'show'})
      await expect(t.run(codex, {action: 'unrestrict', fact_id: self.fact_id, staff: ['工程师']})).rejects.toThrow('不使用个人私事')
    } finally { t.memory.close() }
  })
})

describe('chief_memory：每个操作之后下一轮立即按新状态', () => {
  it('归区：健康区道医能用、研发区成员不能用；排除检索官后道医和接口人照用；撤销后检索官恢复', async () => {
    const t = setup()
    try {
      const book = mark()
      await t.settled(book)
      expect(await t.ask(daoyi)).not.toContain(book)
      expect(await t.ask(liaison)).toContain(book)
      const show = privateTurn(t.memory, '关于字帖你记得什么')
      const shown = await t.run(show, {action: 'show', query: '字帖'})
      expect(shown.items).toHaveLength(2)
      const self = (shown.items as {fact_id: string; kind: string}[]).find(row => row.kind === '自述')!
      const assign = privateTurn(t.memory, '这件事健康区也可以用', {source: show.owner.source, text: show.owner.text})
      // 模型自己提出别的区：原话里没有，拒绝。
      await expect(t.run(assign, {action: 'assign_workspace', fact_id: self.fact_id, workspace: '研发区'})).rejects.toThrow('原话里没有')
      const assigned = await t.run(assign, {action: 'assign_workspace', fact_id: self.fact_id, workspace: '健康区'})
      expect(assigned.message).toContain('Codex、Claude Code 成员不会拿到')
      expect(await t.ask(daoyi, '我有一本什么字帖？')).toContain(book)
      expect(await t.ask(devMember, '我有一本什么字帖？')).not.toContain(book)
      expect(await t.ask(codexEngineer, '我有一本什么字帖？')).not.toContain(book)

      const exclude = privateTurn(t.memory, '别让检索官知道', {source: assign.owner.source, text: assign.owner.text})
      await t.run(exclude, {action: 'restrict', fact_id: self.fact_id, exclude: ['检索官']})
      expect(await t.ask(retriever, '我有一本什么字帖？')).not.toContain(book)
      expect(await t.ask(daoyi, '我有一本什么字帖？')).toContain(book)
      expect(await t.ask(liaison, '我有一本什么字帖？')).toContain(book)
      const back = privateTurn(t.memory, '检索官也可以知道了', {source: exclude.owner.source, text: exclude.owner.text})
      await t.run(back, {action: 'show', query: '字帖'})
      await t.run(back, {action: 'unrestrict', fact_id: self.fact_id, staff: ['检索官']})
      expect(await t.ask(retriever, '我有一本什么字帖？')).toContain(book)
    } finally { t.memory.close() }
  })

  it('准备好、还没发出的回合在忘记后核对失效；“只让接口人知道”后道医下一轮拿不到，接口人照用', async () => {
    const t = setup()
    try {
      const book = mark()
      await t.settled(book, HEALTH)
      const prepared = await t.memory.prepareTurn({reader: daoyi, ownerText: '上次那本字帖叫什么？', turnId: 'pending-1', sessionId: 'pending-1',
        currentSource: {sourceId: 'group:pending:1', channel: 'group', revision: 'r1', workspaceId: HEALTH}})
      expect(prepared.text).toContain(book)
      const show = privateTurn(t.memory, '你记得我什么')
      const items = (await t.run(show, {action: 'show'})).items as {fact_id: string; kind: string}[]
      const self = items.find(row => row.kind === '自述')!, status = items.find(row => row.kind === '状态')!
      const only = privateTurn(t.memory, '字帖这件事只让接口人知道', {source: show.owner.source, text: show.owner.text})
      await t.run(only, {action: 'restrict', fact_id: self.fact_id, only_liaison: true})
      expect(() => t.memory.assertCurrent(prepared)).toThrow(MemoryStaleError)
      expect(await t.ask(daoyi, '我有一本什么字帖？')).not.toContain(`有一本${book}`)
      expect(await t.ask(liaison, '我有一本什么字帖？')).toContain(`有一本${book}`)
      const forget = privateTurn(t.memory, '忘掉搁置那条', {source: only.owner.source, text: only.owner.text})
      await t.run(forget, {action: 'forget', fact_id: status.fact_id})
      expect(await t.ask(liaison, '我最近还在练字帖吗？')).not.toContain('搁置')
    } finally { t.memory.close() }
  })
})

describe('私聊接口人：本轮记忆已准备好，主人中途忘记', () => {
  it('提示词钩子在取用前核对，丢掉过期的记忆块；已经放进请求的会在模型请求前被拒，宿主换段', async () => {
    const t = setup()
    try {
      const book = mark()
      await t.settled(book, HEALTH)
      const native = new NativePersonalMemory(t.memory, id => id.startsWith('hq') ? 'liaison' : undefined, key => key === 'liaison' ? liaison : undefined)
      const context = (turnId: string): MemoryTurnContext => ({reader: liaison, ownerText: '上次那本字帖叫什么？', turnId, sessionId: 'base',
        currentSource: {sourceId: turnId, channel: 'liaison', revision: 'r1'}})
      const target = (turnId: string) => ({turnId, sessionId: 'base', executorId: 'liaison'})

      // 第一种：准备好、钩子还没取用时，主人在页面上忘掉了它。
      const first = await native.prepare('liaison', context('liaison:ask-1'), target('liaison:ask-1'))
      expect(first.text).toContain(book)
      const page = workspaceMemoryRoutes({scope: 'brain', memory: t.memory, directory: t.directory})
      const item = t.memory.list({}, {kind: 'owner-page', proof: t.memory.pageProof('read')}).items.find(row => row.kind === 'self')!
      const response = {status: 0, body: '', writeHead(status: number) { this.status = status; return this }, setHeader() {}, end(body: string) { this.body = body } }
      await page({method: 'POST', seg: ['v2', 'memory'], url: new URL('http://x/chief/api/v2/memory?scope=brain'), owner: true,
        body: {scope: 'brain', requestId: 'forget-mid', action: 'forget', factId: item.factId, expectedRevision: item.revision}} as never, response as never)
      expect(response.status).toBe(200)
      expect(native.prompt('hq-1', 'liaison:ask-1')).toBe('')
      expect(native.touched('liaison')).toBe(false)

      // 第二种：本轮已经放进提示，主人在聊天里收窄（不让接口人用）：带着旧版本的请求在发给模型前被拒。
      const book2 = mark()
      await t.settled(book2, HEALTH)
      const second = await native.prepare('liaison', context('liaison:ask-2'), target('liaison:ask-2'))
      expect(second.text).toContain(book2)
      const block = native.prompt('hq-1', 'liaison:ask-2')
      expect(block).toContain(book2)
      const listed = privateTurn(t.memory, '你记得我什么')
      const self = ((await t.run(listed, {action: 'show', query: book2})).items as {fact_id: string; kind: string}[]).find(row => row.kind === '自述')!
      const narrow = privateTurn(t.memory, '这件事别让接口人知道', {source: listed.owner.source, text: listed.owner.text})
      await t.run(narrow, {action: 'restrict', fact_id: self.fact_id, exclude: ['接口人']})
      expect(() => native.request({sessionId: 'hq-1', system: block, messages: []} as never, async function* () { yield {type: 'text-delta'} })).toThrow('失效')
      expect(native.needsFreshHistory([{type: 'system/message', seq: 1, time: 1, data: {message: {content: [{type: 'text', text: block}]}}}], liaison)).toBe(true)
    } finally { t.memory.close() }
  })
})

describe('chief_memory：后台还没整理完就忘记或收窄', () => {
  it('忘掉刚才那句：没有事实 ID 也当轮生效；放行旧抽取、重启回填后都不会送达', async () => {
    const t = setup({hold: true})
    try {
      const book = mark()
      const said = `我有一本${book}字帖，最近搁置了。`
      const first = ownerSays(t.memory, said, {workspaceId: HEALTH})
      t.originals.set(first.sourceId, said)
      t.memory.resume()
      await until(() => t.fake.calls.extract.some(call => call.text === said), '后台领取第一句')
      const turn = privateTurn(t.memory, '忘掉刚才那句', {source: first, text: said}, HEALTH)
      const forgot = await t.run(turn, {action: 'forget', source: 'previous'})
      expect(forgot.done).toBe(true)
      t.gate.release()
      await t.memory.drain(); t.memory.pause()
      expect(await t.ask(daoyi)).not.toContain(book)
      expect(await t.ask(liaison)).not.toContain(book)
      t.memory.close()
      // 重启后回填同一句：命中忘记标记，跳过。
      const reopened = t.open()
      try {
        const result = await reopened.backfill({requestId: 'refill', cursorKey: 'liaison:test', backfill: true, cutoffAt: new Date().toISOString(),
          sources: [{...first, text: said, at: new Date().toISOString()}]})
        expect(result.ok).toBe(true)
        reopened.resume(); await reopened.drain(); reopened.pause()
        const asked = await reopened.prepareTurn({reader: daoyi, ownerText: '上次我说的那本字帖叫什么？', turnId: 'after', sessionId: 'after',
          currentSource: {sourceId: 'group:after:1', channel: 'group', revision: 'r1', workspaceId: HEALTH}})
        expect(asked.text).not.toContain(book)
      } finally { reopened.close() }
    } finally { t.memory.close() }
  })

  it('只让接口人知道刚才那句：接口人仍能接上，道医始终拿不到；只摘一段时同句其他命题照常', async () => {
    const t = setup({hold: true})
    try {
      const book = mark()
      const said = `我有一本${book}字帖，最近搁置了。`
      const first = ownerSays(t.memory, said, {workspaceId: HEALTH})
      t.originals.set(first.sourceId, said)
      t.memory.resume()
      await until(() => t.fake.calls.extract.some(call => call.text === said), '后台领取第一句')
      const narrow = privateTurn(t.memory, '刚才那句只让接口人知道', {source: first, text: said}, HEALTH)
      await t.run(narrow, {action: 'restrict', source: 'previous', only_liaison: true})
      const partial = privateTurn(t.memory, '搁置那半句忘掉', {source: first, text: said}, HEALTH)
      await t.run(partial, {action: 'forget', source: 'previous', quote: '最近搁置了'})
      t.gate.release()
      await t.memory.drain(); t.memory.pause()
      expect(await t.ask(daoyi)).not.toContain(book)
      const liaisonSees = await t.ask(liaison, '我有一本什么字帖？')
      expect(liaisonSees).toContain(`有一本${book}`)
      expect(liaisonSees).not.toContain('搁置')
    } finally { t.memory.close() }
  })
})

describe('chief_memory：忘记、重新记住与旧回执', () => {
  it('忘记后重放旧消息学不回来；“重新记住”后原话还在的恢复使用', async () => {
    const t = setup()
    try {
      const book = mark()
      const {source, text} = await t.settled(book, HEALTH)
      const show = privateTurn(t.memory, '你记得我什么')
      const self = ((await t.run(show, {action: 'show'})).items as {fact_id: string; kind: string}[]).find(row => row.kind === '自述')!
      const forget = privateTurn(t.memory, '忘掉字帖这件事', {source: show.owner.source, text: show.owner.text})
      await t.run(forget, {action: 'forget', fact_id: self.fact_id})
      // 旧消息重放（重新登记同一句、回填）：命中指纹，不回来。
      t.memory.recordOwnerSource({...source, text, at: new Date().toISOString()})
      await t.memory.backfill({requestId: 'replay', cursorKey: 'liaison:replay', backfill: true, cutoffAt: new Date().toISOString(),
        sources: [{...source, sourceId: 'liaison:replayed', text, at: new Date().toISOString()}]})
      t.memory.resume(); await t.memory.drain(); t.memory.pause()
      expect(await t.ask(daoyi, '我有一本什么字帖？')).not.toContain(`有一本${book}`)
      const again = privateTurn(t.memory, '重新记住刚才忘掉的那件')
      const restored = await t.run(again, {action: 'remember_again'})
      expect(restored.done).toBe(true)
      await flush()
      t.memory.resume(); await t.memory.drain(); t.memory.pause()
      expect(await t.ask(daoyi, '我有一本什么字帖？')).toContain(`有一本${book}`)
    } finally { t.memory.close() }
  })

  it('show 之后接口人被排除或条目被忘记：重放旧请求号、按旧 ID 取详情都不再给正文；主人在页面上仍能管理', async () => {
    const t = setup()
    try {
      const book = mark()
      await t.settled(book, HEALTH)
      const show = privateTurn(t.memory, '你记得我什么')
      const items = (await t.run(show, {action: 'show'})).items as {fact_id: string; kind: string; revision: number}[]
      const self = items.find(row => row.kind === '自述')!
      const fix = privateTurn(t.memory, `不对，是我有一本${book}楷书字帖`, {source: show.owner.source, text: show.owner.text})
      const args = {action: 'correct', fact_id: self.fact_id, text: `我有一本${book}楷书字帖`}
      const corrected = await t.run(fix, args)
      expect(corrected.message).toContain('楷书')
      // 主人在页面上排除接口人。
      const route = workspaceMemoryRoutes({scope: 'brain', memory: t.memory, directory: t.directory})
      const replies: {status: number; body: any}[] = []
      const res = {writeHead: (status: number) => { replies.push({status, body: {}}) }, end: (body: string) => { replies.at(-1)!.body = JSON.parse(body) }} as never
      const call = async (method: string, body: Record<string, unknown> = {}) => {
        const url = new URL('http://x/chief/api/v2/memory?scope=brain')
        await route({method, path: url.pathname, url, seg: ['v2', 'memory'], via: 'dsh', body, owner: true}, res)
        return replies.at(-1)!.body
      }
      const page = await call('GET')
      await call('POST', {scope: 'brain', requestId: 'exclude-liaison', action: 'restrict', factId: self.fact_id, expectedRevision: 2,
        expectedEpoch: page.epoch, exclude: ['liaison']})
      // 接口人已被排除：同号重试不再动这一条，回执和报错里都没有正文。
      const replay = await t.run(fix, args).then(result => JSON.stringify(result), (error: Error) => error.message)
      expect(replay).not.toContain(book)
      expect(JSON.stringify((await t.run(privateTurn(t.memory, '你记得我什么'), {action: 'show'})).items)).not.toContain('楷书')
      expect(await t.memory.source(self.fact_id, {kind: 'turn', reader: liaison, turnId: 'detail'})).toMatchObject({ok: false, status: 404})
      expect(await t.ask(liaison, '我有一本什么字帖？')).not.toContain('楷书')
      // 主人页面照常管理。
      const owner = await call('GET')
      expect(JSON.stringify(owner.items)).toContain('楷书')
    } finally { t.memory.close() }
  })
})

/** 一个只记录调用的运行器：测试决定成员什么时候回话。 */
class FakeRunner implements MemberRunner {
  calls: MemberCall[] = []
  sinks = new Map<string, MemberCallSink>()
  run(call: MemberCall, sink: MemberCallSink) {
    this.calls.push(call)
    this.sinks.set(call.callId, sink)
    call.group.sessions.setMember(call.member.id, {kind: call.member.kind, cwd: call.group.workDir, session: 'native-' + call.member.id})
    return Promise.resolve()
  }
  continue() { return Promise.resolve() }
  cancel() { return true }
  async reattach(_call: MemberReattach) { return false }
  dispose() {}
  last(memberId: string) {
    const call = this.calls.findLast(row => row.member.id === memberId)
    if (!call) throw new Error(`${memberId} was never called`)
    return {call, sink: this.sinks.get(call.callId)!}
  }
}

describe('chief_memory 在群里', () => {
  it('接口人 show 和确认语所在行带 memoryRefs；回放给被排除的成员、Codex 成员时看不到测试标记，忘掉后谁都看不到', async () => {
    const t = setup()
    try {
      const book = mark()
      await t.settled(book, HEALTH)
      const roster: GroupRosterMember[] = [{id: LIAISON_MEMBER_ID, name: '接口人', admin: true, kind: 'dsh'}, {id: 'daoyi', name: '道医', kind: 'dsh'},
        {id: 'retriever', name: '检索官', kind: 'dsh'}, {id: 'engineer', name: '工程师', kind: 'codex'}]
      const dir = mkdtempSync(join(tmpdir(), 'chief-memory-group-'))
      dirs.push(dir)
      const dsh = new FakeRunner(), codex = new FakeRunner()
      const engine = new GroupEngine({scope: 'brain', workspaceId: HEALTH, groupId: 'g1', dir: join(dir, 'group'), workDir: () => join(dir, 'project'),
        info: () => ({workspaceName: '健康区', goal: '照顾作息', title: '日常'}), roster: () => roster, runners: {dsh, codex}, onEffects: () => {}, memory: t.memory})
      engines.push(engine)
      await engine.start()
      const owner = engine.ownerSay('你记得我什么')
      await until(() => dsh.calls.some(call => call.member.id === LIAISON_MEMBER_ID), '接口人被叫起')
      const {call, sink} = dsh.last(LIAISON_MEMBER_ID)
      // 宿主在群账本写入后登记主人原话（workspace-v2.ts）；接口人这一轮的授权就是它。
      const source: MemorySourceRef = {sourceId: groupSourceId('g1', owner.seq), channel: 'group', revision: owner.traceId ?? 'initial', workspaceId: HEALTH,
        sessionId: 'g1', messageId: 'g-' + owner.seq}
      t.memory.recordOwnerSource({...source, text: owner.text, at: owner.at})
      const turn: MemoryChatTurn = {owner: {source, text: owner.text}, turnId: `group:g1:${call.callId}`, reader: {...liaison, workspaceId: HEALTH},
        workspaceId: HEALTH, sessionKey: 'native-liaison'}
      const shown = await t.run(turn, {action: 'show'})
      // tools.ts 的包装把读到的版本记进本回合。
      t.memory.recordToolUse(turn.turnId, shown.refs)
      sink.finished(call.callId, {text: `你说过：主人有一本${book}字帖`, toolCalls: 1, status: 'completed'})
      const line = engine.ledger.all().find(row => row.text.includes(book))!
      expect(line.memoryRefs?.length).toBe(2)
      expect(t.memory.usable(line.memoryRefs!, devMember)).toBe(false)

      // 排除检索官：检索官、Codex 工程师读不到这一行；道医能。
      const page = t.memory.list({}, {kind: 'owner-page', proof: t.memory.pageProof('read')})
      for (const item of page.items) {
        const result = t.memory.changeScope({requestId: 'x-' + item.factId, authority: {kind: 'owner-page', proof: t.memory.pageProof('scope', 'x-' + item.factId)},
          factId: item.factId, expectedRevision: item.revision, expectedEpoch: t.memory.list({}, {kind: 'owner-page', proof: t.memory.pageProof('read')}).epoch,
          narrow: {exclude: [{kind: 'staff', staffId: 'retriever'}]}})
        expect(result.ok).toBe(true)
      }
      engine.ownerSay('@检索官 上面说了什么？')
      await until(() => dsh.calls.some(row => row.member.id === 'retriever'), '检索官被叫起')
      expect(dsh.last('retriever').call.prompt).not.toContain(book)
      engine.ownerSay('@工程师 上面说了什么？')
      await until(() => codex.calls.some(row => row.member.id === 'engineer'), '工程师被叫起')
      expect(codex.last('engineer').call.prompt).not.toContain(book)
      engine.ownerSay('@道医 上面说了什么？')
      await until(() => dsh.calls.some(row => row.member.id === 'daoyi'), '道医被叫起')
      expect(dsh.last('daoyi').call.prompt).toContain(book)
      const daoyiCall = dsh.last('daoyi')
      daoyiCall.sink.finished(daoyiCall.call.callId, {text: '收到', toolCalls: 0, status: 'completed'})

      // 群里说“忘掉这件事”：确认语带着被忘掉的版本，回放给谁都看不到。
      const forgetLine = engine.ownerSay('忘掉字帖这件事')
      await until(() => dsh.calls.filter(row => row.member.id === LIAISON_MEMBER_ID).length === 2, '接口人再次被叫起')
      const second = dsh.last(LIAISON_MEMBER_ID)
      const forgetSource: MemorySourceRef = {...source, sourceId: groupSourceId('g1', forgetLine.seq), messageId: 'g-' + forgetLine.seq}
      t.memory.recordOwnerSource({...forgetSource, text: forgetLine.text, at: forgetLine.at})
      const forgetTurn: MemoryChatTurn = {...turn, owner: {source: forgetSource, text: forgetLine.text}, turnId: `group:g1:${second.call.callId}`}
      const asked = await t.run(forgetTurn, {action: 'forget', query: '字帖'})
      expect(asked.done).toBe(false)
      t.memory.recordToolUse(forgetTurn.turnId, asked.refs)
      const self = (asked.candidates as {fact_id: string; kind: string}[]).find(row => row.kind === '自述')!
      const forgot = await t.run(forgetTurn, {action: 'forget', fact_id: self.fact_id})
      t.memory.recordToolUse(forgetTurn.turnId, forgot.refs)
      second.sink.finished(second.call.callId, {text: `好的，已经忘掉${book}那本字帖了`, toolCalls: 2, status: 'completed'})
      const confirm = engine.ledger.all().find(row => row.text.startsWith('好的，已经忘掉'))!
      expect(confirm.memoryRefs?.some(ref => ref.factId === self.fact_id)).toBe(true)
      engine.ownerSay('@道医 刚才接口人说了什么？')
      await until(() => dsh.calls.filter(row => row.member.id === 'daoyi').length === 2, '道医再次被叫起')
      const latest = dsh.last('daoyi').call.prompt
      expect(latest).not.toContain('已经忘掉')
    } finally { t.memory.close() }
  })
})
