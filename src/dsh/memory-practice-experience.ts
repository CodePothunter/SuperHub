/**
 * 子任务 ⑤：用新记忆库里的工作做法（kind = 'practice'）实现执行器共用的 `WorkspaceExperiencePort`。
 *
 * 各执行器（DSH 群成员、Codex / Claude Code 群成员、单人编程、具名工单、旧讨论室）都只经 runtime 里这一个入口取做法，
 * 这里只换入口背后的实现：`legacy` 档用旧选择器；`both` 档旧选择器供给真实请求，新库只做影子比对；`memory` 档只用新库。
 * 个人私事不走这条路：这里只读 practice，所以 Codex / Claude Code 拿得到原来给它们的做法，拿不到私事。
 *
 * 旧 experienceRefs（群行、原生会话里的版本标记）记的是旧 ID：新库的选择结果在 `authorized` 和 `staffOwnExperience`
 * 里同时给出新 ID 和映射表里的旧 ID，回放核对和“授权变了没有”的判断不用改调用方。
 */
import { checkApplies, type ExperienceDeliveryTarget, matchesExperiencePurpose, ownerCheckTask, relevantExperience, type ExperienceEntry, type ExperienceQuery, type ExperienceRef,
  type ExperienceSelection, type WorkspaceExperiencePort } from '../core/workspace-experience.ts'
import type { MemoryExecutor, MemoryMode, MemoryPractice, MemoryRef } from '../core/personal-memory.ts'
import type { PersonalMemoryService } from './personal-memory.ts'
import { workspaceError } from './superhub-goals.ts'
import { MIGRATION_SHADOW } from './memory-legacy-migration.ts'

const AUTHORITY = 'memory-practice:'
const SHARE_PREFIX = 'share:'
export const isMemorySelection = (selection: Pick<ExperienceSelection, 'authority'>) => selection.authority.startsWith(AUTHORITY)

export interface PracticeExperienceOptions {
  memory: PersonalMemoryService
  scope: string
  /** 主人文档里的协作约定（AGENTS.md / me.md），照旧随做法送出。 */
  behavior?: () => string | undefined
  /** 成员的执行器（送达记录写成 `<执行器>:<成员>`）。读不到时记为 dsh。 */
  executor?: (workspaceId: string | undefined, staffId: string) => MemoryExecutor | undefined
  /** 取做法前对账旧存储（both / memory 档的增量）。 */
  sync?: () => void
  /**
   * 名册准入（宿主接旧 staff 存储的 admitExperienceQuery）：工作区未归档、具名成员仍在该区。不通过时抛出，与旧选择器的拒绝相同。
   * 新库只记做法的受众，不知道谁已离开工作区，所以名册判断必须在这里补上。
   */
  admit?: (query: ExperienceQuery) => void
  recordSelection?: (workspaceId:string|undefined, sessionId:string, orderId:string, traceId:string|undefined, refs:ExperienceRef[]) => void
  recordChecks?: (workspaceId:string, staffId:string|undefined, target:ExperienceDeliveryTarget, refs:ExperienceRef[]) => void
  /** 成员是否仍在该区（转交来源、成员本人专属做法用）。不给时视为在册。 */
  memberActive?: (staffId: string, workspaceId?: string) => boolean
  problem?: (error: unknown) => void
}

export interface PracticeExperience extends WorkspaceExperiencePort {
  /** 影子比对用：每条入选做法的旧身份（`旧ID:旧版本`），没有旧身份的用新 ID。 */
  canonical(entries: readonly ExperienceEntry[]): string[]
}

