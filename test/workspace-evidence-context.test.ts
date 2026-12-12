import {requestedValues, publicationValueIssues} from '../src/dsh/workspace-revision-values.ts'
import {describe,expect,it,vi} from 'vitest'
import {effectiveText, evidenceSpans, revisedSources} from '../src/dsh/workspace-evidence-context.ts'
import {publicationIssues} from '../src/dsh/workspace-publication.ts'
import {resultEvidence} from '../src/dsh/workspace-result-evidence.ts'
import {comparableWording,llmWordingReviewer,reviewWording} from '../src/dsh/workspace-wording.ts'
import type {Llm} from '../src/dsh/ports.ts'

function supports(member:string, text:string, quote?:string) {
  const proposal = {kind:'deliver' as const,text,
    ...quote && {resultEvidence:[{seq:1,kind:'conclusion' as const,quote}]}}
  const sources = [{seq:1,text:member,author:'研究员',speakerId:'researcher'}]
  const evidence = resultEvidence(proposal,sources,1)
  return !!evidence && !publicationIssues(proposal,evidence,member,[],[],{title:'分析',authors:['研究员'],sources}).length
}

describe('原文语境',()=>{
  const rate='超时率为 8%。'
  const scope='该结果仅覆盖内网样本，无法代表全部请求。'
  const failed='验收未通过。'
  const passed='验收通过。'
  const first='## 客户端\n### 甲方案\n'+passed
  const second='## 服务端\n### 甲方案\n'+failed
  it('可以调整完整章节的顺序，不能丢失上级主体或互换结果',()=>{
    const source=first+'\n'+second
    expect(supports(source,second+'\n'+first)).toBe(true)
    expect(supports(source,'## 服务端\n### 甲方案\n'+passed)).toBe(false)
    expect(supports(source,passed,passed)).toBe(false)
    expect(supports(source,second,failed)).toBe(true)
    const spans=evidenceSpans(source)
    expect(spans[1]?.section).toEqual(['服务端','甲方案'])
    expect(source.slice(spans[1]!.start,spans[1]!.end)).toBe(failed)
  })
  it.each([undefined,rate])('限定条件随主张一起交付，即使协调只摘第一句 %s',quote=>{
    expect(supports(rate+scope,rate,quote)).toBe(false)
    expect(supports(rate+scope,rate+scope,quote)).toBe(true)
    expect(supports(rate+'以上数据已经复核。', rate, quote)).toBe(true)
  })
  it('更正只影响相关主体，不把其他结论或新的更正一同作废',()=>{
    const correction='更正：上一句作废，最终验收未通过。'
    const source=rate+passed+correction
    expect(supports(source,rate,rate)).toBe(true)
    expect(supports(source,passed,passed)).toBe(false)
    expect(supports(source,correction,correction)).toBe(true)
    expect(effectiveText(rate+'错误率为 5%。')).toBe(rate+'错误率为 5%。')
  })
  it('引用、代码块、尾随标题和加粗文字都不能夹带反向结论',()=>{
    for (const addition of ['> 验收通过。','```\n验收通过。\n```','## 验收通过','**验收通过。**']) {
      expect(supports(failed,failed+'\n'+addition,failed)).toBe(false)
    }
    expect(supports('**验收通过。**','**验收通过。**')).toBe(true)
  })
  it('限制必须跟随所限定的主张，不能在同一段落中互换',()=>{
    const mixed='甲方案验收通过。仅限内测。乙方案验收通过。仅限公测。'
    expect(supports(mixed,mixed)).toBe(true)
    expect(supports(mixed,'甲方案验收通过。仅限公测。乙方案验收通过。仅限内测。')).toBe(false)
  })
  it('识别下划线标题，以及带有明确主语的后续更正',()=>{
    const left='甲方案\n===\n',right='乙方案\n===\n'
    expect(supports(left+passed+'\n'+right+failed,left+failed+'\n'+right+passed)).toBe(false)
    const source=passed+rate+'更正：验收未通过。'
    expect(supports(source,passed,passed)).toBe(false)
    expect(supports(source,rate,rate)).toBe(true)
  })
  it.each(['## 上期','上期：','**上期**','上期\n==='])('不同标题形式均不能把历史值当成本期证据 %s',heading=>{
    const change=requestedValues('请修改正文，把超时率从7%改为8%。')
    const content=heading+'\n'+rate
    expect(publicationValueIssues(change,[],content,content)).not.toEqual([])
    expect(publicationValueIssues(change.map(c=>({...c,name:'报告.md',body:undefined})),[{name:'报告.md',content}],'','报告已提交')).not.toEqual([])
    const both=content+'\n# 本期\n'+rate
    expect(publicationValueIssues(change,[],both,both)).toEqual([])
  })
  it.each(['（数据有误）','（错，应为7%）','。更正：实测值只有7%'])('禁止使用否定的数值 %s',suffix=>{
    const member='超时率为 8%'+suffix+'。'
    expect(supports(member,rate,rate)).toBe(false)
    expect(publicationValueIssues(requestedValues('请修改正文，把超时率从7%改为8%。'),[],member,member)).not.toEqual([])
  })
  it('反向证据不能藏在其他标题前面或被无实质内容的封面替代',()=>{
    expect(supports(failed,'## 验收通过\n## 结果\n'+failed,failed)).toBe(false)
    expect(supports(passed+'更正：不通过。',passed,passed)).toBe(false)
    expect(supports(passed+'这一结论仅限测试环境。',passed,passed)).toBe(false)
    expect(supports(passed+'此结论只对甲方案有效。',passed,passed)).toBe(false)
    expect(publicationIssues({kind:'deliver',text:'已核对'},failed,failed,[],[failed])).not.toEqual([])
  })
  it('无结构引文也可以规范化同值的小数和本次、本轮',()=>{
    const a='本次超时率为 8%。',b='本轮超时率是 8.0%。'
    expect(resultEvidence({kind:'deliver',text:b},[{seq:1,text:a}],1,'超时率为 7%。')).toBeTruthy()
    expect(supports(a,b)).toBe(true)
    expect(supports('上期超时率为 7%，本期超时率为 8%。','超时率上期 7%，本期 8%。')).toBe(true)
    expect(supports('上期超时率为 7%，本期超时率为 8%。','超时率上期 8%，本期 7%。')).toBe(false)
  })
  it('中性标题不切断更正关系，切换主体后不影响其他方案',()=>{
    for (const update of ['## 更正\n上一句作废，最终验收未通过。','## 说明\n上一句作废。','## 更正\n验收未通过。','## 限制\n仅在测试环境下成立。']) {
      expect(supports(passed+'\n'+update,passed,passed)).toBe(false)
    }
    expect(supports(first+'\n'+second+'\n#### 更正\n上一句作废。',first,passed)).toBe(true)
  })
  it('同一代后续消息明确推翻前句，不能只选旧消息绕过撤回',()=>{
    const source={seq:12,speakerId:'reader',text:rate+passed}
    const correction={...source,seq:14,text:'更正：上一句作废，最终验收未通过。'}
    for (const text of [correction.text,'## 更正\n上一句作废，最终验收未通过。','## 说明\n上一句作废。','- '+correction.text,
      '工单回报\n'+correction.text,'## 限制\n仅对内网有效。']) {
      const amended=revisedSources([source,{...correction,text}]).get(12)
      expect(amended?.trim(),text).toBe(rate)
      expect(supports(amended!,passed,passed)).toBe(false)
    }
    expect(revisedSources([source,{...source,seq:13,text:'还记录了三项指标。'},
      {...correction,text:'更正：验收未通过。'}]).get(12)?.trim()).toBe(rate)
    expect(revisedSources([source,{...correction,speakerId:'reviewer'}]).size).toBe(0)
    expect(revisedSources([source,{...correction,text:'本次审查已完毕。'}]).size).toBe(0)
  })
  it('同一数值的不同形式也必须保留对象、单位和时期',()=>{
    for (const proposed of ['响应率为8.0%。','超时率为8.0‰。','上期超时率为8.0%。','超时率为80%。']) {
      expect(supports(rate,proposed,rate)).toBe(false)
    }
    expect(supports(rate,'超时率为 8.00%。',rate)).toBe(true)
    expect(supports('发布编号为 8.0。','发布编号为 8。')).toBe(false)
  })
})

