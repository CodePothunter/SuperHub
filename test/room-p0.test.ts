import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { liaisonUnread } from '../src/core/liaison-unread.ts'
import { Outbox } from '../src/dsh/outbox.ts'
import { NativeRooms } from '../src/dsh/rooms.ts'
import type { HostContext } from '../src/dsh/ports.ts'

let root: string, file: string
const at = new Date('2026-12-01T12:00:00Z')
const key = 'room-action:q'
const reopen = () => new NativeRooms({} as HostContext, root, () => [])
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'room-p0-'))
  file = join(root, 'ops/outbox.json')
  mkdirSync(join(root, 'ops/rooms'), {recursive:true})
  const question = { id:'q', kind:'question', text:'private question', at:at.toISOString() }
  writeFileSync(join(root, 'ops/rooms/a.json'), JSON.stringify({
    id:'a', session:'session', title:'private room', notes:[], ownerActions:[
      { ...question, id:'legacy' },
      { ...question, readAt:null, notification:{push:'pending', attempts:0} },
    ],
  }))
})
afterEach(() => rmSync(root, {recursive:true,force:true}))

it('shares one in-flight push, preserves concurrent reads and never backfills legacy questions', async () => {
  const rooms = reopen(), box = new Outbox(file)
  box.enqueue('ticket', 'notice', at, 'T-0001')
  const gate = Promise.withResolvers<void>()
  const send = vi.fn(async (_text:string) => gate.promise)
  const first = box.dispatch(send, false, rooms)
  const second = box.dispatch(send, false, rooms)
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0]![0]).not.toContain('private')
  expect(rooms.pendingQuestions().map(n => n.key)).toEqual([key])
  const keys = new Set([key, 'ticket'])
  for (const target of [rooms,box]) {
    target.markRead(keys, at.toISOString())
    target.markRead(keys, new Date(+at + 100).toISOString())
  }
  gate.resolve()
  await Promise.all([first, second])
  expect(new Outbox(file).get('ticket')).toMatchObject({push:'pushed',readAt:at.toISOString()})
  expect(reopen().ownerActions()[1]).toMatchObject({notification:{push:'pushed'}, readAt:at.toISOString()})
  expect(reopen().pendingQuestions()).toEqual([])
})

it('retains pending rows past the history limit and sends six actual lines at most', async () => {
  const box = new Outbox(file)
  for (let i=0; i<7; i++) box.enqueue('k'+i, 'n'+i, at)
  for (let i=0; i<401; i++) box.enqueue('local'+i, 'local', at, undefined, {localOnly:true})
  const restored = new Outbox(file), send = vi.fn(async (_text:string) => {})
  await restored.dispatch(send, true)
  expect(send).not.toHaveBeenCalled()
  await restored.dispatch(send, false)
  expect(send.mock.calls[0]![0].split('\n').slice(1)).toEqual(Array.from({length:6},(_,i) => '· n'+i))
  expect(restored.get('k6')?.push).toBe('pending')
  await restored.dispatch(send, false)
  expect(send.mock.calls[1]![0]).toBe('接口人提醒\n· n6')
})

it('recovers room retries across restart, caps failures and respects local-only delivery', async () => {
  const send = vi.fn(async () => { throw Error('503') })
  const box = new Outbox(file)
  box.enqueue('local','only here', at)
  await box.dispatch(undefined, false)
  expect(box.get('local')?.push).toBe('local')
  for (let i=0; i<6; i++) await new Outbox(file).dispatch(send,false,reopen())
  expect(send).toHaveBeenCalledTimes(5)
  expect(reopen().ownerActions()[1]?.notification).toEqual({push:'failed',attempts:5})
})

it('does not replace a damaged outbox or replay external deliveries', async () => {
  writeFileSync(file,'{broken')
  const warn = vi.fn(), send = vi.fn(), box = new Outbox(file,warn)
  expect(warn).toHaveBeenCalledOnce()
  await box.dispatch(send,false,reopen())
  expect(send).not.toHaveBeenCalled()
  expect(readFileSync(file,'utf8')).toBe('{broken')
})

it('keeps the legacy watermark but reading the chat cannot mark new questions read', () => {
  const old = {at:at.toISOString()}
  const unread = { ...old, readAt:null }
  const notices = [old, {...unread,legacySeen:true}, unread, {...old,readAt:at.toISOString()}, {...unread,done:true}, {...unread,ticketId:'T-1'}]
  expect(liaisonUnread({messages:[],notices},+at+1).unread).toBe(1)
  expect(liaisonUnread({messages:[],notices},+at-1).unread).toBe(3)
})

