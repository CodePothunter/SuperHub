import {bareVerification,verificationState,type VerificationState} from './workspace-fact-state.ts'
import {supplierName} from './workspace-supplier.ts'

/** Date evidence is specific to a supplier in one published report. Never
 * assemble a date across documents, or apply an archive's "above" to the body. */
type DateRecord = {value?:string; awaiting?:string; source:number}
const datePattern = /^(\d{4})([-./年])(\d{1,2})([-./月])(\d{1,2})日?(?![\d./-])/u

function calendarDate(text:string) {
  const match = datePattern.exec(text)
  if (!match || (match[2]==='年' ? match[4]!=='月' : match[4]!==match[2])) return
  const year=Number(match[1]), month=Number(match[3]), day=Number(match[5])
  const stamp = new Date(Date.UTC(year,month-1,day))
  if (stamp.getUTCFullYear()!==year || stamp.getUTCMonth()!==month-1 || stamp.getUTCDate()!==day) return
  return {value:stamp.toISOString().slice(0,10),tail:text.slice(match[0].length).trim()}
}

const illustrative = /示例|样例|例子|举例|例如|比如|演示|示范|示意|演练|占位|模板|范例|样本|假设|假定|模拟|虚构|虚拟|测试用|仅(?:作|供|用).{0,12}(?:参考|格式|说明|填写)|\b(?:example|placeholder|sample|dummy)/i
const historical = /^(?:上(?:一)?(?:期|周|月|次|轮|季度|年度)|历史|旧稿|旧版|原稿|修订前|往期|已作废)/
// These annotations disqualify a particular date. A later bare “confirmed”
// cannot give an example, missing date or withdrawn value evidential weight.
const notActual = /暂(?:定|填|用|不)|临时|预填|稍后补|预计|可能|未知|不详|未定|不确定|另行|尚无|没有(?:报价)?日期|待(?:定|补|查|填)|(?:待|未|没|无法|需|正在|后续).{0,20}(?:提供|补|确定|查明|回复|回填)|错误|取消|不(?:代表|是有效|作依据|准确|可信|是真实|是实际)|非(?:实际|正式|最终)|冲突|存疑|\b(?:unknown|not\s*a\s*real)/i
const corrective = /^(?:(?:原记录|原日期)?(?:现(?:已)?|已)?(?:更正|勘误|纠正|修正|改为|应为|改成)|以下为实际日期|以此为准)/
const qualifier = /^(?:(?:以上|上述|前述|原|该|此|这一?|本|本月|本次|真正|实际|最终|最新|更正后|修正后)的?)?(?:报价)?日期/
const validAnnotation = /(?:真实|有效|无异议|一致|签字|盖章|(?:并非|非|不是)(?:示例|占位符?|样例|演示))$/
const otherField = /^(?:但|其中|另)?(?:交付|交货|发货|供货|收货|报告|收件|付款|报价(?!日期|方)|其他|另一家|别家|联系人|账期|发票|订单|截止|有效期)|运费|税费|金额|价格|^[^:]{1,30}:/
// Prefer a whole label ending at an explicit field boundary. Taking only
// the first code point of "供应商甲乙" would let it change 甲's evidence.
const named = /^(?:供应商|厂商|商家|供方|卖家)(?::[\p{L}\p{N}_-]{1,32}|[\p{L}\p{N}_-]{1,32}?(?=:|的?报价日期)|[A-Za-z0-9_-]{1,32}|[甲乙丙丁戊己庚辛壬癸一二三四五六七八九十])|^[\p{L}\p{N}_-]{1,24}?(?:供应商|厂商|公司|供方|商家|卖家)(?=[:的]|报价日期|$)|^(?:[A-Za-z][A-Za-z0-9_-]{0,31}|[甲乙丙丁戊己庚辛壬癸])(?:供应商|厂商|公司|商家|供方|卖家|(?=[:]|的?报价日期|$))/u

