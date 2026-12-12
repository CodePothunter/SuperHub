// Retain only a concrete replacement, never the surrounding instruction or previous value.
export interface ValueChange {
  name?: string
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
function plain(text:string, request:boolean) {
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
        skipLevel = hypothetical.test(line) || /摘要|变更说明|修订说明/.test(line) ? heading.length : 0
      }
      return !skipLevel
    }).join('\n')
    .replace(quoted, quote => request && label.test(quote.slice(1,-1)) ? quote.slice(1,-1) : '…')
    .replace(/\*\*/g,'')
}

export function requestedValues(text:string): ValueChange[] {
  const changes = new Map<string,ValueChange>()
  // An unnamed target may use the body. An ambiguous set must never fall back to it.
  let names: (string | undefined)[] = [undefined]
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
        const file = documents[0]!
        const both = documents.length === 2 && pair.exec(part)
        if (file.index !== 0 || /^(?:保留|沿用|参考|阅读)/.test(part)) names = []
        else if (both && both[1] !== both[2]) names = [both[1]!,both[2]!]
        else names = documents.length === 1 ? [file[0]] : []
        part = part.slice(both ? both[0].length : file[0].length).replace(/^\s*(?:中|里|内|:)?的?\s*(?:把|将)?\s*/,'')
      }
      if (!names.length) continue
      if (names.length === 2) part = part.replace(/^(?:这)?(?:两|2)(?:份|个)(?:简报|报告|文件|文档|附件)(?:中|里|内)?的\s*/,'')
      const match = edit.exec(part)
      // Two documents alone don't establish which one to edit. Require “都/均”.
      if (!match || !!match[2] !== (names.length === 2)) continue
      const metric = match[1]!
      if (names.length === 2 && /其中|的|前者|后者|之一/.test(metric)) continue
      for (const name of names) {
        changes.set(JSON.stringify([name,metric]), {...name && {name}, metric, value:normalized(match[3]!)})
      }
    }
  }
  return [...changes.values()]
}

// A value must be a direct observation about this metric. Never search for a bare number,
// or use a claim that the document was edited as verification of its contents.
const observation = new RegExp('^(?:(?:[:=|]|为|是|达到|达|实测为|仍为|约为)\\s*)?' +
  '(?:(?:由|从)\\s*' + quantity + '\\s*(?:升至|降至|上升到|下降到|增长至)\\s*)?(' + quantity +
  ')(?=\\s*(?:$|[,、。;!|()\\]]|\\.(?!\\d)))')
const context = /(?:^|[\s:,|、(]|本月|本周|本期|本次|目前|当前|最新|实际|实测|其中|修订后|更新后|\d+[年月日])$/

function assertions(content:string) {
  return plain(content,false).split(/[。;!\n]/).filter(sentence =>
    !hypothetical.test(sentence) && !/摘要|要求|预计|预期|目标|可能|计划|假想|修订说明|变更说明|尚未|并非|不实/.test(sentence))
}

function observations(sentences:readonly string[], metric:string) {
  const values:string[] = []
  for (const sentence of sentences) {
    let from = 0
    for (let index = sentence.indexOf(metric); index >= 0; index = sentence.indexOf(metric,from)) {
      from = index + metric.length
      if (!context.test(sentence.slice(Math.max(0,index-16),index))) continue
      const match = observation.exec(sentence.slice(from).trimStart())
      if (match) values.push(normalized(match[1]!))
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
  for (const {name,metric,value} of changes) {
    const candidates = name ? files.filter(file => file.name === name) : files.length ? files : [{content:body}]
    const actual = metric ? candidates.flatMap(file => observations(evidence(file.content),metric)) : []
    if ((name && candidates.length !== 1) || !actual.length || actual.some(item => item !== value)) {
      issues.push((name ? '「' + name + '」' : '正文') + '未能核实' + metric + '为 ' + value + '，请核对实际内容后重新提交。')
    }
  }
  return issues
}
