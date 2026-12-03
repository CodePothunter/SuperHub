/**
 * ⑤ 迁移：逐类映射、幂等、中断续跑、回填归属、三档切换、指纹优先、资料库只清候选。全部用合成脑（虚构字帖与成员）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPersonalMemory, type MemoryModel } from '../src/dsh/personal-memory.ts'
import { BACKUP_FOLDER, backfillRequest, diskHistory, legacySync, memoryMigrate, migrationStage, ownerHistoryStreams, parseStaffState,
  planLegacyImport, runLegacyBackfill } from '../src/dsh/memory-legacy-migration.ts'
import { WorkspaceStaffStore } from '../src/dsh/workspace-staff-store.ts'
import { DEV, HEALTH, installLegacyBrain } from './memory-migration-fixture.ts'
import { holdingFacts, said } from './personal-memory-fixtures.ts'

const NOW = new Date('2026-12-03T08:00:00Z')
const now = () => NOW
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, {recursive: true, force: true}) })
function brain(options: Parameters<typeof installLegacyBrain>[1] = {}) {
  const root = mkdtempSync(join(tmpdir(), 'chief-memmig-'))
  dirs.push(root)
  const chiefHome = join(root, '..', root.split('/').at(-1) + '-chief')
  dirs.push(chiefHome)
  const installed = installLegacyBrain(root, {chiefHome, ...options})
  return {root, chiefHome, ...installed}
}
type Brain = ReturnType<typeof brain>
const check = (b: Brain) => memoryMigrate(b.root, {action: 'check'}, {chiefHome: b.chiefHome, now}) as Record<string, any>
const apply = (b: Brain, manifest: string, checkpoint?: (step: string) => void) =>
  memoryMigrate(b.root, {action: 'apply', manifest}, {chiefHome: b.chiefHome, now, ...checkpoint ? {checkpoint} : {}}) as Record<string, any>
const verify = (b: Brain) => memoryMigrate(b.root, {action: 'verify'}, {chiefHome: b.chiefHome, now}) as Record<string, any>

/** 守规矩的抽取模型：字帖持有与状态、偏好、近况各按原话拆。 */
function extractModel(): MemoryModel {
  return {
    async extract(input) {
      const facts: unknown[] = []
      const book = /我有一本(\S+?)字帖/.exec(input.text)?.[1]
      if (book) facts.push(...holdingFacts(input.text, book))
      if (input.text.includes('我最近每天练青岚谱半小时')) facts.push(said(input.text, '我最近每天练青岚谱半小时', {kind: 'state', subject: '青岚谱字帖',
        aspect: '练习状态', topic: '青岚谱字帖', text: '主人最近每天练青岚谱半小时'}))
      if (input.text.includes('我喜欢用狼毫笔')) facts.push(said(input.text, '我喜欢用狼毫笔', {kind: 'preference', subject: '毛笔', aspect: '喜好', topic: '毛笔',
        text: '主人喜欢用狼毫笔'}))
      if (input.text.includes('我其实在练隶书')) facts.push(said(input.text, '我其实在练隶书', {kind: 'state', subject: '书体', aspect: '练习书体', topic: '书体',
        text: '主人在练隶书'}))
      return {noRecord: false, facts}
    },
    async intent() { return {need: 'work', optOut: false, topics: [], terms: [], refers: []} },
    async pick() { return {picks: [], ambiguous: []} },
  }
}
const open = (root: string, model?: MemoryModel) => createPersonalMemory({root, model: () => model, paused: true, now})
const texts = (rows: {text: string}[]) => rows.map(row => row.text).sort()

