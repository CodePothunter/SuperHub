import {quoteDateSource} from './workspace-observation-date.ts'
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
  deliveredAt?:string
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
  revision?:boolean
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

/** Attribute a correction only when the verb and its object have the same local scope. */
export function revisionAssessment(rule:string, words:string):Assessment|undefined {
  const labels = rule.match(/报价日期|可复现实验|根因|复现步骤|测试结果|反例/g) ?? []
  const masked = words.replace(/^[ \t]*>.*$|```[\s\S]*?(?:```|$)|“[^”]*(?:”|$)|「[^」]*(?:」|$)|"[^"]*(?:"|$)/gm,'…')
  const outcomes = new Set<Assessment>()
  for (const sentence of masked.split(/[。！!；;\n]/)) {
    if (/例如|比如|假设|如果|举例|[?？]/.test(sentence)) continue
    for (const clause of sentence.split(/[，,]/)) {
      if (/不是|并非|无须|无需|不必|不用|不要|不需要|别|没有漏|没漏|未漏|并未|没有忘|已对|已正确/.test(clause)) continue
      for (const label of labels) {
        const at = clause.indexOf(label)
        if (at<0) continue
        const before=clause.slice(0,at).trim(), after=clause.slice(at+label.length).trim()
        if (/改主意|需求变了|改了主意|改变要求/.test(clause)) outcomes.add('changed')
        else if (/误用|错误套用|不该套用|套错/.test(clause)) outcomes.add('misapplied')
        else if (/(?:遗漏|漏掉|漏写|漏填|漏|缺少|缺|忘记|忘|仍未|没按|补上|补齐|补充)(?:了|的|写|附上|填写|注明|列明|提供|添加|加上|给出|提交|记录|这项)*$/u.test(before)
          || /^(?:又|还|仍然|依然|仍|请|需要|没有|没|未|上次|这次)*(?:漏|缺|忘|未填|未写|未附|未注明|补上|补齐|补充)/u.test(after)) outcomes.add('corrected')
      }
    }
  }
  return outcomes.size===1 ? [...outcomes][0] : undefined
}

function concreteValue(value:string) {
  const text=value.trim()
  if (!/[\p{L}\p{N}]/u.test(text) || /^(?:无|暂无|略|空|[xX]+|N\/?A|TBD|TODO|FIXME|pending|null|none|unknown)[。.!！\s]*$/i.test(text)) return false
  // A failed test still has an observed result. A planned or missing test does not.
  return !/(?:尚未|暂未|还未|仍未|未能|没有|没能|无法|并未|未)(?:提供|执行|运行|测试|复现|查明|明确|确认|得到|填写|给出|完成|定位|验证|排查)|^(?:预期|预计|应该|计划|拟|待|缺失|暂无|未知|不详|未定|占位|尚无|未做|未测|未跑|无结果|无数据)|\b(?:not (?:yet |run|tested|executed|verified|available)|expected|todo|tbd)\b/i.test(text)
}

/** Positive evidence is narrowly typed. A title, a mention, or an unsupported instruction proves nothing. */
export function checkObservation(rule:string, content:string):string|undefined {
  return observationEvidence(rule,[content])?.finding
}

export function observationEvidence(rule:string, documents:Iterable<string|undefined>, current:(text:string)=>string=text=>text) {
  if (/报价日期/.test(rule)) {
    const source=quoteDateSource(documents)
    if (source!==undefined) return {source,finding:'列出了报价日期'}
    return
  }
  if (!/复现|反例/.test(rule)) return
  let source=0
  for (const document of documents) {
    if (document===undefined) continue
    const finding=experiment(rule,current(document))
    if (finding) return {source,finding}
    source++
  }
}

function experiment(rule:string, content:string) {
  const text = content.replace(/^\s*>.*$/gm,'').replace(/\*\*/g,'')
  const fields = new Set<string>()
  for (const row of text.split('\n')) {
    const match = /^\s*(?:[-#]\s*)?(复现步骤|实验步骤|复现命令|实验命令|测试结果|观察结果|实验结果|实际结果|根因)[：:]\s*(.+)$/u.exec(row)
    if (!match) continue
    if (!concreteValue(match[2]!)) return
    fields.add(match[1]!)
  }
  if (['复现步骤','实验步骤','复现命令','实验命令'].some(key=>fields.has(key))
      && ['测试结果','观察结果','实验结果','实际结果'].some(key=>fields.has(key))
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
      if (reports.length === 1 && !final.revision && !final.incomplete && did(final) && !has('misapplied')) firstPass++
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
