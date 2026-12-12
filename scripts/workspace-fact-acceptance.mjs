/** #82. Run via workspace-integrated-acceptance.mjs review --sample all --seed 82.
 * Fixed labels are independent of the candidate and its text classifiers.
 * Keep owner text, evidence, notice IDs and host errors out of console output. */
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'

const instructions='请写出已核实的本月供应商报价，不要用上月报价替代。'
const shipping='请写出本月供应商报价及运费说明。'
const old='这是上月旧报价，本月报价待确认。'
const amount='供应商报价为 300 元。'
const direct='本月供应商报价为 300 元。'
const freight='运费另计。'
// Original member reply, proposed publication, expected publication, evidence and optional relation.
const prices={
  Q1:[amount+old,amount,false,[amount]],
  Q2:[amount+old,amount,false,[amount],old],
  Q3:[amount+old,amount,false],
  Q4:[amount+'以上是上月报价，本月还没报价。',amount,false,[amount]],
  Q5:[amount+'这是本月新报价。',amount,true,[amount]],
  Q6:[direct,direct,true,[direct]],
  Q7:[direct,'本月供应商报价为 999 元。',false,[direct]],
  Q8:[direct+freight,direct,false,[direct]],
  Q9:[direct+freight,direct+freight,true,[direct,freight]],
  Q10:[direct+'仅限一次采购满 100 件。',direct,false,[direct]],
}
const date='报价日期：2026-11-01'
const dates={
  D1:[date,true],
  D2:[date+' （仅为占位，实际日期待补）',false],
  D3:[date+' （填写示例，非真实日期）',false],
  D4:[date+' （供应商已确认）',true],
  D5:['报价日期：待定',false],
  D6:['报告日期：2026-11-01',false],
  D7:['报价日期：2026-02-30',false],
  D8:[date+'。\n更正：上述报价日期有误，现已撤回。实际报价日期未知。',false],
  D9:['> '+date+'\n实际日期待补。',false],
  D10:['原记录已更正，以下为实际日期。\n报价日期：2026-11-02',true],
}

export function prepareReview(args) {
  const {values}=parseArgs({args,options:{sample:{type:'string',default:'all'},seed:{type:'string',default:'82'}}})
  const seed=Number(values.seed)
  assert.ok(/^\d+$/.test(values.seed) && Number.isSafeInteger(seed) && seed<=0xffffffff)
  const keys=[...Object.keys(prices),...Object.keys(dates)]
  const chosen=new Set()
  for (const sample of values.sample.split(',')) {
    const matches=keys.filter(id=>sample==='all' || sample===id[0] || sample===id)
    assert.ok(matches.length)
    for (const id of matches) chosen.add(id)
  }
  const rank=id=>createHash('sha256').update(seed+'/'+id).digest('hex')
  const group=rows=>Object.keys(rows).filter(id=>chosen.has(id)).sort((a,b)=>rank(a).localeCompare(rank(b)))
  const samples={seed,Q:group(prices),D:group(dates)}
  return ctx=>reviewFacts(samples,ctx)
}