export function practiceExperience(options: PracticeExperienceOptions): PracticeExperience {
  const {memory} = options
  const authority = AUTHORITY + options.scope
  const store = () => memory.store ?? workspaceError(503, '个人记忆库不可用，工作做法暂时读不到')
  const sync = () => { try { options.sync?.() } catch (error) { options.problem?.(error) } }

  /** 新事实版本对应的旧 ref（迁移映射）。分享派生的做法还原成旧分享 ID。 */
  function aliases(entry: Pick<ExperienceEntry, 'id' | 'version' | 'shareId'>, factId?: string): ExperienceRef[] {
    const db = store()
    if (entry.id.startsWith('grant_')) {
      const fact = factId ?? db.grantFact(entry.id)
      const grant = fact ? db.activeGrants(fact).find(row => row.grantId === entry.id) : undefined
      return grant?.legacyShareId && grant.sourceRevision && /^\d+$/.test(grant.sourceRevision)
        ? [{id: grant.legacyShareId, version: Number(grant.sourceRevision)}] : []
    }
    return db.legacyAliases(entry.id, entry.version).flatMap(alias => /^\d+$/.test(alias.legacyVersion)
      ? [{id: alias.legacyId.startsWith(SHARE_PREFIX) ? alias.legacyId.slice(SHARE_PREFIX.length) : alias.legacyId, version: Number(alias.legacyVersion)}] : [])
  }
  const rankId = (entry: ExperienceEntry) => aliases(entry)[0]?.id ?? entry.id

  function entryOf(row: MemoryPractice, query: ExperienceQuery, purpose?: string): ExperienceEntry {
    const share = !!row.grantId || !!row.legacyId?.startsWith(SHARE_PREFIX)
    const entry: ExperienceEntry = {id: row.grantId ?? row.factId, version: row.revision, text: row.text}
    const workspaceId = row.grantId ? query.workspaceId : row.audience.workspaceId
    if (workspaceId) entry.workspaceId = workspaceId
    if (row.grantId && query.staffId) entry.staffId = query.staffId
    else if (row.audience.kind === 'staff') entry.staffId = row.audience.staffId
    if (row.situation) entry.situation = row.situation
    if (row.boundary) entry.boundary = row.boundary
    const effective = purpose ?? row.purpose
    if (effective) entry.purpose = effective
    if (share) entry.shareId = row.grantId ?? row.factId
    if (row.evidence?.length) entry.evidence = [...row.evidence]
    if (row.domains?.length) entry.domains = row.domains
    if (row.taskTypes?.length) entry.taskTypes = row.taskTypes
    if (workspaceId && !share && row.sourceLabel === 'owner' && (!entry.staffId || entry.staffId === query.staffId)) {
      const scope = ownerCheckTask(row.text)
      if (scope) entry.checkTask = scope
    }
    if (row.sourceLabel === 'model-evidenced' && !row.evidence?.some(item => ['artifact','tool','test'].includes(item.kind))) entry.unverified = true
    return entry
  }

  /** 主人明确转交给这位成员、本次任务可用的确切版本（旧 ID 先经映射翻译）。 */
  function delegated(query: ExperienceQuery, taken: Set<string>): ExperienceEntry[] {
    if (!query.workspaceId || !query.delegated?.length) return []
    const db = store()
    const now = Date.now()
    const rows = db.practiceRows()
    const result: ExperienceEntry[] = []
    for (const ref of query.delegated) {
      if (ref.expiresAt && Date.parse(ref.expiresAt) <= now || !matchesExperiencePurpose(ref.purpose, query)) continue
      const target: MemoryRef | undefined = ref.id.startsWith('mem_') ? {factId: ref.id, revision: ref.version} : db.legacyFact(ref.id, String(ref.version))
      const row = target && rows.find(item => item.factId === target.factId && item.revision === target.revision)
      if (!row || taken.has(row.factId) || !db.dependenciesIntact(row.dependsOn)) continue
      const audience = row.audience ? JSON.parse(row.audience) as MemoryPractice['audience'] : undefined
      if (audience?.kind !== 'staff' || audience.staffId === query.staffId) continue
      if (audience.workspaceId && audience.workspaceId !== query.workspaceId) continue
      // 转交的是某位成员的专属做法：那位成员已离开该区时，旧选择器不再给出，这里同样跳过。
      if (options.memberActive && !options.memberActive(audience.staffId, audience.workspaceId)) continue
      taken.add(row.factId)
      result.push(entryOf({...row, audience, sourceLabel: 'owner-confirmed', evidence: row.evidence as MemoryPractice['evidence']} as MemoryPractice, query, ref.purpose))
    }
    return result
  }

  function selectExperience(query: ExperienceQuery): ExperienceSelection {
    options.admit?.(query)
    sync()
    const rows = memory.practices({executor: 'dsh', task: query.task, ...query.workspaceId ? {workspaceId: query.workspaceId} : {},
      ...query.staffId ? {staffId: query.staffId} : {}, ...query.purposeTask !== undefined ? {purposeTask: query.purposeTask} : {}})
    const taken = new Set(rows.map(row => row.factId))
    const authorizedEntries = [...rows.map(row => entryOf(row, query)), ...delegated(query, taken)]
      .filter(entry => !query.task && query.purposeTask === undefined || checkApplies(entry,query))
    // 排序沿用旧的 relevantExperience；并列时按旧 ID 比较，结果与旧选择器一致。
    const byRank = new Map(authorizedEntries.map(entry => [rankId(entry), entry]))
    const ranked = relevantExperience(authorizedEntries.map(entry => ({...entry, id: rankId(entry)})), query).flatMap(entry => byRank.get(entry.id) ?? [])
    const authorized: ExperienceRef[] = []
    for (const entry of authorizedEntries) authorized.push({id: entry.id, version: entry.version}, ...aliases(entry))
    const behavior = options.behavior?.()
    return {query: structuredClone(query), entries: ranked, authorized, scope: options.scope, authority, ...behavior ? {behavior} : {}}
  }

  const same = (a: ExperienceRef, b: ExperienceRef) => a.id === b.id && a.version === b.version
  return {
    selectExperience,
    assertExperienceCurrent(selection) {
      if (selection.scope !== options.scope) return workspaceError(409, '经验归属已经变化')
      if (selection.authority !== authority) return workspaceError(409, '相关经验或使用授权已经变化，请用当前范围重新执行')
      const current = selectExperience(selection.query)
      if (selection.entries.some(entry => !current.authorized.some(ref => same(ref, entry)))) {
        return workspaceError(409, '相关经验或使用授权已经变化，请用当前范围重新执行')
      }
    },
    citesExperience(refs,entry) {
      return refs.some(ref=>ref.id.startsWith('mem_') && aliases(ref).some(alias=>same(alias,entry)))
    },
    recordExperienceSelection(selection,sessionId,orderId,traceId) {
      if (selection.scope!==options.scope || selection.authority!==authority) return
      options.recordSelection?.(selection.query.workspaceId,sessionId,orderId,traceId,selection.entries.flatMap(row=>row.shareId ? [] : aliases(row)))
    },
    recordExperienceDelivery(selection, target, entries = selection.entries) {
      if (selection.scope !== options.scope || selection.authority !== authority) return workspaceError(409, '经验归属已经变化')
      if (!entries.length) return
      const db = store()
      const staffId = selection.query.staffId
      const executor = staffId ? options.executor?.(selection.query.workspaceId, staffId) ?? 'dsh' : 'dsh'
      const rows = entries.flatMap(entry => {
        if (!selection.entries.some(row => same(row, entry))) return workspaceError(409, '送达内容超出本轮选择')
        const factId = entry.id.startsWith('grant_') ? db.grantFact(entry.id) : entry.id
        return factId ? [{turnId: 'practice:' + target.turnId, ref: {factId, revision: entry.version},
          principal: staffId ? {kind: 'staff' as const, staffId} : {kind: 'liaison' as const}, state: 'delivered' as const,
          executorId: `${executor}:${target.executorId}`, sessionId: target.sessionId, ...target.nativeSessionId ? {nativeSessionId: target.nativeSessionId} : {}}] : []
      })
      db.recordDelivery(rows)
      const workspace = selection.query.workspaceId
      if (workspace && options.recordChecks && target.orderId) {
        const checks = selection.entries.flatMap(entry => !entry.shareId && entries.some(row => same(entry,row)) ? aliases(entry) : [])
        if (checks.length) {
          try { options.recordChecks(workspace,staffId,target,checks) }
          catch (error) { options.problem?.(error) }
        }
      }
    },
    staffOwnExperience(workspaceId, staffId) {
      // 已离群的成员没有“本人专属”可言：接口人读它的旧成果时换成宿主说明行（与旧选择器相同）。
      if (options.memberActive && !options.memberActive(staffId, workspaceId)) return []
      sync()
      const own = memory.practices({workspaceId, staffId, executor: 'dsh'}).filter(row => row.audience.kind === 'staff' && row.audience.staffId === staffId
        && !row.grantId && !row.purpose && !row.legacyId?.startsWith(SHARE_PREFIX))
      return own.flatMap(row => [{id: row.factId, version: row.revision}, ...aliases({id: row.factId, version: row.revision})])
    },
    canonical(entries) {
      return entries.map(entry => {
        const alias = aliases(entry)[0]
        return alias ? `${alias.id}:${alias.version}` : `${entry.id}:${entry.version}`
      })
    },
  }
}

