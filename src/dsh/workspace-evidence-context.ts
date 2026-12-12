import {disputedOffer,OfferBook,type Offer,type QuoteScope} from './workspace-quote-proof.ts'
import {claimLanguage, claimTarget, headingRole, isClaimHeading, isCorrectionHeading, isLimitHeading} from './workspace-claim-language.ts'
import {historicalHeading, historicalLabel, layout, type Heading} from './workspace-evidence-structure.ts'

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
export function sectionKey(path:readonly string[]) {
  return JSON.stringify(path.filter(title=>!isClaimHeading(title)))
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

interface SectionState {
  previous?:EvidenceSpan
  topics:Map<string,EvidenceSpan>
}

interface Discourse {
  previous?:EvidenceSpan
  sections:Map<string,SectionState>
  prices?:OfferBook
}

/** Track heading ancestry, non-factual sections, corrections and the scope of
 * a claim before choosing excerpts. A limitation is part of its conclusion,
 * even if the coordinator quotes only the preceding, literally true sentence. */
export function evidenceSpans(value:string, display=false, context?:Discourse) {
  const result:EvidenceSpan[] = []
  const headings:Heading[] = []
  let section:string[] = [], paragraph=0, fence=''
  let lastClaim:EvidenceSpan|undefined
  // Retain visible but non-evidentiary text on the output side. Quoting a
  // claim or putting it in a code block must not make it invisible to review.
  const excluded=(start:number,text:string)=>{
    result.push({start,end:start+text.length,text,section,paragraph,limits:[],inactive:'example'})
  }
  const sections=context?.sections ?? new Map<string,SectionState>()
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
    const {heading,underline,closeAt,start:offset,content}=layout(line,value.slice(next,next+512))
    if (heading || headings.length && headings.at(-1)!.depth>=closeAt) {
      if (display && lastTitle>=0 && headings.at(-1)!.depth>=closeAt) excluded(lastTitle,value.slice(lastTitle,row.index))
      while (headings.length && headings.at(-1)!.depth>=closeAt) headings.pop()
      if (heading) {
        if (underline) setextEnd=next+underline
        lastTitle=row.index
        headings.push(heading)
      } else lastTitle=-1
      section = headings.map(h=>h.name)
      if (heading) continue
    }
    // Return to the same subject even when a different object intervened.
    // Each author owns a separate set of section histories. Only an explicit
    // back-reference in a new, unheaded message can cross the last heading.
    const path=sectionKey(section)
    const state=sections.get(path) ?? {topics:new Map<string,EvidenceSpan>(),previous:undefined}
    sections.set(path,state)
    const {topics}=state
    const example = section.some(name=>illustrative.test(name))
    const withdrawnSection = section.some(name=>headingRole(name)==='withdrawn')
    for (const span of content.matchAll(/.+?(?:[。！!；;]|\.(?=\s|$)|$)/gu)) {
      const raw=span[0], text=raw.replace(/[。！!；;.]$/,'').trim()
      if (!text || !words(text)) continue
      const correctionHeading=isCorrectionHeading(section.at(-1) ?? '')
      lastTitle=-1
      const start=row.index + offset + span.index
      const item:EvidenceSpan={start,end:start+raw.length,text,section,paragraph,limits:[]}
      result.push(item)
      const clean=words(text).replace(/^[-*+]\s+/,'')
      if (withdrawnSection) {
        item.inactive='withdrawn'
        continue
      }
      if (example || illustrative.test(clean) && /:/.test(clean)) {
        item.inactive='example'
        continue
      }
      // Resolve the subject before applying any change to prior evidence.
      // A named correction cannot cancel a different, more recent result.
      const {topic,retract,disputed,limit}=claimLanguage(clean,correctionHeading)
      const previous=!lastClaim && path==='[]' && context?.previous ? context.previous : state.previous
      const withdrawn=claimTarget(retract,previous,topics)
      if (withdrawn) withdrawn.inactive='withdrawn'
      if (disputed) {
        item.inactive='disputed'
        continue
      }
      // A transport envelope does not become the antecedent of “上一句”.
      if (/^(?:工单回报|阶段回报|成果回报)$/.test(clean)) continue
      // An explicit scope heading governs its entire block. A recognized
      // subject narrows that scope. An unfamiliar label inside the block
      // cannot silently detach the condition from the preceding claim.
      const limited=claimTarget(limit,previous,topics) ??
        (!retract && isLimitHeading(section.at(-1) ?? '') ? previous : undefined)
      if (limited) {
        limited.limits.push(item.text)
        item.qualifies=limited.text
        continue
      }
      if (topic) topics.set(topic,item)
      state.previous=lastClaim=item
    }
  }
  if (context && lastClaim) context.previous=lastClaim
  if (display && lastTitle>=0) excluded(lastTitle,value.slice(lastTitle))
  return result
}

/** Blank discarded ranges without joining unrelated words across a boundary. */
export function effectiveText(value:string,currentOnly=false) {
  const parts:string[]=[]
  let from=0
  for (const span of evidenceSpans(value)) {
    const historical=currentOnly && (span.section.some(title=>historicalHeading.test(title)) || historicalLabel(span.text))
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
export function revisedSources(rows:readonly Submission[],pricing?:QuoteScope) {
  const authors=new Map<string,Discourse>()
  const pending=new WeakSet<Offer>()
  const originals=rows.map(row=>{
    let context=authors.get(row.speakerId)
    if (!context) {
      context={sections:new Map(),...pricing && !pricing.cancelled && {prices:new OfferBook()}}
      authors.set(row.speakerId,context)
    }
    // Carry references, never formatting or offsets, across messages.
    // Keep the initial state so a local correction remains in its own
    // source and only a later message can remove an earlier selection.
    const spans=evidenceSpans(row.text,false,context)
    const prices=context.prices?.read(spans)
    const local=prices?.size ? new Set(spans) : undefined
    const initial=spans.filter(span=>!span.inactive).map(span=>{
      const offer=prices?.get(span)
      // A bare repetition in a later message is not a confirmation.
      // Keep the original annotation for the local publication audit.
      const status=offer && context.prices?.lastStatus.get(offer)
      const repeated=offer && pending.has(offer) && offer.verification==='pending' && !(status && local?.has(status))
      return {span,count:span.limits.length,offer,terms:offer?.restrictions.size,disputed:offer && disputedOffer(offer),repeated}
    })
    if (prices) for (const offer of prices.values()) {
      if (offer.verification==='pending') pending.add(offer)
      else pending.delete(offer)
    }
    return {row,initial}
  })
  const amended=new Map<number,string>()
  for (const {row,initial} of originals) {
    let from=0
    const parts:string[]=[]
    for (const {span,count,offer,terms,disputed,repeated} of initial) {
      if (!repeated && !span.inactive && count===span.limits.length && (!offer || disputed ||
        !disputedOffer(offer) && terms===offer.restrictions.size)) continue
      parts.push(row.text.slice(from,span.start),'\n')
      from=span.end
    }
    if (parts.length) amended.set(row.seq,parts.join('')+row.text.slice(from))
  }
  return amended
}
