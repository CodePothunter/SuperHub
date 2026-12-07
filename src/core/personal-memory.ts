/**
 * 个人记忆（子任务 ②）的类型、权限判定和注入文本。纯函数，不依赖 DSH。
 * 规则见 .trellis/tasks/12-02-superhub-scoped-memory/design.md（共享约定）与 12-03-memory-core-recall/design.md。
 */
import { experienceContentKey, type ExperienceEvidence } from './workspace-experience.ts'

export type MemoryPrincipal = { kind: 'liaison' } | { kind: 'staff'; staffId: string }
export type MemoryExecutor = 'dsh' | 'codex' | 'claude-code'
/** 前三种是个人私事，practice 是工作做法。 */
export type MemoryKind = 'self' | 'preference' | 'state' | 'practice'
export type MemoryStatus = 'active' | 'superseded' | 'stopped'
/** 工作做法由谁供给，见子任务 ② design 第 8 节。 */
export type MemoryMode = 'legacy' | 'both' | 'memory'
export interface MemoryRef { factId: string; revision: number }

export const PERSONAL_MEMORY_KINDS: readonly MemoryKind[] = ['self', 'preference', 'state']
export const MEMORY_KINDS: readonly MemoryKind[] = ['self', 'preference', 'state', 'practice']
export const MEMORY_MODES: readonly MemoryMode[] = ['legacy', 'both', 'memory']
export const personalKind = (kind: MemoryKind) => kind !== 'practice'

/** 合并多组 refs：按 factId+revision 去重，排序稳定。群消息、工单、通知盖章都用它。 */
export function mergeMemoryRefs(...lists: readonly (readonly MemoryRef[] | undefined)[]): MemoryRef[] {
  const seen = new Map<string, MemoryRef>()
  for (const list of lists) for (const ref of list ?? []) {
    if (!ref || typeof ref.factId !== 'string' || !ref.factId || !Number.isInteger(ref.revision)) continue
    const key = `${ref.factId}\u0000${ref.revision}`
    if (!seen.has(key)) seen.set(key, {factId: ref.factId, revision: ref.revision})
  }
  return [...seen.values()].sort((a, b) => a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : a.revision - b.revision)
}

/** 宿主按真实调用方和名册生成，模型给不出这个对象。workspaceId 是本轮所在的区，成员必须在该区名册里。 */
export interface MemoryReader { principal: MemoryPrincipal; executor: MemoryExecutor; workspaceId?: string }
export interface MemoryLimit { only?: MemoryPrincipal[]; exclude?: MemoryPrincipal[] }
/** 宿主签发并验证的内部凭据，绑定本脑、已登录主人会话、本次操作与目标。HTTP 参数和模型不能签发。 */
export type OwnerPageProof = string
/** 谁授权了这次操作：主人原话（宿主回读核对过）或主人本人在页面上的操作（来自已登录会话）。 */
export type MemoryOwnerAuthority = { kind: 'owner-words'; turnId: string; source: MemorySourceRef } | { kind: 'owner-page'; proof: OwnerPageProof }

export interface MemorySourceRef {
  /** 'liaison:<requestId>' | 'group:<sessionId>:<seq>' | 'legacy:<旧ID>' */
  sourceId: string
  channel: 'liaison' | 'group' | 'legacy'
  workspaceId?: string; sessionId?: string; traceId?: string; messageId?: string; revision: string
}
export interface MemoryOwnerSource extends MemorySourceRef { text: string; at: string; noRecord?: boolean }

export interface MemoryFactView {
  factId: string; revision: number; kind: MemoryKind; topic: string; text: string
  workspaceId?: string; staffId?: string; observedAt: string; validFrom?: string; expiresAt?: string
}
export interface MemoryReaders {
  liaison: boolean
  /** 该区名册里的成员都能用（个人私事只限 DSH 成员）。 */
  workspaceMembers?: string
  /** 只有工作做法会有：旧经验里的跨区分享或转交。 */
  grants: MemoryPrincipal[]
  only?: MemoryPrincipal[]; excluded: MemoryPrincipal[]
}
export interface MemoryListItem extends MemoryFactView { status: MemoryStatus; readers: MemoryReaders; limit?: MemoryLimit; sources: MemorySourceRef[] }
export interface MemoryListQuery {
  /** 不填：全部；字符串：该区；null：只看私聊里没归区的。 */
  workspaceId?: string | null
  staffId?: string
  kinds?: MemoryKind[]; includeInactive?: boolean; cursor?: string; limit?: number
}
export type MemoryReadAccess = { kind: 'owner-page'; proof: OwnerPageProof } | { kind: 'turn'; reader: MemoryReader; turnId: string }
export interface MemoryListPage { items: MemoryListItem[]; next?: string; epoch: number }

