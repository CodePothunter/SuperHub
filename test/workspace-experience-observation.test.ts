import {checkApplies} from '../src/core/workspace-experience.ts'
import {effectiveText} from '../src/dsh/workspace-evidence-context.ts'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe, expect, it} from 'vitest'
import {checkObservation,observationEvidence,summarizeObservation,type ObservedTask} from '../src/core/workspace-experience-observation.ts'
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

describe('观察核对归属',()=>{
  it.each([
    '根因：尚未查明\n复现步骤：尚未复现\n测试结果：尚未执行',
    '根因：连接超时\n复现步骤：访问接口\n预期输出：调用失败',
    '根因：待确认\n复现步骤：访问接口\n实际结果：调用失败',
    '根因：连接超时\n复现步骤：TODO\n测试结果：连接断开',
    '根因：连接超时\n复现步骤：访问接口\n测试结果：预期会断开',
    '根因：连接超时\n复现步骤：访问接口\n测试结果：尚未运行测试',
    '根因：连接超时\n复现步骤：访问接口\n测试结果：---',
  ])('负向或只有预期的归档保留未知 · %s',content=>{
    expect(checkObservation(rule,effectiveText(content,true))).toBeUndefined()
  })
  it('真实失败的测试仍有执行依据',()=>{
    const content='根因：缺少超时处理\n复现步骤：发起请求\n测试结果：测试失败，断言不符'
    expect(checkObservation(rule,effectiveText(content,true))).toBeTruthy()
  })
  it('同一工单补交继承原先的例外，下一单仍适用',()=>{
    const entry = {id:'example',version:1,text:rule,checkTask:'缺陷'}
    const recurringTask='分析缺陷，今天只给结论'
    const query = {task:'分析缺陷',purposeTask:'请补齐并重交',recurringTask}
    expect(checkApplies(entry,query)).toBe(false)
    expect(checkApplies(entry,{...query,recurringTask:'分析缺陷'})).toBe(true)
    expect(checkApplies(entry,{...query,recurringTask:'写周报，汇总本周缺陷'})).toBe(false)
    expect(checkApplies(entry,{task:'分析缺陷'})).toBe(true)
  })
  it('只记录同一条目自己的修订，不能拼接相邻分句',()=>{
    const root = mkdtempSync(join(tmpdir(),'chief-observation-'))
    try {
      const staff = new WorkspaceStaffStore(root,'brain',()=>[],()=>{})
      const memoryId=staff.apply('alpha',{requestId:'new',audience:'shared',action:'learn',text:'以后本项目的报价单都附上报价日期'}).sharedExperiences![0]!.id
      staff.apply('alpha',{requestId:'consent',audience:'shared',action:'observe',memoryId,version:1})
      staff.registerObservation('alpha','order','s','initial','写一份报价单')
      const evaluate = (id:string,text:string)=>staff.observeRevision({id,workspaceId:'alpha',orderId:'order',sessionId:'s',version:'v'+id},text)
      evaluate('1','报价日期已对，请补上收件地址。')
      evaluate('2','请补齐收件地址。报价日期已经正确。')
      evaluate('3','报价日期没漏，漏的是运费。')
      evaluate('4','别改报价日期，我改主意了，补上收件地址。')
      evaluate('5','又漏了报价日期，请补齐。')
      evaluate('6','请把报价日期补上。')
      evaluate('7','请不要补上报价日期。')
      evaluate('8','例如“又漏了报价日期”。请补上收件地址。')
      expect(staff.observationWindows('alpha').get(memoryId)?.tasks[0]?.feedback).toEqual([
        {id:'5',version:'v5',assessment:'corrected'},{id:'6',version:'v6',assessment:'corrected'},
      ])
    } finally {rmSync(root,{recursive:true,force:true})}
  })
})

