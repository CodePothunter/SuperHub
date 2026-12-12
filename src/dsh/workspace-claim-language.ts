/** true refers to the preceding assertion. An explicit subject must never fall
 * back to whatever happened to be mentioned last. */
type Target = string | true
interface ClaimLanguage {
  topic?:string
  retract?:Target
  disputed:boolean
  limit?:Target
}

const presentation = /^(?:实际|实测|结论|结果|实测结果|验收结果|报告|正文|简报|摘要|核查结果|修订稿|终稿|核查结论|说明|补充说明|results?|summary)$/i
const correction = /^(?:更正|修正|勘误|纠正|correction|errata)$/i
const restriction = /^(?:限制(?:条件)?|局限性|前提|前提条件|适用(?:范围|条件|前提|对象)|生效条件|使用(?:条件|范围)|scope|applicability|conditions?|limitations?|restrictions?)$/i

const words = (s:string) => s.normalize('NFKC').replace(/\*\*|__|[\u200b\u2060\ufeff]/g,'').trim().replace(/[。.!;:]$/,'').trim()
// A heading has one role throughout the pipeline. Removing a neutral
// presentation heading must never erase its corrective or limiting effect.
export function headingRole(s:string) {
  const title = words(s).replace(/^(?:本次|最终|本轮|实际)(?=.)/,'')
  if (/^(?:已?撤回|撤销|作废|retraction|withdrawn)$/i.test(title)) return 'withdrawn'
  if (correction.test(title)) return 'correction'
  if (restriction.test(title)) return 'restriction'
  if (presentation.test(title)) return 'presentation'
  return 'subject'
}
export const isLimitHeading = (s:string) => headingRole(s)==='restriction'
export const isCorrectionHeading = (s:string) => headingRole(s)==='correction'
export const isClaimHeading = (s:string) => headingRole(s)!=='subject'

