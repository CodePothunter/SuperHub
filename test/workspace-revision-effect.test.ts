import {describe,expect,it} from 'vitest'
import {actionable} from '../src/dsh/workspace-agreement.ts'
import {revisionIntent} from '../src/dsh/workspace-revision.ts'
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

describe('限字修订从原话到交付',()=>{
  const concise = '超时率为 7%。'
  const ten = '超时率为 7%，将复查网络。'
  const eleven = '超时率为 7%，将再复查网络。'
  const thirteen = '超时率为 7%，应处理服务端延迟。'
  const draft = '上一版记录。抽查了 100 个请求，发现了潜在问题，建议先排查网络和服务端耗时。'

  it.each(['到10字以内','，不要超过10字','，不得超过10字','，不超过10字','，请勿超过十个字吧','，字数不能超过 １０ 个汉字哦','，不要多于10个字符','，字数上限：10字','，字数不要超过10吧','，请别超过10个字'])('L01–L05 的边界和额外措辞 %s',suffix=>{
    const text = '请精简正文'+suffix+'。'
    expect(revisionIntent(text).request).toBe(true)
    expect(revisionEffects(text)).toEqual([{direction:'shorten',maximum:10,unit:'characters'}])
    expect(check(text,concise,concise,draft)).toEqual([])
    expect(check(text,ten,ten,draft)).toEqual([])
    expect(check(text,eleven,ten,draft).join('')).toMatch(/成员正文.*不超过 10 字/)
    expect(check(text,ten,eleven,draft).join('')).toMatch(/正式正文.*不超过 10 字/)
    expect(check(text,thirteen,thirteen,draft)).toHaveLength(2)
  })
  it.each(['请不要超过10字。','正文不得超过10字。','请勿超过十个字。','字数不能超出10个字符。','字数上限是十字。','Please do not exceed 10 words.'])('单独限制字数可发起修订 %s',text=>{
    expect(revisionIntent(text).request).toBe(true)
    expect(revisionEffects(text)[0]?.maximum).toBe(10)
  })
  it.each(['不要修改正文。','请不要将正文精简到10字。','不得精简正文到10字。','不允许压缩到10字。','请不要取消不超过10字的要求。','不要超过10字吗？','字数是不是不得超过10字？','上一条说“不要超过10字”。','不要超过10分钟。','请勿超过10字节。','字数上限是多少','要不要超过10字','不得超过10字是什么意思','字数限制不变。','请解释“不要超过10字”是什么意思？','假如正文不得超过10字，怎么写？'])('禁止修改、普通问答或转述不触发 %s',text=>{
    expect(revisionIntent(text).request).toBe(false)
    expect(revisionEffects(text)).toEqual([])
  })
  it.each(['不得精简正文到10字。','请不要将正文精简到10字。','不允许压缩到10字。','请禁止扩写正文。','请勿将全文改成十字以内。'])('模型提案也不能越过明确的否定修改 %s',text=>{
    expect(revisionIntent(text).progress).toBe(true)
    expect(actionable(text,{intent:'revise',quote:text})).toBe(false)
  })
  it('禁止超限仅作用于原来点名的文件，不影响其他分句',()=>{
    const text = '不要改正文，请精简报告.md，不得超过10字。'
    const effects = revisionEffects(text)
    expect(effects).toEqual([{name:'报告.md',direction:'shorten',maximum:10,unit:'characters'}])
    const plan = {effects} as RevisionPlan
    expect(effectIssues(plan,old,old,old,[file(draft)],[file(ten)])).toEqual([])
    expect(effectIssues(plan,old,old,old,[file(draft)],[file(eleven)]).join('')).toMatch(/报告.md.*10 字/)
  })
  it.each(['不得少于10字','不要低于10字','不得低于十个字'])('下限符号不能反转 %s',text=>{
    expect(revisionEffects(text)).toEqual([{minimum:10,unit:'characters'}])
    expect(check(text,concise)).not.toEqual([])
    expect(check(text,ten)).toEqual([])
  })
  it.each(['不得超过X字','不要超过1.5万字','字数上限为之前约定的值','上限为八九个字','不能超过十来个字'])('明确限制暂不能确定时请主人澄清 %s',phrase=>{
    const text = '请精简正文，'+phrase+'。'
    const effects = revisionEffects(text)
    expect(check(text,concise).join('')).toMatch(/明确.*字数/)
    expect(revisionEffects('请再润色。',effects)).toEqual(effects)
    expect(revisionEffects('改为不超过10字。',effects)).toEqual([{direction:'shorten',maximum:10,unit:'characters'}])
    expect(revisionEffects('撤销字数限制。',effects)).toEqual([{direction:'shorten'}])
  })
  it('英文不超过和不少于不被当成否定修改',()=>{
    expect(revisionEffects('Please shorten, do not exceed 10 words.')).toEqual([{direction:'shorten',maximum:10,unit:'words'}])
    expect(revisionEffects('Please expand, no less than 10 words.')).toEqual([{direction:'expand',minimum:10,unit:'words'}])
  })
  it('已有的限字要求不会因“保持不变”丢失',()=>{
    const prior = revisionEffects('请精简正文，不超过10字。')
    expect(revisionEffects('请再润色，字数限制不变。',prior)).toEqual(prior)
  })
  it.each([2,3,5,17])('L06 重复原稿 %i 遍不能充当扩写',n=>{
    const text = '请扩写正文，补充新内容后重新提交。'
    const original = '实测超时率为 7%。'
    const repeated = '**实测超时率为 7%**。\n'.repeat(n)
    const real = original+'实测中有七次请求未在指定时间内返回。'
    expect(check(text,repeated,real,original)).not.toEqual([])
    expect(check(text,real,repeated,original)).not.toEqual([])
    expect(check(text,real,real,original)).toEqual([])
  })
})
