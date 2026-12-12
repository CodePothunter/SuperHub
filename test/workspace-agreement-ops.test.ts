import {describe, expect, it} from 'vitest'
import {evolve, excludedFiles, revisionOperations, snapshot, type Agreement} from '../src/dsh/workspace-agreement.ts'
import type {AgreementProposal} from '../src/dsh/workspace-agreement-model.ts'
import {revisionIntent} from '../src/dsh/workspace-revision.ts'
import type {V2Delegation} from '../src/core/workspace-v2.ts'

const before = {names:['报告.md','附录.txt'], minFiles:2, images:1}
const add = (quote:string,images:number):AgreementProposal => ({intent:'supplement',quote,add:{images,names:[],minFiles:0}})
function revise(text:string, proposal?:AgreementProposal) {
  const order = {owner:'研究员',generation:2,boundary:'只读'} as V2Delegation
  const prior = {version:1,criteria:before} as Agreement
  return snapshot(order,'initial','group','test',text,prior,proposal)
}

describe('按主人原话区分追加、总数和最低要求', () => {
  it.each([undefined, 0, 1, 9])('同一条追加只增加一次，提议数量为 %s', n=>{
    const text = '再补一张截图，保留已有图片'
    const result = revise(text,n === undefined ? undefined : add(text,n))
    expect(result.operations).toEqual([{kind:'append',target:'images',count:1},{kind:'keep',target:'images'}])
    expect(result.criteria).toEqual({...before,images:2})
    expect(result.change.images).toBe(1)
    expect(revisionIntent(text)).toMatchObject({request:true,inherit:true})
  })
  it.each(['请再加两张截图','额外附上2张图片','Add two more screenshots.'])('按增量登记 %s',text=>{
    expect(evolve(before,text).images).toBe(3)
    expect(revisionIntent(text).request).toBe(true)
  })
  it.each(['截图总共两张','把配图从五张改为两张','总共需要2张截图','截图数量设置为两张'])('设置总量 %s', text=>{
    const old = {...before,images:5}
    expect(revisionOperations(text,old)).toEqual([{kind:'set',target:'images',count:2}])
    expect(evolve(old,text,add(text,5)).images).toBe(2)
    expect(revisionIntent(text).request).toBe(true)
  })
  it('不把重申的最低要求计算为增量，文件最低量不得少于点名交付的文件',()=>{
    expect(evolve({...before,images:3},'附上一张截图').images).toBe(3)
    expect(evolve(before,'再加两份文件').minFiles).toBe(4)
    expect(evolve(before,'文件改为一份')).toEqual(before)
    expect(evolve(before,'追加摘要.md和说明.txt')).toEqual({names:[...before.names,'摘要.md','说明.txt'],minFiles:4,images:1})
  })
})

