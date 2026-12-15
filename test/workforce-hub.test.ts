import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { API_PREFIX } from '../src/dsh/http.ts'
import { MAX_GATE_REQUEST } from '../src/core/workforce-limits.ts'
import { request as httpRequest } from 'node:http'
import { WorkforceHub } from '../src/dsh/workforce-hub.ts'
import { workforceHeaders, type WorkforceCommand, type WorkforceEvent } from '../src/dsh/workforce-protocol.ts'

const command: WorkforceCommand = {
  kind:'run', executionId:'group:1', deliveryId:'run1', directory:'D:\\订单', sessionKey:'native1', identity:'后端工程师', text:'请只读检查订单',
}
const reply: WorkforceEvent = {executionId:'group:1', deliveryId:'run1', eventId:'e1', kind:'finished', status:'completed', text:'检查完成'}
const key = randomBytes(32).toString('base64url')
let home: string
let hub: WorkforceHub
let base: string
let server: ReturnType<typeof createServer>

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'workforce-hub-'))
  hub = new WorkforceHub(home)
  server = createServer((req,res) => hub.serve(req,res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('缺少测试端口')
  base = 'http://127.0.0.1:' + address.port + API_PREFIX + '/workforce/'
})
afterEach(() => {
  vi.restoreAllMocks()
  hub.dispose()
  server.close()
  server.closeAllConnections()
})

// A node sends its credential in headers as well. `headers` overrides them, e.g. to test a mismatch.
async function post(action: string, body: object, expected = 200, headers?: Record<string,string>) {
  const {deviceId, key} = body as {deviceId?: unknown; key?: unknown}
  const credential = typeof key === 'string' ? workforceHeaders(key, action === 'join' || typeof deviceId !== 'string' ? undefined : deviceId) : {}
  const response = await fetch(base + action, {
    method:'POST', headers:{'x-chief-request':'1','content-type':'application/json',...headers ?? credential}, body:JSON.stringify(body),
  })
  const data = await response.json()
  expect(response.status, JSON.stringify(data)).toBe(expected)
  return data
}

function invite() {
  const data = JSON.parse(Buffer.from(hub.invite('https://example.org/center/'), 'base64url').toString())
  expect(data.url).toBe('https://example.org/center')
  return {name:'工作电脑', code: data.code, key}
}

async function pair() {
  const {deviceId} = await post('join', invite())
  hub.confirm(deviceId)
  return {deviceId,key}
}

it('不接设备时不建库。一次配对只能绑定一把密钥，确认前无法拿到任务或上报', async () => {
  expect(hub.status()).toEqual({})
  expect(() => hub.invite('http://example.org')).toThrow('HTTPS')
  expect(readdirSync(home)).toEqual([])
  const stale = invite()
  const request = invite()
  await post('join', stale, 403)
  const {deviceId} = await post('join', request)
  expect(await post('join', request)).toEqual({deviceId})
  await post('join', {...request,key:randomBytes(32).toString('base64url')},403)
  expect(hub.status()).toEqual({pending:{deviceId,name:request.name}})
  expect(() => hub.confirm('stale')).toThrow()
  expect(() => hub.enqueue(deviceId, command)).toThrow()
  await post('event', {deviceId,key,event:reply}, 403)
  expect(() => invite()).toThrow('待确认')
  hub.confirm(deviceId)
  expect(() => hub.reject(deviceId)).toThrow('申请已变更')
  expect(() => invite()).not.toThrow()
  await post('poll', {deviceId,key:randomBytes(32).toString('base64url')},403)
  expect(hub.status().device?.online).toBe(false)
})

it('等待中的长轮询不占用其他请求，入队唤醒，撤销时重新鉴权', async () => {
  const auth = await pair()
  const poll = post('poll', auth)
  await vi.waitFor(() => expect(hub.status().device?.online).toBe(true))
  await post('missing', {},403)
  hub.enqueue(auth.deviceId,command)
  expect(await poll).toEqual({confirmed:true,commands:[command]})
  const waiting = post('poll',auth,403)
  await new Promise(resolve => server.once('request', resolve))
  hub.revoke(auth.deviceId)
  await waiting
  await post('event',{...auth,event:reply},403)
  hub.dispose()
  hub = new WorkforceHub(home)
  await post('poll', auth, 403)
  expect((await pair()).deviceId).not.toBe(auth.deviceId)
})

it('区分从未入队与已清空的投递，撤销后只在本进程通知订阅者', async () => {
  const auth = await pair()
  const other = vi.fn()
  const removed: string[] = []
  const off = hub.onRevoke(deviceId => removed.push(deviceId))
  hub.onRevoke(other)()
  expect(hub.known(auth.deviceId,command.executionId)).toBe(false)
  hub.enqueue(auth.deviceId,command)
  expect(hub.known(auth.deviceId,command.executionId)).toBe(true)
  expect(hub.known('elsewhere',command.executionId)).toBe(false)
  hub.revoke(auth.deviceId)
  expect(removed).toEqual([auth.deviceId])
  expect(other).not.toHaveBeenCalled()
  expect(hub.current(auth.deviceId,command.executionId)).toBeUndefined()
  expect(hub.known(auth.deviceId,command.executionId)).toBe(true)
  off()
  hub.dispose()
  hub = new WorkforceHub(home)
  expect(hub.known(auth.deviceId,command.executionId)).toBe(true)
  expect(hub.status().device).toBeUndefined()
})

it('投递重试保留原编号与内容，插话不能越过首次派活，重启只重放未记账的事件', async () => {
  const auth = await pair()
  const {deviceId} = auth
  hub.enqueue(deviceId,command)
  hub.enqueue(deviceId,{...command,text:'网络重试'})
  expect(() => hub.enqueue(deviceId,{...command,executionId:'other'})).toThrow()
  expect(() => hub.enqueue(deviceId,{...command,kind:'continue',deliveryId:'next',directory:'/different'})).toThrow()
  const steer: WorkforceCommand = {...command,kind:'steer',deliveryId:'s1',text:'记得看索引'}
  hub.enqueue(deviceId,steer)
  expect((await post('poll',auth)).commands).toEqual([command])
  expect(await post('event',{...auth,event:{...reply,executionId:'other'}},409)).toHaveProperty('code','workforce-event-rejected')
  expect(await post('event',{...auth,event:{...reply,kind:'bad'}},400)).toHaveProperty('code','workforce-event-rejected')
  const events: WorkforceEvent[] = []
  hub.subscribe(deviceId,command.executionId,event => events.push(event))
  await post('event',{...auth,event:{...reply,eventId:'t1',kind:'tool',args:'私有参数',text:'命令输出'}})
  expect(events[0]).not.toHaveProperty('args')
  expect(events[0]).not.toHaveProperty('text')
  expect((await post('poll',auth)).commands).toEqual([steer])
  await post('event',{...auth,event:{executionId:'group:1',deliveryId:'s1',eventId:'ok1',kind:'accepted'}})
  hub.ack('t1')
  hub.ack('ok1')
  await post('event',{...auth,event:reply})
  await post('event',{...auth,event:reply})
  await post('event',{...auth,event:{...reply,text:'冲突'}},409)
  expect(events).toHaveLength(3)
  hub.dispose()
  hub = new WorkforceHub(home)
  expect(hub.current(deviceId,command.executionId)).toEqual(command)
  expect(hub.status().device?.online).toBe(false)
  const replay: WorkforceEvent[] = []
  hub.subscribe(deviceId,command.executionId,event => replay.push(event))
  await Promise.resolve()
  expect(replay).toEqual([reply])
  hub.ack(reply.eventId)
  await post('event',{...auth,event:reply})
  expect(replay).toEqual([reply])
})

