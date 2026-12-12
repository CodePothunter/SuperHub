import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe, expect, it} from 'vitest'
import {checkObservation,summarizeObservation,type ObservedTask} from '../src/core/workspace-experience-observation.ts'
import {WorkspaceStaffStore} from '../src/dsh/workspace-staff-store.ts'

const rule = '以后本项目的同类缺陷先查根因，再给出能重现问题的反例'
const since='2026-11-10T00:00:00.000Z'
const until='2026-11-17T00:00:00.000Z'
const modes = ['未启用','试用','启用'] as const

// Fixed counterfactual fixtures only. The baseline never suppresses a real owner's instructions.
function compare(mode:typeof modes[number]) {
  const root = mkdtempSync(join(tmpdir(),'chief-observation-'))
  try {
    const open = (scope='brain')=>new WorkspaceStaffStore(root,scope,()=>[],()=>{},()=>new Date(since))
    const staff = open()
    const memoryId=staff.apply('alpha',{requestId:'new',audience:'shared',action:'learn',text:rule}).sharedExperiences![0]!.id
    staff.apply('alpha',{requestId:'consent',audience:'shared',action:'observe',memoryId,version:1})
    const inputs = [...Array.from({length:10},(_,i)=>(i<2?'简单':'复杂')+'缺陷排查'),'缺陷排查，今天只给结论','写周报，汇总本周缺陷']
    const count = mode==='启用' ? 10 : mode==='试用' ? 2 : 0
    for (const [i,task] of inputs.entries()) {
      const orderId = String(i)
      staff.registerObservation('alpha',orderId,'session','initial',task)
      staff.registerObservation('alpha',orderId,'session','initial',task)
      const selection = staff.selectExperience({workspaceId:'alpha',task})
      expect(selection.entries.length).toBe(i<10 ? 1 : 0)
      if (mode!=='未启用' && i<=count) staff.recordExperienceSelection(selection,'session',orderId)
      if (i<count) {
        const target = {orderId,turnId:orderId,sessionId:'session',executorId:'agent'}
        staff.recordExperienceDelivery(selection,target)
        staff.recordExperienceDelivery(selection,{...target,executorId:'other',turnId:'other'+orderId})
      }
    }
    staff.registerObservation('other','elsewhere','session','initial','复杂缺陷')
    expect(open('other-brain').observationWindows('alpha').size).toBe(0)
    const study = open().observationWindows('alpha').get(memoryId)!
    expect(study.tasks).toHaveLength(12)
    expect(study.tasks.filter(task=>task.difficulty==='complex')).toHaveLength(8)
    const tasks:ObservedTask[] = study.tasks.map((sample,i)=>{
      const version='report-'+i
      // Eight owner responses across the ten applicable tasks. A separate misuse is reported on the weekly summary.
      const assessment = i===11 ? 'misapplied' : i>=8 ? 'unknown' : i<count ? 'executed' : i===7 ? 'changed' : 'corrected'
      return {...sample,reports:[{id:version,version,assessment,...i<count && {executed:true,cited:true},accepted:i<count && i<8}]}
    })
    return summarizeObservation(study.since,until,tasks)
  } finally {rmSync(root,{recursive:true,force:true})}
}

describe('本地观察的固定样本对照',()=>{
  it.each(modes)('%s：任务全集、实际使用和两种反馈分母互相独立',mode=>{
    const result = compare(mode)
    expect(result).toMatchObject({applicable:10,withFeedback:8,unknown:2,misapplied:1,since,through:until})
    if (mode==='未启用') expect(result).toMatchObject({delivered:0,unselected:10,correctedAgain:7,changed:1,used:1,usedWithFeedback:1,review:true})
    if (mode==='试用') expect(result).toMatchObject({delivered:2,executed:2,unselected:7,undelivered:1,cited:2,firstPass:2,adopted:2,
      correctedAgain:5,changed:1,used:3,usedWithFeedback:3})
    if (mode==='启用') expect(result).toMatchObject({delivered:10,executed:10,correctedAgain:0,changed:0,used:11,usedWithFeedback:9,review:false})
  })
  it('推断的长期要求必须经主人确认，清除后回执及依赖不能恢复旧规则',()=>{
    const root = mkdtempSync(join(tmpdir(),'chief-observation-'))
    try {
      const staff = new WorkspaceStaffStore(root,'brain',()=>[],()=>{})
      staff.applyExperienceBatch('alpha',{id:'model',changes:[{action:'learn',audience:'shared',text:rule,reason:'重复做法'}]})
      const memory=staff.view('alpha').sharedExperiences![0]!
      expect(memory.pendingInference).toBe(true)
      const query = {task:'分析缺陷',workspaceId:'alpha'}
      expect(staff.selectExperience(query).entries).toEqual([])
      const memoryId=memory.id
      staff.apply('alpha',{action:'revise',audience:'shared',memoryId,version:1,text:rule,requestId:'confirm'})
      const selected = staff.selectExperience(query)
      expect(selected.entries).toHaveLength(1)
      const ref = {id:memoryId,version:2}
      staff.applyExperienceBatch('alpha',{id:'derived',changes:[{action:'learn',audience:'shared',text:'缺陷先复现实例',reason:'复现',dependencies:[ref]}]})
      staff.apply('alpha',{action:'forget',audience:'shared',memoryId,version:2,requestId:'clear'})
      staff.recordExperienceDelivery(selected,{sessionId:'s',orderId:'o',executorId:'member',turnId:'late'})
      expect(staff.experienceMemories('alpha')).toEqual([])
      expect(staff.experienceDeliveries({workspaceId:'alpha'})).toEqual([])
      expect(()=>staff.experienceVersion('alpha',memoryId,1)).toThrow()
      expect(()=>staff.applyExperienceBatch('alpha',{id:'stale',changes:[{action:'learn',audience:'shared',text:rule,reason:'又推断'}]})).toThrow('不能自动记回')
      expect(staff.applyExperienceBatch('alpha',{id:'new',basedOn:[],changes:[{action:'learn',audience:'shared',text:'周报保留标题',reason:'规则'}]})).toBe('applied')
    } finally {rmSync(root,{recursive:true,force:true})}
  })
  it('不能把引用、未盖章的自述和无反馈当作主人认可',()=>{
    expect(checkObservation(rule,'我已查明根因并完成测试。')).toBeUndefined()
    expect(checkObservation(rule,'根因：缺少超时限制\n复现步骤：请求停滞\n测试结果：连接断开')).toBeTruthy()
    expect(checkObservation('报价日期','> 报价日期：2026-10-30')).toBeUndefined()
    const task = {orderId:'o',sessionId:'s',traceId:'main',scope:'applicable',difficulty:'simple',delivered:true} as const
    const results = summarizeObservation(since,until,[{...task,reports:[{id:'v1',version:'v1',assessment:'unknown',cited:true}]},
      {...task,orderId:'two',reports:[{id:'v2',version:'v2',assessment:'skipped'}]}])
    expect(results).toMatchObject({delivered:2,cited:1,skipped:1,indeterminate:1,used:0,adopted:0,unknown:1})
  })
})
