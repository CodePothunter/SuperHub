import { describe, expect, it } from 'vitest'
import { draftPlan, guarantees, planModes, previewPlan, readPlan, resources, type PlanContext, type PlanMode, type PlanOptions } from '../src/core/workspace-plan.ts'
import {orderPlanContext} from '../src/dsh/workspace-plan.ts'
import type {WorkspaceGroupHost} from '../src/dsh/workspace-group-host.ts'
import type {V2Delegation,V2Session,V2WorkspaceView} from '../src/core/workspace-v2.ts'
import {independentReader} from '../src/dsh/workspace-plan-run.ts'
import { planFinding } from '../src/dsh/workspace-plan-finding.ts'
import { GroupScheduler, type GroupSchedulerState } from '../src/dsh/workspace-group-scheduler.ts'
import { planKey, planResult, planTotals, type PlanAttempt, type PlanBudget, type PlanCheck } from '../src/dsh/workspace-plan-budget.ts'

const ctx: PlanContext = {order:'order',input:'v1',turns:12,project:true,
  members:['a','b','c','d','e'].map(id => ({id,name:id,executor:'dsh',available:true,capabilities:['分析','项目测试','项目写入']}))}
const options: PlanOptions = {mode:'balanced',reviews:2,slots:3,calls:6,risk:false,stable:false,stopPerformance:false}
const draft = (settings = options) => draftPlan(ctx.input,['技术','产品','生态'],settings,true)
describe('只读分工预览', () => {
  it('三个方向、两次独立核查和汇总至少需要六次，串行不能减少总额', () => {
    for (const mode of Object.keys(planModes) as PlanMode[]) {
      const opts = {...options,mode,slots:1,calls:5}
      const result = previewPlan(ctx,draft(opts),opts)
      expect(result.need).toBe(mode === 'quality' || mode === 'deep' ? 7 : 6)
      expect(result.decision).toBe(true)
      expect(result.rows.filter(r => r.step.kind === 'review')).toHaveLength(2)
      expect(result.hardUnsupported).toBe(true)
    }
    expect(previewPlan(ctx,draft(),{...options,slots:1})).toMatchObject({queued:true,decision:false})
    const full = previewPlan(ctx,draft(),options)
    expect(full.rows.filter(r => r.wave === 1).map(r => r.member?.id)).toEqual(['a','b','c'])
    expect(full.rows.filter(r => r.step.kind === 'review').map(r => r.member?.id)).toEqual(['d','e'])
    expect(full.rows.find(r => r.step.kind === 'performance')?.skipped).toBeTruthy()
    const risk = previewPlan(ctx,draft(),{...options,risk:true,calls:7})
    expect(risk.rows.find(r => r.step.kind === 'performance')?.wave).toBe(2)
    const stable = {...options,mode:'deep' as const,stable:true}
    expect(previewPlan(ctx,draft(stable),stable).need).toBe(6)
  })
  it('缺授权时保留公开研究与部分汇总，停止加测不影响无关工作；同一目标写入排队', () => {
    const changed = draft()
    changed.steps[0]!.write = changed.steps[1]!.write = 'project'
    expect(previewPlan(ctx,changed,options).rows.slice(0,3).map(r => r.wave)).toEqual([1,2,1])
    for (const project of [false,true]) {
      const result = previewPlan({...ctx,project},draft(),{...options,risk:true,stopPerformance:project})
      expect(result.rows.filter(r => r.wave === 1)).toHaveLength(3)
      expect(result.gaps.join()).toContain(project ? '已单独停止加测' : '缺少目标项目授权')
      expect(result.rows.at(-1)?.wave).toBeDefined()
    }
  })
  it('混合执行器优先保留能独立核查的 DSH 成员', () => {
    const members=structuredClone(ctx.members.slice(0,3))
    members[1]!.executor='codex'
    const plan=draftPlan(ctx.input,['技术'],options,false)
    const preview=previewPlan({...ctx,members,native:true},plan,options)
    expect(preview.gaps).toEqual([])
    expect(preview.rows.map(r=>r.member?.id)).toEqual(['b','a','c','b'])
  })
  it('拒绝循环、悬空、重号、过期或缺少必做核查的提案', () => {
    const plan = draft()
    for (const id of ['missing','summary','work1']) {
      plan.steps[0]!.needs = [id]
      expect(() => readPlan(plan,ctx.input)).toThrow()
    }
    expect(() => readPlan(draft(),'v2')).toThrow()
    expect(() => previewPlan(ctx,draft(),{...options,reviews:3})).toThrow()
    expect(() => readPlan({...plan,steps:[...plan.steps,...plan.steps]},ctx.input)).toThrow()
  })
  it('区分没有样本和零通过，不把离线人选派给任务', () => {
    const members = structuredClone(ctx.members)
    members[0]!.available = false
    members[1]!.history = {total:10,passed:0}
    const plan = draft()
    plan.steps[0]!.preferred = 'b'
    const rows = previewPlan({...ctx,members},plan,options).rows
    expect(rows[0]!.reason).toContain('0/10')
    expect(rows[1]!.reason).toContain('暂无同类验收样本')
    expect(rows.some(r => r.member?.id === 'a')).toBe(false)
  })
})

