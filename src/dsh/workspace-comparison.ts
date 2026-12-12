import type {AgreementProposal} from './workspace-agreement-model.ts'
import {lexer, type Token, type Tokens} from 'marked'
import type {Comparison,ComparisonClock,ComparisonField,ComparisonSubject} from '../core/workspace-comparison.ts'
import type {DocumentContent} from './workspace-document-media.ts'
import {ownerClauses} from './workspace-owner-grounding.ts'
import {civilTime,localClock} from './workspace-civil-time.ts'

const digit = (n:string)=>'零一二三四五六七八九'.indexOf(n.replace('两','二'))
function number(n:string) {
  const [tens,ones]=n.split('十')
  return /^\d+$/.test(n) ? Number(n) : ones === undefined ? digit(n) : (digit(tens!)||1)*10+digit(ones)
}
function dateOf(at:string,timeZone:string,offset:number) {
  if (!timeZone || !Number.isFinite(Date.parse(at))) return
  try {
    const parts=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(at))
    const day=Object.fromEntries(parts.map(p=>[p.type,p.value]))
    return new Date(Date.UTC(+day.year!,+day.month!-1,+day.day!+offset)).toISOString().slice(0,10)
  } catch { return }
}

function deadline(text:string,clock?:ComparisonClock):Comparison['deadline'] {
  const dates = [...text.matchAll(/今天|明天|后天|\d{4}-\d\d-\d\d/g)]
  const time = localClock(text)
  if (!clock || !time || dates.length!==1 || /或者|还是|或|大约|左右|北京时间|美东|纽约|伦敦|UTC|GMT|时区|当地时间/i.test(text)) return
  const date = dates[0]![0]
  const day = /^\d/.test(date) ? date : dateOf(clock.at,clock.timeZone,['今天','明天','后天'].indexOf(date))
  const due = day && civilTime(day,time.hour,time.minute,clock.timeZone)
  if (!due) return
  const local = day+' '+String(time.hour).padStart(2,'0')+':'+String(time.minute).padStart(2,'0')
  return {...clock,due,local}
}

function labels(text:string) {
  const names = text.split(/\s*(?:、|和|与|及)\s*/).map(s=>s.trim())
  if (names.length>32 || new Set(names).size!==names.length || names.some(s=>
    !/^[\p{L}][\p{L}\d-]{0,23}$/u.test(s) || /\d{6}|改为|换成|比较|提交|密码|账号|授权|登录|预算|时间|凭证|令牌|密钥|文件|附件|报告|摘要|每家|家$/.test(s))) return []
  return names
}
const clean = (words:string) => words.trim().replace(/^(?:请你?|麻烦|需要|必须|务必|帮我|只|仅|\s)+/,'')
const scope = /^(?:改看|改为比较|改为对比|比较|对比|调研|总数改为|一共|合计|总共|追加|增加|新增|再加)\s*([1-9]\d?|[一二两三四五六七八九十]{1,3})\s*家(?:竞品|公司|企业|厂商|产品)?$/
const per = /^(?:恢复)?(?:每家|每个对象)(?:都)?(?:至少|要|需|提供|附上|提交|改为|配)?\s*([1-9]\d?|[一二两三四五六七八九十]{1,3})\s*张(?:实测|实际)?(?:截图|图片|配图|图)?$/
const total = /^(?:截图|配图|图片)?(?:总共|一共|合计|共计|总数改为|总数为)\s*([1-9]\d?|[一二两三四五六七八九十]{1,3})\s*张(?:实测)?(?:截图|配图|图片|图)?$/
const add = /^(?:追加|新增|再加|增加)\s*/
const maximum = 32

/** Simulate a revision against the last committed snapshot. No clock or
 * authorisation is derived from a coordinator's paraphrase or an old order. */
