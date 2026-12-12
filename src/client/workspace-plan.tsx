import { useState } from 'react'
import { draftPlan, guarantees, natural, planModes, previewPlan, replayDraft, type PlanContext, type PlanMode, type PlanOptions } from '../core/workspace-plan.ts'
import type { V2Delegation } from '../core/workspace-v2.ts'
import type { Scoped } from './superhub-api.ts'
import { segment, useV2Read, useV2Write } from './workspace-v2-api.ts'
import { Issue, V2Dialog } from './workspace-v2-elements.tsx'

function planResponse(value: Scoped, resource: string): value is Scoped & {plan: PlanContext} {
  const row = (value as {plan?: PlanContext}).plan
  return !!row && typeof row.order === 'string' && resource.endsWith('/orders/'+segment(row.order)+'/plan') &&
    typeof row.input === 'string' && natural(row.turns) && typeof row.project === 'boolean' &&
    (row.blocked === undefined || typeof row.blocked === 'string') && Array.isArray(row.members) &&
    row.members.every(m => m && typeof m.id === 'string' && typeof m.name === 'string' &&
      typeof m.available === 'boolean' && Object.hasOwn(guarantees,m.executor) && Array.isArray(m.capabilities) &&
      m.capabilities.every(c => typeof c === 'string') && (!m.history || natural(m.history.total) && natural(m.history.passed)))
}

export function OrderPlan({base,job}: {base:string;job:V2Delegation}) {
  const [open,setOpen] = useState(false)
  const resource = base+'/orders/'+segment(job.id)+'/plan'
  const query = useV2Read(open ? resource : undefined,planResponse,undefined,
    JSON.stringify([job.generation,job.remainingTurns,job.agreement?.version,job.projectAccess?.active,job.paused,job.status]))
  return <div className="v2-actions">
    <button type="button" className="v2-link" onClick={() => setOpen(true)}>预览分工与预算</button>
    {open && <V2Dialog size="wide" title="分工与预算 · 只读预览" meta={job.title} close={() => setOpen(false)}>
      <Issue text={query.error} retry={query.refresh}/>
      {!query.error && (query.data ? <>
        <PlanEditor ctx={query.data.plan} title={job.title} resource={resource}/>
        <button type="button" className="v2-link" onClick={() => void query.refresh()}>刷新输入和成员状态</button>
      </> : <p>正在读取工单…</p>)}
    </V2Dialog>}
  </div>
}

