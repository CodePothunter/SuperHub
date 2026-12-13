import { useLayoutEffect, useRef, useState } from 'react'
import { draftPlan, guarantees, natural, performanceFileName, planModes, previewPlan, readPlan, replayDraft, resourceLabels as units, resources, validatePlanSuggestion,
  type PlanAmounts, type PlanContext, type PlanDraft, type PlanMode, type PlanOptions, type PlanRunView } from '../core/workspace-plan.ts'
import type { V2Delegation } from '../core/workspace-v2.ts'
import type { Scoped } from './superhub-api.ts'
import { Markdown } from './markdown.tsx'
import { segment, useV2Read, useV2Write } from './workspace-v2-api.ts'
import { Issue, useArchived, V2Dialog } from './workspace-v2-elements.tsx'
import { planStyle } from './workspace-plan-style.ts'

type Response = Scoped & {plan:PlanContext; proposal?:PlanDraft}
type Step = PlanRunView['steps'][number]
type Save = (body:Record<string,unknown>) => Promise<Response | undefined>

const status = {running:'正在办理',waiting:'需要跟进',completed:'计划执行结束',stopped:'已停止'}
const states = {pending:'待执行',running:'执行中',done:'已交回',gap:'有缺口',stopped:'已停止',skipped:'已跳过',unknown:'待核实'}

function amounts(value: PlanAmounts) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    resources.every(key => value[key] === undefined || natural(value[key]))
}

function validRun(run:PlanRunView) {
  if (!run || !natural(run.version,1) || typeof run.status !== 'string' || !Object.hasOwn(status,run.status) || typeof run.input !== 'string' ||
      typeof run.reason !== 'string' || typeof run.performance !== 'boolean' ||
      run.performanceFile !== undefined && !performanceFileName(run.performanceFile) || !run.options ||
      typeof run.options.mode !== 'string' || !Object.hasOwn(planModes,run.options.mode) || !natural(run.options.slots,1,12) || !natural(run.options.reviews,0,8) ||
      ![run.options.stable,run.options.risk,run.options.stopPerformance].every(b => typeof b === 'boolean') ||
      run.options.calls !== undefined && !natural(run.options.calls) ||
      !amounts(run.hard) || !amounts(run.used) || !amounts(run.reserved) || !Array.isArray(run.unknown) ||
      !run.unknown.every(key => resources.includes(key)) || run.result !== undefined && typeof run.result !== 'string') return false
  try { replayDraft(run.input,run.draft,run.directions,run.performance) } catch { return false }
  return Array.isArray(run.steps) && run.steps.length === run.draft.steps.length &&
    run.steps.every(s => s && run.draft.steps.some(d => d.id === s.id && d.label === s.label && d.kind === s.kind) &&
      typeof s.state === 'string' && Object.hasOwn(states,s.state) && natural(s.attempt) &&
      (s.member === undefined || typeof s.member === 'string') && (s.reason === undefined || typeof s.reason === 'string')) &&
    new Set(run.steps.map(s => s.id)).size === run.steps.length
}

export function planResponse(value: Scoped, resource: string): value is Response {
  const {plan:row,proposal} = value as Response
  if (!row || typeof row.order !== 'string' || !resource.endsWith('/orders/'+segment(row.order)+'/plan') ||
      typeof row.input !== 'string' || !natural(row.turns) || typeof row.project !== 'boolean' ||
      row.enabled !== undefined && typeof row.enabled !== 'boolean' || row.native !== undefined && typeof row.native !== 'boolean' ||
      row.blocked !== undefined && typeof row.blocked !== 'string' || row.run !== undefined && !validRun(row.run)) return false
  if (proposal !== undefined) {
    try { readPlan(proposal,row.input) } catch { return false }
  }
  return Array.isArray(row.members) && row.members.every(m => m && typeof m.id === 'string' && typeof m.name === 'string' &&
    (m.deviceName === undefined || typeof m.deviceName === 'string') && (m.localReview === undefined || m.localReview === false) &&
    typeof m.available === 'boolean' && typeof m.executor === 'string' && Object.hasOwn(guarantees,m.executor) && Array.isArray(m.capabilities) &&
    m.capabilities.every(c => typeof c === 'string') && (!m.history || natural(m.history.total) && natural(m.history.passed)))
}