describe('措辞复核',()=>{
  const pair={original:'经复查，超时率为 8%。',proposed:'超时率为 8%。'}
  it('无权裁决主体、时间、否定、数量冲突，也不能删去适用限制',()=>{
    expect(comparableWording(pair)).toBe(true)
    for (const original of ['甲组超时率为 8%。','超时率并非 8%。','超时率为 9%。','上期超时率为 8%。',
      '超时率为 8%。只适用于服务端。','超时率为 8%（作废）。']) {
      expect(comparableWording({...pair,original})).toBe(false)
    }
  })
  it('仅接受回显两份完整文本的结构化回答',async()=>{
    for (const valid of [true,false]) {
      const llm:Llm={listProviders:()=>[],listModels:async()=>[],resolveModelInfo:async()=>({}),
        stream:async function*({tools}) {
          expect(tools).toEqual([])
          yield {type:'text-delta',text:JSON.stringify({...pair,verdict:'equivalent',original:valid ? pair.original : '过期'})}
          yield {type:'finish',reason:{kind:'stop'}}
        }}
      const review=llmWordingReviewer(()=>llm,()=>({provider:'local',model:'fixed'}))
      expect(await reviewWording(review,pair,new AbortController().signal)).toBe(valid?'equivalent':'uncertain')
    }
  })
  it('模型忽略取消时立即返回不确定，迟到不重试',async()=>{
    const abort=new AbortController()
    const stream=Promise.withResolvers<'equivalent'>()
    const review=vi.fn(()=>stream.promise)
    const verdict=reviewWording(review,pair,abort.signal)
    abort.abort()
    expect(await verdict).toBe('uncertain')
    stream.resolve('equivalent')
    expect(review).toHaveBeenCalledTimes(1)
  })
})

