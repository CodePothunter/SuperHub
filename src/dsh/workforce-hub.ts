import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readCapabilities, type DeviceCapabilities } from '../core/device-capabilities.ts'
import { redactSecrets } from '../core/redact.ts'
import { capabilitiesDigest } from './device-capabilities.ts'
import { MAX_WORKFORCE_FILES, validateFiles, validateInputs } from './workforce-files.ts'
import { API_PREFIX, json, serveApi, type Route } from './http.ts'
import type { WorkforceGate } from './workforce-gate.ts'
import { readContextQuery, WORKFORCE_CREDENTIAL, WORKFORCE_EVENT_REJECTED, WORKFORCE_UPGRADE, workforceCredential } from './workforce-protocol.ts'
import type { WorkforceCheck, WorkforceCommand, WorkforceContextPage, WorkforceContextQuery, WorkforceEvent, WorkforceStatus } from './workforce-protocol.ts'

const POLL_MS = 15_000
const POLL_PAYLOAD_BYTES = 4 * 1024 * 1024 - 1024
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
// The owner can identify an outstanding invitation after a reload without receiving the join code or its stored digest.
const invitationId = (codeHash: string) => digest('invitation:' + codeHash)
const validName = (value: unknown): value is string => typeof value === 'string' && !!value.trim() &&
  value.trim().length <= 100 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(value)
const conflict = (message: string) => Object.assign(new Error(message), {status:409})
const token = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v)
const PATHS = ['/workforce/join','/workforce/poll','/workforce/event','/workforce/check','/workforce/context']
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512 && !v.includes('\0')
const capabilitiesHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)

/** 只允许最终回话携带交付物。工具参数和原生命令输出不落到中心。 */
function readEvent(value: unknown): WorkforceEvent {
  const e = value as Partial<WorkforceEvent> | undefined
  if (!e || !id(e.executionId) || !id(e.deliveryId) || !id(e.eventId)
    || !e.kind || !['received','accepted','rejected','stepped','tool','touched','finished','stopped','unknown'].includes(e.kind)
    || (e.text !== undefined && typeof e.text !== 'string')
    || (e.status !== undefined && !['completed','failed','cancelled'].includes(e.status))
    || (e.toolCalls !== undefined && (!Number.isSafeInteger(e.toolCalls) || e.toolCalls < 0))) {
    throw new Error('节点事件格式错误')
  }
  if ((e.files !== undefined || e.deliveryIssues !== undefined) && e.kind !== 'finished')
    throw new Error('仅最终回话可附带交付文件')
  if (e.text && Buffer.byteLength(e.text) > 256 * 1024) throw Object.assign(new Error('节点回话过长'), {status:413})
  const files = e.files === undefined ? undefined : validateFiles(e.files)
  const issues = e.deliveryIssues
  if (issues !== undefined && (!Array.isArray(issues) || issues.length > MAX_WORKFORCE_FILES ||
      issues.some(issue => typeof issue !== 'string' || !issue.trim() || issue.length > 500 || /[\x00-\x1f]/.test(issue))))
    throw new Error('节点交付问题格式错误')
  const usage = e.planUsage
  if (usage !== undefined && (e.kind !== 'finished' && e.kind !== 'stopped' || !usage ||
    !Number.isSafeInteger(usage.tools) || [usage.tools, usage.calls, usage.actions].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)))) {
    throw new Error('节点计划用量无效')
  }
  return {
    ...files && {files}, ...issues && {deliveryIssues:issues.map(issue => /[\\/]/.test(issue) ? '工作节点交付文件不可用，请核对后重新交付。' : redactSecrets(issue))},
    ...usage && {planUsage:{tools:usage.tools, calls:usage.calls, actions:usage.actions}},
    executionId: e.executionId, deliveryId: e.deliveryId, eventId: e.eventId, kind: e.kind,
    text: e.kind === 'tool' || e.kind === 'touched' || e.kind === 'received' ? undefined : e.text,
    status: e.status, toolCalls: e.toolCalls,
  }
}

type ContextReader = (query: WorkforceContextQuery) => WorkforceContextPage

type Listener = (event: WorkforceEvent) => void
interface Poll { at:number; orders:boolean; files:boolean; context:boolean; coding:boolean }

/** 一个待接入槽，多个已确认工作节点。设备密钥只保存摘要，投递与事件各自有持久回执。 */
export class WorkforceHub {
  private db?: DatabaseSync
  private readonly home: string
  private readonly file: string
  private readonly waits = new Map<() => void, string>()
  private readonly listeners = new Map<string, Listener>()
  private readonly contexts = new Map<string, {deliveryId: string; read: ContextReader}>()
  private closed = false
  private readonly polls = new Map<string, Poll>()
  private gate?: Pick<WorkforceGate, 'check'>
  private readonly checks = new Map<AbortController, string>()
  private readonly revocations = new Set<(deviceId: string) => void>()
  /** Each confirmed device's latest report, mirrored from `pairing`. `hash` is the digest the node last acknowledged. */
  private readonly reports = new Map<string, {value: DeviceCapabilities; hash: string; at: number}>()
  /** In memory only: the digest of a report this center refused, so the node is not asked to resend it on every poll. */
  private readonly refusedReports = new Map<string, string>()

  /** In-process only: the owner removed a device. Nothing is written to the event journal. */
  onRevoke(listener: (deviceId: string) => void) {
    this.revocations.add(listener)
    return () => { this.revocations.delete(listener) }
  }

  bindContext(executionId: string, deliveryId: string, read: ContextReader) {
    const binding = {deliveryId, read}
    this.contexts.set(executionId, binding)
    return () => {
      if (this.contexts.get(executionId) === binding) this.contexts.delete(executionId)
    }
  }

