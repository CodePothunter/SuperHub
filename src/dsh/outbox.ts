/**
 * 发件箱：把"需要主人知道的事"主动送到他面前。
 *
 * 原则是先安静：待主人决定、工作结果、每天一条的早间态势和系统问题进入发件箱。
 * 每条消息有一个 key，同一件事只说一次；发过的记录同时是"已经告诉过主人什么"的记忆。
 *
 * 两个渠道：作战台里接口人对话中的提醒（总是有）；可选的推送（配置了 CHIEF_NOTIFY_URL 才有，
 * 安静时段不推，攒到早上一起发；多条合并成一条）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import type { ConnectorScheduleResult, ScheduleContent } from '../core/schedules.ts'
import { approvalReminder, reminderWindow, type ReminderClock } from '../core/reminder-policy.ts'
import { SchedulePrivateFiles } from './schedule-private.ts'

export interface PushState {
  push: 'pending' | 'pushed' | 'local' | 'failed'
  attempts: number
}

/** Room questions keep their own durable state. Only redacted text crosses this boundary. */
export interface RoomPushes {
  pendingQuestions(): Pick<Notice, 'key' | 'at' | 'text' | 'attempts' | 'recipient'>[]
  finishQuestions(updates: ReadonlyMap<string, PushState>): void
}

export interface Notice extends PushState {
  /** Only a fingerprint, never a webhook or its token, enters the queue. */
  recipient?: string
  expiresAt?: string
  orderGeneration?: number
  orderAuthority?: string
  readAt?: string | null
  key: string
  at: string
  text: string
  ticketId?: string
  kind?: 'result'
  assignmentId?: string
  delivery?: { path: string; version: string; title: string }
  /** SuperHub 2.0 工单：提醒里的「打开工单」直接定位到这张单。 */
  order?: NoticeOrder
  /** 定时安排到点的提醒：来自哪条安排（「停用」「在设置中查看」按它操作）。 */
  schedule?: NoticeSchedule
  /** Private connector result. Generic notice consumers and push only see the public status. */
  connectorRef?: string
}

export interface NoticeOrder { workspaceId: string; orderId: string; orderDeletedAt?: string }
export interface OpenOrdersNotice {
  total: number
  shown: (NoticeOrder & { generation: number })[]
}
export interface NoticeSchedule {
  /** Private owner navigation only. Opening a receipt never reconciles it. */
  connectorIssue?: {connectorId:string; runId?:string}
  id: string
  title: string
  when: string
  /** 产出时安排的内容类别。旧记录没有这一项。 */
  content?: ScheduleContent
  /** Exactly the complete order rows printed in an open-orders summary. */
  openOrders?: OpenOrdersNotice
  summary?: string
  profileImports?: ConnectorScheduleResult['profileImports']
  workspaces?: ConnectorScheduleResult['workspaces']
}

// One immutable attempt across both stores. No destination or message content on disk.
type Delivery = { items: string[]; accepted: boolean; sentAt?: number }
type Send = (text: string, items: string[]) => Promise<void>
const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const identity = (row: Pick<Notice,'key'|'at'|'text'>) => hash(row.key, row.at, row.text)

function readDelivery(file: string): Delivery | undefined {
  if (!existsSync(file)) return
  const record = JSON.parse(readFileSync(file, 'utf8'))
  if (typeof record?.accepted !== 'boolean' || !Array.isArray(record.items) || !record.items.length ||
      record.sentAt!==undefined && (!record.accepted || !Number.isFinite(new Date(record.sentAt).getTime()) || typeof record.sentAt!=='number') ||
      record.items.length > 6 || !record.items.every((id: unknown) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) ||
      new Set(record.items).size !== record.items.length) throw Error('外推记录损坏，已暂停外推')
  return record
}

function saveDelivery(file: string, record: Delivery) {
  writeFileSync(file + '.tmp', JSON.stringify(record), { mode: 0o600 })
  renameSync(file + '.tmp', file)
}

