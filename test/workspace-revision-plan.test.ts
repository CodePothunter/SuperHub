import {describe, expect, it} from 'vitest'
import {snapshot, type Agreement} from '../src/dsh/workspace-agreement.ts'
import {planRevision, type RevisionPlan} from '../src/dsh/workspace-revision-plan.ts'
import type {V2Delegation} from '../src/core/workspace-v2.ts'
import type {StoredResult} from '../src/dsh/workspace-notices.ts'

const base = {id:'first',version:'v1'} as StoredResult
const initial = {version:1,criteria:{names:['报告.md','摘要.md'],minFiles:2,images:0}} as Agreement
function revise(text:string, prior = initial) {
  const order = {owner:'研究员',generation:prior.version+1,boundary:'只读'} as V2Delegation
  return snapshot(order,'initial','group',String(prior.version),text,prior)
}

it('未完稿前补充要求不能静默撤销之前点名的修改，明确沿用时只撤销该文件',()=>{
  const first = '请修改报告.md，把超时率从7%改为8%。'
  const agreement = revise(first)
  const pending = planRevision(base,agreement,first)
  const edit = '请修改摘要.md。'
  const next = revise(edit,agreement)
  const both = planRevision(base,next,edit,pending)
  expect(both.operations).toEqual([
    {kind:'replace',target:'files',names:['报告.md']},
    {kind:'replace',target:'files',names:['摘要.md']},
  ])
  expect(both.values).toHaveLength(1)
  const keep = '请保留报告.md。'
  const final = planRevision(base,revise(keep,next),keep,both)
  expect(final.operations).toEqual([
    {kind:'replace',target:'files',names:['摘要.md']},
    {kind:'keep',target:'files',names:['报告.md']},
  ])
  expect(final.values).toEqual([])
  expect(final.exclude).toEqual(['摘要.md'])
  expect(both.operations?.[0]?.kind).toBe('replace')
})

it('正式交付后使用新的基线，已完成的差异不再重复要求',()=>{
  const edit = '请修改报告.md，把超时率从7%改为8%。'
  const pending = planRevision(base,revise(edit),edit)
  const next = '请修改摘要.md。'
  const plan = planRevision({...base,id:'second',version:'v2'},revise(next),next,pending)
  expect(plan.operations).toEqual([{kind:'replace',target:'files',names:['摘要.md']}])
  expect(plan.values).toEqual([])
  expect(plan.previousVersion).toBe('v2')
})

function update(text:string, pending?:RevisionPlan, id=base.id) {
  return planRevision({...base,id},revise(text),text,pending)
}

describe('同一已发布基线上的修订效果',()=>{
  it('可以收紧上限和撤销要求，后续轮次不带回旧标记',()=>{
    const original = update('请压缩正文，字数不超过300字。')
    expect(original.shorten).toBe(true)
    expect(original.effects).toEqual([{direction:'shorten',maximum:300,unit:'characters'}])
    const stricter = update('字数上限改为80字。',original)
    expect(stricter.effects?.[0]?.maximum).toBe(80)
    expect(update('取消字数限制。',stricter).effects).toEqual([{direction:'shorten'}])
    const withdrawn = update('撤销精简要求。',update('取消字数限制。',stricter))
    expect(withdrawn.shorten).toBeFalsy()
    expect(withdrawn.effects).toEqual([])
    expect(update('请润色正文。',original,'later-result').effects).toEqual([])
    expect(original.effects?.[0]?.maximum).toBe(300)
  })
  it('相反方向取代待办，保留或取消文件时清除相应要求',()=>{
    const original = update('请精简报告.md的正文。')
    expect(original.effects).toEqual([{name:'报告.md',direction:'shorten'}])
    expect(original.exclude).toContain('报告.md')
    expect(update('请扩写报告.md到一百字以上。',original).effects).toEqual([
      {name:'报告.md',direction:'expand',minimum:100,unit:'characters'},
    ])
    expect(update('取消报告.md要求。',original).effects).toEqual([])
    expect(update('请沿用报告.md。',original).effects).toEqual([])
  })
  it('多个文件分别验证，后续的字数要求延续点名范围',()=>{
    expect(update('请精简报告.md和摘要.md，控制在100字以内。').effects).toEqual([
      {name:'报告.md',direction:'shorten',maximum:100,unit:'characters'},
      {name:'摘要.md',direction:'shorten',maximum:100,unit:'characters'},
    ])
  })
  it('正文和文件中的同名指标各自保留',()=>{
    const file = update('请修改报告.md，把超时率改为8%。')
    const both = update('请修改正文，把超时率改为9%。',file)
    expect(update('请修改正文，把超时率改为10%。',both).values).toEqual([
      {name:'报告.md',metric:'超时率',value:'8%'},{body:true,metric:'超时率',value:'10%'},
    ])
  })
  it('正文和文件可指定不同的修订方向',()=>{
    const plan = update('请精简“报告.md”，扩写正文。')
    expect(plan.effects).toEqual([{name:'报告.md',direction:'shorten'},{direction:'expand'}])
    expect(plan.shorten).toBeFalsy()
    expect(update('不再要求扩写。',plan).effects).toEqual([{name:'报告.md',direction:'shorten'}])
  })
  it.each(['请修订，精简稿很好。','请重写，正文包含“请精简到100字”。','请重写。比如精简到100字。','请重写，上一条要求精简正文。','请重写，不要精简。','请修订，字数超过100字了吗？'])('不将示例或查询作为新的义务 %s',text=>{
    expect(update(text).effects).toEqual([])
  })
})
