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
  sources?:readonly {seq:number;text:string}[]
}

function statements(value:string, attribution?:Attribution) {
  return canonicalFacts(value)
    .split(/[。!;\n]|\.(?=\s|$)/)
    .map(part => part.trim().replace(/^#{1,6}\s+|^[-*+]\s+/,'')
      .replace(/\*\*|[\u200b\u2060\ufeff]/g,'')
      .replace(/^([\p{L}]{1,16})(结论|汇总)\s*:\s*/u,(full,label:string,kind:string) =>
        (kind === '结论' ? attribution?.authors.includes(label) : attribution?.title.startsWith(label)) ? '' : full)
      .replace(/^(?:成果|正文|结论|验收结论|核查结果|结果|摘要|简报|终稿|修订稿|精简稿|answer|result|summary)\s*:\s*/i,'')
      .replace(/\s+/g,'').replace(/(?:为|是|:|=)(?=[+-]?\d)/g,''))
    .filter(Boolean)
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
  const key = (s:EvidenceSpan) => JSON.stringify([sectionKey(s.section),statements(s.text,attribution)])
  const claims = new Map<string,Set<string>>()
  const qualifiers = new Set<string>()
  const plain = new Set<string>()
  const verified = new Set(statements(evidence ?? '',attribution))
  function include(value:string, restrict:boolean, seq?:number) {
    for (const span of evidenceSpans(value)) {
      if (span.inactive || span.qualifies) continue
      const parts=statements(span.text,attribution)
      if (restrict && !parts.every(part=>verified.has(part))) continue
      if (restrict && decision.resultEvidence && !decision.resultEvidence.some(e=>
        (seq === undefined || e.seq===seq) && span.text.includes(e.quote.trim().replace(/[。！!；;.]$/,'')))) continue
      const id=key(span)
      if (!claims.has(id)) claims.set(id,new Set())
      if (sectionKey(span.section)==='[]' && !span.limits.length) for (const part of parts) plain.add(part)
      for (const limit of span.limits) {
        const scopeKey=key({...span,text:limit})
        claims.get(id)!.add(scopeKey)
        qualifiers.add(JSON.stringify([id,scopeKey]))
      }
    }
  }
  if (evidence) {
    if (decision.resultEvidence && attribution?.sources) {
      for (const row of attribution.sources) include(row.text,true,row.seq)
    } else if (firstBatch.length) {
      for (const row of firstBatch) include(row,false)
    } else include(member,member.trim()!==text)
  }
  for (const file of files) {
    const readable = /\.txt$/i.test(file.name) ? file.content : file.content
      .replace(/<!--[\s\S]*?(?:-->|$)/g,'')
      .replace(/<(script|style|head|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,'')
    // A document title equal to its own filename supplies no extra
    // subject. All named subsections remain scoped to their heading path.
    const title=/^#\s+([^\n]+)\n/.exec(readable)
    include(title && title[1]!.trim()===file.name.replace(/\.[^.]+$/,'') ? readable.slice(title[0].length) : readable,false)
  }
  let hasClaim=false
  const unsupported=output.some(span=>{
    const limits=claims.get(key(span))
    const part=statements(span.text,attribution).join('')
    if (span.inactive || !part) return true
    if (span.qualifies) return !qualifiers.has(JSON.stringify([key({...span,text:span.qualifies}),key(span)]))
    if (limits) {
      const attached=new Set(span.limits.map(text=>key({...span,text})))
      if (![...limits].every(id=>attached.has(id))) return true
      if (!cover.test(part)) hasClaim=true
      return false
    }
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
  return []
}
