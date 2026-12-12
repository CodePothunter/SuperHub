import { describe, expect, it } from 'vitest'
import { experienceImpact, type ExperienceDelivery, type ExperienceFeedback } from '../src/core/workspace-experience.ts'

describe('经验核对', () => {
  it('以实际送达长期要求的工单为分母，未知、改变主意和错误套用分开，不保留原话', () => {
    const memory = {id:'req', version:2}
    const delivery = (orderId:string, turnId = orderId): ExperienceDelivery => ({
      workspaceId:'alpha', sessionId:'s', orderId, turnId, executorId:'a', at:'2026-10-01', entries:[{...memory, check:true}],
    })
    const evidence = (orderId:string, kind:ExperienceFeedback['kind'], quote:string): ExperienceFeedback => ({
      id:orderId, memory, kind, turnId:orderId, sessionId:'s',
      evidence:{id:orderId, kind:kind === 'owner-correction' ? 'owner' : 'artifact', orderId, workspaceId:'alpha', sessionId:'s',quote},
    })
    const adopted = evidence('one','supported','合成材料')
    const rows:ExperienceDelivery[] = [delivery('one'),delivery('one','retry'),delivery('two'),delivery('three'),delivery('four'), delivery('five'),
      {...delivery('obsolete'),entries:[{id:memory.id,version:1,check:true}]},
      {...delivery('foreign'),workspaceId:'beta'}, {...delivery('hint'),entries:[memory]}]
    const feedback = [{...evidence('obsolete','owner-correction','又忘了实验'),memory:{id:memory.id,version:1}},adopted, adopted, evidence('two','owner-correction','又忘记附上实验，请再补上'),
      evidence('three','owner-correction','我改主意了'), evidence('four','owner-correction','这里误用了上次要求'),
      evidence('five','supported','已被替换的材料')]
    const counts = experienceImpact('alpha',memory,rows,feedback,proof => proof.orderId === 'one' ? 'first-pass' : undefined)
    expect(counts).toEqual({tasks:5, adopted:1, correctedAgain:1, misapplied:1, changed:1, firstPass:1, unknown:1})
    expect(JSON.stringify(counts)).not.toMatch(/合成|要求|材料|one/)
  })
})