const usage = {turns:1,calls:1,millis:1,tools:1,micros:1}
const attempt = (member:string):PlanAttempt => ({member,step:member,order:'order',version:1,attempt:1,input:'v1',kind:'work',reserve:usage})
const check = (member:string):PlanCheck => ({member,input:'v1',available:true,authorized:true,guarantees:resources})
const limit = {order:'order',version:1,reason:'首次试算',hard:{turns:3},slots:3}
function scheduler(state?:GroupSchedulerState) {
  return new GroupScheduler({state,members:ctx.members,say:{say(){throw new Error('unexpected event')}}})
}
const book = (s:GroupScheduler) => s.snapshot().planBudget as PlanBudget
const reserve = (s:GroupScheduler,row:PlanAttempt) => s.replayPlan({type:'reserve',row,current:check(row.member)}).status
const dispatch = (s:GroupScheduler,row:PlanAttempt,current=check(row.member)) => s.replayPlan({type:'dispatch',key:planKey(row),current,triggerSeq:1})
function settle(s:GroupScheduler,row:PlanAttempt,actual:Partial<typeof usage> = usage) {
  const call = book(s).receipts.find(r => r.key === planKey(row))?.callId
  if (call) s.finished(call)
  return s.replayPlan({type:'settle',key:planKey(row),actual,actions:2,result:'versioned-output'}).status
}

