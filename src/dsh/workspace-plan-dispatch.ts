import { type PlanAmounts, type PlanContext, type PlanDraft } from '../core/workspace-plan.ts'
import type { V2Delegation, V2Session } from '../core/workspace-v2.ts'
import type { WorkspaceV2Store, Mutation } from './workspace-v2-store.ts'
import type { WorkspaceGroupHost } from './workspace-group-host.ts'
import type { GroupEngine } from './workspace-group-engine.ts'
import type { GroupLine } from './workspace-group-ledger.ts'
import type { WorkspacePlanNative } from './workspace-plan-native.ts'
import { inputVersion, targetId } from './workspace-native-execution.ts'
import { workspaceError, workspaceFingerprint } from './superhub-goals.ts'
import { orderPlanContext } from './workspace-plan.ts'
import { pendingProposals, planKey, planTotals, reservePlan, revisePlan, settlePlan, type PlanAttempt, type PlanBudget, type PlanReceipt } from './workspace-plan-budget.ts'
import { activePlan, checkedPlan, conflict, independentReader, makeRun, nextVersion, projectRun, protectedTurns, receipt, stepPrompt, type PlanRun, type RunStep } from './workspace-plan-run.ts'

export type PlanOperation = {session:V2Session; engine:GroupEngine; run:PlanRun}
export type PlanNativePort = Pick<WorkspacePlanNative,'available'|'propose'|'review'> & Partial<Pick<WorkspacePlanNative,'recoverProposal'>>
interface Host {
  groups:WorkspaceGroupHost
  store:WorkspaceV2Store
  native?:PlanNativePort
  signal:AbortSignal
  show:(order:V2Delegation)=>V2Delegation
  requiredReviews:(order:V2Delegation,engine:GroupEngine)=>number
  publish:(op:PlanOperation,sources:GroupLine[],summary:GroupLine,claim:PlanReceipt,partial:boolean)=>{id?:string; issue?:string}
}
const terminal=(r:PlanReceipt)=>r.state==='settled'||r.state==='void'
const hardConflict='当前预算已无法覆盖所有必做项和核查，请调整预算或范围。'
const stale='计划、工单或授权已更新，请刷新后重新核对。'
const uncertain='这一步的执行回执待核对，已保留额度，不会重复派发。'

/** Only this host turns the immutable owner-approved graph into admissions.
 * Steps are driven by persisted transitions, never by viewing or polling a plan. */
export class WorkspacePlanDispatch {
  private readonly scheduled=new Set<GroupEngine>()
  private readonly proposing=new Set<string>()
  private readonly children=new Map<string,AbortController>()
  constructor(private readonly host:Host) {}

  private order(s:V2Session,id:string) {
    return this.host.show(this.host.store.delegation(s.workspaceId,id))
  }

  // Only the task the owner has delegated to this group. Do not copy the
  // liaison's private history, unrelated memories, files or grant tokens.
  private objective(session:V2Session,id:string) {
    const order=this.order(session,id)
    if (this.context(session,order).blocked) return conflict(stale)
    const {title,promise,boundary}=order
    return '【本工单的目标与边界】'+JSON.stringify({title,promise,boundary})+'\n'
  }

  private context(s:V2Session,order:V2Delegation,analysisOnly=false) {
    return orderPlanContext(order,this.host.store.traceBinding(s),this.host.store.view(s.workspaceId),this.host.groups,analysisOnly,this.host.store.planDependency(order))
  }

  view(session:V2Session,order:V2Delegation):PlanContext {
    const ctx=this.context(session,order)
    ctx.native=!!this.host.native?.available()
    const engine=this.host.groups.loaded(session.id)
    if (!engine || engine.traceId!==session.traceId) return ctx
    const book=engine.planBook(), run=activePlan(book,order.id)
    if (run) {
      const result=run.publication && this.host.store.resultNotices().find(n=>n.id===run.publication && n.orderId===order.id)
      ctx.run=projectRun(run,book,result ? result.text.split('\n\n**核对记录**')[0] : undefined)
    }
    return ctx
  }

