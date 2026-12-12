import {describe,expect,it} from 'vitest'
import type {EngagementInput} from '../src/core/workspace-engagement.ts'
import {parseEngagement} from '../src/dsh/workspace-engagement.ts'
import {checkClaimLinks,reapplyClaimLinks,withoutClaims} from '../src/dsh/workspace-claim-links.ts'
import {publicationIssues} from '../src/dsh/workspace-publication.ts'

const claim='南区验收通过。'
const context='样本边界止于封闭试验场。'
const other='北区已完成三项实测。'
const link={seq:3,kind:'requires',claim,context}
const source={seq:3,workOrderId:'task',text:claim+context+other,speakerId:'reader',author:'研究员'}
const input:EngagementInput={
  turn:'member',source,messages:[],members:[],pending:[],
  order:{id:'task',title:'测量',promise:'请报告结果',original:'请报告结果'},
}
function read(raw:unknown, data=input, text=claim) {
  return parseEngagement(JSON.stringify({kind:'deliver',text,claimLinks:[raw]}),data)
}
describe('DSH 在已有交接中指出主张依赖',()=>{
  it('限制只约束所关联的结论，完整上下文和无关结论可以独立读回',()=>{
    const decision=read(link)!
    expect(decision.claimLinks).toHaveLength(1)
    expect(JSON.stringify(decision.claimLinks)).not.toContain('试验场')
    const eligible=(text:string)=>checkClaimLinks(decision.claimLinks!,[source],[],text,'测量').issues
    expect(eligible(claim)).not.toEqual([])
    expect(eligible('研究员结论：'+claim)).not.toEqual([])
    expect(eligible(other+claim)).not.toEqual([])
    expect(eligible(claim+context)).toEqual([])
    expect(eligible(other)).toEqual([])
    expect(eligible(context+claim)).not.toEqual([])
  })
  it('保留原有的主体、否定与单据授权检查，模型关系只能增加约束',()=>{
    for (const wrong of [{seq:4},{claim:'结论相反。'},{kind:'verified'},{context:'我已核实。'},{file:'不存在'},{pass:true}]) {
      expect(read({...link,...wrong})).toBeUndefined()
    }
    for (const row of [{workOrderId:'other'},{speakerId:'owner'},{speakerId:'host'}]) {
      expect(read(link,{...input,source:{...source,...row}})).toBeUndefined()
    }
    const decision=read(link,input,'南区验收未通过。')!
    expect(publicationIssues(decision,source.text,source.text,[],[source.text])).not.toEqual([])
    expect(checkClaimLinks(decision.claimLinks!,[],[],claim,'测量').issues).not.toEqual([])
  })
  it('去掉撤回内容后，仍能引用正确的新结论，不能借引文重放撤回项',()=>{
    const changed={...source,text:claim+'那行判定请划掉。'+other}
    const links=read({...link,kind:'withdrawn',context:'那行判定请划掉。'},{...input,source:changed})!.claimLinks!
    const frozen=JSON.parse(JSON.stringify(links))
    const verdict=checkClaimLinks(frozen,[changed],[],claim,'测量')
    expect(verdict.issues).not.toEqual([])
    // A withdrawal cannot become valid by printing the withdrawal with it.
    expect(checkClaimLinks(frozen,[changed],[],changed.text,'测量').issues).not.toEqual([])
    expect(withoutClaims(changed.text,verdict.excluded).trim()).toBe('那行判定请划掉。'+other)
    expect(checkClaimLinks(frozen,[changed],[],other,'测量').issues).toEqual([])
    expect(checkClaimLinks(frozen,[source],[],other,'测量').issues).not.toEqual([])
  })
  it('重新定位归档内的历史值，不信预览中的断句、同名附件或另一条消息',()=>{
    const content='## 第一轮现场采集\n超时率为8%。\n## 复测\n超时率为7%。'
    const data={...input,source:{...source,attachments:[{label:'表',excerpt:content}]}}
    const raw={seq:3,kind:'historical',claim:'超时率为8%。',context:'第一轮现场采集',file:'表'}
    const links=read(raw,data)!.claimLinks!
    const file={seq:3,label:'表',name:'表.md',content}
    const verdict=checkClaimLinks(links,[source],[file],'详见报告。','测量')
    expect(verdict.issues).toEqual([])
    expect(withoutClaims(content,verdict.excluded)).not.toContain('8%')
    expect(withoutClaims(content,verdict.excluded)).toContain('7%')
    for (const files of [[file,file],[{...file,seq:4}],[{...file,content:'超时率为8%。'}]]) {
      expect(checkClaimLinks(links,[source],files,claim,'测量').issues).not.toEqual([])
    }
  })
})