it('叫停抢在派活之前，断线和重启后也只送停止，关闭中的请求不会误报凭据失效', async () => {
  const auth = await pair()
  const stop: WorkforceCommand = {...command,kind:'stop',deliveryId:'stop1'}
  hub.enqueue(auth.deviceId,stop)
  hub.dispose()
  hub = new WorkforceHub(home)
  expect(hub.stopping(auth.deviceId,command.executionId)).toBe(true)
  expect(() => hub.enqueue(auth.deviceId,command)).toThrow()
  expect((await post('poll',auth)).commands).toEqual([stop])
  await post('event',{...auth,event:{...reply,kind:'stopped',deliveryId:'stop1'}})
  const waiting = post('poll',auth,503)
  await new Promise(resolve => server.once('request', resolve))
  hub.dispose()
  await waiting
})

it('先收到结束事件时，等插话对账后再投递结束。插话的最终结论为不明时放行结束，插话不再重派', async () => {
  const auth = await pair()
  const {deviceId} = auth
  const steer: WorkforceCommand = {...command,kind:'steer',deliveryId:'s1',text:'只检查索引'}
  hub.enqueue(deviceId,command)
  hub.enqueue(deviceId,steer)
  const received: string[] = []
  hub.subscribe(deviceId,command.executionId,event => received.push(event.kind))
  await post('event',{...auth,event:reply})
  expect(received).toEqual([])
  expect((await post('poll',auth)).commands).toEqual([steer])
  const unknown: WorkforceEvent = {executionId:command.executionId,deliveryId:steer.deliveryId,eventId:'unsure',kind:'unknown'}
  await post('event',{...auth,event:unknown})
  await Promise.resolve()
  // The node never reports this steer again: its end is released, the steer itself settles.
  expect(received).toEqual(['unknown','finished'])
  expect(hub.management().details).toMatchObject({pending:0})
  hub.dispose()
  hub = new WorkforceHub(home)
  const resume: string[] = []
  hub.subscribe(deviceId,command.executionId,event => resume.push(event.kind))
  const other = {...command,executionId:'other',deliveryId:'other'}
  hub.enqueue(deviceId,other)
  expect((await post('poll',auth)).commands).toEqual([other])
  expect(resume).toEqual(['unknown','finished'])
  // A late duplicate of the final verdict changes nothing.
  await post('event',{...auth,event:unknown})
  expect(resume).toEqual(['unknown','finished'])
  hub.dispose()
  hub = new WorkforceHub(home)
  const afterCrash: string[] = []
  hub.subscribe(deviceId,command.executionId,event => afterCrash.push(event.kind))
  await Promise.resolve()
  expect(afterCrash).toEqual(resume)
})

it('收尾后插话才报不明时放行被扣住的结束事件', async () => {
  const auth = await pair()
  const {deviceId} = auth
  hub.enqueue(deviceId,command)
  expect((await post('poll',auth)).commands).toEqual([command])
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'run1',eventId:'r-run',kind:'received'}})
  hub.enqueue(deviceId,{...command,kind:'steer',deliveryId:'s1',text:'只检查索引'})
  expect((await post('poll',auth)).commands.map((row: WorkforceCommand) => row.deliveryId)).toEqual(['s1'])
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'s1',eventId:'r-steer',kind:'received'}})
  const kinds: string[] = []
  hub.subscribe(deviceId,command.executionId,event => kinds.push(event.kind))
  await post('event',{...auth,event:reply})
  await Promise.resolve()
  expect(kinds).toEqual([])
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'s1',eventId:'s-unknown',kind:'unknown'}})
  await Promise.resolve()
  expect(kinds).toEqual(['unknown','finished'])
  expect(hub.management().details).toMatchObject({pending:0,stopping:0})
})

it('结束事件被扣住时叫停，已传回中心的回话和交付文件照常交给运行器，重启也只按原顺序重放', async () => {
  const auth = await pair()
  const {deviceId} = auth
  hub.enqueue(deviceId,command)
  expect((await post('poll',{...auth,files:true})).commands).toEqual([command])
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'run1',eventId:'r-run',kind:'received'}})
  hub.enqueue(deviceId,{...command,kind:'steer',deliveryId:'s1',text:'只检查索引'})
  expect((await post('poll',{...auth,files:true})).commands.map((row: WorkforceCommand) => row.deliveryId)).toEqual(['s1'])
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'s1',eventId:'r-steer',kind:'received'}})
  const finished: WorkforceEvent = {...reply,files:[note]}
  await post('event',{...auth,event:finished})
  const received: WorkforceEvent[] = []
  hub.subscribe(deviceId,command.executionId,event => received.push(event))
  await Promise.resolve()
  expect(received).toEqual([])
  hub.enqueue(deviceId,{...command,kind:'stop',deliveryId:'stop1'})
  await Promise.resolve()
  expect(received).toEqual([finished])
  // The steer's late verdict is no longer delivered after the stop.
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'s1',eventId:'late',kind:'accepted'}})
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'stop1',eventId:'st',kind:'stopped'}})
  await Promise.resolve()
  expect(received.map(event => event.kind)).toEqual(['finished','stopped'])
  hub.dispose()
  hub = new WorkforceHub(home)
  const replay: WorkforceEvent[] = []
  hub.subscribe(deviceId,command.executionId,event => replay.push(event))
  await Promise.resolve()
  expect(replay).toEqual(received)
  hub.ack(reply.eventId)
  hub.ack('st')
  hub.dispose()
  hub = new WorkforceHub(home)
  const acked: WorkforceEvent[] = []
  hub.subscribe(deviceId,command.executionId,event => acked.push(event))
  await Promise.resolve()
  expect(acked).toEqual([])
})

