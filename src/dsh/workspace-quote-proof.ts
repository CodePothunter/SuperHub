import {claimEnvelope,isClaimHeading,unconfirmed} from './workspace-claim-language.ts'
import type {EvidenceSpan} from './workspace-evidence-context.ts'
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
const price=/报价(?!日期|时间|有效期)|价格|实价|售价|单价|定价|总价|\b(?:price|quoted?|quotation)\b/i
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
  cancelled?:true
  freight?:'included'|'free'|'amount'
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
export function quoteScope(text:string,prior?:QuoteScope):QuoteScope|undefined {
  const required=new Set(prior?.charges)
  let supplier=prior?.supplier,freight=prior?.freight,cancelled=prior?.cancelled
  let time=prior?.period,amount=prior?.amount,active=!!prior && !cancelled
  const visible=independentInstructions(text).replace(/^\s*>.*$|“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"|`[^`]*`/gm,'')
  for (const raw of visible.normalize('NFKC').split(/[,。;!\n]/)) {
    const part=raw.trim()
    if (!part || progressOnly(part) || /假设|例如|举例|假如|如果|(?:别|未|禁止|不(?:要|用|能|得)?)再?取消|不必重复|没说|模板|填写示例|注意的?事项|如何|建议|来源/.test(part)) continue
    if (/(?:是否|\?)/.test(part) && !/含|计入|说明|多少钱|多少|怎么[算收]/.test(part)) continue
    const remove=/取消|不再要求|不用|无需|不必|不要(?!忘|漏|省略|遗漏)|删去|去掉|移除/.test(part)
    const target=when(part)
    if (active && /^(?:请)?(?:取消|去掉)(?:本月|供应商)?报价(?:要求)?$|报价不用写|不要再写金额|只列报价日期/.test(part)) {
      active=false
      cancelled=true
      required.clear()
      time=amount=freight=supplier=undefined
      continue
    }
    if (price.test(part) && !remove) {
      cancelled=undefined
      const targetName=/(?:本月|本周|本季度|本期|核实的|列出|给出|写出|^)([甲乙丙丁]|[A-Z][A-Za-z0-9-]{0,15})(?:供应商|公司|的)?(?:本月|本周|本季度|本期)?报价/.exec(part)?.[1]
      if (targetName) supplier=targetName
      active=true
      if (target) time=target
      if (/写出|报出|给出|列出|列明|提供|告知|告诉我|金额|多少|\b(?:give|provide|state)\b/i.test(part)) amount=true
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
  return active ? {period:time,charges:[...required],amount,supplier,freight} : cancelled ? {charges:[],cancelled} : undefined
}

const money=/(?:[¥$€£]|人民币|CNY|RMB|USD|EUR)\s*[\d一二三四五六七八九十百千]+|(?<![\d.])[\d一二三四五六七八九十百千][\d,.一二三四五六七八九十百千]{0,23}\s*(?:(?:万|亿|美|欧|港|日)?元|块钱?|人民币|CNY|RMB|USD|EUR)/i
const unresolved=/没有|不明|稍后核实|尚不|暂不|不清楚|不确定|未(?:经|能|获)(?:核实|确认)|还?需(?:另行)?(?:确认|核实|审批)|是否|取消|待(?:定|补|确认|核实|核对|询价|审批)|未(?:定|知|确认|核实|报价|提供|收到|明确)|还没|还在等|暂[无缺]|尚无|未到|未出|未报|审批中|仅供|示例|占位|预计|估算|估计|失效|过期|已过|撤回|作废|忽略|并非|不是|不属|不详|\b(?:pending|unconfirmed|unknown|example)\b/i
const pending=(text:string)=>unconfirmed.test(text) || unresolved.test(text)
const backref=/^(?:这|此|该|那|以上|上述|上文|上面|前述|上一|前一|刚才|前面|原先|之前|these\b|this\b|that\b)/i
const descriptor=/^(?:但(?:是)?|说明|备注|另(?:外|收|加|需支付|付)?|其中|补充|更正|目前|实际|经核实|确认|已核实|注意|包含?|不包?含|另计|不含|需另付|无需|免|请忽略|[,:()])+/
// A named statement can only be about that exact supplier. Do not donate
// its confirmation to the last company, even in a shared Markdown section.
function vendor(text:string) {
  const name=text.replace(period,'').replace(descriptor,'')
    .replace(/(?:的|已|为|是|包含|不含|含|实际|:)+$/,'')
    .replace(/^供应商|供应商$/g,'').replace(/的$/,'')
  return backref.test(name) || /^(?:本|当|原|旧|新|实际|本次|最终|最新|有效|产品)?$/.test(name) ? '' : name
}

export interface Offer {
  period?:string
  uncertain:boolean
  superseded?:boolean
  value:string
  supplier:string
  freight?:'included'|'free'|'amount'|'extra'
  charges:Set<Charge>
  restrictions:Set<string>
}

interface Note {text:string;fees:Charge[];time?:string}
interface Block {
  last?:Offer
  names:Map<string,Offer>
  leading:Map<string,Note[]>
}
const normalize=(text:string)=>claimEnvelope(text).content.replace(/(?<![a-z])\s+|\s+(?![a-z])/ig,'').replace(/^[,:(]/,'')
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
  read(spans:readonly EvidenceSpan[]) {
    const found=new Map<EvidenceSpan,Offer>()
    for (const span of spans) {
      if (span.inactive) continue
      const text=normalize(span.text)
      const quote=price.exec(text)
      const reference=backref.test(text.replace(/^(?:更正|说明|补充|修正|备注):/,'')) || /^报价有效期/.test(text)
      const fees=chargeNames.filter(name=>charges[name].test(text))
      const note={text,fees,time:when(text)}
      if (!quote && !fees.length && !reference && !money.test(text)) continue
      const path=JSON.stringify(span.section.filter(name=>!isClaimHeading(name)))
      const block:Block=this.blocks.get(path) ?? {names:new Map(),leading:new Map()}
      this.blocks.set(path,block)
      const heading=span.section.join(' ')
      const headingTime=span.section.map(when).findLast(Boolean)
      const amount=money.exec(text)
      const feeStart=fees.length ? Math.min(...fees.map(name=>charges[name].exec(text)!.index)) : Infinity
      const subject=text.slice(0,Math.min(quote?.index ?? Infinity,feeStart,amount?.index ?? Infinity))
      const name=vendor(subject.replace(/^(?:仅)?供参考,?/,'').replace(/(?:后来|已经?|刚刚?|此前)?(?:撤回|取消)(?:了)?(?:这份|该|此)?$/,''))
      const party=name || vendorFromHeading(span.section)
      // Require a price predicate in the same clause (or a price heading).
      // An owner's requested month cannot turn a budget or deposit into a quote.
      const before=text.slice(0,amount?.index)
      const priced=amount && (quote && quote.index<amount.index || price.test(heading)) &&
        !/预算|押金|充值|实付|保证金|定金|预付|订金/.test(before) &&
        (feeStart>amount.index || quote && feeStart<quote.index)
      const previous=name ? block.names.get(name) : block.last
      if (priced) {
        const time=when(before) ?? headingTime ?? note.time
        const inconsistent=time && !past(time) && past(when(text.replace(period,'')))
        const assertion=text.slice(0,feeStart>amount.index ? feeStart : undefined)
        const historic=past(time) && /,本(?:月|周|期|季度)(?:报价|价格)?(?:待确认|尚未收到|尚未报价)$/.test(assertion)
        const uncertain=!!inconsistent || pending(historic ? assertion.slice(0,assertion.lastIndexOf(',')) : assertion)
        const item:Offer={period:time,supplier:party,value:amount[0],uncertain,
          charges:new Set(),restrictions:new Set()}
        const prior=block.names.get(name)
        if (prior && (prior.period===time || !time || !prior.period)) {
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
        this.preceding=block.last=item
        found.set(span,item)
        continue
      }
      if (fees.length) {
        if (previous) bindFee(previous,note)
        else {
          if (!block.leading.has(name)) block.leading.set(name,[])
          block.leading.get(name)!.push(note)
        }
      }
      const related=reference ? block.last ?? (path==='[]' ? this.preceding : undefined) : previous
      if (!related || !reference && (!quote || fees.length)) continue
      if (note.time && related.period && note.time!==related.period && !reference) continue
      // Resolve “this was last month's price” to the scoped antecedent. A
      // detached “this month pending” can never supply positive time proof.
      const assignsPeriod=reference && /是|属于|来自|为|确认|核实|有效/.test(text)
      if (note.time && (past(note.time) || assignsPeriod && !pending(text))) {
        if (related.period && related.period!==note.time) related.uncertain=true
        related.period=note.time
        if (past(note.time)) related.restrictions.add(text)
      }
      if (pending(text) && !past(related.period)) related.uncertain=true
    }
    return found
  }
}

export const offers=(spans:readonly EvidenceSpan[])=>new OfferBook().read(spans)

/** Refuse to let an equivalent-wording verdict waive a scope issue. A
 * historical comparison may accompany a current result, never replace it. */
export class QuoteProof {
  private readonly gaps=new Set<string>()
  private current=false
  private seen=false
  constructor(private readonly scope:QuoteScope,private readonly partial:boolean,
    private readonly excluded:readonly {seq:number;file?:number;span:EvidenceSpan}[] = []) {}
  source(spans:readonly EvidenceSpan[],seq?:number,file?:number) {
    const indexed=offers(spans)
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
    const relevant=live.filter(row=>!this.scope.supplier || row.supplier===this.scope.supplier)
    if (!relevant.length) return
    // An earlier incomplete attempt cannot veto a genuine supplement. Each
    // surviving condition still applies, and at least one individual source
    // must prove all requested fields. Never stitch unrelated receipts.
    for (const source of relevant) {
      for (const term of source.restrictions) if (!display.restrictions.has(term)) {
        this.gaps.add('请在对应报价旁保留影响判断的时期和费用说明。')
      }
    }
    const matches=relevant.filter(row=>!row.uncertain && (!this.scope.period ||
      row.period===this.scope.period || this.scope.period==='当前' && row.period && !past(row.period)))
    if (!matches.length || display.uncertain) {
      if (display.uncertain || !display.period || !relevant.some(row=>!row.uncertain && row.period===display.period)) {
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
    if (!this.partial && !this.current && (this.seen || this.scope.amount || this.scope.charges.length)) this.gaps.add(priceGap)
    return [...this.gaps]
  }
}