it('附件的同名标题不会改变撤回与限定关系，隐藏注释不移动归档中的字节位置',()=>{
  const text='# 核查\n<!-- 说明 -->\n'+claim+context
  const data={...input,source:{...source,attachments:[{label:'核查',excerpt:text}]}}
  const file={seq:3,label:'核查',name:'核查.md',content:text}
  for (const kind of ['withdrawn','requires']) {
    const links=read({...link,kind,file:'核查'},data)!.claimLinks!
    const check=checkClaimLinks(links,[source],[file],claim,'测量')
    expect(check.issues).not.toEqual([])
    if (kind==='withdrawn') expect(withoutClaims(text,check.excluded)).toBe('# 核查\n<!-- 说明 -->\n\n'+context)
  }
})
it('撤回小节不能作为有效结论摘出',()=>{
  for (const label of ['撤回','已撤回','作废','retraction']) {
    const text='## '+label+'\n'+claim
    expect(publicationIssues({kind:'deliver',text:claim},claim,text,[],[])).not.toEqual([])
  }
})

it('两项限制不能都被移动到第二项的结论后面',()=>{
  const b={...link,claim:'北区验收通过。',context:'样本边界止于开放试验场。'}
  const text=claim+context+b.claim+b.context
  const row={...source,text}
  const links=parseEngagement(JSON.stringify({kind:'deliver',text,claimLinks:[link,b]}),{...input,source:row})!.claimLinks!
  const check=(value:string)=>checkClaimLinks(links,[row],[],value,'测量').issues
  expect(check(claim+b.claim+context+b.context)).not.toEqual([])
  expect(check(b.claim+b.context+claim+context)).toEqual([])
})
it('署名与来源一致时另一位成员撤回同文不影响独立的原话',()=>{
  const otherAuthor={...source,seq:6,author:'钱工'}
  const links=read({...link,kind:'withdrawn',seq:6},{...input,messages:[otherAuthor]})!.claimLinks!
  const check=(author:string)=>checkClaimLinks(links,[source,otherAuthor],[],author+'结论：'+claim,'测量').issues
  expect(check(source.author)).toEqual([])
  expect(check('钱工')).not.toEqual([])
})

describe('退回补交时保留已核实的来源关系',()=>{
  it('同一内容换消息序号或重复提议不丢失限制，也不传播给其他成员或修改后的原文',()=>{
    const first=read(link)!.claimLinks!
    const constraints=checkClaimLinks(first,[source],[],claim,'测量').constraints
    expect(constraints).toHaveLength(1)
    expect(JSON.stringify(constraints)).not.toContain('试验场')
    const retry={...source,seq:7,text:source.text+'\r\n'}
    const expected={...first[0]!,seq:7}
    for (const proposed of [[],[expected]]) {
      expect(reapplyClaimLinks(proposed,constraints,[retry],[])).toEqual([expected])
    }
    expect(reapplyClaimLinks([],constraints,[{...retry,speakerId:'other'}],[])).toEqual([])
    expect(reapplyClaimLinks([],constraints,[{...retry,text:other}],[])).toEqual([])
    expect(checkClaimLinks(first,[{...source,text:claim}],[],claim,'测量').constraints).toEqual([])
  })

  it('相同附件换标签后按实际内容重新定位，不读同名工作副本',()=>{
    const original={seq:3,label:'初稿',name:'初稿.md',content:source.text}
    const data={...input,source:{...source,attachments:[{label:'初稿',excerpt:source.text}]}}
    const first=read({...link,file:'初稿'},data)!.claimLinks!
    const {constraints}=checkClaimLinks(first,[source],[original],claim,'测量')
    const next={...original,label:'新稿',name:'新稿.md',seq:8}
    const reader={...source,seq:8}
    const effective=reapplyClaimLinks([],constraints,[reader],[next])
    expect(effective).toHaveLength(1)
    expect(checkClaimLinks(effective,[reader],[next],claim,'测量').issues).not.toEqual([])
    expect(checkClaimLinks(effective,[reader],[next],claim+context,'测量').issues).toEqual([])
    expect(reapplyClaimLinks([],constraints,[reader],[{...next,content:other}])).toEqual([])
  })
})

