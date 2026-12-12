import {afterEach, describe, expect, it, vi} from 'vitest'
import type {Llm} from '../src/dsh/ports.ts'
import {llmAgreementReader, type AgreementReader} from '../src/dsh/workspace-agreement-model.ts'

type Stream = NonNullable<Llm['stream']>
type Request = Parameters<Stream>[0]
const model = () => ({provider:'synthetic', model:'reader', reasoningEffort:'low'})
const service = (stream?:Stream): Llm => ({
  stream, listProviders:() => [], listModels:async () => [], resolveModelInfo:async () => ({}),
})
const run = (stream:Stream) => llmAgreementReader(() => service(stream), model)
const input = {text:'旧稿.md 改成定稿.md，另配两张图。', phase:'published' as const, generation:2}
const proposal = {intent:'revise', quote:input.text, add:{names:['定稿.md'], minFiles:1, images:2}, remove:{names:['旧稿.md']}}
const signal = new AbortController().signal

function reply(answer:unknown, reason = 'stop', before?:{type:string; blockType?:string}) {
  return run(async function* () {
    const json = typeof answer === 'string' ? answer : JSON.stringify(answer)
    if (before) yield before
    yield {type:'text-delta', text:json.slice(0,5)}
    yield {type:'text-delta', text:json.slice(5)}
    yield {type:'finish', reason:{kind:reason}}
  })
}

afterEach(() => vi.useRealTimers())