  owns(engine:GroupEngine|undefined,id:string) {
    const run=engine && activePlan(engine.planBook(),id)
    return run?.status==='running' || run?.status==='waiting'
  }

  // Withdraw a command grant without discarding independent, read-only
  // research. A new owner message, material, generation or branch still fences it.
  private narrowed(s:V2Session,run:PlanRun,order:V2Delegation) {
    return !!run.publicInput && order.permission==='read-only' &&
      this.context(s,order,true).input===run.publicInput
  }

  /** Recheck after waiting for a slot, immediately before the runner starts, and on return. */
  allowed(session:V2Session,engine:GroupEngine,id:string,key:string,member:string) {
    try {
      const book=engine.planBook(),run=activePlan(book,id),row=receipt(book,key)
      if (this.host.signal.aborted || !run || run.status!=='running' || !row || row.stopped ||
          row.version!==run.version || row.member!==member || !run.steps.some(s=>s.key===key && s.state==='running')) return false
      const order=this.order(session,id),ctx=this.context(session,order)
      const publicWork=run.steps.some(s=>s.key===key && s.kind==='work')
      return !ctx.blocked && (ctx.input===run.input || publicWork && this.narrowed(session,run,order)) && ctx.members.some(m=>m.id===member &&
          (row.remote || m.localReview!==false || m.available) && (!row.performance || m.capabilities.includes('项目测试'))) &&
        (!row.performance || !!(ctx.project && row.performanceFile && run.performanceVersion &&
          inputVersion(this.host.groups.workDir(session),row.performanceFile)===run.performanceVersion))
    } catch { return false }
  }