export interface MemoryTurnContext {
  reader: MemoryReader
  turnId: string; sessionId: string; nativeSessionId?: string; workOrderId?: string
  ownerText: string; recentLines?: readonly string[]; noRecall?: boolean
  /** 主人发言触发时必传，宿主排除本次发言及其旧稿。非主人触发才可省略。 */
  currentSource?: MemorySourceRef
  /** ④ 的 memoryInOrders 开关；默认 false＝带 workOrderId 的回合不用记忆。 */
  allowWorkOrder?: boolean
}
export interface PreparedMemory {
  turnId: string; reader: MemoryReader; epoch: number
  /** refs 就是 facts 的 factId+revision，可直接盖章。 */
  facts: readonly MemoryFactView[]; refs: readonly MemoryRef[]
  /** 已含版本标记行；没有可用记忆时为 ''。 */
  text: string
  outcome: 'used' | 'not-needed' | 'none' | 'blocked' | 'disabled' | 'unavailable' | 'ask'
  /** 只在宿主内部使用，绝不放进提示：outcome 为 'blocked'（需要记忆但没有权限）时说明原因。 */
  blockedBy?: 'work-order' | 'executor' | 'excluded' | 'other-workspace'
  /** outcome 为 'ask' 时，只用可见对象之间的区别来提问。 */
  clarify?: string
  /** 主人本轮说了“这次别用记忆”（宿主据此给已接触记忆的原生上下文换段）。 */
  optOut?: true
}
export interface MemoryDeliveryTarget { turnId: string; sessionId: string; nativeSessionId?: string; executorId: string }
export interface MemoryDeliveryRow { turnId: string; factId: string; revision: number; principal: MemoryPrincipal; state: 'selected' | 'delivered' | 'failed'; at: string }
/** 失败只有两种：404（对象不存在或超出范围）和 409（版本或代次过期、同号不同内容、违反规则）。400 和 503 由路由层处理。 */
export type MemoryResult<T> = { ok: true; value: T; replayed?: boolean } | { ok: false; status: 404 | 409; reason: string }

export interface MemoryWrite {
  requestId: string; authority: MemoryOwnerAuthority; workspaceId?: string
  text: string; kind?: MemoryKind; topic?: string
  /** 有它就是更正。 */
  replaces?: { factId: string; expectedRevision: number }
}
export type MemoryControlTarget = { factId: string; expectedRevision: number } | { source: MemorySourceRef; span?: [number, number] }
export type MemoryForget = { requestId: string; authority: MemoryOwnerAuthority } & MemoryControlTarget
export interface MemoryRememberAgain { requestId: string; fingerprintId: string; authority: MemoryOwnerAuthority }
export type MemoryScopeChange = MemoryControlTarget & {
  requestId: string; authority: MemoryOwnerAuthority; expectedEpoch: number
  /** 收窄：往 limit 里加 only / exclude 项。 */
  narrow?: MemoryLimit
  /** 放宽：从 limit 里去掉这些项（去掉 only 里的某人＝对他收窄，按收窄处理）。 */
  widen?: MemoryLimit
  /** 归区：只能给还没有区的事设区，已有区返回 409。 */
  assignWorkspace?: string
}
export interface MemoryForgottenItem { fingerprintId: string; kind: 'text' | 'topic'; origin: 'forget' | 'rejected' | 'retracted' | 'retired' | 'deleted'; at: string }
export type MemoryOriginal = MemorySourceRef & ({ current: false } | { current: true; text: string; quote: string; quoteStart: number; quoteEnd: number })

