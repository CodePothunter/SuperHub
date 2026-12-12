import {describe,expect,it} from 'vitest'
import {claimLanguage,claimTarget,isClaimHeading,isCorrectionHeading,isLimitHeading} from '../src/dsh/workspace-claim-language.ts'

describe('corrections and their subjects', () => {
  it.each(['未通过','没有通过','没通过','并没有通过','没有能通过','并未通过','未能通过','没能通过','不通过'])(
    'keeps %s in the predicate and retains the corrected verdict', predicate => {
      const before = claimLanguage('验收通过。')
      const next = claimLanguage('更正：验收'+predicate+'。')
      expect(before.topic).toBe('验收')
      expect(next).toMatchObject({topic:before.topic,retract:before.topic,disputed:false})
    })

  it('binds explicit corrections and limitations by object, independently of intervening statements', () => {
    const topics = new Map<string,number>()
    for (const [i,text] of ['甲方案验收通过','乙方案验收通过','本期超时率为8%','上期超时率为7%'].entries()) {
      topics.set(claimLanguage(text).topic!,i)
    }
    const select = (text:string) => {
      const {limit,retract} = claimLanguage(text)
      return claimTarget(limit ?? retract,3,topics)
    }
    expect(select('更正：乙方案验收没有通过。')).toBe(1)
    expect(select('更正：丙方案验收没有通过。')).toBeUndefined()
    expect(select('甲方案的验收结论仅针对测试环境。')).toBe(0)
    expect(select('乙方案仅适用于内网。')).toBe(1)
    expect(select('更正：本期超时率是9%。')).toBe(2)
    expect(select('更正：这个数字有误，实际为6%。')).toBe(3)
    expect(select('超时率为 8%（此数值有误）。')).toBeUndefined()
    expect(select('以上数据已经复核。')).toBeUndefined()
  })

  it('resolves a named erratum across another region and never uses that region as a fallback', () => {
    const south = '南区验收通过。', north = '北区验收通过。'
    const topics = new Map([south,north].map(row=>[claimLanguage(row).topic!,row]))
    const update = claimLanguage('勘误：南区验收并没有通过。')
    expect(update.disputed).toBe(false)
    expect(claimTarget(update.retract,north,topics)).toBe(south)
    expect(claimTarget(update.retract,north,new Map([[claimLanguage(north).topic!,north]]))).toBeUndefined()
    for (const text of ['撤回南区的验收结论。','更正：南区验收结论作废。','经复查，南区验收结论有误。']) {
      const claim = claimLanguage(text)
      expect(claim.disputed,text).toBe(true)
      expect(claimTarget(claim.retract,north,topics),text).toBe(south)
    }
    expect(claimTarget(claimLanguage('更正：西区暂缓上线。').retract,north,topics)).toBeUndefined()
    expect(claimTarget('南区',north,new Map([...topics,['南区测试','测试结果']]))).toBeUndefined()
  })

  it('keeps distinct product identifiers and binds an English negative to its affirmative subject', () => {
    const a = claimLanguage('Package A12 passed')
    const b = claimLanguage('Package A13 passed')
    expect(a.topic).not.toBe(b.topic)
    expect(claimLanguage('Correction: Package A12 did not pass').retract).toBe(a.topic)
    expect(claimLanguage('更正：产品2验收未通过').retract).not.toBe(claimLanguage('产品1验收通过').topic)
  })

  it.each(['经复查，上述结论作废，最终验收未通过。','更正：上一句作废，最终验收通过。',
    '经复核，前述结论有误，实际验收没有通过。'])('keeps the replacement in %s', text => {
    expect(claimLanguage(text)).toMatchObject({topic:'验收',retract:true,disputed:false})
  })

  it('distinguishes withdrawing an earlier claim from disputing the present one', () => {
    expect(claimLanguage('经复查，上述结论作废。')).toMatchObject({retract:true,disputed:true})
    expect(claimLanguage('上一句作废。')).toMatchObject({retract:true,disputed:true})
    expect(claimLanguage('上一句作废，未通过。')).toMatchObject({retract:true,disputed:false})
    expect(claimLanguage('更正：不通过。')).toMatchObject({retract:true,disputed:false})
    expect(claimLanguage('更正：数据有误，实为7%。')).toMatchObject({retract:true,disputed:false})
    expect(claimLanguage('更正：实测值只有7%。')).toMatchObject({retract:true,disputed:false})
    expect(claimLanguage('验收没有通过。',true)).toMatchObject({retract:'验收',disputed:false})
    for (const text of ['超时率为 8%（错，应为7%）','超时率为 8%，这一说法是错误的。','超时率为 8%，但该数值有误。','验收通过，注：此结论无效。','验收通过（此结论已撤回）。']) {
      const claim = claimLanguage(text)
      expect(claim.disputed,text).toBe(true)
      expect(claim.retract,text).toBeUndefined()
    }
    for (const text of ['经复查，超时率为8%。','错误率为5%。','错误码为123。','未发现错误。','以上数据已经复核。','经复核，上述结论没有错误。','这一结论并未作废。','该结果尚未被撤回。','验收已通过（此结论未撤回）。']) {
      const claim = claimLanguage(text)
      expect(claim.disputed,text).toBe(false)
      expect(claim.retract,text).toBeUndefined()
    }
  })
})

describe('qualifications are part of the assertion', () => {
  it.each(['仅限测试环境。','这一结论仅针对测试环境。','此结论只对甲方案有效。','此结论只针对企业版。','该结果仅覆盖内网样本，无法代表全部请求。',
    '适用条件：测试环境。','但只适用于服务端。','This result applies only to internal traffic.'])('attaches %s', text => {
    expect(claimLanguage(text).limit).toBe(true)
  })
  it('ignores presentation headings, retains objects and periods, and keeps inline limits in their own claim', () => {
    for (const name of ['适用条件','适用范围','适用前提','限制','前提条件','Limitations']) {
      expect(isClaimHeading(name)).toBe(true)
      expect(isLimitHeading(name)).toBe(true)
      expect(isCorrectionHeading(name)).toBe(false)
    }
    for (const name of ['更正','修正','勘误','Correction']) {
      expect(isClaimHeading(name)).toBe(true)
      expect(isCorrectionHeading(name)).toBe(true)
    }
    for (const name of ['报告','核查结果','补充说明','实际结果','本次适用范围','最终更正','summary']) expect(isClaimHeading(name)).toBe(true)
    for (const name of ['测试环境','上期','乙方案','适用条件分析','产品A2']) expect(isClaimHeading(name)).toBe(false)
    expect(claimLanguage('验收通过，但仅限测试环境。').limit).toBeUndefined()
    expect(claimLanguage('测试环境验收没有通过。').limit).toBeUndefined()
  })
})
