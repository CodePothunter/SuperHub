import type {OwnerAction} from './workspace-engagement.ts'
import type {OrderResultNotice} from './workspace-notices.ts'
import type {V2PendingApproval, V2Delegation} from './workspace-v2.ts'

type Place = {workspaceId:string; workspaceName:string; orderId:string; orderTitle:string}
export type TodayOrder = Place & {sessionId:string; traceId:string; status:V2Delegation['status']; reason?:string; paused?:boolean; moreReports?:boolean
  disposition?:TodayDisposition; progressCount?:number; checkAt?:string; responsible?:string
}
export type TodayReport = OrderResultNotice & {preview?:string; incomplete?:true}
export interface TodayView {scope:string; orders:TodayOrder[]; items:TodayReport[]; nextOffset?:number}
type Approval = V2PendingApproval & {workspaceName:string; sessionTitle:string; orderTitle?:string; memberName?:string}
type Acceptance = Place & {at:string; gaps:string[]}
export interface TodayItem {
  key:string; workspaceId:string; workspaceName:string; title:string; orderId?:string; order?:TodayOrder
  questions:OwnerAction[]; approvals:Approval[]; acceptance?:Acceptance; results:TodayReport[]; latest?:TodayReport
  category:TodayDisposition['category']; explanation:string
}

export interface TodayDisposition {
  category:'decide'|'attention'|'review'|'result'|'active'
  explanation:string
}

/** Read-only projection. An open decision is independent of delivery and reading receipts. */
export function classifyToday(order:TodayOrder | undefined, latest:Pick<TodayReport,'kind'|'incomplete'> | undefined,
  approval:boolean, question:boolean, acceptance:boolean, now=Date.now()):TodayDisposition {
  if (approval) return {category:'decide',explanation:'每项授权只对所列操作生效。到期未批准，该操作不会执行。'}
  if (question) return {category:'decide',explanation:'需要你答复后才能继续这一项。查看问题不会代替答复。'}
  if (order?.paused) return {category:'attention',explanation:'工单已暂停。恢复前团队不会继续执行。'}
  if (acceptance) return {category:'review',explanation:'核查仍有缺口，请在工单里决定下一步。'}
  if (latest?.incomplete) return {category:'attention',explanation:'本次回报不完整，请查看缺口。'}
  if (latest?.kind==='report') return {category:'review',explanation:'查看成果后可要求修改或收单。已读不会自动收单。'}
  if (order?.checkAt && !(Date.parse(order.checkAt)>now)) {
    return {category:'attention',explanation:'已到约定的检查时间，请查看资料是否到达和下一步安排。'}
  }
  if (order?.checkAt) return {category:'active',explanation:'团队负责继续跟进，暂时无需答复。'}
  if (order?.status==='waiting' && order.reason) return {category:'attention',explanation:'工作暂未继续，请查看等待原因。'}
  if (latest) return {category:'result',explanation:latest.kind==='weekly' ? '周报供你了解近况。' : '这是阶段回报，尚未完成整单。'}
  return {category:'active',explanation:'团队可按现有约定推进，暂无待你处理的事项。'}
}

const compareId = (a:string,b:string) => a < b ? -1 : a > b ? 1 : 0
// Compare instants, not the API's representation of the local time zone.
export function byDeadline(a:V2PendingApproval, b:V2PendingApproval, now:number) {
  const when = (row:V2PendingApproval) => {
    const time = Date.parse(row.expiresAt)
    return Number.isFinite(time) ? time : Infinity
  }
  // A stale poll can still contain expired rows. Keep the live controls first.
  const left = when(a), right = when(b)
  const stale = (time:number) => Number(time <= now || !Number.isFinite(time))
  return stale(left) - stale(right) || left - right || compareId(a.id,b.id)
}

