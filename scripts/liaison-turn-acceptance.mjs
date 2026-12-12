/** Same fixed responses, real packaged DSH dispatch. No credentials, external connectors or archive. */
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {resolve} from 'node:path'

export const inject = ['llm']
const samples = [
  ['qa','你好',null,null,'你好，我可以帮你查询工作区或交办任务。'],
  ['progress','查一下现有工单的进度','chief_workspace',{action:'inspect_resources',resource_kind:'order'},'已查询工作区中的工单。'],
  ['assignment','请在编辑部交给谋士写一篇博客','chief_workspace',{action:'assign',name:'编辑部',staff_name:'谋士',title:'技术博客',promise:'一篇技术博客',handoff:'请写一篇技术博客。'},'已在编辑部交给谋士。'],
  ['memory','还记得我的偏好吗','chief_memory',{action:'show',query:'偏好'},'当前没有可核实的偏好依据。'],
  ['connector','列出已连接的链接器','chief_connectors',{action:'list'},'已查询链接器列表。'],
]

function fixture({sessionId, messages, tools, system}) {
  if (system?.includes('判断主页接口人该续聊还是另开会话')) return 'continue'
  if (!sessionId?.startsWith('chief-liaison-')) return '{"kind":"none"}'
  const start = messages.findLastIndex(row => row.role === 'user' && row.source?.kind === 'user')
  const owner = messages[start]
  const sample = samples.find(row => row[1] === owner?.content?.find(block => block.type === 'text')?.text)
  if (!sample) return '未识别的合成问题'
  const [kind,,name,args,answer] = sample
  const result = messages.slice(start).find(row => row.role === 'tool')
  if (result) {
    console.info('chief-step ' + JSON.stringify({kind,ok:!result.isError}))
    return result.isError ? '工具执行失败' : answer
  }
  const available = tools.some(row => row.name === 'chief_workspace') && (!name || tools.some(row => row.name === name))
  console.info('chief-sample ' + JSON.stringify({kind, available, chars:JSON.stringify(tools).length, count:tools.length}))
  if (!available) return '工具不可见'
  return name ? {type:'tool-call', name, arguments:JSON.stringify(args), id:randomUUID()} : answer
}

async function* reply(request) {
  const response = fixture(request)
  const block = typeof response === 'string' ? {type:'text', text:response} : response
  yield {type:'block-start',index:0,blockType:block.type}
  if (block.type === 'text') yield {type:'text-delta',index:0,text:block.text}
  else yield {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments}
  yield {type:'block-end',index:0,block}
  yield {type:'finish',reason:{kind:block.type === 'text' ? 'stop' : 'tool-calls'}}
}

export function apply(ctx) {
  ctx.on('llm/stream', request => reply(request))
}

const quantile = (rows, p) => rows.sort((a,b) => a-b)[Math.ceil(rows.length*p) - 1]
const read = (logs, tag) => [...logs.matchAll(new RegExp('chief-' + tag + ' (\\{[^\\n]+?\\})', 'g'))].map(match => JSON.parse(match[1]))

async function compare(full, rounds) {
  const {acceptanceHost, until} = await import('./acceptance-host.mjs')
  const host = await acceptanceHost({probe:'liaison-turn-acceptance.mjs',
    extraEnv:{CHIEF_LIAISON_FULL_TOOLS:full ? '1' : '0', CHIEF_LIAISON_TIMING:'1'}})
  try {
    await host.start(90_000)
    const {scope} = await host.api('/v2/bootstrap')
    const api = (path, body) => host.api(path + '?' + new URLSearchParams({scope}), body)
    const {workspace} = await api('/v2/workspaces', {name:'编辑部', requestId:randomUUID()})
    const path = '/v2/workspaces/' + workspace.id
    await api(path + '/staff', {action:'join', staffId:'strategist', duty:'撰稿', requestId:randomUUID()})
    const {sessionId} = await api('/chat')
    const collected = {}
    for (let i = 0; i < rounds; i++) for (const [kind,text,name,,answer] of samples) {
      const offset = host.logs().length
      const requestId = randomUUID()
      await api('/chat', {text,scope,sessionId,mode:'auto',context:{surface:'today'},request_id:requestId})
      const reply = await until(async () => {
        const chat = await api('/chat')
        const ask = chat.messages.find(row => row.requestId === requestId)
        return !chat.busy && ask && chat.messages.find(row => row.role === 'liaison' && row.seq > ask.seq && row.text.trim())
      }, 'fixed ' + kind)
      assert.equal(reply.text.trim(), answer, kind + ' dispatch')
      const logs = host.logs().slice(offset)
      const stages = read(logs,'turn')
      const starts = read(logs,'sample')
      const [sample] = starts
      const extra = starts.length + read(logs,'step').length - 1 - Number(!!name)
      assert.ok(sample?.available, 'required tools on ' + kind)
      const ms = stage => stages.find(row => row.stage === stage)?.ms
      const finish = stages.find(row => row.stage === 'finished')
      assert.ok(finish && ms('firstReply') != null && ms('admitted') != null, 'missing timings ' + JSON.stringify(stages))
      assert.equal(finish.calls, Number(!!name))
      ;(collected[kind] ??= []).push({sample, extra,
        admitted:ms('admitted'), quick:ms('quick'), recall:ms('recall'), firstTool:ms('firstTool'), firstReply:ms('firstReply'), finished:ms('finished')})
    }
    const {orders} = await api(path)
    assert.equal(orders.length, rounds)
    assert.ok(orders.every(row => row.staffId === 'strategist'))
    return Object.fromEntries(Object.entries(collected).map(([kind, rows]) => [kind, {
      n:rows.length, dispatchSuccess:rows.filter(row => row.sample.available).length, extra:rows.reduce((sum,row) => sum+row.extra,0),
      chars:rows[0].sample.chars, tools:rows[0].sample.count,
      ms:Object.fromEntries(Object.keys(rows[0]).slice(2).map(stage => {
        const times = rows.map(row => row[stage]).filter(Number.isFinite)
        return [stage,times.length ? [quantile(times,.5),quantile(times,.95)] : null]
      })),
    }]))
  } finally { await host.dispose() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rounds = 3
  const full = await compare(true,rounds)
  console.log('PASS fixed full catalogue', JSON.stringify(full))
  const scoped = await compare(false,rounds)
  console.log('PASS fixed scoped catalogue', JSON.stringify(scoped))
  assert.ok(scoped.qa.chars < full.qa.chars)
  for (const [kind] of samples) assert.ok(scoped[kind].extra <= full[kind].extra)
}