/** 以下三项只给子任务 ⑤ 的迁移命令用（authority 固定为 migration）。可以重复执行，按旧 ID 和旧版本保证幂等。 */
export type MemoryPracticeAudience =
  | { kind: 'shared'; workspaceId?: string }
  | { kind: 'staff'; staffId: string; workspaceId?: string }
export interface MemoryImportPractice {
  legacyId: string; legacyVersion: string; text: string; audience: MemoryPracticeAudience
  status: MemoryStatus; sourceLabel: 'owner' | 'owner-confirmed' | 'model-evidenced' | 'manual' | 'unsourced'
  evidence?: readonly ExperienceEvidence[]; dependsOn?: readonly { id: string; version: string }[]
  purpose?: string; expiresAt?: string; observedAt: string; sources?: MemorySourceRef[]
  domains?: readonly string[]; taskTypes?: readonly string[]
  /** 旧经验的适用情形与边界（随做法一起送给执行器）。 */
  situation?: string; boundary?: string
}
export type MemoryImportTombstone = { legacyId: string; at: string } & (
  | { origin: 'rejected'; legacyAudienceKey: string; legacyContentKey: string }
  | { origin: 'retracted' | 'retired' | 'deleted'; text: string; audience?: MemoryPracticeAudience })
export interface MemoryImportGrant {
  legacyShareId: string; legacyVersion: string; practiceLegacyId: string; sourceVersion: string; shareText: string
  principal: MemoryPrincipal; workspaceId: string; purpose?: string; expiresAt?: string
  dependsOn?: readonly { id: string; version: string }[]; at: string
}
export interface MemoryPractice extends MemoryFactView {
  audience: MemoryPracticeAudience; sourceLabel: MemoryImportPractice['sourceLabel']; purpose?: string
  evidence?: readonly ExperienceEvidence[]; domains?: readonly string[]; taskTypes?: readonly string[]
  situation?: string; boundary?: string
  /** 仅靠分享取得时返回 grantId，text 限为原 shareText。 */
  legacyId?: string; grantId?: string
}
export interface MemoryPracticeQuery { workspaceId?: string; staffId?: string; executor: MemoryExecutor; task?: string; purposeTask?: string }
export interface MemoryRefState extends MemoryRef { state: 'active' | 'superseded' | 'stopped' | 'forgotten' | 'expired' | 'missing' }
export interface MemoryProgress { cursorKey: string; position: string; cutoffAt: string; updatedAt: string }
export interface MemoryLegacyLink { legacyId: string; legacyVersion: string; kind: 'practice' | 'grant' | 'tombstone'; factId?: string; revision?: number; fingerprintId?: string }
export interface MemoryBackfill {
  /** 例如 'group:<sessionId>' 或 'liaison:<sessionId>'。 */
  requestId: string; cursorKey: string
  sources: MemoryOwnerSource[]; backfill: true
  /** 截止时间：晚于它的原话由实时链路负责，这里不接。 */
  cutoffAt: string
}

