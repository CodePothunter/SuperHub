import { statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryReader } from '../src/core/personal-memory.ts'
import { PRIVATE_OPS, privateBrainData } from '../src/dsh/brain-private.ts'
import { MemoryFormatError, PersonalMemoryStore, type CheckedFact } from '../src/dsh/personal-memory-store.ts'
import { DEV, HEALTH, cleanup, daoyi, fakeModel, liaison, openMemory, staff, tempRoot } from './personal-memory-fixtures.ts'

const dirs: string[] = []
afterEach(() => cleanup(dirs))
const now = new Date('2026-12-03T08:00:00Z')
const source = (text: string, sourceId = 'liaison:r1', revision = 'v1', workspaceId: string | undefined = HEALTH) =>
  ({sourceId, revision, channel: 'liaison' as const, text, at: '2026-12-03T07:00:00Z', ...workspaceId ? {workspaceId} : {}})
const checked = (text: string, patch: Partial<CheckedFact> = {}): CheckedFact => ({kind: 'self', topic: '青岚谱字帖', aliases: ['那本字帖'],
  text, subject: '青岚谱字帖', aspect: '持有', quoteStart: 0, quoteEnd: 4, ...patch})

describe('个人记忆库', () => {
  it('放在脑私有目录：不进脑 Git，也不经资料视图读出；密钥文件权限 0600', () => {
    expect(PRIVATE_OPS).toContain('superhub-memory')
    expect(privateBrainData(['ops', 'superhub-memory', 'memory.db'])).toBe(true)
    const root = tempRoot(dirs)
    const store = new PersonalMemoryStore(root, {now: () => now})
    store.close()
    expect(statSync(join(root, 'ops', 'superhub-memory', 'key')).mode & 0o777).toBe(0o600)
    expect(statSync(join(root, 'ops', 'superhub-memory', 'memory.db')).isFile()).toBe(true)
  })

  it('权限代次变化在写事务提交后通知一次；回滚和不变代次的写入不通知', () => {
    const root = tempRoot(dirs)
    const store = new PersonalMemoryStore(root, {now: () => now})
    try {
      const seen: number[] = []
      const off = store.onEpoch(epoch => seen.push(epoch))
      store.registerSource(source('我有一本青岚谱字帖'))
      expect(seen).toEqual([])
      // 新事实不会让已准备的记忆失效：不推进代次（后台抽取不让主人页面上的范围操作无故 409）。
      const before = store.epoch()
      store.commitExtraction('liaison:r1', 'v1', 'p1', [checked('主人有一本青岚谱字帖')])
      expect(store.epoch()).toBe(before)
      expect(seen).toEqual([])
      // 同一命题出新版本（旧版本被替代）才推进。
      store.registerSource(source('我那本青岚谱字帖送人了', 'liaison:r2'))
      store.commitExtraction('liaison:r2', 'v1', 'p1', [checked('主人的青岚谱字帖已送人')])
      expect(seen).toEqual([store.epoch()])
      expect(store.epoch()).toBe(before + 1)
      expect(() => store.tx(() => { store.bumpEpoch(); throw new Error('回滚') })).toThrow('回滚')
      expect(seen).toHaveLength(1)
      store.tx(() => { store.bumpEpoch(); store.tx(() => store.bumpEpoch()) })
      expect(seen).toEqual([seen[0], store.epoch()])
      off()
      store.setMode('both')
      expect(seen).toHaveLength(2)
    } finally { store.close() }
  })

  it('按原话来源回查抽出的私事版本（④ 带记忆的文件）：只含个人私事，没抽出私事的来源为空', () => {
    const root = tempRoot(dirs)
    const store = new PersonalMemoryStore(root, {now: () => now})
    try {
      store.registerSource(source('我有一本青岚谱字帖', 'group:g1:3'))
      const {refs} = store.commitExtraction('group:g1:3', 'v1', 'p1', [checked('主人有一本青岚谱字帖')])
      expect(store.sourceFactRefs(['group:g1:3', 'group:g1:9'])).toEqual(refs)
      expect(store.sourceFactRefs(['group:g1:9'])).toEqual([])
      expect(store.sourceFactRefs([])).toEqual([])
    } finally { store.close() }
  })

  it('重启后来源、事实、代次和档位都在，已有的抽取不会重复写', () => {
    const root = tempRoot(dirs)
    let store = new PersonalMemoryStore(root, {now: () => now})
    store.registerSource(source('我有一本青岚谱字帖'))
    const first = store.commitExtraction('liaison:r1', 'v1', 'p1', [checked('主人有一本青岚谱字帖')])
    expect(first).toMatchObject({committed: true, written: 1})
    store.setMode('both')
    const epoch = store.epoch()
    store.close()
    store = new PersonalMemoryStore(root, {now: () => now})
    try {
      expect(store.epoch()).toBe(epoch)
      expect(store.mode()).toBe('both')
      expect(store.visibleFacts(daoyi, 10).map(row => row.text)).toEqual(['主人有一本青岚谱字帖'])
      expect(store.registerSource(source('我有一本青岚谱字帖')).created).toBe(false)
      const again = store.commitExtraction('liaison:r1', 'v1', 'p1', [checked('主人有一本青岚谱字帖')])
      expect(again.committed).toBe(false)
      expect(again.refs).toEqual(first.refs)
      expect(store.allFacts()).toHaveLength(1)
    } finally { store.close() }
  })

  it('格式版本不认识时拒绝打开；服务因此关闭召回和抽取，聊天不受影响', async () => {
    const root = tempRoot(dirs)
    new PersonalMemoryStore(root).close()
    const db = new DatabaseSync(join(root, 'ops', 'superhub-memory', 'memory.db'))
    db.exec(`UPDATE meta SET value='99' WHERE key='format'`)
    db.close()
    expect(() => new PersonalMemoryStore(root)).toThrow(MemoryFormatError)
    const problems: string[] = []
    const {model, total} = fakeModel()
    const memory = openMemory(root, model, {problem: message => problems.push(message)})
    expect(memory.store).toBeUndefined()
    memory.recordOwnerSource(source('我有一本青岚谱字帖'))
    expect(await memory.prepareTurn({reader: liaison, turnId: 't', sessionId: 's', ownerText: '上次那本呢'})).toMatchObject({outcome: 'disabled', text: ''})
    expect(total()).toBe(0)
    expect(problems.join()).toContain('打不开')
    memory.close()
  })

  it('同号重放只返回原操作状态；同号不同内容、代次过期返回 409', () => {
    const memory = openMemory(tempRoot(dirs), undefined)
    try {
      const epoch = memory.store!.epoch()
      const first = memory.setMode({requestId: 'mode-1', mode: 'both', expectedEpoch: epoch})
      expect(first).toMatchObject({ok: true, value: {epoch: epoch + 1}})
      expect(memory.setMode({requestId: 'mode-1', mode: 'both', expectedEpoch: epoch})).toEqual({ok: true, value: {epoch: epoch + 1}, replayed: true})
      expect(memory.setMode({requestId: 'mode-1', mode: 'memory', expectedEpoch: epoch})).toMatchObject({ok: false, status: 409})
      expect(memory.setMode({requestId: 'mode-2', mode: 'memory', expectedEpoch: epoch})).toMatchObject({ok: false, status: 409})
      expect(memory.mode()).toBe('both')
      expect(memory.setMode({requestId: 'mode-3', mode: 'legacy', expectedEpoch: epoch + 1})).toMatchObject({ok: true, value: {epoch: epoch + 2}})
      expect(memory.mode()).toBe('legacy')
    } finally { memory.close() }
  })

  it('忘记后正文和 FTS 都查不到；只差标点或全半角的说法也被同一指纹挡住', () => {
    const store = new PersonalMemoryStore(tempRoot(dirs), {now: () => now})
    try {
      store.registerSource(source('我有一本青岚谱字帖'))
      const {refs} = store.commitExtraction('liaison:r1', 'v1', 'p1', [checked('主人有一本青岚谱字帖')])
      expect(store.rawFtsHits('青岚谱')).toBe(1)
      const fingerprintId = store.forgetFact(refs[0]!.factId)
      expect(fingerprintId).toMatch(/^fp_/)
      expect(store.rawFtsHits('青岚谱')).toBe(0)
      expect(store.visibleFacts(liaison, 10)).toEqual([])
      expect(store.factRow(refs[0]!.factId, 1)).toMatchObject({text: '', topic: '', forgotten: true})
      expect(store.refState(refs[0]!)).toBe('forgotten')
      expect(store.sourceRow('liaison:r1', 'v1')!.text).toBeUndefined()
      store.registerSource(source('我有一本青岚谱字帖！', 'liaison:r2'))
      const blocked = store.commitExtraction('liaison:r2', 'v1', 'p1', [checked('主人有一本 青岚谱字帖！', {topic: '另一个说法', subject: '别的'})])
      expect(blocked).toMatchObject({written: 0, skippedForgotten: 1})
      store.registerSource(source('ＱＬＰ字帖', 'liaison:r3'))
      const topicBlocked = store.commitExtraction('liaison:r3', 'v1', 'p1', [checked('全新的一句话', {topic: '青岚谱字帖。'})])
      expect(topicBlocked).toMatchObject({written: 0, skippedForgotten: 1})
      expect(store.allFacts().filter(row => !row.forgotten)).toHaveLength(0)
    } finally { store.close() }
  })

  it('送达、工具和产物印章只记 ID；迁移进度与旧 ID 映射读写一致', () => {
    const store = new PersonalMemoryStore(tempRoot(dirs), {now: () => now})
    try {
      const ref = {factId: 'mem_a', revision: 2}
      store.recordDelivery([{turnId: 't1', ref, principal: {kind: 'staff', staffId: 'daoyi'}, state: 'delivered', executorId: 'daoyi'}])
      expect(store.deliveries({turnId: 't1'})).toEqual([{turnId: 't1', ...ref, principal: {kind: 'staff', staffId: 'daoyi'}, state: 'delivered', at: now.toISOString()}])
      store.recordToolUse('t1', [{factId: 'mem_b', revision: 1}, {factId: 'mem_b', revision: 1}])
      expect(store.toolRefs('t1')).toEqual([{factId: 'mem_b', revision: 1}])
      expect(store.artifactRefs('group-line:1')).toBeUndefined()
      store.stampArtifact('group-line:1', 't1', [])
      expect(store.artifactRefs('group-line:1')).toEqual([])
      store.stampArtifact('group-line:2', 't1', [ref])
      expect(store.artifactRefs('group-line:2')).toEqual([ref])
      store.setProgress({cursorKey: 'group:s1', position: '42', cutoffAt: '2026-12-03T00:00:00Z'})
      expect(store.progress('group:s1')).toEqual({cursorKey: 'group:s1', position: '42', cutoffAt: '2026-12-03T00:00:00Z', updatedAt: now.toISOString()})
      store.setLegacyLink({legacyId: 'exp-1', legacyVersion: '3', kind: 'practice', factId: 'mem_c', revision: 1})
      store.setLegacyLink({legacyId: 'exp-1', legacyVersion: '3', kind: 'practice', factId: 'mem_other', revision: 9})
      expect(store.legacyLinks('exp-1')).toEqual([{legacyId: 'exp-1', legacyVersion: '3', kind: 'practice', factId: 'mem_c', revision: 1}])
    } finally { store.close() }
  })

  it('2000 条记忆、20 个区、30 个成员：权限内检索 p95 ≤ 100 ms', () => {
    const store = new PersonalMemoryStore(tempRoot(dirs), {now: () => now})
    try {
      const workspaces = Array.from({length: 20}, (_, index) => `ws-${index}`)
      const members = Array.from({length: 30}, (_, index) => `member-${index}`)
      const objects = ['字帖', '茶具', '跑鞋', '相机', '吉他', '盆栽', '钢笔', '棋盘', '画册', '绿植']
      const kinds = ['self', 'preference', 'state'] as const
      for (let index = 0; index < 2000; index++) {
        const object = objects[index % objects.length]!
        const ref = store.seedFact({kind: kinds[index % 3]!, topic: `第${index}号${object}`, text: `主人有一件编号${index}的${object}，状态${index % 7}`,
          workspaceId: index % 11 === 0 ? undefined : workspaces[index % 20], observedAt: new Date(now.getTime() - index * 3600_000).toISOString(),
          ...index % 9 === 0 ? {limit: {exclude: [{kind: 'staff' as const, staffId: members[index % 30]!}]}} : {}})
        if (index % 5 === 0) store.recordDelivery([{turnId: `turn-${index}`, ref, principal: {kind: 'staff', staffId: members[index % 30]!}, state: 'delivered'}])
      }
      const readers: MemoryReader[] = [liaison, ...members.map((member, index) => staff(member, workspaces[index % 20]!))]
      const since = new Date(now.getTime() - 7 * 24 * 3600_000).toISOString()
      const measure = (reader: MemoryReader, object: string) => {
        const started = performance.now()
        store.snapshot(() => {
          store.hasVisibleFacts(reader)
          store.eligibleSources(reader, since, undefined, 4)
        })
        store.snapshot(() => {
          store.searchVisible(reader, [object, `那${object}`, '上次说的'], 12)
          store.visibleFacts(reader, 60)
          store.recentlyDelivered(reader, since, 12)
        })
        return performance.now() - started
      }
      for (let index = 0; index < 20; index++) measure(readers[index % readers.length]!, objects[index % objects.length]!)
      const samples: number[] = []
      for (let index = 0; index < 300; index++) samples.push(measure(readers[index % readers.length]!, objects[index % objects.length]!))
      samples.sort((a, b) => a - b)
      const p95 = samples[Math.floor(samples.length * 0.95)]!
      const p50 = samples[Math.floor(samples.length * 0.5)]!
      console.info(`[personal-memory perf] 2000 facts / 20 workspaces / 30 members: p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${samples.at(-1)!.toFixed(2)}ms`)
      expect(p95).toBeLessThanOrEqual(100)
      expect(store.searchVisible(staff('member-3', 'ws-3'), ['字帖'], 12).every(row => row.workspaceId === 'ws-3')).toBe(true)
    } finally { store.close() }
  })
})

