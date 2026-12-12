import {describe,expect,it} from 'vitest'
import {supplierName} from '../src/core/workspace-supplier.ts'
import {groundedProposal,llmAgreementReader} from '../src/dsh/workspace-agreement-model.ts'
import {evidenceSpans} from '../src/dsh/workspace-evidence-context.ts'
import {QuoteProof,quoteScope} from '../src/dsh/workspace-quote-proof.ts'

const order='请写出供应商甲的本月报价。'
const cite=(text:string,name:string,quote=text,start=text.indexOf(name))=>
  ({intent:'supplement' as const,quote,subject:{name,start,end:start+name.length}})
function check(request:string,source:string,final=source) {
  const proof=new QuoteProof(quoteScope(request)!,false)
  const rows=[...proof.source(evidenceSpans(source)).values()]
  for (const offer of proof.source(evidenceSpans(final,true)).values()) proof.check(offer,rows)
  return proof.issues()
}

describe('报价对象和交付必须能互相定位',()=>{
  it.each(['请比较本月供应商报价，提交报告.md。','请比较下月供应商报价。','等供应商报价，收到后给出价格。','我想知道本月供应商报价。'])
    ('比较和等待动词不是供应商名 %s',request=>{
      expect(quoteScope(request)?.supplier).toBeUndefined()
      expect(quoteScope(request)?.supplierUnresolved).toBeUndefined()
    })
  it.each([order,'请写出甲供应商本月报价。','请给出本月供应商甲的报价。','请列出已核实的本月甲供应商报价。',
    '请写出本月的报价（供应商甲）。','本月报价请只写甲供应商。','请写出本月报价，供应商甲。','供应商甲，请列出本月报价。',
    '请写出本月甲供应商的报价并注明来源。','请写出本月的供应商甲的报价。','请给出供应商甲本月的有效报价。',
    '请核实一下供应商甲本月报价。','请问供应商甲本月报价多少？','供应商甲，本月报价多少？','我想知道供应商甲的本月报价。',
    '请列出供应商甲本月报价并给出建议。','请列出供应商甲本月报价（注明来源）。','请列出供应商甲本月报价和采购建议。',
    '请列出供应商甲的本月报价？',
    '请写出供应商：甲 的本月报价。','请写出甲公司的本月报价。','请给出甲的本月报价。'])('对象词序不影响核验 %s',request=>{
    expect(quoteScope(request)).toMatchObject({period:'本月',supplier:'甲'})
    for (const label of ['供应商甲','甲供应商','甲公司','甲']) {
      expect(check(request,label+'本月报价为 300 元。')).toEqual([])
    }
    for (const label of ['供应商乙','供应商甲乙','乙供应商','供应商','']) {
      const wrong=label+'本月报价为 300 元。'
      const correct='供应商甲本月报价为 300 元。'
      expect(check(request,wrong)).not.toEqual([])
      expect(check(request,correct,wrong)).not.toEqual([])
      expect(check(request,wrong,correct)).not.toEqual([])
    }
  })
  it('保留完整名称和编号，不从货币、角色或时期补出主体',()=>{
    expect(supplierName(' 供应商 Ａ-1 的')).toBe('A-1')
    expect(supplierName('甲乙供应商')).toBe('甲乙')
    expect(supplierName('供应商的')).toBe('')
    for (const tag of ['A-1','北辰科技','甲乙']) {
      const request='请给出供应商'+tag+'的本月报价。'
      expect(quoteScope(request)?.supplier).toBe(tag)
      expect(check(request,tag+'供应商本月报价为300元。')).toEqual([])
      expect(check(request,tag.slice(0,-1)+'供应商本月报价为300元。')).not.toEqual([])
    }
    expect(quoteScope('请给出本月供应商报价。')?.supplier).toBeUndefined()
    expect(check('请给出本月供应商报价。','本月供应商报价为300元。')).toEqual([])
    expect(check(order,'本月的供应商甲报价为300元。')).toEqual([])
    expect(quoteScope('请列出供应商甲本月报价来源。')).toBeUndefined()
    expect(quoteScope('供应商甲报价的来源是什么？')).toBeUndefined()
    expect(quoteScope('Please provide a quote for this month.')).toMatchObject({period:'本月',amount:true})
    expect(quoteScope('Quote: Please provide a quote for this month.')).toBeUndefined()
  })
  it.each(['请给出指定供应商的本月报价。','请给出供应商甲或乙的本月报价。',
    '请写出供应商甲报价及供应商乙报价。','请给出甲供应商、乙供应商的本月报价。','请给出供应商甲的本月报价，以及供应商乙的本月报价。'])('主体不唯一不静默放宽 %s',request=>{
    expect(quoteScope(request)?.supplierUnresolved).toBe(true)
    expect(check(request,'供应商甲本月报价为300元。')).not.toEqual([])
  })
  it.each(['请把供应商甲的报价改为供应商乙。','请把供应商改为乙。','请改为供应商乙。'])
    ('只更换已有报价的对象并保留其余维度 %s',change=>{
      const prior=quoteScope('请写出供应商甲的本月报价及运费说明。')
      expect(quoteScope(change,prior)).toMatchObject({period:'本月',supplier:'乙',charges:['运费']})
      expect(quoteScope('请把供应商甲的报价改为200元。',prior)?.supplier).toBe('甲')
      expect(quoteScope('请把供应商甲的运费改为包邮。',prior)?.supplier).toBe('甲')
      expect(quoteScope('请改为供应商乙。',{cancelled:true,charges:[]})).toEqual({cancelled:true,charges:[]})
    })
  it('改口只采纳新一侧，独立补充不移除对象，显式取消后不复活',()=>{
    const first=quoteScope(order)
    const next=quoteScope('请将供应商甲本月报价改为供应商乙的本周报价。',first)
    expect(first).toMatchObject({period:'本月',supplier:'甲'})
    expect(next).toMatchObject({period:'本周',supplier:'乙'})
    const supplement=quoteScope('请补充运费说明。',next)
    expect(supplement).toMatchObject({period:'本周',supplier:'乙',charges:['运费']})
    const cancelled=quoteScope('取消报价要求。',supplement)
    expect(cancelled).toEqual({cancelled:true,charges:[]})
    expect(quoteScope('请写出本月供应商报价。',cancelled)?.supplier).toBeUndefined()
  })
})

