/** An explicit remote analysis branch must settle on the original order, using its shared budget. */
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {request} from 'node:http'
import {createServer} from 'node:https'
import {join} from 'node:path'
import {draftPlan} from '../src/core/workspace-plan.ts'
import {acceptanceHost, until} from './acceptance-host.mjs'
import {createPlanWorkspace, stagePlan} from './workspace-plan-acceptance.mjs'

const probe = 'workspace-plan-acceptance.mjs'
const center = await acceptanceHost({probe})
const cert = join(center.work,'cert.pem'), key = join(center.work,'key.pem')
execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
  '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert], {stdio:'pipe'})
const node = await acceptanceHost({probe, extraEnv:{NODE_EXTRA_CA_CERTS:cert}})
const server = createServer({cert:readFileSync(cert), key:readFileSync(key)}, (req,res) => {
  const upstream = request(center.base + req.url, {method:req.method, headers:req.headers}, response => {
    res.writeHead(response.statusCode, response.headers)
    response.pipe(res)
  })
  upstream.on('error', () => res.destroy())
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
})

try {
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  writeFileSync(node.settingsFile, '{}')
  await Promise.all([center.start(),node.start()])
  const path = '/settings/workforce'
  const manage = body => center.api(path,body)
  const {invite} = await manage({action:'invite',url:'https://127.0.0.1:'+server.address().port})
  await node.api(path,{action:'join',invite,name:'分析电脑'})
  const {deviceId} = await until(async () => (await manage()).pending,'工作节点申请')
  await manage({action:'confirm',deviceId})
  await until(async () => (await manage()).device?.orders,'工作节点支持工单')
  const {scope} = await center.api('/v2/bootstrap')
  const api = (path,body) => center.api('/v2'+path+'?'+new URLSearchParams({scope}),body && {requestId:randomUUID(),...body})
  const workspace = await createPlanWorkspace(api)
  const base = '/workspaces/'+workspace
  const directory = join(node.work,'analysis')
  mkdirSync(directory)
  await api(base+'/staff',{action:'create',name:'节点研究员',brief:'核对当地项目材料',location:{deviceId,directory}})
  const scenario = stagePlan(center.home,workspace)
  stagePlan(node.home,workspace,{scenario})
  const observations = host => readFileSync(join(host.home,'plan-observations-'+scenario+'.jsonl'),'utf8')
    .trim().split('\n').map(row => JSON.parse(row)).filter(row => row.id)
  const {order} = await api(base+'/orders',{title:'评估开源项目',promise:'请分别给出技术、产品和生态的核对结论。',planFirst:true})
  const route = base+'/orders/'+order.id+'/plan'
  const get = async () => (await api(route)).plan
  const plan = await get()
  const remote = plan.members.find(m => m.name === '节点研究员')
  assert.ok(remote?.available && remote.localReview === false)
  assert.deepEqual(remote.capabilities,['分析'])
  const options = {mode:'balanced',slots:3,reviews:2,risk:false,stopPerformance:false,stable:false}
  const directions = ['技术','产品','生态']
  const proposal = draftPlan(plan.input,directions,options,false)
  proposal.steps.find(step => step.id === 'work1').preferred = remote.id
  const body = {action:'start',expectedVersion:0,requestId:randomUUID(),input:plan.input,proposal,directions,options,performance:false,hard:{turns:6}}
  await Promise.all([api(route,body),api(route,body)])
  const settled = await until(async () => {
    const current = await get()
    return current.run && current.run.status !== 'running' && current
  },'跨设备分工结果与预算结算',45000)
  const {run} = settled
  assert.equal(run.status,'completed',JSON.stringify(run))
  assert.equal(settled.order,order.id)
  const remoteStep = run.steps.find(step => step.id === 'work1')
  assert.equal(remoteStep.member,remote.id)
  assert.equal(remoteStep.state,'done')
  assert.equal(plan.turns-settled.turns,6)
  assert.equal(run.used.turns,6)
  assert.equal(run.used.calls,6)
  assert.equal(run.reserved.turns,0)
  assert.ok(run.unknown.includes('micros'))
  assert.deepEqual(observations(node).map(row => row.id),['work1'])
  const central = observations(center)
  assert.equal(central.filter(row => row.id === 'review' && row.isolated).length,2)
  assert.equal(central.filter(row => row.id === 'work1').length,0)
  assert.match(run.result,/技术验证通过。/)
  const reports = (await api('/notices')).items.filter(row => row.kind === 'report' && row.orderId === order.id)
  assert.equal(reports.length,1)
  assert.match((await api('/notices/'+reports[0].id)).text,/技术验证通过。/)
  console.log('PASS 双宿主工单分工，节点独立分析、中心核查、原单汇总与预算结算')
} finally {
  server.closeAllConnections()
  server.close()
  await Promise.all([node.dispose(),center.dispose()])
}