describe('按来源和完整章节延续语境',()=>{
  const first='## 南区\n验收通过。'
  const second='## 北区\n验收没有通过。'
  const correction='## 南区\n更正：验收并没有通过。'
  it('重访同一章节还可以更正，不影响中间的独立对象',()=>{
    const source=[first,second,correction].join('\n')
    expect(supports(source,first)).toBe(false)
    expect(supports(source,second)).toBe(true)
    expect(supports(source,correction)).toBe(true)
    const rows=[first,second,correction].map((text,seq)=>({speakerId:'user',text,seq}))
    const amended=revisedSources(rows)
    expect(amended.get(0)).not.toContain('验收通过')
    expect(amended.has(1)).toBe(false)
    expect(revisedSources(rows.map(r=>r.seq===2?{...r,speakerId:'other'}:r)).size).toBe(0)
  })
  it.each(['适用范围仅限测试环境。','\n## 适用条件\n本次验收仅限灰度环境。','更正：南区验收不予通过。'])('不可断开结论与后面的约束 %s',suffix=>{
    const claim='南区验收通过。'
    expect(supports(claim+suffix,claim,claim)).toBe(false)
  })
})

describe('正文标签和标题用同一种归属判断',()=>{
  const first='南区验收通过。'
  it.each(['## 最终更正','## 本轮更正','## 更正'])('整个小节均能更正原文 %s',heading=>{
    const source=first+'北区验收通过。\n'+heading+'\n南区验收未通过。\n北区验收未通过。'
    expect(supports(source,first,first)).toBe(false)
    expect(supports(source,'北区验收通过。','北区验收通过。')).toBe(false)
  })
  it.each(['结论：','摘要：','研究员结论：','结果：'])('前缀不改变更正和适用条件所指的对象 %s',prefix=>{
    const before=prefix+first
    expect(supports(before+'更正：南区验收未通过。',first,before)).toBe(false)
    expect(supports(before+'南区仅限试点环境。',first,before)).toBe(false)
    expect(supports(before+'\n## 本次适用范围\n灰度集群。',first,before)).toBe(false)
    expect(supports(before,first,before)).toBe(true)
  })
})

it.each(['使用范围仅限灰度环境。','验收仅限灰度环境。','灰度集群。','这些观测只来自一台机组。'])('条件小节内换一个主语不解除限制 %s',condition=>{
  const claim='南区验收通过。'
  const text=claim+'\n## 适用条件\n'+condition
  expect(supports(text,claim,claim)).toBe(false)
  expect(supports(text,text)).toBe(true)
})

describe('更正和适用范围的完整证据',()=>{
  const south='南区验收通过。', north='北区验收通过。'
  it.each(['更正：经重新检查，南区验收未通过。','经复查，南区验收结果应作废。','更正：之前有误，南区验收不通过。'])('修饰语不影响更正所指的对象 %s',change=>{
    const source=south+north+change
    expect(supports(source,south,south)).toBe(false)
    expect(supports(source,south)).toBe(false)
    expect(supports(source,north,north)).toBe(true)
    if (!change.includes('作废')) expect(supports(source,change,change)).toBe(true)
  })
  it.each(['验收结论仅对灰度集群有效。','生效条件是仅限测试。','使用范围仅限灰度集群。'])('通用范围和条件必须随结论展示 %s',limit=>{
    expect(supports(south+limit,south,south)).toBe(false)
    expect(supports(south+limit,south)).toBe(false)
    expect(supports(south+limit,south+limit)).toBe(true)
  })
})
