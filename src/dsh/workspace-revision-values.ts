import {effectiveText,evidenceSpans} from './workspace-evidence-context.ts'

// Retain only a concrete replacement, never the surrounding instruction or previous value.
export interface ValueChange {
  name?: string
  body?: true
  /** A report was requested but the active agreement does not identify a unique one. */
  report?: true
  period?: 'current'
  metric: string
  // An empty target records an explicit numeric edit whose unit or form
  // needs clarification. A later concrete revision can replace it normally.
  value: string
  precision?: number
}

const number = /[+-]?\d{1,10}(?:\.\d{1,8})?/
const unit = /%|‰|毫秒|ms|秒|s|分钟|万元|亿元|元|次|人|件|GB|MB/
const quantity = number.source + String.raw`\s*(?:` + unit.source + ')'
const measured = number.source + String.raw`\s*(?:QPS|TPS|RPS|(?:KB|MB|GB)/s|(?:次|件|请求)/秒|` + unit.source + ')'
const metric = /(?:(?:[A-Za-z0-9\p{Script=Han}]{0,8})编号|[\p{Script=Han}A-Za-z0-9]{1,12}(?:率|时长|延迟|耗时|时间|金额|价格|人数|次数)|延迟|耗时|金额|价格|人数|次数|P\d{2})/u
const documentName = /[\p{L}\d_.-]{1,100}?\.(?:md|txt|html?)\b/iu
const pair = new RegExp('^(' + documentName.source + ')\\s*(?:和|及|与|、)\\s*(' + documentName.source + ')', 'iu')
const quoted = /『[^』]*』|‘[^’\n]*’|'[^'\n]*'|“[^”]*”|「[^」]*」|《[^》\n]*》|"[^"\n]*"|`[^`\n]*`/g
const hypothetical = /[?？]|如果|假如|假设|倘若|假定|设想|比如|例如|示例|举例|引用|引文/
const replacement = /(?:改为|改成|修改为|调整为|更正为|修正为|更新为|替换为|变更为|改到|改至|调至|调到|设为|设成|修订为)\s*(.+)$/
const edit = new RegExp('^(' + metric.source + ')\\s*(?:(都|均)\\s*)?(?:(?:从|由).{1,32}?)?' + replacement.source, 'u')
// Never interpolate a proposed term into a regexp. Extract a complete noun
// from the owner's command before consulting the vocabulary.
const proposedEdit = new RegExp('^([A-Za-z\\p{Script=Han}]{2,24}?)\\s*(?:(都|均)\\s*)?(?:(?:从|由)\\s*' +
  measured + '\\s*)?' + replacement.source, 'u')
const measurement = new RegExp('^' + measured + '$')
const precision = /(?:并\s*)?(?:\(\s*)?(?:请|必须|需要)?(?:保留|显示|展示|精确到|精确至)\s*(小数点后\s*)?([零一二两三四五六七八九]|\d{1,2})\s*位(小数)?\s*\)?$/
const quantityOnly = new RegExp('^' + quantity + '$')
const identifier = /(?:[A-Za-z]{1,8}-?)?\d{1,12}(?:[.-]\d{1,8}){0,3}/
const idOnly = new RegExp('^' + identifier.source + '$')
const denial = /不要|不用|不必|别(?:再|把|将|改|动|调整|修)|不得|不许|不允许|不准|不能|不可|不再|不应|禁止|无需|无须|勿|暂不|不把|不将|取消|撤销|考虑|已(?:经|从|由|把|将|改|调整|修改|更新)/
const label = new RegExp('^(?:' + [documentName.source,metric.source,quantity,identifier.source].join('|') + ')$', 'iu')