// A push can span several independent notices and the room store. Count it
// once, even if the accepted delivery is replayed after a partial write.
function recentPushes(file:string,now:number):Record<string,number> {
  if (!existsSync(file)) return {}
  const history=JSON.parse(readFileSync(file,'utf8'))
  if (!history || typeof history!=='object' || Array.isArray(history) ||
      !Object.entries(history).every(([id,at])=>/^[a-f0-9]{64}$/.test(id) && typeof at==='number' && Number.isFinite(at))) {
    throw new Error('推送次数记录损坏，已暂停推送')
  }
  return Object.fromEntries(Object.entries(history as Record<string,number>).filter(([,at])=>now-at<72*3_600_000))
}
function countPush(file:string,delivery:Delivery) {
  if (delivery.sentAt===undefined) return
  const history=recentPushes(file,delivery.sentAt)
  history[hash(...delivery.items)]=delivery.sentAt
  writeFileSync(file+'.tmp',JSON.stringify(history),{mode:0o600})
  renameSync(file+'.tmp',file)
}

type Pending=Pick<Notice,'key'|'text'|'at'|'attempts'|'expiresAt'|'order'|'orderGeneration'|'orderAuthority'>
function summary(batch:readonly Pending[]) {
  const lines=new Map<string,{text:string;count:number}>()
  for (const row of batch) {
    // Collapse only equal progress on one order. Decisions, versions,
    // recipients and the original event receipts stay independent.
    const id=row.order && row.key.startsWith('workspace-stalled:')
      ? JSON.stringify([row.order.workspaceId,row.order.orderId,row.orderGeneration,row.orderAuthority,row.text]) : row.key
    const line=lines.get(id)
    if (line) line.count++
    else lines.set(id,{text:row.text,count:1})
  }
  return '接口人提醒\n'+[...lines.values()].map(line=>'· '+line.text+(line.count>1?'（共 '+line.count+' 次）':'')).join('\n')
}

export const openDecisionKey = (key:string) => /^(workspace-(approval|acceptance|stalled|question|wait)|approval|need|stuck):/.test(key)

const KEEP = 400
const MAX_ATTEMPTS = 5

export class Outbox {
  private notices: Notice[] = []
  private readonly privateFiles: SchedulePrivateFiles
  private damaged = false
  constructor(private readonly file: string, warn: (message: string) => void = () => {}, private readonly recipient?:()=>string|undefined) {
    mkdirSync(dirname(file), { recursive: true })
    this.privateFiles = new SchedulePrivateFiles(dirname(file), 'schedule-notices')
    if (existsSync(file)) try {
      const rows = JSON.parse(readFileSync(file, 'utf8'))
      if (!Array.isArray(rows)) throw Error('发件箱损坏，请恢复备份')
      this.notices = rows
    } catch {
      this.damaged = true
      warn('发件箱损坏，已暂停外推。请恢复 ops/outbox.json 后重启。')
      return
    }
    this.privateFiles.retain(this.notices.map(row => row.connectorRef))
    // Previous installations kept approval payloads in the queue. Remove
    // them before projecting history or dispatching; a changed body must not
    // be replayed as a new delivery of a potentially acknowledged batch.
    const safe = this.notices.map(row=>{
      const sanitized=this.publicNotice(row)
      if (row.push==='pending' && sanitized.text!==row.text && approvalReminder(row.key)) sanitized.push='local'
      return sanitized
    })
    if (safe.some((row,i)=>row!==this.notices[i])) this.save(safe)
  }

  /** Runtime can also keep an open decision after its reading receipt arrives. */
  private keepOpen: (notice: Notice) => boolean = notice => !notice.readAt || openDecisionKey(notice.key)
  retainOpen(check: (notice: Notice) => boolean) { this.keepOpen = check }

  private save(rows = this.notices): void {
    if (this.damaged) throw Error('发件箱损坏，请恢复备份后重启')
    const retained = rows.filter((n, i) => i >= rows.length - KEEP || n.push === 'pending' || this.keepOpen(n))
    writeFileSync(`${this.file}.tmp`, `${JSON.stringify(retained, null, 1)}\n`)
    renameSync(`${this.file}.tmp`, this.file)
    this.notices = retained
    this.privateFiles.retain(retained.map(row => row.connectorRef))
  }

  private publicNotice(row: Notice): Notice {
    const reminder=approvalReminder(row.key,row.expiresAt)
    if (reminder) return reminder===row.text ? row : {...row,text:reminder}
    const s = row.schedule
    if (s?.content !== 'connector' || row.connectorRef) return row
    const connectorRef = this.privateFiles.put(row.key, {text:row.text,schedule:s})
    const orders = s.workspaces?.filter(ref => ref.delegationId).length ?? 0
    const text = s.profileImports && s.workspaces
      ? `定时链接器执行完成，核对资料 ${s.profileImports.length} 份，工单 ${orders} 张，会话 ${s.workspaces.length - orders} 场。`
      : '定时链接器有新的执行回执，请到接口人对话查看。'
    return {...row,text,connectorRef,schedule:{id:s.id,title:'定时链接器',when:s.when,content:s.content}}
  }

