import {describe,expect,it} from 'vitest'
import {bareVerification,verificationPending,verificationState} from '../src/core/workspace-fact-state.ts'

describe('确认状态按动作和时态成对核对',()=>{
  for (const action of ['确认','核实','核对','核验','验证','复核','核查','查证']) {
    it(action+'的进行时、否定和完成时保持可区分',()=>{
      for (const note of ['还在'+action+'中','尚在'+action,action+'中','仍在进行'+action,action+'尚未完成',
        '正在'+action,'待进一步'+action,'需要重新'+action,'尚未'+action,'未经'+action,'还没有完成'+action,
        '等待供应商'+action,'请'+action,'是否'+action,'已'+action+'了吗？','待供应商甲进一步'+action,
        '正在接受'+action,action+'工作仍在进行',action+'结果尚未出来','还没得到对方'+action,
        action+'完成了吗？',action+'完成后才知道']) {
        expect(verificationState(note),note).toBe('pending')
        expect(verificationPending(note),note).toBe(true)
        if (!note.endsWith('知道')) expect(bareVerification(note),note).toBe(true)
      }
      for (const note of ['供应商已'+action,action+'完成','已经'+action+'过了','已完成'+action,'经'+action+'无误',action+'工作已完成']) {
        expect(verificationState(note),note).toBe('confirmed')
        expect(verificationPending(note),note).toBe(false)
        expect(bareVerification(note),note).toBe(true)
      }
    })
  }
  it.each([
    ['核实中，现已核实','confirmed'],['已确认；正在重新核查。','pending'],
    ['尚未核实。未撤回。','pending'],['已确认。没有撤回。','confirmed'],
    ['报价已撤回。已核实。','withdrawn'],['已核实，但上述数值有误。','withdrawn'],
    ['withdrawn','withdrawn'],['not withdrawn','unknown'],['not yet verified','pending'],
    ['under review','pending'],['verification in progress','pending'],['verified','confirmed'],
    ['awaiting confirmation','pending'],['being verified','pending'],['not confirmed','pending'],
    ['无补充说明','unknown'],['核实','unknown'],['核实方式','unknown'],
    ['经核实未收到货物','confirmed'],['已确认在星期五交货','confirmed'],['核查结果未发现异常','unknown'],
  ] as const)('单一字段按最后的有效说明判定 %s', (text,state)=>{
    expect(verificationState(text)).toBe(state)
  })
  it('通用正文判断不能用另一字段的确认消除疑义',()=>{
    expect(verificationPending('金额仍在核查中，运费已核实。')).toBe(true)
  })
  it.each(['尚未获得确认','未予确认','需要和对方核实','尚待我方核实','尚待财务核实',
    '尚待采购部核实','尚待书面确认','尚未签字确认','仅待最终人工确认'])('核查方式和核查人不隐藏待办状态 · %s',note=>{
    expect(verificationState('这份报价'+note+'。')).toBe('pending')
    expect(bareVerification(note)).toBe(true)
  })
  it.each(['尚在核实','已核实','需继续核实','有待核实','稍后再核实','现已核实','核实中','已核实无误',
    '正待核实','仍待确认','尚待核实','已获得确认','正等待核实','暂未核实','目前正在核实','pending verification'])('独立状态可以指向上一字段 · %s',note=>{
    expect(bareVerification(note)).toBe(true)
  })
  it.each(['已核实地址','已确认供应商乙','已确认收货','已确认供应商乙的报价日期','报价金额已确认',
    '地址已核实','已核实运费','运费需继续核实','供应商乙已确认','核实范围'])('另有主体或宾语的说明不关联上一字段 · %s',note=>{
    expect(bareVerification(note)).toBe(false)
  })
})