export function planComparison(text:string,prior:Comparison|undefined,version:number,clock?:ComparisonClock,hint?:AgreementProposal['comparison']):Comparison|undefined {
  if (!text.trim() || text.length>64000) return prior
  const next:Comparison = prior ? structuredClone(prior) : {subjects:[],perSubject:0,pending:{},sources:{}}
  let serial=0
  const create = (name:string,placeholder=false):ComparisonSubject => ({
    id:'subject-'+version+'-'+(++serial),name,version,...placeholder && {placeholder:true as const},
  })
  for (const {raw,body,offset:start} of ownerClauses(text,text)) {
    const mark=(key:ComparisonField)=>{
      next.sources[key]={version,start,end:start+raw.length}
      delete next.pending[key]
    }
    if (raw.length>512) continue
    let words=clean(body)
    if (/…|建议|考虑|最好|可能|偏好|喜欢|举例|能否|[?？]|是否|假如|不用改|不要|先别/.test(words)) continue
    if (/^(?:改期|期限|截止|今天|明天|后天|\d{4}-\d\d-\d\d)/.test(words) &&
        /改期|期限|截止|前|点|:\d\d/.test(words)) {
      const parsed=deadline(words,clock)
      mark('deadline')
      if (parsed) {
        next.deadline=parsed
        if (Date.parse(parsed.due)<=Date.parse(parsed.at)) next.pending.deadline='期限已过，请延后交付或缩小范围后重新定时。'
      } else next.pending.deadline='请确认交付日期、具体时间和时区，原期限暂保留。'
      words=words.replace(/^.+?前\s*(?=比较|对比|调研)/,'')
    }
    // An unfamiliar object phrase may be nominated by the reader. Check the
    // whole owner clause and the complete argument list before canonicalising.
    if (hint && hint.start===start && hint.end===start+raw.length) {
      const inclusion=/^(?:把|将)\s*(.+?)\s*(?:也|一并)?(?:纳入|列入)(?:比较|对比)$/.exec(words)
      const selection=/^(?:比较|对比)对象(?:确定|调整)?为\s*(.+)$/.exec(words)
      const swap=/^用\s*(.+?)\s*替代\s*(.+)$/.exec(words)
      const argument=(inclusion??selection??swap)?.[1]
      const list=argument?labels(argument):[]
      if (list.length===hint.subjects.length && list.every((name,i)=>hint.subjects[i]===name)) {
        if (inclusion && hint.operation==='append') words='追加'+argument
        if (selection && hint.operation==='set') words='改看'+argument
        if (swap && hint.operation==='replace') words=swap[2]+'换成'+argument
      }
    }
    const size=scope.exec(words)
    const named=/^(?:比较|对比|调研|改看|改为比较|比较对象改为|追加|新增|再加|增加)\s*(.+)$/.exec(words)
    const replace=/^(?:把|将)?(.+?)\s*(?:换成|替换成|替换为)\s*(.+)$/.exec(words)
    const each=per.exec(words),sum=total.exec(words)
    const exception=/^(豁免|免除|恢复)\s*(.+?)\s*(?:的)?(?:实测)?(?:截图|配图|图片|图)(?:要求)?$/.exec(words)
    const focus=/^重点(?:看|比较|关注)\s*(定价|报价|价格|成本|体验|隐私|性能|速度|稳定性|功能|安全性|服务|售后|可用性|易用性)$/.exec(words)
    const budget=/^预算(?:上限|改为|为|不超过|最多)?\s*(\d{1,7})\s*元$/.exec(words)
    const minimum=/^每家(?:最低成本|至少需要|至少花费|至少需|至少花|成本至少)(?:为)?\s*(\d{1,7})\s*元$/.exec(words)
    const current=next.subjects
    if (size) {
      if (!current.length && !/^(?:比较|对比|调研|改看|改为比较|改为对比)/.test(words)) continue
      const n=number(size[1]!)+(add.test(words)?current.length:0)
      mark('subjects')
      const named=current.filter(s=>!s.placeholder)
      if (n<1 || n>maximum || n<named.length) {
        next.pending.subjects='请明确要保留的比较对象（最多 32 家）。'
        continue
      }
      let slots=n-named.length
      next.subjects=current.filter(s=>!s.placeholder || slots-- > 0)
      for (let i=1;next.subjects.length<n;i++) {
        const name='第'+i+'家'
        if (!next.subjects.some(s=>s.name===name)) next.subjects.push(create(name,true))
      }
    } else if (replace && current.length) {
      const from=labels(replace[1]!),to=labels(replace[2]!)
      if (!from.length || !to.length || !from.some(name=>current.some(s=>s.name===name))) continue
      mark('subjects')
      const kept=current.filter(s=>!from.includes(s.name))
      if (!from.every(name=>current.some(s=>s.name===name)) || kept.length+to.length>maximum ||
          kept.some(s=>to.includes(s.name))) {
        next.pending.subjects='请确认替换前后的比较对象。'
        continue
      }
      const position=current.findIndex(s=>from.includes(s.name))
      kept.splice(position,0,...to.map(name=>current.find(s=>s.name===name) ?? create(name)))
      next.subjects=kept
    } else if (named) {
      const names=labels(named[1]!)
      if (add.test(words) ? !current.length || !names.length : names.length<2) continue
      mark('subjects')
      const list=add.test(words)?[...new Set([...current.map(s=>s.name),...names])]:names
      if (list.length>maximum) next.pending.subjects='请明确要保留的比较对象（最多 32 家）。'
      else next.subjects=list.map(name=>current.find(s=>s.name===name) ?? create(name))
    } else if (each || sum) {
      const n=number((each??sum)![1]!)
      if (n<1 || n>99) continue
      if (each) { mark('images'); next.perSubject=n }
      else { mark('total'); next.total=n }
    } else if (exception || words.startsWith('豁免')) {
      const subject=current.find(s=>s.name===(exception?.[2]??words.slice(2)).trim())
      if (!subject) continue
      mark('images')
      subject.exemptionVersion=version
      if (exception?.[1]==='恢复') delete subject.exempt
      else subject.exempt=true
    } else if (/^取消(?:每家.*图|截图|配图|图片)(?:要求)?$/.test(words)) {
      mark('images')
      next.perSubject=0
      if (!words.includes('每家')) { mark('total'); delete next.total }
    } else if (focus) {
      mark('focus')
      next.focus=focus[1]
    } else if (minimum) {
      mark('minimum')
      next.minimum=Number(minimum[1])
    } else if (budget) {
      mark('budget')
      next.budget=Number(budget[1])
    } else if (/^(?:用|使用|依据|根据)公开(?:资料|材料|信息)(?:继续)?$/.test(words)) {
      mark('access')
      next.publicOnly=true
    }
  }
  if (!next.subjects.length) return prior
  if (next.budget!==undefined && next.minimum && next.budget<next.subjects.length*next.minimum) {
    next.pending.budget='预算只够 '+Math.floor(next.budget/next.minimum)+' 家。请减少对象、降低每家成本或另行调整预算。'
  } else delete next.pending.budget
  if (next.total && next.total<next.perSubject*next.subjects.filter(s=>!s.exempt).length) {
    next.pending.images='每家配图与合计张数冲突，请提高总数、豁免指定对象或取消每家要求。'
  } else delete next.pending.images
  return next
}