export function OrderPlan({base,job}: {base:string;job:V2Delegation}) {
  const [open,setOpen] = useState(false)
  const resource = base+'/orders/'+segment(job.id)+'/plan'
  const query = useV2Read(open ? resource : undefined,planResponse,2500,
    JSON.stringify([job.generation,job.remainingTurns,job.agreement?.version,job.projectAccess?.active,job.paused,job.status]))
  return <div className="v2-actions">
    <button type="button" className="v2-link" onClick={() => setOpen(true)}>预览分工与预算</button>
    {open && <V2Dialog size="wide" title="分工与预算" meta={job.title} close={() => setOpen(false)}>
      <Issue text={query.error} retry={query.refresh}/>
      {query.data ? <PlanPanel key={resource} ctx={query.data.plan} title={job.title} resource={resource} offline={!!query.error}
        refresh={reply => reply ? query.refresh(prev => (prev.plan.run?.version ?? 0) > (reply.plan.run?.version ?? 0) ? prev : reply) : query.refresh()}/>
        : !query.error && <p>正在读取工单…</p>}
    </V2Dialog>}
  </div>
}

type EditorProps = {ctx:PlanContext; title:string; resource:string}
export function PlanPanel({ctx,title,resource,offline,refresh}:EditorProps & {offline:boolean; refresh:(reply?:Response)=>Promise<void>}) {
  const archived = useArchived()
  const [editing,setEditing] = useState(!ctx.run)
  const panel = useRef<HTMLDivElement>(null)
  const readReceipt = useRef(false)
  // Only scroll after an owner's action. Polling must not steal focus from an edit.
  useLayoutEffect(() => {
    if (!readReceipt.current || !ctx.run) return
    readReceipt.current = false
    panel.current?.querySelector<HTMLElement>('[data-plan-status]')?.focus()
  },[ctx.run])
  const write = useV2Write((value,path) => planResponse(value,path) && !!(value.plan.run || value.proposal))
  const mutable = ctx.enabled && !ctx.blocked && !archived && !offline
  async function save(body: Record<string,unknown>) {
    if (!mutable || write.busy) return
    const reply = await write.post<Response>(resource,{...body,expectedVersion:ctx.run?.version ?? 0,input:ctx.input})
    readReceipt.current = !!reply?.plan.run && body.action !== 'propose'
    if (reply && (body.action === 'start' || body.action === 'revise')) setEditing(false)
    await refresh(reply)
    return reply
  }
  return <div className="v2-plan" ref={panel}>
    <style>{planStyle}</style>
    {ctx.blocked && <p className="v2-plan-warn">{ctx.blocked}</p>}
    {ctx.run && <Run ctx={ctx} run={ctx.run} save={mutable ? save : undefined} busy={write.busy}/>}
    <div className="v2-actions">
      {ctx.run && mutable && (ctx.run.status !== 'completed' || ctx.run.input !== ctx.input || editing) && <button type="button" className="v2-button" disabled={write.busy}
        onClick={() => setEditing(!editing)}>{editing ? '放弃本次编辑' : '调整范围与预算'}</button>}
      <button type="button" className="v2-link" onClick={() => void refresh()}>刷新输入和成员状态</button>
    </div>
    {editing && <PlanEditor ctx={ctx} title={title} resource={resource} save={mutable ? save : undefined} busy={write.busy}/>}
    <Issue text={write.error}/>
  </div>
}

