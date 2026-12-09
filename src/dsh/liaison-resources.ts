import type { IntakeContext } from '../core/superhub-intake.ts'
import { ORDER_ACTIONS, type V2Delegation, type V2Session, type V2Workspace } from '../core/workspace-v2.ts'
import type { SessionEventLike } from './ports.ts'
import { nativeOwnerMessages } from './superhub.ts'
import { workspaceError, workspaceFingerprint } from './superhub-goals.ts'
import type { workspaceV2Routes } from './workspace-v2.ts'
import { mutationKey, type WorkspaceV2Store } from './workspace-v2-store.ts'

export const RESOURCE_STATES = ['accepted', 'active', 'waiting', 'paused', 'done', 'closed', 'open'] as const
type Kind = 'order' | 'session'
type ActionGuide = {label: string; parameters?: Readonly<Record<string, string>>; revision?: string}
type ResourceAccess = Partial<Pick<ReturnType<typeof workspaceV2Routes>, 'orderAction' | 'sessionAction' | 'sessionActions'>>
export interface ResourceRef { workspaceId: string; kind: Kind; id: string; ref: string }
export type ResourceTarget = Omit<ResourceRef, 'ref'>
export interface ResourceView extends ResourceRef {
  title: string
  workspace: string
  state: string
  stateLabel: string
  version: number
  actions: string[]
  actionGuide: Record<string, ActionGuide>
  createdAt: string
  paused?: true
  promise?: string
  owner?: string
  sessionId?: string
  orderIds?: string[]
  scheduled?: true
}

const orderStateLabel = {accepted:'已接手', active:'执行中', waiting:'等待中', closed:'已取消', done:'已完成'}

function resource(store: WorkspaceV2Store, space: V2Workspace, kind: Kind, item: V2Delegation | V2Session,
  state: string, stateLabel: string, version: number, actionGuide: Record<string, ActionGuide>,
  extra: Partial<ResourceView>, binding: unknown): ResourceView {
  const ref = 'ref-' + workspaceFingerprint([store.scope, space.id, kind, item.id, version, state, item.title, actionGuide, binding]).slice(0, 24)
  return {kind, workspaceId: space.id, workspace: space.name, id:item.id, title:item.title, state, stateLabel, createdAt:item.createdAt,
    version, ref, actions:Object.keys(actionGuide), actionGuide, ...extra}
}

function orderResource(store: WorkspaceV2Store, space: V2Workspace, order: V2Delegation) {
  const schedule = store.activeOrderSchedule(order)
  const actions = Object.fromEntries(store.orderActions(order).map(action => [action,ORDER_ACTIONS[action]]))
  return resource(store, space, 'order', order, order.status, order.paused ? '已暂停' : orderStateLabel[order.status],
    order.generation, actions, {sessionId:order.sessionId, owner:order.owner, promise:order.promise.slice(0, 300),
      ...(order.paused && {paused:true}), ...(schedule && {scheduled:true})}, [order.sessionId, schedule ?? null])
}

function sessionResource(store: WorkspaceV2Store, space: V2Workspace, session: V2Session, access: ResourceAccess) {
  const orderIds = session.delegationIds.filter(id => !store.deletedReason(space.id, session.id, id))
  return resource(store, space, 'session', session, session.closed ? 'closed' : 'open', session.closed ? '已关闭' : '开放中',
    session.lifecycleVersion ?? 0, access.sessionActions?.(session) ?? {}, {orderIds}, [store.assertActiveTrace(session), orderIds])
}

function currentResource(store: WorkspaceV2Store, ref: ResourceTarget, access: ResourceAccess) {
  const space = store.workspace(ref.workspaceId)
  return ref.kind === 'session' ? sessionResource(store, space, store.session(space.id, ref.id), access)
    : orderResource(store, space, store.delegation(space.id, ref.id))
}

interface Lookup {
  query?: string
  kind?: Kind
  state?: string
  offset: number
  context?: IntakeContext
  workspaceId?: string
  anchors?: readonly ResourceTarget[]
}

