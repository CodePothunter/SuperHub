/**
 * 子任务 ⑤：旧经验与历史聊天迁入个人记忆库。
 *
 * - 映射（纯函数）：旧 `StaffState` → 导入计划（工作做法、忘记指纹、分享授权），只按旧 ID 与旧版本幂等。
 * - 同步：`syncLegacyPractices` 把计划写进新库，并对账已消失的旧对象、已撤销的分享。迁移命令和宿主（both / memory 档）共用。
 * - 历史回填：只取活动分支上主人本人的原话，交给 ② 的 `backfill`（抽取在 ② 的后台队列里跑，带“来自历史”标记）。
 * - 命令：`memoryMigrate` 实现 `superhub memory-migrate` 的 check / apply / verify / finish / rollback。输出只有计数和标识，不含正文。
 *
 * 旧 staff 文件里的经验字段在任何一档都不由迁移命令改写（回退时把切换后主人在新库做的忘记与更正写回除外）。
 */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { experienceContentKey, ownerConfirmedExperience, type ExperienceEvidence, type ExperienceMemory, type ExperienceRef } from '../core/workspace-experience.ts'
import type { StaffShare } from '../core/workspace-staff.ts'
import type { IntakeContext } from '../core/superhub-intake.ts'
import { groupSourceId, liaisonSourceId, type MemoryImportGrant, type MemoryImportPractice, type MemoryImportTombstone, type MemoryMode,
  type MemoryOwnerSource, type MemoryPracticeAudience } from '../core/personal-memory.ts'
import { workspaceArchived, type V2Session, type V2Workspace } from '../core/workspace-v2.ts'
import { acquireLock } from './lock.ts'
import { createPersonalMemory, type PersonalMemoryService } from './personal-memory.ts'
import { MEMORY_FOLDER } from './personal-memory-store.ts'
import { workspaceFingerprint } from './superhub-goals.ts'
import { WORKSPACE_LIBRARY_FOLDER } from './brain-private.ts'
import { GROUP_LEDGER_FILE, readGroupLedger, type GroupLine } from './workspace-group-ledger.ts'
import { INITIAL_WORKSPACE_TRACE, initialTraceState, type WorkspaceTraceState } from './workspace-dialogue-trace.ts'
import { dialogueKey } from './workspace-speaker-id.ts'
import {BoardDatabase, databasePath} from './workspace-board-database.ts'
import { workspaceBoardFile, workspaceScope } from './workspace-v2-store.ts'

// ───────────── 旧文件 ─────────────

export const MIGRATION_STAGE = 'migration:stage'
export const MIGRATION_BACKFILL = 'migration:backfill'
export const MIGRATION_SYNC = 'migration:sync'
export const MIGRATION_SHADOW = 'migration:shadow'
/** 回填进度键前缀：每个来源流一条（群按活动 trace，私聊一条）。 */
export const BACKFILL_CURSOR = 'bf:'
export const BACKUP_FOLDER = 'legacy-backup'

export interface LegacyPaths { staff: string; learning: string; library: string }
export function legacyPaths(root: string, scope: string): LegacyPaths {
  const key = workspaceFingerprint(scope) + '.json'
  return {
    staff: join(root, 'ops', 'superhub-staff', key),
    learning: join(root, 'ops', 'superhub-experience-learning', key),
    library: join(root, 'ops', WORKSPACE_LIBRARY_FOLDER, 'index.json'),
  }
}
export interface LegacyFiles { staff?: string; learning?: string; library?: string }
const readText = (path: string) => {
  const stat = lstatSync(path, {throwIfNoEntry: false})
  if (!stat) return undefined
  if (!stat.isFile()) throw new Error('旧数据文件不是普通文件，迁移已停止')
  return readFileSync(path, 'utf8')
}
export function readLegacyFiles(paths: LegacyPaths): LegacyFiles {
  const files: LegacyFiles = {}
  for (const key of ['staff', 'learning', 'library'] as const) {
    const text = readText(paths[key])
    if (text !== undefined) files[key] = text
  }
  return files
}
/** 解析旧文件。JSON 报错信息会带上出错位置附近的原文，命令输出不能含正文，所以换成不含内容的说明。 */
function parseLegacy<T>(raw: string, label: string): T {
  try { return JSON.parse(raw) as T } catch { throw new Error(`${label}不是有效的 JSON，迁移已停止`) }
}
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
/** 清单标识：三份旧文件的 64 位摘要。任何一份变了标识就变。 */
export const manifestId = (files: LegacyFiles) => sha256(JSON.stringify([files.staff ?? null, files.learning ?? null, files.library ?? null]))

export interface LegacyStaffState {
  members: {id: string; executor?: string; memberships?: {workspaceId: string}[]}[]
  memories: ExperienceMemory[]
  shares: StaffShare[]
  dependencies: Record<string, ExperienceRef[]>
  versions: Record<string, {memory: ExperienceMemory; dependencies: ExperienceRef[]}[]>
  supersededPremises: Record<string, string>
  pendingPremises: Record<string, string>
  rejections: Record<string, string[]>
}

/** 读旧 staff 文件，schema 1 按现有升级逻辑转成 2（只在内存里，不写回）。 */
export function parseStaffState(raw: string | undefined): LegacyStaffState {
  const empty: LegacyStaffState = {members: [], memories: [], shares: [], dependencies: {}, versions: {}, supersededPremises: {}, pendingPremises: {}, rejections: {}}
  if (raw === undefined) return empty
  const db = parseLegacy<Partial<LegacyStaffState> & {schema?: number}>(raw, '旧幕僚文件')
  if (db.schema !== 1 && db.schema !== 2 || !Array.isArray(db.members) || !Array.isArray(db.memories) || !Array.isArray(db.shares)) {
    throw new Error('旧幕僚文件格式不认识，迁移已停止')
  }
  let memories = db.memories, shares = db.shares
  if (db.schema === 1) {
    memories = memories.map(memory => ({...memory, audience: 'staff' as const}))
    const versions = new Map(memories.map(memory => [memory.id, memory.version]))
    shares = shares.map(share => ({...share, sourceVersion: versions.get(share.memoryId), targetAudience: 'staff' as const}))
  }
  return {members: db.members, memories, shares, dependencies: db.dependencies ?? {}, versions: db.versions ?? {},
    supersededPremises: db.supersededPremises ?? {}, pendingPremises: db.pendingPremises ?? {}, rejections: db.rejections ?? {}}
}

// ───────────── 旧判定（与 WorkspaceStaffStore 的 live / authorized 逐条对应，不看归档） ─────────────

const premiseKey = (premise: ExperienceEvidence, staffId?: string) =>
  workspaceFingerprint([premise.workspaceId, staffId, premise.kind, premise.resultId, premise.fileId, premise.id, premise.version])

