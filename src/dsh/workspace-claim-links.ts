import type {ClaimConstraint, ClaimLink, EngagementInput} from '../core/workspace-engagement.ts'
import {workspaceFingerprint as digest} from './superhub-goals.ts'
import {evidenceSpans, type EvidenceSpan} from './workspace-evidence-context.ts'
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
        !['withdrawn','requires','historical'].includes(kind)) return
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
// A different contributor, document body or generation starts afresh.
function basis(row:Source,file?:Document) {
  // Retain indentation (list ownership) while ignoring a final newline
  // or a change in line-ending convention.
  const content=(file?.content ?? row.text).replace(/\r\n/g,'\n').trimEnd()
  return digest([row.speakerId ?? row.author,file ? 'file' : 'message',content])
}

export function reapplyClaimLinks(proposed:readonly ClaimLink[],prior:readonly ClaimConstraint[],
  sources:readonly Source[],files:readonly Document[]) {
  if (!prior.length) return proposed
  const bySource=new Map<string,ClaimConstraint[]>()
  for (const item of prior) {
    if (!bySource.has(item.basis)) bySource.set(item.basis,[])
    bySource.get(item.basis)!.push(item)
  }
  const result=[...proposed]
  const key=({seq,kind,file,claim,context}:ClaimLink)=>JSON.stringify([seq,kind,file,claim,context])
  const seen=new Set(result.map(key))
  function add(row:Source,file?:Document) {
    for (const {kind,claim,context} of bySource.get(basis(row,file)) ?? []) {
      const link={seq:row.seq,kind,claim,context,...file && {file:digest(file.label)}}
      const id=key(link)
      if (!seen.has(id)) { result.push(link); seen.add(id) }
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
  text:string,title:string,quotedSources?:ReadonlySet<number>) {
  const issues=new Set<string>()
  const excluded:Restriction[]=[]
  const constraints:ClaimConstraint[]=[]
  const output=evidenceSpans(text,true)
  const attribution={title,authors:sources.map(s=>s.author)}
  const key=(s:EvidenceSpan)=>claimKey(s,attribution)
  const cache=new Map<string,EvidenceSpan[]>()
  for (const link of links) {
    const {seq,kind}=link
    const row=sources.find(s=>s.seq===seq)
    const matching=link.file ? files.flatMap((file,i)=>file.seq===seq && digest(file.label)===link.file ? [i] : []) : []
    const file=matching.length===1 ? matching[0] : undefined
    const source=link.file ? file===undefined ? undefined : publicationDocument(files[file]!) : row?.text
    if (!row || !source) { issues.add(unavailable); continue }
    const spans=cache.get(source) ?? evidenceSpans(source)
    cache.set(source,spans)
    const claims=spans.filter(s=>anchor(s.text)===link.claim)
    const claim=claims[0]
    if (!claim || claims.length!==1) { issues.add(unavailable); continue }
    const heading=claim.section.some(h=>anchor(h)===link.context)
    const details=spans.filter(s=>anchor(s.text)===link.context)
    const context=details[0]
    if (!heading && (!context || details.length!==1)) { issues.add(unavailable); continue }
    constraints.push({basis:basis(row,file===undefined ? undefined : files[file]),kind,claim:link.claim,context:link.context})
    if (kind==='withdrawn' || kind==='historical') excluded.push({seq,file,span:claim})
    // Publication binds an explicit excerpt to its actual message. An
    // unquoted contributor cannot revoke another member’s identical words.
    // Still retain the constraint and exclude invalid data from value proof.
    if (file===undefined && quotedSources && !quotedSources.has(seq)) continue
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
