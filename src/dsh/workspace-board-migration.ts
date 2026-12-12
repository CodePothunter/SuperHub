import {createHash, randomUUID} from 'node:crypto'
import {closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {BOARD_STORAGE_FOLDER} from './brain-private.ts'
import {acquireLock, LEGACY_CLEANUP_PENDING} from './lock.ts'
import {BoardDatabase, databasePath, recordMaps} from './workspace-board-database.ts'
import {isLegacyOrder, validateBoard, workspaceBoardFile, workspaceScope, type Board} from './workspace-v2-store.ts'

function syncDir(path:string) {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function summary(board: Board) {
  const counts = Object.fromEntries(recordMaps.map(name => [name, Object.keys(board[name] ?? {}).length]))
  // Object iteration order matters for receipts and jobs. Include it in the comparison.
  const digest = createHash('sha256').update(JSON.stringify(board)).digest('hex')
  return {counts, digest}
}

/** No lock, files created or live Store opened for --check. Changes require the maintenance lock and exact plan. */
export function workspaceStorage(brain: string, action: 'check'|'apply'|'rollback' = 'check', expected?:string) {
  const root = realpathSync(brain)
  const scope = workspaceScope(root), file = join(root, workspaceBoardFile(scope))
  if (realpathSync(file) !== file || !lstatSync(file).isFile()) throw new Error('无法访问当前第二大脑的工作区文件')
  const release = action === 'check' ? undefined : acquireLock(root,true)
  try {
    if (release && existsSync(join(root,"ops",LEGACY_CLEANUP_PENDING))) throw new Error("请先完成旧工单清理")
    const source = readFileSync(file, 'utf8')
    const marker = JSON.parse(source)
    const path = databasePath(file, marker)
    const inspect = (path:string) => {
      const db = new BoardDatabase(path, scope, 'check')
      try { return validateBoard(db.snapshot()) } finally { db.close() }
    }
    const board = path ? inspect(path) : validateBoard(marker)
    const json = JSON.stringify(board) + '\n'
    const before = summary(board)
    // Opening a legacy JSON board can retire old orders. Keep that operation outside the switch.
    const blocker = board.schema !== 2 ? '请先用兼容版本打开旧版工作区，再检查迁移'
      : !path && (board.retiredOrders?.orders.length || board.delegations.some(isLegacyOrder))
        ? '看板含旧工单，请保留 JSON 或单独完成旧工单清理后再迁移' : undefined
    if (action === 'check') return {...before, format:path ? 'sqlite' : 'json', ...blocker && {blocker}}
    if (expected !== before.digest) throw new Error('工作区数据已改变，请重新检查摘要')
    if (action !== (path ? 'rollback' : 'apply')) throw new Error('当前存储格式不支持该操作')
    if (blocker) throw new Error(blocker)
    const dir = join(root, 'ops', BOARD_STORAGE_FOLDER)
    mkdirSync(dir, {recursive:true, mode:0o700})
    if (realpathSync(dir) !== dir) throw new Error('备份目录不可用')
    syncDir(dirname(dir))
    const id = randomUUID()
    const backup = join(dir, id + '.json')
    const save = (to:string, value:string) => writeFileSync(to, value, {flag:'wx', mode:0o600, flush:true})
    save(backup, path ? json : source)
    syncDir(dir)
    if (summary(validateBoard(JSON.parse(readFileSync(backup, 'utf8')))).digest !== before.digest) throw new Error('备份核对失败')
    let replacement = json
    if (!path) {
      const marker = {schema:3, database:id}
      const dest = databasePath(file, marker)!
      const db = new BoardDatabase(dest, scope, 'create')
      try { db.initialize(board) } finally { db.close() }
      syncDir(dir)
      const after = summary(inspect(dest))
      if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error('工作区条数或摘要核对失败')
      replacement = JSON.stringify(marker) + '\n'
    }
    const temporary = file + '.' + id + '.tmp'
    save(temporary, replacement)
    if (readFileSync(temporary, 'utf8') !== replacement || readFileSync(file, 'utf8') !== source) throw new Error('工作区文件已改变')
    syncDir(dirname(file))
    renameSync(temporary, file)
    syncDir(dirname(file))
    return {...before, backup, format:path ? 'json' : 'sqlite'}
  } finally { release?.() }
}