export interface ShadowStats { compared: number; mismatched: number; oldOnly: number; newOnly: number; at?: string }

/**
 * 按档位选供给方，每一轮恰好一个：legacy 用旧选择器；both 用旧选择器，同时让新库算一遍只做比对；memory 只用新库。
 * memory 档不会调用旧选择器（旧的选择结果在核对时一律按授权已变处理）。
 */
export function switchingExperience(options: {
  mode: () => MemoryMode
  legacy: WorkspaceExperiencePort
  memory: PracticeExperience
  /** both 档的比对计数（只有数量，不含正文）。 */
  stats?: {read(): ShadowStats | undefined; write(stats: ShadowStats): void}
  problem?: (error: unknown) => void
}): WorkspaceExperiencePort {
  let pending: ShadowStats | undefined
  let unsaved = 0
  const flush = (force = false) => {
    if (!pending || !options.stats || !force && unsaved < 20) return
    try { options.stats.write(pending); unsaved = 0 } catch (error) { options.problem?.(error) }
  }
  function shadow(legacy: ExperienceSelection) {
    try {
      const current = options.memory.selectExperience(legacy.query)
      const old = new Set(legacy.entries.map(entry => `${entry.id}:${entry.version}`))
      const fresh = new Set(options.memory.canonical(current.entries))
      const oldOnly = [...old].filter(key => !fresh.has(key)).length, newOnly = [...fresh].filter(key => !old.has(key)).length
      pending ??= {compared: 0, mismatched: 0, oldOnly: 0, newOnly: 0, ...options.stats?.read()}
      pending.compared++
      unsaved++
      if (oldOnly || newOnly) { pending.mismatched++; pending.oldOnly += oldOnly; pending.newOnly += newOnly }
      pending.at = new Date().toISOString()
      flush(!!(oldOnly || newOnly) || pending.compared === 1)
    } catch (error) { options.problem?.(error) }
  }
  const stale = () => workspaceError(409, '经验供给方已经切换，请用当前范围重新执行')
  return {
    selectExperience(query) {
      const mode = options.mode()
      if (mode === 'memory') return options.memory.selectExperience(query)
      const selection = options.legacy.selectExperience(query)
      if (mode === 'both') shadow(selection)
      return selection
    },
    assertExperienceCurrent(selection) {
      const mode = options.mode()
      if (isMemorySelection(selection)) return mode === 'memory' ? options.memory.assertExperienceCurrent(selection) : stale()
      return mode === 'memory' ? stale() : options.legacy.assertExperienceCurrent(selection)
    },
    citesExperience(refs,memory) {
      return options.mode() === 'memory' && options.memory.citesExperience?.(refs,memory) === true
    },
    recordExperienceSelection(selection,sessionId,orderId,traceId) {
      const port = isMemorySelection(selection) ? options.memory : options.mode() !== 'memory' ? options.legacy : undefined
      port?.recordExperienceSelection?.(selection,sessionId,orderId,traceId)
    },
    recordExperienceDelivery(selection, target, entries) {
      if (isMemorySelection(selection)) return options.memory.recordExperienceDelivery(selection, target, entries)
      if (options.mode() !== 'memory') options.legacy.recordExperienceDelivery(selection, target, entries)
    },
    staffOwnExperience(workspaceId, staffId) {
      return options.mode() === 'memory' ? options.memory.staffOwnExperience!(workspaceId, staffId)
        : options.legacy.staffOwnExperience?.(workspaceId, staffId) ?? []
    },
  }
}

/** both 档比对计数存在记忆库的进度表里（--verify 读）。 */
export function shadowStats(memory: Pick<PersonalMemoryService, 'progress' | 'setProgress'>) {
  return {
    read(): ShadowStats | undefined {
      const row = memory.progress(MIGRATION_SHADOW)
      try { return row ? JSON.parse(row.position) as ShadowStats : undefined } catch { return undefined }
    },
    write(stats: ShadowStats) {
      memory.setProgress({cursorKey: MIGRATION_SHADOW, position: JSON.stringify(stats), cutoffAt: stats.at ?? new Date().toISOString()})
    },
  }
}