const searchable = (value: string) => value.normalize('NFKC').trim().toLocaleLowerCase()
const same = (a: ResourceTarget, b: ResourceTarget) => a.kind === b.kind && a.workspaceId === b.workspaceId && a.id === b.id

export function inspectResources(store: WorkspaceV2Store, lookup: Lookup, access: ResourceAccess) {
  const scope = lookup.context?.surface === 'workspace' ? lookup.context.selectedId : undefined
  if (scope && lookup.workspaceId && scope !== lookup.workspaceId) return workspaceError(409, '请求的对象不在本轮工作区')
  const workspaceId = scope ?? lookup.workspaceId
  const spaces = workspaceId ? [store.workspace(workspaceId)] : store.list()
  const query = searchable(lookup.query ?? '')
  const focus = store.focus(lookup.context, true)
  if (!query && !lookup.anchors && (lookup.context?.workOrderId && !focus?.order || lookup.context?.sessionId && !focus?.session)) {
    return workspaceError(409, '当前所选对象已变更，请按名称重新查找')
  }
  const selected = !query && !lookup.kind && !lookup.state && focus && (focus.order ? {kind:'order' as const, workspaceId:focus.workspace.id, id:focus.order.id}
    : focus.session ? {kind:'session' as const, workspaceId:focus.workspace.id, id:focus.session.id} : undefined)
  const anchors = lookup.anchors ?? (selected ? [selected] : [])
  const all = spaces.flatMap(space => {
    const view = store.view(space.id)
    return [...view.orders.map(order => orderResource(store, space, order)), ...view.sessions.map(session => sessionResource(store, space, session, access))]
  })
  const matchesQuery = (row: ResourceView) => !query || row.id === query || [row.title,row.workspace,row.owner,row.promise].some(field => field && searchable(field).includes(query))
  const primary = all.filter(row => anchors.length ? anchors.some(anchor => same(row, anchor)) : (!lookup.kind || row.kind === lookup.kind)
    && (!lookup.state || (row.paused ? 'paused' : row.state) === lookup.state) && matchesQuery(row))
  // Include responsible sessions and the orders of explicitly selected sessions.
  const orders = new Set(primary.filter(row => row.kind === 'order').map(row => row.sessionId))
  const sessions = new Set(primary.filter(row => row.kind === 'session').map(row => row.id))
  const related = all.filter(row => row.kind === 'order' ? !!row.sessionId && sessions.has(row.sessionId) && !orders.has(row.sessionId) : orders.has(row.id))
  const found = [...new Set([...primary, ...related])]
  const resources = found.slice(lookup.offset, lookup.offset + 40)
  return {resources, total:found.length, ...(lookup.offset + resources.length < found.length && {nextOffset:lookup.offset + resources.length}),
    message: resources.length ? '每项列出当前状态、关联对象和候选操作。办理前按主人要求核对对应对象及其 ref。'
      : '当前范围没有匹配的对象。可调整查找范围。'}
}

const RESOURCE_META = 'dsh-chief/workspace-resources'
export function resourceMetadata(rows?: readonly ResourceView[]) {
  const refs = rows?.map(({id, kind, workspaceId, ref}) => ({kind, workspaceId, id, ref}))
  return refs?.length ? {[RESOURCE_META]: refs} : {}
}

/** The active turn or its preceding owner turn can contribute trusted references. */
export function observedResources(events: readonly SessionEventLike[], currentRequestId: string): ResourceRef[] {
  let previous: ResourceRef[] = [], current: ResourceRef[] = [], owner: string | undefined
  const calls = new Set<string>()
  for (const event of events) {
    for (const message of nativeOwnerMessages(event)) {
      if (message && owner === message.requestId) continue
      previous = message && owner ? current : []
      current = []
      owner = message?.requestId
      calls.clear()
    }
    if (event.type === 'tool/call') {
      const call = event.data as {name?: string; callId?: string} | undefined
      if (owner && call?.name === 'chief_workspace' && call.callId) calls.add(call.callId)
    }
    if (event.type !== 'tool/result') continue
    const result = event.data as {message?: {toolCallId?: string; isError?: boolean}; meta?: Record<string, unknown>} | undefined
    if (result?.message?.isError || !result?.message?.toolCallId || !calls.delete(result.message.toolCallId)) continue
    const refs = result.meta?.[RESOURCE_META]
    if (!Array.isArray(refs)) continue
    for (const ref of refs) {
      if (typeof ref?.ref === 'string' && (ref.kind === 'order' || ref.kind === 'session')
        && typeof ref.workspaceId === 'string' && typeof ref.id === 'string') current.push(ref as ResourceRef)
    }
  }
  return owner === currentRequestId ? [...previous, ...current] : []
}

