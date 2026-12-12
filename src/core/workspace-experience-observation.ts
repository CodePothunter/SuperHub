import {checkApplies, matchesCheckType, ownerCheckTask, type ExperienceMemory, type ExperienceEvidence} from './workspace-experience.ts'

export const assessments = ['executed','skipped','corrected','misapplied','changed','unknown'] as const
export type Assessment = typeof assessments[number]
export type ObservationResult = {id:string; version:string; assessment:Assessment}
export interface ObservationTask {
  orderId:string
  sessionId:string
  traceId:string
  scope:'applicable'|'exception'|'outside'
  difficulty:'simple'|'complex'|'unspecified'
  selected?:true
  delivered?:true
  feedback?:ObservationResult[]
}
export interface ObservationWindow {
  version:number
  since:string
  tasks:ObservationTask[]
}
export interface ObservedReport extends ObservationResult {
  proof?:ExperienceEvidence
  finding?:string
  executed?:boolean
  cited?:boolean
  accepted?:boolean
  incomplete?:boolean
}
export interface ObservedTask extends Omit<ObservationTask,'feedback'> {
  reports:ObservedReport[]
}
export type Observation = ReturnType<typeof summarizeObservation>

/** Freeze applicability from the owner's assignment, independently of ranking, prompt budget and delivery. */
export function observationTask(memory:ExperienceMemory, task:string, identity:Pick<ObservationTask,'orderId'|'sessionId'|'traceId'>):ObservationTask {
  const checkTask = ownerCheckTask(memory.text)
  const type = checkTask ? matchesCheckType(checkTask,task) : memory.taskTypes?.some(label=>task.includes(label))
  const scope = !type ? 'outside' : checkApplies({...memory,checkTask},{task}) ? 'applicable' : 'exception'
  const difficulty = /复杂|困难|高难|多阶段|跨系统|\b(?:complex|hard)\b/i.test(task) ? 'complex'
    : /简单|简易|容易|\b(?:simple|easy)\b/i.test(task) ? 'simple' : 'unspecified'
  return {...identity,scope,difficulty}
}

/** Positive evidence is narrowly typed. A title, a mention, or an unsupported instruction proves nothing. */
export function checkObservation(rule:string, content:string):string|undefined {
  const text = content.replace(/^\s*>.*$/gm,'').replace(/\*\*/g,'')
  if (/报价日期/.test(rule)) {
    const date = /(?:^|\n)\s*报价日期\s*[：:]\s*(\d{4})[-年/.](\d{1,2})[-月/.](\d{1,2})日?(?:\s|$|[。；;])/u.exec(text)
    if (date) {
      const stamp = new Date(Date.UTC(Number(date[1]),Number(date[2])-1,Number(date[3])))
      if (stamp.getUTCMonth()===Number(date[2])-1 && stamp.getUTCDate()===Number(date[3])) return '列出了报价日期'
    }
  }
  if (!/复现|反例/.test(rule)) return
  const fields = new Set<string>()
  for (const row of text.split('\n')) {
    const match = /^\s*(?:[-#]\s*)?(复现步骤|实验步骤|复现命令|实验命令|测试结果|观察结果|实验结果|实际结果|预期输出|根因)[：:]\s*(.+)$/u.exec(row)
    if (match && !/^(?:未提供|暂无|待补|缺失|无[。.]?$|未查明|未知)/u.test(match[2]!.trim())) fields.add(match[1]!)
  }
  if (['复现步骤','实验步骤','复现命令','实验命令'].some(key=>fields.has(key))
      && ['测试结果','观察结果','实验结果','实际结果','预期输出'].some(key=>fields.has(key))
      && (!/根因/.test(rule) || fields.has('根因'))) return '附有复现步骤和结果'
}

/** Input is one row per rule version and work order, with its own branch's archived publications in order.
 * No score comes from a model's self-report. In particular, no response is not a positive rating. */
export function summarizeObservation(since:string, through:string, tasks:ObservedTask[]) {
  let applicable = 0, delivered = 0, unselected = 0, undelivered = 0, skipped = 0, executed = 0, indeterminate = 0
  let cited = 0, firstPass = 0, adopted = 0, correctedAgain = 0, misapplied = 0, changed = 0
  let withFeedback = 0, used = 0, usedWithFeedback = 0, negativeRun = 0, review = false
  for (const task of tasks) {
    const {reports} = task
    const final = reports.at(-1)
    const has = (kind:Assessment) => reports.some(row=>row.assessment === kind)
    const feedback = reports.some(row=>row.assessment !== 'unknown' || row.accepted)
    const did = (row:ObservedReport) => row.assessment === 'executed' || row.assessment === 'misapplied'
      || row.assessment === 'unknown' && row.executed
    const applied = reports.some(did)
    if (applied) {
      used++
      if (feedback) usedWithFeedback++
      if (has('misapplied')) misapplied++
    }
    if (feedback) {
      negativeRun = has('misapplied') || has('corrected') || has('skipped') ? negativeRun+1 : 0
      if (negativeRun >= 2) review = true
    }
    if (task.scope !== 'applicable') continue
    applicable++
    if (feedback) withFeedback++
    if (has('changed')) changed++
    if (has('corrected')) correctedAgain++
    if (reports.some(row=>row.cited)) cited++
    if (final?.accepted) {
      adopted++
      if (reports.length === 1 && !final.incomplete && did(final) && !has('misapplied')) firstPass++
    }
    if (!task.delivered) {
      if (task.selected) undelivered++
      else unselected++
      continue
    }
    delivered++
    if (final && did(final)) executed++
    else if (final && ['skipped','corrected'].includes(final.assessment)) skipped++
    else indeterminate++
  }
  return {since,through,tasks,applicable,delivered,unselected,undelivered,skipped,executed,indeterminate,cited,firstPass,
    adopted,correctedAgain,misapplied,changed,withFeedback,unknown:applicable-withFeedback,used,usedWithFeedback,review}
}