/** One UI identity per active order. Keep action IDs separate even if text and author are identical. */
export function todayItems(view:TodayView, questions:readonly OwnerAction[], approvals:readonly Approval[], acceptances:readonly Acceptance[], now = Date.now()) {
  const items = new Map<string,TodayItem>()
  const key = (workspace:string, id:string) => JSON.stringify([workspace,id])
  const orders = new Map(view.orders.map(order => [key(order.workspaceId,order.orderId),order]))
  function get(workspaceId:string, workspaceName:string, orderId:string|undefined, title:string, standalone:string, traceId?:string) {
    const order = orderId ? orders.get(key(workspaceId,orderId)) : undefined
    const id = JSON.stringify([view.scope,workspaceId,orderId,order?.traceId ?? traceId ?? 'initial',orderId ? undefined : standalone])
    let item = items.get(id)
    if (!item) {
      item = {key:id, workspaceId,workspaceName,orderId,order,title:order?.orderTitle ?? title,
        category:'active',explanation:'',questions:[],approvals:[],results:[]}
      items.set(id,item)
    }
    return item
  }
  for (const q of questions) get(q.workspaceId,q.workspaceName,q.orderId,q.sessionTitle,'question:'+q.id).questions.push(q)
  for (const p of approvals) {
    const order = p.workOrderId && orders.get(key(p.workspaceId,p.workOrderId))
    if (order && (p.sessionId !== order.sessionId || p.traceId && p.traceId !== order.traceId)) continue
    get(p.workspaceId,p.workspaceName,p.workOrderId ?? undefined,p.orderTitle ?? p.sessionTitle,'approval:'+p.id).approvals.push(p)
  }
  for (const a of acceptances) get(a.workspaceId,a.workspaceName,a.orderId,a.orderTitle,'').acceptance = a
  for (const report of view.items) {
    if (report.supersededBy) continue
    const order = orders.get(key(report.workspaceId,report.orderId))
    const weekly = report.kind === 'weekly'
    if (!weekly && order && (order.sessionId !== report.sessionId || (report.traceId ?? 'initial') !== order.traceId)) continue
    const item = get(report.workspaceId,report.workspaceName,weekly ? undefined : report.orderId,report.orderTitle,'weekly:'+report.id,report.traceId)
    item.results.push(report)
    const latest = item.latest
    if (!latest || (report.delivery ?? 0) > (latest.delivery ?? 0) ||
      (report.delivery ?? 0) === (latest.delivery ?? 0) && (report.at > latest.at || report.at===latest.at && report.id < latest.id)) item.latest = report
  }
  for (const order of view.orders) get(order.workspaceId,order.workspaceName,order.orderId,order.orderTitle,'')
  return [...items.values()].filter(item => {
    const {questions, approvals, acceptance, order, latest} = item
    approvals.sort((a,b) => byDeadline(a,b,now))
    questions.sort((a,b)=>compareId(a.id,b.id))
    if (!approvals.length && !questions.length && !acceptance && !order && !item.results.some(row=>!row.read)) return false
    // Action lists refresh independently. Never resurrect a button from a stale page snapshot.
    Object.assign(item,classifyToday(order,latest,!!approvals.length,!!questions.length,!!acceptance,now))
    return true
  }).sort((a,b) => {
    const first = a.approvals[0], second = b.approvals[0]
    if (first && second) return byDeadline(first,second,now)
    if (first || second) return first ? -1 : 1
    return (Date.parse(a.order?.checkAt ?? '') || Infinity) - (Date.parse(b.order?.checkAt ?? '') || Infinity)
      || compareId(a.key,b.key)
  })
}

/** Position in the delivery, with zero reserved for the summary. Removed items refer to the previous version. */
export interface DeliveryChange {documentIndex:number; image?:number; label:string; type:'段落'|'图片'|'文件'; paragraph?:number; before?:string; after?:string}
export interface DeliveryComparison {changes:DeliveryChange[]; incomplete:boolean}
type Document = {label:string; format:string; content:string; media?:readonly {href:string;id:string}[]}

/** Bound both work and output. A truncated comparison must never claim an exact total. */
export function compareDelivery(before:Document[], after:Document[]):DeliveryComparison {
  const changes:DeliveryChange[] = []
  let incomplete = false
  function add(change:Omit<DeliveryChange,'documentIndex'>) {
    const documents = change.after === undefined ? before : after
    const documentIndex = documents.findIndex(doc => doc.label === change.label)
    if (changes.length >= 80) {incomplete = true; return}
    if ((change.before?.length ?? 0) > 1200 || (change.after?.length ?? 0) > 1200) incomplete = true
    changes.push({...change,documentIndex,before:change.before?.slice(0,1200),after:change.after?.slice(0,1200)})
  }
  const old = new Map(before.map(doc => [doc.label,doc]))
  const current = new Map(after.map(doc => [doc.label,doc]))
  if (old.size !== before.length || current.size !== after.length) return {changes,incomplete:true}
  for (const label of new Set([...old.keys(),...current.keys()])) {
    const a = old.get(label), b = current.get(label)
    if (!a || !b) add({type:'文件',label,before:a?.label,after:b?.label})
    else if (a.content !== b.content) {
      const paragraphs = (text:string) => text.split(/\r?\n[ \t]*\r?\n/).filter(Boolean)
      const x = paragraphs(a.content), y = paragraphs(b.content)
      if ((x.length + 1) * (y.length + 1) > 250_000 || x.length + y.length > 4000 || a.format === 'html' || b.format === 'html') incomplete = true
      else {
        const lcs = Array.from({length:x.length + 1}, () => new Uint16Array(y.length + 1))
        for (let i=x.length-1; i>=0; i--) for (let j=y.length-1; j>=0; j--) {
          lcs[i]![j] = x[i] === y[j] ? 1 + lcs[i+1]![j+1]! : Math.max(lcs[i+1]![j]!,lcs[i]![j+1]!)
        }
        let i=0, j=0
        while (i<x.length || j<y.length) {
          if (i<x.length && x[i] === y[j]) {i++; j++; continue}
          const startI=i, startJ=j
          while ((i<x.length || j<y.length) && x[i] !== y[j]) {
            if (j>=y.length || i<x.length && lcs[i+1]![j]! >= lcs[i]![j+1]!) i++
            else j++
          }
          for (let k=0;k<Math.max(i-startI,j-startJ);k++) add({label,type:'段落',paragraph:(startJ+k<j ? startJ : startI)+k+1,
            before:startI+k<i ? x[startI+k] : undefined, after:startJ+k<j ? y[startJ+k] : undefined})
        }
      }
    }
    const prior = new Map(a?.media?.map(row => [row.href,row.id]))
    const next = new Map(b?.media?.map(row => [row.href,row.id]))
    for (const href of new Set([...prior.keys(),...next.keys()])) {
      if (prior.get(href) === next.get(href)) continue
      const image = [...(next.has(href) ? next : prior).keys()].indexOf(href) + 1
      add({label,type:'图片',image,before:prior.has(href) ? href : undefined,after:next.has(href) ? href : undefined})
    }
  }
  return {changes,incomplete}
}