it('相同结论无署名时按已核实的引文归属，未选择来源时仍保留撤回限制',()=>{
  const changed={...source,author:'钱工',text:claim+'那行判定请划掉。'}
  const otherAuthor={...source,seq:5,speakerId:'other',author:'赵工',text:claim}
  const rows=[changed,otherAuthor]
  const first=read({...link,kind:'withdrawn',context:'那行判定请划掉。'},{...input,source:changed})!.claimLinks!
  const {constraints}=checkClaimLinks(first,[changed],[],claim,'测量')
  const links=reapplyClaimLinks([],constraints,rows,[])
  const check=(...seqs:number[])=>checkClaimLinks(links,rows,[],claim,'测量',seqs.length ? new Set(seqs) : undefined).issues
  expect(check(5)).toEqual([])
  expect(check(3)).not.toEqual([])
  expect(check(3,5)).not.toEqual([])
  expect(check()).not.toEqual([])
})

describe('补交按原句归属重定位',()=>{
  const scope='样本边界止于封闭试验场。'
  function mark(text:string,kind:'withdrawn'|'requires'|'historical',qualifier=scope,file?:string) {
    const message={...source,text,...file && {attachments:[{label:file,excerpt:text}]}}
    const relation=read({...link,kind,context:qualifier,...file && {file}}, {...input,source:message})!.claimLinks!
    const row=(value:string,seq:number,author:string)=>({...message,seq,text:file?'文件':value,speakerId:author})
    const files=(content:string,seq:number,name=file)=>name ? [{seq,content,name:name+'.md',label:name}] : []
    const outcome=checkClaimLinks(relation,[row(text,3,'reader')],files(text,3),claim,'测试')
    expect(outcome.constraints).toHaveLength(1)
    const prior=JSON.parse(JSON.stringify(outcome.constraints))
    expect(JSON.stringify(prior)).not.toContain('南区')
    return (next:string,shown:string,actor='reader',name=file)=>{
      const sources=[row(next,7,actor)],documents=files(next,7,name)
      const links=reapplyClaimLinks([],prior,sources,documents)
      return checkClaimLinks(links,sources,documents,shown,'测试')
    }
  }
  it.each(['\n','\n\n','\r\n',''])('换行或追加不解除限制 %j',eol=>{
    const retry=mark(claim+scope,'requires')
    const next=claim+eol+scope+other
    expect(retry(next,claim).issues).not.toEqual([])
    expect(retry(next,claim+scope).issues).toEqual([])
    expect(retry(next,other).issues).toEqual([])
    expect(retry(next,claim,'separate').issues).toEqual([])
  })
  it('撤回后的同文在旧对象被拦，另一对象可单独交付',()=>{
    const label='那行判定请划掉。'
    const section='- 甲方案\n  - '
    const retry=mark(section+claim+label,'withdrawn',label)
    const next=section+claim+'\n  - '+label+'\n- 乙方案\n  - '+claim
    expect(retry(next,section+claim).issues).not.toEqual([])
    expect(retry(next,'- 乙方案\n  - '+claim).issues).toEqual([])
    expect(retry(next,'- 乙方案\n  - '+claim).excluded).toHaveLength(1)
    expect(retry('- 乙方案\n  - '+claim+label, '- 乙方案\n  - '+claim).excluded).toHaveLength(0)
  })
  it('同一主体的定位冲突不能放行原句，不要求独立结论一起返工',()=>{
    const retry=mark(claim+scope,'requires')
    for (const next of [claim+claim+scope+other,claim+scope+scope+other,claim+other]) {
      expect(retry(next,claim).issues).not.toEqual([])
      expect(retry(next,other).issues).toEqual([])
    }
  })
  it('历史数据与本期数据字面相同时仅剔除原章节，不污染另一个文件',()=>{
    const prior='## 首批试车\n'
    const retry=mark(prior+claim,'historical','首批试车','现场')
    const next=prior+'\n'+claim+'\n## 本期\n'+claim
    const result=retry(next,'详见报告。')
    expect(result.issues).toEqual([])
    expect(withoutClaims(next,result.excluded)).toBe(prior+'\n\n\n## 本期\n'+claim)
    expect(retry(next,'详见报告。','reader','另一个').excluded).toHaveLength(0)
  })
})

