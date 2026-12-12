/** 个人记忆进入原生请求：准备、同步注入、请求前核对、送达回执、换段判断与交接标记。 */
import { describe, expect, it } from 'vitest'
import { MEMORY_BINDING, MemoryStaleError, memoryBindingLine, memoryHandoff, stripMemoryBlocks, type MemoryRef, type PreparedMemory } from '../src/core/personal-memory.ts'
import { NativePersonalMemory, boundRefs, contextLines, type NativeMemoryPort } from '../src/dsh/personal-memory-native.ts'
import type { LlmToolRequest, SessionEventLike } from '../src/dsh/ports.ts'
import { LiaisonChat } from '../src/dsh/chat.ts'

const reader = {principal: {kind: 'liaison' as const}, executor: 'dsh' as const}
const refs: MemoryRef[] = [{factId: 'f-1', revision: 1}]
const block = `${MEMORY_BINDING}[["f-1",1]]\n以下是主人此前亲口说过的背景。\n- 主人有一本青岚谱字帖`
const prepared = (patch: Partial<PreparedMemory> = {}): PreparedMemory =>
  ({turnId: 'liaison:r1', reader, epoch: 1, facts: [], refs, text: block, outcome: 'used', ...patch})

function port(patch: Partial<NativeMemoryPort> & {value?: PreparedMemory} = {}) {
  const deliveries: string[] = []
  let usable = true, stale = false
  const value: NativeMemoryPort = {
    prepareTurn: async () => patch.value ?? prepared(),
    assertCurrent: () => { if (stale) throw new MemoryStaleError() },
    recordDelivery: (_prepared, target, state) => { deliveries.push(`${state}:${target.nativeSessionId}`) },
    historyUsable: () => usable,
    ...patch,
  }
  return {value, deliveries, setUsable: (next: boolean) => { usable = next }, setStale: (next: boolean) => { stale = next }}
}
const native = (p: ReturnType<typeof port>) => new NativePersonalMemory(p.value, id => id.startsWith('hq') ? 'liaison' : undefined,
  key => key === 'liaison' ? reader : undefined)
const target = {turnId: 'liaison:r1', sessionId: 'base', executorId: 'liaison'}
const ctx = {reader, turnId: 'liaison:r1', sessionId: 'base', ownerText: '我有哪本字帖？'}

async function drain(stream: AsyncIterable<unknown>) { const out: unknown[] = []; for await (const chunk of stream) out.push(chunk); return out }
const request = (system: string): LlmToolRequest => ({sessionId: 'hq-1', system, messages: []}) as unknown as LlmToolRequest

describe('原生注入', () => {
  it('同步钩子只取本轮准备好的结果，排队中的下一句不会混进当前回合；取用时记“已选”', async () => {
    const p = port(), memory = native(p)
    await memory.prepare('liaison', ctx, target)
    expect(memory.prompt('hq-1', 'liaison:other')).toBe('')
    expect(memory.touched('liaison')).toBe(false)
    expect(memory.prompt('hq-1', 'liaison:r1')).toBe(block)
    expect(memory.prompt('hq-1')).toBe(block)
    expect(p.deliveries).toEqual(['selected:hq-1'])
    expect(memory.touched('liaison')).toBe(true)
    expect(memory.prompt('other-session')).toBe('')
  })

  it('取用前核对：权限变了就丢掉，本轮不带记忆', async () => {
    const p = port(), memory = native(p)
    await memory.prepare('liaison', ctx, target)
    p.setStale(true)
    expect(memory.prompt('hq-1')).toBe('')
    p.setStale(false)
    expect(memory.prompt('hq-1')).toBe('')
    expect(memory.touched('liaison')).toBe(false)
  })

  it('准备出错时本轮不用记忆；“需要澄清”只给澄清提示，不带记忆块', async () => {
    const failing = native(port({prepareTurn: async () => { throw new Error('boom') }}))
    expect((await failing.prepare('liaison', ctx, target)).outcome).toBe('unavailable')
    expect(failing.prompt('hq-1')).toContain('缺少依据')
    expect(failing.prompt('hq-1', 'other-turn')).toBe('')
    expect(failing.touched('liaison')).toBe(false)
    const ask = native(port({value: prepared({outcome: 'ask', text: '', refs: [], clarify: '你说的是哪一本？'})}))
    await ask.prepare('liaison', ctx, target)
    expect(ask.prompt('hq-1')).toBe('〔SuperHub 记忆提示〕你说的是哪一本？')
    expect(ask.touched('liaison')).toBe(false)
  })

  it('请求里带着本轮记忆：模型开始回应才记“已送达”，只记一次；没注入的请求不记', async () => {
    const p = port(), memory = native(p)
    await memory.prepare('liaison', ctx, target)
    await drain(memory.request(request('设定'), async function* () { yield {type: 'text-delta'} }))
    expect(p.deliveries).toEqual([])
    memory.prompt('hq-1')
    await drain(memory.request(request(`设定\n${block}`), async function* () { yield {type: 'start'}; yield {type: 'text-delta'}; yield {type: 'text-delta'} }))
    await drain(memory.request(request(`设定\n${block}`), async function* () { yield {type: 'text-delta'} }))
    expect(p.deliveries).toEqual(['selected:hq-1', 'delivered:hq-1'])
  })

  it('请求里留着已失效的记忆版本：拒绝这次请求；标记行坏了也按失效处理', async () => {
    const p = port(), memory = native(p)
    p.setUsable(false)
    expect(() => memory.request(request(`设定\n${block}`), async function* () {})).toThrow(/失效/)
    p.setUsable(true)
    expect(() => memory.request(request(`设定\n${MEMORY_BINDING}{坏的`), async function* () {})).toThrow(/失效/)
    expect(() => memory.request({...request(`${block}`), sessionId: 'stranger'} as LlmToolRequest, async function* () {})).toThrow(/失效/)
  })

  it('主人本轮让工具改过的条目：本轮剩下的请求照常发出，不记送达；回合结束后恢复拒绝', async () => {
    const p = port(), memory = native(p)
    await memory.prepare('liaison', ctx, target)
    memory.prompt('hq-1')
    p.setUsable(false); p.setStale(true)
    memory.ownerChange('stranger', refs)
    expect(() => memory.request(request(`设定\n${block}`), async function* () {})).toThrow(/失效/)
    memory.ownerChange('hq-1', refs)
    expect(await drain(memory.request(request(`设定\n${block}`), async function* () { yield {type: 'text-delta'} }))).toHaveLength(1)
    expect(p.deliveries).toEqual(['selected:hq-1'])
    const other = `${MEMORY_BINDING}[["f-2",1]]\n- 别的事`
    expect(() => memory.request(request(`设定\n${block}\n${other}`), async function* () {})).toThrow(/失效/)
    memory.finishTurn('hq-1')
    expect(() => memory.request(request(`设定\n${block}`), async function* () {})).toThrow(/失效/)
  })

  it('回合结束清掉用过的结果；还没轮到的那一句留着', async () => {
    const p = port(), memory = native(p)
    await memory.prepare('liaison', ctx, target)
    memory.finishTurn('hq-1')
    expect(memory.current('liaison')).toBeDefined()
    memory.prompt('hq-1')
    memory.finishTurn('hq-1')
    expect(memory.current('liaison')).toBeUndefined()
  })
})

