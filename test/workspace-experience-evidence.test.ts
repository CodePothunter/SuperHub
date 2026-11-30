import { expect, it } from 'vitest'
import type { ExperienceEvidence } from '../src/core/workspace-experience.ts'
import type { V2CommandRecord } from '../src/core/workspace-v2.ts'
import { commandExperienceEvidence, readExperienceEvidence, verifyCommandExperience } from '../src/dsh/workspace-experience-evidence.ts'

it('重新核对带换行的测试输出时保留原始执行身份', () => {
  const command = {
    id: 'command', turnId: 'turn', workOrderId: 'order', memberId: 'staff',
    at: '2026-11-25T00:00:00Z', endedAt: '2026-11-25T00:01:00Z',
    tool: 'shell', cwd: '/work', command: 'pnpm test', exitCode: 0, outputTail: '报告：3 项通过\n',
  } satisfies V2CommandRecord
  const where = {workspaceId:'workspace', sessionId:'session', orderId:'order', turnId:'turn', staffId:'staff'}
  const evidence = commandExperienceEvidence(where, command.id, command)
  const restored = {...evidence, quote: evidence.quote!.trim()}
  const receipt = verifyCommandExperience(restored, [command], where.staffId)
  expect(receipt?.origin).toMatch(/^[0-9a-f]{64}$/)
  expect(verifyCommandExperience({...restored, quote: restored.quote + '\n'}, [command], where.staffId)).toEqual(receipt)
  expect(verifyCommandExperience({...restored, quote: restored.quote.replace('3 项', '8 项')}, [command], where.staffId)).toBeUndefined()
  expect(verifyCommandExperience(restored, [{...command, workOrderId:'other'}], where.staffId)).toBeUndefined()
})

it('按证据种类读出原文：群发言、回报、主人原话从宿主读取，附件与命令用核对过的引文；核对不过或他人的证据读不到', () => {
  const where = {workspaceId: 'workspace', sessionId: 'session', orderId: 'order', messageId: 'g-4'}
  const sources = {
    verify: (item: ExperienceEvidence) => item.orderId !== 'deleted',
    groupLine: (item: ExperienceEvidence) => item.messageId === 'g-4' ? '成员发言全文' : undefined,
    delivery: (item: ExperienceEvidence) => item.id === 'report' ? '  回报正文  ' : undefined,
    ownerSource: (item: ExperienceEvidence) => item.id === 'request' ? '主人原话全文' : undefined,
  }
  const read = (item: ExperienceEvidence, staffId?: string) => readExperienceEvidence(item, {staffId}, sources)?.excerpt
  expect(read({...where, kind: 'group', id: 'group-member:session:4:staff', staffId: 'staff', quote: '片段'}, 'staff')).toBe('成员发言全文')
  expect(read({...where, kind: 'owner', id: 'group:session:4', quote: '片段'})).toBe('成员发言全文')
  expect(read({...where, kind: 'owner', id: 'request', quote: '片段'})).toBe('主人原话全文')
  expect(read({...where, kind: 'delivery', id: 'report', version: 'v1'})).toBe('回报正文')
  expect(read({...where, kind: 'artifact', id: 'file', quote: '附件原文'})).toBe('附件原文')
  expect(read({...where, kind: 'test', id: 'command', quote: 'pnpm test（退出码 0）'})).toBe('pnpm test（退出码 0）')
  expect(read({...where, kind: 'delivery', id: 'missing'})).toBeUndefined()
  expect(read({...where, kind: 'delivery', id: 'report', orderId: 'deleted'})).toBeUndefined()
  expect(read({...where, kind: 'group', id: 'group-member:session:4:staff', staffId: 'staff'}, 'other')).toBeUndefined()
})
