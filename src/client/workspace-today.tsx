import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {todayItems, type TodayItem, type TodayView} from '../core/workspace-today.ts'
import type {OwnerAction} from '../core/workspace-engagement.ts'
import type {Scoped} from './superhub-api.ts'
import {isResultNotice, type ApprovalListItem, type AcceptanceDecision} from './workspace-v2-response.ts'
import {OwnerActionReply} from './workspace-owner-actions.tsx'
import {segment, useV2Read, V2_ROOT} from './workspace-v2-api.ts'
import {Issue, readableTime, V2Dialog} from './workspace-v2-elements.tsx'
import {ApprovalCard} from './workspace-execution.tsx'
import {noticeDocument, useOpenDocument} from './workspace-document.tsx'
import {OrderResultInbox} from './workspace-notices.tsx'

const categories = {decide:'需要你决定',attention:'需要关注',review:'待验收',result:'仅供了解',active:'团队可自行推进'}
function validToday(value:Scoped):value is TodayView {
  const data = value as TodayView
  return (data.nextOffset === undefined || Number.isSafeInteger(data.nextOffset) && data.nextOffset > 0) &&
    Array.isArray(data.items) && data.items.every(row => isResultNotice(row) &&
    (row.preview === undefined || typeof row.preview === 'string') && (row.incomplete === undefined || row.incomplete === true)) &&
    (data.orders === undefined || Array.isArray(data.orders) && data.orders.every(row => row &&
      [row.workspaceId,row.workspaceName,row.orderId,row.orderTitle,row.traceId,row.sessionId,row.status].every(field => typeof field === 'string') &&
      (row.checkAt===undefined || typeof row.checkAt==='string' && Number.isFinite(Date.parse(row.checkAt))) &&
      (row.responsible===undefined || typeof row.responsible==='string') &&
      (row.progressCount===undefined || Number.isSafeInteger(row.progressCount) && row.progressCount>=0) &&
      (row.reason === undefined || typeof row.reason === 'string') && (row.paused === undefined || typeof row.paused === 'boolean')))
}

interface Props {
  questions:readonly OwnerAction[]
  approvals:readonly ApprovalListItem[]
  acceptances:readonly AcceptanceDecision[]
  openQuestion:(row:OwnerAction)=>void
  openOrder:(workspaceId:string, orderId:string)=>void
  approvalDecided:(row:ApprovalListItem)=>Promise<void>
  refresh:()=>Promise<void>
  revision:number
}

// The dialog stays on the exact request the owner opened. A new row at the
// same position, even on the same order, must never inherit its controls.
function sameRequest(a:ApprovalListItem,b:ApprovalListItem) {
  return a.id===b.id && a.workspaceId===b.workspaceId && a.workOrderId===b.workOrderId &&
    a.sessionId===b.sessionId && a.traceId===b.traceId && a.turnId===b.turnId && a.memberId===b.memberId &&
    a.tool===b.tool && a.command===b.command && a.cwd===b.cwd && a.reason===b.reason &&
    a.requestedAt===b.requestedAt && a.expiresAt===b.expiresAt
}

function deadlineLabel(expiresAt:string, remaining:number) {
  if (!Number.isFinite(remaining)) return '期限无法核实'
  if (remaining<=0) return '已过期'
  const time = readableTime(expiresAt)
  if (remaining>3_600_000) return time+' 前未处理将失效'
  return (remaining<60_000 ? '1 分钟内失效' : Math.ceil(remaining/60_000)+' 分钟后失效')+' · '+time
}

