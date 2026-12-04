/**
 * 个人记忆服务（子任务 ②）：登记主人原话、后台抽取、宿主核对与落盘、每轮召回。
 * 模型调用经可注入的 MemoryModel；测试全部用假模型。日志只写 ID、条数和耗时，不写记忆正文。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  MEMORY_BINDING, MemoryStaleError, PERSONAL_MEMORY_KINDS, memoryFingerprintText, memoryPageBinding, memoryUsable, mergeMemoryRefs, personalKind,
  principalKey, renderMemory, samePrincipal, validMemoryReader, type MemoryDeliveryRow, type MemoryDeliveryTarget, type MemoryFactView,
  type MemoryForgottenItem, type MemoryKind, type MemoryLimit, type MemoryListItem, type MemoryMode, type MemoryOriginal, type MemoryOwnerAuthority,
  type MemoryOwnerSource, type MemoryPageAction, type MemoryPractice, type MemoryPracticeAudience, type MemoryPrincipal, type MemoryReadAccess,
  type MemoryReader, type MemoryRef, type MemoryResult, type MemorySourceRef, type MemoryTurnContext, type PersonalMemoryPort, type PreparedMemory,
  MEMORY_MODES,
  ownerOptsOut, ownerSaysNoRecord,
} from '../core/personal-memory.ts'
import { experienceContentKey, matchesExperiencePurpose } from '../core/workspace-experience.ts'
import type { IntakeContext } from '../core/superhub-intake.ts'
import { MemoryKeyMissingError, MemoryFormatError, PersonalMemoryStore, narrowLimit, type CheckedFact, type ExtractionCommit, type StoredFact,
  type StoredSource } from './personal-memory-store.ts'
import { workspaceFingerprint } from './superhub-goals.ts'
import type { Llm, ModelSelection } from './ports.ts'

/** 抽取策略版本：改抽取提示词或核对规则时递增，同一来源会按新策略重抽一次。 */
export const EXTRACT_POLICY = 'extract-v1'
const DAY = 24 * 3600_000
const RECALL_WINDOW = 7 * DAY
// 时限按真实模型实测（deepseek-flash：意图约 1–5 秒，现场抽取约 8 秒）留余量；超时只是本轮不用记忆。
const INTENT_TIMEOUT = 8_000
const PICK_TIMEOUT = 8_000
const FRONTLINE_TIMEOUT = 15_000
const EXTRACT_TIMEOUT = 30_000
const BATCH = 8
const SUSPEND_AFTER = 5
/** 连续失败暂停后多久自动再试一句（2026-12-04 真实脑回填：暂停后没有自检，卡了半小时直到重启）。 */
const SUSPEND_COOLDOWN = 15 * 60_000

/**
 * 后台抽取的时限随原话长度放宽：基础时限 × (1 + 字数/1500)，最多 4 倍（30 秒基础时约每千字加 20 秒，封顶 120 秒）。
 * 真实脑回填时失败过的原话平均 245 字、从没失败的平均 64 字，长原话在 30 秒内答不完。前台现场补查另有 15 秒预算，不用这个。
 */
export function backgroundExtractTimeout(base: number, chars: number): number {
  return Math.min(base * 4, Math.round(base * (1 + Math.max(0, chars) / 1500)))
}
const MAX_FACTS_PER_SOURCE = 8

/** 私聊原话归哪个区。实时登记和 ⑤ 的回填都只用这一个函数：上下文里有工作区就归那个区，没有才留空（只有接口人能用）。 */
export function memorySourceWorkspace(context: IntakeContext | undefined,
  focus: (context: IntakeContext | undefined) => { workspace: { id: string } } | undefined): string | undefined {
  return focus(context)?.workspace.id || undefined
}

// ---------- 模型 ----------
export interface MemoryExtractInput { text: string; at: string; known: {kind: MemoryKind; subject: string; aspect: string; topic: string}[] }
export interface MemoryIntentInput { question: string; recent: string[] }
export interface MemoryPickInput { question: string; recent: string[]; candidates: {factId: string; revision: number; topic: string; text: string; observedAt: string}[] }
/** 三个结构化模型调用。返回值不可信，由宿主逐项核对。 */
export interface MemoryModel {
  extract(input: MemoryExtractInput, signal: AbortSignal): Promise<unknown>
  intent(input: MemoryIntentInput, signal: AbortSignal): Promise<unknown>
  pick(input: MemoryPickInput, signal: AbortSignal): Promise<unknown>
}

export const EXTRACT_PROMPT = `你替 SuperHub 从主人的一句原话里找出值得跨对话记住的个人事实。只输出 JSON：{"noRecord":false,"facts":[...]}。
规则：
- 只记主人本人亲口陈述、换个对话仍然有用的事：持有关系、个人背景、偏好、带时间的阶段状态。
- 一次性的任务指令、提问、假设（“如果我有……”）、引用或转贴的话、别人的经历、复述助手的建议都不记；若列出，modality 不能写 assert，speaker 按实际说话人写。
- “我有一本X，最近搁置了”拆成两条：kind=self 的持有关系（aspect 写“持有”），kind=state 的阶段状态（aspect 写“练习状态”之类）。以后说“恢复练习了”，沿用同一 subject 和 aspect。持有、身份这类条目的 text 和 quote 只写持有本身，不带“搁置”“恢复”等近况词，近况只写在 state 条目里。
- 主人在这句话里说“这句别记”“别记下来”之类时，返回 {"noRecord":true,"facts":[]}。
- 主人说只让接口人知道时 restrict 写 {"liaisonOnly":true}；说别让某位成员知道时 restrict 写 {"excludeNames":["成员称呼"]}。
- quote 是原话里逐字连续的一段；quoteStart、quoteEnd 是它在原话中的位置（从 0 开始，按 JavaScript 字符串下标）。
- subject 是这件事说的对象（如“青岚谱字帖”），aspect 是关于它的哪一方面（如“持有”“练习状态”“喜好”）。输入 known 里已有同一对象和方面时，照抄原来的 subject 和 aspect。
- topic 用 2 到 8 个字；aliases 列出别称和指代说法（如“那本字帖”）。text 用“主人……”写成一句完整的话；状态类写明时间，输入 at 是这句话的时间。
- 拿不准就不记。没有可记的返回 {"noRecord":false,"facts":[]}。
每条格式：{"kind":"self|preference|state","subject":"","aspect":"","topic":"","aliases":[],"text":"","quote":"","quoteStart":0,"quoteEnd":0,"speaker":"owner|assistant|other","modality":"assert|hypothetical|question|quote|reported","validFrom":null,"restrict":null}`

export const INTENT_PROMPT = `判断主人这句话要不要用到他以前说过的个人背景。只输出 JSON：{"need":"personal|history|text-op|work","optOut":false,"topics":[],"terms":[],"refers":[]}
- history：在问以前说过的事（如“上次说的那本呢”“我之前提过的那个”）。
- personal：回答需要主人的个人背景、偏好或近况。
- text-op：只是对给出的文字做操作（计数、翻译、改写、格式化），即使文字里有个人词语。
- work：普通工作安排、排期、技术问题，用不到个人背景。
- optOut：主人说这次别用记忆、别翻以前的事之类时为 true。
- topics、terms：问句里点到的对象和关键词；refers：指代说法（如“那本”“那套”）。`

export const PICK_PROMPT = `从候选里挑出回答主人这句话真正需要的个人背景。只输出 JSON：{"picks":[{"factId":"","revision":1,"why":""}],"ambiguous":[]}
- 只挑直接相关的，最多 3 条；都不相关就返回空 picks。
- 主人用“那本”“那套”等指代，而候选里有多个不同对象都说得通时，把这些对象的 topic 写进 ambiguous，picks 留空。`

/**
 * 三个调用：抽取用 model（后台槽位“提取与摘要”），召回的判断与挑选用 recall（“快速判断”，在回复前同步调用）。
 * recall 缺省时三个调用用同一个模型。
 */
export function llmMemoryModel(llm: () => Pick<Llm, 'stream'> | undefined, model: () => ModelSelection | undefined, recall = model): MemoryModel {
  async function json(system: string, input: unknown, signal: AbortSignal, pick = model) {
    const client = llm(), selection = pick()
    if (!client?.stream || !selection) throw new Error('没有可用的个人记忆模型')
    let text = ''
    for await (const chunk of client.stream({...selection, system, tools: [],
      messages: [{role: 'user', content: [{type: 'text', text: JSON.stringify(input)}]}], signal})) {
      signal.throwIfAborted()
      if (chunk.type === 'text-delta') text += chunk.text ?? ''
      if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) throw new Error('个人记忆模型未完成')
      if (text.length > 16_000) throw new Error('个人记忆模型答复过长')
    }
    signal.throwIfAborted()
    const start = text.indexOf('{'), end = text.lastIndexOf('}')
    if (start < 0 || end <= start) throw new Error('无法读取个人记忆模型答复')
    return JSON.parse(text.slice(start, end + 1)) as unknown
  }
  return {
    extract: (input, signal) => json(EXTRACT_PROMPT, input, signal),
    intent: (input, signal) => json(INTENT_PROMPT, input, signal, recall),
    pick: (input, signal) => json(PICK_PROMPT, input, signal, recall),
  }
}

