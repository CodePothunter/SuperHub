/**
 * 记忆页与聊天整理记忆的浏览器验收（子任务 ③）。一次性宿主、全新合成脑、探针按脚本作答（不调模型），只走正常入口：
 * 私聊 `/chief/api/chat`、群聊发言、设置 → 记忆（桌面 `/`，手机密码入口）。测试标记 `MEMTEST-青岚谱-<随机号>`。
 *
 *   CHIEF_ACCEPTANCE_PACKAGE=<候选包.tgz> CHIEF_PLAYWRIGHT_PATH=<playwright/index.mjs> [CHIEF_CHROMIUM_PATH=<chrome>] \
 *     node scripts/workspace-memory-ui.mjs [--model provider/model] [--screens <目录>]
 *
 * 核对的是：页面操作真的发出 `POST /chief/api/v2/memory` 并拿到回执；下一轮成员实际收到的模型请求里（探针记录的记忆块）
 * 立即用上了改动；409 时表单留着草稿、读回新版本。缺候选包、浏览器或宿主起不来时整体标为“未完成”（退出码 2）。
 * 结束时宿主、临时脑和替身目录全部删除（CHIEF_KEEP_ACCEPTANCE=1 时保留现场）。
 */
import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { acceptanceHost, until } from './acceptance-host.mjs'
import { button, chooseSettingsSection, providerBinaries, removeProviderBinaries, signIn } from './workspace-browser-fixture.mjs'

const {values: args} = parseArgs({options: {model: {type: 'string', default: 'deepseek-official/deepseek-flash'}, screens: {type: 'string'}}})
const TURN_TIMEOUT = 60_000
const results = []
const incomplete = reason => { console.log('未完成：' + reason); process.exitCode = 2 }
if (!process.env.CHIEF_ACCEPTANCE_PACKAGE) { incomplete('没有指定候选包 CHIEF_ACCEPTANCE_PACKAGE'); process.exit(2) }
if (!process.env.CHIEF_PLAYWRIGHT_PATH) { incomplete('没有指定 Playwright（CHIEF_PLAYWRIGHT_PATH）'); process.exit(2) }
let chromium
try { ({chromium} = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)) }
catch (error) { incomplete('Playwright 无法加载：' + String(error?.message ?? error)); process.exit(2) }

/** 一项检查；失败时关掉页面上还开着的抽屉，免得挡住下一项。 */
async function check(name, run, page) {
  try { await run(); results.push({name, ok: true}); console.log('  通过：' + name) }
  catch (error) {
    results.push({name, ok: false}); console.log('  失败：' + name + '\n    ' + String(error?.stack ?? error).split('\n').slice(0, 4).join('\n    '))
    for (let i = 0; page && i < 3 && await page.getByRole('dialog').count(); i++) await page.keyboard.press('Escape').catch(() => {})
  }
}

// ---------- 宿主 ----------
const providers = providerBinaries()
let host
try {
  host = await acceptanceHost({probe: 'workspace-memory-probe.mjs', model: args.model, mobile: true,
    extraEnv: {PATH: providers + delimiter + process.env.PATH, CHIEF_MEMORY_PROBE_FAKE: '1'}})
  await host.start()
  await host.api('/pause', {paused: true})
} catch (error) {
  await host?.dispose().catch(() => {})
  removeProviderBinaries(providers)
  incomplete('隔离宿主没有起来：' + String(error?.message ?? error))
  process.exit(2)
}
const {scope} = await host.api('/v2/bootstrap')
const q = '?scope=' + encodeURIComponent(scope)
const get = path => host.api(path + (path.includes('?') ? '&' : '?') + 'scope=' + encodeURIComponent(scope))
const post = (path, body = {}) => host.api(path + q, {scope, requestId: randomUUID(), ...body})
const probe = body => host.request('/chief-memory-probe', body)
const dbPath = join(host.brain, 'ops', 'superhub-memory', 'memory.db')
function count(sql, ...params) {
  if (!existsSync(dbPath)) return 0
  const db = new DatabaseSync(dbPath, {readOnly: true})
  try { return Number(Object.values(db.prepare(sql).get(...params) ?? {0: 0})[0] ?? 0) } finally { db.close() }
}
const settled = () => until(() => count("SELECT COUNT(*) FROM sources WHERE state = 'pending'") === 0, '后台抽取完成', TURN_TIMEOUT)
const memoryList = async (workspace = 'all') => get('/v2/memory?workspace=' + encodeURIComponent(workspace))
const findItem = async (pattern) => (await memoryList()).items.find(item => pattern.test(item.text))

