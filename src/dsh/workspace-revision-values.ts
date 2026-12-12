// Retain only a concrete replacement, never the surrounding instruction or previous value.
export interface ValueChange {
  name?: string
  body?: true
  metric: string
  value: string
}

const number = /[+-]?\d{1,10}(?:\.\d{1,8})?/
const unit = /%|‰|毫秒|ms|秒|s|分钟|万元|亿元|元|次|人|件|GB|MB/
const quantity = number.source + String.raw`\s*(?:` + unit.source + ')'
const metric = /(?:[\p{Script=Han}A-Za-z0-9]{1,12}(?:率|时长|延迟|耗时|时间|金额|价格|人数|次数)|延迟|耗时|金额|价格|人数|次数|P\d{2})/u
const documentName = /[\p{L}\d_.-]{1,100}?\.(?:md|txt|html?)\b/iu
const pair = new RegExp('^(' + documentName.source + ')\\s*(?:和|及|与|、)\\s*(' + documentName.source + ')', 'iu')
const quoted = /‘[^’\n]*’|'[^'\n]*'|“[^”\n]*”|「[^」\n]*」|《[^》\n]*》|"[^"\n]*"|`[^`\n]*`/g
const hypothetical = /[?？]|如果|假如|假设|倘若|假定|设想|比如|例如|示例|举例|引用|引文/
const edit = new RegExp('^(' + metric.source + ')\\s*(?:(都|均)\\s*)?(?:(?:从|由)\\s*' + quantity +
  '\\s*)?(?:改为|改成|修改为|调整为|更正为|修正为|更新为|替换为|变更为|改到|改至|调至)\\s*(' + quantity + ')$', 'u')
const label = new RegExp('^(?:' + [documentName.source,metric.source,quantity].join('|') + ')$', 'iu')

function normalized(value:string) {
  return value.replace(/\s/g,'').replace(/(\.\d*?)0+(?=\D|$)/,'$1').replace(/\.(?=\D)/,'')
    .replace(/毫秒$/,'ms').replace(/秒$/,'s')
}

// Quoted labels are legal in a request. Quoted sentences and examples aren't instructions or evidence.
function plain(text:string, request:boolean, publication = false) {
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
    .replace(quoted, quote => (request || publication) && label.test(quote.slice(1,-1)) ? quote.slice(1,-1) : '…')
    .replace(/\*\*/g,'')
}

export function requestedValues(text:string): ValueChange[] {
  const changes = new Map<string,ValueChange>()
  // An unnamed target may use the body. An ambiguous set must never fall back to it.
  let names: (string | undefined)[] = [undefined]
  let body = false
  for (const sentence of plain(text,true).split(/[。;!\n]/)) {
    if (hypothetical.test(sentence) || /是否|了吗|建议/.test(sentence)) continue
    // Only a directly adjacent “从/由 <number>” may complete the preceding metric.
    const joined = sentence.replace(/,\s*(?=(?:从|由)\s*[+-]?\d)/g,' ')
    for (let part of joined.split(/,|并且?(?=把|将|修改|更新)/)) {
      part = part.trim().replace(/^@[^\s:]+[\s:]+/,'').replace(/^(?:请|麻烦|只|仅|再|帮我|你|把|将|在|\s)+/,'')
      if (/不要|不用|不必|别改|别把|别将|无需|请勿|暂不|考虑/.test(part)) continue
      part = part.replace(/^(?:修改|修订|更新|改写|编辑|调整)\s*/,'')
      const documents = [...part.matchAll(new RegExp(documentName,'giu'))]
      if (documents.length) {
        body = false
        const file = documents[0]!
        const both = documents.length === 2 && pair.exec(part)
        if (file.index !== 0 || /^(?:保留|沿用|参考|阅读)/.test(part)) names = []
        else if (both && both[1] !== both[2]) names = [both[1]!,both[2]!]
        else names = documents.length === 1 ? [file[0]] : []
        part = part.slice(both ? both[0].length : file[0].length).replace(/^\s*(?:中|里|内|:)?的?\s*(?:把|将)?\s*/,'')
      } else if (part.startsWith('正文')) {
        names = [undefined]
        body = true
        part = part.replace(/^正文(?:中|里|内|:)?的?\s*(?:把|将)?\s*/,'')
      }
      if (!names.length) continue
      if (names.length === 2) part = part.replace(/^(?:这)?(?:两|2)(?:份|个)(?:简报|报告|文件|文档|附件)(?:中|里|内)?的\s*/,'')
      const match = edit.exec(part)
      // Two documents alone don't establish which one to edit. Require “都/均”.
      if (!match || !!match[2] !== (names.length === 2)) continue
      const metric = match[1]!
      if (names.length === 2 && /其中|的|前者|后者|之一/.test(metric)) continue
      for (const name of names) {
        changes.set(JSON.stringify([name,metric,body]), {...name && {name}, ...body && {body:true}, metric, value:normalized(match[3]!)})
      }
    }
  }
  return [...changes.values()]
}

