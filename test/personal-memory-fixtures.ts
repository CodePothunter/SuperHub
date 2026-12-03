/** 个人记忆测试的合成数据与假模型：虚构的字帖、工作区和成员，不读真实脑。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MemoryReader } from '../src/core/personal-memory.ts'
import type { MemoryDirectory } from '../src/dsh/workspace-memory-control.ts'
import { createPersonalMemory, type MemoryExtractInput, type MemoryIntentInput, type MemoryModel, type MemoryPickInput,
  type PersonalMemoryOptions } from '../src/dsh/personal-memory.ts'

export const HEALTH = 'ws-health'
export const DEV = 'ws-dev'
export const ARCHIVED = 'ws-old'
export const liaison: MemoryReader = {principal: {kind: 'liaison'}, executor: 'dsh'}
export const staff = (staffId: string, workspaceId: string, executor: MemoryReader['executor'] = 'dsh'): MemoryReader =>
  ({principal: {kind: 'staff', staffId}, executor, workspaceId})
export const daoyi = staff('daoyi', HEALTH)
export const retriever = staff('retriever', HEALTH)
export const devMember = staff('planner', DEV)
export const codexEngineer = staff('engineer', HEALTH, 'codex')
export const claudeMember = staff('claude-writer', HEALTH, 'claude-code')

export const randomBook = () => `青岚谱${Math.floor(Math.random() * 900_000 + 100_000)}`

type Draft = {kind: string; subject: string; aspect: string; topic: string; text: string; aliases?: string[]
  speaker?: string; modality?: string; restrict?: unknown; validFrom?: string | null}
/** 按原话算出逐字引文和位置，像一个守规矩的抽取模型。 */
export function said(source: string, quote: string, draft: Draft) {
  const quoteStart = source.indexOf(quote)
  if (quoteStart < 0) throw new Error(`fixture quote not in source: ${quote}`)
  return {aliases: [], speaker: 'owner', modality: 'assert', validFrom: null, restrict: null, ...draft, quote, quoteStart, quoteEnd: quoteStart + quote.length}
}

/** “我有一本X字帖，最近搁置了。”拆成持有与状态两条。 */
export function holdingFacts(source: string, book: string) {
  const subject = `${book}字帖`
  const facts = []
  if (source.includes(`我有一本${book}字帖`)) facts.push(said(source, `我有一本${book}字帖`, {kind: 'self', subject, aspect: '持有', topic: subject,
    aliases: ['那本字帖', '字帖'], text: `主人有一本${book}字帖`}))
  if (source.includes('最近搁置了')) facts.push(said(source, '最近搁置了', {kind: 'state', subject, aspect: '练习状态', topic: subject,
    aliases: ['那本字帖'], text: `主人最近搁置了${book}字帖的练习`}))
  if (source.includes('恢复练习了')) facts.push(said(source, '恢复练习了', {kind: 'state', subject, aspect: '练习状态', topic: subject,
    aliases: ['那本字帖'], text: `主人已经恢复练习${book}字帖`}))
  return facts
}

export interface FakeModelOptions {
  extract?: (input: MemoryExtractInput, signal: AbortSignal) => unknown | Promise<unknown>
  intent?: (input: MemoryIntentInput, signal: AbortSignal) => unknown | Promise<unknown>
  pick?: (input: MemoryPickInput, signal: AbortSignal) => unknown | Promise<unknown>
}
/** 默认意图：问以前的事、问个人背景、排期、计数四类。 */
export function defaultIntent(input: MemoryIntentInput) {
  const q = input.question
  if (q.includes('别用记忆')) return {need: 'personal', optOut: true, topics: [], terms: [], refers: []}
  if (q.includes('计数')) return {need: 'text-op', optOut: false, topics: [], terms: [], refers: []}
  if (q.includes('排期') || q.includes('工期')) return {need: 'work', optOut: false, topics: [], terms: ['排期'], refers: []}
  if (q.includes('上次') || q.includes('之前')) return {need: 'history', optOut: false, topics: [], terms: [], refers: ['那本']}
  return {need: 'personal', optOut: false, topics: [], terms: ['字帖'], refers: []}
}
export function fakeModel(options: FakeModelOptions = {}) {
  const calls = {extract: [] as MemoryExtractInput[], intent: [] as MemoryIntentInput[], pick: [] as MemoryPickInput[]}
  const model: MemoryModel = {
    async extract(input, signal) { calls.extract.push(input); return options.extract ? options.extract(input, signal) : {noRecord: false, facts: []} },
    async intent(input, signal) { calls.intent.push(input); return (options.intent ?? defaultIntent)(input, signal) },
    async pick(input, signal) {
      calls.pick.push(input)
      return options.pick ? options.pick(input, signal) : {picks: input.candidates.slice(0, 3).map(({factId, revision}) => ({factId, revision, why: 'test'})), ambiguous: []}
    },
  }
  const total = () => calls.extract.length + calls.intent.length + calls.pick.length
  return {model, calls, total}
}

export function tempRoot(dirs: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'chief-personal-memory-'))
  dirs.push(root)
  return root
}
export function cleanup(dirs: string[]) { for (const dir of dirs.splice(0)) rmSync(dir, {recursive: true, force: true}) }

export function openMemory(root: string, model: MemoryModel | undefined, extra: Partial<PersonalMemoryOptions> = {}) {
  return createPersonalMemory({root, model: () => model, paused: true, ...extra})
}

/** 可以手动放行的屏障。 */
export function barrier() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return {promise, release}
}

/** ③ 用的合成名册：健康区（道医、检索官、Codex 工程师、Claude Code 写手）、研发区（规划师）和一个已归档的区。 */
export const memoryDirectory: MemoryDirectory = {
  workspaces: () => [{id: HEALTH, name: '健康区', archived: false}, {id: DEV, name: '研发区', archived: false}, {id: ARCHIVED, name: '旧区', archived: true}],
  members: workspaceId => workspaceId === HEALTH ? [{id: 'daoyi', name: '道医', kind: 'dsh'}, {id: 'retriever', name: '检索官', kind: 'dsh'},
    {id: 'engineer', name: '工程师', kind: 'codex'}, {id: 'claude-writer', name: '写手', kind: 'claude-code'}]
    : workspaceId === DEV ? [{id: 'planner', name: '规划师', kind: 'dsh'}] : [],
}