  attachGate(gate: Pick<WorkforceGate, 'check'>) {
    this.gate = gate
    return () => {
      if (this.gate !== gate) return
      this.gate = undefined
      this.cancelChecks()
    }
  }

  private cancelChecks(deviceId?: string) {
    for (const [check, target] of this.checks) {
      if (deviceId && deviceId !== target) continue
      this.checks.delete(check)
      check.abort()
    }
  }

  constructor(home: string, private readonly warn?: (message: string) => void) {
    this.home = join(home, 'workforce-hub')
    this.file = join(this.home, 'hub.db')
    if (existsSync(this.file)) this.open()
  }

  private open() {
    if (this.closed) throw conflict('中心已关闭')
    if (this.db) return this.db
    mkdirSync(this.home, {recursive: true, mode: 0o700})
    const db = new DatabaseSync(this.file)
    try {
      chmodSync(this.file, 0o600)
      db.exec(`
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS file_receipts (
          delivery TEXT PRIMARY KEY, inputs TEXT, capable INTEGER NOT NULL DEFAULT 0, finished TEXT
        );
        CREATE TABLE IF NOT EXISTS context_grants (delivery TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS authorization_receipts (request TEXT PRIMARY KEY, delivery TEXT);
        CREATE TABLE IF NOT EXISTS deliveries (
          delivery TEXT PRIMARY KEY, device TEXT NOT NULL, execution TEXT NOT NULL,
          kind TEXT NOT NULL, binding TEXT NOT NULL, payload TEXT, pending INTEGER NOT NULL DEFAULT 1,
          retryAt INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS deliveries_execution ON deliveries(execution);
        CREATE INDEX IF NOT EXISTS deliveries_queue ON deliveries(device) WHERE pending=1;
        CREATE INDEX IF NOT EXISTS deliveries_unsettled ON deliveries(device,kind) WHERE pending<>0;
        CREATE TABLE IF NOT EXISTS events (
          event TEXT PRIMARY KEY, device TEXT NOT NULL, execution TEXT NOT NULL,
          fingerprint TEXT NOT NULL, payload TEXT, disposition TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS replay ON events(device,execution) WHERE payload IS NOT NULL;
        CREATE INDEX IF NOT EXISTS event_state ON events(execution,disposition);
      `)
      // Preserve old credentials, in-flight invitations and nullable timestamps atomically.
      db.exec('BEGIN IMMEDIATE')
      // Unpublished receipts without their delivery can never be cleaned up. Their deliveries are long gone.
      if (!db.prepare('PRAGMA table_info(authorization_receipts)').all().some(row => row.name === 'delivery'))
        db.exec('ALTER TABLE authorization_receipts ADD COLUMN delivery TEXT; DELETE FROM authorization_receipts')
      db.exec('CREATE INDEX IF NOT EXISTS authorization_delivery ON authorization_receipts(delivery)')
      const fields = db.prepare('PRAGMA table_info(pairing)').all().map(row => row.name)
      const legacy = fields.includes('singleton')
      if (legacy) db.exec('ALTER TABLE pairing RENAME TO old_pairing')
      db.exec(`
        CREATE TABLE IF NOT EXISTS pairing (
          code TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL,
          device TEXT UNIQUE, name TEXT, keyHash TEXT, confirmed INTEGER NOT NULL DEFAULT 0,
          pairedAt INTEGER, lastSeenAt INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS pairing_slot ON pairing(confirmed) WHERE confirmed=0;
      `)
      if (legacy) {
        const columns = ['code','expires','device','name','keyHash','confirmed','pairedAt','lastSeenAt']
          .filter(name => fields.includes(name)).join(',')
        db.exec(`INSERT INTO pairing (${columns}) SELECT ${columns} FROM old_pairing; DROP TABLE old_pairing`)
      }
      const columns = db.prepare('PRAGMA table_info(pairing)').all().map(row => row.name)
      if (!columns.includes('capabilities')) db.exec('ALTER TABLE pairing ADD COLUMN capabilities TEXT')
      if (!columns.includes('capabilitiesAt')) db.exec('ALTER TABLE pairing ADD COLUMN capabilitiesAt INTEGER')
      db.exec('COMMIT')
      this.reports.clear()
      for (const row of db.prepare('SELECT device,capabilities,capabilitiesAt FROM pairing WHERE confirmed=1 AND capabilities IS NOT NULL').all()) {
        let value: DeviceCapabilities | undefined
        try { value = readCapabilities(JSON.parse(String(row.capabilities))) } catch { value = undefined }
        if (value) this.reports.set(String(row.device), {value, hash: capabilitiesDigest(value), at: Number(row.capabilitiesAt ?? value.at)})
      }
      return this.db = db
    } catch (error) {
      db.close()
      throw error
    }
  }

