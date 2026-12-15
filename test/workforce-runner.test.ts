import { describe, expect, it, vi } from 'vitest'
import { WorkforceRunner } from '../src/dsh/workforce-runner.ts'
import { GroupMemberSessions, type MemberCall, type MemberCallSink } from '../src/dsh/workspace-group-members.ts'
import type { WorkforceCommand, WorkforceEvent, WorkforceContextQuery, WorkforceContextPage } from '../src/dsh/workforce-protocol.ts'

function setup(orders = false, attachments?: ConstructorParameters<typeof WorkforceRunner>[2], files = !!attachments, multi = false) {
  const close = vi.fn()
  const gate = {
    bind:vi.fn(() => close),
    snapshot:vi.fn((call: import('../src/dsh/workspace-group-members.ts').MemberReattach) => ({memberId:call.member.id,id:call.workOrderId!,permission:'ask' as const,planKey:call.planKey})),
  }
  const commands: WorkforceCommand[] = []
  const listeners = new Map<string, (e: WorkforceEvent) => void>()
  type Reader = (query: WorkforceContextQuery) => WorkforceContextPage
  const contexts = new Map<string, Reader>()
  const bindContext = vi.fn((execution: string, delivery: string, read: Reader) => {
    const key = execution + '/' + delivery
    contexts.set(key,read)
    return () => { if (contexts.get(key) === read) contexts.delete(key) }
  })
  const ack = vi.fn()
  const device = {deviceId:'pc',name:'工作电脑',online:true,orders,files,coding:false}
  const first = {...device,deviceId:'other',coding:true}
  const revocations = new Set<(deviceId: string) => void>()
  const state = {removed:false}
  const runner = new WorkforceRunner({
    bindContext,
    enqueue: (deviceId, command) => {
      expect(deviceId).toBe('pc')
      if (state.removed) throw Error('工作节点尚未确认或已移除')
      commands.push(command)
    },
    known: (_, execution) => commands.some(row => row.executionId === execution),
    onRevoke: listener => { revocations.add(listener); return () => { revocations.delete(listener) } },
    current: (_, execution) => commands.findLast(row => row.executionId === execution && ['run','continue'].includes(row.kind)),
    stopping: (_, execution) => commands.some(row => row.executionId === execution && row.kind === 'stop'),
    subscribe: (_, id, listener) => {
      listeners.set(id, listener)
      return () => { listeners.delete(id) }
    },
    status: () => state.removed ? {} : multi ? {device:first,devices:[first,device]} : {device}, ack,
  }, orders ? gate : undefined, attachments)
  const call: MemberCall = {
    callId:'c1', deliveryId:'a', member:{kind:'dsh', id:'m', name:'后端', location:{deviceId:'pc',directory:'D:\\src'}},
    group:{scope:'brain',workspaceId:'w',groupId:'g',workspaceName:'测试', title:'群', workDir:'/center', commandsPath:'/private',
      sessions:new GroupMemberSessions('/private')}, identity:'身份', prompt:'问题',
  }
  const sink = {stepped:vi.fn(), tool:vi.fn(), touched:vi.fn(), approval:vi.fn(), finished:vi.fn(),
    recoveredSteer:vi.fn(), remoteState:vi.fn()} satisfies MemberCallSink
  const send = ({executionId,deliveryId}:WorkforceCommand, kind:WorkforceEvent['kind'],text?:string,planUsage?:WorkforceEvent['planUsage']) =>
    listeners.get(executionId)?.({executionId,deliveryId,kind,text,planUsage,eventId:crypto.randomUUID()})
  /** Simulates WorkforceHub.revoke: the device leaves the list, then subscribers are told. */
  const revoke = () => {
    state.removed = true
    for (const listener of [...revocations]) listener('pc')
  }
  return {device, commands, runner, call, sink, send, ack, close, gate, listeners, contexts, bindContext, revoke, revocations, state}
}

const REMOVED = '工作节点已移除，这一回合的结果无法确认'

