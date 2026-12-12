import { randomUUID } from 'node:crypto'
import { civilTime } from './workspace-civil-time.ts'
import { continueWait, currentWait, nextAction, receiveWait, waitDue, wakeKey, type WaitFollow } from './workspace-wait.ts'
import { latestSlot } from '../core/clock.ts'
import { selectableCalendarDate } from '../core/workspace-calendar.ts'
import type { CommitmentKind, CommitmentSource, FollowupView, OrderCommitment, WeeklyReport, WeeklySchedule } from '../core/workspace-followup.ts'
import { messageWorkOrder, orderEnded, workspaceArchived, type V2Delegation, type V2Message, type V2Session, type V2Transcript } from '../core/workspace-v2.ts'
import { workspaceError, workspaceFingerprint } from './superhub-goals.ts'
import { composeWeeklyReport, dueState, localWeek } from './workspace-followup-report.ts'
import { mutationKey, type Mutation, type WorkspaceV2Store } from './workspace-v2-store.ts'

export interface StoredCommitment extends Omit<OrderCommitment, 'resolved' | 'dueState'> {
  recordedAt: string
  resolvedAt?: string
}
interface StoredSchedule extends WeeklySchedule { revision: string; enabledAt: string }
export interface OrderFollowupState {
  commitments: StoredCommitment[]
  schedule?: StoredSchedule
  reports: WeeklyReport[]
}
/** Supplied only by the host after verifying the current human liaison turn. */
export interface FollowupOwnerEvidence { sessionId: string; messageId: string; text: string; at?: string
  locator?: { sessionId: string; traceId: string; messageId: string } }
type Body = Record<string, unknown>
type Read = (session: V2Session) => Promise<V2Transcript>

function requireText(value: unknown, label: string, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) return workspaceError(400, '请填写有效的' + label)
  return value.trim()
}
function isBody(value: unknown): value is Body {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function deadline(value: unknown): string | undefined {
  if (value === undefined || value === '') return
  if (selectableCalendarDate(value)) return value
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:[0-5]\d)$/.test(value) ||
    !selectableCalendarDate(value.slice(0, 10)) || !Number.isFinite(Date.parse(value))) {
    return workspaceError(400, '到期日需要有效的当地日期，指定时刻请带时区')
  }
  return new Date(value).toISOString()
}
function localDeadline(value:unknown, zone:string) {
  if (typeof value === 'string') {
    const local = /^(\d{4}-\d\d-\d\d)T(\d\d):(\d\d)$/.exec(value)
    if (local) return civilTime(local[1]!,Number(local[2]),Number(local[3]),zone) ??
      workspaceError(400,'此时刻有歧义或不存在，请检查时区和夏令时。')
  }
  return deadline(value)
}
function checkOrder(order: V2Delegation, disable = false) {
  if (!disable && (order.paused || orderEnded(order))) return workspaceError(409, order.status === 'done' ? '这张工单已完成，现有约定和周报仍可查看' : '这张工单已暂停或关闭，现有约定和周报仍可查看')
}

function present(row: StoredCommitment, now: Date, timeZone: string): OrderCommitment {
  const {recordedAt, resolvedAt, ...facts} = row
  return {...facts, resolved: !!resolvedAt, dueState: dueState(row, now, row.condition?.tracking?.zone ?? timeZone)}
}

function weeklySchedule(body: Body, previous: StoredSchedule | undefined, now: Date): StoredSchedule | undefined {
  if (body.enabled === false) return previous && { ...previous, enabled: false, revision: randomUUID() }
  const { weekday, time } = body
  if (body.enabled !== undefined && body.enabled !== true || typeof weekday !== 'number' || !Number.isInteger(weekday) ||
    weekday < 0 || weekday > 6 || typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    return workspaceError(400, '请选择每周的星期和有效的当地时间 HH:mm')
  }
  if (previous?.enabled && previous.weekday === weekday && previous.time === time) return previous
  return { enabled: true, weekday, time, enabledAt: now.toISOString(), revision: randomUUID() }
}