describe('工单约定的意图提案', () => {
  it('只发本轮原话、阶段和代次，禁止工具，不附加调用方携带的其他上下文', async () => {
    const calls: Request[] = []
    const port = service(async function* (request) {
      calls.push(request)
      yield {type:'text-delta', text:JSON.stringify(proposal)}
      yield {type:'finish', reason:{kind:'stop'}}
    })
    const selected = {...model(), history:'不得传出', sessionId:'私聊'}
    const read = llmAgreementReader(() => port, () => selected)
    const extra = {...input, history:['旧话'], attachments:['私密.md']}
    expect(await read(extra, signal)).toEqual(proposal)
    expect(calls).toHaveLength(1)
    const request = calls[0]!
    expect(request).toMatchObject({...model(), tools:[]})
    expect(request.messages).toEqual([{role:'user',content:[{type:'text',text:JSON.stringify(input)}]}])
    expect(request.signal).not.toBe(signal)
    expect(request.system).toContain('宿主独立核验')
    expect(JSON.stringify(request)).not.toMatch(/不得传出|私聊|旧话|私密/)
  })

  it.each([
    ['query','上次那份到了哪一步？','active'],
    ['revise','换个角度讲这件事。','published'],
    ['supplement','附录里也留一页给访谈。','initial'],
    ['clarify','按之前那个来。','revision'],
    ['other','今天有太阳。','active'],
  ] as const)('不靠触发词过滤 %s', async (intent,text,phase) => {
    const answer = {intent,quote:text}
    expect(await reply(answer)({text,phase,generation:0},signal)).toEqual(answer)
  })

  it('只保留有原话依据的文件名和显式取消标记，正确处理引号与冒号', async () => {
    const text = '把 "纪要: 草稿" 换成会议记录.md，不再需要配图。'
    const answer = {intent:'revise',quote:text,add:{names:['会议记录.md'],minFiles:1,images:0},remove:{names:[],images:true}}
    expect(await reply(answer)({...input,text},signal)).toEqual(answer)
  })

  it('拒绝附加文字、重复属性、非枚举值、伪造引用和越权字段', async () => {
    const raw = JSON.stringify(proposal)
    for (const answer of [
      '', 'null', '[]', '不是 JSON', '说明 '+raw, raw+' 结束', raw+raw,
      '{"intent":"query","intent":"revise","quote":"旧稿.md"}',
      '{"intent":"revise","quote":"旧稿.md","remove":{"files":false,"f\\u0069les":true,"names":[]}}',
      '{"__proto__":{"files":true},"intent":"query","quote":"旧稿.md"}',
      {intent:'close', quote:'旧稿.md'}, {intent:['query'],quote:'旧稿.md'},
      {intent:'query', quote:' '}, {intent:'query',quote:1}, {intent:'query'},
      {...proposal, intent:'query'}, {...proposal, execute:true}, {...proposal, generation:3},
      {...proposal, quote:'旧稿.md 换成定稿.md'}, {...proposal, quote:'旧稿.md…定稿.md'},
      {...proposal, add:{...proposal.add, names:['虚构的.md']}}, {...proposal, remove:{names:['臆造.md']}},
      {...proposal, add:{...proposal.add, replace:true}}, {...proposal, remove:{names:[],approve:true}},
      {...proposal, add:null}, {...proposal, remove:[]}, {...proposal, add:{names:[]}},
      {...proposal, remove:{files:true}}, {...proposal, remove:{names:[],files:false}},
      {...proposal, remove:{names:[],images:1}}, {...proposal, add:{...proposal.add,names:'定稿.md'}},
      {...proposal, add:{...proposal.add,names:['定稿.md','定稿.md']}},
    ]) expect(await reply(answer)(input,signal)).toBeUndefined()
  })

  it('计数必须是有界整数，禁止路径、超长或重复文件名以及过长的输出', async () => {
    for (const n of [null,'1',true,-1,0.5,101,Number.MAX_SAFE_INTEGER]) {
      for (const key of ['minFiles','images']) {
        expect(await reply({...proposal,add:{...proposal.add,[key]:n}})(input,signal)).toBeUndefined()
      }
    }
    for (const names of [[''],['..'],['../旧稿.md'],['dir\\稿件.md'],['a\n.txt'],['image.png'],['x'.repeat(256)+'.md'],Array.from({length:33},(_,i) => i+'.md')]) {
      const text = '请提交 ' + names.join(' ')
      expect(await reply({intent:'supplement',quote:text,add:{names,minFiles:1,images:0}})({...input,text},signal)).toBeUndefined()
    }
    const text = '问'.repeat(2001)
    expect(await reply({intent:'query',quote:text})({...input,text},signal)).toBeUndefined()
    expect(await reply(JSON.stringify(proposal)+' '.repeat(8192))(input,signal)).toBeUndefined()
  })

  it('不接受模型工具请求、失败、中断或缺失成功结束事件的流', async () => {
    for (const reason of ['error','aborted','tool-calls','length']) {
      expect(await reply(proposal,reason)(input,signal)).toBeUndefined()
    }
    for (const chunk of [{type:'tool-call-delta'},{type:'block-start',blockType:'tool-call'},{type:'block-end',block:{type:'tool-call'}},{type:'error'}]) {
      expect(await reply(proposal,'stop',chunk)(input,signal)).toBeUndefined()
    }
    expect(await run(async function* () {yield {type:'text-delta',text:JSON.stringify(proposal)}})(input,signal)).toBeUndefined()
    expect(await run(async function* () {throw Error('网络中断')})(input,signal)).toBeUndefined()
    expect(await llmAgreementReader(() => undefined,model)(input,signal)).toBeUndefined()
    expect(await llmAgreementReader(() => service(),model)(input,signal)).toBeUndefined()
    expect(await llmAgreementReader(() => {throw Error('未配置')},model)(input,signal)).toBeUndefined()
    expect(await llmAgreementReader(() => service(),() => undefined)(input,signal)).toBeUndefined()
  })

  it('发起前检查本轮数据和取消信号，不截断主人的要求', async () => {
    const stream = vi.fn(async function* () {yield {type:'finish'}})
    const reader = run(stream)
    for (const bad of [{text:' '},{text:'字'.repeat(64001)},{phase:'unsafe'},{generation:-1},{generation:1.1}]) {
      expect(await reader({...input,...bad} as Parameters<AgreementReader>[0],signal)).toBeUndefined()
    }
    expect(await reader(input,AbortSignal.abort())).toBeUndefined()
    expect(stream).not.toHaveBeenCalled()
  })

  it('模型忽略取消时仍按时返回空提案，迟到的失败不会影响下一次判断', async () => {
    vi.useFakeTimers()
    const late = Promise.withResolvers<void>()
    const seen: AbortSignal[] = []
    const reader = run(async function* (request) {
      seen.push(request.signal)
      await late.promise
      yield {type:'finish'}
    })
    const caller = new AbortController()
    const timed = reader(input, signal), cancelled = reader(input, caller.signal)
    caller.abort()
    expect(await cancelled).toBeUndefined()
    await vi.advanceTimersByTimeAsync(8000)
    expect(await timed).toBeUndefined()
    expect(seen.map(item => item.aborted)).toEqual([true,true])
    expect(vi.getTimerCount()).toBe(0)
    late.reject(Error('迟到的失败'))
    expect(await reply(proposal)(input,signal)).toEqual(proposal)
  })
})
