import {offers,type QuoteProof} from './workspace-quote-proof.ts'
import {PublicationSources,type ClaimSource} from './workspace-publication-sources.ts'
import {claimEnvelope} from './workspace-claim-language.ts'
import {canonicalFacts, evidenceSpans, sectionKey, type EvidenceSpan} from './workspace-evidence-context.ts'
import type {EngagementDecision} from '../core/workspace-engagement.ts'
import type {ProofFile} from './workspace-revision-proof.ts'

export const fileOnlyNote = '〔仅核对文件，未独立审查内容〕'

/** Old releases appended the host's disclaimer before the audit section. */
export function reportBody(text:string) {
  const value = text.split('**核对记录**',1)[0]!.trim()
  return value.endsWith(fileOnlyNote) ? value.slice(0,-fileOnlyNote.length).trim() : value
}

// Preserve polarity, subjects, units and qualifiers. A substring is not an
// assertion: “通过” in “未通过” and a number from another metric prove nothing.
interface Attribution {
  title:string
  authors:readonly string[]
  sources?:readonly {seq:number;text:string;author?:string;speakerId?:string}[]
  settled?:number
  fileSeqs?:readonly number[]
  proof?:ClaimSource[]
  pricing?:QuoteProof
}

export function authorOf(value:string, attribution?:Attribution) {
  const {author}=claimEnvelope(value)
  return author && attribution?.authors.includes(author) ? author : undefined
}

function statements(value:string, attribution?:Attribution) {
  return canonicalFacts(value)
    .split(/[。!;\n]|\.(?=\s|$)/)
    .map(part => {
      const {author,summary,content,raw}=claimEnvelope(part)
      const known=author && attribution?.authors.includes(author) || summary && attribution?.title.startsWith(summary)
      return (known ? content : raw).replace(/\s+/g,'').replace(/(?:为|是|:|=)(?=[+-]?\d)/g,'')
    }).filter(Boolean)
}

/** A file title repeating the filename supplies no additional subject.
 * Mask, rather than remove, non-content so claim offsets still refer to the
 * archive. Both the relation check and statement index use this same view. */
export function publicationDocument(file:{name:string;content:string}) {
  const mask=(text:string)=>text.replace(/[^\n]/g,' ')
  const readable = /\.txt$/i.test(file.name) ? file.content : file.content
    .replace(/<!--[\s\S]*?(?:-->|$)/g,mask)
    .replace(/<(script|style|head|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,mask)
  return readable.replace(/^#\s+([^\n]+)\n/,(title,name:string)=>
    name.trim()===file.name.replace(/\.[^.]+$/,'') ? mask(title) : title)
}

export function claimKey(span:EvidenceSpan,attribution?:Attribution) {
  return JSON.stringify([sectionKey(span.section),statements(span.text,attribution)])
}

// These conventional notices make no independent assertion about the work.
// They cannot establish a result; that check runs separately on the input.
const cover = /^(?:工单回报|(?:终稿,)?(?:交付|已提交|已附上?|见|详见)?(?:技术)?(?:报告|附件|文件)(?:已附上|已提交)?|请查收|已核对|已核实|核实完毕|(?:终稿|定稿|材料|全部项目)已核[实对])$/

// Administrative summaries are not proof of their own. When a coordinator
// supplies just a receipt, an actual verified submission can speak for itself.
export function receiptOnly(text:string) {
  const parts=statements(text)
  return parts.length===1 && (cover.test(parts[0]!) ||
    /^(?:已(?:收到|复核|核对|接收|收悉)(?:第[一二三四五六七八九十0-9]+项|阶段回报|草稿|初稿|草案)|(?:初稿|草案|草稿|清单)已(?:核对|收到|接收))$/.test(parts[0]!))
}

// A delivery may drop an envelope such as “工单回报” or retain only
// an original link. Never accept an invented link or link label.
function attachmentCover(part:string, member:string, files:readonly ProofFile[]) {
  if (!files.length) return false
  if (files.some(file => part.replace(/^(?:详?见|已附上?|已提交|交付)/,'') === file.name.normalize('NFKC'))) return true
  const links = part.match(/\[[^\]\n]*\]\([^\n)]*\)/g)
  if (!links || links.join('') !== part) return false
  const original = new Set(statements(member).flatMap(line=>line.match(/\[[^\]\n]*\]\([^\n)]*\)/g) ?? []))
  return links.every(link=>original.has(link) && files.some(file=>{
    const path = link.slice(link.indexOf('](')+2,-1)
    const name = file.name.normalize('NFKC')
    return path === name || path.endsWith('/'+name)
  }))
}

// A batch summary may condense several acknowledgements, but each subject
// must have its own positive confirmation in the authorized batch.
function confirmedSubjects(statement:string, sources:Set<string>) {
  const match = /^([\p{L}、和与]{2,80})均已核对$/u.exec(statement)
  return !!match && match[1]!.split(/[、和与]/).every(subject => subject &&
    ['已经核对','已经核实','已经定稿','已核对','已核实','已定稿'].some(end=>sources.has(subject+end)))
}

