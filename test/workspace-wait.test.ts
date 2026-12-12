import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {Outbox} from '../src/dsh/outbox.ts'
import {promisedCheck,promisedDate} from '../src/dsh/scheduled-commitments.ts'
import {workspaceStorage} from '../src/dsh/workspace-board-migration.ts'
import {WorkspaceFollowup} from '../src/dsh/workspace-followup.ts'
import {mutationKey,workspaceScope,WorkspaceV2Store} from '../src/dsh/workspace-v2-store.ts'
import {nextAction} from '../src/dsh/workspace-wait.ts'

const cleanup:(()=>void)[]=[]
afterEach(()=>{for(const close of cleanup.splice(0).reverse()) close(); vi.useRealTimers()})
const stamp = (time:string)=>new Date('2026-12-11T'+time+':00+08:00')
const quote = '供应商答应周五下午三点给我报价。'
const zone = 'Asia/Shanghai'
const key = (requestId:string)=>mutationKey(['test'],{requestId})

it('anchors the local weekday to the original source and preserves date precision and DST ambiguity',()=>{
  for (const [phrase,utc] of [['下午三点','07'],['下午五点','09'],['','01']] as const) {
    const text = quote.replace('下午三点',phrase)
    const dueAt = promisedDate(text,'供应商','报价','2026-12-07')!
    expect(dueAt).toBe('2026-12-11')
    const checkAt = '2026-12-11T'+utc+':00:00.000Z'
    expect(promisedCheck(text,{owner:'研究员',person:'供应商',material:'报价',dueAt},zone)).toEqual({checkAt,dueAt:phrase ? checkAt : dueAt})
  }
  expect(promisedCheck('供应商明天01:30给我报价',{owner:'研究员',person:'供应商',material:'报价',dueAt:'2026-11-01'},'America/New_York')).toBeUndefined()
})

async function scenario(sqlite=false,tracked=true) {
  vi.useFakeTimers({toFake:['Date']})
  vi.setSystemTime(stamp('14:50'))
  const root = mkdtempSync(join(tmpdir(),'order-wait-')), scope = workspaceScope(root)
  cleanup.push(()=>rmSync(root,{recursive:true,force:true}))
  const open = ()=>new WorkspaceV2Store(root,scope,20,{rosterGroups:true})
  let store = open()
  const {workspace} = store.createWorkspace(key('space'),{name:'合成档案'})
  const {delegation:job} = store.createDelegation(key('job'),workspace,{title:'比较报价',owner:'研究员'})
  if (sqlite) {
    store.dispose()
    workspaceStorage(root,'apply',workspaceStorage(root).digest)
    store = open()
  }
  cleanup.push(()=>store.dispose())
  const id = workspace.id
  const outbox = new Outbox(join(root,'outbox.json'))
  const follow = vi.fn(async (action:string,text:string,ws:string,order:string,handoff:string)=>
    ({state:store.groupFollow(action,text,ws,order,handoff,undefined,'final')}))
  function service(timeZone=zone) {
    return new WorkspaceFollowup(store,async()=>({messages:[{role:'user',id:'m',workOrderId:job.id,
      text:quote,at:'2026-12-07T10:00:00+08:00',author:'我'}]}),()=>{},timeZone,()=>new Date(),undefined,
      {follow,remind:(key,text,order,opts)=>outbox.enqueue(key,text,new Date(),undefined,{order,...opts})})
  }
  let followup = service()
  const order = ()=>store.delegation(id,job.id)
  const apply = (requestId:string,action:string,options:Record<string,unknown>={})=>
    followup.apply(id,job.id,{expectedGeneration:order().generation,requestId,action,...options})
  const view = await apply('record','record',{kind:'theirs',quote,messageId:'m',person:'供应商',dueAt:'2026-12-11'})
  const entry = view.commitments[0]!.id
  const track = (version:number,checkAt:string)=>apply('check-'+version,'track',{id:entry,version,material:'报价',checkAt})
  if (tracked) await apply('wait','track',{id:entry,version:0,material:'报价',ownerDeadline:'2026-12-12',checkAt:'2026-12-11T15:00'})
  const row = ()=>store.followupState(id,job.id).commitments[0]!
  const arrival = ()=>row().condition!.tracking!.arrival!
  const receive = (requestId='receive')=>apply(requestId,'receive',{expectedGeneration:job.generation,id:entry,version:1,person:'供应商',material:'报价',contents:'总价 120 元'})
  return {id,job,outbox,follow,order,track,row,arrival,receive,apply,entry,
    restart(timeZone=zone){store.dispose();store=open();followup=service(timeZone)},
    tick:()=>followup.tick(), board:()=>store, needed:(key:string)=>followup.waitNeeded(key,id,job.id),
    act:(action:string)=>store.act(key(action),id,job.id,{action},new Date())}
}