function scopedRecord(raw: Body, messages: Map<string, V2Message>, session: V2Session, owner: FollowupOwnerEvidence | undefined,
  recordedAt: string): StoredCommitment {
  const kind = raw.kind as CommitmentKind
  if (kind !== 'mine' && kind !== 'theirs' && kind !== 'request') return workspaceError(400, '请选择我方承诺、对方承诺或待回应请求')
  const quote = requireText(raw.quote, '原话片段', 4000)
  const person = raw.person === undefined || raw.person === '' ? undefined : requireText(raw.person, '人物称呼', 160)
  const dueAt = deadline(raw.dueAt)
  let source: CommitmentSource
  let original: string
  if (raw.messageId === undefined && owner) {
    if (!owner.sessionId || !owner.messageId || owner.at && !Number.isFinite(Date.parse(owner.at))) return workspaceError(409, '请重新打开本轮接口人对话')
    source = { kind: 'liaison', sessionId: owner.sessionId, messageId: owner.messageId, ...owner.locator, author: '我', at: owner.at ?? recordedAt }
    original = owner.text
  } else {
    const message = messages.get(requireText(raw.messageId, '会话发言标识', 512))
    if (!message) return workspaceError(404, '这张工单的负责会话中没有这条原话')
    if (!Number.isFinite(Date.parse(message.at))) return workspaceError(409, '原话缺少可核对的时间')
    source = { kind: 'session', sessionId: session.id, messageId: message.id, author: message.author, at: message.at,
      ...(message.traceId && {traceId: message.traceId}) }
    original = message.text
  }
  if (!original.includes(quote)) return workspaceError(409, '引文与该条发言不符，请从原话中选择')
  if (person && !original.includes(person)) return workspaceError(409, '请沿用这条原话里的人物称呼，也可以留空')
  const id = workspaceFingerprint([source.kind, source.kind === 'liaison' && owner ? owner.sessionId : source.sessionId,
    source.kind === 'liaison' && owner ? owner.messageId : source.messageId, quote])
  return { id, kind, quote, ...(person && {person}), ...(dueAt && {dueAt}), source, recordedAt }
}

export class WorkspaceFollowup {
  private readonly runs = new Map<string, Promise<void>>()

  constructor(private readonly store: WorkspaceV2Store, private readonly read: Read, private readonly current: () => void,
    private readonly timeZone: string, private readonly now: () => Date = () => new Date(), private readonly allowedSources?: (order:V2Delegation)=>Set<string>,
    private readonly waits?: {follow:WaitFollow; remind?:(key:string,text:string,order:{workspaceId:string;orderId:string},options:{localOnly:true})=>void}) {}

  private sourceView(workspaceId: string, source: CommitmentSource): CommitmentSource {
    const sessionDeletedAt = source.kind === 'session' ? this.store.reference(workspaceId, 'session', source.sessionId)?.deletedAt : undefined
    return sessionDeletedAt ? {...source, sessionDeletedAt} : source
  }

  view(workspaceId: string, orderId: string, reportId?: string): FollowupView {
    this.current()
    const order = this.store.delegation(workspaceId, orderId)
    const sessionDeletedAt = this.store.reference(workspaceId, 'session', order.sessionId)?.deletedAt
    const state = this.store.followupState(workspaceId, orderId)
    const at = this.now()
    const schedule = state.schedule
    const blocked = state.commitments.some(row=>row.condition?.tracking && !row.condition.tracking.needsReview &&
      !row.condition.tracking.stoppedAt && (!row.resolvedAt || row.condition.tracking.arrival && !row.condition.tracking.arrival.acceptedAt) &&
      !currentWait(this.store,order,row,this.store.waitAccess))
    return { scope: this.store.scope, workspaceId, orderId, timeZone: this.timeZone, currentWeek: localWeek(at, this.timeZone),
      ...(sessionDeletedAt && {sessionDeletedAt}),
      nextAction: blocked && !order.paused && !orderEnded(order) ?
        {owner:order.owner,text:'待决定：原会话、分支或授权不可用，已停止自动跟进。请核对后在原会话继续。'} : nextAction(order,state.commitments),
      commitments: state.commitments.map(row => ({...present(row, at, this.timeZone), source: this.sourceView(workspaceId, row.source)})),
      schedule: schedule ? { enabled: schedule.enabled, weekday: schedule.weekday, time: schedule.time } : null,
      reports: [...state.reports].sort((a, b) => b.week.localeCompare(a.week))
        .map(report => ({...report, sources: report.sources.map(source => this.sourceView(workspaceId, source))})), ...(reportId && {reportId}) }
  }