describe('同一轮 DSH 提议和宿主定位',()=>{
  it('读取原有意图回合的主体和名称位置，保留 UTF-16 偏移',async()=>{
    const text='📎。请给出北辰科技的本月报价。'
    const proposal=cite(text,'北辰科技')
    let calls=0
    const reader=llmAgreementReader(()=>({
      listProviders:()=>[],listModels:async()=>[],resolveModelInfo:async()=>({}),
      stream:async function* (request) {
        calls++
        expect(request.system).toContain('subject')
        yield {type:'text-delta',text:JSON.stringify(proposal)}
        yield {type:'finish',reason:{kind:'stop'}}
      },
    }),()=>({provider:'synthetic',model:'reader',reasoningEffort:'low'}))
    const result=await reader({phase:'initial',generation:1,text},new AbortController().signal)
    expect(calls).toBe(1)
    expect(result).toEqual(proposal)
    expect(quoteScope(text)?.supplierUnresolved).toBe(true)
    expect(quoteScope(text,undefined,result?.subject)?.supplier).toBe('北辰科技')
  })
  it.each(['上次说：“'+order+'”','> '+order,'假如主人要求，'+order,'示例：'+order,'客户提到：'+order,
    '请不要写出供应商甲的本月报价。'])('模型不能把非指令升级为约定 %s',text=>{
    const prior=quoteScope('请给出供应商乙本月报价。')
    const subject=groundedProposal(text,cite(text,'甲'))?.subject
    expect(subject).toBeUndefined()
    expect(quoteScope(text,prior,subject)).toEqual(prior)
  })
  it('拒绝截断、错位、旧对象、跨句和无关段落',()=>{
    for (const [text,name] of [['请写出供应商甲乙的本月报价。','甲'],['请把供应商甲的本月报价改为供应商乙的本月报价。','甲'],
      ['甲负责整理。请给出本月报价。','甲'],['请给出本月供应商报价。','本月'],['请给出供应商甲或乙的本月报价。','乙']] as const) {
      expect(groundedProposal(text,cite(text,name))?.subject).toBeUndefined()
    }
    for (const bad of [cite(order,'甲',order,0),cite(order,'甲','甲'),cite(order,'乙',order,6)]) {
      expect(groundedProposal(order,bad)?.subject).toBeUndefined()
    }
    expect(groundedProposal(order,cite(order,'甲'))).toEqual(cite(order,'甲'))
  })
})