describe('预检与逐类映射', () => {
  it('预检只给计数和清单标识，不写任何东西；各类旧状态按设计归类', () => {
    const b = brain()
    const staffBefore = readFileSync(b.paths.staff)
    const report = check(b)
    expect(report.manifest).toMatch(/^[a-f0-9]{64}$/)
    expect(report.stage).toBe('none')
    expect(report.experience).toMatchObject({experiences: 13, activeOwnerConfirmed: 6, activeModelAdopted: 1, activeExpired: 1, activeDependencyBroken: 1,
      proposed: 1, retiredByOwner: 1, retiredBySystem: 1, wiped: 1, historyVersions: 1, rejections: 2, sharesLive: 1, sharesToWorkspace: 1,
      sharesSkipped: 1, codingMemberPractices: 1})
    expect(report.learning).toEqual({ownerPending: 1, otherPending: 2})
    expect(report.library).toEqual({saved: 1, candidates: 1, ignored: 1, reviewed: 1})
    // 健康群活动分支 2 句（旧分支那句不算）、研发群 1 句；私聊 2 句（归档区那句不算）。已删除会话与归档区不算。
    expect(report.history).toMatchObject({streams: 3, groupStreams: 2, messages: 5, liaisonMessages: 2, liaisonReceipts: 'read'})
    expect(JSON.stringify(report)).not.toContain('字帖')
    expect(readFileSync(b.paths.staff).equals(staffBefore)).toBe(true)
    expect(existsSync(join(b.root, 'ops', 'superhub-memory'))).toBe(false)
  })

  it('schema 1 的旧文件先按现有升级规则转换再映射', () => {
    const plan = planLegacyImport(parseStaffState(readFileSync(join(__dirname, 'fixtures/memory-migration/legacy-staff-v1.json'), 'utf8')),
      {now: NOW, importedAt: NOW.toISOString()})
    const practice = plan.steps.find(step => step.kind === 'practice')
    expect(practice).toMatchObject({item: {legacyId: 'v1-exp', audience: {kind: 'staff', staffId: 'daoyi', workspaceId: HEALTH}, status: 'active'}})
    expect(plan.steps.find(step => step.kind === 'grant')).toMatchObject({item: {legacyShareId: 'v1-share', sourceVersion: '1',
      principal: {kind: 'staff', staffId: 'planner'}, workspaceId: DEV}})
  })
})

describe('apply：导入、备份、回填请求与并行比对档', () => {
  it('导入后各读者只拿到原受众的做法；候选不成为事实；驳回只在原受众生效；旧文件一字不改', () => {
    const b = brain()
    const before = {staff: readFileSync(b.paths.staff), learning: readFileSync(b.paths.learning), library: readFileSync(b.paths.library)}
    const {manifest} = check(b)
    expect(() => memoryMigrate(b.root, {action: 'apply', manifest: 'f'.repeat(64)}, {now})).toThrow('重新 --check')
    const report = apply(b, manifest)
    expect(report).toMatchObject({stage: 'applied', mode: 'both', backfill: 'requested'})
    expect(JSON.stringify(report)).not.toContain('字帖')
    for (const key of ['staff', 'learning', 'library'] as const) expect(readFileSync(b.paths[key]).equals(before[key])).toBe(true)
    expect(existsSync(join(b.root, 'ops', 'superhub-memory', BACKUP_FOLDER, manifest, 'staff.json'))).toBe(true)

    const memory = open(b.root)
    try {
      const engineer = texts(memory.practices({workspaceId: HEALTH, staffId: 'engineer', executor: 'codex'}))
      expect(engineer).toEqual(texts([{text: '工程师提交代码前先跑单元测试'}, {text: '青岚谱字帖的练习记录要写明日期'}, {text: '年底前字帖练习按周汇总'},
        {text: '所有回复先给结论再给理由'}, {text: '合并前先跑回归'}]))
      expect(engineer.join()).not.toContain('候选')
      const daoyi = memory.practices({workspaceId: HEALTH, staffId: 'daoyi', executor: 'dsh', task: '发布前检查', purposeTask: '发布前检查'})
      expect(daoyi.find(row => row.grantId)).toMatchObject({text: '发布前先跑回归清单'})
      expect(daoyi.find(row => row.text === '道医回答字帖问题前先列出依据')).toMatchObject({situation: '回答字帖练习问题时', boundary: '不替主人下结论',
        sourceLabel: 'manual', legacyId: 'exp-manual'})
      expect(memory.practices({workspaceId: HEALTH, staffId: 'daoyi', executor: 'dsh', task: '字帖', purposeTask: '字帖'}).some(row => row.grantId)).toBe(false)
      expect(memory.practices({workspaceId: HEALTH, staffId: 'retriever', executor: 'dsh', task: '回归'}).some(row => row.grantId)).toBe(false)
      expect(texts(memory.practices({workspaceId: DEV, staffId: 'planner', executor: 'dsh'}))).toEqual(texts([{text: '研发发布前先跑回归清单再合并'},
        {text: '健康区每周日整理字帖练习'}, {text: '所有回复先给结论再给理由'}]))
      expect(memory.legacyLinks('exp-manual').map(link => link.legacyVersion).sort()).toEqual(['1', '2'])
      expect(memory.legacyLinks('exp-proposed')).toEqual([])
      expect(memory.legacyLinks('exp-dependent')).toEqual([expect.objectContaining({legacyVersion: '1'})])
      expect(memory.store!.latestFact(memory.legacyLinks('exp-dependent')[0]!.factId!)?.status).toBe('stopped')
      // 驳回指纹：原受众（健康区共同）不能再迁入同样的话；研发区同文做法照常。
      expect(memory.importPractice({legacyId: 'probe', legacyVersion: '1', text: '健康区每周日整理字帖练习', audience: {kind: 'shared', workspaceId: HEALTH},
        status: 'active', sourceLabel: 'owner', observedAt: NOW.toISOString()})).toMatchObject({ok: false, status: 409})
      expect(memory.mode()).toBe('both')
      expect(backfillRequest(memory)).toMatchObject({state: 'requested', cutoffAt: NOW.toISOString()})
    } finally { memory.close() }
  })

  it('重复执行结果不变；在各阶段中断后重跑，与不中断的结果一致', () => {
    const clean = brain()
    const cleanManifest = check(clean).manifest
    apply(clean, cleanManifest)
    const second = apply(clean, cleanManifest)
    expect(second.synced).toMatchObject({imported: 0, tombstones: 0, grants: 0})
    const expected = verify(clean)
    expect(expected).toMatchObject({aligned: true, missing: 0, statusMismatch: 0, extra: 0})
    const snapshot = (b: Brain) => {
      const memory = open(b.root)
      try {
        const facts = memory.store!.allFacts().map(fact => [fact.kind, fact.status, fact.revision, fact.text]).sort()
        return {facts, counts: memory.store!.counts().facts, mode: memory.mode(), stage: migrationStage(memory)?.stage}
      } finally { memory.close() }
    }
    const reference = snapshot(clean)
    for (const step of ['stage', 'backup', 'imported', 'backfill']) {
      const b = brain()
      const manifest = check(b).manifest
      expect(() => apply(b, manifest, at => { if (at === step) throw new Error('模拟中断：' + step) })).toThrow('模拟中断')
      apply(b, manifest)
      expect(snapshot(b)).toEqual(reference)
      expect(verify(b)).toMatchObject({aligned: true})
    }
  })
})