it('回合已凭叫停前的回话结算后，迟到的停止回执只留记录，不再交给运行器，也不保留任务正文', async () => {
  const auth = await pair()
  const {deviceId} = auth
  hub.enqueue(deviceId,command)
  expect((await post('poll',auth)).commands).toEqual([command])
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'run1',eventId:'r-run',kind:'received'}})
  hub.enqueue(deviceId,{...command,kind:'steer',deliveryId:'s1',text:'只检查索引'})
  expect((await post('poll',auth)).commands.map((row: WorkforceCommand) => row.deliveryId)).toEqual(['s1'])
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'s1',eventId:'r-steer',kind:'received'}})
  await post('event',{...auth,event:reply})
  const received: string[] = []
  hub.subscribe(deviceId,command.executionId,event => received.push(event.kind))
  hub.enqueue(deviceId,{...command,kind:'stop',deliveryId:'stop1'})
  await Promise.resolve()
  expect(received).toEqual(['finished'])
  // The runner records the reply and settles the turn.
  hub.ack(reply.eventId)
  expect((await post('poll',auth)).commands.map((row: WorkforceCommand) => row.kind)).toEqual(['stop'])
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'stop1',eventId:'st',kind:'stopped'}})
  await Promise.resolve()
  expect(received).toEqual(['finished'])
  expect(hub.management().details).toMatchObject({pending:0,stopping:0})
  // A duplicate receipt is still recognized, and the stopped execution cannot be dispatched again.
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'stop1',eventId:'st',kind:'stopped'}})
  expect(() => hub.enqueue(deviceId,{...command,kind:'continue',deliveryId:'again'})).toThrow()
  hub.dispose()
  const db = new DatabaseSync(join(home,'workforce-hub','hub.db'))
  expect(db.prepare('SELECT count(*) AS n FROM events WHERE payload IS NOT NULL').get()).toEqual({n:0})
  expect(db.prepare('SELECT count(*) AS n FROM deliveries WHERE payload IS NOT NULL').get()).toEqual({n:0})
  db.close()
  hub = new WorkforceHub(home)
  const replay: string[] = []
  hub.subscribe(deviceId,command.executionId,event => replay.push(event.kind))
  await Promise.resolve()
  expect(replay).toEqual([])
})

it('节点回执已收到后不再重发投递。插话收到后仍扣住结束事件，等真实结果再放行，回执不通知运行器', async () => {
  const auth = await pair()
  const {deviceId} = auth
  const kinds: string[] = []
  hub.subscribe(deviceId,command.executionId,event => kinds.push(event.kind))
  const start = Date.now()
  const later = (ms: number) => vi.spyOn(Date,'now').mockReturnValue(start + ms)
  hub.enqueue(deviceId,command)
  expect((await post('poll',auth)).commands).toEqual([command])
  const receipt = (deliveryId: string, eventId: string): WorkforceEvent =>
    ({executionId:command.executionId,deliveryId,eventId,kind:'received',text:'不应保留'})
  await post('event',{...auth,event:receipt('run1','r-run')})
  await post('event',{...auth,event:receipt('run1','r-run')})
  const steer: WorkforceCommand = {...command,kind:'steer',deliveryId:'s1',text:'只检查索引'}
  hub.enqueue(deviceId,steer)
  later(4000)
  // The run is not resent after its receipt, and no longer blocks the steer behind it.
  expect((await post('poll',auth)).commands).toEqual([steer])
  await post('event',{...auth,event:receipt('s1','r-steer')})
  await post('event',{...auth,event:reply})
  later(8000)
  const other = {...command,executionId:'other',deliveryId:'other'}
  hub.enqueue(deviceId,other)
  expect((await post('poll',auth)).commands).toEqual([other])
  expect(hub.management().details).toMatchObject({pending:2})
  await Promise.resolve()
  expect(kinds).toEqual([])
  await post('event',{...auth,event:{executionId:command.executionId,deliveryId:'s1',eventId:'s-ok',kind:'accepted'}})
  await Promise.resolve()
  expect(kinds).toEqual(['accepted','finished'])
  hub.dispose()
  hub = new WorkforceHub(home)
  const replay: string[] = []
  hub.subscribe(deviceId,command.executionId,event => replay.push(event.kind))
  await Promise.resolve()
  expect(replay).toEqual(['accepted','finished'])
  // A stop has no receipt of its own.
  hub.enqueue(deviceId,{...other,kind:'stop',deliveryId:'other-stop'})
  await post('event',{...auth,event:{...receipt('other-stop','r-stop'),executionId:'other'}},409)
})

it('停止请求覆盖尚未收到的结束事件，重启仍保留原回合直至收到停止回执', async () => {
  const auth = await pair()
  const {deviceId} = auth
  hub.enqueue(deviceId,command)
  const stop: WorkforceCommand = {...command,kind:'stop',deliveryId:'stop1'}
  hub.enqueue(deviceId,stop)
  await post('event',{...auth,event:reply})
  hub.dispose()
  hub = new WorkforceHub(home)
  const received: string[] = []
  hub.subscribe(deviceId,command.executionId,event => received.push(event.kind))
  expect(hub.current(deviceId,command.executionId)).toEqual(command)
  expect((await post('poll',auth)).commands).toEqual([stop])
  expect(received).toEqual([])
  await post('event',{...auth,event:{...reply,eventId:'stop-event',kind:'stopped',deliveryId:'stop1'}})
  expect(received).toEqual(['stopped'])
  hub.ack('stop-event')
  expect(hub.current(deviceId,command.executionId)).toBeUndefined()
})

it('旧节点不接工单，授权按设备、投递和请求绑定，重启后不能重复批准', async () => {
  const auth = await pair()
  const order = {id:'O1', memberId:'alice', permission:'ask' as const}
  hub.enqueue(auth.deviceId,{...command, order})
  hub.enqueue(auth.deviceId,{...command, executionId:'chat', deliveryId:'chat'})
  expect((await post('poll',auth)).commands.map((c:WorkforceCommand)=>c.deliveryId)).toEqual(['chat'])
  expect(hub.status().device?.orders).toBeFalsy()
  expect((await post('poll',{...auth,orders:true})).commands[0].order).toEqual(order)
  expect(hub.status().device?.orders).toBe(true)
  const check = {executionId:command.executionId,deliveryId:command.deliveryId,requestId:'one'}
  const decide = vi.fn(async () => ({decision:'allow' as const,reason:'本次有效'}))
  hub.attachGate({check:decide})
  await post('check',{...auth,key:'wrong',check},403)
  await post('check',{...auth,check:{...check,deliveryId:'other'}},409)
  expect(decide).not.toHaveBeenCalled()
  expect(await post('check',{...auth,check})).toMatchObject({decision:'allow'})
  hub.dispose()
  hub = new WorkforceHub(home)
  hub.attachGate({check:decide})
  await post('check',{...auth,check},409)
  expect(decide).toHaveBeenCalledTimes(1)
  hub.enqueue(auth.deviceId,{...command,order,kind:'stop',deliveryId:'stop'})
  await post('check',{...auth,check:{...check,requestId:'two'}},409)
})

it('审批等待期间撤销设备会关闭请求，迟到的允许不能离开中心', async () => {
  const auth = await pair()
  hub.enqueue(auth.deviceId,{...command, order:{id:'O2',memberId:'alice',permission:'ask'}})
  const check = {executionId:command.executionId,deliveryId:command.deliveryId,requestId:'approval'}
  const started = Promise.withResolvers<void>()
  hub.attachGate({async check(_device, _input, signal) {
    started.resolve()
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    return {decision:'allow',reason:'过期'}
  }})
  const response = post('check',{...auth,check},403)
  await started.promise
  hub.revoke(auth.deviceId)
  expect(await response).not.toHaveProperty('decision')
})