describe('工作节点的确定出口', () => {
  it('重启时中心从未投递的回合为 absent，设备已移除为 revoked，有记录但对不上仍为 false', async () => {
    const {runner,call,sink,commands,send,revoke} = setup()
    expect(await runner.reattach(call,sink)).toBe('absent')
    const first = runner.run(call,sink)
    send(commands[0]!,'accepted')
    await first
    runner.dispose()
    expect(await runner.reattach({...call,deliveryId:'different'},sink)).toBe(false)
    revoke()
    expect(await runner.reattach(call,sink)).toBe('revoked')
    expect(sink.remoteState).not.toHaveBeenCalled()
    runner.dispose()
  })

  it('撤销设备时结算进行中和待接收的回合并带说明，释放监听，迟到回执不再计入', async () => {
    const {runner,call,sink,commands,send,revoke,revocations,listeners} = setup()
    const started = runner.run(call,sink)
    send(commands[0]!,'accepted')
    await started
    const pending = runner.run({...call,callId:'c2',deliveryId:'b',group:{...call.group,groupId:'g2'}},sink)
    expect(revocations.size).toBe(1)
    revoke()
    await expect(pending).rejects.toThrow(REMOVED)
    expect(sink.finished).toHaveBeenCalledTimes(2)
    expect(sink.finished).toHaveBeenCalledWith('c1',expect.objectContaining({status:'failed',abandoned:true,detail:REMOVED}))
    expect(sink.finished).toHaveBeenCalledWith('c2',expect.objectContaining({status:'failed',abandoned:true,detail:REMOVED}))
    expect(listeners.size).toBe(0)
    expect(revocations.size).toBe(0)
    send(commands[0]!,'finished','迟到')
    expect(sink.finished).toHaveBeenCalledTimes(2)
    expect(runner.cancel('c1',call.group)).toBe(false)
  })

  it('重启后对不上投递的回合仍未确认，撤销设备时一并结算并释放监听', async () => {
    const {runner,call,sink,commands,send,revoke,revocations} = setup()
    const first = runner.run(call,sink)
    send(commands[0]!,'accepted')
    await first
    runner.dispose()
    expect(revocations.size).toBe(0)
    expect(await runner.reattach({...call,deliveryId:'different'},sink)).toBe(false)
    expect(revocations.size).toBe(1)
    expect(sink.finished).not.toHaveBeenCalled()
    revoke()
    expect(sink.finished).toHaveBeenCalledTimes(1)
    expect(sink.finished).toHaveBeenCalledWith('c1',expect.objectContaining({status:'failed',abandoned:true,detail:REMOVED}))
    expect(revocations.size).toBe(0)
    runner.dispose()
  })

  it('叫停时设备已被撤销，直接结算而不停在尚未确认停止', async () => {
    const {runner,call,sink,commands,send,state} = setup()
    const started = runner.run(call,sink)
    send(commands[0]!,'accepted')
    await started
    // 撤销通知尚未送达（例如中心刚重启接回）：叫停入队失败，设备也已不在列表里。
    state.removed = true
    expect(runner.cancel('c1',call.group)).toBe(true)
    expect(sink.finished).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(sink.remoteState).not.toHaveBeenCalledWith('c1','stopping')
    expect(sink.finished).toHaveBeenCalledWith('c1',expect.objectContaining({status:'failed',abandoned:true,detail:REMOVED}))
    expect(runner.cancel('c1',call.group)).toBe(false)
  })
})

