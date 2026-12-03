/**
 * 主人控制个人记忆（子任务 ③）的共用写服务：记忆页（HTTP）和接口人的 chief_memory 走同一套校验和回执。
 * 这里只做入口层的核对（字段、名册、工作区、收窄/放宽方向），存储、版本号、代次和授权复核都在 ② 的服务里。
 * 规则见 .trellis/tasks/12-03-memory-owner-controls/design.md。
 */
import {
  mergeMemoryRefs, personalKind, principalKey, samePrincipal, type MemoryControlTarget, type MemoryExecutor, type MemoryKind,
  type MemoryListItem, type MemoryOwnerAuthority, type MemoryPageAction, type MemoryPrincipal, type MemoryReadAccess, type MemoryRef,
  type MemoryResult,
} from '../core/personal-memory.ts'
import type { PersonalMemoryService } from './personal-memory.ts'

/** 记忆服务里入口层用到的部分。 */
export type MemoryControlPort = Pick<PersonalMemoryService, 'item' | 'list' | 'source' | 'forgotten' | 'write' | 'forget' | 'rememberAgain'
  | 'changeScope' | 'diagnostics' | 'pageProof' | 'usable' | 'recordToolUse'>

export interface MemoryDirectoryMember { id: string; name: string; kind: MemoryExecutor }
/** 本脑的工作区和各区名册（成员以稳定 ID 为准，不含接口人）。 */
export interface MemoryDirectory {
  workspaces(): readonly { id: string; name: string; archived: boolean }[]
  members(workspaceId: string): readonly MemoryDirectoryMember[]
}

export class MemoryControlError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 503, message: string) { super(message); this.name = 'MemoryControlError' }
}
const fail = (status: 400 | 404 | 409 | 503, message: string): never => { throw new MemoryControlError(status, message) }

export const MEMORY_TEXT_LIMIT = 500
export const MEMORY_UNAVAILABLE = '记忆服务暂时不可用，已保存的不受影响，请稍后重试。'
export const CODING_MEMBER_REFUSAL = '这类成员（Codex、Claude Code）不使用个人私事，不需要放宽。'
export const MEMORY_KIND_LABEL: Record<MemoryKind, string> = { self: '自述', preference: '偏好', state: '状态', practice: '做法' }

export type MemoryOperation =
  | { action: 'remember'; text: string; kind?: MemoryKind; workspaceId?: string }
  | { action: 'correct'; factId: string; expectedRevision: number; text: string }
  | { action: 'forget'; target: MemoryControlTarget }
  | { action: 'remember_again'; fingerprintId: string }
  | { action: 'restrict'; target: MemoryControlTarget; expectedEpoch: number; only?: MemoryPrincipal[]; exclude?: MemoryPrincipal[] }
  | { action: 'unrestrict'; target: { factId: string; expectedRevision: number }; expectedEpoch: number; exclude?: MemoryPrincipal[]; clearOnly?: boolean }
  | { action: 'assign_workspace'; target: MemoryControlTarget; expectedEpoch: number; workspaceId: string }
export type MemoryAction = MemoryOperation['action']
export const MEMORY_ACTIONS: readonly MemoryAction[] = ['remember', 'correct', 'forget', 'remember_again', 'restrict', 'unrestrict', 'assign_workspace']

/** 操作回执：只有 ID、版本和代次，不含正文。 */
export interface MemoryReceipt {
  action: MemoryAction; epoch: number; replayed?: true
  factId?: string; revision?: number; fingerprintId?: string
  /** 这次操作读到或改动的记忆版本（群里盖章用）。 */
  refs: MemoryRef[]
}

/** 页面凭据绑定的动作。 */
export function memoryPageAction(action: MemoryAction): MemoryPageAction {
  if (action === 'remember' || action === 'correct') return 'write'
  if (action === 'forget') return 'forget'
  if (action === 'remember_again') return 'remember-again'
  return 'scope'
}

// ---------- 名册 ----------