describe('重定位与发布用相同的主体和表述等价规则',()=>{
  const note='那行判定请划掉。'
  const changed={...source,text:claim+note}
  const original=read({...link,kind:'withdrawn',context:note},{...input,source:changed})!.claimLinks!
  const {constraints}=checkClaimLinks(original,[changed],[],claim,'测量')
  it.each(['## 结论\n'+claim,'## 结果\n'+claim,'南区 验收通过。','**南区验收通过**。'])('相同事实的标题和排版不能恢复撤回的结论 %s',edit=>{
    const next={...changed,seq:8,text:edit+note+other}
    const again=reapplyClaimLinks([],constraints,[next],[])
    expect(checkClaimLinks(again,[next],[],claim,'测量').issues).not.toEqual([])
    expect(checkClaimLinks(again,[next],[],other,'测量').issues).toEqual([])
  })
  it.each(['超时率为8%。','超时率为 8.0%。','**超时率**为 8%。'])('历史值只改等价表述仍须剔除 %s',edit=>{
    const heading='首批试车',value='超时率为 8%。'
    const raw='## '+heading+'\n'+value
    const doc={seq:source.seq,label:'现场',name:'现场.md',content:raw}
    const decision=read({...link,file:'现场',kind:'historical',claim:value,context:heading},{...input,
      source:{...source,attachments:[{label:doc.label,excerpt:raw}]}})!
    const prior=checkClaimLinks(decision.claimLinks!,[source],[doc],claim,'测量').constraints
    const next={...doc,content:'## '+heading+'\n'+edit+'\n## 本期\n'+value}
    const links=reapplyClaimLinks([],prior,[source],[next])
    const {excluded}=checkClaimLinks(links,[source],[next],'详见报告。','测量')
    expect(withoutClaims(next.content,excluded)).toBe('## '+heading+'\n\n\n## 本期\n'+value)
  })
  it('附件撤回只约束原来源，另一位成员的独立证据必须明确指向同一结论',()=>{
    const doc={seq:source.seq,label:'现场',name:'现场.md',content:claim+note}
    const decision=read({...link,file:'现场',kind:'withdrawn',context:note},{...input,
      source:{...source,attachments:[{label:doc.label,excerpt:doc.content}]}})!
    const second={...source,speakerId:'another',author:'乙',seq:7,text:claim+other}
    const inspect=(quote:string)=>checkClaimLinks(decision.claimLinks!,[source,second],[doc],claim,'测量',
      new Set([7]),[{seq:7,quote,kind:'conclusion'}]).issues
    expect(inspect(other)).not.toEqual([])
    expect(inspect(claim)).toEqual([])
  })
})

describe('在原交接中提议单项报价的确认状态',()=>{
  const amount='甲供应商本月报价为300元。'
  const note='这份报价还差采购部的最后一道手续。'
  const yes='甲供应商的报价已确认。'
  function withStatus(context=note,kind='pending',tail='') {
    const row={...source,text:amount+context+tail}
    const links=read({seq:3,claim:amount,context,kind},{...input,source:row},amount)!.claimLinks!
    return checkClaimLinks(links,[row],[],amount,'比价')
  }
  it('缺少状态词时接受同一金额的后文限制，不能通过省略附注撤销',()=>{
    const first=withStatus()
    expect(first.issues.join()).toContain('报价')
    expect(first.excluded).toHaveLength(1)
    expect(first.constraints).toHaveLength(1)
    for (const text of [amount,amount+note,amount+'乙的报价已经确认。',amount+'运费已确认。',
      amount+'乙的本月报价为300元。'+note,'供应商甲本月报价为300.00元。',amount+yes]) {
      const row={...source,text,seq:4}
      const links=reapplyClaimLinks([],first.constraints,[row],[],'比价')
      const next=checkClaimLinks(links,[row],[],amount,'比价')
      expect(next.excluded,text).toHaveLength(text.endsWith(yes)?0:1)
    }
  })
  it.each([
    ['300.5元','人民币300.50元',true],['人民币300.5元','人民币300.7元',false],
    ['CNY1,300.50','1300.5元',true],['300.50元','300.50美元',false],
    ['人民币300万元','人民币300元',false],['人民币300.5元','300元',false],
  ] as const)('补交金额按完整精确值与币种匹配 %s → %s',(before,after,same)=>{
    const first=amount.replace('300元',before),last=amount.replace('300元',after)
    const row={...source,text:first+note}
    const links=read({seq:3,kind:'pending',claim:first,context:note},{...input,source:row},first)!.claimLinks!
    const initial=checkClaimLinks(links,[row],[],first,'比价')
    expect(initial.constraints).toHaveLength(1)
    const changed={...row,seq:4,text:last}
    const retry=reapplyClaimLinks([],initial.constraints,[changed],[],'比价')
    expect(checkClaimLinks(retry,[changed],[],last,'比价').excluded).toHaveLength(same ? 1 : 0)
  })
  it.each(['乙供应商报价核实中。','运费待核实。','该报价的日期尚在核实。',yes])('无关或相反的状态不能新增限制 %s',context=>{
    expect(withStatus(context)).toEqual({issues:[],excluded:[],constraints:[]})
  })
  it('同一对象有后续确认可以解除限制，模型的标签本身不提供证明',()=>{
    expect(withStatus(note,'pending',yes).excluded).toEqual([])
    expect(withStatus('该报价尚待确认。','confirmed')).toEqual({issues:[],excluded:[],constraints:[]})
  })
})