  /** Only called when projecting notifications to the owner. A missing private record leaves its public status intact. */
  forOwner(notice: Notice): Notice {
    if (!notice.connectorRef || notice.schedule?.content !== 'connector') return notice
    const details = this.privateFiles.get<Pick<Notice,'text'|'schedule'>>(notice.key,notice.connectorRef)
    return details ? {...notice,...details} : notice
  }

  recipientKey() { return this.recipient && hash(this.recipient() ?? '') }

  has(key: string): boolean { return this.notices.some(n => n.key === key) }

  get(key: string): Notice | undefined { return this.notices.find(n => n.key === key) }

  /** 放进发件箱；同一个 key 说过就不再说。正文默认最长 600 字，定时安排的汇总可放宽（maxLength）。 */
  enqueue(key: string, text: string, now: Date, ticketId?: string,
    options: Pick<Notice, 'kind' | 'assignmentId' | 'delivery' | 'order' | 'schedule' | 'expiresAt' | 'orderGeneration' | 'orderAuthority'> & { localOnly?: boolean; maxLength?: number } = {}): boolean {
    if (this.has(key)) return false
    const { localOnly, maxLength = 600, ...details } = options
    this.save([...this.notices,this.publicNotice({ key, at: now.toISOString(), readAt: null, text: text.trim().slice(0, maxLength),
      ...this.recipient && {recipient:this.recipientKey()},
      push: localOnly ? 'local' : 'pending', attempts: 0, ...ticketId ? { ticketId } : {}, ...details })])
    return true
  }

  /** In-memory public metadata only. Private connector bodies are loaded separately via forOwner. */
  entries(): readonly Notice[] { return this.notices }

  recent(limit: number): Notice[] { return this.notices.slice(-limit) }

  /** 撤下不再该出现的提醒（不显示、不补推）。按稳定的 key 判断，重复调用没有副作用。返回撤下的条数。 */
  retire(predicate: (notice: Notice) => boolean): number {
    const kept = this.notices.filter(notice => !predicate(notice))
    const removed = this.notices.length - kept.length
    if (removed) this.save(kept)
    return removed
  }

  private update(change: (notice: Notice) => Notice) {
    const rows = this.notices.map(change)
    if (rows.some((n, i) => n !== this.notices[i])) this.save(rows)
  }

  markRead(keys: ReadonlySet<string>, at: string) {
    this.update(n => keys.has(n.key) && !n.readAt ? { ...n, readAt: at } : n)
  }

  /** Resolved decisions keep their in-app history but must not be retried. */
  keepLocal(predicate: (notice: Notice) => boolean) {
    this.update(n => n.push === 'pending' && predicate(n) ? { ...n, push: 'local' } : n)
  }

  private sending?: Promise<string | undefined>

  dispatch(send: Send | undefined, clock: boolean | ReminderClock, rooms?: RoomPushes): Promise<string | undefined> {
    return this.sending ??= this.dispatchBatch(send, clock, rooms).finally(() => { this.sending = undefined })
  }

