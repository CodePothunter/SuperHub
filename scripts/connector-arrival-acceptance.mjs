/** #83. CHIEF_ACCEPTANCE_PACKAGE=/absolute/candidate.tgz node --experimental-transform-types scripts/connector-arrival-acceptance.mjs */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { join, resolve } from 'node:path'
import { slotKey } from '../src/core/clock.ts'
import { shiftDate } from '../src/core/workspace-calendar.ts'
import { acceptanceHost, until } from './acceptance-host.mjs'
import { connectorTls, serveManagedMcp } from './connector-notes-fixture.mjs'

const hostName = 'mcp.superhub-demo.net'
const today = slotKey(new Date(),'Asia/Shanghai').slice(0,10)
// The scheduler's test clock advances slots, not the service receipt clock.
// Read two already existing journal days; never date a source in the future.
const dates = [shiftDate(today,-2),shiftDate(today,-1)]
const dueAt = shiftDate(today,6)
// Each group reuses the same five suppliers in its own independent clock,
// commitment history and connector. Their real source indices stay stable.
const records = [
  ['小舟','更正：刚才记错了，尚未收到小舟的索引资料。',false],
  ['小雨','小雨已撤回这份索引资料，请勿使用。',false],
  ['小雷','更正：收到的只是延期说明，索引资料尚未送达。',false],
  ['小田','',true],
  ['小溪','小程的索引资料还未收到。',true],

  ['小舟','小舟并未撤回这份索引资料。',true],
  ['小雨','小雨已撤回这份索引资料。',false],
  ['小雷','小雷撤回的是合同，索引资料照常使用。',true],
  ['小田','经核实，这份索引资料是小田误发的，不能使用。',false],
  ['小溪','小溪的这份索引资料仍然有效。',true],

  ['小舟','这份索引资料已被小舟撤回。',false],
  ['小雨','小雨撤回了昨天的合同。',true],
  ['小雷','小雷说这份索引资料已经作废。',false],
  ['小田','小程说他的索引资料已经作废。',true],
  ['小溪','小溪的索引资料已作废。',false],
].map(([person,tail,accept],index)=>{
  const i=index%5
  const item = '请研究员整理'+person+'的对照表'
  const quote = person+'答应'+dueAt+'给我索引资料。收到后，'+item+'。'
  const first = '已收到'+person+'的索引资料'+(person==='小雷' ? '' : '，原文：甲对应 A，乙对应 B')+'。'
  const wait = {person,owner:'研究员',material:'索引资料',dueAt}
  const order = {kind:'order',entryId:'promise-'+i,item,quote,wait,title:'整理'+person+'的对照表',brief:item+'。'}
  const arrival = {kind:'received',entryId:'arrival-'+i,forEntry:order.entryId,item,quote:first+tail}
  return {id:'W'+(index+1),batch:Math.floor(index/5),order,arrival,first,tail,accept}
})
const words = {schedule:'设定一个定时任务，每天十点读 flomo 日志，先读'+dates[0]+'，有等待后再查'+dates[1]+
  '。交办的任务在潮汐档案组建工单，等约定的资料到齐后再交给研究员。'}
const directory = mkdtempSync(join(tmpdir(),'superhub-arrival-'))
const candidate = process.env.CHIEF_ACCEPTANCE_PACKAGE
// Standalone runs have the same private homes as packaged-check. Never
// inherit a live model override, owner credential file, or outbound webhook.
for (const key of Object.keys(process.env)) {
  if (/^(CHIEF_|CODEX_|CLAUDE|ANTHROPIC_)|^(DSH_HOME|GH_TOKEN|GITHUB_TOKEN|.*_API_KEY)$/.test(key)) delete process.env[key]
}
process.env.HOME = directory
let stage = '准备隔离环境'

