import type { ChatAttachments } from './chat-attachments.ts'
import type { WorkforceGate } from './workforce-gate.ts'
import type { WorkforceHub } from './workforce-hub.ts'
import type { WorkforceCommand, WorkforceEvent, WorkforceInput } from './workforce-protocol.ts'
import { groupCallKey, MemberInputError, type GroupIdentity, type MemberCall, type MemberCallSink,
  type MemberInputs, type MemberReattach, type MemberReattachResult, type MemberRunner, type MemberSteer, type MemberWords } from './workspace-group-members.ts'
import { REMOTE_DEVICE_REMOVED } from './workspace-group-scheduler.ts'

type Broker = Pick<WorkforceHub, 'enqueue' | 'subscribe' | 'ack' | 'current' | 'stopping' | 'status' | 'bindContext' | 'known' | 'onRevoke'>
interface Binding {
  call: MemberReattach
  closeGate?: () => void
  closeContext?: () => void
  callId: string
  memberId: string
  deviceId: string
  command: WorkforceCommand
  sink: MemberCallSink
  stopping: boolean
  unsubscribe: () => void
  admission?: PromiseWithResolvers<void>
  offline?: boolean
  controller: AbortController
  sentInputs: Set<string>
}

/** Each delivery carries only its own material. A stop or continuation must never replay an earlier input. */
function withoutInputs({inputs: _inputs, ...command}: WorkforceCommand): WorkforceCommand { return command }

/** The binding outlives staff edits. Only an explicit wire payload leaves this process. */
const REMOVED_RESULT = {status:'failed', text:'', toolCalls:0, detail:REMOTE_DEVICE_REMOVED, abandoned:true} as const

export class WorkforceRunner implements MemberRunner {
  private readonly bindings = new Map<string, Binding>()
  private timer?: NodeJS.Timeout
  private unrevoke?: () => void
  /** Recovered calls the hub cannot match. No receipt reaches them, but removing their device still settles them. */
  private readonly orphans = new Map<string, Pick<Binding, 'callId' | 'deviceId' | 'sink'>>()
  private readonly preparing = new Map<string, {controller: AbortController; ready: Promise<void>; sink: MemberCallSink}>()

  constructor(private readonly hub: Broker, private readonly gate?: Pick<WorkforceGate, 'snapshot' | 'bind'>,
    private readonly attachments?: Pick<ChatAttachments,'workforceInputs'>) {}

  private device(deviceId: string, status = this.hub.status()) {
    return status.devices ? status.devices.find(row => row.deviceId === deviceId)
      : status.device?.deviceId === deviceId ? status.device : undefined
  }

  private async exportInputs(call: MemberReattach, deviceId: string, materials: MemberInputs, signal: AbortSignal): Promise<WorkforceInput[]> {
    const {group,workOrderId} = call
    const check = () => {
      const device = this.device(deviceId)
      if (signal.aborted || group.canStart?.() === false) throw new MemberInputError('当前回合已结束或材料授权已变化')
      if (!device) throw new MemberInputError('工作节点已移除或更换，未派发本次任务')
      if (!device.files) throw new MemberInputError('工作节点暂不支持群附件，请更新节点插件')
      if (workOrderId && (!this.gate || !device.orders)) throw new MemberInputError('工作节点不支持工单')
    }
    check()
    if (!this.attachments || call.planKey) throw new MemberInputError('这次工作节点投递不支持附件')
    let inputs: WorkforceInput[]
    try {
      inputs = await this.attachments.workforceInputs(group.scope,{workspaceId:group.workspaceId,sessionId:group.groupId,workOrderId},
        materials.inputAttachments ?? [], materials.readAttachments ?? [],signal)
    } catch (error) {
      // Native storage errors can include a private host path.
      throw new MemberInputError((error as {status?: number})?.status === 413 ? '工作节点最多接收 12 份材料，每份 512 KiB，合计 2 MiB'
        : '未能读取或校验本回合获准的材料，请重新发送')
    }
    check()
    return inputs
  }

  private sameOrder(binding: Binding) {
    const expected = binding.command.order
    if (!expected) return !binding.call.workOrderId
    try {
      const current = this.gate?.snapshot(binding.call)
      return !!current && current.id === expected.id && current.memberId === expected.memberId &&
        current.generation === expected.generation && current.revision === expected.revision &&
        current.permission === expected.permission && current.planKey === expected.planKey
    } catch { return false }
  }

