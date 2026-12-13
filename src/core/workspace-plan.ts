import type { V2Executor } from './workspace-v2.ts'

/** The preview is a simulation. In particular, "one call per step" is not an executor guarantee. */
export const planModes = { economy: '节约', balanced: '均衡', quality: '高质量', deep: '深度研究' }
export type PlanMode = keyof typeof planModes
export const resources = ['turns', 'calls', 'tools', 'millis', 'micros'] as const
export type Resource = typeof resources[number]
export type PlanAmounts = Partial<Record<Resource, number>>
export const resourceLabels = { turns: '回合', calls: '模型调用', tools: '工具调用', millis: '累计执行毫秒', micros: '费用（百万分之一货币单位）' }
// All three adapters can gate admission. Their internal model retries, duration and billing are opaque.
export const guarantees: Record<V2Executor, readonly Resource[]> = {
  dsh: ['turns'], codex: ['turns'], 'claude-code': ['turns'],
}

export interface PlanMember {
  id: string
  name: string
  executor: V2Executor
  available: boolean
  deviceName?: string
  /** A node can contribute analysis, but cannot host the center’s isolated review. */
  localReview?: false
  capabilities: string[]
  /** Aggregate only over a comparable, owner-visible population. */
  history?: { total: number; passed: number }
}
export interface PlanContext {
  run?: PlanRunView
  enabled?: boolean
  native?: boolean
  order: string
  input: string
  turns: number
  project: boolean
  blocked?: string
  members: PlanMember[]
}
export interface PlanStep {
  id: string
  label: string
  needs: string[]
  capability: string
  material: string
  stop: string
  preferred?: string
  write?: string
  kind: 'work' | 'review' | 'summary' | 'performance' | 'explore'
}
export interface PlanDraft { input: string; steps: PlanStep[] }
export interface PlanOptions {
  mode: PlanMode
  slots: number
  /** Remaining after planning, as opposed to a fresh budget per wave. */
  calls?: number
  reviews: number
  risk: boolean
  stable: boolean
  stopPerformance: boolean
}

export function natural(n: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max
}
const text = (x: unknown): x is string => typeof x === 'string' && !!x.trim() && x.length <= 240
const stepId = (x: unknown): x is string => text(x) && /^[a-zA-Z0-9_-]{1,48}$/.test(x)

/** Reject the whole proposal on a broken edge. Never silently drop a mandatory step. */
export function readPlan(value: unknown, input: string): PlanDraft {
  const draft = value as PlanDraft
  if (!draft || draft.input !== input) throw new Error('输入版本已经变化，请按当前工单重新预览')
  if (!Array.isArray(draft.steps) || !natural(draft.steps.length, 1, 32)) throw new Error('计划需有 1 至 32 步')
  const steps: PlanStep[] = []
  const pending = new Map<string, PlanStep>()
  for (const row of draft.steps) {
    if (!row || !stepId(row.id) || pending.has(row.id) || ![row.label,row.capability,row.material,row.stop].every(text) ||
        !['work','review','summary','performance','explore'].includes(row.kind) ||
        row.write !== undefined && !text(row.write) || row.preferred !== undefined && !text(row.preferred) ||
        !Array.isArray(row.needs) || row.needs.length > 32 || !row.needs.every(stepId) ||
        new Set(row.needs).size !== row.needs.length) throw new Error('步骤编号重复或步骤字段不完整')
    const {id,label,needs,kind,capability,material,stop,preferred,write} = row
    pending.set(id,{id,label,needs:[...needs],kind,capability,material,stop,preferred,write})
  }
  for (const row of pending.values()) {
    if (row.needs.some(id => !pending.has(id))) throw new Error('计划缺少依赖步骤')
  }
  while (pending.size) {
    const next = [...pending.values()].find(row => row.needs.every(id => !pending.has(id)))
    if (!next) throw new Error('步骤存在循环依赖')
    steps.push(next)
    pending.delete(next.id)
  }
  if (!steps.some(s => s.kind === 'work')) throw new Error('请保留必做方向')
  const summary = steps.filter(s => s.kind === 'summary')
  const covered = new Set(summary.map(s => s.id))
  for (const step of steps.toReversed()) if (covered.has(step.id)) {
    for (const id of step.needs) covered.add(id)
  }
  if (summary.length !== 1 || covered.size !== steps.length) throw new Error('汇总步骤需覆盖整份计划')
  return {input,steps}
}

