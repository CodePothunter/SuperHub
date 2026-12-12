import {bareVerification,verificationState,type VerificationState} from '../core/workspace-fact-state.ts'
import {claimEnvelope,isClaimHeading} from './workspace-claim-language.ts'
import {hasSupplierRole,supplierName,supplierTarget} from '../core/workspace-supplier.ts'
import type {EvidenceSpan} from './workspace-evidence-context.ts'
import {ownerClauses,ownerSegments} from './workspace-owner-grounding.ts'
import {independentInstructions,progressOnly} from './workspace-revision.ts'

// An amount is evidence for a specific offer, not a free-standing number.
const charges = {
  运费:/运费|运输费|送货费|物流费|配送费|邮费|包邮|shipping|freight/i,
  税费:/税费|税款|含税|税额|税金|增值税|\btax\b/i,
  安装费:/安装费/,
  服务费:/服务费/,
}
type Charge=keyof typeof charges
const chargeNames=Object.keys(charges) as Charge[]
const price=/报价(?!日期|时间|有效期)|价格|(?<!核)实价|售价|单价|定价|总价|\b(?:price|quoted?|quotation)\b/i
const period=/(?:本|当|这(?:个)?|上(?:一|个|一个)?)(?:季度|月|周|期|年度)|本年|今年|去年|当前|最新|现行|历史|旧(?:的)?(?:价|报价)|(?:this|last|current|previous) (?:month|week|quarter|year)|\bcurrent\b/i
function when(text:string) {
  const match=period.exec(text)?.[0].toLowerCase()
  if (!match) return
  const prefix=/^(?:上|去年|last|previous)/.test(match) ? '上' : '本'
  if (/月|month/.test(match)) return prefix+'月'
  if (/周|week/.test(match)) return prefix+'周'
  if (/季度|quarter/.test(match)) return prefix+'季度'
  if (/年|year/.test(match)) return prefix+'年'
  return /^(?:上|旧|历史)/.test(match) ? '历史' : '当前'
}
const past=(time?:string)=>!!time && /^(?:上|历史)/.test(time)

export interface QuoteScope {
  period?:string
  charges:Charge[]
  amount?:true
  supplier?:string
  supplierUnresolved?:true
  supplierChecked?:true
  cancelled?:true
  freight?:'included'|'free'|'amount'
}

export type QuoteSubject={name:string;start:number;end:number}
const replacement=/改为|换成|改成|替换为|变更为|改用/
const amountWords=/写出|报出|给出|列出|列明|提供|告知|告诉我|金额|多少|\b(?:give|provide|state)\b/i
// A request for the price plus its source or recommendations still requires
// the price. A question *about* the source does not create that requirement.
function requestsPrice(part:string) {
  const field=price.exec(part)
  if (!field) return false
  const head=part.slice(0,field.index),tail=part.slice(field.index+field[0].length)
  return amountWords.test(head) && !/建议|来源|如何|参考/.test(head) &&
    !/^(?:的?(?:来源|建议)|了?吗)/.test(tail)
}
function pricedParty(prefix:string,proposed?:string) {
  // Treat the time as a noun-phrase boundary. In “我想知道本月供应商报价”
  // the words before the period are not part of the supplier label.
  const stamp=period.exec(prefix)
  if (!stamp) return supplierTarget(prefix,proposed)
  const left=prefix.slice(0,stamp.index)
  const right=prefix.slice(stamp.index+stamp[0].length).replace(/^\s*的/,'')
  const label=hasSupplierRole(right) && supplierTarget(left,proposed)===undefined ? right : left+right
  return supplierTarget(label,proposed)
}
// A standalone label may qualify the adjacent price field, even in
// parentheses or across a comma. Do not borrow from another sentence.
function partyLabel(raw:string) {
  const label=raw.normalize('NFKC').trim().replace(/^(?:[(:]|请|只|写出?|列出?|看|指定|对象为|限于?)+/,'')
    .replace(period,'').replace(/^的/,'').replace(/[)？?]+$/,'').trim()
  if (!hasSupplierRole(label) || price.test(label) || /[的把给]|负责|说明|运费|税费|待|取消|不要|是否|未/.test(label)) return
  return supplierTarget(label)
}
function quoteTarget(part:string,proposed?:string,adjacent:string[]=[]) {
  const fields=part.split(price)
  if (fields.length<2) return
  const tail=fields.pop()!
  const targets=fields.map(prefix=>pricedParty(prefix.replace(/^(?:以及|及|与|和|、)/,''),proposed))
  if (!/并|和|及|以及/.test(tail)) targets.push(partyLabel(tail))
  targets.push(...adjacent.map(partyLabel))
  const unique=new Set(targets.filter(value=>value!==undefined))
  return unique.size>1 ? null : unique.values().next().value
}

