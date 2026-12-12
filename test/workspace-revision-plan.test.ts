import {expect, it} from 'vitest'
import {snapshot, type Agreement} from '../src/dsh/workspace-agreement.ts'
import {planRevision} from '../src/dsh/workspace-revision-plan.ts'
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
