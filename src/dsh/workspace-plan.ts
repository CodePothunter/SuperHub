import { orderEnded, workspaceArchived, type V2Delegation, type V2Session, type V2WorkspaceView } from '../core/workspace-v2.ts'
import { acceptsStaffOrder } from '../core/workspace-staff.ts'
import type { PlanContext, PlanMember } from '../core/workspace-plan.ts'
import type { WorkspaceGroupHost } from './workspace-group-host.ts'
import { workspaceFingerprint } from './superhub-goals.ts'

/** Return only host facts for this order. Never project staff prompts, grant tokens, session text or tool arguments. */
export function orderPlanContext(order: V2Delegation, session: V2Session, view: V2WorkspaceView, groups?: WorkspaceGroupHost, analysisOnly=false,
  dependency?: {token?:string;blocked?:string}): PlanContext {
  const owner = order.staffId ?? 'liaison'
  const engine = groups?.loaded(session.id)
  const group = engine?.started ? engine.view() : undefined
  const roster: Omit<PlanMember, 'capabilities'>[] = groups?.roster(order.workspaceId).map(m => {
    const activity = group?.members.find(r => r.memberId === m.id)?.status
    return {id:m.id,name:m.name,executor:m.kind,
      ...m.location && {localReview:false as const,deviceName:m.deviceName ?? (m.removed ? '已移除的设备' : '未命名的工作节点')},
      available:acceptsStaffOrder(m) && activity !== 'missed' && activity !== 'unknown' && activity !== 'stopping'}
  }) ??
    (session.engine === 'roster' ? [] : [{id:owner,name:order.owner,executor:session.executor,available:true}])
  const access = order.accessHistory?.at(-1)
  // A time-limited edit grant cannot authorize command execution. Require a bound
  // project and the per-command approval tier, plus explicit consent on this plan.
  const project = !!order.projectAccess && order.permission === 'ask' && access?.permission === 'ask' &&
    !access.revokedAt && access.project === order.projectAccess.project && !!groups
  const members: PlanMember[] = roster.map(m => {
    const samples = view.orders.filter(row => row.id !== order.id && !row.sessionDeletedAt &&
      row.staffId === m.id && row.reporting === order.reporting && row.deliveryKind === order.deliveryKind &&
      row.acceptance && row.acceptance.verdict !== 'failed')
    return {...m, capabilities:project && m.executor === 'dsh' && m.localReview !== false ? ['分析','项目测试'] : ['分析'],
      ...samples.length && {history:{total:samples.length,passed:samples.filter(s => s.acceptance?.verdict === 'pass').length}}}
  })
  const latest = (engine?.started ? engine.ledger.all() : groups?.lines(session,session.traceId,true))?.findLast(row => row.workOrderId === order.id && row.speakerId === 'owner')
  const input = workspaceFingerprint([order.workspaceId,order.id,order.sessionId,session.traceId,session.lifecycleVersion,order.generation,
    order.title,order.boundary,order.promise,order.directory,order.projectAccess?.project,
    analysisOnly ? {...order.agreement,version:undefined} : [order.agreement,order.permission,order.permissionChangedAt,order.projectAccess?.token,order.projectAccess?.active],
    latest?.seq,latest?.requestId,latest?.inputAttachments,
    view.decisions.filter(d => d.delegationId === order.id).map(d => [d.id,d.version]),...dependency?.token ? [dependency.token] : []])
  const blocked = workspaceArchived(view.workspace) ? '工作区已归档' : orderEnded(order) || session.closed ? '工单或会话已结束' :
    order.paused ? '工单已暂停' : !members.length ? '尚未取得当前群成员状态' :
    latest?.memoryRefs?.length || latest?.experienceRefs?.length ? '最近一次交办含有个人背景，请在原会话核对可共享的内容' : dependency?.blocked
  return {order:order.id,input,members,turns:order.remainingTurns,project,blocked,enabled:!!groups}
}
