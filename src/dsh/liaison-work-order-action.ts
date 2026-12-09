import type { IntakeContext } from '../core/superhub-intake.ts'
import { orderEnded, type V2Delegation } from '../core/workspace-v2.ts'
import type { Notice } from './outbox.ts'
import type { SessionEventLike } from './ports.ts'
import { nativeIntakeSource } from './superhub.ts'
import type { WorkspaceV2Store } from './workspace-v2-store.ts'

interface OrderRef { workspaceId: string; orderId: string; generation?: number; legacyNoticeAt?: number }
interface Candidates { refs: readonly OrderRef[]; total: number; at: number }
const toRef = (order: V2Delegation): OrderRef => ({workspaceId: order.workspaceId, orderId: order.id})
const sameOrder = (one: OrderRef, other: OrderRef) => one.workspaceId === other.workspaceId && one.orderId === other.orderId
const summaryHead = /^各工作区共有 (\d+) 张未关闭的工单：$/u
const summaryEmpty = '各工作区目前没有未关闭的工单。'

const orderActionWords = '(?:关闭|关掉|取消|撤销|完成|收单|结单)'
const shortBeforeOrder = new RegExp(`(?:${orderActionWords}|把|将)\\s*([^\\p{P}\\s]{1,2})\\s*(?:[这那](?:一?[张个项])?(?:工)?单|工单)`, 'gu')
const shortAfterAction = new RegExp(`${orderActionWords}\\s*(?:工单\\s*)?([^\\p{P}\\s]{1,2}?)(?=\\s*(?:[吧了啊呀吗嘛呢]\\s*)?(?:\\p{P}|$))`, 'gu')
const shortBeforeAction = new RegExp(`(?:把|将)\\s*(?:工单\\s*)?([^\\p{P}\\s]{1,2})\\s*(?=${orderActionWords})`, 'gu')
const genericOrderWords = new Set(['这', '这张', '这个', '这项', '这件', '那', '那张', '那个', '那项', '那件', '该', '本', '此',
  '单', '这单', '那单', '该单', '本单', '此单', '工单', '单子', '当前', '刚才', '上述', '一张', '一个', '一下', '了', '掉', '吧', '啊', '呀', '吗', '嘛', '呢'])

/** A short title needs quotes or an ID to select it. A short word in the explicit order name's position can only
 * prevent a fallback to a different order. This check does not read the intent of the sentence. */
function shortOrderMentions(text: string) {
  const mentions = new Set<string>()
  for (const form of [shortBeforeOrder, shortAfterAction, shortBeforeAction]) {
    for (const [, word] of text.matchAll(form)) {
      if (word && !genericOrderWords.has(word)) mentions.add(word)
    }
  }
  return mentions
}

/** Older summaries have only the server-written text. Keep completed and deleted candidates so a stale row cannot
 * become a different order. Rows after the notice and summaries without a verifiable complete header cannot bind. */
function legacySummary(notice: Notice, at: number, store: WorkspaceV2Store, orders: readonly V2Delegation[]) {
  const lines = notice.text.split('\n'), schedule = notice.schedule
  if (!schedule || lines.at(-1) !== `— 来自定时安排「${schedule.title}」· ${schedule.when}`) return
  if (lines[0] === summaryEmpty && lines.length === 2) return {refs: [], total: 0, at}
  const count = summaryHead.exec(lines[0] ?? '')?.[1]
  if (!count) return
  const total = Number(count)
  const spaces = store.list().filter(space => Date.parse(space.createdAt) <= at)
  const refs: OrderRef[] = []
  let workspace: string | undefined, listed = 0
  for (const line of lines.slice(1, -1)) {
    const heading = /^「(.+)」\d+ 张$/u.exec(line)
    if (heading) {
      workspace = heading[1]
      continue
    }
    const title = /^· (.+)（(?:已接手|执行中|等待|等你验收|已暂停)）$/u.exec(line)?.[1]
    if (!workspace || !title) continue
    listed++
    const ids = new Set(spaces.filter(space => space.name === workspace).map(space => space.id))
    const matches = orders.filter(order => order.title === title && Date.parse(order.createdAt) <= at
      && (!order.deletedAt || Date.parse(order.deletedAt) > at)
      && (!order.completedAt || Date.parse(order.completedAt) > at))
    // Old summaries lack workspace identity. Another workspace could have taken this name after delivery.
    if (matches.some(order => !ids.has(order.workspaceId))) continue
    refs.push(...matches.map(order => ({...toRef(order), legacyNoticeAt: at})))
  }
  return {refs, total: Math.max(total, listed), at}
}

