import {spawnSync} from 'node:child_process'
import {chmodSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {afterEach, describe, expect, it} from 'vitest'
import {acquireLock} from '../src/dsh/lock.ts'
import {workspaceStorage} from '../src/dsh/workspace-board-migration.ts'
import {databasePath, draftBoard} from '../src/dsh/workspace-board-database.ts'
import {diskHistory} from '../src/dsh/memory-legacy-migration.ts'
import {WorkspaceV2Store, workspaceBoardFile, workspaceScope, mutationKey} from '../src/dsh/workspace-v2-store.ts'

const cleanup: (() => void)[] = []
afterEach(() => { for (const release of cleanup.splice(0).reverse()) release() })
const request = (requestId:string) => mutationKey(['board'], {requestId})

function fixture() {
  const root = mkdtempSync(join(tmpdir(),'synthetic-board-'))
  cleanup.push(() => rmSync(root, {recursive:true, force:true}))
  const scope = workspaceScope(root), path = join(root, workspaceBoardFile(scope))
  const open = () => {
    const store = new WorkspaceV2Store(root, scope, 10, {rosterGroups:true})
    cleanup.push(() => store.dispose())
    return store
  }
  const seed = open()
  const {workspace} = seed.createWorkspace(request('space'), {name:'合成工作区'})
  const {delegation} = seed.createDelegation(request('order'), workspace, {title:'演练', reporting:'final'})
  const ref = {workspaceId:workspace.id, sessionId:delegation.sessionId, orderId:delegation.id}
  const job = {id:'job', ...ref, turn:'member' as const, generation:delegation.generation, seq:2}
  const report = {...ref, id:'a'.repeat(64), version:'b'.repeat(64), text:'原稿', title:'合成回报',
    at:new Date().toISOString(), read:false, kind:'report' as const,
    attachments:[{id:'doc', label:'交付', version:'c'.repeat(64)}]}
  seed.queueEngagement([job,{...job,id:'next',seq:3}])
  seed.closeEngagement(job.id, report)
  seed.dispose()
  const upgrade = () => {
    const before = workspaceStorage(root)
    const result = workspaceStorage(root, 'apply', before.digest)
    expect(result).toMatchObject({...before,format:'sqlite'})
    return databasePath(path, JSON.parse(readFileSync(path,'utf8')))!
  }
  return {root,path,scope,workspace,delegation,report,open,upgrade}
}

describe('工作区看板增量存储', () => {
  it('只读预检不写盘，独占升级后支持从最新状态回退和幂等重放', () => {
    const {root,scope,path,workspace,delegation,open,upgrade,report} = fixture()
    const initial = readdirSync(root,{recursive:true})
    const check = workspaceStorage(root)
    expect(readdirSync(root,{recursive:true})).toEqual(initial)
    expect(() => workspaceStorage(root, 'apply','stale')).toThrow('摘要')
    const release = acquireLock(root)
    try { expect(() => workspaceStorage(root,'apply',check.digest)).toThrow('占用') } finally { release() }
    upgrade()
    expect(diskHistory(root,scope).board()?.sessions[0]?.id).toBe(delegation.sessionId)
    const store = open()
    expect(store.resultNotice(report.id)).toEqual(report)
    const seen = request('seen'), edit = request('edit')
    store.readResult(report.id, seen)
    store.updateWorkspace(edit,workspace.id,{goal:'修订'})
    store.dispose()
    const again = open()
    expect(again.readResult(report.id,seen).read).toBe(true)
    expect(again.updateWorkspace(edit,workspace.id,{goal:'修订'}).workspace.goal).toBe('修订')
    again.dispose()
    const latest = workspaceStorage(root)
    expect(latest.counts.receipts).toBe(check.counts.receipts! + 2)
    expect(() => workspaceStorage(root,'rollback',check.digest)).toThrow('摘要')
    workspaceStorage(root,'rollback',latest.digest)
    expect(workspaceStorage(root)).toEqual({...latest, format:'json'})
    expect(JSON.parse(readFileSync(path,'utf8')).schema).toBe(2)
    const restored = open()
    expect(restored.resultNotices()).toEqual([{...report,read:true}])
    expect(restored.receipt(seen)?.kind).toBe('notice-read')
    expect(restored.delegation(workspace.id,delegation.id).generation).toBe(delegation.generation)
    expect(restored.pendingEngagement().map(row => row.id)).toEqual(['next'])
  })

  it('绑定项目后，接口人改写结果约定不把工单改回只读，只收回旧用途的项目信任', () => {
    const {root,workspace,delegation,open} = fixture()
    const store = open()
    store.setDirectory(request('bind'), workspace.id, {directory:root})
    store.setPermission(request('full'), workspace.id, delegation.id, {permission:'full-access'})
    const task = store.pendingEngagement()[0]!
    store.recordEngagement(task, {kind:'none'}, undefined, undefined, undefined, {promise:'改写后的结果约定'})
    const order = store.delegation(workspace.id, delegation.id)
    expect(order.promise).toBe('改写后的结果约定')
    expect(order.permission).toBe('full-access')
  })

  it('群聊证据和主人待回应项在首次增量写入、重启和回退后均可用', () => {
    const {root,open,upgrade,report} = fixture()
    const db = new DatabaseSync(upgrade(), {readOnly:true})
    cleanup.push(() => db.close())
    const store = open()
    const evidence = {...report,id:'d'.repeat(64)}
    store.publishGroupResults(report.workspaceId,report.sessionId,5,[evidence])
    const task = store.pendingEngagement()[0]!
    store.recordEngagement(task,{kind:'ask',text:'合成问题'},{seq:6,at:report.at})
    const revision = () => db.prepare('SELECT revision FROM board').get()?.revision
    const beforeReplay = revision()
    store.recordEngagement(task,{kind:'ask',text:'合成问题'},{seq:6,at:report.at})
    expect(revision()).toBe(beforeReplay)
    const actions = store.ownerActions()
    expect(actions).toHaveLength(1)
    store.dispose()
    const again = open()
    expect(again.groupEvidence()).toEqual([evidence])
    expect(again.ownerActions()).toEqual(actions)
    again.dispose()
    workspaceStorage(root,'rollback',workspaceStorage(root).digest)
    const restored = open()
    expect(restored.ownerActions()).toEqual(actions)
    expect(restored.groupEvidence()).toEqual([evidence])
    expect(restored.pendingEngagement()[0]?.decision?.kind).toBe('ask')
  })

  it('最后一条 SQL 写失败时，已读、回执和任务状态都保持提交前的值', () => {
    const {upgrade,open,report} = fixture()
    const db = new DatabaseSync(upgrade())
    cleanup.push(() => db.close())
    const store = open()
    db.exec(`CREATE TRIGGER fail BEFORE INSERT ON records WHEN NEW.bucket IN ('receipts','engagementJobs')
      BEGIN SELECT RAISE(ABORT, 'injected'); END;`)
    const seen = request('failure')
    expect(() => store.readResult(report.id,seen)).toThrow('无法保存')
    expect(store.resultNotice(report.id).read).toBe(false)
    expect(store.receipt(seen)).toBeUndefined()
    const next = {...report,id:'d'.repeat(64)}
    expect(() => store.closeEngagement('next',next)).toThrow('无法保存')
    expect(store.pendingEngagement()).toHaveLength(1)
    expect(store.resultNotices()).toEqual([report])
    store.dispose()
    db.exec('DROP TRIGGER fail')
    const again = open()
    expect(again.receipt(seen)).toBeUndefined()
    expect(again.resultNotices()).toEqual([report])
    again.readResult(report.id,seen)
    again.closeEngagement('next',next)
    again.closeEngagement('next',next)
    again.dispose()
    expect(open().resultNotices()).toEqual([{...report,read:true},next])
  })

  it('预检提示旧工单，切换不会顺带清理旧数据', () => {
    const {root,path} = fixture()
    const board = JSON.parse(readFileSync(path,'utf8'))
    board.delegations[0].legacyTicketId = 'T-1234'
    const raw = JSON.stringify(board)
    writeFileSync(path,raw)
    const check = workspaceStorage(root)
    expect(check).toHaveProperty('blocker', expect.stringContaining('旧工单'))
    expect(() => workspaceStorage(root,'apply',check.digest)).toThrow('旧工单')
    expect(readFileSync(path,'utf8')).toBe(raw)
  })

  it('切换后数据库缺失时不新建空库，也不回放过时的备份', () => {
    const {root,open,path,upgrade} = fixture()
    const db = upgrade()
    const marker = readFileSync(path,'utf8')
    renameSync(db,db + '.moved')
    expect(() => open()).toThrow()
    expect(() => workspaceStorage(root)).toThrow()
    expect(readFileSync(path,'utf8')).toBe(marker)
    renameSync(db + '.moved',db)
    expect(open().resultNotices()).toHaveLength(1)
  })

  it('写事务期间进程中断可重开，旧实例不得覆盖新提交', () => {
    const {open,upgrade,report,workspace} = fixture()
    const file = upgrade()
    const crashed = spawnSync(process.execPath, ['--input-type=module','-e',`
      import { DatabaseSync } from 'node:sqlite'
      const db = new DatabaseSync(process.argv[1])
      db.exec("PRAGMA cache_size=1; BEGIN IMMEDIATE; DELETE FROM records; DELETE FROM board")
      process.kill(process.pid, 'SIGKILL')
    `,file])
    expect(crashed.signal).toBe('SIGKILL')
    const store = open(), stale = open()
    expect(store.resultNotices()).toEqual([report])
    store.readResult(report.id, request('winner'))
    expect(() => stale.updateWorkspace(request('late'),workspace.id,{goal:'旧数据'})).toThrow('无法保存')
    expect(open().resultNotice(report.id).read).toBe(true)
  })
})

it.skipIf(!process.getuid)('拒绝从权限过宽的备份继续读写，不自动修改恢复文件', () => {
  const {root, upgrade} = fixture()
  const db = upgrade()
  chmodSync(db, 0o644)
  expect(() => workspaceStorage(root)).toThrow('权限')
  chmodSync(db, 0o600)
  chmodSync(dirname(db), 0o755)
  expect(() => workspaceStorage(root)).toThrow('权限')
  chmodSync(dirname(db), 0o700)
  expect(workspaceStorage(root).format).toBe('sqlite')
})

it('属性描述符不能绕过事务直接改动已提交的记录', () => {
  const {path} = fixture()
  const original = JSON.parse(readFileSync(path, 'utf8'))
  const {next} = draftBoard(original)
  const key = Object.keys(original.resultNotices)[0]!
  const draft = next.resultNotices!
  Object.getOwnPropertyDescriptor(draft, key)!.value.text = '未提交'
  expect(draft[key]!.text).toBe('未提交')
  expect(Reflect.defineProperty(draft, key, {value:null})).toBe(false)
  expect(Reflect.preventExtensions(draft)).toBe(false)
  expect(original.resultNotices[key].text).toBe('原稿')
})
