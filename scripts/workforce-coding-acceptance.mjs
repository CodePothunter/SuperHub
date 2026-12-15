/** Two packaged DSH hosts, loopback TLS and fake coding executables. No provider account needed. */
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {request} from 'node:http'
import {createServer} from 'node:https'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {acceptanceHost, toolPath, until} from './acceptance-host.mjs'

const base = mkdtempSync(join(tmpdir(),'chief-workforce-cli-'))
// Make acceptanceHost's source homes empty too. It normally copies the user's tool logins.
process.env.HOME = base
process.env.CHIEF_ACCEPTANCE_BASE = join(base,'tools')
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE|OPENAI_|CODEX_|CHIEF_ACCEPTANCE_OWNER_HOMES)/.test(key)) delete process.env[key]
function install(dir,name) {
  const file = join(dir,name)
  copyFileSync(new URL('./workforce-coding-fixture.mjs',import.meta.url),file)
  chmodSync(file,0o700)
}
// Only the fakes are on the host's PATH: the owner's real Codex and Claude Code never answer for a device.
function binaries(label,names = ['codex','claude']) {
  const dir = join(base,label)
  mkdirSync(dir)
  for (const name of names) install(dir,name)
  return {PATH:toolPath(dir)}
}
/** Ids the fake `codex app-server` lists in `model/list` (its hidden model is never offered). */
const FIXTURE_CODEX = ['fixture-codex-max','fixture-codex-mini']