function noticeOrders(notice: Notice, store: WorkspaceV2Store, orders: readonly V2Delegation[]): Candidates | undefined {
  const at = Date.parse(notice.at)
  if (!Number.isFinite(at)) return
  const schedule = notice.schedule
  if (notice.order) return {refs: [notice.order], total: 1, at}
  if (!schedule || !notice.key.startsWith(`schedule:${schedule.id}:`) || schedule.content && schedule.content !== 'open-orders') return
  const snapshot = schedule.openOrders
  return snapshot ? {refs: snapshot.shown, total: snapshot.total, at} : legacySummary(notice, at, store, orders)
}

/** Owner-selected sources constrain actions by their attested objects, even when several orders appear together. */
export function quotedOrderTargets(store: WorkspaceV2Store, input: {notice?: Notice; refs?: readonly OrderRef[]}, workspaceId?: string) {
  const refs = input.notice ? noticeOrders(input.notice, store, store.orderReferences())?.refs ?? [] : input.refs ?? []
  const visible = refs.filter(ref => !workspaceId || workspaceId === ref.workspaceId)
  if (!visible.length) throw new Error('你回复的原消息在当前范围没有可核对的工单。')
  return visible.map(ref => {
    const order = store.delegation(ref.workspaceId, ref.orderId)
    if (!orderEnded(order) && (ref.generation !== undefined && ref.generation !== order.generation
      || ref.legacyNoticeAt !== undefined && store.hasOrderCompletionAtOrAfter(order, ref.legacyNoticeAt))) {
      throw new Error('提醒发出后这张工单已变更，请打开原工单或重新查找当前状态。')
    }
    return order
  })
}

/** Count only successful work-order cards published before this owner input. A list or a lookup during the new turn is
 * useful to the model, but is not authorization to choose its own target. */
function previousReceipt(events: readonly SessionEventLike[], before: number): Candidates | undefined {
  const calls = new Set<string>()
  let current: Candidates | undefined, previous: Candidates | undefined
  for (const event of events) {
    if (event.time > before) continue
    if (event.type === 'turn/start' || nativeIntakeSource([event])) {
      if (current) previous = current
      current = undefined
      calls.clear()
    }
    if (event.type === 'tool/call') {
      const call = event.data as {name?: string; callId?: string} | undefined
      if (call?.callId && ['chief_workspace', 'chief_order_followup'].includes(call.name ?? '')) calls.add(call.callId)
    }
    if (event.type !== 'tool/result') continue
    const result = event.data as {message?: {toolCallId?: string; isError?: boolean}; meta?: Record<string, unknown>} | undefined
    if (!result?.message?.toolCallId || !calls.has(result.message.toolCallId) || result.message.isError) continue
    const card = result.meta?.['dsh-chief/workspace'] as {id?: unknown; delegationId?: unknown} | undefined
    if (typeof card?.id !== 'string' || typeof card.delegationId !== 'string') continue
    const ref = {workspaceId: card.id, orderId: card.delegationId}
    const refs = (current?.refs ?? []).filter(row => !sameOrder(row, ref)).concat(ref)
    current = {refs, total: refs.length, at: event.time}
  }
  return current ?? previous
}