it('只持久化合法的计划用量字段', async () => {
  const auth = await pair()
  hub.enqueue(auth.deviceId,{...command,order:{id:'O3',memberId:'alice',permission:'read-only',planKey:'attempt'}})
  await post('event',{...auth,event:{...reply,planUsage:{tools:-1}}},400)
  const sink = vi.fn()
  hub.subscribe(auth.deviceId,command.executionId,sink)
  await post('event',{...auth,event:{...reply,planUsage:{tools:2,calls:1,actions:3,output:'private'}}})
  expect(sink.mock.calls[0]?.[0].planUsage).toEqual({tools:2,calls:1,actions:3})
})

const content = (bytes: Buffer) => ({data:bytes.toString('base64'),sha256:createHash('sha256').update(bytes).digest('hex')})
const note = {name:'报告',path:'report.md',...content(Buffer.from('节点报告'))}
const input = {id:'a',name:'input.txt',kind:'file' as const,bytes:4,...content(Buffer.from('abcd'))}

it('旧节点可接文字但不能领附件或回传文件。新节点领到的原件在回执后清除，重启仅恢复待入账的交付', async () => {
  const auth = await pair()
  const {deviceId} = auth
  const first = {...command,inputs:[input]}
  hub.enqueue(deviceId, first)
  hub.enqueue(deviceId, {...command,executionId:'plain',deliveryId:'text'})
  expect((await post('poll',auth)).commands.map((item:WorkforceCommand)=>item.deliveryId)).toEqual(['text'])
  expect(hub.status().device?.files).toBeFalsy()
  await post('event',{...auth,event:{...reply,files:[note]}},409)
  const poll = await post('poll',{...auth,files:true})
  expect(poll).toMatchObject({confirmed:true,files:true,commands:[first]})
  expect(hub.status().device?.files).toBe(true)
  await post('event',{...auth,event:{...reply,eventId:'a1',kind:'accepted'}})
  expect(hub.current(deviceId, command.executionId)).not.toHaveProperty('inputs')
  hub.dispose()
  hub = new WorkforceHub(home)
  hub.enqueue(deviceId, first)
  expect(() => hub.enqueue(deviceId, {...first,inputs:[{...input,readOnly:true}]})).toThrow('附件')
  const event = {...reply,files:[note],deliveryIssues:['第二份文件无法读取']}
  await post('event',{...auth,key:'bad',event},403)
  await post('event',{...auth,event:{...event,kind:'stepped'}},400)
  await post('event',{...auth,event:{...event,files:[{...note,path:'../private.md'}]}},400)
  await post('event',{...auth,event})
  hub.dispose()
  hub = new WorkforceHub(home)
  const received: WorkforceEvent[] = []
  hub.subscribe(deviceId,command.executionId,e => received.push(e))
  await post('event',{...auth,event})
  await post('event',{...auth,event:{...event,eventId:'retry'}})
  expect(received.filter(e => e.kind === 'finished')).toEqual([event])
  await post('event',{...auth,event:{...event,eventId:'retry',files:[{...note,name:'改名'}]}},409)
  hub.ack(reply.eventId)
  const afterAck: WorkforceEvent[] = []
  hub.subscribe(deviceId,command.executionId,e => afterAck.push(e))
  await post('event',{...auth,event})
  expect(afterAck.some(e => e.files)).toBe(false)
})

it('满额 2 MiB 输入分次轮询，回传可越过普通 JSON 限额，其他请求仍受限', async () => {
  const auth = await pair()
  const binary = content(Buffer.alloc(512*1024,65))
  const inputs = Array.from({length:4},(_,i) => ({...input,...binary,bytes:512*1024,id:'source-'+i}))
  const files = inputs.map(item => ({...note,...binary,path:item.id + '.md'}))
  hub.enqueue(auth.deviceId,{...command,inputs})
  hub.enqueue(auth.deviceId,{...command,inputs,executionId:'other',deliveryId:'other'})
  for (const id of ['run1','other']) {
    const poll = await post('poll',{...auth,files:true})
    expect(poll.commands).toHaveLength(1)
    expect(poll.commands[0].deliveryId).toBe(id)
    expect(poll.commands[0].inputs).toHaveLength(4)
  }
  await post('event',{...auth,event:{...reply,files,text:'文'.repeat(80_000)}})
  expect(await post('event',{...auth,event:{...reply,text:'x'.repeat(260*1024)}},413)).toHaveProperty('code','workforce-event-rejected')
  // 核验与本机命令钩子同一上限：超过普通 JSON 限额仍进入核验，超过 1 MiB 才拒绝。
  await post('check',{...auth,pad:'x'.repeat(MAX_GATE_REQUEST)},413)
})

it('计划投递拒绝双向传递文件，取消指令不会携带原件', async () => {
  const auth = await pair()
  const plan = {...command,order:{id:'o1',memberId:'m',permission:'ask' as const,planKey:'p1'}}
  expect(() => hub.enqueue(auth.deviceId,{...plan,inputs:[input]})).toThrow()
  hub.enqueue(auth.deviceId,plan)
  await post('poll',{...auth,files:true,orders:true})
  await post('event',{...auth,event:{...reply,deliveryIssues:['文件不可用']}},409)
  await post('event',{...auth,event:{...reply,files:[note]}},409)
  const other = {...command,executionId:'other',deliveryId:'other',inputs:[input]}
  hub.enqueue(auth.deviceId,other)
  hub.enqueue(auth.deviceId,{...other,kind:'stop',deliveryId:'stop'})
  const {commands} = await post('poll',auth)
  expect(commands[0].kind).toBe('stop')
  expect(commands[0]).not.toHaveProperty('inputs')
  expect(hub.current(auth.deviceId,'other')).not.toHaveProperty('inputs')
})

it('背景查询按本次领取协商。旧节点和计划仍只收原本的指令，确认前和领取前无权读取', async () => {
  const {deviceId} = await post('join',invite())
  const auth = {deviceId,key}
  const {executionId,deliveryId} = command
  const read = vi.fn(() => ({messages:[]}))
  const request = {...auth,executionId,deliveryId}
  await post('context',request,403)
  hub.confirm(deviceId)
  hub.bindContext(executionId,deliveryId,read)
  hub.enqueue(deviceId,{...command,context:true})
  await post('context',request,409)
  expect((await post('poll',auth)).commands).toEqual([command])
  await post('context',request,409)
  const plan = {...command,executionId:'plan',deliveryId:'plan-1',order:{id:'order',memberId:'alice',permission:'ask' as const,planKey:'plan'}}
  hub.bindContext(plan.executionId,plan.deliveryId,read)
  hub.enqueue(deviceId,{...plan,context:true})
  expect((await post('poll',{...auth,orders:true,context:true})).commands).toEqual([plan])
  await post('context',{...auth,executionId:plan.executionId,deliveryId:plan.deliveryId},409)
  expect(read).not.toHaveBeenCalled()
})

