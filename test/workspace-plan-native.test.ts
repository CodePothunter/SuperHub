import {mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {draftPlan} from '../src/core/workspace-plan.ts'
import type {V2Delegation,V2Session} from '../src/core/workspace-v2.ts'
import type {HostContext, SubagentResult} from '../src/dsh/ports.ts'
import type {GroupEngine} from '../src/dsh/workspace-group-engine.ts'
import {pendingProposals,planTotals,type PlanBudget} from '../src/dsh/workspace-plan-budget.ts'
import {WorkspacePlanDispatch} from '../src/dsh/workspace-plan-dispatch.ts'
import {WorkspacePlanNative} from '../src/dsh/workspace-plan-native.ts'

const roots:string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true})
})

const material = '技术记录 300 元，附加费另计。'
const finding = {verdict:'pass',quote:'300 元',observation:'与原文一致',falsifier:'报价存在更正'}
const reply = (value:unknown,stopReason='completed'):SubagentResult =>
  ({stopReason,output:[{type:'text',text:JSON.stringify(value)}]})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(),'chief-plan-native-test-'))
  roots.push(dir)
  const hooks = new Map<string,Function>()
  const calls:{childId:string; text:string; delivery:string; parent:string}[] = []
  const results = Array.from({length:6},()=>Promise.withResolvers<SubagentResult>())
  const restrict = vi.fn(), cancel = vi.fn(async()=>{}), release = vi.fn(async()=>{})
  const create = vi.fn(async({sessionId}:{sessionId:string}) =>
    ({agent:{id:sessionId,private:'父会话自评'},dispose:release}))
  const provider = {inheritsParentContext:false}
  const current = vi.fn(()=>true), usage = vi.fn()
  const start = async ({childId,prompt,delivery,parent}:{childId:string;prompt:{text:string}[]; delivery:string; parent:{id:string}}) => {
    const result = results[calls.length]!.promise
    const agent = {id:childId,ctx:{tools:{restrict}}}
    hooks.get('agent/created')!({agent})
    const next = async()=>({kind:'enter',messages:[]})
    const step = await hooks.get('agent/pre-step')!({agent},next)
    if (step.kind !== 'enter') throw Error('拒绝执行')
    calls.push({childId,text:prompt[0]!.text,delivery,parent:parent.id})
    hooks.get('session/event')!(agent,{type:'assistant/attempt',seq:10})
    hooks.get('session/event')!(agent,{type:'assistant/message',seq:11})
    hooks.get('session/event')!(agent,{type:'assistant/message',seq:11})
    return {childId,result,dispose:cancel}
  }
  const ctx = {
    on:(key:string,action:Function)=>{hooks.set(key,action);return ()=>hooks.delete(key)},
    tools:{guard:(cb:Function)=>{hooks.set('guard',cb);return ()=>hooks.delete('guard')}},
    agents:{create},get:()=>undefined,
    subagents:{getProvider:()=>provider,startActivation:start},
  } as unknown as HostContext
  const controller = new AbortController()
  const input = {dir,signal:controller.signal,key:'order-v1-1',content:material,index:0,current,usage,name:'核查甲'}
  const draft = draftPlan('v1',['技术','生态'],{reviews:2,mode:'balanced',risk:false,slots:2,stable:false,stopPerformance:false},false)
  const propose = {key:input.key,dir,signal:input.signal,current,usage,draft,members:['r1','r2']}
  const open = ()=>new WorkspacePlanNative(ctx)
  const receipts = ()=>readdirSync(dir).map(file=>readFileSync(join(dir,file),'utf8')).join('\n')
  return {open,input,propose,controller,ctx,hooks,calls,provider,results,restrict,cancel,release,create,receipts}
}