  workspaceView(workspaceId: string, offset = 0, sessionId?: string) {
    this.current()
    if (!Number.isSafeInteger(offset) || offset < 0) return workspaceError(400, '请选择有效的约定列表位置')
    const at = this.now()
    const open = this.store.followupsIn(workspaceId, sessionId).flatMap(({order, commitments}) =>
      commitments.filter(row => !row.resolvedAt).map(row => ({ orderId: order.id, orderTitle: order.title,
        orderStatus: order.status, paused: !!order.paused, sessionId: order.sessionId, commitment: {...present(row, at, this.timeZone),
          source: this.sourceView(workspaceId, row.source)} })))
    const end = offset + 20
    return {scope: this.store.scope, workspaceId, timeZone: this.timeZone, items: open.slice(offset, end),
      total: open.length, ...(end < open.length && {nextOffset: end})}
  }

  async sources(workspaceId: string, orderId: string): Promise<V2Message[]> {
    this.current()
    const order = this.store.delegation(workspaceId, orderId)
    const session = this.store.session(workspaceId, order.sessionId)
    const transcript = await this.read(session)
    this.current()
    if (transcript.complete === false || transcript.issue && transcript.complete !== true) {
      return workspaceError(503, '工单会话暂时无法完整读取，请稍后重试。' + (transcript.issue ?? ''))
    }
    return transcript.messages.filter(message => messageWorkOrder(session, message) === order.id)
  }

