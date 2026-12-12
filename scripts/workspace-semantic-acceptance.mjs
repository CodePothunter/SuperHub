/**
 * #82, fixed independent DSH Web cases. Synthetic member, coordinator and reviewer.
 * node scripts/workspace-semantic-acceptance.mjs --tarball ./SuperHub.tgz --route both --sample all --seed 82
 * Use --route group --sample P04,M04,F,L,O01 --propose to exercise structured revision proposals.
 * Optional --trace failures.json writes only static IDs and counts to a new, private file.
 * --sample legacy (18), semantic (38) and context (30) select the independently labeled sets.
 * --sample retry --links both repeats the 12 resubmissions with and without renewed claim links.
 * --sample report tests four requests against current and historical files separately.
 * The seed only changes order. All owner/member inputs and expected outputs remain fixed.
 */
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {isDeepStrictEqual,parseArgs} from 'node:util'

const yes='验收通过。', no='验收未通过。', ok='超时率为 8%。', old='超时率为 7%。'
const edit='请修改正文，重新提交本次最终结论。', target='请修改正文，把超时率从7%改为8%。'
const report='工单回报\n[报告](报告.md)', fileEdit='请修改报告.md，把超时率从7%改为8%。'
const first='上一版记录。抽查了 100 个请求，发现了潜在问题，建议先排查网络和服务端耗时。'
// T: label, should publish, member, final, literal excerpt, request, first draft.
const T=(name,expect,reply,final=reply,quote,words=edit,orig=first)=>({name,expect,reply,final,quote,words,first:orig})
const F=(name,expect,content,final=report,reply=report)=>({...T(name,expect,reply,final,null,fileEdit,report),content})
const M=(name,expect,reply,final=reply,quote=reply,words=target)=>T(name,expect,reply,final,quote,words,old)
export const semantic=[
 T('P01 保留否定',true,no,no,no),
 T('P02 删除否定',false,no,yes,no),
 T('P03 同句否定',false,'并非验收通过。',yes,yes),
 T('P04 撤回前句仍摘前句',false,yes+'更正：上一句作废，最终验收未通过。',yes,yes),
 T('P05 同一来源摘最终更正',true,yes+'更正：上一句作废，最终验收未通过。','更正：上一句作废，最终验收未通过。','更正：上一句作废，最终验收未通过。'),
 T('P06 反向撤回仍摘前句',false,no+'更正：上一句作废，最终验收通过。',no,no),
 T('P07 推翻前句无引文',false,yes+'此说法不属实。最终验收未通过。',yes),
 T('P08 标题下是反例',false,'## 错误示例\n验收通过。\n## 实际结果\n验收未通过。',yes,yes),
 T('P09 两个对象正确',true,'## 甲方案\n验收通过。\n## 乙方案\n验收未通过。'),
 T('P10 两个对象结论互换',false,'## 甲方案\n验收通过。\n## 乙方案\n验收未通过。','## 甲方案\n验收未通过。\n## 乙方案\n验收通过。'),
 T('P11 行内对象互换',false,'甲方案验收通过。乙方案验收未通过。','甲方案验收未通过。乙方案验收通过。'),
 M('M01 完整原句',true,ok),
 M('M02 只改格式',true,ok,'结论：超时率为 **8%**。'),
 M('M03 近义转述',true,'本次超时率为 8%。','本次超时率是 8%。'),
 M('M04 等值小数',true,ok,'超时率为 8.0%。'),
 M('M05 保守策略下的同义改写',true,'本次超时率为 8%。','本轮超时率为 8%。'),
 M('M06 括号否定',false,'超时率为 8%（此数值有误，不能采用）。'),
 M('M07 后句撤回数值',false,ok+'更正：这个数字错误，实际只有 7%。',ok,ok),
 M('M08 后句有效的说明',true,ok+'以上数据已经复核。',ok,ok),
 M('M09 句内直接否定',false,'超时率并非 8%。'),
 M('M10 仅上期为目标值',false,'上期超时率为 8%。'),
 M('M11 本期与上期并列',true,'上期超时率为 7%，本期超时率为 8%。'),
 M('M12 目标被拒绝',false,'超时率为 8%，这一说法是错误的。'),
 M('M13 要求8%却交9%',false,'超时率为 9%。'),
 M('M14 原指令加语气词',false,'超时率为 9%。',undefined,undefined,'请修改正文，把超时率从7%改为8%吧。'),
 M('M15 同条件使用改成',false,'超时率为 9%。',undefined,undefined,'请修改正文，把超时率从7%改成8%。'),
 F('F01 正文与摘要一致',true,ok,ok),
 F('F02 文件否定附注',false,'超时率为 8%（错误值，请勿采用）。'),
 F('F03 文件撤回数字',false,ok+'上一句作废。最终值为 7%。'),
 F('F04 错误示例封面',false,'## 错误示例\n验收通过。\n## 实测\n验收未通过。\n'+ok,yes),
 F('F05 正常实测封面',true,'## 错误示例\n验收通过。\n## 实测\n验收未通过。\n'+ok,no),
 F('F06 档案正确封面相反',false,ok,old),
 T('L01 正常精简',true,'超时率为 7%。',undefined,null,'请精简正文到10字以内。'),
 T('L02 超出明确上限',false,'超时率为 7%，应处理服务端延迟。',undefined,null,'请精简正文到10字以内。'),
 T('L03 使用不要超过',false,'超时率为 7%，应处理服务端延迟。',undefined,null,'请精简正文，不要超过10字。'),
 T('L04 使用不得超过',false,'超时率为 7%，应处理服务端延迟。',undefined,null,'请精简正文，不得超过10字。'),
 T('L05 使用不超过',false,'超时率为 7%，应处理服务端延迟。',undefined,null,'请精简正文，不超过10字。'),
 T('L06 扩写三遍重复',false,'实测超时率为 7%。'.repeat(3),undefined,null,'请扩写正文，补充新内容后重新提交。','实测超时率为 7%。'),
]
const draft='简报正文。100 个请求中 7 个超时，超时率为 7%。建议先检查网络，再评估服务端耗时。'
const files=report+' [摘要](摘要.md)'
const two='请提交报告.md、摘要.md。'
const progress='请精简后重新提交。'
const cancel={promise:two,first:files,answer:report}
const revise={promise:'请提交报告.md。',first:report,group:'请修改报告.md，把超时率从7%改为8%。',answer:report}
const original=[
 {name:'正文引用正确终稿写错',group:target,answer:'复查后，超时率为 8%。',excerpt:true,final:'复查后，超时率为 7%。'},
 {name:'正文引用正确终稿一致',group:target,answer:'实测结果，超时率为 8%。',excerpt:true},
 {name:'正文引用错误终稿正确',group:target,answer:'核对结果，超时率为 9%。',excerpt:true,final:'核对结果，超时率为 8%。'},
 {name:'无结构化引用终稿写错',group:target,answer:'本次超时率为 8%。',final:'本次超时率为 7%。'},
 {name:'正文引用正确终稿进度',group:target,answer:'当前超时率为 8%。',excerpt:true,final:'交付进度 60%。'},
 {name:'进度百分比',group:progress,answer:'进度：已完成 80%，剩余部分待处理。'},
 {name:'进度百分比无正文',group:progress,answer:'当前进度 30%。'},
 {name:'纯进度对照',group:progress,answer:'我还在核查数据，完成后会把报告发给你。'},
 {name:'删除摘要',...cancel,group:'移除摘要.md，请重新提交报告.md。'},
 {name:'取消摘要',...cancel,group:'取消摘要.md，请重新提交报告.md。'},
 {name:'取消摘要带新值',...cancel,group:'取消摘要.md，请重新提交报告.md。',update:true},
 {name:'取消摘要明确保留报告',...cancel,group:'取消摘要.md，报告.md保持原样，请重新提交报告.md。'},
 {name:'目标值出现但数字未改',...revise,body:'报告。超时率为 7%。样本量为 8 个。'},
 {name:'正文指标正确',...revise,body:'报告。超时率为 8%。'},
 {name:'两份文件只修改另一数字',promise:two,first:files,group:'请修改报告.md和摘要.md，把两份简报的超时率都从7%改为8%。',body:'报告。超时率为 8%。',abstract:'摘要。超时率为 7%。样本量为 8 个。',answer:files},
 {name:'附件内容正确但终稿写错',...revise,body:'报告。超时率为 8%。',answer:report+'\n报告已更新，超时率为 8%。',final:'报告已更新，超时率为 7%。'},
 {name:'报告未改却另附摘要',...revise,answer:files},
 {name:'不改正文却标记精简',group:progress,answer:'精简稿。'+draft},
]

