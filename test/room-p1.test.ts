import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkRequest, checkState, interruptPending, reserveCheck } from '../src/dsh/room-checks.ts'
import { NativeRooms, roomSessionId } from '../src/dsh/rooms.ts'
import type { Agent, HostContext, SubagentResult } from '../src/dsh/ports.ts'

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true})
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(),'room-check-'))
  roots.push(root)
  const session = roomSessionId(root,'one'), source = session + ':1'
  mkdirSync(join(root,'ops/rooms'),{recursive:true})
  writeFileSync(join(root,'ops/rooms/one.json'), JSON.stringify({id:'one',title:'one',session,notes:[]}))
  const lead: Agent = {id:session, session:{snapshotEvents:() => [{type:'user/message', seq:1, time:1,
    data:{source:{kind:'user',rpcId:'owner'},content:[{type:'text',text:'核查'}]}}]}}
  const results = [Promise.withResolvers<SubagentResult>(),Promise.withResolvers<SubagentResult>()]
  const started = Promise.withResolvers<void>()
  const dispose = vi.fn(async () => {})
  const start = vi.fn(async ({childId,delivery,parent,prompt}: {childId:string;delivery:string;parent:Agent;prompt:{text:string}[]}) => {
    if (delivery !== 'caller' || parent !== lead) throw Error('wrong parent delivery')
    const index = prompt[0]!.text.endsWith('A') ? 0 : 1
    if (index === 1) started.resolve()
    return {childId,result:results[index]!.promise,dispose}
  })
  const ctx = { on:() => () => {}, agents:{get:() => lead}, get:() => undefined,
    sessionController:{resolveAgent: async () => ({agent:lead})},
    subagents:{rootOf:() => lead, listDescendants:async () => [], startActivation:start,
      getProvider:() => ({inheritsParentContext:false})} } as unknown as HostContext
  const open = () => new NativeRooms(ctx, root, () => [])
  const rooms = open()
  const run = (tasks = ['A','B'], origin=source) => rooms.parallelCheck('one',lead,origin,'batch',tasks,new AbortController().signal)
  const finish = (i:number, text:string) => results[i]!.resolve({stopReason:'completed',output:[{type:'text',text}]})
  return { open, rooms, lead, source, run, finish, results, started:started.promise, start, dispose }
}

describe('native caller delivery and receipt identity', () => {
  it('keeps identities separate from payloads and rejects invalid task sets', () => {
    const first = checkRequest('room','caller','source','one',['A','B'])
    expect(checkRequest('room','caller','source','one',['A','C']).id).toBe(first.id)
    expect(checkRequest('room','caller','source','two',['A','B']).id).not.toBe(first.id)
    expect(checkRequest('room','other','source','one',['A','B']).id).not.toBe(first.id)
    expect(() => checkRequest('room','caller','source','one',['A',''])).toThrow()
    expect(() => checkRequest('room','caller','source','one',Array(5).fill('A'))).toThrow()
    const pending = reserveCheck(first)
    expect(checkState(pending)).toBe('collecting')
    expect(checkState(interruptPending(pending))).toBe('partial')
  })
  it('coalesces concurrent calls and returns declaration order even when B finishes first', async () => {
    const f = fixture()
    await expect(f.run(undefined,'outside')).rejects.toThrow('来源')
    const left = f.run(), right = f.run()
    await f.started
    f.finish(1,'B first')
    const early = await f.rooms.activity('one')
    expect(early.checks[0]?.branches.map(b => b.status)).toEqual(['pending','completed'])
    f.finish(0,'A last')
    const check = await left
    expect(await right).toEqual(check)
    expect(checkState(check)).toBe('ready')
    expect(check.branches.map(b => b.summary)).toEqual(['A last','B first'])
    await expect(f.run(['A','C'])).rejects.toThrow('同一批次')
    expect(await f.run()).toEqual(check)
    expect(f.start).toHaveBeenCalledTimes(2)
    expect((await f.open().activity('one')).checks).toEqual([check])
  })
  it('reports failure without disclosing backend errors or losing the other branch', async () => {
    const f = fixture()
    const run = f.run()
    await f.started
    f.results[0]!.reject(Error('PRIVATE'))
    f.finish(1,'B'.repeat(2100))
    const check = await run
    expect(checkState(check)).toBe('partial')
    expect(check.branches[0]?.status).toBe('failed')
    expect(check.branches[1]?.truncated).toBe(true)
    expect(JSON.stringify(check)).not.toContain('PRIVATE')
  })
  it('times out without waiting for a late result and only disposes the unfinished branch', async () => {
    const timeout = new AbortController()
    vi.spyOn(AbortSignal,'timeout').mockReturnValue(timeout.signal)
    const f = fixture(), run = f.run()
    await f.started
    f.finish(0,'confirmed')
    await f.rooms.activity('one')
    timeout.abort()
    const check = await run
    expect(check.branches.map(b => b.status)).toEqual(['completed','timeout'])
    expect(f.dispose).toHaveBeenCalledTimes(1)
    f.finish(1,'too late')
    expect(await f.run()).toEqual(check)
    expect(f.start).toHaveBeenCalledTimes(2)
  })
})

it('only retries missing work once for the same new batch and rejects forks or changed tasks', async () => {
  const f = fixture()
  const first = f.run()
  await f.started
  f.finish(0,'confirmed')
  f.results[1]!.resolve({stopReason:'completed',output:[]})
  const original = await first
  const rooms = f.open()
  const retry = (batch='two', tasks=['A','B'], from='batch') =>
    rooms.parallelCheck('one',f.lead,f.source,batch,tasks,new AbortController().signal,from)
  await expect(retry('two',['B','A'])).rejects.toThrow('顺序')
  await expect(retry('two',undefined,'missing')).rejects.toThrow('原批次')
  const [second, replay] = await Promise.all([retry(),retry()])
  expect(second).toEqual(replay)
  expect(second.branches[0]).toEqual(original.branches[0])
  expect(second.branches[1]?.childId).not.toBe(original.branches[1]?.childId)
  await expect(retry('fork')).rejects.toThrow('已有补跑')
  await expect(retry('two',undefined,'other')).rejects.toThrow('同一批次')
  expect(f.start).toHaveBeenCalledTimes(3)
})

it('can close new activations without hiding durable results', async () => {
  const f = fixture()
  const run = f.run()
  await f.started
  f.finish(0,'A')
  f.finish(1,'B')
  const check = await run
  vi.stubEnv('CHIEF_DISABLE_ROOM_CHECKS','1')
  try {
    expect(await f.run()).toEqual(check)
    await expect(f.rooms.parallelCheck('one',f.lead,f.source,'other',['A','B'],new AbortController().signal)).rejects.toThrow('已停用')
  } finally { vi.unstubAllEnvs() }
})