function recentCandidates(store: WorkspaceV2Store, orders: readonly V2Delegation[], source: {at?: string},
  notices: readonly Notice[], events: readonly SessionEventLike[]) {
  const before = Date.parse(source.at ?? '')
  if (!Number.isFinite(before)) return
  const recent = notices.flatMap(notice => {
    const row = noticeOrders(notice, store, orders)
    return row && row.at <= before ? [row] : []
  })
  const previous = previousReceipt(events, before)
  if (previous) recent.push(previous)
  recent.sort((a, b) => b.at - a.at)
  const latest = recent[0]
  if (!latest) return
  const sameTime = recent.filter(row => row.at === latest.at)
  if (sameTime.length === 1) return latest
  const refs = sameTime.flatMap(row => row.refs).filter((ref, index, all) => all.findIndex(row => sameOrder(row, ref)) === index)
  return {refs, total: Math.max(refs.length, ...sameTime.map(row => row.total)), at: latest.at}
}

export function liaisonOrderContext(store: WorkspaceV2Store, source: {at?: string}, notices: readonly Notice[], events: readonly SessionEventLike[]) {
  const orders = store.orderReferences()
  const recent = recentCandidates(store, orders, source, notices, events)
  if (!recent) return ''
  const spaces = store.list()
  const entries = recent.refs.slice(0, 8).flatMap(ref => {
    const order = orders.find(row => sameOrder(ref, toRef(row))), workspace = spaces.find(row => row.id === ref.workspaceId)
    return order && workspace ? [{工单号: order.id, 标题: order.title, 工作区: workspace.name,
      状态: order.deletedAt ? '已删除' : order.status}] : []
  })
  return '主人看到的最近一条工单相关提醒或实际回执，共 ' + recent.total + ' 张。以下是可核对的对象线索。'
    + '根据主人本轮要求，用 chief_workspace 的 inspect_resources 查看对应编号的当前对象、关联与操作。'
    + '本轮明确回复某条原消息时，按选中的原消息处理。\n' + JSON.stringify(entries)
}