function annotate(part:string) {
  const words = part.replace(/^(?:成果|报告正文|正文|结论|摘要|说明|备注|注|请注意|注意|补充说明|附注|(?:报价日期|日期|确认|核验|核实|当前|目前)?状态):/,'')
  const correction = corrective.test(words)
  const withdrawal = /^(?:已)?(?:撤回|撤销|作废)/.test(words)
  const rest = words.replace(corrective,'').replace(/^(?:已)?(?:撤回|撤销|作废)/,'').replace(/^[:后]+/,'')
    .replace(/^(?:该|此|这家?|同一|上述|前述)(?:供应商|厂商|商家|供方|卖家|公司)[:的]?/,'')
  const label = named.exec(rest)?.[0]
  // Bare labels like A or 甲 introduce suppliers. An annotation such
  // as "pending" is not a new supplier merely because it uses Latin letters.
  const subject = label && (!/^[a-z]+$/i.test(label) || dateState(label)==='unknown') && supplierName(label) || undefined
  const content = rest.slice(subject && label ? label.length : 0).replace(/^[:的]+/,'')
  return {subject,content,correction,withdrawal}
}

function dateState(text:string):VerificationState {
  const words=text.replace(/(?:并非|不是|非)(?:示例|占位符?|样例|演示)|(?:没有|未|并未)(?:撤回|作废|发现错误)/g,'')
  if (illustrative.test(words) || notActual.test(words)) return 'withdrawn'
  const state=verificationState(words)
  return state==='confirmed' && !bareVerification(words) ? 'unknown' : state
}

function disputed(text:string) {
  const state=dateState(text)
  return state==='withdrawn' || state==='pending'
}

interface Section {level:number; ignored:boolean; withdrawn:boolean; subject?:string}

