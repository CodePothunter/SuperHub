import { unreadNotice } from '../core/liaison-unread.ts'
import type { ChatView } from './chat.ts'
import { workspaceFingerprint } from './superhub-goals.ts'
import type { WorkspaceV2Store } from './workspace-v2-store.ts'
import { openDecisionKey, type Notice, type NoticeOrder, type Outbox } from './outbox.ts'

type OwnerNotice = ChatView['notices'][number]
type State = Pick<OwnerNotice, 'done' | 'status'>

type ReminderSource = Pick<WorkspaceV2Store,'delegation'|'assertActiveTrace'|'session'>

/** Access revocations and branch edits do not necessarily advance the order generation. */
export function orderReminderBinding(store:ReminderSource,order:NoticeOrder) {
  const job=store.delegation(order.workspaceId,order.orderId)
  const session=store.session(order.workspaceId,job.sessionId)
  const traceId=store.assertActiveTrace(session)
  return {orderGeneration:job.generation,orderAuthority:workspaceFingerprint([order.workspaceId,job.id,session.id,traceId,
    job.accessHistory?.length ?? 0,job.permission,!!job.paused,!!session.closed])}
}

export function currentOrderReminder(store:ReminderSource,notice:Notice) {
  if (!notice.order) return false
  const current=orderReminderBinding(store,notice.order)
  return current.orderGeneration===notice.orderGeneration && current.orderAuthority===notice.orderAuthority
}

// Reading a request does not settle it. Only an active decision or an
// unread notice may outlive the normal 400-row history boundary.
export function retainOwnerNotice(row:Notice,state:State|undefined,seenAt:number) {
  return !!state && !state.done && (unreadNotice(row,seenAt) || openDecisionKey(row.key))
}

/** Recheck current authority, the order generation and the answer before every retry. */
export function inactiveReminder(row:Notice,lookup:(row:Notice)=>State|undefined) {
  if (!/^(?:workspace-|approval:|need:|stuck:|morning:)/.test(row.key)) return false
  const state=lookup(row)
  return !state || state.done===true
}

/** One visibility and receipt policy for the badge, the history window and direct lookup. */
export class LiaisonNotices {
  constructor(
    private readonly box: Outbox,
    private readonly rooms: () => OwnerNotice[],
    private readonly seenAt: () => number,
    private readonly state: (row: Notice) => State | undefined,
    private readonly project: (row: Notice, state: State) => OwnerNotice,
  ) {}

  get(key: string) {
    const row = this.box.get(key)
    const state = row && this.state(row)
    return row && state && this.project(row, state)
  }

  /** Read receipts and decision status do not require opening private schedules or ticket documents. */
  unread(seenAt: number, rooms = this.rooms()) {
    const rows = new Map<string, {key: string; at: string; readAt: null}>()
    const roomKeys = new Set(rooms.map(row => row.key))
    for (const row of this.box.entries()) {
      if (!unreadNotice(row, seenAt) || roomKeys.has(row.key)) continue
      const state = this.state(row)
      if (state && !state.done) rows.set(row.key, {key:row.key, at:row.at, readAt:null})
    }
    for (const row of rooms) {
      if (unreadNotice(row, seenAt)) rows.set(row.key, {key:row.key, at:row.at, readAt:null})
    }
    return [...rows.values()]
  }

  page() {
    const rooms = this.rooms()
    const rows = new Map(rooms.map(row => [row.key, row]))
    const entries = this.box.entries()
    for (let i = entries.length - 1, count = 0; i >= 0 && count < 30; i--) {
      const row = entries[i]!
      if (rows.has(row.key)) continue
      const state = this.state(row)
      if (!state) continue
      rows.set(row.key, this.project(row, state))
      count++
    }
    let oldest: {key: string; at: string} | undefined
    for (const row of this.unread(this.seenAt(), rooms)) {
      if (!oldest || row.at < oldest.at) oldest = row
    }
    if (oldest) {
      const notice = rows.get(oldest.key) ?? this.get(oldest.key)
      if (notice) rows.set(oldest.key, {...notice, oldestUnread:true})
    }
    return [...rows.values()].sort((a,b) => a.at.localeCompare(b.at))
  }
}

/** Losing access to a private payload hides it immediately. A transient registry failure is not a revocation. */
export function connectorNoticeAccess(
  row: Notice, scope: string, schedule: (id: string) => {connector?: {scope: string; connectorId: string; connection: string}} | undefined,
  approved?: (connectorId: string) => string | undefined,
): 'visible' | 'unavailable' | 'revoked' {
  if (row.schedule?.content !== 'connector') return 'visible'
  const grant = schedule(row.schedule.id)?.connector
  if (!grant || !approved) return 'unavailable'
  if (grant.scope !== scope) return 'revoked'
  try { return approved(grant.connectorId) === grant.connection ? 'visible' : 'revoked' }
  catch { return 'unavailable' }
}