describe('可回放的预留与回执', () => {
  const a = attempt('a'), b = attempt('b'), c = attempt('c')
  it.each(resources)('最后一个额度只预留一次，%s 包含已用和全部未结算', unit => {
    const s = scheduler()
    s.replayPlan({type:'revise',limit:{...limit,hard:{[unit]:2}}})
    expect(reserve(s,a)).toBe('reserved')
    expect(dispatch(s,a).status).toBe('dispatched')
    expect(settle(s,a)).toBe('settled')
    expect([reserve(s,b),reserve(s,c)]).toEqual(['reserved','exhausted'])
    expect(reserve(s,b)).toBe('duplicate')
    const recovered = scheduler(JSON.parse(JSON.stringify(s.snapshot())))
    expect(dispatch(recovered,b).effects).toHaveLength(1)
    expect(dispatch(scheduler(recovered.snapshot()),b).effects).toHaveLength(0)
    expect(recovered.snapshot().engagementDispatches).toEqual({[planKey(a)]:true,[planKey(b)]:true})
  })
  it('拒绝不支持的硬上限；实际调用量未知不能按零处理', () => {
    const s = scheduler()
    s.replayPlan({type:'revise',limit:{...limit,hard:{calls:2}}})
    for (const supported of Object.values(guarantees)) {
      expect(s.replayPlan({type:'reserve',row:a,current:{...check('a'),guarantees:supported}}).status).toBe('blocked')
    }
    reserve(s,a)
    dispatch(s,a)
    settle(s,a,{turns:1})
    expect(planTotals(book(s),'order').unknown).toContain('calls')
    expect(reserve(s,b)).toBe('exhausted')
  })
  it('不重发未知动作，只有查到回执才承认已派；停掉一支后结算迟到费用与动作', () => {
    const s = scheduler()
    s.replayPlan({type:'revise',limit})
    reserve(s,a)
    s.replayPlan({type:'unknown',key:planKey(a)})
    expect(dispatch(s,a)).toEqual({status:'unknown',effects:[]})
    expect(settle(s,a)).toBe('unconfirmed')
    expect(reserve(s,{...a,attempt:2})).toBe('blocked')
    reserve(s,b)
    reserve(s,c)
    dispatch(s,b)
    dispatch(s,c)
    s.replayPlan({type:'unknown',key:planKey(b)})
    expect(dispatch(s,b)).toEqual({status:'dispatched',effects:[]})
    expect(s.replayPlan({type:'stop',key:planKey(b)}).effects).toMatchObject([{type:'cancel',memberId:'b'}])
    expect(s.calls.map(r => r.memberId)).toEqual(['c'])
    s.replayPlan({type:'revise',limit:{...limit,version:2,reason:'补充新资料'}})
    expect(reserve(s,{...a,version:2,member:'d'})).toBe('blocked')
    expect(settle(s,b)).toBe('settled')
    expect(settle(s,b)).toBe('ignored')
    expect(settle(s,c)).toBe('settled')
    expect(book(s).receipts[1]).toMatchObject({actions:2,stopped:true,actual:usage})
    expect(book(s).receipts.every(r => !r.result)).toBe(true)
    expect(planTotals(book(s),'order').used.micros).toBe(2)
  })
  it('派前复查授权、可用性、输入和独立隔离；无关步骤继续，只有未变化且可见的结果能复用', () => {
    for (const invalid of [{available:false},{input:'v2'},{authorized:false},{member:'different'}]) {
      const s = scheduler()
      s.replayPlan({type:'revise',limit})
      reserve(s,a)
      reserve(s,b)
      reserve(s,{...c,kind:'review'})
      expect(dispatch(s,a,{...check('a'),...invalid})).toEqual({status:'blocked',effects:[]})
      expect(dispatch(s,c)).toEqual({status:'blocked',effects:[]})
      expect(dispatch(s,b).effects).toHaveLength(1)
      settle(s,b)
      s.replayPlan({type:'revise',limit:{...limit,version:2,reason:'范围调整'}})
      expect(planResult(book(s),'order','b','v1',() => true)).toBe('versioned-output')
      expect(planResult(book(s),'order','b','v2',() => true)).toBeUndefined()
      expect(planResult(book(s),'order','b','v1',() => false)).toBeUndefined()
    }
  })
})

it('深度追加查证保留两位独立核查人，串行工作不能占用最后的独立核查人', () => {
  const opts = {...options,mode:'deep' as const,calls:7}
  const plan = previewPlan(ctx,draft(opts),opts)
  expect(plan.gaps).toEqual([])
  expect(plan.rows.filter(r => r.step.kind === 'review').map(r => r.member?.id)).toEqual(['d','e'])
})

it('已入账的超额或未知费用会阻止先前已预留的下一步', () => {
  for (const actual of [{turns:1,micros:2},{turns:1}]) {
    const s = scheduler()
    s.replayPlan({type:'revise',limit:{...limit,hard:{micros:2}}})
    const a = attempt('a'), b = attempt('b')
    expect(reserve(s,a)).toBe('reserved')
    expect(reserve(s,b)).toBe('reserved')
    expect(dispatch(s,a).status).toBe('dispatched')
    expect(settle(s,a,actual)).toBe('settled')
    expect(dispatch(s,b)).toEqual({status:'blocked',effects:[]})
  }
})

it('已叫停的步骤即使完成结算也不能在同一计划重试；写入目标在结算前保持占用', () => {
  const s = scheduler()
  s.replayPlan({type:'revise',limit})
  const a = {...attempt('a'),target:'repo'}
  const b = {...attempt('b'),target:'repo'}
  reserve(s,a)
  dispatch(s,a)
  s.replayPlan({type:'stop',key:planKey(a)})
  expect(reserve(s,b)).toBe('queue')
  settle(s,a)
  expect(reserve(s,b)).toBe('reserved')
  expect(reserve(s,{...a,attempt:2,kind:'retry'})).toBe('blocked')
})