it('背景查询只接受投递编号和受限分页参数，过滤私有字段、凭据、无效绑定和内部异常', async () => {
  const auth = await pair()
  const {executionId,deliveryId} = command
  const request = {...auth,executionId,deliveryId}
  const stale = hub.bindContext(executionId,deliveryId,() => ({messages:[]}))
  const message = {seq:7,author:'主人',text:'记录'}
  const read = vi.fn(() => ({messages:[{...message,hidden:'隐私'}],nextBefore:7}))
  const release = hub.bindContext(executionId,deliveryId,read)
  stale()
  hub.enqueue(auth.deviceId,{...command,context:true})
  expect((await post('poll',{...auth,context:true})).commands).toEqual([{...command,context:true}])
  await post('context',{...request,key:randomBytes(32).toString('base64url')},403)
  await post('context',{...request,deviceId:'other'},403)
  await post('context',{...request,executionId:'other'},409)
  await post('context',{...request,deliveryId:'other'},409)
  for (const invalid of [{query:''},{query:'  '},{query:42},{query:'x'.repeat(101)},{limit:13},{limit:0},{before:0},
    {before:Number.MAX_SAFE_INTEGER+1},{before:1.5},{limit:'5'},{orderId:'order'},{scope:'other'},{path:'/private'}]) {
    await post('context',{...request,...invalid},400)
  }
  expect(read).not.toHaveBeenCalled()
  expect(await post('context',request)).toEqual({messages:[message],nextBefore:7})
  expect(read).toHaveBeenCalledWith({limit:8})
  await post('context',{...request,query:'  背景  ',before:8,limit:1})
  expect(read).toHaveBeenLastCalledWith({query:'背景',before:8,limit:1})
  const stored = readFileSync(join(home,'workforce-hub','hub.db'))
  for (const value of ['背景',message.text]) expect(stored.includes(value)).toBe(false)
  release()
  await post('context',request,409)
  hub.bindContext(executionId,deliveryId,() => { throw Error('/private/secret') })
  expect(JSON.stringify(await post('context',request,409))).not.toContain('/private')
  hub.revoke(auth.deviceId)
  await post('context',request,403)
})

it('背景授权在重启后还需要重新绑定，收到终态立即失效，续推重新领取，停止时关闭', async () => {
  const auth = await pair()
  const {executionId,deliveryId} = command
  const request = {...auth,executionId,deliveryId}
  const read = vi.fn(() => ({messages:[]}))
  hub.bindContext(executionId,deliveryId,read)
  hub.enqueue(auth.deviceId,{...command,context:true})
  await post('poll',{...auth,context:true})
  await post('event',{...auth,event:{...reply,eventId:'accepted',kind:'accepted'}})
  await post('context',request)
  hub.dispose()
  hub = new WorkforceHub(home)
  await post('context',request,409)
  hub.bindContext(executionId,deliveryId,read)
  await post('context',request)
  await post('event',{...auth,event:reply})
  await post('context',request,409)
  const next = {...request,deliveryId:'next'}
  hub.bindContext(executionId,next.deliveryId,read)
  hub.enqueue(auth.deviceId,{...command,kind:'continue',deliveryId:next.deliveryId,context:true})
  await post('context',next,409)
  await post('poll',{...auth,context:true})
  await post('context',request,409)
  await post('context',next)
  hub.enqueue(auth.deviceId,{...command,kind:'stop',deliveryId:'stop',context:true})
  await post('context',next,409)
  expect((await post('poll',{...auth,context:true})).commands[0]).not.toHaveProperty('context')
  expect(read).toHaveBeenCalledTimes(3)
})

it('管理页只返回邀请版本和过期时间，重发使旧操作失效，取消不能误删已申请的设备', async () => {
  expect(hub.management()).toEqual({})
  expect(readdirSync(home)).toEqual([])
  const now = Date.now()
  const clock = vi.spyOn(Date,'now').mockReturnValue(now)
  const original = invite()
  const first = hub.management().invitation!
  expect(first.expiresAt).toBe(now + 900_000)
  expect(first.id).not.toBe(original.code)
  expect(first.id).not.toBe(createHash('sha256').update(original.code).digest('hex'))
  expect(hub.status()).toEqual({})
  hub.dispose()
  hub = new WorkforceHub(home)
  expect(hub.management()).toEqual({invitation:first})
  await post('join',{...original,code:first.id},403)
  clock.mockReturnValue(first.expiresAt)
  await post('join',original,403)
  const replacement = invite()
  const second = hub.management().invitation!
  expect(second.id).not.toBe(first.id)
  expect(() => hub.cancelInvite(first.id)).toThrow('刷新')
  hub.cancelInvite(second.id)
  expect(hub.management()).toEqual({})
  await post('join',replacement,403)
  const latest = invite()
  const third = hub.management().invitation!
  const {deviceId} = await post('join',latest)
  expect(() => hub.cancelInvite(third.id)).toThrow('刷新')
  expect(hub.management()).toEqual({pending:{deviceId,name:latest.name}})
})

it('待确认轮询不刷新在线状态，改名只影响已确认设备，心跳时间跨重启保留，能力需重新协商', async () => {
  const now = Date.now()
  const clock = vi.spyOn(Date,'now').mockReturnValue(now)
  const request = invite()
  await post('join',{...request,name:'电脑\n已确认'},403)
  const auth = {deviceId:(await post('join',request)).deviceId,key}
  const poll = {...auth,orders:true,files:true,context:true}
  expect(await post('poll',poll)).toEqual({confirmed:false,commands:[]})
  expect(() => hub.rename(auth.deviceId,'别名')).toThrow('刷新')
  hub.confirm(auth.deviceId)
  const initial = {pairedAt:now,pending:0,stopping:0,context:false}
  expect(hub.management().details).toEqual(initial)
  expect(hub.status().device).toEqual({name:request.name,deviceId:auth.deviceId,online:false})
  clock.mockReturnValue(now+1000)
  hub.confirm(auth.deviceId)
  expect(() => hub.rename('wrong','别名')).toThrow('刷新')
  for (const name of ['', '  ', 'a'.repeat(101), '换\n行', 'a\u202eb']) expect(() => hub.rename(auth.deviceId,name)).toThrow('设备名称')
  hub.rename(auth.deviceId,'  家里电脑  ')
  expect(await post('join',request)).toEqual({deviceId:auth.deviceId})
  hub.enqueue(auth.deviceId,command)
  await post('poll',poll)
  const device = {name:'家里电脑',deviceId:auth.deviceId}
  expect(hub.status()).toEqual({device:{...device,online:true,orders:true,files:true}})
  expect(hub.management().details).toEqual({...initial,pending:1,lastSeenAt:now+1000,context:true})
  clock.mockReturnValue(now+31_000)
  expect(hub.status().device?.online).toBe(false)
  hub.dispose()
  clock.mockReturnValue(now+2000)
  hub = new WorkforceHub(home)
  expect(hub.management()).toEqual({device:{...device,online:false},details:{...initial,pending:1,lastSeenAt:now+1000}})
  clock.mockReturnValue(now+32_000)
  await post('poll',poll)
  hub.revoke(auth.deviceId)
  expect(hub.management()).toEqual({})
  const next = await pair()
  expect(() => hub.rename(auth.deviceId,'旧操作')).toThrow('刷新')
  expect(hub.management()).toEqual({device:{deviceId:next.deviceId,name:request.name,online:false},details:{...initial,pairedAt:now+32_000}})
})