export interface MemoryMemberView { id: string; name: string; kind: MemoryExecutor; workspaceIds: string[] }
/** 全脑名册：同一位成员在多个区里只列一次。 */
export function memoryMembers(directory: MemoryDirectory): MemoryMemberView[] {
  const byId = new Map<string, MemoryMemberView>()
  for (const space of directory.workspaces()) {
    let members: readonly MemoryDirectoryMember[] = []
    try { members = directory.members(space.id) } catch { members = [] }
    for (const member of members) {
      const known = byId.get(member.id)
      if (known) { if (!known.workspaceIds.includes(space.id)) known.workspaceIds.push(space.id) }
      else byId.set(member.id, { id: member.id, name: member.name, kind: member.kind, workspaceIds: [space.id] })
    }
  }
  return [...byId.values()]
}

const LIAISON_NAME = '接口人'
export function principalName(principal: MemoryPrincipal, members: readonly MemoryMemberView[]): string {
  if (principal.kind === 'liaison') return LIAISON_NAME
  return members.find(member => member.id === principal.staffId)?.name ?? '已不在名册的成员'
}
export function workspaceName(workspaceId: string | undefined, directory: MemoryDirectory): string {
  if (!workspaceId) return '私聊'
  return directory.workspaces().find(space => space.id === workspaceId)?.name ?? '已删除的工作区'
}

/** “现在谁能用”的一句话。个人私事不给 Codex / Claude Code，这句话里也不提它们。 */
export function readersLabel(item: MemoryListItem, directory: MemoryDirectory, members: readonly MemoryMemberView[] = memoryMembers(directory)): string {
  const names = (list: readonly MemoryPrincipal[]) => [...new Set(list.map(principal => principalName(principal, members)))].join('、')
  const only = item.readers.only
  if (only) return only.length ? `只有${names(only)}能用` : '目前谁都不能用'
  const parts: string[] = []
  if (item.readers.liaison) parts.push(LIAISON_NAME)
  if (item.readers.workspaceMembers) parts.push(`「${workspaceName(item.readers.workspaceMembers, directory)}」的${personalKind(item.kind) ? ' DSH ' : ''}成员`)
  if (item.readers.grants.length) parts.push(names(item.readers.grants))
  const staffExcluded = item.readers.excluded.filter(principal => principal.kind === 'staff')
  if (!parts.length) return '目前谁都不能用'
  return parts.join('和') + '能用' + (staffExcluded.length && item.readers.workspaceMembers ? `（不含${names(staffExcluded)}）` : '')
}

/** 页面和工具里共用的条目视图：在列表项上补名字和一句话说明。 */
export function memoryItemView(item: MemoryListItem, directory: MemoryDirectory, members: readonly MemoryMemberView[] = memoryMembers(directory)) {
  return { ...item, workspaceName: workspaceName(item.workspaceId, directory), readersLabel: readersLabel(item, directory, members),
    ...item.limit && { limitNames: {
      ...item.limit.only && { only: item.limit.only.map(principal => ({ key: principalKey(principal), name: principalName(principal, members) })) },
      ...item.limit.exclude && { exclude: item.limit.exclude.map(principal => ({ key: principalKey(principal), name: principalName(principal, members) })) },
    } } }
}
export type MemoryItemView = ReturnType<typeof memoryItemView>

// ---------- 校验 ----------

function memoryText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return fail(400, '请填写要记住的内容。')
  if ([...value.trim()].length > MEMORY_TEXT_LIMIT) return fail(400, `记忆内容不能超过 ${MEMORY_TEXT_LIMIT} 字。`)
  return value.trim()
}
function liveWorkspace(directory: MemoryDirectory, workspaceId: string) {
  const space = directory.workspaces().find(row => row.id === workspaceId)
  if (!space) return fail(404, '找不到这个工作区。')
  if (space.archived) return fail(409, `「${space.name}」已归档，请先在工作区页恢复。`)
  return space
}
/** only / exclude 里的成员必须在本脑名册里；接口人另算。 */
function knownPrincipals(list: readonly MemoryPrincipal[] | undefined, members: readonly MemoryMemberView[]) {
  for (const principal of list ?? []) {
    if (principal.kind === 'liaison') continue
    if (principal.kind !== 'staff' || !members.some(member => member.id === principal.staffId)) fail(400, '名册里没有这位成员。')
  }
}
const within = (left: readonly MemoryPrincipal[], right: readonly MemoryPrincipal[]) => left.every(p => right.some(q => samePrincipal(p, q)))

