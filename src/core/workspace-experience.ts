export interface ExperienceRef {
  id: string
  version: number
}

export interface ExperienceEvidence {
  kind: 'owner' | 'group' | 'delivery' | 'artifact' | 'tool' | 'test' | 'model-review' | 'owner-acceptance' | 'order'
  id: string
  workspaceId?: string
  sessionId?: string
  traceId?: string
  orderId?: string
  messageId?: string
  turnId?: string
  fileId?: string
  staffId?: string
  resultId?: string
  version?: string
  quote?: string
  /** Read projection of the historical reference in its original workspace. */
  orderDeletedAt?: string
  sessionDeletedAt?: string
}

export interface ExperienceSupport {
  orderId: string
  origin: string
  evidence: ExperienceEvidence[]
}

export interface ExperienceMaintenance {
  action: 'learn' | 'accept' | 'revise' | 'retire' | 'expire' | 'pause' | 'restore'
  actor: 'manual' | 'owner' | 'system'
  at: string
  reason?: string
}

export interface ExperienceMemory extends ExperienceRef {
  audience: 'shared' | 'staff'
  staffId?: string
  workspaceId?: string
  text: string
  status: 'proposed' | 'active' | 'retired'
  at: string
  recordedAt?: string
  adoptedAt?: string
  source?: 'owner' | 'suggestion' | 'observation'
  orderId?: string
  orderDeletedAt?: string
  lastUsed?: { workspaceId: string; orderId: string; at: string; orderDeletedAt?: string }
  lastDeliveredAt?: string
  situation?: string
  boundary?: string
  domains?: string[]
  taskTypes?: string[]
  evidence?: ExperienceEvidence[]
  discoveredBy?: string
  reason?: string
  feedback?: ExperienceFeedback[]
  impact?: ExperienceImpact
  observation?: import('./workspace-experience-observation.ts').Observation
  previousVersions?: number[]
  expiresAt?: string
  maintenance?: ExperienceMaintenance
  conflict?: ExperienceEvidence[]
  premise?: ExperienceEvidence
  /** Legacy source records, kept readable. They no longer take part in adoption; projections only show their evidence. */
  supports?: ExperienceSupport[]
  /** What the organizing model says a candidate still lacks. */
  pendingReason?: string
  /** The organizing model suggests the owner look at this entry again. Metadata only: the version stays. */
  reviewNote?: ExperienceReviewNote
  reviewSuggested?: boolean
  /** A model inferred a recurring obligation. It cannot be selected until confirmed by its owner. */
  pendingInference?: true
  replacementPending?: boolean
}

export interface ExperienceReviewNote {
  at: string
  reason: string
}

export interface ExperienceQuery {
  workspaceId?: string
  staffId?: string
  task: string
  /** When task also includes generated hand-offs, the host supplies its verified owner wording here. */
  purposeTask?: string
  /** The same owner's original assignment, for recurring type checks only. Never authorizes a share. */
  recurringTask?:string
  domains?: readonly string[]
  taskTypes?: readonly string[]
  /** Only the host can attest that these exact versions were explicitly delegated to this recipient for this task. */
  delegated?: readonly (ExperienceRef & { purpose?: string; expiresAt?: string })[]
}

export interface ExperienceEntry extends ExperienceRef {
  /** Verified owner instruction, qualified by task type before selection. */
  checkTask?: string
  unverified?: true
  text: string
  workspaceId?: string
  staffId?: string
  situation?: string
  boundary?: string
  purpose?: string
  shareId?: string
  evidence?: ExperienceEvidence[]
  domains?: readonly string[]
  taskTypes?: readonly string[]
}

export interface ExperienceSelection {
  query: ExperienceQuery
  entries: ExperienceEntry[]
  authorized: ExperienceRef[]
  scope: string
  authority: string
  behavior?: string
}

export interface ExperienceDeliveryTarget {
  traceId?:string
  turnId: string
  executorId: string
  sessionId: string
  nativeSessionId?: string
  orderId?: string
}

export interface ExperienceDelivery extends ExperienceDeliveryTarget {
  workspaceId?: string
  entries: (ExperienceRef & { shareId?: string; check?: true })[]
  at: string
}

export interface ExperienceFeedback {
  id: string
  memory: ExperienceRef
  kind: 'owner-correction' | 'supported' | 'not-applicable' | 'contradicted' | 'owner-acceptance' | 'model-review'
  evidence: ExperienceEvidence
  sessionId?: string
  turnId?: string
}