function Run({ctx,run,save,busy}:{ctx:PlanContext;run:PlanRunView;save?:Save;busy:boolean}) {
  // A stop confirmation belongs to this exact attempt, even if polling replaces a step in place.
  const [pending,setPending] = useState('')
  const active = run.status === 'running' || run.status === 'waiting'
  function stop(step?: Step) {
    if (!save || !active || step && step.state !== 'running' && step.state !== 'pending') return null
    const key = JSON.stringify([ctx.input,run.version,step?.id,step?.attempt,step?.state])
    if (pending !== key) return <button type="button" className="v2-link" disabled={busy}
      onClick={() => setPending(key)}>{step ? '停止这一步' : '停止整个计划'}</button>
    return <div className="v2-card v2-plan-confirm">
      <p>{step ? '只停止「'+step.label+'」，无关步骤继续。' : '停止本计划所有未完成的步骤。'}已发生的用量仍会结算。</p>
      <div className="v2-actions">
        <button type="button" className="v2-button" disabled={busy} onClick={() => setPending('')}>取消</button>
        <button type="button" className="v2-button primary" disabled={busy} onClick={async () => {
          setPending('')
          await save({action:'stop',...(step && {step:step.id,attempt:step.attempt})})
        }}>确认停止</button>
      </div>
    </div>
  }
  return <section aria-label="执行进度">
    <div className="v2-card" aria-live="polite">
      <div className="v2-plan-meta">第 {run.version} 版 · {planModes[run.options.mode]} · 工单剩余 {ctx.turns} 回合</div>
      <h3 tabIndex={-1} data-plan-status>{status[run.status]}</h3>
      {run.reason && <p>{run.reason}</p>}
      {run.result && <Markdown className="v2-markdown v2-plan-result" text={run.result}/>}
      {run.status === 'completed' && run.input === ctx.input && <p className="v2-plan-meta">如需调整，请先从成果页发起修订。</p>}
      {run.input !== ctx.input && <p className="v2-plan-warn">工单输入已变化，请按最新要求核对分工。</p>}
    </div>
    <ol className="v2-plan-steps">{run.steps.map(step =>
      <li key={step.id} data-plan-step={step.id}>
        <div><strong>{step.label}</strong><span className={step.state === 'unknown' || step.state === 'gap' ? 'v2-plan-warn' : undefined}>
          {step.member && (ctx.members.find(m => m.id === step.member)?.name ?? '成员已变更')+' · '}{states[step.state]}</span></div>
        {step.reason && <p className="v2-plan-meta">{step.reason}</p>}
        {stop(step)}
      </li>)}</ol>
    <div className="v2-actions">
      {run.status === 'waiting' && save && <button type="button" className="v2-button primary" disabled={busy || run.input !== ctx.input}
        onClick={() => void save({action:'resume'})}>继续办理</button>}
      {stop()}
    </div>
    <details>
      <summary>预算与已用额度</summary>
      <table aria-label="预算明细">
        <thead><tr><th>项目</th><th>已用</th><th>预留</th><th>上限</th></tr></thead>
        <tbody>{resources.map(key => <tr key={key}>
          <th scope="row">{units[key]}</th><td>{run.used[key] ?? '未知'}</td>
          <td>{run.reserved[key] ?? '未知'}</td><td>{run.hard[key] ?? '未设'}</td>
        </tr>)}</tbody>
      </table>
      {run.unknown.length > 0 && <p className="v2-plan-warn">仍待核实 · {run.unknown.map(k => units[k]).join('、')}</p>}
      <p className="v2-plan-meta">未知用量可能包含执行器内部重试，不能按零计算。</p>
    </details>
  </section>
}

