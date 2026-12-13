import { natural, resources, type PlanAmounts, type Resource } from '../core/workspace-plan.ts'

/** Host-only. Never accept limits, identities, capabilities or authorization from a proposed plan. */
export interface PlanLimit {
  version: number
  order: string
  slots: number
  hard: PlanAmounts
  reason: string
}
export interface PlanAttempt {
  performance?: true
  performanceFile?: string
  order: string
  version: number
  step: string
  attempt: number
  kind: 'planning' | 'work' | 'review' | 'summary' | 'retry'
  input: string
  member: string
  target?: string
  reserve: PlanAmounts
}
export interface PlanReceipt extends PlanAttempt {
  done?: { seq?:number; error?:string; at:number }
  live?:boolean
  /** Remote unknown receipts remain attached to their original invocation until reconciliation. */
  remote?:true
  startedAt?:number
  key: string
  state: 'reserved' | 'dispatched' | 'unknown' | 'settled' | 'void'
  callId?: string
  stopped?: true
  actual?: PlanAmounts
  actions?: number
  /** Only a versioned reference. Never persist an executor body in the budget. */
  result?: string
}
export interface PlanBudget {
  runs?: import('./workspace-plan-run.ts').PlanRun[]
  requests?: {id:string; hash:string; order:string; proposal?:import('../core/workspace-plan.ts').PlanDraft; planning?:string;
    /** Validated inputs for verifying a native receipt across a crash. Never store the private prompt. */
    planningDraft?:import('../core/workspace-plan.ts').PlanDraft}[]
  limits: PlanLimit[]
  receipts: PlanReceipt[]
}

/** Planning precedes the first PlanRun, so it must participate in startup on its own. */
export function pendingProposals(book?:PlanBudget) {
  return book?.requests?.filter(req => req.planning && !req.proposal && book.receipts.some(r =>
    r.key===req.planning && r.order===req.order && r.kind==='planning' && r.state!=='void' && !r.done?.error)) ?? []
}

export type PlanCheck = {
  member: string; input: string; available: boolean; authorized: boolean
  guarantees: readonly Resource[]
}
export const planKey = (row: PlanAttempt) => 'plan:' + JSON.stringify([row.order,row.version,row.step,row.attempt])
function amounts(values: PlanAmounts) {
  if (!values || Object.keys(values).some(k => !resources.includes(k as Resource)) ||
      Object.values(values).some(n => !natural(n))) throw new Error('预算和实际用量必须是非负安全整数')
}
const active = (row: PlanReceipt) => row.state !== 'settled' && row.state !== 'void'

/** Unknown usage is contagious only for the corresponding dimension. Slots release on definitive settlement. */
export function planTotals(book: PlanBudget, order: string) {
  const rows = book.receipts.filter(row => row.order === order && row.state !== 'void')
  const used: PlanAmounts = {}, reserved: PlanAmounts = {}
  const unknown: Resource[] = []
  for (const unit of resources) {
    used[unit] = reserved[unit] = 0
    for (const row of rows) {
      const amount = (active(row) ? row.reserve : row.actual)?.[unit]
      const bucket = active(row) ? reserved : used
      if (amount === undefined || !natural(bucket[unit]!+amount)) {
        unknown.push(unit)
        delete bucket[unit]
        break
      }
      bucket[unit]! += amount
    }
  }
  return {used,reserved,unknown,slots:rows.filter(active).length}
}

export function fits(book: PlanBudget, limit: PlanLimit, add: PlanAmounts = {turns:0,calls:0,tools:0,millis:0,micros:0}) {
  const {used,reserved,unknown,slots} = planTotals(book,limit.order)
  if (slots > limit.slots) return false
  return resources.every(unit => limit.hard[unit] === undefined || !unknown.includes(unit) &&
    natural(add[unit]) && used[unit]! + reserved[unit]! + add[unit]! <= limit.hard[unit]!)
}

export function revisePlan(book: PlanBudget, next: PlanLimit) {
  amounts(next.hard)
  const prior = book.limits.findLast(row => row.order === next.order)
  if (!next.order || !next.reason.trim() || !natural(next.version,1) || !natural(next.slots,1,12) ||
      prior && prior.version >= next.version || !fits(book,next)) {
    throw new Error('计划版本无效，或新上限无法覆盖已用和预留')
  }
  book.limits.push(structuredClone(next))
  for (const row of book.receipts) {
    if (row.order === next.order && row.state === 'reserved') row.state = 'void'
  }
}

/** The host must acquire a fresh snapshot of the current authorization and input on both admissions. */
export function permitsPlan(row: PlanAttempt, current: PlanCheck, limit?: PlanLimit) {
  return !!limit && limit.version === row.version && row.member === current.member && current.available &&
    current.authorized && current.input === row.input &&
    resources.every(unit => limit.hard[unit] === undefined || current.guarantees.includes(unit) && natural(row.reserve[unit]))
}

export function reservePlan(book: PlanBudget, row: PlanAttempt, current: PlanCheck) {
  amounts(row.reserve)
  if (!natural(row.attempt,1) || !row.step || !row.member || !row.input || row.reserve.turns !== 1 || row.reserve.calls === 0) throw new Error('步骤预留参数无效')
  const limit = book.limits.findLast(l => l.order === row.order)
  if (!limit || !permitsPlan(row,current,limit)) return 'blocked'
  const key = planKey(row)
  const old = book.receipts.find(r => r.key === key)
  if (old) return 'duplicate'
  const sameStep = book.receipts.filter(r => r.order === row.order && r.step === row.step)
  const previous = sameStep.filter(r => r.version === row.version)
  if (previous.length + 1 !== row.attempt || previous.some(r => r.stopped) || sameStep.some(active)) return 'blocked'
  // A cancelled but not yet settled write continues to hold the target, even across orders.
  if (book.receipts.some(r => active(r) && (r.member === row.member || row.target && r.target === row.target)) ||
      planTotals(book,row.order).slots >= limit.slots) return 'queue'
  if (!fits(book,limit,row.reserve)) return 'exhausted'
  book.receipts.push({...structuredClone(row),key,state:'reserved'})
  return 'reserved'
}

export function settlePlan(book: PlanBudget, key: string, actual: PlanAmounts, actions: number, result?: string) {
  const row = book.receipts.find(r => r.key === key)
  if (!row || (row.state !== 'dispatched' && row.state !== 'unknown')) return false
  amounts(actual)
  if (!natural(actions)) throw new Error('外部动作次数无效')
  row.state = 'settled'
  // Dispatch itself proves at least one admitted turn. Adapter usage can add to it, never refund it.
  row.actual = {...actual,turns:Math.max(1,actual.turns ?? 0)}
  row.actions = actions
  if (!row.stopped && book.limits.findLast(l => l.order === row.order)?.version === row.version) row.result = result
  return true
}

/** A new plan can reuse an already completed result only after re-checking the exact dependency and visibility. */
export function planResult(book: PlanBudget, order: string, step: string, input: string, visible: (ref: string) => boolean) {
  const row = book.receipts.findLast(r => r.order === order && r.step === step && r.state !== 'void')
  if (row?.input === input && row.result && !row.stopped && visible(row.result)) return row.result
}

export type PlanEvent =
  | { type: 'revise'; limit: PlanLimit }
  | { type: 'reserve'; row: PlanAttempt; current: PlanCheck }
  | { type: 'dispatch'; key: string; current: PlanCheck; triggerSeq: number; note?:string }
  | { type: 'unknown' | 'stop'; key: string }
  | { type: 'settle'; key: string; actual: PlanAmounts; actions: number; result?: string }