export function PlanEditor({ctx,title,resource}: {ctx:PlanContext;title:string;resource:string}) {
  const check = useV2Write((value,path) => planResponse(value,path) && 'preview' in value,false)
  const [checked,setChecked] = useState<{key:string;message:string}>()
  const [mode,setMode] = useState<PlanMode>('balanced')
  const [scope,setScope] = useState(title.length <= 240 ? title.replaceAll('\n',' ') : '按完整工单约定执行')
  const [reviews,setReviews] = useState('0')
  const [slots,setSlots] = useState('3')
  const [calls,setCalls] = useState('')
  const [performance,setPerformance] = useState('none')
  const [stable,setStable] = useState(false)
  const [proposal,setProposal] = useState('')
  const options: PlanOptions = {mode,slots:Number(slots),reviews:reviews === '' ? NaN : Number(reviews),
    calls:calls === '' ? undefined : Number(calls),risk:performance === 'risk' || performance === 'stop',
    stopPerformance:performance === 'stop',stable}
  const checkKey = JSON.stringify([ctx,scope,options,performance,proposal])
  const directions = scope.split('\n').map(s => s.trim()).filter(Boolean)
  let plan: ReturnType<typeof previewPlan> | undefined, error: string | undefined, replay: string | undefined
  try {
    const source = proposal.trim() ? JSON.parse(proposal) : draftPlan(ctx.input,directions,options,performance !== 'none')
    const draft = replayDraft(ctx.input,source,directions,performance !== 'none')
    plan = previewPlan(ctx,draft,options)
    replay = JSON.stringify(draft,null,2)
  } catch (e) {
    error = e instanceof SyntaxError ? '请粘贴完整的计划 JSON' : e instanceof Error ? e.message : '无法读取计划'
  }
  return <>
    <p className="v2-quiet">只试算，不派活、不调用模型、不改工单。按每步一次调用、一个回合估算。请按原约定填写必做项。</p>
    <form onSubmit={e => e.preventDefault()}>
      <label>必做方向（每行一项）<textarea rows={3} maxLength={5000} value={scope} onChange={e => setScope(e.target.value)}/></label>
      <div className="v2-actions">
        <label>策略<select value={mode} onChange={e => setMode(e.target.value as PlanMode)}>
          {Object.entries(planModes).map(([id,name]) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label>独立核查次数<input type="number" min={0} max={8} value={reviews} onChange={e => setReviews(e.target.value)}/></label>
        <label>并发位<input type="number" min={1} max={12} value={slots} onChange={e => setSlots(e.target.value)}/></label>
        <label>剩余调用上限<input type="number" min={0} placeholder="未指定" value={calls} onChange={e => setCalls(e.target.value)}/></label>
      </div>
      <label>性能加测<select value={performance} onChange={e => setPerformance(e.target.value)}>
        <option value="none">不涉及</option><option value="pending">仅有风险时启动</option>
        <option value="risk">已发现风险</option><option value="stop">只停止加测</option>
      </select></label>
      {mode === 'deep' && <label>研究进度<select value={String(stable)} onChange={e => setStable(e.target.value === 'true')}>
        <option value="false">需要追加查证</option><option value="true">结论已稳定</option>
      </select></label>}
      <Issue text={error}/>
      {plan && <>
        <section aria-live="polite" className="v2-card">
          <h3>{plan.decision ? '需要调整总额或范围' : plan.gaps.length ? '有待解决的缺口' : plan.queued ? '可分批排队' : '预计分 '+plan.waves+' 批'}</h3>
          <p>预计 {plan.need} 次调用，剩余 {ctx.turns} 回合。{plan.retry > 0 && '已为重试预留 1 次。'}
            {plan.shortCalls > 0 && '调用差 '+plan.shortCalls+' 次。'}{plan.shortTurns > 0 && '回合差 '+plan.shortTurns+' 次。'}</p>
          {plan.decision && <p>串行也无法补足。{directions.length > 1 && '可合并'+directions.slice(0,2).join('和')+'的资料整理，或'}考虑缩小范围或追加预算，需由你决定。</p>}
          {plan.hardUnsupported && <p>执行器无法保证模型调用硬上限，不能按此上限启动。</p>}
          {!ctx.project && <p>尚无项目授权。先用公开资料给出建议，标明未做的验证。</p>}
          {plan.gaps.length > 0 && <p>只能展示仍获准的部分。缺口包括{plan.gaps.join('、')}。</p>}
        </section>
        <ol>{plan.rows.map(({step,wave,member,reason,gap,skipped}) => <li key={step.id}>
          <strong>{step.label}</strong> · {skipped || gap || '第 '+wave+' 批 · '+member?.name}
          {!skipped && !gap && <div className="v2-quiet">{reason}</div>}
          <small>{step.material} · {step.stop}{step.needs.length > 0 && ' · 依赖 '+step.needs.join('、')}</small>
        </li>)}</ol>
      </>}
      <details><summary>执行限制与输入版本</summary>
        <p>DSH、Codex、Claude Code 均可控制派发并发和回合准入。内部重试、模型与工具调用次数、总时长及费用无硬保证，实际用量未知。独立核查须使用隔离会话，不能派到共享群聊。</p>
        <small>输入版本 {ctx.input} · 历史仅统计同一工作区相同汇报方式与交付类别的有效验收。</small>
      </details>
      <details><summary>复制步骤或回放 DSH 提案</summary>
        <p>可让 DSH 按下方格式提议步骤与依赖，保留输入版本和必做方向。只粘贴 JSON，不带敏感材料。</p>
        {replay && <label>当前步骤（保留输入版本）<textarea rows={4} readOnly value={replay}/></label>}
        <label>计划 JSON（清空恢复试算）<textarea rows={4} maxLength={64000} value={proposal} onChange={e => setProposal(e.target.value)}/></label>
        <button type="button" className="v2-button" disabled={!replay || check.busy} onClick={async () => {
          if (!replay) return
          setChecked(undefined)
          const reply = await check.post<Scoped & {plan:PlanContext;preview:ReturnType<typeof previewPlan>}>(resource,
            {action:'preview',proposal:JSON.parse(replay),directions,performance:performance !== 'none',options})
          if (reply) setChecked({key:checkKey,message:JSON.stringify(plan) === JSON.stringify(reply.preview)
            ? '宿主重新核对过输入和成员，试算一致。' : '成员、授权或可用额度已变化，请刷新后再试。'})
        }}>让宿主核对这份计划</button>
        <Issue text={check.error}/>
        {checked?.key === checkKey && <p role="status">{checked.message}</p>}
      </details>
    </form>
  </>
}