export function TodayWork(props:Props) {
  const [offset,setOffset] = useState(0)
  const query = useV2Read('/v2/notices?today=1' + (offset ? '&offset=' + offset : ''),validToday,4000,props.revision)
  const [history,setHistory] = useState(false)
  const [selected,setSelected] = useState<ApprovalListItem>()
  const today = useRef<HTMLDivElement>(null)
  const now = Date.now()
  const items = todayItems({scope:query.data?.scope ?? '', orders:query.data?.orders ?? [], items:query.data?.items ?? []},
    props.questions,props.approvals,props.acceptances,now)
  // Polls drive the remaining-time labels. At expiry, disable even if a poll is still in flight.
  const deadline = props.approvals.reduce((next,row) => {
    const time = Date.parse(row.expiresAt)
    return time > now ? Math.min(next,time) : next
  }, Infinity)
  const [,tick] = useState(0)
  useEffect(()=>{
    if (!Number.isFinite(deadline)) return
    const timeout = setTimeout(()=>tick(n=>n+1), Math.min(60_000,Math.max(0,deadline-Date.now())))
    return ()=>clearTimeout(timeout)
  },[deadline,now])
  const active = selected && Date.parse(selected.expiresAt)>now &&
    items.some(item=>item.approvals.some(row=>sameRequest(selected,row))) ? selected : undefined
  useLayoutEffect(()=>{
    if (!selected || active) return
    // The opener was removed, disabled or repurposed. Never move keyboard
    // focus to another command when a decision settles or is withdrawn.
    today.current?.focus({preventScroll:true})
    setSelected(undefined)
  },[selected,active])
  return <div className="v2-pending-approvals" role="region" aria-label="今天的事项" tabIndex={-1} ref={today}>
    <Issue text={query.error} retry={query.refresh}/>
    {Object.entries(categories).map(([category,label]) => {
      const rows = items.filter(item => item.category === category)
      if (!rows.length) return null
      const cards = <div className="v2-card">{rows.map(item => <TodayRow key={item.key} item={item} {...props} now={now} openApproval={setSelected}/>)}</div>
      if (category === 'active') return <details className="v2-today" key={category}><summary>{label}（{rows.length}）</summary>{cards}</details>
      return <section className="v2-today" key={category} aria-label={category === 'decide' ? '待你回应' : label}>
        <div className="v2-section-head"><h2>{label}（{rows.length}）</h2></div>{cards}</section>
    })}
    {(offset > 0 || query.data?.nextOffset) && <div className="v2-actions">
      {offset > 0 && <button className="v2-link" onClick={() => setOffset(Math.max(0,offset-25))}>上一页事项</button>}
      {query.data?.nextOffset && <button className="v2-link" onClick={() => setOffset(query.data!.nextOffset!)}>下一页事项</button>}
    </div>}
    <button className="v2-link" onClick={() => setHistory(!history)} aria-expanded={history}>{history ? '收起交付记录' : '全部交付记录'}</button>
    {history && <OrderResultInbox today goToday={() => {}} revision={props.revision} showHistory/>}
    {active && <V2Dialog fallbackFocus={today} title={active.orderTitle ?? active.sessionTitle} meta={active.workspaceName} close={()=>setSelected(undefined)}>
      <ApprovalCard row={active} actor={active.memberName}
        path={V2_ROOT+'/'+segment(active.workspaceId)+(active.workOrderId ? '/orders/'+segment(active.workOrderId) : '/sessions/'+segment(active.sessionId))}
        decided={()=>props.approvalDecided(active)}/>
    </V2Dialog>}
  </div>
}

function TodayRow({item,openQuestion,openOrder,openApproval,refresh,now}:Props & {
  item:TodayItem; now:number; openApproval:(row:ApprovalListItem)=>void
}) {
  const open = useOpenDocument()
  const {order,latest,questions,approvals,acceptance,results} = item
  const earlier = results.filter(row => row !== latest)
  const replies = questions.map(q => <div key={'q:' + q.id}>
      <button className="v2-row" data-owner-action-id={q.id} onClick={() => openQuestion(q)}>
        <strong>{q.question}</strong><small>{q.workspaceName} · {q.sessionTitle} · {readableTime(q.at)}</small>
      </button>
      <OwnerActionReply item={q} changed={refresh} showQuestion={false}/>
    </div>)
  return <article className="v2-today-item" data-today-order={item.orderId} data-today-category={item.category} aria-label={approvals.length ? '等你决定' : undefined}>
    {(item.orderId || !questions.length) && <><strong>{item.title}{latest?.delivery && ' · 第 ' + latest.delivery + ' 版'}</strong>
    <small>{item.workspaceName}{latest && ' · ' + readableTime(latest.at)}</small></>}
    {approvals.length>0 && <div className="v2-today-approvals">{approvals.map(row=>{
      const ms = Date.parse(row.expiresAt)-now
      return <button type="button" key={row.id} data-approval-id={row.id} disabled={!(ms>0)}
        aria-haspopup="dialog" onClick={()=>openApproval(row)}>
        <strong>审批 · {row.memberName ?? row.tool} · {row.reason}</strong>
        <code className="v2-exec-command">{row.command.slice(0,160)}</code>
        <time dateTime={row.expiresAt}>{deadlineLabel(row.expiresAt,ms)}</time>
      </button>
    })}</div>}
    {latest?.preview && <p className="v2-today-preview">{latest.preview}</p>}
    <small>{item.explanation}</small>
    {order?.checkAt && !order.paused && <small>{order.responsible ?? '团队'} · 下次检查 <time dateTime={order.checkAt}>{readableTime(order.checkAt)}</time></small>}
    {order?.reason && <p>{order.reason}</p>}
    {order?.progressCount ? <small>阶段回报 {order.progressCount} 条，逐条保留时间和已读状态。</small> : null}
    {acceptance && <p>待验收 · {acceptance.gaps.join('；') || '需要确认成果'}</p>}
    {replies}
    <div className="v2-actions">
      {latest?.previous && <button className="v2-link" onClick={event => open({...noticeDocument(latest),showChanges:true},event.currentTarget)}>查看修改</button>}
      {latest && <button className="v2-link" onClick={event => open(noticeDocument(latest), event.currentTarget)}>查看{latest.kind === 'weekly' ? '周报' : '成果'}</button>}
      {item.orderId && !latest?.orderDeletedAt && <button className="v2-link" onClick={() => openOrder(item.workspaceId,item.orderId!)}>{acceptance || item.category==='review' ? '前往验收' : '打开工单'}</button>}
    </div>
    {earlier.length > 0 && <details><summary>其他回报（{earlier.length}）</summary>{earlier.map(row =>
      <button key={row.id} className="v2-row" onClick={event => open(noticeDocument(row),event.currentTarget)}>{row.title} · {readableTime(row.at)} · {row.read ? '已读' : '未读'}</button>)}</details>}
    {order?.moreReports && <small>更多回报见下方「全部交付记录」。</small>}
  </article>
}
