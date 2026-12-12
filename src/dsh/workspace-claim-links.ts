import type {ClaimConstraint, ClaimLink, EngagementInput, ResultExcerpt} from '../core/workspace-engagement.ts'
import {OfferBook,type Offer,type QuoteProof} from './workspace-quote-proof.ts'
import {workspaceFingerprint as digest} from './superhub-goals.ts'
import {canonicalFacts,evidenceSpans,sectionKey,type EvidenceSpan} from './workspace-evidence-context.ts'
import {authorOf,claimKey,publicationDocument} from './workspace-publication.ts'

const anchor = (value:string) => digest(value.trim().replace(/[。！!；;.]$/,'').trim())

/** A model can flag an additional dependency, never declare a claim valid.
 * Resolve literal quotes against one visible record. Only fingerprints, not
 * another copy of the document, need to survive the handoff. */
export function parseClaimLinks(raw:unknown,input:EngagementInput,selected?:number[]) {
  if (!Array.isArray(raw) || raw.length>12) return
  const links:ClaimLink[]=[]
  for (const item of raw) {
    if (!item || typeof item!=='object' || Object.keys(item).some(k=>!['seq','file','kind','claim','context'].includes(k))) return
    const {seq,file,kind,claim,context}=item
    if (!Number.isSafeInteger(seq) || selected && !selected.includes(seq) ||
        !['withdrawn','requires','historical','pending','confirmed'].includes(kind)) return
    const row=[input.source,...input.messages].find(row=>row.seq===seq)
    if (!row || row.speakerId==='owner' || row.speakerId==='host' || input.order && input.order.id!==row.workOrderId) return
    const documents=row.attachments?.filter(f=>f.label===file)
    const source=file===undefined ? row.text : typeof file==='string' && file.trim() && documents?.length===1 ? documents[0]!.excerpt : undefined
    if (!source || ![claim,context].every(s=>typeof s==='string' && s.trim() && s.length<=1200 && source.includes(s)) ||
        anchor(claim)===anchor(context)) return
    links.push({seq,kind,claim:anchor(claim),context:anchor(context),...file!==undefined && {file:digest(file)}})
  }
  return links
}

interface Source {seq:number;text:string;author:string;speakerId?:string}
interface Document {seq:number;label:string;name:string;content:string}
interface Restriction {seq:number;file?:number;span:EvidenceSpan}

const unavailable='结论所依赖的原句无法在本轮授权材料中唯一定位，请核对出处和适用条件。'

// An archive can be relinked under a new label and a message can be sent
// again. Neither gives the coordinator permission to drop known limitations.
// A different contributor or generation starts afresh.
function basis(row:Source,file?:Document) {
  // Retain indentation (list ownership) while ignoring a final newline
  // or a change in line-ending convention.
  const content=(file?.content ?? row.text).replace(/\r\n/g,'\n').trimEnd()
  return digest([row.speakerId ?? row.author,file ? 'file' : 'message',content])
}

function origin(row:Source,file?:Document) {
  return digest([row.speakerId ?? row.author,file ? ['file',file.name] : ['message']])
}

function priceIdentity(span:EvidenceSpan,offer:Offer) {
  // Retain the currency. Only explicit CNY denominations are interchangeable.
  const amount=offer.value.replace(/^(?:人民币|CNY|RMB)([0-9.]+)$/i,'$1元')
  return digest([sectionKey(span.section),offer.supplier,offer.period,canonicalFacts(amount)])
}

/** The reader may omit a known pending check. Save the same fingerprints
 * from the host's existing price audit, scoped to this author and document. */
export function pendingPrices(audit:QuoteProof,sources:readonly Source[],files:readonly Document[],title:string) {
  const attribution={title,authors:sources.map(s=>s.author)}
  const result:ClaimConstraint[]=[]
  const fingerprints=new Map<Source|Document,string>()
  for (const {seq,file,span,offer,context} of audit.pending) {
    const row=sources.find(s=>s.seq===seq)
    const doc=file===undefined ? undefined : files[file]
    if (!row || file!==undefined && doc?.seq!==seq) continue
    const id=fingerprints.get(doc ?? row) ?? basis(row,doc)
    fingerprints.set(doc ?? row,id)
    result.push({basis:id,observed:true,kind:'pending',claim:anchor(span.text),context:anchor(context.text),
      location:{origin:origin(row,doc),statement:digest(claimKey(span,attribution)),offer:priceIdentity(span,offer),
        contextStatement:digest(claimKey(context,attribution))}})
  }
  return result
}

