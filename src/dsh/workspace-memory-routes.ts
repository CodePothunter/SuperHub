/**
 * 记忆页接口（子任务 ③）：`GET /chief/api/v2/memory`、`GET /chief/api/v2/memory/<factId>/source`、`POST /chief/api/v2/memory`。
 * 只给已登录的主人（owner === true）。页面操作凭据只在这里由登录会话签发，请求体里的 authority 一律不认。
 * 写操作经 workspace-memory-control.ts 的共用写服务，和接口人的 chief_memory 同一套校验。
 */
import type { MemoryKind, MemoryReadAccess } from '../core/personal-memory.ts'
import { json, type Route } from './http.ts'
import { workspaceError } from './superhub-goals.ts'
import {
  MEMORY_ACTIONS, MEMORY_UNAVAILABLE, MemoryControlError, applyMemoryOperation, memoryItemView, memoryMembers, memoryPageAction, principalsFrom,
  type MemoryAction, type MemoryControlPort, type MemoryDirectory, type MemoryOperation,
} from './workspace-memory-control.ts'

export const MEMORY_PAGE_SIZE = 30
const REQUEST_ID = /^[a-zA-Z0-9_-]{1,128}$/

export interface WorkspaceMemoryRouteOptions {
  scope: string
  memory: MemoryControlPort
  directory: MemoryDirectory
}

const text = (value: unknown, label: string) => typeof value === 'string' && value.trim() && value.length <= 200 ? value : workspaceError(400, '请提供有效的' + label)
const integer = (value: unknown, label: string) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : workspaceError(400, '请提供有效的' + label)

/** 把请求体读成一次操作；字段不全返回 400。 */
export function memoryOperationFrom(body: Record<string, unknown>): MemoryOperation {
  const action = body.action as MemoryAction
  if (!MEMORY_ACTIONS.includes(action)) return workspaceError(400, '不认识的记忆操作')
  const fact = () => ({ factId: text(body.factId, '记忆标识'), expectedRevision: integer(body.expectedRevision, '记忆版本') })
  const epoch = () => integer(body.expectedEpoch, '权限代次')
  const words = () => typeof body.text === 'string' ? body.text : workspaceError(400, '请填写要记住的内容')
  switch (action) {
    case 'remember': {
      const kind = body.kind === undefined ? undefined : body.kind as MemoryKind
      return { action, text: words(), ...kind && { kind }, ...body.workspaceId !== undefined && { workspaceId: text(body.workspaceId, '工作区') } }
    }
    case 'correct': return { action, ...fact(), text: words() }
    case 'forget': return { action, target: fact() }
    case 'remember_again': return { action, fingerprintId: text(body.fingerprintId, '忘记标记') }
    case 'restrict': {
      const only = principalsFrom(body.only), exclude = principalsFrom(body.exclude)
      return { action, target: fact(), expectedEpoch: epoch(), ...only && { only }, ...exclude && { exclude } }
    }
    case 'unrestrict': {
      const exclude = principalsFrom(body.exclude)
      if (body.clearOnly !== undefined && typeof body.clearOnly !== 'boolean') return workspaceError(400, '请选择要撤销的限制')
      return { action, target: fact(), expectedEpoch: epoch(), ...exclude && { exclude }, ...body.clearOnly === true && { clearOnly: true } }
    }
    case 'assign_workspace': return { action, target: fact(), expectedEpoch: epoch(), workspaceId: text(body.workspaceId, '工作区') }
  }
}

export function workspaceMemoryRoutes({ scope, memory, directory }: WorkspaceMemoryRouteOptions): Route {
  const readAccess = (): MemoryReadAccess => ({ kind: 'owner-page', proof: memory.pageProof('read') })
  return async ({ method, seg, url, body, owner }, res) => {
    if (seg[0] !== 'v2' || seg[1] !== 'memory') return false
    if (owner !== true) return workspaceError(403, '需要主人权限才能查看或修改记忆')
    if (url.searchParams.get('scope') !== scope || body.scope !== undefined && body.scope !== scope) {
      return workspaceError(409, '第二大脑已切换，请重新打开')
    }
    if (!memory.diagnostics().available) return workspaceError(503, MEMORY_UNAVAILABLE)
    const ok = (data: object) => { json(res, 200, { scope, ...data }); return true }

    if (method === 'GET' && seg.length === 2) {
      const filter = url.searchParams.get('workspace')
      const cursor = url.searchParams.get('cursor') ?? undefined
      if (cursor !== undefined && !/^\d{1,18}$/.test(cursor)) return workspaceError(400, '请提供有效的翻页位置')
      const workspaceId = filter === null || filter === 'all' ? undefined : filter === 'private' ? null : filter
      const access = readAccess()
      const page = memory.list({ ...workspaceId !== undefined && { workspaceId }, ...cursor && { cursor }, limit: MEMORY_PAGE_SIZE }, access)
      const members = memoryMembers(directory)
      const forgotten = cursor ? [] : memory.forgotten({ limit: 50 }, access).items
      return ok({ items: page.items.map(item => memoryItemView(item, directory, members)), ...page.next && { next: page.next }, epoch: page.epoch,
        workspaces: directory.workspaces().map(({ id, name, archived }) => ({ id, name, archived })), members, forgotten })
    }
    if (method === 'GET' && seg.length === 4 && seg[3] === 'source') {
      const factId = seg[2]!
      const revisionText = url.searchParams.get('revision')
      const revision = revisionText === null ? undefined : Number(revisionText)
      if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) return workspaceError(400, '请提供有效的记忆版本')
      const result = await memory.source(factId, readAccess(), revision)
      if (!result.ok) return workspaceError(404, '没有这条记忆')
      const originals = result.value.originals
      // 有原话出处但都已删除或改稿：原话已不在。页面登记的记忆本来就没有聊天原话。
      if (originals.length && !originals.some(original => original.current)) return workspaceError(404, '原话已不在')
      return ok({ factId, originals: originals.filter(original => original.current) })
    }
    if (method === 'POST' && seg.length === 2) {
      const id = body.requestId
      if (typeof id !== 'string' || !REQUEST_ID.test(id)) return workspaceError(400, '请提供有效的请求标识')
      if (body.authority !== undefined) return workspaceError(400, '页面操作的授权来自登录会话，不接受请求里的授权')
      const operation = memoryOperationFrom(body)
      const requestId = 'page:' + id
      // 凭据只在这里、按本次动作和请求号签发；服务提交前独立核对。
      const authority = { kind: 'owner-page' as const, proof: memory.pageProof(memoryPageAction(operation.action), requestId) }
      const access = readAccess()
      let receipt
      try { receipt = await applyMemoryOperation(memory, directory, requestId, operation, authority, access) }
      catch (error) {
        if (error instanceof MemoryControlError) return workspaceError(error.status, error.message)
        throw error
      }
      const { refs: _refs, ...shown } = receipt
      const item = receipt.factId ? memory.item(receipt.factId, access) : undefined
      // 条目正文只在当前仍有效时附带（忘记、被替代后重放只给回执）。
      return ok({ receipt: shown, epoch: receipt.epoch, ...item && item.status === 'active' && { item: memoryItemView(item, directory) } })
    }
    return workspaceError(404, '找不到这项记忆操作')
  }
}
