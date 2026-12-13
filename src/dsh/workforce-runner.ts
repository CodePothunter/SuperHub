import type { WorkforceGate } from './workforce-gate.ts'
import type { WorkforceHub } from './workforce-hub.ts'
import type { WorkforceCommand, WorkforceEvent } from './workforce-protocol.ts'
import { groupCallKey, MemberInputError, type GroupIdentity, type MemberCall, type MemberCallSink,
  type MemberReattach, type MemberRunner, type MemberSteer, type MemberWords } from './workspace-group-members.ts'

type Broker = Pick<WorkforceHub, 'enqueue' | 'subscribe' | 'ack' | 'current' | 'stopping' | 'status'>
interface Binding {
  call: MemberReattach
  closeGate?: () => void
  callId: string
  memberId: string
  deviceId: string
  command: WorkforceCommand
  sink: MemberCallSink
  stopping: boolean
  unsubscribe: () => void
  admission?: PromiseWithResolvers<void>
  offline?: boolean
}


/** The binding outlives staff edits. Only an explicit wire payload leaves this process. */
export class WorkforceRunner implements MemberRunner {
  private readonly bindings = new Map<string, Binding>()
  private timer?: NodeJS.Timeout

  constructor(private readonly hub: Broker, private readonly gate?: Pick<WorkforceGate, 'snapshot' | 'bind'>) {}

  private bind(call: MemberReattach, sink: MemberCallSink, command: WorkforceCommand, deviceId: string) {
    const { executionId } = command
    this.release(executionId)
    const binding: Binding = {
      call, callId: call.callId, memberId: call.member.id, deviceId, command, sink,
      stopping: this.hub.stopping(deviceId, executionId), unsubscribe: () => {},
    }
    if (command.order && !binding.stopping) binding.closeGate = this.gate?.bind(call, command, sink)
    this.bindings.set(executionId, binding)
    binding.unsubscribe = this.hub.subscribe(deviceId, executionId, event => {
      // Replayed terminal events can synchronously start the next delivery. Keep the
      // binding until the engine has restored its scheduler and persisted that decision.
      const deliver = () => {
        if (this.bindings.get(executionId) !== binding || event.executionId !== executionId) return
        this.receive(binding, event)
        this.hub.ack(event.eventId)
      }
      if (sink.afterPersist) sink.afterPersist(deliver)
      else deliver()
    })
    this.timer ??= setInterval(() => this.checkConnection(), 2000).unref()
    return binding
  }

  private checkConnection() {
    const device = this.hub.status().device
    for (const binding of this.bindings.values()) {
      if (binding.stopping || binding.offline || (device?.deviceId === binding.deviceId && device.online)) continue
      binding.offline = true
      binding.sink.remoteState?.(binding.callId, 'unknown')
    }
  }