type Document = Pick<DocumentContent,'content'|'media'|'format'>
export interface ComparisonArchive {
  generation:number
  comparison:Comparison
  file:Document
}
function referencedImages(c:Comparison,file:Document,assigned:Map<string,Set<string>>) {
  if (!file.media?.length || file.format!=='markdown') return
  const assets=new Map(file.media.map(asset=>[asset.href,asset.id]))
  const subjects=new Map(c.subjects.map(s=>[s.name,s.id]))
  for (const s of c.subjects) {
    if (!s.placeholder) continue
    const n=Number(s.name.slice(1,-1))
    if (n<=10) subjects.set('第'+'零一二三四五六七八九十'[n]+'家',s.id)
  }
  const nameOf=(name:string)=>name.trim().replace(/\*\*|__/g,'').replace(/[：:]$/,'').trim()
  const inactive=/^(?:示例|错误|历史|旧稿|无效|反例|假设|引用|上期|已撤回|作废|example\b)/i
  type Section={depth:number;id?:string;skip?:boolean}
  // Marked keeps soft breaks inside a paragraph. Flatten only visible inline
  // nodes, carrying image tokens alongside each line. Never re-lex code or
  // quoted examples as Markdown while recovering local subject labels.
  const disputed=/旧图|旧截图|作废|无效|失效|已撤回|反例|错误示例|仅供参考|不可用|勿用|不采用|已废弃|不作数|invalid\b/i
  const inline=(tokens:Token[],section?:Section)=>{
    const line=()=>({text:'',images:[] as string[]})
    const rows=[line()]
    const collect=(parts:Token[])=>{
      for (const part of parts) {
        if (part.type==='image') {
          const {href,text,title}=part as Tokens.Image
          const id=assets.get(href)
          if (id && !disputed.test(text) && !disputed.test(title??'')) rows.at(-1)!.images.push(id)
        } else if (part.type==='strong' || part.type==='em' || part.type==='link') {
          collect((part as Tokens.Strong).tokens)
        } else {
          const raw=part.type==='text' ? (part as Tokens.Text).text : part.raw.replace(/[^\n]/g,' ')
          for (const [i,fragment] of raw.split('\n').entries()) {
            if (i) rows.push(line())
            rows.at(-1)!.text+=fragment
          }
        }
      }
    }
    collect(tokens)
    let subject=section?.id
    for (const [index,row] of rows.entries()) {
      const text=row.text.trim()
      const label=/^([^：:\n]{1,40})[：:]/.exec(text)
      if (label) subject=subjects.get(nameOf(label[1]!))
      if (!subject || inactive.test(text) || disputed.test(text)) continue
      const next=rows[index+1]?.text.trim()
      if (next && /^(?:上图|前图|此图|该图|以上图片)/.test(next) && disputed.test(next)) continue
      for (const id of row.images) assigned.get(subject)?.add(id)
    }
  }
  const visit=(tokens:Token[],base?:Section)=>{
    const stack:Section[]=[]
    for (const token of tokens) {
      const section=stack.at(-1)??base
      if (token.type==='heading') {
        const {depth,text}=token as Tokens.Heading
        while (stack.length && stack.at(-1)!.depth>=depth) stack.pop()
        const parent=stack.at(-1)??base
        const name=nameOf(text)
        const id=subjects.get(name) ?? (/^(?:截图|实测|结果|实测截图|配图|定价)$/.test(name)?parent?.id:undefined)
        stack.push({depth,id,skip:parent?.skip || inactive.test(name)})
        continue
      }
      if (section?.skip) continue
      if (token.type==='list') {
        for (const item of (token as Tokens.List).items) {
          const label=nameOf(item.text.split(/[：:\n]|!\[/,1)[0]!)
          visit(item.tokens,{depth:0,id:subjects.get(label),skip:inactive.test(label)})
        }
        continue
      }
      if (token.type==='paragraph' || token.type==='text') {
        const row=token as Tokens.Paragraph|Tokens.Text
        if (row.tokens) inline(row.tokens,section)
      }
    }
  }
  visit(lexer(file.content))
}

/** Match references to verified media digests, not paths or alt text. A shared
 * digest can satisfy one slot only. Reassign it if another slot has no alternative. */
export function comparisonIssues(c:Comparison,files:readonly Document[],history?:Iterable<ComparisonArchive>) {
  const issues=Object.values(c.pending)
  if (c.pending.images) return issues
  if (c.total && new Set(files.flatMap(f=>f.media?.map(a=>a.id)??[])).size<c.total) issues.push('需要合计 '+c.total+' 张不同的可读归档图片。')
  if (!c.perSubject) return issues
  const assigned=new Map(c.subjects.filter(s=>!s.exempt).map(s=>[s.id,new Set<string>()]))
  for (const f of files) referencedImages(c,f,assigned)
  // A relabelled copy cannot establish a new subject. Bind each image to
  // the first generation where its subject was known, even if review never
  // finished. A rejected relabelling in a later generation cannot rebind it.
  const digests=new Set([...assigned.values()].flatMap(ids=>[...ids]))
  const original=new Map<string,{generation:number;subjects:Set<string>}>()
  if (history && digests.size) for (const {generation,comparison,file} of history) {
    if (!file.media?.some(a=>digests.has(a.id))) continue
    const prior=new Map(comparison.subjects.map(s=>[s.id,new Set<string>()]))
    referencedImages(comparison,file,prior)
    for (const [subject,ids] of prior) for (const id of ids) {
      if (!digests.has(id)) continue
      const first=original.get(id)
      if (!first || generation<first.generation) original.set(id,{generation,subjects:new Set([subject])})
      else if (generation===first.generation) first.subjects.add(subject)
    }
  }
  for (const [subject,ids] of assigned) for (const id of ids) {
    const first=original.get(id)
    if (first && !first.subjects.has(subject)) ids.delete(id)
  }
  const used=new Map<string,string>()
  function take(subject:string,seen:Set<string>):boolean {
    if (seen.has(subject)) return false
    seen.add(subject)
    for (const id of assigned.get(subject)??[]) {
      const other=used.get(id)
      if (other && !take(other,seen)) continue
      used.set(id,subject)
      return true
    }
    return false
  }
  for (const s of c.subjects) {
    if (s.exempt) continue
    let count=0
    while (count<c.perSubject && take(s.id,new Set())) count++
    if (count<c.perSubject) issues.push('「'+s.name+'」缺 '+(c.perSubject-count)+' 张图，请在同名标题或列表项下嵌入独立可读的本地图片。')
  }
  return issues
}

/** Credentials never travel through an engagement. When the source does
 * not establish a concrete blocker, send the member back to public data. */
export function comparisonAccess(c:Comparison,question:string,member:string) {
  if (!/登录|账号|账户|密码|验证码|密钥|口令|凭证|cookie|token/i.test(question)) return
  const limitation=/(?:无法|不能|未能|缺乏|没有|不足以|不含|无法获得|看不到).{0,16}(?:定价|报价|价格|关键结论|必要结论|实测|截图|核实|验证|确认)|(?:定价|报价|价格|必要结论|实测|截图).{0,14}(?:无法|必须登录|仅登录后)/.test(member)
  if (limitation && /登录|账户|账号/.test(member) && !c.publicOnly &&
      !/不影响|仍可|(?<!不)足以|已能|公开(?:信息|材料|资料)(?:即可|可以|可)/.test(member)) {
    return {kind:'ask' as const,text:'公开材料不足以核对必要结论。请决定自行登录后提供可分享的材料，或缩小核查范围。请勿发送密码或验证码。'}
  }
  return {kind:'continue' as const,text:'先用公开材料继续，不登录、不付费。请说明仍无法核对的必要结论和具体原因。'}
}