// A value must be a direct observation about this metric. Never search for a bare number,
// or use a claim that the document was edited as verification of its contents.
const endValue = /(?=\s*(?:$|[,、。;!|()\]]|\.(?!\d)))/
const transition = new RegExp('^(?:[:=|]\\s*)?(?:已)?(?:由|从|原为|原是|原来为|之前为)?\\s*' + quantity +
  '\\s*(?:,\\s*)?(?:现为|现已改为|现在为|改为|改成|调整为|修订为|修改为|更正为|修正为|更新为|升至|降至|上升到|下降到|增长至|→|->)\\s*(' +
  quantity + ')' + endValue.source)
const observation = new RegExp('^(?:(?:[:=|]|(?:依旧|仍然|仍|依然|约|现|现在|目前|实测|实际|仅|最终|当前|的值)?[为是]|(?:已)?(?:改为|调整为|更正为|修正为|更新为|升至|降至|达到|达))\\s*)?(' +
  quantity + ')' + endValue.source)
const context = /(?:^|[\s:,|、(]|(?:报告|正文|终稿|附件|文件|本月|本周|本期|本次|本轮|此次|目前|当前|最新|最终|经核查|经复核|实际|实测|其中|修订后|更新后|修改后|调整后|显示|统计|确认|结论是)(?:中|的|中的)?| 中的|\d+[年月日])$/

const qualified = /要求|预计|预期|目标|可能|计划|假想|尚未|并非|不实/
const historical = /(?:原|此前|原先|之前|原来|修订前|修改前|调整前|上期)(?:的)?\s*$/

function assertions(content:string, publication = false) {
  return plain(content,false,publication).split(/[。;!\n]/).flatMap(sentence => {
    if (!publication && /摘要|修订说明|变更说明/.test(sentence)) return []
    const condition = sentence.search(hypothetical)
    if (condition >= 0) {
      if (publication) return [sentence]
      const before = sentence.lastIndexOf(',',condition)
      if (before < 0) return []
      sentence = sentence.slice(0,before)
    }
    // Keep independent assertions even if another clause mentions a target or a forecast.
    return sentence.replace(/[ \t]+/g,' ').split(/,(?!\s*(?:现为|现已改为|现在为))/)
      .filter(clause => publication || !qualified.test(clause))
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
      if (historical.test(prefix)) continue
      const detail = sentence.slice(from).trimStart()
      const match = context.test(prefix) && (transition.exec(detail) ?? observation.exec(detail))
      if (!match || uncertain) {
        if (numeric) values.push(null)
        continue
      }
      if (/^\s*\((?:修订前|修改前|调整前|旧值|原值|上期)\)/.test(detail.slice(match[0].length))) continue
      values.push(normalized(match[1]!))
    }
  }
  return values
}

export function valueIssues(changes:readonly ValueChange[], files:readonly {name:string;content:string}[], body:string): string[] {
  const issues:string[] = []
  const cache = new Map<string,string[]>()
  function evidence(content:string) {
    const saved = cache.get(content)
    if (saved) return saved
    const sentences = assertions(content)
    cache.set(content,sentences)
    return sentences
  }
  for (const {name,metric,value,body:explicitBody} of changes) {
    const candidates = name ? files.filter(file => file.name === name) : !explicitBody && files.length ? files : [{content:body}]
    const actual = metric ? candidates.flatMap(file => observations(evidence(file.content),metric)) : []
    if ((name && candidates.length !== 1) || !actual.length || actual.some(item => item !== value)) {
      issues.push((name ? '「' + name + '」' : '正文') + '未能核实' + metric + '为 ' + value + '，请核对实际内容后重新提交。')
    }
  }
  return issues
}

const shortAnswer = new RegExp('^(?:(?:终稿|结果|结论|答案|最终结果|当前值)\\s*[:是为]?\\s*)?(' + quantity + ')$')

/** A checked attachment cannot excuse a contradictory owner-facing summary. A
 * body correction also needs its own evidence, independent of the publication. */
export function publicationValueIssues(changes:readonly ValueChange[], files:readonly {name:string;content:string}[], evidence:string, final:string): string[] {
  const issues = valueIssues(changes,files,evidence)
  if (!changes.length) return issues
  const sentences = assertions(final,true)
  const single = new Set(changes.map(change => change.metric)).size === 1
  for (const {name,metric,value,body} of changes) {
    const claims = observations(sentences,metric,true)
    const required = body || !name && !files.length
    const short = single && sentences.some(sentence => {
      const match = shortAnswer.exec(sentence.trim())
      return match && normalized(match[1]!) !== value
    })
    if (short || required && !claims.length || claims.some(claim => claim !== value)) {
      issues.push('请核对终稿中的' + metric + '，确保与修订目标 ' + value + ' 及提交的证据一致。')
    }
  }
  return issues
}