describe('中心工作节点代理', () => {
  it.each(['codex','claude-code'] as const)('按指定设备确认 %s 能力，换卡后原回合不换执行器', async kind => {
    const {runner,call,sink,send,device,commands,contexts} = setup(true,undefined,false,true)
    call.member.kind = kind
    call.member.model = {provider:'test',model:'only-dsh'}
    call.group.readContext = () => ({messages:[]})
    await expect(runner.run(call,sink)).rejects.toThrow('编程执行器')
    expect(commands).toHaveLength(0)
    device.coding = true
    const started = runner.run(call,sink)
    expect(commands[0]).toMatchObject({executor:kind,kind:'run'})
    expect(commands[0]).not.toHaveProperty('model')
    expect(commands[0]).not.toHaveProperty('context')
    expect(contexts.size).toBe(0)
    send(commands[0]!,'accepted')
    await started
    runner.dispose()
    expect(await runner.reattach({...call,member:{...call.member,kind:'dsh'}},sink)).toBe(false)
    expect(await runner.reattach(call,sink)).toBe(true)
    await runner.steer(call.callId,{id:'steer-2',text:'再核对'},call.group)
    const continued = runner.continue(call.callId,'继续',call.group,'next')
    send(commands[2]!,'accepted')
    await continued
    runner.cancel(call.callId,call.group)
    expect(commands.map(row => row.kind)).toEqual(['run','steer','continue','stop'])
    expect(commands.every(row=>row.executor===kind)).toBe(true)
    runner.dispose()
  })

  it('节点的收到回执不算进度、接纳或恢复在线', async () => {
    const {runner,call,sink,send,commands} = setup()
    const started = runner.run(call,sink)
    let admitted = false
    void started.then(() => { admitted = true })
    send(commands[0]!,'received')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(admitted).toBe(false)
    expect(sink.touched).not.toHaveBeenCalled()
    expect(sink.remoteState).not.toHaveBeenCalled()
    expect(sink.finished).not.toHaveBeenCalled()
    send(commands[0]!,'accepted')
    await started
    expect(sink.touched).toHaveBeenCalledTimes(1)
    await runner.steer(call.callId,{id:'steer-1',text:'补充'},call.group)
    send(commands[1]!,'received')
    expect(sink.recoveredSteer).not.toHaveBeenCalled()
    expect(sink.touched).toHaveBeenCalledTimes(1)
    runner.dispose()
  })

  it('插话的最终结论为不明时告知调度器，随后的结束事件照常结算', async () => {
    const {runner,call,sink,send,commands} = setup()
    const started = runner.run(call,sink)
    send(commands[0]!,'accepted')
    await started
    expect(await runner.steer(call.callId,{id:'steer-7',text:'只读'},call.group)).toBe('pending')
    send(commands[1]!,'received')
    send(commands[1]!,'unknown')
    expect(sink.recoveredSteer).toHaveBeenCalledWith('m','steer-7','unknown')
    send(commands[0]!,'finished','核对完成')
    expect(sink.finished).toHaveBeenCalledWith('c1',expect.objectContaining({status:'completed',text:'核对完成'}))
    expect(sink.finished.mock.calls[0]![1]).not.toHaveProperty('beforeStop')
    expect(commands.map(row => row.kind)).toEqual(['run','steer'])
    runner.dispose()
  })

  it('叫停时中心已收到的结束事件带回话和交付文件结算，只结算一次', async () => {
    const {runner,call,sink,send,commands,listeners} = setup()
    const started = runner.run(call,sink)
    send(commands[0]!,'accepted')
    await started
    runner.cancel(call.callId,call.group)
    const files = [{name:'报告',path:'report.md',sha256:'x',data:'YQ=='}]
    listeners.get(commands[0]!.executionId)?.({executionId:commands[0]!.executionId,deliveryId:'a',eventId:'held',kind:'finished',
      status:'completed',text:'已查完，见报告',files,deliveryIssues:['第二份文件无法读取']})
    expect(sink.finished).toHaveBeenCalledTimes(1)
    expect(sink.finished).toHaveBeenCalledWith('c1',expect.objectContaining({status:'completed',text:'已查完，见报告',
      remoteFiles:files,deliveryIssues:['第二份文件无法读取'],beforeStop:true}))
    send(commands[1]!,'stopped')
    expect(sink.finished).toHaveBeenCalledTimes(1)
    expect(listeners.size).toBe(0)
    runner.dispose()
  })

  it('一个节点在线不覆盖另一个设备的离线状态', async () => {
    vi.useFakeTimers()
    const {runner,call,sink,send,device,commands} = setup(false,undefined,false,true)
    try {
      const started = runner.run(call,sink)
      send(commands[0]!,'accepted')
      await started
      device.online = false
      vi.advanceTimersByTime(2000)
      expect(sink.remoteState).toHaveBeenCalledWith(call.callId,'unknown')
    } finally { runner.dispose(); vi.useRealTimers() }
  })

  it('已接回合断线只标一次未知，恢复心跳不重派，等原回合回执再恢复', async () => {
    vi.useFakeTimers()
    const {runner,device,commands,call,sink,send} = setup()
    try {
      const first = runner.run(call,sink)
      send(commands[0]!,'accepted')
      await first
      device.online = false
      vi.advanceTimersByTime(4000)
      expect(sink.remoteState).toHaveBeenLastCalledWith('c1','unknown')
      device.online = true
      vi.advanceTimersByTime(4000)
      expect(sink.remoteState).toHaveBeenCalledTimes(1)
      expect(commands).toHaveLength(1)
      send(commands[0]!,'touched')
      expect(sink.remoteState).toHaveBeenLastCalledWith('c1','online')
      send(commands[0]!,'finished','完成')
      expect(sink.finished).toHaveBeenCalledTimes(1)
    } finally {
      runner.dispose()
      vi.useRealTimers()
    }
  })

  it('按群版本路由，续推和插话独立编号，位置编辑不改变本轮去向',async () => {
    const {commands,runner,call,sink,send} = setup()
    const first = runner.run(call,sink)
    const other = runner.run({...call,deliveryId:'b',group:{...call.group,traceId:'next'}},sink)
    expect(commands[0]!.executionId).not.toBe(commands[1]!.executionId)
    expect(JSON.stringify(commands)).not.toMatch(/private|center|sessions/)
    send(commands[0]!,'accepted')
    send(commands[1]!,'accepted')
    await Promise.all([first,other])
    call.member.location = {deviceId:'new',directory:'/elsewhere'}
    let next: Promise<void> | undefined
    sink.finished.mockImplementationOnce(() => { next = runner.continue('c1','继续',call.group,'c') })
    send(commands[0]!,'finished')
    send(commands[0]!,'finished','迟到')
    expect(sink.finished).toHaveBeenCalledTimes(1)
    send(commands[2]!,'accepted')
    await next
    expect(await runner.steer('c1',{id:'steer-12',text:'补充'},call.group)).toBe('pending')
    send(commands[3]!,'accepted')
    expect(sink.recoveredSteer).toHaveBeenCalledWith('m','steer-12','steered')
    runner.cancel('c1',call.group)
    send(commands[2]!,'stepped','迟到的进度')
    send(commands[3]!,'rejected')
    expect(sink.stepped).not.toHaveBeenCalled()
    expect(sink.recoveredSteer).toHaveBeenCalledTimes(1)
    expect(sink.finished).toHaveBeenCalledTimes(1)
    send(commands[4]!,'stopped')
    expect(sink.finished).toHaveBeenLastCalledWith('c1',expect.objectContaining({status:'cancelled'}))
    expect(commands.every(c=>c.directory === 'D:\\src')).toBe(true)
    expect(new Set(commands.map(c=>c.deliveryId)).size).toBe(5)
    runner.dispose()
  })

  it('重启只接回相同投递，未确认不重做，持久化之后再消费节点回执',async () => {
    const {commands,runner,call,sink,send,ack} = setup()
    const first = runner.run(call,sink)
    send(commands[0]!,'accepted')
    await first
    runner.dispose()
    expect(await runner.reattach({...call,deliveryId:'different'},sink)).toBe(false)
    const after: Array<() => void> = []
    expect(await runner.reattach(call,{...sink,afterPersist:fn=>after.push(fn)})).toBe(true)
    send(commands[0]!,'unknown')
    expect(sink.remoteState).toHaveBeenLastCalledWith('c1','unknown')
    expect(commands).toHaveLength(1)
    send(commands[0]!,'finished','恢复')
    expect(sink.finished).not.toHaveBeenCalled()
    expect(ack).toHaveBeenCalledTimes(1)
    after.forEach(fn=>fn())
    expect(sink.finished).toHaveBeenCalledWith('c1', expect.objectContaining({text:'恢复'}))
    expect(ack).toHaveBeenCalledTimes(3)
    runner.dispose()
  })

  it('旧节点无法接收工单，未接收的投递不标已读',async () => {
    const {commands,runner,call,sink,send} = setup()
    await expect(runner.run({...call,workOrderId:'order'},sink)).rejects.toThrow()
    expect(commands).toHaveLength(0)
    const sent = runner.run(call,sink)
    send(commands[0]!,'rejected','目录不存在')
    await expect(sent).rejects.toThrow('目录不存在')
    runner.dispose()
  })
})


