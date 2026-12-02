/** Serve an isolated standalone build and a scoped HTTP fixture. Set CHIEF_LIB_DIR and CHIEF_PLAYWRIGHT_PATH. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chooseSettingsSection } from './workspace-browser-fixture.mjs'

const { chromium } = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)
const scope = 'connector-browser-fixture'
const at = '2026-12-02T08:00:00Z'
const root = '/mounted/chief'
const connectorId = 'fixture-link'
const keyId = 'fixture-key'
const secret = 'fixture-first-' + randomUUID()
const replacement = 'fixture-next-' + randomUUID()
const data = {keys:[],keyCreates:new Map(),writes:[],messages:[],secure:true,revision:0,lostCreate:false,echoReplacement:false,connector:undefined}
const draftVersion = {id:'v1',title:'活动清单',operation:'读取活动名称及日期',service:'测试活动服务',target:'https://fixture.example/records',
  resource:'工作清单',method:'GET',effect:'read',authorized:false,needsKey:true,calendar:false}

function send(res,body,status = 200) {
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'})
  res.end(JSON.stringify({scope,...body}))
}
function changed() {
  data.connector.updatedAt = new Date(Date.parse(at) + ++data.revision * 1000).toISOString()
  data.connector.authorizationRevision = data.revision
}
function receipt(status,fields = {}) {
  data.connector.lastRun = {id:randomUUID(),version:draftVersion.id,operation:draftVersion.operation,status,at:data.connector.updatedAt,...fields}
  return data.connector.lastRun
}
const types = {'index.html':'text/html','app.js':'text/javascript','page.css':'text/css','manifest.webmanifest':'application/manifest+json','icon.svg':'image/svg+xml'}
const server = createServer(async (req,res) => {
  const url = new URL(req.url,'http://localhost')
  const path = url.pathname.slice(root.length)
  if (!path.startsWith('/api/')) {
    const file = path === '/m/' ? 'index.html' : path.split('/').at(-1)
    if (!Object.hasOwn(types,file)) return send(res,{error:'入口不存在'},404)
    res.writeHead(200,{'content-type':types[file]})
    return res.end(readFileSync(join(process.env.CHIEF_LIB_DIR ?? 'lib','mobile',file)))
  }
  const api = path.slice('/api'.length)
  if (api === '/v2/bootstrap') return send(res,{configure:false,build:'dev'})
  if (url.searchParams.get('scope') !== scope) return send(res,{error:'工作区归属已改变'},409)
  if (req.method === 'GET') {
    const fixture = {
      '/v2/settings': {timeZone:'Asia/Shanghai',concurrency:2}, '/v2/workspaces': {workspaces:[]}, '/v2/schedules': {items:[]},
      '/v2/owner-actions': {items:[]}, '/v2/approvals': {approvals:[],acceptances:[]}, '/chat/unread': {unread:0},
      '/v2/notices': {total:0,unread:0,items:[]}, '/v2/connections': {resources:[],servers:[]},
      '/v2/history': {total:0,available:0,items:[],counts:{room:0,person:0,commitment:0,line:0,meeting:0,project:0,goal:0,document:0}},
      '/v2/calendar': {week:url.searchParams.get('week') ?? '2026-11-30',today:'2026-12-02',timeZone:'Asia/Shanghai',entries:[],issues:[],sources:[]},
      '/v2/connectors': {connectors:data.connector ? [data.connector] : [],available:true},
      [`/v2/connectors/${connectorId}`]: {connector:data.connector,messages:data.messages,working:false},
      '/v2/connector-keys': {keys:data.keys,available:true,secure:data.secure},
    }
    return send(res,fixture[api] ?? {})
  }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  assert.equal(req.headers['x-chief-request'],'1')
  assert.match(payload.requestId,/^[0-9a-f-]{36}$/)
  data.writes.push({api,payload})
  if (api === '/v2/connector-keys') {
    assert.ok(payload.value === secret,'the write-only endpoint must receive the original fixture credential')
    const replay = data.keyCreates.get(payload.requestId)
    if (replay) return send(res,{key:replay})
    const key = {id:data.keys.length ? randomUUID() : keyId,label:payload.label,configured:true,bindings:[]}
    data.keys.push(key)
    data.keyCreates.set(payload.requestId,key)
    if (data.keyCreates.size === 1) return send(res,{error:'宿主已保存，回执暂不可用'},503)
    return send(res,{key})
  }
  if (api === `/v2/connector-keys/${keyId}/replace`) {
    assert.ok(payload.value === replacement,'the replacement endpoint must receive the new fixture credential')
    if (data.echoReplacement) {data.echoReplacement = false;return send(res,{error:replacement},400)}
    return send(res,{key:data.keys[0]})
  }
  if (api === `/v2/connector-keys/${keyId}/delete`) {
    data.keys = []
    return send(res,{keys:[]})
  }
  assert.ok(!JSON.stringify(payload).includes(secret) && !JSON.stringify(payload).includes(replacement))
  if (api === '/v2/connectors') {
    if (!data.lostCreate) {data.lostCreate = true;return send(res,{error:'暂时未能确认发言，请重试。'},503)}
    data.connector = {id:connectorId,title:'活动清单',context:payload.context,disabled:false,updatedAt:at,authorizationRevision:0}
    data.messages = [{id:'owner-first',role:'owner',text:payload.text},{id:'native-question',role:'dsh',text:'要使用哪份清单？',options:['工作清单','个人清单']}]
    return send(res,{connector:data.connector})
  }
  const action = api.split('/').at(-1)
  changed()
  if (action === 'messages') {
    delete data.messages.find(message => message.id === 'native-question').options
    data.messages.push({id:'owner-reply',role:'owner',text:payload.text},{id:'native-scope',role:'dsh',text:'我会读取所选清单。'})
    data.connector.candidate = {...draftVersion}
  }
  if (action === 'authorization') {
    assert.equal(payload.keyId,keyId)
    assert.equal(payload.version,draftVersion.id)
    assert.equal(payload.authorizationRevision,data.revision-1)
    data.connector.disabled = false
    const version = data.connector.candidate ?? data.connector.active
    data.connector.candidate = {...version,authorized:true,keyId,credentialLabel:data.keys[0].label}
    data.keys[0].bindings = [{id:connectorId,title:data.connector.title}]
  }
  if (action === 'runs') {
    assert.equal(payload.version,draftVersion.id)
    assert.equal(payload.authorizationRevision,data.revision-1)
    if (payload.trial) {
      assert.ok(data.connector.candidate.authorized)
      data.connector.active = data.connector.candidate
      delete data.connector.candidate
    }
    return send(res,{connector:data.connector,receipt:payload.trial
      ? receipt('succeeded',{count:1,sample:[{名称:'版本评审',日期:'2026-12-03'}]}) : receipt('succeeded',{count:0})})
  }
  if (action === 'reconcile') {
    const recorded = data.connector.pendingWrites.find(row => row.id === payload.runId)
    assert.ok(recorded)
    assert.equal(payload.outcome,'not-applied')
    delete data.connector.pendingWrites
    return send(res,{connector:data.connector,receipt:{...recorded,status:'failed',message:'已在目标服务核对写入未生效。'}})
  }
  if (action === 'unbind' || action === 'disable') {
    data.keys[0].bindings = []
    for (const version of [data.connector.active,data.connector.candidate].filter(Boolean)) {
      version.authorized = false
      delete version.keyId
      delete version.credentialLabel
    }
    data.connector.disabled = action === 'disable'
  }
  return send(res,{connector:data.connector})
})

const button = (page,name) => page.getByRole('button',{name,exact:true})
const heading = (page,name) => page.getByRole('heading',{name,exact:true})
const focusIs = locator => locator.evaluate(element => element === document.activeElement)
async function ensureLayout(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth
    && [...document.querySelectorAll('.connector-top,.connector-stage,dialog[open]')].every(el => el.scrollWidth <= el.clientWidth + 1)))
}
async function privateState(page) {
  assert.equal(await page.evaluate(values => {
    const parts = [window.location.href,JSON.stringify(history.state),JSON.stringify(localStorage),JSON.stringify(sessionStorage),document.body.innerText]
    return parts.some(part => values.some(value => part.includes(value)))
  },[secret,replacement]),false)
}
async function screenshot(page,name) {
  if (!process.env.CHIEF_SCREENSHOT_DIR) return
  mkdirSync(process.env.CHIEF_SCREENSHOT_DIR,{recursive:true})
  await page.screenshot({path:join(process.env.CHIEF_SCREENSHOT_DIR,name + '.png')})
}

await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
let browser
try {
  browser = await chromium.launch({headless:true,...(process.env.CHIEF_CHROMIUM_PATH && {executablePath:process.env.CHIEF_CHROMIUM_PATH})})
  const base = `http://127.0.0.1:${server.address().port}${root}/m/`
  for (const [width,height] of [[1440,900],[850,740],[390,844],[320,568]]) {
    Object.assign(data,{keys:[],keyCreates:new Map(),writes:[],messages:[],secure:true,revision:0,lostCreate:false,echoReplacement:true,connector:undefined})
    const phone = width < 700
    const page = await browser.newPage({viewport:{width,height},isMobile:phone,hasTouch:phone,colorScheme:phone ? 'dark' : 'light',reducedMotion:'reduce'})
    page.setDefaultTimeout(8000)
    const errors = []
    page.on('pageerror',error => errors.push(error.message))
    try {
      await page.goto(base)
      await button(page,'日历').click()
      await page.getByLabel('跳转到日期').fill('2026-12-08')
      await button(page,'管理日历来源').click()
      const calendar = page.getByRole('dialog',{name:'管理日历来源'})
      await button(calendar,'使用链接器').click()
      await heading(page,'链你所需').waitFor()
      await ensureLayout(page)
      assert.match(page.url(),/context=calendar&?/)
      await page.goBack()
      await calendar.waitFor()
      assert.equal(await page.getByLabel('跳转到日期').inputValue(),'2026-12-08')
      assert.ok(await focusIs(button(calendar,'使用链接器')))
      await page.keyboard.press('Escape')
      await calendar.waitFor({state:'hidden'})
      await button(page,'设置').click()
      await chooseSettingsSection(page,'链接器')
      const open = button(page,'打开链接器')
      await open.press('Enter')
      await heading(page,'链你所需').waitFor()
      await ensureLayout(page)
      if (width === 1440) await screenshot(page,'connector-empty-desktop')
      const prompt = page.getByRole('textbox',{name:'你想连接什么？'})
      const vault = page.getByRole('dialog',{name:'密钥区'})
      const value = vault.getByLabel('密钥',{exact:true})
      await page.getByText('我的密钥会发给模型吗？',{exact:true}).click()
      assert.equal(await page.getByRole('link',{name:'查看机制与安全边界'}).getAttribute('href'),'https://github.com/CodePothunter/SuperHub/blob/main/docs/connectors.md')
      await page.getByText('我的密钥会发给模型吗？',{exact:true}).click()
      const bareFixture = 'dp_' + randomUUID().replaceAll('-','')
      await prompt.evaluate((element,text) => {
        element.focus()
        const clipboardData = new DataTransfer()
        clipboardData.setData('text/plain',text)
        element.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}))
      },bareFixture)
      await button(page,'移到密钥区').waitFor()
      assert.ok(!(await prompt.inputValue()).includes(bareFixture),'a bare provider credential must be removed from the chat input')
      assert.equal(await button(page,'开始创建').isDisabled(),true)
      await button(page,'丢弃密钥').press('Enter')
      await prompt.fill('准备读取活动清单。\nToken: ')
      await prompt.pressSequentially(secret)
      await prompt.press('Enter')
      await button(page,'移到密钥区').press('Enter')
      await value.waitFor()
      assert.ok((await value.inputValue()) === secret,'manual typing must move the complete value')
      await privateState(page)
      await page.keyboard.press('Escape')
      await vault.waitFor({state:'hidden'})
      await prompt.fill('')
      const composed = '请接入测试服务，读取活动清单。\nAuthorization: Bearer ' + secret + '\n值重复了一次 ' + secret
      await prompt.evaluate((element,text) => {
        element.focus()
        const clipboardData = new DataTransfer()
        clipboardData.setData('text/plain',text)
        element.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}))
      },composed)
      assert.ok(!(await prompt.inputValue()).includes(secret))
      await privateState(page)
      assert.equal(await button(page,'开始创建').isDisabled(),true)
      await button(page,'移到密钥区').press('Enter')
      await vault.waitFor()
      await ensureLayout(page)
      const bounds = await vault.boundingBox()
      assert.ok(bounds && bounds.width === (phone ? width : 440) && bounds.x === (phone ? 0 : width - 440))
      const label = vault.getByLabel('密钥名称')
      await label.waitFor()
      assert.ok(await focusIs(label))
      assert.ok((await value.inputValue()) === secret,'move must preserve the credential for the password control')
      await label.fill('测试工作账号')
      await button(vault,'保存密钥').press('Enter')
      await vault.getByText('DSH 凭据服务暂时不可用。',{exact:true}).waitFor()
      assert.equal(await value.inputValue(),'')
      assert.equal(data.keys.length,1)
      await value.fill(secret)
      await button(vault,'保存密钥').press('Enter')
      await vault.getByText('测试工作账号',{exact:true}).waitFor()
      const keyCreation = data.writes.filter(row => row.api === '/v2/connector-keys')
      assert.equal(keyCreation.length,2)
      assert.equal(keyCreation[0].payload.requestId,keyCreation[1].payload.requestId)
      assert.equal(data.keys.length,1)
      assert.equal(await value.count(),0)
      await privateState(page)
      await page.keyboard.press('Escape')
      await vault.waitFor({state:'hidden'})
      await page.waitForFunction(() => document.activeElement?.id === 'connector-request')
      assert.ok((await prompt.inputValue()).includes('读取活动清单'))
      await prompt.evaluate(element => element.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true})))
      assert.equal(data.writes.filter(row => row.api === '/v2/connectors').length,0)
      await prompt.press('Enter')
      await page.getByRole('alert').getByText('暂时未能确认发言，请重试。').waitFor()
      await privateState(page)
      await prompt.press('Enter')
      await heading(page,'活动清单').waitFor()
      const create = data.writes.filter(row => row.api === '/v2/connectors')
      assert.equal(create.length,2)
      assert.equal(create[0].payload.requestId,create[1].payload.requestId)
      await button(page,'工作清单').press('Enter')
      await heading(page,'候选版本').waitFor()
      const reply = page.getByRole('textbox',{name:'回复 DSH'})
      await reply.fill('未发送的补充说明。')
      const select = button(page,'选择密钥')
      await select.press('Enter')
      await heading(vault,'本次授权范围').waitFor()
      await ensureLayout(page)
      if (width === 390) await screenshot(page,'connector-authorization-mobile')
      await page.goBack()
      await vault.waitFor({state:'hidden'})
      assert.equal(await reply.inputValue(),'未发送的补充说明。')
      await page.waitForFunction(() => document.activeElement?.textContent === '选择密钥')
      await select.press('Enter')
      await button(vault,'绑定到此链接器').press('Enter')
      await vault.waitFor({state:'hidden'})
      await page.waitForFunction(() => document.activeElement?.textContent === '开始试运行')
      await page.keyboard.press('Enter')
      await heading(page,'运行成功').waitFor()
      assert.ok(await focusIs(heading(page,'运行成功')))
      await page.getByText('版本评审',{exact:true}).waitFor()
      await page.reload()
      await heading(page,'运行成功').waitFor()
      await button(page,'再次运行').press('Enter')
      await page.getByText('0 项（没有符合条件的数据）',{exact:true}).waitFor()
      await button(page,'解除绑定').press('Enter')
      await select.waitFor()
      assert.equal(await button(page,'再次运行').count(),0)
      await select.press('Enter')
      await button(vault,'绑定到此链接器').press('Enter')
      await vault.waitFor({state:'hidden'})
      await button(page,'开始试运行').press('Enter')
      await button(page,'再次运行').waitFor()
      await button(page,'停用链接器').press('Enter')
      await button(page,'重新授权').waitFor()
      await button(page,'密钥区').press('Enter')
      await vault.getByText('管理密钥',{exact:true}).click()
      await button(vault,'替换密钥').click()
      const newValue = vault.getByLabel('新密钥',{exact:true})
      await newValue.fill(replacement)
      await button(vault,'保存密钥').press('Enter')
      await vault.getByText('无法保存密钥，请检查名称和密钥内容。',{exact:true}).waitFor()
      assert.equal(await newValue.inputValue(),'')
      await privateState(page)
      await newValue.fill(replacement)
      await button(vault,'保存密钥').press('Enter')
      await vault.getByText('密钥已替换。',{exact:true}).waitFor()
      const rotation = data.writes.filter(row => row.api.endsWith('/replace'))
      assert.equal(rotation.length,2)
      assert.equal(rotation[0].payload.requestId,rotation[1].payload.requestId)
      await page.keyboard.press('Escape')
      await vault.waitFor({state:'hidden'})
      if (phone) {
        await button(page,'我的链接器').press('Enter')
        const records = page.getByRole('dialog',{name:'我的链接器'})
        await button(records,'新建链接器').press('Enter')
        await heading(page,'链你所需').waitFor()
        await button(page,'我的链接器').press('Enter')
        await records.getByRole('button',{name:/活动清单/}).press('Enter')
        await heading(page,'活动清单').waitFor()
      }
      const mcpVersion = {...draftVersion,id:'mcp-v1',method:'MCP',target:'fixture/mcp__fixture__read',needsKey:false}
      data.connector.disabled = false
      data.connector.candidate = mcpVersion
      await page.reload()
      const candidate = page.getByRole('region',{name:'候选版本'})
      await candidate.getByText('读取活动名称及日期 · 可能写入',{exact:true}).waitFor()
      await candidate.getByText('试运行可能修改服务端的数据。DSH 无法确认该工具为只读。',{exact:true}).waitFor()
      assert.equal(await button(candidate,'确认授权').isEnabled(),true)
      data.connector.candidate = {...mcpVersion,authorized:true}
      data.connector.pendingWrites = [{id:'prior-write',version:'a-prior-version',operation:'登记交付',status:'uncertain',at,
        service:'独立写入服务',resource:'交付记录',credentialLabel:'历史账号'}]
      await page.reload()
      await heading(page,'运行成功').waitFor()
      assert.equal(await button(candidate,'开始试运行').isDisabled(),true)
      const pending = page.getByRole('region',{name:'运行回执'}).filter({hasText:'结果待核对'})
      await pending.getByText('历史账号').waitFor()
      await pending.getByText('核对写入结果').click()
      await button(pending,'确认未写入').press('Enter')
      await page.getByText('已在目标服务核对写入未生效。').waitFor()
      assert.ok(await focusIs(heading(page,'运行失败')))
      assert.equal(await button(candidate,'开始试运行').isEnabled(),true)
      data.secure = false
      await button(page,'密钥区').press('Enter')
      await vault.getByText(/请在电脑上的 DSH 或通过 HTTPS/).waitFor()
      assert.equal(await button(vault,'新增密钥').isDisabled(),true)
      await page.goBack()
      await vault.waitFor({state:'hidden'})
      await page.goBack()
      await heading(page,'链接器').waitFor()
      await open.waitFor()
      assert.ok(await focusIs(open))
      await privateState(page)
      assert.deepEqual(errors,[])
      console.log(`PASS ${width} px · scoped routes, input and focus, credential isolation, receipt, rotation and unbind`)
    } finally { await page.close() }
  }
} finally {
  await browser?.close()
  await new Promise(resolve => server.close(resolve))
}