export function liaisonOrderTarget(store: WorkspaceV2Store, input: {
  source: NonNullable<ReturnType<typeof nativeIntakeSource>>
  context?: IntakeContext
  suppliedId?: string
  suppliedWorkspace?: string
  suppliedName?: string
  suppliedQuote?: string
  recentNotices: readonly Notice[]
  earlierEvents: readonly SessionEventLike[]
  bound?: OrderRef
  /** Presence is significant: an explicit source with no visible order cannot fall back to another source. */
  quoted?: {notice?: Notice; refs?: readonly OrderRef[]}
}) {
  const { source, context, suppliedId, suppliedWorkspace, suppliedName, suppliedQuote, bound, quoted } = input
  const spaces = store.list(), orders = store.orderReferences()
  const scope = context?.surface === 'workspace' ? context.selectedId : undefined
  const focus = store.focus(context, true)
  if (!bound && scope && (!focus || context?.sessionId && !focus.session || context?.workOrderId && !focus.order)) {
    throw new Error('当前工单或会话已变更，请重新打开后核对。')
  }
  const resolve = (ref: OrderRef) => orders.find(order => sameOrder(ref, toRef(order)))
  const spoken = source.text.normalize('NFC')
  const targetQuote = suppliedQuote?.normalize('NFC')
  const suppliedSpace = suppliedName && spaces.filter(space => space.name === suppliedName && spoken.includes(space.name.normalize('NFC')))
  const inScope = (order: V2Delegation) => (!scope || order.workspaceId === scope) && (!suppliedSpace || !suppliedSpace.length || suppliedSpace.some(space => space.id === order.workspaceId))
  const named = orders.filter(order => {
    if (!inScope(order)) return false
    if (spoken.includes(order.id)) return true
    const title = order.title.normalize('NFC')
    return spoken.includes('「' + title + '」') || spoken.includes('“' + title + '”') || spoken.includes('"' + title + '"')
      || targetQuote === title && Array.from(title).length >= 3 && spoken.includes(title)
  })
  if (targetQuote) {
    const matching = named.filter(order => order.id === targetQuote || order.title.normalize('NFC') === targetQuote)
    if (!matching.length && !bound) throw new Error('无法核对主人点名的工单。请打开原工单、提供工单号，或加引号说出完整标题。')
    if (bound && matching.length && !matching.some(order => sameOrder(bound, toRef(order)))) {
      throw new Error('工具参数指向另一张工单，本轮的原工单已经记录。')
    }
  }
  const receipt = (refs: readonly OrderRef[], total: number, at: number): Candidates => ({refs, total, at})
  const before = Date.parse(source.at ?? '')
  let basis: Candidates | undefined
  if (bound) {
    basis = receipt([bound], 1, before)
  } else if (quoted) {
    basis = quoted.notice ? noticeOrders(quoted.notice, store, orders) : receipt(quoted.refs ?? [], quoted.refs?.length ?? 0, before)
    if (!basis?.total) throw new Error('你回复的原消息没有可核对的工单，请点明工单标题或打开工单后再操作。')
  } else if (named.length) {
    basis = receipt(named.map(toRef), named.length, before)
  } else if (focus?.order) {
    basis = receipt([toRef(focus.order)], 1, before)
  } else basis = recentCandidates(store, orders, source, input.recentNotices, input.earlierEvents)
  if (!basis) throw new Error('这句话没有指向可核对的工单。请点明工单标题或工单号，或者打开该工单。')
  const candidates = basis.refs.filter(ref => !scope || ref.workspaceId === scope)
  const namedRefs = named.length ? candidates.filter(ref => named.some(order => sameOrder(ref, toRef(order)))) : []
  const exact = named.length && !bound ? namedRefs : basis.total === 1 ? candidates : []
  if (exact.length !== 1) {
    const labels = candidates.flatMap(ref => {
      const order = resolve(ref), space = spaces.find(row => row.id === ref.workspaceId)
      return order && space ? [`「${space.name}」的「${order.title}」（${order.id}）`] : []
    }).slice(0, 8)
    throw new Error((basis.total > 1 || exact.length > 1 ? '这段来源涉及多张工单，请点明其中一张。' : '无法从这段来源确认原工单，请点明工单标题或工单号。')
      + (labels.length ? '可核对的候选：' + labels.join('、') + '。' : ''))
  }
  const ref = exact[0]!
  if (!bound && !named.length) {
    const shortMentions = shortOrderMentions(spoken)
    const differentOrder = orders.find(order => {
      if (sameOrder(ref, toRef(order))) return false
      const title = order.title.normalize('NFC')
      return spoken.includes(order.id) || shortMentions.has(title) || (Array.from(title).length >= 3 && spoken.includes(title))
    })
    if (differentOrder) {
      if (shortMentions.has(differentOrder.title.normalize('NFC'))) {
        throw new Error('本轮原话涉及另一张短标题工单。请让主人用引号写出完整标题，或提供工单号。')
      }
      throw new Error('本轮原话涉及另一张工单。请用 order_target_quote 照录完整标题，或请主人明确是哪张工单。')
    }
  }
  const workspace = store.workspace(ref.workspaceId)
  if (suppliedId && suppliedId !== ref.orderId || suppliedWorkspace && suppliedWorkspace !== ref.workspaceId || suppliedName && suppliedName !== workspace.name) {
    throw new Error('工具参数与主人指向的工单不同，请按实际来源核对。')
  }
  const order = store.delegation(ref.workspaceId, ref.orderId)
  if (!orderEnded(order) && ((ref.generation !== undefined && ref.generation !== order.generation)
    || (ref.legacyNoticeAt !== undefined && store.hasOrderCompletionAtOrAfter(order, ref.legacyNoticeAt)))) {
    throw new Error('提醒发出后这张工单已变更，请打开原工单或点明工单号后再确认。')
  }
  return {workspace, order}
}