it('计划步骤的用量仅结算给原工单与原尝试，不能通过续推绕过预算', async () => {
  const {runner,call,sink,commands,send,gate,close} = setup(true)
  const task = {...call,workOrderId:'order',planKey:'attempt'}
  const sent = runner.run(task,sink)
  send(commands[0]!,'accepted')
  await sent
  expect(commands[0]?.order).toMatchObject({memberId:'m',id:'order',permission:'ask',planKey:'attempt'})
  await expect(runner.continue(call.callId,'再来',call.group,'b')).rejects.toThrow()
  runner.dispose()
  expect(close).toHaveBeenCalledTimes(1)
  expect(await runner.reattach({...task,planKey:'other'},sink)).toBe(false)
  expect(await runner.reattach({...task,workOrderId:'other'},sink)).toBe(false)
  expect(await runner.reattach(task,sink)).toBe(true)
  expect(gate.snapshot).toHaveBeenCalledTimes(1)
  expect(gate.bind).toHaveBeenCalledTimes(2)
  send(commands[0]!,'finished','节点分析',{tools:1,calls:2})
  expect(sink.finished).toHaveBeenCalledWith('c1',expect.objectContaining({planUsage:{tools:1,calls:2}}))
  expect(close).toHaveBeenCalledTimes(2)
  runner.dispose()
})