  private transaction(work: (db: DatabaseSync) => void) {
    const db = this.open()
    db.exec('BEGIN IMMEDIATE')
    try {
      work(db)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  status(): WorkforceStatus {
    if (!this.db) return {}
    const pending = this.db.prepare('SELECT device,name FROM pairing WHERE confirmed=0 AND device IS NOT NULL').get()
    const now = Date.now()
    const devices = this.db.prepare('SELECT device,name FROM pairing WHERE confirmed=1 ORDER BY rowid').all().map(row => {
      const deviceId = String(row.device)
      const poll = this.polls.get(deviceId)
      const elapsed = now - (poll?.at ?? -Infinity)
      const report = this.reports.get(deviceId)
      return {deviceId, name:String(row.name), online:elapsed >= 0 && elapsed < 2 * POLL_MS,
        ...poll?.orders && {orders:true}, ...poll?.files && {files:true}, ...poll?.coding && {coding:true},
        ...report && {capabilities:{...report.value, at:report.at}}}
    })
    return {...pending && {pending:{deviceId:String(pending.device), name:String(pending.name)}},
      ...devices.length && {device:devices[0]}, ...devices.length > 1 && {devices}}
  }

  /** Owner-only device view. Do not include these transport details in staff or mobile projections. */
  management(): WorkforceStatus {
    const status = this.status()
    const db = this.db
    if (!db) return status
    const invitation = db.prepare('SELECT code,expires FROM pairing WHERE device IS NULL').get()
    if (invitation) status.invitation = {id:invitationId(String(invitation.code)), expiresAt:Number(invitation.expires)}
    if (!status.device) return status
    const times = db.prepare('SELECT pairedAt,lastSeenAt FROM pairing WHERE device=?')
    const counts = db.prepare(`
      SELECT count(*) FILTER (WHERE kind<>'stop') AS pending, count(*) FILTER (WHERE kind='stop') AS stopping
      FROM deliveries WHERE device=? AND pending<>0
    `)
    const managed = (status.devices ?? [status.device]).map(device => {
      const row = times.get(device.deviceId)!
      const {pending,stopping} = counts.get(device.deviceId)!
      return {device,details:{
        ...row.pairedAt !== null && {pairedAt:Number(row.pairedAt)},
        ...row.lastSeenAt !== null && {lastSeenAt:Number(row.lastSeenAt)},
        pending:Number(pending), stopping:Number(stopping), context:!!this.polls.get(device.deviceId)?.context,
      }}
    })
    return {...status, details:managed[0]!.details, ...managed.length > 1 && {managed}}
  }

  rename(deviceId: string, name: string) {
    if (!validName(name)) throw new Error('请填写不超过 100 个字符的单行设备名称')
    if (!id(deviceId) || !this.db?.prepare('UPDATE pairing SET name=? WHERE device=? AND confirmed=1').run(name.trim(), deviceId).changes)
      throw conflict('设备已变更，请刷新后再改名')
  }

  cancelInvite(inviteId: string) {
    const code = this.db?.prepare('SELECT code FROM pairing WHERE device IS NULL').get()?.code
    if (typeof code !== 'string' || invitationId(code) !== inviteId ||
        !this.db?.prepare('DELETE FROM pairing WHERE device IS NULL AND code=?').run(code).changes)
      throw conflict('邀请已更新或已有设备申请接入，请刷新后核对')
  }

  invite(url: string): string {
    const root = new URL(url)
    if (root.protocol !== 'https:' || root.username || root.password || root.search || root.hash) throw new Error('请填写中心的 HTTPS 地址')
    const code = randomBytes(32).toString('base64url')
    const changed = this.open().prepare(`INSERT INTO pairing (code, expires) VALUES (?, ?)
      ON CONFLICT(confirmed) WHERE confirmed=0 DO UPDATE SET code=excluded.code, expires=excluded.expires WHERE device IS NULL`)
      .run(digest(code), Date.now() + 15 * 60_000)
    if (!changed.changes) throw conflict('请先处理待确认的工作节点')
    return Buffer.from(JSON.stringify({url:root.href.replace(/\/+$/, ''), code})).toString('base64url')
  }

  private join(body: Record<string, unknown>) {
    const {code, key, name} = body
    if (!token(code) || !token(key) || !validName(name)) return
    const db = this.db
    if (!db) return
    // 一次性邀请码只认第一次绑定的密钥。首次响应丢失时同一节点可安全重取编号。
    const hash = digest(key)
    const codeHash = digest(code)
    db.prepare(`UPDATE pairing SET device=?, name=?, keyHash=? WHERE device IS NULL AND code=? AND expires>?`)
      .run(randomUUID(), name.trim(), hash, codeHash, Date.now())
    return db.prepare('SELECT device FROM pairing WHERE code=? AND keyHash=?').get(codeHash, hash)?.device
  }

  confirm(deviceId: string) {
    if (!id(deviceId) || !this.db?.prepare(`
      UPDATE pairing SET pairedAt=CASE WHEN confirmed=0 THEN ? ELSE pairedAt END, confirmed=1 WHERE device=?
    `).run(Date.now(), deviceId).changes) throw conflict('请刷新后核对待确认设备')
    this.wake(deviceId)
  }

  reject(deviceId: string) {
    if (!id(deviceId) || !this.db?.prepare('DELETE FROM pairing WHERE device=? AND confirmed=0').run(deviceId).changes)
      throw conflict('接入申请已变更，请刷新后核对')
    this.wake(deviceId)
  }

  revoke(deviceId: string) {
    const revoked: string[] = []
    this.transaction(db => {
      if (!id(deviceId) || !db.prepare('DELETE FROM pairing WHERE device=?').run(deviceId).changes) throw conflict('请刷新后核对设备')
      db.prepare('DELETE FROM context_grants WHERE delivery IN (SELECT delivery FROM deliveries WHERE device=?)').run(deviceId)
      const owned = db.prepare('SELECT 1 FROM deliveries WHERE execution=? AND device=?')
      for (const execution of this.contexts.keys()) {
        if (owned.get(execution,deviceId)) revoked.push(execution)
      }
      db.prepare('UPDATE deliveries SET pending=0, payload=NULL WHERE device=?').run(deviceId)
      db.prepare('DELETE FROM authorization_receipts WHERE delivery IN (SELECT delivery FROM deliveries WHERE device=?)').run(deviceId)
    })
    for (const execution of revoked) this.contexts.delete(execution)
    this.polls.delete(deviceId)
    this.reports.delete(deviceId)
    this.refusedReports.delete(deviceId)
    this.cancelChecks(deviceId)
    this.wake(deviceId)
    for (const listener of [...this.revocations]) {
      try { listener(deviceId) } catch { this.warn?.('移除工作节点后未能结算其进行中的回合') }
    }
  }

  /** Whether any delivery of this execution was ever queued for the device, including cleared ones. */
  known(deviceId: string, executionId: string) {
    return !!this.db?.prepare('SELECT 1 FROM deliveries WHERE device=? AND execution=? LIMIT 1').get(deviceId, executionId)
  }

  current(deviceId: string, executionId: string): WorkforceCommand | undefined {
    const row = this.db?.prepare(`SELECT payload FROM deliveries WHERE device=? AND execution=? AND kind IN ('run','continue') ORDER BY rowid DESC LIMIT 1`).get(deviceId, executionId)
    return row?.payload ? JSON.parse(String(row.payload)) : undefined
  }

  stopping(deviceId: string, executionId: string) {
    return !!this.db?.prepare("SELECT 1 FROM deliveries WHERE device=? AND execution=? AND kind='stop'").get(deviceId, executionId)
  }

  enqueue(deviceId: string, command: WorkforceCommand) {
    const {executionId, deliveryId, kind, sessionKey, directory} = command
    if (!id(deviceId) || !this.db?.prepare('SELECT 1 FROM pairing WHERE device=? AND confirmed=1').get(deviceId)) throw conflict('工作节点尚未确认或已移除')
    if (!id(executionId) || !id(deliveryId)) throw new Error('缺少节点执行或投递编号')
    const inputs = kind === 'stop' || command.inputs === undefined ? [] : validateInputs(command.inputs)
    if (inputs.length && kind === 'continue') throw conflict('续推不能重复发送输入附件')
    if (inputs.length && command.order?.planKey) throw conflict('分工计划不接收节点附件')
    const inputHash = inputs.length ? digest(JSON.stringify(inputs)) : null
    const payload = JSON.stringify({...command, inputs:inputs.length ? inputs : undefined})
    if (Buffer.byteLength(payload) > POLL_PAYLOAD_BYTES) throw new Error('工作节点投递内容过大')
    const binding = digest(JSON.stringify([deviceId, sessionKey, directory, ...command.executor ? [command.executor] : [], ...command.order ? [command.order.id,command.order.planKey] : []]))
    let released: string[] = []
    this.transaction(db => {
      const previous = db.prepare('SELECT execution,kind,binding FROM deliveries WHERE delivery=?').get(deliveryId)
      if (previous) {
        if (previous.execution !== executionId || previous.kind !== kind || previous.binding !== binding) throw conflict('投递编号已用于其他工作')
        const original = db.prepare('SELECT inputs FROM file_receipts WHERE delivery=?').get(deliveryId)
        if ((original?.inputs ?? null) !== inputHash) throw conflict('投递编号已用于其他附件')
        return
      }
      const first = db.prepare('SELECT binding FROM deliveries WHERE execution=? LIMIT 1').get(executionId)
      if (first && (first.binding !== binding || kind === 'run')) throw conflict('执行位置或首次投递编号已改变')
      if (this.stopping(deviceId, executionId)
        || db.prepare("SELECT 1 FROM events WHERE execution=? AND disposition='stopped'").get(executionId)) throw conflict('已叫停的工作不能再次投递')
      if (kind === 'stop' || kind === 'continue') {
        db.prepare('DELETE FROM context_grants WHERE delivery IN (SELECT delivery FROM deliveries WHERE execution=?)').run(executionId)
      }
      if (kind === 'stop') {
        db.prepare("UPDATE deliveries SET pending=0,payload=json_remove(payload,'$.inputs') WHERE execution=?").run(executionId)
        // A reply that reached the center before the stop is kept. The stop only overrides what arrives later.
        released = this.release(db, executionId)
      }
      db.prepare('INSERT INTO deliveries (delivery,device,execution,kind,binding,payload) VALUES (?,?,?,?,?,?)')
        .run(deliveryId, deviceId, executionId, kind, binding, payload)
      if (inputHash) db.prepare('INSERT INTO file_receipts (delivery,inputs) VALUES (?,?)').run(deliveryId,inputHash)
      this.expire(db, executionId)
    })
    this.wake(deviceId)
    for (const message of released) this.notify(deviceId, executionId, message)
  }

  /**
   * A one-use authorization receipt only guards a delivery that can still pass `current()`. A delivery that was
   * superseded, stopped or cleared never becomes current again, so a replay of its request is refused anyway.
   * The receipt stays until the delivery stops being current, not merely until its end event arrives.
   */
  private expire(db: DatabaseSync, executionId: string) {
    const latest = db.prepare(`SELECT delivery,payload FROM deliveries WHERE execution=? AND kind IN ('run','continue') ORDER BY rowid DESC LIMIT 1`).get(executionId)
    const live = latest?.payload && !db.prepare("SELECT 1 FROM deliveries WHERE execution=? AND kind='stop'").get(executionId) ? String(latest.delivery) : ''
    db.prepare('DELETE FROM authorization_receipts WHERE delivery IN (SELECT delivery FROM deliveries WHERE execution=? AND delivery<>?)').run(executionId, live)
  }

  /** Hand a held turn end to the runner. The replay order puts it after its steer's verdict and before a stop receipt. */
  private release(db: DatabaseSync, executionId: string) {
    const held = db.prepare(`SELECT payload FROM events WHERE execution=? AND disposition='held' AND payload IS NOT NULL ORDER BY rowid`).all(executionId)
    db.prepare("UPDATE events SET disposition='released' WHERE execution=? AND disposition='held'").run(executionId)
    return held.map(row => String(row.payload))
  }

  /**
   * Store a confirmed device's capability report. A malformed or oversized report is not stored and never fails the
   * poll. A poll carrying only the digest the center already holds reconfirms the stored report's time.
   * Returns the digest the center holds, so the node knows whether to send the full report again. A node that names a
   * digest always gets an answer: an empty one when nothing is stored (a center upgraded after the node, or a report
   * lost), so it sends the full report; the refused digest itself, so a report this center cannot read is not resent
   * on every poll. An older node (no digest) gets none.
   */
  private report(deviceId: string, body: Record<string, unknown>, now: number): string | undefined {
    const claimed = capabilitiesHash(body.capabilitiesHash) ? body.capabilitiesHash : undefined
    try {
      const stored = this.reports.get(deviceId)
      if (body.capabilities !== undefined) {
        const value = readCapabilities(body.capabilities)
        if (!value) {
          this.warn?.('工作节点上报的设备能力格式无效或过大，未保存')
          if (claimed) this.refusedReports.set(deviceId, claimed)
        } else {
          this.refusedReports.delete(deviceId)
          this.db!.prepare('UPDATE pairing SET capabilities=?, capabilitiesAt=? WHERE device=? AND confirmed=1').run(JSON.stringify(value), now, deviceId)
          // Acknowledge the digest the node named, so a serialization difference cannot cause endless resends.
          this.reports.set(deviceId, {value, hash: claimed ?? capabilitiesDigest(value), at: now})
        }
      } else if (stored && claimed === stored.hash && now - stored.at >= 60_000) {
        this.db!.prepare('UPDATE pairing SET capabilitiesAt=? WHERE device=? AND confirmed=1').run(now, deviceId)
        stored.at = now
      }
    } catch { this.warn?.('未能保存工作节点上报的设备能力') }
    if (claimed === undefined) return this.reports.get(deviceId)?.hash
    if (this.refusedReports.get(deviceId) === claimed) return claimed
    return this.reports.get(deviceId)?.hash ?? ''
  }

  private queue(deviceId: string, {orders,files,context,coding}: Poll) {
    const db = this.db!
    // 同一执行的插话不可越过尚未确认的首次投递。停止已在入队时原子覆盖所有未送达的消息。
    // Sort small metadata, not entire base64 documents, then read at most one response worth of rows.
    const read = db.prepare('SELECT payload FROM deliveries WHERE delivery=?')
    const rows = db.prepare(`SELECT delivery,retryAt FROM deliveries WHERE rowid IN
      (SELECT MIN(rowid) FROM deliveries WHERE device=? AND pending=1 GROUP BY execution) ORDER BY kind='stop' DESC,rowid`).iterate(deviceId)
    const now = Date.now()
    const commands: WorkforceCommand[] = []
    let delay = POLL_MS
    let budget = POLL_PAYLOAD_BYTES
    for (const row of rows) {
      const remaining = Number(row.retryAt) - now
      if (remaining > 0 && remaining <= 3000) {
        delay = Math.min(delay, remaining)
        continue
      }
      const payload = String(read.get(row.delivery!)!.payload)
      const item: WorkforceCommand = JSON.parse(payload)
      // The capabilities belong to this poll, not to another simultaneous connection using the same key.
      if (item.kind !== 'stop' && ((item.executor && !coding) || (item.order && !orders) || (item.inputs?.length && !files))) continue
      budget -= Buffer.byteLength(payload)
      if (budget < 0) break
      if (!context || item.order?.planKey || (item.kind !== 'run' && item.kind !== 'continue')) delete item.context
      commands.push(item)
      if (commands.length === 32) break
    }
    if (commands.length) this.transaction(db => {
      const defer = db.prepare('UPDATE deliveries SET retryAt=? WHERE delivery=?')
      const grant = db.prepare(`INSERT INTO file_receipts (delivery,capable) VALUES (?,1)
        ON CONFLICT(delivery) DO UPDATE SET capable=1`)
      for (const command of commands) {
        defer.run(now + 3000, command.deliveryId)
        // Persist the negotiated delivery only. A restart also needs a newly bound, live reader.
        if (command.context === true) db.prepare('INSERT OR IGNORE INTO context_grants VALUES (?)').run(command.deliveryId)
        if (files && !command.order?.planKey && (command.kind === 'run' || command.kind === 'continue')) grant.run(command.deliveryId)
      }
    })
    return {commands, delay}
  }

  private receive(deviceId: string, event: WorkforceEvent) {
    const {executionId, deliveryId, eventId, kind} = event
    const payload = JSON.stringify(event)
    const fingerprint = digest(payload)
    const ready: string[] = []
    let more = false
    this.transaction(db => {
      const delivery = db.prepare('SELECT kind FROM deliveries WHERE device=? AND execution=? AND delivery=?').get(deviceId, executionId, deliveryId)
      if (!delivery || (delivery.kind === 'stop' && !['stopped','unknown','rejected'].includes(kind))
        || (delivery.kind === 'steer' && !['received','accepted','unknown','rejected','stopped'].includes(kind))) throw conflict('事件与节点投递不符')
      const previous = db.prepare('SELECT fingerprint,device FROM events WHERE event=?').get(eventId)
      if (previous) {
        if (previous.device !== deviceId || previous.fingerprint !== fingerprint) throw conflict('事件编号已被占用')
        return
      }
      if (kind === 'received') {
        // The node owns the delivery now: stop resending it. A steer keeps holding its turn's end until it settles.
        db.prepare("UPDATE deliveries SET pending=?,payload=json_remove(payload,'$.inputs') WHERE delivery=? AND pending=1")
          .run(delivery.kind === 'steer' ? 2 : 0, deliveryId)
        db.prepare("INSERT INTO events (event,device,execution,fingerprint,disposition) VALUES (?,?,?,?,'received')")
          .run(eventId, deviceId, executionId, fingerprint)
        more = !!db.prepare('SELECT 1 FROM deliveries WHERE execution=? AND pending=1').get(executionId)
        return
      }
      if (kind === 'finished') {
        // Capability is per actual delivery. An offline outbox can arrive before the next poll, even after restart.
        const receipt = db.prepare('SELECT capable,finished FROM file_receipts WHERE delivery=?').get(deliveryId)
        if ((event.files || event.deliveryIssues) && !receipt?.capable) throw conflict('这次投递未启用文件传递')
        if (receipt?.capable) {
          const result = digest(JSON.stringify({...event, eventId:undefined}))
          if (receipt.finished) {
            if (receipt.finished !== result) throw conflict('同一投递的交付内容已改变')
            db.prepare("INSERT INTO events (event,device,execution,fingerprint,disposition) VALUES (?,?,?,?,'duplicate')")
              .run(eventId, deviceId, executionId, fingerprint)
            return
          }
          db.prepare('UPDATE file_receipts SET finished=? WHERE delivery=?').run(result, deliveryId)
        }
      }
      // 插话尚未结算时，既不能再次投递，也不能让稍早返回的结束事件释放本回合。
      // 1 表示等待送达，2 表示节点已收到、等待结果。节点报的 unknown 是最终结论，此后不会再有这条插话的事件：
      // 插话就此结算，不再投递，也不再扣住结束事件，由运行器告诉调度器它去向不明。
      const steer = delivery.kind === 'steer'
      const terminal = (delivery.kind === 'run' || delivery.kind === 'continue') && (kind === 'finished' || kind === 'rejected')
      if (terminal) db.prepare('DELETE FROM context_grants WHERE delivery=?').run(deliveryId)
      // Once the node acknowledges receipt it owns the bytes. Keep only execution metadata for reattachment.
      // A stop remains unconfirmed until a stopped receipt arrives. A rejection is not evidence of a stop.
      const awaiting = delivery.kind === 'stop' && kind !== 'stopped'
      db.prepare("UPDATE deliveries SET pending=?,payload=json_remove(payload,'$.inputs') WHERE delivery=? AND pending<>0")
        .run(awaiting ? 2 : 0, deliveryId)
      if (kind === 'stopped') {
        db.prepare('DELETE FROM context_grants WHERE delivery IN (SELECT delivery FROM deliveries WHERE execution=?)').run(executionId)
        db.prepare("UPDATE deliveries SET pending=0,payload=json_remove(payload,'$.inputs') WHERE execution=?").run(executionId)
        // A stop issued on the node itself has no center stop to release a held end first.
        ready.push(...this.release(db, executionId))
      }
      const waiting = db.prepare("SELECT 1 FROM deliveries WHERE execution=? AND kind='steer' AND pending<>0").get(executionId)
      // 叫停与正常结束可能交错到达。停止回执之前必须保留执行快照以便中心重启后继续等待。
      // 回合已凭回话结算时，迟到的停止回执只留记录。
      const settled = kind === 'stopped' && !!db.prepare("SELECT 1 FROM events WHERE execution=? AND disposition='settled'").get(executionId)
      if (settled) {
        db.prepare('UPDATE deliveries SET payload=NULL WHERE execution=?').run(executionId)
        this.expire(db, executionId)
      }
      const ignored = settled || kind !== 'stopped' && this.stopping(deviceId, executionId)
      const disposition = kind === 'stopped' ? 'stopped' : terminal && waiting ? 'held' : 'ready'
      db.prepare('INSERT INTO events (event,device,execution,fingerprint,payload,disposition) VALUES (?,?,?,?,?,?)')
        .run(eventId, deviceId, executionId, fingerprint, ignored ? null : payload, disposition)
      if (ignored) return
      if (disposition !== 'held') ready.push(payload)
      if (steer && !waiting && kind !== 'stopped') ready.push(...this.release(db, executionId))
      more = !!db.prepare('SELECT 1 FROM deliveries WHERE execution=? AND pending=1').get(executionId)
    })
    if (more) this.wake(deviceId)
    for (const message of ready) this.notify(deviceId, executionId, message)
  }

  private notify(deviceId: string, executionId: string, payload: string) {
    const key = JSON.stringify([deviceId, executionId])
    const listener = this.listeners.get(key)
    if (listener) queueMicrotask(() => {
      if (this.listeners.get(key) !== listener) return
      try { listener(JSON.parse(payload)) }
      catch { this.warn?.('节点事件处理失败，保留回执以供恢复') }
    })
  }

  subscribe(deviceId: string, executionId: string, listener: Listener) {
    const key = JSON.stringify([deviceId, executionId])
    this.listeners.set(key, listener)
    const backlog = this.db?.prepare(`SELECT payload FROM events WHERE device=? AND execution=? AND payload IS NOT NULL
      AND disposition<>'held' ORDER BY disposition='stopped',disposition='released',rowid`).all(deviceId, executionId)
    for (const row of backlog ?? []) this.notify(deviceId, executionId, String(row.payload))
    return () => { if (this.listeners.get(key) === listener) this.listeners.delete(key) }
  }

  /** 宿主把事件记到账本后再清空正文。保留编号，网络重试不能再次入账。 */
  ack(eventId: string) {
    if (!this.db) return
    this.transaction(db => {
      const row = db.prepare('SELECT payload,device FROM events WHERE event=?').get(eventId)
      if (!row?.payload) return
      const event: WorkforceEvent = JSON.parse(String(row.payload))
      db.prepare('UPDATE events SET payload=NULL WHERE event=?').run(eventId)
      const latest = db.prepare(`SELECT delivery FROM deliveries WHERE execution=? AND kind IN ('run','continue') ORDER BY rowid DESC LIMIT 1`).get(event.executionId)
      if (event.kind === 'finished' && latest?.delivery === event.deliveryId) {
        // The runner settled the turn with this reply, also one that reached the center before a stop or beside a stop
        // issued on the node. A stop receipt for it has no reader any more: keep its record, drop the words.
        db.prepare("UPDATE events SET disposition='settled' WHERE event=?").run(eventId)
        db.prepare("UPDATE events SET payload=NULL WHERE execution=? AND disposition='stopped'").run(event.executionId)
        db.prepare('UPDATE deliveries SET payload=NULL WHERE execution=? AND pending=0').run(event.executionId)
      } else if (event.kind === 'stopped') {
        db.prepare('UPDATE deliveries SET payload=NULL WHERE execution=?').run(event.executionId)
      } else if (['finished','rejected'].includes(event.kind) && !this.stopping(String(row.device),event.executionId)) {
        db.prepare('UPDATE deliveries SET payload=NULL WHERE delivery=? AND pending=0').run(event.deliveryId)
      } else db.prepare("UPDATE deliveries SET payload=NULL WHERE delivery=? AND kind='steer'").run(event.deliveryId)
      // The turn has ended for the runner: its authorizations go with it.
      this.expire(db, event.executionId)
    })
  }

  private wake(deviceId?: string) {
    for (const [resume,target] of this.waits) if (!deviceId || deviceId === target) resume()
  }

  /**
   * Decide before reading any request body. A join is read only while an invitation or an application awaits it.
   * Other calls need the device credential in their headers. Never creates the device database.
   */
  admission(path: string, headers: IncomingHttpHeaders, method = 'POST'): {status: number; error: string; code?: string} | undefined {
    if (this.closed) return {status:503, error:'中心正在关闭'}
    const denied = {status:403, error:'工作节点凭据或邀请码无效'}
    const db = this.db
    if (!PATHS.includes(path)) return denied
    const {deviceId, key} = workforceCredential(headers)
    // Body-only nodes erase their journal on ANY 403. Refuse without reading even when the database is unavailable.
    if (method === 'POST' && path !== '/workforce/join' && !deviceId)
      return {status:426, code:WORKFORCE_UPGRADE, error:'请升级工作节点插件，并检查反向代理是否保留凭据请求头'}
    if (!db) return denied
    if (path === '/workforce/join') {
      // Only an unclaimed invitation lets an unknown key in. A node whose first answer was lost retries with its own
      // key in the header, also after the owner confirmed it; a waiting application alone admits nobody else.
      const open = db.prepare('SELECT 1 FROM pairing WHERE device IS NULL AND expires>?').get(Date.now())
      return open || token(key) && db.prepare('SELECT 1 FROM pairing WHERE keyHash=?').get(digest(key)) ? undefined : denied
    }
    // A proxy that strips headers must not make the node discard a valid key: no credential code for a malformed one.
    if (!id(deviceId) || !token(key)) return denied
    if (db.prepare('SELECT 1 FROM pairing WHERE device=? AND keyHash=?').get(deviceId, digest(key))) return
    return {status:403, error:'工作节点凭据无效或设备已移除', code:WORKFORCE_CREDENTIAL}
  }

  /** The machine entry on the DSH web service. A refused request is answered without reading its body. */
  readonly serve = async (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://local').pathname.slice(API_PREFIX.length).replace(/\/+$/, '')
    const rejection = this.admission(path, req.headers, req.method)
    if (!rejection) return serveApi(req, res, 'dsh', [this.route], false)
    const {status, ...body} = rejection
    if (status === 426) res.setHeader('Upgrade','Chief-Workforce/2')
    // Close the connection instead of draining a body nobody will read.
    res.writeHead(status, {'content-type':'application/json; charset=utf-8', 'cache-control':'no-store', connection:'close'})
    res.end(JSON.stringify(body))
  }

  readonly route: Route = async ({path, method, body, via, request}, res) => {
    if (!PATHS.includes(path)) return false
    const deny = () => { json(res, 403, {error:'工作节点凭据或邀请码无效'}); return true }
    const closing = () => { json(res, 503, {error:'中心正在关闭'}); return true }
    // Only this answer lets a node discard its key and outbox. A proxy's 403 or any other refusal stays retryable.
    // A closing center, or one without its device database, cannot judge a credential: never report a removal then.
    const revoked = () => {
      if (this.closed) return closing()
      if (!this.db) return deny()
      json(res, 403, {error:'工作节点凭据无效或设备已移除', code:WORKFORCE_CREDENTIAL})
      return true
    }
    if (this.closed) return closing()
    if (via !== 'dsh' || method !== 'POST') return deny()
    if (path === '/workforce/join') {
      const deviceId = this.join(body)
      if (!deviceId) return deny()
      json(res, 200, {deviceId})
      return true
    }
    const {deviceId, key} = body
    if (!id(deviceId) || !token(key)) return deny()
    // The headers were checked before the body was read. Both copies must name the same credential.
    const header = request ? workforceCredential(request.headers) : {}
    if (header.deviceId !== deviceId || header.key !== key) return deny()
    const authenticate = () => this.db?.prepare('SELECT confirmed FROM pairing WHERE device=? AND keyHash=?').get(deviceId, digest(key))
    let pairing = authenticate()
    if (!pairing) return revoked()
    if (path === '/workforce/context') {
      if (!pairing.confirmed) return deny()
      const {executionId, deliveryId} = body
      if (!id(executionId) || !id(deliveryId)) throw new Error('缺少背景查询的执行或投递编号')
      if (Object.keys(body).some(key => !['deviceId','key','executionId','deliveryId','query','before','limit'].includes(key))) throw new Error('背景查询参数无效')
      const query = readContextQuery(body)
      const binding = this.contexts.get(executionId)
      const current = this.current(deviceId, executionId)
      const expired = () => conflict('当前回合无法读取群背景')
      if (!binding || binding.deliveryId !== deliveryId || current?.deliveryId !== deliveryId ||
          current.context !== true || current.order?.planKey || this.stopping(deviceId,executionId) ||
          !this.db!.prepare('SELECT 1 FROM context_grants WHERE delivery=?').get(deliveryId)) throw expired()
      // Whitelist response fields and never forward reader exceptions, which may contain local paths.
      let page: WorkforceContextPage
      try {
        const {messages, nextBefore} = binding.read(query)
        page = {messages:messages.slice(0, query.limit).map(({seq, author, text}) => ({seq, author, text:text.slice(0, 1500)})),
          ...nextBefore !== undefined && {nextBefore}}
      } catch { throw expired() }
      json(res, 200, page)
      return true
    }
    if (path === '/workforce/check') {
      if (!pairing.confirmed) return deny()
      const input = body.check as WorkforceCheck | undefined
      if (!input || !id(input.executionId) || !id(input.deliveryId) || !id(input.requestId)) throw new Error('缺少工单核验编号')
      const gate = this.gate
      const current = () => {
        const command = this.current(deviceId, input.executionId)
        return command?.order && command.deliveryId === input.deliveryId && !this.stopping(deviceId, input.executionId)
      }
      if (!gate || !current()) throw conflict('工作节点回合已变化')
      // Persist only an opaque one-use receipt. Neither the arguments nor the grant can be replayed.
      const receipt = digest(JSON.stringify([deviceId, input.requestId]))
      if (!this.db!.prepare('INSERT OR IGNORE INTO authorization_receipts (request,delivery) VALUES (?,?)').run(receipt, input.deliveryId).changes)
        throw conflict('核验请求已处理，不能重复授权')
      const controller = new AbortController()
      const abort = () => controller.abort()
      this.checks.set(controller,deviceId)
      res.once('close', abort)
      try {
        const answer = await gate.check(deviceId, input, controller.signal)
        if (res.destroyed) return true
        const paired = authenticate()
        if (!paired) return revoked()
        if (!paired.confirmed) return deny()
        if (controller.signal.aborted || this.gate !== gate || !current()) throw conflict('工作节点回合已结束')
        json(res, 200, answer)
      } finally {
        this.checks.delete(controller)
        res.off('close', abort)
      }
      return true
    }
    if (path === '/workforce/event') {
      if (!pairing.confirmed) return deny()
      let event: WorkforceEvent
      try { event = readEvent(body.event) }
      catch (error) {
        json(res, (error as {status?:number}).status ?? 400, {error:(error as Error).message, code:WORKFORCE_EVENT_REJECTED})
        return true
      }
      try { this.receive(deviceId, event) }
      catch (error) {
        if ((error as {status?:number}).status === 409)
          json(res, 409, {error:(error as Error).message, code:WORKFORCE_EVENT_REJECTED})
        else json(res, 503, {error:'中心暂时无法保存回执，请稍后重试'})
        return true
      }
      json(res, 200, {ok:true})
      return true
    }
    // A pending request cannot claim capabilities, refresh presence or dequeue work before confirmation.
    if (!pairing.confirmed) {
      json(res, 200, {confirmed:false, commands:[]})
      return true
    }
    const now = Date.now()
    this.db!.prepare('UPDATE pairing SET lastSeenAt=? WHERE device=? AND confirmed=1').run(now,deviceId)
    const poll: Poll = {at:now, orders:body.orders === true, files:body.files === true,
      context:body.context === true, coding:body.coding === true}
    this.polls.set(deviceId,poll)
    const reported = this.report(deviceId, body, now)
    let result = this.queue(deviceId, poll)
    if (!result.commands.length) {
      await new Promise<void>(resolve => {
        const resume = () => {
          clearTimeout(timer)
          res.off('close', resume)
          this.waits.delete(resume)
          resolve()
        }
        const timer = setTimeout(resume, result.delay)
        this.waits.set(resume,deviceId)
        res.once('close', resume)
      })
      if (res.destroyed) return true
      if (this.closed) return closing()
      pairing = authenticate()
      if (!pairing) return revoked()
      result = this.queue(deviceId, poll)
    }
    json(res, 200, {confirmed: !!pairing.confirmed, ...poll.files && {files:true}, ...reported !== undefined && {capabilitiesHash:reported}, commands:result.commands})
    return true
  }

  dispose() {
    this.closed = true
    this.cancelChecks()
    this.wake()
    this.polls.clear()
    this.listeners.clear()
    this.contexts.clear()
    this.reports.clear()
    this.refusedReports.clear()
    this.db?.close()
    this.db = undefined
  }
}