describe('可由归档逐项验证的变更',()=>{
  it.each([
    ['只替换截图，其余附件沿用',{count:1}],
    ['更换两张截图',{count:2}],
    ['请替换第三张图片',{index:3,count:1}],
    ['替换报告.md里的第二张截图',{index:2,count:1,names:['报告.md']}],
    ['替换全部配图',{all:true}],
    ['替换报告.md中的全部截图',{all:true,names:['报告.md'],count:1}],
  ] as const)('替换图片不等于追加图片 %s',(text,expected)=>{
    const prior = {...before,images:4}
    expect(revisionOperations(text,prior)[0]).toMatchObject({kind:'replace',target:'images',...expected})
    expect(evolve(prior,text)).toEqual(prior)
  })
  it('同句要求保留其余附件，不能继承点名修改的任一文件',()=>{
    const text = '修改报告.md和摘要.md并保留其余附件'
    const result = revise(text)
    expect(result.operations).toEqual([{kind:'replace',target:'files',names:['报告.md','摘要.md']},{kind:'keep',target:'files'}])
    expect(excludedFiles(result,text)).toEqual(['报告.md','摘要.md'])
    expect(result.criteria.names).toEqual([...before.names,'摘要.md'])
    expect(revisionIntent(text)).toMatchObject({request:true,inherit:true})
  })
  it('保留对文件本身的要求，区分正文与文件改名',()=>{
    const text='请修改报告.md，把超时率改为8%，其余附件沿用'
    const result=revise(text)
    expect(excludedFiles(result,text)).toEqual(['报告.md'])
    expect(result.criteria).toEqual(before)
    expect(result.operations).toContainEqual({kind:'replace',target:'files',names:['报告.md']})
    expect(revisionIntent(text)).toMatchObject({request:true,inherit:true})
  })
  it.each([
    '只修改报告.md中的超时率从7%改为8%，其余附件沿用。',
    '只修改报告.md的正文，其余附件沿用。',
    '只修改报告.md。',
    '请只修改报告.md中的结论。',
    '请保留其余附件，只修改报告.md。',
  ])('限定修改正文时仅保留其余附件一次 %s',text=>{
    const result = revise(text)
    expect(result.operations).toHaveLength(2)
    expect(result.operations).toContainEqual({kind:'replace',target:'files',names:['报告.md']})
    expect(result.operations).toContainEqual({kind:'keep',target:'files'})
    expect(excludedFiles(result,text)).toEqual(['报告.md'])
    expect(result.criteria).toEqual(before)
  })
  it.each(['只替换截图。','只替换截图，其余附件沿用。'])('限定替换截图时保留其他附件 %s',text=>{
    expect(revise(text).operations).toEqual([{kind:'replace',target:'images',count:1},{kind:'keep',target:'files'}])
  })
  it('针对文档内部的图片操作仍然仅作用于图片',()=>{
    expect(revise('只替换报告.md里的第二张截图。').operations).toEqual([
      {kind:'replace',target:'images',names:['报告.md'],index:2,count:1},{kind:'keep',target:'files'},
    ])
    expect(revise('再补一张截图，保留原图。').operations).toEqual([
      {kind:'append',target:'images',count:1},{kind:'keep',target:'images'},
    ])
    expect(revise('保留原图。').operations).toEqual([{kind:'keep',target:'images'}])
  })
  it('改名由删除旧名和增加新名表示，保留的文件不排除',()=>{
    const text='请把报告.md重命名为终稿.md，保留附录.txt'
    const result=revise(text)
    expect(result.operations).toEqual([{kind:'remove',target:'files',names:['报告.md'],forbidden:true},
      {kind:'append',target:'files',names:['终稿.md'],count:1},{kind:'keep',target:'files',names:['附录.txt']}])
    expect(result.criteria).toEqual({...before,names:['终稿.md','附录.txt'],forbiddenNames:['报告.md']})
    expect(excludedFiles(result,text)).toContain('报告.md')
    expect(excludedFiles(result,text)).not.toContain('附录.txt')
    expect(revisionIntent(text)).toMatchObject({request:true,inherit:true})
  })
  it('禁用的文件不能随下一次重交自动恢复，主人可明确恢复',()=>{
    const initial=revise('删除附录.txt')
    const order = {owner:'研究员',generation:3,boundary:'只读'} as V2Delegation
    const next=snapshot(order,'initial','follow','second','请重新交付',initial)
    expect(next.criteria.forbiddenNames).toEqual(['附录.txt'])
    expect(snapshot(order,'initial','group','third','恢复附录.txt',next).criteria).toEqual(before)
    expect(evolve({...before,names:['报告.md','摘要.md']},'取消摘要并要求原报告照旧')).toEqual({names:['报告.md'],images:1,minFiles:1})
  })
  it('撤销要求不禁止自愿交付，明确移除才禁止',()=>{
    expect(revise('取消配图要求').operations).toEqual([{kind:'remove',target:'images'}])
    expect(revise('不要配图').operations).toEqual([{kind:'remove',target:'images',forbidden:true}])
    expect(revise('取消附录.txt的要求').operations).toEqual([{kind:'remove',target:'files',names:['附录.txt']}])
    expect(revise('移除附录.txt').operations).toEqual([{kind:'remove',target:'files',names:['附录.txt'],forbidden:true}])
    expect(revise('删除第二张截图').operations).toEqual([{kind:'remove',target:'images',index:2,count:1,forbidden:true}])
  })
  it.each([
    ['请精简报告.md的正文。',['报告.md']],
    ['请修改报告.md，摘要.md',['报告.md','摘要.md']],
    ['请修改报告.md 和 摘要.md',['报告.md','摘要.md']],
    ['请修改报告.md中的超时率，从7%改为8%。',['报告.md']],
    ['请修改报告.md，把超时率从7%改为8%',['报告.md']],
    ['请修改“报告.md”和《摘要.md》',['报告.md','摘要.md']],
    ['Please update report.md and brief.md.',['report.md','brief.md']],
  ] as const)('识别完整修改清单 %s',(text,names)=>{
    expect(revisionIntent(text).request).toBe(true)
    expect(revisionOperations(text,before)).toEqual([{kind:'replace',target:'files',names}])
  })
  it.each(['access','scope'] as const)('权限和范围变更不增加操作 %s', source=>{
    const prior = revise('请再补一张截图')
    const order = {owner:'研究员',generation:2,boundary:'只读'} as V2Delegation
    const result = snapshot(order,'initial',source,'test','请再补一张截图',prior)
    expect(result.operations).toBeUndefined()
    expect(result.criteria).toEqual(prior.criteria)
  })
  it.each(['请重写，“示例，删除报告.md”','请重写，“删除报告.md”','请重写，`删除报告.md`','不要修改报告.md','“再补一张截图”只是例子','请重写，正文包含“删除报告.md，再补一张截图”。','请参考输入.md','替换截图了吗？','如果取消报告.md，删除附件。','请增加图片缓存并添加图标'])('不把示例、输入或疑问当成交付操作 %s',text=>{
    expect(revisionOperations(text,before)).toEqual([])
    expect(evolve(before,text)).toEqual(before)
  })
})

describe('独立指令和条件从句的边界',()=>{
  it('后面的示例不撤销明确的修改，也不能产生条件或豁免',()=>{
    const text='请修改正文，把超时率从7%改为8%。例如，取消报告.md，补两张截图。'
    expect(revisionIntent(text).request).toBe(true)
    expect(revise(text)).toMatchObject({criteria:before,targets:[{body:true,metric:'超时率',value:'8%'}]})
  })
  it('只有条件成立才能做的操作不变成其他有效请求的一部分',()=>{
    const text='如果能访问外网，请删除报告.md，再补一张图。请精简正文。'
    expect(revisionIntent(text).request).toBe(true)
    expect(revise(text)).toMatchObject({criteria:before,operations:[]})
    expect(revisionIntent('如果能访问外网，请删除报告.md，再补一张图。').progress).toBe(true)
  })
  it('明确要补建议可以修订，转述和商量不自动改稿',()=>{
    expect(revisionIntent('请补充一句建议。').request).toBe(true)
    expect(revisionIntent('我建议暂缓改稿。').request).toBe(false)
    expect(revisionIntent('先讨论一下是否补充建议？').request).toBe(false)
  })
})
