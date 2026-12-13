import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { draftPlan, type PlanContext, type PlanRunView } from '../src/core/workspace-plan.ts'
import { ArchivedWorkspace } from '../src/client/workspace-v2-elements.tsx'
import { PlanEditor, PlanPanel, planResponse } from '../src/client/workspace-plan.tsx'

it('只读试算显示当前输入、总额缺口、成员依据、项目边界与四档选项，不提供派发操作', () => {
  const html = renderToStaticMarkup(<PlanEditor title="公开资料评估" resource="/v2/workspaces/w/orders/o/plan" ctx={{
    order:'o',turns:1,project:false,input:'current-input',
    members:[{id:'member',name:'研究员',executor:'dsh',available:true,capabilities:['分析'],history:{total:3,passed:0}}],
  }}/>)
  for (const label of ['节约','均衡','高质量','深度研究','回合差 1 次','同类验收通过 0/3',
    '尚无项目授权','current-input','实际用量未知','只停止加测','让宿主核对这份计划']) expect(html).toContain(label)
  expect(html).not.toMatch(/开始执行|确认派发|应用计划/)
})

const ctx:PlanContext = {order:'o',enabled:true,native:true,turns:7,project:true,input:'input1',
  members:[{id:'r',name:'研究员',executor:'dsh',available:true,capabilities:['分析','项目测试']}]}
const options = {mode:'balanced' as const,slots:3,reviews:0,risk:true,stopPerformance:false,stable:false}
const resource = '/v2/workspaces/w/orders/o/plan'
const run: PlanRunView = {
  version:2, input:ctx.input, status:'running', reason:'等待性能测试。', options, performance:true, directions:['技术'],
  draft:draftPlan(ctx.input,['技术'],options,true), hard:{turns:5}, used:{turns:1}, reserved:{turns:1}, unknown:['micros'],
  steps:[{id:'work1',label:'技术',state:'done',attempt:1,member:'r',kind:'work'},
    {id:'perf',label:'性能加测',state:'running',attempt:2,member:'r',kind:'performance'},
    {id:'summary',label:'汇总',state:'pending',attempt:0,kind:'summary'}],
}
function panel(plan:PlanContext, archived=false, offline=false) {
  return renderToStaticMarkup(<ArchivedWorkspace.Provider value={archived}>
    <PlanPanel ctx={plan} resource={resource} title="评估" offline={offline} refresh={async () => {}}/>
  </ArchivedWorkspace.Provider>)
}

it('群工单默认预览，确认前不提供派发，旧版、非群、暂停和归档时不提供写入', () => {
  const html = panel(ctx)
  expect(html).toContain('检查并启用')
  expect(html).toContain('让 DSH 提议分工（用 1 回合）')
  expect(html).not.toContain('确认启用分工')
  for (const readOnly of [panel({...ctx,enabled:undefined}),panel({...ctx,enabled:false}),panel({...ctx,blocked:'已暂停'}),panel(ctx,true),panel(ctx,false,true)]) {
    expect(readOnly).not.toMatch(/检查并启用|让 DSH 提议分工/)
  }
  expect(panel(ctx,true)).not.toContain('让宿主核对这份计划')
})
it('活动分工可以只停未完成步骤，真实用量未知时不填零。归档和掉线后可读但不能操作', () => {
  const html = panel({...ctx,run})
  expect(html).toContain('研究员 · 已交回')
  expect(html.match(/停止这一步/g)).toHaveLength(2)
  expect(html).toContain('停止整个计划')
  expect(html).toContain('调整范围与预算')
  expect(html).toContain('仍待核实 · 费用')
  expect(html).not.toMatch(/继续办理|确认停止/)
  for (const readOnly of [panel({...ctx,run},true),panel({...ctx,run},false,true)]) {
    expect(readOnly).toContain('等待性能测试。')
    expect(readOnly).not.toMatch(/停止这一步|停止整个计划|调整范围与预算/)
  }
})
it('等待办理时只呈现宿主允许的结果和限制，过期输入不可继续，计划完成不暗示收单', () => {
  const waiting = {...run,status:'waiting' as const,result:'限公开资料，未验证性能。'}
  expect(panel({...ctx,run:waiting})).toContain('继续办理')
  expect(panel({...ctx,run:waiting,input:'updated'})).toMatch(/disabled="">继续办理/)
  const done = panel({...ctx,run:{...waiting,status:'completed'}})
  expect(done).toContain('限公开资料，未验证性能。')
  expect(done).not.toMatch(/已收单|继续办理|停止这一步|停止整个计划/)
})
it('读取计划检查工单身份、已存提案、用量和尝试号', () => {
  const check = (input:unknown) => {
    const response = {scope:'test',plan:input}
    return planResponse(response,resource)
  }
  expect(check({...ctx,run})).toBe(true)
  expect(check({...ctx,order:'other'})).toBe(false)
  for (const forged of [{unknown:['injected']},{status:'ok'},{used:{turns:-3}},{steps:[{...run.steps[1],attempt:'1'}]},
    {draft:{...run.draft,input:'stale'}},{performanceFile:'../danger.js'},{performanceFile:'a.mjs --help'}]) {
    expect(check({...ctx,run:{...run,...forged}})).toBe(false)
  }
})

it('标注节点可做的分工和中心专属核查，并校验设备标记',()=>{
  const plan:PlanContext = {...ctx,members:[{...ctx.members[0]!,deviceName:'项目电脑',localReview:false}]}
  const html = panel(plan)
  expect(html).toContain('研究员 · 项目电脑')
  expect(html).toContain('分工步骤不跨机传递附件')
  expect(html).toContain('独立核查和项目性能加测由中心执行')
  const response = {scope:'brain',plan}
  expect(planResponse(response,resource)).toBe(true)
  const bad = {...response,plan:{...plan,members:[{...plan.members[0]!,deviceName:123}]}}
  expect(planResponse(bad,resource)).toBe(false)
})