it('续推重新绑定审批，叫停即关闭命令把关',async () => {
  const {runner,call,sink,commands,send,gate,close} = setup(true)
  const sent = runner.run({...call,workOrderId:'order'},sink)
  send(commands[0]!,'accepted')
  await sent
  const resumed = runner.continue(call.callId,'继续',call.group,'b')
  send(commands[1]!,'accepted')
  await resumed
  expect(gate.bind).toHaveBeenLastCalledWith(expect.objectContaining({deliveryId:'b'}),commands[1],sink)
  expect(close).toHaveBeenCalledTimes(1)
  runner.cancel(call.callId,call.group)
  expect(close).toHaveBeenCalledTimes(2)
  send(commands[2]!,'stopped')
  runner.dispose()
})

describe('工作节点材料的投递范围', () => {
  const file = {id:'a',name:'原件.txt',kind:'file' as const,bytes:1}
  const input = {...file,data:'YQ==',sha256:'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb'}
  it('普通点名准备材料时设备离线或更换，拒绝派发且不留监听', async () => {
    const workforceInputs = vi.fn(async () => [input])
    const {runner,device,commands,call,sink,listeners} = setup(false,{workforceInputs})
    const first = runner.run({...call,inputAttachments:[file]},sink)
    device.online = false
    await expect(first).rejects.toThrow('离线')
    expect(workforceInputs).toHaveBeenCalledOnce()
    device.online = true
    device.deviceId = 'other'
    await expect(runner.run(call,sink)).rejects.toThrow('更换')
    expect(commands).toHaveLength(0)
    expect(listeners.size).toBe(0)
    runner.dispose()
  })

  it('只随首次投递和本次补充发送材料，续推不重复，只有最终回执带回交付', async () => {
    const workforceInputs = vi.fn(async () => [input])
    const {runner,commands,call,sink,send,listeners} = setup(true,{workforceInputs})
    const first = runner.run({...call,workOrderId:'order',inputAttachments:[file]},sink)
    const more = runner.steer(call.callId,{id:'steer-1',text:'补充',readAttachments:[file]},call.group)
    expect(await more).toBe('pending')
    expect(workforceInputs).toHaveBeenCalledWith('brain',{workspaceId:'w',sessionId:'g',workOrderId:'order'},[file],[],expect.any(AbortSignal))
    expect(commands[0]?.inputs).toEqual([input])
    expect(commands[1]?.inputs).toBeUndefined()
    send(commands[0]!,'accepted')
    await first
    const second = {...input,id:'b'}
    workforceInputs.mockResolvedValueOnce([second])
    await runner.steer(call.callId,{id:'steer-2',text:'要求',inputAttachments:[{...file,id:'b'}]},call.group)
    expect(commands[2]?.inputs).toEqual([second])
    const resumed = runner.continue(call.callId,'继续',call.group,'next')
    expect(commands[3]?.inputs).toBeUndefined()
    send(commands[3]!,'accepted')
    await resumed
    const output = {name:'交付.txt',path:'out/report.txt',data:input.data,sha256:input.sha256}
    const {executionId,deliveryId} = commands[3]!
    listeners.get(executionId)!({eventId:'done',executionId,deliveryId,kind:'finished',text:'已完成',files:[output],deliveryIssues:['另有材料过大']})
    expect(sink.finished).toHaveBeenCalledWith(call.callId,expect.objectContaining({remoteFiles:[output],deliveryIssues:['另有材料过大']}))
    runner.dispose()
  })

  it('工单权限变更后不向旧回合传输新增材料', async () => {
    const {runner,call,sink,gate,commands,send} = setup(true,{workforceInputs:async () => [input]})
    const started = runner.run({...call,workOrderId:'order'},sink)
    send(commands[0]!,'accepted')
    await started
    gate.snapshot.mockImplementationOnce(() => ({id:'order',memberId:'m',permission:'ask',planKey:undefined,revision:2}))
    await expect(runner.steer(call.callId,{id:'steer-1',text:'新增材料',inputAttachments:[file]},call.group)).rejects.toThrow('工单权限')
    gate.snapshot.mockImplementationOnce(() => {throw new Error('工单已撤销')})
    await expect(runner.steer(call.callId,{id:'steer-2',text:'撤销后',inputAttachments:[file]},call.group)).rejects.toThrow('工单权限')
    expect(commands).toHaveLength(1)
    runner.dispose()
  })

  it('旧节点和计划拒绝附件，准备材料时叫停不向节点投递',async () => {
    const {promise,resolve} = Promise.withResolvers<(typeof input)[]>()
    const workforceInputs = vi.fn(() => promise)
    const old = setup(true,{workforceInputs},false)
    await expect(old.runner.run({...old.call,inputAttachments:[file]},old.sink)).rejects.toThrow('暂不支持')
    expect(old.commands).toHaveLength(0)
    const {runner,call,sink,commands} = setup(true,{workforceInputs})
    await expect(runner.run({...call,workOrderId:'order',planKey:'step',inputAttachments:[file]},sink)).rejects.toThrow('不支持附件')
    expect(workforceInputs).not.toHaveBeenCalled()
    const sent = runner.run({...call,inputAttachments:[file]},sink)
    runner.cancel(call.callId,call.group)
    resolve([input])
    await expect(sent).rejects.toThrow()
    expect(commands).toHaveLength(0)
    expect(sink.finished).toHaveBeenCalledWith(call.callId,expect.objectContaining({status:'cancelled'}))
    runner.dispose()
  })

  it('材料读取完成前撤权，或补充期间叫停，都不得泄露字节或宿主路径',async () => {
    let allowed = true
    const workforceInputs = vi.fn(async () => [input])
    const {runner,call,sink,commands,send} = setup(true,{workforceInputs})
    call.group.canStart = () => allowed
    const sent = runner.run({...call,inputAttachments:[file]},sink)
    allowed = false
    await expect(sent).rejects.toThrow('授权')
    allowed = true
    workforceInputs.mockRejectedValueOnce(Error('/host/private-error'))
    await expect(runner.run({...call,inputAttachments:[file]},sink)).rejects.toThrow('未能读取')
    expect(commands).toHaveLength(0)
    const started = runner.run({...call,inputAttachments:[file]},sink)
    await vi.waitFor(() => expect(commands).toHaveLength(1))
    send(commands[0]!,'accepted')
    await started
    const steered = runner.steer(call.callId,{id:'steer-1',text:'新材料',inputAttachments:[file]},call.group)
    runner.cancel(call.callId,call.group)
    await expect(steered).rejects.toThrow()
    expect(commands.map(row => row.kind)).toEqual(['run','stop'])
    expect(commands[1]?.inputs).toBeUndefined()
    runner.dispose()
  })
})