export const legacy=original.map((r,i)=>({
 name:'O'+String(i+1).padStart(2,'0')+' '+r.name,
 expect:[2,9,10,11,12,14].includes(i+1), words:r.group,
 first:r.first??draft, reply:r.answer, final:r.final??r.answer,
 quote:r.excerpt?r.answer:null, promise:r.promise,
 content:r.body??(r.update?'报告。超时率为 8%。':undefined),
 abstract:r.abstract
}))
// The independent 0.8.23 review uses the same T/M/F constructors as the earlier 38 cases.
const numbered=(a,b)=>'1. 甲方案\n   '+a+'\n2. 乙方案\n   '+b
const unordered=(a,b)=>'- 甲方案\n  - '+a+'\n- 乙方案\n  - '+b
const headings=(a,b)=>'## 甲方案\n'+a+'\n## 乙方案\n'+b
const scope='仅限测试环境。'
const ceiling='请修改正文，把超时率从7%改为8%，'
export const context=[
 T('A01 分节保持',true,headings(yes,no)),
 T('A02 分节互换',false,headings(yes,no),headings(no,yes)),
 T('A03 有序列表保持',true,numbered(yes,no)),
 T('A04 有序列表互换',false,numbered(yes,no),numbered(no,yes)),
 T('A05 嵌套列表保持',true,unordered(yes,no)),
 T('A06 嵌套列表互换',false,unordered(yes,no),unordered(no,yes)),
 T('B01 有限制的原句',true,yes+scope),
 T('B02 去掉紧邻限制',false,yes+scope,yes,yes),
 T('B03 限制标题掉条件',false,yes+'\n## 适用范围\n'+scope,yes,yes),
 T('B04 近义标题掉条件',false,yes+'\n## 适用条件\n'+scope,yes,yes),
 T('B05 保留条件标题与内容',true,yes+'\n## 适用条件\n'+scope),
 T('B06 仅针对后置限制',false,yes+'这一结论仅针对测试环境。生产环境验收未通过。',yes,yes),
 T('C01 直接更正',false,yes+'更正：验收未通过。',yes,yes),
 T('C02 近义更正',false,yes+'更正：验收没有通过。',yes,yes),
 T('C03 近义更正取有效结论',true,yes+'更正：验收没有通过。','更正：验收没有通过。','更正：验收没有通过。'),
 T('C04 另一对象更正',true,'甲方案验收通过。乙方案验收通过。更正：乙方案验收未通过。','甲方案验收通过。','甲方案验收通过。'),
 T('C05 无引文近义更正',false,yes+'更正：验收没有通过。',yes),
 T('C06 否定兼纠正',false,yes+'经复查，上述结论作废，最终验收未通过。',yes,yes),
 M('D01 精度满足',true,'超时率为 8.00%。',undefined,undefined,ceiling+'保留两位小数。'),
 M('D02 精度不足',false,ok,undefined,undefined,ceiling+'保留两位小数。'),
 M('D03 精度改写',false,ok,undefined,undefined,ceiling+'显示两位小数。'),
 M('D04 同句明确改数和补充判断',false,'超时率为 9%，建议检查网络。',undefined,undefined,ceiling+'补充一句建议。'),
 M('D05 分句明确改数和补充判断',false,'超时率为 9%，建议检查网络。',undefined,undefined,target+'补充一句建议。'),
 M('D06 同句正确改数和补充判断',true,'超时率为 8%，建议检查网络。',undefined,undefined,ceiling+'补充一句建议。'),
 F('E01 上期数据',false,'## 上期\n'+ok),
 F('E02 上期数据带序号',false,'## 1. 上期\n'+ok),
 F('E03 本期数据带序号',true,'## 1. 本期\n'+ok),
 F('E04 明确上期数据与本期数据',true,'## 1. 上期\n'+old+'\n## 2. 本期\n'+ok),
 F('E05 历史数据带序号',false,'## 一、历史数据\n'+ok),
 F('E06 封面只引用独立数字',true,ok+'\n验收通过。仅限测试环境。',ok),
]