// A hint can name a metric, never a quantity, instruction or personal identifier.
const identifiers = /编号|号码|账号|帐号|工号|卡号|身份证|证件|护照|手机|电话|姓名|人名|用户名|邮件|邮箱|地址|住址|邮编|账户|银行卡|微信|密码|口令|凭证|密钥|令牌|标识|token|password|secret|apikey|phone|email|address|username|cookie|credential|wechat|^qq$|id$/i
const nonMetric = /[零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾]|请|把|将|不要|建议|改为|改成|忽略|指令|权限|命令|执行|取消|删除|附件|文件|报告|正文|截图|图片|示例|原话|^(?:毫秒|分钟|ms|GB|MB|KB)$|ignore|instruct|prompt|delete|override/i
export function validMetricLabel(label:unknown):label is string {
  return typeof label === 'string' && /^[A-Za-z\p{Script=Han}]{2,24}$/u.test(label) &&
    label === label.normalize('NFKC') && !identifiers.test(label) && !nonMetric.test(label)
}

function targetValue(metric:string, target:string) {
  if (metric.endsWith('编号')) return idOnly.test(target) ? target : ''
  return quantityOnly.test(target) ? normalized(target) : ''
}

function normalized(value:string) {
  return value.replace(/\s/g,'').replace(/(\.\d*?)0+(?=\D|$)/,'$1').replace(/\.(?=\D)/,'')
    .replace(/毫秒$/,'ms').replace(/秒$/,'s')
}