  async command(session:V2Session,engine:GroupEngine,id:string,mutation:Mutation,body:Record<string,unknown>) {
    const {store}=this.host
    store.writable(session.workspaceId)
    const order=this.order(session,id),ctx=this.view(session,order)
    const book=engine.planBook(), old=activePlan(book,id)
    const existing=book.requests?.find(r=>r.id===mutation.id)
    if (existing) {
      if (existing.hash!==mutation.hash || existing.order!==id) conflict('同一请求标识不能用于不同内容。')
      if (existing.planning && !existing.proposal) conflict(receipt(book,existing.planning)?.done?.error || '分工提案已请求，尚无可用回执。请查看记录，不会重发。')
      if (existing.proposal && (ctx.blocked || existing.proposal.input!==ctx.input)) conflict(stale)
      return existing.proposal
    }
    if (pendingProposals(book).some(r=>r.order===id)) conflict('分工提案正在核对回执，请稍后再确认。')
    if (ctx.blocked || this.host.signal.aborted || engine.readOnly || engine.traceId!==session.traceId ||
        body.input!==ctx.input || body.expectedVersion!==(old?.version ?? 0)) conflict(ctx.blocked || stale)
    const request={id:mutation.id,hash:mutation.hash,order:id}
    const action=body.action
    if (action==='stop' || action==='resume') {
      if (!old) return conflict(stale)
      const stopped:string[]=[]
      engine.editPlan(b=>{
        const run=activePlan(b,id)!
        if (action==='stop') {
          if (run.status==='completed' || run.status==='stopped') conflict(stale)
          if (body.step!==undefined && !run.steps.some(s=>s.id===body.step && s.attempt===body.attempt &&
              (s.state==='running' || s.state==='pending'))) conflict(stale)
          for (const step of run.steps) {
            if (body.step!==undefined && step.id!==body.step || !['running','pending','unknown'].includes(step.state)) continue
            step.state='stopped'
            step.reason='主人已停止这一步'
            step.endedAt=Date.now()
            if (step.key) stopped.push(step.key)
          }
          if (body.step===undefined) {
            run.status='stopped'
            delete run.awaiting
            run.reason='主人已停止计划。已发生的用量和动作仍会结算。'
          }
        } else {
          if (run.status!=='waiting' || run.input!==ctx.input) conflict(stale)
          for (const step of run.steps) {
            if (step.state!=='gap') continue
            const last=receipt(b,step.key)
            if (last && !terminal(last)) continue
            if (step.kind==='review') {
              const reviewer=independentReader(ctx,run.steps,step)
              if (!reviewer) continue
              step.member=reviewer.id
            }
            step.state='pending'
            delete step.reason
            delete step.key
          }
          if (!run.steps.some(s=>s.state==='pending')) conflict('当前没有可恢复的步骤，请调整分工或核对回执。')
          run.status='running'
          run.reason='已恢复办理'
        }
        ;(b.requests??=[]).push(request)
      })
      for (const key of stopped) this.stop(engine,key)
      if (body.step===undefined && action==='stop') store.planWaiting(session.workspaceId,id,'主人已停止分工计划。')
      this.changed(session,engine)
      return
    }
    if (typeof action!=='string' || !['start','revise','propose'].includes(action)) return workspaceError(400,'未知的分工操作。')
    if (store.agreementContext(order).published) conflict('本版已经交付。请先从成果页发起修订。')
    const checked=checkedPlan(ctx,body)
    if (action==='propose') {
      if (old || !ctx.native || !ctx.turns || !checked.turns) return conflict('请在首次启用前检查 DSH 的隔离能力与规划预算。')
      return await this.propose(session,engine,ctx,checked.draft,request)
    }
    if (action==='start' && old || action==='revise' && !old) conflict(stale)
    if (checked.options.reviews<this.host.requiredReviews(order,engine)) conflict('原工单要求独立双审，请保留两次核查。')
    if (store.pendingGroupStarts(session.id).some(s=>s.orderId===id) ||
        store.pendingEngagement().some(s=>s.orderId===id) || !old && engine.busyOrders().has(id)) {
      conflict('原工单仍在交接，等当前回合结束后再确认计划。')
    }
    const performanceVersion=checked.performanceFile && inputVersion(this.host.groups.workDir(session),checked.performanceFile)
    if (checked.performanceFile && !performanceVersion) conflict('请核对指定的性能测试文件。')
    const reason=old ? '主人已调整范围或预算，未变化的有效研究结果继续使用。' : '按已确认的计划办理'
    const run=makeRun(ctx,checked,book,order.generation,performanceVersion,row=>!!this.source(engine,old!,row),reason)
    if (ctx.project && run.performanceFile) run.publicInput=this.context(session,order,true).input
    run.trigger=engine.note({speaker:'liaison',host:true,workOrderId:id,ref:'plan-'+workspaceFingerprint([id,mutation.id]),
      text:'按主人确认的分工办理。研究方向为'+run.directions.join('、')+'。'}).seq
    engine.editPlan(b=>{
      revisePlan(b,{order:id,version:run.version,reason,hard:run.hard,slots:checked.preview.slots})
      b.runs=[...(b.runs ?? []).filter(r=>r.order!==id),run]
      ;(b.requests??=[]).push(request)
    })
    for (const row of book.receipts) if (row.order===id && !terminal(row)) this.stop(engine,row.key)
    this.changed(session,engine)
  }

  private stop(engine:GroupEngine,key:string) {
    this.children.get(key)?.abort()
    engine.replayPlan({type:'stop',key})
  }

  private source(engine:GroupEngine,run:PlanRun,row:PlanReceipt|undefined) {
    const line=row?.done?.seq && engine.ledger.get(row.done.seq)
    if (!row || !line || row.stopped || !row.result || line.planKey!==row.key || line.workOrderId!==run.order ||
        line.speakerId!==row.member || line.kind!=='message' || !line.memberCompleted) return
    const visible=engine.projectLiaisonHistory([line],run.trigger,run.order)[0]
    return visible?.planKey===row.key && visible.memberCompleted ? visible : undefined
  }