/**
 * 目标的当前版本。版本对不上或已经不在时返回 undefined，交给服务判定：同号重放照样拿到原回执，
 * 否则服务返回 404 / 409。入口层的额外核对只在拿到当前版本时做。
 */
function present(memory: MemoryControlPort, access: MemoryReadAccess, factId: string, expectedRevision: number): MemoryListItem | undefined {
  if (typeof factId !== 'string' || !factId) return fail(400, '请指定是哪一条记忆。')
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return fail(400, '请带上这条记忆的版本号。')
  const item = memory.item(factId, access)
  return item && item.status === 'active' && item.revision === expectedRevision ? item : undefined
}
function settled<T>(result: MemoryResult<T>): { value: T; replayed?: true } {
  if (!result.ok) return fail(result.status, result.reason)
  return { value: result.value, ...result.replayed && { replayed: true as const } }
}

/**
 * 执行一次主人操作。`authority` 由入口生成（页面：路由签发的凭据；聊天：宿主核实的本轮主人原话）；
 * `access` 是同一入口的读取身份，用来核对目标（页面看全部，聊天按接口人这一轮的读者）。
 */
export async function applyMemoryOperation(memory: MemoryControlPort, directory: MemoryDirectory, requestId: string,
  operation: MemoryOperation, authority: MemoryOwnerAuthority, access: MemoryReadAccess): Promise<MemoryReceipt> {
  if (!memory.diagnostics().available) fail(503, MEMORY_UNAVAILABLE)
  const members = memoryMembers(directory)
  switch (operation.action) {
    case 'remember': {
      const text = memoryText(operation.text)
      if (operation.kind !== undefined && !['self', 'preference', 'state'].includes(operation.kind)) fail(400, '只能登记自述、偏好或状态。')
      if (operation.workspaceId !== undefined) liveWorkspace(directory, operation.workspaceId)
      const { value, replayed } = settled(await memory.write({ requestId, authority, text, ...operation.kind && { kind: operation.kind },
        ...operation.workspaceId && { workspaceId: operation.workspaceId } }))
      const ref = { factId: value.factId, revision: value.revision }
      return { action: 'remember', epoch: value.epoch, ...replayed && { replayed }, ...ref, refs: [ref] }
    }
    case 'correct': {
      const text = memoryText(operation.text)
      const item = present(memory, access, operation.factId, operation.expectedRevision)
      if (item && !personalKind(item.kind)) fail(409, '工作做法不在这里更正。')
      const { value, replayed } = settled(await memory.write({ requestId, authority, text,
        replaces: { factId: operation.factId, expectedRevision: operation.expectedRevision } }))
      const ref = { factId: value.factId, revision: value.revision }
      return { action: 'correct', epoch: value.epoch, ...replayed && { replayed }, ...ref,
        refs: mergeMemoryRefs([{ factId: operation.factId, revision: operation.expectedRevision }, ref]) }
    }
    case 'forget': {
      const target = operation.target
      if ('factId' in target) present(memory, access, target.factId, target.expectedRevision)
      const ref = 'factId' in target ? { factId: target.factId, revision: target.expectedRevision } : undefined
      const { value, replayed } = settled(memory.forget({ requestId, authority, ...target }))
      return { action: 'forget', epoch: value.epoch, ...replayed && { replayed }, fingerprintId: value.fingerprintId,
        ...value.factId && { factId: value.factId }, refs: ref ? [ref] : [] }
    }
    case 'remember_again': {
      if (typeof operation.fingerprintId !== 'string' || !operation.fingerprintId) fail(400, '请选择要重新记住的那一条。')
      const { value, replayed } = settled(memory.rememberAgain({ requestId, authority, fingerprintId: operation.fingerprintId }))
      return { action: 'remember_again', epoch: value.epoch, ...replayed && { replayed }, fingerprintId: value.fingerprintId, refs: [] }
    }
    case 'restrict': {
      const only = operation.only, exclude = operation.exclude
      if (!only?.length && !exclude?.length) fail(400, '请指定只给谁，或排除谁。')
      knownPrincipals(only, members)
      knownPrincipals(exclude, members)
      const target = operation.target
      const item = 'factId' in target ? present(memory, access, target.factId, target.expectedRevision) : undefined
      // 已经“只给”几个人时，再给的名单里多出来的人就是在放宽。
      if (item?.limit?.only && only?.length && !within(only, item.limit.only)) fail(400, '这是在放宽范围，请改用“撤销限制”。')
      const { value, replayed } = settled(memory.changeScope({ requestId, authority, ...target, expectedEpoch: operation.expectedEpoch,
        narrow: { ...only?.length && { only }, ...exclude?.length && { exclude } } }))
      const ref = 'factId' in target ? { factId: target.factId, revision: target.expectedRevision } : undefined
      return { action: 'restrict', epoch: value.epoch, ...replayed && { replayed }, ...ref, refs: ref ? [ref] : [] }
    }
    case 'unrestrict': {
      const exclude = operation.exclude ?? []
      if (!exclude.length && !operation.clearOnly) fail(400, '请指定要撤销的那一项限制。')
      for (const principal of exclude) {
        if (principal.kind !== 'staff') continue
        const member = members.find(row => row.id === principal.staffId)
        if (member && member.kind !== 'dsh') fail(400, CODING_MEMBER_REFUSAL)
      }
      knownPrincipals(exclude, members)
      const target = operation.target
      const item = present(memory, access, target.factId, target.expectedRevision)
      if (item && exclude.some(principal => !item.limit?.exclude?.some(other => samePrincipal(principal, other)))) fail(400, '这位成员本来就没有被排除。')
      if (item && operation.clearOnly && !item.limit?.only) fail(400, '这条记忆没有“只给”的限制。')
      // 撤销“只给”：把名单上的人全部撤掉（服务按“撤销这项限制”处理）。拿不到当前版本时用回执重放的同一份请求体。
      const onlyKeys = operation.clearOnly ? item?.limit?.only ?? [] : []
      const { value, replayed } = settled(memory.changeScope({ requestId, authority, ...target, expectedEpoch: operation.expectedEpoch,
        widen: { ...exclude.length && { exclude }, ...onlyKeys.length && { only: onlyKeys } } }))
      const ref = { factId: target.factId, revision: target.expectedRevision }
      return { action: 'unrestrict', epoch: value.epoch, ...replayed && { replayed }, ...ref, refs: [ref] }
    }
    case 'assign_workspace': {
      const space = liveWorkspace(directory, operation.workspaceId)
      const target = operation.target
      const item = 'factId' in target ? present(memory, access, target.factId, target.expectedRevision) : undefined
      if (item?.workspaceId) fail(409, '这件事已经归在一个工作区里；要给别的区用，请在那个区里重新说一次。')
      if (item && !personalKind(item.kind)) fail(409, '工作做法不在这里归区。')
      const { value, replayed } = settled(memory.changeScope({ requestId, authority, ...target, expectedEpoch: operation.expectedEpoch,
        assignWorkspace: space.id }))
      const ref = 'factId' in target ? { factId: target.factId, revision: target.expectedRevision } : undefined
      return { action: 'assign_workspace', epoch: value.epoch, ...replayed && { replayed }, ...ref, refs: ref ? [ref] : [] }
    }
    default: return fail(400, '不认识的记忆操作。')
  }
}

/** HTTP 和工具参数里的成员编码：'liaison' 或 'staff:<id>'。 */
export function principalsFrom(value: unknown): MemoryPrincipal[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length > 50) return fail(400, '成员名单不对。')
  return value.map(key => {
    if (key === 'liaison') return { kind: 'liaison' as const }
    if (typeof key === 'string' && /^staff:[^\s]{1,160}$/.test(key)) return { kind: 'staff' as const, staffId: key.slice(6) }
    return fail(400, '成员名单不对。')
  })
}
