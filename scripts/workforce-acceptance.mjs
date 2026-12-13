/** Two isolated packaged DSH hosts behind a loopback TLS proxy. No live model or external service. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:https'
import { request } from 'node:http'
import { join } from 'node:path'
import { acceptanceHost, until } from './acceptance-host.mjs'

const center = await acceptanceHost({probe:'workforce-probe.mjs'})
const cert = join(center.work,'cert.pem'), key = join(center.work,'key.pem')
execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
  '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert], {stdio:'pipe'})
const node = await acceptanceHost({probe:'workforce-probe.mjs', extraEnv:{WORKFORCE_FIXTURE_NODE:'1',NODE_EXTRA_CA_CERTS:cert}})
let offline = false
const server = createServer({cert:readFileSync(cert), key:readFileSync(key)}, (req,res) => {
  if (offline) { res.writeHead(503); res.end(); return }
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
  await Promise.all([center.start(), node.start()])
  const path = '/settings/workforce'
  const manage = data => center.api(path,data)
  const local = data => node.api(path,data)
  assert.equal((await center.api(path,undefined,{login:'',raw:true})).status,401)
  const {invite} = await manage({action:'invite',url:'https://127.0.0.1:'+server.address().port})
  await local({action:'join',invite,name:'工作电脑'})
  const {deviceId} = await until(async () => (await manage()).pending,'等待接入')
  await manage({action:'confirm',deviceId})
  await until(async () => (await manage()).device?.online,'中心确认')
  assert.ok((await node.api('/v2/bootstrap')).setup.node)
  const {scope} = await center.api('/v2/bootstrap')
  const api = (path,data) => center.api(path+'?scope='+encodeURIComponent(scope), data && {...data,scope,requestId:randomUUID()})
  const {workspace} = await api('/v2/workspaces',{name:'远程联调',goal:'读当地文件'})
  const root = '/v2/workspaces/'+workspace.id
  const directory = join(node.work,'fixture')
  mkdirSync(directory)
  writeFileSync(join(directory,'sample.md'),'file-token')
  writeFileSync(join(directory,'shell-token.txt'),'command-token')
  await api(root+'/staff',{action:'create',name:'后端工程师',brief:'读文件',location:{deviceId,directory}})
  const {session} = await api(root+'/sessions',{title:'跨机群聊'})
  const group = root+'/sessions/'+session.id
  const send = text => api(group+'/messages',{text})
  const active = async () => (await local()).node?.active
  await send('@后端工程师 读测试材料，把命令结果写进临时文件')
  await until(active,'节点开始执行')
  await send('@后端工程师 补充 steer-token')
  const transcript = await until(async () => {
    const view = JSON.stringify(await api(group))
    return view.includes('yes-yes-yes') && view
  },'原群收到节点读取、命令和补充的结果')
  assert.equal(readFileSync(join(directory,'shell-result.txt'),'utf8'),'command-token')
  assert.doesNotMatch(transcript,/command-token|file-token/)
  await send('@后端工程师 再看一次')
  await until(active,'第二次点名')
  // Interrupt the center while the node owns the second turn. Its final reply
  // must remain in the node outbox until the original scheduler is restored.
  offline = true
  await center.stop(true)
  await until(async () => await active() === 0,'离线完成')
  await center.start()
  assert.match(JSON.stringify(await api(group)), /"status":"unknown"/)
  offline = false
  await until(async () => JSON.stringify(await api(group)).includes('重连后的唯一回话'),'重连回传')
  await until(async () => (await manage()).device?.online,'恢复领任务')
  await send('@后端工程师 核对第三次')
  await until(active,'第三次点名')
  await api(group+'/stop',{})
  await until(async () => await active() === 0,'本地 DSH 停止')
  await until(async () => !JSON.stringify(await api(group)).includes('"status":"stopping"'),'中心收到停止回执')
  const {messages} = await api(group)
  for (const text of ['yes-yes-yes', '重连后的唯一回话']) {
    const matching = messages.filter(row => row.text === text)
    assert.equal(matching.length,1)
    assert.equal(matching[0].author,'后端工程师')
    assert.equal(matching[0].attachments?.length ?? 0,0)
  }
  assert.equal((await manage()).device.orders,true)
  const staffId = (await api(root+'/staff')).members.find(row=>row.name==='后端工程师').id
  for (const action of ['allow','deny','withdraw']) {
    const file = join(directory,'wf-'+action+'.tmp')
    writeFileSync(file,'测试临时文件')
    const {order} = await api(root+'/orders',{staffId,title:'WF-'+action+' 核验临时文件',promise:'报告本机结果',permission:'ask'})
    const path = root+'/orders/'+order.id
    const pending = async () => (await api(path+'/execution')).pending ?? []
    const card = await until(async () => (await pending())[0], '节点命令等待中心审批 '+action)
    assert.equal(card.deviceId,deviceId)
    assert.equal(card.workOrderId,order.id)
    assert.equal(card.memberId,staffId)
    assert.equal(card.cwd,directory)
    assert.equal(card.command,'rm wf-'+action+'.tmp')
    assert.ok(existsSync(file))
    if (action === 'withdraw') await api(path+'/permission',{permission:'read-only'})
    await api(path+'/approvals/'+card.id,{allow:action!=='deny'}).catch(error=>{
      if (action !== 'withdraw' || error.status !== 409) throw error
    })
    await until(async () => (await active())===0,'节点结束审批回合')
    assert.equal(existsSync(file), action!=='allow')
    assert.equal((await pending()).length,0)
    console.log('PASS 节点工单审批 '+action)
  }
  await manage({action:'revoke',deviceId})
  await until(async () => !(await local()).node,'撤销凭据')
  console.log('PASS 双宿主 HTTPS 配对、点名、节点读文件与命令、插话、文字回群、中心重启对账、停止和撤销')
} finally {
  server.closeAllConnections()
  server.close()
  await Promise.all([node.dispose(), center.dispose()])
}