describe('报价日期观察按当前稿中的对象核查完整字段',()=>{
  const label = '以后本项目的同类比较都列明报价日期'
  const line = '报价日期：2026-11-01'
  const examples = [
    ['D1', line,true],
    ['D2', line+' （仅为占位，实际日期待补）',false],
    ['D3', line+' （填写示例，非真实日期）',false],
    ['D4', line+' （供应商已确认）',true],
    ['D5', '报价日期：待定',false],
    ['D6', '报告日期：2026-11-01',false],
    ['D7', '报价日期：2026-02-30',false],
    ['D8', line+'。\n更正：上述报价日期有误，现已撤回。实际报价日期未知。',false],
    ['D9', '> '+line+'\n实际日期待补。',false],
    ['D10', '原记录已更正，以下为实际日期。\n报价日期：2026-11-02',true],
    ['D11',line+'（已核实）',true],
    ['D12',line+'（核实中）',false],
    ['D13',line+'（尚在核实）',false],
    ['D14',line+'（运费待核实）',true],
    ['D15',line+'（尚未核实）',false],
    ['D16',line+'（没有撤回）',true],
    ['D17','供应商甲：'+line+'。供应商乙的报价日期待定。',true],
    ['D18','供应商甲：'+line+'。供应商甲的报价日期待定。',false],
    ['D19','供应商甲：'+line+'。供应商甲：报价日期：2026-11-02。',false],
    ['D20','供应商甲：'+line+'。更正：供应商甲的报价日期为2026-11-02。',true],
  ] as const
  for (const [key,content,expected] of examples) it(key,()=>{
    expect(!!checkObservation(label,'本月比价结果\n'+content)).toBe(expected)
  })

  it.each(['核实中','正在核实','尚在核实','未核实','正在重新核验','核对尚未完成','等待供应商核查'])('待核实的值只接受同稿、同对象、同字段的确认 · %s',note=>{
    const pending='供应商甲：'+line+'（'+note+'）。'
    expect(checkObservation(label,pending)).toBeUndefined()
    expect(checkObservation(label,pending+'现已确认。')).toBe('列出了报价日期')
    expect(checkObservation(label,pending+'甲供应商的报价日期已确认。')).toBe('列出了报价日期')
    expect(checkObservation(label,pending+'供应商乙的报价日期已确认。')).toBeUndefined()
    expect(checkObservation(label,pending+'运费已确认。')).toBeUndefined()
    expect(observationEvidence(label,[pending,'供应商甲的报价日期已确认。'])).toBeUndefined()
    expect(checkObservation(label,line+'（运费'+note+'）')).toBe('列出了报价日期')
    expect(checkObservation(label,'甲供应商：'+line+'。供应商甲的报价日期'+note+'。')).toBeUndefined()
  })

  it.each(['已撤回','示例','占位','已作废','有误','非真实日期','实际日期未知'])('确认不能重新激活已失效或占位的原值 · %s',note=>{
    expect(checkObservation(label,line+'（'+note+'）。现已确认。')).toBeUndefined()
    expect(checkObservation(label,line+'（'+note+'）。更正：报价日期为2026-11-02。')).toBe('列出了报价日期')
  })

  it('待核实状态不接受重复原值、引述、其他字段或错误日期提供的确认',()=>{
    const pending='供应商甲：'+line+'（核实中）。'
    for (const note of [line,'“已核实”','尚未得到供应商确认','含税金额已确认','已核实运费','报价已核实',
      '乙供应商已核实','报价日期：2026-02-31已确认','已确认地址','已核实收货','已核实供应商乙','已确认供应商乙的报价日期']) {
      expect(checkObservation(label,pending+note),note).toBeUndefined()
    }
    expect(checkObservation(label,pending+line+'（已确认）')).toBe('列出了报价日期')
    expect(checkObservation(label,pending+'现已确认。还需进一步核查。')).toBeUndefined()
  })

  it('原文保留英文状态的词界，供应商标识不能吞掉状态说明',()=>{
    for (const note of ['still unverified','pending verification','under review','being verified','not yet confirmed']) {
      expect(checkObservation(label,line+' ('+note+')'),note).toBeUndefined()
      expect(checkObservation(label,line+' ('+note+'). Confirmed.'),note).toBe('列出了报价日期')
    }
  })

  it('有明确字段边界时保留完整的供应商名',()=>{
    const pending='供应商星辰科技：'+line+'（尚在核实）。'
    expect(checkObservation(label,pending+'星辰科技供应商的报价日期已确认。')).toBe('列出了报价日期')
    expect(checkObservation(label,pending+'星辰供应商的报价日期已确认。')).toBeUndefined()
    expect(checkObservation(label,'供应商甲：'+line+'。供应商甲乙的报价日期尚未确认。')).toBe('列出了报价日期')
    expect(checkObservation(label,'供应商甲乙：'+line+'。甲乙供应商的报价日期尚未确认。')).toBeUndefined()
  })

  it.each([
    line+'（报价方已核实）',line+'（并非示例，供应商已确认）',
    '供应商甲：'+line+'（乙供应商尚在核实）',line+'（含税金额核实中）',
    line+'。\n交货日期待定。',line+'，运费暂未确认。',line+'（另一家供应商报价日期待定）',
    '供应商甲报价日期：2026年11月1日。供应商乙的报价日期待确认。',
    '甲：'+line+'\n乙：报价日期待定。','## 甲公司\n'+line+'\n## 乙公司\n报价日期有误，已撤回。',
    '## 供应商 A\n'+line+'\n## 供应商 B\n报价日期：2026-12-02',
    '供应商：A\n'+line+'\n供应商：B\n报价日期：待补',
    '- **报价日期**：2024-02-29（供应商已确认）',
    line+'。更正：报价日期应为2026-11-02。',
    line+'，有误，现更正为2026-11-02。',
    line+'。\n原日期撤回，实际报价日期：2026-11-02',
    line+'。\n报价日期：2026年11月1日',line+'，供应商B报价未确认。',line+'，供货时间待确认。',
    '示例：\n'+line+'\n实际报价日期：2026-11-02',line+'，此日期无误。',
    line+' （供应商盖章确认，不是示例）',line+' （运费尚未确认）',
    line+'。发票日期待定。',line+'。报价有效期至2026年12月1日。',line+'。联系人尚未确认。',
    line+'。更正：运费另计。','供应商乙：'+line+'。更正：供应商甲的报价日期已撤回。',
    line+'。更正：以上日期有误，以2026-11-02为准。',line+'。\n原记录已更正，以下为实际日期。\n报价日期：2026-11-02',
    '供应商：星辰科技\n'+line+'\n供应商：云海科技\n报价日期待定。',
  ])('保留已确认、合法更正和无关对象 · %s',content=>{
    expect(checkObservation(label,content)).toBe('列出了报价日期')
  })
  it.each([
    line+' (placeholder)',line+' （非真实日期）',line+'（仅演示）',line+'（待供应商确认）',
    line+'（尚待采购部核实）',line+'（尚待书面确认）',line+'（尚未签字确认）',line+'（仅待最终人工确认）',
    '供应商甲'+line+'。该供应商的报价日期核实中。',line+'（核验状态：核实中）',line+'（目前状态：核实中）',
    line+'，暂未核实。',line+'。以上日期仅用于举例。',line+'。\n\n（填写样例）',
    line+'。\n真正的报价日期尚待确认。',line+'。\n该日期作废。',line+'。\n更正：实际日期未知。',
    line+'。\n报价日期：2026-11-02',line+' 或 2026-11-02',line+'，另一个可能日期为 2026-11-02。',
    '供应商甲：'+line+'\n供应商乙：报价日期待确认\n更正：甲的报价日期已撤回。',
    '## 供应商甲\n'+line+'\n## 供应商乙\n报价日期：待确认\n## 供应商甲\n报价日期：2026-11-02',
    '## 填写示例\n'+line,'## 上月\n'+line,'```md\n'+line+'\n```',
    '示例：\n'+line,'报价日期：2026-02-29\n'+line+' （暂定）',line+'9',
    line+'，有误，现更正为2026-02-31。','假设'+line,
    line+' （仅为格式示范）',line+'（待客户确认）',line+'（预填）',line+'（实际日期稍后补齐）',
    line+'。\n请注意：以上只为占位。',line+'\n撤回：报价日期。',line+'\n撤回：上述日期。',
    line+'\n更正：报价日期不是 2026-11-01。','**填写示例**\n'+line,'原'+line,
    '## 更正\n'+line+'\n报价日期：2026-12-01',
    line+'（不代表实际日期）',line+'（确认中）',line+'（尚需核实）',line+'（请勿采信）',line+'（非最终日期）',
    '以下为示例。\n'+line,'## 供应商甲\n'+line+'\n## 备注\n上述报价日期待确认。',
    '供应商A：'+line+'（供应商A尚未确认）',line+'（状态：待确认）',line+'（示例：本月记录）',
    line+'（“填写示例”）',line+'（“非真实日期”）',line+'。\n## 撤回\n以上报价日期已撤回。',
    '供应商乙：'+line+'。\n更正：供应商甲的报价日期已撤回。\n供应商乙：报价日期：2026-11-02。',
    line+'。\n更正：运费另计。\n报价日期：2026-11-02。',
  ])('无真实且无冲突的同对象日期时保留未知 · %s',content=>{
    expect(checkObservation(label,content)).toBeUndefined()
  })

  it('同稿各来源独立解决更正，冲突不能靠调换附件顺序消失',()=>{
    const other='报价日期：2026-11-02'
    for (const items of [[line,other],[other,line],['结论',line,other],[line,other+'（仅示例）'],[line,'报价日期：待确认']]) {
      expect(observationEvidence(label,items)).toBeUndefined()
    }
    const matching=[line,other+'。更正：'+line]
    expect(observationEvidence(label,matching)?.source).toBe(0)
    expect(observationEvidence(label,matching.reverse())?.source).toBe(0)
    expect(observationEvidence(label,['甲：'+line,'供应商甲的'+other])).toBeUndefined()
    expect(observationEvidence(label,['甲：'+line,'供应商甲的'+other,'乙：'+line])?.source).toBe(2)
    expect(observationEvidence(label,['甲：'+line,'乙：报价日期待定'])?.source).toBe(0)
    expect(observationEvidence(label,['甲：'+line,'撤回：上述日期。'])?.source).toBe(0)
    expect(observationEvidence(label,[line,undefined])).toBeUndefined()
    expect(observationEvidence(label,[undefined,line])).toBeUndefined()
  })
})
