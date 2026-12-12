/**
 * ⑤ 用新库实现的工作做法入口：与旧选择器在夹具上选出同样的做法；Codex 成员拿得到原来的做法、拿不到私事；
 * 用途限定、到期、只给一句的分享、旧 experienceRefs 翻译；memory 档不再调用旧选择器。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { experienceImpact, type ExperienceQuery, type WorkspaceExperiencePort } from '../src/core/workspace-experience.ts'
import { createPersonalMemory } from '../src/dsh/personal-memory.ts'
import { legacySync, memoryMigrate } from '../src/dsh/memory-legacy-migration.ts'
import { practiceExperience, shadowStats, switchingExperience } from '../src/dsh/memory-practice-experience.ts'
import { WorkspaceStaffStore } from '../src/dsh/workspace-staff-store.ts'
import { DEV, HEALTH, installLegacyBrain } from './memory-migration-fixture.ts'

let clock = new Date('2026-12-03T08:00:00Z')
const now = () => clock
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, {recursive: true, force: true}); clock = new Date('2026-12-03T08:00:00Z') })

function migrated() {
  const root = mkdtempSync(join(tmpdir(), 'chief-practice-'))
  dirs.push(root)
  const {scope, paths} = installLegacyBrain(root)
  const legacy = new WorkspaceStaffStore(root, scope, () => [], () => ({}), now)
  // 宿主跑过一次旧存储（到期、依赖失效的系统停用写回旧文件），再迁移。
  legacy.view(HEALTH)
  const {manifest} = memoryMigrate(root, {action: 'check'}, {now}) as {manifest: string}
  memoryMigrate(root, {action: 'apply', manifest}, {now})
  const memory = createPersonalMemory({root, model: () => undefined, paused: true, now})
  dirs.push(root)
  const executors: Record<string, 'codex' | 'dsh'> = {engineer: 'codex', daoyi: 'dsh', retriever: 'dsh', planner: 'dsh'}
  const port = practiceExperience({memory, scope, sync: legacySync(memory, paths.staff, now), executor: (_workspace, staffId) => executors[staffId],
    recordSelection:legacy.recordMappedSelection.bind(legacy),
    admit: query => legacy.admitExperienceQuery(query), recordChecks:legacy.recordMappedChecks.bind(legacy), memberActive: (staffId, workspaceId) => legacy.experienceMemberActive(staffId, workspaceId)})
  return {root, scope, paths, legacy, memory, port}
}
const keys = (entries: {id: string; version: number}[]) => entries.map(entry => `${entry.id}:${entry.version}`).sort()

const QUERIES: ExperienceQuery[] = [
  {workspaceId: HEALTH, staffId: 'daoyi', task: '回答字帖练习问题，列出依据'},
  {workspaceId: HEALTH, staffId: 'daoyi', task: '发布前先跑回归清单', purposeTask: '发布前检查'},
  {workspaceId: HEALTH, staffId: 'engineer', task: '提交代码前跑单元测试'},
  {workspaceId: HEALTH, task: '字帖练习记录写明日期，回复先给结论'},
  {workspaceId: DEV, staffId: 'planner', task: '发布前跑回归清单再合并', taskTypes: ['发布']},
  {workspaceId: HEALTH, staffId: 'retriever', task: '合并前先跑回归'},
]

describe('新库的做法入口', () => {
  it('经验核对：新库只对同区的主人原话附加检查，停用后旧选择也失效', () => {
    const {legacy, port, memory} = migrated()
    try {
      const text = '以后这个工作区的技术文章都附上可复现实验'
      const chosen = legacy.apply(DEV,{requestId:'require',action:'learn',audience:'shared',text})
        .sharedExperiences!.find(item => item.text === text)!
      const query = {workspaceId:DEV,task:'写一篇技术文章'}
      const first = port.selectExperience(query)
      expect(first.entries.find(row => row.text === text)?.checkTask).toBe('技术文章')
      expect(port.selectExperience({...query,workspaceId:HEALTH}).entries.some(row => row.text === text)).toBe(false)
      const target = {turnId:'check',executorId:'writer',sessionId:'session',orderId:'order'}
      port.recordExperienceDelivery(first,target)
      port.recordExperienceDelivery(first,target)
      expect(legacy.experienceDeliveries({workspaceId:DEV,turnId:'check'})).toEqual([expect.objectContaining({
        entries:[{id:chosen.id,version:chosen.version,check:true}],
      })])
      const revised = legacy.apply(DEV,{requestId:'revision',action:'revise',audience:'shared',memoryId:chosen.id,
        version:chosen.version,text:'以后这个工作区的技术文章都必须注明出处'}).sharedExperiences!.find(item=>item.id===chosen.id)!
      const tasks = () => experienceImpact(DEV,revised,legacy.experienceDeliveries({workspaceId:DEV}),[],()=>undefined).tasks
      expect(tasks()).toBe(0)
      expect(()=>port.assertExperienceCurrent(first)).toThrow('授权已经变化')
      const second = port.selectExperience(query)
      expect(second.entries.some(item=>item.text===revised.text)).toBe(true)
      port.recordExperienceDelivery(second,{...target,turnId:'revised',orderId:'new'})
      expect(tasks()).toBe(1)
      legacy.apply(DEV,{requestId:'revoke',action:'retire',audience:'shared',memoryId:chosen.id,version:revised.version})
      expect(() => port.assertExperienceCurrent(second)).toThrow('授权已经变化')
      expect(() => port.assertExperienceCurrent(first)).toThrow('授权已经变化')
      expect(port.selectExperience(query).entries.some(row => row.text === text)).toBe(false)
    } finally { memory.close() }
  })

  it('观察纠正：迁移、旧新标识、多成员回执和影子比对不重复，遗忘后重启清除原文与索引',()=>{
    const {legacy, port, memory, root, scope, paths} = migrated()
    const text='以后本项目的报价单都附上报价日期'
    try {
      const op = (requestId:string,extra:Record<string,unknown>)=>legacy.apply(DEV,{requestId,audience:'shared',...extra})
      const memoryId = op('new-rule',{action:'learn',text,situation:text,boundary:text}).sharedExperiences!.find(m=>m.text===text)!.id
      op('consent',{action:'observe',memoryId,version:1})
      op('share',{action:'share',memoryId,sourceVersion:1,targetWorkspaceId:HEALTH,targetAudience:'shared',text})
      const query = {workspaceId:DEV,task:'写一份报价单'}
      const selection = port.selectExperience(query)
      const target = {sessionId:'s',turnId:'d',orderId:'o',executorId:'dsh'}
      legacy.registerObservation(DEV,'o','s','main',query.task)
      const trial = switchingExperience({mode:()=> 'both',legacy,memory:port})
      trial.selectExperience(query)
      expect(legacy.observationWindows(DEV).get(memoryId)!.tasks[0]?.selected).toBeUndefined()
      port.recordExperienceSelection!(selection,'s','o','main')
      port.recordExperienceDelivery(selection,{...target,traceId:'main'})
      legacy.recordExperienceDelivery(legacy.selectExperience(query),{...target,turnId:'retry',traceId:'main'})
      expect(legacy.observationWindows(DEV).get(memoryId)!.tasks).toEqual([expect.objectContaining({selected:true,delivered:true})])
      const ref = selection.entries.find(item=>item.text===text)!
      expect(ref.id).not.toBe(memoryId)
      expect(port.citesExperience!([ref],{id:memoryId,version:1})).toBe(true)
      op('erase',{action:'forget',memoryId,version:1})
      legacySync(memory,paths.staff,now)()
      port.recordExperienceDelivery(selection,{...target,traceId:'main',turnId:'late'})
      expect(legacy.experienceDeliveries({workspaceId:DEV}).some(row=>row.entries.some(item=>item.id===memoryId))).toBe(false)
      expect(legacy.observationWindows(DEV).has(memoryId)).toBe(false)
      expect(readFileSync(paths.staff,'utf8')).not.toContain(text)
      expect(port.selectExperience(query).entries.some(item=>item.text===text)).toBe(false)
      expect(memory.store!.deliveries({turnId:'practice:late',factId:ref.id})).toEqual([])
    } finally {memory.close()}
    const reopened = new WorkspaceStaffStore(root,scope,()=>[],()=>({}),now)
    expect(JSON.stringify(reopened.view(DEV))).not.toContain(text)
    const db = new DatabaseSync(join(root,'ops','superhub-memory','memory.db'),{readOnly:true})
    try {
      for (const table of ['facts','fact_fts','grants','sources']) expect(JSON.stringify(db.prepare('SELECT * FROM '+table).all())).not.toContain(text)
    } finally {db.close()}
  })

  it('在夹具上与旧选择器选出同样的条目（按旧身份比较），授权里同时给出旧 ID', () => {
    const {legacy, port, memory} = migrated()
    try {
      for (const query of QUERIES) {
        const old = legacy.selectExperience(query)
        const fresh = port.selectExperience(query)
        expect(port.canonical(fresh.entries).sort(), JSON.stringify(query)).toEqual(keys(old.entries))
        for (const ref of old.authorized) expect(fresh.authorized, JSON.stringify(ref)).toContainEqual(ref)
        expect(fresh.entries.map(entry => entry.text).sort()).toEqual(old.entries.map(entry => entry.text).sort())
      }
      expect(port.staffOwnExperience!(HEALTH, 'daoyi')).toEqual(expect.arrayContaining(legacy.staffOwnExperience(HEALTH, 'daoyi')))
    } finally { memory.close() }
  })

  it('Codex 成员拿到原来给它的做法、拿不到私事；送达记为 codex 执行器', async () => {
    const {port, memory, root} = migrated()
    try {
      memory.store!.seedFact({kind: 'self', topic: '青岚谱字帖', text: 'MEMTEST-青岚谱-主人有一本字帖', workspaceId: HEALTH, observedAt: clock.toISOString()})
      const selection = port.selectExperience({workspaceId: HEALTH, staffId: 'engineer', task: '提交代码前跑单元测试'})
      expect(selection.entries.map(entry => entry.text)).toContain('工程师提交代码前先跑单元测试')
      expect(JSON.stringify(selection)).not.toContain('MEMTEST')
      const prepared = await memory.prepareTurn({reader: {principal: {kind: 'staff', staffId: 'engineer'}, executor: 'codex', workspaceId: HEALTH},
        turnId: 't-codex', sessionId: 's', ownerText: '上次那本字帖叫什么？'})
      expect(prepared.text).toBe('')
      port.assertExperienceCurrent(selection)
      port.recordExperienceDelivery(selection, {turnId: 't1', executorId: 'engineer', sessionId: 'g-health', nativeSessionId: 'thread-1'})
      memory.close()
      const db = new DatabaseSync(join(root, 'ops', 'superhub-memory', 'memory.db'), {readOnly: true})
      try {
        const rows = db.prepare(`SELECT executor_id, principal, turn_id FROM deliveries`).all() as {executor_id: string; principal: string; turn_id: string}[]
        expect(rows.length).toBe(selection.entries.length)
        expect(rows.every(row => row.executor_id === 'codex:engineer' && row.principal === 'staff:engineer' && row.turn_id === 'practice:t1')).toBe(true)
      } finally { db.close() }
    } finally { memory.close() }
  })

  it('只给一句的分享严格返回原摘录并受用途限定；撤销或到期后零送达；过期做法不再入选', () => {
    const {port, memory, paths, legacy} = migrated()
    try {
      const release = port.selectExperience({workspaceId: HEALTH, staffId: 'daoyi', task: '发布前先跑回归清单', purposeTask: '发布前检查'})
      const shared = release.entries.find(entry => entry.shareId && entry.id.startsWith('grant_'))
      expect(shared).toMatchObject({text: '发布前先跑回归清单', purpose: '发布'})
      expect(release.entries.map(entry => entry.text)).not.toContain('研发发布前先跑回归清单再合并')
      expect(port.selectExperience({workspaceId: HEALTH, staffId: 'daoyi', task: '回归清单', purposeTask: '字帖'}).entries.some(entry => entry.id.startsWith('grant_'))).toBe(false)
      // 旧存储撤销分享（主人在幕僚页撤回）：下一轮起不再给。
      const db = JSON.parse(readFileSync(paths.staff, 'utf8'))
      db.shares = db.shares.filter((row: {targetStaffId?: string}) => row.targetStaffId !== 'daoyi')
      writeFileSync(paths.staff, JSON.stringify(db))
      expect(legacy.view(DEV).shares.some(row => row.targetStaffId === 'daoyi')).toBe(false)
      expect(() => port.assertExperienceCurrent(release)).toThrow('授权已经变化')
      expect(port.selectExperience({workspaceId: HEALTH, staffId: 'daoyi', task: '发布前先跑回归清单', purposeTask: '发布前检查'}).entries
        .some(entry => entry.id.startsWith('grant_'))).toBe(false)
      clock = new Date('2027-01-02T00:00:00Z')
      expect(port.selectExperience({workspaceId: HEALTH, task: '年底前字帖练习按周汇总'}).entries.map(entry => entry.text)).not.toContain('年底前字帖练习按周汇总')
    } finally { memory.close() }
  })

  it('成员移出工作区后与旧选择器一样拿不到做法：查询被拒、没有本人专属、别人转交的它的专属做法也不再给', () => {
    const {port, memory, paths, legacy} = migrated()
    try {
      const own = port.selectExperience({workspaceId: HEALTH, staffId: 'daoyi', task: '回答字帖练习问题，列出依据'})
      const manual = own.entries.find(entry => entry.text === '道医回答字帖问题前先列出依据')!
      expect(manual).toBeDefined()
      const delegatedQuery: ExperienceQuery = {workspaceId: HEALTH, staffId: 'retriever', task: '回答字帖练习问题，列出依据',
        delegated: [{id: 'exp-manual', version: 2}]}
      expect(port.selectExperience(delegatedQuery).entries.map(entry => entry.text)).toContain('道医回答字帖问题前先列出依据')
      expect(port.staffOwnExperience!(HEALTH, 'daoyi').length).toBeGreaterThan(0)
      const db = JSON.parse(readFileSync(paths.staff, 'utf8'))
      db.members.find((row: {id: string}) => row.id === 'daoyi').memberships = []
      writeFileSync(paths.staff, JSON.stringify(db))
      expect(() => legacy.selectExperience({workspaceId: HEALTH, staffId: 'daoyi', task: '字帖'})).toThrow('没有这位幕僚')
      expect(() => port.selectExperience({workspaceId: HEALTH, staffId: 'daoyi', task: '字帖'})).toThrow('没有这位幕僚')
      expect(() => port.assertExperienceCurrent(own)).toThrow('没有这位幕僚')
      expect(port.staffOwnExperience!(HEALTH, 'daoyi')).toEqual(legacy.staffOwnExperience(HEALTH, 'daoyi'))
      expect(port.staffOwnExperience!(HEALTH, 'daoyi')).toEqual([])
      expect(port.selectExperience(delegatedQuery).entries.map(entry => entry.text)).not.toContain('道医回答字帖问题前先列出依据')
      expect(legacy.selectExperience(delegatedQuery).entries.map(entry => entry.text)).not.toContain('道医回答字帖问题前先列出依据')
    } finally { memory.close() }
  })

  it('切换档位：memory 档不调用旧选择器；both 档旧选择器供给、新库只比对；旧选择结果在 memory 档按授权已变处理', () => {
    const {port, memory, legacy} = migrated()
    try {
      const spy = vi.spyOn(legacy, 'selectExperience')
      const legacyPort: WorkspaceExperiencePort = {
        selectExperience: query => legacy.selectExperience(query),
        assertExperienceCurrent: selection => legacy.assertExperienceCurrent(selection),
        recordExperienceDelivery: (selection, target, entries) => legacy.recordExperienceDelivery(selection, target, entries),
        staffOwnExperience: (workspaceId, staffId) => legacy.staffOwnExperience(workspaceId, staffId),
      }
      const switching = switchingExperience({mode: () => memory.mode(), legacy: legacyPort, memory: port, stats: shadowStats(memory)})
      expect(memory.mode()).toBe('both')
      const old = switching.selectExperience(QUERIES[0]!)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(old.authority).not.toMatch(/^memory-practice:/)
      expect(shadowStats(memory).read()).toMatchObject({compared: 1, mismatched: 0})
      memory.store!.setMode('memory')
      spy.mockClear()
      const assertSpy = vi.spyOn(legacy, 'assertExperienceCurrent')
      for (const query of QUERIES) {
        const selection = switching.selectExperience(query)
        switching.assertExperienceCurrent(selection)
        switching.recordExperienceDelivery(selection, {turnId: 't', executorId: query.staffId ?? 'liaison', sessionId: 's'})
      }
      switching.staffOwnExperience!(HEALTH, 'daoyi')
      expect(() => switching.assertExperienceCurrent(old)).toThrow('已经切换')
      expect(spy).not.toHaveBeenCalled()
      expect(assertSpy).not.toHaveBeenCalled()
    } finally { memory.close() }
  })
})