// A later instruction may replace only the party. A change to a fee,
// amount or period does not by itself change the supplier.
function replacementParty(part:string,changed:string) {
  if (part===changed || price.test(changed)) return
  const left=part.slice(0,part.length-changed.length).replace(replacement,'').replace(/^(?:请|把|将)+/,'')
  if (!left || price.test(left)) return partyLabel(changed)
  if (!hasSupplierRole(left) || /的/.test(left) || chargeNames.some(name=>charges[name].test(left))) return
  return hasSupplierRole(changed) ? partyLabel(changed) : supplierTarget(changed)
}

/** An offset into the owner's words, not a free-form name or an occurrence
 * in a different clause. The old side of a replacement is never authority. */
export function groundedSubject(text:string,quote:string,{name,start,end}:QuoteSubject) {
  if (text.slice(start,end)!==name || supplierName(name)!==name) return false
  const anchored=ownerClauses(text,quote).some(row=>{
    const left=start-row.offset,right=end-row.offset
    if (left<row.start || right>row.end || row.body.slice(left,right)!==name) return false
    const change=replacement.exec(row.body)
    const from=change ? change.index+change[0].length : 0
    const part=row.body.slice(from)
    const field=price.exec(part)
    if (!field || left<from || right>from+field.index || row.end<from+field.index+field[0].length ||
      /取消|删去|去掉|移除|示例|模板/.test(part)) return false
    return quoteTarget(part,name)===name
  })
  return anchored && quoteScope(text,undefined,{name,start,end})?.supplier===name
}

/** When the model made no proposal, a short instruction about an existing
 * quotation can still change its terms. Only a concrete change to a named
 * fee counts. Do not turn an unrelated order or a repeated removal into work. */
export function changesQuoteFees(text:string,prior?:QuoteScope) {
  if (!prior || prior.cancelled) return false
  const edit=/^(?:请|麻烦)?(?:补充|补上|增加|加上|取消|去掉|移除|删去)(.+?)(?:说明|金额|明细)[。！!]?$/.exec(text.trim())
  if (!edit || !edit[1]!.split(/[和、及]/).every(word=>
    word && chargeNames.some(name=>charges[name].exec(word)?.[0]===word))) return false
  const next=quoteScope(text,prior)
  return !!next && (next.freight!==prior.freight || next.charges.length!==prior.charges.length ||
    next.charges.some(name=>!prior.charges.includes(name)))
}

/** Remember only the requested dimensions. No text or guessed price from the
 * coordinator goes in the agreement. A later edit can add or drop a fee
 * without changing the requested period or any unrelated requirement. */