function legacyRules(db: LegacyStaffState, now: Date) {
  const at = now.getTime(), iso = now.toISOString()
  const invalid = (memory: ExperienceMemory) => !!(memory.premise && db.supersededPremises[premiseKey(memory.premise, memory.staffId)])
    || !!(memory.expiresAt && Date.parse(memory.expiresAt) <= at)
  const replacementPending = (memory: ExperienceMemory) => !!(memory.premise && db.pendingPremises[premiseKey(memory.premise, memory.staffId)])
  const shareLive = (share: StaffShare) => !share.expiresAt || share.expiresAt > iso
  function live(ref: ExperienceRef, visited: Set<string> = new Set()): boolean {
    if (visited.has(ref.id)) return false
    const memory = db.memories.find(item => item.id === ref.id)
    if (memory) {
      if (memory.pendingInference || memory.status !== 'active' || memory.version !== ref.version || invalid(memory) || replacementPending(memory)) return false
      const next = new Set(visited).add(ref.id)
      return db.dependencies[memory.id]?.every(item => authorized(item, next)) ?? true
    }
    const share = db.shares.find(item => item.id === ref.id)
    return !!share && share.sourceVersion === ref.version && shareLive(share) && live({id: share.memoryId, version: ref.version}, new Set(visited).add(ref.id))
  }
  function authorized(ref: ExperienceRef, visited: Set<string> = new Set()): boolean {
    if (visited.has(ref.id)) return false
    const memory = db.memories.find(item => item.id === ref.id)
    if (memory) {
      const changes = [...(db.versions[memory.id] ?? []).map(row => row.memory), memory].filter(row => row.version > ref.version)
      if (changes.some(row => row.maintenance?.actor !== 'system')) return false
      const next = new Set(visited).add(ref.id)
      return db.dependencies[memory.id]?.every(item => authorized(item, next)) ?? true
    }
    return db.shares.some(item => item.id === ref.id) && live(ref, visited)
  }
  return {invalid, replacementPending, live, authorized, shareLive}
}

// ───────────── 映射 ─────────────

export type PlanStep =
  | {kind: 'practice'; item: MemoryImportPractice; desired: 'active' | 'stopped' | 'superseded'}
  /** 只在之前迁入过（观察期同步）时让它停用：过期、系统停用、主人停用。 */
  | {kind: 'stop-if-linked'; legacyId: string}
  /** 重置清掉了正文：之前迁入过的那条一并忘掉。 */
  | {kind: 'forget-if-linked'; legacyId: string}
  | {kind: 'tombstone'; item: MemoryImportTombstone}
  | {kind: 'grant'; item: MemoryImportGrant}

export interface LegacyCounts {
  experiences: number
  activeOwnerConfirmed: number
  activeModelAdopted: number
  activeExpired: number
  activeDependencyBroken: number
  activeOnHold: number
  proposed: number
  retiredByOwner: number
  retiredBySystem: number
  wiped: number
  historyVersions: number
  rejections: number
  sharesLive: number
  sharesToWorkspace: number
  sharesSkipped: number
  /** 名下成员执行器为 Codex / Claude Code 的生效做法（原样给它们）。 */
  codingMemberPractices: number
}
export interface LegacyPlan { steps: PlanStep[]; counts: LegacyCounts; legacyPracticeIds: Set<string>; liveShareIds: Set<string> }

const SHARE_PREFIX = 'share:'
const audienceOf = (memory: Pick<ExperienceMemory, 'audience' | 'staffId' | 'workspaceId'>): MemoryPracticeAudience | undefined => {
  if (memory.audience === 'staff' || memory.staffId) {
    if (!memory.staffId) return undefined
    return {kind: 'staff', staffId: memory.staffId, ...memory.workspaceId ? {workspaceId: memory.workspaceId} : {}}
  }
  return {kind: 'shared', ...memory.workspaceId ? {workspaceId: memory.workspaceId} : {}}
}
function sourceLabel(memory: ExperienceMemory): MemoryImportPractice['sourceLabel'] {
  if (memory.source === 'owner') return 'owner'
  const actor = memory.maintenance?.actor
  if (actor === 'manual') return 'manual'
  if (ownerConfirmedExperience(memory)) return 'owner-confirmed'
  return 'model-evidenced'
}
function practiceItem(memory: ExperienceMemory, audience: MemoryPracticeAudience, status: MemoryImportPractice['status']): MemoryImportPractice {
  const item: MemoryImportPractice = {legacyId: memory.id, legacyVersion: String(memory.version), text: memory.text, audience, status,
    sourceLabel: sourceLabel(memory), observedAt: memory.at}
  if (memory.evidence?.length) item.evidence = memory.evidence
  if (memory.expiresAt) item.expiresAt = memory.expiresAt
  if (memory.domains?.length) item.domains = memory.domains
  if (memory.taskTypes?.length) item.taskTypes = memory.taskTypes
  if (memory.situation) item.situation = memory.situation
  if (memory.boundary) item.boundary = memory.boundary
  return item
}

/**
 * 纯函数：旧状态 → 导入计划。`importedAt` 是驳回指纹的固定导入时间（旧驳回没有时间戳），同一次迁移每次都相同。
 * 次序：先驳回与停用指纹（忘记优先），再工作做法（旧版本在前），最后分享。
 */
