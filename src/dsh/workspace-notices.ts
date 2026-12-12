import { classifyToday, type TodayOrder, type TodayView } from '../core/workspace-today.ts'
import type { WeeklyReport } from '../core/workspace-followup.ts'
import type { OrderResultNotice, ResultNoticeList, SavedOrderResults } from '../core/workspace-notices.ts'
import { reportFromText } from '../core/report.ts'
import { messageWorkOrder, type V2Attachment, type V2Delegation, type V2DialogueSource, type V2Session, type V2Workspace } from '../core/workspace-v2.ts'
import { workspaceError, workspaceFingerprint } from './superhub-goals.ts'
import { mutationKey, type WorkspaceV2Store } from './workspace-v2-store.ts'
import {finalGeneration} from './workspace-revision.ts'
import { INITIAL_WORKSPACE_TRACE } from './workspace-dialogue-trace.ts'
import type { MemoryRef } from '../core/personal-memory.ts'

export interface StoredResult extends Omit<OrderResultNotice, 'orderTitle' | 'workspaceName'> { text: string; requestId?: string; incomplete?: true
  /**
   * ④：这份回报用到的个人记忆版本（从来源群行复制，交付汇总按输入合并）。主人看通知不过滤；被拼进别的回合时按那一轮的读者现查。
   * 只在服务端使用，不进通知视图。
   */
  memoryRefs?: MemoryRef[]
  agreementVersion?: number }

export const fileVersion = (file: Pick<V2Attachment, 'format' | 'content' | 'media'>) => workspaceFingerprint(file.media?.length
  ? [file.format, file.content, file.media.map(({href, id, type}) => [href, id, type])]
  : [file.format, file.content])
const priorDay = 86_400_000

