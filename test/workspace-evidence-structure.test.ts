import {describe,expect,it} from 'vitest'
import {effectiveText,evidenceSpans,revisedSources} from '../src/dsh/workspace-evidence-context.ts'
import {publicationIssues} from '../src/dsh/workspace-publication.ts'
import {resultEvidence} from '../src/dsh/workspace-result-evidence.ts'
import {requestedValues,publicationValueIssues} from '../src/dsh/workspace-revision-values.ts'

function supports(member:string, text:string, quote?:string) {
  const proposal = {kind:'deliver' as const,text,
    ...quote && {resultEvidence:[{seq:1,kind:'conclusion' as const,quote}]}}
  const sources = [{seq:1,text:member}]
  const evidence = resultEvidence(proposal,sources,1)
  return !!evidence && !publicationIssues(proposal,evidence,member,[],[],{title:'分析',authors:['研究员'],sources}).length
}

const passed='验收通过。', failed='验收未通过。'
const metric='超时率为 8%。', previous='超时率为 7%。'
const verdicts=(first:string,second:string)=>first+'\n'+second
const make = (left:string,right:string) => (a:string,b:string) => verdicts(left+a,right+b)

describe('标题和列表绑定所属对象',()=>{
  it.each([
    ['A01 / A02','## 甲方案\n','## 乙方案\n'],
    ['A03 / A04','1. 甲方案\n   ','2. 乙方案\n   '],
    ['A05 / A06','- 甲方案\n  - ','- 乙方案\n  - '],
    ['内嵌有序项','- **甲方案**\n  1. ','- **乙方案**\n  1. '],
    ['三级列表','1) 客户端\n   * 甲方案\n     + ','2) 服务端\n   * 甲方案\n     + '],
    ['同一设备的不同场地','* 西院\n  * 三号机组\n    * ','* 东院\n  * 三号机组\n    * '],
    ['机房编号','## 11 号机房\n','## 12 号机房\n'],
    ['英文','+ **Plan Alpha**\n  - ','+ **Plan Beta**\n  - '],
  ])('整组移动可交付，互换子项不能交付 %s',(_label,left,right)=>{
    const format=make(left,right)
    const original=format(passed,failed)
    expect(supports(original,original)).toBe(true)
    expect(supports(original,format(failed,passed))).toBe(false)
    expect(supports(original,verdicts(right+failed,left+passed))).toBe(true)
    expect(supports(original,passed,passed)).toBe(false)
    expect(supports(original,left+passed,passed)).toBe(true)
  })
  it('允许同级节点重新编号和更改列表标记',()=>{
    const a='1. 甲方案\n   - '+passed+'\n2. 乙方案\n   - '+failed
    const b='1. 乙方案\n   - '+failed+'\n2. 甲方案\n   - '+passed
    expect(supports(a,b)).toBe(true)
    expect(supports(a,'## 乙方案\n'+failed+'\n## 甲方案\n'+passed)).toBe(true)
  })
  it('嵌套层次、标点、原始 UTF-16 索引和 CRLF 都可追溯',()=>{
    const source='## 📦 产品 v2.1\r\n- 甲方案\r\n  1. 服务端\r\n     - '+passed+'\r\n  2. 客户端\r\n     - '+failed
    const spans=evidenceSpans(source)
    expect(spans.map(s=>s.section)).toEqual([['📦 产品 v2.1','甲方案','服务端'],['📦 产品 v2.1','甲方案','客户端']])
    expect(spans.map(s=>source.slice(s.start,s.end))).toEqual([passed,failed])
  })
  it('不能将含产品编号和版本号的对象合并',()=>{
    for (const [left,right] of [['产品 1.0','产品 2.0'],['1.2.3','1.2.4'],['v1. 甲方案','v2. 甲方案'],['1号产品','2号产品']] as const) {
      const format=make('## '+left+'\n','## '+right+'\n')
      expect(supports(format(passed,failed),format(failed,passed))).toBe(false)
    }
  })
  it('同一作者在下一条消息中重复原章节后更正，只撤回同一对象',()=>{
    const source={seq:1,speakerId:'owner',text:'- 西院\n  - 机组 A\n    - '+passed}
    const correct=(site:string)=>revisedSources([source,{...source,seq:2,text:'## '+site+'\n### 机组 A\n更正：验收未通过。'}])
    expect(correct('西院').get(1)).not.toBeUndefined()
    expect(correct('东院').size).toBe(0)
  })
  it('限制与跨消息更正保持归属',()=>{
    const scope='仅限测试环境。'
    const source='- 甲方案\n  - '+passed+'\n  - '+scope+'\n- 乙方案\n  - '+failed
    expect(evidenceSpans(source).find(s=>s.text===passed.slice(0,-1))?.limits).toEqual(['仅限测试环境'])
    expect(supports(source,'- 甲方案\n  - '+passed,passed)).toBe(false)
    const amended=revisedSources([{seq:1,speakerId:'owner',text:source},
      {seq:2,speakerId:'owner',text:'更正：上一句作废。'}]).get(1)
    expect(amended).toContain(passed)
    expect(amended).not.toContain(failed)
  })
})

describe('标题和段落编号不改变数据所属时期',()=>{
  const change=requestedValues('请修改报告.md，把超时率从7%改为8%。')
  function verified(content:string) {
    return publicationValueIssues(change,[{name:'报告.md',content}],'','报告已提交').length===0
  }
  it.each(['### （一）旧值','**2) 上月**','## 上期','## 1. 上期','## 一、历史数据','## （一）历史数据','### 1) Previous period','## 2. Historical data','1. 上期','一、历史数据','1. **上期**','- 上期\n  - 统计结果'])('E01、E02、E05 历史数据不能证明本期 %s',heading=>{
    const source=heading+'\n'+metric
    expect(effectiveText(source,true)).not.toContain(metric)
    expect(verified(source)).toBe(false)
  })
  it('E03、E04 有明确本期数据的对照可交付',()=>{
    expect(verified('## 1. 本期\n'+metric)).toBe(true)
    for (const [past,now] of [['### （一）旧值','### （二）本期'],['**2) 上月**','**3) 本月**'],['## 1. 上期','## 2. 本期'],['一、历史数据','二、本期数据'],['1. Previous period','2. Current period'],['- 上期','- 本期']]) {
      expect(verified(past+'\n  '+previous+'\n'+now+'\n  '+metric)).toBe(true)
      expect(verified(past+'\n  '+metric+'\n'+now+'\n  '+previous)).toBe(false)
    }
  })
  it.each(['1. 上期：','（一）历史数据：','- **上月**：','3) Previous period: '])('同行的历史标签仍然保留时期 %s',label=>{
    expect(verified(label+metric)).toBe(false)
    expect(verified(label+previous+'\n2. 本期：'+metric)).toBe(true)
  })
  it('E06 其他结论的限制不能跨主张附着',()=>{
    const content=metric+'\n'+passed+'仅限测试环境。'
    expect(publicationIssues({kind:'deliver',text:metric},undefined,'',[{name:'报告.md',version:'1',images:[],content}],[])).toEqual([])
  })
})