export function planLegacyImport(db: LegacyStaffState, options: {now: Date; importedAt: string}): LegacyPlan {
  const rules = legacyRules(db, options.now)
  const counts: LegacyCounts = {experiences: db.memories.length, activeOwnerConfirmed: 0, activeModelAdopted: 0, activeExpired: 0, activeDependencyBroken: 0,
    activeOnHold: 0, proposed: 0, retiredByOwner: 0, retiredBySystem: 0, wiped: 0, historyVersions: 0, rejections: 0, sharesLive: 0,
    sharesToWorkspace: 0, sharesSkipped: 0, codingMemberPractices: 0}
  const tombstones: PlanStep[] = [], practices: PlanStep[] = [], grants: PlanStep[] = []
  const legacyPracticeIds = new Set<string>(), liveShareIds = new Set<string>()
  const coding = new Set(db.members.filter(member => member.executor === 'codex' || member.executor === 'claude-code').map(member => member.id))

  for (const [audienceKey, keys] of Object.entries(db.rejections)) {
    for (const contentKey of Array.isArray(keys) ? keys : []) {
      if (typeof contentKey !== 'string' || !contentKey) continue
      counts.rejections++
      tombstones.push({kind: 'tombstone', item: {legacyId: `rejection:${audienceKey}:${contentKey}`, at: options.importedAt, origin: 'rejected',
        legacyAudienceKey: audienceKey, legacyContentKey: contentKey}})
    }
  }

  for (const memory of db.memories) {
    legacyPracticeIds.add(memory.id)
    if (memory.pendingInference) {
      counts.activeOnHold++
      practices.push({kind:'stop-if-linked',legacyId:memory.id})
      continue
    }
    if (memory.status === 'proposed') { counts.proposed++; continue }
    const audience = audienceOf(memory)
    if (!memory.text) {
      counts.wiped++
      practices.push({kind: 'forget-if-linked', legacyId: memory.id})
      continue
    }
    if (!audience) { counts.retiredBySystem++; continue }
    if (memory.status === 'retired') {
      const actor = memory.maintenance?.actor
      if (actor === 'owner' || actor === 'manual') {
        counts.retiredByOwner++
        tombstones.push({kind: 'tombstone', item: {legacyId: `retired:${memory.id}:${memory.version}`, at: memory.maintenance?.at ?? memory.at,
          origin: 'retired', text: memory.text, audience}})
      } else counts.retiredBySystem++
      practices.push({kind: 'stop-if-linked', legacyId: memory.id})
      continue
    }
    // 生效中：先把旧版本补成历史，再迁当前版本。
    for (const snapshot of db.versions[memory.id] ?? []) {
      const old = snapshot.memory
      if (!old || old.status === 'proposed' || !old.text || old.version >= memory.version) continue
      const oldAudience = audienceOf(old) ?? audience
      counts.historyVersions++
      practices.push({kind: 'practice', item: practiceItem(old, oldAudience, 'superseded'), desired: 'superseded'})
    }
    if (rules.invalid(memory)) {
      counts.activeExpired++
      practices.push({kind: 'stop-if-linked', legacyId: memory.id})
      continue
    }
    const broken = !(db.dependencies[memory.id]?.every(ref => rules.authorized(ref)) ?? true)
    const onHold = rules.replacementPending(memory)
    if (broken) counts.activeDependencyBroken++
    else if (onHold) counts.activeOnHold++
    else if (ownerConfirmedExperience(memory)) counts.activeOwnerConfirmed++
    else counts.activeModelAdopted++
    if (!broken && !onHold && memory.staffId && coding.has(memory.staffId)) counts.codingMemberPractices++
    const status = broken || onHold ? 'stopped' : 'active'
    practices.push({kind: 'practice', item: practiceItem(memory, audience, status), desired: status})
  }

  for (const share of db.shares) {
    const version = share.sourceVersion
    const source = db.memories.find(memory => memory.id === share.memoryId)
    const live = version !== undefined && rules.live({id: share.id, version}) && !!source && rules.shareLive(share)
    if (!live || !source) {
      counts.sharesSkipped++
      if (share.targetStaffId === undefined) practices.push({kind: 'stop-if-linked', legacyId: SHARE_PREFIX + share.id})
      continue
    }
    if (share.targetStaffId === undefined) {
      // 分享给整个目标区：成为目标区的一条共享做法，只含分享时的那句话，依赖固定的来源版本。
      counts.sharesToWorkspace++
      legacyPracticeIds.add(SHARE_PREFIX + share.id)
      const item: MemoryImportPractice = {legacyId: SHARE_PREFIX + share.id, legacyVersion: String(version), text: share.text,
        audience: {kind: 'shared', workspaceId: share.targetWorkspaceId}, status: 'active', sourceLabel: sourceLabel(source), observedAt: source.at,
        dependsOn: [{id: share.memoryId, version: String(version)}]}
      if (share.purpose) item.purpose = share.purpose
      if (share.expiresAt) item.expiresAt = share.expiresAt
      practices.push({kind: 'practice', item, desired: 'active'})
      continue
    }
    counts.sharesLive++
    liveShareIds.add(share.id)
    const item: MemoryImportGrant = {legacyShareId: share.id, legacyVersion: String(version), practiceLegacyId: share.memoryId,
      sourceVersion: String(version), shareText: share.text, principal: {kind: 'staff', staffId: share.targetStaffId},
      workspaceId: share.targetWorkspaceId, at: source.at}
    if (share.purpose) item.purpose = share.purpose
    if (share.expiresAt) item.expiresAt = share.expiresAt
    grants.push({kind: 'grant', item})
  }
  return {steps: [...tombstones, ...practices, ...grants], counts, legacyPracticeIds, liveShareIds}
}

// ───────────── 同步（迁移命令与宿主共用） ─────────────

export interface SyncCounts {
  imported: number; replayed: number; refused: number; stopped: number; reactivated: number; forgotten: number
  tombstones: number; grants: number; grantsRevoked: number; removed: number; rejectionsLifted: number
}
/**
 * 把计划写进新库：同一旧 ID 和版本只记一次；之后旧存储里新出现的版本、停用和撤销也补进来。
 * 主人在新库忘掉的做法不会被旧存储带回（importPractice 拒绝）。
 */
export function syncLegacyPractices(memory: PersonalMemoryService, plan: LegacyPlan): SyncCounts {
  const store = memory.store
  if (!store) throw new Error('个人记忆库不可用')
  const counts: SyncCounts = {imported: 0, replayed: 0, refused: 0, stopped: 0, reactivated: 0, forgotten: 0, tombstones: 0, grants: 0, grantsRevoked: 0, removed: 0,
    rejectionsLifted: 0}
  // 先解除旧存储已经撤掉的驳回（主人重新记下了同样的话），再导入做法，否则这一轮会把主人重新记下的那条拒掉。
  counts.rejectionsLifted = store.liftLegacyRejections(new Set(plan.steps.flatMap(step => step.kind === 'tombstone' && step.item.origin === 'rejected'
    ? [step.item.legacyId] : [])))
  const latestOf = (legacyId: string) => {
    const ref = store.legacyFact(legacyId)
    return ref ? store.latestFact(ref.factId) : undefined
  }
  for (const step of plan.steps) {
    if (step.kind === 'tombstone') {
      const result = memory.importTombstone(step.item)
      if (result.ok && !result.replayed) counts.tombstones++
      continue
    }
    if (step.kind === 'grant') {
      const result = memory.importGrant(step.item)
      if (result.ok && !result.replayed) counts.grants++
      else if (!result.ok) counts.refused++
      continue
    }
    if (step.kind === 'stop-if-linked') {
      const fact = latestOf(step.legacyId)
      if (fact && !fact.forgotten && fact.status === 'active' && store.setPracticeStatus(fact.factId, fact.revision, 'stopped')) counts.stopped++
      continue
    }
    if (step.kind === 'forget-if-linked') {
      const fact = latestOf(step.legacyId)
      if (fact && !fact.forgotten) { store.forgetFact(fact.factId, 'deleted'); counts.forgotten++ }
      continue
    }
    const result = memory.importPractice(step.item)
    if (!result.ok) { counts.refused++; continue }
    if (!result.replayed) { counts.imported++; continue }
    counts.replayed++
    // 同一旧版本已迁过：只让状态跟上（依赖恢复或失效、等待替代的条目已处理），不动主人在新库做的更正。
    const latest = store.latestFact(result.value.factId)
    if (step.desired === 'superseded' || !latest || latest.forgotten || latest.revision !== result.value.revision || latest.status === step.desired) continue
    if (latest.status === 'superseded') continue
    if (store.setPracticeStatus(latest.factId, latest.revision, step.desired)) {
      if (step.desired === 'active') counts.reactivated++
      else counts.stopped++
    }
  }
  // 旧存储里已经不存在的对象：停用；已撤销、过期或来源已变的分享：收回授权。
  for (const legacyId of store.legacyIds('practice')) {
    if (plan.legacyPracticeIds.has(legacyId)) continue
    const fact = latestOf(legacyId)
    if (fact && !fact.forgotten && legacyId.startsWith(SHARE_PREFIX)) {
      // A withdrawn workspace share was imported as a separate derived practice, with its own searchable wording.
      store.forgetFact(fact.factId,'deleted')
      counts.removed++
    } else if (fact && !fact.forgotten && fact.status === 'active' && store.setPracticeStatus(fact.factId, fact.revision, 'stopped')) counts.removed++
  }
  for (const shareId of store.activeLegacyGrantIds()) {
    if (!plan.liveShareIds.has(shareId)) counts.grantsRevoked += store.revokeLegacyGrant(shareId)
  }
  return counts
}

