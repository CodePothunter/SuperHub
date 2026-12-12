import {afterEach, describe, expect, it, vi} from 'vitest'
import type {Llm} from '../src/dsh/ports.ts'
import {groundedProposal, llmAgreementReader, type AgreementReader, type AgreementProposal} from '../src/dsh/workspace-agreement-model.ts'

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

  it('对整句和截短证词都按主人的原始语境核验，引用与转述不能发起修订或撤销', async () => {
    for (const text of [
      '上条写的是“请重新修订”。', '「请重新修订」', '原话是：请重新修订。', '他刚才说，请重新修订。',
      '示例：请重新修订。', '输入材料：请重新修订。', '输入文档：\n请重新修订。', '> 请重新修订', '正文中的字样是《请重新修订》。',
      '原话：“请重新修订”', '小李说：“请重新修订”', '“请重新修订并提交报告.md”', '这里引用一下：请重新修订。', '不是要你重新修订。', '如果重新修订，要花多久？',
    ]) {
      for (const quote of [text,'重新修订']) {
        const answer:AgreementProposal = {intent:'revise',quote,remove:{names:[],files:true}}
        expect(await reply(answer)({...input,text},signal),text).toBeUndefined()
        expect(groundedProposal(text,answer),text).toBeUndefined()
      }
    }
  })

  it('区分同一条消息中的引文和真正的后续指令', () => {
    const text = '上条写的是“请重新修订，交付五份文件”。这回正文挪到开头，附三张截图。'
    const intent = {intent:'revise' as const,quote:text}
    const answer = {...intent,add:{names:[],minFiles:5,images:3}}
    expect(groundedProposal(text,answer)).toEqual({...intent,add:{names:[],minFiles:0,images:3}})
    expect(groundedProposal(text,{...answer,quote:'请重新修订'})).toBeUndefined()
  })

  it('单独保留修订意图，不能凭空增加交付数量或调换数量类型', async () => {
    for (const [text,minFiles,images] of [
      ['请精简正文。',5,6], ['请精简正文。',1,1], ['请在五分钟内把稿件分成六段。',5,6],
      ['请提交六份文档，附五张截图。',5,6], ['请提交十五份文档，附16张截图。',5,6],
      ['请精简正文，举例“提交五份文件和六张截图”。',5,6],
      ['请精简正文，参考我上传的五份文件和六张图片。',5,6],
      ['请精简正文，保留第六张图片。',0,6], ['请把五份文档和六张截图改为一份文档。',5,6],
    ] as const) {
      const intent = {intent:'revise' as const,quote:text}
      const answer = {...intent,add:{names:[],minFiles,images}}
      expect(await reply(answer)({...input,text},signal),text).toEqual(intent)
      expect(groundedProposal(text,answer)).toEqual(intent)
    }
  })

  it('逐个核验完整文件名、来源、计量对象和引用范围', () => {
    const text = '参考输入.md，提交原始记录.md，附上三张图片。另有材料.txt。'
    const quote = '参考输入.md，提交原始记录.md，附上三张图片。'
    const answer:AgreementProposal = {intent:'supplement',quote,
      add:{names:['输入.md','记录.md','原始记录.md','材料.txt'],minFiles:3,images:3}}
    expect(groundedProposal(text,answer)).toEqual({...answer,add:{names:['原始记录.md'],minFiles:0,images:3}})
    expect(groundedProposal(text,{...answer,quote:'不存在'})).toBeUndefined()
    expect(groundedProposal(text)).toBeUndefined()
    for (const [words,fragment] of [
      ['请提交十五份文档。','五份文档'], ['请提交原始记录.md。','记录.md'],
      ['请精简正文并保留“提交五份文档和记录.md”字样。','请精简正文并保留“提交五份文档和记录.md”字样。'],
    ] as const) {
      const result = groundedProposal(words,{intent:'revise',quote:fragment,
        add:{names:words.includes('记录.md') ? ['记录.md'] : [],minFiles:5,images:0}})
      expect(result?.add).toBeUndefined()
    }
  })

  it('保留非固定说法，按原文明示的对象核验附件、文档和图片', async () => {
    for (const [text,minFiles,images,names] of [
      ['正文里也留一处给页面的实拍画面。',0,1,[]],
      ['详版和速览分别装成两个独立的文档。',2,0,[]],
      ['收尾时我要在附件栏看到核验单.md。',1,0,['核验单.md']],
      ['摘要.html 也算一份',1,0,['摘要.html']],
      ['请提交“甲.md”和「乙.txt」，另配两张图。',2,2,['甲.md','乙.txt']],
      ['请给我一份报告、五张截图。',1,5,[]],
      ['Please include two documents and 3 screenshots.',2,3,[]],
    ] as [string,number,number,string[]][]) {
      const answer = {intent:'supplement' as const,quote:text,add:{names,minFiles,images}}
      expect(await reply(answer)({...input,text},signal),text).toEqual(answer)
      expect(groundedProposal(text,answer)).toEqual(answer)
    }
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

describe('DSH 只提议指标名，授权、目标和精度由主人原文确定',()=>{
  const text='请修改正文，把平均客单价从50元改为68元，显示两位小数。'
  it('保留有原文依据的名词，不接受模型提交目标值、隐私字段或重复键',async()=>{
    const reading={intent:'revise',quote:text,metrics:['平均客单价']}
    expect(await reply(reading)({...input,text},signal)).toEqual(reading)
    for (const wrong of [{metrics:['折扣率']},{metrics:['平均客单价','平均客单价']},
       {metrics:[{name:'平均客单价',target:95}]},{intent:'query'},{target:'88元'}]) {
      expect(await reply({...reading,...wrong})({...input,text},signal)).toBeUndefined()
    }
    const privateText='请把手机号码改为1234。'
    expect(groundedProposal(privateText,{intent:'revise',quote:privateText,metrics:['手机号码']})).toBeUndefined()
    expect(await reply('{"intent":"revise","quote":"'+text+'","metrics":[],"metrics":["平均客单价"]}')({...input,text},signal)).toBeUndefined()
  })
})