export function PlanEditor({ctx,title,resource,save,busy}:EditorProps & {save?:Save;busy?:boolean}) {
  const archived = useArchived()
  const {run} = ctx
  const check = useV2Write((value,path) => planResponse(value,path) && 'preview' in value,false)
  const [checked,setChecked] = useState<{key:string;message:string}>()
  const [confirm,setConfirm] = useState('')
  const [base,setBase] = useState({input:ctx.input,version:run?.version ?? 0})
  const stale = base.input !== ctx.input || base.version !== (run?.version ?? 0)
  const [mode,setMode] = useState<PlanMode>(run?.options.mode ?? 'balanced')
  const [scope,setScope] = useState(run?.directions.join('\n') ?? (title.length <= 240 ? title.replaceAll('\n',' ') : '按完整工单约定执行'))
  const [reviews,setReviews] = useState(String(run?.options.reviews ?? 0))
  const [slots,setSlots] = useState(String(run?.options.slots ?? 3))
  const [calls,setCalls] = useState(String(run?.options.calls ?? ''))
  const [turns,setTurns] = useState(() => run?.hard.turns === undefined ? '' :
    String(Math.min(ctx.turns,Math.max(0,run.hard.turns - (run.used.turns ?? 0) - (run.reserved.turns ?? 0)))))
  const [performance,setPerformance] = useState(!run?.performance ? 'none' : run.options.stopPerformance ? 'stop' : run.options.risk ? 'risk' : 'pending')
  const [performanceFile,setPerformanceFile] = useState(run?.performanceFile ?? '')
  const [allowPerformance,setAllowPerformance] = useState(false)
  const [stable,setStable] = useState(run?.options.stable ?? false)
  const [proposal,setProposal] = useState('')
  const [suggested,setSuggested] = useState(false)
  const options: PlanOptions = {mode,slots:Number(slots),reviews:reviews === '' ? NaN : Number(reviews),
    calls:calls === '' ? undefined : Number(calls),risk:performance === 'risk' || performance === 'stop',
    stopPerformance:performance === 'stop',stable}
  const directions = scope.split('\n').map(s => s.trim()).filter(Boolean)
  const cap = turns === '' ? ctx.turns : Number(turns)
  const mayTest = performance === 'risk' || performance === 'pending'
  const validFile = performanceFileName(performanceFile)
  const permit = allowPerformance && ctx.project && mayTest && validFile
  const current = run && run.input === ctx.input && run.directions.join('\n') === directions.join('\n') &&
    run.performance === (performance !== 'none') && run.options.mode === mode && run.options.reviews === options.reviews
  let plan: ReturnType<typeof previewPlan> | undefined, error: string | undefined, draft: PlanDraft | undefined
  try {
    if (!natural(cap,0,ctx.turns)) throw new Error('可用回合需为整数，最多 '+ctx.turns+' 回合。')
    const source = proposal.trim() ? JSON.parse(proposal) : current ? run.draft : draftPlan(ctx.input,directions,options,performance !== 'none')
    draft = replayDraft(ctx.input,source,directions,performance !== 'none')
    plan = previewPlan({...ctx,turns:cap},draft,options)
    if (proposal.trim() && save) validatePlanSuggestion(draftPlan(ctx.input,directions,options,performance !== 'none'),draft,ctx.members.map(m => m.id))
  } catch (e) {
    error = e instanceof SyntaxError ? '请粘贴完整的计划 JSON' : e instanceof Error ? e.message : '无法读取计划'
  }
  const request = {proposal:draft,directions,performance:performance !== 'none',options}
  const checkKey = JSON.stringify([ctx.input,ctx.members,ctx.turns,ctx.project,run?.version,request,cap,permit,performanceFile])
  const mutable = save && ctx.enabled && !archived && !ctx.blocked
  const disabled = busy || check.busy || stale || !!error || !plan || !draft || !cap || options.calls !== undefined
  async function apply(action:'start'|'revise'|'propose') {
    if (!save || disabled || !mutable) return
    setConfirm('')
    const reply = await save({...request,action,hard:{turns:cap,...(options.calls !== undefined && {calls:options.calls})},
      ...(permit && action !== 'propose' && {allowPerformance:true,performanceFile})})
    if (reply?.proposal && action === 'propose') {
      setSuggested(true)
      setProposal(JSON.stringify(reply.proposal,null,2))
      if (turns !== '') setTurns(String(Math.max(0,cap-1)))
    }
  }
  return <>
    <p className="v2-plan-meta">{run ? '先试算调整后的分工，确认前仍按原计划办理。' : '预览只做试算。请求提案或确认启用时才会调用模型。'}
      每步按一次调用、一个回合估算。工单剩余 {ctx.turns} 回合。</p>
    <form onSubmit={e => e.preventDefault()} onChange={() => setConfirm('')}>
      <label>必做方向（每行一项）<textarea rows={3} maxLength={5000} value={scope} disabled={busy} onChange={e => setScope(e.target.value)}/></label>
      <div className="v2-plan-edit">
        <label>策略<select value={mode} disabled={busy} onChange={e => setMode(e.target.value as PlanMode)}>
          {Object.entries(planModes).map(([id,name]) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label>独立核查次数<input type="number" min={0} max={8} disabled={busy} value={reviews} onChange={e => setReviews(e.target.value)}/></label>
        <label>并发位<input type="number" min={1} max={12} disabled={busy} value={slots} onChange={e => setSlots(e.target.value)}/></label>
        <label>可用回合上限<input type="number" min={0} max={ctx.turns} disabled={busy} placeholder={'全部 '+ctx.turns+' 回合'} value={turns} onChange={e => setTurns(e.target.value)}/></label>
        <label>模型调用上限<input type="number" min={0} disabled={busy} placeholder="未指定" value={calls} onChange={e => setCalls(e.target.value)}/></label>
      </div>
      <div className="v2-plan-edit">
        <label>性能加测<select value={performance} disabled={busy} onChange={e => {setPerformance(e.target.value);setAllowPerformance(false)}}>
          <option value="none">不涉及</option><option value="pending">仅有风险时启动</option>
          <option value="risk">已发现风险</option><option value="stop">只停止加测</option>
        </select></label>
        {mode === 'deep' && <label>研究进度<select value={String(stable)} disabled={busy} onChange={e => setStable(e.target.value === 'true')}>
          <option value="false">需要追加查证</option><option value="true">结论已稳定</option>
        </select></label>}
      </div>
      {performance === 'pending' && <p className="v2-plan-meta">成员报告性能风险后才考虑加测。请另留 1 个可用回合。</p>}
      {performance === 'stop' && run && <p className="v2-plan-meta">如需单独终止正在进行的加测，请在上方执行进度中选择“停止这一步”。</p>}
      {mutable && ctx.project && mayTest && <fieldset>
        <legend>仅授权一个性能测试</legend>
        <label>项目根目录下的测试文件<input value={performanceFile} placeholder="例如 perf.test.mjs" disabled={busy}
          onChange={e => {setPerformanceFile(e.target.value);setAllowPerformance(false)}}/></label>
        {performanceFile && !validFile && <Issue text="请输入单个文件名，扩展名为 .js、.mjs 或 .cjs。不要填写目录、参数或命令。"/>}
        {validFile && <label className="v2-check"><input type="checkbox" checked={allowPerformance} disabled={busy}
          onChange={e => setAllowPerformance(e.target.checked)}/>允许执行 node --test {performanceFile}</label>}
        <p className="v2-plan-meta">仅在发现风险且工具、授权和额度都满足时加测。测试代码可能读写项目，请只授权可信文件。</p>
      </fieldset>}
      <Issue text={error}/>
      {error && proposal.trim() && <button type="button" className="v2-link" disabled={busy}
        onClick={() => {setProposal('');setSuggested(false);setConfirm('')}}>清除提案，按当前范围重新试算</button>}
      {plan && <>
        <section aria-live="polite" className="v2-card">
          <h3>{plan.decision ? '需要调整总额或范围' : plan.gaps.length ? '有待解决的缺口' : plan.queued ? '可分批排队' : '预计分 '+plan.waves+' 批'}</h3>
          <p>预计 {plan.need} 次调用，可用 {cap} 回合。{plan.retry > 0 && '已为重试预留 1 次。'}
            {plan.shortCalls > 0 && '调用差 '+plan.shortCalls+' 次。'}{plan.shortTurns > 0 && '回合差 '+plan.shortTurns+' 次。'}</p>
          {run && <p>按全部步骤重新估算，实际执行前会核对可复用的结果。</p>}
          {plan.decision && <p>串行也无法补足。{directions.length > 1 && '可合并'+directions.slice(0,2).join('和')+'的资料整理，或'}考虑缩小范围或追加预算，需由你决定。</p>}
          {options.calls !== undefined && <p className="v2-plan-warn">执行器无法保证模型调用硬上限，不能按此上限启动。清空该项后可按回合限制派发。</p>}
          {!ctx.project && <p>尚无项目授权可用于加测。先用公开资料给出建议，标明未做的验证。{mayTest && '加测需要绑定项目并启用「请求批准」档位。'}</p>}
          {mutable && options.reviews > 0 && !ctx.native && <p className="v2-plan-warn">当前没有隔离核查能力。缺少要求的核查时会保留草稿。</p>}
          {ctx.project && mayTest && !permit && <p className="v2-plan-warn">未授权测试文件。如发现风险，性能验证会列为缺口，其他方向继续。</p>}
          {plan.gaps.length > 0 && <p>只能展示仍获准的部分。缺口包括{plan.gaps.join('、')}。</p>}
        </section>
        {suggested && <p role="status">已取得 DSH 提案。请核对步骤，尚未派发。</p>}
        <ol className="v2-plan-steps">{plan.rows.map(({step,wave,member,reason,gap,skipped}) => <li key={step.id}>
          <div><strong>{step.label}</strong><span>{step.kind === 'performance' && performance === 'pending' ? '发现风险后再安排' : skipped || gap || '第 '+wave+' 批 · '+member?.name+(member?.deviceName ? ' · '+member.deviceName : '')}</span></div>
          {!skipped && !gap && <div className="v2-plan-meta">{reason}</div>}
          <small>{step.material} · {step.stop}{step.needs.length > 0 && ' · 依赖 '+step.needs.map(id => draft?.steps.find(s => s.id === id)?.label).join('、')}</small>
        </li>)}</ol>
      </>}
      <details><summary>成员、执行限制与输入版本</summary>
        <p>DSH、Codex、Claude Code 均可控制派发并发和回合准入。内部重试、模型与工具调用次数、总时长及费用无硬保证，缺少回执时实际用量未知。独立核查须使用隔离会话。</p>
        {ctx.members.some(m=>m.localReview === false) && <p>工作节点可以分析和汇总，分工步骤不跨机传递附件。独立核查和项目性能加测由中心执行。</p>}
        <ul className="v2-plan-steps">{ctx.members.map(m => <li key={m.id}>{m.name}{m.deviceName && ' · '+m.deviceName} · {m.available ? '可用' : '暂不可用'} · {m.capabilities.join('、') || '能力待核实'}</li>)}</ul>
        <small>输入版本 {ctx.input} · 历史仅统计同一工作区相同汇报方式与交付类别的有效验收。</small>
      </details>
      <details><summary>复制步骤或回放 DSH 提案</summary>
        <div className="v2-plan-fields">
          <p>保留输入版本和必做方向。只粘贴 JSON，不带敏感材料。</p>
          {draft && <label>当前步骤（保留输入版本）<textarea rows={4} readOnly value={JSON.stringify(draft,null,2)}/></label>}
          <label>计划 JSON（清空恢复试算）<textarea rows={4} maxLength={64000} value={proposal} disabled={busy}
            onChange={e => {setSuggested(false);setProposal(e.target.value)}}/></label>
          {!archived && <button type="button" className="v2-button" disabled={!plan || !draft || check.busy || busy} onClick={async () => {
            if (!draft || !plan) return
            setChecked(undefined)
            const reply = await check.post<Scoped & {plan:PlanContext;preview:ReturnType<typeof previewPlan>}>(resource,{action:'preview',...request})
            if (reply) setChecked({key:checkKey,message:JSON.stringify(previewPlan(ctx,draft,options)) === JSON.stringify(reply.preview)
              ? '宿主重新核对过输入和成员，试算一致。' : '成员、授权或可用额度已变化，请刷新后再试。'})
          }}>让宿主核对这份计划</button>}
          <Issue text={check.error}/>
          {checked?.key === checkKey && <p role="status">{checked.message}</p>}
        </div>
      </details>
      {ctx.enabled === false && <p>仅支持在群聊工单中启用分工。</p>}
      {mutable && (stale ? <section className="v2-card">
        <p role="alert">工单或计划已更新。编辑内容仍保留，请核对新版本后再提交。</p>
        <button type="button" className="v2-link" onClick={() => {
          setConfirm('');setAllowPerformance(false);setBase({input:ctx.input,version:run?.version ?? 0})
        }}>保留草稿并按新版试算</button>
      </section> : confirm === checkKey && !disabled ? <section className="v2-card v2-plan-confirm">
        <h3>{run ? '将更新这张工单的分工' : '仅为这张工单启用分工'}</h3>
        <p>确认后自动派发。{directions.join('、')}共 {directions.length} 项，最多使用 {cap} 回合。</p>
        {permit && <p>允许的加测命令为 <code>node --test {performanceFile}</code></p>}
        <p>每个回合可能多次请求模型。无法保证费用上限，未返回的用量会显示为未知。</p>
        <div className="v2-actions">
          <button type="button" className="v2-button" onClick={() => setConfirm('')}>返回编辑</button>
          <button type="button" className="v2-button primary" onClick={() => void apply(run ? 'revise' : 'start')}>{run ? '确认调整并执行' : '确认启用分工'}</button>
        </div>
      </section> : <div className="v2-actions">
        <button type="button" className="v2-button primary" disabled={disabled || (!run && plan?.decision)}
          onClick={() => setConfirm(checkKey)}>{run ? '检查调整' : '检查并启用'}</button>
        {ctx.native && !run && <button type="button" className="v2-button" disabled={disabled}
          onClick={() => void apply('propose')}>让 DSH 提议分工（用 1 回合）</button>}
      </div>)}
      {busy && <p role="status">正在提交，请稍候…</p>}
    </form>
  </>
}