/** Call the actual website command, with its runtime side effects and the store's existing mutation receipt. */
export function applyResourceTransition(store: WorkspaceV2Store, access: ResourceAccess,
  ref: ResourceRef, action: string, rawParameters: unknown, requestId: string) {
  if (rawParameters !== undefined && (!rawParameters || typeof rawParameters !== 'object' || Array.isArray(rawParameters))) {
    return workspaceError(400, '操作参数须为对象')
  }
  const parameters = (rawParameters ?? {}) as Record<string, unknown>
  const mutation = mutationKey(['liaison', 'resource', ref.workspaceId, ref.kind, ref.id, action], {
    requestId: 'resource-' + workspaceFingerprint([requestId, ref.kind, ref.workspaceId, ref.id, action]), parameters,
  })
  const replay = store.receipt(mutation)
  let stopped: boolean | undefined
  if (!replay) {
    const row = currentResource(store, ref, access)
    if (row.ref !== ref.ref) return workspaceError(409, '对象自读取后已变更，请用 inspect_resources 重新核对当前状态')
    if (!Object.hasOwn(row.actionGuide,action)) {
      return workspaceError(409, '当前状态没有这项变更，可用操作为 ' + (row.actions.join('、') || '无'))
    }
    if (Object.keys(parameters).some(name => !Object.hasOwn(row.actionGuide[action]!.parameters ?? {}, name))) {
      return workspaceError(400, '请选择实际操作所需的参数')
    }
    if (ref.kind === 'session') {
      if (!access.sessionAction) return workspaceError(503, '工作区会话服务暂不可用')
      stopped = access.sessionAction(mutation,ref.workspaceId,ref.id,action,{...parameters,expectedVersion:row.version}).stopped
    } else {
      if (!access.orderAction) return workspaceError(503, '工作区工单服务暂不可用')
      const {stopSchedule, ...fields} = parameters
      if (stopSchedule !== undefined && typeof stopSchedule !== 'boolean') return workspaceError(400, 'stopSchedule 须为 true 或 false')
      if (action === 'complete' && row.scheduled && stopSchedule === undefined) return {resources:[row], confirmation:'complete-and-stop-schedule',
        message:'这张工单有启用的周期安排，工单尚未收单。请按主人意图决定停用或保留周期安排后再提交。'}
      access.orderAction(mutation, ref.workspaceId, ref.id, {action, expectedGeneration:row.version, ...fields, ...(stopSchedule && {stopSchedule:true})})
    }
  }
  const actual = currentResource(store,ref,access)
  const workspace = {id:actual.workspaceId, name:actual.workspace}
  const summary = {id:actual.id, title:actual.title}
  const recorded = replay?.kind === 'mutation' ? replay.result : undefined
  const prior = recorded && ('delegation' in recorded ? recorded.delegation.status : 'session' in recorded ? recorded.session.closed ? 'closed' : 'open' : undefined)
  return {workspace, resources:[actual], ...(prior && {replayed:true, priorState:prior}), ...stopped !== undefined && {stopped},
    message:(prior ? '此请求已办理，本次未重复执行。' : stopped ? '已取消等待的发言。' : '')
      + '「' + actual.title + '」当前状态为' + actual.stateLabel + '。',
    ...(actual.kind === 'order' ? {order:{...summary, status:actual.state, generation:actual.version}, delegation:summary}
      : {session:{...summary, closed:actual.state === 'closed'}, traceId:store.assertActiveTrace(store.session(actual.workspaceId, actual.id))})}
}