export interface PersonalMemoryPort {
  // 写入链路
  recordOwnerSource(source: MemoryOwnerSource): void
  // 每轮
  prepareTurn(context: MemoryTurnContext, signal?: AbortSignal): Promise<PreparedMemory>
  /** 已经失效时抛 MemoryStaleError。 */
  assertCurrent(prepared: PreparedMemory): void
  recordDelivery(prepared: PreparedMemory, target: MemoryDeliveryTarget, state: 'selected' | 'delivered' | 'failed'): void
  deliveries(query: { turnId?: string; factId?: string; since?: string }): MemoryDeliveryRow[]
  /** ③ 的 chief_memory 工具读到或改动的 refs。 */
  recordToolUse(turnId: string, refs: readonly MemoryRef[]): void
  /** mergeMemoryRefs(本轮 prepareTurn 的 refs, 工具用到的 refs)。 */
  turnRefs(turnId: string): MemoryRef[]
  /** ④：把 turnRefs ∪ extra 记到产物上并返回。 */
  stampArtifact(artifactId: string, turnId: string, extra?: readonly MemoryRef[]): MemoryRef[]
  /** [] 表示已确认无引用，undefined 表示尚未经核实。 */
  artifactRefs(artifactId: string): MemoryRef[] | undefined
  /** practice 不套“非 DSH 不给”，只按受众和授权。 */
  usable(refs: readonly MemoryRef[], reader: MemoryReader): boolean
  refState(refs: readonly MemoryRef[]): MemoryRefState[]
  // 工作做法（子任务 ⑤ 用来实现 WorkspaceExperiencePort）
  practices(query: MemoryPracticeQuery): MemoryPractice[]
  // 主人控制（子任务 ③）
  list(query: MemoryListQuery, access: MemoryReadAccess): MemoryListPage
  source(factId: string, access: MemoryReadAccess, revision?: number): Promise<MemoryResult<{ originals: MemoryOriginal[] }>>
  /** 只列可恢复的，不含正文。 */
  forgotten(query: { cursor?: string; limit?: number }, access: MemoryReadAccess): { items: MemoryForgottenItem[]; next?: string }
  write(request: MemoryWrite): Promise<MemoryResult<{ factId: string; revision: number; fact?: MemoryFactView; epoch: number }>>
  forget(request: MemoryForget): MemoryResult<{ fingerprintId: string; epoch: number; factId?: string }>
  rememberAgain(request: MemoryRememberAgain): MemoryResult<{ fingerprintId: string; epoch: number }>
  changeScope(request: MemoryScopeChange): MemoryResult<{ epoch: number }>
  // 迁移（子任务 ⑤）
  importPractice(item: MemoryImportPractice): MemoryResult<{ factId: string; revision: number; epoch: number }>
  importTombstone(item: MemoryImportTombstone): MemoryResult<{ fingerprintId: string; epoch: number }>
  importGrant(item: MemoryImportGrant): MemoryResult<{ factId: string; epoch: number }>
  backfill(batch: MemoryBackfill): Promise<MemoryResult<{ accepted: number; skippedForgotten: number; skippedExisting: number; cursor: string }>>
  progress(cursorKey: string): MemoryProgress | undefined
  setProgress(row: Omit<MemoryProgress, 'updatedAt'>): void
  legacyLinks(legacyId: string): MemoryLegacyLink[]
  /** 每次调用都从 meta 读，不缓存。 */
  mode(): MemoryMode
  setMode(request: { requestId: string; mode: MemoryMode; expectedEpoch: number }): MemoryResult<{ epoch: number }>
}
export class MemoryStaleError extends Error {
  constructor(message = '准备好的个人记忆已经失效，本轮改为不带记忆') { super(message); this.name = 'MemoryStaleError' }
}

export interface StoredFactAccess {
  kind: MemoryKind; status: MemoryStatus; forgotten: boolean; expiresAt?: string; dependencyBroken?: boolean
  workspaceId?: string; staffId?: string; limit?: MemoryLimit
  grants: readonly { principal: MemoryPrincipal; workspaceId: string; expiresAt?: string }[]
}

export const samePrincipal = (a: MemoryPrincipal, b: MemoryPrincipal) =>
  a.kind === b.kind && (a.kind === 'liaison' || a.staffId === (b as {staffId: string}).staffId)
/** 存储和 SQL 里用的主体编码：'liaison' 或 'staff:<id>'。 */
export const principalKey = (principal: MemoryPrincipal) => principal.kind === 'liaison' ? 'liaison' : `staff:${principal.staffId}`
export function principalFromKey(key: string): MemoryPrincipal | undefined {
  if (key === 'liaison') return {kind: 'liaison'}
  return key.startsWith('staff:') && key.length > 6 ? {kind: 'staff', staffId: key.slice(6)} : undefined
}

/** 读者身份是否完整。身份为空、执行器未知的读者一律当作没有权限。 */
export function validMemoryReader(reader: MemoryReader | undefined): reader is MemoryReader {
  if (!reader || typeof reader !== 'object' || !reader.principal) return false
  if (reader.executor !== 'dsh' && reader.executor !== 'codex' && reader.executor !== 'claude-code') return false
  if (reader.principal.kind === 'liaison') return true
  return reader.principal.kind === 'staff' && typeof reader.principal.staffId === 'string' && !!reader.principal.staffId.trim()
}

const expired = (at: string | undefined, now: Date) => {
  if (!at) return false
  const time = Date.parse(at)
  return !Number.isFinite(time) || time <= now.getTime()
}