export interface WorkspaceExperiencePort {
  selectExperience(query: ExperienceQuery): ExperienceSelection
  /** Resolve provider aliases only after the caller checked access to these exact references. */
  citesExperience?(refs:readonly ExperienceRef[], memory:ExperienceRef): boolean
  recordExperienceSelection?(selection: ExperienceSelection, sessionId:string, orderId:string, traceId?:string): void
  assertExperienceCurrent(selection: ExperienceSelection): void
  recordExperienceDelivery(selection: ExperienceSelection, target: ExperienceDeliveryTarget, entries?: readonly ExperienceEntry[]): void
  /**
   * The member's own staff versions currently valid in this workspace (local and global), excluding shares from other
   * workspaces, purpose-bound delegations and retired or superseded versions. The liaison may read results built on them.
   */
  staffOwnExperience?(workspaceId: string, staffId: string): ExperienceRef[]
}

export const EXPERIENCE_EVIDENCE_LIMIT = 8

/**
 * Entries the owner wrote or confirmed. The organizing model may only suggest that the owner review them.
 * Before maintenance was recorded, an active suggestion could only have been adopted by hand.
 */
export function ownerConfirmedExperience(memory: Pick<ExperienceMemory, 'source' | 'status' | 'maintenance'>): boolean {
  if (memory.source === 'owner') return true
  const actor = memory.maintenance?.actor
  if (actor === 'owner' || actor === 'manual') return true
  return !memory.maintenance && memory.status === 'active' && memory.source === 'suggestion'
}

/** Content identity of an entry's wording: width, case, spacing and punctuation do not make it different. */
export function experienceContentKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

const words = new Intl.Segmenter('zh', { granularity: 'word' })
const generic = new Set(['任务','工作','相关','项目','进行','检查','使用','内容','当前','以后','需要',
  '结果','方法','完成','要求','提供','应该','流程','处理','执行','建议','情况','可以','一类','用于','仅供','本区','本轮',
  'task','project','work','current','use','using','check','result','complete','run','need','require','this','that','from','with','for','the','and'])

function terms(text: string): Set<string> {
  const result = new Set<string>()
  let previousHan = ''
  for (const {segment,isWordLike} of words.segment(text.normalize('NFKC').toLowerCase())) {
    if (isWordLike && /^\p{Script=Han}$/u.test(segment)) {
      const pair = previousHan + segment
      if (previousHan && !generic.has(pair)) result.add(pair)
      previousHan = segment
    } else {
      previousHan = ''
      if (isWordLike && segment.length > 1 && !generic.has(segment)) result.add(segment)
    }
  }
  return result
}

const overlap = (left: Set<string>, right: Set<string>) => [...left].filter(term => right.has(term)).length
const tagMatch = (values: readonly string[] | undefined, query: readonly string[] | undefined) => values?.some(value =>
  query?.some(tag => tag.normalize('NFKC').toLowerCase() === value.normalize('NFKC').toLowerCase())) ?? false

/** An authorization marked with a specific purpose applies only to a matching task. */
export function matchesExperiencePurpose(purpose: string | undefined, query: ExperienceQuery): boolean {
  if (!purpose) return true
  const task = query.purposeTask ?? query.task
  const purposeTerms = terms(purpose)
  return task.normalize('NFKC').toLowerCase().includes(purpose.normalize('NFKC').toLowerCase())
    || purposeTerms.size > 0 && overlap(purposeTerms,terms(task)) === purposeTerms.size
}

const experienceLine = (entry: ExperienceEntry) => JSON.stringify({
  id: entry.id,
  version: entry.version,
  workspaceId: entry.workspaceId ?? null,
  audience: entry.staffId ? 'staff' : 'shared',
  text: entry.text,
  ...(entry.checkTask && {check:'交付前核对，主人本次有不同要求时以本次为准'}),
  ...(entry.unverified && {status:'仅供参考，尚无原件核实成效'}),
  situation: entry.situation,
  boundary: entry.boundary,
  purpose: entry.purpose,
  evidence: entry.evidence?.map(({ quote: _quote, ...pointer }) => pointer),
})
const contextHeading = '本轮可参考的经验。遵循主人最新指示和当前任务约定，按条目的适用条件与用途使用。'