describe('按投递授权工作节点查阅群背景', () => {
  it('查询不写入投递，补充沿用当前投递，续推前失效，结束后解绑', async () => {
    const {runner, call, sink, commands, send, contexts} = setup()
    const page = {messages:[{seq:4,author:'主人',text:'仅供查询的材料'}]}
    const read = call.group.readContext = vi.fn(() => page)
    const first = runner.run(call,sink)
    const command = commands[0]!
    const old = contexts.get(command.executionId+'/a')!
    expect(command.context).toBe(true)
    expect(read).not.toHaveBeenCalled()
    send(command,'accepted')
    await first
    const params = {query:'关键词',before:8,limit:2}
    expect(old(params)).toBe(page)
    expect(read).toHaveBeenCalledWith(params)
    await runner.steer(call.callId,{id:'steer-1',text:'另加要求'},call.group)
    expect(commands[1]).not.toHaveProperty('context')
    expect(contexts.size).toBe(1)
    let next: Promise<void> | undefined
    sink.finished.mockImplementationOnce(() => {
      expect(contexts.size).toBe(0)
      expect(() => old({})).toThrow()
      next = runner.continue(call.callId,'继续',call.group,'b')
    })
    send(command,'finished')
    expect(commands[2]?.context).toBe(true)
    send(commands[2]!,'accepted')
    await next
    expect(() => old({})).toThrow()
    const resumed = contexts.get(command.executionId+'/b')!
    expect(resumed({})).toBe(page)
    expect(JSON.stringify(commands)).not.toMatch(/仅供查询的材料|关键词|readContext/)
    send(commands[2]!,'finished')
    expect(contexts.size).toBe(0)
    expect(() => resumed({})).toThrow()
    runner.dispose()
  })

  it('恢复时只接原投递，撤权与叫停立即拒绝，等待停止回执期间不开放', async () => {
    const {runner, call, sink, commands, send, contexts} = setup()
    const read = call.group.readContext = vi.fn(() => ({messages:[]}))
    let live = true
    call.group.canStart = () => live
    const first = runner.run(call,sink)
    const command = commands[0]!
    send(command,'accepted')
    await first
    const old = contexts.get(command.executionId+'/a')!
    runner.dispose()
    expect(contexts.size).toBe(0)
    expect(await runner.reattach({...call,deliveryId:'other'},sink)).toBe(false)
    expect(await runner.reattach({...call,deliveryId:undefined},sink)).toBe(true)
    expect(contexts.size).toBe(0)
    expect(await runner.reattach(call,sink)).toBe(true)
    expect(() => old({})).toThrow()
    const restored = contexts.get(command.executionId+'/a')!
    expect(restored({})).toEqual({messages:[]})
    live = false
    expect(() => restored({})).toThrow()
    live = true
    runner.cancel(call.callId,call.group)
    expect(commands[1]).not.toHaveProperty('context')
    expect(contexts.size).toBe(0)
    expect(() => restored({})).toThrow()
    runner.dispose()
    expect(await runner.reattach(call,sink)).toBe(true)
    expect(contexts.size).toBe(0)
    expect(read).toHaveBeenCalledTimes(1)
    runner.dispose()
  })

  it('每次读取核对原工单快照，重启后也不允许越过权限修订', async () => {
    const {runner, call, sink, commands, send, gate, contexts} = setup(true)
    call.workOrderId = 'order'
    const read = call.group.readContext = vi.fn(() => ({messages:[]}))
    const first = runner.run(call,sink)
    const command = commands[0]!
    send(command,'accepted')
    await first
    const query = contexts.get(command.executionId+'/a')!
    expect(query({})).toEqual({messages:[]})
    gate.snapshot.mockImplementationOnce(() => {throw new Error('/private')})
    expect(() => query({})).toThrow('授权已变化')
    gate.snapshot.mockImplementation(() => ({id:'order',memberId:'m',permission:'ask',planKey:undefined,revision:2}))
    expect(() => query({})).toThrow()
    runner.dispose()
    expect(await runner.reattach(call,sink)).toBe(true)
    expect(() => contexts.get(command.executionId+'/a')!({})).toThrow()
    expect(read).toHaveBeenCalledTimes(1)
    runner.dispose()
  })

  it('计划和未授权的历史投递不获得读取能力，拒收后释放权限', async () => {
    const {runner, call, sink, commands, send, contexts, bindContext} = setup(true)
    const old = runner.run(call,sink)
    send(commands[0]!,'accepted')
    await old
    runner.dispose()
    call.group.readContext = () => ({messages:[]})
    expect(await runner.reattach(call,sink)).toBe(true)
    const plan = runner.run({...call,callId:'step',deliveryId:'step',workOrderId:'order',planKey:'key'},sink)
    send(commands[1]!,'accepted')
    await plan
    expect(bindContext).not.toHaveBeenCalled()
    expect(commands.every(command => !command.context)).toBe(true)
    const rejected = runner.run({...call,callId:'other',deliveryId:'b'},sink)
    expect(contexts.size).toBe(1)
    send(commands[2]!,'rejected')
    await expect(rejected).rejects.toThrow()
    expect(contexts.size).toBe(0)
    runner.dispose()
  })
})