export interface MigrationStage {
  manifest: string; stage: 'applying' | 'applied' | 'finishing' | 'finished' | 'rolled-back'; startedAt: string
  switchedAt?: string; finishedAt?: string; rolledBackAt?: string
}
const readJson = <T>(value: string | undefined): T | undefined => {
  if (!value) return undefined
  try { return JSON.parse(value) as T } catch { return undefined }
}
export function migrationStage(memory: Pick<PersonalMemoryService, 'progress'>): MigrationStage | undefined {
  const row = memory.progress(MIGRATION_STAGE)
  return readJson<MigrationStage>(row?.position)
}
function setStage(memory: PersonalMemoryService, stage: MigrationStage) {
  memory.setProgress({cursorKey: MIGRATION_STAGE, position: JSON.stringify(stage), cutoffAt: stage.startedAt})
}

/**
 * 宿主在 both / memory 档每次取做法前调用（一轮里可能调用多次）：
 * - 先比文件身份（inode、大小、修改时间）。旧存储每次写入都是“写临时文件再改名”，没变化时不读文件，几乎零开销。
 * - 身份变了才读全文算摘要；摘要与上次对账的相同（例如只是重启后第一次），也不重新对账。
 * - 对账失败（旧文件损坏、记忆库写不进）：抛给调用方记录，本轮做法按新库现状供给；同一份文件 60 秒内不重试，免得每次取做法都刷屏。
 * 迁移还没开始（没有阶段记录）或已回退时什么都不做。
 */
export function legacySync(memory: PersonalMemoryService, staffFile: string, now: () => Date = () => new Date()) {
  let last: string | undefined, seen: string | undefined, failed: {identity: string; at: number} | undefined
  const identityOf = () => {
    const stat = statSync(staffFile, {bigint: true, throwIfNoEntry: false})
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : 'missing'
  }
  return (): SyncCounts | undefined => {
    const stage = migrationStage(memory)
    if (!stage || stage.stage === 'applying' || stage.stage === 'rolled-back') return undefined
    const identity = identityOf()
    if (identity === seen) return undefined
    if (failed?.identity === identity && Date.now() - failed.at < 60_000) return undefined
    try {
      const raw = readText(staffFile)
      const digest = sha256(raw ?? '')
      if (digest === last || memory.progress(MIGRATION_SYNC)?.position === digest) { last = digest; seen = identity; return undefined }
      const counts = syncLegacyPractices(memory, planLegacyImport(parseStaffState(raw), {now: now(), importedAt: stage.startedAt}))
      memory.setProgress({cursorKey: MIGRATION_SYNC, position: digest, cutoffAt: stage.startedAt})
      last = digest
      seen = identity
      failed = undefined
      return counts
    } catch (error) {
      failed = {identity, at: Date.now()}
      throw error
    }
  }
}

// ───────────── 整理队列与资料库（只计数；资料库候选在 --finish 清理） ─────────────

export interface LearningCounts { ownerPending: number; otherPending: number }
export function learningCounts(raw: string | undefined): LearningCounts {
  const state = readJson<{pending?: {material?: {kind?: string}}[]}>(raw)
  const pending = Array.isArray(state?.pending) ? state.pending : []
  const owner = pending.filter(entry => entry?.material?.kind === 'owner').length
  return {ownerPending: owner, otherPending: pending.length - owner}
}
interface LibraryIndex { rows: Record<string, {state?: string; digest?: string}>; seen: Record<string, string>; pendingDeletions?: string[] }
export interface LibraryCounts { saved: number; candidates: number; ignored: number; reviewed: number }
export function libraryCounts(raw: string | undefined): LibraryCounts {
  const index = readJson<LibraryIndex>(raw)
  const rows = Object.values(index?.rows ?? {}), seen = Object.values(index?.seen ?? {})
  return {saved: rows.filter(row => row?.state === 'saved').length, candidates: rows.filter(row => row?.state === 'candidate').length,
    ignored: seen.filter(value => value === 'ignored').length, reviewed: seen.filter(value => value === 'reviewed').length}
}
/** 去掉资料库里的旧推荐候选并记为“已忽略”。已保存的行原样保留。返回清掉的条数。 */
function retireLibraryCandidates(path: string): number {
  const raw = readText(path)
  if (raw === undefined) return 0
  const index = parseLegacy<LibraryIndex & Record<string, unknown>>(raw, '资料库索引')
  const candidates = Object.entries(index.rows ?? {}).filter(([, row]) => row?.state === 'candidate')
  if (!candidates.length) return 0
  const rows = {...index.rows}, seen = {...index.seen}
  const reclaim = new Set(index.pendingDeletions ?? [])
  for (const [id, row] of candidates) {
    delete rows[id]
    seen[id] = 'ignored'
    if (typeof row.digest === 'string') reclaim.add(row.digest)
  }
  const kept = new Set(Object.values(rows).map(row => row.digest))
  const pendingDeletions = [...reclaim].filter(digest => !kept.has(digest))
  const next = {...index, rows, seen, ...pendingDeletions.length ? {pendingDeletions} : {}}
  if (!pendingDeletions.length) delete next.pendingDeletions
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporary, JSON.stringify(next), {flag: 'wx', mode: 0o600})
  renameSync(temporary, path)
  return candidates.length
}

// ───────────── 历史聊天：活动分支上的主人原话 ─────────────

interface BoardView { workspaces: V2Workspace[]; sessions: V2Session[]; dialogueTraces?: Record<string, WorkspaceTraceState> }
export interface HistoryAccess {
  /** 群：工作区与会话（含已删除，由这里跳过）。 */
  board(): BoardView | undefined
  ledger(session: Pick<V2Session, 'id' | 'workspaceId'>, traceId: string): GroupLine[]
  /** 私聊原话：收件回执与接口人当前绑定的原生会话（宿主内才有后者），按发生顺序。 */
  liaison(): {requestId: string; text: string; at: string; context?: IntakeContext}[]
  /** 私聊原话当时所在的工作区（就是实时登记用的 memorySourceWorkspace + focus）。返回 null 表示该区已归档，这句不回填。 */
  liaisonWorkspace(context: IntakeContext | undefined): string | undefined | null
  liaisonSessionId?: string
}
export interface HistoryStream { cursorKey: string; channel: 'group' | 'liaison'; sources: MemoryOwnerSource[] }

/** 从磁盘读看板和群账本（CLI 预检与宿主回填共用；宿主里看板每次改动都同步落盘）。 */
export function diskHistory(root: string, scope: string, liaison: HistoryAccess['liaison'] = () => [],
  liaisonWorkspace?: HistoryAccess['liaisonWorkspace']): HistoryAccess {
  let cached: BoardView | undefined | null = null
  const board = () => {
    if (cached !== null) return cached
    const file = join(root, workspaceBoardFile(scope))
    const raw = readText(file)
    let parsed = readJson<BoardView & {schema?:number}>(raw)
    const database = parsed && databasePath(file, parsed)
    if (database) {
      const db = new BoardDatabase(database, scope, 'check')
      try { parsed = db.metadata() } finally { db.close() }
    }
    cached = parsed && Array.isArray(parsed.workspaces) && Array.isArray(parsed.sessions) ? parsed : undefined
    return cached
  }
  return {
    board,
    ledger(session, traceId) {
      const area = dialogueKey(scope, session.workspaceId), room = dialogueKey(area, session.id)
      const parts = [root, 'ops', 'superhub-v2-dialogues', area, room]
      if (traceId !== INITIAL_WORKSPACE_TRACE) parts.push('traces', dialogueKey(traceId))
      return readGroupLedger(join(...parts, GROUP_LEDGER_FILE))
    },
    liaison,
    liaisonWorkspace: liaisonWorkspace ?? (context => {
      if (context?.surface !== 'workspace' || !context.selectedId) return undefined
      const workspace = board()?.workspaces.find(row => row.id === context.selectedId)
      if (!workspace) return undefined
      return workspaceArchived(workspace) ? null : workspace.id
    }),
  }
}

