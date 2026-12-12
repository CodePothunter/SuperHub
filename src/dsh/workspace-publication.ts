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
}

function statements(value:string, attribution?:Attribution) {
  return value.normalize('NFKC')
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

/** A coordinator may select and format whole findings. It cannot add an
 * unsupported statement to a good excerpt, even on the initial delivery. */
export function publicationIssues(decision:EngagementDecision, evidence:string|undefined, member:string,
  files:readonly ProofFile[], firstBatch:readonly string[], attribution?:Attribution): string[] {
  const text = decision.text?.trim()
  if (!text || text.includes('**核对记录**') || text.includes(fileOnlyNote)) return ['请提交有效终稿正文，核对记录由宿主生成。']
  if (decision.resultEvidence?.length && !evidence) return ['终稿引用缺少本轮可核对的成果原句。']
  // An unchanged member submission needs no second interpretation. The
  // independent agreement, progress and value checks still apply to it.
  const output = statements(text,attribution)
  if (evidence && !decision.resultEvidence && member.trim() && (text === member.trim() ||
    output.join('\n') === statements(member,attribution).join('\n'))) return []
  const sources = new Set([evidence ?? '',...(evidence ? firstBatch : [])].flatMap(value=>statements(value,attribution)))
  for (const file of files) {
    const visible = /\.txt$/i.test(file.name) ? file.content : file.content
      .replace(/<!--[\s\S]*?(?:-->|$)/g,'')
      .replace(/<(script|style|head|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,'')
    for (const sentence of statements(visible)) sources.add(sentence)
  }
  const supported = (statement:string) => sources.has(statement) || attachmentCover(statement,member,files)
  const unsupported = output.some(statement => !supported(statement) && !(cover.test(statement) &&
    (files.length || !/报告|附件|文件/.test(statement)))
    && !(firstBatch.length && confirmedSubjects(statement,sources)))
  const hasClaim = output.some(statement => sources.has(statement) && !cover.test(statement))
  if (unsupported || !output.length || !files.length && !firstBatch.length && !hasClaim) {
    return ['终稿正文与成员原句或归档文件不一致，请使用有依据的完整原句，保留指标、数值及限定条件。']
  }
  return []
}