  private async dispatchBatch(send: Send | undefined, clock: boolean | ReminderClock, rooms?: RoomPushes) {
    if (this.damaged) return
    const ordinaryFile=this.file+'.delivery', urgentFile=this.file+'.urgent'
    const ordinary=readDelivery(ordinaryFile), urgent=readDelivery(urgentFile)
    const pace=this.file+'.pushes'
    if (ordinary?.accepted) countPush(pace,ordinary)
    const now=typeof clock==='boolean' ? Date.now() : +clock.now
    // Carry over old or unbound rows in the local history only. No payload
    // queued for an earlier webhook may move to a new recipient.
    const recipient=this.recipientKey()
    this.keepLocal(row=>row.recipient!==recipient || !!row.expiresAt && !(Date.parse(row.expiresAt)>now))
    const questions=rooms?.pendingQuestions() ?? []
    const changed=questions.filter(row=>row.recipient!==recipient)
    if (changed.length) rooms!.finishQuestions(new Map(changed.map(row=>[row.key,{push:'local',attempts:row.attempts}])))
    const pending:Pending[] = [...this.notices.filter(n => n.push === 'pending'), ...questions.filter(row=>row.recipient===recipient)]
      .sort((a, b) => a.at.localeCompare(b.at))
    const byId = new Map(pending.map(n => [identity(n), n]))
    // Keep urgent retries independent of an uncertain ordinary delivery.
    // Never fill holes in a retry with fresh notices. Finalize acknowledged
    // batches before selecting another one, even after a settings change.
    const outstanding=(journal:string,record?:Delivery)=>{
      const rows=record?.items.flatMap(id=>byId.get(id) ?? []) ?? []
      if (record && !rows.length) rmSync(journal)
      return rows
    }
    const retry=outstanding(ordinaryFile,ordinary), dueRetry=outstanding(urgentFile,urgent)
    if (!pending.length) return
    const deadline=(n:Pending)=>n.expiresAt ? Date.parse(n.expiresAt) : Infinity
    const due=typeof clock==='boolean' ? [] : pending.filter(n=>deadline(n)-now<=15*60_000)
    const prioritize=!(ordinary?.accepted && retry.length) && !!(dueRetry.length || due.length)
    const file=prioritize ? urgentFile : ordinaryFile
    const replay=prioritize ? dueRetry : retry
    const accepted=!!replay.length && !!(prioritize ? urgent : ordinary)?.accepted
    let batch=replay.length ? replay : prioritize
      ? due.sort((a,b)=>deadline(a)-deadline(b) || a.key.localeCompare(b.key)) : pending
    const countOrdinary=typeof clock!=='boolean' && !prioritize
    if (send && !accepted) {
      if (clock===true) return
      if (typeof clock!=='boolean') {
        const permit=reminderWindow(clock,Object.values(recentPushes(pace,now)))
        if (prioritize ? !permit.urgent : !permit.ordinary || !permit.ready(batch[0]!.at)) return
      }
      batch=batch.slice(0,6)
    }
    let failure: string | undefined
    if (send && !accepted) {
      const items = batch.map(identity)
      saveDelivery(file, { items, accepted:false })
      try {
        await send(summary(batch), items)
      } catch (error) { failure = String(error) }
      // Reconcile partial writes locally if the process exits between the two stores.
      if (failure === undefined) {
        const completed={items, accepted:true, ...countOrdinary && {sentAt:now}}
        saveDelivery(file,completed)
        countPush(pace,completed)
      }
    }

    const updates = new Map<string, PushState>()
    let gaveUp = false
    for (const n of batch) {
      const attempts = n.attempts + Number(failure !== undefined)
      const push = !send && !accepted ? 'local' : failure === undefined ? 'pushed' : attempts >= MAX_ATTEMPTS ? 'failed' : 'pending'
      if (push === 'failed') gaveUp = true
      updates.set(n.key, { push, attempts })
    }
    // Merge into the latest state after I/O, preserving concurrent reads, retirements and answers.
    this.update(n => n.push === 'pending' && byId.has(identity(n)) && updates.has(n.key) ? { ...n, ...updates.get(n.key) } : n)
    rooms?.finishQuestions(updates)
    if (failure === undefined || gaveUp) rmSync(file, { force:true })
    if (gaveUp) return `推送失败 ${MAX_ATTEMPTS} 次，已放弃重试（作战台里仍能看到）：${failure}`
  }
}

/**
 * 按地址类型发送：飞书自定义机器人、ntfy（纯文本），其余按通用 JSON `{ text }` 发。
 * 地址来自环境变量 CHIEF_NOTIFY_URL（不进 git）；没配置时返回 undefined。
 */
export function makeNotifier(url: string | undefined): Send | undefined {
  if (!url) return undefined
  let target: URL
  try { target = new URL(url) } catch { return undefined }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return undefined
  const feishu = /(^|\.)feishu\.cn$|(^|\.)larksuite\.com$/.test(target.hostname)
  const ntfy = /(^|\.)ntfy\./.test(target.hostname) || target.hostname.startsWith('ntfy')
  return async (text, items) => {
    const init: RequestInit = ntfy
      ? { method: 'POST', body: text, headers: { 'content-type': 'text/plain; charset=utf-8', title: '=?UTF-8?B?' + Buffer.from('接口人').toString('base64') + '?=' } }
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(feishu ? { msg_type: 'text', content: { text } } : { text }) }
    const headers = new Headers(init.headers)
    headers.set('Idempotency-Key', hash(...items))
    headers.set('X-SuperHub-Items', items.join(','))
    const response = await fetch(target, { ...init, headers, signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`推送地址返回 ${response.status}`)
  }
}