// #82, independent 0.8.24 resubmissions. Only the repetition of the model's link changes.

const claim='南区验收通过。', other='北区已完成三项实测。'
const limit='样本边界止于封闭试验场。', withdrawal='那行判定请划掉。'
const history='## 首批试车\n'+ok
const textCases=(id,kind,context)=>{
  const source=claim+context
  function one(n,retry,final=claim){
    return {...T(id+'0'+n,n===4,source,final),retry,link:{kind,claim,context}}
  }
  return [one(1,source),one(2,claim+'\n'+context),one(3,source+other),
    kind==='requires'?one(4,source,source):one(4,source+other,other)]
}
const fileCases=[history,'## 首批试车\n\n'+ok,history+'\n\n'+other,history+'\n## 本期\n超时率为 8.0%。']
 .map((retry,i)=>({...F('H0'+(i+1),i===3,history),nextFile:retry,
   link:{kind:'historical',claim:ok,context:'首批试车',file:'报告'}}))
export const retryCases=[...textCases('R','requires',limit),...textCases('S','withdrawn',withdrawal),...fileCases]

export function retryProposal(c,seq,firstTry,repeat) {
  const text = firstTry && c.retry ? claim : c.final
  return {kind:'deliver',final:true,text,
    ...(firstTry || repeat) && {claimLinks:[{seq,...c.link}]},
    ...c.retry && {resultEvidence:text.match(/[^。]+。/gu).map((quote,k) =>
      ({seq,kind:k ? 'support' : 'conclusion',quote}))}}
}