describe('区间与整句控制（③ 会用到的来源控制）', () => {
  it('整句忘记清除库里的原话，后续抽取跳过；区间收窄只落到命中的命题上', () => {
    const store = new PersonalMemoryStore(tempRoot(dirs), {now: () => now})
    try {
      store.registerSource(source('我有一本青岚谱字帖', 'liaison:f1'))
      store.addSourceControl({sourceId: 'liaison:f1', revision: 'v1', action: 'forget'})
      expect(store.sourceRow('liaison:f1', 'v1')).toMatchObject({state: 'skipped'})
      expect(store.sourceRow('liaison:f1', 'v1')!.text).toBeUndefined()
      expect(store.commitExtraction('liaison:f1', 'v1', 'p1', [checked('主人有一本青岚谱字帖')]).written).toBe(0)

      const text = '我有一本青岚谱字帖，最近搁置了'
      store.registerSource(source(text, 'liaison:n1'))
      store.addSourceControl({sourceId: 'liaison:n1', revision: 'v1', span: [10, 15], action: 'narrow', limit: {only: [{kind: 'liaison'}]}})
      const commit = store.commitExtraction('liaison:n1', 'v1', 'p1', [
        checked('主人有一本青岚谱字帖', {quoteStart: 0, quoteEnd: 9}),
        checked('主人最近搁置了青岚谱字帖', {kind: 'state', aspect: '练习状态', quoteStart: 10, quoteEnd: 15})])
      expect(commit.written).toBe(2)
      expect(store.visibleFacts(daoyi, 10).map(row => row.kind)).toEqual(['self'])
      expect(store.visibleFacts(liaison, 10).map(row => row.kind).sort()).toEqual(['self', 'state'])
      expect(store.visibleFacts(staff('daoyi', DEV), 10)).toEqual([])
    } finally { store.close() }
  })
})