async function privateTurn(words, ws) {
  const view = await get('/chat')
  const requestId = randomUUID()
  await post('/chat', {text: words, requestId, sessionId: view.sessionId, ...ws && {context: {surface: 'workspace', selectedId: ws.id}}})
  const answer = await until(async () => {
    const chat = await get('/chat')
    const owner = chat.messages.find(row => row.requestId === requestId)
    return owner && !chat.busy && chat.messages.find(row => row.role === 'liaison' && row.seq > owner.seq && row.text.trim())
  }, `接口人回答「${words}」`, TURN_TIMEOUT)
  return answer.text
}
const sessionPath = session => '/v2/workspaces/' + session.workspaceId + '/sessions/' + session.id
/** 新开一个群会话问成员一句，返回该成员这一回合实际收到的记忆事实行。 */
async function memberFacts(ws, name, words = '我上次说的那本叫什么？') {
  const {session} = await post('/v2/workspaces/' + ws.id + '/sessions', {title: '核对 ' + randomInt(1000, 9999)})
  const since = (await probe({action: 'requests', since: Number.MAX_SAFE_INTEGER})).last
  const {messageId} = await post(sessionPath(session) + '/messages', {text: `@${name} ${words}`})
  const seq = Number(messageId.slice(2))
  await until(async () => {
    const view = await get(sessionPath(session))
    return !view.working && view.messages.some(row => row.author === name && Number(String(row.id).slice(2)) > seq && row.text?.trim())
  }, `${name} 回答`, TURN_TIMEOUT)
  const rows = (await probe({action: 'requests', since})).requests.filter(row => row.kind === 'turn' && row.identity === name)
  assert.ok(rows.length, `没有记录到${name}的请求`)
  return rows.flatMap(row => row.facts).join('\n')
}

// ---------- 页面 ----------
const errors = []
/** 页面最近一次读到的记忆列表代次（409 时一并报出，便于判断是谁改了代次）。 */
const pageEpoch = new Map()
function inspect(page) {
  page.setDefaultTimeout(20_000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', async res => {
    if (res.request().method() !== 'GET' || new URL(res.url()).pathname !== '/chief/api/v2/memory') return
    const body = await res.json().catch(() => undefined)
    if (Number.isInteger(body?.epoch)) pageEpoch.set(page, body.epoch)
  })
}
const memoryWrite = page => page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname === '/chief/api/v2/memory')
/** 点下触发写操作的按钮，返回回执（状态码与正文）。 */
async function submitted(page, trigger) {
  const [response] = await Promise.all([memoryWrite(page), trigger.click()])
  return {status: response.status(), body: await response.json().catch(() => ({}))}
}
const rows = page => page.getByRole('list', {name: '记忆', exact: true}).getByRole('listitem')
const row = (page, text) => rows(page).filter({hasText: text}).first()
const drawer = (page, title) => page.getByRole('dialog', {name: title, exact: true})
async function openDetail(page, text) {
  await button(row(page, text), '更多').click()
  const detail = drawer(page, '记忆详情')
  await detail.waitFor()
  return detail
}
async function fits(page, name) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), name + ' 出现横向滚动')
  if (args.screens) { mkdirSync(args.screens, {recursive: true}); await page.screenshot({path: join(args.screens, name + '.png')}) }
}