function readDocument(text:string,source:number) {
  const fields=new Map<string,DateRecord>()
  const sections:Section[]=[]
  let fence='', current='', linked=false
  let nextCorrection:string|undefined
  const reject=()=>fields.set(current,{source})
  // Only a real date in this very document can move between pending and
  // confirmed. Once rejected it has no candidate left to reactivate.
  function updateStatus(state:VerificationState) {
    const prior=fields.get(current)
    if (state==='withdrawn') reject()
    else if (state==='pending') {
      if (!prior?.awaiting) fields.set(current,{source,awaiting:prior?.value})
    } else if (state==='confirmed' && prior?.awaiting) fields.set(current,{source,value:prior.awaiting})
  }
  for (const raw of text.normalize('NFKC').split(/\r?\n/)) {
    const row=raw.trim()
    const marker=/^(```|~~~)/.exec(row)?.[1]
    if (marker || fence || /^>/.test(row)) {
      if (marker) fence = !fence ? marker : marker===fence ? '' : fence
      continue
    }
    const line=row.replace(/^(?:[-+*•]|\d+[.)、])\s+/,'').replace(/\*\*|__|[\u200b\u2060\ufeff]/g,'')
      .replace(/“[^“”]*”|「[^「」]*」|‘[^‘’]*’|"[^"]*"|`[^`]*`/g,quote=>
        quote.includes('报价日期') || verificationState(quote)==='confirmed' ? '…' : quote.replace(/[(),。;!:]/g,''))
      .replace(/(?<![a-z])\s+|\s+(?![a-z])/ig,'')
    if (!line) continue
    const heading=/^(#{1,6})(.+)$/.exec(line)
    if (heading || !line.includes('报价日期') && (/^[^:。;]{1,48}:$/.test(line)
        || !linked && illustrative.test(line))) {
      const title=(heading?.[2] ?? line).replace(/:$/,'')
      const level=heading?.[1]?.length ?? 7
      while (sections.length && sections.at(-1)!.level>=level) sections.pop()
      const {subject,correction}=annotate(title)
      const organization=subject ?? (/^[\p{L}\p{N}]{1,28}(?:科技|集团|实业|企业)$/u.test(title) ? supplierName(title) : undefined)
      const withdrawn=/^(?:已)?(?:撤回|作废|撤销)/.test(title)
      sections.push({level,subject:organization,withdrawn,ignored:illustrative.test(title) || historical.test(title) || /反例/.test(title)})
      const reprise=correction || withdrawn || /^(?:说明|备注|补充|附注|核对)$/.test(title)
      current=sections.findLast(item=>item.subject!==undefined)?.subject ?? (reprise ? current : '')
      linked=false
      nextCorrection=correction ? current : undefined
      continue
    }
    if (sections.at(-1)?.level===7 && sections.at(-1)?.ignored && /^(?:实际|最终|最新|更正后)报价日期/.test(line)) sections.pop()
    if (sections.some(item=>item.ignored)) continue
    const scope=sections.findLast(item=>item.subject!==undefined)?.subject
    // A field continues through trailing notes and soft breaks. An explicitly
    // different supplier or field ends the implicit back-reference.
    for (const part of line.split(/[(),。;!]|\.(?!\d)/)) {
      if (!part) continue
      const {subject,content,correction,withdrawal}=annotate(part)
      if (subject!==undefined) {
        if (current!==subject) linked=false
        current=subject
      } else if (scope!==undefined && !linked) current=scope
      // A correction introduces one value, not a permanent precedence
      // change. Another supplier or an unrelated field consumes that cue.
      const correcting=correction || nextCorrection===current
      nextCorrection=undefined
      if (withdrawal || sections.some(item=>item.withdrawn)) {
        if (qualifier.test(content) || linked && !content) reject()
        continue
      }
      if (!content) {
        if (correction) nextCorrection=current
        continue
      }
      if (historical.test(content)) continue
      const key=qualifier.exec(content)?.[0]
      if (key?.startsWith('原') && !disputed(content)) continue
      const explicit=!!key?.includes('报价日期')
      const reference=!!key && (explicit || fields.has(current))
      if (!reference && /^实际日期/.test(content) && disputed(content)) reject()
      const replacement=correcting || !!key && /^(?:实际|最终|最新|更正后|修正后)/.test(key)
      const definitive=/^以(\d{4}[-./年]\d{1,2}[-./月]\d{1,2}日?)为准$/.exec(content)
      const bareDate=correcting ? content.replace(/^[:为是]+/,'') : content
      if (reference || linked && (definitive || datePattern.test(bareDate))) {
        linked=true
        const rest=definitive?.[1] ?? content.slice(key?.length ?? 0).replace(/^[:为是]/,'')
        const update=corrective.test(rest)
        const value=calendarDate(rest.replace(corrective,'').replace(/^[:为是]/,''))
        if (!value) {
          const state=dateState(rest)
          if (/\d/.test(rest) || state==='unknown' && !validAnnotation.test(rest) && !/^(?:已)?(?:更正|修正)$/.test(rest)) reject()
          else updateStatus(state)
          continue
        }
        const previous=fields.get(current)
        const conflict=previous && (previous.value ?? previous.awaiting)!==value.value && !replacement && !update && !definitive
        const state=dateState(value.tail)
        if (conflict || /\d/.test(value.tail) || value.tail && state==='unknown' && !validAnnotation.test(value.tail)) reject()
        else {
          if (!previous?.awaiting || replacement || update || definitive) fields.set(current,{value:value.value,source})
          updateStatus(state)
        }
        continue
      }
      if (!linked) continue
      if (otherField.test(content) && !illustrative.test(content.split(':',1)[0]!)) {
        linked=false
        continue
      }
      if (/\d{4}[-./年]/.test(content)) reject()
      else updateStatus(dateState(content))
    }
  }
  return fields
}

/** Each source settles its own corrections first. No ordering relationship
 * between the body and its attachments can be assumed from their array order. */
export function quoteDateSource(documents:Iterable<string|undefined>):number|undefined {
  const facts=new Map<string,DateRecord>()
  let source=0
  for (const text of documents) {
    // An unavailable original could change the finding. Do not use a
    // different file or the owner's acceptance as a substitute for it.
    if (text===undefined) return
    for (const [supplier,record] of readDocument(text,source)) {
      const previous=facts.get(supplier)
      if (!previous) facts.set(supplier,record)
      else if (previous.value!==record.value) facts.set(supplier,{source})
    }
    source++
  }
  for (const record of facts.values()) if (record.value) return record.source
}