/** Conservative character-based budget for mixed Chinese and English text. */
function estimatedTokens(text: string): number {
  let count = 0
  for (const char of text) count += char.codePointAt(0)! < 128 ? 0.4 : 2
  return Math.ceil(count)
}

/** Call only with records the host has already authorized. */
export function relevantExperience(entries: readonly ExperienceEntry[], query: ExperienceQuery): ExperienceEntry[] {
  const taskText = [query.task, ...query.domains ?? [], ...query.taskTypes ?? []].join(' ')
  const task = terms(taskText)
  const normalizedText = taskText.normalize('NFKC').toLowerCase()
  // A tag is mentioned when the task names it, or names at least two thirds of its terms ("六爻……排盘" for "六爻排盘").
  const mentionsTag = (tags: readonly string[] | undefined) => tags?.some(tag => {
    const normalizedTag = tag.normalize('NFKC').toLowerCase()
    if (normalizedText.includes(normalizedTag)) return true
    const tagTerms = terms(normalizedTag)
    return tagTerms.size > 0 && overlap(tagTerms, task) >= Math.ceil(tagTerms.size * 2 / 3)
  }) ?? false
  const scored = entries.map(entry => {
    const taskTypeMatch = tagMatch(entry.taskTypes, query.taskTypes) || mentionsTag(entry.taskTypes)
    const domainMatch = tagMatch(entry.domains, query.domains) || mentionsTag(entry.domains)
    const contentMatch = overlap(task, terms([entry.text, entry.situation ?? '', entry.purpose ?? ''].join(' ')))
    // Declared domains and task types bound where an entry applies. Tags on the query are authoritative; otherwise a
    // single shared word is not enough and the content must overlap on at least two terms. Untagged entries rely on
    // content overlap alone.
    const declaresScope = !!(entry.taskTypes?.length || entry.domains?.length)
    const queryTagged = !!(query.taskTypes?.length || query.domains?.length)
    const outsideDeclaredScope = declaresScope && !taskTypeMatch && !domainMatch && (queryTagged || contentMatch < 2)
    // A generated hand-off cannot make a recurring instruction applicable to a new type of task.
    if (!checkApplies(entry, query)) return {entry,score:0}
    const score = outsideDeclaredScope ? 0 : (entry.checkTask ? 50 : 0) + contentMatch + (taskTypeMatch ? 8 : 0) + (domainMatch ? 3 : 0)
    return {entry, score}
  }).filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || Number(!!b.entry.workspaceId) - Number(!!a.entry.workspaceId)
      || a.entry.id.localeCompare(b.entry.id))
  const selected: ExperienceEntry[] = []
  const unique = new Set<string>()
  let remaining = 1200 - estimatedTokens(contextHeading)
  for (const {entry} of scored) {
    if (selected.length === 5) break
    const content = JSON.stringify([entry.text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' '), entry.situation, entry.boundary, entry.purpose])
    const cost = estimatedTokens(experienceLine(entry)) + 1
    if (unique.has(content) || cost > remaining) continue
    unique.add(content)
    remaining -= cost
    selected.push(entry)
  }
  return selected
}

export function renderExperience(selection: ExperienceSelection, entries: readonly ExperienceEntry[] = selection.entries): string {
  const experience = entries.length ? [contextHeading, ...entries.map(experienceLine)].join('\n') : ''
  return [selection.behavior,experience].filter(Boolean).join('\n\n')
}

/** Extract a task type only from the owner's own, explicitly recurring instruction in this workspace. */
export function ownerCheckTask(text: string): string | undefined {
  if (/例如|比如|假设|能否|是否|不要记|不必记|[?？]/u.test(text)) return
  const troubleshooting = /^(?:请记住[，,：:]?\s*)?(?:(?:以后|今后|往后)?(?:本项目的?)?)?(?:同类|每次)(缺陷|排障|故障)(?:都要|都)?先查根因/.exec(text.trim())
  if (troubleshooting) return troubleshooting[1]
  return /^(?:请记住[，,：:]?\s*)?(?:以后|今后|往后)(?:这个工作区|本工作区|本区|这里|本项目|这个项目)?(?:的)?(?:每篇|每份|每次写|同类)?([^，,。；;\n]{2,30}?)(?:都要|都需|都|必须|务必|(?=先查根因))(?=.{2})/u.exec(text.trim())?.[1]?.trim()
}