let browser
const mark = `MEMTEST-青岚谱-${randomInt(100000, 999999)}`
const habit = `我每天六点起床先临一页${mark}字帖`
try {
  // 合成脑：健康区（道医、检索官）、研发区。
  const space = async (name, goal) => (await post('/v2/workspaces', {name, goal})).workspace
  const health = await space('健康区', '照顾作息与练字'), dev = await space('研发区', '推进研发排期')
  for (const [name, brief, ws] of [['道医', '照看主人的作息和练习安排', health], ['检索官', '帮主人找以前说过的事', health], ['规划师', '排研发计划', dev]]) {
    await post('/v2/staff', {action: 'create', name, brief})
    const id = (await get('/v2/staff')).members.find(member => member.name === name).id
    await post('/v2/workspaces/' + ws.id + '/staff', {action: 'join', staffId: id, duty: brief})
  }
  await privateTurn(`我有一本${mark}字帖，最近搁置了。`, health)
  await settled()

  await check('聊天：“记住：……”逐字记下，默认只有接口人能用；“你记得我什么”列出记得的事', async () => {
    const answer = await privateTurn('记住：' + habit)
    assert.match(answer, /已记住/)
    const item = await findItem(/六点起床/)
    assert.ok(item && !item.workspaceId && /接口人能用/.test(item.readersLabel), JSON.stringify(item))
    assert.ok((await privateTurn('你记得我什么')).includes(mark.split('-').at(-1)), '接口人没有列出记得的事')
  })

  browser = await chromium.launch({headless: true, ...process.env.CHIEF_CHROMIUM_PATH && {executablePath: process.env.CHIEF_CHROMIUM_PATH}})
  const desktop = await browser.newPage({viewport: {width: 1440, height: 900}, locale: 'zh-CN', reducedMotion: 'reduce'})
  inspect(desktop)
  await signIn(desktop, host)
  await desktop.goto(host.base)
  await desktop.getByRole('heading', {name: '今天', exact: true}).waitFor()
  await button(desktop, '设置').click()
  await chooseSettingsSection(desktop, '记忆')

  await check('桌面：列表带“谁能用”，按区筛选，研发区为空时一行说明；原话高亮引文', async () => {
    await row(desktop, '搁置').waitFor()
    assert.match(await row(desktop, '搁置').innerText(), /健康区/)
    const filter = desktop.getByLabel('按工作区筛选', {exact: true})
    await filter.selectOption({label: '研发区'})
    await desktop.getByText('这里还没有记忆。', {exact: true}).waitFor()
    await filter.selectOption({label: '私聊（未归区）'})
    await row(desktop, '六点起床').waitFor()
    assert.equal(await rows(desktop).count(), 1)
    await filter.selectOption({label: '全部'})
    await button(row(desktop, '搁置'), '原话').click()
    const source = drawer(desktop, '原话')
    assert.equal(await source.locator('mark').innerText(), '最近搁置了')
    await desktop.keyboard.press('Escape')
    await source.waitFor({state: 'hidden'})
    await fits(desktop, 'memory-desktop')
  }, desktop)

  await check('桌面：排除检索官后它下一轮就拿不到，撤销后又能用；道医不受影响', async () => {
    const detail = await openDetail(desktop, '主人有一本')
    await button(detail, '排除某位成员').click()
    const restrict = drawer(desktop, '收窄范围')
    await restrict.getByLabel('不让谁知道').selectOption({label: '检索官'})
    const saved = await submitted(desktop, button(restrict, '排除这位成员'))
    assert.equal(saved.status, 200, JSON.stringify(saved.body) + ` 页面代次 ${pageEpoch.get(desktop)}，当前代次 ${(await memoryList()).epoch}`)
    assert.equal(saved.body.receipt.action, 'restrict')
    assert.ok(!('refs' in saved.body.receipt), '回执里不应带引用')
    await desktop.getByText('不给：检索官').waitFor()
    assert.ok(!(await memberFacts(health, '检索官')).includes('主人有一本'), '排除后检索官仍拿到了')
    assert.ok((await memberFacts(health, '道医')).includes('主人有一本'), '道医不应受影响')
    const detailAgain = drawer(desktop, '记忆详情')
    const undo = await submitted(desktop, button(detailAgain, '撤销对检索官的排除'))
    assert.equal(undo.status, 200, JSON.stringify(undo.body))
    assert.ok((await memberFacts(health, '检索官')).includes('主人有一本'), '撤销排除后检索官仍拿不到')
    await desktop.keyboard.press('Escape')
  }, desktop)

  await check('桌面：更正时别处先改了，409 留着草稿并读回新版本，再提交成功；下一轮道医用新说法', async () => {
    const before = await findItem(/搁置/)
    const detail = await openDetail(desktop, '搁置')
    await button(detail, '更正').click()
    const form = drawer(desktop, '更正记忆')
    const draft = `主人上周恢复了${mark}字帖的练习`
    await form.getByLabel('更正为').fill(draft)
    await post('/v2/memory', {action: 'correct', factId: before.factId, expectedRevision: before.revision, text: `主人偶尔还练${mark}字帖`})
    const stale = await submitted(desktop, button(form, '保存更正'))
    assert.equal(stale.status, 409)
    await form.getByText('这条记忆已被别处更新，请核对后再提交。').waitFor()
    await form.getByText(/现在的内容：主人偶尔还练/).waitFor()
    assert.equal(await form.getByLabel('更正为').inputValue(), draft, '409 后草稿丢了')
    const saved = await submitted(desktop, button(form, '保存更正'))
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    assert.equal(saved.body.item?.text, draft)
    await row(desktop, '上周恢复').waitFor()
    const facts = await memberFacts(health, '道医')
    assert.ok(facts.includes('上周恢复') && !facts.includes('搁置') && !facts.includes('偶尔还练'), '道医没有用上新说法：' + facts)
  }, desktop)

  await check('桌面：忘记后下一轮谁都拿不到，已忘记里能重新记住', async () => {
    const detail = await openDetail(desktop, '上周恢复')
    await button(detail, '忘记').click()
    const confirm = drawer(desktop, '忘记这件事')
    const forgot = await submitted(desktop, button(confirm, '忘记，以后不再使用'))
    assert.equal(forgot.status, 200, JSON.stringify(forgot.body))
    assert.ok(forgot.body.receipt.fingerprintId && !forgot.body.item, '忘记的回执不应带正文')
    assert.ok(!JSON.stringify(forgot.body).includes('上周恢复'))
    await desktop.getByRole('heading', {name: '已忘记 1 件'}).waitFor()
    assert.equal(await row(desktop, '上周恢复').count(), 0)
    assert.ok(!(await memberFacts(health, '道医')).includes('上周恢复'), '忘记后道医仍拿到了')
    const again = await submitted(desktop, button(desktop.getByRole('list', {name: '已忘记'}), '重新记住'))
    assert.equal(again.status, 200, JSON.stringify(again.body))
    await desktop.getByText(/已解除忘记标记/).waitFor()
  }, desktop)

  await check('桌面：在页面上记住一件事并归到健康区，道医下一轮能用', async () => {
    await button(desktop, '记住一件事').click()
    const form = drawer(desktop, '记住一件事')
    await form.getByLabel('要记住的事').fill(`主人练${mark}字帖时喜欢用羊毫`)
    await form.getByLabel('属于').selectOption({label: '健康区（接口人和该区 DSH 成员能用）'})
    const saved = await submitted(desktop, button(form, '记住'))
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    await row(desktop, '羊毫').waitFor()
    assert.ok((await memberFacts(health, '道医', '关于羊毫你记得什么？')).includes('羊毫'), '道医没有拿到页面上记下的事')
    assert.deepEqual(errors, [])
  }, desktop)

  await check('手机：同一个记忆页；把私聊里记下的事归到健康区，道医下一轮能用，别区规划师拿不到', async () => {
    const password = randomUUID()
    await host.api('/settings/password', {password})
    const mobile = await browser.newPage({viewport: {width: 390, height: 800}, isMobile: true, hasTouch: true, locale: 'zh-CN', reducedMotion: 'reduce'})
    inspect(mobile)
    await mobile.goto(host.mobileBase)
    await mobile.getByLabel('密码').fill(password)
    await button(mobile, '进入').click()
    await mobile.getByRole('heading', {name: '今天', exact: true}).waitFor()
    await button(mobile, '设置').click()
    await chooseSettingsSection(mobile, '记忆')
    await row(mobile, '六点起床').waitFor()
    await fits(mobile, 'memory-mobile')
    await button(row(mobile, '六点起床'), '归到某区').click()
    const assign = drawer(mobile, '归到某区')
    await assign.getByLabel('归到哪个区').selectOption({label: '健康区'})
    const saved = await submitted(mobile, button(assign, '归到这个区'))
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    assert.equal(saved.body.item?.workspaceId, health.id)
    await until(async () => /健康区/.test(await row(mobile, '六点起床').innerText()), '列表显示已归区')
    assert.ok((await memberFacts(health, '道医', '关于起床你记得什么？')).includes('六点起床'), '归区后道医拿不到')
    assert.ok(!(await memberFacts(dev, '规划师', '关于起床你记得什么？')).includes('六点起床'), '别区规划师拿到了')
    await fits(mobile, 'memory-mobile-assigned')
    await mobile.close()
  })

  await check('聊天：“忘掉……那件事”只忘这一条，下一轮道医拿不到', async () => {
    const answer = await privateTurn('忘掉六点起床那件事')
    assert.match(answer, /已忘记/)
    assert.ok(!answer.includes('六点起床先临'), '确认里复述了忘掉的内容')
    assert.equal(await findItem(/六点起床/), undefined)
    assert.ok(await findItem(/羊毫/), '不该忘掉别的事')
    assert.ok(!(await memberFacts(health, '道医', '关于起床你记得什么？')).includes('六点起床'), '忘记后道医仍拿到了')
    assert.deepEqual(errors, [])
  })
} catch (error) {
  if (/Executable doesn't exist|browserType\.launch/.test(String(error?.message))) incomplete('浏览器无法启动：' + error.message.split('\n')[0])
  else { console.log('中断：' + String(error?.stack ?? error)); process.exitCode = 1 }
} finally {
  await browser?.close().catch(() => {})
  await host.dispose().catch(() => {})
  removeProviderBinaries(providers)
}
const failed = results.filter(row => !row.ok)
console.log(`\n记忆页验收：${results.length - failed.length}/${results.length} 项通过` + (process.exitCode === 2 ? '（未完成）' : ''))
if (failed.length && process.exitCode !== 2) process.exitCode = 1