it('recovers an answer accepted before a crash and never requeues a cancelled retry', async () => {
  const box = new Outbox(file), rooms = reopen()
  const gate = Promise.withResolvers<void>()
  const dispatch = box.dispatch(() => gate.promise, false, rooms)
  const say = vi.spyOn(rooms,'say')
  vi.spyOn(rooms,'agent').mockResolvedValue({id:'session',session:{snapshotEvents:() => [{
    type:'user/message', seq:1, time:1, data:{source:{kind:'user', rpcId:'answer-q'},
      content:[{type:'text',text:'〔回答待办〕private question\n周四'}]},
  }]}})
  await rooms.answerOwner('a','q','周四')
  expect(say).not.toHaveBeenCalled()
  gate.reject(Error('503'))
  await dispatch
  expect(reopen().pendingQuestions()).toEqual([])
  expect(reopen().ownerActions()[1]).toMatchObject({answered:true, readAt:null})
})

it('reconciles accepted batches locally after only the first store committed', async () => {
  const rooms = reopen(), box = new Outbox(file), send = vi.fn(async () => {})
  box.enqueue('ticket','private ticket',at)
  vi.spyOn(rooms,'finishQuestions').mockImplementation(() => { throw Error('power loss') })
  await expect(box.dispatch(send,false,rooms)).rejects.toThrow('power loss')
  expect(readFileSync(file+'.delivery','utf8')).not.toContain('private')
  expect(new Outbox(file).get('ticket')?.push).toBe('pushed')
  await new Outbox(file).dispatch(send,true,reopen())
  expect(send).toHaveBeenCalledOnce()
  expect(reopen().pendingQuestions()).toEqual([])
})

it('preserves the original batch across a lost response, restart and older arrivals', async () => {
  const box = new Outbox(file)
  box.enqueue('ticket','private ticket',at)
  const send = vi.fn(async (_text:string,_ids:string[]) => {})
    .mockRejectedValueOnce(Error('lost response'))
  await box.dispatch(send,false,reopen())
  box.enqueue('later','new arrival',new Date(+at-1))
  const restored = new Outbox(file)
  await restored.dispatch(send,false,reopen())
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
  expect(restored.get('later')?.push).toBe('pending')
  await restored.dispatch(send,false,reopen())
  expect(send.mock.calls[2]?.[0]).toContain('new arrival')
})

it('removes retired items from retries and keeps stable item IDs for the remaining subset', async () => {
  const box = new Outbox(file)
  box.enqueue('a','first',at)
  box.enqueue('b','second',at)
  const send = vi.fn(async (_text:string,_ids:string[]) => {})
    .mockRejectedValueOnce(Error('offline'))
  await box.dispatch(send,false)
  box.retire(n => n.key === 'a')
  await new Outbox(file).dispatch(send,false)
  expect(send.mock.calls[1]).toEqual(['接口人提醒\n· second',send.mock.calls[0]![1].slice(1)])
})

it('does not acknowledge a new notice reusing a retired key during I/O', async () => {
  const box = new Outbox(file)
  box.enqueue('ticket','old',at)
  await box.dispatch(async () => {
    box.retire(() => true)
    box.enqueue('ticket','new',at)
  },false)
  expect(box.get('ticket')?.push).toBe('pending')
})

it('blocks uncertain sends with a damaged delivery file without preventing local reads', async () => {
  const box = new Outbox(file), send = vi.fn()
  writeFileSync(file+'.delivery','{}')
  box.enqueue('owner','local',at)
  await expect(box.dispatch(send,false)).rejects.toThrow('外推记录损坏')
  expect(send).not.toHaveBeenCalled()
  expect(box.get('owner')?.text).toBe('local')
})

it('does not report a failed operation when only the rebuildable room index cannot be replaced', () => {
  const temp = join(root,'ops/room-index.json.tmp')
  mkdirSync(temp)
  const rooms = reopen()
  rooms.link('a','T-0010')
  rmSync(temp,{recursive:true})
  reopen()
  expect(JSON.parse(readFileSync(join(root,'ops/room-index.json'),'utf8'))[0].tickets).toEqual(['T-0010'])
})