// Quotes from models always have to match literal originals. On resubmission,
// compare previously verified statements using the same subject, hierarchy
// and equivalences as publication (including presentation-only headings).
function indexSource(value:string,attribution:{title:string;authors:string[]}) {
  const spans=evidenceSpans(value)
  const literal=new Map<string,EvidenceSpan[]>()
  const verified=new Map<string,EvidenceSpan[]>()
  function add(index:Map<string,EvidenceSpan[]>,id:string,span:EvidenceSpan) {
    if (!index.has(id)) index.set(id,[])
    index.get(id)!.push(span)
  }
  for (const span of spans) {
    add(literal,anchor(span.text),span)
    add(verified,digest(claimKey(span,attribution)),span)
  }
  // Only price relations need an offer index. The claim and its status
  // must refer to the very same instance, not merely similar wording.
  const book=new OfferBook()
  let offers:ReturnType<OfferBook['read']>|undefined
  const prices=new Map<string,EvidenceSpan[]>()
  const identities=new Map<EvidenceSpan,string>()
  function indexPrices() {
    if (offers) return offers
    offers=book.read(spans)
    for (const [span,offer] of offers) {
      const id=priceIdentity(span,offer)
      add(prices,id,span)
      identities.set(span,id)
    }
    return offers
  }
  function find(id:string,statement?:string,offer?:string) {
    if (offer) {
      indexPrices()
      if (prices.has(offer)) return prices.get(offer)!
    }
    return (statement===undefined ? literal.get(id) : verified.get(statement)) ?? []
  }
  function pending(claim:EvidenceSpan,context:EvidenceSpan|undefined,carried:boolean) {
    const offer=indexPrices().get(claim)
    if (!offer) return false
    const linked=context && book.notes.get(context)===offer
    if (!linked && !carried) return false
    const last=book.lastStatus.get(offer)
    return !(offer.verification==='confirmed' && last && (!linked || last.start>=context.start))
  }
  return {spans,find,pending,identities}
}

export function reapplyClaimLinks(proposed:readonly ClaimLink[],prior:readonly ClaimConstraint[],
  sources:readonly Source[],files:readonly Document[],title='') {
  if (!prior.length) return proposed
  const attribution={title,authors:sources.map(s=>s.author)}
  const byVersion=new Map<string,ClaimConstraint[]>()
  const byOrigin=new Map<string,ClaimConstraint[]>()
  for (const item of prior) {
    if (!byVersion.has(item.basis)) byVersion.set(item.basis,[])
    byVersion.get(item.basis)!.push(item)
    const id=item.location?.origin
    if (!id) continue // Older receipts prove the exact version only.
    if (!byOrigin.has(id)) byOrigin.set(id,[])
    byOrigin.get(id)!.push(item)
  }
  const result=[...proposed]
  const key=({seq,kind,file,claim,context}:ClaimLink)=>JSON.stringify([seq,kind,file,claim,context])
  const seen=new Set(result.map(key))
  function add(row:Source,file?:Document) {
    const version=basis(row,file)
    const exact=byVersion.get(version) ?? []
    const carried=byOrigin.get(origin(row,file)) ?? []
    let indexed:ReturnType<typeof indexSource>|undefined
    const attached=file && {file:digest(file.label)}
    // An unchanged original still carries the very same status. Its
    // normal audit supplies the same gap as before. Only a changed
    // original needs the host's saved restriction to be reattached.
    for (const {kind,claim,context,observed} of exact) {
      if (observed) continue
      const link={seq:row.seq,kind,claim,context,...attached}
      const id=key(link)
      if (!seen.has(id)) { result.push(link); seen.add(id) }
    }
    const restored=new Set<string>()
    for (const {kind,claim,context,location,observed,basis:previous} of carried) {
      if (observed && previous===version) continue
      const link={seq:row.seq,kind,claim,context,...attached,location}
      if (!location || seen.has(key(link)) && (kind!=='pending' || exact.length)) continue
      const id=digest(link)
      if (restored.has(id)) continue
      restored.add(id)
      indexed ??= indexSource(file ? publicationDocument(file) : row.text,attribution)
      if (indexed.find(claim,location.statement,location.offer).length) result.push(link)
    }
  }
  for (const row of sources) add(row)
  for (const file of files) {
    const row=sources.find(s=>s.seq===file.seq)
    if (row) add(row,file)
  }
  return result
}

/** Re-resolve against the complete selected originals, never the preview.
 * The original proof must pass independently. These constraints can only
 * remove a route to publication. They cannot suppress a conflicting number. */