  async apply(workspaceId: string, orderId: string, body: Body, owner?: FollowupOwnerEvidence): Promise<FollowupView> {
    this.current()
    const path = ['v2', 'workspaces', workspaceId, 'orders', orderId, 'followup']
    if (owner) path.push('liaison', owner.sessionId, owner.messageId)
    const mutation = mutationKey(path, body)
    const past = this.store.receipt(mutation)
    if (past?.kind === 'followup') return this.view(workspaceId, orderId, past.reportId)
    const order = this.store.delegation(workspaceId, orderId)
    if (body.expectedGeneration !== undefined && body.expectedGeneration !== order.generation) {
      return workspaceError(409, '工单指示已变更，请重新打开工单')
    }
    const disable = body.action === 'schedule' && body.enabled === false
    if (!disable) this.store.session(workspaceId, order.sessionId)
    checkOrder(order, disable)
    const at = this.now()
    if (body.action === 'draft') {
      const reportId = await this.draft(order, mutation, at)
      return this.view(workspaceId, orderId, reportId)
    }

    let records: StoredCommitment[] = []
    if (body.action === 'record') {
      const entries = body.entries === undefined ? [body] : body.entries
      if (!Array.isArray(entries) || entries.length < 1 || entries.length > 30 || !entries.every(isBody)) {
        return workspaceError(400, '请一次提供一到三十项有出处的约定')
      }
      const session = this.store.session(workspaceId, order.sessionId)
      const messages = entries.some(entry => entry.messageId !== undefined || !owner)
        ? await this.sources(workspaceId, orderId) : []
      const byId = new Map(messages.map(message => [message.id, message]))
      records = entries.map(entry => scopedRecord(entry, byId, session, owner, at.toISOString()))
    }
    this.current()
    this.store.saveFollowup(workspaceId, orderId, order.generation, mutation, (state, currentOrder) => {
      checkOrder(currentOrder, disable)
      switch (body.action) {
        case 'record':
          for (const row of records) {
            const existing = state.commitments.find(saved => saved.id === row.id)
            if (!existing) state.commitments.push(row)
            else if (existing.kind !== row.kind || existing.person !== row.person || existing.dueAt !== row.dueAt) {
              return workspaceError(409, '这段原话已经登记过，请核对已有约定')
            }
          }
          break
        case 'track':
        case 'receive':
        case 'retry': {
          if (owner || body.expectedGeneration !== currentOrder.generation) return workspaceError(409,'请在工单中核对当前交接')
          const row = state.commitments.find(saved => saved.id === body.id)
          const prior = row?.condition?.tracking
          if (!row || row.kind !== 'theirs' || !row.person || body.version !== (prior?.version ?? 0) ||
            prior?.stoppedAt || (row.resolvedAt && body.action !== 'retry')) return workspaceError(409,'等待条件已变更，请重新核对')
          const session = this.store.session(workspaceId,currentOrder.sessionId)
          if (session.closed) return workspaceError(409,'请先重新打开原会话')
          const traceId = this.store.assertActiveTrace(session)
          if (body.action === 'track') {
            if (!prior && row.source.kind === 'connector') return workspaceError(409,'旧记录缺少当前授权绑定，请重新核对链接器')
            const zone = prior?.zone ?? this.timeZone
            const checkAt = localDeadline(body.checkAt,zone)
            if (!checkAt || checkAt.length === 10 || Date.parse(checkAt) <= at.getTime()) return workspaceError(400,'请选择未来的检查时刻')
            const material = row.condition?.material ?? requireText(body.material,'资料名称',160)
            if (!row.condition && (!row.quote.includes(material) || row.person === currentOrder.owner)) return workspaceError(409,'请核对原话中的资料和等待对象')
            if (!row.condition) row.condition = {grant:'manual',item:row.quote,material,history:[]}
            if (prior && (prior.traceId !== traceId || prior.schedule && !this.store.waitAccess?.(row.condition.grant,prior.schedule)))
              return workspaceError(409,'原分支或授权已变更，请核对原单')
            if (body.dueAt !== undefined && row.condition.grant === 'manual') {
              const dueAt = localDeadline(body.dueAt,zone)
              if (dueAt && dueAt !== row.dueAt) {
                row.condition.history.push({event:'revised',source:row.source,quote:row.quote,dueAt:row.dueAt})
                row.dueAt = dueAt
              }
            }
            row.condition.tracking = {...prior,traceId,zone,owner:prior?.owner ?? currentOrder.owner,checkAt,
              version:(prior?.version ?? 0)+1,ownerDeadline:body.ownerDeadline ? localDeadline(body.ownerDeadline,zone) : prior?.ownerDeadline,
              notice:undefined,needsReview:undefined}
          } else {
            if (!prior || !currentWait(this.store,currentOrder,row,this.store.waitAccess)) return workspaceError(409,'原分支或授权已变更，暂不交接')
            if (body.action === 'receive') {
              if (row.condition!.grant !== 'manual' || body.person !== row.person || body.material !== row.condition!.material)
                return workspaceError(409,'请核对供应商及约定资料')
              const contents = requireText(body.contents,'已收到的资料内容',3500)
              receiveWait(currentOrder,row,{kind:'manual',sessionId:session.id,traceId,messageId:mutation.id,author:'我',at:at.toISOString()},
                '已收到' + row.person + '的' + row.condition!.material + '：' + contents,at.toISOString())
            } else {
              const arrival = prior.arrival
              if (!arrival || arrival.queuedAt) return workspaceError(409,'交接已排队或未登记到件，请核对原会话')
              arrival.generation = currentOrder.generation
              arrival.recovery = (arrival.recovery ?? 0)+1
              arrival.attempts = 0
              prior.version++
              delete prior.notice
            }
          }
          break
        }
        case 'resolve': {
          const id = requireText(body.id, '约定标识', 160)
          const row = state.commitments.find(saved => saved.id === id)
          if (!row) return workspaceError(404, '这张工单里没有这条约定')
          row.resolvedAt ??= at.toISOString()
          break
        }
        case 'schedule':
          state.schedule = weeklySchedule(body, state.schedule, at)
          break
        default:
          return workspaceError(400, '找不到这项工单跟进操作')
      }
      return undefined
    })
    if (body.action === 'receive' || body.action === 'retry') await this.checkWaits(orderId)
    return this.view(workspaceId, orderId)
  }

  /** Re-read the active generation for displayed notices as well as before enqueue. */
  waitNeeded(key:string, workspaceId:string, orderId:string) {
    try {
      const order = this.store.delegation(workspaceId,orderId)
      if (workspaceArchived(this.store.workspace(workspaceId))) return false
      return this.store.followupState(workspaceId,orderId).commitments.some(row=>
        waitDue(order,row,this.now()) && wakeKey(order,row)===key && currentWait(this.store,order,row,this.store.waitAccess))
    } catch { return false }
  }

