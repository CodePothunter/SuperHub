import { isStaffMemberExecutor } from '../core/workspace-staff.ts'
import { externalTool } from '../core/workspace-access.ts'
import { isGateReader, type CodingGate, type GateAnswer, type GateLease, type GateRequest } from './coding-gate.ts'
import type { WorkforceCheck, WorkforceCommand, WorkforceOrder } from './workforce-protocol.ts'
import { appendCommandLog } from './workspace-command-log.ts'
import { GATED_TOOLS } from './workspace-group-dsh-member.ts'
import { groupCallKey, MemberInputError, type MemberCallSink, type MemberReattach } from './workspace-group-members.ts'

interface Binding {
  deviceId: string
  deliveryId: string
  lease: GateLease
  live(): boolean
  requests: Set<string>
  plan: boolean
  executor?: WorkforceCommand['executor']
}

const deny = (reason = '当前工单、权限或回合已变化，节点未获准执行。'): GateAnswer => ({decision:'deny', reason})
function commandRequest(request: GateRequest, {executor, plan}: Binding) {
  const {tool_name: tool, tool_input: input, cwd} = request
  if (typeof tool !== 'string' || tool.length > 200 || !input || typeof input !== 'object' || Array.isArray(input) ||
      (cwd !== undefined && (typeof cwd !== 'string' || !cwd || cwd.length > 4096))) return false
  if (executor) {
    // Coding hooks include file tools. A plan can only ask about its executor's bounded readers.
    if (plan) return isGateReader(executor, tool)
    if (['Bash','bash','shell','exec_command','shell_command','pwsh'].includes(tool)) {
      const command = 'command' in input ? input.command : 'cmd' in input ? input.cmd : undefined
      return typeof command === 'string' ? !!command.trim()
        : Array.isArray(command) && command.length > 0 && command.every(part => typeof part === 'string')
    }
    return !!tool.trim()
  }
  if (plan) return false
  if (externalTool(tool)) return true
  return (GATED_TOOLS as readonly string[]).includes(tool) && 'command' in input && typeof input.command === 'string' && !!input.command.trim()
}

/** The node can only refer to a delivery. The center supplies the order, actor, scope, log and approval destination. */
export class WorkforceGate {
  private readonly bindings = new Map<string, Binding>()

  constructor(private readonly gate: CodingGate) {}

  snapshot(call: MemberReattach): WorkforceOrder {
    const {group, workOrderId, planKey, member} = call
    if (!workOrderId || member.admin || !member.location || !isStaffMemberExecutor(member.kind) || call.performanceFile || group.canStart?.() === false)
      throw new MemberInputError('当前工作节点不能接收这项工单任务')
    const order = this.gate.orderForExecution(group.scope, {
      workspaceId: group.workspaceId, sessionId: group.groupId, traceId: group.traceId, orderId: workOrderId,
    })
    return {id:workOrderId, memberId:member.id, ...order, ...planKey && {planKey}}
  }

  bind(call: MemberReattach, command: WorkforceCommand, sink: MemberCallSink): () => void {
    const {executionId, deliveryId, directory} = command
    const {group, member, callId} = call
    const location = member.location
    if (!command.order || !location || (command.executor ?? 'dsh') !== member.kind || groupCallKey(group,callId) !== executionId || command.sessionKey !== executionId ||
        (command.kind !== 'run' && command.kind !== 'continue') || call.deliveryId !== deliveryId || location.directory !== directory)
      throw new MemberInputError('节点工单与当前投递不符')
    const expected = {...command.order}
    const {deviceId} = location
    // Recovery must still be able to receive a terminal event after withdrawal. A stale binding grants no new work.
    const live = (): boolean => {
      try {
        if (this.bindings.get(executionId) !== binding || groupCallKey(group,callId) !== executionId ||
            member.location?.deviceId !== deviceId || member.location.directory !== directory ||
            member.kind !== (command.executor ?? 'dsh')) return false
        const current = this.snapshot(call)
        return current.id === expected.id && current.memberId === expected.memberId && current.planKey === expected.planKey &&
          current.generation === expected.generation && current.revision === expected.revision &&
          current.permission === expected.permission && !expected.performanceFile
      } catch { return false }
    }
    let waiting = 0
    const lease = this.gate.open({
      workspaceId:group.workspaceId, sessionId:group.groupId, traceId:group.traceId,
      orderId:expected.id, turnId:callId + '.' + deliveryId, tool:member.kind, cwd:directory,
      member:{id:member.id, name:member.name}, workforce:{deviceId, deviceName:member.deviceName, live},
    }, line => appendCommandLog(group.commandsPath, line), {
      approval: active => {
        if (this.bindings.get(executionId) !== binding) return
        waiting += active ? 1 : -1
        if (waiting === (active ? 1 : 0)) sink.approval(callId, active)
      },
    })
    const binding: Binding = {deviceId, deliveryId, lease, live, requests:new Set(), plan:!!expected.planKey, executor:command.executor}
    this.bindings.get(executionId)?.lease.close()
    this.bindings.set(executionId, binding)
    return () => {
      if (this.bindings.get(executionId) !== binding) return
      this.bindings.delete(executionId)
      lease.close()
    }
  }

  async check(deviceId: string, input: WorkforceCheck, signal: AbortSignal): Promise<GateAnswer> {
    const binding = this.bindings.get(input.executionId)
    if (!binding || binding.deviceId !== deviceId || binding.deliveryId !== input.deliveryId || signal.aborted ||
        !binding.live() || !input.requestId || binding.requests.has(input.requestId)) return deny()
    // The transport also claims this id durably. Never replay an allowed decision, including concurrent retries.
    binding.requests.add(input.requestId)
    if (input.request === undefined) return {decision:'allow', reason:'工单和回合有效'}
    if (!input.request || !commandRequest(input.request, binding)) return deny('这次投递不允许执行该工具。')
    try {
      const result = await binding.lease.decide(input.request, signal)
      return !signal.aborted && binding.live() ? result : deny()
    } catch { return deny('中心命令把关服务不可用，工具未执行。') }
  }
}