/**
 * 一条记忆能不能进入这位读者的模型请求。存储层的 SQL 条件与这里逐条对应（personal-memory-store.ts 的 accessSql）。
 * 个人私事（self / preference / state）永远不给 Codex / Claude Code；工作做法只按受众和授权。
 */
export function memoryUsable(fact: StoredFactAccess, reader: MemoryReader, now: Date): boolean {
  if (!validMemoryReader(reader)) return false
  if (fact.forgotten || fact.status !== 'active' || expired(fact.expiresAt, now) || fact.dependencyBroken) return false
  const me = reader.principal
  if (fact.limit?.exclude?.some(principal => samePrincipal(principal, me))) return false
  if (fact.limit?.only && !fact.limit.only.some(principal => samePrincipal(principal, me))) return false
  const personal = personalKind(fact.kind)
  if (personal && reader.executor !== 'dsh') return false
  if (personal && fact.staffId) return false
  if (me.kind === 'liaison') return true
  if (!personal && fact.grants.some(grant => samePrincipal(grant.principal, me) && grant.workspaceId === reader.workspaceId
    && !expired(grant.expiresAt, now))) return true
  if (fact.staffId && fact.staffId !== me.staffId) return false
  if (!fact.workspaceId) return !personal
  return fact.workspaceId === reader.workspaceId
}

/** 忘记标记对内容的规范化：就是 experienceContentKey，旧经验的驳回可以直接对上。 */
export function memoryFingerprintText(text: string): string {
  return experienceContentKey(text)
}

/** 注入文本的第一行：本轮实际放进请求的记忆版本。换段和回放靠它识别旧上下文里的记忆。 */
export const MEMORY_BINDING = '〔SuperHub 记忆版本〕'
const MEMORY_HEADING = '以下是主人此前亲口说过、你在本轮有权使用的个人背景。只在与本轮问题直接相关时使用；不要主动复述无关内容，也不要告诉别人。'
export const MEMORY_TOKEN_BUDGET = 800
export const MEMORY_FACT_LIMIT = 3

/** 设计按“字符数 ÷ 1.5”估算 token。 */
export const memoryTokens = (text: string) => Math.ceil([...text].length / 1.5)

const day = (at: string | undefined) => at && /^\d{4}-\d{2}-\d{2}/.test(at) ? at.slice(0, 10) : undefined

function factLine(fact: MemoryFactView): string {
  const when = day(fact.validFrom) ?? day(fact.observedAt)
  return `- ${fact.text}${when ? `（主人 ${when} 说）` : ''}`
}

/** 在预算内拼装注入文本，返回实际放入的条目。没有条目时返回空串。 */
export function renderMemory(facts: readonly MemoryFactView[], budget = MEMORY_TOKEN_BUDGET): { text: string; facts: MemoryFactView[] } {
  const chosen: MemoryFactView[] = []
  let used = memoryTokens(MEMORY_HEADING) + 24
  for (const fact of facts) {
    if (chosen.length >= MEMORY_FACT_LIMIT) break
    const cost = memoryTokens(factLine(fact)) + 8
    if (used + cost > budget) continue
    used += cost
    chosen.push(fact)
  }
  if (!chosen.length) return {text: '', facts: []}
  const binding = MEMORY_BINDING + JSON.stringify(chosen.map(fact => [fact.factId, fact.revision]))
  return {text: [binding, MEMORY_HEADING, ...chosen.map(factLine)].join('\n'), facts: chosen}
}

/** 从任意文本里读出记忆版本标记行。格式坏掉的行返回 undefined，调用方按“含未知记忆”处理。 */
export function memoryRefsInText(text: string): MemoryRef[] | undefined {
  const refs: MemoryRef[] = []
  for (const line of text.split('\n')) {
    const at = line.indexOf(MEMORY_BINDING)
    if (at < 0) continue
    try {
      const parsed = JSON.parse(line.slice(at + MEMORY_BINDING.length)) as unknown
      if (!Array.isArray(parsed)) return undefined
      for (const item of parsed) {
        if (!Array.isArray(item) || typeof item[0] !== 'string' || !Number.isInteger(item[1])) return undefined
        refs.push({factId: item[0], revision: item[1] as number})
      }
    } catch { return undefined }
  }
  return mergeMemoryRefs(refs)
}