describe('工单分工的 DSH 隔离回合',()=>{
  it('每个核查步骤独立提交，重启复用原回执，不向下一支透露意见，不重发同一请求',async()=>{
    const f = fixture(), service = f.open()
    const one = service.review(f.input)
    await vi.waitFor(()=>expect(f.calls).toHaveLength(1))
    await expect(service.review(f.input)).rejects.toThrow('不会自动重发')
    f.results[0]!.resolve(reply(finding))
    const first = await one
    expect(first).toMatchObject({verdict:'pass',evidence:'原始材料第 6 至 10 字符'})
    expect(f.input.usage).toHaveBeenCalledWith({turns:1,tools:0,calls:2})
    const two = service.review({...f.input,key:'order-v1-2',index:1,name:'核查乙'})
    await vi.waitFor(()=>expect(f.calls).toHaveLength(2))
    f.results[1]!.resolve(reply({...finding,verdict:'gap'}))
    expect(await two).toMatchObject({verdict:'gap'})
    expect(f.calls[0]!.childId).not.toBe(f.calls[1]!.childId)
    expect(f.calls[0]!.parent).not.toBe(f.calls[1]!.parent)
    for (const call of f.calls) {
      expect(call.delivery).toBe('caller')
      expect(call.text).toContain(material)
      expect(call.text).not.toMatch(/父会话自评|与原文一致|报价存在更正/)
      expect(f.hooks.get('guard')!({agent:{id:call.childId}})).toMatch(/禁止调用工具/)
    }
    expect(f.calls[1]!.text).not.toContain('核查甲')
    expect(f.hooks.get('guard')!({agent:{id:'normal'}})).toBeUndefined()
    expect(f.restrict).toHaveBeenCalledWith({allow:[]})
    expect(f.release).toHaveBeenCalledTimes(2)
    expect(f.receipts()).not.toMatch(/技术记录|核查甲|报价存在更正|300 元|与原文一致/)
    service.dispose()
    expect(await f.open().review(f.input)).toEqual(first)
    await expect(f.open().review({...f.input,content:'新版数据'})).rejects.toThrow('不会自动重发')
    await expect(f.open().review({...f.input,current:()=>false})).rejects.toThrow('授权')
    expect(f.calls).toHaveLength(2)
  })

  it.each([
    {quote:'冒用其他工单的数据'}, {quote:' '}, {observation:''}, {verdict:'not-sure'},
  ])('凭空判断或缺少引用时不能通过 %#',async change=>{
    const f = fixture()
    f.results[0]!.resolve(reply({...finding,...change}))
    expect(await f.open().review(f.input)).toMatchObject({verdict:'unknown'})
  })

  it('超时释放调用者，不接受忽略取消的迟到回复，重启后不自动补派',async()=>{
    vi.useFakeTimers()
    const f = fixture(), service = f.open()
    const pending = expect(service.review(f.input)).rejects.toThrow('超时')
    await vi.advanceTimersByTimeAsync(1)
    expect(f.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(40_000)
    await pending
    expect(f.cancel).toHaveBeenCalledOnce()
    expect(f.release).toHaveBeenCalledOnce()
    f.results[0]!.resolve(reply(finding))
    await vi.advanceTimersByTimeAsync(10)
    expect(f.receipts()).not.toContain('pass')
    await expect(f.open().review(f.input)).rejects.toThrow('不会自动重发')
    expect(f.calls).toHaveLength(1)
  })

  it('模型进入下一步时撤权，应拒绝并保留未确认状态',async()=>{
    const f = fixture(), service = f.open()
    const pending = service.review(f.input)
    await vi.waitFor(()=>expect(f.calls).toHaveLength(1))
    const agent = {id:f.calls[0]!.childId,ctx:{tools:{restrict:f.restrict}}}
    f.hooks.get('agent/created')!({agent})
    const next = vi.fn(async()=>{ f.input.current.mockReturnValue(false); return {kind:'enter'} })
    expect(await f.hooks.get('agent/pre-step')!({agent},next)).toEqual({kind:'reject'})
    expect(await f.hooks.get('agent/pre-step')!({agent},next)).toEqual({kind:'reject'})
    expect(next).toHaveBeenCalledOnce()
    f.results[0]!.resolve(reply(finding))
    await expect(pending).rejects.toThrow('授权')
    expect(f.input.usage).not.toHaveBeenCalled()
    expect(f.receipts()).not.toContain('pass')
  })

  it('关闭宿主立即取消，其他会话的工具和模型不受影响',async()=>{
    const f = fixture(), service = f.open()
    const pending = service.review(f.input)
    await vi.waitFor(()=>expect(f.calls).toHaveLength(1))
    expect(await f.hooks.get('agent/pre-step')!({agent:{id:'normal'}},async()=>1)).toBe(1)
    service.dispose()
    await expect(pending).rejects.toThrow('停止')
    expect(service.available()).toBe(false)
    expect(f.cancel).toHaveBeenCalledOnce()
    expect(f.hooks.size).toBe(0)
    f.results[0]!.resolve(reply(finding))
  })

  it('不能隔离、未限制工具、材料过长或授权失效时均不启动',async()=>{
    const f = fixture()
    f.provider.inheritsParentContext = true
    await expect(f.open().review(f.input)).rejects.toThrow('隔离')
    f.provider.inheritsParentContext = false
    await expect(f.open().review({...f.input,content:'甲'.repeat(20_000)})).rejects.toThrow('过长')
    await expect(f.open().review({...f.input,current:()=>false})).rejects.toThrow('授权')
    const unavailable = new WorkspacePlanNative({...f.ctx,tools:{} as HostContext['tools']})
    expect(unavailable.available()).toBe(false)
    await expect(unavailable.review(f.input)).rejects.toThrow('隔离')
    expect(f.create).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(0)
  })

  it('核查中出现越界工具事件，保留用量且拒绝该答卷',async()=>{
    const f = fixture(), service = f.open()
    const pending = service.review(f.input)
    await vi.waitFor(()=>expect(f.calls).toHaveLength(1))
    const observe = f.hooks.get('session/event')!
    observe({id:'other'},{type:'assistant/attempt',seq:9})
    observe({id:f.calls[0]!.childId},{type:'tool/call',seq:12})
    f.results[0]!.resolve(reply(finding))
    await expect(pending).rejects.toThrow('未取得可核实回执')
    expect(f.input.usage).toHaveBeenCalledWith({turns:1,tools:1,calls:2})
    expect(f.receipts()).not.toContain('pass')
  })

  it('模型流异常结束时，不接受已经生成的通过结论',async()=>{
    const f = fixture()
    f.results[0]!.resolve(reply(finding,'max-tokens'))
    await expect(f.open().review(f.input)).rejects.toThrow('未取得可核实回执')
    expect(f.receipts()).not.toContain('pass')
  })

  it('分工提案只保留可核验的成员与依赖，重启后可读回，原文不进入回执',async()=>{
    const f = fixture()
    const suggested = structuredClone(f.propose.draft)
    suggested.steps[1]!.needs=['work1']
    suggested.steps[0]!.preferred='r1'
    f.results[0]!.resolve(reply(suggested))
    expect(await f.open().propose(f.propose)).toEqual(suggested)
    expect(await f.open().propose(f.propose)).toEqual(suggested)
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0]!.text).toContain('工单分工提案')
    expect(f.receipts()).not.toMatch(/技术|生态|原始材料/)
  })

  it('恢复通道只读取原回执，缺失、未完成、成员或目标已变更时均不补发',async()=>{
    const f=fixture(), service=f.open()
    const input={...f.propose,objective:'只判断项目可用性'}
    expect(()=>service.recoverProposal(input)).toThrow()
    expect(f.create).not.toHaveBeenCalled()
    const pending=service.propose(input)
    await vi.waitFor(()=>expect(f.calls).toHaveLength(1))
    expect(()=>service.recoverProposal(input)).toThrow()
    f.results[0]!.resolve(reply(input.draft))
    await pending
    const reopened=f.open()
    expect(()=>reopened.recoverProposal({...input,members:['other']})).toThrow()
    expect(()=>reopened.recoverProposal({...input,objective:'另一个任务'})).toThrow()
    expect(()=>reopened.recoverProposal({...input,current:()=>false})).toThrow()
    expect(reopened.recoverProposal(input)).toEqual(input.draft)
    expect(f.calls).toHaveLength(1)
  })

  it.each(['reserved','dispatched','settled','stale'])('提案在 %s 断电，只恢复同一授权范围的原生结果，未接手不扣额', async state=>{
    const f=fixture(), snapshots:PlanBudget[]=[]
    const session={id:'group',workspaceId:'w',traceId:'t'} as V2Session
    const order={id:'order',sessionId:'group',workspaceId:'w',title:'技术成本',remainingTurns:8} as V2Delegation
    let book:PlanBudget={limits:[],receipts:[]}
    const engine={started:true,traceId:'t',ledger:{all:()=>[]},view:()=>({members:[]}),
      planBook:()=>structuredClone(book),
      editPlan:(edit:(b:PlanBudget)=>void)=>{edit(book);snapshots.push(structuredClone(book))}} as unknown as GroupEngine
    let admitted=false
    const chargeGroupCall=vi.fn(()=>{admitted=true})
    const planWaiting=vi.fn()
    const mount=()=>new WorkspacePlanDispatch({
      groups:{loaded:()=>engine,paths:()=>({dir:f.input.dir}),roster:()=>[{id:'r1',kind:'dsh'}]},
      store:{writable:()=>{},delegation:()=>order,traceBinding:()=>session,planDependency:()=>undefined,
        view:()=>({orders:[],workspace:{},decisions:[]}),agreementContext:()=>({}),
        chargeGroupCall,planClaimed:()=>admitted,planWaiting},
      native:f.open(),signal:f.input.signal,show:()=>order,
    } as unknown as ConstructorParameters<typeof WorkspacePlanDispatch>[0])
    const dispatch=mount(), {input}=dispatch.view(session,order)
    const directions=['技术'],options={mode:'balanced' as const,reviews:0,risk:false,slots:1,stable:false,stopPerformance:false}
    const proposal=draftPlan(input,directions,options,false)
    const body={action:'propose',expectedVersion:0,input,proposal,directions,options,performance:false}
    const mutation={id:'proposal',key:'req',hash:'hash'}
    const result=structuredClone(proposal)
    result.steps[0]!.preferred='r1'
    f.results[0]!.resolve(reply(result))
    expect(await dispatch.command(session,engine,'order',mutation,body)).toEqual(result)
    book=snapshots.find(b=>b.receipts[0]?.state===(state==='stale'?'dispatched':state))!
    admitted=state!=='reserved'
    if (state==='stale') order.title='委托已经修改'
    expect(pendingProposals(book)).toHaveLength(1)
    const reboot=mount()
    reboot.changed(session,engine)
    await Promise.resolve()
    expect(pendingProposals(book)).toHaveLength(0)
    expect(planTotals(book,'order')).toMatchObject({slots:0,used:{turns:admitted?1:0}})
    const replay=reboot.command(session,engine,'order',mutation,body)
    if (state==='reserved' || state==='stale') {
      await expect(replay).rejects.toThrow('不会重发')
      expect(planWaiting).toHaveBeenCalledOnce()
    } else {
      await expect(replay).resolves.toEqual(result)
      expect(book.receipts[0]?.actual).toMatchObject({turns:1,calls:2,tools:0})
      expect(planWaiting).not.toHaveBeenCalled()
    }
    expect(chargeGroupCall).toHaveBeenCalledOnce()
    expect(f.calls).toHaveLength(1)
  })

  it.each(['scope','member','review','write','generation'])('提案不能自行扩大权限、改变输入或泄露另一支核查 %s',async change=>{
    const f = fixture()
    const suggested = structuredClone(f.propose.draft)
    if (change==='scope') suggested.steps[0]!.label='其他工作'
    if (change==='member') suggested.steps[1]!.preferred='other'
    if (change==='review') suggested.steps[3]!.needs.push('review1')
    if (change==='write') suggested.steps[1]!.write='README.md'
    if (change==='generation') suggested.input='other'
    f.results[0]!.resolve(reply(suggested))
    await expect(f.open().propose(f.propose)).rejects.toThrow('不符合')
    expect(f.receipts()).not.toContain('proposal')
    expect(f.propose.usage).toHaveBeenCalledWith({turns:1,tools:0,calls:2})
  })
})