/** A native receipt describes the report submitted. Closing an order belongs to its separate lifecycle. */
function submitted(text: string) {
  const heading = /^(?:#{1,3}\s+)?(工单回报|阶段回报)[：:]?\s*\n([\s\S]+)$/u.exec(text.trim())
  if (heading && heading[2]!.trim()) return {partial: heading[1] === '阶段回报', text: heading[2]!.trim()}
  if (text.includes('```chief-report')) {
    const report = reportFromText(text)
    if (report.structured && ['ready','blocked','failed'].includes(report.status)) return {partial: report.status !== 'ready', text: report.summary}
  }
}

function orderResults(scope: string, space: V2Workspace, order: V2Delegation, session: V2Session, requestId: string, evidence: SavedOrderResults) {
  const files = new Map(evidence.attachments.map(file => [file.id, file]))
  const results: StoredResult[] = []
  for (const message of evidence.messages) {
    if (message.role !== 'agent' || messageWorkOrder(session,message) !== order.id || !Number.isFinite(Date.parse(message.at))) continue
    const attachments = (message.attachments ?? []).flatMap(ref => {
      const file = files.get(ref.id)
      return file?.label === ref.label && file.content.trim() ? [{...ref,version:fileVersion(file)}] : []
    })
    const report = submitted(message.text)
    if (!attachments.length && !report) continue
    const partial = report?.partial || !!message.deliveryIssues?.length
    const text = withDeliveryIssues(report?.text ?? message.text, message.deliveryIssues)
    const version = workspaceFingerprint([text,attachments])
    results.push({id:workspaceFingerprint([scope,space.id,order.id,session.id,message.id,version]),version,
      workspaceId:space.id,orderId:order.id,sessionId:session.id,
      ...session.traceId && {traceId: session.traceId},
      messageId:message.id,requestId,title:attachments[0]?.label || (partial ? '阶段回报' : '工单回报'),
      kind:partial ? 'partial' : 'report',at:message.at,read:false,attachments,text})
  }
  return results
}

/** A member's line of a roster group for one of its orders, with the files it links as they read now. */
export interface GroupResultLine {
  seq: number; at: string; text: string; orderId: string
  traceId?: string
  deliveryIssues?: string[]
  files: (Pick<V2Attachment, 'id' | 'label' | 'format' | 'content' | 'media'>)[]
  /** 来源群行的个人记忆标记（④）。 */
  memoryRefs?: MemoryRef[]
}

function withDeliveryIssues(text: string, issues?: string[]): string {
  return issues?.length ? text + '\n\n交付文件待补齐\n' + issues.join('\n') : text
}

/**
 * Results of a roster group's member lines (message id `g-<序号>`): a line that links readable files and/or is a report
 * (「工单回报」/「阶段回报」 first, or a chief-report block). A file version the order already published (`seen`:
 * `<工单>:<版本>`, extended here) is not a new delivery; a line left with neither publishes nothing.
 */
export function groupResults(scope: string, space: V2Workspace, session: V2Session, lines: readonly GroupResultLine[], seen: Set<string>): StoredResult[] {
  const results: StoredResult[] = []
  for (const line of lines) {
    if (!Number.isFinite(Date.parse(line.at))) continue
    const attachments = line.files.flatMap(file => {
      if (!file.content.trim()) return []
      const version = fileVersion(file), key = line.orderId + ':' + version
      if (seen.has(key)) return []
      seen.add(key)
      return [{id: file.id, label: file.label, version}]
    })
    const report = submitted(line.text)
    if (!attachments.length && !report) continue
    const partial = report?.partial || !!line.deliveryIssues?.length
    const text = withDeliveryIssues(report?.text ?? line.text, line.deliveryIssues)
    const version = workspaceFingerprint([text, attachments])
    const messageId = 'g-' + line.seq
    results.push({id: workspaceFingerprint([scope, space.id, line.orderId, session.id, messageId, version]), version,
      workspaceId: space.id, orderId: line.orderId, sessionId: session.id, messageId,
      ...line.traceId && {traceId: line.traceId},
      title: attachments[0]?.label || (partial ? '阶段回报' : '工单回报'),
      kind: partial ? 'partial' : 'report', at: line.at, read: false, attachments, text, ...line.deliveryIssues?.length && {incomplete:true}, ...line.memoryRefs?.length && {memoryRefs: line.memoryRefs}})
  }
  return results
}

/** Where group results come from: published from the group ledgers, files read back from their archived versions. */
export interface GroupResultSource {
  /** Publish results of group lines not checked yet. */
  collect(): void
  /** The file of a group result as it was delivered (its version), or undefined when it can no longer be read. */
  attachment(notice: StoredResult, fileId: string): V2Attachment | undefined
}

export function weeklyResult(scope: string, space: V2Workspace, order: V2Delegation, report: WeeklyReport): StoredResult {
  const version = workspaceFingerprint(report.markdown)
  return { id:workspaceFingerprint([scope,space.id,order.id,order.sessionId,report.id,version]), version,
    workspaceId:space.id,orderId:order.id,sessionId:order.sessionId,
    reportId:report.id, title:report.title, at:report.createdAt, read:false, kind:'weekly', attachments:[], text:report.markdown }
}

export class WorkspaceResultNotices {
  constructor(private readonly store: WorkspaceV2Store, private readonly source: V2DialogueSource,
    private readonly current: () => void, private readonly now = () => new Date(),
    /** Called after results were checked, so new results can be reviewed (the liaison's acceptance). */
    private readonly checked?: () => void,
    /** Results of roster groups (absent: only coding and team sessions publish). */
    private readonly groups?: GroupResultSource,
    private readonly recorded?: (result: StoredResult) => void) {}

  private present(result: StoredResult): OrderResultNotice {
    const {text,requestId,incomplete:_incomplete,memoryRefs:_memory,agreementVersion:_version,...notice}=result
    const order = this.store.reference(notice.workspaceId, 'order', notice.orderId)
    const session = this.store.reference(notice.workspaceId, 'session', notice.sessionId)
    const workspaceName = this.store.workspace(notice.workspaceId).name
    const generation = finalGeneration({...notice, text, requestId})
    const canRevise = generation && order && !order.deletedAt && session && !session.deletedAt &&
      this.store.revisable(notice.workspaceId, notice.orderId, notice.sessionId, notice.traceId, generation)
    const agreement=result.agreementVersion && order && session && !order.deletedAt && !session.deletedAt && this.store.publishedAgreement(result)
    return {...notice, ...agreement && {agreement}, ...canRevise && {canRevise:true as const}, orderTitle:order?.title ?? '原工单', workspaceName, ...(order?.status === 'done' && {orderDone: true as const}),
      ...(order?.deletedAt && {orderDeletedAt: order.deletedAt}), ...(session?.deletedAt && {sessionDeletedAt: session.deletedAt})}
  }

  collect(requestId?: string) {
    this.current()
    const failures: unknown[] = []
    if (requestId === undefined && this.groups) try { this.groups.collect() } catch (error) { failures.push(error) }
    if (!this.source.savedResults) {
      if (failures.length) throw failures[0]
      return
    }
    this.store.startResultBackfill(this.now().getTime() - priorDay)
    for (const check of this.store.uncheckedResults(requestId)) {
      try {
        const {order} = check
        const session = this.store.turnTrace(this.store.session(order.workspaceId, order.sessionId), check.requestId)
        const evidence = this.source.savedResults(session, check.requestId)
        if (!evidence) continue
        if (check.state === 'unknown') this.store.confirmTurn(session, check.requestId)
        const results = orderResults(this.store.scope, this.store.workspace(order.workspaceId), order, session, check.requestId, evidence)
        this.store.publishResults(check.requestId, results)
        for (const result of results) this.recorded?.(result)
      } catch (error) { failures.push(error) }
    }
    this.checked?.()
    if (failures.length) throw failures[0]
  }

  /** Page by order, not report. Action feeds stay independent on every page. */
  today(offset = 0, approvalOrders: readonly string[] = []): TodayView {
    this.current()
    if (!Number.isSafeInteger(offset) || offset < 0) return workspaceError(400,'请选择有效的位置')
    const questions = new Set(this.store.ownerActions().map(row=>row.orderId))
    const acceptance = new Set(this.store.awaitingAcceptance().map(order => order.id))
    const ranks = new Map([...new Set(approvalOrders)].map((id,i)=>[id,i]))
    const pending = new Set([...approvalOrders,...questions,...acceptance])
    const orders = this.store.todayOrders()
    const active = new Map(orders.map(order => [order.orderId,order]))
    const reports = new Map<string,StoredResult[]>()
    type Entry = {order?:TodayOrder; rows:StoredResult[]; priority:number}
    const entries:Entry[] = []
    for (const row of this.store.resultNotices()) {
      const order = active.get(row.orderId)
      if (row.supersededBy || !order || order.workspaceId !== row.workspaceId || order.sessionId !== row.sessionId) continue
      if (row.kind === 'weekly') {
        if (!row.read) entries.push({rows:[row],priority:3})
        continue
      }
      // Partial checkpoints belong to the same instruction generation as the final delivery.
      const checkpoint = /^checkpoint:(\d+):/.exec(row.requestId ?? '')
      if ((row.traceId ?? INITIAL_WORKSPACE_TRACE) !== order.traceId || checkpoint && Number(checkpoint[1]) !== order.generation ||
        row.read && !finalGeneration(row) && !(order.status==='waiting' && row.kind==='report')) continue
      const rows = reports.get(order.orderId) ?? []
      rows.push(row)
      reports.set(order.orderId,rows)
    }
    for (const order of orders) {
      const rows = reports.get(order.orderId) ?? []
      if (rows.length && rows.every(row => row.read && !row.incomplete) && !pending.has(order.orderId) && !order.paused) {
        // Reading an active final is not an acceptance or an instruction to close.
        if (order.status !== 'waiting') rows.length = 0
      }
      rows.sort((a,b) => (b.delivery ?? 0) - (a.delivery ?? 0) || b.at.localeCompare(a.at) || a.id.localeCompare(b.id))
      const disposition=classifyToday(order,rows[0],ranks.has(order.orderId),questions.has(order.orderId),acceptance.has(order.orderId))
      const priority={decide:0,attention:1,review:2,result:3,active:4}[disposition.category]
      const progressCount=rows.filter(row=>row.kind==='partial').length
      entries.push({order:{...order,disposition,progressCount},rows,priority})
    }
    const rank=(item:Entry)=>ranks.get(item.order?.orderId ?? '') ?? Infinity
    const stable=(item:Entry)=>item.order?.orderId ?? item.rows[0]!.id
    entries.sort((a,b) => a.priority - b.priority || rank(a)-rank(b) ||
      (b.rows[0]?.at ?? '').localeCompare(a.rows[0]?.at ?? '') || stable(a).localeCompare(stable(b)))
    const end = offset + 25
    const page:TodayView = {scope:this.store.scope,orders:[],items:[],...entries.length > end && {nextOffset:end}}
    let extra = 25
    for (const {order,rows} of entries.slice(offset,end)) {
      // Reserve one current delivery for each visible order before spending the shared progress budget.
      const visible = rows.slice(0,1 + extra)
      extra -= Math.max(0,visible.length - 1)
      if (order) page.orders.push({...order,...visible.length < rows.length && {moreReports:true}})
      for (const row of visible) page.items.push({...this.present(row), ...row.incomplete && {incomplete:true},
        ...row === rows[0] && !row.memoryRefs?.length && {preview:row.text.split('**核对记录**',1)[0]!.trim().slice(0,6000)}})
    }
    return page
  }

  list(offset: number): ResultNoticeList {
    this.current()
    if (!Number.isSafeInteger(offset) || offset < 0) return workspaceError(400,'请选择有效的提醒列表位置')
    const unread = (row: StoredResult) => !row.read && !row.supersededBy
    const rows = this.store.resultNotices().sort((a,b) => Number(unread(b)) - Number(unread(a)) || b.at.localeCompare(a.at) || a.id.localeCompare(b.id))
    const end = offset + 25
    return {scope:this.store.scope,items:rows.slice(offset,end).map(row => this.present(row)),unread:rows.filter(unread).length,
      total:rows.length,...(end < rows.length && {nextOffset:end})}
  }
  read(id: string, body: Record<string,unknown>) {
    this.current()
    return this.present(this.store.readResult(id, mutationKey(['v2','notices',id,'read'],body)))
  }
  detail(id: string) {
    this.current()
    const record = this.store.resultNotice(id)
    return {notice:this.present(record),text:record.text}
  }
  attachment(id: string, fileId: string) {
    this.current()
    const notice = this.store.resultNotice(id)
    const origin = this.store.resultSource(notice)
    if (!origin) return workspaceError(404,'这条提醒没有这份附件')
    const {order} = origin
    const session = this.store.traceBinding(origin.session, notice.traceId ?? INITIAL_WORKSPACE_TRACE)
    const ref = notice.attachments.find(file => file.id === fileId)
    if (ref && notice.sessionId === session.id && /^g-\d+$/.test(notice.messageId ?? '') && this.groups) {
      const file = this.groups.attachment(notice, fileId)
      if (!file || fileVersion(file) !== ref.version) return workspaceError(404,'原报告的这版附件暂不可读，可查看提交时的原话')
      return file
    }
    if (!ref || !notice.requestId || notice.sessionId !== session.id) return workspaceError(404,'这条提醒没有这份附件')
    const snapshot = this.source.savedResults?.(session, notice.requestId)
    const message = snapshot?.messages.find(row => row.id === notice.messageId && messageWorkOrder(session,row) === order.id)
    const file = message?.attachments?.some(row => row.id === fileId) && snapshot?.attachments.find(row => row.id === fileId)
    if (!file || fileVersion(file) !== ref.version) return workspaceError(404,'原报告的这版附件暂不可读，可查看提交时的原话')
    return {...file, version: ref.version}
  }
}