it('分别统计未确认投递和等待停止回执，不把未收到停止确认当成已停止', async () => {
  const auth = await pair()
  const {deviceId} = auth
  const counts = (pending:number, stopping:number) => expect(hub.management().details).toMatchObject({pending,stopping})
  hub.enqueue(deviceId,command)
  hub.enqueue(deviceId,{...command,kind:'steer',deliveryId:'add'})
  counts(2,0)
  await post('event',{...auth,event:{...reply,kind:'accepted'}})
  // The node's unknown is its final verdict on the steer: nothing is left to confirm.
  await post('event',{...auth,event:{...reply,eventId:'uncertain',kind:'unknown',deliveryId:'add'}})
  counts(0,0)
  hub.enqueue(deviceId,{...command,kind:'stop',deliveryId:'stop'})
  counts(0,1)
  await post('event',{...auth,event:{...reply,eventId:'late'}})
  await post('event',{...auth,event:{...reply,eventId:'waiting',kind:'unknown',deliveryId:'stop'}})
  hub.dispose()
  hub = new WorkforceHub(home)
  counts(0,1)
  await post('event',{...auth,event:{...reply,eventId:'done',kind:'stopped',deliveryId:'stop'}})
  counts(0,0)
})

it('旧数据库可重复打开，保留既有授权和待派任务，不伪造设备时间', async () => {
  const auth = await pair()
  hub.enqueue(auth.deviceId,command)
  hub.dispose()
  const db = new DatabaseSync(join(home,'workforce-hub','hub.db'))
  try {
    db.exec(`
      ALTER TABLE pairing RENAME TO source;
      CREATE TABLE pairing (
        singleton INTEGER PRIMARY KEY CHECK (singleton=1), code TEXT NOT NULL, expires INTEGER NOT NULL,
        device TEXT, name TEXT, keyHash TEXT, confirmed INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO pairing SELECT 1, code, expires, device, name, keyHash, confirmed FROM source;
      DROP TABLE source;
    `)
  } finally { db.close() }
  for (let i=0;i<2;i++) {
    hub = new WorkforceHub(home)
    expect(hub.management().details).toEqual({pending:1,stopping:0,context:false})
    if (!i) hub.dispose()
  }
  expect((await post('poll',auth)).commands).toEqual([command])
  expect(hub.management().details?.lastSeenAt).toBeTypeOf('number')
})

async function pairAnother() {
  const second = {...invite(),name:'设备二',key:randomBytes(32).toString('base64url')}
  const {deviceId} = await post('join',second)
  hub.confirm(deviceId)
  return {deviceId,key:second.key}
}

it('已确认设备和新邀请并存，待确认期间不影响原设备，重启后逐台保留任务和别名', async () => {
  const a = await pair()
  hub.enqueue(a.deviceId,command)
  const pending = invite()
  expect(hub.management()).toMatchObject({device:{deviceId:a.deviceId},invitation:{id:expect.any(String)}})
  const request = await post('join',pending)
  expect(hub.management()).toMatchObject({device:{deviceId:a.deviceId},pending:{deviceId:request.deviceId}})
  hub.reject(request.deviceId)
  await post('poll',{deviceId:request.deviceId,key},403)
  const b = await pairAnother()
  hub.rename(b.deviceId,'新别名')
  expect(() => hub.enqueue(b.deviceId,command)).toThrow('投递编号')
  expect(() => hub.enqueue(b.deviceId,{...command,deliveryId:'other'})).toThrow('执行位置')
  hub.dispose()
  hub = new WorkforceHub(home)
  expect(hub.management().managed).toMatchObject([
    {device:{deviceId:a.deviceId,name:'工作电脑',online:false},details:{pending:1}},
    {device:{deviceId:b.deviceId,name:'新别名',online:false},details:{pending:0}},
  ])
  await post('poll',{...a,key:b.key},403)
  await post('event',{...b,event:reply},409)
  expect((await post('poll',a)).commands).toEqual([command])
  expect(hub.status().devices?.map(row=>row.online)).toEqual([true,false])
})

it('各设备独立唤醒长轮询，撤销仅中止本机核验并清理本机背景授权', async () => {
  const a = await pair(), b = await pairAnother()
  const one = post('poll',{...a,orders:true})
  const two = post('poll',{...b,orders:true,files:true,context:true,coding:true})
  await vi.waitFor(() => expect(hub.status().devices?.map(row=>row.online)).toEqual([true,true]))
  const order = {id:'O2',memberId:'alice',permission:'ask' as const}
  hub.enqueue(a.deviceId,{...command,order})
  expect((await one).commands).toEqual([{...command,order}])
  const ids = {executionId:'two',deliveryId:'two-1'}
  const other = {...command,...ids,order,context:true}
  hub.bindContext(ids.executionId,ids.deliveryId,() => ({messages:[]}))
  hub.enqueue(b.deviceId,other)
  expect((await two).commands).toEqual([other])
  expect(hub.status().devices?.map(row=>!!row.coding)).toEqual([false,true])
  await post('context',{...a,...ids},409)
  const received = new Map<string,AbortSignal>()
  const done = Promise.withResolvers<void>()
  hub.attachGate({async check(deviceId,_input,signal) {
    received.set(deviceId,signal)
    await done.promise
    return {decision:'allow',reason:'核验通过'}
  }})
  const first = post('check',{...a,check:{executionId:command.executionId,deliveryId:command.deliveryId,requestId:'same'}},403)
  const second = post('check',{...b,check:{...ids,requestId:'same'}})
  await vi.waitFor(() => expect(received.size).toBe(2))
  hub.revoke(a.deviceId)
  done.resolve()
  await first
  expect(await second).toMatchObject({decision:'allow'})
  expect(received.get(a.deviceId)?.aborted).toBe(true)
  expect(received.get(b.deviceId)?.aborted).toBe(false)
  expect(hub.management()).toMatchObject({device:{deviceId:b.deviceId,online:true,files:true,coding:true},details:{pending:1,context:true}})
  expect(await post('context',{...b,...ids})).toEqual({messages:[]})
  await post('poll',a,403)
  expect(hub.current(a.deviceId,command.executionId)).toBeUndefined()
  expect(hub.current(b.deviceId,ids.executionId)).toEqual(other)
})

it('按实际轮询协商编码执行器，旧节点只能领取 DSH，禁止续推改变执行器', async () => {
  const a = await pair()
  const coding = {...command,executor:'codex' as const}
  const dsh = {...command,executionId:'plain',deliveryId:'plain'}
  hub.enqueue(a.deviceId,coding)
  hub.enqueue(a.deviceId,dsh)
  expect((await post('poll',a)).commands).toEqual([dsh])
  expect((await post('poll',{...a,coding:true})).commands).toEqual([coding])
  expect(() => hub.enqueue(a.deviceId,{...coding,executor:'claude-code'})).toThrow('投递编号')
  expect(() => hub.enqueue(a.deviceId,{...command,kind:'continue',deliveryId:'next'})).toThrow('执行位置')
})

