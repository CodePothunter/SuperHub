import type { IntakeContext } from '../core/superhub-intake.ts'
import { workspaceArchived, orderEnded, type V2Delegation } from '../core/workspace-v2.ts'
import type { ChatAttachments } from './chat-attachments.ts'
import type { Notice } from './outbox.ts'
import type { SessionEventLike } from './ports.ts'
import { nativeIntakeSource, type SuperhubIntake } from './superhub.ts'
import { finalGeneration, latestFinal } from './workspace-revision.ts'
import type { WorkspaceV2Store } from './workspace-v2-store.ts'

interface Instruction {
  sourceId: string
  generation: number
  traceId: string
  permissionChangedAt?: string
}
interface OrderRef { workspaceId: string; orderId: string; generation?: number; legacyNoticeAt?: number; instruction?: Instruction }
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

function currentReference(store: WorkspaceV2Store, ref: OrderRef, order: V2Delegation) {
  if (ref.generation !== undefined && ref.generation !== order.generation) return false
  if (ref.legacyNoticeAt !== undefined && store.hasOrderCompletionAtOrAfter(order, ref.legacyNoticeAt)) return false
  const instruction = ref.instruction
  return !instruction || instruction.generation === order.generation
    && instruction.permissionChangedAt === order.permissionChangedAt
    && instruction.traceId === store.assertActiveTrace({id: order.sessionId, workspaceId: order.workspaceId})
}