// ---------- 服务 ----------
export interface PersonalMemoryOptions {
  /** 脑目录；库在 ops/superhub-memory/memory.db。 */
  root: string
  model: () => MemoryModel | undefined
  /** personalMemory 设置。关闭时不登记、不抽取、不召回；数据、撤权和忘记指纹保留。 */
  enabled?: () => boolean
  now?: () => Date
  /** 宿主名册核对：成员确实在该区名册里、执行器与名册一致。默认只核对身份完整。 */
  readerValid?: (reader: MemoryReader) => boolean
  /** 落盘前回读原话：current=false 表示已删除或已改稿；undefined 表示暂时读不到，按登记的原话处理。 */
  readOriginal?: (source: MemorySourceRef) => OriginalRead | Promise<OriginalRead>
  /** 把主人说的成员称呼解析成该区稳定成员 ID。解析不出时宿主按“只给接口人”收窄。 */
  resolveStaff?: (workspaceId: string | undefined, name: string) => string | undefined
  /** 诊断：只含 ID、数量、字数和耗时。`warn` 用于需要主人或运维看到的状态变化（暂停、自动恢复）。 */
  problem?: (message: string, detail?: Record<string, unknown>, level?: 'info' | 'warn') => void
  /** 创建时就暂停后台（测试和验收的屏障）。 */
  paused?: boolean
  timeouts?: {intent?: number; pick?: number; frontline?: number; extract?: number}
  /** 连续失败暂停后自动再试的冷却时间（毫秒），默认 15 分钟。 */
  suspendCooldown?: number
}

export type OriginalRead = {current: true; text: string} | {current: false} | undefined

/** 完整的 PersonalMemoryPort，加上宿主自己用的几项。 */
export interface PersonalMemoryService extends PersonalMemoryPort {
  /** 库打不开时为 undefined，此时召回和抽取都关闭。 */
  readonly store: PersonalMemoryStore | undefined
  /** 原话被删除：只靠它支撑的记忆停用，库里的正文清除。 */
  retractOwnerSource(sourceId: string): void
  /** 会话被删除：其中登记过的原话一并收回。 */
  retractSession(sessionId: string): void
  /** 主人改了这句原话（新版本以另一个来源 ID 登记）：旧来源作废，只靠它的记忆停用。 */
  supersedeOwnerSource(sourceId: string): void
  /**
   * 原生历史里留着的这些版本还能不能留在这位读者的上下文里：仍可用，或只是被同一事实的新版本替代、而新版本对它可用。
   * 忘记、停用、收窄或关闭个人记忆后为 false，宿主据此换段。
   */
  historyUsable(refs: readonly MemoryRef[], reader: MemoryReader): boolean
  /** 这一回合经 chief_memory 读到或改过的版本（不含召回送达的）。群里据此放行“主人本轮亲口要求”的确认语。 */
  toolRefs(turnId: string): MemoryRef[]
  /** ④ 的拦截说明用：这些版本中个人私事说在哪些区（没有区的记为 null）。不返回正文。 */
  refWorkspaces(refs: readonly MemoryRef[]): (string | null)[]
  /** ④：从这些原话来源（`group:<会话>:<序号>` 等）抽出的个人私事版本，供“带记忆的文件”登记按来源回查。 */
  sourceRefs(sourceIds: readonly string[]): MemoryRef[]
  /** 宿主为已登录主人的一次页面操作签发凭据（只给路由层用，HTTP 参数和模型拿不到签发能力）。 */
  pageProof(action: MemoryPageAction, requestId?: string): string
  /** 一条记忆的当前版本（③ 的页面与聊天命令核对目标用）。已忘记、超出读者范围或不存在时为 undefined。 */
  item(factId: string, access: MemoryReadAccess): MemoryListItem | undefined
  /** 权限代次变化（写入提交后）时通知；返回取消函数。宿主据此让闲着的原生会话及时换段。 */
  onChange(listener: () => void): () => void
  pause(): void
  resume(): void
  /** 跑完当前可处理的待抽来源（测试、验收和手动续跑用）。 */
  drain(): Promise<{processed: number; failed: number}>
  diagnostics(): {available: boolean; suspended: boolean; paused: boolean; epoch: number; facts: number; pending: number; reason?: 'key-missing' | 'format' | 'open'}
  close(): void
}

interface Intent { need: 'personal' | 'history' | 'text-op' | 'work'; optOut: boolean; topics: string[]; terms: string[]; refers: string[] }

const text = (value: unknown, max: number) => typeof value === 'string' && value.trim() && [...value.trim()].length <= max ? value.trim() : undefined
const strings = (value: unknown, count: number, max: number) => Array.isArray(value)
  ? [...new Set(value.flatMap(item => { const t = text(item, max); return t ? [t] : [] }))].slice(0, count) : []
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const sourceKey = (sourceId: string, revision: string) => `${sourceId}\u0000${revision}`
const isoDay = (value: unknown) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return undefined
  return Number.isFinite(Date.parse(value)) ? value : undefined
}
const norm = (value: string) => memoryFingerprintText(value)
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** 抽取答复的宿主核对：逐字引文、作者、语气、忘记指纹（落盘事务里查）。返回可落盘的命题。 */
export function checkExtraction(raw: unknown, source: {text: string; workspaceId?: string},
  resolveStaff?: (workspaceId: string | undefined, name: string) => string | undefined): {noRecord: boolean; facts: CheckedFact[]; dropped: number} {
  const body = record(raw)
  if (!body) throw new Error('抽取答复不是对象')
  if (body.noRecord === true) return {noRecord: true, facts: [], dropped: 0}
  const items = Array.isArray(body.facts) ? body.facts : []
  const facts: CheckedFact[] = []
  let dropped = 0
  for (const item of items.slice(0, MAX_FACTS_PER_SOURCE * 2)) {
    const fact = record(item)
    const kind = fact?.kind as MemoryKind
    const quote = typeof fact?.quote === 'string' ? fact.quote : ''
    if (!fact || !PERSONAL_MEMORY_KINDS.includes(kind) || fact.speaker !== 'owner' || fact.modality !== 'assert' || !quote.trim()) { dropped++; continue }
    const given = Number.isInteger(fact.quoteStart) ? fact.quoteStart as number : -1
    let start = given >= 0 && source.text.slice(given, given + quote.length) === quote ? given : -1
    if (start < 0) {
      // 模型给的位置常有偏差：引文必须逐字出现在原话里，取离给定位置最近的一处。
      let best = -1
      for (let at = source.text.indexOf(quote); at >= 0; at = source.text.indexOf(quote, at + 1)) {
        if (best < 0 || Math.abs(at - given) < Math.abs(best - given)) best = at
      }
      start = best
    }
    const body = text(fact.text, 200), topic = text(fact.topic, 24)
    if (start < 0 || !body || !topic || !norm(body)) { dropped++; continue }
    const restrict = record(fact.restrict)
    let limit: MemoryLimit | undefined
    if (restrict?.liaisonOnly === true) limit = {only: [{kind: 'liaison'}]}
    else {
      const names = strings(restrict?.excludeNames, 8, 40)
      const ids = names.map(name => resolveStaff?.(source.workspaceId, name))
      if (ids.some(id => !id)) limit = {only: [{kind: 'liaison'}]}
      else if (ids.length) limit = {exclude: ids.map(staffId => ({kind: 'staff' as const, staffId: staffId!}))}
    }
    const checked: CheckedFact = {kind, topic, text: body, aliases: strings(fact.aliases, 8, 24),
      subject: text(fact.subject, 40) ?? topic, aspect: text(fact.aspect, 24) ?? kind, quoteStart: start, quoteEnd: start + quote.length}
    const validFrom = isoDay(fact.validFrom)
    if (validFrom) checked.validFrom = validFrom
    if (limit) checked.limit = limit
    facts.push(checked)
    if (facts.length >= MAX_FACTS_PER_SOURCE) break
  }
  return {noRecord: false, facts, dropped}
}

function parseIntent(raw: unknown): Intent | undefined {
  const body = record(raw)
  if (!body) return undefined
  const need = ['personal', 'history', 'text-op', 'work'].includes(body.need as string) ? body.need as Intent['need'] : undefined
  if (!need && body.optOut !== true) return undefined
  return {need: need ?? 'work', optOut: body.optOut === true, topics: strings(body.topics, 8, 24), terms: strings(body.terms, 12, 24),
    refers: strings(body.refers, 6, 12)}
}

function withTimeout(signal: AbortSignal | undefined, ms: number) {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
}
/** 模型 Promise 与超时赛跑：假模型或不理会 signal 的实现也会按时放弃。 */
function race<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', abort, {once: true})
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) })
  })
}

function parseAudience(value: string | undefined): MemoryPracticeAudience | undefined {
  if (!value) return undefined
  try {
    const audience = JSON.parse(value) as MemoryPracticeAudience
    if (audience?.kind === 'shared') return {kind: 'shared', ...typeof audience.workspaceId === 'string' && audience.workspaceId ? {workspaceId: audience.workspaceId} : {}}
    if (audience?.kind === 'staff' && typeof audience.staffId === 'string' && audience.staffId) {
      return {kind: 'staff', staffId: audience.staffId, ...typeof audience.workspaceId === 'string' && audience.workspaceId ? {workspaceId: audience.workspaceId} : {}}
    }
  } catch { /* 坏数据按无受众处理 */ }
  return undefined
}

/** 部分忘记：库里的原话把这些区间换成等长占位，其余命题的引文位置不变。 */
export function maskSpans(text: string, spans: readonly (readonly [number, number])[]): string {
  let result = text
  for (const [start, end] of spans) {
    if (start < 0 || end <= start || end > result.length) continue
    result = result.slice(0, start) + '\u2591'.repeat(end - start) + result.slice(end)
  }
  return result
}