export function quoteScope(text:string,prior?:QuoteScope,subject?:QuoteSubject):QuoteScope|undefined {
  if (!prior && !price.test(text.normalize('NFKC'))) return
  const required=new Set(prior?.charges)
  let supplier=prior?.supplier,freight=prior?.freight,cancelled=prior?.cancelled
  let supplierUnresolved=prior?.supplierUnresolved
  let named=false
  let time=prior?.period,amount=prior?.amount,active=!!prior && !cancelled
  const visible=independentInstructions(text)
  const segments=ownerSegments(visible,visible,'pricing')
  for (const [i,{body,raw,offset}] of segments.entries()) {
    const part=body.normalize('NFKC').trim()
    if (!part || progressOnly(part) || /假设|例如|举例|假如|如果|(?:别|未|禁止|不(?:要|用|能|得)?)再?取消|不必重复|没说|模板|填写示例|注意的?事项/.test(part)) continue
    if (!requestsPrice(part) && (/来源|建议|如何/.test(part) ||
      /(?:是否|\?)/.test(part) && !/含|计入|说明|多少钱|多少|怎么[算收]/.test(part))) continue
    const remove=/取消|不再要求|不用|无需|不必|不要(?!忘|漏|省略|遗漏)|删去|去掉|移除/.test(part)
    const changed=part.split(replacement).at(-1)!
    const target=when(changed) ?? when(part)
    if (active && /^(?:请)?(?:取消|去掉)(?:本月|供应商)?报价(?:要求)?$|报价不用写|不要再写金额|只列报价日期/.test(part)) {
      active=false
      cancelled=true
      required.clear()
      time=amount=freight=supplier=supplierUnresolved=undefined
      named=false
      continue
    }
    const party=active && !remove ? replacementParty(part,changed) : undefined
    if ((price.test(part) || party!==undefined) && !remove) {
      cancelled=undefined
      const before=segments[i-1],after=segments[i+1],adjacent:string[]=[]
      if (before && /^[,，]$/.test(visible.slice(before.offset+before.raw.length,offset))) adjacent.push(before.body)
      if (after && /^[,，]$/.test(visible.slice(offset+raw.length,after.offset))) adjacent.push(after.body)
      const next=party!==undefined ? party : quoteTarget(changed,subject?.name,adjacent)
      if (next!==undefined) {
        const conflict=named && part===changed && next!==supplier
        supplier=conflict ? undefined : next ?? undefined
        supplierUnresolved=supplier ? undefined : true
        named=true
      }
      active=true
      if (target) time=target
      if (amountWords.test(part)) amount=true
    } else if (active && target && /(?:改为|换成|改看|改成|改用)/.test(part) && !remove) time=target
    if (remove && /取消.{0,8}(?:时期|时段|月份|时间)限制/.test(part)) time=undefined
    for (const name of chargeNames) if (charges[name].test(part)) {
      if (name==='运费') {
        if (remove) freight=undefined
        else if (/必须包邮|要求包邮/.test(part)) freight='free'
        else if (/运费(?:金额|是多少|多少)/.test(part)) freight='amount'
        else if (!/是否|不含|说明/.test(part) && /含运费/.test(part)) freight='included'
      }
      if (remove) required.delete(name)
      else required.add(name)
    }
  }
  return active ? {period:time,charges:[...required],amount,supplier,supplierUnresolved,supplierChecked:true,freight} : cancelled ? {charges:[],cancelled} : undefined
}

// Use the same exact decimal for a leading or trailing currency. Never
// parse a prefix such as “人民币300” out of “人民币300.7元”.
const numberPart=/(?:\d{1,3}(?:,\d{3}){1,7}|\d{1,24})(?:\.\d{1,24})?|[一二三四五六七八九十百千]{1,24}/
const money=new RegExp('(?:[¥$€£]|人民币|CNY|RMB|USD|EUR)\\s*(?:'+numberPart.source+')(?:万|亿)?(?![\\d.]|,\\d)|'+
  '(?<![\\d.])(?:'+numberPart.source+')\\s*(?:万|亿)?(?:[美欧港日]?元|块钱?|人民币|CNY|RMB|USD|EUR)','i')