  private sources(engine:GroupEngine,book:PlanBudget,run:PlanRun,steps:RunStep[]) {
    const lines:GroupLine[]=[]
    for (const step of steps) {
      if (step.state!=='done' || step.kind==='review' || step.kind==='summary') continue
      const line=this.source(engine,run,receipt(book,step.key))
      if (!line || line.memoryRefs?.length || line.experienceRefs?.length) return
      lines.push(line)
    }
    return lines
  }

  private async propose(session:V2Session,engine:GroupEngine,ctx:PlanContext,draft:PlanDraft,request:{id:string;hash:string;order:string}) {
    const {order}=ctx
    const version=nextVersion(engine.planBook(),order)
    const attempt:PlanAttempt={order,version,step:'planning',attempt:1,member:'liaison',input:ctx.input,kind:'planning',reserve:{turns:1}}
    const key=planKey(attempt)
    engine.editPlan(b=>{
      if (b.receipts.some(r=>r.order===order && !terminal(r))) conflict('仍有规划请求需要核对回执。')
      revisePlan(b,{order,version,slots:1,hard:{turns:(planTotals(b,order).used.turns ?? 0)+1},reason:'主人要求 DSH 提议分工'})
      if (reservePlan(b,attempt,{member:attempt.member,input:ctx.input,available:true,authorized:true,guarantees:['turns']})!=='reserved') conflict(hardConflict)
      ;(b.requests??=[]).push({...request,planning:key,planningDraft:draft})
    })
    const valid=()=>this.currentProposal(session,engine,order,ctx.input)
    // Cover the gap between child settlement and committing the proposal to its request.
    this.proposing.add(key)
    try {
      const proposal=await this.nativeStep(session,engine,key,valid,input=>this.host.native!.propose({...input,draft,members:ctx.members.map(m=>m.id),
        selection:this.host.groups.roster(session.workspaceId).find(m=>m.id==='liaison')?.model,objective:this.objective(session,ctx.order)}))
      if (!valid()) return conflict(stale)
      engine.editPlan(b=>{
        const req=b.requests!.find(r=>r.planning===key)!
        req.proposal=proposal
        delete req.planningDraft
      })
      return proposal
    } finally {
      this.proposing.delete(key)
      this.changed(session,engine)
    }
  }

  private currentProposal(s:V2Session,engine:GroupEngine,id:string,input:string) {
    if (this.host.signal.aborted || engine.readOnly || engine.traceId!==s.traceId || activePlan(engine.planBook(),id)) return false
    const order=this.order(s,id), ctx=this.context(s,order)
    return !ctx.blocked && ctx.input===input && !this.host.store.agreementContext(order).published
  }

  /** The planner cannot use tools. Close only its local slot, preserving any
   * admitted turn and leaving provider usage unknown without a verified receipt. */
  private recoverProposals(session:V2Session,engine:GroupEngine) {
    const book=engine.planBook()
    const {store,groups,native,signal}=this.host
    for (const req of pendingProposals(book)) {
      const key=req.planning!, {order}=req
      if (this.proposing.has(key)) continue
      const row=receipt(book,key)!
      const callId='native-'+workspaceFingerprint([key])
      const claimed=store.planClaimed(session.workspaceId,session.id,order,key,callId)
      const unsent=row.state==='reserved' && !claimed
      let actual:PlanAmounts=row.actual ?? {turns:1}
      let proposal:PlanDraft|undefined
      const current=()=>this.currentProposal(session,engine,order,row.input)
      try {
        if (claimed && !row.stopped && row.callId===callId && req.planningDraft?.input===row.input && current()) {
          const ctx=this.context(session,this.order(session,order))
          proposal=native?.recoverProposal?.({key,dir:groups.paths(session,engine.traceId).dir,signal,current,
            draft:req.planningDraft,members:ctx.members.map(m=>m.id),
            selection:groups.roster(session.workspaceId).find(m=>m.id==='liaison')?.model,objective:this.objective(session,order),usage:used=>{actual=used}})
        }
      } catch { /* Missing, unfinished or stale evidence must never start another child. */ }
      const error=proposal ? undefined : unsent
        ? '分工提案尚未接手，已释放预留，不会重发。可重新提议或直接确认分工。'
        : '分工提案缺少可用回执，已计入一次接手，不会重发。可核对剩余回合后直接确认分工。'
      engine.editPlan(b=>{
        const r=receipt(b,key)!, request=b.requests!.find(p=>p.planning===key)!
        if (unsent) r.state='void'
        else if (r.state!=='settled') {
          r.callId=callId
          r.state='dispatched'
          settlePlan(b,key,actual,0)
        }
        r.done={at:r.done?.at ?? Date.now(),error}
        if (proposal) request.proposal=proposal
        delete request.planningDraft
      })
      if (error && !activePlan(book,order)) store.planWaiting(session.workspaceId,order,error)
    }
  }