let center, node, server
try {
  center = await acceptanceHost({probe:'workforce-probe.mjs',extraEnv:binaries('center')})
  const cert = join(base,'cert.pem'), key = join(base,'key.pem')
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'pipe'})
  // The node starts with Codex only; Claude Code is installed later and shows up after the next capability refresh.
  node = await acceptanceHost({probe:'workforce-probe.mjs',extraEnv:{...binaries('node',['codex']),NODE_EXTRA_CA_CERTS:cert}})
  server = createServer({cert:readFileSync(cert),key:readFileSync(key)},(req,res)=>{
    const upstream = request(center.base+req.url,{method:req.method,headers:req.headers},response=>{
      res.writeHead(response.statusCode,response.headers)
      response.pipe(res)
    })
    upstream.on('error',()=>res.destroy())
    res.on('close',()=>upstream.destroy())
    req.pipe(upstream)
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  writeFileSync(node.settingsFile,'{}')
  await Promise.all([center.start(),node.start()])
  const path = '/settings/workforce'
  const manage = data=>center.api(path,data)
  const {invite} = await manage({action:'invite',url:'https://127.0.0.1:'+server.address().port})
  await node.api(path,{action:'join',invite,name:'编程节点'})
  const {deviceId} = await until(async ()=>(await manage()).pending,'等待接入')
  await manage({action:'confirm',deviceId})
  await until(async ()=>(await manage()).device?.coding,'节点声明编程协议')
  const {scope} = await center.api('/v2/bootstrap')
  const api = (path,data)=>center.api(path+'?scope='+encodeURIComponent(scope),data && {...data,scope,requestId:randomUUID()})
  const runOptions = ()=>center.api('/v2/run-options?'+new URLSearchParams({scope,device:deviceId}))
  // The node reports what it can run; the center offers exactly that for members placed there.
  const reported = await until(async ()=>{
    const options = await runOptions()
    return options.executors.some(row=>row.id==='codex') && options
  },'节点上报执行器和模型',45_000)
  assert.equal(reported.deviceId,deviceId)
  assert.equal(reported.online,true)
  assert.ok(reported.reportedAt > 0)
  assert.equal(reported.legacy,undefined)
  assert.deepEqual(reported.executors.map(row=>row.id).filter(id=>id!=='dsh'),['codex'])
  const codexModels = reported.executors.find(row=>row.id==='codex').models
  assert.deepEqual(codexModels.map(row=>row.id),FIXTURE_CODEX)
  assert.deepEqual(codexModels[0].efforts.map(row=>row.id),['low','medium','xhigh'])
  assert.equal(codexModels[0].defaultEffort,'medium')
  assert.equal((await manage()).device.capabilities.executors.some(row=>row.id==='claude-code'),false)
  console.log('PASS 节点上报本机可用的执行器、Codex 模型与深度，没有装的 Claude Code 不在选项里')
  install(join(base,'node'),'claude')
  await node.stop()
  await node.start()
  const refreshed = await until(async ()=>{
    const options = await runOptions()
    return options.executors.some(row=>row.id==='claude-code') && options
  },'节点重新上报后出现 Claude Code',45_000)
  assert.deepEqual(refreshed.executors.find(row=>row.id==='claude-code').models.map(row=>row.id),['opus','sonnet','haiku'])
  await until(async ()=>(await manage()).device?.online,'节点重启后恢复在线')
  console.log('PASS 节点装上 Claude Code 后，下一次能力刷新即出现在选项里')
  const {workspace} = await api('/v2/workspaces',{name:'异地编程',goal:'核对节点项目'})
  const root = '/v2/workspaces/'+workspace.id
  const expected = []
  // Codex gets a model and effort chosen from the node's list; Claude Code follows the device's own configuration.
  const chosen = {codex:{model:'fixture-codex-max',effort:'xhigh'},'claude-code':{}}
  for (const [executor,name,allow] of [['codex','开发甲',true],['claude-code','开发乙',false]]) {
    const directory = join(node.work,executor+' project')
    mkdirSync(directory)
    const nonce = randomUUID()
    writeFileSync(join(directory,'project-id'),nonce)
    const {model,effort} = chosen[executor]
    const body = {action:'create',name,brief:'核对项目',executor,location:{deviceId,directory}}
    if (model) {
      // What the device does not list is refused, and nothing is created.
      await assert.rejects(api(root+'/staff',{...body,model:'gpt-not-on-this-node'}),{status:400})
      await assert.rejects(api(root+'/staff',{...body,model,reasoningEffort:'max'}),{status:400})
      assert.equal((await api(root+'/staff')).members.some(row=>row.name===name),false)
    }
    await api(root+'/staff',{...body,...model && {model,reasoningEffort:effort}})
    const member = (await api(root+'/staff')).members.find(row=>row.name===name)
    assert.equal(member.executor,executor)
    assert.equal(member.model,model)
    assert.equal(member.reasoningEffort,effort)
    const {session} = await api(root+'/sessions',{title:'核对 '+executor})
    const group = root+'/sessions/'+session.id
    await api(group+'/messages',{text:'@'+name+' WF-CHAT 请核对项目编号'})
    const matches = await until(async ()=>{
      const rows = (await api(group)).messages.filter(row=>row.author===name && row.text===executor+' 核对结果 '+nonce)
      return rows.length && rows
    },executor+' 在节点指定目录执行并回群')
    assert.equal(matches.length,1)
    expected.push({tool:executor,mode:'chat',cwd:directory,...model && {model,effort}})
    console.log('PASS',executor,'按指定节点项目目录执行，原群收到唯一回话'+(model ? '，所选模型与深度在端侧生效' : '，未选模型时不传'))

    const {order} = await api(root+'/orders',{staffId:member.id,title:'WF-ORDER 核验临时文件',promise:'报告审批结果',permission:'ask'})
    const orderPath = root+'/orders/'+order.id
    const pending = async ()=>(await api(orderPath+'/execution')).pending ?? []
    const card = await until(async ()=>(await pending())[0],executor+' 工单等待中心审批')
    assert.equal(card.memberId,member.id)
    assert.equal(card.workOrderId,order.id)
    assert.equal(card.deviceId,deviceId)
    assert.equal(card.cwd,directory)
    assert.equal(card.tool,executor)
    assert.equal(card.command,'rm wf-'+executor+'.tmp')
    const decision = join(directory,'decision')
    assert.equal(existsSync(decision),false)
    await api(orderPath+'/approvals/'+card.id,{allow})
    await until(async ()=>{
      const status = (await node.api(path)).node
      return existsSync(decision) && status.active===0 && status.pendingEvents===0
    },executor+' 节点收到审批结果并补送回执')
    assert.equal(readFileSync(decision,'utf8'),allow?'批准':'拒绝')
    assert.equal((await pending()).length,0)
    expected.push({tool:executor,mode:'order',cwd:directory,...model && {model,effort}})
    console.log('PASS',executor,'PreToolUse 工单命令由中心'+(allow?'批准':'拒绝'))
  }
  assert.equal(existsSync(join(base,'center','calls')),false,'中心不可代跑节点执行器')
  assert.deepEqual(readFileSync(join(base,'node','calls'),'utf8').trim().split('\n').map(row=>JSON.parse(row)),expected)
} finally {
  server?.closeAllConnections()
  server?.close()
  await Promise.all([node?.dispose(),center?.dispose()])
  if (process.env.CHIEF_KEEP_ACCEPTANCE !== '1') rmSync(base,{recursive:true,force:true})
}