it.each([{turns:0},{}])('在跑回合先结束再结算，派发过的回合不能按零或缺失用量冲销 %j', actual => {
  const s = scheduler()
  s.replayPlan({type:'revise',limit:{...limit,slots:1,hard:{turns:1}}})
  const a = attempt('a'), b = attempt('b')
  reserve(s,a)
  dispatch(s,a)
  const recovered = scheduler(s.snapshot())
  expect(recovered.replayPlan({type:'settle',key:planKey(a),actual,actions:0}).status).toBe('running')
  expect(reserve(recovered,b)).toBe('queue')
  expect(recovered.calls.map(c => c.memberId)).toEqual(['a'])
  expect(settle(recovered,a,actual)).toBe('settled')
  expect(planTotals(book(recovered),'order').used.turns).toBe(1)
  expect(reserve(recovered,b)).toBe('exhausted')
})

it('已确认编辑用途也不能向只读执行器分配写入或假借分析执行性能测试', () => {
  const plan = draft()
  plan.steps[0]!.write = 'repo'
  plan.steps.find(s => s.kind === 'performance')!.capability = '分析'
  const members = ctx.members.map(m => ({...m,executor:'codex' as const,capabilities:['分析']}))
  const result = previewPlan({...ctx,project:true,members},plan,{...options,risk:true})
  expect(result.rows[0]!.wave).toBeUndefined()
  expect(result.rows.find(s => s.step.kind === 'performance')!.wave).toBeUndefined()
  expect(result.gaps.join()).toContain('写入权限与沙箱')
  expect(result.gaps.join()).toContain('项目测试工具与执行授权')
  expect(result.rows[1]!.wave).toBe(1)
})

describe('性能风险的比较依据', () => {
  const finding='下载耗时实测 112.5 ms，要求 ≤ 100 ms。'
  const signal={metric:'下载耗时',observed:112.5,limit:100,unit:'ms',quote:finding.slice(0,-1),relation:'above'}
  const parsed=(patch:object)=>planFinding(JSON.stringify({finding,performanceRisk:{...signal,...patch}}))
  it('采用含原文实测值的越界比较，保留可读原句',()=>{
    expect(parsed({})).toEqual({text:finding,risk:signal})
  })
  it.each([{quote:'100 ms'},{metric:'上传耗时'},{observed:12.5,limit:10},{limit:112.5},{limit:90},{unit:'GB'},{quote:'2',observed:2,limit:1},
    {unit:''},{relation:'below'},{observed:'112.5'},{relation:'ok'},{limit:null}])('缺少匹配的实测值或有效比较时不触发 %j',patch=>{
    expect(parsed(patch)).toEqual({text:finding})
  })
})

it('在线节点可参与分析和汇总，不把独立核查、中心项目加测或离线工作交给节点', () => {
  const order = {id:'order',workspaceId:'w',sessionId:'group',remainingTurns:12,permission:'ask',
    projectAccess:{project:'center'},accessHistory:[{permission:'ask',project:'center'}]} as V2Delegation
  const session = {id:'group',engine:'roster'} as V2Session
  const view = {workspace:{},orders:[],decisions:[]} as unknown as V2WorkspaceView
  const node = {id:'node',name:'研究员',kind:'dsh',deviceName:'办公电脑',orders:true,online:true,
    location:{directory:'/project-private',deviceId:'abc'}}
  const host = {loaded:()=>undefined,lines:()=>[],roster:()=>[node,
    {id:'local',name:'中心',kind:'dsh'},{id:'other',name:'核查员',kind:'dsh'}]} as unknown as WorkspaceGroupHost
  const context = () => orderPlanContext(order,session,view,host)
  const local = context()
  expect(local.members[0]).toMatchObject({available:true,localReview:false,deviceName:'办公电脑',capabilities:['分析']})
  expect(JSON.stringify(local)).not.toContain(node.location.directory)
  expect(local.members[1]?.capabilities).toContain('项目测试')
  const proposal = draftPlan(local.input,['技术'],options,true)
  proposal.steps[0]!.preferred='node'
  const preview = previewPlan(local,proposal,options)
  expect(preview.rows[0]?.member?.id).toBe('node')
  expect(preview.rows.filter(r=>r.step.kind==='review').map(r=>r.member?.id)).toEqual(['local','other'])
  expect(independentReader({...local,native:true},[],{id:'review',kind:'review',label:'核查',basis:'1',state:'pending',attempt:0,member:'node'})?.id).toBe('local')
  node.online=false
  expect(context().members[0]?.available).toBe(false)
  expect(context().input).toBe(local.input)
  node.online=true
  node.orders=false
  expect(context().members[0]?.available).toBe(false)
})
