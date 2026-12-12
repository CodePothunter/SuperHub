import {describe, expect, it} from 'vitest'
import {publicationIssues} from '../src/dsh/workspace-publication.ts'
import {QuoteProof, quoteScope} from '../src/dsh/workspace-quote-proof.ts'
import {resultEvidence} from '../src/dsh/workspace-result-evidence.ts'
import {revisedSources} from '../src/dsh/workspace-evidence-context.ts'
import type {EngagementDecision} from '../src/core/workspace-engagement.ts'

const monthly='请写出已核实的本月供应商报价，不要用上月报价替代。'
const withFee='请写出本月供应商报价及运费说明。'
const bare='供应商报价为 300 元。'
const price='本月'+bare
const fee='运费另计。'
const historical='这是上月旧报价，本月报价待确认。'
const link='[报告](报告.md)'
function verify(source:string,text:string,request=monthly,opts:{excerpt?:string;archive?:string;partial?:boolean}={}) {
  const {excerpt,archive,partial=false}=opts
  const decision:EngagementDecision={kind:'deliver',text,final:!partial,
    ...excerpt && {resultEvidence:[{seq:1,kind:'conclusion',quote:excerpt}]}}
  const row={text:source,seq:1,author:'研究员',speakerId:'reader'}
  const audit=new QuoteProof(quoteScope(request)!,partial)
  const evidence=resultEvidence(decision,[row],1,undefined,false,false,quoteScope(request))
  const files=archive ? [{name:'报告.md',content:archive,version:'archived',images:[]}] : []
  const issues=publicationIssues(decision,evidence,source,files,excerpt ? [] : [source],
    {authors:[row.author],title:'比价',sources:[row],pricing:audit,settled:1})
  return [...audit.issues(),...issues]
}

