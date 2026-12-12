import {describe,expect,it} from 'vitest'
import {publicationIssues} from '../src/dsh/workspace-publication.ts'
import {reducedFiles,type ProofFile} from '../src/dsh/workspace-revision-proof.ts'
import {resultEvidence} from '../src/dsh/workspace-result-evidence.ts'
import type {EngagementDecision} from '../src/core/workspace-engagement.ts'

const conclusion = '验收未通过。'
const file = (name:string,content = '实测超时率为8%。'):ProofFile => ({name,content,version:content,images:[]})
const report = file('报告.md')
const summary = file('摘要.md')
const link = '[报告](报告.md)'
function check(text:string, source = conclusion, files:ProofFile[] = [], quote?:string) {
  const decision:EngagementDecision = {kind:'deliver',text,
    ...quote && {resultEvidence:[{seq:17,kind:'conclusion',quote}]}}
  const evidence = resultEvidence(decision,[{seq:17,text:source}],17)
  return publicationIssues(decision,evidence,source,files,[])
}

describe('核对面向主人的整份正文',()=>{
  it.each(['验收通过。','结论：验收通过。','验收未通过。所有缺陷已修复。','已核实。','报告。','验收未通过。\n**核对记录**\n已通过。'])('不能借正确引文夹带无依据的内容 %s',text=>{
    expect(check(text,conclusion,[],conclusion)).not.toEqual([])
  })
  it('不需要主人事先指定具体数值也要按原句核对，不能偷换指标或删去否定',()=>{
    const members = '失败率为7%。超时率为8%。'
    for (const text of ['超时率为7%。','超时率为8%。失败率为8%。','超时率并非8%。']) {
      expect(check(text,members,[],'超时率为8%。')).not.toEqual([])
    }
    expect(check('结论：超时率为 **8%**。',members,[],'超时率为8%。')).toEqual([])
    expect(check('验收通过。',conclusion)).not.toEqual([])
  })
  it('允许摘录既有正文并保留原附件链接，禁止凭空生成另一条链接',()=>{
    const source = conclusion+'\n'+link
    expect(check(source,source,[report],conclusion)).toEqual([])
    expect(check('结论：验收未通过。',source,[report],conclusion)).toEqual([])
    expect(check('[报告](其他.md)',source,[report],conclusion)).not.toEqual([])
    expect(check('通过率为8%。',link,[report])).not.toEqual([])
  })
  it.each([link,'已附报告。','详见报告.md。','实测超时率为 8%。'])('已验附件可以省去正文复述 %s',text=>{
    expect(check(text,'工单回报\n'+link,[report])).toEqual([])
  })
  it.each(['当前进度30%。','进度：已完成80%，剩余部分待处理。'])('文件存在也不能交付进度正文 %s',update=>{
    const source = update+'\n'+link
    expect(check(source,source,[report])).not.toEqual([])
  })
  it('多位成员的原话可以合并，不接受未经证实的推断',()=>{
    const sources = ['安排在周二练习。','已编写提醒脚本。']
    const checkBatch = (text:string) => publicationIssues({kind:'deliver',text},sources[1],sources[1]!,[],sources)
    expect(checkBatch(sources.join('\n'))).toEqual([])
    expect(checkBatch('已部署并验证提醒脚本。')).not.toEqual([])
  })
  it('不能换掉结论主体或引用隐藏的文件注释',()=>{
    expect(check('乙组结论：通过。','甲组结论：通过。',[],'甲组结论：通过。')).not.toEqual([])
    expect(check('验收通过。',link,[file('报告.md','<!--\n验收通过。\n-->\n验收失败。')])).not.toEqual([])
  })
  it('仅取消摘要不能为遗漏其他附件背书',()=>{
    const before = [report,summary,file('附录.md')]
    const ops = [{kind:'remove' as const,target:'files' as const,names:['摘要.md']}]
    expect(reducedFiles(ops,before,[report])).toBe(false)
    expect(reducedFiles(ops,before,[report,summary])).toBe(false)
    expect(reducedFiles(ops,before,[report,file('附录.md')])).toBe(true)
  })
})
