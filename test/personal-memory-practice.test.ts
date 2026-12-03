/** 工作做法：按受众、分享、到期、依赖和用途给；不套“非 DSH 不给”；分享只给分享时的文字且绑定来源版本。 */
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryImportPractice } from '../src/core/personal-memory.ts'
import { DEV, HEALTH, cleanup, fakeModel, openMemory, tempRoot } from './personal-memory-fixtures.ts'

const dirs: string[] = []
afterEach(() => cleanup(dirs))
const now = () => new Date('2026-12-03T08:00:00Z')
const practice = (patch: Partial<MemoryImportPractice> = {}): MemoryImportPractice => ({legacyId: 'exp-1', legacyVersion: 'v1',
  text: '发布前先跑回归清单', audience: {kind: 'shared', workspaceId: HEALTH}, status: 'active', sourceLabel: 'owner-confirmed',
  observedAt: '2026-11-20T00:00:00Z', ...patch})

describe('工作做法的读取', () => {
  it('共享做法给本区所有执行器（含 Codex 与 Claude Code），不给别区；专属做法只给本人', () => {
    const memory = openMemory(tempRoot(dirs), fakeModel().model, {now})
    try {
      memory.importPractice(practice())
      memory.importPractice(practice({legacyId: 'exp-own', text: '先写测试再改代码', audience: {kind: 'staff', staffId: 'engineer', workspaceId: HEALTH}}))
      const texts = (query: Parameters<typeof memory.practices>[0]) => memory.practices(query).map(row => row.text).sort()
      expect(texts({workspaceId: HEALTH, staffId: 'engineer', executor: 'codex'})).toEqual(['先写测试再改代码', '发布前先跑回归清单'].sort())
      expect(texts({workspaceId: HEALTH, staffId: 'writer', executor: 'claude-code'})).toEqual(['发布前先跑回归清单'])
      expect(texts({workspaceId: DEV, staffId: 'engineer', executor: 'codex'})).toEqual([])
      expect(memory.practices({workspaceId: HEALTH, executor: 'remote' as never})).toEqual([])
      const row = memory.practices({workspaceId: HEALTH, staffId: 'writer', executor: 'dsh'})[0]!
      expect(row).toMatchObject({legacyId: 'exp-1', sourceLabel: 'owner-confirmed', audience: {kind: 'shared', workspaceId: HEALTH}})
    } finally { memory.close() }
  })

  it('分享：只给被分享人、只在分享的区、只给分享时的文字；来源更新或过期后不再给', () => {
    let clock = new Date('2026-12-03T08:00:00Z')
    const memory = openMemory(tempRoot(dirs), fakeModel().model, {now: () => clock})
    try {
      memory.importPractice(practice())
      memory.importGrant({legacyShareId: 'share-1', legacyVersion: 'v1', practiceLegacyId: 'exp-1', sourceVersion: 'v1', shareText: '回归清单先跑',
        principal: {kind: 'staff', staffId: 'planner'}, workspaceId: DEV, expiresAt: '2026-12-10T00:00:00Z', at: '2026-11-22T00:00:00Z'})
      const planner = () => memory.practices({workspaceId: DEV, staffId: 'planner', executor: 'dsh'})
      expect(planner()).toEqual([expect.objectContaining({text: '回归清单先跑', grantId: expect.any(String)})])
      expect(memory.practices({workspaceId: DEV, staffId: 'other', executor: 'dsh'})).toEqual([])
      expect(memory.practices({workspaceId: HEALTH, staffId: 'planner', executor: 'dsh'}).map(row => row.text)).toEqual(['发布前先跑回归清单'])
      clock = new Date('2026-12-11T00:00:00Z')
      expect(planner()).toEqual([])
      clock = new Date('2026-12-03T08:00:00Z')
      memory.importPractice(practice({legacyVersion: 'v2', text: '发布前先跑回归清单与冒烟', observedAt: '2026-11-25T00:00:00Z'}))
      expect(planner()).toEqual([])
    } finally { memory.close() }
  })

  it('依赖的旧经验版本不在了、用途对不上、主人收窄排除：都不给', () => {
    const memory = openMemory(tempRoot(dirs), fakeModel().model, {now})
    try {
      memory.importPractice(practice({legacyId: 'base', text: '基础规范'}))
      memory.importPractice(practice({legacyId: 'dep', text: '依赖基础规范的做法', dependsOn: [{id: 'base', version: 'v1'}]}))
      memory.importPractice(practice({legacyId: 'broken', text: '依赖不存在版本的做法', dependsOn: [{id: 'base', version: 'v9'}]}))
      memory.importPractice(practice({legacyId: 'release', text: '只在发布时用的做法', purpose: '发布'}))
      const texts = (task?: string) => memory.practices({workspaceId: HEALTH, staffId: 'writer', executor: 'dsh', ...task ? {task, purposeTask: task} : {}}).map(row => row.text)
      expect(texts()).toContain('依赖基础规范的做法')
      expect(texts()).not.toContain('依赖不存在版本的做法')
      const fact = memory.practices({workspaceId: HEALTH, staffId: 'writer', executor: 'dsh'}).find(row => row.text === '基础规范')!
      const result = memory.changeScope({requestId: 's-1', authority: {kind: 'owner-page', proof: memory.pageProof('scope', 's-1')}, factId: fact.factId,
        expectedRevision: fact.revision, expectedEpoch: memory.diagnostics().epoch, narrow: {exclude: [{kind: 'staff', staffId: 'writer'}]}})
      expect(result).toMatchObject({ok: true})
      expect(texts()).not.toContain('基础规范')
      expect(memory.practices({workspaceId: HEALTH, staffId: 'reader', executor: 'dsh'}).map(row => row.text)).toContain('基础规范')
    } finally { memory.close() }
  })
})