/** Owner-selected sources constrain actions by their attested objects, even when several orders appear together. */
export function quotedOrderTargets(store: WorkspaceV2Store, input: {notice?: Notice; refs?: readonly OrderRef[]}, workspaceId?: string) {
  const refs = input.notice ? noticeOrders(input.notice, store, store.orderReferences())?.refs ?? [] : input.refs ?? []
  const visible = refs.filter(ref => !workspaceId || workspaceId === ref.workspaceId)
  if (!visible.length) throw new Error('你回复的原消息在当前范围没有可核对的工单。')
  return visible.map(ref => {
    const order = store.delegation(ref.workspaceId, ref.orderId)
    if (!orderEnded(order) && !currentReference(store, ref, order)) {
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
    const card = result.meta?.['dsh-chief/workspace'] as {id?: unknown; delegationId?: unknown; instruction?: Instruction} | undefined
    if (typeof card?.id !== 'string' || typeof card.delegationId !== 'string') continue
    const ref = {workspaceId: card.id, orderId: card.delegationId, instruction: card.instruction}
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

const titleForms = (title: string) => ['「' + title + '」', '“' + title + '”', '"' + title + '"']

/** Undefined means no explicit target. An empty set means conflicting clues, never permission to fall back.
 * Project names inside a quoted order title are part of that title and cannot break a tie. */
export function mentionedOrders(store: WorkspaceV2Store, text: string) {
  const spoken = text.normalize('NFC')
  const orders = store.orderReferences()
  const titled = orders.filter(row => titleForms(row.title.normalize('NFC')).some(form => spoken.includes(form)))
  let outside = spoken
  for (const title of new Set(titled.map(row => row.title.normalize('NFC')))) {
    for (const form of titleForms(title)) outside = outside.replaceAll(form, ' ')
  }
  const ids = orders.filter(row => outside.includes(row.id))
  if (ids.length) return ids
  if (!titled.length) return
  const projects = store.list().filter(space => outside.includes(space.name.normalize('NFC')))
  if (!projects.length) return titled
  if (projects.length > 1) return []
  return titled.filter(order => order.workspaceId === projects[0]!.id)
}

/** A quoted title or full ID can make a short continuation long. Classify the owner's request independently
 * of whether the referenced object is visible or there is still a usable receipt after compaction. */
export function isOrderContinuation(text: string) {
  const words = text.trim().replace(/「[^」]*」|“[^”]*”|"[^"]*"/gu, '…')
  const lead = /^(?:回到[^，,]+[，,]\s*)?(?:请)?(?:继续|接着|照旧|按原计划|授权给?(?:他|她|对方)|只用(?:上次|之前|原来))/u.exec(words)
  return !!lead && !/^[，,\s]*(?:另开|新开|再开|新建|另建|另派|开单|派单)/u.test(words.slice(lead[0].length))
}

/** A brief continuation cannot create a second assignment or let a model-supplied ID resolve ambiguity.
 * This only narrows the normal follow_order allow-list. A new task or named instruction uses its own target. */
export function continuationOrder(store: WorkspaceV2Store, source: {text: string; at?: string}, conversationId: string,
  events: readonly SessionEventLike[], notices: readonly Notice[], context?: IntakeContext) {
  if (!isOrderContinuation(source.text)) return
  const current = store.focus(context)?.order
  if (current) return current.id
  const scope = context?.surface === 'workspace' ? context.selectedId : undefined
  const orders = store.recentConversationOrders(conversationId).filter(row => !scope || row.workspaceId === scope)
  if (!orders.length) return
  const recent = recentCandidates(store, store.orderReferences(), source, notices, events)
  if (!recent && orders.length === 1) return
  const ref = recent?.total === 1 && recent.refs.length === 1 ? recent.refs[0] : undefined
  const order = ref && orders.find(row => sameOrder(ref, toRef(row)))
  if (!order || !currentReference(store, ref, order)) {
    throw new Error('要继续哪张工单？请给出工单号。')
  }
  return order.id
}

/** Only current owner-visible receipts. Never serialize a promise, a private source, an attachment name,
 * a historical memory stamp, or the actual answer in this context. No separate persisted summary. */
export function liaisonOrderContext(store: WorkspaceV2Store, source: {at?: string; text: string}, notices: readonly Notice[],
  events: readonly SessionEventLike[], context?: IntakeContext, origin?: SuperhubIntake['ownerTurnOrigin'],
  attachments?: Pick<ChatAttachments, 'assertReferenceScope'>) {
  const orders = store.orderReferences()
  const recent = recentCandidates(store, orders, source, notices, events)
  const named = mentionedOrders(store, source.text)
  const focus = store.focus(context)?.order
  const refs = named ? named.map(toRef) : focus ? [toRef(focus)] : recent?.refs
  if (!refs?.length) return ''
  const scope = context?.surface === 'workspace' ? context.selectedId : undefined
  const spaces = store.list()
  const results = store.resultNotices()
  const entries = refs.slice(0, 8).flatMap(ref => {
    if (scope && scope !== ref.workspaceId) return []
    const order = orders.find(row => sameOrder(ref, toRef(row))), workspace = spaces.find(row => row.id === ref.workspaceId)
    if (!order || !workspace || workspaceArchived(workspace) || store.deletedReason(order.workspaceId, order.sessionId, order.id)) return []
    if (!named && !focus && !currentReference(store, ref, order)) return []
    const traceId = store.assertActiveTrace({id: order.sessionId, workspaceId: order.workspaceId})
    const receipt = recent?.refs.find(row => sameOrder(row, ref))
    const instruction = receipt?.instruction
    const verified = instruction && currentReference(store, receipt, order) && events.findLast(row =>
      nativeIntakeSource([row])?.requestId === instruction.sourceId)
    const owner = verified ? origin?.(nativeIntakeSource([verified])!) : undefined
    let materials: string[] | undefined
    if (owner?.inputAttachments?.length && attachments) {
      try {
        attachments.assertReferenceScope(order.workspaceId, owner.inputAttachments)
        materials = owner.inputAttachments.map(row => row.id)
      } catch { /* Missing or revoked inputs are no longer evidence. */ }
    }
    const result = latestFinal(results, order.id, order.sessionId, traceId)
    return [{工作区: workspace.id, 会话: order.sessionId, 分支: traceId, 工单号: order.id, 状态: order.status,
      受托成员: order.staffId, 约定版本: order.generation, 汇报: order.reporting, 权限: order.permission,
      最新约定来源: owner ? instruction?.sourceId : undefined, 本次交给该单的材料: materials,
      当前交付: result && !result.incomplete && finalGeneration(result) === order.generation
        ? {id:result.id, version:result.version} : undefined,
      待决定: store.ownerActions(order.sessionId,order.id).slice(0, 4).map(row => row.id)}]
  })
  if (!entries.length) return ''
  return '〔当前委托索引，仅作定位，不授予权限〕' + JSON.stringify(entries)
    + ' 本轮明确引用和点名优先。用 chief_workspace inspect_resources 核实当前对象和可用操作。'
    + '进度只查询，补充或修订在原单 follow_order。材料和权限按最新约定，不得凭旧回执扩大。'
    + '对象或授权范围有歧义时，只问一个能区分的问题。'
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
  if (!orderEnded(order) && !currentReference(store, ref, order)) {
    throw new Error('提醒发出后这张工单已变更，请打开原工单或点明工单号后再确认。')
  }
  return {workspace, order}
}