export function checkClaimLinks(links:readonly ClaimLink[],sources:readonly Source[],files:readonly Document[],
  text:string,title:string,quotedSources?:ReadonlySet<number>,quotes?:readonly ResultExcerpt[]) {
  const issues=new Set<string>()
  const excluded:Restriction[]=[]
  const constraints:ClaimConstraint[]=[]
  const output=evidenceSpans(text,true)
  const attribution={title,authors:sources.map(s=>s.author)}
  const key=(s:EvidenceSpan)=>claimKey(s,attribution)
  const cache=new Map<string,ReturnType<typeof indexSource>>()
  for (const link of links) {
    const {seq,kind}=link
    const row=sources.find(s=>s.seq===seq)
    const matching=link.file ? files.flatMap((file,i)=>file.seq===seq && digest(file.label)===link.file ? [i] : []) : []
    const file=matching.length===1 ? matching[0] : undefined
    const source=link.file ? file===undefined ? undefined : publicationDocument(files[file]!) : row?.text
    if (!row || !source) { issues.add(unavailable); continue }
    const indexed=cache.get(source) ?? indexSource(source,attribution)
    cache.set(source,indexed)
    const {spans,find}=indexed
    const {location}=link
    const claims=find(link.claim,location?.statement,location?.offer)
    const claim=claims[0]
    const heading=!location?.contextStatement && claim?.section.some(h=>anchor(h)===link.context)
    const details=heading ? [] : find(link.context,location?.contextStatement)
    const context=details[0]
    const quoted=file!==undefined || !quotedSources || quotedSources.has(seq)
    // A different author's explicit, complete proof can stand on its own.
    // A quote of an unrelated sentence cannot clear the file's restriction.
    const independent=(span:EvidenceSpan)=>file!==undefined && quotedSources && !quotedSources.has(seq) &&
      quotes?.some(quote=>{
        if (quote.kind==='support' || !quotedSources.has(quote.seq)) return false
        const witness=sources.find(s=>s.seq===quote.seq)
        return witness?.speakerId && row.speakerId && witness.speakerId!==row.speakerId &&
          evidenceSpans(witness.text).some(s=>!s.inactive && !s.qualifies && !s.limits.length &&
            anchor(s.text)===anchor(quote.quote) && key(s)===key(span))
      })
    // A model's positive label has no power to validate an amount. The
    // full original is still checked by QuoteProof. Only a grounded open
    // check can narrow eligibility. On resubmission, simply erasing that
    // note cannot clear a restriction, but a later confirmation can.
    if (kind==='confirmed') continue
    if (kind==='pending' && claim && claims.length===1) {
      if (!location && (!context || details.length!==1)) continue
      // Changing the antecedent of an old note does not settle the
      // original supplier's open check. Require positive evidence there.
      if (!indexed.pending(claim,details.length===1 ? context : undefined,!!location)) continue
    }
    if (!claim || claims.length!==1 || (!heading && details.length!==1)) {
      // A changed document may still support other results. Never let
      // ambiguity stand in for evidence of a current metric.
      if (!location || quoted && claims.some(candidate=>!independent(candidate) && output.some(part=>key(part)===key(candidate)))) issues.add(unavailable)
      if (location) for (const span of claims) excluded.push({seq,file,span})
      continue
    }
    if (!location) {
      const doc=file===undefined ? undefined : files[file]
      constraints.push({basis:basis(row,doc),kind,claim:link.claim,context:link.context,
        location:{origin:origin(row,doc),statement:digest(key(claim)),
          ...kind==='pending' && {offer:indexed.identities.get(claim)},...context && {contextStatement:digest(key(context))}}})
    }
    if (kind==='withdrawn' || kind==='historical' || kind==='pending') excluded.push({seq,file,span:claim})
    // Publication binds an explicit excerpt to its actual message. An
    // unquoted contributor cannot revoke another member’s identical words.
    // Still retain the constraint and exclude invalid data from value proof.
    if (!quoted || independent(claim)) continue
    // A heading is already bound by sectionKey, except for presentation
    // labels. Preserve even those if the model says they carry meaning.
    const id=key(claim)
    // Preserve the contiguous claim/context pair. Interposing a different
    // claim can transfer a necessary qualification to that other subject.
    const first=context ? Math.min(spans.indexOf(context),spans.indexOf(claim)) : 0
    const last=context ? Math.max(spans.indexOf(context),spans.indexOf(claim)) : 0
    const linked=spans.slice(first,last+1).map(key)
    const offset=spans.indexOf(claim)-first
    for (const [i,part] of output.entries()) {
      if (key(part)!==id) continue
      // Signed statements still need independent proof from the named
      // source in publicationIssues. A different author cannot revoke it.
      const author=authorOf(part.text,attribution)
      if (author && author!==row.author) continue
      if (kind==='withdrawn') {
        issues.add('本次结论已被后文撤回，请改交仍然有效的结论。')
      } else if (kind==='pending') {
        issues.add('请核对该供应商的报价，金额仍待确认。')
      } else if (heading ? !part.section.some(h=>anchor(h)===link.context) :
        linked.some((value,j)=>!output[i-offset+j] || key(output[i-offset+j]!)!==value)) {
        issues.add('请在结论旁保留来源中影响判断的对象、时期或适用条件。')
      }
    }
  }
  return {issues:[...issues],excluded,constraints}
}

/** Keep source offsets independent of the order of proposed links. */
export function withoutClaims(text:string,items:readonly Restriction[]) {
  const spans=[...new Map(items.map(item=>[item.span.start,item.span])).values()].sort((a,b)=>b.start-a.start)
  for (const span of spans) text=text.slice(0,span.start)+'\n'+text.slice(span.end)
  return text
}