// Parse the same envelope before both subject resolution and presentation.
// A participant name is only removable at publication with that author's proof.
const signed = /^([\p{L}\p{N}_-]{1,40})(结论|汇总)\s*:\s*/u
const intro = /^(?:成果|正文|结论|验收结论|核查结果|结果|摘要|简报|终稿|修订稿|精简稿|answer|result|summary)\s*:\s*/i
export function claimEnvelope(text:string) {
  const raw=text.normalize('NFKC').trim().replace(/^#{1,6}\s+|^[-*+]\s+/,'')
    .replace(/\*\*|[\u200b\u2060\ufeff]/g,'')
  const label=signed.exec(raw)
  const content=raw.slice(label?.[0].length ?? 0).replace(intro,'')
  return {raw:raw.replace(intro,''),content,author:label?.[2]==='结论' ? label[1] : undefined,
    summary:label?.[2]==='汇总' ? label[1] : undefined}
}

const reference = /^(?:此(?:数值|说法|数据|结论|结果|值|项)|这(?:一|个|条|个数)?(?:说法|数字|数值|结论|数据|结果)|以上(?:数据|结果|结论)?|上(?:一|个)?(?:句|条|述|文|面|项|段)|前(?:一|面)?(?:句|条|述|文|项|段)|原(?:结论|数据|值)|该(?:数字|数值|结论|数据|结果|说法)|previous\b|the (?:previous|above)\b|this (?:finding|claim|result|conclusion)\b)/i
const review = /^(?:经(?:过)?(?:重新|再次)?(?:复查|复核|核查|检查|核实|查证)|(?:复查|复核|核实|查证)后|after (?:review|verification)\b)\s*[:,]?\s*/i
const correctionPrefix = /^(更正|修正|勘误|纠正|撤回|作废|correction\b|retraction\b)\s*[:,]?\s*/i
const invalid = /(?:^|[,(])错(?:[,) ]|$)|作废|撤[销回]|无效|有误|错误(?!率|数|码|次数)|不(?:能|可|应|宜)采(?:用|信)|(?:请勿|切勿|勿|莫|不要)采(?:用|信)|不(?:属实|成立|准确|可信)|并非事实|已被推翻|\b(?:retracted|withdrawn|incorrect|invalid|disregard)\b/gi
const replacement = /^(?:最终|实际|实测|应为|改为|正确|实为|改判|现为|更正为|instead\b)/i

function rejection(text:string) {
  for (const match of text.matchAll(invalid)) {
    const before = text.slice(Math.max(0,match.index-16),match.index)
    if (!/(?:未|没有|没|并非|不是|不曾)(?:被|发现|确认|出现|存在|认定为)?$|\bnot\s+$/i.test(before)) return match
  }
}

// Locate the *start* of the predicate, including auxiliaries and negation.
// Digits in identifiers do not introduce a value (A12 and A13 are distinct).
const predicate = /(?:(?:并|尚|还)?(?:没有|没|未|不|已经?)?(?:能|获|被|予|予以|获准)?(?:通过|合格|达标|符合|失败|成功)(?!率|数|次数))|(?:并非|应为|实为|改为|为|是|:|=)|(?<![\d.])[+-]?\d+(?:\.\d+)?\s*(?:%|‰|元|秒|次|ms\b)|\b(?:(?:did|does|has|have|is|was|were|are)\s+)?(?:not\s+)?(?:pass(?:ed)?|fail(?:ed)?|succeed(?:ed)?|valid|invalid)\b/i
const topicName = (s:string) => s.trim().replace(/(?:的)?(?:结论|结果|说法|判断|建议)$/,'').replace(/的(?=(?:验收|测试|检查|核查)$)/,'').replace(/\s+/g,' ')
const implicit = /^(?:数值|数字|实测值|实际值|正确值|结论|值|只有|应为|改为|实为)/
function subject(text:string) {
  const assertion = text.replace(/^(?:最终|实际|实测|更正后|修正后)\s*[:,]?\s*/,'')
  if (reference.test(assertion) || implicit.test(assertion)) return
  const verb = predicate.exec(assertion)
  if (!verb || !verb.index) return
  const name = topicName(assertion.slice(0,verb.index))
  if (name && !/[,()]/.test(name)) return name
}

// A restriction has its own predicate. A verdict before that predicate makes
// the restriction part of this sentence, not a modifier of an earlier one.
const limited = /(?:仅|只)(?:限|在|供|有|对|针对|适合|适用|覆盖|代表|统计|包含|考察|测试|当|面向)|限于|不(?:含|涉及|包括|涵盖|覆盖|适用于|代表)|未(?:含|涉及|覆盖|包括|涵盖|测试|计入)|不能代表|无法(?:代表|推及|推断|保证)|须以|需以|除外|受限于|前提是|\b(?:(?:is )?limited to|only applies|applies only|excludes|only for)\b/i
function qualification(text:string): Target | undefined {
  const rest = text.replace(/^(?:但(?:是)?|注意|注|重要提示)\s*[:,]?\s*/,'')
  const colon = rest.indexOf(':')
  if (colon > 0 && isLimitHeading(rest.slice(0,colon))) return true
  const match = limited.exec(rest)
  if (!match) return
  const left = rest.slice(0,match.index).trim().replace(/[:,是为]$/,'').trim()
  if (!left || isLimitHeading(left) || /^(?:(?:本|这)(?:次|轮|项))?(?:验收|检查|评估|测试|核查)$/.test(topicName(left)) || reference.test(left) || /^(?:本|这|该|此)(?:一|个|次|轮|项|条|份)?(?:结果|结论|数据|说法|样本|统计|数值|测试|判断|建议|分析)?的?$/.test(left)) return true
  if (/[,():]/.test(left) || predicate.test(left)) return
  return topicName(left) || true
}

/** An explicit withdrawal can name a subject without repeating the verdict.
 * Keep its target separate from the replacement that may follow it. */
function withdrawalTarget(lead:string, label?:string):Target|undefined {
  const directive = /^(?:撤回|作废|retraction)$/i.test(label ?? '')
  const rejected = rejection(lead)
  if (!directive && (!rejected || lead.includes('('))) return
  if (reference.test(lead)) return true
  const before = lead.slice(0,rejected?.index).trim().replace(/(?:已经?|应当?|是|存在|须|需要)$/,'').trim()
  if (!directive && !label && !/(?:结论|结果|说法|判断|数据|数值)$/.test(before)) return
  if (/^(?:之前|此前|先前|数据|数值|数字|实测值|原值|值)$/.test(before)) return true
  return subject(before) || topicName(before) || true
}

function inlineDispute(part:string) {
  const text = part.replace(/^(?:但(?:是)?|注意|注)\s*:?\s*/,'')
  return rejection(text) && (reference.test(text) ||
    /^(?:错|有误|无效|已|作废|撤回|请勿|不可|不能采|不属实|incorrect|invalid)/i.test(text))
}

export function claimLanguage(text:string, correctionHeading=false): ClaimLanguage {
  const clean = words(claimEnvelope(text).content).replace(review,'')
  const label = correctionPrefix.exec(clean)
  const rest = clean.slice(label?.[0].length ?? 0).replace(review,'')
  const [lead='',...tail] = rest.split(',').map(s=>s.trim())
  const retract = withdrawalTarget(lead,label?.[1])
  const revised = retract && tail.find(part => replacement.test(part) || predicate.test(part))
  const topic = subject(retract ? revised || '' : lead)
  const result:ClaimLanguage = {topic, disputed:false}
  // A generic preamble (e.g. “之前有误”) can introduce an explicit
  // subject after the comma. Prefer that name over an implicit reference.
  if (retract) result.retract = retract === true && topic && /^(?:之前|此前|先前)/.test(lead) ? topic : retract
  else if (label || correctionHeading) {
    const implicitTarget = reference.test(lead) || implicit.test(lead) || predicate.exec(lead)?.index === 0
    result.retract = topic ?? (implicitTarget ? true : topicName(lead) || true)
  }
  // An invalidated sentence is not evidence. A distinct replacement after a
  // back-reference is still an assertion, including when the verdict is negative.
  if (retract && !revised || tail.some(inlineDispute) ||
      [...rest.matchAll(/\([^()]*\)/g)].some(m=>rejection(m[0]))) {
    result.disputed = true
  } else if (!result.retract) {
    result.limit = qualification(rest)
  }
  return result
}

/** A named object can qualify a single corresponding check. Never substitute
 * an unrelated subject, or infer one from a shared prefix or a partial ID. */
export function claimTarget<T>(target:Target|undefined, previous:T|undefined, topics:ReadonlyMap<string,T>): T|undefined {
  if (!target) return
  if (target === true) return previous
  if (topics.has(target)) return topics.get(target)
  const candidates = ['验收','测试','检查','核查'].map(kind=>topics.get(target+kind)).filter(item=>item!==undefined)
  return candidates.length === 1 ? candidates[0] : undefined
}

// Keep statement selection and later contextual qualification in agreement.
export const unconfirmed = /有待|待(?:进一步)?(?:查证|复核|核对|确认|验证|核验|核查)|(?:未|需|要|等|正)(?:经|再|进一步|最终|继续|重新|再次|在)*(?:确认|核实|核验|查证|复核|验证)|推测|猜测|未经证实|\b(?:unverified|unconfirmed|tentative|pending (?:verification|confirmation|review)|not (?:verified|confirmed))\b/i