/** Index the original, authorized sections. A verified quote is a selector,
 * never a new, context-free source. In particular, a quote cannot detach a
 * verdict from its subject or strip a limitation in the next sentence. */
export function publicationIssues(decision:EngagementDecision, evidence:string|undefined, member:string,
  files:readonly ProofFile[], firstBatch:readonly string[], attribution?:Attribution): string[] {
  const text = decision.text?.trim()
  if (!text || text.includes('**核对记录**') || text.includes(fileOnlyNote)) return ['请提交有效终稿正文，核对记录由宿主生成。']
  if (decision.resultEvidence?.length && !evidence) return ['终稿引用缺少本轮可核对的成果原句。']
  const output = evidenceSpans(text,true)
  const pricing=attribution?.pricing
  const displayed=pricing && offers(output)
  const key = (s:EvidenceSpan) => claimKey(s,attribution)
  const claims = new PublicationSources(output.map(key))
  const proof:ClaimSource[]=[]
  // Being in the roster does not make a participant the author of every
  // statement in the batch. Only selected, live sources can supply a byline.
  const sources = new Map(attribution?.sources?.map(row=>[row.seq,row]))
  const identities = new Map<string,Set<string>>()
  for (const {author,speakerId} of sources.values()) if (author && speakerId) {
    if (!identities.has(author)) identities.set(author,new Set())
    identities.get(author)!.add(speakerId)
  }
  const qualifiers = new Set<string>()
  const plain = new Set<string>()
  const verified = new Set(statements(evidence ?? '',attribution))
  function include(value:string, restrict:boolean, seq?:number,file?:number) {
    const author=seq === undefined ? undefined : sources.get(seq)?.author
    const spans=evidenceSpans(value)
    const prices=pricing?.source(spans,seq,file)
    for (const span of spans) {
      if (span.inactive || span.qualifies) continue
      const parts=statements(span.text,attribution)
      if (restrict && !parts.every(part=>verified.has(part))) continue
      if (restrict && decision.resultEvidence && !decision.resultEvidence.some(e=>
        (seq === undefined || e.seq===seq) && span.text.includes(e.quote.trim().replace(/[。！!；;.]$/,'')))) continue
      const signedBy=authorOf(span.text,attribution)
      if (signedBy && signedBy!==author) continue
      const id=key(span)
      const limits=span.limits.map(text=>key({...span,text}))
      claims.add(id,{seq,file,author,limits,offer:prices?.get(span)})
      if (sectionKey(span.section)==='[]' && !span.limits.length) for (const part of parts) plain.add(part)
      for (const scopeKey of limits) {
        qualifiers.add(JSON.stringify([id,scopeKey]))
      }
    }
  }
  if (evidence) {
    if (decision.resultEvidence && attribution?.sources) {
      for (const row of attribution.sources) include(row.text,true,row.seq)
    } else if (firstBatch.length) {
      firstBatch.forEach((row,i)=>include(row,false,attribution?.sources?.[i]?.seq))
    } else include(member,member.trim()!==text,attribution?.settled)
  }
  for (const [i,file] of files.entries()) {
    include(publicationDocument(file),false,attribution?.fileSeqs?.[i],i+1)
  }
  let hasClaim=false
  const unsupported=output.some((span,index)=>{
    const id=key(span)
    const author=authorOf(span.text,attribution)
    if (author && (identities.get(author)?.size ?? 0)>1) return true
    const part=statements(span.text,attribution).join('')
    if (span.inactive || !part) return true
    if (span.qualifies) return !qualifiers.has(JSON.stringify([key({...span,text:span.qualifies}),key(span)]))
    const resolved=claims.resolve(id,author,new Set(span.limits.map(text=>key({...span,text}))))
    if (resolved) {
      if (!resolved.verified) return true
      pricing?.check(displayed?.get(span),resolved.choices.map(row=>row.offer))
      if (!cover.test(part)) {
        hasClaim=true
        for (const {seq,file} of resolved.choices) {
          if (seq!==undefined && proof.length<96) proof.push({seq,file,statement:index+1})
        }
      }
      return false
    }
    if (author) return true
    if (sectionKey(span.section)!=='[]') return true
    if (files.length && attachmentCover(part,member,files)) return false
    if (cover.test(part) && (files.length || !/报告|附件|文件/.test(part))) return false
    if (firstBatch.length && confirmedSubjects(part,plain)) {
      hasClaim=true
      return false
    }
    return true
  })
  if (unsupported || !output.length || !files.length && !hasClaim) {
    return ['终稿正文与成员原句或归档文件不一致，请保留有效结论的对象、时期、数值及适用范围。']
  }
  attribution?.proof?.push(...proof)
  return []
}
