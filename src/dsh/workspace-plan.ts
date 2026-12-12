import { orderEnded, workspaceArchived, type V2Delegation, type V2Session, type V2WorkspaceView } from '../core/workspace-v2.ts'
import type { PlanContext, PlanMember } from '../core/workspace-plan.ts'
import type { WorkspaceGroupHost } from './workspace-group-host.ts'
import { workspaceFingerprint } from './superhub-goals.ts'

/** Return only host facts for this order. Never project staff prompts, grant tokens, session text or tool arguments. */
export function orderPlanContext(order: V2Delegation, session: V2Session, view: V2WorkspaceView, groups?: WorkspaceGroupHost): PlanContext {
  const owner = order.staffId ?? 'liaison'
  const engine = groups?.loaded(session.id)
  const group = engine?.started ? engine.view() : undefined
  const roster = groups?.roster(order.workspaceId).map(m => ({id:m.id,name:m.name,executor:m.kind,
    available:group?.members.find(r => r.memberId === m.id)?.status !== 'missed'})) ??
    (session.engine === 'roster' ? [] : [{id:owner,name:order.owner,executor:session.executor,available:true}])
  const members: PlanMember[] = roster.map(m => {
    const samples = view.orders.filter(row => row.id !== order.id && !row.sessionDeletedAt &&
      row.staffId === m.id && row.reporting === order.reporting && row.deliveryKind === order.deliveryKind &&
      row.acceptance && row.acceptance.verdict !== 'failed')
    // PROJECT_SCOPE is limited to sandboxed DSH file editing. A roster and an active grant
    // attest neither the sandbox nor command execution. A preview does not probe either.
    return {...m, capabilities:['分析'],
      ...samples.length && {history:{total:samples.length,passed:samples.filter(s => s.acceptance?.verdict === 'pass').length}}}
  })
  const latest = (group?.lines ?? groups?.lines(session,session.traceId,true))?.findLast(row => row.workOrderId === order.id && row.speakerId === 'owner')
  const input = workspaceFingerprint([order.workspaceId,order.id,order.sessionId,session.traceId,session.lifecycleVersion,order.generation,
    order.agreement,order.boundary,order.promise,order.permission,order.permissionChangedAt,order.projectAccess?.token,order.projectAccess?.active,latest?.seq,latest?.requestId,latest?.inputAttachments,
    view.decisions.filter(d => d.delegationId === order.id).map(d => [d.id,d.version])])
  const blocked = workspaceArchived(view.workspace) ? '工作区已归档' : orderEnded(order) || session.closed ? '工单或会话已结束' :
    order.paused ? '工单已暂停' : !members.length ? '尚未取得当前群成员状态' : undefined
  return {order:order.id,input,members,turns:order.remainingTurns,project:!!order.projectAccess?.active,blocked}
}