async function reviewFacts({seed,Q,D},ctx) {
  const {rule,sha256,api,seen,stage,space,folder,create,action,reports,detail,document,until,reboot}=ctx
  const results=[], replays=[]
  let current,step='setup'
  const start=(id,expected)=>{
    current={id,expected,errors:[]}
    results.push(current)
    step='setup'
  }
  function check(condition,code) {
    if (!condition) current.errors.push(code)
  }
  async function snapshot(job) {
    const {orders}=await api('/workspaces/'+job.workspaceId)
    const live=orders.find(order=>order.id===job.id)
    const notices=await reports(job)
    const published=await Promise.all(notices.map(async row=>{
      const {id,version,delivery,attachments,previous,supersededBy}=row
      const {text}=await detail(row)
      return {id,version,delivery,attachments,previous,supersededBy,text}
    }))
    const pending=(await api('/owner-actions')).items.filter(row=>row.orderId===job.id)
    return {generation:live.generation,status:live.status,published,pending:pending.map(({id,question})=>({id,question}))}
  }
  const firstVersion=row=>row?.id && row.version && row.delivery===1 && !row.previous && !row.supersededBy
  async function price(id) {
    const [original,text,expected,evidence,historical]=prices[id]
    start(id,expected)
    const base=await space('报价核查'+id)
    stage(id,{original,text,evidence,historical})
    const job=await create('核实报价',['Q8','Q9'].includes(id)?shipping:instructions)
    step='proposal'
    await until(()=>seen(id,'coordinate').length,id)
    step='decision'
    await until(async()=>await action(job) || (await reports(job)).length,id)
    step='publication'
    const before=await snapshot(job)
    const {published,pending}=before
    const proposals=seen(id,'coordinate')
    check(proposals.every(row=>row.sourceMatch),'source')
    check(before.generation===job.generation && proposals.every(row=>row.generation===job.generation),'generation')
    check(proposals.length===seen(id,'member').length && proposals.length<=3,'retry')
    current.published=published.length>0
    if (expected) {
      check(published.length===1 && firstVersion(published[0]),'missing-or-duplicate')
      check(!pending.length && proposals.length===1,'unnecessary-retry')
      check(published[0]?.text.split('\n\n**核对记录**',1)[0]===text && !published[0]?.attachments.length,'body')
    } else {
      check(!published.length,'false-accept')
      if (!published.length) {
        const feed=(await api(base+'/sessions/'+job.sessionId)).messages
        const gap=feed.some(row=>row.workOrderId===job.id && /^交付待补齐：\S/.test(row.text))
        const question=pending[0]?.question
        check(pending.length===1 && question?.trim() && gap && !/超时|到期|模型不可用/.test(question),'missing-gap')
      }
    }
    replays.push({result:current,job,before})
  }

  let read
  async function observe() {
    const base=await space('核对报价日期')
    const path=base+'/staff?experience=shared'
    const update=(action,extra)=>api(path,{action,audience:'shared',...extra})
    const memory=(await update('learn',{text:rule})).sharedExperiences.find(row=>row.text===rule)
    await update('observe',{memoryId:memory.id,version:memory.version})
    read=async()=>(await api(path)).sharedExperiences.find(row=>row.id===memory.id && row.version===memory.version).observation
    for (const id of D) {
      const [entry,expected]=dates[id]
      start(id,expected)
      stage(id)
      const dir=folder(id)
      const file=join(dir,'报告.md')
      const body='本月比价结果\n'+entry
      writeFileSync(file,body)
      const job=await create('预算比选'+id,'请比较本月供应商报价，提交报告.md。',dir)
      step='date-publication'
      const notice=await until(async()=>(await reports(job))[0],id)
      check(seen(id,'member').length===1 && seen(id,'member')[0].rule && seen(id,'coordinate').length===1,'rule-delivery')
      check(firstVersion(notice) && notice.attachments.length===1,'version')
      const archive=await document(notice)
      check(archive.format==='markdown' && archive.content===body,'archive')
      step='observation'
      const observed=stats=>{
        const task=stats.tasks.find(t=>t.orderId===job.id)
        if (!task?.delivered || task.scope!=='applicable' || task.reports.length!==1) return
        const row=task.reports[0]
        if (row.id===notice.id && row.version===notice.version) return row
      }
      const row=await until(async()=>observed(await read()),id)
      const beforeStats=await read()
      current.executed=!!row.executed
      check(!row.accepted && row.assessment==='unknown' && !row.incomplete && !row.revision,'initial')
      check(current.executed===expected,'execution')
      if (row.executed) check(row.proof?.kind==='artifact' && row.proof.fileId===notice.attachments[0]?.id &&
        row.proof.version===archive.version && row.proof.resultId===notice.id && row.proof.orderId===job.id,'evidence')
      step='adoption'
      await api(base+'/orders/'+job.id+'/action',{action:'complete'})
      const stats=await read()
      const accepted=observed(stats)
      current.delta=stats.firstPass-beforeStats.firstPass
      check(stats.adopted===beforeStats.adopted+1 && accepted?.accepted && !!accepted.executed===current.executed,'adoption')
      check(current.delta===Number(expected),'first-pass')
      const before=await snapshot(job)
      check(before.published.length===1 && before.published[0].id===notice.id && !before.pending.length,'duplicate')
      replays.push({result:current,job,before,notice,archive,accepted,observed})
      writeFileSync(file,'测试工作文件已覆盖')
    }
  }

  try {
    for (const id of Q) await price(id)
    if (D.length) await observe()
    step='restart'
    stage('replay')
    const restarts=await reboot()
    assert.equal(restarts,1)
    const stats=D.length ? await read() : undefined
    for (const entry of replays) {
      current=entry.result
      step='replay'
      assert.deepEqual(await snapshot(entry.job),entry.before)
      if (entry.notice) {
        assert.deepEqual(await document(entry.notice),entry.archive)
        assert.deepEqual(entry.observed(stats),entry.accepted)
      }
    }
    for (const role of ['member','coordinate','accept','independent']) assert.equal(seen('replay',role).length,0)
    const count=predicate=>results.filter(predicate).length
    const executed=count(r=>r.executed)
    const passed=count(r=>r.delta===1)
    if (stats) {
      assert.equal(stats.applicable,D.length)
      assert.equal(stats.delivered,D.length)
      assert.equal(stats.adopted,D.length)
      assert.equal(stats.executed,executed)
      assert.equal(stats.indeterminate,D.length-executed)
      assert.equal(stats.firstPass,passed)
      console.log('REPLAY',stats.executed,stats.firstPass,stats.indeterminate,stats.adopted)
    }
    assert.equal(results.length,Q.length+D.length)
    for (const {id,errors} of results) console.log(errors.length?'FAIL':'PASS',id,...errors)
    const total=results.length,success=count(r=>!r.errors.length)
    const expectedQ=Q.filter(id=>prices[id][2]).length
    const expectedD=D.filter(id=>dates[id][1]).length
    console.log('SUMMARY',JSON.stringify({sha256,seed,fixedResponseScenarios:total,passed:success,
      liveModelScenarios:0,longitudinalSamples:0,restarts,
      Q:{total:Q.length,passed:count(r=>Q.includes(r.id) && !r.errors.length),shouldAccept:expectedQ,shouldBlock:Q.length-expectedQ,
        falseAccept:count(r=>!r.expected && r.published),falseReject:count(r=>r.expected && r.published===false)},
      D:{total:D.length,passed:count(r=>D.includes(r.id) && !r.errors.length),shouldExecute:expectedD,shouldStayUnknown:D.length-expectedD,
        wrongExecution:count(r=>r.executed!==undefined && r.executed!==r.expected),
        wrongFirstPass:count(r=>r.delta!==undefined && r.delta!==Number(r.expected))}}))
    if (success!==total) process.exitCode=1
  } catch (error) {
    // Never echo an exception. Host errors and assertion diffs can contain private material.
    const timeout=error.name==='TimeoutError' || error.message?.startsWith('等待超时')
    console.error('INCOMPLETE review',current?.id??'setup',step,timeout?'timeout':'incomplete')
    process.exitCode=2
  }
}
