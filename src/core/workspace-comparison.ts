export interface ComparisonSubject {
  id:string
  name:string
  placeholder?:true
  exempt?:true
  exemptionVersion?:number
  version:number
}

export interface ComparisonClock {at:string;timeZone:string}
export type ComparisonField = 'subjects'|'images'|'total'|'deadline'|'focus'|'budget'|'minimum'|'access'
export interface Comparison {
  subjects:ComparisonSubject[]
  perSubject:number
  total?:number
  focus?:string
  budget?:number
  minimum?:number
  publicOnly?:true
  deadline?:ComparisonClock & {due:string;local:string}
  pending:Partial<Record<ComparisonField,string>>
  /** UTF-16 ranges within this version's original receipt, never duplicated owner messages. */
  sources:Partial<Record<ComparisonField,{version:number;start:number;end:number}>>
}

export function comparisonSummary(c:Comparison,owner:string) {
  const count=c.subjects.filter(s=>s.exempt).length
  return ['比较 '+c.subjects.length+' 家',c.focus && '重点看'+c.focus,
    c.perSubject && '每家 '+c.perSubject+' 张图'+(count?'（豁免 '+count+' 家）':''),
    c.total && '合计 '+c.total+' 张',c.budget !== undefined && '预算上限 '+c.budget+' 元',
    '由'+owner+(c.deadline?'在 '+c.deadline.local+'（'+c.deadline.timeZone+'）前':'')+'交付',
    c.publicOnly && '只用公开材料'].filter(Boolean).join('，')+'。'
}