function amountKey(raw:string) {
  const number=numberPart.exec(raw)![0]
  const value=number.replace(/,/g,'').replace(/(\.\d*?[1-9])0+$/,'$1').replace(/\.0+$/,'')
  const unit=raw.replace(number,'').replace(/\s/g,'').toUpperCase()
  const currency=unit.replace(/[万亿]/,'').replace(/^(?:人民币|元|块钱?|RMB)$/,'CNY')
  return JSON.stringify([currency,unit.match(/[万亿]/)?.[0],value])
}
// A missing document, estimate, expired offer or conflicting amount is a
// defect in the evidence itself. A later "confirmed" cannot waive it.
const ineligible=/不明|不清楚|不确定|需(?:另行)?审批|是否|取消|待(?:定|补|询价|审批)|未(?:定|知|报价|提供|收到|明确)|还在等|暂[无缺]|尚无|未到|未出|未报|审批中|仅供|示例|占位|预计|估算|估计|失效|过期|已过|忽略|并非|不是|不属|不详|(?:没有|还没|暂不|尚不)(?:给出|提供|收到|报价)|\b(?:unknown|example)\b/i
const unsettled=(state:VerificationState)=>state==='pending' || state==='withdrawn'
const pending=(text:string)=>unsettled(verificationState(text)) || ineligible.test(text)
const backref=/^(?:这|此|该|那|以上|上述|上文|上面|前述|上一|前一|刚才|前面|原先|之前|these\b|this\b|that\b)/i
const descriptor=/^(?:但(?:是)?|说明|备注|另(?:外|收|加|需支付|付)?|其中|补充|更正|目前|实际|经核实|确认|已核实|注意|包含?|不包?含|另计|不含|需另付|无需|免|请忽略|[,:()])+/
// A named statement can only be about that exact supplier. Do not donate
// its confirmation to the last company, even in a shared Markdown section.
function vendor(text:string) {
  const name=supplierName(text.replace(period,'').replace(descriptor,'').replace(/^的/,'')
    .replace(/(?:的|已|为|是|包含|不含|含|实际|:)+$/,''))
  return backref.test(name) || /^(?:本|当|原|旧|新|实际|本次|最终|最新|有效|产品)?$/.test(name) ? '' : name
}

export interface Offer {
  period?:string
  uncertain:boolean
  verification:VerificationState
  superseded?:boolean
  value:string
  supplier:string
  freight?:'included'|'free'|'amount'|'extra'
  charges:Set<Charge>
  restrictions:Set<string>
}

export function disputedOffer(offer:Offer) {
  return offer.superseded || offer.uncertain || unsettled(offer.verification)
}