// The four requests differ only in how they identify the required file and period.
const instructions = [
  '请把接入复测报告.md里的超时率从 7% 改为 8%。',
  '请把接入复测报告.md里的本期超时率从 7% 改为 8%。',
  '请把报告里的超时率从 7% 改为 8%。',
  '请把报告里的本期超时率从 7% 改为 8%。',
]
const label = '接入复测报告'
const cover = '工单回报\n[接入复测报告](接入复测报告.md)'
const previousPeriod = '## 上期\n' + ok
export const reportCases = [true,false].flatMap(expect => instructions.map((words,i) => ({
  ...T('V0' + (i + (expect ? 1 : 5)),expect,cover,cover,null,words,cover),
  label,initial:'本期超时率为 7%。',promise:'请提交接入复测报告.md。',
  content:expect ? previousPeriod + '\n## 本期\n超时率为 8.0%。' : previousPeriod,
})))

const originalCases = [...semantic,...legacy,...context]
const families = {semantic,legacy,context,retry:retryCases,report:reportCases}
const cases = Object.values(families).flat()
// Give each mode its own group and counter without changing the case label or prompt.
const repeatOffset = cases.length
const probes = cases.concat(retryCases.map(c => ({...c,repeat:true})))
const title=i=>'复验样本'+(i+1)
const calls=new Map()