  private async nativeStep<T>(session:V2Session,engine:GroupEngine,key:string,current:()=>boolean,
      invoke:(input:{
        key:string;dir:string;signal:AbortSignal;current:()=>boolean;usage:(actual:PlanAmounts)=>void
      })=>Promise<T>):Promise<T> {
    const row=receipt(engine.planBook(),key)!
    const callId='native-'+workspaceFingerprint([key])
    const {store,groups}=this.host
    const {workspaceId,id}=session
    if (!current()) return conflict(stale)
    if (!store.planClaimed(workspaceId,id,row.order,key,callId)) {
      const refused=store.chargeGroupCall(workspaceId,id,row.order,undefined,callId,key)
      if (refused) {
        engine.editPlan(b=>{const r=receipt(b,key)!;r.state='void';r.done={error:refused,at:Date.now()}})
        return conflict(refused)
      }
    }
    const control=new AbortController()
    this.children.set(key,control)
    let actual:PlanAmounts={turns:1}
    let error:string|undefined
    try {
      engine.editPlan(b=>{
        const r=receipt(b,key)!
        r.state='dispatched'
        r.callId=callId
        r.startedAt??=Date.now()
      })
      const signal=AbortSignal.any([control.signal,this.host.signal])
      const result=await invoke({key,dir:groups.paths(session,engine.traceId).dir,signal,current,usage:usage=>{actual=usage}})
      if (!current()) throw Error(stale)
      return result
    } catch (e) {
      error=e instanceof Error && e.message.includes('超时') ? '核查超时，已停止等待。' : '未能取得有效的 DSH 隔离回执。'
      return conflict(error)
    } finally {
      this.children.delete(key)
      if (!this.host.signal.aborted) engine.editPlan(b=>{
        const r=receipt(b,key)!
        settlePlan(b,key,actual,0,r.result)
        r.done={at:Date.now(),error}
      })
    }
  }

  changed(session:V2Session,engine:GroupEngine) {
    if (this.host.signal.aborted || engine.readOnly || this.scheduled.has(engine)) return
    const book=engine.planBook()
    if (!book.runs?.some(r=>r.status==='running' || r.awaiting?.length) && !pendingProposals(book).length) return
    this.scheduled.add(engine)
    queueMicrotask(()=>{
      this.scheduled.delete(engine)
      if (!engine.started || this.host.signal.aborted || this.host.groups.loaded(session.id)!==engine || engine.readOnly) return
      try { this.recoverProposals(session,engine) } catch { /* Reconcile durable admissions on the next change. */ }
      for (const run of engine.planBook().runs ?? []) {
        if (run.status==='waiting' && run.awaiting?.length) {
          const snapshot=engine.planBook()
          if (run.awaiting.every(key=>receipt(snapshot,key)?.state==='settled')) {
            engine.editPlan(b=>{
              const waiting=activePlan(b,run.order)!
              delete waiting.awaiting
              waiting.status='running'
              waiting.reason='上一版已结算，继续当前分工。'
            })
          }
        }
        if (run.status!=='running') continue
        const op={session,engine,run}
        try { this.advance(op) }
        catch {
          try { this.wait(op,'分工记录或执行状态暂时无法核对，已停止派发。请核对后继续。') }
          catch { /* A failed strict write must not be followed by an external action. */ }
        }
      }
    })
  }