it.each([true,false])('receives twice, reopens at 15:01 and charges the exact group request only once (SQLite %s)',async sql=>{
  const d = await scenario(sql)
  vi.setSystemTime(stamp('14:59'))
  await d.receive()
  await d.receive()
  await expect(d.receive('duplicate')).rejects.toThrow()
  expect(d.arrival().queuedAt).toBeDefined()
  expect(d.arrival().acceptedAt).toBeUndefined()
  d.restart()
  vi.setSystemTime(stamp('15:01'))
  await d.tick()
  expect(d.outbox.entries()).toHaveLength(0)
  expect(d.follow).toHaveBeenCalledTimes(1)
  expect(d.board().pendingGroupStarts()).toHaveLength(1)
  expect(nextAction(d.order(),[d.row()])).toMatchObject({owner:'研究员',text:expect.stringContaining('待接手')})
  const request = d.arrival().requestId
  d.board().groupStartPosted(request)
  expect(d.arrival().acceptedAt).toBeUndefined()
  expect(d.board().chargeGroupCall(d.id,d.job.sessionId,d.job.id,request,'call')).toBeUndefined()
  d.board().acceptHandoff(d.job.id,request,'stale-call','其他人')
  expect(d.arrival().acceptedAt).toBeUndefined()
  d.board().acceptHandoff(d.job.id,request,'call','接口人')
  expect(d.arrival().acceptedBy).toBe('接口人')
  d.restart()
  expect(d.board().chargeGroupCall(d.id,d.job.sessionId,d.job.id,request,'接口人')).toBeTruthy()
  vi.setSystemTime(stamp('15:10'))
  await d.tick()
  expect(d.outbox.entries()).toHaveLength(0)
})

it('reminds only once locally, resolves the old notice on arrival and tracks overdue pickup separately',async()=>{
  const d = await scenario()
  expect(d.board().todayOrders()[0]).toMatchObject({responsible:'研究员',checkAt:stamp('15:00').toISOString()})
  vi.setSystemTime(stamp('15:00'))
  await Promise.all([d.tick(),d.tick()])
  d.restart('America/New_York')
  await d.tick()
  expect(d.outbox.entries()).toHaveLength(1)
  const notice = d.outbox.entries()[0]!
  expect(notice).toMatchObject({push:'local',text:expect.stringContaining('研究员')})
  expect(d.needed(notice.key)).toBe(true)
  await d.receive()
  expect(d.needed(notice.key)).toBe(false)
  vi.setSystemTime(stamp('15:06'))
  await d.tick()
  expect(d.outbox.entries()).toHaveLength(2)
  expect(d.outbox.entries()[1]?.text).toContain('尚无接手回执')
  d.act('cancel')
  expect(d.needed(d.outbox.entries()[1]!.key)).toBe(false)
})

it('reschedules without changing the owner deadline, skips checks missed while paused, ignores obsolete versions',async()=>{
  const d = await scenario()
  await d.track(1,'2026-12-11T17:00')
  expect(d.row().condition!.tracking).toMatchObject({ownerDeadline:'2026-12-12',checkAt:stamp('17:00').toISOString()})
  await expect(d.receive()).rejects.toThrow()
  vi.setSystemTime(stamp('15:00'))
  await d.tick()
  d.act('pause')
  vi.setSystemTime(stamp('17:01'))
  await d.tick()
  d.act('resume')
  await d.tick()
  expect(d.outbox.entries()).toHaveLength(0)
  expect(d.row().condition!.tracking?.needsReview).toBe(true)
  await d.track(3,'2026-12-11T18:00')
  vi.setSystemTime(stamp('18:00'))
  await d.tick()
  expect(d.outbox.entries()).toHaveLength(1)
})

it('preserves the source and supports explicit recovery after three pre-enqueue failures',async()=>{
  const d = await scenario()
  const original = d.follow.getMockImplementation()!
  d.follow.mockRejectedValue(Error('before enqueue'))
  await d.receive()
  d.restart()
  await d.tick()
  await d.tick()
  await d.tick()
  await d.tick()
  expect(d.follow).toHaveBeenCalledTimes(3)
  expect(d.outbox.entries()).toHaveLength(1)
  expect(d.row().condition!.history[0]!.quote).toContain('120 元')
  d.follow.mockImplementation(original)
  await d.apply('recover','retry',{id:d.entry,version:1})
  expect(new Set(d.follow.mock.calls.map(c=>c[0])).size).toBe(1)
  expect(d.arrival().queuedAt).toBeDefined()
  expect(d.board().pendingGroupStarts()).toHaveLength(1)
})

// A scripted owner asks once if there is no reminder by 15:01. This policy
// measures a synthetic scenario and makes no inference about actual users.
it('scans open work and compares missed checks, duplicates, gaps and scripted follow-ups per 8 manual waits',async()=>{
  for (const tracked of [false,true]) {
    const sample = {orders:0,unownedMinutes:0,missed:0,duplicates:0,questions:0}
    for (let i=0;i<8;i++) {
      const d = await scenario(i%2===0,tracked)
      const active = d.board().todayOrders()
      expect(active).toHaveLength(1)
      const action = nextAction(d.order(),[d.row()])
      sample.orders++
      expect(action?.text).toBeTruthy()
      if (!action?.owner || action.owner===d.row().person) sample.unownedMinutes += 11
      if (tracked) expect(action?.checkAt).toBe(stamp('15:00').toISOString())
      vi.setSystemTime(stamp('15:00'))
      if (i%4) await d.tick()
      d.restart()
      vi.setSystemTime(stamp('15:01'))
      await d.tick()
      await d.tick()
      const n = d.outbox.entries().length
      sample.duplicates += Math.max(0,n-1)
      if (!n) {
        sample.missed++
        sample.questions++
      }
      vi.useRealTimers()
    }
    expect(sample).toEqual({orders:8,unownedMinutes:0,missed:tracked?0:8,duplicates:0,questions:tracked?0:8})
  }
})
