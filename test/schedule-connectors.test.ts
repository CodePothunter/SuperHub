import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ScheduleRunner, ScheduleStore, scheduleProducer, scheduleRow } from '../src/dsh/schedules.ts'
import { connectorNoticeAccess } from '../src/dsh/liaison-notices.ts'
import { Outbox } from '../src/dsh/outbox.ts'
import { nextRun, type ConnectorScheduleResult } from '../src/core/schedules.ts'
import { CONNECTOR_STUDIO_FOLDER, privateBrainData } from '../src/dsh/brain-private.ts'

const directories: string[] = []
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const instruction = '每天十点查看上一日的研究日志，将需要核实的资料留给我，存在跟进工作时开工单或会话。'
const binding = { scope: 'brain-a', connectorId: 'connector-a', connection: 'managed-a', tool: 'read_log', toolFingerprint: 'fixture-fingerprint' }
const grant = { ...binding, ownerRequestId: 'web-user-123', ownerMessageId: 'message-123', instruction, outputs: ['profile', 'order', 'session'] as ('profile'|'order'|'session')[] }
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'chief-scheduled-connector-'))
  directories.push(dir)
  const opts = { now: () => new Date('2026-12-31T22:00:00Z'), timeZone: 'Asia/Shanghai' }
  const store = new ScheduleStore(dir, opts)
  const input = { when: 'daily 10:00', title: '昨日研究日志', content: 'connector' as const, connector: grant }
  const add = () => store.upsert(input, 'owner').schedule
  return { dir, opts, store, add, input, outbox: new Outbox(join(dir, 'ops', 'outbox.json')) }
}

it('保存主人的持续委托，重试使用同一条安排，原有安排继续可读', () => {
  const f = fixture(), row = f.add()
  expect(f.add().id).toBe(row.id)
  expect(new ScheduleStore(f.dir, f.opts).get(row.id)?.connector).toEqual(grant)
  const display = scheduleRow(row, f.opts.now(), f.opts.timeZone)
  expect(display.next).toBe('2027-01-01T02:00:00.000Z')
  expect(display).toMatchObject({ connectorTask: { instruction, outputs: grant.outputs } })
  expect(JSON.stringify(display)).not.toContain(binding.toolFingerprint)
  expect(f.store.get('weekly-dream')?.content).toBe('dream')
  const publicText = readFileSync(f.store.file,'utf8')
  for (const secret of [instruction, binding.toolFingerprint, grant.ownerRequestId, f.input.title]) expect(publicText).not.toContain(secret)
  const published = JSON.parse(publicText).schedules.find((s:{id:string}) => s.id === row.id)
  expect(published).toMatchObject({id:row.id,when:row.when,enabled:true,content:'connector',connectorRef:expect.stringMatching(/^[a-f0-9]{64}$/)})
  const privatePath = ['ops',CONNECTOR_STUDIO_FOLDER,'schedule-grants',published.connectorRef+'.json']
  expect(privateBrainData(privatePath)).toBe(true)
  expect(readFileSync(join(f.dir,...privatePath),'utf8')).toContain(instruction)
  f.store.remove(row.id)
  expect(existsSync(join(f.dir,...privatePath))).toBe(false)
})

it('拒绝无主人来源、无工具或伪造的输出类型；只读取不分发可以保存', () => {
  const f = fixture()
  expect(() => f.store.upsert(f.input, 'liaison')).toThrow()
  expect(() => f.store.upsert({ ...f.input, connector: undefined }, 'owner')).toThrow()
  expect(() => f.store.upsert({ ...f.input, connector: { ...grant, ownerRequestId: '' } }, 'owner')).toThrow()
  expect(() => f.store.upsert({ ...f.input, connector: { ...grant, outputs: ['external_write' as never] } }, 'owner')).toThrow()
  expect(f.store.list()).toHaveLength(3)
  expect(f.store.upsert({ ...f.input, connector: { ...grant, outputs: [] } }, 'owner').schedule.connector?.outputs).toEqual([])
})

