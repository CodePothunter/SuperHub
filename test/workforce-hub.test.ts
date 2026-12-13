import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { API_PREFIX, serveApi } from '../src/dsh/http.ts'
import { WorkforceHub } from '../src/dsh/workforce-hub.ts'
import type { WorkforceCommand, WorkforceEvent } from '../src/dsh/workforce-protocol.ts'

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
  server = createServer((req,res) => serveApi(req,res,'dsh',[hub.route],false))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('缺少测试端口')
  base = 'http://127.0.0.1:' + address.port + API_PREFIX + '/workforce/'
})
afterEach(() => {
  hub.dispose()
  server.close()
  server.closeAllConnections()
})

async function post(action: string, body: object, expected = 200) {
  const response = await fetch(base + action, {
    method:'POST', headers:{'x-chief-request':'1','content-type':'application/json'}, body:JSON.stringify(body),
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
  hub.confirm(deviceId)
  expect(() => invite()).toThrow()
  await post('poll', {deviceId,key:randomBytes(32).toString('base64url')},403)
  expect(hub.status().device?.online).toBe(false)
})

it('等待中的长轮询不占用其他请求，入队唤醒，撤销时重新鉴权', async () => {
  const auth = await pair()
  const poll = post('poll', auth)
  await vi.waitFor(() => expect(hub.status().device?.online).toBe(true))
  await post('missing', {},404)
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
  await post('event',{...auth,event:{...reply,executionId:'other'}},409)
  await post('event',{...auth,event:{...reply,kind:'bad'}},400)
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

it('先收到结束事件时，等插话对账后再投递结束。插话不明时既不重派也不释放回合', async () => {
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
  expect(received).toEqual(['unknown'])
  hub.dispose()
  hub = new WorkforceHub(home)
  const resume: string[] = []
  hub.subscribe(deviceId,command.executionId,event => resume.push(event.kind))
  const other = {...command,executionId:'other',deliveryId:'other'}
  hub.enqueue(deviceId,other)
  expect((await post('poll',auth)).commands).toEqual([other])
  expect(resume).toEqual(['unknown'])
  await post('event',{...auth,event:{...unknown,eventId:'resolved',kind:'rejected'}})
  expect(resume).toEqual(['unknown','rejected','finished'])
  hub.dispose()
  hub = new WorkforceHub(home)
  const afterCrash: string[] = []
  hub.subscribe(deviceId,command.executionId,event => afterCrash.push(event.kind))
  await Promise.resolve()
  expect(afterCrash).toEqual(resume)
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