describe('历史回填', () => {
  it('只取活动分支上主人的原话；群归该区，私聊按当时上下文归区，无区只给接口人；归档、删除、旧分支不回填', async () => {
    const b = brain()
    apply(b, check(b).manifest)
    const memory = open(b.root, extractModel())
    try {
      const receipts = JSON.parse(readFileSync(join(__dirname, 'fixtures/memory-migration/liaison-receipts.json'), 'utf8')) as {requestId: string; text: string; receivedAt: string; context?: never}[]
      const access = () => diskHistory(b.root, b.scope, () => receipts.map(row => ({requestId: row.requestId, text: row.text, at: row.receivedAt, ...row.context ? {context: row.context} : {}})))
      const streams = ownerHistoryStreams(access())
      expect(streams.flatMap(stream => stream.sources.map(source => `${source.sourceId}@${source.workspaceId ?? '-'}`)).sort()).toEqual([
        'group:g-dev:1@ws-dev', 'group:g-health:1@ws-health', 'group:g-health:4@ws-health', 'liaison:req-health@ws-health', 'liaison:req-none@-'])
      const run = runLegacyBackfill(memory, access)
      await run.done
      expect(backfillRequest(memory)).toMatchObject({state: 'done', streams: 3, registered: 5})
      memory.resume()
      await memory.drain()
      const reader = (staffId: string, workspaceId: string) => ({principal: {kind: 'staff' as const, staffId}, executor: 'dsh' as const, workspaceId})
      const seen = (r: ReturnType<typeof reader> | {principal: {kind: 'liaison'}; executor: 'dsh'}) => memory.store!.visibleFacts(r as never, 50).map(fact => fact.text).sort()
      // 私聊里较晚的“每天练半小时”替代了群里较早的“搁置”（同一对象同一方面）。
      expect(seen(reader('daoyi', HEALTH))).toEqual(['主人在练隶书', '主人有一本青岚谱字帖', '主人最近每天练青岚谱半小时'].sort())
      expect(seen(reader('planner', DEV))).toEqual([])
      expect(seen({principal: {kind: 'liaison'}, executor: 'dsh'})).toContain('主人喜欢用狼毫笔')
      expect(seen(reader('daoyi', HEALTH))).not.toContain('主人喜欢用狼毫笔')
      expect(memory.store!.allFacts().map(fact => fact.text).join()).not.toMatch(/竹影谱|墨池谱|松烟谱/)
      // 一批登记失败（库不可用）：停下，不标完成，下次接着跑。
      {
        const failing = {...memory, progress: memory.progress.bind(memory), setProgress: memory.setProgress.bind(memory),
          backfill: async () => ({ok: false as const, status: 409, reason: '个人记忆库不可用'})} as unknown as typeof memory
        memory.setProgress({cursorKey: 'migration:backfill', position: JSON.stringify({manifest: 'x', state: 'requested'}), cutoffAt: NOW.toISOString()})
        const cursors = streams.map(stream => [stream.cursorKey, memory.progress(stream.cursorKey)!.position] as const)
        for (const [cursorKey] of cursors) memory.setProgress({cursorKey, position: '', cutoffAt: NOW.toISOString()})
        await runLegacyBackfill(failing, access).done
        for (const [cursorKey, position] of cursors) memory.setProgress({cursorKey, position, cutoffAt: NOW.toISOString()})
        expect(backfillRequest(memory)).toMatchObject({state: 'requested'})
      }
      // 重跑：进度已到末尾，不重复登记。
      memory.setProgress({cursorKey: 'migration:backfill', position: JSON.stringify({manifest: 'x', state: 'requested'}), cutoffAt: NOW.toISOString()})
      await runLegacyBackfill(memory, access).done
      expect(memory.store!.counts().sources).toBe(5)
    } finally { memory.close() }
  })

  it('忘记过的原话不回填；较晚回填的旧状态不覆盖主人刚说的新状态', async () => {
    const b = brain()
    apply(b, check(b).manifest)
    const memory = open(b.root, extractModel())
    try {
      memory.resume()
      // 实时：主人在健康群刚说恢复练习（晚于历史原话），先登记并抽取。
      memory.recordOwnerSource({sourceId: 'group:g-health:9', channel: 'group', revision: 'edit-1', workspaceId: HEALTH, sessionId: 'g-health',
        messageId: 'g-9', text: '我有一本青岚谱字帖，恢复练习了。', at: '2026-12-02T08:00:00.000Z'})
      // 主人忘掉过“在练隶书”那句的整句原文。
      const written = await memory.write({requestId: 'w-1', authority: {kind: 'owner-page', proof: memory.pageProof('write', 'w-1')}, text: '改稿：我其实在练隶书。', workspaceId: HEALTH})
      expect(written.ok).toBe(true)
      if (written.ok) memory.forget({requestId: 'f-1', authority: {kind: 'owner-page', proof: memory.pageProof('forget', 'f-1')}, factId: written.value.factId, expectedRevision: 1})
      await memory.drain()
      await runLegacyBackfill(memory, () => diskHistory(b.root, b.scope)).done
      await memory.drain()
      const states = memory.store!.allFacts().filter(fact => fact.kind === 'state' && fact.status === 'active').map(fact => fact.text)
      expect(states).toContain('主人已经恢复练习青岚谱字帖')
      expect(states).not.toContain('主人最近搁置了青岚谱字帖的练习')
      expect(memory.store!.allFacts().some(fact => fact.text === '主人在练隶书' && !fact.forgotten)).toBe(false)
    } finally { memory.close() }
  })

  it('回填过程中主人改掉一条历史原话：旧版本的事实停用（或不再产出），按新原话重算', async () => {
    const EDITED = '我有一本青岚谱字帖，恢复练习了。'
    for (const timing of ['抽取前改稿', '抽取后改稿'] as const) {
      const b = brain()
      apply(b, check(b).manifest)
      // 宿主的回读：改稿后账本里这条的现行原话是新文字。
      const current = new Map<string, string>()
      const memory = createPersonalMemory({root: b.root, model: () => extractModel(), paused: true, now,
        readOriginal: source => { const text = current.get(source.sourceId); return text === undefined ? undefined : {current: true, text} }})
      try {
        await runLegacyBackfill(memory, () => diskHistory(b.root, b.scope)).done
        const edit = () => {
          // 宿主改稿入口：旧版本退出，新原话作为同一条的新版本登记。
          current.set('group:g-health:1', EDITED)
          memory.supersedeOwnerSource('group:g-health:1')
          memory.recordOwnerSource({sourceId: 'group:g-health:1', channel: 'group', revision: 'edited', workspaceId: HEALTH, sessionId: 'g-health',
            messageId: 'g-1', text: EDITED, at: '2026-11-02T08:00:00.000Z'})
        }
        if (timing === '抽取前改稿') edit()
        memory.resume()
        await memory.drain()
        if (timing === '抽取后改稿') {
          expect(memory.store!.allFacts().filter(fact => fact.status === 'active').map(fact => fact.text), timing).toContain('主人最近搁置了青岚谱字帖的练习')
          edit()
          await memory.drain()
        }
        const active = memory.store!.allFacts().filter(fact => fact.status === 'active' && !fact.forgotten).map(fact => fact.text)
        expect(active, timing).toContain('主人已经恢复练习青岚谱字帖')
        expect(active, timing).not.toContain('主人最近搁置了青岚谱字帖的练习')
        expect(active.filter(text => text === '主人有一本青岚谱字帖'), timing).toHaveLength(1)
      } finally { memory.close() }
    }
  })
})

