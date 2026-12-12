import {groundedProposal} from '../src/dsh/workspace-agreement-model.ts'
import {describe,expect,it} from 'vitest'
import {comparisonIssues,planComparison} from '../src/dsh/workspace-comparison.ts'
import {revisionIntent} from '../src/dsh/workspace-revision.ts'
import type {Comparison} from '../src/core/workspace-comparison.ts'

const clock = {at:'2026-12-31T15:59:00Z',timeZone:'Asia/Shanghai'}
const plan = (text:string,prior?:Comparison,stamp=clock,version=prior?2:1) =>
  planComparison(text,prior,version,stamp)
const first = '比较 A、B、C，每家一张实测截图。'
const doc = (content:string) => ({content,format:'markdown' as const,media:['a','b','c','d'].map(id=>({href:id+'.png',id,type:'image/png' as const}))})
const rows = '## A\n![截图](a.png)\n## B\n![截图](b.png)\n## C\n![截图](c.png)'

describe('逐对象比较约定',()=>{
  it('不从普通增补材料或无关数量猜测比较对象',()=>{
    for (const text of ['新增图表和说明。','追加报告和摘要。','合计两家。','增加甲和乙。']) expect(plan(text)).toBeUndefined()
  })
  it('读者可提议另一种表达，但对象、操作和原文位置必须同时匹配',()=>{
    const initial=plan(first)!
    const text='把 D 也纳入比较'
    const hint={operation:'append' as const,subjects:['D'],start:0,end:text.length}
    expect(groundedProposal(text,{intent:'revise',quote:text,comparison:hint})?.comparison).toEqual(hint)
    expect(planComparison(text,initial,2,clock,hint)?.subjects.at(-1)?.name).toBe('D')
    for (const wrong of [{...hint,start:1},{...hint,subjects:['B']},{...hint,operation:'set' as const}]) {
      expect(planComparison(text,initial,2,clock,wrong)).toEqual(initial)
    }
    expect(planComparison('同事说，'+text,initial,2,clock,{...hint,start:4,end:4+text.length})).toEqual(initial)
  })
  it('预算约束随对象数量重新核算，不把最低成本当授权',()=>{
    const first=plan('比较两家，每家最低成本 50 元，预算上限 100 元。')!
    expect(first.pending.budget).toBeUndefined()
    const more=plan('改看三家。',first)!
    expect(more.pending.budget).toContain('2 家')
    expect(plan('改看两家。',more,clock,3)?.pending.budget).toBeUndefined()
  })
  it('未点名对象也需要逐家分列',()=>{
    const initial=plan('比较两家，每家一张图。')!
    expect(comparisonIssues(initial,[doc('## 第一家\n![图](a.png)\n## 第2家\n![图](b.png)')])).toEqual([])
  })
  it('跨午夜、时区变化时保留确定的绝对期限，调整总数不重排已有对象',()=>{
    const prev = plan('明天下午三点前比较两家，每家一张实测截图。')!
    expect(prev.deadline).toMatchObject({due:'2027-01-01T07:00:00.000Z',timeZone:clock.timeZone,at:clock.at})
    const next = plan('改看三家，重点看定价，其余不变。',prev,{at:'2027-01-01T20:00:00Z',timeZone:'America/New_York'})!
    expect(next.subjects).toHaveLength(3)
    expect(next.subjects.slice(0,2)).toEqual(prev.subjects)
    expect(next.deadline).toEqual(prev.deadline)
    expect(next.focus).toBe('定价')
    expect(next.perSubject).toBe(1)
    expect(revisionIntent('改看三家，重点看定价，其余不变。').request).toBe(true)
  })
  it.each(['如果改看五家，每家两张图。','同事说，改看两家。','「改看四家」','改看三家了吗？','建议改看四家。','请不要改看四家。','进度如何？'])('不把 %s 作为变更',text=>{
    const prev = plan(first)!
    expect(plan(text,prev)).toEqual(prev)
  })
  it('替换与豁免均绑定对象身份，追加后调整总数不会二次累加',()=>{
    const initial = plan(first)!
    const exempt = plan('仅豁免 C 的截图。',initial)!
    expect(comparisonIssues(exempt,[doc(rows.split('## C')[0]!)])).toEqual([])
    const changed = plan('A、B、C 换成 A、B、D。',exempt,clock,3)!
    expect(changed.subjects.map(s=>s.name)).toEqual(['A','B','D'])
    expect(changed.subjects.slice(0,2)).toEqual(initial.subjects.slice(0,2))
    expect(comparisonIssues(changed,[doc(rows)])).toEqual([expect.stringContaining('D')])
    expect(comparisonIssues(changed,[doc(rows.replace('## C','## D'))])).toEqual([])
    const more = plan('追加一家。',changed,clock,4)!
    expect(more.subjects).toHaveLength(4)
    expect(plan('改看三家。',more,clock,5)!.subjects).toEqual(changed.subjects)
    expect(plan('改看两家。',changed)!.pending.subjects).toBeTruthy()
  })
  it('对归档标识做最大匹配，同图异名、示例、代码块、别家图片均不补缺',()=>{
    const c = plan(first)!
    expect(comparisonIssues(c,[doc('## A\n![a](a.png) ![b](b.png) ![c](c.png)')])).toHaveLength(2)
    expect(comparisonIssues(c,[doc(rows.replace('c.png','a.png'))])).toHaveLength(1)
    expect(comparisonIssues(c,[doc('## 示例\n'+rows.replaceAll('## ','### '))])).toHaveLength(3)
    expect(comparisonIssues(c,[doc('~~~\n'+rows+'\n~~~')])).toHaveLength(3)
    expect(comparisonIssues(c,[doc('- A：![a](a.png) ![b](b.png)\n- B：![b](a.png)\n- C：![c](c.png)')])).toEqual([])
    expect(comparisonIssues(c,[doc('## A\n- B：![a](a.png)\n- X：![c](c.png)')])).toHaveLength(2)
  })
  it.each(['暂无\nA：![a](b.png)','暂无\n**A**：![a](b.png)','暂无\nA：\n![a](b.png)',
    '未提交\n\n旧图（无效）![false](b.png)','![截图](b.png)（已作废）','![旧图（无效）](b.png)',
    '![图](b.png)\n上图已撤回。','~~![删除](b.png)~~','上一条\nX：![图](b.png)'])('段内标签与无效引用不借用上级对象 %s',row=>{
    const c=plan('比较 A、B，每家一张图。')!
    expect(comparisonIssues(c,[doc('## A\n![a](a.png)\n## B\n'+row)])).toEqual([expect.stringContaining('「B」缺')])
  })
  it('同一 Markdown 段落可逐行切换明确对象，星号样式无碍定位',()=>{
    const c=plan('比较 A、B，每家一张图。')!
    expect(comparisonIssues(c,[doc('## B\nA：![图](a.png)\n**B**：![图](b.png)')])).toEqual([])
    expect(comparisonIssues(c,[doc('## A\n![图](a.png)\n## B\n旧图（无效）![图](a.png)\n新图 ![图](b.png)')])).toEqual([])
  })
  it('历史中第一次绑定对象的代次优先，未换对象可以保留原图',()=>{
    const initial=plan(first)!
    const changed=plan('把 C 换成 D。',initial)!
    const edited=plan('重点看定价。',changed,clock,3)!
    const prior={generation:1,comparison:initial,file:doc(rows)}
    const shifted=doc(rows.replace('## C','## D'))
    const failed={generation:2,comparison:changed,file:shifted}
    expect(comparisonIssues(edited,[shifted],[failed,prior])).toEqual([expect.stringContaining('D')])
    expect(comparisonIssues(edited,[doc(shifted.content.replace('c.png','d.png'))],[prior,failed])).toEqual([])
    expect(comparisonIssues(initial,[doc(rows)],[prior])).toEqual([])
  })
  it('只冻结矛盾的条件，旧有效期限继续生效，澄清后可恢复',()=>{
    const initial=plan(first+'明天下午三点前交付。')!
    const conflict=plan('合计两张，重点看定价。改期到明天。',initial)!
    expect(conflict.pending).toMatchObject({images:expect.any(String),deadline:expect.any(String)})
    expect(conflict.focus).toBe('定价')
    expect(conflict.deadline).toEqual(initial.deadline)
    const clear=plan('截图合计三张，改期到明天下午五点。',conflict,clock,3)!
    expect(clear.pending).toEqual({})
    expect(clear.deadline?.due).toBe('2027-01-01T09:00:00.000Z')
  })
  it.each([['2026-03-07T16:00:00Z','明天凌晨两点半'],['2026-10-31T16:00:00Z','明天凌晨一点半']])('拒绝夏令时跳时与重复时刻 %s',(at,when)=>{
    const c=plan(when+'前比较两家，每家一张图。',undefined,{at,timeZone:'America/New_York'})!
    expect(c.deadline).toBeUndefined()
    expect(c.pending.deadline).toBeTruthy()
  })
})