/** 一场群当前活动分支上可见的行（含父分支前缀），与 WorkspaceGroupHost.lines 相同。 */
function activeLines(access: HistoryAccess, session: V2Session, state: WorkspaceTraceState): GroupLine[] {
  const rows = (id: string, depth = 0): GroupLine[] => {
    const trace = state.traces.find(row => row.id === id)
    if (!trace || depth > 64) return []
    const prefix = trace.parentId && trace.beforeSeq !== undefined ? rows(trace.parentId, depth + 1).filter(line => line.seq < trace.beforeSeq!) : []
    return [...prefix, ...access.ledger(session, id)]
  }
  return rows(state.active)
}

/**
 * 只取活动分支上主人本人的原话。群里说的归该群所在的区；私聊按发言时的上下文归区（与实时登记同一判定），无区时只给接口人。
 * 已删除的会话、已归档的区、旧分支一律跳过。`since` 只取该时刻之后的原话。
 */
export function ownerHistoryStreams(access: HistoryAccess, options: {since?: string} = {}): HistoryStream[] {
  const since = options.since ? Date.parse(options.since) : undefined
  const after = (at: string) => since === undefined || Date.parse(at) >= since
  const streams: HistoryStream[] = []
  const board = access.board()
  for (const session of board?.sessions ?? []) {
    if (session.engine !== 'roster' || session.deletedAt) continue
    const workspace = board!.workspaces.find(row => row.id === session.workspaceId)
    if (!workspace || workspaceArchived(workspace)) continue
    const state = board!.dialogueTraces?.[session.id] ?? initialTraceState()
    const sources: MemoryOwnerSource[] = []
    for (const line of activeLines(access, session, state)) {
      if (line.speakerId !== 'owner' || line.kind !== 'message' || !line.text.trim() || !after(line.at)) continue
      const traceId = line.traceId ?? INITIAL_WORKSPACE_TRACE
      sources.push({sourceId: groupSourceId(session.id, line.seq), channel: 'group', revision: traceId, workspaceId: session.workspaceId,
        sessionId: session.id, ...line.traceId ? {traceId: line.traceId} : {}, messageId: 'g-' + line.seq, text: line.text, at: line.at})
    }
    if (sources.length) streams.push({cursorKey: `${BACKFILL_CURSOR}group:${session.id}@${state.active}`, channel: 'group', sources})
  }
  const liaison: MemoryOwnerSource[] = []
  const seen = new Set<string>()
  for (const row of access.liaison()) {
    if (!row.requestId || seen.has(row.requestId) || !row.text.trim() || !after(row.at)) continue
    seen.add(row.requestId)
    const workspaceId = access.liaisonWorkspace(row.context)
    if (workspaceId === null) continue
    liaison.push({sourceId: liaisonSourceId(row.requestId), channel: 'liaison', revision: 'r1', ...workspaceId ? {workspaceId} : {},
      ...access.liaisonSessionId ? {sessionId: access.liaisonSessionId} : {}, messageId: row.requestId, text: row.text, at: row.at})
  }
  if (liaison.length) streams.push({cursorKey: `${BACKFILL_CURSOR}liaison`, channel: 'liaison', sources: liaison})
  return streams
}

export interface BackfillRequest { manifest: string; state: 'requested' | 'done'; since?: string; streams?: number; registered?: number; skipped?: number }
export function backfillRequest(memory: Pick<PersonalMemoryService, 'progress'>): (BackfillRequest & {cutoffAt: string}) | undefined {
  const row = memory.progress(MIGRATION_BACKFILL)
  const value = readJson<BackfillRequest>(row?.position)
  return value && row ? {...value, cutoffAt: row.cutoffAt} : undefined
}

const BACKFILL_BATCH = 20
/**
 * 宿主内回填：按来源流续跑，每批推进一次进度并让出执行权。抽取本身在 ② 的后台队列里低优先级进行（实时来源在前）。
 * 返回停止函数。模型不可用时 ② 的队列自己暂停重试，这里只负责登记来源。
 */
export function runLegacyBackfill(memory: PersonalMemoryService, access: () => HistoryAccess, problem: (message: string, detail?: Record<string, unknown>) => void = () => {},
  /** 读历史之前等它就绪（宿主：接口人会话打开后才读得到当前绑定段里的原生输入）。失败不影响回填。 */
  ready?: () => Promise<unknown>) {
  let stopped = false
  const done = (async () => {
    const request = backfillRequest(memory)
    if (!request || request.state === 'done') return
    // 迁移已回退：不再往库里登记历史原话（重新 --apply 后沿用同一请求接着跑）。
    if (migrationStage(memory)?.stage === 'rolled-back') return
    if (ready) await ready().catch(() => undefined)
    if (stopped) return
    const streams = ownerHistoryStreams(access(), request.since ? {since: request.since} : {})
    let registered = 0, skipped = 0
    for (const stream of streams) {
      const position = memory.progress(stream.cursorKey)?.position
      let start = position ? stream.sources.findIndex(source => source.sourceId === position) + 1 : 0
      if (start < 0) start = 0
      for (let index = start; index < stream.sources.length && !stopped; index += BACKFILL_BATCH) {
        const sources = stream.sources.slice(index, index + BACKFILL_BATCH)
        const requestId = 'migrate-bf:' + sha256(JSON.stringify([stream.cursorKey, request.cutoffAt, sources.map(row => [row.sourceId, row.revision])]))
        const result = await memory.backfill({requestId, cursorKey: stream.cursorKey, sources, backfill: true, cutoffAt: request.cutoffAt})
        // 这一批登记不进去（库不可用、正在关闭）：停下来，不标完成，下次启动从进度处接着跑。跳过整批再标完成会永久丢掉这些原话。
        if (!result.ok) { problem('历史回填这一批没有登记，下次启动接着跑', {cursorKey: stream.cursorKey, reason: result.reason}); return }
        registered += result.value.accepted
        skipped += result.value.skippedExisting + result.value.skippedForgotten
        await new Promise(resolve => setImmediate(resolve))
      }
      if (stopped) return
    }
    if (stopped) return
    memory.setProgress({cursorKey: MIGRATION_BACKFILL, position: JSON.stringify({...stripCutoff(request), state: 'done', streams: streams.length,
      registered: (request.registered ?? 0) + registered, skipped: (request.skipped ?? 0) + skipped} satisfies BackfillRequest), cutoffAt: request.cutoffAt})
    problem('历史回填登记完成', {streams: streams.length, registered, skipped})
  })().catch(error => problem('历史回填中断，下次启动接着跑', {error: error instanceof Error ? error.name : 'unknown'}))
  return {stop: () => { stopped = true }, done}
}
const stripCutoff = ({cutoffAt: _cutoffAt, ...request}: BackfillRequest & {cutoffAt: string}): BackfillRequest => request

// ───────────── 命令 ─────────────

