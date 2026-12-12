/**
 * 个人记忆库：脑私有目录 ops/superhub-memory/memory.db（node:sqlite，WAL）。
 * 只在 dsh-web 进程里长期打开，由运行时单写入；写事务一律 BEGIN IMMEDIATE。
 * 表的分工见 .trellis/tasks/12-03-memory-core-recall/design.md 第 2 节。日志只写 ID、条数和耗时。
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import {
  memoryFingerprintText, memorySearchTerms, principalFromKey, principalKey, type MemoryDeliveryRow, type MemoryFactView,
  type MemoryKind, type MemoryLegacyLink, type MemoryLimit, type MemoryMode, type MemoryOwnerSource, type MemoryPrincipal,
  type MemoryProgress, type MemoryReader, type MemoryRef, type MemoryRefState, type MemoryStatus, type StoredFactAccess,
  MEMORY_MODES,
} from '../core/personal-memory.ts'

export const MEMORY_FOLDER = 'superhub-memory'
export const MEMORY_FORMAT = '1'
const DELIVERY_RETENTION_MS = 90 * 24 * 3600_000

export class MemoryFormatError extends Error {
  constructor(found: string) { super(`个人记忆库格式 ${found} 不被这个版本识别`); this.name = 'MemoryFormatError' }
}
/** 库里已有数据却找不到忘记指纹的密钥：不静默重新生成（否则旧的忘记标记全部失效），召回和抽取关闭。 */
export class MemoryKeyMissingError extends Error {
  constructor() { super('个人记忆库的指纹密钥缺失或损坏，已有记忆与忘记标记无法核对'); this.name = 'MemoryKeyMissingError' }
}

export type SourceState = 'pending' | 'done' | 'skipped' | 'superseded' | 'deleted'
export interface StoredSource {
  seq: number; sourceId: string; revision: string; channel: MemoryOwnerSource['channel']
  workspaceId?: string; sessionId?: string; traceId?: string; messageId?: string
  text?: string; at: string; state: SourceState; noRecord: boolean; limit?: MemoryLimit
  backfill: boolean; attempts: number; nextAttemptAt?: string
}
export interface StoredFact extends MemoryFactView {
  row: number; status: MemoryStatus; aliases: string[]; subjectKey?: string; aspectKey?: string
  forgotten: boolean; dependencyBroken: boolean; replacesRevision?: number
}
/** 宿主核对过、准备落盘的一个命题。 */
export interface CheckedFact {
  kind: MemoryKind; topic: string; aliases: string[]; text: string; subject: string; aspect: string
  quoteStart: number; quoteEnd: number; validFrom?: string; limit?: MemoryLimit
}
export interface ExtractionCommit {
  /** false：同一处理键已有提交（前台或后台抢先），本次结果作废，按已提交的为准。 */
  committed: boolean
  /** 这一次（或已胜出的那次）提交关联到的事实版本。 */
  refs: MemoryRef[]
  written: number
  skippedForgotten: number
  epoch: number
}
export interface SourceControl {
  sourceId: string; revision: string; span?: [number, number]
  action: 'forget' | 'narrow'; limit?: MemoryLimit; fingerprintId?: string
}

type Row = Record<string, unknown>
const str = (value: unknown) => typeof value === 'string' ? value : undefined
const num = (value: unknown) => typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : 0
const json = <T>(value: unknown, fallback: T): T => {
  if (typeof value !== 'string' || !value) return fallback
  try { return JSON.parse(value) as T } catch { return fallback }
}
const keys = (list: readonly MemoryPrincipal[] | undefined) => list ? JSON.stringify([...new Set(list.map(principalKey))].sort()) : null
const principals = (value: unknown) => {
  const list = json<unknown[] | null>(value, null)
  return list ? list.flatMap(item => typeof item === 'string' ? principalFromKey(item) ?? [] : []) : undefined
}
const limitOf = (only: unknown, exclude: unknown): MemoryLimit | undefined => {
  const result: MemoryLimit = {}
  const o = principals(only), e = principals(exclude)
  if (o) result.only = o
  if (e?.length) result.exclude = e
  return result.only || result.exclude ? result : undefined
}
/** 合并两份收窄：排除取并集，“只给”取交集。只会更窄。 */
export function narrowLimit(left: MemoryLimit | undefined, right: MemoryLimit | undefined): MemoryLimit | undefined {
  if (!left) return right
  if (!right) return left
  const exclude = [...new Map([...left.exclude ?? [], ...right.exclude ?? []].map(p => [principalKey(p), p])).values()]
  let only: MemoryPrincipal[] | undefined
  if (left.only && right.only) only = left.only.filter(p => right.only!.some(q => principalKey(q) === principalKey(p)))
  else only = left.only ?? right.only
  const result: MemoryLimit = {}
  if (only) result.only = only
  if (exclude.length) result.exclude = exclude
  return result.only || result.exclude ? result : undefined
}
const iso = (at: string | undefined) => {
  if (!at) return undefined
  const time = Date.parse(at)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}
/** 查询时不用的泛化二元组：几乎每条事实或问句都有，只会带来噪声。 */
const QUERY_STOP = new Set(['主人', '有一', '一本', '一个', '上次', '之前', '什么', '怎么', '我的', '一下', '这个', '那个', '叫什', '的那', '说的', '我有', '我上', '次说'])
const ftsQuote = (term: string) => `"${term.replaceAll('"', '""')}"`
const indexText = (text: string) => memorySearchTerms(text).join(' ')
const PERSONAL = `('self','preference','state')`

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, revision TEXT NOT NULL, channel TEXT NOT NULL,
  workspace_id TEXT, session_id TEXT, trace_id TEXT, message_id TEXT, text TEXT, at TEXT NOT NULL, registered_at TEXT NOT NULL,
  state TEXT NOT NULL, no_record INTEGER NOT NULL DEFAULT 0, limit_only TEXT, limit_exclude TEXT,
  backfill INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT,
  UNIQUE(source_id, revision));