/** 只有版本标记、没有正文的一行（换段交接带上它，后续撤权时新的一段也会换掉）。没有 refs 时为空串。 */
export function memoryBindingLine(refs: readonly MemoryRef[]): string {
  return refs.length ? MEMORY_BINDING + JSON.stringify(mergeMemoryRefs(refs).map(ref => [ref.factId, ref.revision])) : ''
}

/** 从文本里去掉整个记忆块（换段交接、回放用）。记忆块从标记行开始，到下一个空行为止。 */
export function stripMemoryBlocks(text: string): string {
  const lines = text.split('\n'), kept: string[] = []
  let inside = false
  for (const line of lines) {
    if (line.includes(MEMORY_BINDING)) { inside = true; continue }
    if (inside && !line.trim()) { inside = false; continue }
    if (!inside) kept.push(line)
  }
  return kept.join('\n')
}

const segmenter = new Intl.Segmenter('zh', {granularity: 'word'})
const HAN = /\p{Script=Han}/u

/**
 * 写入 FTS5 的检索词：中文按连续汉字取全部二元组，另加分词器给出的两字以上词；其他文字取分词结果。
 * 查询用同一个函数，所以“青岚谱”与“青岚”“岚谱”都能对上。
 */
export function memorySearchTerms(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  const result = new Set<string>()
  let run = ''
  const flush = () => {
    const chars = [...run]
    for (let index = 0; index + 1 < chars.length; index++) result.add(chars[index]! + chars[index + 1]!)
    run = ''
  }
  for (const char of normalized) {
    if (HAN.test(char)) run += char
    else flush()
  }
  flush()
  for (const {segment, isWordLike} of segmenter.segment(normalized)) {
    if (!isWordLike) continue
    const length = [...segment].length
    if (HAN.test(segment) ? length >= 3 : length >= 2) result.add(segment)
  }
  return [...result]
}

/** 记忆库所在的目录名（ops/superhub-memory）。工具把关按它拒绝读取。 */
export const MEMORY_DIRECTORY = 'superhub-memory'

/**
 * 不靠沙箱的防护：一次工具调用是否在碰记忆库目录。bash / pwsh 看命令文本，文件类工具看任何路径参数。
 * 把参数整体序列化后找目录名，反斜杠按斜杠算，大小写不敏感。这不是隔离，只是“不主动给”。
 */
export function touchesMemoryStore(args: unknown): boolean {
  let text: string
  try { text = typeof args === 'string' ? args : JSON.stringify(args) ?? '' } catch { return false }
  return text.replaceAll('\\\\', '/').replaceAll('\\', '/').toLowerCase().includes(MEMORY_DIRECTORY)
}
/**
 * 主人这句话里的两个临时开关，宿主按字面先判定（模型判断只作补充，漏判时不能让开关失效）。
 * “这次别用记忆”：本轮不召回。“这句别记”：这句原话不抽取、不留正文。
 */
const OPT_OUT = /(别|不要|不用|甭|先别)(再)?(用|翻|调|查|提)(一下)?(我的|以前的|之前的|过去的)?(个人)?(记忆|旧事|以前的事|之前的事|过去的事)/
const NO_RECORD = /(这句|这件事|这条|这个|这些|下面|以下|接下来)(话)?(先)?(别|不要|不用|甭)(记|存)|(别|不要|不用|甭)(把这)?(记下来|记住|存下来|写进记忆)/
export const ownerOptsOut = (text: string) => OPT_OUT.test(text)
export const ownerSaysNoRecord = (text: string) => NO_RECORD.test(text)

/**
 * 群成员（DSH 幕僚）不碰宿主内部记录：第二大脑的 ops/（各区群账本、收件事件、记忆库）、DSH 会话日志与配置、插件私有目录。
 * `roots` 是这些目录的绝对路径；另认 `../ops/` 这类往上找的相对写法。和记忆库规则一样只是“不主动给”，不是隔离：
 * `wholeRoots`（大脑根目录）不带子路径出现时也拒绝，挡住“cd 到大脑再递归搜索”；换别的写法仍可能绕过，防不住刻意绕过。
 */