export type MigrateCommand =
  | {action: 'check'} | {action: 'apply'; manifest: string} | {action: 'verify'}
  /** manifest 省略时用 --apply 记下的那一个：宿主跑过之后旧文件会变，--check 算出的新标识不能用来收尾，主人不必自己抄下旧标识。 */
  | {action: 'finish'; manifest?: string} | {action: 'rollback'}
export interface MigrateOptions {
  /** 插件私有目录（$DSH_HOME/chief）：读私聊收件回执数量、回退时关掉个人记忆召回。 */
  chiefHome?: string
  since?: string
  /** 回退时不关个人记忆召回（默认按设计关掉，只回到旧数据）。 */
  keepRecall?: boolean
  now?: () => Date
  /** 测试用：在各阶段之间抛错，模拟中途被杀。 */
  checkpoint?: (step: string) => void
}

function liaisonReceipts(chiefHome: string | undefined, scope: string, root: string): {requestId: string; text: string; at: string; context?: IntakeContext}[] | undefined {
  if (!chiefHome) return undefined
  const hash = (parts: unknown) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  for (const directory of [join(chiefHome, 'superhub', hash(scope)), join(root, '..', '.dsh-chief-superhub', hash(scope))]) {
    const state = readJson<{scope?: string; entries?: {receipt?: {source?: {requestId?: string; text?: string; receivedAt?: string; context?: IntakeContext}}}[]}>(
      readText(join(directory, 'intake.json')))
    if (!state || state.scope !== scope || !Array.isArray(state.entries)) continue
    return state.entries.flatMap(entry => {
      const source = entry.receipt?.source
      return source?.requestId && typeof source.text === 'string' && source.receivedAt
        ? [{requestId: source.requestId, text: source.text, at: source.receivedAt, ...source.context ? {context: source.context} : {}}] : []
    })
  }
  return undefined
}

function historyCounts(access: HistoryAccess, since?: string) {
  const streams = ownerHistoryStreams(access, since ? {since} : {})
  return {streams: streams.length, groupStreams: streams.filter(row => row.channel === 'group').length,
    messages: streams.reduce((sum, row) => sum + row.sources.length, 0),
    liaisonMessages: streams.find(row => row.channel === 'liaison')?.sources.length ?? 0}
}

/** 只读打开记忆库（verify 与 check 用；宿主可能正在运行）。库不存在时返回 undefined。 */
function readOnlyStore(root: string) {
  const file = join(root, 'ops', MEMORY_FOLDER, 'memory.db')
  if (!existsSync(file)) return undefined
  const db = new DatabaseSync(file, {readOnly: true})
  db.exec('PRAGMA busy_timeout=5000;')
  const get = (sql: string, ...params: (string | number | null)[]) => db.prepare(sql).get(...params) as Record<string, unknown> | undefined
  const all = (sql: string, ...params: (string | number | null)[]) => db.prepare(sql).all(...params) as Record<string, unknown>[]
  const str = (value: unknown) => typeof value === 'string' ? value : undefined
  const num = (value: unknown) => typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : 0
  return {
    close: () => db.close(),
    mode: () => (str(get(`SELECT value FROM meta WHERE key='mode'`)?.value) ?? 'legacy') as MemoryMode,
    progress: (key: string) => {
      const row = get('SELECT position, cutoff_at FROM progress WHERE cursor_key=?', key)
      return row ? {cursorKey: key, position: str(row.position)!, cutoffAt: str(row.cutoff_at)!, updatedAt: ''} : undefined
    },
    link: (legacyId: string, legacyVersion: string, kind: string) => get('SELECT fact_id, revision, fingerprint_id FROM legacy_ids WHERE legacy_id=? AND legacy_version=? AND kind=?',
      legacyId, legacyVersion, kind),
    latestOfLegacy: (legacyId: string) => {
      const ref = get(`SELECT fact_id FROM legacy_ids WHERE legacy_id=? AND kind='practice' ORDER BY revision DESC LIMIT 1`, legacyId)
      const factId = str(ref?.fact_id)
      return factId ? get('SELECT revision, status, forgotten_at FROM facts WHERE fact_id=? ORDER BY revision DESC LIMIT 1', factId) : undefined
    },
    grantActive: (shareId: string) => !!get(`SELECT 1 AS hit FROM grants WHERE legacy_share_id=? AND state='active'`, shareId),
    activeGrantIds: () => all(`SELECT DISTINCT legacy_share_id FROM grants WHERE state='active' AND legacy_share_id IS NOT NULL`).map(row => str(row.legacy_share_id)!),
    practiceIds: () => all(`SELECT DISTINCT legacy_id FROM legacy_ids WHERE kind='practice'`).map(row => str(row.legacy_id)!),
    pendingBackfill: () => num(get(`SELECT COUNT(*) AS n FROM sources WHERE backfill=1 AND state='pending'`)?.n),
    backfillSources: () => num(get(`SELECT COUNT(*) AS n FROM sources WHERE backfill=1`)?.n),
    backfillFacts: () => num(get(`SELECT COUNT(DISTINCT f.fact_id) AS n FROM facts f JOIN fact_sources fs ON fs.fact_id=f.fact_id AND fs.revision=f.revision
      JOIN sources s ON s.source_id=fs.source_id AND s.revision=fs.source_revision WHERE s.backfill=1 AND f.status='active' AND f.forgotten_at IS NULL`)?.n),
    practiceFacts: () => num(get(`SELECT COUNT(*) AS n FROM facts WHERE kind='practice' AND status='active' AND forgotten_at IS NULL`)?.n),
  }
}

export interface VerifyReport {
  aligned: boolean; missing: number; statusMismatch: number; extra: number; grantsMissing: number; grantsExtra: number; tombstonesMissing: number
  backfill: {state: 'none' | 'requested' | 'done'; sources: number; pending: number; facts: number}
  shadow: {compared: number; mismatched: number; oldOnly: number; newOnly: number}
}
type ReadOnly = NonNullable<ReturnType<typeof readOnlyStore>>
function verifyAgainst(store: ReadOnly, plan: LegacyPlan): VerifyReport {
  let missing = 0, statusMismatch = 0, extra = 0, grantsMissing = 0, grantsExtra = 0, tombstonesMissing = 0
  for (const step of plan.steps) {
    if (step.kind === 'tombstone') {
      if (!store.link(step.item.legacyId, `${step.item.origin}:${step.item.at}`, 'tombstone')) tombstonesMissing++
    } else if (step.kind === 'grant') {
      if (!store.link(step.item.legacyShareId, step.item.legacyVersion, 'grant') || !store.grantActive(step.item.legacyShareId)) grantsMissing++
    } else if (step.kind === 'practice') {
      const link = store.link(step.item.legacyId, step.item.legacyVersion, 'practice')
      // 主人在新库忘掉了这条做法：旧存储之后的新版本按设计迁不进来（忘记优先），不算没对齐。
      if (!link && store.latestOfLegacy(step.item.legacyId)?.forgotten_at) continue
      if (!link) { missing++; continue }
      if (step.desired === 'superseded') continue
      const latest = store.latestOfLegacy(step.item.legacyId)
      if (latest?.forgotten_at) continue
      if (latest?.status !== step.desired && !(latest?.status === 'superseded')) statusMismatch++
    } else if (step.kind === 'stop-if-linked' || step.kind === 'forget-if-linked') {
      const latest = store.latestOfLegacy(step.legacyId)
      if (latest && !latest.forgotten_at && latest.status === 'active') statusMismatch++
    }
  }
  for (const legacyId of store.practiceIds()) {
    if (plan.legacyPracticeIds.has(legacyId)) continue
    const latest = store.latestOfLegacy(legacyId)
    if (latest && !latest.forgotten_at && latest.status === 'active') extra++
  }
  for (const shareId of store.activeGrantIds()) if (!plan.liveShareIds.has(shareId)) grantsExtra++
  const request = readJson<BackfillRequest>(store.progress(MIGRATION_BACKFILL)?.position)
  const shadow = {compared: 0, mismatched: 0, oldOnly: 0, newOnly: 0, ...readJson<VerifyReport['shadow']>(store.progress(MIGRATION_SHADOW)?.position)}
  const backfill = {state: request?.state ?? 'none' as const, sources: store.backfillSources(), pending: store.pendingBackfill(), facts: store.backfillFacts()}
  return {aligned: !missing && !statusMismatch && !extra && !grantsMissing && !grantsExtra && !tombstonesMissing, missing, statusMismatch, extra,
    grantsMissing, grantsExtra, tombstonesMissing, backfill, shadow}
}