  /** Unlike a prompt, history is authorized again on each lookup, including after reattachment. */
  private bindContext(binding: Binding) {
    const {call, command} = binding
    const {group, member} = call
    const read = group.readContext
    if (!command.context || !read || binding.stopping || call.planKey || command.order?.planKey) return
    const {executionId, deliveryId} = command
    const unbind = this.hub.bindContext(executionId, deliveryId, query => {
      if (this.bindings.get(executionId) !== binding || binding.command !== command || !binding.closeContext ||
          binding.stopping || binding.controller.signal.aborted || groupCallKey(group, call.callId) !== executionId ||
          member.id !== binding.memberId || member.location?.deviceId !== binding.deviceId ||
          member.location.directory !== command.directory || group.canStart?.() === false || !this.sameOrder(binding))
        throw new MemberInputError('工作节点背景读取授权已变化')
      return read(query)
    })
    binding.closeContext = () => {
      binding.closeContext = undefined
      unbind()
    }
  }

  private bind(call: MemberReattach, sink: MemberCallSink, command: WorkforceCommand, deviceId: string) {
    const { executionId } = command
    this.release(executionId)
    this.orphans.delete(executionId)
    const binding: Binding = {
      controller:new AbortController(), sentInputs:new Set(command.inputs?.map(input => input.id)),
      call, callId: call.callId, memberId: call.member.id, deviceId, command:withoutInputs(command), sink,
      stopping: this.hub.stopping(deviceId, executionId), unsubscribe: () => {},
    }
    if (command.order && !binding.stopping) binding.closeGate = this.gate?.bind(call, binding.command, sink)
    this.bindings.set(executionId, binding)
    // Legacy recovery without a recorded delivery can settle, but cannot grant history access.
    if (call.deliveryId === command.deliveryId) this.bindContext(binding)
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
    this.watchRevocations()
    return binding
  }

  private watchRevocations() {
    this.unrevoke ??= this.hub.onRevoke(deviceId => this.revoked(deviceId))
  }

  private unwatchRevocations() {
    if (this.bindings.size || this.orphans.size) return
    this.unrevoke?.()
    this.unrevoke = undefined
  }

  /** Removing a device is the owner giving up on it: its calls settle now instead of waiting for a receipt. */
  private revoked(deviceId: string) {
    let failure: unknown
    for (const binding of [...this.bindings.values()]) {
      if (binding.deviceId !== deviceId) continue
      // One group failing to save must not leave the device's other calls waiting forever.
      try { this.abandon(binding) } catch (error) { failure ??= error }
    }
    for (const [executionId, orphan] of [...this.orphans]) {
      if (orphan.deviceId !== deviceId || this.orphans.get(executionId) !== orphan) continue
      this.orphans.delete(executionId)
      try { orphan.sink.finished(orphan.callId, {...REMOVED_RESULT}) } catch (error) { failure ??= error }
    }
    this.unwatchRevocations()
    if (failure) throw failure
  }

  private abandon(binding: Binding) {
    const {callId, command, sink} = binding
    if (this.bindings.get(command.executionId) !== binding) return
    const admission = binding.admission
    binding.admission = undefined
    this.release(command.executionId)
    sink.finished(callId, {...REMOVED_RESULT})
    admission?.reject(new MemberInputError(REMOTE_DEVICE_REMOVED))
  }

  private checkConnection() {
    const status = this.hub.status()
    for (const binding of this.bindings.values()) {
      if (binding.stopping || binding.offline || this.device(binding.deviceId, status)?.online) continue
      binding.offline = true
      binding.sink.remoteState?.(binding.callId, 'unknown')
    }
  }

  private release(id: string) {
    const binding = this.bindings.get(id)
    binding?.controller.abort()
    binding?.unsubscribe()
    binding?.closeContext?.()
    binding?.closeGate?.()
    this.bindings.delete(id)
    if (!this.bindings.size) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    this.unwatchRevocations()
  }