it('拨钟实际执行，并发或宿主重启后同一时段只投递一次，保留可打开的去向', async () => {
  const f = fixture(), saved = f.add()
  const result: ConnectorScheduleResult = { text: '已读取研究日志，并登记后续工作。', summary:'按主人要求整理的私聊摘要', profileImports: [{importId:'profile-1'}],
    workspaces: [{ id: 'workshop-1', name: '研究组', sessionId: 'session-5', sessionTitle: '整理测量数据', delegationId: 'order-3', delegationTitle:'测量数据' }] }
  const done = Promise.withResolvers<ConnectorScheduleResult>()
  const runConnector = vi.fn(() => done.promise)
  const produce = scheduleProducer({timeZone:f.opts.timeZone, workspaces:{list:()=>[],view:vi.fn()}, runConnector})
  const runner = new ScheduleRunner({store:f.store,outbox:f.outbox,timeZone:f.opts.timeZone,produce})
  const at = new Date('2027-01-01T02:15:00Z')
  const first = runner.tick(at)
  await runner.tick(at)
  expect(runConnector).toHaveBeenCalledExactlyOnceWith(saved,'2027-01-01T10:00',expect.any(AbortSignal))
  done.resolve(result)
  await first
  runner.dispose()
  const reopened = new ScheduleStore(f.dir,f.opts)
  const outbox = new Outbox(join(f.dir, 'ops', 'outbox.json'))
  const after = new ScheduleRunner({store:reopened,outbox,timeZone:f.opts.timeZone,produce})
  await after.tick(at)
  expect(runConnector).toHaveBeenCalledTimes(1)
  expect(outbox.recent(20)).toHaveLength(1)
  const notice = outbox.recent(20)[0]!
  expect(notice.schedule?.summary).toBeUndefined()
  expect(outbox.forOwner(notice)).toMatchObject({text:expect.stringContaining(result.text),schedule:{id:saved.id,content:'connector',workspaces:result.workspaces,profileImports:result.profileImports,summary:result.summary}})
  const publicOutbox = readFileSync(join(f.dir,'ops','outbox.json'),'utf8')
  for (const raw of [result.summary!,f.input.title,result.workspaces[0]!.sessionTitle,result.profileImports[0]!.importId]) expect(publicOutbox).not.toContain(raw)
  expect(outbox.forOwner({...notice,key:'schedule:other:2027-01-01T10:00'}).schedule?.summary).toBeUndefined()
  const pushed = vi.fn(async (_text: string) => {})
  await outbox.dispatch(pushed,false)
  expect(pushed.mock.calls[0]?.[0]).toContain('核对资料 1 份，工单 1 张')
  expect(pushed.mock.calls[0]?.[0]).not.toContain(result.summary)
  expect(reopened.get(saved.id)?.lastRun?.status).toBe('delivered')
  const privatePath = join(f.dir,'ops',CONNECTOR_STUDIO_FOLDER,'schedule-notices',notice.connectorRef+'.json')
  expect(existsSync(privatePath)).toBe(true)
  const lookup = (id: string) => reopened.get(id)
  expect(connectorNoticeAccess(notice, grant.scope, lookup, () => grant.connection)).toBe('visible')
  expect(connectorNoticeAccess(notice, grant.scope, lookup)).toBe('unavailable')
  expect(connectorNoticeAccess(notice, grant.scope, lookup, () => { throw Error('重连中') })).toBe('unavailable')
  expect(connectorNoticeAccess(notice, grant.scope, lookup, () => 'other')).toBe('revoked')
  outbox.retire(row => connectorNoticeAccess(row, grant.scope, lookup, () => undefined) === 'revoked')
  expect(existsSync(privatePath)).toBe(false)
  after.dispose()
})

it('旧的内联委托与私人摘要在打开后迁入私有目录，普通提醒保持可读', () => {
  const f = fixture(), saved = f.add(), ordinary = {key:'normal',at:f.opts.now().toISOString(),text:'普通提醒',push:'local',attempts:0}
  const old = JSON.parse(readFileSync(f.store.file,'utf8'))
  old.schedules = old.schedules.map((s:{id:string}) => s.id === saved.id ? saved : s)
  writeFileSync(f.store.file,JSON.stringify(old))
  const reopened = new ScheduleStore(f.dir,f.opts)
  expect(reopened.get(saved.id)?.connector).toEqual(grant)
  expect(readFileSync(f.store.file,'utf8')).not.toContain(instruction)
  const path = join(f.dir,'ops','outbox.json'), key='schedule:'+saved.id+':2027-01-01T10:00'
  writeFileSync(path,JSON.stringify([ordinary,{...ordinary,key,schedule:{id:saved.id,title:saved.title,when:'每天 10:00',content:'connector',summary:'只在主人窗口阅读的摘要'}}]))
  const opened = new Outbox(path)
  expect(opened.get(ordinary.key)).toEqual(ordinary)
  expect(readFileSync(path,'utf8')).not.toContain('只在主人窗口阅读的摘要')
  expect(opened.forOwner(opened.get(key)!).schedule?.summary).toBe('只在主人窗口阅读的摘要')
})

it.each(['disable', 'edit', 'remove', 'dispose'])('%s 会中止在途任务，旧任务的稍后返回不会写成功回执', async mutation => {
  const f = fixture(), saved = f.add(), done = Promise.withResolvers<string>()
  let signal: AbortSignal | undefined
  const runner = new ScheduleRunner({store:f.store,outbox:f.outbox,timeZone:f.opts.timeZone, produce: (_s,_slot,_now,active) => {
    signal = active
    return done.promise
  }})
  const tick = runner.tick(new Date('2027-01-01T02:00:02Z'))
  expect(signal?.aborted).toBe(false)
  if (mutation === 'remove') f.store.remove(saved.id)
  else if (mutation === 'dispose') runner.dispose()
  else if (mutation === 'edit') f.store.upsert({id:saved.id,title:'新的安排'},'owner')
  else { f.store.setEnabled(saved.id,false); f.store.setEnabled(saved.id,true) }
  expect(signal?.aborted).toBe(true)
  done.resolve('过期的执行结果')
  await tick
  expect(f.outbox.recent(20)).toHaveLength(0)
  expect(f.store.get(saved.id)?.lastRun).toBeUndefined()
  runner.dispose()
})

it('当地每天十点在夏令时切换后仍是十点，错过宽限不读取', async () => {
  const f = fixture(), saved = f.add()
  const ny = 'America/New_York'
  expect(nextRun(saved,new Date('2027-03-13T16:00Z'),ny)?.toISOString()).toBe('2027-03-14T14:00:00.000Z')
  expect(nextRun(saved,new Date('2027-11-06T15:00Z'),ny)?.toISOString()).toBe('2027-11-07T15:00:00.000Z')
  const run = vi.fn(async () => '已执行')
  const runner = new ScheduleRunner({store:f.store,outbox:f.outbox,timeZone:f.opts.timeZone,produce:run})
  await runner.tick(new Date('2027-01-01T09:00:00Z'))
  expect(run).not.toHaveBeenCalled()
  expect(f.store.get(saved.id)?.lastRun?.status).toBe('missed')
  runner.dispose()
})