describe('只核对本次授权、当前对象的有效报价',()=>{
  it.each([bare,bare+historical,bare+'以上是上月报价，本月还没报价。',bare+'实际为上月数据。',bare+'本月的价格还在等。',
    bare+'该供应商本月没有给出报价。',price+'该报价还需进一步核实。',
    bare+'上述金额并非本月报价。',price+'该价格尚未确认。',price+'以上是上月报价。',price+'更正：这其实是上个月的报价。',
    price+'上述报价仅为填写示例。',price+'目前这个报价还没确认。'])('没有本月有效证据，不因摘录相同而放行 %s',source=>{
    const text=source.startsWith(price)?price:bare
    for (const excerpt of [undefined,text]) expect(verify(source,text,monthly,{excerpt})).not.toEqual([])
  })
  it.each([price,bare+'这是本月新报价。',bare+'以上为本月已确认的价格。',price+'乙公司的运费待定。'])('已有正面依据无需重复说明 %s',source=>{
    const text=source.startsWith(price)?price:bare
    expect(verify(source,text)).toEqual([])
  })
  it('本月价格必须来自同一对象，同一章节',()=>{
    expect(verify('甲报价为300元。乙报价为500元。这是本月新报价。','甲报价为300元。')).not.toEqual([])
    expect(verify('## 甲\n'+price+'\n## 乙\n'+bare+historical,'## 甲\n'+price)).toEqual([])
    expect(verify('甲本月报价为300元。乙的报价尚未确认。','甲本月报价为300元。')).toEqual([])
    expect(verify('甲本月报价为300元。乙的运费另计。','甲本月报价为300元。')).toEqual([])
    expect(verify('甲本月报价为300元。乙的运费另计。','甲本月报价为300元。乙的运费另计。',withFee)).not.toEqual([])
    expect(verify('甲本月报价为300元。甲的运费另计。','甲本月报价为300元。甲的运费另计。',withFee)).toEqual([])
  })
  it('允许完整历史对照和阶段进展，不能仅凭过期金额完成任务',()=>{
    const last='上月供应商报价为320元。'
    expect(verify(last+price,last+price)).toEqual([])
    const status='上月 300 元，本月待确认。'
    expect(verify(status,status,monthly,{partial:true})).toEqual([])
    expect(verify(status,status)).not.toEqual([])
    const history='上月供应商报价为 300 元，本月待确认。'
    expect(verify(history,history,monthly,{partial:true})).toEqual([])
    expect(verify(status,'上月 300 元。',monthly,{partial:true})).not.toEqual([])
    expect(verify(last,last)).not.toEqual([])
    expect(verify(last,last,monthly,{partial:true})).toEqual([])
    expect(verify(bare+historical,bare,monthly,{partial:true})).not.toEqual([])
    expect(verify('上周报价为300元。','上周报价为300元。','请给出上月报价。')).not.toEqual([])
  })
  it.each(['运费另计。','运输费由购买方承担。','邮费为12元。','包邮。','不含运费。'])('费用说明也绑定到对应报价 %s',cost=>{
    const source=price+cost
    expect(verify(source,price,withFee)).not.toEqual([])
    expect(verify(source,source,withFee)).toEqual([])
  })
  it('不能靠改变费用说明的顺序、数字或标点填补缺口',()=>{
    expect(verify(fee+price,fee+price,withFee)).toEqual([])
    expect(verify(fee+price,price,withFee)).not.toEqual([])
    expect(verify(price,price,withFee)).not.toEqual([])
    expect(verify(price+fee,price+'免运费。',withFee)).not.toEqual([])
    for (const note of ['尚未确认运费。','运费：待定。','运费：10元（占位）。','运费说明。','运费为 10 元。更正：运费尚未确认。']) {
      expect(verify(price+note,price+note,withFee),note).not.toEqual([])
    }
    for (const combined of ['本月供应商报价为 300 元，运费另计。','本月供应商报价为 300 元（含配送费）。']) {
      expect(verify(combined,combined,withFee)).toEqual([])
    }
  })
  it('仅文件交付可用封面，正文另作出报价声明时仍需同时保留费用条件',()=>{
    expect(verify(link,link,withFee,{archive:price+fee})).toEqual([])
    expect(verify(link,price,withFee,{archive:price+fee})).not.toEqual([])
    expect(verify(link,link,monthly,{archive:'## 上月\n'+bare})).not.toEqual([])
    expect(verify(link,link,monthly,{archive:'## 本月\n'+bare})).toEqual([])
    expect(verify(link,link,monthly,{archive:bare+historical})).not.toEqual([])
    expect(verify(link,link,monthly,{archive:'> '+price})).not.toEqual([])
  })
  it('跨消息更正不能只引用首条，其他作者和其他对象不撤销当前结论',()=>{
    const amended=(rows:Parameters<typeof revisedSources>[0])=>revisedSources(rows,quoteScope(monthly))
    const start={seq:1,text:price,speakerId:'a'}
    const note={...start,seq:2,text:historical}
    expect(amended([start,note]).get(1)?.trim()).toBe('')
    expect(amended([start,{...note,text:fee}]).get(1)?.trim()).toBe('')
    expect(amended([start,{...note,speakerId:'b'}]).size).toBe(0)
    expect(amended([start,{...note,text:'其他供应商的报价尚未确认。'}]).size).toBe(0)
  })
  it.each(['本月预算为300元。','本月供应商报价单已寄出，押金为300元。',price+'这份报价未经核实。',price+'该价格已失效。',
    price+'本月供应商报价经更正为500元。',price+'更正：价格应为350元。',price+'本月报价为500元。'])('金额的用途、状态和后续更正都要核对 %s',source=>{
    expect(verify(source,source.split('。')[0]+'。')).not.toEqual([])
  })
  it('不能用过期、其他供应商、单独另计或无依据的费用填补必需项',()=>{
    for (const note of ['上月运费为30元。','运费未知。','乙公司运费另计。','运费需另行核实。','运费见另一份材料。']) {
      expect(verify(price+note,price+note,withFee),note).not.toEqual([])
    }
    for (const words of ['请写出本月报价并说明是否含运费。','请写出本月供应商报价，不要漏掉运费说明。']) {
      expect(verify(price,price,words)).not.toEqual([])
      expect(verify(price+'免运费。',price+'免运费。',words)).toEqual([])
    }
    for (const words of ['请提供本月含运费报价。','请写出本月报价及运费金额。','请给出本月报价，必须包邮。']) {
      expect(verify(price+fee,price+fee,words),words).not.toEqual([])
    }
    const tax='本月含税报价为300元。'
    expect(verify(tax,tax)).toEqual([])
    expect(verify(link,link,monthly,{archive:'## 本月报价\n### 上月\n'+bare})).not.toEqual([])
    expect(verify(link,link,'请写出已核实的本月乙供应商报价。',{archive:'## 甲\n'+price+'\n## 乙\n乙本月报价待确认。'})).not.toEqual([])
  })
  it('在约定版本之间保留、变更和取消费用项，跳过转述和假设',()=>{
    const scope=quoteScope(monthly)
    expect(scope).toMatchObject({period:'本月',charges:[],amount:true})
    const extended=quoteScope('请补充运费和税费说明。',scope)
    expect(extended?.charges).toEqual(['运费','税费'])
    for (const words of ['只改排版。','他说“取消运费说明”。','运费算好了吗？','如果不用说明运费就算了。','请不要取消运费。']) {
      expect(quoteScope(words,extended)).toEqual(extended)
    }
    expect(quoteScope('取消运费说明，改为本周报价。',extended)).toMatchObject({period:'本周',charges:['税费']})
    expect(quoteScope('请写出运费说明和本月报价。')).toMatchObject({period:'本月',charges:['运费']})
    expect(quoteScope('请列明报价日期。')).toBeUndefined()
    expect(quoteScope('请提供一个报价模板。')).toBeUndefined()
    expect(quoteScope('请取消报价，改为仅列出供应商的名称。',extended)).toMatchObject({cancelled:true})
  })
})