  private receive(binding: Binding, event: WorkforceEvent) {
    const { callId, command, sink, memberId } = binding
    const { kind, deliveryId, text = '' } = event
    // A delivery receipt says nothing about progress or admission. While stopping, the hub only hands over
    // a turn end that reached the center before the stop: its reply is kept, everything else waits for the receipt.
    const beforeStop = binding.stopping && kind === 'finished' && deliveryId === command.deliveryId
    if (kind === 'received' || binding.stopping && kind !== 'stopped' && !beforeStop) return
    const steer = deliveryId.startsWith(command.executionId + ':steer-')
    if (steer && (kind === 'accepted' || kind === 'rejected' || kind === 'unknown')) {
      // A node's unknown is final: the scheduler must neither queue these words again nor wait for them.
      sink.recoveredSteer?.(memberId, deliveryId.slice(command.executionId.length + 1), kind === 'accepted' ? 'steered' : kind)
      if (kind !== 'unknown') return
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
        binding.closeContext?.()
        const admission = binding.admission
        sink.finished(callId, {
          status: kind === 'stopped' ? 'cancelled' : kind === 'rejected' ? 'failed' : event.status ?? 'completed',
          text: kind === 'finished' ? text : '', toolCalls: event.toolCalls ?? 0,
          ...kind === 'finished' && !command.order?.planKey && event.files?.length && {remoteFiles:event.files},
          ...kind === 'finished' && !command.order?.planKey && event.deliveryIssues?.length && {deliveryIssues:event.deliveryIssues},
          ...command.order?.planKey && event.planUsage && {planUsage: event.planUsage},
          ...kind === 'rejected' && { detail: text || '工作节点未接收任务' },
          ...beforeStop && {beforeStop: true as const},
        })
        admission?.reject(new MemberInputError(kind === 'stopped' ? '工作已停止' : text || '节点未接收任务'))
        // A continuation may have been dispatched synchronously from finished().
        if (binding.command === command) this.release(command.executionId)
    }
  }

  async run(call: MemberCall, sink: MemberCallSink): Promise<void> {
    const { member, group, callId, deliveryId } = call
    const location = member.location
    if (!location || member.admin || !deliveryId || group.canStart?.() === false)
      throw new MemberInputError('工作节点需要有效的幕僚回合')
    if (call.performanceFile || (call.planKey && !call.workOrderId))
      throw new MemberInputError('节点无法接收这项计划任务')
    const executionId = groupCallKey(group, callId)
    let inputs: WorkforceInput[] | undefined
    if (call.inputAttachments?.length || call.readAttachments?.length) {
      if (this.preparing.has(executionId)) throw new MemberInputError('工作节点正在准备本回合材料')
      const controller = new AbortController()
      const {promise:ready,resolve} = Promise.withResolvers<void>()
      this.preparing.set(executionId,{controller,ready,sink})
      try {
        inputs = await this.exportInputs(call,location.deviceId,call,controller.signal)
        if (controller.signal.aborted || group.canStart?.() === false) throw new MemberInputError('工作节点回合已停止')
      } finally {
        this.preparing.delete(executionId)
        resolve()
      }
    }
    // 准备材料期间设备可能离线或被替换。只拦截首次派发，已认领回合仍由原节点回执结算。
    const device = this.device(location.deviceId)
    if (!device) throw new MemberInputError('工作节点已移除或更换，未派发本次任务')
    if (!device.online) throw new MemberInputError('工作节点离线，未派发本次任务，请在重连后重新点名')
    if (member.kind !== 'dsh' && (!device.coding || (member.kind !== 'codex' && member.kind !== 'claude-code')))
      throw new MemberInputError('工作节点不支持这项编程执行器，请更新节点插件')
    if (call.workOrderId && (!this.gate || !device.orders)) throw new MemberInputError('节点版本不支持工单')
    const command: WorkforceCommand = {
      ...member.kind !== 'dsh' && {executor:member.kind,
        ...member.codingModel && {model:{provider:member.kind, model:member.codingModel}},
        ...member.codingEffort && {effort:member.codingEffort}},
      ...member.kind === 'dsh' && {
        ...group.readContext && !call.planKey && {context:true},
        ...member.model && {model:member.model},
      },
      // Every model the roster gives a node member is the owner's choice for that device: the node refuses, never swaps.
      ...member.strictModel && (member.kind === 'dsh' ? member.model : member.codingModel || member.codingEffort) && {strict:true as const},
      ...inputs && {inputs}, executionId, deliveryId, kind: 'run', directory: location.directory, sessionKey: executionId,
      ...call.workOrderId && {order:this.gate!.snapshot(call)},
      identity: call.identity, text: call.prompt,
    }
    const binding = this.bind(call, sink, command, location.deviceId)
    try { this.hub.enqueue(location.deviceId, command) }
    catch (error) { this.release(executionId); throw error }
    binding.admission = Promise.withResolvers<void>()
    return binding.admission.promise
  }

