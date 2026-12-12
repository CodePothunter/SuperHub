import {receiptId} from './room-checks.ts'
import {timedTask} from './workspace-deadline.ts'

/** Charges are committed BEFORE contacting providers. These units are
 * submitted UTF-16 characters, not guessed tokens or monetary charges. */
export type ReviewStep = 'coordinate'|'accept'|'wording'|'independent'|'diff'
export interface ReviewCharge {
  step:ReviewStep
  input:string
  units:number
  requests?:number
  binding?:string
  started:number
  duration?:number
  outcome?:'completed'|'timeout'|'failed'|'gap'
}
export interface ReviewMeter { until:number; calls:ReviewCharge[] }
export interface Reservation { index:number; until:number }
export type ReviewRun = <T>(step:ReviewStep, input:string, ms:number, work:(signal:AbortSignal)=>Promise<T>,options?:{basis?:string;binding?:string;requests?:number})=>Promise<T>

export class ReviewStopped extends Error {
  constructor(reason:string) { super(reason+'。已保留已交回的材料，可在工单补充新依据或调整范围后继续。') }
}

export function reserveReview(meter:ReviewMeter, generation:readonly ReviewCharge[], charge:ReviewCharge):Reservation {
  if (charge.started>=meter.until) throw new ReviewStopped('本次核查已到期')
  const total=(calls:readonly ReviewCharge[])=>calls.reduce((n,entry)=>n+(entry.requests ?? 1),charge.requests ?? 1)
  if (total(meter.calls)>24 || total(generation)>128 ||
      charge.units+generation.reduce((sum,entry)=>sum+entry.units,0)>4_000_000) {
    throw new ReviewStopped('本代次的核查额度已用完')
  }
  const same=generation.filter(row=>row.step===charge.step && row.input===charge.input)
  // Coordination can select a different grounded sentence on a corrected
  // cover. It is bounded per handoff, not by identical membership/wording.
  if (charge.step==='coordinate' ? meter.calls.filter(row=>row.step==='coordinate').length>=3 :
      same.length>=2 || same.some(row=>row.outcome==='gap' || row.outcome==='completed')) {
    throw new ReviewStopped('相同材料已核查，没有新的核查依据')
  }
  meter.calls.push(charge)
  return {index:meter.calls.length-1,until:meter.until}
}

export function verification(parent:AbortSignal, reserve:(entry:ReviewCharge)=>Reservation,
  finish:(index:number,ms:number,result:ReviewCharge['outcome'])=>void):ReviewRun {
  return async (step,input,ms,work,{basis=input,binding,requests}={}) => {
    const started=Date.now()
    const {index,until}=reserve({step,input:receiptId(basis),units:input.length,started,binding,requests})
    let outcome:ReviewCharge['outcome']='failed'
    try {
      const result=await timedTask(parent,Math.min(ms,until-Date.now()),work)
      outcome=typeof result==='object' && result && 'verdict' in result && result.verdict==='gap' ? 'gap' : 'completed'
      return result
    } catch (error) {
      if (error instanceof Error && error.name==='TimeoutError') outcome='timeout'
      throw error
    } finally {
      if (!parent.aborted) finish(index,Date.now()-started,outcome)
    }
  }
}

/** Only collapse identifiable gaps. A different checkpoint or a changed
 * input is real progress. Different feedback wording or reviewer identity
 * is not a new version of the same missing screenshot. */
export function gapIdentity(next:string, text:string, versions:readonly string[], checkpoint?:string) {
  const normalized=next.normalize('NFKC').trim().replace(/\s+/g,' ')
  const evidence=[...versions].sort()
  const files=normalized.match(/[\w.-]+\.(?:md|html?|txt)\b|「[^」]+\.(?:md|html?|txt)」/gi) ?? []
  const targets=[...normalized.matchAll(/(?:为|给|关于|针对|对象|方案|产品|第)\s*([A-Za-z0-9_-]+|[一二三四五六七八九十]+|[甲乙丙丁])/g)].map(m=>m[1])
  const requested=/补|缺|未|没有|需要|找不到|请.*(?:提供|提交|附|嵌入)|\b(?:missing|need|attach|include|please provide)\b/i.test(normalized)
  if (requested && /配图|截图|图片|插图|图像|缺图|补图|\b(?:image|screenshot)s?\b/i.test(normalized)) {
    return receiptId('image',JSON.stringify([checkpoint,files.sort(),targets.sort(),evidence]))
  }
  if (requested && /文件|附件|文档|\b(?:file|attachment)s?\b/i.test(normalized)) {
    return receiptId('file',JSON.stringify([checkpoint,files.sort(),targets.sort(),evidence]))
  }
  return receiptId('step',normalized,text.trim().replace(/\s+/g,' '),JSON.stringify([checkpoint,evidence]))
}
