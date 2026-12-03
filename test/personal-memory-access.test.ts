import { afterEach, describe, expect, it } from 'vitest'
import {
  MEMORY_BINDING, memoryFingerprintText, memoryRefsInText, memorySearchTerms, memoryUsable, mergeMemoryRefs, renderMemory,
  stripMemoryBlocks, validMemoryReader, type MemoryFactView, type MemoryKind, type MemoryReader, type StoredFactAccess,
} from '../src/core/personal-memory.ts'
import { experienceContentKey } from '../src/core/workspace-experience.ts'
import { PersonalMemoryStore } from '../src/dsh/personal-memory-store.ts'
import { DEV, HEALTH, claudeMember, cleanup, codexEngineer, daoyi, devMember, liaison, retriever, staff, tempRoot } from './personal-memory-fixtures.ts'

const dirs: string[] = []
afterEach(() => cleanup(dirs))
const now = new Date('2026-12-03T08:00:00Z')
const fact = (patch: Partial<StoredFactAccess> = {}): StoredFactAccess => ({kind: 'self', status: 'active', forgotten: false, grants: [], workspaceId: HEALTH, ...patch})
const usable = (access: StoredFactAccess, reader: MemoryReader) => memoryUsable(access, reader, now)

describe('个人私事：种类 × 读者 × 区', () => {
  const personal: MemoryKind[] = ['self', 'preference', 'state']
  it.each(personal)('%s：接口人跨区，同区 DSH 成员能用，别区、Codex、Claude Code 都拿不到', kind => {
    const health = fact({kind})
    expect(usable(health, liaison)).toBe(true)
    expect(usable(health, {...liaison, workspaceId: DEV})).toBe(true)
    expect(usable(health, daoyi)).toBe(true)
    expect(usable(health, retriever)).toBe(true)
    expect(usable(health, devMember)).toBe(false)
    expect(usable(health, staff('daoyi', DEV))).toBe(false)
    expect(usable(health, codexEngineer)).toBe(false)
    expect(usable(health, claudeMember)).toBe(false)
    expect(usable(health, {...liaison, executor: 'codex'})).toBe(false)
  })

  it('私聊里没归区的私事只有接口人能用', () => {
    const unassigned = fact({workspaceId: undefined})
    expect(usable(unassigned, liaison)).toBe(true)
    expect(usable(unassigned, daoyi)).toBe(false)
    expect(usable(unassigned, staff('x', DEV))).toBe(false)
  })

  it('only / exclude 收窄立即生效', () => {
    expect(usable(fact({limit: {only: [{kind: 'liaison'}]}}), daoyi)).toBe(false)
    expect(usable(fact({limit: {only: [{kind: 'liaison'}]}}), liaison)).toBe(true)
    const noDaoyi = fact({limit: {exclude: [{kind: 'staff', staffId: 'daoyi'}]}})
    expect(usable(noDaoyi, daoyi)).toBe(false)
    expect(usable(noDaoyi, retriever)).toBe(true)
    expect(usable(noDaoyi, liaison)).toBe(true)
    expect(usable(fact({limit: {exclude: [{kind: 'liaison'}]}}), liaison)).toBe(false)
    expect(usable(fact({limit: {only: [{kind: 'staff', staffId: 'retriever'}]}}), retriever)).toBe(true)
    expect(usable(fact({limit: {only: [{kind: 'staff', staffId: 'retriever'}]}}), daoyi)).toBe(false)
  })

  it('已忘记、已替代、已停用、到期、依赖失效都不能用', () => {
    for (const patch of [{forgotten: true}, {status: 'superseded' as const}, {status: 'stopped' as const},
      {expiresAt: '2026-12-01T00:00:00Z'}, {expiresAt: 'not-a-date'}, {dependencyBroken: true}]) {
      expect(usable(fact(patch), liaison)).toBe(false)
      expect(usable(fact(patch), daoyi)).toBe(false)
    }
    expect(usable(fact({expiresAt: '2026-12-31T00:00:00Z'}), daoyi)).toBe(true)
  })

  it('个人私事不能靠 grant 跨区，也不能挂成员专属', () => {
    const granted = fact({grants: [{principal: {kind: 'staff', staffId: 'planner'}, workspaceId: DEV}]})
    expect(usable(granted, devMember)).toBe(false)
    expect(usable(fact({staffId: 'daoyi'}), daoyi)).toBe(false)
  })

  it('读者不明、身份为空一律没有权限', () => {
    expect(validMemoryReader(undefined)).toBe(false)
    expect(validMemoryReader({principal: {kind: 'staff', staffId: ' '}, executor: 'dsh', workspaceId: HEALTH})).toBe(false)
    expect(validMemoryReader({principal: {kind: 'staff', staffId: 'a'}, executor: 'remote' as never, workspaceId: HEALTH})).toBe(false)
    expect(usable(fact(), {principal: {kind: 'staff', staffId: ''}, executor: 'dsh', workspaceId: HEALTH})).toBe(false)
    expect(usable(fact(), {principal: {kind: 'staff', staffId: 'daoyi'}, executor: 'dsh'})).toBe(false)
  })
})

