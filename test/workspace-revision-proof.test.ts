import {describe, expect, it} from 'vitest'
import {revisionIssues, type ProofFile} from '../src/dsh/workspace-revision-proof.ts'

function file(name:string, content:string, ...images:string[]):ProofFile {
  return {name, content, images, version:JSON.stringify([content, images])}
}

const report = file('报告.md','原文\n![页面](旧.png)', 'a')
const summary = file('摘要.md','概要')
const both = [report, summary]
const changed = file('报告.md','更正后的正文\n![页面](旧.png)', 'a')
const illustrated = file('报告.md', report.content, 'b')
const other = file('附录.md','附录', 'z')
const keep = {kind:'keep',target:'files'} as const
const replace = {kind:'replace',target:'images'} as const
const append = {kind:'append',target:'images'} as const
const edit = {kind:'replace',target:'files',names:[report.name]} as const
type Operation = Parameters<typeof revisionIssues>[0][number]
function verify(operations: Operation[], previous: ProofFile[], current: ProofFile[]) {
  return revisionIssues(operations, previous, current).join('\n')
}

describe('逐份核实修订交付的归档差异', () => {
  it('点名修改时验证每份正文，换路径、换图、换链接或只修改其他文件均无效', () => {
    const change = {...edit, names:[report.name]}
    for (const attempt of [
      report, {...changed,version:report.version}, {...report,name:'新路径.md'}, illustrated,
      file(report.name,' 原文  \n![新标题](改名.png)', 'b'),
      file(report.name,'原文\n![页面][ref]\n\n[ref]: 改名.png', 'a'),
    ]) expect(verify([change],both,[attempt,other])).toContain(report.name)
    expect(verify([change],both,[changed])).toBe('')
    const two = {...edit, names:both.map(row=>row.name)}
    expect(verify([two],both,[changed,summary])).toContain(summary.name)
    expect(verify([two],both,[changed,file(summary.name,'更新摘要')])).toBe('')
    expect(verify([{...two,names:undefined,all:true}],both,[changed,summary])).toContain(summary.name)
  })

  it('Markdown 和 HTML 的不可见注释、样式或标签属性不算正文修改，代码示例仍可修改', () => {
    for (const name of ['报告.md', '报告.html', '报告.htm']) {
      const change = {...edit,names:[name]}
      const old = file(name,'原文')
      for (const invisible of ['原文\n<!--abc-->', '原<!--注释-->文', '原文\n<style>body{color:red}</style>', '原文\u200b']) {
        expect(verify([change],[old],[file(name,invisible)])).toContain(name)
      }
      expect(verify([change],[old],[file(name,'更新正文<!--abc-->')])).toBe('')
      const tagged = (id:string) => file(name,'<p id="' + id + '">原文</p>')
      expect(verify([change],[tagged('a')],[tagged('b')])).toContain(name)
    }
    const literal = (comment:string) => file(report.name,'`<!--' + comment + '-->`')
    expect(verify([{...edit,names:[report.name]}],[literal('旧')],[literal('新')])).toBe('')
  })

  it('在句中插图、加粗或改为链接后仍是同一句正文', () => {
    const old = file(report.name,'验收通过。')
    const change = {...edit,names:[report.name]}
    for (const text of ['验收![截图](a.png)通过。','验收**通过**。','验收[通过](说明.md)。','验收<span>通过</span>。']) {
      expect(verify([change],[old],[file(report.name,text)])).toContain(report.name)
    }
    expect(verify([change],[old],[file(report.name,'验收**未通过**。')])).toBe('')
  })

  it('只改正文并保留其余内容时，不能删除或调换旧图片，指定换图仍然可以', () => {
    const old = file(report.name,'原文','a','b')
    const operations = [{...edit,names:[report.name]},keep]
    for (const images of [['a'],['a','c'],['b','a']]) {
      expect(verify(operations,[old],[file(report.name,'新文',...images)])).toContain('图')
    }
    const next = file(report.name,'新文','a','c')
    expect(verify([...operations,{...replace,index:2}],[old],[next])).toBe('')
    expect(verify(operations,[old],[file(report.name,'新文','a','b')])).toBe('')
    expect(verify(operations,[summary,report],[summary,changed])).toBe('')
  })

  it('保留其余附件按归档版本检查，按名称定位且不依赖提交顺序', () => {
    const operations = [keep,{...edit,names:[report.name]}]
    expect(verify(operations,both,[changed])).toContain(summary.name)
    expect(verify(operations,both,[changed,file(summary.name,'也改动了')])).toContain(summary.name)
    expect(verify(operations,both,[summary,changed])).toBe('')
    expect(verify([{...keep,names:[report.name]}],both,[changed,summary])).toContain(report.name)
    expect(verify([{...edit,names:undefined,index:2}],both,[changed,summary])).toContain(summary.name)
    expect(verify([{...keep,index:2}],both,[changed,summary])).toBe('')
    expect(verify([],both,[])).toBe('')
  })

  it('换图须在原文档中替换原图，用另一份文档、新链接、重复图片或单纯追加都不行', () => {
    for (const attempt of [
      [other], [report,other], [changed], [file(report.name,'![图](改名.png)', 'a')],
      [file(report.name,'正文', 'b','a')], [file(report.name,'正文','a','b')], [file(report.name,'正文','z')],
    ]) expect(verify([replace],[report,other],attempt)).toContain('图')
    expect(verify([replace,keep],both,[summary,illustrated])).toBe('')
    expect(verify([replace,keep],both,[illustrated])).toContain(summary.name)
    expect(verify([replace,keep],both,[file(report.name,'顺带改了正文','b'),summary])).toContain(report.name)
  })

  it('旧版两链接可同图，只换结果图可以改变其中一个，明确指定位置时不能换错', () => {
    const old = file(report.name,'原文', 'a','a')
    const first = file(report.name,'原文', 'b','a'), second = file(report.name,'原文', 'a','b')
    for (const updated of [first,second]) expect(verify([replace,keep],[old],[updated])).toBe('')
    const specific = {...replace,names:[report.name],index:2}
    expect(verify([specific],[other,old],[first,other])).toContain('图')
    expect(verify([specific],[other,old],[second,other])).toBe('')
    expect(verify([specific,keep],[old],[file(report.name,'原文','c','b')])).toContain('图')
    expect(verify([{...replace,index:3}],[other,old],[second,other])).toBe('')
    expect(verify([{...replace,all:true}],[old],[second])).toContain('图')
    expect(verify([{...replace,all:true}],[old],[file(report.name,'原文','b','c')])).toBe('')
    expect(verify([{...replace,count:2}],[old],[file(report.name,'原文','b','b')])).toContain('图')
  })

  it('新增图片按实际交付增加，须保留旧图，累计去重，不能用另一个文档替代点名的文档', () => {
    const old = file(report.name,'原文','a','b','c')
    for (const images of [['a','b','c'],['a','b','c','b'],['a','b','d','e']]) {
      expect(verify([append],[old],[file(report.name,'原文',...images)])).toContain('图')
    }
    expect(verify([{...append,count:2}],[old],[file(report.name,'原文','a','b','c','d','d')])).toContain('图')
    expect(verify([{...append,names:[old.name]}],[old],[old,other])).toContain('图')
    expect(verify([append,keep],[old],[file(report.name,'原文','a','b','c','d')])).toBe('')
    expect(verify([append],[],[report])).toBe('')
    expect(verify([{kind:'keep',target:'images'}],[old],[report])).toContain('图')
  })

  it('同一份新增证据不能重复满足两个操作，换图后还能追加', () => {
    const added = file(report.name,'原文','a','b')
    expect(verify([append,append],[report],[added])).toContain('图')
    expect(verify([append,append],[report],[file(report.name,'原文','a','b','c')])).toBe('')
    expect(verify([append,replace],[report],[illustrated])).toContain('图')
    expect(verify([append,replace],[report],[file(report.name,'原文','b','c')])).toBe('')
    const addFile = {kind:'append',target:'files'} as const
    expect(verify([addFile,addFile],[report],both)).toContain('文件')
  })

  it('不同文档和不同位置不能借用彼此的图片增删；追加时必须保留同图的原有引用', () => {
    const copy = file(summary.name,'摘要','a')
    const inserted = file(report.name,'原文','b','a')
    expect(verify([{...replace,index:1}],[report,copy],[inserted,summary])).toContain('图')
    const pair = file(report.name,'原文','a','a')
    expect(verify([append],[pair],[file(report.name,'原文','a','b')])).toContain('图')
    expect(verify([append],[report,copy],[report,file(summary.name,'摘要','b')])).toContain('图')
    const ops = [{...replace,index:1},{...replace,index:2}]
    expect(verify(ops,[pair],[file(report.name,'原文','b','c','a')])).toContain('图')
    expect(verify(ops,[pair],[file(report.name,'原文','b','c')])).toBe('')
    const scoped = {...replace,index:2,names:[report.name]}
    expect(verify([scoped,append],[pair],[file(report.name,'原文','a','b','c')])).toBe('')
    expect(verify([scoped,append],[pair],[file(report.name,'原文','b','c')])).toContain('图')
    const remove = {kind:'remove',target:'images',index:2,forbidden:true} as const
    expect(verify([remove],[pair],[report])).toBe('')
    expect(verify([remove],[pair],[pair])).toContain('图')
  })

  it('新增文件按新名称计数，保留原文件；明确改名允许复用正文', () => {
    const add = {kind:'append',target:'files'} as const
    expect(verify([add],both,[changed,summary])).toContain('文件')
    expect(verify([add],both,[report,other])).toContain('文件')
    expect(verify([add],both,[...both,other])).toBe('')
    expect(verify([{...add,count:2}],both,[...both,other,other])).toContain('文件')
    const renamed = {...report,name:'终稿.md'}
    const rename: Operation[] = [{kind:'remove',target:'files',names:[report.name],forbidden:true},{...add,names:[renamed.name]}]
    expect(verify(rename,both,[summary,renamed])).toBe('')
    expect(verify(rename,both,[...both,renamed])).toContain(report.name)
  })

  it('区分取消要求与明确禁止，按实际总数或指定序号核验所有移除', () => {
    const remove = {kind:'remove',target:'images'} as const
    expect(verify([remove],both,both)).toBe('')
    expect(verify([{...remove,forbidden:true}],both,both)).toContain('图')
    expect(verify([{...remove,forbidden:true}],both,[summary])).toBe('')
    expect(verify([{...remove,forbidden:true,index:1}],[report,other],[report])).toContain('图')
    expect(verify([{...remove,forbidden:true,index:1}],[report,other],[other])).toBe('')
    expect(verify([{kind:'set',target:'images',count:1}],[],[report,{...report,name:'副本.md'}])).toBe('')
    expect(verify([{kind:'set',target:'images',count:1}],[],[report,other])).toContain('图')
    expect(verify([{kind:'set',target:'files',count:1}],[],both)).toContain('文件')
    expect(verify([{kind:'set',target:'files',count:2}],[],both)).toBe('')
  })
})
