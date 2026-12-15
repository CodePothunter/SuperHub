/** Isolated packaged DSH hosts behind a loopback TLS proxy. No live model or external service. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acceptanceHost, toolPath, until } from './acceptance-host.mjs'

const center = await acceptanceHost({probe:'workforce-probe.mjs', mobile:true})
const cert = join(center.work,'cert.pem'), key = join(center.work,'key.pem')
execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
  '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert], {stdio:'pipe'})
// The node's coding tools: a fake Codex whose `model/list` is fixed, and no Claude Code. Its capability report
// therefore lists DSH and Codex with the fixture's models, whatever is installed on this machine.
const tools = mkdtempSync(join(tmpdir(),'chief-workforce-tools-'))
copyFileSync(new URL('./workforce-coding-fixture.mjs',import.meta.url),join(tools,'codex'))
chmodSync(join(tools,'codex'),0o700)
const node = await acceptanceHost({probe:'workforce-probe.mjs', extraEnv:{WORKFORCE_FIXTURE_NODE:'1',NODE_EXTRA_CA_CERTS:cert,PATH:toolPath(tools)}})
let offline = false
let rejectEvents = false
const contextResponses = []
const server = createServer({cert:readFileSync(cert), key:readFileSync(key)}, (req,res) => {
  if (offline) { res.writeHead(503); res.end(); return }
  if (rejectEvents && req.url === '/chief/api/workforce/event') {
    req.resume()
    res.writeHead(400, {'content-type':'application/json'})
    res.end(JSON.stringify({error:'temporary gateway error'}))
    return
  }
  const upstream = request(center.base + req.url, {method:req.method, headers:req.headers}, response => {
    if (req.url === '/chief/api/workforce/context') contextResponses.push(response.statusCode)
    res.writeHead(response.statusCode, response.headers)
    response.pipe(res)
  })
  upstream.on('error', () => res.destroy())
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
})
// The owner's public web entry (the phone port behind its own TLS proxy). Nodes invited there connect through it.
const phoneProxy = createServer({cert:readFileSync(cert), key:readFileSync(key)}, (req,res) => {
  const upstream = request(center.mobileBase + req.url, {method:req.method, headers:req.headers}, response => {
    res.writeHead(response.statusCode, response.headers)
    response.pipe(res)
  })
  upstream.on('error', () => res.destroy())
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
})
try {
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  await new Promise(resolve => phoneProxy.listen(0,'127.0.0.1',resolve))
  writeFileSync(node.settingsFile, '{}')
  await Promise.all([center.start(), node.start()])
  const path = '/settings/workforce'
  const manage = data => center.api(path,data)
  const local = data => node.api(path,data)
  assert.equal((await center.api(path,undefined,{login:'',raw:true})).status,401)
  const url = 'https://127.0.0.1:'+server.address().port
  // A center behind a certificate the node does not trust is refused at once, and nothing is kept.
  const untrustedCert = join(center.work,'untrusted.pem'), untrustedKey = join(center.work,'untrusted-key.pem')
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=untrusted',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',untrustedKey,'-out',untrustedCert], {stdio:'pipe'})
  const untrusted = createServer({cert:readFileSync(untrustedCert), key:readFileSync(untrustedKey)}, (_req,res) => { res.writeHead(426); res.end() })
  await new Promise(resolve => untrusted.listen(0,'127.0.0.1',resolve))
  try {
    const badInvite = Buffer.from(JSON.stringify({url:'https://127.0.0.1:'+untrusted.address().port, code:randomUUID()})).toString('base64url')
    const refused = await node.api(path,{action:'join',invite:badInvite,name:'工作电脑'},{raw:true})
    assert.equal(refused.status,422)
    assert.match((await refused.json()).error,/证书不受信任/)
    assert.equal((await local()).node,undefined)
  } finally { untrusted.closeAllConnections(); untrusted.close() }
  console.log('PASS 证书不受信任的中心在加入时当场报出原因，节点不留配置')
  const first = await manage({action:'invite',url})
  assert.ok(first.invitation.expiresAt > Date.now())
  assert.equal((await manage()).invite,undefined)
  const {invite} = await manage({action:'invite',url})
  await assert.rejects(manage({action:'cancelInvite',invitationId:first.invitation.id}),{status:409})
  await local({action:'join',invite,name:'工作电脑'})
  const {deviceId} = await until(async () => (await manage()).pending,'等待接入')
  await manage({action:'confirm',deviceId})
  await until(async () => (await manage()).device?.online,'中心确认')
  // A body-only client treats any 403 as revocation, including a poll with queued replies.
  const legacy = await center.api('/workforce/poll',{deviceId,key:'legacy'},{login:'',raw:true})
  assert.equal(legacy.status,426)
  assert.equal((await legacy.json()).code,'workforce-upgrade')
  const paired = await manage()
  assert.ok(paired.details.pairedAt <= paired.details.lastSeenAt)
  assert.equal(paired.details.context,true)
  assert.equal(paired.details.pending,0)
  assert.equal(paired.details.stopping,0)
  assert.equal((await node.api('/v2/bootstrap')).setup.node.centerHost,new URL(url).host)
  await assert.rejects(center.api(path+'?scope=stale',{action:'rename',deviceId,name:'过期'}),{status:409})
  await manage({action:'rename',deviceId,name:'办公室电脑'})
  assert.equal((await local()).node.name,'工作电脑')
  const {scope} = await center.api('/v2/bootstrap')
  const api = (path,data) => center.api(path+'?scope='+encodeURIComponent(scope), data && {...data,scope,requestId:randomUUID()})
  const {workspace} = await api('/v2/workspaces',{name:'远程联调',goal:'读当地文件'})
  const root = '/v2/workspaces/'+workspace.id
  const directory = join(node.work,'fixture')
  mkdirSync(directory)
  writeFileSync(join(directory,'sample.md'),'file-token')
  writeFileSync(join(directory,'shell-token.txt'),'command-token')
  await api(root+'/staff',{action:'create',name:'后端工程师',brief:'读文件',location:{deviceId,directory}})
  const bound = await manage()
  assert.deepEqual(bound.assignments,[{workspace:'远程联调',member:'后端工程师'}])
  assert.equal(bound.device.name,'办公室电脑')
  assert.ok(!JSON.stringify(bound).includes(directory))
  // Run settings follow the device: the node's own report decides what can be chosen there, and a global member's
  // settings for a node placement belong to that workspace alone.
  const runOptions = id => center.api('/v2/run-options?'+new URLSearchParams({scope,...id && {device:id}}),undefined)
  const report = await until(async () => {
    const options = await runOptions(deviceId)
    return options.executors.some(row => row.id === 'codex') && options
  },'节点上报执行器和模型',45_000)
  assert.equal(report.deviceId,deviceId)
  assert.equal(report.online,true)
  assert.ok(report.reportedAt > 0)
  assert.equal(report.executors.some(row => row.id === 'claude-code'),false)
  assert.ok(report.executors.some(row => row.id === 'dsh'))
  const fixtureModels = report.executors.find(row => row.id === 'codex').models
  assert.deepEqual(fixtureModels.map(row => row.id),['fixture-codex-max','fixture-codex-mini'])
  assert.deepEqual((await manage()).device.capabilities.executors.map(row => row.id),report.executors.map(row => row.id))
  await assert.rejects(center.api('/v2/run-options?'+new URLSearchParams({scope,device:'no-such-device'})),{status:404})
  await api('/v2/staff',{action:'create',name:'设备核对员',brief:'按所在设备核对执行设置'})
  const checker = (await api('/v2/staff')).members.find(row => row.name === '设备核对员')
  const placedIn = (await api('/v2/workspaces',{name:'节点设置区',goal:'本区把幕僚放在节点上'})).workspace
  const keptIn = (await api('/v2/workspaces',{name:'中心设置区',goal:'本区让幕僚留在中心'})).workspace
  const placedStaff = '/v2/workspaces/'+placedIn.id+'/staff', keptStaff = '/v2/workspaces/'+keptIn.id+'/staff'
  for (const staff of [placedStaff,keptStaff]) await api(staff,{action:'join',staffId:checker.id,duty:'核对设备'})
  const placement = {deviceId,directory:join(node.work,'placement')}
  mkdirSync(placement.directory)
  const globalRun = {executor:checker.executor ?? 'dsh',model:checker.model ?? '',reasoningEffort:checker.reasoningEffort ?? ''}
  const place = body => api(placedStaff,{action:'edit',staffScope:'workspace',staffId:checker.id,...body})
  const memberIn = async staff => (await api(staff)).members.find(row => row.id === checker.id)
  for (const refused of [{executor:'codex',model:'gpt-not-on-this-node'},{executor:'claude-code'},
    {executor:'codex',model:'fixture-codex-mini',reasoningEffort:'xhigh'},{executor:'codex',reasoningEffort:'low'}])
    await assert.rejects(place({expectedRun:globalRun,location:placement,...refused}),{status:400})
  assert.equal((await memberIn(placedStaff)).location,undefined)
  await place({expectedRun:globalRun,location:placement,executor:'codex',model:'fixture-codex-max',reasoningEffort:'xhigh'})
  const onNode = await memberIn(placedStaff)
  assert.deepEqual(onNode.location,placement)
  assert.deepEqual(onNode.placementRun,{executor:'codex',model:'fixture-codex-max',reasoningEffort:'xhigh'})
  const atCenter = await memberIn(keptStaff)
  assert.equal(atCenter.location,undefined)
  assert.equal(atCenter.placementRun,undefined)
  assert.equal(atCenter.executor ?? 'dsh',globalRun.executor)
  const card = (await api('/v2/staff')).members.find(row => row.id === checker.id)
  assert.deepEqual([card.executor ?? 'dsh',card.model ?? '',card.reasoningEffort ?? ''],Object.values(globalRun))
  assert.ok(!JSON.stringify(await api('/v2/staff')).includes('fixture-codex-max'))
  assert.ok(!JSON.stringify(await api(keptStaff)).includes(placement.directory))
  // The opening snapshot guards the edit; then only this workspace's own settings change.
  const ownRun = {executor:'codex',model:'fixture-codex-max',reasoningEffort:'xhigh',location:placement}
  await assert.rejects(place({expectedRun:globalRun,model:'fixture-codex-mini'}),{status:409})
  await place({expectedRun:ownRun,model:'fixture-codex-mini',reasoningEffort:''})
  assert.deepEqual((await memberIn(placedStaff)).placementRun,{executor:'codex',model:'fixture-codex-mini'})
  // Back at the center the workspace's own settings are gone and the global settings apply again.
  await assert.rejects(place({expectedRun:{...ownRun,model:'fixture-codex-mini',reasoningEffort:''},location:null,executor:'dsh'}),{status:400})
  await place({expectedRun:{...ownRun,model:'fixture-codex-mini',reasoningEffort:''},location:null})
  const back = await memberIn(placedStaff)
  assert.equal(back.location,undefined)
  assert.equal(back.placementRun,undefined)
  await assert.rejects(place({expectedRun:globalRun,model:'fixture-codex-max'}),{status:409})
  console.log('PASS 节点上报执行能力；按设备拒绝没有的执行器、模型与深度；全局幕僚在两区各按本区位置保存执行设置，回到中心本机后恢复全局')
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
  const offlineContent = '离线交付 '+randomUUID()
  writeFileSync(join(directory,'offline.txt'),offlineContent)
  await send('@后端工程师 再看一次')
  await until(active,'第二次点名')
  // Interrupt the center while the node owns the second turn. Its final reply
  // must remain in the node outbox until the original scheduler is restored.
  offline = true
  await center.stop(true)
  await until(async () => await active() === 0,'离线完成')
  writeFileSync(join(directory,'offline.txt'),'节点文件已经改变')
  await center.start()
  // The HTTP server can be ready before the runner's two-second connection check.
  await until(async () => (await api(group)).group.members.some(member =>
    member.location?.deviceId === deviceId && member.online === false && member.status === 'unknown'),
    '断网时原回合进入待核对状态', 5000)
  const restored = await manage()
  assert.equal(restored.device.online,false)
  // Offline, the last report is still there to edit against, with its time. It survived the center's restart.
  const remembered = await center.api('/v2/run-options?'+new URLSearchParams({scope,device:deviceId}))
  assert.equal(remembered.online,false)
  assert.ok(remembered.reportedAt >= report.reportedAt)
  assert.deepEqual(remembered.executors.find(row => row.id === 'codex').models.map(row => row.id),['fixture-codex-max','fixture-codex-mini'])
  assert.equal(restored.device.name,'办公室电脑')
  assert.equal(restored.details.pairedAt,paired.details.pairedAt)
  assert.ok(restored.details.lastSeenAt >= paired.details.lastSeenAt)
  const waiting = await until(async () => {
    const {node:status} = await local()
    return status.pendingEvents && !status.connected && status.retryAt && status
  },'离线回执及重试状态')
  assert.ok(waiting.lastSeenAt)
  rejectEvents = true
  offline = false
  await local({action:'retry'})
  await until(async () => {
    const {node:status} = await local()
    return status.issue?.includes('400') && status.retryAt && status.pendingEvents === waiting.pendingEvents
  },'网关返回临时 JSON 错误时保留完整回执')
  rejectEvents = false
  await local({action:'retry'})
  await until(async () => JSON.stringify(await api(group)).includes('重连后的唯一回话'),'重连回传')
  await until(async () => (await manage()).device?.online,'恢复领任务')
  await until(async () => (await local()).node?.pendingEvents===0,'断线回执已补送')
  console.log('PASS 旧协议提示升级、邀请失效、中心别名与绑定、重启后离线、网关临时拒绝与回执补送')
  await send('@后端工程师 核对第三次')
  await until(active,'第三次点名')
  await api(group+'/stop',{})
  await until(async () => await active() === 0,'本地 DSH 停止')
  await until(async () => !JSON.stringify(await api(group)).includes('"status":"stopping"'),'中心收到停止回执')
  const {messages} = await api(group)
  for (const text of ['yes-yes-yes', '重连后的唯一回话 [离线交付](offline.txt)']) {
    const matching = messages.filter(row => row.text === text)
    assert.equal(matching.length,1)
    assert.equal(matching[0].author,'后端工程师')
    const attachments = matching[0].attachments ?? []
    if (text === 'yes-yes-yes') assert.equal(attachments.length,0)
    else {
      assert.equal(attachments.length,1)
      const saved = await api(group+'/attachments/'+attachments[0].id)
      assert.equal(saved.attachment.content,offlineContent)
    }
  }
  assert.equal((await manage()).device.orders,true)
  assert.equal((await manage()).device.files,true)
  const fresh = (await api(root+'/sessions',{title:'跨机附件'})).session
  const filesGroup = root+'/sessions/'+fresh.id
  const target = {scope,workspaceId:workspace.id,sessionId:fresh.id}
  const upload = async (name,kind,type,body) => {
    const response = await fetch(center.base+'/chief/api/input-attachments?'+new URLSearchParams({...target,name,kind}), {
      method:'POST', headers:{cookie:center.cookie(),'x-chief-request':'1','content-type':type}, body,
    })
    assert.equal(response.status,201)
    return (await response.json()).attachment.id
  }
  const hash = data => createHash('sha256').update(data).digest('hex')
  const material = Buffer.from(randomUUID()+'\n'+'q'.repeat(270000))
  const document = await upload('说明 & 1.txt','file','text/plain',material)
  const image = await upload('引用图.png','image','image/png',readFileSync(new URL('../test/fixtures/chat-input/figure.png',import.meta.url)))
  const normalized = await center.api('/input-attachments/'+image+'?'+new URLSearchParams(target),undefined,{raw:true})
  assert.equal(normalized.status,200)
  const imageHash = hash(Buffer.from(await normalized.arrayBuffer()))
  const expected = '# '+randomUUID()+'\n'+'a'.repeat(310000)
  writeFileSync(join(directory,'result.md'),expected)
  const message = {text:'@后端工程师 WF-FILES 核对所附材料并交回结果文件',inputAttachments:[document,image]}
  await assert.rejects(api(group+'/messages',message), {status:404})
  await api(filesGroup+'/messages',message)
  const row = await until(async () => (await api(filesGroup)).messages.find(item => item.text.startsWith('节点材料核对')), '收到节点的原生附件核对结果')
  assert.ok(row.text.includes('file='+hash(material)), row.text)
  assert.ok(row.text.includes('image='+imageHash), row.text)
  assert.equal(row.attachments?.length,1)
  const ref = row.attachments[0]
  assert.ok(!JSON.stringify(row).includes(directory))
  writeFileSync(join(directory,'result.md'),'原件已变更')
  const {attachment} = await api(filesGroup+'/attachments/'+ref.id)
  assert.equal(hash(attachment.content),hash(expected))
  assert.equal(attachment.format,'markdown')
  assert.equal(attachment.version,ref.version)
  console.log('PASS 跨群拒绝、节点原生文档与图片字节、超过旧事件限额的交付和中心版本快照')
  const oversized = await upload('过大.txt','file','text/plain',Buffer.alloc(512*1024+1,97))
  const failed = await api(filesGroup+'/messages',{text:'@后端工程师 核对超限文件',inputAttachments:[oversized]})
  const failure = await until(async () => {
    const sent = (await api(filesGroup)).messages.find(item => item.id === failed.messageId)
    return sent?.deliveries?.find(item => item.outcome === 'failed')
  }, '超限附件显示成员投递失败')
  assert.match(failure.detail,/512/)
  assert.equal(await active(),0)
  console.log('PASS 超限原件保留在中心，显示成员投递失败')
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
  assert.deepEqual(contextResponses, [], '普通派活不应自动请求更多背景')
  // A fresh node turn sees only the recent discussion. Put two identically named
  // records in different groups and query the one outside the normal window.
  const historyGroup = root+'/sessions/'+(await api(root+'/sessions',{title:'历史核对'})).session.id
  const lot = () => 'LOT-'+randomUUID().slice(0,8)+'-'+randomUUID().slice(0,8)
  const expectedLot = lot()
  await api(group+'/messages',{text:'WF-SEED 远山批次 '+lot()})
  await api(historyGroup+'/messages',{text:'WF-SEED 远山批次 '+expectedLot})
  for (let n = 1; n <= 14; n++) await api(historyGroup+'/messages',{text:'WF-SEED 核对进度 '+n})
  await api(historyGroup+'/messages',{text:'@后端工程师 WF-CONTEXT 查一下之前提过的远山批次编号'})
  const answer = await until(async () => (await api(historyGroup)).messages.find(item =>
    item.author === '后端工程师' && item.text.startsWith('背景核对 ')), '工作节点主动查阅群背景')
  assert.deepEqual(contextResponses,[200])
  assert.equal(answer.text,'背景核对 '+expectedLot)
  console.log('PASS 通过原生工具查到窗口外的历史编号，未返回其他群同名记录')
  const peer = await acceptanceHost({probe:'workforce-probe.mjs',
    extraEnv:{WORKFORCE_FIXTURE_NODE:'2',NODE_EXTRA_CA_CERTS:cert}})
  try {
    // The third host starts as a center with its own brain, then is turned into a node from its settings.
    await peer.start()
    await assert.rejects(manage({action:'becomeNode'}),{status:409})
    assert.ok((await center.api('/v2/bootstrap')).scope)
    await peer.api(path,{action:'becomeNode'})
    assert.ok((await peer.api('/v2/bootstrap')).setup)
    assert.equal(JSON.parse(readFileSync(peer.settingsFile,'utf8')).brain,undefined)
    assert.ok(existsSync(join(peer.brain,'ops')),'改作节点不动第二大脑目录')
    // The second device is invited, confirmed and served entirely through the password web entry.
    const password = 'workforce-phone-' + randomUUID()
    await center.api('/settings/password',{password})
    const phoneLogin = await fetch(center.mobileBase + '/login', {method:'POST', body:new URLSearchParams({password}), redirect:'manual'})
    const phone = {baseUrl:center.mobileBase, login:phoneLogin.headers.getSetCookie().map(item => item.split(';')[0]).join('; ')}
    assert.ok(phone.login)
    const managePhone = data => center.api(path,data,phone)
    assert.equal((await center.api(path,undefined,{baseUrl:center.mobileBase,login:'',raw:true})).status,401)
    for (const action of [{action:'join',invite:'x',name:'y'},{action:'disconnect'},{action:'retry'},{action:'becomeNode'}])
      await assert.rejects(managePhone(action),{status:403})
    assert.equal((await managePhone()).device.deviceId,deviceId)
    const invitation = await managePhone({action:'invite',url:'https://127.0.0.1:'+phoneProxy.address().port})
    await peer.api(path,{action:'join',invite:invitation.invite,name:'第二台工作电脑'})
    const pending = await until(async () => (await managePhone()).pending,'第二台设备经网页入口申请')
    assert.notEqual(pending.deviceId,deviceId)
    await managePhone({action:'confirm',deviceId:pending.deviceId})
    await until(async () => {
      const rows = (await manage()).managed
      return rows?.length === 2 && rows.every(row => row.device.online)
    },'两台设备同时在线')
    const global = (await api('/v2/staff')).members.find(row => !row.homeWorkspaceId && (!row.executor || row.executor === 'dsh'))
    assert.ok(global)
    const locations = []
    for (const [index,id,base] of [[1,deviceId,node.work],[2,pending.deviceId,peer.work]]) {
      const name = '分区'+index
      const {workspace} = await api('/v2/workspaces',{name,goal:'核对独立位置'})
      const prefix = '/v2/workspaces/'+workspace.id
      const staff = prefix+'/staff'
      const location = {deviceId:id,directory:join(base,'project-'+index)}
      mkdirSync(location.directory)
      await api(staff,{action:'join',staffId:global.id,duty:'核对设备'})
      await api(staff,{action:'edit',staffScope:'workspace',staffId:global.id,location})
      locations.push({name,prefix,staff,location})
    }
    const route = async index => {
      const {prefix,staff,location} = locations[index-1]
      const view = await api(staff)
      assert.deepEqual(view.members.find(row => row.id === global.id).location,location)
      assert.ok(!JSON.stringify(view).includes(locations[2-index].location.directory))
      const {session} = await api(prefix+'/sessions',{title:'跨区点名'})
      const thread = prefix+'/sessions/'+session.id
      await api(thread+'/messages',{text:'@'+global.name+' WF-ROUTE 请报告所在节点'})
      const answer = await until(async () => (await api(thread)).messages.find(row =>
        row.author === global.name && row.text.startsWith('节点回报 ')), '按成员关系派发给节点 '+index)
      assert.equal(answer.text,'节点回报 '+index)
    }
    await Promise.all([route(1),route(2)])
    const management = await manage()
    for (const {name,location} of locations) {
      const entry = management.managed.find(row => row.device.deviceId === location.deviceId)
      assert.ok(entry.assignments.some(row => row.workspace === name && row.member === global.name))
      assert.ok(!JSON.stringify(management).includes(location.directory))
      assert.ok(!JSON.stringify(await api('/v2/staff')).includes(location.directory))
    }
    await manage({action:'revoke',deviceId})
    await until(async () => !(await local()).node,'撤销首台凭据')
    assert.equal((await manage()).device.deviceId,pending.deviceId)
    await route(2)
    await managePhone({action:'revoke',deviceId:pending.deviceId})
    await until(async () => !(await peer.api(path)).node,'撤销第二台凭据')
    // Switching back: the setup page offers the former brain, and choosing it reopens the same center.
    const back = (await peer.api('/v2/bootstrap')).setup
    assert.equal(back.former,true)
    assert.equal(back.suggested,peer.brain)
    await peer.api('/setup',{dir:back.suggested})
    assert.ok((await peer.api('/v2/bootstrap')).scope)
    assert.equal(JSON.parse(readFileSync(peer.settingsFile,'utf8')).formerBrain,undefined)
    console.log('PASS 中心在设置里改作节点再改回中心，第二大脑原样保留；有节点的中心拒绝改作；网页入口邀请并确认，节点经网页地址连接；本机节点操作只在 DSH 里')
    console.log('PASS 三宿主并发点名、全局幕僚按工作区选址、独立撤销后继续派工')
  } finally { await peer.dispose() }
  console.log('PASS 双宿主 HTTPS 配对、点名、节点读文件与命令、插话、文字回群、中心重启对账、停止和撤销')
} finally {
  for (const proxy of [server, phoneProxy]) { proxy.closeAllConnections(); proxy.close() }
  await Promise.all([node.dispose(), center.dispose()])
  rmSync(tools, {recursive:true, force:true})
}
