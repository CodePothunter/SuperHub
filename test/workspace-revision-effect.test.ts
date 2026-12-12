import {describe,expect,it} from 'vitest'
import {effectIssues, revisionEffects} from '../src/dsh/workspace-revision-effect.ts'
import type {ProofFile} from '../src/dsh/workspace-revision-proof.ts'
import type {RevisionPlan} from '../src/dsh/workspace-revision-plan.ts'

const old = '第一版简报：现场检查已结束。所有项目均达标。下周复查。'
const shorter = '工单回报\n\n精简稿。所有项目均达标。'
const more = old + '建议继续监测稳定性。'
const file = (content:string,name='报告.md'):ProofFile => ({name,content,version:content,images:[]})
function check(request:string, submitted:string, published = submitted, before = old) {
  return effectIssues({effects:revisionEffects(request)} as RevisionPlan,before,submitted,published,[],[])
}

describe('验证正文修订效果',()=>{
  it('旧版 shorten 和整句摘录仍可验证',()=>{
    const plan = {shorten:true} as RevisionPlan
    expect(effectIssues(plan,old,shorter,shorter,[],[])).toEqual([])
    expect(effectIssues(plan,old,old,shorter,[],[])).not.toEqual([])
    expect(check('这版还有点长，请精简后再发给我一版。',shorter)).toEqual([])
  })
  it.each([['精简稿。'+old,shorter],[shorter,old],['**'+old+'**',shorter],[more,more],['','']])(
    '成员与正式结果都必须短于原稿 %s',(submitted,published)=>{
      expect(check('请精简正文。',submitted,published)).not.toEqual([])
    })
  it('排除宿主核对记录、链接和标题，改变格式不能满足精简或扩写',()=>{
    const sentence = '所测项目均达标。'
    const extra = '\n\n**核对记录**\n- 由某某提供了更多条目。'
    expect(check('请压缩正文。',sentence,sentence,sentence+extra)).not.toEqual([])
    expect(check('请扩写正文。',sentence+extra,sentence+extra,sentence)).not.toEqual([])
    for (const changed of ['扩写版：'+sentence, '新增内容如下。'+sentence, sentence+' [附录](file.md)',
      sentence+' ![附加截图](image.png)', sentence+' https://example.org/link', '**所测**项目均达标！']) {
      expect(check('请扩写正文。',changed,changed,sentence)).not.toEqual([])
    }
    expect(check('请扩写正文。',more)).toEqual([])
    expect(check('请扩写正文。','复查样本总计三十份。'+old)).toEqual([])
    expect(check('请精简正文。','精简稿。'+old,'精简稿。'+old,
      old+'\n〔仅核对文件，未独立审查内容〕'+extra)).not.toEqual([])
    expect(check('请扩写正文。',more,old)).not.toEqual([])
  })
  it('计数排除排版、标点和版本标题，独立检查字数和词数',()=>{
    expect(check('请精简到7字以内。',shorter)).toEqual([])
    expect(check('请精简到6字以内。',shorter)).not.toEqual([])
    expect(check('请限制在6字。',shorter)).not.toEqual([])
    expect(check('请少于7字。',shorter)).not.toEqual([])
    expect(check('请不多于7字。',shorter)).toEqual([])
    expect(check('请多于7字。',shorter)).not.toEqual([])
    expect(check('请不少于7字。',shorter)).toEqual([])
    expect(check('请控制在七字以内。',shorter)).toEqual([])
    expect(check('请控制在六字以内。',shorter)).not.toEqual([])
    expect(check('请扩写到至少100字。',more)).not.toEqual([])
    expect(check('Please shorten to 2 words.','All clear.','All clear.','All tests were successful.')).toEqual([])
    expect(check('Please shorten to 2 words.','All tests clear.','All clear.','All tests were successful.')).not.toEqual([])
  })
  it('点名文档仅比较同名归档，其他正文无法代替',()=>{
    const plan = {effects:revisionEffects('请把报告.md精简到7字以内。')} as RevisionPlan
    const verify = (...files: ProofFile[]) => effectIssues(plan,old,shorter,shorter,[file(old)],files)
    expect(verify(file(shorter))).toEqual([])
    expect(verify(file('精简稿。'+old),file(shorter,'说明.md'))).not.toEqual([])
    expect(verify(file('现场检查已结束。下周复查。'))).not.toEqual([])
    expect(verify()).not.toEqual([])
    expect(effectIssues(plan,old,old,old,[file(old)],[file(shorter)])).toEqual([])
  })
  it('不计 HTML 隐藏内容和图片文本',()=>{
    const plan = {effects:revisionEffects('请扩写说明.html。')} as RevisionPlan
    const html = (text:string) => file(text,'说明.html')
    const verify = (text:string) => effectIssues(plan,'','','',[html('<p>检查通过</p>')],[html(text)])
    expect(verify('<p>检查通过</p><script>console.log(12345)</script><img alt="截图">')).not.toEqual([])
    expect(verify('<p>检查通过</p><p>下周复查</p>')).toEqual([])
  })
})
