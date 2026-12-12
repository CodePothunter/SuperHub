/** A member proposes a measurement, never a command or a permission. Keep the
 * comparison with the original line so the same decision survives a restart. */
export interface PerformanceRisk {
  metric:string
  observed:number
  limit:number
  relation:'below'|'above'
  unit:string
  quote:string
}
const label=(value:unknown,max:number):value is string=>
  typeof value==='string' && !!value.trim() && value.length<=max && value===value.trim()

export function confirmedRisk(finding:string,signal:unknown):signal is PerformanceRisk {
  if (!signal || typeof signal!=='object' || Array.isArray(signal)) return false
  const {metric,observed,limit,relation,unit,quote}=signal as PerformanceRisk
  if (!label(metric,100) || !label(unit,40) || !label(quote,500) ||
      !finding.includes(metric) || !finding.includes(quote) || !Number.isFinite(observed) || !Number.isFinite(limit)) return false
  // Bind both complete quantities and the direction of the limit to one
  // statement. A digit cut from 200 ms cannot stand in for 2 GB.
  if (!quote.includes(metric)) return false
  const parts=quote.split(/(>=|<=|≥|≤)/)
  if (parts.length!==3) return false
  const quantity=(part:string,value:number)=>{
    const match=part.match(/([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)\s*([^\s，。；,;]+)[。.]?$/i)
    return !!match && Number(match[1])===value && match[2]===unit
  }
  const observedPart=parts[0]!.trim().split(/[，,]/)[0]!
  if (!quantity(observedPart,observed) || !quantity(parts[2]!.trim().replace(/[。.]$/,''),limit)) return false
  return relation==='below' ? ['≥','>='].includes(parts[1]!) && observed<limit :
    relation==='above' && ['≤','<='].includes(parts[1]!) && observed>limit
}

export function planFinding(text:string):{text:string;risk?:PerformanceRisk} {
  if (!text.startsWith('{')) return {text}
  try {
    const {finding,performanceRisk}=JSON.parse(text)
    if (typeof finding!=='string' || !finding.trim() || !performanceRisk) return {text}
    text=finding.trim()
    if (confirmedRisk(text,performanceRisk)) {
      const {metric,observed,limit,relation,unit,quote}=performanceRisk
      return {text,risk:{metric,observed,limit,relation,unit,quote}}
    }
  } catch { /* Plain research may include code examples. */ }
  return {text}
}