  private update({engine,run}:PlanOperation,change:(r:PlanRun)=>void) {
    engine.editPlan(b=>{
      const current=activePlan(b,run.order)
      if (current && current.version===run.version && current.status==='running') change(current)
    })
  }
  private wait(op:PlanOperation,reason:string) {
    this.update(op,r=>{r.status='waiting';r.reason=reason})
    this.host.store.planWaiting(op.session.workspaceId,op.run.order,reason)
  }

  private gap(op:PlanOperation,step:RunStep,reason:string) {
    this.update(op,r=>Object.assign(r.steps.find(s=>s.id===step.id)!,{state:'gap',reason,endedAt:Date.now()}))
  }

  private review(op:PlanOperation,step:RunStep,content:string) {
    const {run,engine,session}=op
    const key=step.key!
    const index=run.steps.filter(s=>s.kind==='review').findIndex(s=>s.id===step.id)
    const member=this.host.groups.roster(session.workspaceId).find(m=>m.id===step.member && !m.location)
    const current=()=>this.allowed(session,engine,run.order,key,step.member!)
    const ctx=this.view(session,this.order(session,run.order))
    if (!member || independentReader(ctx,run.steps,step)?.id!==member.id) {
      this.stop(engine,key)
      return this.gap(op,step,'独立核查人或隔离能力暂不可用。')
    }
    void this.nativeStep(session,engine,key,current,async input=>{
      const result=await this.host.native!.review({...input,index,content,name:member.name,selection:member.model,objective:this.objective(session,run.order)})
      // Store the verdict in the same durable receipt used by the budget.
      engine.editPlan(b=>{
        const r=receipt(b,key)!
        if (!r.stopped && result.verdict==='pass') r.result=workspaceFingerprint([result.childId,content])
      })
    }).catch(()=>{ /* The terminal receipt carries the failure. */ })
  }

  private sync(op:PlanOperation,book:PlanBudget) {
    const {run,engine,session}=op
    for (const step of run.steps) {
      if (step.state!=='running') continue
      const row=receipt(book,step.key)
      if (!row) return this.gap(op,step,uncertain)
      if (row.state==='unknown') {
        // Still attached to the same remote call. A later result can settle it without a new attempt.
        if (row.remote) continue
        step.state='unknown'
        step.reason=uncertain
      } else if (row.state==='void' || row.state==='settled') {
        const source=this.source(engine,run,row)
        const perf=step.kind==='performance'
        const verified=perf && run.performanceFile && source?.nativeTurn?.executions?.some(e=>
          e.operation==='test' && e.exit===0 && e.version===run.performanceVersion &&
          e.target===targetId(this.host.groups.workDir(session),run.performanceFile!))
        step.endedAt=row.done?.at ?? Date.now()
        if (row.stopped) step.state='stopped'
        else if (!row.done?.error && (step.kind==='review' ? !!row.result : !!source && (!perf || verified))) {
          step.state='done'
          delete step.reason
        } else if (run.retries && step.kind==='work' && row.state==='settled' && !source && !row.stopped && !row.actions && !row.actual?.tools) {
          run.retries--
          step.state='pending'
          delete step.key
          step.reason='已为未交回结果的只读分析预留一次重试。'
        } else {
          step.state='gap'
          step.reason=row.done?.error || (step.kind==='review' ? '未获得通过的独立核查回执。' :
            perf ? '缺少指定项目测试的成功执行证据。' : '缺少该步可核对的实际成果。')
        }
      }
    }
    this.update(op,r=>{r.steps=run.steps;r.retries=run.retries})
  }