it('带时间字段的旧单槽迁移保留待确认申请，确认后允许第二台接入', async () => {
  const request = invite()
  const {deviceId} = await post('join',request)
  hub.dispose()
  const db = new DatabaseSync(join(home,'workforce-hub','hub.db'))
  try {
    db.exec(`
      ALTER TABLE pairing RENAME TO source;
      CREATE TABLE pairing (
        singleton INTEGER PRIMARY KEY CHECK (singleton=1), code TEXT NOT NULL, expires INTEGER NOT NULL,
        device TEXT, name TEXT, keyHash TEXT, confirmed INTEGER NOT NULL DEFAULT 0, pairedAt INTEGER, lastSeenAt INTEGER
      );
      INSERT INTO pairing SELECT 1, code, expires, device, name, keyHash, confirmed, pairedAt, lastSeenAt FROM source;
      DROP TABLE source;
    `)
  } finally { db.close() }
  hub = new WorkforceHub(home)
  expect(await post('join',request)).toEqual({deviceId})
  expect(() => invite()).toThrow('待确认')
  expect(await post('poll',{deviceId,key})).toEqual({confirmed:false,commands:[]})
  hub.confirm(deviceId)
  const second = await pairAnother()
  expect(hub.status().devices?.map(device => device.deviceId)).toEqual([deviceId,second.deviceId])
})

it('只有设备不存在、密钥不符、配对被拒或撤销时才附带凭据失效标识', async () => {
  const credential = {error:expect.any(String), code:'workforce-credential'}
  const stale = invite()
  expect(await post('join', {...stale,code:randomBytes(32).toString('base64url')}, 403)).not.toHaveProperty('code')
  const request = await post('join', stale)
  const pending = {deviceId:request.deviceId,key}
  // 待确认不是被拒：节点不能因此清掉本机状态。
  for (const action of ['event','check','context']) expect(await post(action, {...pending,event:reply}, 403)).not.toHaveProperty('code')
  expect(await post('poll', pending)).toEqual({confirmed:false,commands:[]})
  hub.confirm(request.deviceId)
  const wrong = randomBytes(32).toString('base64url')
  for (const action of ['poll','event','check','context']) {
    expect(await post(action, {...pending,key:wrong}, 403)).toEqual(credential)
    expect(await post(action, {deviceId:'missing',key}, 403)).toEqual(credential)
    expect(await post(action, {deviceId:request.deviceId,key:'short'}, 403)).not.toHaveProperty('code')
    const get = await fetch(base + action, {headers:{'x-chief-request':'1'}})
    expect(get.status).toBe(403)
    expect(await get.json()).not.toHaveProperty('code')
  }
  const waiting = post('poll', pending, 403)
  await new Promise(resolve => server.once('request', resolve))
  hub.revoke(request.deviceId)
  expect(await waiting).toEqual(credential)
  expect(await post('event', {...pending,event:reply}, 403)).toEqual(credential)
  const rejected = await post('join', invite())
  hub.reject(rejected.deviceId)
  expect(await post('poll', {deviceId:rejected.deviceId,key}, 403)).toEqual(credential)
})

it('关闭中或尚无设备库的中心不对节点宣告凭据失效', async () => {
  // 未建库：中心无从判断这把密钥，节点不能因此清掉本机状态。
  expect(await post('poll', {deviceId:'device',key}, 403)).not.toHaveProperty('code')
  const auth = await pair()
  hub.enqueue(auth.deviceId,{...command, order:{id:'O9',memberId:'alice',permission:'ask'}})
  const started = Promise.withResolvers<void>()
  hub.attachGate({async check(_device, _input, signal) {
    started.resolve()
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    return {decision:'allow',reason:'关闭'}
  }})
  const response = post('check',{...auth,check:{executionId:command.executionId,deliveryId:command.deliveryId,requestId:'closing'}},503)
  await started.promise
  hub.dispose()
  expect(await response).not.toHaveProperty('code')
})

/** 发出请求头后只写一部分请求体且永不结束。中心若读取请求体就会一直挂着。 */
function endless(action: string, headers: Record<string,string> = {}) {
  return new Promise<{status: number; body: Record<string,unknown>}>((resolve, reject) => {
    const req = httpRequest(base + action, {method:'POST', headers:{'x-chief-request':'1','content-type':'application/json',...headers}}, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => { resolve({status:res.statusCode!, body:JSON.parse(text)}); req.destroy() })
    })
    req.on('error', reject)
    req.write('{"pad":"' + 'x'.repeat(64*1024))
  })
}

it('核验请求与本机命令钩子同一上限，约 300 KiB 的参数进入核验', async () => {
  const auth = await pair()
  hub.enqueue(auth.deviceId,{...command, order:{id:'O1',memberId:'alice',permission:'ask'}})
  const decide = vi.fn(async () => ({decision:'allow' as const,reason:'大参数'}))
  hub.attachGate({check:decide})
  const content = 'x'.repeat(300*1024)
  const check = {executionId:command.executionId,deliveryId:command.deliveryId,requestId:'large',
    request:{tool:'Write',input:{file_path:'big.md',content}}}
  expect(await post('check',{...auth,check})).toMatchObject({decision:'allow'})
  expect(decide).toHaveBeenCalledTimes(1)
  expect((decide.mock.calls[0] as unknown[])[1]).toMatchObject({request:{input:{content}}})
})

it('机器接口先核对请求头再读请求体，凭据不符时立即拒绝', async () => {
  // 从未配对、没有邀请：不读请求体，也不建设备库。
  for (const action of ['join','poll','event','check','context']) {
    const {status, body} = await endless(action, workforceHeaders(key, action === 'join' ? undefined : 'device'))
    expect(status).toBe(403)
    expect(body).not.toHaveProperty('code')
  }
  expect(readdirSync(home)).toEqual([])
  // 待确认的申请不为陌生人敞开接入口：只有申请者本人带着同一把密钥重试时才读请求体。
  const {deviceId: applicant} = await post('join', invite())
  expect((await endless('join')).status).toBe(403)
  expect((await endless('join', workforceHeaders(randomBytes(32).toString('base64url')))).status).toBe(403)
  hub.confirm(applicant)
  const auth = {deviceId:applicant,key}
  // 邀请已用完、请求头里也没有已配对的密钥：接入申请不读请求体。
  expect((await endless('join')).status).toBe(403)
  expect((await endless('join', workforceHeaders(randomBytes(32).toString('base64url')))).status).toBe(403)
  const wrong = randomBytes(32).toString('base64url')
  for (const action of ['poll','event','check','context']) {
    const missing = await endless(action)
    expect(missing.status).toBe(426)
    expect(missing.body.code).toBe('workforce-upgrade')
    expect(await endless(action, workforceHeaders(wrong, auth.deviceId))).toEqual({status:403, body:{error:expect.any(String), code:'workforce-credential'}})
  }
  // 请求头与请求体须是同一把凭据。请求头有效时不能让节点误删本机密钥。
  hub.enqueue(auth.deviceId,command)
  expect(await post('event',{...auth,key:wrong,event:reply},403,workforceHeaders(key,auth.deviceId))).not.toHaveProperty('code')
  expect(await post('event',{...auth,event:reply},403,workforceHeaders(wrong,auth.deviceId))).toHaveProperty('code','workforce-credential')
  await post('event',{...auth,event:reply})
  hub.dispose()
  expect((await endless('poll', workforceHeaders(key, auth.deviceId))).status).toBe(503)
})

