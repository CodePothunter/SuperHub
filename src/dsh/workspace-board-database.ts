/** The JSON file is the only switch. A schema-3 marker selects one complete SQLite snapshot, never a JSON overlay. */
import {DatabaseSync} from 'node:sqlite'
import {lstatSync, realpathSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {BOARD_STORAGE_FOLDER} from './brain-private.ts'
import type {Board} from './workspace-v2-store.ts'

export const recordMaps = ['resultNotices', 'groupEvidence', 'receipts', 'engagementJobs', 'ownerActions', 'agreements'] as const
type Bucket = typeof recordMaps[number]
type Rows = Record<string, unknown>
type Entry = {bucket:Bucket; key:string; value?:string}

export function databasePath(file: string, marker: {schema?:number; database?:unknown}) {
  if (marker.schema !== 3) return
  if (typeof marker.database !== 'string' || !/^[0-9a-f-]{36}$/.test(marker.database)) throw new Error('工作区数据库标识无效')
  const root = realpathSync(dirname(dirname(dirname(file))))
  return join(root, 'ops', BOARD_STORAGE_FOLDER, marker.database + '.sqlite')
}

/** Keep the existence and original key positions of optional maps, even when empty. */
function metadata(board: Board) {
  const core = {...board}
  for (const name of recordMaps) {
    if (board[name] === undefined) continue
    if (!board[name] || typeof board[name] !== 'object' || Array.isArray(board[name])) throw new Error('工作区数据表格式无效')
    core[name] = {}
  }
  return core
}

/** A transaction-local view. Clone a record on first access, including for nested in-place edits.
 * Enumeration is supported for bulk operations. Only changed records are published after COMMIT. */
function draftRows(source: Rows) {
  const touched = new Map<string, unknown>()
  const proxy: Rows = new Proxy(source, {
    get(target, key) {
      if (typeof key !== 'string') return Reflect.get(target, key)
      if (!touched.has(key)) {
        if (!Object.hasOwn(target, key)) return Reflect.get(target, key)
        touched.set(key, structuredClone(target[key]))
      }
      return touched.get(key)
    },
    set(_target, key, value) { touched.set(String(key), value); return true },
    deleteProperty(_target, key) { touched.set(String(key), undefined); return true },
    has(target, key) { return touched.has(String(key)) ? touched.get(String(key)) !== undefined : Reflect.has(target, key) },
    ownKeys(target) { return [...new Set([...Object.keys(target), ...touched.keys()])].filter(key => key in proxy) },
    // Reflective operations must never expose or mutate the committed records.
    defineProperty() { return false },
    preventExtensions() { return false },
    setPrototypeOf() { return false },
    getOwnPropertyDescriptor(target, key) {
      if (!touched.has(String(key)) && !Object.hasOwn(target, key)) return
      const value = Reflect.get(proxy, key)
      return value === undefined ? undefined : {value, enumerable:true, configurable:true, writable:true}
    },
  })
  return {proxy, touched, source}
}

export function draftBoard(board: Board) {
  const next = structuredClone(metadata(board))
  const views = new Map<Bucket, ReturnType<typeof draftRows>>()
  for (const name of recordMaps) {
    const view = draftRows(board[name] ?? {})
    views.set(name, view)
    if (board[name]) Object.assign(next, {[name]:view.proxy})
  }
  function save(database: BoardDatabase) {
    const entries: Entry[] = []
    for (const [bucket, {proxy, source, touched}] of views) {
      if (next[bucket] !== proxy) {
        if (board[bucket]) throw new Error('不可替换整张工作区数据表')
        for (const [key, value] of Object.entries(next[bucket] ?? {})) touched.set(key, value)
      }
      for (const [key, record] of touched) {
        const value = JSON.stringify(record)
        if (value !== JSON.stringify(source[key])) entries.push({bucket, key, value})
      }
    }
    database.write(JSON.stringify(metadata(next)), entries)
    for (const [bucket, {source}] of views) if (next[bucket]) Object.assign(next, {[bucket]:source})
    for (const {bucket, key, value} of entries) {
      const {source} = views.get(bucket)!
      if (value === undefined) delete source[key]
      else Object.defineProperty(source, key, {value:JSON.parse(value), writable:true, enumerable:true, configurable:true})
    }
  }
  return {next, save}
}

export function assertPrivateStorage(path:string, directory:boolean) {
  const stat = lstatSync(path)
  if (realpathSync(path) !== path || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
    throw new Error('工作区数据库路径不可用')
  }
  if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))) {
    throw new Error('请核对工作区存储的属主与权限，目录应为 0700，文件应为 0600')
  }
}

export class BoardDatabase {
  private readonly db: DatabaseSync
  private readonly scope: string
  private revision = 0
  private core = ''

  constructor(path: string, scope: string, mode: 'create' | 'open' | 'check') {
    this.scope = scope
    assertPrivateStorage(dirname(path), true)
    if (mode === 'create') writeFileSync(path, '', {flag:'wx', mode:0o600})
    assertPrivateStorage(path, false)
    this.db = new DatabaseSync(path, {readOnly:mode === 'check'})
    try {
      this.db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL')
      if (mode === 'create') this.db.exec(`
        CREATE TABLE board(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, core TEXT NOT NULL) STRICT;
        CREATE TABLE records(bucket TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(bucket,key)) STRICT;`)
    } catch (error) { this.close(); throw error }
  }

  close() { this.db.close() }

  /** Historical memory backfill needs sessions and traces, never the full results. */
  metadata() {
    const row = this.db.prepare('SELECT revision, core FROM board WHERE scope=?').get(this.scope)
    if (!row || typeof row.core !== 'string') throw new Error('找不到当前第二大脑的工作区记录')
    this.revision = Number(row.revision)
    this.core = row.core
    return JSON.parse(row.core) as Board
  }

  snapshot() {
    const db = this.db
    db.exec('BEGIN')
    try {
      const board = this.metadata()
      for (const {bucket,key,value} of db.prepare('SELECT bucket,key,value FROM records ORDER BY rowid').iterate()) {
        if (!recordMaps.includes(bucket as Bucket) || typeof key !== 'string' || typeof value !== 'string') throw new Error('工作区记录格式无效')
        Object.defineProperty(board[bucket as Bucket], key, {value:JSON.parse(value), writable:true, enumerable:true, configurable:true})
      }
      return board
    } finally { db.exec('ROLLBACK') }
  }

  initialize(board: Board) {
    const entries = recordMaps.flatMap(bucket => Object.entries(board[bucket] ?? {}).map(([key, value]) =>
      ({bucket, key, value:JSON.stringify(value)})))
    this.write(JSON.stringify(metadata(board)), entries)
  }

  write(core: string, entries: Entry[]) {
    if (!entries.length && core === this.core) return
    const db = this.db
    db.exec('BEGIN IMMEDIATE')
    try {
      if (this.revision === 0) db.prepare('INSERT INTO board VALUES(?,1,?)').run(this.scope, core)
      else if (!db.prepare('UPDATE board SET revision=revision+1, core=? WHERE scope=? AND revision=?').run(core, this.scope, this.revision).changes) {
        throw new Error('工作区数据已由其他实例更新')
      }
      const set = db.prepare('INSERT INTO records VALUES(?,?,?) ON CONFLICT(bucket,key) DO UPDATE SET value=excluded.value')
      const remove = db.prepare('DELETE FROM records WHERE bucket=? AND key=?')
      for (const {bucket,key,value} of entries) {
        if (value === undefined) remove.run(bucket,key)
        else set.run(bucket,key,value)
      }
      db.exec('COMMIT')
      this.revision++
      this.core = core
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }
}