/** Owner-editable directions; no topic detection or implicit model round trip. */
export function draftPlan(input: string, directions: string[], options: PlanOptions, performance: boolean): PlanDraft {
  if (!natural(options.reviews,0,8)) throw new Error('独立核查次数需为 0 至 8 的整数')
  const steps: PlanStep[] = directions.filter(Boolean).map((label,i) => ({
    id:'work'+(i+1),label,needs:[],kind:'work',capability:'分析',material:'已提供的材料或公开资料',stop:'列出依据与缺口',
  }))
  const work = steps.map(s => s.id)
  if (performance) steps.push({id:'perf',label:'性能加测',kind:'performance',needs:work,capability:'项目测试',
    material:'已授权的目标项目',stop:'确认或排除已发现的性能风险'})
  if (options.mode === 'deep') steps.push({id:'more',label:'追加查证',kind:'explore',needs:work,capability:'分析',
    material:'新增公开证据',stop:'结论稳定或达到上限'})
  const research = steps.map(s => s.id)
  for (let i=1; i<=options.reviews; i++) steps.push({id:'review'+i,label:'独立核查 '+i,kind:'review',needs:research,
    capability:'分析',material:'只用原始材料，不带执行会话或结论',stop:'独立给出证据和判断'})
  steps.push({id:'summary',label:'汇总',kind:'summary',needs:steps.map(s => s.id),capability:'分析',
    material:'仅限仍获准展示的结果',stop:'对照约定列出可用建议、限制和缺口'})
  return readPlan({input,steps},input)
}

export function previewPlan(ctx: PlanContext, proposal: PlanDraft, options: PlanOptions) {
  if (!options || typeof options.risk !== 'boolean' || typeof options.stable !== 'boolean' ||
      typeof options.stopPerformance !== 'boolean' || typeof options.mode !== 'string' || !natural(options.slots,1,12) || !natural(options.reviews,0,8) || !Object.hasOwn(planModes,options.mode) ||
      options.calls !== undefined && !natural(options.calls)) throw new Error('请检查并发位、核查次数和调用上限')
  const {steps} = readPlan(proposal,ctx.input)
  if (steps.filter(s => s.kind === 'review').length < options.reviews || !steps.some(s => s.kind === 'summary')) {
    throw new Error('计划不能省略要求的独立核查和汇总')
  }
  function skip(step: PlanStep) {
    if (step.kind === 'performance' && !options.risk) return '未发现性能风险'
    if (step.kind === 'explore') {
      if (options.mode !== 'deep') return '未启用深度研究'
      if (options.stable) return '结论已稳定'
    }
  }
  const count = steps.filter(s => !skip(s) && !(s.kind === 'performance' && options.stopPerformance)).length
  const retry = options.mode === 'quality' ? 1 : 0
  const need = count + retry
  const shortCalls = options.calls === undefined ? 0 : Math.max(0,need-options.calls)
  const shortTurns = Math.max(0,need-ctx.turns)
  const slots = options.mode === 'economy' ? 1 : options.slots
  const waves: {members: Set<string>; writes: Set<string>}[] = []
  const completed = new Map<string,number>()
  const executors = new Set<string>(), reviewers = new Set<string>()
  const scheduled = new Map<string,number>()
  const requiredReviews = steps.filter(s => s.kind === 'review').length
  const rows = steps.map(step => {
    const skipped = skip(step)
    if (skipped) completed.set(step.id,0)
    const independent = step.kind === 'review'
    const candidates = ctx.members.filter(m => m.available && m.capabilities.includes(step.capability) &&
      (!step.write || m.capabilities.includes('项目写入')) &&
      (step.kind !== 'performance' || m.capabilities.includes('项目测试')) &&
      !reviewers.has(m.id) && (!independent || m.executor==='dsh' && m.localReview!==false && !executors.has(m.id)))
    // Keep enough independent readers available. An extra investigation should queue behind
    // a researcher instead of inadvertently using the last independent reviewer.
    const remaining = requiredReviews - reviewers.size
    const fresh = ctx.members.filter(m => m.available && m.executor==='dsh' && m.localReview!==false && m.capabilities.includes('分析') && !executors.has(m.id) && !reviewers.has(m.id))
    const hold = !independent && remaining > 0 && fresh.length <= remaining
    const score = (m: PlanMember) => {
      const n = scheduled.get(m.id) ?? 0
      const rate = m.history?.total ? m.history.passed / m.history.total : 0.5
      return (hold && fresh.includes(m) && !step.preferred ? -100 : 0) + (step.preferred === m.id ? 10 : 0) + rate + (options.mode === 'economy' ? Number(n>0)*2 : -n*2)
    }
    const member = candidates.sort((a,b) => score(b)-score(a))[0]
    const history = member?.history
    const reason = member && [member.executor,step.capability,step.preferred === member.id && '建议人选',
      history?.total ? '同类验收通过 '+history.passed+'/'+history.total : '暂无同类验收样本'].filter(Boolean).join(' · ')
    const gap = skipped ? undefined : ctx.blocked ||
      (step.kind === 'performance' && options.stopPerformance ? '已单独停止加测' :
       (step.kind === 'performance' || step.write || step.capability === '项目测试' || step.capability === '项目写入') && !ctx.project ? '缺少目标项目授权' :
       !member && step.write ? '未核实目标文件写入权限与沙箱' :
       !member && (step.kind === 'performance' || step.capability === '项目测试') ? '未核实项目测试工具与执行授权' :
       !member ? independent ? '缺少独立核查人' : '没有匹配的可用成员或工具' :
       step.needs.some(id => !completed.has(id)) && step.kind !== 'summary' && !independent ? '前置工作存在缺口' : undefined)
    let wave: number | undefined
    if (member && !gap && !skipped) {
      if (independent) reviewers.add(member.id)
      else executors.add(member.id)
      scheduled.set(member.id,(scheduled.get(member.id) ?? 0)+1)
      let index = Math.max(0,...step.needs.map(id => completed.get(id) ?? 0))
      while (waves[index] && (waves[index]!.members.size >= slots || waves[index]!.members.has(member.id) ||
             step.write && waves[index]!.writes.has(step.write))) index++
      const batch = waves[index] ??= {members:new Set(),writes:new Set()}
      batch.members.add(member.id)
      if (step.write) batch.writes.add(step.write)
      wave = index+1
      completed.set(step.id,wave)
    }
    return {step,member,reason,wave,gap,skipped}
  })
  const gaps = rows.flatMap(r => r.gap ? [r.step.label+'（'+r.gap+'）'] : [])
  return {rows,need,retry,shortCalls,shortTurns,gaps,waves:waves.length,slots,
    queued: rows.some(row => !!row.wave && row.wave > 1 && !row.step.needs.length),
    decision: !!(shortCalls || shortTurns), hardUnsupported: options.calls !== undefined &&
      rows.some(({member,skipped}) => !skipped && member && !guarantees[member.executor].includes('calls'))}
}