export function touchesHostRecords(args: unknown, roots: readonly string[], wholeRoots: readonly string[] = []): boolean {
  let text: string
  try { text = typeof args === 'string' ? args : JSON.stringify(args) ?? '' } catch { return false }
  text = text.replaceAll('\\\\', '/').replaceAll('\\', '/').toLowerCase()
  // 整个大脑根目录（不带子路径）不能拿来 cd 或递归翻找；要读具体文件就写出具体路径。
  for (const root of wholeRoots) {
    const path = root.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
    if (path.length <= 1) continue
    for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
      const rest = text.slice(at + path.length)
      if (/^\/?(?=$|[\s'"`;&|)])/.test(rest)) return true
    }
  }
  // 从工作目录往上找 ops/ 的相对写法；项目自己的 ops/ 目录（没有 ../）不算。
  if (/(^|[^\w.-])(\.\.\/)+ops\//.test(text)) return true
  return roots.some(root => {
    const path = root.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
    return path.length > 1 && text.includes(path)
  })
}
export const HOST_RECORDS_REFUSAL = '宿主内部记录（第二大脑的 ops/、DSH 会话日志与配置）不对群成员开放，命令没有执行。需要以前的对话内容时，在群里问主人或接口人。'

export const MEMORY_STORE_REFUSAL = '个人记忆库（ops/superhub-memory）不对任何角色开放读取，命令没有执行。需要主人以前说过的事时，直接问主人。'

/** 主人页面操作凭据绑定的动作：读取用 'read'，写操作绑定到本次 requestId。 */
export type MemoryPageAction = 'read' | 'write' | 'forget' | 'remember-again' | 'scope'
export const memoryPageBinding = (action: MemoryPageAction, requestId?: string) => action === 'read' ? 'read' : `${action}:${requestId ?? ''}`

/** 主人原话的来源 ID：私聊按请求号，群聊按会话与序号。 */
export const liaisonSourceId = (requestId: string) => `liaison:${requestId}`
export const groupSourceId = (sessionId: string, seq: number) => `group:${sessionId}:${seq}`
/** 群行产物 ID（④ 沿用）：`group-line:<sessionId>:<traceId>:<seq>`。 */
export const groupLineArtifact = (sessionId: string, traceId: string, seq: number) => `group-line:${sessionId}:${traceId}:${seq}`

/**
 * 上下文里已经带上个人记忆（本轮注入，或这段对话更早注入、仍留在历史里）的角色不能把内容转交出去
 * （建单、派单、开新会话、发会话、讨论、转交执行）：记忆只给被授权的读者，转交出去的文字会落到工单和别的会话里。
 * 返回 true 表示这类调用要经宿主核对上下文是否带记忆。④ 上线前的安全做法。
 */
export function memoryHandoff(tool: string, args: Record<string, unknown> | undefined): boolean {
  const action = typeof args?.action === 'string' ? args.action : ''
  if (tool === 'chief_inbox' || tool === 'chief_delegate') return true
  if (tool === 'chief_workspace') return ['assign', 'follow_order', 'start_session', 'send_session'].includes(action)
  if (tool === 'chief_room') return action === 'discuss' || action === 'create'
  if (tool === 'chief_room_note') return action === 'request_execution'
  if (tool === 'chief_ticket') return action === 'reply'
  return false
}
export const MEMORY_HANDOFF_REFUSAL = '这一轮或这段对话已经用到主人的个人记忆，不能在这里建单、派单、开会话或转交执行，调用没有执行。'
  + '请先回复主人：本轮结束后会换一段不带记忆的新对话，请主人重新说一次要交办的事；转交时用主人的原话，不要带上记忆里的内容。'

// ───── 子任务 ④：派生产物（工单、派单、报告、通知、附件、资料）带记忆标记、按最终接收者现查 ─────

/**
 * 一份产物的标记能不能进这位接收者的请求。经宿主确认的空标记直接通过；有标记就按读者现查 `usable`，不缓存结论。
 * `refs` 为 undefined 表示“尚未经核实”（写入中缺章）：调用方决定按旧数据放行还是隐去，这里按无权处理。
 */
export function memoryVisibleTo(port: Pick<PersonalMemoryPort, 'usable'> | undefined, refs: readonly MemoryRef[] | undefined, reader: MemoryReader): boolean {
  if (refs === undefined) return false
  if (!refs.length) return true
  if (!port) return false
  try { return port.usable(refs, reader) } catch { return false }
}

/** 产物 ID（与 `groupLineArtifact` 同一种写法）：`<类别>:<该产物现有的稳定 ID>`。 */
export const orderArtifact = (orderId: string, generation?: number) => generation === undefined ? `order:${orderId}` : `order:${orderId}:${generation}`
export const noticeArtifact = (noticeId: string) => `notice:${noticeId}`
export const libraryArtifact = (itemId: string, version: string | number) => `library:${itemId}:${version}`
export const attachmentArtifact = (attachmentId: string) => `attachment:${attachmentId}`

/**
 * ④ 接手的转交出口：`memoryInOrders` 开着时，这些调用不再一律拒绝，而是把本轮的记忆版本盖到产物上、
 * 发出前按最终接收者现查，没权限就不带私事重拟或停下。其余转交工具（讨论、旧工单、委派、会话直发）仍按 ② 拒绝。
 */
export function memoryHandoffCovered(tool: string, args: Record<string, unknown> | undefined): boolean {
  return tool === 'chief_workspace' && (args?.action === 'assign' || args?.action === 'follow_order')
}

/**
 * 写进第二大脑文件的工具（花名册、承诺、会议、横向线、幕僚资料与经验）：这些文件没有标记可言，任何 DSH 成员都能读到。
 * 本轮或本段用过记忆时，只允许照录主人本轮原话里的内容（主人亲口给的、目标可读），否则请主人确认。
 * 返回要核对的文字字段；不是这类写入时返回 undefined。
 */
export function memoryRecordWrite(tool: string, args: Record<string, unknown> | undefined): string[] | undefined {
  const text = (...keys: string[]) => keys.flatMap(key => {
    const value = args?.[key]
    return typeof value === 'string' && value.trim() ? [value.trim()] : Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item.trim()) : []
  })
  if (tool === 'chief_record') {
    if (args?.kind === 'commitment_close') return []
    return text('text', 'stance', 'role', 'team', 'organization', 'reports_to', 'title', 'line', 'blocker', 'groups', 'add_groups', 'remove_groups', 'aliases', 'with', 'new_name')
  }
  // chief_workspace 的 remember_staff / remember_experience 本来就只收主人本轮原话的连续摘录（quote），不在这里另查。
  if (tool === 'chief_staff' && (args?.action === 'create' || args?.action === 'update')) return text('brief')
  return undefined
}
export const MEMORY_RECORD_REFUSAL = '这一轮或这段对话已经用到主人的个人记忆，而第二大脑里的花名册、承诺和幕僚资料对所有成员可读，调用没有执行。'
  + '只记主人本轮原话里亲口说的内容时，请把要写的文字照录主人原话再调用一次；要写入别的内容，请先向主人确认、等主人亲口说出要记的原文。'

/** 主人看得到的拦截说明：只写区名和接收者，不写私事正文。 */
export function memoryDerivedNote(input: { artifact: string; zones: readonly string[]; receiver: string; outcome: 'redraft' | 'stop' | 'hidden' }): string {
  const where = input.zones.length ? input.zones.map(zone => `「${zone}」`).join('、') + '的私事' : '你说过的私事'
  if (input.outcome === 'redraft') return `（SuperHub 说明）这份${input.artifact}涉及${where}，${input.receiver}不能用，已不带私事重新起草，只按你的原话交办。`
  if (input.outcome === 'stop') return `（SuperHub 说明）这份${input.artifact}涉及${where}，${input.receiver}不能用；去掉私事后没有可以独立执行的要求，已停下。需要的话请你重新交代一下要做什么。`
  return `（SuperHub 说明）${input.artifact}涉及${where}，${input.receiver}不能用，已对它隐去。`
}

/** 不带私事重拟的派单正文：只用主人亲口给出的原话（主人本轮原话本身是授权来源，目标可读）。 */
export function memoryRedraftText(ownerWords: string): string {
  return `请按主人的原话处理这项交办（SuperHub 已去掉转述里你不能用的个人背景）：\n「${ownerWords.trim()}」`
}