export function createPersonalMemory(options: PersonalMemoryOptions): PersonalMemoryService {
  const now = options.now ?? (() => new Date())
  const enabled = () => options.enabled?.() ?? true
  const problem = (message: string, detail?: Record<string, unknown>, level?: 'info' | 'warn') => {
    try { options.problem?.(message, detail, level) } catch { /* 诊断不影响聊天 */ }
  }
  const cooldown = options.suspendCooldown ?? SUSPEND_COOLDOWN
  const readerValid = (reader: MemoryReader) => validMemoryReader(reader)
    && (reader.principal.kind === 'liaison' || !!reader.workspaceId) && (options.readerValid?.(reader) ?? true)
  const timeouts = {intent: INTENT_TIMEOUT, pick: PICK_TIMEOUT, frontline: FRONTLINE_TIMEOUT, extract: EXTRACT_TIMEOUT, ...options.timeouts}
  let store: PersonalMemoryStore | undefined
  let unavailable: 'key-missing' | 'format' | 'open' | undefined
  try { store = new PersonalMemoryStore(options.root, {now}) }
  catch (error) {
    unavailable = error instanceof MemoryKeyMissingError ? 'key-missing' : error instanceof MemoryFormatError ? 'format' : 'open'
    problem('个人记忆库打不开，召回和抽取已关闭', {error: error instanceof Error ? error.name : 'unknown', reason: unavailable})
  }

  // ---------- 后台抽取 ----------
  // probing：冷却期满放行的那一次试抽，成功就记“已恢复”，失败立刻重新暂停。
  let paused = !!options.paused, suspended = false, probing = false, failures = 0, closed = false
  let running: Promise<{processed: number; failed: number}> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const claimed = new Set<string>()
  const shutdown = new AbortController()
  const turnRefsCache = new Map<string, MemoryRef[]>()
  const forgottenSpans = (source: {sourceId: string; revision: string}) => store?.sourceControls(source.sourceId, source.revision)
    .flatMap(control => control.action === 'forget' && control.span ? [control.span] : []) ?? []

  function identityHints(workspaceId: string | undefined) {
    if (!store) return []
    const reader: MemoryReader = {principal: {kind: 'liaison'}, executor: 'dsh'}
    return store.visibleFacts(reader, 200).filter(fact => fact.workspaceId === workspaceId).slice(0, 40)
      .map(fact => ({kind: fact.kind, subject: fact.subjectKey ?? fact.topic, aspect: fact.aspectKey ?? fact.kind, topic: fact.topic}))
  }

  /** 抽取一个来源版本。前台和后台共用：模型调用在事务外，提交按处理键幂等。 */
  async function extractSource(source: StoredSource, signal: AbortSignal): Promise<ExtractionCommit | undefined> {
    if (!store || source.text === undefined) return undefined
    if (store.extractionDone(source.sourceId, source.revision, EXTRACT_POLICY)) return store.commitExtraction(source.sourceId, source.revision, EXTRACT_POLICY, [])
    const model = options.model()
    if (!model) throw new Error('没有可用的个人记忆模型')
    const started = Date.now()
    const raw = await race(model.extract({text: source.text, at: source.at, known: identityHints(source.workspaceId)}, signal), signal)
    signal.throwIfAborted()
    const checked = checkExtraction(raw, {text: source.text, ...source.workspaceId ? {workspaceId: source.workspaceId} : {}}, options.resolveStaff)
    if (checked.noRecord) {
      store.markNoRecord(source.sourceId, source.revision, EXTRACT_POLICY)
      return {committed: true, refs: [], written: 0, skippedForgotten: 0, epoch: store.epoch()}
    }
    const original = await options.readOriginal?.(source)
    signal.throwIfAborted()
    // 抽取途中主人可能忘掉了这句的一段（库里的原话换成等长占位）：按库里现在的原话核对，别把它当成改稿。
    const latest = store.sourceRow(source.sourceId, source.revision)
    const stored = latest?.text ?? source.text
    if (original && (!original.current || maskSpans(original.text, forgottenSpans(source)) !== stored)) {
      store.retireSourceRevision(source.sourceId, source.revision, 'deleted')
      return {committed: false, refs: [], written: 0, skippedForgotten: 0, epoch: store.epoch()}
    }
    const commit = store.commitExtraction(source.sourceId, source.revision, EXTRACT_POLICY, checked.facts)
    problem('个人记忆抽取完成', {sourceId: source.sourceId, facts: commit.written, dropped: checked.dropped,
      skippedForgotten: commit.skippedForgotten, committed: commit.committed, ms: Date.now() - started})
    return commit
  }

  async function runQueue(): Promise<{processed: number; failed: number}> {
    let processed = 0, failed = 0
    while (store && !paused && !suspended && !closed && enabled()) {
      const batch = store.pendingSources(BATCH, claimed)
      if (!batch.length) break
      for (const source of batch) {
        if (paused || closed) break
        const key = sourceKey(source.sourceId, source.revision)
        claimed.add(key)
        const chars = source.text?.length ?? 0
        const limit = backgroundExtractTimeout(timeouts.extract, chars)
        const deadline = AbortSignal.timeout(limit)
        const started = Date.now()
        try {
          await extractSource(source, AbortSignal.any([shutdown.signal, deadline]))
          processed++
          failures = 0
          if (probing) { probing = false; problem('个人记忆抽取已恢复，继续自动轮询', {sourceId: source.sourceId}, 'warn') }
        } catch (error) {
          failed++
          failures++
          if (!closed) {
            const delay = Math.min(3600_000, 30_000 * 2 ** Math.min(source.attempts, 7))
            store.noteFailure(source.sourceId, source.revision, new Date(now().getTime() + delay).toISOString())
          }
          // 只记 ID、字数和耗时，不记原话；reason 区分超时与其他错误，便于判断是不是该再放宽时限。
          const reason = deadline.aborted && !shutdown.signal.aborted ? 'timeout' : error instanceof Error ? error.name : 'unknown'
          problem('个人记忆抽取失败，稍后重试', {sourceId: source.sourceId, attempts: source.attempts + 1, reason, chars, limitMs: limit, ms: Date.now() - started})
          // 关库时的中断不算模型失败，不进暂停（否则关机时会留一条误导的“已暂停”警告）。
          if (!closed && (failures >= SUSPEND_AFTER || probing)) {
            suspended = true
            probing = false
            problem('个人记忆抽取连续失败，已暂停自动轮询', {failures, retryInMs: cooldown}, 'warn')
          }
        } finally { claimed.delete(key) }
        if (suspended) break
      }
    }
    return {processed, failed}
  }

  function schedule() {
    if (timer) { clearTimeout(timer); timer = undefined }
    if (!store || paused || closed) return
    if (suspended) {
      // 暂停不是永久的：冷却期满放行一次试抽（probing），成功恢复轮询，失败回到暂停再等一个冷却期。
      // 排队为空时也照样定时：暂停期间新登记的来源 kick() 不会处理，不定时就只能等前台补查或重启。
      timer = setTimeout(() => {
        timer = undefined
        if (!suspended || paused || closed) return
        suspended = false
        probing = true
        problem('个人记忆抽取暂停期满，自动再试', {pending: store?.counts().pending ?? 0}, 'warn')
        kick()
      }, cooldown)
      timer.unref?.()
      return
    }
    const next = store.nextRetryAt()
    if (!next) return
    const delay = Math.max(1_000, Date.parse(next) - now().getTime())
    timer = setTimeout(() => { timer = undefined; kick() }, Math.min(delay, 3600_000))
    timer.unref?.()
  }

  function kick() {
    if (!store || paused || suspended || closed || running || !enabled()) return
    running = runQueue().finally(() => { running = undefined; schedule() })
    running.catch(() => {})
  }

  // ---------- 召回 ----------
  function prepared(context: MemoryTurnContext, outcome: PreparedMemory['outcome'], extra: Partial<PreparedMemory> = {}): PreparedMemory {
    return {turnId: context.turnId, reader: context.reader, epoch: store?.epoch() ?? 0, facts: [], refs: [], text: '', outcome, ...extra}
  }
  const view = (fact: StoredFact): MemoryFactView => {
    const result: MemoryFactView = {factId: fact.factId, revision: fact.revision, kind: fact.kind, topic: fact.topic, text: fact.text, observedAt: fact.observedAt}
    if (fact.workspaceId) result.workspaceId = fact.workspaceId
    if (fact.staffId) result.staffId = fact.staffId
    if (fact.validFrom) result.validFrom = fact.validFrom
    if (fact.expiresAt) result.expiresAt = fact.expiresAt
    return result
  }
  const stillUsable = (ref: MemoryRef, reader: MemoryReader) => {
    const access = store?.factAccess(ref.factId, ref.revision)
    return !!access && memoryUsable(access, reader, now())
  }

  async function frontline(sources: readonly StoredSource[], signal: AbortSignal) {
    let failed = 0
    await Promise.all(sources.map(async source => {
      try { await extractSource(source, signal) }
      catch { failed++ }
    }))
    if (failed < sources.length && suspended) {
      suspended = false; probing = false; failures = 0
      problem('个人记忆抽取已恢复，继续自动轮询', {via: 'frontline'}, 'warn')
      kick()
    }
    return failed
  }

  function pickSources(reader: MemoryReader, context: MemoryTurnContext, intent: Intent, probe: StoredSource[]): StoredSource[] {
    if (!store) return []
    const since = new Date(now().getTime() - RECALL_WINDOW).toISOString()
    const pool = store.eligibleSources(reader, since, context.currentSource?.sourceId, 20)
    const words = [...intent.topics, ...intent.terms].map(norm).filter(word => word.length >= 2)
    const relevant = pool.filter(source => words.some(word => norm(source.text ?? '').includes(word)))
    const chosen = new Map<string, StoredSource>()
    for (const source of [...relevant, ...probe, ...pool]) {
      if (chosen.size >= 4) break
      chosen.set(sourceKey(source.sourceId, source.revision), source)
    }
    return [...chosen.values()]
  }

  async function prepareTurn(context: MemoryTurnContext, signal?: AbortSignal): Promise<PreparedMemory> {
    const started = Date.now()
    const reader = context.reader
    if (!store || !enabled() || context.noRecall || !validMemoryReader(reader) || reader.executor !== 'dsh' || !readerValid(reader)) {
      return prepared(context, 'disabled')
    }
    if (context.workOrderId && !context.allowWorkOrder) return prepared(context, 'blocked', {blockedBy: 'work-order'})
    if (ownerOptsOut(context.ownerText)) return prepared(context, 'disabled', {optOut: true})
    const memory = store
    const since = new Date(now().getTime() - RECALL_WINDOW).toISOString()
    const exclude = context.currentSource?.sourceId
    // 第 0 步：同一读快照里看事实和可补查的来源，两者皆空就不调模型。
    const probe = memory.snapshot(() => ({facts: memory.hasVisibleFacts(reader), sources: memory.eligibleSources(reader, since, exclude, 4)}))
    if (!probe.facts && !probe.sources.length) return prepared(context, 'none')
    const model = options.model()
    if (!model) return prepared(context, 'unavailable')
    const recent = (context.recentLines ?? []).filter(line => !line.includes(MEMORY_BINDING)).slice(-6).map(line => line.slice(0, 500))
    let calls = 0
    // 第 1 步：只看问句和很短的上下文，不读入记忆库里的主题。
    let intent: Intent | undefined
    try {
      calls++
      const timeout = withTimeout(signal, timeouts.intent)
      intent = parseIntent(await race(model.intent({question: context.ownerText.slice(0, 2000), recent}, timeout), timeout))
    } catch { /* 超时或失败：本轮不用记忆 */ }
    if (!intent) return prepared(context, 'unavailable')
    if (intent.optOut) return prepared(context, 'disabled', {optOut: true})
    if (intent.need !== 'personal' && intent.need !== 'history') return prepared(context, 'not-needed')

    // 第 1b 步：前台补查近期可见的待抽来源，与后台共用处理键。
    const sources = pickSources(reader, context, intent, probe.sources)
    let frontlineFailed = 0
    if (sources.length) frontlineFailed = await frontline(sources, withTimeout(signal, timeouts.frontline))
    signal?.throwIfAborted()

    // 第 2 步：只在权限内找（新快照）。
    const own = (fact: StoredFact) => {
      if (!exclude) return true
      const supports = memory.factSourceIds(fact.factId, fact.revision)
      return !supports.length || supports.some(source => source.sourceId !== exclude)
    }
    const search = memory.snapshot(() => {
      const fromSources = memory.visibleFromSources(reader, sources)
      const words = [...intent.topics, ...intent.terms, ...intent.refers]
      const fts = memory.searchVisible(reader, [...words, context.ownerText], 12)
      const visible = memory.visibleFacts(reader, 60)
      const keys = words.map(norm).filter(word => [...word].length >= 2)
      const topical = visible.filter(fact => [fact.topic, ...fact.aliases].map(norm).some(name => name.length >= 2
        && keys.some(key => name.includes(key) || key.includes(name)))).slice(0, 12)
      const delivered = memory.recentlyDelivered(reader, since, 12)
      const strong = new Map<string, StoredFact>()
      for (const fact of [...fromSources, ...fts, ...topical]) if (own(fact)) strong.set(fact.factId, fact)
      const all = new Map(strong)
      for (const fact of delivered) if (all.size < 24 && own(fact)) all.set(fact.factId, fact)
      // 纯指代（“那本”）没有对上任何主题时，最新的可见陈述也作候选，由挑选模型判断。
      if (!strong.size && intent.refers.length) for (const fact of visible.slice(0, 12)) if (all.size < 24 && own(fact)) all.set(fact.factId, fact)
      return {strong, all: [...all.values()].slice(0, 24)}
    })
    if (!search.all.length) return prepared(context, frontlineFailed && sources.length ? 'unavailable' : 'none')

    // 第 3 步：一个对象、不超过 3 条且都直接命中时直接用；否则请模型挑。
    let picked: StoredFact[]
    const subjects = new Set(search.all.map(fact => fact.subjectKey ?? norm(fact.topic)))
    if (search.all.length <= 3 && subjects.size === 1 && search.all.every(fact => search.strong.has(fact.factId))) picked = search.all
    else {
      let answer: Record<string, unknown> | undefined
      try {
        calls++
        const timeout = withTimeout(signal, timeouts.pick)
        answer = record(await race(model.pick({question: context.ownerText.slice(0, 2000), recent,
          candidates: search.all.map(fact => ({factId: fact.factId, revision: fact.revision, topic: fact.topic, text: fact.text, observedAt: fact.observedAt}))}, timeout), timeout))
      } catch { /* 超时：本轮不用记忆 */ }
      if (!answer) return prepared(context, 'unavailable')
      const byId = new Map(search.all.map(fact => [fact.factId, fact]))
      const visibleTopics = new Map(search.all.map(fact => [norm(fact.topic), fact.topic]))
      const ambiguous = [...new Set(strings(answer.ambiguous, 6, 24).flatMap(topic => visibleTopics.get(norm(topic)) ?? []))]
      if (ambiguous.length >= 2) {
        return prepared(context, 'ask', {clarify: `主人的说法可能指：${ambiguous.join('、')}。先问主人指的是哪一个，不要猜。`})
      }
      const picks = Array.isArray(answer.picks) ? answer.picks : []
      picked = []
      for (const item of picks) {
        const pick = record(item)
        const fact = pick && typeof pick.factId === 'string' ? byId.get(pick.factId) : undefined
        if (!fact || pick!.revision !== fact.revision || picked.includes(fact)) continue
        picked.push(fact)
      }
    }
    // 第 4 步：拼装；第 5 步前先在同一时刻再核一次权限。
    const usable = picked.filter(fact => stillUsable(fact, reader))
    const epoch = memory.epoch()
    const rendered = renderMemory(usable.map(view))
    problem('个人记忆准备完成', {turnId: context.turnId, candidates: search.all.length, used: rendered.facts.length, calls, ms: Date.now() - started})
    if (!rendered.facts.length) return prepared(context, 'none', {epoch})
    const refs = rendered.facts.map(({factId, revision}) => ({factId, revision}))
    turnRefsCache.set(context.turnId, mergeMemoryRefs(turnRefsCache.get(context.turnId), refs))
    if (turnRefsCache.size > 500) turnRefsCache.delete(turnRefsCache.keys().next().value!)
    return {turnId: context.turnId, reader, epoch, facts: rendered.facts, refs, text: rendered.text, outcome: 'used'}
  }

  function assertCurrent(value: PreparedMemory) {
    if (!value.refs.length) return
    if (!store || !enabled()) throw new MemoryStaleError()
    if (!readerValid(value.reader)) throw new MemoryStaleError()
    if (store.epoch() === value.epoch) return
    // 代次变了：逐条复核这几条是否仍是当前可用的版本（无关条目的写入不让本轮作废）。
    if (!value.refs.every(ref => stillUsable(ref, value.reader))) throw new MemoryStaleError()
  }


  // ---------- 主人控制与迁移（服务层，界面和命令在子任务 ③⑤） ----------
  const proofSecret = randomBytes(32)
  const PROOF_TTL = 10 * 60_000
  const sign = (body: string) => createHmac('sha256', proofSecret).update(body).digest('base64url')
  function pageProof(action: MemoryPageAction, requestId?: string): string {
    const body = Buffer.from(JSON.stringify({b: memoryPageBinding(action, requestId), e: now().getTime() + PROOF_TTL, n: randomBytes(8).toString('hex')})).toString('base64url')
    return body + '.' + sign(body)
  }
  function proofValid(proof: unknown, action: MemoryPageAction, requestId?: string): boolean {
    if (typeof proof !== 'string' || proof.length > 512) return false
    const [body, mac] = proof.split('.')
    if (!body || !mac) return false
    const expected = Buffer.from(sign(body)), given = Buffer.from(mac)
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false
    try {
      const value = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {b?: unknown; e?: unknown}
      return value.b === memoryPageBinding(action, requestId) && typeof value.e === 'number' && value.e > now().getTime()
    } catch { return false }
  }
  /**
   * 主人授权的第二道核对：页面凭据由本服务签发并绑定本次操作；原话必须是登记过的主人来源、版本仍有效（未改稿、未删除）。
   * 迁移和模型转述都给不出这两种授权。
   */
  function authorized(authority: MemoryOwnerAuthority | undefined, action: MemoryPageAction, requestId: string): boolean {
    if (!store || !authority || typeof authority !== 'object') return false
    if (authority.kind === 'owner-page') return proofValid(authority.proof, action, requestId)
    if (authority.kind !== 'owner-words' || typeof authority.turnId !== 'string' || !authority.turnId || !authority.source) return false
    const {sourceId, revision} = authority.source
    if (typeof sourceId !== 'string' || typeof revision !== 'string') return false
    const row = store.sourceRow(sourceId, revision)
    return !!row && row.channel !== 'legacy' && !row.backfill && ['pending', 'done', 'skipped'].includes(row.state)
  }
  function readAccess(access: MemoryReadAccess | undefined): {owner: true} | {owner: false; reader: MemoryReader} | undefined {
    if (!access || typeof access !== 'object') return undefined
    if (access.kind === 'owner-page') return proofValid(access.proof, 'read') ? {owner: true} : undefined
    if (access.kind === 'turn' && typeof access.turnId === 'string' && access.turnId && readerValid(access.reader)) return {owner: false, reader: access.reader}
    return undefined
  }
  const conflict = (reason: string) => ({ok: false, status: 409, reason} as const)
  const missing = (reason = '没有这条记忆') => ({ok: false, status: 404, reason} as const)
  /** 同号同内容只重放操作状态，不同内容 409。work 在同一个写事务里执行并保存回执。 */
  function idempotent<T>(requestId: string, action: string, body: unknown, work: (memory: PersonalMemoryStore) => MemoryResult<T & {epoch: number}>,
    replay: (result: unknown, epoch: number) => T & {epoch: number}): MemoryResult<T & {epoch: number}> {
    if (!store) return conflict('个人记忆库不可用')
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 200) return conflict('缺少请求号')
    const memory = store
    const hash = digest({action, body})
    return memory.tx(() => {
      const receipt = memory.requestReceipt(requestId, hash)
      if (receipt === 'conflict') return conflict('同一请求号提交了不同内容')
      if (receipt) return {ok: true, value: replay(receipt.result, receipt.epoch), replayed: true}
      const result = work(memory)
      if (result.ok) memory.saveRequest(requestId, hash, action, result.value, result.value.epoch)
      return result
    })
  }
  const sourceRef = (row: StoredSource): MemorySourceRef => {
    const ref: MemorySourceRef = {sourceId: row.sourceId, channel: row.channel, revision: row.revision}
    for (const field of ['workspaceId', 'sessionId', 'traceId', 'messageId'] as const) if (row[field]) ref[field] = row[field]
    return ref
  }
  function listItem(fact: StoredFact): MemoryListItem {
    const memory = store!
    const access = memory.factAccess(fact.factId, fact.revision)
    const limit = access?.limit
    const excluded = limit?.exclude ?? []
    const liaison: MemoryPrincipal = {kind: 'liaison'}
    const readers: MemoryListItem['readers'] = {
      liaison: !excluded.some(p => samePrincipal(p, liaison)) && (!limit?.only || limit.only.some(p => samePrincipal(p, liaison))),
      grants: personalKind(fact.kind) ? [] : memory.activeGrants(fact.factId).map(grant => grant.principal),
      excluded,
    }
    if (fact.workspaceId && !fact.staffId) readers.workspaceMembers = fact.workspaceId
    if (limit?.only) readers.only = limit.only
    const item: MemoryListItem = {...view(fact), status: fact.status, readers, sources: memory.factSourceRows(fact.factId, fact.revision).map(sourceRef)}
    if (limit) item.limit = limit
    return item
  }
  const usableBy = (fact: StoredFact, reader: MemoryReader) => {
    const access = store?.factAccess(fact.factId, fact.revision)
    return !!access && memoryUsable(access, reader, now())
  }
  const notForStaff = (fact: StoredFact, staffId: string) => {
    const limit = store?.factLimit(fact.factId)
    const me: MemoryPrincipal = {kind: 'staff', staffId}
    return !!fact.staffId && fact.staffId !== staffId || !!limit?.exclude?.some(p => samePrincipal(p, me)) || !!limit?.only && !limit.only.some(p => samePrincipal(p, me))
  }

  function list(query: Parameters<PersonalMemoryPort['list']>[0], access: MemoryReadAccess): ReturnType<PersonalMemoryPort['list']> {
    const epoch = store?.epoch() ?? 0
    const who = readAccess(access)
    if (!store || !who) return {items: [], epoch}
    const limit = Math.min(200, Math.max(1, Math.floor(query.limit ?? 50)))
    let before = query.cursor && /^\d+$/.test(query.cursor) ? Number(query.cursor) : undefined
    const items: MemoryListItem[] = []
    let next: string | undefined
    for (let round = 0; round < 50 && items.length < limit; round++) {
      const page = store.listFacts({workspaceId: query.workspaceId, kinds: query.kinds?.filter(kind => ['self', 'preference', 'state', 'practice'].includes(kind)),
        includeInactive: query.includeInactive, ...before !== undefined ? {beforeRow: before} : {}, limit: limit * 2})
      if (!page.length) { next = undefined; break }
      for (const fact of page) {
        before = fact.row
        if (query.staffId && notForStaff(fact, query.staffId)) continue
        if (!who.owner && !usableBy(fact, who.reader)) continue
        items.push(listItem(fact))
        if (items.length >= limit) break
      }
      next = page.length < limit * 2 && items.length < limit ? undefined : String(before)
      if (!next) break
    }
    return {items, ...next && items.length >= limit ? {next} : {}, epoch}
  }

  function item(factId: string, access: MemoryReadAccess): MemoryListItem | undefined {
    const who = readAccess(access)
    if (!store || !who || typeof factId !== 'string' || !factId) return undefined
    const fact = store.latestFact(factId)
    if (!fact || fact.forgotten) return undefined
    if (!who.owner && (fact.status !== 'active' || !usableBy(fact, who.reader))) return undefined
    return listItem(fact)
  }

  async function source(factId: string, access: MemoryReadAccess, revision?: number): Promise<MemoryResult<{originals: MemoryOriginal[]}>> {
    const who = readAccess(access)
    if (!store || !who) return missing()
    const fact = revision === undefined ? store.latestFact(factId) : store.factRow(factId, revision)
    if (!fact || fact.forgotten) return missing()
    if (!who.owner && !usableBy(fact, who.reader)) return missing()
    const originals: MemoryOriginal[] = []
    for (const row of store.factSourceRows(fact.factId, fact.revision)) {
      const ref = sourceRef(row)
      if (row.state === 'superseded' || row.state === 'deleted') { originals.push({...ref, current: false}); continue }
      let text: string | undefined
      let original: OriginalRead
      try { original = await options.readOriginal?.(ref) } catch { original = undefined }
      if (original === undefined) text = row.text
      else if (original.current) text = row.text === undefined || maskSpans(original.text, forgottenSpans(row)) === row.text ? maskSpans(original.text, forgottenSpans(row)) : undefined
      const quote = text?.slice(row.quoteStart, row.quoteEnd)
      if (!text || !quote || row.quoteEnd <= row.quoteStart) { originals.push({...ref, current: false}); continue }
      // 回合读者只拿到引文本身：整句原话里可能还有别的、它无权知道的事。
      originals.push({...ref, current: true, text: who.owner ? text : quote, quote, quoteStart: row.quoteStart, quoteEnd: row.quoteEnd})
    }
    return {ok: true, value: {originals}}
  }

  function forgotten(query: {cursor?: string; limit?: number}, access: MemoryReadAccess): {items: MemoryForgottenItem[]; next?: string} {
    const who = readAccess(access)
    if (!store || !who || !who.owner && who.reader.principal.kind !== 'liaison') return {items: []}
    const limit = Math.min(200, Math.max(1, Math.floor(query.limit ?? 50)))
    const rows = store.forgottenList(query.cursor, limit + 1)
    const items = rows.slice(0, limit).map(row => ({fingerprintId: row.fingerprintId, kind: row.kind, origin: 'forget' as const, at: row.at}))
    return {items, ...rows.length > limit ? {next: items.at(-1)!.fingerprintId} : {}}
  }

  const topicOf = (text: string) => [...text.replace(/^主人/, '').trim()].slice(0, 12).join('') || '记忆'
  async function write(request: Parameters<PersonalMemoryPort['write']>[0]): ReturnType<PersonalMemoryPort['write']> {
    if (!request || typeof request.text !== 'string' || !request.text.trim() || [...request.text].length > 500) return conflict('记忆正文需要 1 到 500 字')
    const kind: MemoryKind = request.kind ?? (request.replaces ? store?.latestFact(request.replaces.factId)?.kind ?? 'self' : 'self')
    if (!PERSONAL_MEMORY_KINDS.includes(kind)) return conflict('工作做法由迁移和经验整理写入，这里只记个人私事')
    const body = {text: request.text, kind, topic: request.topic ?? null, workspaceId: request.workspaceId ?? null, replaces: request.replaces ?? null,
      authority: request.authority?.kind === 'owner-words' ? {source: request.authority.source?.sourceId, revision: request.authority.source?.revision} : 'page'}
    return idempotent(request.requestId, 'write', body, memory => {
      if (!authorized(request.authority, 'write', request.requestId)) return conflict('没有可核实的主人授权')
      if (memory.forgotten(request.text)) return conflict('主人忘记过这件事；要重新记住请用“重新记住”')
      let current: StoredFact | undefined
      if (request.replaces) {
        current = memory.latestFact(request.replaces.factId)
        if (!current || current.forgotten) return missing()
        if (current.revision !== request.replaces.expectedRevision || current.status !== 'active') return conflict('这条记忆已经更新，请重新读取')
        if (!personalKind(current.kind)) return conflict('工作做法不在这里更正')
      }
      const authority = request.authority
      const supporting = authority?.kind === 'owner-words' ? memory.sourceRow(authority.source.sourceId, authority.source.revision) : undefined
      // 主人用这句话明确要求记住或更正：这句就按命令落盘，不再让后台从同一句里另抽一份（否则会多出一条重复的事实）。
      if (supporting?.state === 'pending') memory.commitExtraction(supporting.sourceId, supporting.revision, EXTRACT_POLICY, [])
      const fact = memory.writeFact({...current ? {factId: current.factId} : {}, kind, topic: request.topic?.trim() || current?.topic || topicOf(request.text),
        text: request.text.trim(), ...request.workspaceId ? {workspaceId: request.workspaceId} : {}, observedAt: now().toISOString(),
        ...supporting ? {source: {sourceId: supporting.sourceId, revision: supporting.revision, quoteStart: 0, quoteEnd: supporting.text?.length ?? 0}} : {}})
      return {ok: true, value: {factId: fact.factId, revision: fact.revision, fact: view(fact), epoch: memory.epoch()}}
    }, (result, epoch) => {
      const saved = result as {factId: string; revision: number}
      const fact = store!.factRow(saved.factId, saved.revision)
      // 重放只给仍然有效的字段：忘记或已更新后不再返回正文。
      return {factId: saved.factId, revision: saved.revision, ...fact && !fact.forgotten && fact.status === 'active' ? {fact: view(fact)} : {}, epoch}
    })
  }

  function forget(request: Parameters<PersonalMemoryPort['forget']>[0]): ReturnType<PersonalMemoryPort['forget']> {
    const target = 'factId' in request ? {factId: request.factId, expectedRevision: request.expectedRevision}
      : {source: request.source ? {sourceId: request.source.sourceId, revision: request.source.revision} : null, span: request.span ?? null}
    return idempotent(request.requestId, 'forget', target, memory => {
      if (!authorized(request.authority, 'forget', request.requestId)) return conflict('没有可核实的主人授权')
      if ('factId' in request) {
        const fact = memory.latestFact(request.factId)
        if (!fact || fact.forgotten) return missing()
        if (fact.revision !== request.expectedRevision) return conflict('这条记忆已经更新，请重新读取')
        const fingerprintId = memory.forgetFact(fact.factId, 'forget')!
        return {ok: true, value: {fingerprintId, factId: fact.factId, epoch: memory.epoch()}}
      }
      const ref = request.source
      const row = ref && memory.sourceRow(ref.sourceId, ref.revision)
      if (!row) return missing('没有这句原话')
      const span = request.span
      if (span && (!Number.isInteger(span[0]) || !Number.isInteger(span[1]) || span[0] < 0 || span[1] <= span[0] || row.text !== undefined && span[1] > row.text.length)) {
        return conflict('引文范围不对')
      }
      const excerpt = row.text === undefined ? undefined : span ? row.text.slice(span[0], span[1]) : row.text
      let fingerprintId: string | undefined
      if (excerpt && memoryFingerprintText(excerpt)) fingerprintId = memory.addTombstone(excerpt, 'text', 'forget')
      let factId: string | undefined
      for (const fact of memory.factsFromSource(row.sourceId, row.revision, span)) {
        const id = memory.forgetFact(fact.factId, 'forget')
        fingerprintId ??= id
        factId ??= fact.factId
      }
      fingerprintId ??= memory.addTombstone(`${row.sourceId}\u0000${row.revision}\u0000${span?.join(':') ?? 'all'}`, 'text', 'forget')
      memory.addSourceControl({sourceId: row.sourceId, revision: row.revision, action: 'forget', fingerprintId, ...span ? {span} : {}})
      // 部分忘记：库里的原话把这一段换成占位，其余命题仍可核对。
      if (span && row.text !== undefined) memory.reviveSource(row.sourceId, row.revision, maskSpans(row.text, [span]))
      if (span && row.state !== 'pending') memory.commitExtraction(row.sourceId, row.revision, EXTRACT_POLICY, [])
      return {ok: true, value: {fingerprintId, ...factId ? {factId} : {}, epoch: memory.bumpEpoch()}}
    }, (result, epoch) => ({...(result as {fingerprintId: string; factId?: string}), epoch}))
  }

  function rememberAgain(request: Parameters<PersonalMemoryPort['rememberAgain']>[0]): ReturnType<PersonalMemoryPort['rememberAgain']> {
    let revive: {sourceId: string; revision: string}[] = []
    const result = idempotent(request.requestId, 'remember-again', {fingerprintId: request.fingerprintId}, memory => {
      if (!authorized(request.authority, 'remember-again', request.requestId)) return conflict('没有可核实的主人授权')
      const mark = memory.tombstone(request.fingerprintId)
      if (!mark || mark.origin !== 'forget' || mark.pairId) return missing('没有这条可以重新记住的标记')
      if (mark.liftedAt) return conflict('这件事已经重新记住了')
      const facts = memory.liftTombstone(request.fingerprintId)
      revive = [...memory.dropSourceControls(request.fingerprintId)]
      for (const factId of facts) for (const fact of memory.factRevisions(factId)) {
        for (const row of memory.factSourceRows(fact.factId, fact.revision)) revive.push({sourceId: row.sourceId, revision: row.revision})
      }
      return {ok: true, value: {fingerprintId: request.fingerprintId, epoch: memory.bumpEpoch()}}
    }, (saved, epoch) => ({...(saved as {fingerprintId: string}), epoch}))
    // 原话仍在聊天记录里时按正常链路重新抽取；原件已删的要主人重新说一遍，不能从指纹还原。
    if (result.ok && !result.replayed && revive.length) void (async () => {
      for (const ref of new Map(revive.map(row => [sourceKey(row.sourceId, row.revision), row])).values()) {
        const row = store?.sourceRow(ref.sourceId, ref.revision)
        if (!row || row.noRecord || row.state === 'superseded' || row.state === 'deleted') continue
        try {
          const original = await options.readOriginal?.(sourceRef(row))
          if (original?.current) store?.reviveSource(row.sourceId, row.revision, maskSpans(original.text, forgottenSpans(row)))
        } catch { /* 读不到原件：等主人重新说 */ }
      }
      if (!paused) kick()
    })().catch(() => {})
    return result
  }

  function changeScope(request: Parameters<PersonalMemoryPort['changeScope']>[0]): ReturnType<PersonalMemoryPort['changeScope']> {
    const body = {target: 'factId' in request ? {factId: request.factId, expectedRevision: request.expectedRevision}
      : {source: request.source?.sourceId, revision: request.source?.revision, span: request.span ?? null},
    narrow: request.narrow ?? null, widen: request.widen ?? null, assignWorkspace: request.assignWorkspace ?? null, expectedEpoch: request.expectedEpoch}
    return idempotent(request.requestId, 'scope', body, memory => {
      if (!request.narrow && !request.widen && !request.assignWorkspace) return conflict('没有要改的范围')
      if (!authorized(request.authority, 'scope', request.requestId)) return conflict('没有可核实的主人授权')
      if (memory.epoch() !== request.expectedEpoch) return conflict('权限代次已变化，请重新读取后再改')
      const validLimit = (limit: MemoryLimit | undefined) => !limit || [...limit.only ?? [], ...limit.exclude ?? []].every(p => p && (p.kind === 'liaison' || p.kind === 'staff' && typeof p.staffId === 'string' && !!p.staffId))
      if (!validLimit(request.narrow) || !validLimit(request.widen)) return conflict('范围里的角色不对')
      if (request.assignWorkspace !== undefined && (typeof request.assignWorkspace !== 'string' || !request.assignWorkspace.trim())) return conflict('工作区不对')
      const widened = (current: MemoryLimit | undefined) => {
        let next = narrowLimit(current, request.narrow)
        if (request.widen) {
          const drop = (list: readonly MemoryPrincipal[] | undefined, gone: readonly MemoryPrincipal[] | undefined) => list?.filter(p => !gone?.some(q => samePrincipal(p, q)))
          const result: MemoryLimit = {}
          const only = request.widen.only?.length ? drop(next?.only, request.widen.only) : next?.only
          const exclude = drop(next?.exclude, request.widen.exclude)
          // “只给”的人全部撤掉＝撤销这项限制（③ 的“撤销只给”），不是变成谁都不能用。
          if (only?.length) result.only = only
          if (exclude?.length) result.exclude = exclude
          next = result.only || result.exclude ? result : undefined
        }
        return next
      }
      const applyFact = (fact: StoredFact) => {
        if (request.assignWorkspace) {
          if (fact.workspaceId) return false
          if (!personalKind(fact.kind)) return false
          memory.assignFactWorkspace(fact.factId, request.assignWorkspace)
        }
        memory.setFactLimit(fact.factId, widened(memory.factLimit(fact.factId)))
        return true
      }
      if ('factId' in request) {
        const fact = memory.latestFact(request.factId)
        if (!fact || fact.forgotten) return missing()
        if (fact.revision !== request.expectedRevision) return conflict('这条记忆已经更新，请重新读取')
        if (!applyFact(fact)) return conflict('这件事已经归在一个工作区里')
      } else {
        const row = request.source && memory.sourceRow(request.source.sourceId, request.source.revision)
        if (!row) return missing('没有这句原话')
        if (request.assignWorkspace && row.workspaceId) return conflict('这句话已经归在一个工作区里')
        const span = request.span
        if (request.assignWorkspace) memory.assignSourceWorkspace(row.sourceId, row.revision, request.assignWorkspace)
        if (span) memory.addSourceControl({sourceId: row.sourceId, revision: row.revision, action: 'narrow', span, ...request.narrow ? {limit: request.narrow} : {}})
        else memory.setSourceLimit(row.sourceId, row.revision, widened(row.limit))
        for (const fact of memory.factsFromSource(row.sourceId, row.revision, span)) {
          if (request.assignWorkspace && fact.workspaceId) continue
          applyFact(fact)
        }
      }
      return {ok: true, value: {epoch: memory.bumpEpoch()}}
    }, (_saved, epoch) => ({epoch}))
  }

  // 工作做法（⑤ 用来实现 WorkspaceExperiencePort）。不套“非 DSH 不给”，只按受众、授权、到期、依赖和用途。
  function practices(query: Parameters<PersonalMemoryPort['practices']>[0]): MemoryPractice[] {
    if (!store || !query || !['dsh', 'codex', 'claude-code'].includes(query.executor)) return []
    const memory = store
    const me: MemoryPrincipal = query.staffId ? {kind: 'staff', staffId: query.staffId} : {kind: 'liaison'}
    const at = now().getTime()
    const live = (expiresAt?: string) => !expiresAt || Date.parse(expiresAt) > at
    const experienceQuery = {task: query.task ?? '', ...query.purposeTask !== undefined ? {purposeTask: query.purposeTask} : {}}
    const result: MemoryPractice[] = []
    for (const fact of memory.practiceRows()) {
      const audience = parseAudience(fact.audience)
      if (!audience || !memory.dependenciesIntact(fact.dependsOn)) continue
      const limit = memory.factLimit(fact.factId)
      if (limit?.exclude?.some(p => samePrincipal(p, me)) || limit?.only && !limit.only.some(p => samePrincipal(p, me))) continue
      const base: MemoryPractice = {...view(fact), audience, sourceLabel: (fact.sourceLabel ?? 'unsourced') as MemoryPractice['sourceLabel'],
        ...fact.purpose ? {purpose: fact.purpose} : {}, ...fact.evidence ? {evidence: fact.evidence as MemoryPractice['evidence']} : {},
        ...fact.domains ? {domains: fact.domains} : {}, ...fact.taskTypes ? {taskTypes: fact.taskTypes} : {},
        ...fact.situation ? {situation: fact.situation} : {}, ...fact.boundary ? {boundary: fact.boundary} : {}}
      const legacyId = memory.legacyLinksOfFact(fact.factId, fact.revision)
      if (legacyId) base.legacyId = legacyId
      const own = audience.kind === 'shared'
        ? !audience.workspaceId || audience.workspaceId === query.workspaceId
        : audience.staffId === query.staffId && (!audience.workspaceId || audience.workspaceId === query.workspaceId)
      if (own && matchesExperiencePurpose(fact.purpose, experienceQuery)) { result.push(base); continue }
      // 仅靠分享取得：只给分享时预览的文字，且分享固定的来源版本必须仍是当前版本。
      for (const grant of memory.activeGrants(fact.factId)) {
        if (!samePrincipal(grant.principal, me) || grant.workspaceId !== query.workspaceId || !live(grant.expiresAt)) continue
        if (!matchesExperiencePurpose(grant.purpose, experienceQuery) || !memory.dependenciesIntact(grant.dependsOn)) continue
        const pinned = grant.sourceRevision !== undefined && base.legacyId ? memory.legacyFact(base.legacyId, grant.sourceRevision) : undefined
        if (grant.sourceRevision !== undefined && (!pinned || pinned.factId !== fact.factId || pinned.revision !== fact.revision)) continue
        result.push({...base, text: grant.shareText ?? fact.text, grantId: grant.grantId, ...grant.purpose ? {purpose: grant.purpose} : {}})
        break
      }
    }
    return result
  }

  const audienceKey = (audience: MemoryPracticeAudience) => workspaceFingerprint([audience.workspaceId ?? null, audience.kind === 'staff' ? audience.staffId : null])
  const validAudience = (audience: unknown): audience is MemoryPracticeAudience => {
    const value = record(audience)
    if (!value || value.workspaceId !== undefined && (typeof value.workspaceId !== 'string' || !value.workspaceId)) return false
    return value.kind === 'shared' || value.kind === 'staff' && typeof value.staffId === 'string' && !!value.staffId
  }

  function importPractice(item: Parameters<PersonalMemoryPort['importPractice']>[0]): ReturnType<PersonalMemoryPort['importPractice']> {
    if (!store) return conflict('个人记忆库不可用')
    if (!item || typeof item.legacyId !== 'string' || !item.legacyId || typeof item.legacyVersion !== 'string' || !item.legacyVersion
      || typeof item.text !== 'string' || !item.text.trim() || !validAudience(item.audience) || !['active', 'superseded', 'stopped'].includes(item.status)) {
      return conflict('旧经验格式不对')
    }
    const memory = store
    return memory.tx(() => {
      const link = memory.legacyLink(item.legacyId, item.legacyVersion, 'practice')
      if (link?.factId) return {ok: true, value: {factId: link.factId, revision: link.revision!, epoch: memory.epoch()}, replayed: true}
      if (item.status === 'active' && memory.legacyRejected(audienceKey(item.audience), workspaceFingerprint(experienceContentKey(item.text)))) {
        return conflict('主人驳回过这条做法')
      }
      const previous = memory.legacyFact(item.legacyId)
      // 主人在记忆页忘掉过这条做法：旧存储后来的版本不能把它带回来。
      if (previous && memory.latestFact(previous.factId)?.forgotten) return conflict('主人忘记过这条做法')
      const fact = memory.insertPractice({...previous ? {factId: previous.factId} : {}, text: item.text.trim(), topic: topicOf(item.text),
        ...item.audience.workspaceId ? {workspaceId: item.audience.workspaceId} : {}, ...item.audience.kind === 'staff' ? {staffId: item.audience.staffId} : {},
        audience: JSON.stringify(item.audience), sourceLabel: item.sourceLabel, ...item.purpose ? {purpose: item.purpose} : {},
        ...item.domains ? {domains: item.domains} : {}, ...item.taskTypes ? {taskTypes: item.taskTypes} : {}, ...item.evidence ? {evidence: item.evidence} : {},
        ...item.dependsOn ? {dependsOn: item.dependsOn} : {}, ...item.expiresAt ? {expiresAt: item.expiresAt} : {},
        ...item.situation ? {situation: item.situation} : {}, ...item.boundary ? {boundary: item.boundary} : {},
        observedAt: isoDay(item.observedAt) ? new Date(item.observedAt).toISOString() : now().toISOString(), status: item.status})
      for (const ref of item.sources ?? []) {
        const row = memory.sourceRow(ref.sourceId, ref.revision)
        if (row) memory.linkFactSource(fact.factId, fact.revision, row.sourceId, row.revision)
      }
      memory.setLegacyLink({legacyId: item.legacyId, legacyVersion: item.legacyVersion, kind: 'practice', factId: fact.factId, revision: fact.revision})
      return {ok: true, value: {factId: fact.factId, revision: fact.revision, epoch: memory.epoch()}}
    })
  }

  function importTombstone(item: Parameters<PersonalMemoryPort['importTombstone']>[0]): ReturnType<PersonalMemoryPort['importTombstone']> {
    if (!store) return conflict('个人记忆库不可用')
    if (!item || typeof item.legacyId !== 'string' || !item.legacyId || typeof item.at !== 'string') return conflict('旧标记格式不对')
    const memory = store
    const version = `${item.origin}:${item.at}`
    return memory.tx(() => {
      const link = memory.legacyLink(item.legacyId, version, 'tombstone')
      if (link?.fingerprintId) return {ok: true, value: {fingerprintId: link.fingerprintId, epoch: memory.epoch()}, replayed: true}
      let fingerprintId: string
      if (item.origin === 'rejected') {
        if (typeof item.legacyAudienceKey !== 'string' || typeof item.legacyContentKey !== 'string' || !item.legacyContentKey) return conflict('旧驳回格式不对')
        fingerprintId = memory.addLegacyRejection(item.legacyAudienceKey, item.legacyContentKey, item.legacyId)
      } else {
        if (!['retracted', 'retired', 'deleted'].includes(item.origin) || typeof item.text !== 'string' || !memoryFingerprintText(item.text)) return conflict('旧标记格式不对')
        fingerprintId = memory.addTombstone(item.text, 'text', item.origin, {legacyId: item.legacyId, ...item.audience ? {audienceKey: audienceKey(item.audience)} : {}})
      }
      memory.setLegacyLink({legacyId: item.legacyId, legacyVersion: version, kind: 'tombstone', fingerprintId})
      return {ok: true, value: {fingerprintId, epoch: memory.bumpEpoch()}}
    })
  }

  function importGrant(item: Parameters<PersonalMemoryPort['importGrant']>[0]): ReturnType<PersonalMemoryPort['importGrant']> {
    if (!store) return conflict('个人记忆库不可用')
    if (!item || typeof item.legacyShareId !== 'string' || !item.legacyShareId || typeof item.legacyVersion !== 'string' || typeof item.practiceLegacyId !== 'string'
      || typeof item.sourceVersion !== 'string' || typeof item.shareText !== 'string' || !item.shareText.trim() || typeof item.workspaceId !== 'string' || !item.workspaceId
      || !validMemoryReader({principal: item.principal, executor: 'dsh', workspaceId: item.workspaceId})) return conflict('旧分享格式不对')
    const memory = store
    return memory.tx(() => {
      const link = memory.legacyLink(item.legacyShareId, item.legacyVersion, 'grant')
      if (link?.factId) return {ok: true, value: {factId: link.factId, epoch: memory.epoch()}, replayed: true}
      const practice = memory.legacyFact(item.practiceLegacyId)
      if (!practice) return missing('分享依据的旧经验还没有迁入')
      const fact = memory.factRow(practice.factId, practice.revision)
      if (!fact) return missing('分享依据的旧经验还没有迁入')
      if (personalKind(fact.kind)) return conflict('个人私事不能分享')
      memory.insertGrant({factId: fact.factId, principal: item.principal, workspaceId: item.workspaceId, ...item.purpose ? {purpose: item.purpose} : {},
        ...item.expiresAt ? {expiresAt: item.expiresAt} : {}, legacyShareId: item.legacyShareId, legacyVersion: item.legacyVersion,
        sourceRevision: item.sourceVersion, shareText: item.shareText.trim(), ...item.dependsOn ? {dependsOn: item.dependsOn} : {}})
      memory.setLegacyLink({legacyId: item.legacyShareId, legacyVersion: item.legacyVersion, kind: 'grant', factId: fact.factId})
      return {ok: true, value: {factId: fact.factId, epoch: memory.epoch()}}
    })
  }

  async function backfill(batch: Parameters<PersonalMemoryPort['backfill']>[0]): ReturnType<PersonalMemoryPort['backfill']> {
    if (!store) return conflict('个人记忆库不可用')
    if (!batch || batch.backfill !== true || typeof batch.cursorKey !== 'string' || !batch.cursorKey || !Array.isArray(batch.sources)
      || typeof batch.cutoffAt !== 'string' || !Number.isFinite(Date.parse(batch.cutoffAt))) return conflict('回填批次格式不对')
    const cutoff = Date.parse(batch.cutoffAt)
    const keyOf = batch.sources.map(row => [row?.sourceId, row?.revision])
    const result = idempotent(batch.requestId, 'backfill', {cursorKey: batch.cursorKey, cutoffAt: batch.cutoffAt, sources: keyOf}, memory => {
      let accepted = 0, skippedForgotten = 0, skippedExisting = 0
      let cursor = memory.progress(batch.cursorKey)?.position ?? ''
      for (const row of batch.sources) {
        if (!row || typeof row.sourceId !== 'string' || typeof row.revision !== 'string' || typeof row.text !== 'string') continue
        const at = Date.parse(row.at)
        if (!Number.isFinite(at) || at > cutoff) continue          // 晚于截止的原话由实时链路负责
        cursor = row.sourceId
        if (memory.sourceRow(row.sourceId, row.revision) || memory.sourceRevisions(row.sourceId).length) { skippedExisting++; continue }
        if (!row.noRecord && memory.forgotten(row.text)) { skippedForgotten++; continue }
        memory.registerSource(row, {backfill: true})
        accepted++
      }
      memory.setProgress({cursorKey: batch.cursorKey, position: cursor, cutoffAt: batch.cutoffAt})
      return {ok: true, value: {accepted, skippedForgotten, skippedExisting, cursor, epoch: memory.epoch()}}
    }, (saved, epoch) => ({...(saved as {accepted: number; skippedForgotten: number; skippedExisting: number; cursor: string}), epoch}))
    if (result.ok && !paused) queueMicrotask(kick)
    if (!result.ok) return result
    const {epoch: _epoch, ...value} = result.value
    return {ok: true, value, ...result.replayed ? {replayed: true} : {}}
  }

  const service: PersonalMemoryService = {
    get store() { return store },
    recordOwnerSource(source: MemoryOwnerSource) {
      if (!store || !enabled()) return
      if (!source || typeof source.sourceId !== 'string' || !source.sourceId || typeof source.revision !== 'string' || !source.revision
        || typeof source.text !== 'string' || !['liaison', 'group', 'legacy'].includes(source.channel)) {
        throw new Error('个人记忆来源缺少 ID、版本或原话')
      }
      store.registerSource(!source.noRecord && ownerSaysNoRecord(source.text) ? {...source, noRecord: true} : source)
      if (!paused) queueMicrotask(kick)
    },
    retractOwnerSource(sourceId: string) {
      if (!store) return
      const memory = store
      memory.tx(() => {
        for (const source of memory.sourceRevisions(sourceId)) if (source.state !== 'deleted') memory.retireSourceRevision(sourceId, source.revision, 'deleted')
        memory.bumpEpoch()
      })
    },
    retractSession(sessionId: string) {
      if (!store) return
      for (const sourceId of store.sourcesOfSession(sessionId)) service.retractOwnerSource(sourceId)
    },
    supersedeOwnerSource(sourceId: string) {
      if (!store) return
      const memory = store
      memory.tx(() => {
        let changed = false
        for (const source of memory.sourceRevisions(sourceId)) if (source.state !== 'superseded' && source.state !== 'deleted') {
          memory.retireSourceRevision(sourceId, source.revision, 'superseded')
          changed = true
        }
        if (changed) memory.bumpEpoch()
      })
    },
    historyUsable(refs, reader) {
      if (!refs.length) return true
      if (!store || !enabled() || !readerValid(reader)) return false
      return refs.every(ref => {
        const fact = store!.factRow(ref.factId, ref.revision)
        if (!fact || fact.forgotten) return false
        if (fact.status === 'active') return stillUsable(ref, reader)
        if (fact.status !== 'superseded') return false
        const latest = store!.latestFact(ref.factId)
        return !!latest && latest.status === 'active' && stillUsable(latest, reader)
      })
    },
    pageProof,
    item,
    list, source, forgotten, write, forget, rememberAgain, changeScope, practices, importPractice, importTombstone, importGrant, backfill,
    prepareTurn,
    assertCurrent,
    recordDelivery(value, target: MemoryDeliveryTarget, state) {
      if (!store || !value.refs.length) return
      store.recordDelivery(value.refs.map(ref => ({turnId: target.turnId, ref, principal: value.reader.principal, state,
        executorId: target.executorId, sessionId: target.sessionId, ...target.nativeSessionId ? {nativeSessionId: target.nativeSessionId} : {}})))
    },
    deliveries(query): MemoryDeliveryRow[] { return store?.deliveries(query) ?? [] },
    recordToolUse(turnId, refs) { if (store && refs.length) store.recordToolUse(turnId, mergeMemoryRefs(refs)) },
    toolRefs(turnId) { return store ? mergeMemoryRefs(store.toolRefs(turnId)) : [] },
    turnRefs(turnId) {
      if (!store) return []
      return mergeMemoryRefs(turnRefsCache.get(turnId), store.turnDeliveryRefs(turnId), store.toolRefs(turnId))
    },
    stampArtifact(artifactId, turnId, extra) {
      const refs = mergeMemoryRefs(service.turnRefs(turnId), extra)
      store?.stampArtifact(artifactId, turnId, refs)
      return refs
    },
    artifactRefs(artifactId) { return store?.artifactRefs(artifactId) },
    sourceRefs(sourceIds) { try { return store ? mergeMemoryRefs(store.sourceFactRefs(sourceIds)) : [] } catch { return [] } },
    refWorkspaces(refs) {
      const zones = new Set<string | null>()
      for (const ref of refs) {
        const fact = store?.factRow(ref.factId, ref.revision)
        if (fact && personalKind(fact.kind)) zones.add(fact.workspaceId ?? null)
      }
      return [...zones]
    },
    usable(refs, reader) {
      if (!refs.length) return true
      if (!store || !readerValid(reader)) return false
      return refs.every(ref => stillUsable(ref, reader))
    },
    refState(refs) { return refs.map(ref => ({factId: ref.factId, revision: ref.revision, state: store?.refState(ref) ?? 'missing'})) },
    progress(cursorKey) { return store?.progress(cursorKey) },
    setProgress(row) { store?.setProgress(row) },
    legacyLinks(legacyId) { return store?.legacyLinks(legacyId) ?? [] },
    mode(): MemoryMode { return store?.mode() ?? 'legacy' },
    setMode(request): MemoryResult<{epoch: number}> {
      if (!store) return {ok: false, status: 409, reason: '个人记忆库不可用'}
      if (!MEMORY_MODES.includes(request.mode)) return {ok: false, status: 409, reason: '未知的档位'}
      const memory = store
      return memory.tx(() => {
        const hash = digest({action: 'set-mode', mode: request.mode, expectedEpoch: request.expectedEpoch})
        const receipt = memory.requestReceipt(request.requestId, hash)
        if (receipt === 'conflict') return {ok: false, status: 409, reason: '同一请求号提交了不同内容'} as const
        if (receipt) return {ok: true, value: {epoch: receipt.epoch}, replayed: true} as const
        if (memory.epoch() !== request.expectedEpoch) return {ok: false, status: 409, reason: '权限代次已变化，请重新读取后再切换'} as const
        memory.setMode(request.mode)
        const epoch = memory.epoch()
        memory.saveRequest(request.requestId, hash, 'set-mode', {mode: request.mode}, epoch)
        return {ok: true, value: {epoch}} as const
      })
    },
    onChange(listener) { return store?.onEpoch(() => listener()) ?? (() => {}) },
    pause() { paused = true; if (timer) { clearTimeout(timer); timer = undefined } },
    resume() { paused = false; suspended = false; probing = false; failures = 0; kick() },
    async drain() {
      const earlier = running ? await running : {processed: 0, failed: 0}
      if (!store || paused || closed) return earlier
      const result = await (running = runQueue().finally(() => { running = undefined; schedule() }))
      return {processed: earlier.processed + result.processed, failed: earlier.failed + result.failed}
    },
    diagnostics() {
      const counts = store?.counts()
      return {available: !!store, suspended, paused, epoch: store?.epoch() ?? 0, facts: counts?.facts ?? 0, pending: counts?.pending ?? 0,
        ...unavailable ? {reason: unavailable} : {}}
    },
    close() {
      closed = true
      shutdown.abort()
      if (timer) clearTimeout(timer)
      store?.close()
    },
  }
  if (!paused) queueMicrotask(kick)
  return service
}