export function matchesCheckType(type:string, words:string) {
  return words.includes(type) || /^(?:缺陷|排障|故障)$/.test(type) && /缺陷|排障|排查故障|故障排查|修复故障/.test(words)
}

export function checkApplies(entry: ExperienceEntry, query: ExperienceQuery): boolean {
  if (!entry.checkTask && !entry.taskTypes?.length) return true
  const current = query.purposeTask ?? query.task
  if (/(?:本次|这次|这篇|这一篇|今天|本轮|这回).{0,16}(?:只(?:给|要|写|需|说)(?:个|最终)?结论|不必|不用|不需要|无需|不附|不要|免去|跳过)/u.test(current)) return false
  if (/周报|weekly report/i.test(current) && !(entry.checkTask?.includes('周报') || entry.taskTypes?.some(type=>type.includes('周报')))
    && /缺陷|排障|故障|复现|根因/.test([entry.checkTask,entry.text,...entry.taskTypes ?? []].join(' '))) return false
  if (!entry.checkTask) return true
  const original = !entry.shareId && !entry.purpose && /补上|漏|补齐|重交|修订|重新提交|改一下|再次交付/.test(current) ? query.recurringTask : undefined
  const scope = original ? [original,current].join('\n') : current
  if (entry.taskTypes?.length && !entry.taskTypes.some(type=>scope.includes(type)) && !tagMatch(entry.taskTypes,query.taskTypes)) return false
  return matchesCheckType(entry.checkTask,scope) && !(/(?:写|整理|汇总|生成|做)(?:一份|本周)?周报/.test(current) && !entry.checkTask.includes('周报'))
}

/** A projection only. Counters never store quotes, recipients, or the words of a private correction. */
export interface ExperienceImpact {
  tasks: number
  adopted: number
  correctedAgain: number
  misapplied: number
  changed: number
  firstPass: number
  unknown: number
}

export function experienceImpact(workspaceId: string, memory: ExperienceRef, deliveries: readonly ExperienceDelivery[],
  feedback: readonly ExperienceFeedback[], verify: (proof: ExperienceEvidence) => 'first-pass' | 'adopted' | undefined): ExperienceImpact {
  const tasks = new Set<string>(), turns = new Map<string, string>()
  const key = (session: string, turn: string, version: number) => JSON.stringify([session,turn,version])
  for (const row of deliveries) {
    if (row.workspaceId !== workspaceId || !row.orderId) continue
    for (const ref of row.entries) if (ref.id === memory.id && ref.version === memory.version && ref.check && !ref.shareId) {
      tasks.add(row.orderId)
      turns.set(key(row.sessionId,row.turnId,ref.version),row.orderId)
    }
  }
  const adopted = new Set<string>(), corrected = new Set<string>(), misplaced = new Set<string>()
  const changed = new Set<string>(), passed = new Set<string>()
  for (const item of feedback) {
    if (!item.sessionId || !item.turnId || item.memory.id !== memory.id || item.memory.version !== memory.version) continue
    const order = turns.get(key(item.sessionId,item.turnId,item.memory.version))
    const proof = item.evidence
    if (!order || proof.workspaceId !== workspaceId || proof.orderId !== order || proof.sessionId !== item.sessionId) continue
    if (item.kind === 'owner-correction' && proof.kind === 'owner' && proof.quote) {
      if (/(?:不是|并非|没有|未曾)(?:误用|错误套用|套错|再次忘|又忘)/.test(proof.quote)) continue
      if (/改主意|改变主意|改了主意|需求变了|现在改成/.test(proof.quote)) changed.add(order)
      else if (/误用|错误套用|不该套用|套错/.test(proof.quote)) misplaced.add(order)
      else if (/(?:再次|又|还是|仍然).{0,8}(?:忘|漏|缺|没有|没按|出错|纠正)/.test(proof.quote)) corrected.add(order)
    } else if (item.kind === 'supported' && ['artifact','tool','test'].includes(proof.kind)) {
      const outcome = verify(proof)
      if (outcome) adopted.add(order)
      if (outcome === 'first-pass') passed.add(order)
    }
  }
  const observed = new Set([...adopted,...corrected,...misplaced,...changed])
  return {tasks:tasks.size, adopted:adopted.size, correctedAgain:corrected.size, misapplied:misplaced.size,
    changed:changed.size, firstPass:[...passed].filter(id => !corrected.has(id) && !misplaced.has(id) && !changed.has(id)).length,
    unknown:tasks.size-observed.size}
}
