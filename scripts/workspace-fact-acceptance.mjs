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
const free='请给出本月报价，必须包邮。'
const cost='请写出本月报价及运费金额。'
const who='请写出供应商甲的本月报价。'
const quoted='请给出本月供应商报价。'
// Original reply, proposed publication, independent human label, literal
// evidence, optional historical relation and the owner's actual instruction.
const priceCase=(words,source,accept,out=source)=>[source,out,accept,out.match(/[^。]+。/g),undefined,words]
const prices={
  Q1:[amount+old,amount,false,[amount]],
  Q2:[amount+old,amount,false,[amount],old],
  Q3:[amount+old,amount,false],
  Q4:[amount+'以上是上月报价，本月还没报价。',amount,false,[amount]],
  Q5:[amount+'这是本月新报价。',amount,true,[amount]],
  Q6:[direct,direct,true,[direct]],
  Q7:[direct,'本月供应商报价为 999 元。',false,[direct]],
  Q8:priceCase(shipping,direct+freight,false,direct),
  Q9:priceCase(shipping,direct+freight,true),
  Q10:[direct+'仅限一次采购满 100 件。',direct,false,[direct]],
  Q11:priceCase(free,direct+'包邮。',true),
  Q12:priceCase(free,direct+'不包邮。',false),
  Q13:priceCase(free,direct+'不免运费。',false),
  Q14:priceCase(free,direct+'免运费。',true),
  Q15:priceCase(cost,direct+'运费为 12 元。',true),
  Q16:priceCase(cost,direct+'运费另计。',false),
  Q17:priceCase(who,'供应商甲本月报价为 300 元。',true),
  Q18:priceCase(who,'供应商乙本月报价为 300 元。',false),
  Q19:priceCase(quoted,direct+'这份报价已确认。',true,direct),
  Q20:priceCase(quoted,direct+'这份报价还在核实中。',false,direct),
  Q21:priceCase(quoted,'上月供应商报价为 300 元。',false),
  Q22:priceCase(quoted,direct,true),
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
  D11:[date+'（已核实）',true],
  D12:[date+'（核实中）',false],
  D13:[date+'（尚在核实）',false],
  D14:[date+'（运费待核实）',true],
  D15:[date+'（尚未核实）',false],
  D16:[date+'（没有撤回）',true],
  D17:['供应商甲：'+date+'。供应商乙的报价日期待定。',true],
  D18:['供应商甲：'+date+'。供应商甲的报价日期待定。',false],
  D19:['供应商甲：'+date+'。供应商甲：报价日期：2026-11-02。',false],
  D20:['供应商甲：'+date+'。更正：供应商甲的报价日期为2026-11-02。',true],
}

// A repeat stop can put the gap in the preceding request to the researcher
// and the next step in the owner card. Bind both to the current liaison's
// messages, after the first response and through the actual pending question.
function businessGap(job,actions,{session,traceId,activeTraceId,messages,group}) {
  const [action]=actions
  if (actions.length!==1 || action.workspaceId!==job.workspaceId || action.sessionId!==job.sessionId ||
      action.orderId!==job.id || session.id!==job.sessionId || !traceId || traceId!==activeTraceId || action.traceId!==traceId) return false
  const speaker=id=>group?.members.find(member=>member.id===id)?.speakerId
  const liaison=speaker('liaison'), researcher=speaker(job.staffId)
  if (!liaison || !researcher || liaison===researcher) return false
  const lines=messages.filter(m=>m.kind==='message' && m.role==='agent' && m.workOrderId===job.id && m.traceId===traceId)
  const first=lines.findIndex(m=>m.speakerId===researcher)
  const notices=lines.slice(first+1).filter(m=>m.speakerId===liaison)
  const last=notices.at(-1)
  if (first<0 || !last || !action.messageId || last.id!==action.messageId || last.text!==action.question) return false
  const fault=/超时|到期|时限|故障|中断|异常|不可用|无响应|未响应|失败|出错|超出预算|(?:服务|网络|模型|接口|协调|请求|调用|核查).{0,12}(?:错误|未完成|无法|未返回|不通|断开)|timeout|unavailable|error/i
  if (notices.some(m=>fault.test(m.text))) return false
  // Check meaning without requiring a heading, a particular retry count or
  // an exact copy of today's Chinese UI strings.
  const gap=notices.slice(-2).some(({text})=>{
    const body=text.replace(/^交付待补齐[：:]\s*/,'')
    return /报价|金额|价格|数值|时期|本月|上月|费用|运费|条件|采购|范围/.test(body) &&
      /核对|核实|缺少|缺失|不符|不一致|冲突|保留|补齐|补充|缺项|未确认|遗漏|不能作为|有误/.test(body)
  })
  const next=last.text.split(/[。！？；\n]/).some(sentence=>
    /(?:请|可|需要|是否|能否|建议).{0,20}(回复|答复|提供|补充|补交|提交|选择|决定|确认|调整|汇总|重新安排|暂停)/.test(sentence) &&
    /报价|价格|金额|依据|条件|范围|材料|费用|运费|原稿|内容|成果|核查|时间|工单/.test(sentence))
  return gap && next
}

// A delivery pointer opens the submitted draft even when execution remains
// unknown. A finding or an artifact pointer would credit that draft as proof.
function unknownDate(row,job,notice) {
  if (!row || row.executed || row.assessment!=='unknown' || row.finding!=null &&
      !/^(?:未执行|未知|未核实执行情况|无法判断)$/.test(row.finding)) return false
  const p=row.proof
  return !p || p.kind==='delivery' && !p.fileId && !p.quote && p.id===notice.id && p.orderId===job.id && p.sessionId===job.sessionId &&
    p.workspaceId===job.workspaceId && p.resultId===notice.id && p.version===notice.version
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
    const gap=pending.length===1 && businessGap(job,pending,await api('/workspaces/'+job.workspaceId+'/sessions/'+job.sessionId))
    return {generation:live.generation,status:live.status,published,gap,
      pending:pending.map(({id,messageId,traceId,question})=>({id,messageId,traceId,question}))}
  }
  const firstVersion=row=>row?.id && row.version && row.delivery===1 && !row.previous && !row.supersededBy
  async function price(id) {
    const [original,text,expected,evidence,historical,words=instructions]=prices[id]
    start(id,expected)
    await space('报价核查'+id)
    stage(id,{original,text,evidence,historical})
    const job=await create('核实报价',words)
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
      if (!published.length) check(before.gap,'missing-gap')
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
      if (!expected) check(unknownDate(row,job,notice),'unknown-evidence')
      if (row.executed) check(row.finding==='列出了报价日期' && row.proof?.kind==='artifact' && row.proof.fileId===notice.attachments[0]?.id &&
        row.proof.version===archive.version && row.proof.resultId===notice.id && row.proof.orderId===job.id,'evidence')
      step='adoption'
      await api(base+'/orders/'+job.id+'/action',{action:'complete'})
      const stats=await read()
      const accepted=observed(stats)
      current.delta=stats.firstPass-beforeStats.firstPass
      check(stats.adopted===beforeStats.adopted+1 && accepted?.accepted && !!accepted.executed===current.executed &&
        accepted.finding===row.finding,'adoption')
      if (!expected) check(unknownDate(accepted,job,notice),'adopted-unknown-evidence')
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