CREATE INDEX IF NOT EXISTS sources_queue ON sources(state, backfill, seq);
CREATE INDEX IF NOT EXISTS sources_recent ON sources(state, at);
CREATE TABLE IF NOT EXISTS source_controls(
  id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, revision TEXT NOT NULL, span_start INTEGER, span_end INTEGER,
  action TEXT NOT NULL, limit_only TEXT, limit_exclude TEXT, fingerprint_id TEXT, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS source_controls_source ON source_controls(source_id, revision);
CREATE TABLE IF NOT EXISTS source_extractions(
  source_id TEXT NOT NULL, source_revision TEXT NOT NULL, extract_policy TEXT NOT NULL, state TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY(source_id, source_revision, extract_policy)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS facts(
  row INTEGER PRIMARY KEY AUTOINCREMENT, fact_id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL,
  topic TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '[]', text TEXT NOT NULL, subject_key TEXT, aspect_key TEXT,
  workspace_id TEXT, staff_id TEXT, audience TEXT, source_label TEXT, purpose TEXT, domains TEXT, task_types TEXT,
  evidence TEXT, depends_on TEXT, expires_at TEXT, observed_at TEXT NOT NULL, valid_from TEXT, status TEXT NOT NULL,
  replaces_revision INTEGER, forgotten_at TEXT, dependency_broken INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, extra TEXT,
  UNIQUE(fact_id, revision));
CREATE INDEX IF NOT EXISTS facts_identity ON facts(workspace_id, kind, subject_key, aspect_key);
CREATE INDEX IF NOT EXISTS facts_visible ON facts(status, workspace_id, observed_at);
CREATE TABLE IF NOT EXISTS fact_sources(
  fact_id TEXT NOT NULL, revision INTEGER NOT NULL, source_id TEXT NOT NULL, source_revision TEXT NOT NULL,
  quote_start INTEGER NOT NULL, quote_end INTEGER NOT NULL,
  PRIMARY KEY(fact_id, revision, source_id, source_revision, quote_start)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS fact_sources_source ON fact_sources(source_id, source_revision);
CREATE VIRTUAL TABLE IF NOT EXISTS fact_fts USING fts5(topic, aliases, text);
CREATE TABLE IF NOT EXISTS limits(fact_id TEXT PRIMARY KEY, only TEXT, exclude TEXT);
CREATE TABLE IF NOT EXISTS grants(
  id INTEGER PRIMARY KEY AUTOINCREMENT, fact_id TEXT NOT NULL, principal TEXT NOT NULL, workspace_id TEXT NOT NULL,
  purpose TEXT, expires_at TEXT, legacy_share_id TEXT, legacy_version TEXT, source_revision TEXT, share_text TEXT,
  depends_on TEXT, state TEXT NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS grants_fact ON grants(fact_id, state);
CREATE TABLE IF NOT EXISTS tombstones(
  fingerprint_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, kind TEXT NOT NULL, origin TEXT NOT NULL,
  algorithm TEXT NOT NULL, audience_key TEXT, at TEXT NOT NULL, lifted_at TEXT, pair_id TEXT, fact_id TEXT, legacy_id TEXT);
CREATE INDEX IF NOT EXISTS tombstones_fingerprint ON tombstones(fingerprint, lifted_at);
CREATE TABLE IF NOT EXISTS deliveries(
  id INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL, fact_id TEXT NOT NULL, revision INTEGER NOT NULL,
  principal TEXT NOT NULL, executor_id TEXT, session_id TEXT, native_session_id TEXT, state TEXT NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS deliveries_turn ON deliveries(turn_id);
CREATE INDEX IF NOT EXISTS deliveries_principal ON deliveries(principal, state, at);
CREATE INDEX IF NOT EXISTS deliveries_fact ON deliveries(fact_id, at);
CREATE INDEX IF NOT EXISTS deliveries_at ON deliveries(at);
CREATE TABLE IF NOT EXISTS artifact_refs(
  artifact_id TEXT NOT NULL, turn_id TEXT NOT NULL, fact_id TEXT NOT NULL, revision INTEGER NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY(artifact_id, fact_id, revision)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS tool_refs(
  turn_id TEXT NOT NULL, fact_id TEXT NOT NULL, revision INTEGER NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY(turn_id, fact_id, revision)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS requests(
  request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, action TEXT NOT NULL, result TEXT NOT NULL, epoch INTEGER NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS legacy_ids(
  legacy_id TEXT NOT NULL, legacy_version TEXT NOT NULL, kind TEXT NOT NULL, fact_id TEXT, revision INTEGER, fingerprint_id TEXT,
  at TEXT NOT NULL, PRIMARY KEY(legacy_id, legacy_version, kind)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS progress(cursor_key TEXT PRIMARY KEY, position TEXT NOT NULL, cutoff_at TEXT NOT NULL, updated_at TEXT NOT NULL);
`

export interface PersonalMemoryStoreOptions { now?: () => Date }

/** 读者的访问条件。与 core/personal-memory.ts 的 memoryUsable 逐条对应，只覆盖个人私事。 */
interface Access { sql: string; params: Record<string, SQLInputValue> }

export class PersonalMemoryStore {
  readonly dir: string
  private readonly db: DatabaseSync
  private readonly key: Buffer
  private readonly statements = new Map<string, StatementSync>()
  private readonly now: () => Date
  private depth = 0
  /** 本次写事务里权限代次变过：提交后通知监听者（宿主据此给闲着的原生会话换段）。 */
  private epochChanged = false
  private readonly epochListeners = new Set<(epoch: number) => void>()

  constructor(root: string, options: PersonalMemoryStoreOptions = {}) {
    this.now = options.now ?? (() => new Date())
    this.dir = join(root, 'ops', MEMORY_FOLDER)
    mkdirSync(this.dir, {recursive: true, mode: 0o700})
    const keyFile = join(this.dir, 'key'), dbFile = join(this.dir, 'memory.db')
    const hadDb = existsSync(dbFile)
    this.db = new DatabaseSync(dbFile)
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;')
      const found = this.metaTableExists() ? this.meta('format') : undefined
      if (found && found !== MEMORY_FORMAT) throw new MemoryFormatError(found)
      this.db.exec(SCHEMA)
      // ⑤ 加的列：旧经验的适用情形与边界。②③ 建的库没有这一列，补上即可（只增不改）。
      if (!(this.db.prepare(`SELECT 1 AS hit FROM pragma_table_info('facts') WHERE name='extra'`).get())) this.db.exec('ALTER TABLE facts ADD COLUMN extra TEXT')
      // 密钥只在全新空库时生成；已有数据而密钥丢失或损坏时拒绝打开，不让旧的忘记标记悄悄失效。
      const readKey = () => {
        try {
          const value = readFileSync(keyFile, 'utf8').trim()
          return /^[0-9a-f]{64}$/.test(value) ? Buffer.from(value, 'hex') : undefined
        } catch { return undefined }
      }
      let key = existsSync(keyFile) ? readKey() : undefined
      if (!key) {
        if (existsSync(keyFile) || hadDb && this.hasData()) throw new MemoryKeyMissingError()
        writeFileSync(keyFile, randomBytes(32).toString('hex'), {mode: 0o600, flag: 'wx'})
        key = readKey()
        if (!key) throw new MemoryKeyMissingError()
      }
      try { chmodSync(keyFile, 0o600) } catch { /* 只读文件系统上保持原样 */ }
      this.key = key
      this.tx(() => {
        if (!this.meta('format')) this.setMeta('format', MEMORY_FORMAT)
        if (!this.meta('epoch')) this.setMeta('epoch', '0')
        if (!this.meta('mode')) this.setMeta('mode', 'legacy')
      })
    } catch (error) { this.db.close(); throw error }
  }

  private hasData() {
    return ['facts', 'tombstones', 'sources'].some(table => !!this.db.prepare(`SELECT 1 AS hit FROM ${table} LIMIT 1`).get())
  }

  close() { if (this.db.isOpen) this.db.close() }
  get isOpen() { return this.db.isOpen }

  private metaTableExists() {
    return !!this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'`).get()
  }
  private stmt(sql: string) {
    let statement = this.statements.get(sql)
    if (!statement) { statement = this.db.prepare(sql); this.statements.set(sql, statement) }
    return statement
  }
  private all(sql: string, params: Record<string, SQLInputValue> | SQLInputValue[] = []): Row[] {
    const statement = this.stmt(sql)
    return (Array.isArray(params) ? statement.all(...params) : statement.all(params)) as Row[]
  }
  private get(sql: string, params: Record<string, SQLInputValue> | SQLInputValue[] = []): Row | undefined {
    const statement = this.stmt(sql)
    return (Array.isArray(params) ? statement.get(...params) : statement.get(params)) as Row | undefined
  }
  private run(sql: string, params: Record<string, SQLInputValue> | SQLInputValue[] = []) {
    const statement = this.stmt(sql)
    return Array.isArray(params) ? statement.run(...params) : statement.run(params)
  }
  private at() { return this.now().toISOString() }

  /** 写事务（BEGIN IMMEDIATE）。可嵌套：内层并入外层。 */
  tx<T>(work: () => T): T {
    if (this.depth) { this.depth++; try { return work() } finally { this.depth-- } }
    this.db.exec('BEGIN IMMEDIATE')
    this.depth = 1
    this.epochChanged = false
    let committed = false
    try {
      const result = work()
      this.db.exec('COMMIT')
      committed = true
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* 已经回滚 */ }
      throw error
    } finally {
      this.depth = 0
      const changed = committed && this.epochChanged
      this.epochChanged = false
      if (changed) this.notifyEpoch()
    }
  }
  /** 权限代次变化（提交之后）时调用。返回取消函数。监听者出错不影响写入。 */
  onEpoch(listener: (epoch: number) => void): () => void {
    this.epochListeners.add(listener)
    return () => { this.epochListeners.delete(listener) }
  }
  private notifyEpoch() {
    if (!this.epochListeners.size) return
    const epoch = this.epoch()
    for (const listener of [...this.epochListeners]) { try { listener(epoch) } catch { /* 诊断不影响写入 */ } }
  }
  /** 同一个读快照里完成几次查询。 */
  snapshot<T>(work: () => T): T {
    if (this.depth) return work()
    this.db.exec('BEGIN')
    this.depth = 1
    try { return work() } finally { this.depth = 0; this.db.exec('COMMIT') }
  }

  meta(key: string): string | undefined { return str(this.get('SELECT value FROM meta WHERE key=?', [key])?.value) }
  private setMeta(key: string, value: string) { this.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, value]) }
  epoch(): number { return Number(this.meta('epoch') ?? 0) }
  /** 权限代次加 1，返回新值。只在写事务里调用。 */
  bumpEpoch(): number { const next = this.epoch() + 1; this.setMeta('epoch', String(next)); this.epochChanged = true; return next }
  mode(): MemoryMode {
    const value = this.meta('mode')
    return MEMORY_MODES.includes(value as MemoryMode) ? value as MemoryMode : 'legacy'
  }
  setMode(mode: MemoryMode) { this.tx(() => { this.setMeta('mode', mode); this.bumpEpoch() }) }

  // ---------- 指纹 ----------
  fingerprint(text: string): string {
    return createHmac('sha256', this.key).update(memoryFingerprintText(text)).digest('hex')
  }
  /** 正文或主题是否命中仍有效的忘记标记。规范化后为空的文本不算命中。 */
  forgotten(...texts: readonly (string | undefined)[]): boolean {
    for (const text of texts) {
      if (!text || !memoryFingerprintText(text)) continue
      if (this.get('SELECT 1 AS hit FROM tombstones WHERE fingerprint=? AND lifted_at IS NULL LIMIT 1', [this.fingerprint(text)])) return true
    }
    return false
  }
  addTombstone(text: string, kind: 'text' | 'topic', origin: 'forget' | 'rejected' | 'retracted' | 'retired' | 'deleted',
    extra: {pairId?: string; factId?: string; legacyId?: string; audienceKey?: string} = {}): string {
    const fingerprint = this.fingerprint(text)
    const existing = this.get(`SELECT fingerprint_id FROM tombstones WHERE fingerprint=? AND kind=? AND lifted_at IS NULL`, [fingerprint, kind])
    if (existing) return str(existing.fingerprint_id)!
    const id = `fp_${randomUUID().replaceAll('-', '').slice(0, 16)}`
    this.run(`INSERT INTO tombstones(fingerprint_id,fingerprint,kind,origin,algorithm,audience_key,at,pair_id,fact_id,legacy_id) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [id, fingerprint, kind, origin, 'hmac-sha256:experienceContentKey', extra.audienceKey ?? null, this.at(), extra.pairId ?? null,
        extra.factId ?? null, extra.legacyId ?? null])
    return id
  }
  /** 旧经验驳回：原受众键与内容摘要用本脑密钥封装后保存，不保存正文。 */
  addLegacyRejection(audienceKey: string, contentKey: string, legacyId: string): string {
    const fingerprint = createHmac('sha256', this.key).update(audienceKey + '\u0000' + contentKey).digest('hex')
    const existing = this.get(`SELECT fingerprint_id FROM tombstones WHERE fingerprint=? AND algorithm='legacy-rejection' AND lifted_at IS NULL`, [fingerprint])
    if (existing) return str(existing.fingerprint_id)!
    const id = `fp_${randomUUID().replaceAll('-', '').slice(0, 16)}`
    this.run(`INSERT INTO tombstones(fingerprint_id,fingerprint,kind,origin,algorithm,audience_key,at,legacy_id) VALUES(?,?,?,?,?,?,?,?)`,
      [id, fingerprint, 'text', 'rejected', 'legacy-rejection', audienceKey, this.at(), legacyId])
    return id
  }
  /** 候选文本在这个旧受众下是否被主人驳回过（从候选文本算出同一旧摘要再封装比对）。 */
  legacyRejected(audienceKey: string, contentKey: string): boolean {
    const fingerprint = createHmac('sha256', this.key).update(audienceKey + '\u0000' + contentKey).digest('hex')
    return !!this.get(`SELECT 1 AS hit FROM tombstones WHERE fingerprint=? AND algorithm='legacy-rejection' AND lifted_at IS NULL LIMIT 1`, [fingerprint])
  }
  tombstone(fingerprintId: string): {fingerprintId: string; kind: 'text' | 'topic'; origin: string; at: string; liftedAt?: string; factId?: string; pairId?: string} | undefined {
    const row = this.get('SELECT * FROM tombstones WHERE fingerprint_id=?', [fingerprintId])
    if (!row) return undefined
    const result: NonNullable<ReturnType<PersonalMemoryStore['tombstone']>> = {fingerprintId, kind: str(row.kind) as 'text' | 'topic', origin: str(row.origin)!, at: str(row.at)!}
    const liftedAt = str(row.lifted_at), factId = str(row.fact_id), pairId = str(row.pair_id)
    if (liftedAt) result.liftedAt = liftedAt
    if (factId) result.factId = factId
    if (pairId) result.pairId = pairId
    return result
  }
  /** 解除一个忘记标记（连同一起记下的配对标记）。返回解除时涉及的事实 ID。 */
  liftTombstone(fingerprintId: string): string[] {
    const rows = this.all(`SELECT fingerprint_id, fact_id FROM tombstones WHERE (fingerprint_id=? OR pair_id=?) AND lifted_at IS NULL`, [fingerprintId, fingerprintId])
    this.run(`UPDATE tombstones SET lifted_at=? WHERE (fingerprint_id=? OR pair_id=?) AND lifted_at IS NULL`, [this.at(), fingerprintId, fingerprintId])
    return [...new Set(rows.flatMap(row => str(row.fact_id) ?? []))]
  }
  /** 可以“重新记住”的忘记标记（主人忘记的，主标记），不含正文。 */
  forgottenList(beforeAt: string | undefined, limit: number): {fingerprintId: string; kind: 'text' | 'topic'; at: string}[] {
    return this.all(`SELECT fingerprint_id, kind, at FROM tombstones WHERE origin='forget' AND lifted_at IS NULL AND pair_id IS NULL
      AND (:before IS NULL OR fingerprint_id < :before) ORDER BY fingerprint_id DESC LIMIT :limit`, {before: beforeAt ?? null, limit})
      .map(row => ({fingerprintId: str(row.fingerprint_id)!, kind: str(row.kind) as 'text' | 'topic', at: str(row.at)!}))
  }

  // ---------- 来源 ----------
  private source(row: Row): StoredSource {
    const result: StoredSource = {seq: num(row.seq), sourceId: str(row.source_id)!, revision: str(row.revision)!,
      channel: str(row.channel) as StoredSource['channel'], at: str(row.at)!, state: str(row.state) as SourceState,
      noRecord: num(row.no_record) === 1, backfill: num(row.backfill) === 1, attempts: num(row.attempts)}
    for (const [field, column] of [['workspaceId', 'workspace_id'], ['sessionId', 'session_id'], ['traceId', 'trace_id'],
      ['messageId', 'message_id'], ['text', 'text'], ['nextAttemptAt', 'next_attempt_at']] as const) {
      const value = str(row[column])
      if (value !== undefined) result[field] = value
    }
    const limit = limitOf(row.limit_only, row.limit_exclude)
    if (limit) result.limit = limit
    return result
  }
  sourceRow(sourceId: string, revision: string): StoredSource | undefined {
    const row = this.get('SELECT * FROM sources WHERE source_id=? AND revision=?', [sourceId, revision])
    return row && this.source(row)
  }
  sourceRevisions(sourceId: string): StoredSource[] {
    return this.all('SELECT * FROM sources WHERE source_id=? ORDER BY seq', [sourceId]).map(row => this.source(row))
  }

  /**
   * 登记一句主人原话（同步，几毫秒）。同号同版本重复登记什么都不做。
   * 同一来源的新版本到来时，旧版本标为 superseded，只依赖旧版本的记忆停用。
   */
  registerSource(source: MemoryOwnerSource, options: {backfill?: boolean} = {}): {created: boolean; stopped: number; epoch: number} {
    return this.tx(() => {
      const existing = this.sourceRow(source.sourceId, source.revision)
      if (existing) return {created: false, stopped: 0, epoch: this.epoch()}
      const older = this.all(`SELECT revision FROM sources WHERE source_id=? AND state<>'superseded'`, [source.sourceId])
      let stopped = 0
      for (const row of older) stopped += this.retireSourceRevision(source.sourceId, str(row.revision)!, 'superseded')
      const at = iso(source.at) ?? this.at()
      const noRecord = !!source.noRecord
      this.run(`INSERT INTO sources(source_id,revision,channel,workspace_id,session_id,trace_id,message_id,text,at,registered_at,state,no_record,backfill)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, [source.sourceId, source.revision, source.channel, source.workspaceId ?? null,
        source.sessionId ?? null, source.traceId ?? null, source.messageId ?? null, noRecord ? null : source.text, at, this.at(),
        noRecord ? 'skipped' : 'pending', noRecord ? 1 : 0, options.backfill ? 1 : 0])
      const epoch = stopped ? this.bumpEpoch() : this.epoch()
      return {created: true, stopped, epoch}
    })
  }

  /**
   * 来源的一个版本退出（改稿或删除）。只靠它支撑的记忆当前版本改为 stopped，并移出检索。返回停用条数。
   * 删除时同时清掉库里的原话正文。
   */
  retireSourceRevision(sourceId: string, revision: string, state: 'superseded' | 'deleted'): number {
    return this.tx(() => {
      this.run(`UPDATE sources SET state=?, text=CASE WHEN ?='deleted' THEN NULL ELSE text END WHERE source_id=? AND revision=?`,
        [state, state, sourceId, revision])
      const affected = this.all(`SELECT DISTINCT fs.fact_id, fs.revision FROM fact_sources fs JOIN facts f ON f.fact_id=fs.fact_id AND f.revision=fs.revision
        WHERE fs.source_id=? AND fs.source_revision=? AND f.status='active'`, [sourceId, revision])
      let stopped = 0
      for (const row of affected) {
        const factId = str(row.fact_id)!, factRevision = num(row.revision)
        const other = this.get(`SELECT 1 AS hit FROM fact_sources fs JOIN sources s ON s.source_id=fs.source_id AND s.revision=fs.source_revision
          WHERE fs.fact_id=? AND fs.revision=? AND s.state IN ('pending','done') LIMIT 1`, [factId, factRevision])
        if (other) continue
        this.setFactStatus(factId, factRevision, 'stopped')
        stopped++
      }
      return stopped
    })
  }

  /** 后台队列：取待抽来源，实时的在前、回填在后。 */
  pendingSources(limit: number, exclude: ReadonlySet<string> = new Set()): StoredSource[] {
    const now = this.at()
    return this.all(`SELECT * FROM sources WHERE state='pending' AND (next_attempt_at IS NULL OR next_attempt_at<=?)
      ORDER BY backfill, seq LIMIT ?`, [now, limit + exclude.size]).map(row => this.source(row))
      .filter(source => !exclude.has(`${source.sourceId}\u0000${source.revision}`)).slice(0, limit)
  }
  nextRetryAt(): string | undefined {
    return str(this.get(`SELECT MIN(next_attempt_at) AS at FROM sources WHERE state='pending' AND next_attempt_at IS NOT NULL`)?.at)
  }
  noteFailure(sourceId: string, revision: string, retryAt: string) {
    this.run(`UPDATE sources SET attempts=attempts+1, next_attempt_at=? WHERE source_id=? AND revision=? AND state='pending'`, [retryAt, sourceId, revision])
  }
  /** 主人说“这句别记”：只留来源 ID、版本和跳过标记。 */
  markNoRecord(sourceId: string, revision: string, policy: string) {
    this.tx(() => {
      this.run(`UPDATE sources SET no_record=1, text=NULL, state='skipped' WHERE source_id=? AND revision=?`, [sourceId, revision])
      this.run(`INSERT OR IGNORE INTO source_extractions(source_id,source_revision,extract_policy,state,at) VALUES(?,?,?,?,?)`,
        [sourceId, revision, policy, 'no-record', this.at()])
    })
  }
  extractionDone(sourceId: string, revision: string, policy: string): boolean {
    return !!this.get('SELECT 1 AS hit FROM source_extractions WHERE source_id=? AND source_revision=? AND extract_policy=?', [sourceId, revision, policy])
  }
  sourceControls(sourceId: string, revision: string): SourceControl[] {
    return this.all('SELECT * FROM source_controls WHERE source_id=? AND revision=? ORDER BY id', [sourceId, revision]).map(row => {
      const control: SourceControl = {sourceId, revision, action: str(row.action) as SourceControl['action']}
      if (row.span_start !== null && row.span_end !== null) control.span = [num(row.span_start), num(row.span_end)]
      const limit = limitOf(row.limit_only, row.limit_exclude)
      if (limit) control.limit = limit
      const fingerprintId = str(row.fingerprint_id)
      if (fingerprintId) control.fingerprintId = fingerprintId
      return control
    })
  }
  /** ③ 用：主人对尚未成稿的来源执行收窄或忘记。整句的收窄同时落到来源资格上。 */
  addSourceControl(control: SourceControl): number {
    return this.tx(() => {
      this.run(`INSERT INTO source_controls(source_id,revision,span_start,span_end,action,limit_only,limit_exclude,fingerprint_id,at)
        VALUES(?,?,?,?,?,?,?,?,?)`, [control.sourceId, control.revision, control.span?.[0] ?? null, control.span?.[1] ?? null,
        control.action, keys(control.limit?.only), keys(control.limit?.exclude), control.fingerprintId ?? null, this.at()])
      if (!control.span) {
        if (control.action === 'forget') this.run(`UPDATE sources SET text=NULL, state=CASE WHEN state='pending' THEN 'skipped' ELSE state END WHERE source_id=? AND revision=?`, [control.sourceId, control.revision])
        else {
          const current = this.sourceRow(control.sourceId, control.revision)
          const limit = narrowLimit(current?.limit, control.limit)
          this.run('UPDATE sources SET limit_only=?, limit_exclude=? WHERE source_id=? AND revision=?',
            [keys(limit?.only), keys(limit?.exclude), control.sourceId, control.revision])
        }
      }
      return this.bumpEpoch()
    })
  }

  // ---------- 读者条件 ----------
  /** 个人私事对该读者可见的 SQL 条件（表别名 f）。调用方先保证读者是 DSH 执行器、身份有效。 */
  private access(reader: MemoryReader, prefix = 'r'): Access {
    const liaison = reader.principal.kind === 'liaison' ? 1 : 0
    return {
      sql: `f.status='active' AND f.forgotten_at IS NULL AND f.dependency_broken=0 AND f.kind IN ${PERSONAL} AND f.staff_id IS NULL
        AND (f.expires_at IS NULL OR f.expires_at > :${prefix}now)
        AND NOT EXISTS (SELECT 1 FROM limits l, json_each(l.exclude) e WHERE l.fact_id=f.fact_id AND e.value=:${prefix}principal)
        AND NOT EXISTS (SELECT 1 FROM limits l WHERE l.fact_id=f.fact_id AND l.only IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM json_each(l.only) o WHERE o.value=:${prefix}principal))
        AND (:${prefix}liaison=1 OR (f.workspace_id IS NOT NULL AND f.workspace_id=:${prefix}workspace))`,
      params: {[`${prefix}now`]: this.at(), [`${prefix}principal`]: principalKey(reader.principal), [`${prefix}liaison`]: liaison,
        [`${prefix}workspace`]: reader.workspaceId ?? null},
    }
  }
  /** 来源对该读者的补查资格（表别名 s）：按发言时所在区、来源收窄和整句控制。 */
  private sourceAccess(reader: MemoryReader): Access {
    const liaison = reader.principal.kind === 'liaison' ? 1 : 0
    return {
      sql: `s.state='pending' AND s.no_record=0 AND s.text IS NOT NULL
        AND (s.limit_exclude IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(s.limit_exclude) e WHERE e.value=:sprincipal))
        AND (s.limit_only IS NULL OR EXISTS (SELECT 1 FROM json_each(s.limit_only) o WHERE o.value=:sprincipal))
        AND NOT EXISTS (SELECT 1 FROM source_controls c WHERE c.source_id=s.source_id AND c.revision=s.revision AND c.action='forget' AND c.span_start IS NULL)
        AND (:sliaison=1 OR (s.workspace_id IS NOT NULL AND s.workspace_id=:sworkspace))`,
      params: {sprincipal: principalKey(reader.principal), sliaison: liaison, sworkspace: reader.workspaceId ?? null},
    }
  }

  /** 该读者是否有任何可用的个人事实。 */
  hasVisibleFacts(reader: MemoryReader): boolean {
    const access = this.access(reader)
    return !!this.get(`SELECT 1 AS hit FROM facts f WHERE ${access.sql} LIMIT 1`, access.params)
  }
  /** 允许该读者补查的近期主人来源（含后台已领取但尚未提交的），最新的在前。 */
  eligibleSources(reader: MemoryReader, since: string, excludeSourceId: string | undefined, limit: number): StoredSource[] {
    const access = this.sourceAccess(reader)
    return this.all(`SELECT * FROM sources s WHERE ${access.sql} AND s.at>=:since AND s.source_id<>:exclude ORDER BY s.at DESC, s.seq DESC LIMIT :limit`,
      {...access.params, since, exclude: excludeSourceId ?? '', limit}).map(row => this.source(row))
  }
  /** FTS5 词项检索，限于读者可见。 */
  searchVisible(reader: MemoryReader, terms: readonly string[], limit = 12): StoredFact[] {
    const tokens = [...new Set(terms.flatMap(term => memorySearchTerms(term)))].filter(token => !QUERY_STOP.has(token)).slice(0, 64)
    if (!tokens.length) return []
    const access = this.access(reader)
    return this.all(`SELECT f.* FROM fact_fts JOIN facts f ON f.row=fact_fts.rowid
      WHERE fact_fts MATCH :match AND ${access.sql} ORDER BY bm25(fact_fts) LIMIT :limit`,
    {...access.params, match: tokens.map(ftsQuote).join(' OR '), limit}).map(row => this.fact(row))
  }
  /** 读者可见的主题（最近的在前），供主题和别名匹配。 */
  visibleFacts(reader: MemoryReader, limit: number): StoredFact[] {
    const access = this.access(reader)
    return this.all(`SELECT f.* FROM facts f WHERE ${access.sql} ORDER BY f.observed_at DESC, f.row DESC LIMIT :limit`,
      {...access.params, limit}).map(row => this.fact(row))
  }
  /** 这位读者近期被送达过、现在仍可见的事实（当前版本）。 */
  recentlyDelivered(reader: MemoryReader, since: string, limit: number): StoredFact[] {
    const access = this.access(reader)
    return this.all(`SELECT f.* FROM facts f WHERE ${access.sql} AND f.fact_id IN (
        SELECT d.fact_id FROM deliveries d WHERE d.principal=:principal AND d.state='delivered' AND d.at>=:since)
      ORDER BY f.observed_at DESC LIMIT :limit`, {...access.params, principal: principalKey(reader.principal), since, limit})
      .map(row => this.fact(row))
  }
  /** 由这些来源产生、当前对读者可见的事实版本。 */
  visibleFromSources(reader: MemoryReader, sources: readonly {sourceId: string; revision: string}[]): StoredFact[] {
    if (!sources.length) return []
    const access = this.access(reader)
    const result = new Map<number, StoredFact>()
    for (const source of sources) {
      for (const row of this.all(`SELECT f.* FROM facts f JOIN fact_sources fs ON fs.fact_id=f.fact_id AND fs.revision=f.revision
        WHERE fs.source_id=:sid AND fs.source_revision=:srev AND ${access.sql}`, {...access.params, sid: source.sourceId, srev: source.revision})) {
        const fact = this.fact(row)
        result.set(fact.row, fact)
      }
    }
    return [...result.values()]
  }
  /** 只靠这一个来源 ID（任意版本）支撑的事实版本。 */
  factSourceIds(factId: string, revision: number): {sourceId: string; revision: string; quoteStart: number; quoteEnd: number}[] {
    return this.all('SELECT * FROM fact_sources WHERE fact_id=? AND revision=?', [factId, revision]).map(row => ({
      sourceId: str(row.source_id)!, revision: str(row.source_revision)!, quoteStart: num(row.quote_start), quoteEnd: num(row.quote_end)}))
  }

  // ---------- 事实 ----------
  private fact(row: Row): StoredFact {
    const fact: StoredFact = {row: num(row.row), factId: str(row.fact_id)!, revision: num(row.revision), kind: str(row.kind) as MemoryKind,
      topic: str(row.topic) ?? '', text: str(row.text) ?? '', aliases: json<string[]>(row.aliases, []), observedAt: str(row.observed_at)!,
      status: str(row.status) as MemoryStatus, forgotten: !!row.forgotten_at, dependencyBroken: num(row.dependency_broken) === 1}
    for (const [field, column] of [['workspaceId', 'workspace_id'], ['staffId', 'staff_id'], ['validFrom', 'valid_from'],
      ['expiresAt', 'expires_at'], ['subjectKey', 'subject_key'], ['aspectKey', 'aspect_key']] as const) {
      const value = str(row[column])
      if (value !== undefined) fact[field] = value
    }
    if (row.replaces_revision !== null && row.replaces_revision !== undefined) fact.replacesRevision = num(row.replaces_revision)
    return fact
  }
  factRow(factId: string, revision: number): StoredFact | undefined {
    const row = this.get('SELECT * FROM facts WHERE fact_id=? AND revision=?', [factId, revision])
    return row && this.fact(row)
  }
  latestFact(factId: string): StoredFact | undefined {
    const row = this.get('SELECT * FROM facts WHERE fact_id=? ORDER BY revision DESC LIMIT 1', [factId])
    return row && this.fact(row)
  }
  factLimit(factId: string): MemoryLimit | undefined {
    const row = this.get('SELECT only, exclude FROM limits WHERE fact_id=?', [factId])
    return row ? limitOf(row.only, row.exclude) : undefined
  }
  setFactLimit(factId: string, limit: MemoryLimit | undefined) {
    if (!limit) this.run('DELETE FROM limits WHERE fact_id=?', [factId])
    else this.run(`INSERT INTO limits(fact_id,only,exclude) VALUES(?,?,?) ON CONFLICT(fact_id) DO UPDATE SET only=excluded.only, exclude=excluded.exclude`,
      [factId, keys(limit.only), keys(limit.exclude)])
  }
  /** memoryUsable 需要的完整访问信息（含 grants）。 */
  factAccess(factId: string, revision: number): StoredFactAccess | undefined {
    const fact = this.factRow(factId, revision)
    if (!fact) return undefined
    const access: StoredFactAccess = {kind: fact.kind, status: fact.status, forgotten: fact.forgotten, dependencyBroken: fact.dependencyBroken,
      grants: this.all(`SELECT principal, workspace_id, expires_at FROM grants WHERE fact_id=? AND state='active'`, [factId]).flatMap(row => {
        const principal = principalFromKey(str(row.principal) ?? '')
        if (!principal) return []
        const grant: StoredFactAccess['grants'][number] = {principal, workspaceId: str(row.workspace_id)!}
        const expiresAt = str(row.expires_at)
        return [expiresAt ? {...grant, expiresAt} : grant]
      })}
    if (fact.expiresAt) access.expiresAt = fact.expiresAt
    if (fact.workspaceId) access.workspaceId = fact.workspaceId
    if (fact.staffId) access.staffId = fact.staffId
    const limit = this.factLimit(factId)
    if (limit) access.limit = limit
    return access
  }
  refState(ref: MemoryRef): MemoryRefState['state'] {
    const fact = this.factRow(ref.factId, ref.revision)
    if (!fact) return 'missing'
    if (fact.forgotten) return 'forgotten'
    if (fact.status !== 'active') return fact.status
    if (fact.expiresAt && Date.parse(fact.expiresAt) <= this.now().getTime()) return 'expired'
    return 'active'
  }

  private setFactStatus(factId: string, revision: number, status: MemoryStatus) {
    const fact = this.factRow(factId, revision)
    if (!fact) return
    this.run('UPDATE facts SET status=? WHERE fact_id=? AND revision=?', [status, factId, revision])
    if (status !== 'active') this.run('DELETE FROM fact_fts WHERE rowid=?', [fact.row])
  }
  private insertFact(fields: {factId: string; revision: number; fact: CheckedFact; workspaceId?: string; observedAt: string; replaces?: number}): StoredFact {
    const {fact} = fields
    const result = this.run(`INSERT INTO facts(fact_id,revision,kind,topic,aliases,text,subject_key,aspect_key,workspace_id,audience,source_label,
        observed_at,valid_from,status,replaces_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [fields.factId, fields.revision, fact.kind, fact.topic, JSON.stringify(fact.aliases), fact.text, memoryFingerprintText(fact.subject),
      memoryFingerprintText(fact.aspect), fields.workspaceId ?? null, 'personal', 'owner', fields.observedAt, iso(fact.validFrom) ?? null,
      'active', fields.replaces ?? null, this.at()])
    const row = num(result.lastInsertRowid)
    this.run('INSERT INTO fact_fts(rowid,topic,aliases,text) VALUES(?,?,?,?)',
      [row, indexText(fact.topic), indexText(fact.aliases.join(' ')), indexText(fact.text)])
    return this.factRow(fields.factId, fields.revision)!
  }

  /**
   * 一次抽取的落盘事务。处理键 source_id + revision + policy 已存在时直接复用胜出的提交。
   * 提交时重读来源版本、整句与区间控制和忘记指纹。同一命题重复陈述只补证据；状态变化在同一事实 ID 上出新版本；
   * 较早的陈述不能替代较新的现状。
   */
  commitExtraction(sourceId: string, revision: string, policy: string, facts: readonly CheckedFact[]): ExtractionCommit {
    return this.tx(() => {
      const refsOf = () => this.all(`SELECT DISTINCT fact_id, revision FROM fact_sources WHERE source_id=? AND source_revision=?`, [sourceId, revision])
        .map(row => ({factId: str(row.fact_id)!, revision: num(row.revision)}))
      if (this.extractionDone(sourceId, revision, policy)) return {committed: false, refs: refsOf(), written: 0, skippedForgotten: 0, epoch: this.epoch()}
      const source = this.sourceRow(sourceId, revision)
      if (!source || source.state !== 'pending' || source.noRecord || source.text === undefined) {
        return {committed: false, refs: [], written: 0, skippedForgotten: 0, epoch: this.epoch()}
      }
      const controls = this.sourceControls(sourceId, revision)
      if (controls.some(control => control.action === 'forget' && !control.span) || this.forgotten(source.text)) {
        this.run(`UPDATE sources SET state='skipped', text=NULL WHERE source_id=? AND revision=?`, [sourceId, revision])
        this.run(`INSERT INTO source_extractions(source_id,source_revision,extract_policy,state,at) VALUES(?,?,?,?,?)`, [sourceId, revision, policy, 'forgotten', this.at()])
        // 只是把待抽来源标成跳过：没有哪条事实的可见范围变了，不推进代次。
        return {committed: true, refs: [], written: 0, skippedForgotten: facts.length, epoch: this.epoch()}
      }
      const overlaps = (control: SourceControl, fact: CheckedFact) => !control.span || control.span[0] < fact.quoteEnd && fact.quoteStart < control.span[1]
      let written = 0, skippedForgotten = 0
      // 代次只为“已准备的记忆可能失效”而推进：旧版本被替代、已有事实被收窄。新事实和补证据不推进，
      // 否则后台抽取会让主人在页面上的收窄、归区无故 409。
      let invalidates = false
      for (const fact of facts) {
        if (this.forgotten(fact.text, fact.topic, fact.subject, source.text.slice(fact.quoteStart, fact.quoteEnd))) { skippedForgotten++; continue }
        const hit = controls.filter(control => overlaps(control, fact))
        if (hit.some(control => control.action === 'forget')) { skippedForgotten++; continue }
        // 整句的收窄（主人对尚未成稿的来源说“只让接口人知道”）记在来源上，成稿时同样套上。
        const limit = hit.reduce<MemoryLimit | undefined>((current, control) => narrowLimit(current, control.limit), narrowLimit(fact.limit, source.limit))
        const support = (factId: string, factRevision: number) => this.run(`INSERT OR IGNORE INTO fact_sources(fact_id,revision,source_id,source_revision,quote_start,quote_end)
          VALUES(?,?,?,?,?,?)`, [factId, factRevision, sourceId, revision, fact.quoteStart, fact.quoteEnd])
        const currentRow = this.get(`SELECT * FROM facts WHERE workspace_id IS ? AND kind=? AND subject_key=? AND aspect_key=? AND forgotten_at IS NULL
          ORDER BY revision DESC LIMIT 1`, [source.workspaceId ?? null, fact.kind, memoryFingerprintText(fact.subject), memoryFingerprintText(fact.aspect)])
        const current = currentRow && this.fact(currentRow)
        const observedAt = source.at
        if (!current) {
          const factId = `mem_${randomUUID().replaceAll('-', '').slice(0, 16)}`
          this.insertFact({factId, revision: 1, fact, workspaceId: source.workspaceId, observedAt})
          support(factId, 1)
          if (limit) this.setFactLimit(factId, limit)
          written++
          continue
        }
        if (limit) { this.setFactLimit(current.factId, narrowLimit(this.factLimit(current.factId), limit)); invalidates = true }
        const sameClaim = memoryFingerprintText(current.text) === memoryFingerprintText(fact.text)
        if (sameClaim && current.status === 'active') { support(current.factId, current.revision); written += limit ? 1 : 0; continue }
        // 较早的陈述（例如历史回填）不能替代较新的现状，也不能撤销主人后来的更正。
        if (observedAt < current.observedAt) continue
        if (current.status === 'active') { this.setFactStatus(current.factId, current.revision, 'superseded'); invalidates = true }
        this.insertFact({factId: current.factId, revision: current.revision + 1, fact, workspaceId: source.workspaceId, observedAt, replaces: current.revision})
        support(current.factId, current.revision + 1)
        written++
      }
      this.run(`UPDATE sources SET state='done' WHERE source_id=? AND revision=?`, [sourceId, revision])
      this.run(`INSERT INTO source_extractions(source_id,source_revision,extract_policy,state,at) VALUES(?,?,?,?,?)`, [sourceId, revision, policy, 'done', this.at()])
      const epoch = invalidates ? this.bumpEpoch() : this.epoch()
      return {committed: true, refs: refsOf(), written, skippedForgotten, epoch}
    })
  }

  /** 忘记一条记忆：所有版本的正文和索引都删掉，只留正文和主题的指纹。返回正文指纹 ID。 */
  forgetFact(factId: string, origin: 'forget' | 'retracted' | 'deleted' = 'forget'): string | undefined {
    return this.tx(() => {
      const rows = this.all('SELECT * FROM facts WHERE fact_id=? AND forgotten_at IS NULL', [factId]).map(row => this.fact(row))
      if (!rows.length) return str(this.get(`SELECT fingerprint_id FROM tombstones WHERE fact_id=? AND pair_id IS NULL ORDER BY at DESC LIMIT 1`, [factId])?.fingerprint_id)
      let primary: string | undefined
      for (const fact of [...rows].reverse()) {
        if (fact.text) {
          const id = this.addTombstone(fact.text, 'text', origin, {factId, ...primary ? {pairId: primary} : {}})
          primary ??= id
        }
      }
      for (const fact of rows) {
        if (fact.topic) this.addTombstone(fact.topic, 'topic', origin, {factId, ...primary ? {pairId: primary} : {}})
        this.run('DELETE FROM fact_fts WHERE rowid=?', [fact.row])
      }
      this.run(`UPDATE facts SET text='', topic='', aliases='[]', subject_key=NULL, aspect_key=NULL, extra=NULL,
        purpose=NULL, domains=NULL, task_types=NULL, evidence=NULL, forgotten_at=? WHERE fact_id=?`, [this.at(), factId])
      this.run("UPDATE grants SET state='revoked', share_text=NULL, purpose=NULL WHERE fact_id=?", [factId])
      this.run('DELETE FROM limits WHERE fact_id=?', [factId])
      // 支撑它的原话也不在库里留正文（原件以聊天记录为准；重抽会被指纹挡住）。
      this.run(`UPDATE sources SET text=NULL WHERE EXISTS (SELECT 1 FROM fact_sources fs WHERE fs.fact_id=? AND fs.source_id=sources.source_id
        AND fs.source_revision=sources.revision)`, [factId])
      this.bumpEpoch()
      return primary
    })
  }

  // ---------- 送达、产物和工具 ----------
  recordDelivery(rows: readonly {turnId: string; ref: MemoryRef; principal: MemoryPrincipal; state: MemoryDeliveryRow['state'];
    executorId?: string; sessionId?: string; nativeSessionId?: string}[]) {
    if (!rows.length) return
    const at = this.at()
    this.tx(() => {
      for (const row of rows) if (!this.factRow(row.ref.factId,row.ref.revision)?.forgotten) this.run(`INSERT INTO deliveries(turn_id,fact_id,revision,principal,executor_id,session_id,native_session_id,state,at)
        VALUES(?,?,?,?,?,?,?,?,?)`, [row.turnId, row.ref.factId, row.ref.revision, principalKey(row.principal), row.executorId ?? null,
        row.sessionId ?? null, row.nativeSessionId ?? null, row.state, at])
      this.run('DELETE FROM deliveries WHERE at<?', [new Date(this.now().getTime() - DELIVERY_RETENTION_MS).toISOString()])
    })
  }
  deliveries(query: {turnId?: string; factId?: string; since?: string}): MemoryDeliveryRow[] {
    const where: string[] = [], params: SQLInputValue[] = []
    if (query.turnId) { where.push('turn_id=?'); params.push(query.turnId) }
    if (query.factId) { where.push('fact_id=?'); params.push(query.factId) }
    if (query.since) { where.push('at>=?'); params.push(query.since) }
    return this.all(`SELECT * FROM deliveries ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`, params).flatMap(row => {
      const principal = principalFromKey(str(row.principal) ?? '')
      return principal ? [{turnId: str(row.turn_id)!, factId: str(row.fact_id)!, revision: num(row.revision), principal,
        state: str(row.state) as MemoryDeliveryRow['state'], at: str(row.at)!}] : []
    })
  }
  recordToolUse(turnId: string, refs: readonly MemoryRef[]) {
    const at = this.at()
    this.tx(() => { for (const ref of refs) this.run('INSERT OR IGNORE INTO tool_refs(turn_id,fact_id,revision,at) VALUES(?,?,?,?)', [turnId, ref.factId, ref.revision, at]) })
  }
  /** ④：从这些原话来源抽出的个人私事的全部版本（含已忘记、已替代的：文件里写下的原文不会因此消失）。 */
  sourceFactRefs(sourceIds: readonly string[]): MemoryRef[] {
    if (!sourceIds.length) return []
    const marks = sourceIds.map(() => '?').join(',')
    return this.all(`SELECT DISTINCT fs.fact_id, fs.revision FROM fact_sources fs JOIN facts f ON f.fact_id=fs.fact_id AND f.revision=fs.revision
      WHERE fs.source_id IN (${marks}) AND f.kind IN ('self','preference','state')`, [...sourceIds])
      .map(row => ({factId: str(row.fact_id)!, revision: num(row.revision)}))
  }
  toolRefs(turnId: string): MemoryRef[] {
    return this.all('SELECT fact_id, revision FROM tool_refs WHERE turn_id=?', [turnId]).map(row => ({factId: str(row.fact_id)!, revision: num(row.revision)}))
  }
  turnDeliveryRefs(turnId: string): MemoryRef[] {
    return this.all(`SELECT DISTINCT fact_id, revision FROM deliveries WHERE turn_id=? AND state IN ('selected','delivered')`, [turnId])
      .map(row => ({factId: str(row.fact_id)!, revision: num(row.revision)}))
  }
  /** 产物印章。没有引用时写一行空标记，以区分“已确认无引用”和“尚未核实”。 */
  stampArtifact(artifactId: string, turnId: string, refs: readonly MemoryRef[]) {
    const at = this.at()
    this.tx(() => {
      if (!refs.length) this.run(`INSERT OR IGNORE INTO artifact_refs(artifact_id,turn_id,fact_id,revision,at) VALUES(?,?,'',0,?)`, [artifactId, turnId, at])
      for (const ref of refs) this.run('INSERT OR IGNORE INTO artifact_refs(artifact_id,turn_id,fact_id,revision,at) VALUES(?,?,?,?,?)', [artifactId, turnId, ref.factId, ref.revision, at])
    })
  }
  artifactRefs(artifactId: string): MemoryRef[] | undefined {
    const rows = this.all('SELECT fact_id, revision FROM artifact_refs WHERE artifact_id=?', [artifactId])
    if (!rows.length) return undefined
    return rows.filter(row => str(row.fact_id)).map(row => ({factId: str(row.fact_id)!, revision: num(row.revision)}))
  }

  // ---------- 请求回执、迁移进度、旧 ID ----------
  /** 同号同内容返回原结果；同号不同内容返回 'conflict'。只存操作状态，不存正文。 */
  requestReceipt(requestId: string, digest: string): {result: unknown; epoch: number} | 'conflict' | undefined {
    const row = this.get('SELECT * FROM requests WHERE request_id=?', [requestId])
    if (!row) return undefined
    if (str(row.digest) !== digest) return 'conflict'
    return {result: json<unknown>(row.result, null), epoch: num(row.epoch)}
  }
  saveRequest(requestId: string, digest: string, action: string, result: unknown, epoch: number) {
    this.run(`INSERT INTO requests(request_id,digest,action,result,epoch,at) VALUES(?,?,?,?,?,?)`, [requestId, digest, action, JSON.stringify(result ?? null), epoch, this.at()])
  }
  progress(cursorKey: string): MemoryProgress | undefined {
    const row = this.get('SELECT * FROM progress WHERE cursor_key=?', [cursorKey])
    return row && {cursorKey, position: str(row.position)!, cutoffAt: str(row.cutoff_at)!, updatedAt: str(row.updated_at)!}
  }
  setProgress(row: Omit<MemoryProgress, 'updatedAt'>) {
    this.run(`INSERT INTO progress(cursor_key,position,cutoff_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(cursor_key)
      DO UPDATE SET position=excluded.position, cutoff_at=excluded.cutoff_at, updated_at=excluded.updated_at`, [row.cursorKey, row.position, row.cutoffAt, this.at()])
  }
  legacyLinks(legacyId: string): MemoryLegacyLink[] {
    return this.all('SELECT * FROM legacy_ids WHERE legacy_id=? ORDER BY at', [legacyId]).map(row => {
      const link: MemoryLegacyLink = {legacyId, legacyVersion: str(row.legacy_version)!, kind: str(row.kind) as MemoryLegacyLink['kind']}
      const factId = str(row.fact_id), fingerprintId = str(row.fingerprint_id)
      if (factId) link.factId = factId
      if (row.revision !== null && row.revision !== undefined) link.revision = num(row.revision)
      if (fingerprintId) link.fingerprintId = fingerprintId
      return link
    })
  }
  setLegacyLink(link: MemoryLegacyLink) {
    this.run(`INSERT OR IGNORE INTO legacy_ids(legacy_id,legacy_version,kind,fact_id,revision,fingerprint_id,at) VALUES(?,?,?,?,?,?,?)`,
      [link.legacyId, link.legacyVersion, link.kind, link.factId ?? null, link.revision ?? null, link.fingerprintId ?? null, this.at()])
  }

  // ---------- 主人控制与迁移（子任务 ③⑤ 经服务调用） ----------
  /** 每条事实的当前版本（最高版本），不含已忘记的。cursor 是上一页最后一行的 row。 */
  listFacts(filter: {workspaceId?: string | null; kinds?: readonly MemoryKind[]; includeInactive?: boolean; beforeRow?: number; limit: number}): StoredFact[] {
    const where = ['f.forgotten_at IS NULL', 'f.revision=(SELECT MAX(revision) FROM facts g WHERE g.fact_id=f.fact_id)']
    const params: Record<string, SQLInputValue> = {limit: filter.limit}
    if (!filter.includeInactive) where.push(`f.status='active'`)
    if (filter.workspaceId === null) where.push('f.workspace_id IS NULL')
    else if (filter.workspaceId !== undefined) { where.push('f.workspace_id=:workspace'); params.workspace = filter.workspaceId }
    if (filter.kinds?.length) { where.push(`f.kind IN (SELECT value FROM json_each(:kinds))`); params.kinds = JSON.stringify(filter.kinds) }
    if (filter.beforeRow !== undefined) { where.push('f.row<:before'); params.before = filter.beforeRow }
    return this.all(`SELECT f.* FROM facts f WHERE ${where.join(' AND ')} ORDER BY f.row DESC LIMIT :limit`, params).map(row => this.fact(row))
  }
  /** 一条事实版本依据的原话：来源登记与引文位置。正文只在库里还留着时给出。 */
  factSourceRows(factId: string, revision: number): (StoredSource & {quoteStart: number; quoteEnd: number})[] {
    return this.all(`SELECT s.*, fs.quote_start, fs.quote_end FROM fact_sources fs JOIN sources s ON s.source_id=fs.source_id AND s.revision=fs.source_revision
      WHERE fs.fact_id=? AND fs.revision=? ORDER BY s.seq`, [factId, revision]).map(row => ({...this.source(row), quoteStart: num(row.quote_start), quoteEnd: num(row.quote_end)}))
  }
  activeGrants(factId: string): {principal: MemoryPrincipal; workspaceId: string; purpose?: string; expiresAt?: string; grantId: string; sourceRevision?: string; shareText?: string;
    dependsOn?: {id: string; version: string}[]; legacyShareId?: string}[] {
    return this.all(`SELECT * FROM grants WHERE fact_id=? AND state='active' ORDER BY id`, [factId]).flatMap(row => {
      const principal = principalFromKey(str(row.principal) ?? '')
      if (!principal) return []
      const grant: ReturnType<PersonalMemoryStore['activeGrants']>[number] = {principal, workspaceId: str(row.workspace_id)!, grantId: `grant_${num(row.id)}`}
      for (const [field, column] of [['purpose', 'purpose'], ['expiresAt', 'expires_at'], ['sourceRevision', 'source_revision'], ['shareText', 'share_text'],
        ['legacyShareId', 'legacy_share_id']] as const) {
        const value = str(row[column])
        if (value !== undefined) grant[field] = value
      }
      const depends = json<{id: string; version: string}[] | null>(row.depends_on, null)
      if (depends?.length) grant.dependsOn = depends
      return [grant]
    })
  }
  /** 工作做法的全部当前可用版本（只做状态和到期的粗筛，受众由服务判断）。 */
  practiceRows(): (StoredFact & {audience?: string; sourceLabel?: string; purpose?: string; domains?: string[]; taskTypes?: string[]; evidence?: unknown[];
    dependsOn?: {id: string; version: string}[]; situation?: string; boundary?: string})[] {
    return this.all(`SELECT f.* FROM facts f WHERE f.kind='practice' AND f.status='active' AND f.forgotten_at IS NULL AND f.dependency_broken=0
      AND (f.expires_at IS NULL OR f.expires_at>?) ORDER BY f.row`, [this.at()]).map(row => {
      const fact = this.fact(row) as ReturnType<PersonalMemoryStore['practiceRows']>[number]
      const audience = str(row.audience), label = str(row.source_label), purpose = str(row.purpose)
      if (audience) fact.audience = audience
      if (label) fact.sourceLabel = label
      if (purpose) fact.purpose = purpose
      const domains = json<string[] | null>(row.domains, null), types = json<string[] | null>(row.task_types, null)
      const evidence = json<unknown[] | null>(row.evidence, null), depends = json<{id: string; version: string}[] | null>(row.depends_on, null)
      if (domains?.length) fact.domains = domains
      if (types?.length) fact.taskTypes = types
      if (evidence?.length) fact.evidence = evidence
      if (depends?.length) fact.dependsOn = depends
      const extra = json<{situation?: unknown; boundary?: unknown} | null>(row.extra, null)
      if (typeof extra?.situation === 'string' && extra.situation) fact.situation = extra.situation
      if (typeof extra?.boundary === 'string' && extra.boundary) fact.boundary = extra.boundary
      return fact
    })
  }
  /** 旧 ID 和版本对应的事实版本（迁移去重、依赖与分享固定版本用）。 */
  legacyFact(legacyId: string, legacyVersion?: string): MemoryRef | undefined {
    const row = legacyVersion === undefined
      ? this.get(`SELECT fact_id, revision FROM legacy_ids WHERE legacy_id=? AND kind='practice' ORDER BY revision DESC LIMIT 1`, [legacyId])
      : this.get(`SELECT fact_id, revision FROM legacy_ids WHERE legacy_id=? AND legacy_version=? AND kind='practice'`, [legacyId, legacyVersion])
    return row && str(row.fact_id) ? {factId: str(row.fact_id)!, revision: num(row.revision)} : undefined
  }
  legacyLink(legacyId: string, legacyVersion: string, kind: MemoryLegacyLink['kind']): MemoryLegacyLink | undefined {
    return this.legacyLinks(legacyId).find(link => link.legacyVersion === legacyVersion && link.kind === kind)
  }

  legacyLinksOfFact(factId: string, revision: number): string | undefined {
    return str(this.get(`SELECT legacy_id FROM legacy_ids WHERE fact_id=? AND revision=? AND kind='practice' LIMIT 1`, [factId, revision])?.legacy_id)
  }
  /** ⑤：这个事实版本对应的旧经验 ID 与旧版本（回放里的旧 experienceRefs 由此翻译）。 */
  legacyAliases(factId: string, revision: number): {legacyId: string; legacyVersion: string}[] {
    return this.all(`SELECT legacy_id, legacy_version FROM legacy_ids WHERE fact_id=? AND revision=? AND kind='practice' ORDER BY legacy_id`, [factId, revision])
      .map(row => ({legacyId: str(row.legacy_id)!, legacyVersion: str(row.legacy_version)!}))
  }
  /** ⑤：某类映射里出现过的全部旧 ID（增量对账找已消失的旧对象）。 */
  legacyIds(kind: MemoryLegacyLink['kind']): string[] {
    return this.all('SELECT DISTINCT legacy_id FROM legacy_ids WHERE kind=? ORDER BY legacy_id', [kind]).map(row => str(row.legacy_id)!)
  }
  /** ⑤：旧分享被撤销、过期或来源已变：对应授权停用。返回停用条数，有变化时推进代次。 */
  revokeLegacyGrant(legacyShareId: string): number {
    return this.tx(() => {
      const changed = num(this.run(`UPDATE grants SET state='revoked', share_text=NULL, purpose=NULL WHERE legacy_share_id=? AND state='active'`, [legacyShareId]).changes)
      if (changed) this.bumpEpoch()
      return changed
    })
  }
  /**
   * ⑤：旧存储里的状态变化（过期、停用、依赖失效或恢复）落到工作做法的当前版本上。只改最新版本，返回是否有变化；
   * 恢复可用时补回检索索引，停用时移出。
   */
  setPracticeStatus(factId: string, revision: number, status: 'active' | 'stopped'): boolean {
    return this.tx(() => {
      const latest = this.latestFact(factId)
      if (!latest || latest.kind !== 'practice' || latest.revision !== revision || latest.forgotten || latest.status === status) return false
      if (latest.status === 'superseded') return false
      this.run('UPDATE facts SET status=? WHERE fact_id=? AND revision=?', [status, factId, revision])
      if (status === 'active') this.run('INSERT INTO fact_fts(rowid,topic,aliases,text) VALUES(?,?,?,?)', [latest.row, indexText(latest.topic), '', indexText(latest.text)])
      else this.run('DELETE FROM fact_fts WHERE rowid=?', [latest.row])
      this.bumpEpoch()
      return true
    })
  }
  /** ⑤：授权 ID（grant_N）对应的事实。 */
  grantFact(grantId: string): string | undefined {
    const id = /^grant_(\d+)$/.exec(grantId)?.[1]
    return id ? str(this.get('SELECT fact_id FROM grants WHERE id=?', [Number(id)])?.fact_id) : undefined
  }
  /** ⑤：仍有效的旧分享 ID。 */
  activeLegacyGrantIds(): string[] {
    return this.all(`SELECT DISTINCT legacy_share_id FROM grants WHERE state='active' AND legacy_share_id IS NOT NULL ORDER BY legacy_share_id`)
      .map(row => str(row.legacy_share_id)!)
  }
  /**
   * ⑤：旧存储里已经没有的驳回（主人在幕僚页重新记下或恢复同样的话时，旧存储会解除驳回）：导入的驳回指纹一并解除，
   * 否则主人重新记下的做法永远迁不进来。同时删掉这条映射，主人以后再驳回时能重新导入。`keep` 是旧存储当前仍有的驳回 ID。
   */
  liftLegacyRejections(keep: ReadonlySet<string>): number {
    return this.tx(() => {
      let lifted = 0
      for (const row of this.all(`SELECT fingerprint_id, legacy_id FROM tombstones WHERE algorithm='legacy-rejection' AND lifted_at IS NULL`)) {
        const legacyId = str(row.legacy_id)
        if (!legacyId || keep.has(legacyId)) continue
        this.run('UPDATE tombstones SET lifted_at=? WHERE fingerprint_id=?', [this.at(), str(row.fingerprint_id)!])
        this.run(`DELETE FROM legacy_ids WHERE legacy_id=? AND kind='tombstone'`, [legacyId])
        lifted++
      }
      if (lifted) this.bumpEpoch()
      return lifted
    })
  }
  linkFactSource(factId: string, revision: number, sourceId: string, sourceRevision: string, quote: [number, number] = [0, 0]) {
    this.run(`INSERT OR IGNORE INTO fact_sources(fact_id,revision,source_id,source_revision,quote_start,quote_end) VALUES(?,?,?,?,?,?)`,
      [factId, revision, sourceId, sourceRevision, quote[0], quote[1]])
  }

  /** 主人新记或更正（宿主已核对授权）：新事实或同一事实的新版本。 */
  writeFact(fields: {factId?: string; kind: MemoryKind; topic: string; text: string; workspaceId?: string; observedAt: string;
    subject?: string; aspect?: string; source?: {sourceId: string; revision: string; quoteStart: number; quoteEnd: number}}): StoredFact {
    return this.tx(() => {
      const current = fields.factId ? this.latestFact(fields.factId) : undefined
      const factId = current?.factId ?? `mem_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const revision = (current?.revision ?? 0) + 1
      if (current?.status === 'active') this.setFactStatus(current.factId, current.revision, 'superseded')
      const checked: CheckedFact = {kind: fields.kind, topic: fields.topic, text: fields.text, aliases: current?.aliases ?? [],
        subject: fields.subject ?? current?.subjectKey ?? fields.topic, aspect: fields.aspect ?? current?.aspectKey ?? fields.kind, quoteStart: 0, quoteEnd: 0}
      const fact = this.insertFact({factId, revision, fact: checked, workspaceId: current ? current.workspaceId : fields.workspaceId,
        observedAt: fields.observedAt, ...current ? {replaces: current.revision} : {}})
      if (fields.source) this.run(`INSERT OR IGNORE INTO fact_sources(fact_id,revision,source_id,source_revision,quote_start,quote_end) VALUES(?,?,?,?,?,?)`,
        [factId, revision, fields.source.sourceId, fields.source.revision, fields.source.quoteStart, fields.source.quoteEnd])
      this.bumpEpoch()
      return fact
    })
  }

  /** 迁移的工作做法：新事实或同一旧 ID 的新版本。 */
  insertPractice(fields: {factId?: string; text: string; topic: string; workspaceId?: string; staffId?: string; audience: string; sourceLabel: string;
    purpose?: string; domains?: readonly string[]; taskTypes?: readonly string[]; evidence?: readonly unknown[]; dependsOn?: readonly {id: string; version: string}[];
    expiresAt?: string; observedAt: string; status: MemoryStatus; situation?: string; boundary?: string}): StoredFact {
    return this.tx(() => {
      const current = fields.factId ? this.latestFact(fields.factId) : undefined
      const factId = current?.factId ?? `mem_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const revision = (current?.revision ?? 0) + 1
      // 较早的旧版本补进来时只作历史，不替代较新的现状。
      const older = !!current && fields.observedAt < current.observedAt
      const status: MemoryStatus = older && fields.status === 'active' ? 'superseded' : fields.status
      // 较新的停用版本（旧经验过期、被主人停用、依赖失效）同样让当前可用版本退场。
      if (current?.status === 'active' && !older && (status === 'active' || status === 'stopped')) this.setFactStatus(current.factId, current.revision, 'superseded')
      const result = this.run(`INSERT INTO facts(fact_id,revision,kind,topic,aliases,text,subject_key,aspect_key,workspace_id,staff_id,audience,source_label,
          purpose,domains,task_types,evidence,depends_on,expires_at,observed_at,status,replaces_revision,created_at,extra)
          VALUES(?,?,'practice',?,'[]',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [factId, revision, fields.topic, fields.text, memoryFingerprintText(fields.topic), 'practice', fields.workspaceId ?? null, fields.staffId ?? null,
        fields.audience, fields.sourceLabel, fields.purpose ?? null, fields.domains?.length ? JSON.stringify(fields.domains) : null,
        fields.taskTypes?.length ? JSON.stringify(fields.taskTypes) : null, fields.evidence?.length ? JSON.stringify(fields.evidence) : null,
        fields.dependsOn?.length ? JSON.stringify(fields.dependsOn) : null, iso(fields.expiresAt) ?? null, fields.observedAt, status,
        current?.revision ?? null, this.at(), fields.situation || fields.boundary
          ? JSON.stringify({...fields.situation ? {situation: fields.situation} : {}, ...fields.boundary ? {boundary: fields.boundary} : {}}) : null])
      if (status === 'active') this.run('INSERT INTO fact_fts(rowid,topic,aliases,text) VALUES(?,?,?,?)',
        [num(result.lastInsertRowid), indexText(fields.topic), '', indexText(fields.text)])
      this.bumpEpoch()
      return this.factRow(factId, revision)!
    })
  }
  insertGrant(fields: {factId: string; principal: MemoryPrincipal; workspaceId: string; purpose?: string; expiresAt?: string; legacyShareId: string;
    legacyVersion: string; sourceRevision: string; shareText: string; dependsOn?: readonly {id: string; version: string}[]}): void {
    this.tx(() => {
      this.run(`UPDATE grants SET state='superseded' WHERE legacy_share_id=? AND state='active'`, [fields.legacyShareId])
      this.run(`INSERT INTO grants(fact_id,principal,workspace_id,purpose,expires_at,legacy_share_id,legacy_version,source_revision,share_text,depends_on,state,at)
        VALUES(?,?,?,?,?,?,?,?,?,?,'active',?)`, [fields.factId, principalKey(fields.principal), fields.workspaceId, fields.purpose ?? null,
        iso(fields.expiresAt) ?? null, fields.legacyShareId, fields.legacyVersion, fields.sourceRevision, fields.shareText,
        fields.dependsOn?.length ? JSON.stringify(fields.dependsOn) : null, this.at()])
      this.bumpEpoch()
    })
  }

  /** 归区：只给还没有区的事实（所有版本）和来源设区。 */
  assignFactWorkspace(factId: string, workspaceId: string) { this.run('UPDATE facts SET workspace_id=? WHERE fact_id=? AND workspace_id IS NULL', [workspaceId, factId]) }
  assignSourceWorkspace(sourceId: string, revision: string, workspaceId: string) {
    this.run('UPDATE sources SET workspace_id=? WHERE source_id=? AND revision=? AND workspace_id IS NULL', [workspaceId, sourceId, revision])
  }
  setSourceLimit(sourceId: string, revision: string, limit: MemoryLimit | undefined) {
    this.run('UPDATE sources SET limit_only=?, limit_exclude=? WHERE source_id=? AND revision=?', [keys(limit?.only), keys(limit?.exclude), sourceId, revision])
  }
  /** 只给某个来源（任意版本）派生的当前事实。 */
  factsFromSource(sourceId: string, revision: string, span?: [number, number]): StoredFact[] {
    return this.all(`SELECT DISTINCT f.* FROM facts f JOIN fact_sources fs ON fs.fact_id=f.fact_id AND fs.revision=f.revision
      WHERE fs.source_id=? AND fs.source_revision=? AND f.forgotten_at IS NULL AND (? IS NULL OR (fs.quote_start<? AND ?<fs.quote_end))`,
    [sourceId, revision, span ? 1 : null, span?.[1] ?? 0, span?.[0] ?? 0]).map(row => this.fact(row))
  }
  /** 解除指向某个忘记标记的来源控制。返回受影响的来源。 */
  dropSourceControls(fingerprintId: string): {sourceId: string; revision: string}[] {
    const rows = this.all('SELECT DISTINCT source_id, revision FROM source_controls WHERE fingerprint_id=?', [fingerprintId])
    this.run('DELETE FROM source_controls WHERE fingerprint_id=?', [fingerprintId])
    return rows.map(row => ({sourceId: str(row.source_id)!, revision: str(row.revision)!}))
  }
  /** 主人重新记住：从聊天原件补回原话，重新排进抽取队列。 */
  reviveSource(sourceId: string, revision: string, text: string) {
    this.tx(() => {
      this.run(`UPDATE sources SET text=?, state='pending', attempts=0, next_attempt_at=NULL WHERE source_id=? AND revision=? AND state IN ('pending','done','skipped') AND no_record=0`,
        [text, sourceId, revision])
      this.run('DELETE FROM source_extractions WHERE source_id=? AND source_revision=?', [sourceId, revision])
    })
  }
  /** 某个会话里登记过的全部来源 ID（删除会话时收回）。 */
  sourcesOfSession(sessionId: string): string[] {
    return this.all('SELECT DISTINCT source_id FROM sources WHERE session_id=?', [sessionId]).map(row => str(row.source_id)!)
  }
  /** 事实的依据是否仍完整：依赖的旧 ID 对应的版本仍是当前可用版本。 */
  dependenciesIntact(dependsOn: readonly {id: string; version: string}[] | undefined): boolean {
    for (const dependency of dependsOn ?? []) {
      const ref = this.legacyFact(dependency.id, dependency.version)
      if (!ref) return false
      const fact = this.factRow(ref.factId, ref.revision)
      if (!fact || fact.status !== 'active' || fact.forgotten || fact.dependencyBroken) return false
    }
    return true
  }

  /** 诊断：只给数量，不给正文。 */
  counts() {
    const count = (sql: string) => num(this.get(sql)?.n)
    return {
      facts: count(`SELECT COUNT(*) AS n FROM facts WHERE status='active' AND forgotten_at IS NULL`),
      pending: count(`SELECT COUNT(*) AS n FROM sources WHERE state='pending'`),
      sources: count('SELECT COUNT(*) AS n FROM sources'),
      deliveries: count('SELECT COUNT(*) AS n FROM deliveries'),
      fts: count('SELECT COUNT(*) AS n FROM fact_fts'),
    }
  }
  /** 测试和诊断用：某个事实的全部版本。 */
  factRevisions(factId: string): StoredFact[] {
    return this.all('SELECT * FROM facts WHERE fact_id=? ORDER BY revision', [factId]).map(row => this.fact(row))
  }
  /** 测试和诊断用：全部事实的当前（最高）版本。 */
  allFacts(): StoredFact[] {
    return this.all(`SELECT f.* FROM facts f WHERE f.revision=(SELECT MAX(revision) FROM facts g WHERE g.fact_id=f.fact_id) ORDER BY f.row`).map(row => this.fact(row))
  }
  /** FTS 原始命中（不带权限），测试用来确认忘记后索引里也查不到。 */
  rawFtsHits(term: string): number {
    const tokens = memorySearchTerms(term)
    if (!tokens.length) return 0
    return num(this.get('SELECT COUNT(*) AS n FROM fact_fts WHERE fact_fts MATCH ?', [tokens.map(ftsQuote).join(' OR ')])?.n)
  }

  /** 测试用：批量写入合成事实（性能和权限矩阵）。 */
  seedFact(input: {kind: MemoryKind; topic: string; text: string; workspaceId?: string; staffId?: string; observedAt: string;
    limit?: MemoryLimit; status?: MemoryStatus; expiresAt?: string; grants?: {principal: MemoryPrincipal; workspaceId: string; expiresAt?: string}[]}): MemoryRef {
    return this.tx(() => {
      const factId = `mem_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const result = this.run(`INSERT INTO facts(fact_id,revision,kind,topic,aliases,text,workspace_id,staff_id,audience,source_label,observed_at,status,expires_at,created_at)
        VALUES(?,1,?,?,'[]',?,?,?,?,?,?,?,?,?)`, [factId, input.kind, input.topic, input.text, input.workspaceId ?? null, input.staffId ?? null,
        input.kind === 'practice' ? 'practice' : 'personal', 'owner', input.observedAt, input.status ?? 'active', iso(input.expiresAt) ?? null, this.at()])
      if ((input.status ?? 'active') === 'active') this.run('INSERT INTO fact_fts(rowid,topic,aliases,text) VALUES(?,?,?,?)',
        [num(result.lastInsertRowid), indexText(input.topic), '', indexText(input.text)])
      if (input.limit) this.setFactLimit(factId, input.limit)
      for (const grant of input.grants ?? []) this.run(`INSERT INTO grants(fact_id,principal,workspace_id,expires_at,state,at) VALUES(?,?,?,?,?,?)`,
        [factId, principalKey(grant.principal), grant.workspaceId, iso(grant.expiresAt) ?? null, 'active', this.at()])
      this.bumpEpoch()
      return {factId, revision: 1}
    })
  }
}
