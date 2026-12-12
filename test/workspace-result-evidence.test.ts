import {it,expect,describe} from 'vitest'
import {resultEvidence} from '../src/dsh/workspace-result-evidence.ts'
import {parseEngagement} from '../src/dsh/workspace-engagement.ts'
import type {EngagementDecision, EngagementInput} from '../src/core/workspace-engagement.ts'

const accepted = '精简稿。超时率 8%，优先检查网络延迟。'
const prior = '上次的超时率为 7%。'
const line = (text:string, seq=10) => ({seq,text,speakerId:'researcher',workOrderId:'order',author:'研究员'})
const outcome = (text:string):EngagementDecision => ({kind:'deliver',final:true,text})
const proof = (quote:string,seq=10) => ({seq,kind:'conclusion' as const,quote})
describe('current text delivery evidence',()=>{
  it.each(['我还在核查数据，完成后会把报告发给你。','尚未开始撰写，明天再交。','还在处理中，稍后交稿。','下一步将收集样本。',
    '预计明天交付，完成后再汇报。','I will send the report later.', '我还在核实超时率是否为 8%。','[报告](报告.md)','> 结论：本次测试全部通过。'])('cannot promote %s to a revision',text=>{
    expect(resultEvidence(outcome(text),[line(text)],10,prior)).toBeUndefined()
    expect(resultEvidence(outcome(accepted),[line('结论：全部通过。',9),line(text)],10,prior)).toBeUndefined()
  })
  it.each([
    ['当前进度 30%。','30%'],
    ['进度：已完成 80%。剩余20%未处理。','20%'],
    ['当前撰稿进度30%。','30%'],
    ['报告已撰写80%。','80%'],
    ['修订稿完成度80%。','80%'],
    ['简报正文：完成五项检查，结论待复核。','完成五项检查'],
    ['进度：已完成 80%。剩余部分待处理。','剩余部分'],
    ['报告修订完成率 80%。','80%'],
    ['目前已完成 80%，还有 2 个部分。','2 个部分'],
    ['进度：已完成 80%，剩余部分待处理。','已完成 80%'],
    ['进度：已完成 80%，剩余部分待处理。','剩余部分'],
    ['结论：我的报告已写完八成。','八成'],
    ['工单回报\n稿件修订进度：90％。','90％'],
    ['我已完成了 3 项，余下 2 项继续整理。','3 项'],
    ['整理任务已过半。','过半'],
    ['I am 80% done with the revision.','80%'],
    ['Progress: 30% complete.','30%'],
    ['下一步将收集样本。','收集样本'],
    ['计划三天内更新 2 份报告。','2 份报告'],
    ['计划明天提交报告，结论是超时率 8%。','超时率 8%'],
    ['我打算再测一次，通过率 80%。','通过率 80%'],
    ['I plan to verify that success is 90%.','success is 90%'],
    ['超时率 8%，但仍需进一步确认。','超时率 8%'],
    ['还没查证，超时率 8%。','超时率 8%'],
    ['初步推测通过率为 80%，有待复核。','通过率为 80%'],
    ['Result: 80% success, pending verification.','80% success'],
  ])('rejects work updates even when the model cherry-picks part of %s', (text,quote) => {
    const cited = {...outcome(accepted),resultEvidence:[proof(quote)]}
    for (const previous of [undefined,prior]) {
      expect(resultEvidence(outcome(text),[line(text)],10,previous,true)).toBeUndefined()
      expect(resultEvidence(cited,[line(text)],10,previous,true)).toBeUndefined()
      expect(resultEvidence(outcome(text),[line(accepted)],10,previous,true)).toBeUndefined()
    }
  })

  it.each([
    ['通过率 80%。','80%'],
    ['第一版简报：五项验收检查中有一项待复核。','一项待复核'],
    ['简报正文：完成五项检查。','完成五项检查'],
    ['第一版简报正文，今天完成了三项核对。','三项核对'],
    ['业务指标：本月订单完成率 90%。','完成率 90%'],
    ['待处理订单 12 个。','12 个'],
    ['剩余库存20件。','20件'],
    ['剩余预算30万元。','30万元'],
    ['本周交付完成率为 80%。','80%'],
    ['客户项目当前进度 30%。','30%'],
    ['稿件进度 20%，客户项目当前进度 30%。','30%'],
    ['施工进度：已完成 80%。','已完成 80%'],
    ['检查结果：三项测试全部通过。','全部通过'],
    ['Project completion: 80%.','80%'],
  ])('retains a finding about the subject of the report: %s', (text,quote) => {
    const cited = {...outcome(text),resultEvidence:[proof(quote)]}
    expect(resultEvidence(outcome(text),[line(text)],10)).toContain(quote)
    expect(resultEvidence(outcome(text),[line(text)],10,prior)).toContain(quote)
    expect(resultEvidence(cited,[line(text)],10,prior)).toContain(quote)
  })

  it.each(['当前进度 30%，实测超时率 8%。','实测超时率 8%，稿件已完成 30%。','当前进度 30%。实测超时率 8%。'])(
    'keeps only independently reported findings in mixed updates: %s', text => {
      const cite = (quote:string) => ({...outcome(accepted),resultEvidence:[proof(quote)]})
      expect(resultEvidence(outcome(text),[line(text)],10,prior)).toBe('实测超时率 8%')
      expect(resultEvidence(cite('超时率 8%'),[line(text)],10,prior)).toBe('实测超时率 8%')
      expect(resultEvidence(cite('30%'),[line(text)],10,prior)).toBeUndefined()
    })
  it('checks the finding itself when a full quoted sentence mixes work progress with a result', () => {
    const text = '进度 90%，实测超时率 8%。'
    const cited = {...outcome(text),resultEvidence:[proof(text)]}
    expect(resultEvidence(cited,[line(text)],10,prior)).toBe('实测超时率 8%')
    expect(resultEvidence(cited,[line(text)],10,'实测超时率 8%。')).toBeUndefined()
    const ambiguous = '进度 90%，实际通过率 90%。'
    expect(resultEvidence({...outcome(ambiguous),resultEvidence:[proof('90%')]},[line(ambiguous)],10)).toBeUndefined()
  })
  it('requires actual outcome text in the current authorized source, not a previous contribution, intent or supporting reference',()=>{
    const proposal = (quote:string,seq=10) => ({...outcome('客户将按原计划出行。'),resultEvidence:[proof(quote,seq)]})
    const rows = [line('行程如常。',8),line('两条航线均维持原计划。')]
    expect(resultEvidence(proposal('两条航线均维持原计划。'),rows,10,prior)).toBe('两条航线均维持原计划')
    expect(resultEvidence(proposal('行程如常。',8),rows,10,prior)).toBeUndefined()
    expect(resultEvidence(proposal('行程如常。'),rows,10,prior)).toBeUndefined()
    expect(resultEvidence(proposal('8%'),[line('我还在核查数据，超时率是否为 8% 尚未确定。')],10,prior)).toBeUndefined()
    expect(resultEvidence({...proposal('行程如常。'),resultEvidence:[{...proof('两条航线均维持原计划。'),kind:'support'}]},rows,10,prior)).toBeUndefined()
    expect(resultEvidence(outcome(prior),[line(prior)],10,prior)).toBeUndefined()
    expect(resultEvidence(outcome(accepted),[line(accepted)],10,prior)).toContain('8%')
  })
  it.each(['超时率 8% 并非事实。','请问超时率 8%？','超时率 8% 尚未核实。','报告将于明日提交。'])('keeps the surrounding sentence for %s',text=>{
    const quote = text.includes('8%') ? '超时率 8%' : '报告将于明日提交。'
    expect(resultEvidence({...outcome(accepted),resultEvidence:[proof(quote)]},[line(text)],10,prior)).toBeUndefined()
  })
  it('accepts a shorter selection only when requested and the whole original sentence survives',()=>{
    const original = '现场验收工作已结束。五项检查全部通过。下周将组织复查。'
    const text = '五项检查全部通过。'
    const d = {...outcome(text),resultEvidence:[proof(text)]}
    expect(resultEvidence(d,[line(text)],10,original,true)).toBeTruthy()
    expect(resultEvidence(d,[line(text)],10,original)).toBeUndefined()
    expect(resultEvidence(d,[line(text)],10,'并非五项检查全部通过。还需复核。',true)).toBeUndefined()
    expect(resultEvidence({...d,text:original},[line(text)],10,original,true)).toBeUndefined()
  })
  it('distinguishes predictions from a promise of future delivery',()=>{
    const forecast = '天气预报：预计明天晴，最高气温22℃。'
    const promise = '预计明天15点交稿。'
    expect(resultEvidence(outcome(forecast),[line(forecast)],10)).toContain('22℃')
    expect(resultEvidence(outcome(promise),[line(promise)],10)).toBeUndefined()
  })
  it('validates outcome citations before admitting the coordinator response',()=>{
    const source = line(accepted)
    const input: EngagementInput = {turn:'member',source,messages:[{...line('只需一句话',9),speakerId:'owner'}],members:[],pending:[]}
    const parse = (quote:string,seq=10) => parseEngagement(JSON.stringify({...outcome(accepted),resultEvidence:[proof(quote,seq)]}),input)
    expect(parse('超时率 8%')?.resultEvidence).toEqual([proof('超时率 8%')])
    expect(parse('超时率 7%')).toBeUndefined()
    expect(parse('只需一句话',9)).toBeUndefined()
    expect(parse('超时率 8%',11)).toBeUndefined()
  })
})