  /** Run at most one transition per notification. A durable state change
   * schedules the next transition; a busy queue sleeps until an actual event. */
  private advance(op:PlanOperation) {
    const {run,session,engine}=op
    const order=this.order(session,run.order)
    const ctx=this.context(session,order)
    const book=engine.planBook()
    const narrowed=ctx.input!==run.input && this.narrowed(session,run,order)
    if (ctx.blocked || ctx.input!==run.input && !narrowed) {
      this.wait(op,ctx.blocked || stale)
      for (const r of book.receipts) if (r.order===run.order && !terminal(r)) this.stop(engine,r.key)
      return
    }
    this.sync(op,book)
    if (narrowed) {
      const perf=run.steps.find(s=>s.kind==='performance')
      if (perf && perf.state!=='gap') {
        if (perf.key) this.stop(engine,perf.key)
        return this.gap(op,perf,'项目执行授权已撤回，未采用加测结果。')
      }
    }
    // Resume confirmed local reservations on startup. A submitted native review
    // uses its durable child receipt; the adapter never repeats an uncertain send.
    for (const step of run.steps) {
      if (step.state!=='running') continue
      const row=receipt(book,step.key)!
      if (row.state==='reserved' || step.kind==='review' && !this.children.has(row.key)) {
        const state=engine.view().members.find(m=>m.memberId===step.member)
        if (row.state==='reserved' && state && state.status!=='idle') continue
        return this.dispatch(op,step,ctx,book)
      }
    }
    for (const step of run.steps) {
      if (step.state!=='pending') continue
      const draft=run.draft.steps.find(s=>s.id===step.id)!
      const deps=run.steps.filter(s=>draft.needs.includes(s.id))
      if (deps.some(s=>s.state==='pending'||s.state==='running')) continue
      if (deps.some(s=>!['done','skipped'].includes(s.state))) {
        // Do not spend two reviews and a summary on missing mandatory inputs.
        continue
      }
      if (step.kind==='performance') {
        const risk=run.options.risk || deps.some(s=>{
          const line=this.source(engine,run,receipt(book,s.key))
          return !!line?.planRisk
        })
        if (!risk) {
          this.update(op,r=>Object.assign(r.steps.find(s=>s.id===step.id)!,{state:'skipped',reason:'未发现性能风险'}))
          return
        }
        if (!run.performanceFile || !ctx.project || !run.performanceVersion) return this.gap(op,step,'缺少项目执行授权或指定测试文件。')
        if (inputVersion(this.host.groups.workDir(session),run.performanceFile)!==run.performanceVersion) {
          return this.gap(op,step,'测试文件已变化，请重新确认。')
        }
      }
      if (book.receipts.some(r=>r.order===run.order && r.step===step.id && r.version<run.version && !terminal(r))) continue
      const member=ctx.members.find(m=>m.id===step.member)
      if (!member?.available || !member.capabilities.includes(draft.capability)) return this.gap(op,step,'成员离线或权限已变化，请调整分工。')
      const activity=engine.view().members.find(m=>m.memberId===member.id)
      if (activity && (activity.status!=='idle' || activity.queued)) continue
      const row:PlanAttempt={order:run.order,version:run.version,member:member.id,step:step.id,
        attempt:step.attempt+1,input:ctx.input,reserve:{turns:1},
        kind:step.kind==='review' || step.kind==='summary' ? step.kind : step.attempt ? 'retry' : 'work',
        ...step.kind==='performance' && {performance:true,performanceFile:run.performanceFile,target:targetId(this.host.groups.workDir(session),run.performanceFile!)}}
      const totals=planTotals(book,run.order)
      const needed=protectedTurns(run)+(step.kind==='performance'?1:0)
      if (needed>ctx.turns || needed+(totals.used.turns ?? 0)+(totals.reserved.turns ?? 0)>run.hard.turns!) {
        return this.gap(op,step,hardConflict)
      }
      const status=engine.editPlan(b=>{
        const status=reservePlan(b,row,{member:member.id,input:ctx.input,authorized:true,available:true,guarantees:['turns']})
        if (status==='reserved') {
          const current=activePlan(b,run.order)!.steps.find(s=>s.id===step.id)!
          Object.assign(current,{attempt:row.attempt,key:planKey(row),state:'running',startedAt:Date.now()})
          delete current.endedAt
          delete current.reason
        }
        return status
      })
      if (status==='queue') continue
      if (status!=='reserved') this.gap(op,step,status==='exhausted' ? hardConflict : '当前尝试不能重复派发，请核对上次回执。')
      return
    }
    if (run.steps.some(s=>s.state==='running')) return
    const gaps=run.steps.filter(s=>['unknown','stopped','gap'].includes(s.state))
    const sources=this.sources(engine,book,run,run.steps)
    const summaryStep=run.steps.find(s=>s.kind==='summary')!
    if (gaps.length) {
      const reason=gaps.map(s=>s.label+'（'+s.reason+'）').join('、')
      if (sources?.length && !narrowed && order.reporting==='each' && !run.publication) {
        const last=sources.at(-1)!
        const partial=this.host.publish(op,sources,last,receipt(book,last.planKey)!,true)
        if (partial.id) this.update(op,r=>{r.publication=partial.id})
      }
      return this.wait(op,'已保留可用材料，仍缺'+reason+'。请核对或调整分工。')
    }
    if (run.steps.some(s=>s.state==='pending')) {
      // A genuinely busy member or sibling order will trigger onChange on exit.
      if (engine.view().members.some(m=>m.status!=='idle') ||
          book.receipts.some(r=>!terminal(r) && r.state!=='unknown' && !r.stopped)) return
      const keys=book.receipts.filter(row=>!terminal(row) && (row.order===run.order ||
        run.steps.some(s=>s.member===row.member && s.state==='pending'))).map(r=>r.key)
      if (keys.length) this.update(op,r=>{r.awaiting=keys})
      return this.wait(op,'仍有未结算的预留，收到结束回执后继续。若执行状态未知，请核对原会话。')
    }
    const claim=receipt(book,summaryStep.key)
    const summary=this.source(engine,run,claim)
    if (!claim || !sources?.length || !summary) return this.wait(op,'材料不再可读，请重新授权或调整分工。')
    const result=this.host.publish(op,sources,summary,claim,false)
    if (!result.id) {
      this.gap(op,summaryStep,result.issue || '汇总缺少依据')
      return this.wait(op,result.issue || '汇总缺少依据')
    }
    this.update(op,r=>{r.publication=result.id;r.status='completed';r.reason='已按计划核对并交付，待主人收单。'})
  }

  private dispatch(op:PlanOperation,step:RunStep,ctx:PlanContext,book:PlanBudget) {
    const {run,engine,session}=op
    const draft=run.draft.steps.find(s=>s.id===step.id)!
    const sources=this.sources(engine,book,run,run.steps.filter(s=>draft.needs.includes(s.id)))
    if (!sources || !this.allowed(session,engine,run.order,step.key!,step.member!)) {
      this.stop(engine,step.key!)
      return this.gap(op,step,'材料、成员或授权已变化，请重新确认。')
    }
    const texts=sources.map(s=>s.text)
    if (step.kind==='review') return this.review(op,step,texts.join('\n\n'))
    const status=engine.replayPlan({type:'dispatch',key:step.key!,triggerSeq:run.trigger,
      current:{member:step.member!,input:ctx.input,available:true,authorized:true,guarantees:['turns']},
      note:stepPrompt(draft,texts,run.performanceFile,this.objective(session,run.order))})
    if (status!=='dispatched' && status!=='unknown') {
      this.stop(engine,step.key!)
      this.gap(op,step,'未能安全派发，请核对成员与预算。')
    }
  }
}
