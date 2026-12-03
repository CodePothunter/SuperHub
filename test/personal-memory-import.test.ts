/** 迁移入口：旧经验、旧忘记标记、旧分享和历史回填。都按旧 ID 与旧版本幂等，驳回过的不再迁入。 */
import { afterEach, describe, expect, it } from 'vitest'
import { experienceContentKey } from '../src/core/workspace-experience.ts'
import { workspaceFingerprint } from '../src/dsh/superhub-goals.ts'
import type { MemoryImportPractice, MemoryOwnerSource } from '../src/core/personal-memory.ts'
import { HEALTH, cleanup, fakeModel, openMemory, randomBook, tempRoot } from './personal-memory-fixtures.ts'

const dirs: string[] = []
afterEach(() => cleanup(dirs))
const now = () => new Date('2026-12-03T08:00:00Z')

const practice = (patch: Partial<MemoryImportPractice> = {}): MemoryImportPractice => ({legacyId: 'exp-1', legacyVersion: 'v1',
  text: '发布前先跑回归清单', audience: {kind: 'shared', workspaceId: HEALTH}, status: 'active', sourceLabel: 'owner-confirmed',
  observedAt: '2026-11-20T00:00:00Z', ...patch})

function open() { return openMemory(tempRoot(dirs), fakeModel().model, {now}) }

describe('迁入旧经验与标记', () => {
  it('同一旧 ID 与版本重复迁入只生成一条；新版本接在同一条事实上', () => {
    const memory = open()
    try {
      const first = memory.importPractice(practice())
      expect(first).toMatchObject({ok: true, value: {revision: 1}})
      expect(memory.importPractice(practice())).toMatchObject({ok: true, replayed: true})
      const second = memory.importPractice(practice({legacyVersion: 'v2', text: '发布前先跑回归清单和冒烟测试', observedAt: '2026-11-25T00:00:00Z'}))
      expect(second).toMatchObject({ok: true, value: {revision: 2}})
      expect(first.ok && second.ok && first.value.factId === second.value.factId).toBe(true)
      expect(memory.legacyLinks('exp-1').map(link => link.legacyVersion).sort()).toEqual(['v1', 'v2'])
      expect(memory.importPractice(practice({legacyId: 'exp-bad', audience: {kind: 'staff', staffId: ''}}))).toMatchObject({ok: false, status: 409})
    } finally { memory.close() }
  })

  it('主人驳回过的旧做法（同受众同内容）不再迁入；换个受众不受影响', () => {
    const memory = open()
    try {
      const audienceKey = workspaceFingerprint([HEALTH, null])
      const contentKey = workspaceFingerprint(experienceContentKey('发布前先跑回归清单'))
      expect(memory.importTombstone({legacyId: 'rej-1', at: '2026-11-21T00:00:00Z', origin: 'rejected', legacyAudienceKey: audienceKey, legacyContentKey: contentKey}))
        .toMatchObject({ok: true})
      expect(memory.importTombstone({legacyId: 'rej-1', at: '2026-11-21T00:00:00Z', origin: 'rejected', legacyAudienceKey: audienceKey, legacyContentKey: contentKey}))
        .toMatchObject({ok: true, replayed: true})
      expect(memory.importPractice(practice())).toMatchObject({ok: false, status: 409})
      expect(memory.importPractice(practice({legacyId: 'exp-2', audience: {kind: 'staff', staffId: 'daoyi', workspaceId: HEALTH}}))).toMatchObject({ok: true})
    } finally { memory.close() }
  })

  it('撤回、退役、删除的旧标记挡住同样的话被再次记住', async () => {
    const book = randomBook()
    const memory = open()
    try {
      expect(memory.importTombstone({legacyId: 'old-1', at: '2026-11-21T00:00:00Z', origin: 'retracted', text: `主人有一本${book}字帖`})).toMatchObject({ok: true})
      expect(await memory.write({requestId: 'w-1', authority: {kind: 'owner-page', proof: memory.pageProof('write', 'w-1')}, text: `主人有一本${book}字帖`}))
        .toMatchObject({ok: false, status: 409})
      expect(memory.importTombstone({legacyId: 'old-2', at: '2026-11-21T00:00:00Z', origin: 'deleted', text: '  '})).toMatchObject({ok: false, status: 409})
    } finally { memory.close() }
  })

  it('旧分享：依据的做法未迁入时 404；迁入后幂等；个人私事不能分享', async () => {
    const memory = open()
    try {
      const grant = {legacyShareId: 'share-1', legacyVersion: 'v1', practiceLegacyId: 'exp-1', sourceVersion: 'v1', shareText: '回归清单先跑',
        principal: {kind: 'staff' as const, staffId: 'planner'}, workspaceId: 'ws-dev', at: '2026-11-22T00:00:00Z'}
      expect(memory.importGrant(grant)).toMatchObject({ok: false, status: 404})
      memory.importPractice(practice())
      expect(memory.importGrant(grant)).toMatchObject({ok: true})
      expect(memory.importGrant(grant)).toMatchObject({ok: true, replayed: true})
      const personal = await memory.write({requestId: 'w-2', authority: {kind: 'owner-page', proof: memory.pageProof('write', 'w-2')}, text: '主人周末练字'})
      expect(personal.ok).toBe(true)
    } finally { memory.close() }
  })
})

describe('历史回填', () => {
  const row = (n: number, at: string, text = `第${n}句：我有一本${randomBook()}字帖`): MemoryOwnerSource =>
    ({sourceId: `group:s-1:${n}`, channel: 'group', revision: 'trace-0', workspaceId: HEALTH, sessionId: 's-1', text, at})

  it('截止之后的话留给实时链路；已登记的跳过；忘记过的不接；同号重放、不同内容 409', async () => {
    const memory = open()
    try {
      memory.recordOwnerSource(row(1, '2026-11-01T00:00:00Z'))
      const forgottenText = '我有一本被忘掉的字帖'
      const proof = memory.pageProof('write', 'w-x')
      const written = await memory.write({requestId: 'w-x', authority: {kind: 'owner-page', proof}, text: forgottenText})
      const factId = written.ok ? written.value.factId : ''
      memory.forget({requestId: 'f-x', authority: {kind: 'owner-page', proof: memory.pageProof('forget', 'f-x')}, factId, expectedRevision: 1})
      const sources = [row(1, '2026-11-01T00:00:00Z'), row(2, '2026-11-02T00:00:00Z'), row(3, '2026-11-03T00:00:00Z', forgottenText),
        row(4, '2026-12-05T00:00:00Z')]
      const batch = {requestId: 'bf-1', cursorKey: 'group:s-1', sources, backfill: true as const, cutoffAt: '2026-12-01T00:00:00Z'}
      const result = await memory.backfill(batch)
      expect(result).toMatchObject({ok: true, value: {accepted: 1, skippedExisting: 1, skippedForgotten: 1, cursor: 'group:s-1:3'}})
      expect(memory.progress('group:s-1')).toMatchObject({position: 'group:s-1:3', cutoffAt: '2026-12-01T00:00:00Z'})
      expect(await memory.backfill(batch)).toMatchObject({ok: true, replayed: true, value: {accepted: 1}})
      expect(await memory.backfill({...batch, sources: sources.slice(0, 2)})).toMatchObject({ok: false, status: 409})
      // 回填来的原话不能当作主人授权。
      expect(await memory.write({requestId: 'w-y', text: '主人周末练字',
        authority: {kind: 'owner-words', turnId: 't', source: {sourceId: 'group:s-1:2', channel: 'group', revision: 'trace-0'}}})).toMatchObject({ok: false, status: 409})
    } finally { memory.close() }
  })
})
