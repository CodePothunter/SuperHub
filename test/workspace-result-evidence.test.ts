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
