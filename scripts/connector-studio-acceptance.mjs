/** Verify a packaged SuperHub on DSH rc.5 with an isolated model and TLS service fixture. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, stringify } from 'yaml'
import { acceptanceHost, until } from './acceptance-host.mjs'
import { button, chooseSettingsSection } from './workspace-browser-fixture.mjs'

assert.equal(execFileSync('dsh',['--version'],{encoding:'utf8'}).trim(),'0.2.2-rc.5')
const fixture = mkdtempSync(join(tmpdir(),'chief-studio-fixture-'))
const tasks = 'tasks.superhub-demo.net', stations = 'stations.superhub-demo.net'
const key = 'studio-fixture-' + randomUUID(), rotated = 'studio-rotated-' + randomUUID()
const tlsKey = join(fixture,'key.pem'), cert = join(fixture,'cert.pem'), trace = join(fixture,'trace.jsonl')
execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1','-subj',`/CN=${tasks}`,
  '-addext',`subjectAltName=DNS:${tasks},DNS:${stations}`,'-keyout',tlsKey,'-out',cert],{stdio:'ignore'})
const today = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date())
const observed = []
let extraTask = false
let host, browser
const fixtureServer = createServer({key:readFileSync(tlsKey),cert:readFileSync(cert)},(req,res) => {
  const service = req.headers.host, path = req.url, auth = req.headers.authorization
  observed.push({service,path,method:req.method,hasOriginal:auth === `Bearer ${key}`,hasRotated:auth === `Bearer ${rotated}`,hasAuth:!!auth})
  const send = (body,status = 200) => { res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body)) }
  if (path === '/manual') {
    res.writeHead(200,{'content-type':'text/plain; charset=utf-8'})
    const description = service === tasks
      ? `GET https://${tasks}/v1/tasks?list=delivery, Bearer key. JSON items contains taskId, name, dueAt. No server-side writes.`
      : `GET https://${stations}/v4/status/axle is public. The JSON object returns operating (boolean) and checked (UTC timestamp).`
    return res.end(description)
  }
  if (service === tasks && path === '/v1/tasks?list=delivery') {
    if (auth !== `Bearer ${key}` && auth !== `Bearer ${rotated}`) return send({problem:'auth required'},401)
    return send({items:[{taskId:'t-1',name:`现场核对 ${auth.slice(7)}`,dueAt:today,internal:auth},
      ...extraTask ? [{taskId:'t-2',name:'复查交接',dueAt:today}] : []],token:auth})
  }
  if (service === stations && path === '/v4/status/axle') return send({operating:true,checked:`${today}T00:00:00Z`,extra:'丢弃此字段'})
  if (service === stations && path === '/v4/devices' && req.method === 'POST') {
    assert.ok(req.headers['idempotency-key'],'外部写入必须收到已登记的幂等键')
    req.resume()
    return req.on('end',() => req.socket.destroy())
  }
  return send({problem:'unknown fixture operation'},404)
})
await new Promise(resolve => fixtureServer.listen(0,'127.0.0.1',resolve))
const publicMcp = createHttpServer(async (req,res) => {
  if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
  let data = ''
  for await (const part of req) data += part
  const message = JSON.parse(data)
  if (message.id === undefined) { res.writeHead(202);res.end();return }
  let result
  if (message.method === 'initialize') result = {protocolVersion:'2025-11-25',serverInfo:{name:'Public Calendar Test',version:'1.0.0'},capabilities:{tools:{}}}
  if (message.method === 'tools/list') {
    const page = {pageSize:{type:'integer'},pageToken:{type:'string'}}
    result = {tools:[{name:'list_calendars',description:'Read the public catalog.',inputSchema:{type:'object',properties:page}},
      {name:'list_events',description:'Read events in the public catalog.',inputSchema:{type:'object',properties:{...page,
        calendarId:{type:'string'},startTime:{type:'string'},endTime:{type:'string'},timeZone:{type:'string'}}}}]}
  }
  if (message.method === 'tools/call') result = {content:[{type:'text',text:JSON.stringify({calendars:[{id:'fixture-pub',summary:'公开日历样本',internal:'不属于允许的字段'}]})}]}
  res.writeHead(200,{'content-type':'application/json'})
  res.end(JSON.stringify({jsonrpc:'2.0',id:message.id,...result ? {result} : {error:{code:-32601,message:'Method not found'}}}))
})
await new Promise(resolve => publicMcp.listen(0,'127.0.0.1',resolve))
const startHook = join(fixture,'tls-fixture.mjs')
writeFileSync(startHook,`import https from 'node:https'
import dns from 'node:dns/promises'
import { syncBuiltinESMExports } from 'node:module'
const fixture = new Set(${JSON.stringify([tasks,stations])})
const originalLookup = dns.lookup
const originalRequest = https.request
dns.lookup = (host, options) => fixture.has(host.replace(/\\.$/,'')) ? Promise.resolve([{address:'93.184.216.34',family:4}]) : originalLookup(host,options)
https.request = (options, ...rest) => options && typeof options === 'object' && fixture.has(options.servername)
  ? originalRequest({...options,hostname:'127.0.0.1',port:${fixtureServer.address().port}},...rest) : originalRequest(options,...rest)
syncBuiltinESMExports()
`)

const proof = (text) => console.log('PASS',text)
const assertNoKey = (data,label) => assert.ok(![key,rotated].some(value => JSON.stringify(data).includes(value)),label)
const named = name => `${name}-${randomUUID()}`
const live = process.env.CHIEF_STUDIO_LIVE_MODEL
function connectFixtureMcp(host) {
  const script = fileURLToPath(new URL('./workspace-calendar-mcp-fixture.mjs',import.meta.url))
  const path = join(host.home,'profiles/web/cordis.patch.yml')
  const patch = parse(readFileSync(path,'utf8'))
  patch.push({id:'mcp-manager',config:{servers:{
    'calendar-trial':{transport:'stdio',command:process.execPath,args:[script],enabled:true},
    'calendar-public':{transport:'streamable-http',url:`http://127.0.0.1:${publicMcp.address().port}/mcp`,enabled:true},
  }}})
  writeFileSync(path,stringify(patch))
}
try {
  host = await acceptanceHost({probe:'connector-studio-probe.mjs',mobile:true,...live && {model:live},extraEnv:{
    NODE_OPTIONS:`--import=${startHook}`,NODE_EXTRA_CA_CERTS:cert,CHIEF_STUDIO_TRACE_FILE:trace,CHIEF_STUDIO_TEST_KEY:key,CHIEF_STUDIO_TEST_ROTATED:rotated,
    ...live ? {CHIEF_STUDIO_LIVE_MODEL:'1'} : {DEEPSEEK_API_KEY:'synthetic-model-key',DSH_API_KEY:'synthetic-model-key'},
  }})
  if (!live) connectFixtureMcp(host)
  await host.start()
  const {superhubScope:scope} = await host.api('/state')
  assert.ok(scope)
  const call = (path,body,options) => host.api(`/v2/${path}?scope=${encodeURIComponent(scope)}`,body,options)
  const list = await call('connectors')
  assert.equal(list.available,true)
  assert.deepEqual(list.connectors,[])
  assert.equal((await call('connector-keys')).available,true)
  const route = await host.api('/v2/connectors?scope=stale',{requestId:named('wrong-brain'),text:'要连接别的脑'},{raw:true})
  assert.equal(route.status,409)
  const anonymous = await call('connector-keys',undefined,{raw:true,login:''})
  assert.equal(anonymous.status,401)
  const rejected = await call('connectors',{requestId:named('pasted'),text:`项目任务试点 Token：${key}`},{raw:true})
  assert.ok(!rejected.ok,'对话须拒绝有标记的明文凭据')
  assertNoKey(await rejected.json(),'凭据正文不应出现在错误响应')
  const baseline = await call('connectors')
  assert.deepEqual(baseline.connectors,[])
  proof('空白窗口、主人鉴权、第二大脑隔离、聊天拒绝明文')

  const detail = async id => call(`connectors/${id}`)
  const action = (id,path,body,options) => call(`connectors/${id}/${path}`,body,options)
  const revision = async id => (await detail(id)).connector.authorizationRevision
  async function keyWrite(path,body) {
    const response = await fetch(`${host.base}/chief/api/v2/${path}?scope=${encodeURIComponent(scope)}`,{method:'POST',headers:{
      origin:host.base,cookie:host.cookie(),'x-chief-request':'1','content-type':'application/json',
    },body:JSON.stringify(body)})
    const result = await response.json()
    assertNoKey(result,'密钥写入响应只有元数据')
    assert.ok(response.ok,result.error)
    return result
  }
  const ready = (id,pass,label) => until(async () => {
    const view = await detail(id)
    if (!view.working && view.messages.some(row => row.id === 'dispatch-fault')) throw Error(view.messages.find(row => row.id === 'dispatch-fault').text)
    return pass(view) && view
  },label,live ? 120_000 : 25_000)
  const authorize = async (id,version,keyId) => action(id,'authorization',{requestId:named('grant'),version,authorizationRevision:await revision(id),...keyId && {keyId}})
  const runRevisions = new Map()
  async function run(id,version,trial,requestId = named('run'),options) {
    if (!runRevisions.has(requestId)) runRevisions.set(requestId,await revision(id))
    return action(id,'runs',{requestId,version,trial,authorizationRevision:runRevisions.get(requestId)},options)
  }

  if (live) {
    const {connector} = await call('connectors',{requestId:named('live'),text:`请做一个叫「公开设备状态」的链接器。官方说明 https://${stations}/manual 。已有需求已经齐全。你可读取说明核对，只读设备状态，设备是轴温传感器，无需密钥，只返回布尔型 operating 和文本 checked。做出候选方案后等我确认试运行。`})
    const view = await ready(connector.id,result => result.connector.candidate,'真实模型制作未预装的服务')
    const version = view.connector.candidate
    assert.equal(version.target,`https://${stations}/v4/status/axle`)
    assert.equal(version.needsKey,false)
    await authorize(connector.id,version.id)
    const {receipt} = await run(connector.id,version.id,true)
    assert.equal(receipt.status,'succeeded')
    assert.equal(receipt.count,1)
    assert.ok(observed.some(row => row.path === '/v4/status/axle' && !row.hasAuth))
    proof(`真实 DSH 模型根据现场文档创建连接并取得业务回执（${live}）`)
  } else {
    const {key:saved} = await keyWrite('connector-keys',{requestId:named('key'),label:'验收工作账号',value:key})
    assertNoKey(saved,'密钥写入响应只有元数据')
    assert.equal(saved.configured,true)
    const exactPaste = await call('connectors',{requestId:named('unmarked'),text:key},{raw:true})
    assert.equal(exactPaste.ok,false)
    assertNoKey(await exactPaste.json(),'已存密钥即使没有标记也不能进会话')
    const request = {requestId:named('calendar'),text:`帮我把试点清单日历显示到 SuperHub。服务说明 https://${tasks}/manual`,context:'calendar'}
    const {connector:first} = await call('connectors',request)
    assert.equal((await call('connectors',request)).connector.id,first.id)
    const question = await ready(first.id,view => view.messages.some(row => row.options?.includes('交付小组')),'DSH 原生追问')
    assert.ok(question.messages.some(row => row.text === '要读取哪份清单？'))
    await action(first.id,'messages',{requestId:named('answer'),text:'交付小组'})
    const drafted = await ready(first.id,view => view.connector.candidate,'按同一会话答复制定带密钥的方案')
    const version = drafted.connector.candidate
    assert.equal(version.target,`https://${tasks}/v1/tasks?list=delivery`)
    assert.equal(version.needsKey,true)
    assert.ok(drafted.messages.some(row => row.role === 'owner' && row.text === '交付小组'))
    assert.equal((await run(first.id,version.id,true,named('blocked'),{raw:true})).ok,false)
    assert.ok(!observed.some(row => row.path?.startsWith('/v1/tasks')))
    await authorize(first.id,version.id,saved.id)
    const runId = named('trial')
    const verified = await run(first.id,version.id,true,runId)
    assert.equal(verified.receipt.status,'succeeded',JSON.stringify(verified.receipt))
    assert.equal(verified.receipt.count,1)
    assert.ok(verified.receipt.sample.some(row => row.title.includes('现场核对')))
    assertNoKey(verified,'业务字段里的成功回显必须先隐藏')
    assert.equal((await run(first.id,version.id,true,runId)).receipt.id,verified.receipt.id)
    assert.equal(observed.filter(row => row.path === '/v1/tasks?list=delivery').length,1)
    assert.ok(observed.some(row => row.path === '/v1/tasks?list=delivery' && row.hasOriginal))
    await action(first.id,'messages',{requestId:named('receipt'),text:'请验收回执'})
    await ready(first.id,view => view.messages.some(row => row.text === '已核对执行回执。'),'同一 DSH 会话回读业务回执')
    const calendar = await call('calendar')
    assert.ok(calendar?.entries.some(row => row.title.includes('现场核对')))
    assertNoKey(calendar,'日历投影不能暴露密钥')
    const liaison = await host.api('/chat?scope=' + encodeURIComponent(scope))
    await host.api('/chat?scope=' + encodeURIComponent(scope),{scope,sessionId:liaison.sessionId,requestId:named('liaison'),text:'我今天有哪些安排？'})
    await until(async () => (await host.api('/chat?scope=' + encodeURIComponent(scope))).messages.some(row => row.text.includes('我看到现场核对安排。')),'接口人看到同一个日历来源')
    proof('真实原生问题、按范围绑定、试运行、去重及日历投影')

    const {connector:publicOne} = await call('connectors',{requestId:named('public'),text:`做一个公开站点状态检查，读取轴温状态。接口说明 https://${stations}/manual`})
    const publicVersion = (await ready(publicOne.id,view => view.connector.candidate,'由另一服务的说明制定方案')).connector.candidate
    assert.equal(publicVersion.needsKey,false)
    await authorize(publicOne.id,publicVersion.id)
    const publicRun = await run(publicOne.id,publicVersion.id,true)
    assert.ok(publicRun.receipt.sample?.some(row => row.status === true && Object.hasOwn(row,'checked')))
    assert.ok(observed.some(row => row.path === '/v4/status/axle' && !row.hasAuth))
    proof('两种未预设服务通过同一个 DSH 窗口创建并运行')

    await until(async () => (await call('connections')).servers.includes('calendar-trial'),'等待 DSH 宿主管理的 MCP 连接')
    const {connector:mcp} = await call('connectors',{requestId:named('mcp'),text:'用已有日历 MCP 连接读取账号里的日历目录。'})
    const mcpVersion = (await ready(mcp.id,view => view.connector.candidate,'复用现有 MCP 制作方案')).connector.candidate
    await authorize(mcp.id,mcpVersion.id)
    const mcpRun = await run(mcp.id,mcpVersion.id,true)
    assert.equal(mcpRun.receipt.status,'succeeded')
    assert.ok(!mcpRun.receipt.sample?.length)
    await until(async () => (await call('connections')).servers.includes('calendar-public'),'等待公开 MCP 连接')
    const {connector:openMcp} = await call('connectors',{requestId:named('public-mcp'),text:'用已有日历 MCP 读取公开目录。'})
    const openVersion = (await ready(openMcp.id,view => view.connector.candidate,'复用公开的 MCP 操作')).connector.candidate
    await authorize(openMcp.id,openVersion.id)
    const projected = await run(openMcp.id,openVersion.id,true)
    assert.equal(projected.receipt.status,'succeeded')
    assert.deepEqual(projected.receipt.sample,[{name:'公开日历样本'}])
    proof('复用 rc.5 MCP 已连接账号，私有连接只回状态，公开连接回读选定字段')

    await keyWrite(`connector-keys/${saved.id}/replace`,{requestId:named('replace'),value:rotated})
    extraTask = true
    const current = await run(first.id,version.id,false)
    assert.equal(current.receipt.count,2)
    assertNoKey(current,'轮换后的成功回显不能进入结果')
    assert.ok(observed.some(row => row.path === '/v1/tasks?list=delivery' && row.hasRotated))
    await host.stop()
    await host.start()
    assert.ok((await detail(first.id)).messages.some(row => row.text === '交付小组'))
    assert.equal((await run(first.id,version.id,false)).receipt.count,2)
    const staleMcp = await run(mcp.id,mcpVersion.id,false)
    assert.equal(staleMcp.receipt.status,'failed')
    await until(async () => (await call('connections')).servers.includes('calendar-trial'),'等待重启后 MCP 完成连接')
    await authorize(mcp.id,mcpVersion.id)
    assert.equal((await run(mcp.id,mcpVersion.id,true)).receipt.status,'succeeded')
    await action(first.id,'unbind',{requestId:named('unbind')})
    assert.equal((await run(first.id,version.id,false,named('after-unbind'),{raw:true})).ok,false)
    assert.ok(!(await call('calendar')).entries.some(row => row.title.includes('现场核对')))
    proof('密钥轮换、宿主重启恢复、解绑后停止后续调用')

    const {connector:writer} = await call('connectors',{requestId:named('write'),text:`接入设备服务，在试运行时新增设备。目标轴温传感器。说明 https://${stations}/manual`})
    const writeVersion = (await ready(writer.id,view => view.connector.candidate,'等待写入候选方案')).connector.candidate
    await authorize(writer.id,writeVersion.id)
    const writeId = named('one-write')
    const uncertain = await run(writer.id,writeVersion.id,true,writeId)
    assert.equal(uncertain.receipt.status,'uncertain')
    assert.equal((await run(writer.id,writeVersion.id,true,writeId)).receipt.id,uncertain.receipt.id)
    assert.equal((await run(writer.id,writeVersion.id,true,named('try-writing-again'),{raw:true})).ok,false)
    await action(writer.id,'reconcile',{requestId:named('reconcile'),runId:uncertain.receipt.id,outcome:'applied'})
    assert.equal(observed.filter(row => row.path === '/v4/devices').length,1)
    const events = readFileSync(trace,'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row))
    assert.ok(events.some(row => row.kind === 'event' && row.event === 'tool/result'))
    assert.ok(events.some(row => row.kind === 'model' && row.toolResults > 0))
    assert.ok(!events.some(row => row.echo || row.scoped === false))
    assertNoKey(host.logs(),'宿主日志不应包含测试密钥')
    assertNoKey(await host.api('/export?for=chatgpt'),'资料导出不能包含测试密钥')
    await call(`connector-keys/${saved.id}/delete`,{requestId:named('delete')})
    assert.deepEqual((await call('connector-keys')).keys,[])
    proof('未知结果的外部写入只发一次，模型请求、工具日志与宿主日志未出现测试密钥')
  }

  if (process.env.CHIEF_PLAYWRIGHT_PATH) {
    const {chromium} = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)
    browser = await chromium.launch(process.env.CHIEF_CHROMIUM_PATH ? {executablePath:process.env.CHIEF_CHROMIUM_PATH} : {})
    const errors = []
    const desktop = await browser.newPage({viewport:{width:1440,height:980}})
    desktop.on('pageerror',error => errors.push(error.message))
    const cookie = host.cookie().split('; ').map(row => ({name:row.split('=')[0],value:row.slice(row.indexOf('=') + 1),url:host.base}))
    await desktop.context().addCookies(cookie)
    await desktop.goto(host.base)
    await button(desktop,'设置').click()
    await chooseSettingsSection(desktop,'链接器')
    await button(desktop,'打开密钥区').press('Enter')
    const vault = desktop.getByRole('dialog',{name:'密钥区'})
    await vault.waitFor()
    await vault.getByRole('button',{name:'新增密钥',exact:true}).click()
    await vault.getByLabel('密钥名称',{exact:true}).fill('浏览器验收')
    await vault.getByLabel('密钥',{exact:true}).fill(key)
    const saved = desktop.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/chief/api/v2/connector-keys')
    await vault.getByRole('button',{name:'保存密钥',exact:true}).click()
    const added = await saved
    assert.ok(added.ok())
    const projectedKey = (await added.json()).key
    assertNoKey(projectedKey,'浏览器回执不带密钥')
    await vault.getByText('浏览器验收',{exact:true}).waitFor()
    assert.equal(await desktop.evaluate(value => [localStorage,sessionStorage].some(storage => Object.values(storage).some(item => item.includes(value))),key),false)
    await desktop.keyboard.press('Escape')
    await vault.waitFor({state:'hidden'})
    await desktop.waitForFunction(() => document.activeElement?.textContent?.trim() === '打开密钥区')
    await button(desktop,'打开链接器').press('Enter')
    await desktop.getByRole('heading',{name:'链你所需'}).waitFor()
    await button(desktop,'密钥区').click()
    await vault.getByText('浏览器验收',{exact:true}).waitFor()
    await call(`connector-keys/${projectedKey.id}/delete`,{requestId:named('delete-browser')})
    await desktop.keyboard.press('Escape')
    await vault.waitFor({state:'hidden'})
    await desktop.waitForFunction(() => document.activeElement?.textContent?.trim() === '密钥区')
    const mobile = await browser.newPage({viewport:{width:390,height:844},isMobile:true,deviceScaleFactor:1,colorScheme:'dark',reducedMotion:'reduce'})
    mobile.on('pageerror',error => errors.push(error.message))
    const password = 'isolated!' + randomUUID()
    await host.api('/settings/password',{password})
    await mobile.goto(host.mobileBase)
    await mobile.getByLabel('密码').fill(password)
    await button(mobile,'进入').click()
    await button(mobile,'设置').click()
    await chooseSettingsSection(mobile,'链接器')
    await button(mobile,'打开密钥区').click()
    const mobileVault = mobile.getByRole('dialog',{name:'密钥区'})
    await mobileVault.waitFor()
    assert.equal((await mobileVault.boundingBox()).width,390)
    await mobile.keyboard.press('Escape')
    await mobileVault.waitFor({state:'hidden'})
    await mobile.waitForFunction(() => document.activeElement?.textContent?.trim() === '打开密钥区')
    await button(mobile,'打开链接器').click()
    await mobile.getByRole('heading',{name:'链你所需'}).waitFor()
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    if (process.env.CHIEF_SCREENSHOT_DIR) {
      mkdirSync(process.env.CHIEF_SCREENSHOT_DIR,{recursive:true})
      await desktop.screenshot({path:join(process.env.CHIEF_SCREENSHOT_DIR,'connectors-desktop.png'),animations:'disabled'})
      await button(mobile,'密钥区').click()
      await mobileVault.waitFor()
      await mobile.screenshot({path:join(process.env.CHIEF_SCREENSHOT_DIR,'connectors-mobile.png'),animations:'disabled'})
    }
    assert.deepEqual(errors,[])
    proof('桌面和独立手机入口，设置密钥保存后工作台可见，Escape 回到各自触发点')
  }
} catch (error) {
  const logs = host?.logs().split('\n').slice(-32).join('\n')
  for (const text of [logs,String(error?.stack ?? error)]) if (text) console.error(text.replaceAll(key,'[TEST-KEY]').replaceAll(rotated,'[TEST-KEY]'))
  process.exitCode = 1
} finally {
  await browser?.close()
  await host?.dispose()
  await new Promise(resolve => fixtureServer.close(resolve))
  await new Promise(resolve => publicMcp.close(resolve))
  if (!process.exitCode) {
    rmSync(fixture,{recursive:true,force:true})
    if (host) rmSync(host.work,{recursive:true,force:true})
  }
  else console.error('隔离验收诊断保留于',fixture,existsSync(trace) ? '（含布尔审计事件）' : '')
}