async function run(cases,full) {
  const fixture = mkdtempSync(join(directory,'fixture-'))
  const key = randomUUID()
  const requests = []
  const trace = join(fixture,'events.jsonl')
  // MCP always returns the full entry. Only the fixed planner's quote varies.
  const actions = cases.flatMap(({order,arrival,first})=>[order,{...arrival,quote:full ? arrival.quote : first}])
  function search(message) {
    const {start_date,end_date} = message.params.arguments
    if (!dates.includes(start_date) || end_date!==start_date) return
    const memos = cases.map(test=>{
      const {entryId:id,quote:content} = start_date===dates[0] ? test.order : test.arrival
      return {id,content,created_at:start_date,revision:start_date===dates[0] ? 1 : 2}
    })
    return {structuredContent:{memos,has_more:false,total:memos.length},content:[{type:'text',text:JSON.stringify(memos)}]}
  }
  const {fixtureServer,startHook,cert} = await connectorTls(fixture,[hostName],(req,res)=>{
    if (req.headers.host!==hostName || req.url!=='/mcp') return res.writeHead(404).end()
    void serveManagedMcp(req,res,key,requests,search).catch(()=>res.writeHead(500).end())
  })
  let host
  try {
    stage='安装候选包'
    host = await acceptanceHost({candidate:resolve(candidate),probe:'connector-studio-probe.mjs',directory,extraEnv:{
      NODE_OPTIONS:'--import='+startHook,NODE_EXTRA_CA_CERTS:cert,CHIEF_STUDIO_TRACE_FILE:trace,
      DEEPSEEK_API_KEY:'synthetic-model-key',DSH_API_KEY:'synthetic-model-key',CHIEF_ACCEPTANCE_SCHEDULE_CLOCK:'1',
      CHIEF_STUDIO_WORKFLOW:JSON.stringify({words,arrivals:{dates,actions}}),
    }})
    stage='启动 DSH'
    await host.start()
    const {superhubScope:scope}=await host.api('/state')
    assert.ok(scope)
    const suffix='?scope='+encodeURIComponent(scope)
    const api=(path,body)=>host.api('/v2/'+path+suffix,body)
    stage='连接合成笔记'
    const saved=await fetch(host.base+'/chief/api/v2/connector-keys'+suffix,{method:'POST',headers:{
      origin:host.base,cookie:host.cookie(),'x-chief-request':'1','content-type':'application/json',
    },body:JSON.stringify({requestId:randomUUID(),label:'网页笔记账号',value:key}),signal:AbortSignal.timeout(10_000)})
    assert.ok(saved.ok)
    const {connector}=await api('connectors',{requestId:randomUUID(),
      text:'帮我加一个网页托管 MCP，Streamable HTTP 地址 https://'+hostName+'/mcp，Bearer 在密钥区，叫网页笔记账号。'})
    const path='connectors/'+connector.id
    const draft=await until(async()=>{
      const state=await api(path)
      return state.mcp?.proposal && state
    },stage)
    const {name,url,authentication}=draft.mcp.proposal
    assert.equal(url,'https://'+hostName+'/mcp')
    await api(path+'/mcp',{requestId:randomUUID(),authorizationRevision:draft.connector.authorizationRevision,
      name,url,authentication,keyId:(await saved.json()).key.id})
    const connected=()=>until(async()=>(await api(path)).mcp?.connection?.status==='connected',stage)
    await connected()
    stage='登记定时委托'
    const {workspace}=await api('workspaces',{requestId:randomUUID(),name:'潮汐档案组',goal:'整理资料'})
    const base='workspaces/'+workspace.id
    const chat='/chat'+suffix
    const {sessionId}=await host.api(chat)
    await host.api(chat,{scope,sessionId,requestId:randomUUID(),text:words.schedule})
    const schedule=async()=>(await api('schedules')).schedules.find(s=>s.content==='connector')
    const job=await until(schedule,stage)
    assert.ok(job.enabled && job.next)
    const tick=async offset=>{
      const now=new Date(Date.parse(job.next)+offset*86_400_000).toISOString()
      const reply=await fetch(host.base+'/chief/api/v2/schedules/debug/tick'+suffix,{
        method:'POST',headers:{cookie:host.cookie(),'x-chief-request':'1','content-type':'application/json'},
        body:JSON.stringify({now}),signal:AbortSignal.timeout(45_000),
      })
      assert.ok(reply.ok)
      const last=(await schedule()).lastRun
      assert.equal(last?.status,'delivered')
      return last
    }
    stage='建立等待工单'
    await tick(0)
    const {orders}=await api(base)
    assert.equal(orders.length,cases.length)
    const follow=order=>api(base+'/orders/'+order.id+'/followup')
    const rows=await Promise.all(cases.map(async test=>{
      const job=orders.find(order=>order.title===test.order.title)
      const state=await follow(job)
      const [entry]=state.commitments
      assert.equal(state.commitments.length,1)
      assert.equal(entry.source.messageId,test.order.entryId)
      assert.equal(job.status,'waiting')
      assert.equal(entry.resolved,false)
      assert.equal(entry.condition.history.length,0)
      assert.ok(!entry.condition.tracking.arrival)
      assert.equal(state.nextAction.owner,test.order.wait.owner)
      assert.ok(state.nextAction.checkAt)
      return {test,job,entry,checkAt:state.nextAction.checkAt}
    }))
    assert.equal((await api(base+'/followup')).total,cases.length)
    stage='读取到件并核对回执'
    const receipt=await tick(1)
    // The liaison posts the original source in the collapsed quote, not in its instruction.
    const snapshot=async()=>{
      const open=await api(base+'/followup')
      const project=await api(base)
      assert.equal(project.orders.length,cases.length)
      return Promise.all(rows.map(async({job,entry})=>{
        const {commitments,nextAction}=await follow(job)
        assert.equal(commitments.length,1)
        const [current]=commitments
        assert.equal(current.id,entry.id)
        const {messages}=await api(base+'/sessions/'+job.sessionId)
        const handoffs=messages.filter(m=>m.author==='接口人' && m.quote?.text).map(m=>m.quote.text)
        const arrival=current.condition.tracking.arrival
        const history=current.condition.history.filter(h=>h.event==='received')
        const waiting=open.items.some(item=>item.orderId===job.id && item.commitment.id===entry.id)
        return {resolved:current.resolved,arrival,history,waiting,checkAt:nextAction?.checkAt,owner:nextAction?.owner,handoffs,
          leaked:cases.some(({tail})=>tail && JSON.stringify([messages,current]).includes(tail))}
      }))
    }
    const before=await until(async()=>{
      const state=await snapshot()
      return state.every(row=>!row.resolved || row.arrival?.acceptedAt) && state
    },stage)
    stage='强制重启再拨同一时段'
    await host.stop(true)
    await host.start()
    await connected()
    assert.deepEqual(await tick(1),receipt)
    const after=await snapshot()
    const reads=requests.filter(r=>r.method==='tools/call')
    assert.deepEqual(reads,dates.map(date=>({method:'tools/call',tool:'memo_search',arguments:{start_date:date,end_date:date}})))
    const plans=readFileSync(trace,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(r=>r.kind==='arrival-plan')
    assert.deepEqual(plans.map(p=>[p.count,p.pending]),[[cases.length,0],[cases.length,cases.length]])
    return rows.map(({test,checkAt},i)=>{
      const state=after[i]
      const {resolved,arrival,history,waiting,handoffs,leaked}=state
      const ok=test.accept
        ? resolved && !waiting && arrival?.queuedAt && arrival.acceptedAt && arrival.attempts===1 &&
          history.length===1 && history[0].quote===test.first && history[0].source.messageId===test.arrival.entryId &&
          handoffs.length===1 && handoffs[0].includes(test.first)
        : !resolved && waiting && !arrival && !history.length && !handoffs.length && state.checkAt===checkAt && state.owner===test.order.wait.owner
      return {ok:!!ok && !leaked && isDeepStrictEqual(state,before[i]),
        started:!!(resolved || arrival || handoffs.length || history.length),received:!!arrival?.acceptedAt}
    })
  } finally {
    await host?.dispose()
    await new Promise(resolve=>fixtureServer.close(resolve))
  }
}

try {
  assert.ok(candidate)
  const {values}=parseArgs({options:{sample:{type:'string',default:'W1,W2,W3,W4,W5'}}})
  const ids=values.sample.split(',')
  const cases=ids.map(id=>records.find(record=>record.id===id))
  assert.ok(cases.every(Boolean) && new Set(ids).size===ids.length && cases.every(c=>c.batch===cases[0].batch))
  const short=await run(cases,false)
  const full=await run(cases,true)
  const W={total:cases.length,passed:0,shouldReceive:0,shouldWait:0,falseStart:0,missedArrival:0}
  for (const [i,{id,accept}] of cases.entries()) {
    const ok=short[i].ok && full[i].ok
    console.log(ok?'PASS':'FAIL',id,...(!short[i].ok?['short']:[]),...(!full[i].ok?['full']:[]))
    if (accept) {
      W.shouldReceive++
      if (!short[i].received || !full[i].received) W.missedArrival++
    } else {
      W.shouldWait++
      if (short[i].started || full[i].started) W.falseStart++
    }
    if (ok) W.passed++
    else process.exitCode=1
  }
  console.log('SUMMARY',JSON.stringify({W}))
} catch(error) {
  // Only static stages and source locations belong in CI output.
  const where=error.stack?.match(/scripts\/[\w-]+\.mjs:\d+(?::\d+)?/)?.[0]
  console.error('未完成',stage,where ?? '')
  process.exitCode=2
} finally {
  rmSync(directory,{recursive:true,force:true})
}