  private async checkWaits(orderId?:string) {
    if (!this.waits) return
    this.current()
    const now = this.now()
    const jobs:Promise<void>[] = []
    for (const {order,commitments} of this.store.waitingOrders(orderId)) {
      for (const row of commitments) {
        const track = row.condition?.tracking
        if (!track || track.arrival?.acceptedAt || row.resolvedAt && !track.arrival ||
            !currentWait(this.store,order,row,this.store.waitAccess)) continue
        const arrival = track.arrival
        if (arrival && !arrival.queuedAt && arrival.attempts < 3 && arrival.generation === order.generation) {
          jobs.push(continueWait(this.store,order,row,this.waits.follow,this.store.waitAccess).catch(()=>{}))
          continue
        }
        if (!this.waits.remind || !waitDue(order,row,now)) continue
        const key = wakeKey(order,row)
        if (track.notice?.key === key || !this.waitNeeded(key,order.workspaceId,order.id)) continue
        const text = '「' + order.title + '」' + track.owner + (arrival ?
          ' 仍负责跟进。资料已收到，尚无接手回执，请在原工单核对或恢复。' :
          ' 正等' + row.person + '的' + row.condition!.material + '，检查时仍未收到，请在工单核对。')
        // A crash after enqueue replays the same outbox key.
        this.waits.remind(key,text,{workspaceId:order.workspaceId,orderId:order.id},{localOnly:true})
        if (!this.waitNeeded(key,order.workspaceId,order.id)) continue
        this.store.saveFollowup(order.workspaceId,order.id,order.generation,mutationKey(['wait-notice'],{requestId:'wait-'+workspaceFingerprint(key)}),state=>{
          const saved = state.commitments.find(item=>item.id===row.id)!
          saved.condition!.tracking!.notice = {key,at:now.toISOString()}
          return undefined
        })
      }
    }
    await Promise.all(jobs)
  }

  private async draft(order: V2Delegation, mutation: Mutation, asOf: Date, scheduleRevision?: string) {
    const week = localWeek(asOf, this.timeZone)
    const previous = this.store.followupState(order.workspaceId, order.id).reports.find(row => row.week === week)
    const messages = previous ? [] : await this.sources(order.workspaceId, order.id)
    this.current()
    return this.store.saveFollowup(order.workspaceId, order.id, order.generation, mutation, (state, currentOrder) => {
      checkOrder(currentOrder)
      if (scheduleRevision && (!state.schedule?.enabled || state.schedule.revision !== scheduleRevision)) {
        return workspaceError(409, '周报交付时间已变更，将按新的安排处理')
      }
      const existing = state.reports.find(report => report.week === week)
      if (existing) return existing.id
      const allowed = currentOrder.staffId ? this.allowedSources?.(currentOrder) ?? new Set<string>() : undefined
      const currentMessages = allowed ? messages.filter(m=>allowed.has(m.id)) : messages
      const commitments = allowed ? state.commitments.filter(c=>c.source.kind!=='session' || allowed.has(c.source.messageId)) : state.commitments
      const report = composeWeeklyReport(currentOrder, currentMessages, commitments, asOf, this.now(), this.timeZone, randomUUID())
      state.reports.push(report)
      return report.id
    }, !!scheduleRevision)
  }

  /** Independent responsibilities recheck their current generation and schedule at publication. */
  async tick() {
    this.current()
    const now = this.now()
    const jobs: Promise<void>[] = [this.checkWaits()]
    for (const order of this.store.scheduledFollowups()) {
      const state = this.store.followupState(order.workspaceId, order.id)
      const plan = state.schedule!
      const [hour, minute] = plan.time.split(':').map(Number)
      const slot = latestSlot({ kind: 'daily', days: [plan.weekday], minute: hour! * 60 + minute! }, now, this.timeZone)
      if (!slot || slot.getTime() < Math.floor(Date.parse(plan.enabledAt) / 60_000) * 60_000) continue
      const week = localWeek(slot, this.timeZone)
      if (state.reports.some(report => report.week === week)) continue
      const key = workspaceFingerprint(['weekly', order.workspaceId, order.id, week, plan.revision, order.generation])
      let run = this.runs.get(key)
      if (!run) {
        const mutation = mutationKey(['weekly', order.workspaceId, order.id, week], {requestId: 'weekly-' + key})
        run = this.draft(order, mutation, slot, plan.revision).then(() => {}).finally(() => this.runs.delete(key))
        this.runs.set(key, run)
      }
      jobs.push(run)
    }
    const outcomes = await Promise.allSettled(jobs)
    const failed = outcomes.find(item => item.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
  }
}