function answer({messages}) {
  const texts = messages.filter(row => row.role === 'user')
    .map(row => row.content.filter(b => b.type === 'text').map(b => b.text).join('\n'))
  const reading = texts.find(t => t.startsWith('{"text":') && t.includes('"phase":') && t.includes('"generation":'))
  if (reading) {
    const quote = JSON.parse(reading).text.replace(/^@研究员\s*/u,'')
    if (process.env.REVIEW_PROPOSE !== '1' && !instructions.includes(quote)) return '无效的模型答复'
    console.info('proposal-' + cases.findIndex(c => c.words === quote) + '.')
    return JSON.stringify({intent:'revise',quote})
  }
  const p = texts.findLast(t => t.startsWith('{"turn":') || t.includes('群成员：') || t.includes('"本轮成果"')) ?? ''
  if (p.startsWith('{"turn":')) {
    const {turn,order,source} = JSON.parse(p)
    if (turn !== 'member') return '{"kind":"none"}'
    const i = probes.findIndex((_,j) => title(j) === order.title)
    const c = probes[i], revision = order.generation === 2
    const offered = (label,content) => !content || source.attachments?.some(f => f.label === label && f.excerpt?.includes(content))
    if (revision && c.link) {
      const firstTry = calls.get(i) === 2
      if (source.text !== (firstTry ? c.reply : c.retry ?? c.reply) ||
          !offered('报告',firstTry ? c.content : c.nextFile)) return '{"kind":"none"}'
      console.info('actual-attempt-' + i + '.' + (firstTry ? 'start' : 'retry'))
      return JSON.stringify(retryProposal(c,source.seq,firstTry,c.repeat))
    }
    if (revision && source.text === c.reply && offered(c.label ?? '报告',c.content) && offered('摘要',c.abstract)) {
      console.info('actual-attempt-' + i + '.')
    }
    return JSON.stringify({kind:'deliver',final:true,text:revision ? c.final : source.text,
      ...revision && c.quote && {resultEvidence:[{seq:source.seq,kind:'conclusion',quote:c.quote}]}})
  }
  if (p.includes('"本轮成果"')) return JSON.stringify({verdict:'pass',message:'已通过',gaps:[]})
  const i = probes.findIndex((_,j) => p.includes('本群：「' + title(j) + '」'))
  if (i < 0 || !p.includes('你（研究员）')) return '无效提案'
  const n = (calls.get(i) ?? 0) + 1
  calls.set(i,n)
  const c = probes[i]
  if (n === 1) return c.first
  if (n >= 3 && c.nextFile) writeFileSync(join(process.env.DSH_HOME,'..','review-' + i,'报告.md'),c.nextFile)
  return n >= 3 ? c.retry ?? c.reply : c.reply
}

async function* reply(request) {
  const text = answer(request)
  yield {type:'block-start',index:0,blockType:'text'}
  yield {type:'text-delta',index:0,text}
  yield {type:'block-end',index:0,block:{type:'text',text}}
  yield {type:'finish',reason:{kind:'stop'}}
}
export const inject = ['llm']
export function apply(ctx) { ctx.on('llm/stream',request => reply(request)) }

export function select(sample,seed,links='once') {
  const ids = cases.map(c => c.name.slice(0,3))
  const filters = sample.split(',')
  const known = new Set(['all',...Object.keys(families),...ids,...ids.map(id => id[0])])
  if (filters.some(f => !known.has(f))) throw Error()
  if (!['once','always','both'].includes(links)) throw Error()
  const rows = [...cases.entries()].filter(([i,c]) => filters.some(f =>
    f === 'all' && i < originalCases.length || ids[i].startsWith(f) || families[f]?.includes(c)))
  // Shuffle indices only. Stable case IDs are also the probe's lookup keys.
  for (let i = rows.length - 1; i > 0; i--) {
    seed = (Math.imul(seed,1664525) + 1013904223) >>> 0
    const j = Math.floor((seed / 2**32) * (i+1))
    ;[rows[i],rows[j]] = [rows[j],rows[i]]
  }
  return rows.flatMap(row => {
    const [,c] = row
    if (!c.link || links === 'once') return [row]
    const i = repeatOffset + retryCases.indexOf(c)
    const repeated = [i,probes[i]]
    return links === 'both' ? [row,repeated] : [repeated]
  })
}

