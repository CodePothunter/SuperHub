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
const fact = /(?:\d+(?:\.\d+)?\s*(?:[%％]|[年月日时分秒项人个条份次元天]|ms\b|GB\b)|(?:达标|通过|失败|不一致|一致|无异常|未发现|增至|降至|高于|低于)|[一二两三四五六七八九十]+[项人个条次天])/i
const titled = /^(?:第[一二三四五六七八九十\d]+|首|初|新|正式|精简|修订|最终|改后|短)(?:版|稿|修订稿|文稿|简报|正文)/

function eligible(sentence:string) {
  return !!sentence && !progressOnly(sentence) && !prospective.test(sentence) &&
    !/^(?:工单回报|成果|进度|回执|状态|附件|见附件|已附上|请查收|提交如下|已完成)[：:]?$/.test(sentence)
}

const normalize = (s:string) => s.replace(/[\s，。；,.;:：!！*_`#]/g,'').toLowerCase()

/** Evidence from the model is advisory. Check it against the authorized lines again
 * at publication, including when replaying a previously persisted decision. */
export function resultEvidence(decision:EngagementDecision, sources:readonly Contribution[], settledSeq:number,
  previous?:string, shorten = false): string | undefined {
  if (!decision.text || !sentences(decision.text).some(eligible)) return
  const bySeq = new Map(sources.map(row => [row.seq,row]))
  const original = previous?.split('**核对记录**')[0] ?? ''
  const old = normalize(original)
  // An extractive summary may consist solely of unchanged sentences. Require
  // the member and the final to agree on a strictly shorter, whole-sentence
  // selection. Dropping a negation or clipping a number is not a selection.
  const current = bySeq.get(settledSeq)
  const extract = new Set<string>()
  if (shorten && current && old && normalize(current.text) === normalize(decision.text)) {
    const before = sentences(original).map(normalize)
    const after = sentences(current.text)
    if (after.length < before.length && after.every(s => eligible(s) && before.includes(normalize(s)))) {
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
      if (quote.length !== 1 || !eligible(quote[0]!)) return
      const context = sentences(row.text).filter(s => s.includes(quote[0]!))
      if (!context.length || !context.every(eligible)) return
      for (const sentence of context) verified.add(sentence)
      if (e.kind !== 'support' && changed(e.quote) && (!previous || e.seq === settledSeq)) hasResult = true
    }
    if (!hasResult) return
    return [...verified].join('\n')
  }
  // A first publication may aggregate a member's explicitly submitted report
  // after a liaison handoff. A revision always needs evidence from this turn.
  const row = bySeq.get(settledSeq) ?? (previous === undefined ?
    sources.findLast(item => /^工单回报\s*\n/.test(item.text.trim())) : undefined)
  if (!row) return
  const pieces = sentences(row.text).filter(eligible).filter(changed)
  if (!pieces.length) return
  if (previous !== undefined && !pieces.some(s => (extract.has(normalize(s)) || marker.test(s) || fact.test(s) || titled.test(s) ||
    /^(?:[+-]?\d+(?:\.\d+)?|通过|不通过|符合|不符合|是|否|未发现异常)$/i.test(s)) &&
    normalize(decision.text!).includes(normalize(s)))) return
  return pieces.join('\n')
}
