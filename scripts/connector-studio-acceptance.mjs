/** Verify a packaged SuperHub on DSH rc.5 with an isolated model and TLS service fixture. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, stringify } from 'yaml'
import { acceptanceHost, configureIsolatedCodex, until } from './acceptance-host.mjs'
import { connectorWorkflowCase, scheduledFact, scheduledOrder, scheduledDiscussion, workflowWords } from './connector-workflow-case.mjs'
import { checkDiaryReconciliation, diaryBatches } from './connector-reconciliation-case.mjs'
import { button, chooseSettingsSection } from './workspace-browser-fixture.mjs'

assert.equal(execFileSync('dsh',['--version'],{encoding:'utf8'}).trim(),'0.2.2-rc.5')
const fixture = mkdtempSync(join(tmpdir(),'chief-studio-fixture-'))
const tasks = 'tasks.superhub-demo.net', stations = 'stations.superhub-demo.net', managed = 'mcp.superhub-demo.net'
const key = 'studio-fixture-' + randomUUID(), rotated = 'studio-rotated-' + randomUUID()
const tlsKey = join(fixture,'key.pem'), cert = join(fixture,'cert.pem'), trace = join(fixture,'trace.jsonl')
execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1','-subj',`/CN=${tasks}`,
  '-addext',`subjectAltName=DNS:${tasks},DNS:${stations},DNS:${managed}`,'-keyout',tlsKey,'-out',cert],{stdio:'ignore'})
const today = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date())
const weekStart = new Date(Date.parse(today+'T00:00:00Z')-6*86_400_000).toISOString().slice(0,10)
const liaisonRequest = '从最近一周的flomo链接器中获取人际信息，更新到你对我的了解中。'
const recheckRequest = '现在还能使用 flomo 链接器读取笔记吗？只检查连接状态。'
const liaisonFact = '我和顾青舟核对了评审材料，由顾青舟负责汇总评审反馈。'
const workflow = process.argv.includes('--workflow')
const reviewModel = process.env.CHIEF_STUDIO_RECONCILIATION_MODEL
const reviewLiaison = process.env.CHIEF_STUDIO_RECONCILIATION_LIAISON_MODEL
const reviewEffort = process.env.CHIEF_STUDIO_RECONCILIATION_EFFORT
const reviewLive = join(fixture, 'live-diary-review')
let scheduledDate, scheduledCase
const observed = []
const managedRequests = []
let extraTask = false
let host, browser
async function serveManagedMcp(req,res) {
  if (req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401).end(); return }
  if (req.method === 'DELETE') { res.writeHead(204).end(); return }
  if (req.method !== 'POST') { res.writeHead(405).end(); return }
  let raw = ''
  for await (const part of req) raw += part
  const message = JSON.parse(raw)
  managedRequests.push({method:message.method, tool:message.params?.name, arguments:message.params?.arguments})
  if (message.id === undefined) { res.writeHead(202).end(); return }
  let result
  if (message.method === 'initialize') {
    result = {protocolVersion:'2025-11-25',serverInfo:{name:'Private Notes Fixture',version:'1.0.0'},capabilities:{tools:{}}}
  }
  if (message.method === 'tools/list') {
    result = {tools:[{name:'memo_search',description:'只读搜索笔记正文。日期包含起止日期，格式 YYYY-MM-DD。整个日期范围可以直接查询，关键词可省略。',
      inputSchema:{type:'object',properties:{query:{type:'string'},start_date:{type:'string'},end_date:{type:'string'},
        limit:{type:'integer',minimum:1,maximum:50}}}}]}
  }
  if (message.method === 'tools/call' && message.params?.name === 'memo_search' && message.params.arguments?.query === '验收样本') {
    result = {structuredContent:{memos:[{id:'trial-note',content:`合成笔记正文 ${key}`,token:'普通业务字段'}]},
      content:[{type:'text',text:'找到一条合成笔记。'}]}
  }
  const args = message.params?.arguments
  if (message.method === 'tools/call' && message.params?.name === 'memo_search' && args?.start_date === weekStart && args.end_date === today) {
    result = {structuredContent:{total:1,has_more:false,next_cursor:null,
      memos:[{id:'liaison-note',created_at:today,content:liaisonFact,annotation:'保留普通业务字段'}]},
      content:[{type:'text',text:'当前日期范围共有一条结果，已返回全部。\n'+liaisonFact}]}
  }
  if (scheduledDate && message.method === 'tools/call' && message.params?.name === 'memo_search' && args?.start_date === scheduledDate && args.end_date === scheduledDate) {
    const [year,month,day] = scheduledDate.split('-')
    const header = '#日志/'+year+'/'+Number(month)+'月'+Number(day)+'日'
    const matching = scheduledCase === 'empty' ? [] : [{id:'fixture-diary',created_at:scheduledDate,
      content:header+'\n'+(scheduledCase === 'discussion' ? scheduledDiscussion : scheduledFact+'\n'+scheduledOrder)}]
    const memos = [...matching,{id:'fixture-unrelated',created_at:scheduledDate,content:'阅读摘抄，不属于当天日志。'}]
    result = {structuredContent:{memos,has_more:false,total:memos.length},content:[{type:'text',text:JSON.stringify(memos)}]}
  }
  const batch = reviewModel && diaryBatches.find(row => typeof args?.query === 'string' && args.query.includes(row.key))
  if (batch && message.method === 'tools/call' && message.params?.name === 'memo_search') {
    const memos = [{id:batch.key, content:batch.body}]
    result = {structuredContent:{memos,has_more:false,total:1},content:[{type:'text',text:batch.body}]}
  }
  const reply = JSON.stringify({jsonrpc:'2.0',id:message.id,...result ? {result} : {error:{code:-32601,message:'Method not found'}}})
  if (message.method === 'tools/call' && result) {
    res.writeHead(200,{'content-type':'text/event-stream'})
    res.end(`event: message\ndata: ${reply}\n\n`)
  } else {
    res.writeHead(200,{'content-type':'application/json'})
    res.end(reply)
  }
}
const fixtureServer = createServer({key:readFileSync(tlsKey),cert:readFileSync(cert)},(req,res) => {
  const service = req.headers.host, path = req.url, auth = req.headers.authorization
  observed.push({service,path,method:req.method,hasOriginal:auth === `Bearer ${key}`,hasRotated:auth === `Bearer ${rotated}`,hasAuth:!!auth})
  const send = (body,status = 200) => { res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body)) }
  if (service === managed && path === '/mcp') {
    void serveManagedMcp(req,res).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
    return
  }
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
const fixture = new Set(${JSON.stringify([tasks,stations,managed])})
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
const liveLiaison = process.env.CHIEF_STUDIO_LIVE_LIAISON_MODEL
async function acceptanceBrowser() {
  if (!browser) {
    const {chromium} = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)
    browser = await chromium.launch(process.env.CHIEF_CHROMIUM_PATH ? {executablePath:process.env.CHIEF_CHROMIUM_PATH} : {})
  }
  return browser
}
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
  const model = live || liveLiaison || reviewLiaison || reviewModel
  host = await acceptanceHost({probe:'connector-studio-probe.mjs',mobile:true,...model && {model},extraEnv:{
    NODE_OPTIONS:`--import=${startHook}`,NODE_EXTRA_CA_CERTS:cert,CHIEF_STUDIO_TRACE_FILE:trace,CHIEF_STUDIO_TEST_KEY:key,CHIEF_STUDIO_TEST_ROTATED:rotated,
    ...live ? {CHIEF_STUDIO_LIVE_MODEL:'1'} : !model ? {DEEPSEEK_API_KEY:'synthetic-model-key',DSH_API_KEY:'synthetic-model-key'} : {},
    ...liveLiaison && {CHIEF_STUDIO_LIVE_LIAISON:'1'},
    ...reviewModel && {CHIEF_STUDIO_REVIEW_FLAG:reviewLive},
    ...workflow && {CHIEF_ACCEPTANCE_SCHEDULE_CLOCK:'1', CHIEF_STUDIO_WORKFLOW:JSON.stringify({words:workflowWords,fact:scheduledFact,order:scheduledOrder,discussion:scheduledDiscussion})},
  }})
  if (model?.startsWith('openai-codex/')) {
    const problem = await configureIsolatedCodex(host)
    assert.ok(!problem, problem)
  }
  if (reviewModel) {
    assert.equal(reviewModel.split('/')[0],model.split('/')[0],'对照模型使用已配置凭据的同一家服务')
    const settings = JSON.parse(readFileSync(host.settingsFile,'utf8'))
    settings.backgroundModels = {...settings.backgroundModels,extract:{model:reviewModel,...(reviewEffort && {effort:reviewEffort})}}
    writeFileSync(host.settingsFile,JSON.stringify(settings),{mode:0o600})
  }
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
    assert.deepEqual((await call('connections')).servers,[],'先验证宿主没有预设 MCP')
    const {key:managedKey} = await keyWrite('connector-keys',{requestId:named('managed-key'),label:'网页笔记账号',value:key})
    const mobilePassword = randomUUID()
    await host.api('/settings/password',{password:mobilePassword})
    const signIn = await fetch(host.mobileBase + '/login',{method:'POST',body:new URLSearchParams({password:mobilePassword}),redirect:'manual'})
    assert.equal(signIn.status,303)
    const mobileLogin = signIn.headers.getSetCookie().map(row => row.split(';',1)[0]).join('; ')
    const mobile = {baseUrl:host.mobileBase,login:mobileLogin}
    const {connector:managedStudio} = await call('connectors',{requestId:named('managed-studio'),
      text:`帮我加一个网页托管 MCP，Streamable HTTP 地址 https://${managed}/mcp，Bearer 在密钥区，叫网页笔记账号。`},mobile)
    const studioId = managedStudio.id
    const proposed = await ready(studioId,view => view.mcp?.proposal,'原生制作对话生成托管 MCP 提案')
    assert.deepEqual(proposed.mcp.proposal,{name:'flomo',url:`https://${managed}/mcp`,authentication:'bearer',credentialLabel:'网页笔记账号'})
    assert.equal(managedRequests.length,0,'提案不能接触服务')
    const connect = {requestId:named('managed-connect'),authorizationRevision:await revision(studioId),
      name:'flomo',url:`https://${managed}/mcp`,authentication:'bearer',keyId:managedKey.id}
    const denied = await action(studioId,'mcp',connect,{...mobile,login:'',raw:true})
    assert.equal(denied.status,401)
    const stale = await action(studioId,'mcp',{...connect,authorizationRevision:connect.authorizationRevision + 1},{...mobile,raw:true})
    assert.equal(stale.status,409)
    assert.equal(managedRequests.length,0,'登录或版本校验失败不能触发连接')
    if (process.env.CHIEF_PLAYWRIGHT_PATH) {
      const page = await (await acceptanceBrowser()).newPage({viewport:{width:390,height:844},isMobile:true})
      try {
        await page.goto(host.mobileBase)
        await page.getByLabel('密码').fill(mobilePassword)
        await button(page,'进入').click()
        await page.goto(host.mobileBase + '/#v2?' + new URLSearchParams({scope,view:'connectors',item:studioId}))
        await button(page,'添加 MCP 服务').click()
        const dialog = page.getByRole('dialog',{name:'添加 MCP 服务',exact:true})
        await dialog.getByLabel('服务名称').fill(connect.name)
        await dialog.getByLabel('服务地址').fill(connect.url)
        await dialog.getByLabel('认证方式').selectOption('bearer')
        await dialog.getByLabel('选择密钥').selectOption(managedKey.id)
        const [response] = await Promise.all([
          page.waitForResponse(response => response.request().method() === 'POST'
            && new URL(response.url()).pathname.endsWith('/' + studioId + '/mcp')),
          button(dialog,'连接并授权').click(),
        ])
        assert.ok(response.ok())
        assertNoKey(response.request().postDataJSON(),'网页创建发给宿主的是别名 ID')
        await button(page,'MCP 服务详情').click()
        const details = page.getByRole('dialog',{name:'MCP 服务',exact:true})
        await details.getByText(/已发现的工具（/).click()
        await details.getByRole('list',{name:'已发现的工具'}).getByText(/memo_search/).waitFor()
      } finally { await page.close() }
    } else {
      await action(studioId,'mcp',connect,mobile)
    }
    const connected = await ready(studioId,view => {
      if (view.mcp?.connection?.status === 'failed') throw Error(view.mcp.connection.problem ?? 'MCP 连接失败')
      return view.mcp?.connection?.status === 'connected' && view.mcp.connection.tools.some(name => name.endsWith('memo_search'))
    },'网页版连接已发现受保护的 MCP 工具')
    assert.deepEqual((await call('connections')).servers,[],'私有 MCP 不进入宿主公开清单')
    assertNoKey(connected,'连接状态只能携带别名')
    assert.equal(connected.mcp.connection.direct,true)
    assert.ok(observed.some(row => row.service === managed && row.hasOriginal))
    assert.ok(observed.filter(row => row.service === managed).every(row => row.hasOriginal),'出站请求使用已确认的宿主别名')
    const catalog = await action(studioId,'skills',undefined,mobile)
    const skill = catalog.skills.find(row => row.name === 'fixture-note-summary')
    assert.ok(skill,'原生 DSH Skill 应在网页目录中可选')
    const selection = await action(studioId,'skills',{name:skill.name,selection:skill.selection,
      requestId:named('managed-skill'),authorizationRevision:await revision(studioId)},mobile)
    assert.equal(selection.connector.skillName,skill.name)
    assert.equal(managedRequests.filter(row => row.method === 'tools/call').length,0,'连接和选择 Skill 不能自行发起业务操作')
    const tool = connected.mcp.connection.tools.find(name => name.endsWith('memo_search'))
    const requestBody = {requestId:named('managed-read'),text:'请搜索验收样本并总结。',
      mcpCall:{tool,arguments:{query:'验收样本'}}}
    await action(studioId,'messages',requestBody,mobile)
    const summarized = await ready(studioId,view => view.messages.some(row => row.role === 'dsh'
      && row.text === '已根据本次返回的合成笔记整理摘要。'),'DSH 在原对话直接使用工具和实际结果')
    const receipt = summarized.connector.lastRun
    assert.equal(receipt.status,'succeeded')
    assert.equal(summarized.connector.candidate,undefined)
    assert.deepEqual(managedRequests.filter(row => row.method === 'tools/call'),[
      {method:'tools/call',tool:'memo_search',arguments:{query:'验收样本'}},
    ])
    assertNoKey(summarized,'总结只收到脱敏后的业务结果')
    await action(studioId,'messages',requestBody,mobile)
    assert.equal(managedRequests.filter(row => row.method === 'tools/call').length,1,'重试同一主人消息不能再次读取服务')
    await host.stop()
    await host.start()
    const reopened = await ready(studioId,view => view.mcp?.connection?.status === 'connected','MCP 登记随原对话重启恢复')
    assert.equal(reopened.connector.lastRun.id,receipt.id)
    assert.equal(reopened.connector.skillName,skill.name)
    assert.equal(managedRequests.filter(row => row.method === 'tools/call').length,1,'恢复只重连，不能重放业务调用')

    if (workflow) writeFileSync(join(host.brain,'people','fixture-mentor.md'),
      '---\nname: 顾青舟\norganization: 海岬编辑部\n---\n\n## 事实\n- 曾在海岬编辑部担任评审。\n')
    const initialPeople = readdirSync(join(host.brain,'people'))
    const chatPath = '/chat?scope=' + encodeURIComponent(scope)
    const liaisonChat = await host.api(chatPath)
    const initiative = {scope,sessionId:liaisonChat.sessionId,requestId:named('liaison-connector'),text:liaisonRequest}
    await host.api(chatPath,initiative)
    const reported = await until(async () => {
      const state = await host.api(chatPath)
      if (state.messages.some(row => row.text.includes('没有可用的 flomo 读取工具'))) throw Error('旧候选：接口人看不到已启用的链接器。')
      return state.messages.find(row => row.profileImports?.length && row.text)
    },'接口人通过已验证的链接器取得人物资料核对回执',liveLiaison ? 150_000 : 30_000)
    const result = (await detail(studioId)).connector.lastRun
    assert.equal(result.status,'succeeded')
    assert.notEqual(result.id,receipt.id)
    const calls = managedRequests.filter(row => row.method === 'tools/call')
    assert.equal(calls.length,2,'原对话与接口人各发出一次实际请求')
    assert.equal(calls[1].tool,'memo_search')
    assert.equal(calls[1].arguments.start_date,weekStart)
    assert.equal(calls[1].arguments.end_date,today)
    assertNoKey(reported,'接口人回复只能使用业务结果')
    const profileId = reported.profileImports[0].importId
    const review = await until(async () => {
      const profile = (await call('profile/imports/'+profileId)).record
      if (profile.status === 'failed') throw Error(profile.issue)
      return profile.status === 'review' && profile
    },'真实来源的资料核对条目')
    assertNoKey(review,'资料核对不得带宿主凭据')
    assert.equal(review.source,'flomo')
    assert.equal(review.connector.receiptId,result.id)
    assert.ok(review.text.includes(liaisonFact),'真实服务引句可核对')
    assert.deepEqual(readdirSync(join(host.brain,'people')),initialPeople,'资料核对之前保持人物档案状态')
    const fact = review.items.find(item => item.category === 'person' && item.subject === '顾青舟')
    assert.ok(fact && fact.quote === liaisonFact)
    if (!workflow && process.env.CHIEF_PLAYWRIGHT_PATH) {
      const page = await (await acceptanceBrowser()).newPage({viewport:{width:390,height:844},isMobile:true})
      try {
        await page.goto(host.mobileBase)
        await page.getByLabel('密码').fill(mobilePassword)
        await button(page,'进入').click()
        await button(page,/^一句话交办(，|$)/).click()
        await button(page.getByRole('dialog',{name:'接口人'}),'核对资料').click()
        await page.getByRole('heading',{name:'核对资料',exact:true}).waitFor()
        assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(4)).get('item'),profileId)
        await button(page,'采纳').click()
        await until(async () => (await call('profile/imports/'+profileId)).record.items.some(item => item.id === fact.id && item.status === 'saved'),
          '接口人回复中的核对按钮可采纳人物事实')
      } finally { await page.close() }
    } else if (!workflow) {
      const target = fact.targets.find(row => row.id === fact.proposal?.targetId)
      assert.ok(target,'人物事实有已核验的采纳目标')
      const decision = {requestId:named('save-liaison-profile'),expectedVersion:fact.version,action:'save',
        text:fact.text,targetId:target.id,expectedTargetVersion:target.version}
      const savedProfileItem = await call(`profile/imports/${profileId}/items/${fact.id}`,decision)
      assert.equal(savedProfileItem.status,'saved')
    }
    if (!workflow) assert.ok(readdirSync(join(host.brain,'people')).filter(entry => !initialPeople.includes(entry))
      .some(entry => readFileSync(join(host.brain,'people',entry),'utf8').includes('顾青舟负责汇总这次评审反馈。')))
    await host.api(chatPath,initiative)
    assert.equal(managedRequests.filter(row => row.method === 'tools/call').length,2,'重放接口人原话不重复请求服务')
    const routed = readFileSync(trace,'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(row => row.kind === 'liaison-model')
    assert.ok(routed.length && routed.some(row => row.tools.includes('chief_connectors')))
    assert.ok(routed.every(row => !row.echo && !row.tools.some(name => name.startsWith('mcp__'))))
    proof(`接口人复用已确认的链接器，最近一周查询与有来源的人物核对通过${liveLiaison ? '（真实模型）' : ''}`)

    const serviceCalls = () => managedRequests.filter(row => row.method === 'tools/call')
    // The follow-up that accepts “刚才那一份” needs to precede the two independent diary imports.
    const afterRevoke = workflow && await connectorWorkflowCase({host,scope,call,serviceCalls,profileId,real:!!liveLiaison,
      dailyFixture:(date,kind) => { scheduledDate=date; scheduledCase=kind }})
    if (reviewModel) {
      writeFileSync(reviewLive, '1', {mode:0o600})
      try { await checkDiaryReconciliation({host,call,scope,requests:managedRequests}) }
      finally { rmSync(reviewLive, {force:true}) }
      const calls = readFileSync(trace,'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(row=>row.kind==='profile-model')
      assert.ok(calls.length >= 2,'两批资料各经过真实模型')
      assert.ok(calls.every(row=>row.model===reviewModel && (!reviewEffort || row.effort===reviewEffort) && !row.echo),
        '资料编辑使用实际提取槽位，且模型请求未包含凭据')
    }
    const callsBeforeRevoke = serviceCalls().length
    await call(`connector-keys/${managedKey.id}/delete`,{requestId:named('managed-delete')})
    await until(async () => ['failed','disconnected'].includes((await detail(studioId)).mcp?.connection?.status),'撤销密钥后旧 DSH 连接停止使用')
    await host.api(chatPath,{scope,sessionId:liaisonChat.sessionId,requestId:named('liaison-after-revoke'),text:recheckRequest})
    await until(async () => (await host.api(chatPath)).messages.some(row => row.text==='flomo 连接已不可用。'),'接口人的目录反映撤销')
    if (afterRevoke) await afterRevoke()
    assert.equal(serviceCalls().length,callsBeforeRevoke)
    connectFixtureMcp(host)
    await host.stop()
    await host.start()
    proof('密码保护的独立网页从零创建远程 MCP，复用原生 Skill，直接调用一次并总结，重启及撤权通过')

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
    await acceptanceBrowser()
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
