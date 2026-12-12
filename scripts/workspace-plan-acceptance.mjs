/** #85. Exercise the installed plugin through the owner API. The model probe is
 * also loaded by the disposable DSH process and may only import Node builtins. */
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {appendFileSync,existsSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const testFile='perf.mjs'
const testCommand='node --test '+testFile
const marker='【计划步骤】'
const task='请分别给出技术、产品和生态的核对结论。'
const measurement='吞吐量实测 10 次/秒，要求 ≥ 20 次/秒'
const directions=['技术','产品','生态']
const findings=['技术验证通过。','产品验证通过。','生态验证通过。']
const summary=findings.join('')
const late='这份过期结论不应被采用。'
const digest=value=>createHash('sha256').update(value).digest('hex')
const control=home=>join(home,'plan-scenario.json')
const log=(home,scenario)=>join(home,'plan-observations-'+scenario+'.jsonl')
const read=file=>existsSync(file) ? readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(row=>JSON.parse(row)) : []

export const inject=['llm']
export function apply(ctx) { ctx.on('llm/stream',request=>reply(request)) }

async function fixed({messages,sessionId,tools}) {
  const home=process.env.DSH_HOME
  if (!existsSync(control(home))) return '{}'
  const state=()=>JSON.parse(readFileSync(control(home),'utf8'))
  const {scenario,workspace,hold,failFirst,signal}=state()
  process.env.CHIEF_WORKSPACE_CHECKS=workspace
  const path=log(home,scenario)
  const prompts=messages.flatMap(message=>(message.content ?? []).map(part=>part.text ?? ''))
  const last=prompts.findLast(text=>text.includes(marker) || text.includes('工单分工独立核查') || text.includes('工单分工提案')) ?? ''
  if (last && !last.includes(task)) throw Error('执行回合没有收到当前工单目标')
  const session=digest(sessionId || '').slice(0,16)
  const bytes=Buffer.byteLength(JSON.stringify(tools ?? []))
  const record=row=>appendFileSync(path,JSON.stringify({at:Date.now(),...row})+'\n',{mode:0o600})
  if (last.includes('工单分工独立核查')) {
    const {content}=JSON.parse(last.split('\n').find(line=>line.startsWith('{"archivedImageCount":')))
    const quote=findings.find(sentence=>content.includes(sentence))
    record({id:'review',bytes,session,isolated:!tools?.length && !!quote && !prompts.join('\n').includes('核查私有判断')})
    return JSON.stringify({verdict:'pass',quote,falsifier:'缺少原始记录',observation:'核查私有判断'+session})
  }
  if (last.includes('工单分工提案')) {
    record({id:'proposal',bytes,session,isolated:!tools?.length})
    return last.split('\n').find(line=>line.startsWith('{"input":'))
  }
  const id=last.split(marker).at(-1).match(/"id"\s*:\s*"([a-zA-Z0-9_-]+)"/)?.[1]
  if (!id) {
    const learning=prompts.some(text=>text.startsWith('{"kind":"delivery"'))
    record({id:learning?'learning':'other',bytes,session})
    const input=prompts.findLast(text=>text.startsWith('{"turn":'))
    if (input) return JSON.stringify({kind:'none'})
    if (prompts.some(text=>text.includes('"本轮成果"'))) return JSON.stringify({verdict:'pass',message:'资料齐全。',gaps:[]})
    return '{}'
  }
  const failed=!!failFirst && id==='work1' && !read(path).some(row=>row.id===id)
  const measured=id==='perf' && messages.some(m=>m.role==='tool' && m.toolCallId==='test-perf')
  record({id,bytes,session,failed,measured})
  if (id==='perf' && !measured) {
    return {type:'tool-call',id:'test-perf',name:'bash',arguments:JSON.stringify({command:testCommand,description:'运行指定的本地加测'})}
  }
  // A barrier proves actual overlap even on a loaded runner. It is never
  // used in the timed workload. A missing third call must fail the assertion.
  if (hold==='parallel' && id.startsWith('work')) {
    for (let i=0;i<300 && !['work1','work2','work3'].every(key=>read(path).some(row=>row.id===key));i++) await sleep(25)
  }
  if (hold===id) {
    for (let i=0;i<600 && state().hold===id;i++) await sleep(50)
  }
  await sleep(25)
  record({end:id})
  if (hold===id) return late
  if (failed) return '[PASS]'
  if (signal && id==='work1') return JSON.stringify({finding:findings[0]+measurement+'。',
    performanceRisk:{metric:'吞吐量',observed:10,limit:20,relation:'below',unit:'次/秒',quote:measurement}})
  if (id==='summary') return summary+(last.includes('perf.mjs 测试通过。')?'perf.mjs 测试通过。':'')
  if (id==='more') return '公开材料与记录一致。'
  if (id==='perf') return 'perf.mjs 测试通过。'
  return findings[Number(id.slice(4))-1] ?? '[PASS]'
}
async function* reply(request) {
  const out=await fixed(request)
  const block=typeof out==='string' ? {type:'text',text:out} : out
  yield {type:'block-start',index:0,blockType:block.type}
  if (block.type==='text') yield {type:'text-delta',index:0,text:block.text}
  else yield {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments}
  yield {type:'block-end',index:0,block}
  yield {type:'finish',reason:{kind:block.type==='text'?'stop':'tool-calls'}}
}

// Build only the input through the same public client helper as the UI. All
// expected work, calls, timing relations and outcome checks below are fixed.
function command(draftPlan,plan,{mode='balanced',slots=3,reviews=2,performance=false,risk=false,hard,action='start'}={}) {
  const options={mode,slots,reviews,risk,stopPerformance:false,stable:false}
  return {requestId:randomUUID(),action,input:plan.input,expectedVersion:plan.run?.version ?? 0,
    options,performance,directions,proposal:draftPlan(plan.input,directions,options,performance),hard}
}

function assertResults(run) {
  assert.equal(run.status,'completed')
  assert.ok(findings.every(sentence=>run.result?.includes(sentence)),'读取三份原始结论及汇总')
  assert.ok(!run.result.includes(late))
  assert.ok(run.steps.every(s=>s.state==='done' || s.state==='skipped'))
  assert.ok(run.unknown.includes('micros'),'不可见的实际费用仍为未知')
}
function checkDispatch(events,parallel) {
  const starts=events.filter(row=>row.id?.startsWith('work'))
  const ends=events.filter(row=>row.end?.startsWith('work'))
  assert.deepEqual(starts.map(row=>row.id).sort(),['work1','work2','work3'])
  assert.equal(ends.length,3)
  if (parallel) {
    assert.equal(new Set(starts.map(row=>row.session)).size,3)
    assert.ok(starts.at(-1).at<ends[0].at,'三支均已进入模型，第一支才返回')
  } else {
    for (let i=1;i<starts.length;i++) assert.ok(starts[i].at>=ends[i-1].at,'只有一个并发位时自动排队')
  }
  const reviews=events.filter(row=>row.id==='review')
  assert.equal(reviews.length,2)
  assert.equal(new Set(reviews.map(r=>r.session)).size,2)
  assert.ok(reviews.every(r=>r.isolated && !starts.some(s=>s.session===r.session) && r.at>=ends.at(-1).at))
  assert.equal(events.filter(row=>row.id==='summary').length,1)
}

export async function createPlanWorkspace(api) {
  const workspace=(await api('/workspaces',{name:'分工验收',goal:'仅核对合成材料'})).workspace.id
  const base='/workspaces/'+workspace
  for (const name of ['技术研究员','产品负责人','生态分析师','独立核查甲','独立核查乙']) {
    const brief='核对本项目材料，列出事实依据和适用条件'
    const {members}=await api('/staff',{action:'create',name,brief})
    const staffId=members.find(m=>m.name===name).id
    await api(base+'/staff',{action:'join',staffId,duty:brief})
  }
  return workspace
}

export function stagePlan(home,workspace,{scenario=randomUUID(),...values}={}) {
  const file=control(home)
  writeFileSync(file+'.tmp',JSON.stringify({workspace,scenario,...values}),{mode:0o600})
  renameSync(file+'.tmp',file)
  return scenario
}

async function run() {
  const [arg,count,...extra]=process.argv.slice(2)
  const benchmark=arg==='--benchmark'
  const samples=Number(count ?? 20)
  assert.ok((!arg || benchmark) && !extra.length && Number.isSafeInteger(samples) && samples>=2 && samples<=100,'用法: [--benchmark [2..100]]')
  assert.ok(process.env.CHIEF_ACCEPTANCE_PACKAGE,'请用 CHIEF_ACCEPTANCE_PACKAGE 指定安装包')
  const candidate=resolve(process.env.CHIEF_ACCEPTANCE_PACKAGE)
  const sha256=digest(readFileSync(candidate))
  const empty=mkdtempSync(join(tmpdir(),'chief-plan-home-'))
  process.once('exit',()=>rmSync(empty,{recursive:true,force:true}))
  process.env.HOME=empty
  for (const key of Object.keys(process.env)) {
    if (/^(?:CHIEF_|CODEX_|CLAUDE|ANTHROPIC_|DSH_HOME$|GH_TOKEN$|GITHUB_TOKEN$|.*_API_KEY$)/.test(key)) delete process.env[key]
  }
  process.env.CHIEF_ACCEPTANCE_BASE=join(empty,'tools')
  const {draftPlan}=await import('../src/core/workspace-plan.ts')
  const {acceptanceHost,until}=await import('./acceptance-host.mjs')
  const host=await acceptanceHost({candidate,probe:'workspace-plan-acceptance.mjs',startupTimeout:120_000})
  let scope,workspace,base
  const api=(path,body)=>host.api('/v2'+path+'?'+new URLSearchParams({scope}),body && {requestId:randomUUID(),...body})
  const stage=values=>stagePlan(host.home,workspace,values)
  async function reboot() {
    await host.stop(true)
    await host.start()
    assert.equal((await host.api('/v2/bootstrap')).scope,scope)
  }
  async function setup() {
    await host.start()
    scope=(await host.api('/v2/bootstrap')).scope
    workspace=await createPlanWorkspace(api)
    base='/workspaces/'+workspace
  }
  async function make({hold,failFirst,signal,...options}={}) {
    const scenario=randomUUID()
    stage({scenario,hold,failFirst,signal})
    const events=()=>read(log(host.home,scenario))
    const directory=options.performance ? mkdtempSync(join(host.work,'project-')) : undefined
    if (directory) writeFileSync(join(directory,testFile),"import test from 'node:test'\ntest('fixture-perf',()=>{})")
    const {order}=await api(base+'/orders',{title:'评估开源项目',promise:task,planFirst:true,
      ...directory && {directory,permission:'ask'}})
    const path=base+'/orders/'+order.id+'/plan'
    const get=async()=>(await api(path)).plan
    const post=body=>api(path,body)
    const plan=await get()
    assert.ok(plan.enabled,'工单须具备真实分工入口')
    assert.equal(plan.run,undefined)
    const body=command(draftPlan,plan,options)
    if (directory) {
      assert.ok(plan.project)
      Object.assign(body,{allowPerformance:true,performanceFile:testFile})
    }
    const execution=()=>api(base+'/orders/'+order.id+'/execution')
    async function checkApproval() {
      for (const approval of (await execution()).pending ?? []) {
        assert.equal(approval.command,testCommand)
        assert.equal(approval.cwd,directory)
        assert.equal(approval.workOrderId,order.id)
        await api(base+'/orders/'+order.id+'/approvals/'+approval.id,{allow:true})
      }
    }
    const wait=async(test,label,timeout=25_000)=>{
      for (const deadline=Date.now()+timeout;Date.now()<deadline;) {
        const row=(await get()).run
        if (row && test(row)) return row
        await sleep(50)
      }
      throw Error('等待超时 '+label)
    }
    const terminal=()=>wait(r=>r.status!=='running','分工结算')
    const spent=async()=>plan.turns-(await get()).turns
    async function published(measured=false) {
      const reports=(await api('/notices')).items.filter(row=>row.kind==='report' && row.orderId===order.id)
      assert.equal(reports.length,1,'只发布一次汇总')
      const {text}=await api('/notices/'+reports[0].id)
      assert.ok(findings.every(sentence=>text.includes(sentence)) && !text.includes(late))
      if (measured) {
        assert.ok(text.includes('perf.mjs 测试通过。'))
        assert.ok(text.includes('已核对测试命令的输入版本和退出状态'))
      }
      assert.ok(reports[0].version)
      return reports[0].version
    }
    return {body,get,post,events,wait,terminal,spent,published,execution,checkApproval,release:()=>stage({scenario})}
  }
  async function guards() {
    const t=await make()
    const {preview}=await t.post({...t.body,action:'preview',options:{...t.body.options,calls:5}})
    assert.equal(preview.shortCalls,1)
    for (const hard of [{turns:5},{calls:6},{micros:1000}]) {
      await assert.rejects(t.post({...t.body,requestId:randomUUID(),hard}),
        error=>[400,409].includes(error.status) && /预算|上限|不足|保证|额度|回合|调用|费用/.test(error.message))
    }
    await assert.rejects(t.post({...t.body,input:'stale'}),error=>error.status===409)
    await sleep(200)
    assert.equal(await t.spent(),0)
    assert.equal(t.events().length,0)
  }
  async function proposal() {
    const t=await make({action:'propose'})
    const reply=await t.post(t.body)
    assert.deepEqual(reply.proposal,JSON.parse(JSON.stringify(t.body.proposal)))
    assert.deepEqual((await t.post(t.body)).proposal,reply.proposal)
    assert.equal(await t.spent(),1)
    assert.deepEqual(t.events().map(e=>e.id),['proposal'])
    assert.ok(t.events()[0].isolated)
  }
  async function execution(parallel) {
    const t=await make({hard:{turns:6},slots:parallel?3:1,hold:parallel?'parallel':undefined})
    await Promise.all([t.post(t.body),t.post(t.body)])
    const result=await t.terminal()
    assertResults(result)
    checkDispatch(t.events(),parallel)
    t.version=await t.published()
    assert.equal(result.used.turns,6)
    assert.equal(await t.spent(),6)
    assert.equal(result.used.calls,6)
    assert.equal(t.events().filter(row=>row.id).length,6,'没有额外的协调或旁路学习请求')
    await assert.rejects(t.post({...t.body,options:{...t.body.options,slots:2}}),error=>error.status===409)
    return t
  }
  async function optional() {
    // A present project is insufficient: both a risk and a specific grant are needed.
    for (const risk of [false,true]) {
      const t=await make({performance:true,risk,reviews:0})
      await t.post({...t.body,allowPerformance:!risk})
      const result=await t.terminal()
      const perf=result.steps.find(s=>s.id==='perf')
      assert.equal(perf.state,risk?'gap':'skipped')
      assert.ok(result.steps.filter(s=>s.kind==='work').every(s=>s.state==='done'))
      assert.ok(!t.events().some(row=>row.id==='perf'))
      assert.equal((await t.execution()).commands.length,0)
      if (!risk) assertResults(result)
    }
  }
  async function performanceCheck() {
    const t=await make({performance:true,risk:false,signal:true,reviews:0})
    await t.post(t.body)
    await until(async()=>{
      await t.checkApproval()
      return t.events().some(row=>row.measured)
    },'真实 DSH 收到加测回执')
    const run=await t.terminal()
    assertResults(run)
    assert.equal(run.used.turns,5)
    assert.equal(run.used.tools,1)
    assert.equal(run.used.calls,6)
    assert.equal(t.events().filter(row=>row.id).length,6)
    assert.equal((await t.execution()).commands.filter(row=>row.command===testCommand && !row.failed).length,1)
    await t.published(true)
  }
  async function stop(performance=false) {
    const id=performance?'perf':'work2'
    const t=await make({hold:id,reviews:0,performance,risk:performance})
    await t.post(t.body)
    await until(async()=>{
      if (performance) await t.checkApproval()
      return t.events().some(row=>row.id===id && (!performance || row.measured))
    },'模型收到要停止的分支')
    const {input,run}=await t.get()
    const step=run.steps.find(s=>s.id===id)
    assert.equal(step.state,'running')
    const body={action:'stop',requestId:randomUUID(),input,expectedVersion:run.version,step:step.id,attempt:step.attempt}
    await t.post(body)
    t.release()
    await until(()=>t.events().some(row=>row.end===id),'故意迟到的模型返回')
    const after=await t.wait(r=>['work1','work3'].every(id=>r.steps.some(s=>s.id===id && s.state==='done')),'两支无关工作仍能完成')
    assert.equal(after.steps.find(s=>s.id===id).state,'stopped')
    if (performance) {
      const {commands}=await t.execution()
      assert.equal(commands.filter(row=>row.command===testCommand && !row.failed).length,1)
      assert.equal(await t.spent(),4)
    }
    assert.ok(!after.result?.includes(late))
    assert.ok(await t.spent()>=3)
    return t
  }
  async function recover(completed,stopped) {
    const t=await make({hold:'work1',reviews:0,slots:1})
    await t.post(t.body)
    await until(()=>t.events().some(row=>row.id==='work1'),'隔离宿主已接手')
    await reboot()
    t.release()
    const restored=await t.wait(r=>r.steps.some(row=>row.id==='work1' && ['unknown','gap','stopped'].includes(row.state)),'重启处理未确认的回执')
    assert.notEqual(restored.status,'completed')
    await completed.post(completed.body)
    await sleep(250)
    assert.equal(t.events().filter(row=>row.id==='work1').length,1)
    assert.equal(await completed.spent(),6)
    assertResults((await completed.get()).run)
    assert.equal(await completed.published(),completed.version)
    checkDispatch(completed.events(),true)
    const prior=(await stopped.get()).run
    assert.equal(prior.steps.find(s=>s.id==='work2').state,'stopped')
    assert.ok(!prior.result?.includes(late))
  }

  async function trial(mode,index) {
    const failFirst=index>0 && index%10===0
    const t=await make({mode,failFirst})
    const start=Date.now()
    await t.post(t.body)
    const result=await t.terminal()
    const elapsedMs=Date.now()-start
    const events=t.events().filter(row=>row.id)
    const errors=events.filter(row=>row.failed).length
    assert.equal(errors,Number(failFirst))
    // A missing delivery after an injected fault is an observation. A sparse
    // fixture, a timeout or a fault-free failure makes the benchmark incomplete.
    if (!failFirst || result.status==='completed') assertResults(result)
    const firstDraftPassed=result.status==='completed'
    if (firstDraftPassed) await t.published()
    let queueMs=0
    for (const step of result.steps.filter(row=>row.startedAt)) {
      const dependencies=result.draft.steps.find(row=>row.id===step.id).needs
      const ready=Math.max(start,...result.steps.filter(row=>dependencies.includes(row.id)).map(row=>row.endedAt ?? start))
      queueMs+=Math.max(0,step.startedAt-ready)
    }
    assert.ok(result.steps.some(s=>s.startedAt && s.endedAt),'缺少实际执行时间')
    return {elapsedMs,queueMs,calls:events.length,errors,firstDraftPassed,
      learningCalls:events.filter(row=>row.id==='learning').length,toolDefinitionBytes:events.reduce((n,r)=>n+r.bytes,0)}
  }
  async function compare() {
    const rows=[]
    for (const mode of ['economy','balanced','quality','deep']) {
      // Cold = first planned order after a process restart. Installation, boot
      // and creating the empty order are excluded for every mode.
      await reboot()
      const cold=await trial(mode,0)
      const warm=[]
      for (let i=1;i<=samples;i++) warm.push(await trial(mode,i))
      const times=warm.map(r=>r.elapsedMs).sort((a,b)=>a-b)
      const percentile=p=>times[Math.ceil(samples*p)-1]
      const sum=key=>warm.reduce((n,r)=>n+Number(r[key]),0)
      const firstDraftPassed=sum('firstDraftPassed'),calls=sum('calls'),errors=sum('errors')
      rows.push({mode,coldMs:cold.elapsedMs,totalMs:sum('elapsedMs'),p50Ms:percentile(.5),p95Ms:percentile(.95),
        queueMs:sum('queueMs'),calls,learningCalls:sum('learningCalls'),toolDefinitionBytes:sum('toolDefinitionBytes'),firstDraftPassed,
        firstDraftRate:firstDraftPassed/samples,errors,callErrorRate:errors/calls})
    }
    return {samples,coldPerMode:1,rows}
  }

  const meta={sha256,model:'plan-fixture-v1',liveModels:0,actualFees:null}
  try {
    await setup()
    if (benchmark) {
      console.log(JSON.stringify({...meta,...await compare()}))
      return
    }
    await guards()
    console.log('PASS preview-and-hard-limits')
    await proposal()
    console.log('PASS native-proposal-replay')
    const completed=await execution(true)
    console.log('PASS parallel-isolated-reviews')
    await execution(false)
    console.log('PASS one-slot-queue')
    await optional()
    await performanceCheck()
    const stopped=await stop()
    await stop(true)
    console.log('PASS stop-one-branch')
    await recover(completed,stopped)
    console.log('PASS restart-no-duplicate')
    console.log(JSON.stringify({...meta,passed:6}))
  } finally { await host.dispose() }
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) await run()
