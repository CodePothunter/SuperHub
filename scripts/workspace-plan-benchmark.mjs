/** Local comparative fixture. Deliberately never loads credentials, a project or an external model. */
import { setTimeout as wait } from 'node:timers/promises'
import { draftPlan, planModes, previewPlan } from '../src/core/workspace-plan.ts'

const samples = Number(process.argv[2] ?? 20)
if (!Number.isSafeInteger(samples) || samples < 2 || samples > 500) throw new Error('样本数需为 2 至 500 的整数')
const task = ['技术','产品','生态']
const model = 'local-fixture-v1'
const tools = [{name:'read_public_source',parameters:{type:'object',properties:{topic:{type:'string'}}}}]
const ctx = {order:'adoption',input:'v1',turns:8,project:false,
  members:['a','b','c','d','e'].map(id => ({id,name:id,executor:'dsh',available:true,capabilities:['分析']}))}

// The same input, simulated service time and one transient failure every tenth trial, for every mode.
async function run(mode, sample) {
  const start = performance.now()
  const options = {mode,reviews:2,slots:3,risk:false,stable:false,stopPerformance:false}
  const plan = previewPlan(ctx,draftPlan(ctx.input,task,options,true),options)
  if (plan.gaps.length || plan.decision) throw new Error('基准任务缺项或超出预算')
  const finished = new Map(), proof = new Set()
  let queueMs = 0, calls = 0, bytes = 0, retry = plan.retry, errors = 0
  const ready = performance.now()
  async function invoke(step) {
    calls++
    bytes += Buffer.byteLength(JSON.stringify(tools))
    await wait(2+step.id.length%3)
    const ok = sample%10 !== 0 || step.id !== 'work1' || finished.has(step.id)
    if (ok) proof.add(step.id)
    else errors++
    finished.set(step.id,performance.now())
    return ok
  }
  for (let i=1;i<=plan.waves;i++) await Promise.all(plan.rows.filter(row => row.wave === i).map(async ({step}) => {
    const earliest = Math.max(ready,...step.needs.map(id => finished.get(id) ?? ready))
    queueMs += performance.now()-earliest
    if (!await invoke(step) && retry > 0) {
      retry--
      await invoke(step)
    }
  }))
  const passed = ['work1','work2','work3','review1','review2','summary'].every(id => proof.has(id))
  return {ms:performance.now()-start,queueMs,calls,bytes,passed,errors}
}
const round = n => Number(n.toFixed(3))
const rows = []
for (const mode of Object.keys(planModes)) {
  const cold = await run(mode,1)
  const warm = []
  for (let i=1;i<=samples;i++) warm.push(await run(mode,i))
  const sum = key => warm.reduce((total,r) => total+Number(r[key]),0)
  const times = warm.map(r => r.ms).sort((a,b) => a-b)
  const percentile = pct => round(times[Math.ceil(samples*pct)-1])
  rows.push({mode,coldMs:round(cold.ms),totalMs:round(sum('ms')),p50Ms:percentile(.5),p95Ms:percentile(.95),
    queueMs:round(sum('queueMs')),calls:sum('calls'),toolDefinitionBytes:sum('bytes'),
    firstDraftPassed:sum('passed'),firstDraftRate:round(sum('passed')/samples),errors:sum('errors'),callErrorRate:round(sum('errors')/sum('calls'))})
}
console.log(JSON.stringify({model,task,samples,coldPerMode:1,rows},null,2))