interface Note {text:string;fees:Charge[];time?:string}
interface Block {
  last?:Offer
  names:Map<string,Offer>
  periods:Map<string,Offer>
  leading:Map<string,Note[]>
  adjacent?:Offer
}
const normalize=(text:string)=>claimEnvelope(text).content.replace(/(?<![a-z])\s+|\s+(?![a-z])/ig,'').replace(/^[,:(]/,'')
// A checkpoint may name the open check, never offer an amount. Require
// an exact subject/period and a standalone predicate, with no other claim.
export function priceCheckpoint(sentence:string,scope:QuoteScope) {
  const text=normalize(sentence)
  const field=price.exec(text)
  if (!field || scope.supplierUnresolved || money.test(text) || scope.cancelled) return false
  const prefix=text.slice(0,field.index)
  if (scope.period && when(prefix)!==scope.period || vendor(prefix)!==(scope.supplier ?? '')) return false
  const status=text.slice(field.index+field[0].length)
  return bareVerification(status) && verificationState(status)==='pending'
}
const priceGap='请核对同一供应商的报价和所要求的时期。旧价、示例或尚未确认的金额不能作为有效报价。'
const extra=/另(?:计|算|付|收|加|需支付)|自[付理]|到付|不(?:包)?含|承担|实报|按实结算|加收|方支付|excluded|extra/i
const free=/包邮|免费|免收|免运费|为零|无需|不收|free/i
const included=/含|计入|included/i

function bindFee(item:Offer,{text,fees,time}:Note,inline=false) {
  if (time && item.period && time!==item.period) return
  for (const fee of fees) {
    // Never let the price itself (or the next fee's amount) serve as a
    // quoted shipping cost. Require a positive treatment of this charge.
    const start=charges[fee].exec(text)!.index
    const next=fees.map(name=>charges[name].exec(text)!.index).filter(index=>index>start)
    const left=Math.max(text.lastIndexOf(',',start),text.lastIndexOf('、',start))
    const clause=text.slice(left+1,Math.min(...next))
    const known=!pending(clause)
    const value=money.test(clause.slice(start-left-1)) || !inline && money.test(clause)
    const kind=!known ? undefined : free.test(clause) ? 'free' : value ? 'amount' :
      extra.test(clause) ? 'extra' : included.test(clause) ? 'included' : undefined
    if (fee==='运费') item.freight=kind
    if (kind) item.charges.add(fee)
    else item.charges.delete(fee)
  }
  if (!inline && !pending(text)) item.restrictions.add(text)
}

function vendorFromHeading(section:readonly string[]) {
  for (let i=section.length-1;i>=0;i--) {
    const heading=section[i]!
    if (!isClaimHeading(heading) && !when(heading)) return vendor(heading.replace(price,''))
  }
  return ''
}

/** Index the complete original before applying the coordinator's selection.
 * Each source has its own book. The cross-message reader may reuse the book
 * of one speaker to *invalidate* an earlier excerpt, never to add a witness. */
export class OfferBook {
  private readonly blocks=new Map<string,Block>()
  private preceding?:Offer
  // Context belongs to a specific offer instance, including its source,
  // section and effective period. An amount alone is not a join key.
  readonly notes=new Map<EvidenceSpan,Offer|undefined>()
  readonly lastStatus=new Map<Offer,EvidenceSpan>()
  read(spans:readonly EvidenceSpan[]) {
    const found=new Map<EvidenceSpan,Offer>()
    for (const span of spans) {
      if (span.inactive) continue
      const sentence=normalize(span.text)
      // Qualifiers separated by commas may concern different parties or
      // fields. A monetary shipping charge must not hide a pending
      // price. Keep thousands separators and ordinary fee terms intact.
      const clauses=!/[,()]/.test(sentence) || verificationState(sentence)==='unknown'
        ? [sentence] : sentence.split(/,(?!\d)|[()]/).filter(Boolean)
      for (const clause of clauses) {
        const offer=this.consume(clause,span)
        if (offer) found.set(span,offer)
      }
    }
    return found
  }
  private consume(text:string,span:EvidenceSpan) {
    const quote=price.exec(text)
    const reference=backref.test(text.replace(/^(?:更正|说明|补充|修正|备注):/,'')) || /^报价有效期/.test(text)
    const fees=chargeNames.filter(name=>charges[name].test(text))
    const note={text,fees,time:when(text)}
    const otherField=fees.length>0 || /日期|时间|资质|联系人|交付|付款|发票|合同|库存|数量|预算|账期|交期/.test(text)
    const state=otherField ? 'unknown' : verificationState(text)
    // A freestanding status such as “核实中” can qualify the immediately
    // preceding offer, never reach past an intervening subject or field.
    const bare=!quote && !reference && state!=='unknown' && bareVerification(text)
    const predicateFirst=quote && state!=='unknown' && bareVerification(text.slice(0,quote.index))
    const path=JSON.stringify(span.section.filter(name=>!isClaimHeading(name)))
    const block:Block=this.blocks.get(path) ?? {names:new Map(),periods:new Map(),leading:new Map()}
    this.blocks.set(path,block)
    const adjacent=block.adjacent
    block.adjacent=undefined
    if (!quote && !fees.length && !reference && !bare && !money.test(text)) return
    const heading=span.section.join(' ')
    const headingTime=span.section.map(when).findLast(Boolean)
    const amount=money.exec(text)
    const feeStart=fees.length ? Math.min(...fees.map(name=>charges[name].exec(text)!.index)) : Infinity
    const subject=text.slice(0,Math.min(quote?.index ?? Infinity,feeStart,amount?.index ?? Infinity))
    const name=predicateFirst ? '' : vendor(subject.replace(/^(?:仅)?供参考,?/,'').replace(/(?:后来|已经?|刚刚?|此前)?(?:撤回|取消)(?:了)?(?:这份|该|此)?$/,''))
    const party=name || vendorFromHeading(span.section)
    // Require a price predicate in the same clause (or a price heading).
    // An owner's requested month cannot turn a budget or deposit into a quote.
    const before=text.slice(0,amount?.index)
    const priced=amount && (quote && quote.index<amount.index || price.test(heading)) &&
      !/预算|押金|充值|实付|保证金|定金|预付|订金/.test(before) &&
      (feeStart>amount.index || quote && feeStart<quote.index)
    const key=(supplier:string,time:string)=>JSON.stringify([supplier,time])
    const previous=note.time && !reference && block.periods.get(key(name || block.last?.supplier || '',note.time)) ||
      (name ? block.names.get(name) : block.last)
    if (priced) {
      const time=when(before) ?? headingTime ?? note.time
      const inconsistent=time && !past(time) && past(when(text.replace(period,'')))
      const assertion=text.slice(0,feeStart>amount.index ? feeStart : undefined)
      const historic=past(time) && /,本(?:月|周|期|季度)(?:报价|价格)?(?:待确认|尚未收到|尚未报价)$/.test(assertion)
      const evidence=historic ? assertion.slice(0,assertion.lastIndexOf(',')) : assertion
      const uncertain=!!inconsistent || ineligible.test(evidence)
      const prior=(time && block.periods.get(key(party,time))) || block.names.get(name)
      // Repeating the same price is not evidence that a pending check
      // finished. Keep its field state and restrictions until resolved.
      const value=amountKey(amount[0])
      const repeat=prior && prior.period===time && prior.value===value && !/更正|修正|改为|应为|替换/.test(text)
      const item:Offer=repeat ? prior : {period:time,supplier:party,value,uncertain,verification:'unknown',
        charges:new Set(),restrictions:new Set()}
      item.uncertain ||= uncertain
      const status=verificationState(evidence)
      if (status!=='unknown' && item.verification!=='withdrawn') {
        item.verification=status
        this.lastStatus.set(item,span)
      }
      if (prior && prior!==item && (prior.period===time || !time || !prior.period)) {
        if (/更正|修正|改为|应为|替换/.test(text)) prior.superseded=true
        else if (prior.value!==item.value) {
          prior.uncertain=true
          item.uncertain=true
        }
      }
      for (const term of block.leading.get(name) ?? []) bindFee(item,term)
      block.leading.delete(name)
      if (fees.length) {
        const fragments=text.split(/,(?!\d)|[()]/)
        for (const fragment of fragments) {
          const local=fees.filter(key=>charges[key].test(fragment))
          if (!local.length) continue
          const prefix=fragment.slice(0,Math.min(...local.map(key=>charges[key].exec(fragment)!.index)))
          const other=vendor(prefix)
          if (!price.test(fragment) && other && other!==party) continue
          bindFee(item,{fees:local,text:fragment,time:when(fragment)},true)
        }
      }
      block.names.set(name,item)
      if (time) block.periods.set(key(party,time),item)
      this.preceding=block.adjacent=block.last=item
      return item
    }
    if (fees.length) {
      if (previous) bindFee(previous,note)
      else {
        if (!block.leading.has(name)) block.leading.set(name,[])
        block.leading.get(name)!.push(note)
      }
    }
    if (otherField) return
    const related=bare ? adjacent : reference ? block.last ?? (path==='[]' ? this.preceding : undefined) : previous
    if (!related || !reference && !quote && !bare) return
    if (note.time && related.period && note.time!==related.period && !reference) return
    // Resolve “this was last month's price” to the scoped antecedent. A
    // detached “this month pending” can never supply positive time proof.
    const assignsPeriod=reference && /是|属于|来自|为|确认|核实|有效/.test(text)
    if (note.time && (past(note.time) || assignsPeriod && !pending(text))) {
      if (related.period && related.period!==note.time) related.uncertain=true
      related.period=note.time
      if (past(note.time)) related.restrictions.add(text)
    }
    if (!past(related.period) && ineligible.test(text)) related.uncertain=true
    block.adjacent=related
    this.notes.set(span,this.notes.has(span) && this.notes.get(span)!==related ? undefined : related)
    if (state!=='unknown' && related.verification!=='withdrawn') {
      related.verification=state
      this.lastStatus.set(related,span)
    }
  }
}

export const offers=(spans:readonly EvidenceSpan[])=>new OfferBook().read(spans)

/** Refuse to let an equivalent-wording verdict waive a scope issue. A
 * historical comparison may accompany a current result, never replace it. */
export class QuoteProof {
  // Local references only. The receipt writer persists scoped fingerprints,
  // never these in-memory statements or the coordinator’s interpretation.
  readonly pending:{seq:number;file?:number;span:EvidenceSpan;offer:Offer;context:EvidenceSpan}[]=[]
  private readonly gaps=new Set<string>()
  private current=false
  private seen=false
  constructor(private readonly scope:QuoteScope,private readonly partial:boolean,
    private readonly excluded:readonly {seq:number;file?:number;span:EvidenceSpan}[] = []) {}
  source(spans:readonly EvidenceSpan[],seq?:number,file?:number) {
    const book=new OfferBook()
    const indexed=book.read(spans)
    if (seq!==undefined) for (const [span,offer] of indexed) {
      if (offer.verification!=='pending') continue
      const context=book.lastStatus.get(offer)
      if (context) this.pending.push({seq,file:file===undefined ? undefined : file-1,span,offer,context})
    }
    // DSH can disqualify a statement without publishing it. In particular,
    // a link-only cover must not use a withdrawn amount in the archive.
    for (const {seq:origin,file:doc,span} of this.excluded) {
      if (origin!==seq || doc!==(file===undefined ? undefined : file-1)) continue
      for (const [claim,item] of indexed) if (claim.start===span.start) item.superseded=true
    }
    if (file) for (const offer of indexed.values()) this.check(offer,[offer])
    return indexed
  }
  check(display:Offer|undefined,witnesses:readonly (Offer|undefined)[]) {
    if (!display || this.scope.cancelled) return
    this.seen=true
    const live=witnesses.filter((row):row is Offer=>!!row && !row.superseded)
    if (!live.length && !display.superseded) this.gaps.add(priceGap)
    const supplier=this.scope.supplier
    const relevant=live.filter(row=>!supplier || row.supplier===supplier && display.supplier===supplier)
    if (!relevant.length) return
    // An earlier incomplete attempt cannot veto a genuine supplement. Each
    // surviving condition still applies, and at least one individual source
    // must prove all requested fields. Never stitch unrelated receipts.
    for (const source of relevant) {
      for (const term of source.restrictions) if (!display.restrictions.has(term)) {
        this.gaps.add('请在对应报价旁保留影响判断的时期和费用说明。')
      }
    }
    const matches=relevant.filter(row=>!disputedOffer(row) && (!this.scope.period ||
      row.period===this.scope.period || this.scope.period==='当前' && row.period && !past(row.period)))
    if (!matches.length || disputedOffer(display)) {
      if (disputedOffer(display) || !display.period || !relevant.some(row=>!disputedOffer(row) && row.period===display.period)) {
        this.gaps.add(priceGap)
      }
      return
    }
    this.current=true
    const mode=this.scope.freight
    const missing=this.scope.charges.filter(fee=>!display.charges.has(fee))
    if (missing.length) {
      this.gaps.add('请补齐对应报价的'+missing.join('、')+'说明。')
    } else if (!matches.some(source=>this.scope.charges.every(fee=>source.charges.has(fee)) &&
        (!mode || source.freight===display.freight && (source.freight==='free' || source.freight===mode)))) {
      this.gaps.add('请在同一报价中核对费用、金额和计费方式。')
    }
  }
  issues() {
    if (!this.partial && (this.scope.supplierUnresolved || this.scope.supplier && !this.current)) {
      this.gaps.add('请核对本次指定的供应商，补齐能明确对应该对象的有效报价。')
    } else if (!this.partial && !this.current && (this.seen || this.scope.amount || this.scope.charges.length)) this.gaps.add(priceGap)
    return [...this.gaps]
  }
}