describe('观察期同步、切换、收尾与回退', () => {
  function staffStore(b: Brain) {
    return new WorkspaceStaffStore(b.root, b.scope, () => [], () => ({}), now)
  }

  it('观察期旧存储新学、撤销分享会同步；收尾前要求回填完成；收尾只清资料库候选并删备份', async () => {
    const b = brain()
    const manifest = check(b).manifest
    apply(b, manifest)
    const legacy = staffStore(b)
    legacy.apply(HEALTH, {requestId: 'learn-1', action: 'learn', audience: 'shared', text: '练字帖记录同时写下用笔'})
    {
      const memory = open(b.root, extractModel())
      try {
        const sync = legacySync(memory, b.paths.staff, now)
        expect(sync()).toMatchObject({imported: expect.any(Number)})
        expect(texts(memory.practices({workspaceId: HEALTH, staffId: 'retriever', executor: 'dsh'}))).toContain('练字帖记录同时写下用笔')
        expect(sync()).toBeUndefined()
        // 主人在幕僚页重新记下以前驳回过的话：旧存储解除驳回，新库的导入指纹也解除，这条做法迁得进来。
        legacy.apply(HEALTH, {requestId: 'learn-2', action: 'learn', audience: 'shared', text: '健康区每周日整理字帖练习'})
        expect(sync()).toMatchObject({rejectionsLifted: 1, refused: 0})
        expect(texts(memory.practices({workspaceId: HEALTH, staffId: 'retriever', executor: 'dsh'}))).toContain('健康区每周日整理字帖练习')
      } finally { memory.close() }
    }
    expect(verify(b)).toMatchObject({aligned: true, missing: 0, tombstonesMissing: 0})
    // 撤销只给一句的分享：道医以后零送达。
    const db = JSON.parse(readFileSync(b.paths.staff, 'utf8'))
    db.shares = db.shares.filter((share: {id: string}) => share.id !== 'share-live')
    writeFileSync(b.paths.staff, JSON.stringify(db))
    expect(() => memoryMigrate(b.root, {action: 'finish', manifest}, {now})).toThrow('历史回填还没完成')
    {
      const memory = open(b.root, extractModel())
      try {
        await runLegacyBackfill(memory, () => diskHistory(b.root, b.scope)).done
        memory.resume()
        await memory.drain()
      } finally { memory.close() }
    }
    const libraryBefore = JSON.parse(readFileSync(b.paths.library, 'utf8'))
    expect(() => memoryMigrate(b.root, {action: 'finish', manifest}, {now, checkpoint: step => { if (step === 'library') throw new Error('模拟中断') }}))
      .toThrow('模拟中断')
    // 宿主跑过之后旧文件变了：--check 给出的新标识不能用来收尾；不带标识就用 --apply 时记下的那个。
    const changed = check(b)
    expect(changed).toMatchObject({stage: 'finishing', appliedManifest: manifest})
    expect(changed.manifest).not.toBe(manifest)
    expect(() => memoryMigrate(b.root, {action: 'finish', manifest: changed.manifest}, {now})).toThrow('不一致')
    const finished = memoryMigrate(b.root, {action: 'finish'}, {now}) as Record<string, unknown>
    expect(finished).toMatchObject({manifest, stage: 'finished', mode: 'memory', backupRemoved: true})
    const library = JSON.parse(readFileSync(b.paths.library, 'utf8'))
    expect(library.rows['material:saved-1']).toEqual(libraryBefore.rows['material:saved-1'])
    expect(library.rows['material:candidate-1']).toBeUndefined()
    expect(library.seen['material:candidate-1']).toBe('ignored')
    expect(existsSync(join(b.root, 'ops', 'superhub-memory', BACKUP_FOLDER))).toBe(false)
    const memory = open(b.root)
    try {
      expect(memory.practices({workspaceId: HEALTH, staffId: 'daoyi', executor: 'dsh', task: '发布', purposeTask: '发布'}).some(row => row.grantId)).toBe(false)
    } finally { memory.close() }
    expect(memoryMigrate(b.root, {action: 'finish', manifest}, {now})).toMatchObject({stage: 'finished'})
  })

  it('没迁移过的脑：收尾拒绝、回退只关召回，都不新建记忆库', () => {
    const b = brain()
    mkdirSync(b.chiefHome, {recursive: true})
    writeFileSync(join(b.chiefHome, 'config.json'), JSON.stringify({brain: b.root}))
    expect(() => memoryMigrate(b.root, {action: 'finish'}, {now})).toThrow('请先 --apply')
    expect(memoryMigrate(b.root, {action: 'rollback'}, {now, chiefHome: b.chiefHome})).toMatchObject({stage: 'none', mode: 'legacy', personalMemoryDisabled: true})
    expect(existsSync(join(b.root, 'ops', 'superhub-memory'))).toBe(false)
  })

  it('both 档回退直接切回旧选择器；memory 档回退把主人在新库忘掉的做法写回旧格式并关掉召回', async () => {
    const b = brain()
    mkdirSync(b.chiefHome, {recursive: true})
    writeFileSync(join(b.chiefHome, 'config.json'), JSON.stringify({brain: b.root}))
    const manifest = check(b).manifest
    apply(b, manifest)
    expect(memoryMigrate(b.root, {action: 'rollback'}, {now, keepRecall: true})).toMatchObject({stage: 'rolled-back', mode: 'legacy', personalMemoryDisabled: false})
    // 再迁一次（新清单标识），切到 memory 后在记忆页忘掉一条做法，再回退。
    const again = check(b).manifest
    apply(b, again)
    {
      const memory = open(b.root, extractModel())
      try {
        await runLegacyBackfill(memory, () => diskHistory(b.root, b.scope)).done
        memory.resume()
        await memory.drain()
      } finally { memory.close() }
    }
    memoryMigrate(b.root, {action: 'finish', manifest: again}, {now})
    {
      const memory = open(b.root)
      try {
        const fact = memory.practices({workspaceId: HEALTH, staffId: 'daoyi', executor: 'dsh'}).find(row => row.legacyId === 'exp-owner')!
        expect(memory.forget({requestId: 'f-p', authority: {kind: 'owner-page', proof: memory.pageProof('forget', 'f-p')}, factId: fact.factId,
          expectedRevision: fact.revision})).toMatchObject({ok: true})
      } finally { memory.close() }
    }
    const report = memoryMigrate(b.root, {action: 'rollback'}, {now, chiefHome: b.chiefHome}) as Record<string, any>
    expect(report).toMatchObject({mode: 'legacy', personalMemoryDisabled: true, writtenBack: {retired: 1}})
    const db = JSON.parse(readFileSync(b.paths.staff, 'utf8'))
    expect(db.memories.find((row: {id: string}) => row.id === 'exp-owner')).toMatchObject({status: 'retired', version: 2, maintenance: {actor: 'owner'}})
    expect(staffStore(b).rejectedExperience(HEALTH, undefined, '青岚谱字帖的练习记录要写明日期')).toBe(true)
    expect(JSON.parse(readFileSync(join(b.chiefHome, 'config.json'), 'utf8')).personalMemory).toBe(false)
    // 重复回退不再写回。
    expect(memoryMigrate(b.root, {action: 'rollback'}, {now, keepRecall: true})).toMatchObject({writtenBack: {retired: 0}})
  })
})