describe('按设备选定的模型随派工送达', () => {
  it('DSH 只带主人选定的模型并要求节点严格执行；编程工具带模型与深度；未选时都不带', async () => {
    const {runner,call,sink,commands,send,device} = setup()
    const dsh = runner.run({...call,member:{...call.member,model:{provider:'demo',model:'one',reasoningEffort:'high'},strictModel:true}},sink)
    expect(commands[0]).toMatchObject({model:{provider:'demo',model:'one',reasoningEffort:'high'},strict:true})
    expect(commands[0]).not.toHaveProperty('effort')
    send(commands[0]!,'accepted')
    await dsh
    device.coding = true
    const coding = runner.run({...call,callId:'c2',deliveryId:'b',member:{...call.member,kind:'codex',codingModel:'gpt-5.5',codingEffort:'high',strictModel:true}},sink)
    expect(commands[1]).toMatchObject({executor:'codex',model:{provider:'codex',model:'gpt-5.5'},effort:'high',strict:true})
    send(commands[1]!,'accepted')
    await coding
    const plain = runner.run({...call,callId:'c3',deliveryId:'c',member:{...call.member,kind:'claude-code'}},sink)
    for (const field of ['model','effort','strict']) expect(commands[2]).not.toHaveProperty(field)
    send(commands[2]!,'accepted')
    await plain
    runner.dispose()
  })
})
