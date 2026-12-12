/** #82. A scenario counts once across excerpt variants and post-restart replay.
 * Split the two date cohorts so a previous run cannot supply the expected totals.
 * Repeated supplier names must also have independent workspaces and memo histories. */
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs,promisify} from 'node:util'

const run=promisify(execFile)
const range=(prefix,start,n)=>Array.from({length:n},(_,i)=>prefix+(start+i))
const batches=[
  ['v026',range('W',1,5)],
  ['v027',range('W',6,5)],
  ['v027',range('W',11,5)],
  ['v026',[...range('Q',1,10),...range('D',1,10)]],
  ['v027',[...range('Q',11,12),...range('D',11,10)]],
]

function select(sample) {
  const ids=new Set()
  for (const token of sample.split(',')) {
    const matches=batches.flatMap(([version,list])=>list.filter(id=>
      token==='all' || token===version || token===id[0] || token===id))
    assert.ok(matches.length)
    for (const id of matches) ids.add(id)
  }
  return batches.map(([version,list])=>({version,ids:list.filter(id=>ids.has(id))})).filter(b=>b.ids.length)
}

// Treat the probes' output as untrusted. Only fixed case identifiers, checkpoint
// names and bounded counters may cross the host boundary, including on failures.
const checkpoints=new Set(('source generation retry missing-or-duplicate unnecessary-retry body false-accept missing-gap '+
  'rule-delivery version archive initial execution unknown-evidence evidence adoption adopted-unknown-evidence '+
  'first-pass duplicate short full').split(' '))

const counters={
  Q:['shouldAccept','shouldBlock','falseAccept','falseReject'],
  D:['shouldExecute','shouldStayUnknown','wrongExecution','wrongFirstPass'],
  W:['shouldReceive','shouldWait','falseStart','missedArrival'],
}

async function probe({version,ids},candidate,seed) {
  const arrivals=ids[0][0]==='W'
  const script=arrivals?'connector-arrival-acceptance.mjs':'workspace-integrated-acceptance.mjs'
  const rank=id=>createHash('sha256').update(seed+'/'+id).digest('hex')
  const sample=arrivals?[...ids].sort((a,b)=>rank(a).localeCompare(rank(b))):ids
  const args=['--experimental-transform-types',fileURLToPath(new URL(script,import.meta.url)),
    ...(arrivals?[]:['review','--seed',String(seed)]),'--sample',sample.join(',')]
  const {code=0,stdout='',stderr=''}=await run(process.execPath,args,{
    env:{...process.env,CHIEF_ACCEPTANCE_PACKAGE:candidate},encoding:'utf8',
  }).catch(error=>error)
  if (code===2) {
    const review=stderr.match(/^INCOMPLETE review (\w+) (setup|proposal|decision|publication|date-publication|observation|adoption|restart|replay) (timeout|incomplete)$/m)
    if (review && ids.includes(review[1])) return {blocked:review.slice(1)}
    const arrival=stderr.match(/^未完成 (准备隔离环境|安装候选包|启动 DSH|连接合成笔记|登记定时委托|建立等待工单|读取到件并核对回执|强制重启再拨同一时段) /m)
    return {blocked:[arrival?.[1]??'host-or-setup']}
  }
  const results=new Map()
  for (const line of stdout.split('\n')) {
    if (!/^(?:PASS|FAIL) /.test(line)) continue
    const [status,id,...errors]=line.split(' ')
    if (!ids.includes(id) || results.has(id) || (status==='FAIL')!==!!errors.length ||
      errors.some(e=>!checkpoints.has(e))) return
    results.set(id,errors)
  }
  if (results.size!==ids.length || code!==Number([...results.values()].some(row=>row.length))) return
  const summaries=stdout.split('\n').filter(line=>line.startsWith('SUMMARY '))
  if (summaries.length!==1) return
  let summary
  try { summary=JSON.parse(summaries[0].slice(8)) } catch { return }
  const counts={}
  for (const [family,keys] of Object.entries(counters)) {
    const group=ids.filter(id=>id[0]===family)
    if (!group.length) continue
    const row=summary?.[family]
    const passed=group.filter(id=>!results.get(id).length).length
    if (row?.total!==group.length || row.passed!==passed || row[keys[0]]+row[keys[1]]!==group.length ||
        !keys.every(k=>Number.isSafeInteger(row[k]) && row[k]>=0 && row[k]<=group.length)) return
    counts[family]={total:group.length,passed,...Object.fromEntries(keys.map(k=>[k,row[k]]))}
  }
  const dates=counts.D?.total
  if (dates) {
    const replay=stdout.match(/^REPLAY (\d+) (\d+) (\d+) (\d+)$/m)?.slice(1).map(Number)
    if (!replay || replay.some(n=>n>dates) || replay[0]+replay[2]!==dates || replay[3]!==dates) return
    console.log('REPLAY',version,...replay)
  }
  return {results,counts}
}

async function main() {
  const {values}=parseArgs({options:{tarball:{type:'string'},sample:{type:'string',default:'all'},
    seed:{type:'string',default:'93'},trace:{type:'string'}}})
  const candidate=resolve(values.tarball??process.env.CHIEF_ACCEPTANCE_PACKAGE)
  if (values.trace!==undefined) assert.ok(values.trace && !existsSync(values.trace))
  const seed=Number(values.seed)
  assert.ok(/^\d+$/.test(values.seed) && Number.isSafeInteger(seed) && seed<=0xffffffff)
  const queue=select(values.sample)
  const sample=queue.flatMap(batch=>batch.ids)
  const digest=()=>createHash('sha256').update(readFileSync(candidate)).digest('hex')
  const sha256=digest()
  const failures=[],incomplete=[],stops=[],byFamily={}
  // Limit the number of simultaneous local DSH installations on the CI runner.
  async function worker() {
    while (queue.length) {
      const batch=queue.shift()
      const result=await probe(batch,candidate,seed)
      if (!result?.results) {
        const reason=result?.blocked??['invalid-result']
        incomplete.push(...batch.ids)
        stops.push({first:batch.ids[0],reason})
        console.error('INCOMPLETE',batch.version,batch.ids[0],...reason)
        continue
      }
      for (const [family,row] of Object.entries(result.counts)) {
        const totals=byFamily[family]??={}
        for (const [key,value] of Object.entries(row)) totals[key]=(totals[key]??0)+value
      }
      for (const id of batch.ids) {
        const errors=result.results.get(id)
        if (errors.length) failures.push({id,errors})
        console.log(errors.length?'FAIL':'PASS',id,...errors)
      }
    }
  }
  await Promise.all([worker(),worker()])
  assert.equal(digest(),sha256)
  const summary={sha256,seed,fixedResponseScenarios:sample.length,passed:sample.length-failures.length-incomplete.length,
    incomplete:incomplete.length,liveModelScenarios:0,longitudinalSamples:0,byFamily}
  console.log('SUMMARY',JSON.stringify(summary))
  if (values.trace) writeFileSync(values.trace,JSON.stringify({...summary,sample,failures,stops,incompleteIds:incomplete})+'\n',{flag:'wx',mode:0o600})
  if (incomplete.length) process.exitCode=2
  else if (failures.length) process.exitCode=1
}

try { await main() } catch {
  console.error('未完成，请检查安装包、样本编号、种子及失败轨迹的写入位置')
  process.exitCode=2
}