const receipts = () => {
  const db = new DatabaseSync(join(home,'workforce-hub','hub.db'), {readOnly:true})
  try { return db.prepare('SELECT delivery FROM authorization_receipts ORDER BY rowid').all().map(row => row.delivery) }
  finally { db.close() }
}

it('核验回执随投递失效清理：回合结束、续推、叫停和撤销设备', async () => {
  const auth = await pair()
  const order = {id:'O1',memberId:'alice',permission:'ask' as const}
  hub.attachGate({check:async () => ({decision:'allow' as const,reason:'通过'})})
  const check = (executionId: string, deliveryId: string, requestId: string, expected = 200) =>
    post('check',{...auth,check:{executionId,deliveryId,requestId}},expected)
  hub.enqueue(auth.deviceId,{...command,order})
  await check('group:1','run1','one')
  expect(receipts()).toEqual(['run1'])
  expect((await check('group:1','run1','one',409)).error).toContain('不能重复授权')
  // 结束事件到达后、运行器入账前，投递仍算当前：回执继续拦住重放。
  await post('event',{...auth,event:reply})
  expect((await check('group:1','run1','one',409)).error).toContain('不能重复授权')
  hub.ack(reply.eventId)
  expect(receipts()).toEqual([])
  expect((await check('group:1','run1','one',409)).error).toContain('回合已变化')

  const turn = {...command,order,executionId:'turn',deliveryId:'turn-1'}
  hub.enqueue(auth.deviceId,turn)
  await check('turn','turn-1','two')
  hub.enqueue(auth.deviceId,{...turn,kind:'continue',deliveryId:'turn-2'})
  expect(receipts()).toEqual([])
  await check('turn','turn-2','three')
  expect(receipts()).toEqual(['turn-2'])
  hub.enqueue(auth.deviceId,{...turn,kind:'stop',deliveryId:'turn-stop'})
  expect(receipts()).toEqual([])
  expect((await check('turn','turn-2','three',409)).error).toContain('回合已变化')

  hub.enqueue(auth.deviceId,{...command,order,executionId:'last',deliveryId:'last-1'})
  await check('last','last-1','four')
  expect(receipts()).toEqual(['last-1'])
  hub.revoke(auth.deviceId)
  expect(receipts()).toEqual([])
})

it('旧核验回执表升级时补投递列并清掉无法归属的旧回执', async () => {
  await pair()
  hub.dispose()
  const db = new DatabaseSync(join(home,'workforce-hub','hub.db'))
  try {
    db.exec(`DROP TABLE authorization_receipts; CREATE TABLE authorization_receipts (request TEXT PRIMARY KEY);
      INSERT INTO authorization_receipts VALUES ('old')`)
  } finally { db.close() }
  hub = new WorkforceHub(home)
  expect(receipts()).toEqual([])
  hub.dispose()
  hub = new WorkforceHub(home)
  expect(receipts()).toEqual([])
})

it('旧节点只在正文传递凭据时提示升级，保留原配对和待送达任务', async () => {
  const auth = await pair()
  hub.enqueue(auth.deviceId, command)
  for (const action of ['poll', 'event', 'check', 'context']) {
    const result = await post(action, {...auth, event:reply}, 426, {})
    expect(result.code).toBe('workforce-upgrade')
  }
  expect((await post('poll',auth)).commands).toEqual([command])
  await post('event',{...auth,event:reply})
})

it('中心内部故障不能标成永久拒绝', async () => {
  const auth = await pair()
  hub.enqueue(auth.deviceId, command)
  vi.spyOn(hub as unknown as {receive():void}, 'receive').mockImplementationOnce(() => { throw Error('temporary failure') })
  expect(await post('event',{...auth,event:reply},503)).not.toHaveProperty('code')
  await post('event',{...auth,event:reply})
})

it('设备能力：首次附带后按摘要协商，坏数据不落盘也不影响轮询，重启与离线后仍可读，撤销时清除', async () => {
  const warn = vi.fn()
  hub.dispose()
  hub = new WorkforceHub(home, warn)
  const auth = await pair()
  const capabilities = {at: 7, executors: [{id: 'dsh', models: [{id: 'demo/one', name: 'One', efforts: []}]}, {id: 'codex', models: []}]}
  const hash = createHash('sha256').update(JSON.stringify(capabilities.executors)).digest('hex')
  let n = 0
  const poll = (body: object) => {
    const next = {...command, executionId: 'cap:' + ++n, deliveryId: 'cap:' + n}
    hub.enqueue(auth.deviceId, next)
    return post('poll', {...auth, ...body})
  }
  // An older node reports nothing; nothing changes for it.
  expect(await poll({})).not.toHaveProperty('capabilitiesHash')
  expect(hub.status().device).not.toHaveProperty('capabilities')
  // A newer node that sent only its digest (it reported to this center before an upgrade, or the report was lost):
  // an empty answer asks for the full report.
  expect(await poll({capabilitiesHash: hash})).toMatchObject({capabilitiesHash: ''})
  // Malformed or oversized reports are refused quietly: the poll itself goes on, and the refused digest is
  // acknowledged so the node does not resend the same report on every poll.
  const refused = 'e'.repeat(64)
  const answer = await poll({capabilitiesHash: refused, capabilities: {at: 1, executors: [{id: 'remote', models: []}]}})
  expect(answer.commands).toHaveLength(1)
  expect(answer).toMatchObject({capabilitiesHash: refused})
  expect(await poll({capabilitiesHash: refused})).toMatchObject({capabilitiesHash: refused})
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('格式无效'))
  expect(hub.status().device).not.toHaveProperty('capabilities')
  const before = Date.now()
  expect(await poll({capabilitiesHash: hash, capabilities})).toMatchObject({capabilitiesHash: hash})
  const stored = hub.status().device?.capabilities
  expect(stored?.executors).toEqual(capabilities.executors)
  expect(stored?.at).toBeGreaterThanOrEqual(before)
  // Unchanged: the digest alone, answered with the same digest.
  expect(await poll({capabilitiesHash: hash})).toMatchObject({capabilitiesHash: hash})
  expect(await poll({capabilitiesHash: 'f'.repeat(64)})).toMatchObject({capabilitiesHash: hash})
  hub.dispose()
  hub = new WorkforceHub(home)
  expect(hub.status().device).toMatchObject({online: false, capabilities: {executors: capabilities.executors}})
  hub.revoke(auth.deviceId)
  expect(hub.status().device).toBeUndefined()
  const again = await pair()
  expect(hub.status().devices?.find(row => row.deviceId === again.deviceId) ?? hub.status().device).not.toHaveProperty('capabilities')
})