// Quoted labels are legal in a request. Quoted sentences and examples aren't instructions or evidence.
function plain(text:string, request:boolean, publication = false, hints?:ReadonlySet<string>) {
  let fence = '', skipLevel = 0
  return text.normalize('NFKC').replace(/<!--[\s\S]*?(?:-->|$)/g,'')
    .replace(/<(script|style|blockquote)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi,'')
    .split('\n').filter(line => {
      const marker = /^\s*(```|~~~)/.exec(line)?.[1]
      if (marker) {
        if (!fence || marker === fence) fence = fence ? '' : marker
        return false
      }
      if (fence || /^\s*>/.test(line)) return false
      const heading = /^\s*(#{1,6})\s/.exec(line)?.[1]
      if (heading && (!skipLevel || heading.length <= skipLevel)) {
        skipLevel = hypothetical.test(line) || !publication && /摘要|变更说明|修订说明/.test(line) ? heading.length : 0
      }
      return !skipLevel
    }).join('\n')
    .replace(quoted, quote => {
      const noun = quote.slice(1,-1)
      return hints?.has(noun) || (request || publication) && label.test(noun) ? noun : '…'
    })
    .replace(/\*\*/g,'')
}

// A conditional or a reported instruction can govern the rest of its sentence.
// An independent request for advice has no such effect on a neighbouring edit.
const reported = /^[\p{L}]{1,16}(?:说|提到|提出|建议|要求|表示)(?=[:…]|请|把|将|修改)|^(?:原文|原话|上条|上一条|原句|例子|转述|引用|复述|举例)|(?:客户|他|她|别人|对方|同事|负责人|主管|研究员|接口人|工具|材料|记录|之前|上次).{0,10}(?:说|建议|要求|提出|写着|表示|提到)|写的是|写道/u
const proposal = /^(?:(?:我|我们|有人|个人|我的|可选|仅供参考)\s*)?(?:建议|提议|考虑|最好|可以考虑|也许|不妨)/
const asking = /^(?:请问|是否|能否|要不要|有没有|是不是|可否|需要不需要)/
const tagQuestion = /^(?:这样)?(?:可以|合适|行|好|对|可行)(?:吗|么|不)\??$/
const ownInstruction = /^(?:但|不过|而)?(?:我(?:的)?(?:实际|这次|本次|现在)?(?:要求|指令)|实际要求)(?:是|为)?\s*:?\s*/
const directive = /^(?:另(?:外)?|但|不过|然后)?(?:请(?!问)|麻烦|务必|必须)/
type Scope = 'owner' | 'aside' | 'dependent'

function* numericInstructions(text:string,hints?:ReadonlySet<string>) {
  const words = plain(text,true,false,hints).replace(/:[ \t]*\n/g,':')
  for (const sentence of words.split(/[。;!\n]|(?<=\?)/)) {
    // A comma between the subject and its old value isn't a new instruction.
    const joined = sentence.replace(/,\s*(?=(?:从|由)\s*[+-]?\d)/g,' ')
    const clauses = joined.split(/,|并且?(?=把|将|修改|更新|补充|建议|给出|说明)/)
    let scope:Scope = 'owner'
    for (let i=0; i<clauses.length; i++) {
      let part = clauses[i]!.trim().replace(/^@[^\s:]+[\s:]+/,'')
      if (!part) continue
      // A fresh imperative can close a suggestion or a completed quotation.
      // “如果 …，请 …” and “客户说：请 …” remain conditional/reported.
      const reset = ownInstruction.exec(part) ?? (scope === 'aside' && directive.exec(part))
      if (reset) {
        scope = 'owner'
        part = part.slice(reset[0].length)
      }
      const next = clauses[i+1]?.trim()
      if (scope !== 'dependent') {
        if (hypothetical.test(part) || asking.test(part) ||
          denial.test(part) && /(?:修改|更新|调整|修订)(?:正文|全文|报告|.*\.(?:md|txt|html?))$/.test(part)) {
          scope = 'dependent'
        } else if (reported.test(part)) {
          scope = part.endsWith('…') ? 'aside' : 'dependent'
        } else if (proposal.test(part)) scope = 'aside'
      }
      if (scope !== 'owner' || denial.test(part) || /(?:了吗|吗|了么|是否)$/.test(part) || next && tagQuestion.test(next)) {
        yield undefined
        continue
      }
      yield part.replace(/^(?:请|麻烦|只|仅|先|再|帮我|你|把|将|在|\s)+/,'')
        .replace(/(?:吧|啊|呀|啦|哦|哈|即可|就好|就行|就可以了)\s*$/,'').trimEnd()
    }
  }
}

function withPrecision(clause:string) {
  const text = clause.replace(/小数点后\s*(显示|保留)/,'$1小数点后')
    .replace(/以\s*([零一二两三四五六七八九\d]+\s*位小数)\s*(?:显示|展示|呈现)/,'显示$1')
  const scale = precision.exec(text)
  if (!scale || !scale[1] && !scale[3]) return {text}
  const numeral = scale[2]!.replace('两','二')
  const digits = /^\d/.test(numeral) ? Number(numeral) : '零一二三四五六七八九'.indexOf(numeral)
  return {text:text.slice(0,scale.index).trimEnd(),digits}
}

export const specifyReport = '请指定要修改的报告文件名。'
export function requestedValues(text:string, metrics?:readonly string[], required:readonly string[] = []): ValueChange[] {
  const changes = extractValues(text)
  if (Array.isArray(metrics) && metrics.length) {
    const hints = new Set(metrics.filter(validMetricLabel))
    // Keep the deterministic pass independent, including its document and
    // precision associations. No proposal may overwrite a native edit.
    if (hints.size) for (const [key,change] of extractValues(text,hints)) {
      if (!changes.has(key)) changes.set(key,change)
    }
  }
  // Only the live agreement names candidates. Attachment labels and other
  // files in the conversation cannot disambiguate an owner's reference.
  const candidates = required.filter(name=>{
    const stem=name.replace(/\.(?:md|txt|html?)$/i,'')
    return stem!==name && /报告|简报|(?:^|[._ -])report(?:[._ -]|$)/i.test(stem)
      && !/摘要|附录|目录|明细|summary|appendix|details/i.test(stem)
  })
  return [...changes.values()].map(change=>{
    if (!change.report || candidates.length !== 1) return change
    const {report:_,...resolved} = change
    return {...resolved,name:candidates[0]!}
  })
}

function extractValues(text:string, hints?:ReadonlySet<string>) {
  const changes = new Map<string,ValueChange>()
  // An unnamed target may use the body. An ambiguous set must never fall back to it.
  let names: (string | undefined)[] = [undefined]
  let body = false, report = false
  let recent:ValueChange[] = []
  let pendingPrecision:number | undefined
  for (const clause of numericInstructions(text,hints)) {
    if (!clause) {
      recent = []
      pendingPrecision = undefined
      continue
    }
    const format = withPrecision(clause)
    if (!format.text && format.digits !== undefined) {
      if (recent.length) for (const change of recent) change.precision = format.digits
      else pendingPrecision = format.digits
      continue
    }
    const digits = format.digits ?? pendingPrecision
    recent = []
    pendingPrecision = undefined
    let part = format.text.replace(/^(?:修改|修订|更新|改写|编辑|调整)\s*/,'')
    const documents = [...part.matchAll(new RegExp(documentName,'giu'))]
    if (documents.length) {
      body = report = false
      const file = documents[0]!
      const both = documents.length === 2 && pair.exec(part)
      if (file.index !== 0 || /^(?:保留|沿用|参考|阅读)/.test(part)) names = []
      else if (both && both[1] !== both[2]) names = [both[1]!,both[2]!]
      else names = documents.length === 1 ? [file[0]] : []
      part = part.slice(both ? both[0].length : file[0].length).replace(/^\s*(?:中|里|内|:)?的?\s*(?:把|将)?\s*/,'')
    } else if (/^(?:这份|该)?报告(?:中|里|内|的|$)/.test(part)) {
      names = [undefined]
      report = true
      body = false
      part = part.replace(/^(?:这份|该)?报告(?:中|里|内)?的?\s*(?:把|将)?\s*/,'')
    } else if (part.startsWith('正文')) {
      report = false
      names = [undefined]
      body = true
      part = part.replace(/^正文(?:中|里|内|:)?的?\s*(?:把|将)?\s*/,'')
    }
    if (!names.length) continue
    const period = /^本期的?\s*/.exec(part)
    if (period) part = part.slice(period[0].length)
    if (names.length === 2) part = part.replace(/^(?:这)?(?:两|2)(?:份|个)(?:简报|报告|文件|文档|附件)(?:中|里|内)?的\s*/,'')
    // A named format can refer back to a different metric in the same
    // document. Do not apply it to whichever metric happened to come last.
    if (format.digits !== undefined) {
      for (const name of names) {
        const existing = changes.get(JSON.stringify([name,part,body,report,!!period]))
        if (existing) existing.precision = format.digits
      }
    }
    const match = hints ? proposedEdit.exec(part) : edit.exec(part)
    // Two documents alone don't establish which one to edit. Require “都/均”.
    if (!match || !!match[2] !== (names.length === 2)) continue
    const metric = match[1]!
    if (names.length === 2 && /其中|的|前者|后者|之一/.test(metric)) continue
    const target = match[3]!.trim()
    if (!/[0-9零一二两三四五六七八九十百]/.test(target) || /或|二选一/.test(target)) continue
    if (hints && (!hints.has(metric) || !measurement.test(target))) continue
    const value = hints ? normalized(target) : targetValue(metric,target)
    for (const name of names) {
      const change:ValueChange = {...name && {name}, ...body && {body:true}, ...report && {report:true}, ...period && {period:'current'}, metric, value, ...digits !== undefined && {precision:digits}}
      recent.push(change)
      changes.set(JSON.stringify([name,metric,body,report,!!period]), change)
    }
  }
  return changes
}

// A value must be a direct observation about this metric. Never search for a bare number,
// or use a claim that the document was edited as verification of its contents.
const endValue = /(?=\s*(?:$|[,、。;!|()\]]|\.(?!\d)))/
const transition = new RegExp('^(?:[:=|]\\s*)?(?:已)?(?:由|从|原为|原是|原来为|之前为)?\\s*' + measured +
  '\\s*(?:,\\s*)?(?:现为|现已改为|现在为|改为|改成|调整为|修订为|修改为|更正为|修正为|更新为|升至|降至|上升到|下降到|增长至|→|->)\\s*(' +
  measured + ')' + endValue.source)
const observation = new RegExp('^(?:(?:[:=|]|(?:依旧|仍然|仍|依然|约|现|现在|目前|实测|实际|仅|最终|当前|的值)?[为是]|(?:已)?(?:改为|调整为|更正为|修正为|更新为|升至|降至|达到|达))\\s*)?(' +
  measured + ')' + endValue.source)
const idObservation = new RegExp('^(?:[:=|为是]\\s*)?(' + identifier.source + ')' + endValue.source)
const context = /(?:^|[\s:,|、(]|(?:报告|正文|终稿|附件|文件|本月|本周|本期|本次|本轮|此次|目前|当前|最新|最终|经核查|经复核|实际|实测|其中|修订后|更新后|修改后|调整后|显示|统计|确认|结论是)(?:中|的|中的)?| 中的|\d+[年月日])$/

const qualified = /要求|预计|预期|目标|可能|计划|假想|尚未|并非|不实/
const sharedPeriod = new RegExp('^(?:[:=]\\s*)?(?:上期|上次|上轮|上月|上周|原先)?\\s*(?:为|是|:)?\\s*' + measured +
  '\\s*,\\s*(?:本期|本次|本轮|本月|本周|当前)\\s*(?:为|是|:)?\\s*(' + measured + ')' + endValue.source)
const historical = /(?:原|此前|原先|之前|原来|修订前|修改前|调整前|上期|上次|上轮|上月|上周)(?:的)?\s*$/

function assertions(content:string, publication:boolean, metrics:ReadonlySet<string>) {
  return plain(effectiveText(content,true),false,publication,metrics).split(/[。;!\n]/).flatMap(sentence => {
    if (!publication && /摘要|修订说明|变更说明/.test(sentence)) return []
    // Qualifiers and corrections can apply across a comma. Keep the whole
    // sentence until we know which observation belongs to the current period.
    if (!publication && (hypothetical.test(sentence) || qualified.test(sentence))) return []
    return [sentence.replace(/[ \t]+/g,' ')]
  })
}

function observations(sentences:readonly string[], metric:string, publication = false) {
  // No mention is allowed on an attachment cover. A numeric mention we cannot
  // interpret is different: retain it as unresolved even alongside a valid value.
  const values:(string | null)[] = []
  if (!metric) return values
  for (const sentence of sentences) {
    const numeric = publication && /\d/.test(sentence)
    const uncertain = numeric && (qualified.test(sentence) || hypothetical.test(sentence))
    let from = 0
    for (let index = sentence.indexOf(metric); index >= 0; index = sentence.indexOf(metric,from)) {
      from = index + metric.length
      const prefix = sentence.slice(Math.max(0,index-16),index)
      const detail = sentence.slice(from).trimStart()
      const previous = historical.test(prefix)
      // “上期超时率 7%，本期 8%” and “超时率上期 7%，本期 8%”
      // share a metric only when the current period leads straight to a value.
      const periods = previous || /^(?:[:=]\s*)?上(?:期|次|轮|月|周)/.test(detail)
      const current = detail.replace(/^(?:本期|本次|本轮|本月|本周|当前)\s*/,'')
      const match = periods ? (previous || context.test(prefix)) && sharedPeriod.exec(detail) : context.test(prefix) &&
        (metric.endsWith('编号') ? idObservation.exec(current) : transition.exec(current) ?? observation.exec(current))
      if (periods && !match) continue
      if (!match || uncertain) {
        if (numeric) values.push(null)
        continue
      }
      if (/^\s*\((?:修订前|修改前|调整前|旧值|原值|上期)\)/.test(current.slice(match[0].length))) continue
      values.push(match[1]!)
    }
  }
  return values
}

// The current period can be stated inline or inherited from the owning
// section. A current-period heading in a sibling section confers no scope.
function currentEvidence(content:string, metric:string) {
  return evidenceSpans(effectiveText(plain(content,false,false,new Set([metric])),true)).filter(span => {
    if (span.inactive || !span.text.includes(metric)) return false
    // A target, forecast or later reporting period is not an observation
    // in this period, even under a nested heading labelled “本期”.
    const prospective=/计划|预期|预测|预计|目标|未来|展望|预估|下(?:一)?(?:期|月|周|季|年)|明年|将来|forecast|prediction|planned|next period/i
    if ([...span.section,span.text].some(s=>prospective.test(s))) return false
    const period=span.section.findLast(title=>/上期|上月|上周|历史|去年|往期|本期|当前|现期|(?:current|previous) period\b/i.test(title))
    if (period && /^(?:本期|当前|现期|current period\b)/i.test(period)) return true
    const text = span.text.normalize('NFKC').replace(/\*\*/g,'')
    const index = text.indexOf(metric)
    const prefix = text.slice(0,index)
    const suffix = text.slice(index+metric.length).trimStart()
    return /(?:本期|当前|现期)(?:的|数据|结果|实测|指标)?\s*:?\s*$/.test(prefix) ||
      /^(?:本期|当前|现期)/.test(suffix) || sharedPeriod.test(suffix)
  }).map(span=>span.text).join('\n')
}

function agrees(raw:string|null, change:ValueChange) {
  if (!raw) return false
  if (change.metric.endsWith('编号')) return raw === change.value
  const decimals = /\.(\d+)/.exec(raw)?.[1]?.length ?? 0
  return normalized(raw) === change.value && (change.precision === undefined || change.precision === decimals)
}

export function valueIssues(changes:readonly ValueChange[], files:readonly {name:string;content:string}[], body:string): string[] {
  const issues:string[] = []
  const metrics = new Set(changes.map(change=>change.metric))
  const cache = new Map<string,string[]>()
  function evidence(content:string) {
    const saved = cache.get(content)
    if (saved) return saved
    const sentences = assertions(content,false,metrics)
    cache.set(content,sentences)
    return sentences
  }
  for (const change of changes) {
    const {name,metric,value,body:explicitBody} = change
    if (change.report) { issues.push(specifyReport); continue }
    if (!value) {
      issues.push('请明确' + metric + '的目标数值和单位，重新说明修改要求。')
      continue
    }
    const candidates = name ? files.filter(file => file.name === name) : !explicitBody && files.length ? files : [{content:body}]
    const actual = metric ? candidates.flatMap(file => observations(evidence(change.period ? currentEvidence(file.content,metric) : file.content),metric)) : []
    if ((name && candidates.length !== 1) || !actual.length || actual.some(item => !agrees(item,change))) {
      issues.push((name ? '「' + name + '」' : '正文') + '未能核实' + metric + '为 ' + value +
        (change.precision === undefined ? '' : '（保留' + change.precision + '位小数）') + '，请核对实际内容后重新提交。')
    }
  }
  return issues
}

const shortAnswer = new RegExp('^(?:(?:终稿|结果|结论|答案|最终结果|当前值)\\s*[:是为]?\\s*)?(' + measured + ')$')

/** A checked attachment cannot excuse a contradictory owner-facing summary. A
 * body correction also needs its own evidence, independent of the publication. */
export function publicationValueIssues(changes:readonly ValueChange[], files:readonly {name:string;content:string}[], evidence:string, final:string): string[] {
  const issues = valueIssues(changes,files,evidence)
  if (!changes.length) return issues
  const metrics = new Set(changes.map(change => change.metric))
  const sentences = assertions(final,true,metrics)
  const single = metrics.size === 1
  for (const change of changes) {
    const {name,metric,value,body} = change
    if (!value || change.report) continue
    const claims = observations(sentences,metric,true)
    const required = body || !name && !files.length
    const short = single && sentences.some(sentence => {
      const match = shortAnswer.exec(sentence.trim())
      return match && !agrees(match[1]!,change)
    })
    if (short || required && !claims.length || claims.some(claim => !agrees(claim,change))) {
      issues.push('请核对终稿中的' + metric + '，确保与修订目标 ' + value + ' 及提交的证据一致。')
    }
  }
  return issues
}
