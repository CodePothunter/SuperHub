import {expect,it} from 'vitest'
import {ProofGraph} from '../src/dsh/workspace-proof-graph.ts'

it('要件缺失只影响依赖的结论，替代证据仍然有效，反证优先于多数票',()=>{
  const graph=new ProofGraph()
  const image=graph.observe('verified'),first=graph.observe('verified'),second=graph.observe('verified')
  const price=graph.conclude([first,second])
  const result=graph.conclude([image],[price])
  expect(graph.verdict(result)).toBe('verified')
  expect(graph.update([{fact:first,value:'missing'}])).toBe(2)
  expect(graph.verdict(result)).toBe('verified')
  graph.update([{fact:image,value:'missing'}])
  expect(graph.verdict(price)).toBe('verified')
  expect(graph.verdict(result)).toBe('missing')
  graph.update([{fact:first,value:'conflict'}])
  expect(graph.verdict(result)).toBe('conflict')
  graph.update([{fact:image,value:'verified'},{fact:first,value:'missing'}])
  expect(graph.verdict(result)).toBe('verified')
})

it('未授权、跨工作区、循环、自证、空证据和部分生效的复合变更不能放行',()=>{
  const graph=new ProofGraph()
  const a=graph.observe('missing')
  const b=graph.conclude([a])
  expect(()=>graph.conclude()).toThrow()
  expect(graph.verdict(graph.conclude([]))).toBe('missing')
  for (const invalid of [{id:graph.conclude([a]).id+1},{...a},new ProofGraph().observe('verified')]) {
    expect(()=>graph.conclude([invalid])).toThrow()
    expect(()=>graph.update([{fact:a,value:'verified'},{fact:invalid,value:'verified'}])).toThrow()
  }
  expect(()=>graph.update([{fact:b,value:'verified'}])).toThrow()
  expect(graph.verdict(a)).toBe('missing')
  expect(graph.verdict(b)).toBe('missing')
})