/** The editable proposal never defines which directions or checks the owner requires. */
export function replayDraft(input: string, proposal: unknown, directions: unknown, performance: unknown) {
  const draft = readPlan(proposal,input)
  if (!Array.isArray(directions) || !natural(directions.length,1,31) || !directions.every(text) ||
      new Set(directions).size !== directions.length || typeof performance !== 'boolean' ||
      directions.some(label => !draft.steps.some(s => s.kind === 'work' && s.label === label)) ||
      performance && !draft.steps.some(s => s.kind === 'performance')) throw new Error('请检查必做方向、重复项和条件加测步骤')
  return draft
}

/** Suggestions may choose from the roster and add dependencies. They cannot change
 * authorized work, write targets or stopping conditions, nor feed one review to another. */
export function validatePlanSuggestion(base: PlanDraft, candidate: unknown, members: string[]): PlanDraft {
  const draft = readPlan(candidate,base.input)
  const expected = new Map(base.steps.map(step => [step.id,step]))
  if (draft.steps.length !== expected.size || draft.steps.some(step => {
    const required = expected.get(step.id)
    return !required || required.kind !== step.kind || required.label !== step.label ||
      required.capability !== step.capability || required.material !== step.material ||
      required.write !== step.write || required.stop !== step.stop ||
      required.needs.some(id => !step.needs.includes(id)) ||
      step.kind !== 'summary' && step.needs.some(id => expected.get(id)?.kind === 'review') ||
      step.preferred !== undefined && !members.includes(step.preferred)
  })) throw Error('请保留已确认的必做方向、授权范围、依赖、核查与汇总，并从当前名册选择成员。')
  return draft
}

/** Owner projection. No runner credentials, paths, raw event data or conversation IDs. */
export interface PlanRunView {
  performanceFile?: string
  version: number
  input: string
  status: 'running'|'waiting'|'completed'|'stopped'
  reason: string
  options: PlanOptions
  directions: string[]
  draft: PlanDraft
  performance: boolean
  hard: PlanAmounts
  used: PlanAmounts
  reserved: PlanAmounts
  unknown: Resource[]
  result?: string
  steps: {
    id: string
    label: string
    kind: PlanStep['kind']
    state: 'pending'|'running'|'done'|'gap'|'stopped'|'skipped'|'unknown'
    member?: string
    reason?: string
    attempt: number
    startedAt?: number
    endedAt?: number
  }[]
}

/** Only the single project-root test named by the owner is eligible. */
export function performanceFileName(value:unknown): value is string {
  return typeof value === 'string' && value.length <= 200 && /^[\p{L}\d_][\p{L}\d_.-]*\.[cm]?js$/u.test(value)
}
