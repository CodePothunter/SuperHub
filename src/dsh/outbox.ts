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
import { SchedulePrivateFiles } from './schedule-private.ts'

export interface PushState {
  push: 'pending' | 'pushed' | 'local' | 'failed'
  attempts: number
}

/** Room questions keep their own durable state. Only redacted text crosses this boundary. */
export interface RoomPushes {
  pendingQuestions(): Pick<Notice, 'key' | 'at' | 'text' | 'attempts'>[]
  finishQuestions(updates: ReadonlyMap<string, PushState>): void
}

export interface Notice extends PushState {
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
type Delivery = { items: string[]; accepted: boolean }
type Send = (text: string, items: string[]) => Promise<void>
const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const identity = (row: Pick<Notice,'key'|'at'|'text'>) => hash(row.key, row.at, row.text)

function readDelivery(file: string): Delivery | undefined {
  if (!existsSync(file)) return
  const record = JSON.parse(readFileSync(file, 'utf8'))
  if (typeof record?.accepted !== 'boolean' || !Array.isArray(record.items) || !record.items.length ||
      record.items.length > 6 || !record.items.every((id: unknown) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) ||
      new Set(record.items).size !== record.items.length) throw Error('外推记录损坏，已暂停外推')
  return record
}

function saveDelivery(file: string, record: Delivery) {
  writeFileSync(file + '.tmp', JSON.stringify(record), { mode: 0o600 })
  renameSync(file + '.tmp', file)
}

const KEEP = 400
const MAX_ATTEMPTS = 5

export class Outbox {
  private notices: Notice[] = []
  private readonly privateFiles: SchedulePrivateFiles
  private damaged = false
  constructor(private readonly file: string, warn: (message: string) => void = () => {}) {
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
    if (this.notices.some(row => row.schedule?.content === 'connector' && !row.connectorRef)) {
      this.save(this.notices.map(row => this.publicNotice(row)))
    }
  }

  /** Runtime can also keep an open decision after its reading receipt arrives. */
  private keepOpen: (notice: Notice) => boolean = notice => !notice.readAt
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

  has(key: string): boolean { return this.notices.some(n => n.key === key) }

  get(key: string): Notice | undefined { return this.notices.find(n => n.key === key) }

  /** 放进发件箱；同一个 key 说过就不再说。正文默认最长 600 字，定时安排的汇总可放宽（maxLength）。 */
  enqueue(key: string, text: string, now: Date, ticketId?: string,
    options: Pick<Notice, 'kind' | 'assignmentId' | 'delivery' | 'order' | 'schedule'> & { localOnly?: boolean; maxLength?: number } = {}): boolean {
    if (this.has(key)) return false
    const { localOnly, maxLength = 600, ...details } = options
    this.save([...this.notices,this.publicNotice({ key, at: now.toISOString(), readAt: null, text: text.trim().slice(0, maxLength),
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

  dispatch(send: Send | undefined, quiet: boolean, rooms?: RoomPushes): Promise<string | undefined> {
    return this.sending ??= this.dispatchBatch(send, quiet, rooms).finally(() => { this.sending = undefined })
  }

  private async dispatchBatch(send: Send | undefined, quiet: boolean, rooms?: RoomPushes) {
    if (this.damaged) return
    const file = this.file + '.delivery'
    const prior = readDelivery(file)
    if (!prior?.accepted && send && quiet) return
    const pending = [...this.notices.filter(n => n.push === 'pending'), ...(rooms?.pendingQuestions() ?? [])]
      .sort((a, b) => a.at.localeCompare(b.at))
    // Never fill holes in an uncertain batch with newly arrived messages.
    const byId = new Map(pending.map(n => [identity(n), n]))
    const replay = prior?.items.flatMap(id => byId.get(id) ?? []) ?? []
    if (prior && !replay.length) rmSync(file)
    if (!pending.length || send && quiet && !replay.length) return
    const accepted = !!prior?.accepted && !!replay.length
    const batch = replay.length ? replay : send ? pending.slice(0, 6) : pending
    let failure: string | undefined
    if (send && !accepted) {
      const items = batch.map(identity)
      saveDelivery(file, { items, accepted:false })
      try {
        await send('接口人提醒\n' + batch.map(n => '· ' + n.text).join('\n'), items)
      } catch (error) { failure = String(error) }
      // Reconcile partial writes locally if the process exits between the two stores.
      if (failure === undefined) saveDelivery(file, { items, accepted:true })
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
