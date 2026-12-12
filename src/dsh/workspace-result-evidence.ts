import {verificationPending} from '../core/workspace-fact-state.ts'
import {canonicalFacts,effectiveText} from './workspace-evidence-context.ts'
import {priceCheckpoint,type QuoteScope} from './workspace-quote-proof.ts'
import {reportBody} from './workspace-publication.ts'
import type {EngagementDecision} from '../core/workspace-engagement.ts'
import {progressOnly} from './workspace-revision.ts'

interface Contribution {seq:number; text:string}

// A quote must be inside a substantive sentence. Quoting just "8%" from
// "I will check whether the rate is 8%" does not turn a plan into a finding.
function sentences(text:string) {
  return text.replace(/^\s*>.*$/gm,'').replace(/!?\[[^\]\n]*\]\([^\n)]*\)/g,'')
    .replace(/[*_`#]/g,'').split(/[。！!；;\n]|\.(?=\s|$)/).map(s => s.trim()).filter(Boolean)
}
const prospective = /[?？]|是否|假如|假设|预计.{0,20}(?:交[付稿]|提交|汇报|写完|完成|发给|发送)|并非事实|不属实|不确定|待核实|未经核实|尚未|还没|没(?:有)?开始|未(?:开始|完成|交付|提交|写完|整理完)|正在|还在|仍在|处理中|核查中|完成后|稍后|待会|明天(?:再|会|交|发)|将于|准备(?:发|交|做|写|核)|稍等|等我|争取|尽快|过会|即将|将会|等到|还需|暂时|会在|届时|再交|再发|之后(?:会|发|交)|\b(?:will|going to|not yet|still working|in progress|haven['’]t|tomorrow|later|once done)\b/i
const marker = /(?:^|[，, ])(?:正文|简报|报告|初稿|定稿|修订稿|改稿|终稿|摘要|答复|答案|结果|结论|发现|建议|数据|(?:answer|result|finding|summary|draft))[：:]\s*\S/i
const fact = /(?:\d+(?:\.\d+)?\s*(?:[%％‰]|[年月日时分秒项人个条份次元天件]|毫秒|万元|亿元|(?:ms|s|GB|MB)\b)|(?:达标|通过|失败|不一致|一致|无异常|未发现|增至|降至|高于|低于)|[一二两三四五六七八九十]+[项人个条次天])/i
const titled = /^(?:第[一二三四五六七八九十\d]+|首|初|新|正式|精简|修订|最终|改后|短)(?:版|稿|修订稿|文稿|简报|正文)/

// A qualifier can follow a comma and still govern the entire finding. Do not
// let a coordinator select a proposition from a plan or an unverified claim.
// A count of records awaiting a second review describes the queue. In contrast,
// “the conclusion awaits review” qualifies the assertion in the whole sentence.
const pendingRecords = /[一二两三四五六七八九十百\d]{1,8}\s*(?:项|条|笔|份|件)\s*待复核/g
const planned = /下一步|接下来|打算|(?:^|[，,：:]\s*)(?:我(?:们)?)?计划(?!完成率|达成率)|计划(?:在|于|明|今|本|下|先|再|将|把|做|交|写|核|收集|提交)|(?:^|[，,：:]\s*)(?:我(?:们)?|本人)?(?:将|会|拟|准备)(?:再|先|把|提交|核|复|查|写|整理|收集|完成|修改|检查|公布)|\b(?:plan(?:ning)? to|intend to|next step|i['’]ll|we['’]ll)\b/i

// Separate the subject from the predicate. A member's writing progress is a
// receipt, while a named project's progress or a measured rate can be the answer.
// A completed, named activity has a checkable outcome, unlike an anonymous
// portion of the writing task (e.g. three of its five unfinished sections).
const completedChecks = /完成了?\s*[一二两三四五六七八九十百\d]{1,8}\s*(?:项|次|批|轮)\s*(?:检查|核对|验收|复查|测试|核查|排查|巡检|审计|复核)/
const stage = /进度|进展|完成|写完|写到|写了|改完|改到|过半|处理了|整理了|撰写|撰稿|\b(?:progress|completed?|finished|done)\b/i
const workSubject = /本人|我(?:们)?|的|这边|本次|本单|本轮|本项|这份|这版|本版|此项|当前|目前|现在|已经?|刚刚?|大约|接近|今天|整体|总体|工单|工作|任务|正文|初稿|稿件|文稿|改稿|草稿|简报|写稿|起草|修订稿?|修改|报告|文档|材料|撰写|写作|整理|处理|编写|制作|分析|核查|\b(?:my|i(?:['’](?:m|ve))?|we(?:['’](?:re|ve))?|am|have|our|the|current|currently|report|draft|revision|work|task|is|are|about)\b/gi
const heading = /^(?:工单回报|阶段回报|正文|成果|结论|状态|结果|报告|修订稿|终稿|result|status|report)\s*[：:]\s*/i
const finding = /(?:实测|检测结果|查明|核实结果|\p{L}率|达标|通过|不一致|一致|无异常|未发现|增至|降至|高于|低于|\b(?:measured|rate|passed|failed)\b)/iu

function workUpdate(clause:string) {
  const words = clause.replace(heading,'')
  if (/^(?:剩余|余下|剩下|尚余|还剩)(?=\s*(?:\d|部分|内容|任务|工作|尚|待|未))|(?:待|未)(?:处理|整理|补充|提交|完善|交付)$/.test(words)) return true
  if (completedChecks.test(words)) return false
  if (/^完成率/.test(words)) return false
  const predicate = stage.exec(words)
  if (!predicate) return progressOnly(clause)
  const subject = words.slice(0,predicate.index).replace(workSubject,'').replace(/[\s\p{P}\d%％]/gu,'')
  return !subject
}

/** Only independent findings can survive a mixed status update. Return those
 * exact spans so the excluded progress can't be cited as proof of a new value. */
function findings(sentence:string): string[] {
  if (!sentence || prospective.test(sentence) || verificationPending(sentence.replace(pendingRecords,'')) || planned.test(sentence) ||
    /^(?:工单回报|成果|进度|回执|状态|附件|见附件|已附上|请查收|提交如下|已完成)[：:]?$/.test(sentence)) return []
  const clauses = sentence.split(/[，]|,(?!\d)/).map(part=>part.trim()).filter(Boolean)
  if (!clauses.length) return []
  const kept = clauses.filter(clause => !workUpdate(clause))
  if (kept.length !== clauses.length) return kept.filter(clause => marker.test(clause) || finding.test(clause) || stage.test(clause))
  return [sentence]
}

const normalize = (s:string) => canonicalFacts(s).replace(/(?:为|是|:)(?=\s*[+-]?\d)/g,'').replace(/[\s，。；,;:：!！*_`#]/g,'').toLowerCase()

/** Evidence from the model is advisory. Check it against the authorized lines again
 * at publication, including when replaying a previously persisted decision. */
export function resultEvidence(decision:EngagementDecision, sources:readonly Contribution[], settledSeq:number,
  previous?:string, shorten = false,currentOnly=false,pricing?:QuoteScope): string | undefined {
  // A checkpoint may explicitly contrast a known historical amount with
  // a still missing current value. Keep the pair intact and do not use it
  // for a final, a current amount or an excerpt of just the historical price.
  const partial=decision.final===false || decision.kind==='continue'
  const read=(sentence:string)=>{
    if (partial && pricing && priceCheckpoint(sentence,pricing)) return [sentence]
    if (partial && /^上(?:个)?(月|周|期|季度)\s*(?:供应商)?(?:报价|价格)?\s*[为是:]?\s*\d+(?:\.\d+)?\s*元[，,]\s*本\1(?:报价|价格)?(?:待确认|尚未收到|尚未报价)$/.test(sentence)) return [sentence]
    return findings(sentence)
  }
  if (!decision.text || !sentences(decision.text).some(s => read(s).length)) return
  const bySeq = new Map(sources.map(row => [row.seq,row]))
  const original = reportBody(previous ?? '')
  const old = normalize(original)
  // An extractive summary may consist solely of unchanged sentences. Require
  // the member and the final to agree on a strictly shorter, whole-sentence
  // selection. Dropping a negation or clipping a number is not a selection.
  const current = bySeq.get(settledSeq)
  const extract = new Set<string>()
  if (shorten && current && old && normalize(current.text) === normalize(decision.text)) {
    const before = sentences(original).map(normalize)
    const after = sentences(current.text)
    if (after.length < before.length && after.every(s => read(s)[0] === s && before.includes(normalize(s)))) {
      for (const sentence of after) extract.add(normalize(sentence))
    }
  }
  const changed = (piece:string) => !old || !old.includes(normalize(piece)) || extract.has(normalize(piece))
  const excerpts = decision.resultEvidence
  if (excerpts !== undefined) {
    const verified = new Set<string>()
    let hasResult = false
    for (const e of excerpts) {
      const row = bySeq.get(e.seq)
      if (!row || !e.quote.trim() || !row.text.includes(e.quote)) return
      // Validate the containing sentence, not a selected number stripped of
      // a negation, and pass its full context to downstream value checks.
      const quote = sentences(e.quote)
      if (quote.length !== 1 || progressOnly(quote[0]!)) return
      const selected = quote[0]!
      const context = sentences(effectiveText(row.text,currentOnly)).filter(s => s.includes(selected))
      // A repeated fragment may also have been withdrawn in another section.
      if (context.length !== sentences(row.text).filter(s=>s.includes(selected)).length) return
      if (!context.length) return
      for (const sentence of context) {
        const whole = selected === sentence
        const matching = read(sentence).filter(piece => whole || piece.includes(selected))
        if (!matching.length) return
        // An identical fragment may occur in both progress and a finding. A
        // citation has no offsets, so every occurrence must be attributable.
        if (!whole && matching[0] !== sentence && matching.reduce((n,piece) => n + piece.split(selected).length-1,0)
          !== sentence.split(selected).length-1) return
        for (const piece of matching) {
          verified.add(piece)
          if (e.kind !== 'support' && changed(whole ? piece : selected) && (!previous || e.seq === settledSeq)) hasResult = true
        }
      }
    }
    if (!hasResult) return
    return [...verified].join('\n')
  }
  // A first publication may aggregate a member's explicitly submitted report
  // after a liaison handoff. A revision always needs evidence from this turn.
  const row = bySeq.get(settledSeq) ?? (previous === undefined ?
    sources.findLast(item => /^工单回报\s*\n/.test(item.text.trim())) : undefined)
  if (!row) return
  const pieces = sentences(effectiveText(row.text,currentOnly)).flatMap(read).filter(changed)
  if (!pieces.length) return
  if (previous !== undefined && !pieces.some(s => (extract.has(normalize(s)) || marker.test(s) || fact.test(s) || titled.test(s) ||
    /^(?:[+-]?\d+(?:\.\d+)?|通过|不通过|符合|不符合|是|否|未发现异常)$/i.test(s)) &&
    normalize(decision.text!).includes(normalize(s)))) return
  return pieces.join('\n')
}