describe('工作做法：沿用原受众，不套“非 DSH 不给”', () => {
  it('全局与本区共同做法对 Codex 成员同样生效', () => {
    const global = fact({kind: 'practice', workspaceId: undefined})
    expect(usable(global, codexEngineer)).toBe(true)
    expect(usable(global, {...devMember, executor: 'claude-code'})).toBe(true)
    const local = fact({kind: 'practice'})
    expect(usable(local, codexEngineer)).toBe(true)
    expect(usable(local, staff('engineer', DEV, 'codex'))).toBe(false)
  })

  it('成员专属做法只给本人（以及接口人）', () => {
    const own = fact({kind: 'practice', staffId: 'engineer'})
    expect(usable(own, codexEngineer)).toBe(true)
    expect(usable(own, daoyi)).toBe(false)
    expect(usable(own, liaison)).toBe(true)
  })

  it('grant 只在指定区对指定成员有效，过期即失效', () => {
    const shared = fact({kind: 'practice', grants: [{principal: {kind: 'staff', staffId: 'planner'}, workspaceId: DEV}]})
    expect(usable(shared, devMember)).toBe(true)
    expect(usable(shared, staff('planner', 'ws-other'))).toBe(false)
    expect(usable(shared, staff('other', DEV))).toBe(false)
    const expired = fact({kind: 'practice', grants: [{principal: {kind: 'staff', staffId: 'planner'}, workspaceId: DEV, expiresAt: '2026-12-02T00:00:00Z'}]})
    expect(usable(expired, devMember)).toBe(false)
  })
})

describe('存储的 SQL 条件与 memoryUsable 逐条一致', () => {
  it('随机合成数据上，各读者从库里查到的个人事实与纯函数判定完全相同', () => {
    const store = new PersonalMemoryStore(tempRoot(dirs), {now: () => now})
    try {
      const workspaces = [HEALTH, DEV, undefined]
      const members = ['daoyi', 'retriever', 'planner']
      let seed = 7
      const random = () => (seed = seed * 48271 % 2147483647) / 2147483647
      const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!
      for (let index = 0; index < 240; index++) {
        const limit = random() < 0.25 ? {exclude: [{kind: 'staff' as const, staffId: pick(members)}]}
          : random() < 0.15 ? {only: [random() < 0.5 ? {kind: 'liaison' as const} : {kind: 'staff' as const, staffId: pick(members)}]} : undefined
        store.seedFact({kind: pick(['self', 'preference', 'state', 'practice'] as const), topic: `主题${index}`, text: `合成事实${index}`,
          workspaceId: pick(workspaces), observedAt: new Date(now.getTime() - index * 60_000).toISOString(),
          status: random() < 0.1 ? 'superseded' : 'active', expiresAt: random() < 0.1 ? (random() < 0.5 ? '2026-12-01' : '2027-01-01') : undefined,
          ...limit ? {limit} : {}})
      }
      const readers: MemoryReader[] = [liaison, {...liaison, workspaceId: DEV}, daoyi, retriever, devMember, staff('daoyi', DEV), staff('planner', HEALTH)]
      const all = store.allFacts()
      for (const reader of readers) {
        const fromSql = store.visibleFacts(reader, 1000).map(row => row.factId).sort()
        const expected = all.filter(row => row.kind !== 'practice' && memoryUsable(store.factAccess(row.factId, row.revision)!, reader, now))
          .map(row => row.factId).sort()
        expect(fromSql).toEqual(expected)
        expect(store.hasVisibleFacts(reader)).toBe(expected.length > 0)
      }
    } finally { store.close() }
  })
})

describe('注入文本与标记', () => {
  const view = (factId: string, text: string, revision = 1): MemoryFactView => ({factId, revision, kind: 'self', topic: '字帖', text, observedAt: '2026-12-02T10:00:00Z'})

  it('最多 3 条、约 800 token，第一行是版本标记，可解析回 refs', () => {
    const rendered = renderMemory([view('a', '主人有一本青岚谱字帖'), view('b', '主人最近搁置了练习', 2), view('c', '甲'), view('d', '乙')])
    expect(rendered.facts.map(row => row.factId)).toEqual(['a', 'b', 'c'])
    expect(rendered.text.split('\n')[0]).toBe(`${MEMORY_BINDING}[["a",1],["b",2],["c",1]]`)
    expect(rendered.text).toContain('2026-12-02')
    expect(memoryRefsInText(`前文\n${rendered.text}`)).toEqual([{factId: 'a', revision: 1}, {factId: 'b', revision: 2}, {factId: 'c', revision: 1}])
    expect(memoryRefsInText(`${MEMORY_BINDING}{broken`)).toBeUndefined()
    const long = renderMemory([view('x', '长'.repeat(1500)), view('y', '短')])
    expect(long.facts.map(row => row.factId)).toEqual(['y'])
    expect(renderMemory([]).text).toBe('')
  })

  it('交接文本可以剔除整个记忆块', () => {
    const rendered = renderMemory([view('a', '主人有一本青岚谱字帖')]).text
    const stripped = stripMemoryBlocks(`开头\n\n${rendered}\n\n结尾`)
    expect(stripped).not.toContain('青岚谱')
    expect(stripped).toContain('开头')
    expect(stripped).toContain('结尾')
  })

  it('mergeMemoryRefs 去重且排序稳定', () => {
    expect(mergeMemoryRefs([{factId: 'b', revision: 1}, {factId: 'a', revision: 2}], undefined, [{factId: 'a', revision: 2}, {factId: 'a', revision: 1}]))
      .toEqual([{factId: 'a', revision: 1}, {factId: 'a', revision: 2}, {factId: 'b', revision: 1}])
  })

  it('忘记指纹沿用 experienceContentKey；中文检索词含二元组', () => {
    expect(memoryFingerprintText('青岚谱，字帖！')).toBe(experienceContentKey('青岚谱，字帖！'))
    expect(memoryFingerprintText('ＡＢＣ 青岚谱')).toBe(memoryFingerprintText('abc青岚谱。'))
    const terms = memorySearchTerms('主人有一本青岚谱字帖')
    expect(terms).toEqual(expect.arrayContaining(['青岚', '岚谱', '字帖']))
  })
})
