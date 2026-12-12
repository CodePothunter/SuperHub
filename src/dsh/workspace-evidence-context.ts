/** Positions belong to the original message or to one archived document.
 * Never concatenate independent sources before resolving a back-reference. */
export interface EvidenceSpan {
  start:number
  end:number
  text:string
  section:readonly string[]
  paragraph:number
  inactive?:'example'|'withdrawn'|'disputed'
  limits:string[]
  qualifies?:string
}

const illustrative = /^(?:错误(?:示例|案例|样例|演示|写法)?|反例|假设|示例|举例|假想|原稿|旧稿|作废|已撤回|仅供参考|举例说明|(?:bad |invalid )?example\b|counterexample\b)/i
const presentation = /^(?:本次|最终|实际|本轮)?(?:实际|实测|结论|结果|实测结果|验收结果|报告|正文|简报|摘要|核查结果|修订稿|终稿|核查结论|更正|修正|勘误|说明|补充说明|适用范围|限制|results?|summary)$/i
const invalid = /(?:^|[,，(（])错(?:[,，)）]|$)|作废|撤[销回]|无效|有误|错误(?!率|数|码|次数)|不(?:能|可|应|宜)采(?:用|信)|(?:请勿|切勿|勿|莫)采(?:用|信)|不要采(?:用|信)|不(?:属实|成立|准确|可信)|并非事实|已被推翻|\b(?:retracted|withdrawn|incorrect|invalid|disregard)\b/i
const reference = /^(?:此(?:数值|说法|数据|结论|结果|值|项)|这(?:一|个|条|个数)?(?:说法|数字|数值|结论|数据|结果)|以上(?:数据|结果|结论)?|上(?:一|个)?(?:句|条|述|文|面|项|段)|前(?:一|面)?(?:句|条|述|文|项|段)|原(?:结论|数据|值)|该(?:数字|数值|结论|数据|结果|说法)|previous\b|the (?:previous|above)\b)/i
const correction = /^(?:更正|修正|勘误|纠正|撤回|作废|correction\b|retraction\b)\s*[:：,，]?\s*/i
const limit = /^(?:(?:这|该|本|上述|以上|此)(?:一|个|次|轮|项|条|份)?(?:结果|结论|数据|说法|样本|统计|数值|测试|判断|建议|分析)?(?:的)?|但(?:是)?|注意|限制|范围|注|适用范围|前提|局限性|重要提示)*[\s:：,，]*(?:仅(?:限|在|供|有|对|适合|适用|覆盖|代表|统计|包含|考察|测试)|只(?:限|在|对|适用|覆盖|包含|代表|统计|有)|不(?:含|涉及|包括|涵盖|覆盖|适用于|代表)|未(?:含|涉及|覆盖|包括|涵盖|测试|计入)|不能代表|无法(?:代表|推及|推断|保证)|须以|需以|除外|受限于|仅当|前提是|limited to\b|only applies\b|excludes\b)/i
const looksDisputed = /[（(,，:：]\s*(?:但(?:是)?|注[:：]?)?\s*(?:此|该|这|上|前|原|已|有误|错误(?!率|数|码|次数)|无效|作废|请勿|不能采|不可采|不属实|撤回|incorrect|invalid|withdrawn|retracted)/i

export function sectionKey(path:readonly string[]) {
  return JSON.stringify(path.filter(title=>!presentation.test(title)))
}

// Equivalence is intentionally narrow. Compare decimals as strings, never
// as floating point. Version numbers, dates and identifiers are not quantities.
export function canonicalFacts(text:string) {
  return text.normalize('NFKC')
    .replace(/^([\p{L}]{1,14}(?:率|价格|时间|金额|耗时|延迟|次数))\s*上(期|月|周)\s*([为是]?\s*[+-]?\d+(?:\.\d+)?\s*(?:%|‰|元|秒|次|ms))\s*,\s*本\2(?=\s*[为是]?\s*[+-]?\d)/u,
      '上$2$1$3,本$2$1')
    .replace(/^上(期|月|周)([\p{L}]{1,14}(?:率|价格|时间|金额|耗时|延迟|次数))\s*([为是]?\s*[+-]?\d+(?:\.\d+)?\s*(?:%|‰|元|秒|次|ms))\s*,\s*本\1(?=\s*[为是]?\s*[+-]?\d)/u,
      '上$1$2$3,本$1$2')
    .replace(/(本次|本轮)(?=(?:的)?[\p{L}]{1,14}(?:率|次数|时长|耗时|价格|金额))/gu,'本次')
    .replace(/(?<![.\d])(\d+)\.(\d+)(?=\s*(?:[%‰]|毫秒|秒|分钟|万元|元|GB|MB|ms\b))/g,
      (_,integer:string,fraction:string)=>integer+('.'+fraction).replace(/0+$/,'').replace(/^\.$/,''))
}

function words(text:string) {
  return text.normalize('NFKC').replace(/\*\*|__|[\u200b\u2060\ufeff]/g,'').trim()
}

function subject(text:string) {
  const topic=words(text).replace(correction,'').replace(/^(?:最终|实际|实测|经复核|更正后)/,'')
  return /^(.{1,50}?)(?=(?:(?:并|尚)?[未不]?通过|失败|合格|[为是:]|\d))/.exec(topic)?.[1]
}

function title(line:string) {
  const match = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
  if (match) return {depth:match[1]!.length,name:words(match[2]!)}
  const label = /^\s*(?:\*\*([^*\n。！？！；;]+)\*\*|([^:：。]{1,60})[:：])\s*$/.exec(line)
  if (label) return {depth:7,name:words(label[1] ?? label[2]!).replace(/:$/,'')}
}

interface Discourse {
  previous?:EvidenceSpan
  topics:Map<string,EvidenceSpan>
}

/** Track heading ancestry, non-factual sections, corrections and the scope of
 * a claim before choosing excerpts. A limitation is part of its conclusion,
 * even if the coordinator quotes only the preceding, literally true sentence. */
export function evidenceSpans(value:string, display=false, context?:Discourse) {
  const result:EvidenceSpan[] = []
  const headings:{depth:number;name:string}[] = []
  let section:string[] = [], previous=context?.previous, paragraph=0, fence=''
  // Retain visible but non-evidentiary text on the output side. Quoting a
  // claim or putting it in a code block must not make it invisible to review.
  const excluded=(start:number,text:string)=>{
    result.push({start,end:start+text.length,text,section,paragraph,limits:[],inactive:'example'})
  }
  const topics=context?.topics ?? new Map<string,EvidenceSpan>()
  let setextEnd=-1,lastTitle=-1
  for (const row of value.matchAll(/[^\n]+/g)) {
    if (row.index<setextEnd) continue
    const line=row[0]
    paragraph++
    const marker = /^\s*(```|~~~)/.exec(line)?.[1]
    if (marker || fence || /^\s*>/.test(line)) {
      if (marker) fence = !fence ? marker : marker === fence ? '' : fence
      excluded(row.index,line)
      continue
    }
    const next=row.index+line.length
    const underline=/^\n {0,3}(=+|-+)[ \t]*\r?(?:\n|$)/.exec(value.slice(next,next+512))
    const heading = underline && line.trim() ? {depth:underline[1]!.startsWith('=') ? 1 : 2,name:words(line)} : title(line)
    if (heading) {
      if (display && lastTitle>=0 && headings.at(-1)!.depth>=heading.depth) excluded(lastTitle,value.slice(lastTitle,row.index))
      if (underline) setextEnd=next+underline[0].length
      lastTitle=row.index
      const before=sectionKey(section)
      while (headings.length && headings.at(-1)!.depth >= heading.depth) headings.pop()
      headings.push(heading)
      section = headings.map(h=>h.name)
      // A neutral subheading can contain a correction or a qualification
      // of the preceding sentence. Only a change of subject resets it.
      if (before !== sectionKey(section)) {
        topics.clear()
        previous = undefined
      }
      continue
    }
    const example = section.some(name=>illustrative.test(name))
    for (const span of line.matchAll(/.+?(?:[。！!；;]|\.(?=\s|$)|$)/gu)) {
      const raw=span[0], text=raw.replace(/[。！!；;.]$/,'').trim()
      if (!text || !words(text)) continue
      const correctionHeading=lastTitle>=0 && /^(?:更正|修正|勘误)$/.test(section.at(-1) ?? '')
      lastTitle=-1
      const start=row.index + span.index
      const item:EvidenceSpan={start,end:start+raw.length,text,section,paragraph,limits:[]}
      result.push(item)
      const clean=words(text).replace(/^[-*+]\s+/,'')
      if (example || illustrative.test(clean) && /:/.test(clean)) {
        item.inactive='example'
        continue
      }
      const corrected=correctionHeading || correction.test(clean)
      const rest=clean.replace(correction,'')
      const refers=reference.test(rest)
      const topic=subject(rest)
      if (refers && invalid.test(rest) || corrected) {
        // An explicit correction can name an earlier metric, even after an
        // unrelated observation. A correction without a subject refers back.
        const named=topic && topics.get(topic)
        const implicit=!topic || /^(?:数值|数字|实测值|应为|实际值?|正确|实为|改为|撤回|作废|未?通过|不通过|结论)/.test(rest)
        const target=refers ? previous : named || (implicit ? previous : undefined)
        if (target) target.inactive='withdrawn'
      }
      // “上一句作废，最终验收未通过” contains a new assertion. A
      // standalone invalidation or a parenthetical disclaimer does not.
      const rejected=[...rest.matchAll(/\([^()]*\)/g)].some(m=>invalid.test(m[0]))
      if (rejected || (refers && invalid.test(rest) && !/[,，].*(?:最终|实际|应为|改为|正确|实测)/.test(rest)) ||
          (looksDisputed.test(rest) && invalid.test(rest) && !refers)) {
        item.inactive='disputed'
        continue
      }
      // A transport envelope does not become the antecedent of “上一句”.
      if (/^(?:工单回报|阶段回报|成果回报)$/.test(clean)) continue
      if (previous && limit.test(clean)) {
        previous.limits.push(item.text)
        item.qualifies=previous.text
        continue
      }
      if (topic) topics.set(topic,item)
      previous=item
    }
  }
  if (context) context.previous=previous
  if (display && lastTitle>=0) excluded(lastTitle,value.slice(lastTitle))
  return result
}

/** Blank discarded ranges without joining unrelated words across a boundary. */
export function effectiveText(value:string,currentOnly=false) {
  const parts:string[]=[]
  let from=0
  for (const span of evidenceSpans(value)) {
    const historical=currentOnly && span.section.some(title=>/^(?:上期|上周|上月|上次|上一轮|历史数据|修订前|旧稿|原值|旧值|previous\b)/i.test(title))
    if (!span.inactive && !historical) continue
    parts.push(value.slice(from,span.start),'\n')
    from=span.end
  }
  return parts.length ? parts.join('')+value.slice(from) : value
}

interface Submission {seq:number; speakerId:string; text:string}

/** Enforce a later, explicit correction even if a coordinator cites only the
 * earlier message. Callers supply visible messages of one order, generation
 * and branch. Never link statements belonging to two different authors. */
export function revisedSources(rows:readonly Submission[]) {
  const authors=new Map<string,Discourse>()
  const originals=rows.map(row=>{
    let context=authors.get(row.speakerId)
    if (!context) {
      context={topics:new Map()}
      authors.set(row.speakerId,context)
    }
    // Carry references, never formatting or offsets, across messages.
    // Keep the initial state so a local correction remains in its own
    // source and only a later message can remove an earlier selection.
    const spans=evidenceSpans(row.text,false,context)
    const initial=spans.filter(span=>!span.inactive).map(span=>({span,count:span.limits.length}))
    return {row,initial}
  })
  const amended=new Map<number,string>()
  for (const {row,initial} of originals) {
    let from=0
    const parts:string[]=[]
    for (const {span,count} of initial) {
      if (!span.inactive && count===span.limits.length) continue
      parts.push(row.text.slice(from,span.start),'\n')
      from=span.end
    }
    if (parts.length) amended.set(row.seq,parts.join('')+row.text.slice(from))
  }
  return amended
}