describe('历史与交接', () => {
  const events: SessionEventLike[] = [
    {type: 'system/message', seq: 1, data: {message: {content: [{type: 'text', text: '设定'}]}}},
    {type: 'user/message', seq: 2, data: {source: {kind: 'runtime-context'}, content: [{type: 'text', text: block}]}},
    {type: 'user/message', seq: 3, data: {source: {kind: 'user'}, content: [{type: 'text', text: `${MEMORY_BINDING}[["f-9",1]]`}]}},
  ] as SessionEventLike[]

  it('只看系统提示和运行时上下文里的标记；主人自己贴的标记文字不算', () => {
    expect(contextLines(events)).toContain(`${MEMORY_BINDING}[["f-1",1]]`)
    expect(boundRefs(contextLines(events))).toEqual(refs)
    expect(boundRefs(['无关'])).toEqual([])
    expect(boundRefs([`${MEMORY_BINDING}oops`])).toBeUndefined()
  })

  it('历史里的版本对这位读者失效时要换段；交接文字里的版本标记也算', () => {
    const p = port(), memory = native(p)
    expect(memory.needsFreshHistory(events, reader)).toBe(false)
    p.setUsable(false)
    expect(memory.needsFreshHistory(events, reader)).toBe(true)
    expect(memory.needsFreshHistory([], reader)).toBe(false)
    expect(memory.needsFreshHistory([], reader, [memoryBindingLine(refs)])).toBe(true)
    expect(memory.needsFreshHistory([], reader, [`${MEMORY_BINDING}{坏的`])).toBe(true)
  })

  it('交接只留版本标记，不留记忆正文', () => {
    const text = `## 接着上一段对话\n${block}\n\n主人：你好`
    expect(stripMemoryBlocks(text)).not.toContain('青岚谱')
    expect(stripMemoryBlocks(text)).toContain('主人：你好')
    expect(memoryBindingLine(refs)).toBe(`${MEMORY_BINDING}[["f-1",1]]`)
    expect(memoryBindingLine([])).toBe('')
  })
})

describe('转交出口', () => {
  it('建单、派单、开会话、发会话、讨论和转交执行算转交；查询不算', () => {
    expect(memoryHandoff('chief_inbox', {})).toBe(true)
    expect(memoryHandoff('chief_delegate', {})).toBe(true)
    for (const action of ['assign', 'follow_order', 'start_session', 'send_session']) expect(memoryHandoff('chief_workspace', {action})).toBe(true)
    expect(memoryHandoff('chief_workspace', {action: 'list'})).toBe(false)
    expect(memoryHandoff('chief_room', {action: 'discuss'})).toBe(true)
    expect(memoryHandoff('chief_room', {action: 'read'})).toBe(false)
    expect(memoryHandoff('chief_room_note', {action: 'request_execution'})).toBe(true)
    expect(memoryHandoff('chief_ticket', {action: 'reply'})).toBe(true)
    expect(memoryHandoff('chief_ticket', {action: 'view'})).toBe(false)
    expect(memoryHandoff('chief_lookup', {})).toBe(false)
  })
})

describe('私聊入口', () => {
  it('接口人确认收到之后才登记原话来源；没被接收的话不会成为来源', async () => {
    const registered: string[] = []
    let refuse = true
    const controller = { prompt: async () => refuse ? { error: { code: 'session/unavailable' } } : {} }
    const agent = { id: 'hq', status: 'idle', session: { snapshotEvents: () => [] }, inbox: { nextStep: [], nextTurn: [] } }
    const chat = new LiaisonChat(controller as never, 'hq', async () => agent as never, () => [], undefined, undefined, undefined, undefined, undefined,
      async requestId => () => { registered.push(requestId) })
    await expect(chat.say('我有一本青岚谱字帖', 'auto', undefined, 'r1')).rejects.toThrow()
    expect(registered).toEqual([])
    refuse = false
    await chat.say('我有一本青岚谱字帖', 'auto', undefined, 'r2')
    expect(registered).toEqual(['r2'])
  })
})