describe('先按报价归属读完整来源，再核对摘录',()=>{
  const order='请写出供应商甲的本月报价。'
  const a='供应商甲本月报价为 300 元。'
  const b='供应商乙本月报价为 300 元。'
  it.each([order,'请给出本月甲供应商的报价。'])('指定对象不能换成同价乙方 %s',request=>{
    expect(verify(b,b,request,{excerpt:b})).not.toEqual([])
    expect(verify(link,link,request,{archive:b})).not.toEqual([])
    expect(verify(a,a,request,{excerpt:a})).toEqual([])
  })
  it.each(['这份报价还在核实中。','甲供应商的报价尚在核实。','报价有待核查。','核实中。','仍在复核。','该价格正在重新核实。',
    '供应商甲的报价还在核实，运费已确认。','这份报价仍需核对，报价日期已确认。','甲的报价仍在复核，乙的报价已核实。',
    '有待核实。','需继续核实。','稍后再核实。','还没核实报价。','还需核实价格。','这份报价尚未获得确认。',
    '报价核实中。已核实地址。','报价核实中。已确认供应商乙。','报价核实中。已确认收货。','报价核实中。'+a,a+'这份报价还在核实中。',
    '上月供应商甲报价为 300 元。供应商甲本月报价核实中。',
    '这份报价还在核实，运费为30元。','这份报价尚待采购部核实。','该价格尚未签字确认。',
    '供应商甲报价还在核实。供应商乙报价已确认。','该报价待确认。运费已经确认。','报价正在核实。联系人已核实。'
  ])('未定价不能靠摘录发布 %s',note=>{
    const source=a+note
    expect(verify(source,a,order,{excerpt:a})).not.toEqual([])
    expect(verify(link,link,order,{archive:source})).not.toEqual([])
  })
  it.each(['报价已确认。','这份报价已确认，运费正在核实。','报价日期尚在核实。','供应商乙报价核实中。',
    '甲的运费待核实。','供应商乙的报价还在核实，供应商甲的报价已确认。','报价还在核实。该报价现已核实。',
    '该价格仍在核实。甲供应商的报价已经确认。','联系人名单附后。核实中。','这份报价核实中，现已核实。'
  ])('其他字段、供应商或已完成的核实不误伤有效报价 %s',note=>{
    const source=a+note
    expect(verify(source,a,order,{excerpt:a})).toEqual([])
    expect(verify(link,link,order,{archive:source})).toEqual([])
  })
  it('不含金额的核实进度只可按已授权的对象与月份作阶段回报',()=>{
    for (const [text,request] of [['本月报价还在核实。',monthly],['供应商甲本月报价核实中。',order]] as const) {
      expect(verify(text,text,request,{partial:true})).toEqual([])
      expect(verify(text,text,request)).not.toEqual([])
    }
    for (const text of ['供应商乙本月报价核实中。','供应商甲上月报价核实中。','供应商甲本月报价300元，还在核实中。']) {
      expect(verify(text,text,order,{partial:true})).not.toEqual([])
    }
  })
  it('同一成员再次发送相同的金额不能避开核实条件',()=>{
    const first={seq:1,text:a+'这份报价尚在核实。',speakerId:'reader'}
    const repeat={...first,seq:2,text:a}
    const revised=(row:typeof first)=>revisedSources([first,row],quoteScope(order))
    expect(revised(repeat).get(2)?.trim()).toBe('')
    expect(revised({...repeat,text:a+'这份报价已经确认。'}).has(2)).toBe(false)
    expect(revised({...repeat,speakerId:'other'}).has(2)).toBe(false)
  })
  it('单独补发的核实状态同样约束此人随后重复的同价消息',()=>{
    const first={seq:1,text:a,speakerId:'reader'}
    const note={...first,seq:2,text:'这份报价还在核实中。'}
    const repeat={...first,seq:3}
    const read=(row:typeof first)=>revisedSources([first,note,row],quoteScope(order))
    for (const row of [repeat,{...repeat,text:'甲供应商本月报价为 300 元。'}]) {
      const changed=read(row)
      expect(changed.get(1)?.trim()).toBe('')
      expect(changed.get(3)?.trim()).toBe('')
    }
    expect(read({...repeat,text:a+'甲的报价已确认。'}).has(3)).toBe(false)
    expect(read({...repeat,speakerId:'other'}).has(3)).toBe(false)
    expect(read({...repeat,text:b}).has(3)).toBe(false)
    expect(read({...repeat,text:'供应商甲上月报价为 300 元。'}).has(3)).toBe(false)
  })
  it('已撤回、过期或估算的金额不因附加确认而有效',()=>{
    for (const note of ['这份报价已撤回。','这份报价已过期。','该报价仅为估算。']) {
      expect(verify(a+note+'这份报价已确认。',a,order,{excerpt:a})).not.toEqual([])
    }
  })
})
