import { describe, expect, it, vi } from 'vitest'
import { WorkforceRunner } from '../src/dsh/workforce-runner.ts'
import { GroupMemberSessions, type MemberCall, type MemberCallSink } from '../src/dsh/workspace-group-members.ts'
import type { WorkforceCommand, WorkforceEvent } from '../src/dsh/workforce-protocol.ts'

function setup(orders = false) {
  const close = vi.fn()
  const gate = {
    bind:vi.fn(() => close),
    snapshot:vi.fn((call: import('../src/dsh/workspace-group-members.ts').MemberReattach) => ({memberId:call.member.id,id:call.workOrderId!,permission:'ask' as const,planKey:call.planKey})),
  }
  const commands: WorkforceCommand[] = []
  const listeners = new Map<string, (e: WorkforceEvent) => void>()
  const ack = vi.fn()
  const runner = new WorkforceRunner({
    enqueue: (deviceId, command) => {
      expect(deviceId).toBe('pc')
      commands.push(command)
    },
    current: (_, execution) => commands.findLast(row => row.executionId === execution && ['run','continue'].includes(row.kind)),
    stopping: (_, execution) => commands.some(row => row.executionId === execution && row.kind === 'stop'),
    subscribe: (_, id, listener) => {
      listeners.set(id, listener)
      return () => { listeners.delete(id) }
    },
    status: () => ({device:{deviceId:'pc',name:'工作电脑',online:true,orders}}), ack,
  }, orders ? gate : undefined)
  const call: MemberCall = {
    callId:'c1', deliveryId:'a', member:{kind:'dsh', id:'m', name:'后端', location:{deviceId:'pc',directory:'D:\\src'}},
    group:{scope:'brain',workspaceId:'w',groupId:'g',workspaceName:'测试', title:'群', workDir:'/center', commandsPath:'/private',
      sessions:new GroupMemberSessions('/private')}, identity:'身份', prompt:'问题',
  }
  const sink = {stepped:vi.fn(), tool:vi.fn(), touched:vi.fn(), approval:vi.fn(), finished:vi.fn(),
    recoveredSteer:vi.fn(), remoteState:vi.fn()} satisfies MemberCallSink
  const send = ({executionId,deliveryId}:WorkforceCommand, kind:WorkforceEvent['kind'],text?:string,planUsage?:WorkforceEvent['planUsage']) =>
    listeners.get(executionId)?.({executionId,deliveryId,kind,text,planUsage,eventId:crypto.randomUUID()})
  return {commands, runner, call, sink, send, ack, close, gate}
}

describe('中心工作节点代理', () => {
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
    send(commands[2]!,'finished','迟到')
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