function backup(root: string, paths: LegacyPaths, manifest: string) {
  const target = join(root, 'ops', MEMORY_FOLDER, BACKUP_FOLDER, manifest)
  if (existsSync(join(target, 'complete'))) return target
  const temporary = target + '.tmp'
  rmSync(temporary, {recursive: true, force: true})
  mkdirSync(temporary, {recursive: true, mode: 0o700})
  for (const [name, path] of Object.entries(paths)) if (existsSync(path)) cpSync(path, join(temporary, name + '.json'))
  writeFileSync(join(temporary, 'complete'), manifest + '\n', {mode: 0o600})
  rmSync(target, {recursive: true, force: true})
  renameSync(temporary, target)
  return target
}
const backupExists = (root: string, manifest: string) => existsSync(join(root, 'ops', MEMORY_FOLDER, BACKUP_FOLDER, manifest, 'complete'))
function removeBackups(root: string) {
  rmSync(join(root, 'ops', MEMORY_FOLDER, BACKUP_FOLDER), {recursive: true, force: true})
}

/** 回退时写回：切到 memory 后主人在记忆页忘掉或更正的做法，按主人操作写进旧格式。收窄这类旧格式表达不了的只计数。 */
function writeBack(memory: PersonalMemoryService, paths: LegacyPaths, now: Date) {
  const store = memory.store!
  const raw = readText(paths.staff)
  if (raw === undefined) return {retired: 0, revised: 0, unrepresentable: 0}
  const db = parseLegacy<LegacyStaffState & {generations?: Record<string, number>}>(raw, '旧幕僚文件')
  const at = now.toISOString()
  let retired = 0, revised = 0, unrepresentable = 0
  const advance = (memoryRow: ExperienceMemory) => {
    if (!memoryRow.staffId) return
    db.generations ??= {}
    const key = workspaceFingerprint([memoryRow.staffId, memoryRow.workspaceId ?? null])
    db.generations[key] = (db.generations[key] ?? 0) + 1
  }
  const rejection = (row: ExperienceMemory) => ({audience: workspaceFingerprint([row.workspaceId ?? null, row.staffId ?? null]),
    key: workspaceFingerprint(experienceContentKey(row.text))})
  const snapshot = (row: ExperienceMemory) => {
    db.versions[row.id] ??= []
    db.versions[row.id]!.push({memory: structuredClone(row), dependencies: structuredClone(db.dependencies[row.id] ?? [])})
    row.version++
    row.at = at
    delete row.lastUsed
    delete row.lastDeliveredAt
    delete row.reviewNote
  }
  for (const row of db.memories) {
    if (row.status !== 'active' || !row.text) continue
    const ref = store.legacyFact(row.id)
    if (!ref) continue
    const latest = store.latestFact(ref.factId)
    if (!latest) continue
    if (store.factLimit(ref.factId)) unrepresentable++
    if (latest.forgotten) {
      const {audience, key} = rejection(row)
      snapshot(row)
      row.status = 'retired'
      row.maintenance = {action: 'retire', actor: 'owner', at, reason: '主人在记忆页忘掉了这条做法'}
      row.reason = row.maintenance.reason
      db.rejections[audience] = [...(db.rejections[audience] ?? []).filter(item => item !== key), key].slice(-200)
      db.shares = db.shares.filter(share => share.memoryId !== row.id)
      advance(row)
      retired++
      continue
    }
    const aliases = store.legacyAliases(latest.factId, latest.revision)
    if (latest.status === 'active' && !aliases.length && latest.text && latest.text !== row.text) {
      snapshot(row)
      row.text = latest.text
      row.source = 'owner'
      row.maintenance = {action: 'revise', actor: 'owner', at, reason: '主人在记忆页更正了这条做法'}
      row.reason = row.maintenance.reason
      const {audience, key} = rejection(row)
      if (db.rejections[audience]) db.rejections[audience] = db.rejections[audience]!.filter(item => item !== key)
      db.shares = db.shares.filter(share => share.memoryId !== row.id)
      advance(row)
      revised++
    }
  }
  if (retired || revised) {
    const temporary = `${paths.staff}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temporary, JSON.stringify(db) + '\n', {flag: 'wx', mode: 0o600})
    renameSync(temporary, paths.staff)
  }
  return {retired, revised, unrepresentable}
}

function disableRecall(chiefHome: string | undefined): boolean {
  if (!chiefHome) return false
  const file = join(chiefHome, 'config.json')
  const raw = readText(file)
  const config = readJson<Record<string, unknown>>(raw)
  if (!config) return false
  if (config.personalMemory === false) return true
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporary, JSON.stringify({...config, personalMemory: false}, null, 2) + '\n', {flag: 'wx', mode: 0o600})
  renameSync(temporary, file)
  return true
}

function openMemory(root: string, now: () => Date): PersonalMemoryService {
  const memory = createPersonalMemory({root, model: () => undefined, paused: true, now})
  if (!memory.store) {
    const reason = memory.diagnostics().reason
    memory.close()
    throw new Error(`个人记忆库打不开（${reason ?? 'unknown'}），迁移已停止`)
  }
  return memory
}

/**
 * `superhub memory-migrate` 的实现。apply / finish / rollback 拿脑写锁（宿主必须先停）；check / verify 只读。
 * 返回值只有计数、标识和阶段，不含任何正文。
 */
export function memoryMigrate(brain: string, command: MigrateCommand, options: MigrateOptions = {}) {
  const root = realpathSync(brain)
  const scope = workspaceScope(root)
  const now = options.now ?? (() => new Date())
  const checkpoint = options.checkpoint ?? (() => {})
  const paths = legacyPaths(root, scope)
  const receipts = liaisonReceipts(options.chiefHome, scope, root)
  const access = () => diskHistory(root, scope, () => receipts ?? [])

  if (command.action === 'check' || command.action === 'verify') {
    const files = readLegacyFiles(paths)
    const manifest = manifestId(files)
    const store = readOnlyStore(root)
    try {
      const stage = readJson<MigrationStage>(store?.progress(MIGRATION_STAGE)?.position)
      const importedAt = stage?.startedAt ?? now().toISOString()
      const plan = planLegacyImport(parseStaffState(files.staff), {now: now(), importedAt})
      const base = {manifest, stage: stage?.stage ?? 'none', appliedManifest: stage?.manifest, mode: store?.mode() ?? 'legacy'}
      if (command.action === 'check') {
        return {...base, experience: plan.counts, learning: learningCounts(files.learning), library: libraryCounts(files.library),
          history: {...historyCounts(access(), options.since), liaisonReceipts: receipts ? 'read' : 'unavailable'}}
      }
      if (!store || !stage) return {...base, aligned: false, reason: '还没有执行 --apply'}
      return {...base, ...verifyAgainst(store, plan)}
    } finally { store?.close() }
  }

  const unlock = acquireLock(root, true)
  let memory: PersonalMemoryService | undefined
  try {
    // 写命令在拿到脑写锁之后才读旧文件，清单标识与之后导入的是同一份内容。
    const files = readLegacyFiles(paths)
    const manifest = manifestId(files)
    // 还没迁移过的脑：收尾和回退不为此新建记忆库（打开会生成空库和密钥）。回退只需关掉召回。
    if (command.action !== 'apply' && !existsSync(join(root, 'ops', MEMORY_FOLDER, 'memory.db'))) {
      if (command.action === 'finish') throw new Error('没有已完成的导入，请先 --apply')
      return {stage: 'none', mode: 'legacy', personalMemoryDisabled: options.keepRecall ? false : disableRecall(options.chiefHome)}
    }
    memory = openMemory(root, now)
    const stage = migrationStage(memory)
    if (command.action === 'apply') {
      if (stage && stage.stage !== 'rolled-back' && stage.manifest !== command.manifest) {
        throw new Error('已有一次迁移在进行（清单标识不同），请用 --apply 时的标识继续（--verify 输出的 appliedManifest），或先 --rollback')
      }
      const resuming = !!stage && stage.stage !== 'rolled-back' && stage.manifest === command.manifest
      if (!resuming && command.manifest !== manifest) throw new Error('旧数据在预检之后变了，请重新 --check 拿新的清单标识')
      if (stage?.stage === 'finished' || stage?.stage === 'finishing') return {manifest: stage.manifest, stage: stage.stage, mode: memory.mode()}
      const startedAt = resuming ? stage!.startedAt : now().toISOString()
      if (!resuming) setStage(memory, {manifest: command.manifest, stage: 'applying', startedAt})
      checkpoint('stage')
      if (!backupExists(root, command.manifest)) {
        if (resuming && stage!.stage !== 'applying') throw new Error('迁移备份缺失，请先 --rollback 再重新迁移')
        backup(root, paths, command.manifest)
      }
      checkpoint('backup')
      const plan = planLegacyImport(parseStaffState(files.staff), {now: now(), importedAt: startedAt})
      const synced = syncLegacyPractices(memory, plan)
      memory.setProgress({cursorKey: MIGRATION_SYNC, position: sha256(files.staff ?? ''), cutoffAt: startedAt})
      checkpoint('imported')
      if (!backfillRequest(memory)) {
        memory.setProgress({cursorKey: MIGRATION_BACKFILL, position: JSON.stringify({manifest: command.manifest, state: 'requested',
          ...options.since ? {since: options.since} : {}} satisfies BackfillRequest), cutoffAt: now().toISOString()})
      }
      checkpoint('backfill')
      if (memory.mode() === 'legacy') {
        const result = memory.setMode({requestId: `migrate-both:${command.manifest}:${memory.diagnostics().epoch}`, mode: 'both', expectedEpoch: memory.diagnostics().epoch})
        if (!result.ok) throw new Error('切到并行比对档失败：' + result.reason)
      }
      setStage(memory, {manifest: command.manifest, stage: 'applied', startedAt})
      return {manifest: command.manifest, stage: 'applied', mode: memory.mode(), experience: plan.counts, synced,
        history: historyCounts(access(), backfillRequest(memory)?.since), backfill: backfillRequest(memory)?.state}
    }

    if (command.action === 'finish') {
      if (!stage || stage.stage === 'rolled-back' || stage.stage === 'applying') throw new Error('没有已完成的导入，请先 --apply')
      if (command.manifest && stage.manifest !== command.manifest) {
        throw new Error('清单标识与 --apply 时的不一致。收尾用 --apply 时的标识（--verify 输出的 appliedManifest），或不带标识直接 --finish')
      }
      if (stage.stage !== 'finished') {
        if (stage.stage === 'applied') {
          const plan = planLegacyImport(parseStaffState(files.staff), {now: now(), importedAt: stage.startedAt})
          syncLegacyPractices(memory, plan)
          memory.setProgress({cursorKey: MIGRATION_SYNC, position: sha256(files.staff ?? ''), cutoffAt: stage.startedAt})
          memory.store!.close()
          memory.close()
          memory = undefined
          const store = readOnlyStore(root)!
          let report: VerifyReport
          try { report = verifyAgainst(store, plan) } finally { store.close() }
          if (!report.aligned) throw new Error(`新库与旧数据还没对齐（缺 ${report.missing}、状态不符 ${report.statusMismatch}、多出 ${report.extra}），没有切换`)
          if (report.backfill.state !== 'done' || report.backfill.pending) {
            throw new Error(`历史回填还没完成（待抽 ${report.backfill.pending}），请确认个人记忆已打开，启动宿主等它跑完再 --finish`)
          }
          memory = openMemory(root, now)
          const live = memory
          checkpoint('verified')
          live.store!.tx(() => {
            if (live.mode() !== 'memory') live.store!.setMode('memory')
            setStage(live, {...stage, stage: 'finishing', switchedAt: now().toISOString()})
          })
        }
        checkpoint('switched')
        const library = retireLibraryCandidates(paths.library)
        checkpoint('library')
        removeBackups(root)
        setStage(memory, {...migrationStage(memory)!, stage: 'finished', finishedAt: now().toISOString()})
        return {manifest: stage.manifest, stage: 'finished', mode: memory.mode(), libraryCandidatesRetired: library, backupRemoved: true}
      }
      return {manifest: stage.manifest, stage: 'finished', mode: memory.mode(), backupRemoved: !existsSync(join(root, 'ops', MEMORY_FOLDER, BACKUP_FOLDER))}
    }

    // rollback
    const mode = memory.mode()
    let written = {retired: 0, revised: 0, unrepresentable: 0}
    if (mode === 'memory') {
      // 先把切换后在新库的主人操作写回旧格式，并让新库映射跟上，再切回旧选择器。
      written = writeBack(memory, paths, now())
      if (stage) syncLegacyPractices(memory, planLegacyImport(parseStaffState(readText(paths.staff)), {now: now(), importedAt: stage.startedAt}))
    }
    checkpoint('written-back')
    if (mode !== 'legacy') {
      const result = memory.setMode({requestId: `migrate-legacy:${memory.diagnostics().epoch}`, mode: 'legacy', expectedEpoch: memory.diagnostics().epoch})
      if (!result.ok) throw new Error('切回旧选择器失败：' + result.reason)
    }
    const recallOff = options.keepRecall ? false : disableRecall(options.chiefHome)
    if (stage) setStage(memory, {...stage, stage: 'rolled-back', rolledBackAt: now().toISOString()})
    return {manifest: stage?.manifest, stage: 'rolled-back', mode: memory.mode(), writtenBack: written, personalMemoryDisabled: recallOff}
  } finally {
    memory?.close()
    unlock()
  }
}