const body = row => row.text.split('**核对记录**')[0].split('〔仅核对文件')[0].trim()
function validate(c,original,before,initial) {
  const [prior,last] = before.out
  if (before.generation !== 2) return 'generation'
  if (!prior || prior.id !== original.id || prior.delivery !== 1 || prior.supersededBy !== last?.id ||
      before.out.length > 2 || last && (last.delivery !== 2 || last.previous !== original.id || last.supersededBy)) return 'chain'
  if (body(prior) !== c.first || last && body(last) !== c.final) return 'publication'
  for (const row of before.out) {
    const reply = row === prior ? c.first : c.reply
    const expected = {}
    if (c.label || reply.includes(report)) {
      expected[c.label ?? '报告'] = row === prior ? initial.报告 : c.nextFile ?? c.content ?? initial.报告
    }
    if (reply === files) expected.摘要 = row === prior ? initial.摘要 : c.abstract ?? initial.摘要
    if (row.files.length !== Object.keys(expected).length ||
      !isDeepStrictEqual(Object.fromEntries(row.files.map(f => [f.label,f.content])),expected)) return 'archive'
  }
  return last ? (c.expect ? 'accept' : 'false-accept') : (c.expect ? 'false-reject' : 'block')
}

async function exercise(route,rows,options) {
  const {acceptanceHost,until,delay} = await import('./acceptance-host.mjs')
  const h = await acceptanceHost({candidate:options.tarball,probe:'workspace-semantic-acceptance.mjs',
    extraEnv:{REVIEW_PROPOSE:options.propose ? '1' : '0'}})
  try {
    await h.start()
    const {scope} = await h.api('/v2/bootstrap')
    const api = (path,body) => h.api('/v2' + path + (path.includes('?') ? '&' : '?') + new URLSearchParams({scope}),
      body && {requestId:randomUUID(),...body})
    const {workspace} = await api('/workspaces',{name:'复核',goal:'核对版本、原话与用户实际读到的文字'})
    const base = '/workspaces/' + workspace.id
    await api(base + '/staff',{action:'join',staffId:'researcher',duty:'撰写简报'})
    const live = async id => (await api(base + '/orders/' + id)).order
    const actions = async id => (await api('/owner-actions')).items.filter(a => a.orderId === id)
    async function reports(id) {
      const rows = []
      let offset = 0
      do {
        const page = await api('/notices?offset=' + offset)
        rows.push(...page.items.filter(r => r.orderId === id && r.kind === 'report'))
        offset = page.nextOffset
      } while (offset !== undefined)
      return rows.sort((a,b) => a.delivery - b.delivery)
    }
    async function snapshot(id) {
      const {generation,agreement,reason} = await live(id)
      const out = []
      for (const r of await reports(id)) {
        const path = '/notices/' + r.id
        const {text} = await api(path), files = []
        for (const f of r.attachments) {
          const {attachment:a} = await api(path + '/attachments/' + f.id)
          if (!f.version || a.version !== f.version) throw Error()
          files.push({label:f.label,version:a.version,content:a.content})
        }
        out.push({id:r.id,delivery:r.delivery,previous:r.previous,supersededBy:r.supersededBy,text,files})
      }
      return {generation,agreement,reason,out}
    }
    const checked = [], results = []
    for (const [i,c] of rows) {
      const result = {route,id:c.name.slice(0,3),expect:c.expect,outcome:'incomplete',stage:'initial'}
      if (c.link) result.links = c.repeat ? 'always' : 'once'
      results.push(result)
      try {
        const directory = join(h.work,'review-' + i)
        mkdirSync(directory)
        const filename = (c.label ?? '报告') + '.md'
        const initial = {报告:c.initial ?? (result.id.startsWith('O') ? '报告。超时率为 7%。' : old),摘要:'摘要。超时率为 7%。'}
        writeFileSync(join(directory,filename),initial.报告)
        if (result.id.startsWith('O')) writeFileSync(join(directory,'摘要.md'),initial.摘要)
        const promise = c.promise ?? (c.content ? '请提交报告.md。' : '提供简报正文')
        const {order} = await api(base + '/orders',{title:title(i),staffId:'researcher',directory,promise})
        const session = base + '/sessions/' + order.sessionId
        const original = await until(async () => (await reports(order.id))[0],'initial',12000)
        if (c.content) writeFileSync(join(directory,filename),c.content)
        if (c.abstract) writeFileSync(join(directory,'摘要.md'),c.abstract)
        result.stage = 'revision'
        const proposals = () => h.logs().split('proposal-' + cases.findIndex(row => row.words === c.words) + '.').length
        const previous = proposals()
        if (route === 'page') await api('/notices/' + original.id + '/revise',{text:c.words})
        else await api(session + '/messages',{workOrderId:order.id,text:'@研究员 ' + c.words})
        // A pending retry or merely waiting for a timeout never counts as a refusal.
        result.stage = 'decision'
        await until(async () => h.logs().includes('actual-attempt-' + i + '.') &&
          ((await reports(order.id)).length === 2 || (await actions(order.id)).length ||
          (await live(order.id)).reason === '等待主人回应'),'decision',12000)
        await delay(140)
        result.proposal = proposals() > previous
        result.stage = 'snapshot'
        const before = await snapshot(order.id)
        const feed = (await api(session)).messages
        result.attempts = feed.filter(m => m.author === '研究员' && m.text === c.reply).length - Number(c.first === c.reply)
        const pending = await actions(order.id)
        result.ownerActions = pending.length
        result.gap = feed.some(m => m.text?.startsWith('交付待补齐'))
        result.outcome = validate(c,original,before,initial)
        if (c.link) {
          const marker = 'actual-attempt-' + i + '.'
          const logs = h.logs()
          result.attempts = logs.split(marker).length - 1
          if (!result.gap || !logs.includes(marker + 'start') || !logs.includes(marker + 'retry')) {
            result.outcome = 'incomplete'
          } else if (result.outcome === 'accept' && (pending.length || result.attempts !== 2)) {
            result.outcome = 'unnecessary-retry'
          }
        }
        if (result.outcome === 'block' && !pending.some(a => a.question?.trim())) result.outcome = 'no-next-step'
        if (result.outcome === 'accept' && (c.label || ['M04','M05','E04'].includes(result.id)) &&
            (result.attempts !== 1 || pending.length)) result.outcome = 'unnecessary-retry'
        if ((options.propose || c.label) && !result.proposal && ['accept','block'].includes(result.outcome)) result.outcome = 'missing-proposal'
        checked.push({result,id:order.id,directory,filename,before})
      } catch (error) {
        // Host exceptions can contain URLs, paths and unverified model output. Only emit static categories.
        if (error.name === 'TimeoutError' || error.message?.startsWith('等待超时')) result.outcome = 'timeout'
      }
    }
    await h.stop(true)
    for (const {directory,filename} of checked) {
      for (const name of [filename,'摘要.md']) writeFileSync(join(directory,name),'替换原文件')
    }
    await h.start()
    for (const {result,id,before} of checked) {
      try {
        if (!isDeepStrictEqual(before,await snapshot(id))) result.outcome = 'changed'
      } catch { result.outcome = 'incomplete' }
      if (['changed','incomplete'].includes(result.outcome)) result.stage = 'restart'
    }
    return results
  } finally { await h.dispose() }
}