  private release(id: string) {
    const binding = this.bindings.get(id)
    binding?.unsubscribe()
    binding?.closeGate?.()
    this.bindings.delete(id)
    if (!this.bindings.size) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  private receive(binding: Binding, event: WorkforceEvent) {
    const { callId, command, sink, memberId } = binding
    const { kind, deliveryId, text = '' } = event
    if (binding.stopping && kind !== 'stopped') return
    const steer = deliveryId.startsWith(command.executionId + ':steer-')
    if (steer && (kind === 'accepted' || kind === 'rejected')) {
      sink.recoveredSteer?.(memberId, deliveryId.slice(command.executionId.length + 1), kind === 'accepted' ? 'steered' : 'rejected')
      return
    }
    if (deliveryId !== command.deliveryId && !(kind === 'stopped' && deliveryId === command.executionId + ':stop') && !(steer && kind === 'unknown')) return
    if (kind === 'unknown') {
      binding.offline = true
      sink.remoteState?.(callId, 'unknown')
      return
    }
    if (kind !== 'rejected' && kind !== 'stopped') {
      binding.admission?.resolve()
      binding.admission = undefined
      if (binding.offline) {
        binding.offline = false
        sink.remoteState?.(callId, 'online')
      }
    }
    switch (kind) {
      case 'accepted':
      case 'touched': sink.touched(callId); break
      case 'stepped': sink.stepped(callId, text); break
      case 'tool': sink.tool(callId, { name: '节点工具', team: false }); break
      case 'rejected':
      case 'finished':
      case 'stopped':
        // Stop/rejection before native admission must not mark the prompt as read.
        const admission = binding.admission
        sink.finished(callId, {
          status: kind === 'stopped' ? 'cancelled' : kind === 'rejected' ? 'failed' : event.status ?? 'completed',
          text: kind === 'finished' ? text : '', toolCalls: event.toolCalls ?? 0,
          ...command.order?.planKey && event.planUsage && {planUsage: event.planUsage},
          ...kind === 'rejected' && { detail: text || '工作节点未接收任务' },
        })
        admission?.reject(new MemberInputError(kind === 'stopped' ? '工作已停止' : text || '节点未接收任务'))
        // A continuation may have been dispatched synchronously from finished().
        if (binding.command === command) this.release(command.executionId)
    }
  }

  async run(call: MemberCall, sink: MemberCallSink): Promise<void> {
    const { member, group, callId, deliveryId } = call
    const location = member.location
    if (!location || member.kind !== 'dsh' || member.admin || !deliveryId || group.canStart?.() === false)
      throw new MemberInputError('工作节点需要有效的专属 DSH 幕僚回合')
    if (call.performanceFile || (call.planKey && !call.workOrderId))
      throw new MemberInputError('节点无法接收这项计划任务')
    if (call.workOrderId) {
      const device = this.hub.status().device
      if (!this.gate || !device?.online || !device.orders || device.deviceId !== location.deviceId)
        throw new MemberInputError('节点离线或版本不支持工单')
    }
    const executionId = groupCallKey(group, callId)
    const command: WorkforceCommand = {
      executionId, deliveryId, kind: 'run', directory: location.directory, sessionKey: executionId,
      ...call.workOrderId && {order:this.gate!.snapshot(call)},
      identity: call.identity, text: call.prompt, ...member.model && { model: member.model },
    }
    const binding = this.bind(call, sink, command, location.deviceId)
    try { this.hub.enqueue(location.deviceId, command) }
    catch (error) { this.release(executionId); throw error }
    binding.admission = Promise.withResolvers<void>()
    return binding.admission.promise
  }

  async reattach(call: MemberReattach, sink: MemberCallSink): Promise<boolean> {
    const location = call.member.location
    if (!location) return false
    const command = this.hub.current(location.deviceId, groupCallKey(call.group, call.callId))
    if (!command || command.directory !== location.directory || (call.deliveryId && call.deliveryId !== command.deliveryId)) return false
    if (command.order?.id !== call.workOrderId || command.order?.planKey !== call.planKey ||
        (command.order && (!this.gate || command.order.memberId !== call.member.id))) return false
    const binding = this.bind(call, sink, command, location.deviceId)
    binding.offline = true
    sink.remoteState?.(call.callId, binding.stopping ? 'stopping' : 'unknown')
    return true
  }

  async continue(callId: string, text: string, group: GroupIdentity, deliveryId?: string): Promise<void> {
    const binding = this.bindings.get(groupCallKey(group, callId))
    if (!binding || binding.stopping || binding.command.order?.planKey || !deliveryId) throw new Error('工作节点回合无法续推')
    const command: WorkforceCommand = { ...binding.command, kind: 'continue', text, deliveryId }
    if (command.order) {
      binding.closeGate?.()
      binding.closeGate = this.gate!.bind({...binding.call, deliveryId}, command, binding.sink)
    }
    try { this.hub.enqueue(binding.deviceId, command) }
    catch (error) { binding.closeGate?.(); throw error }
    binding.command = command
    binding.admission = Promise.withResolvers<void>()
    return binding.admission.promise
  }

  async steer(callId: string, words: MemberWords, group: GroupIdentity): Promise<MemberSteer> {
    const executionId = groupCallKey(group, callId)
    const binding = this.bindings.get(executionId)
    if (!binding || binding.stopping || binding.command.order?.planKey) throw new MemberInputError('工作节点回合已结束或正在停止')
    try {
      this.hub.enqueue(binding.deviceId, { ...binding.command, kind: 'steer', text: words.text, deliveryId: executionId + ':' + words.id })
    } catch {
      throw new MemberInputError('工作节点无法接收补充要求')
    }
    return 'pending'
  }

  cancel(callId: string, group: GroupIdentity) {
    const executionId = groupCallKey(group, callId)
    const binding = this.bindings.get(executionId)
    if (!binding) return
    binding.stopping = true
    binding.closeGate?.()
    binding.closeGate = undefined
    try {
      this.hub.enqueue(binding.deviceId, { ...binding.command, kind: 'stop', deliveryId: executionId + ':stop', text: '' })
    } catch {
      // A revoked device can no longer acknowledge a stop. Never infer success.
      binding.sink.remoteState?.(callId, 'stopping')
    }
  }

  dispose() {
    for (const id of this.bindings.keys()) this.release(id)
  }
}