  async reattach(call: MemberReattach, sink: MemberCallSink): Promise<MemberReattachResult> {
    const location = call.member.location
    if (!location) return false
    const executionId = groupCallKey(call.group, call.callId)
    // Nothing of this execution ever left the center (it was cut off while preparing): definitely not run.
    if (!this.hub.known(location.deviceId, executionId)) return 'absent'
    // The owner removed the device. No receipt can arrive any more.
    if (!this.device(location.deviceId)) return 'revoked'
    const command = this.hub.current(location.deviceId, executionId)
    // Stays unconfirmed. Only removing the device can still settle it.
    const orphan = () => {
      this.orphans.set(executionId, {callId: call.callId, deviceId: location.deviceId, sink})
      this.watchRevocations()
      return false
    }
    if (!command || (command.executor ?? 'dsh') !== call.member.kind || command.directory !== location.directory || (call.deliveryId && call.deliveryId !== command.deliveryId)) return orphan()
    if (command.order?.id !== call.workOrderId || command.order?.planKey !== call.planKey ||
        (command.order && (!this.gate || command.order.memberId !== call.member.id))) return orphan()
    const binding = this.bind(call, sink, command, location.deviceId)
    binding.offline = true
    sink.remoteState?.(call.callId, binding.stopping ? 'stopping' : 'unknown')
    return true
  }

  async continue(callId: string, text: string, group: GroupIdentity, deliveryId?: string): Promise<void> {
    const binding = this.bindings.get(groupCallKey(group, callId))
    if (!binding || binding.stopping || binding.command.order?.planKey || !deliveryId) throw new Error('工作节点回合无法续推')
    binding.closeContext?.()
    const command: WorkforceCommand = { ...binding.command, kind: 'continue', text, deliveryId }
    if (!binding.call.group.readContext) delete command.context
    if (command.order) {
      binding.closeGate?.()
      binding.closeGate = this.gate!.bind({...binding.call, deliveryId}, command, binding.sink)
    }
    try { this.hub.enqueue(binding.deviceId, command) }
    catch (error) { binding.closeGate?.(); throw error }
    binding.command = command
    this.bindContext(binding)
    binding.admission = Promise.withResolvers<void>()
    return binding.admission.promise
  }

  async steer(callId: string, words: MemberWords, group: GroupIdentity): Promise<MemberSteer> {
    const executionId = groupCallKey(group, callId)
    const pending = this.preparing.get(executionId)
    if (pending) await pending.ready
    const binding = this.bindings.get(executionId)
    if (!binding || binding.stopping || binding.command.order?.planKey) throw new MemberInputError('工作节点回合已结束或正在停止')
    const history = words.readAttachments?.filter(ref => !binding.sentInputs.has(ref.id))
    const inputs = words.inputAttachments?.length || history?.length
      ? await this.exportInputs(binding.call,binding.deviceId,{inputAttachments:words.inputAttachments,readAttachments:history},binding.controller.signal)
      : undefined
    if (this.bindings.get(executionId) !== binding || binding.stopping || binding.call.group.canStart?.() === false)
      throw new MemberInputError('工作节点回合已结束或正在停止')
    // An order may have been withdrawn or narrowed while the storage stream was open.
    if (inputs && !this.sameOrder(binding)) throw new MemberInputError('工单权限已变化，请重新核对材料')
    try {
      const {context: _context, ...command} = binding.command
      this.hub.enqueue(binding.deviceId, { ...command, ...inputs && {inputs}, kind: 'steer', text: words.text, deliveryId: executionId + ':' + words.id })
      for (const input of inputs ?? []) binding.sentInputs.add(input.id)
    } catch {
      throw new MemberInputError('工作节点无法接收补充要求')
    }
    return 'pending'
  }

  cancel(callId: string, group: GroupIdentity): boolean {
    const executionId = groupCallKey(group, callId)
    const pending = this.preparing.get(executionId)
    if (pending && !pending.controller.signal.aborted) {
      pending.controller.abort()
      // No command left the center. A local stop is definitive.
      queueMicrotask(() => pending.sink.finished(callId,{status:'cancelled',text:'',toolCalls:0}))
      return true
    }
    const binding = this.bindings.get(executionId)
    if (!binding) return false
    binding.controller.abort()
    binding.stopping = true
    binding.closeContext?.()
    binding.closeGate?.()
    binding.closeGate = undefined
    try {
      const {context: _context, ...command} = binding.command
      this.hub.enqueue(binding.deviceId, { ...command, kind: 'stop', deliveryId: executionId + ':stop', text: '' })
    } catch {
      // A removed device can no longer acknowledge a stop: settle like a revocation (after the
      // scheduler has applied this cancel effect). Otherwise never infer success.
      if (!this.device(binding.deviceId)) queueMicrotask(() => this.abandon(binding))
      else binding.sink.remoteState?.(callId, 'stopping')
    }
    return true
  }

  dispose() {
    for (const pending of this.preparing.values()) pending.controller.abort()
    this.orphans.clear()
    for (const id of this.bindings.keys()) this.release(id)
    this.unwatchRevocations()
  }
}