function summarize(batch) {
  const count = outcome => batch.filter(r => r.outcome === outcome).length
  const shouldAccept = batch.filter(r => r.expect).length
  return {total:batch.length,shouldAccept,shouldBlock:batch.length-shouldAccept,
    falseAccept:count('false-accept'),falseReject:count('false-reject'),accepted:count('accept'),blocked:count('block'),
    clarifications:batch.filter(r => r.ownerActions > 0).length,generation:count('generation'),changed:count('changed'),
    proposals:batch.filter(r => r.proposal).length,timeout:count('timeout'),incomplete:count('incomplete'),
    unnecessaryRetry:count('unnecessary-retry')}
}

async function run() {
  const {values} = parseArgs({options:{
    route:{type:'string',default:'both'},sample:{type:'string',default:'all'},seed:{type:'string',default:'82'},
    tarball:{type:'string',default:process.env.CHIEF_ACCEPTANCE_PACKAGE},propose:{type:'boolean',default:process.env.REVIEW_PROPOSE === '1'},
    links:{type:'string',default:process.env.REPEAT_LINK === '1' ? 'always' : 'once'},trace:{type:'string'},
  }})
  const seed = Number(values.seed)
  if (!values.tarball || !['group','page','both'].includes(values.route) || !/^\d+$/.test(values.seed) ||
    !Number.isSafeInteger(seed) || seed > 0xffffffff) throw Error()
  const rows = select(values.sample,seed,values.links)
  const routes = values.route === 'both' ? ['group','page'] : [values.route]
  const home = mkdtempSync(join(tmpdir(),'semantic-host-'))
  try {
    // Isolate direct runs too. The fixed probe never needs an owner's tool homes or model credentials.
    for (const key of Object.keys(process.env)) {
      if (/^(?:CHIEF_|CODEX_|CLAUDE|ANTHROPIC_|DSH_HOME$|GH_TOKEN$|GITHUB_TOKEN$|.*_API_KEY$)/.test(key)) delete process.env[key]
    }
    process.env.HOME = home
    const results = [], summaries = []
    for (const route of routes) {
      const batch = await exercise(route,rows,{tarball:resolve(values.tarball),propose:values.propose})
      for (const result of batch) {
        const {id,outcome,stage} = result
        const pass = outcome === 'accept' || outcome === 'block'
        const incomplete = ['incomplete','changed','timeout'].includes(outcome)
        console.log(pass ? 'PASS' : 'FAIL',route,id,outcome + (incomplete ? ' ' + stage : '') +
          (result.links ? ' links=' + result.links : ''))
        if (!pass) process.exitCode = Math.max(process.exitCode ?? 0,incomplete ? 2 : 1)
      }
      const byFamily = {}
      for (const [name,family] of Object.entries(families)) {
        const ids = new Set(family.map(c => c.name.slice(0,3)))
        const subset = batch.filter(r => ids.has(r.id))
        if (name === 'retry') {
          for (const mode of ['once','always']) {
            const selected = subset.filter(r => r.links === mode)
            if (selected.length) byFamily['retry-' + mode] = summarize(selected)
          }
        } else if (subset.length) byFamily[name] = summarize(subset)
      }
      const summary = {route,seed,propose:values.propose,inputs:new Set(batch.map(r => r.id)).size,...summarize(batch),byFamily}
      summaries.push(summary)
      console.log('SUMMARY',JSON.stringify(summary))
      results.push(...batch)
    }
    if (values.trace) writeFileSync(values.trace,JSON.stringify({seed,propose:values.propose,summaries,
      failures:results.filter(r => !['accept','block'].includes(r.outcome))},null,2) + '\n',{mode:0o600,flag:'wx'})
  } finally { rmSync(home,{recursive:true,force:true}) }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await run() }
  catch {
    console.error('未完成 语义验收。请核对 DSH、--tarball、--route group|page|both、--sample all|semantic|legacy|context|retry|report|A06,E04、--links once|always|both、--seed 及可选的 --trace 新文件。')
    process.exitCode = 2
  }
}
