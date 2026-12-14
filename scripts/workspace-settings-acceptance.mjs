/** The two real authenticated transports render the same settings page with different capabilities. */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { acceptanceHost, until } from './acceptance-host.mjs'
import { button, chooseSettingsSection, createOrder, newSpace, signIn } from './workspace-browser-fixture.mjs'

const { chromium } = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)
const host = await acceptanceHost({ mobile:true, probe:'workspace-v2-probe.mjs' })
const checks = []
const errors = []
const sections = [['team','接口人与团队'], ['memory','记忆'], ['time','时间与提醒'], ['schedules','定时安排'],
  ['mobile','手机访问'], ['connectors','链接器'], ['data','资料与诊断']]
const heading = (page,name) => page.getByRole('heading',{name,exact:true})
const settingsNav = page => page.getByRole('navigation',{name:'设置分区',exact:true})
const settingsMenu = page => button(page,'设置分区')
const settingsDrawer = page => page.getByRole('dialog',{name:'设置分区',exact:true})
const locationParams = page => new URLSearchParams(new URL(page.url()).hash.slice(4))
let browser, activePage
function inspect(page) {
  activePage = page
  page.setDefaultTimeout(20_000)
  page.on('pageerror', error => errors.push(error.message))
}
async function shot(page,name) {
  assert.ok(await page.locator('.v2-page').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  if (process.env.CHIEF_SCREENSHOT_DIR) {
    mkdirSync(process.env.CHIEF_SCREENSHOT_DIR,{recursive:true})
    await page.screenshot({path:join(process.env.CHIEF_SCREENSHOT_DIR, name + '.png')})
  }
}
function passed(label) { checks.push(label); console.log('PASS ' + label) }
const focused = target => target.evaluate(el => document.activeElement === el)
async function closeWithEscape(page, drawer, trigger) {
  assert.ok(await drawer.evaluate(el => el.contains(document.activeElement)))
  await page.keyboard.press('Escape')
  await drawer.waitFor({state:'hidden'})
  await until(() => focused(trigger),'Escape 回到抽屉触发点')
}
async function checkSections(page, scope, compact) {
  const historyLength = await page.evaluate(() => history.length)
  const menu = settingsMenu(page), drawer = settingsDrawer(page)
  const nav = compact ? drawer : settingsNav(page)
  assert.equal(await menu.isVisible(),compact)
  assert.equal(await settingsNav(page).isVisible(),!compact)
  let previous = sections[0][1]
  for (const [id,name] of sections) {
    if (compact) await menu.press('Enter')
    const current = button(nav,previous)
    await current.waitFor()
    assert.equal(await current.getAttribute('aria-current'),'page')
    await button(nav,name).click()
    if (compact) await drawer.waitFor({state:'hidden'})
    const title = heading(page,name)
    await title.waitFor()
    if (compact && name !== previous) await until(() => focused(title),'目录选中后焦点移到 ' + name)
    const place = locationParams(page)
    assert.deepEqual([place.get('scope'),place.get('view'),place.get('item') ?? 'team'],[scope,'settings',id])
    previous = name
  }
  if (compact) await menu.press('Enter')
  assert.equal(await button(nav,previous).getAttribute('aria-current'),'page')
  if (compact) await closeWithEscape(page,drawer,menu)
  assert.equal(await page.evaluate(() => history.length),historyLength)
}
const shell = page => page.locator('.wv2').evaluate(root => ({
  width:root.querySelector('.v2-page > .v2-bound').clientWidth,
  background:getComputedStyle(root).backgroundColor,
  theme:getComputedStyle(root).colorScheme,
}))
async function saveSettings(page, trigger, scope, path = '/settings') {
  const [response] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname === '/chief/api' + path),
    trigger.click(),
  ])
  assert.equal(response.status(),200)
  assert.equal(new URL(response.url()).searchParams.get('scope'),scope)
  return response.request().postDataJSON()
}
try {
  await host.start()
  const password = randomUUID()
  const {scope} = await host.api('/v2/bootstrap')
  const resource = '/v2/settings?scope=' + encodeURIComponent(scope)
  const deskView = await host.api(resource)
  assert.ok(deskView.admin.settings.brain && deskView.admin.staff.length)
  await assert.rejects(host.api('/settings?scope=stale-settings',{concurrency:6}),{status:409})
  await assert.rejects(host.api('/settings?scope='+encodeURIComponent(scope),{reminders:{quietFrom:'25:00'},concurrency:6}),{status:400})
  assert.equal((await host.api(resource)).concurrency,deskView.concurrency)
  browser = await chromium.launch({headless:true,...process.env.CHIEF_CHROMIUM_PATH && {executablePath:process.env.CHIEF_CHROMIUM_PATH}})
  const desktop = await browser.newPage({viewport:{width:1440,height:900}, locale:'zh-CN', colorScheme:'light', reducedMotion:'reduce'})
  inspect(desktop)
  await signIn(desktop,host)
  await desktop.goto(host.base)
  await heading(desktop,'今天').waitFor()
  const homeShell = await shell(desktop)
  const mast = await desktop.locator('.v2-mast').elementHandle()
  await newSpace(desktop,'设置验收','从打开的真实工单进出设置')
  await createOrder(desktop,'准备本周资料','一份资料','接口人')
  const orderHash = new URL(desktop.url()).hash
  await button(desktop,'设置').focus()
  await desktop.keyboard.press('Enter')
  await desktop.getByRole('heading',{name:'设置',level:1}).waitFor()
  await heading(desktop,'接口人与团队').waitFor()
  assert.ok(await mast.evaluate(el => el.isConnected && el === document.querySelector('.v2-mast')))
  await mast.dispose()
  assert.deepEqual(await shell(desktop),homeShell)
  assert.equal(await button(desktop,'设置').getAttribute('aria-current'),'page')
  await desktop.getByLabel('接口人模型',{exact:true}).waitFor()
  await desktop.getByText('管理工作节点',{exact:true}).click()
  await desktop.getByLabel('节点可访问的中心 HTTPS 地址').fill('https://hub.example.test')
  await button(desktop,'生成一次性邀请码').click()
  const inviteField = desktop.getByLabel('一次性邀请码',{exact:true})
  const discarded = await inviteField.inputValue()
  await button(desktop,'取消邀请').click()
  await button(desktop,'生成一次性邀请码').click()
  const invitation = await inviteField.inputValue()
  assert.notEqual(discarded,invitation)
  await assert.rejects(host.api('/workforce/join',{code:JSON.parse(Buffer.from(discarded,'base64url').toString()).code,
    key:randomBytes(32).toString('base64url'),name:'过期节点'},{login:''}),{status:403})
  const {code} = JSON.parse(Buffer.from(invitation,'base64url').toString())
  const key = randomBytes(32).toString('base64url')
  const {deviceId} = await host.api('/workforce/join',{code,key,name:'测试工作节点'},{login:'',headers:{authorization:'Bearer '+key}})
  await button(desktop,'确认接入').click()
  await button(desktop,'移除设备并撤销凭据').waitFor()
  assert.equal((await host.api('/settings/workforce')).device.deviceId,deviceId)
  await desktop.getByLabel('中心显示名称',{exact:true}).fill('工作室电脑')
  await button(desktop,'保存名称').click()
  await until(async () => (await host.api('/settings/workforce')).device.name === '工作室电脑','中心改名生效')
  await shot(desktop,'workforce-device')
  const narrowDevice = await desktop.addStyleTag({content:'.wv2 { max-width:620px !important }'})
  await button(desktop,'移除设备并撤销凭据').scrollIntoViewIfNeeded()
  assert.ok(await desktop.locator('.v2-device').evaluateAll(rows => rows.length > 0 && rows.every(el => el.scrollWidth <= el.clientWidth + 1)))
  await shot(desktop,'workforce-device-narrow')
  await narrowDevice.evaluate(el => el.remove())
  await desktop.getByLabel('节点可访问的中心 HTTPS 地址').fill('https://hub.example.test')
  await button(desktop,'生成一次性邀请码').click()
  const second = JSON.parse(Buffer.from(await inviteField.inputValue(),'base64url').toString())
  const other = await host.api('/workforce/join',{code:second.code,key:randomBytes(32).toString('base64url'),name:'外出电脑'},{login:''})
  await button(desktop,'确认接入').click()
  const firstCard = desktop.getByRole('region',{name:'工作室电脑',exact:true})
  const otherCard = desktop.getByRole('region',{name:'外出电脑',exact:true})
  await otherCard.waitFor()
  await button(firstCard,'移除设备并撤销凭据').click()
  assert.equal((await host.api('/settings/workforce')).managed.length,2)
  await button(firstCard,'确认移除').click()
  await firstCard.waitFor({state:'detached'})
  assert.equal((await host.api('/settings/workforce')).device.deviceId,other.deviceId)
  // A removed device is refused from its header credential, before the center reads the body.
  const removed = await host.api('/workforce/poll',{deviceId,key},{login:'',raw:true,headers:{'x-chief-workforce-device':deviceId,authorization:'Bearer '+key}})
  assert.equal(removed.status,403)
  assert.equal((await removed.json()).code,'workforce-credential')
  await button(otherCard,'移除设备并撤销凭据').click()
  await button(otherCard,'确认移除').click()
  await otherCard.waitFor({state:'detached'})
  passed('工作节点取消邀请、接入确认、改名和按设备二次确认撤销')
  await button(desktop,'我的幕僚').click()
  const member = deskView.admin.staff[0]
  await button(desktop,member.name).waitFor()
  assert.equal(locationParams(desktop).get('panel'),'staff')
  await button(desktop,'返回').click()
  await heading(desktop,'接口人与团队').waitFor()
  await until(() => focused(button(desktop,'我的幕僚')),'从幕僚回到设置的原入口')

  const concurrency = deskView.concurrency === 3 ? 2 : 3
  const teamInput = desktop.getByLabel('同时工作的幕僚',{exact:true})
  const timeInput = desktop.getByLabel('时区',{exact:true})
  const teamSaved = desktop.getByText('接口人与团队设置已保存。',{exact:true})
  const timeSaved = desktop.getByText('时间与提醒已保存。',{exact:true})
  const acceptedZone = deskView.timeZone === 'Etc/UTC' ? 'Asia/Shanghai' : 'Etc/UTC'
  const saveTime = button(desktop,'保存时间与提醒')
  await teamInput.fill(String(concurrency))
  await chooseSettingsSection(desktop,'时间与提醒')
  await timeInput.fill(acceptedZone)
  await chooseSettingsSection(desktop,'接口人与团队')
  assert.equal(await teamInput.inputValue(),String(concurrency))
  assert.deepEqual(await saveSettings(desktop,button(desktop,'保存团队设置'),scope),{concurrency})
  await teamSaved.waitFor()
  await chooseSettingsSection(desktop,'时间与提醒')
  assert.equal(await teamSaved.isVisible(),false)
  assert.equal(await timeInput.inputValue(),acceptedZone)
  const settingsRead = url => url.pathname === '/chief/api/v2/settings' && url.searchParams.get('scope') === scope
  const {promise:allowFailure,resolve:failReadback} = Promise.withResolvers()
  const failRefresh = async route => {
    await allowFailure
    await route.fulfill({status:503,json:{error:'设置暂时无法读回。'}})
  }
  await desktop.route(settingsRead,failRefresh)
  try {
    assert.deepEqual(await saveSettings(desktop,saveTime,scope),{timeZone:acceptedZone})
    await timeSaved.waitFor()
    assert.equal(await timeInput.inputValue(),acceptedZone)
    assert.equal(await saveTime.isEnabled(),false)
  } finally {
    failReadback()
  }
  const retry = button(desktop,'重新读取')
  await retry.waitFor()
  assert.equal(await saveTime.isEnabled(),false)
  assert.equal(await button(desktop,'撤销更改').count(),0)
  assert.equal((await host.api(resource)).timeZone,acceptedZone)
  await timeInput.fill(deskView.timeZone)
  await desktop.getByText('有未保存的更改。',{exact:true}).waitFor()
  assert.equal(await timeSaved.isVisible(),false)
  assert.equal(await saveTime.isEnabled(),true)

  const parallelPush = new URL('/settings-acceptance-parallel-push',host.mobileBase).href
  await host.api('/settings?scope=' + encodeURIComponent(scope),{notifyUrl:parallelPush})
  await desktop.unroute(settingsRead,failRefresh)
  await chooseSettingsSection(desktop,'接口人与团队')
  const newerConcurrency = concurrency === 4 ? 5 : 4
  await teamInput.fill(String(newerConcurrency))
  const readback = desktop.waitForResponse(res => res.request().method() === 'GET' && settingsRead(new URL(res.url())) && res.ok())
  assert.deepEqual(await saveSettings(desktop,button(desktop,'保存团队设置'),scope),{concurrency:newerConcurrency})
  await readback
  await teamSaved.waitFor()
  await retry.waitFor({state:'hidden'})
  await chooseSettingsSection(desktop,'时间与提醒')
  assert.equal(await timeInput.inputValue(),deskView.timeZone)
  const pushAfterTeam = desktop.getByLabel('推送地址',{exact:true})
  await pushAfterTeam.waitFor()
  assert.equal(await pushAfterTeam.inputValue(),parallelPush)
  assert.deepEqual(await saveSettings(desktop,saveTime,scope),{timeZone:deskView.timeZone})
  await timeSaved.waitFor()
  const reversed = await host.api(resource)
  assert.deepEqual({timeZone:reversed.timeZone,notifyUrl:reversed.notifyUrl},{timeZone:deskView.timeZone,notifyUrl:parallelPush})
  await timeInput.fill(acceptedZone)
  await button(desktop,'撤销更改').click()
  assert.equal(await timeInput.inputValue(),deskView.timeZone)
  await chooseSettingsSection(desktop,'接口人与团队')
  await teamSaved.waitFor()
  assert.equal(await timeSaved.isVisible(),false)
  await desktop.reload()
  await teamInput.waitFor()
  assert.equal(await teamInput.inputValue(),String(newerConcurrency))
  await checkSections(desktop,scope,false)
  await chooseSettingsSection(desktop,'时间与提醒')
  assert.equal(await timeInput.inputValue(),deskView.timeZone)
  await shot(desktop,'settings-desktop-light')
  await desktop.emulateMedia({colorScheme:'dark'})
  await desktop.waitForFunction(() => document.body.hasAttribute('data-ds-dark-theme'))
  assert.equal((await shell(desktop)).theme,'dark')
  await shot(desktop,'settings-desktop-dark')
  await desktop.setViewportSize({width:850,height:900})
  await shot(desktop,'settings-desktop-850')
  await desktop.setViewportSize({width:1440,height:900})
  const constrained = await desktop.addStyleTag({content:'.wv2 { max-width:620px !important }'})
  await settingsMenu(desktop).press('Enter')
  const narrowDrawer = settingsDrawer(desktop)
  await narrowDrawer.waitFor()
  assert.equal(await desktop.evaluate(() => innerWidth),1440)
  assert.equal(await desktop.locator('.wv2').evaluate(el => el.clientWidth),620)
  await shot(desktop,'settings-desktop-narrow-menu')
  await closeWithEscape(desktop,narrowDrawer,settingsMenu(desktop))
  await constrained.evaluate(el => el.remove())

  await chooseSettingsSection(desktop,'手机访问')
  const mobileSettings = deskView.admin.settings.mobile
  const port = desktop.getByLabel('端口',{exact:true})
  const mobileToggle = desktop.getByLabel('允许手机访问',{exact:true})
  assert.equal(await port.inputValue(),String(mobileSettings.port))
  await desktop.getByText(mobileSettings.addresses[0],{exact:true}).waitFor()
  for (const enabled of [false,true]) {
    await mobileToggle.setChecked(enabled)
    const patch = await saveSettings(desktop,button(desktop,'保存手机访问'),scope)
    assert.equal(patch.mobile.enabled,enabled)
    await until(async () => (await host.api(resource)).admin.settings.mobile.running === enabled,'手机访问服务状态跟随开关')
    await desktop.getByText(enabled ? '手机访问已开启。' : '手机访问已关闭。',{exact:true}).waitFor()
  }
  const passwordEntry = button(desktop,'设置手机密码')
  await passwordEntry.press('Enter')
  const passwordDrawer = desktop.getByRole('dialog',{name:'设置手机密码',exact:true})
  await passwordDrawer.getByLabel('新密码',{exact:true}).waitFor()
  await closeWithEscape(desktop,passwordDrawer,passwordEntry)
  await passwordEntry.press('Enter')
  await passwordDrawer.getByLabel('新密码',{exact:true}).fill(password)
  await saveSettings(desktop,button(passwordDrawer,'保存密码'),scope,'/settings/password')
  await desktop.getByRole('dialog',{name:/手机密码$/}).waitFor({state:'hidden'})
  await button(desktop,'更换手机密码').waitFor()
  assert.equal((await host.api(resource)).admin.settings.mobile.hasPassword,true)

  await chooseSettingsSection(desktop,'资料与诊断')
  await desktop.getByText(deskView.admin.settings.brain,{exact:true}).waitFor()
  const brainEntry = button(desktop,'切换第二大脑')
  await brainEntry.press('Enter')
  const brainDrawer = desktop.getByRole('dialog',{name:'切换第二大脑',exact:true})
  await brainDrawer.getByLabel('目标目录',{exact:true}).waitFor()
  await closeWithEscape(desktop,brainDrawer,brainEntry)
  const diagnosticEntry = button(desktop,'查看诊断')
  await diagnosticEntry.press('Enter')
  const diagnostics = desktop.getByRole('dialog',{name:'工具诊断',exact:true})
  await diagnostics.getByText(/^执行工具检查/).waitFor()
  await closeWithEscape(desktop,diagnostics,diagnosticEntry)
  await button(desktop,'返回').click()
  await desktop.getByRole('heading',{name:'准备本周资料',level:1}).waitFor()
  assert.equal(new URL(desktop.url()).hash,orderHash)
  await until(() => focused(button(desktop,'设置')),'从设置回到工单的原入口')
  passed('桌面共用页头和版心，七分区切换保留草稿、保存回执、原工单和焦点，手机访问开关与密码实际生效')

  for (const width of [390,320]) {
    const mobile = await browser.newPage({viewport:{width,height:800},isMobile:true,hasTouch:true,locale:'zh-CN',
      colorScheme:width === 390 ? 'dark' : 'light',reducedMotion:'reduce'})
    inspect(mobile)
    const before = await host.api(resource)
    await mobile.goto(host.mobileBase)
    await mobile.getByLabel('密码').fill(password)
    await button(mobile,'进入').click()
    await heading(mobile,'今天').waitFor()
    await button(mobile.getByRole('navigation',{name:'日常入口'}),'日历').click()
    await mobile.getByRole('heading',{name:'日历',level:1}).waitFor()
    const calendarDate = mobile.getByLabel('跳转到日期',{exact:true})
    await calendarDate.fill('2026-12-08')
    await mobile.waitForURL(url => new URLSearchParams(url.hash.slice(4)).get('date') === '2026-12-08')
    const prior = new URL(mobile.url()).hash
    const reads = []
    mobile.on('request',req => {
      if (req.method() === 'GET' && req.url().includes('/chief/api/')) reads.push(new URL(req.url()).pathname)
    })
    await button(mobile,'设置').click()
    await mobile.getByRole('heading',{name:'设置',level:1}).waitFor()
    const model = mobile.getByLabel('接口人模型',{exact:true})
    await model.waitFor()
    assert.equal(await mobile.getByText('管理工作节点',{exact:true}).count(),0)
    assert.equal(await model.isEnabled(),true)
    const concurrent = mobile.getByLabel('同时工作的幕僚',{exact:true})
    assert.equal(await concurrent.inputValue(),String(before.concurrency))
    assert.ok(!reads.includes('/chief/api/settings') && !reads.includes('/chief/api/state'))
    await checkSections(mobile,scope,true)
    assert.equal((await shell(mobile)).theme,width === 390 ? 'dark' : 'light')
    const menu = settingsMenu(mobile), directory = settingsDrawer(mobile)
    await menu.press('Enter')
    await directory.waitFor()
    const drawerBounds = await directory.boundingBox()
    assert.ok(drawerBounds && drawerBounds.x === 0 && drawerBounds.width === width)
    await shot(mobile,'settings-mobile-menu-' + width)
    await closeWithEscape(mobile,directory,menu)
    await mobile.getByText('切换第二大脑请在电脑上的 DSH 里操作。',{exact:true}).waitFor()
    assert.equal(await button(mobile,'切换第二大脑').count(),0)

    await chooseSettingsSection(mobile,'接口人与团队')
    const nextConcurrency = before.concurrency === 6 ? 1 : before.concurrency + 1
    await concurrent.fill(String(nextConcurrency))
    assert.deepEqual(await saveSettings(mobile,button(mobile,'保存团队设置'),scope),{concurrency:nextConcurrency})
    await mobile.getByText('接口人与团队设置已保存。',{exact:true}).waitFor()
    await chooseSettingsSection(mobile,'时间与提醒')
    const time = mobile.getByLabel('时区',{exact:true})
    assert.equal(await time.inputValue(),before.timeZone)
    const reminders={quietFrom:'21:00',quietUntil:'07:00',digestMinutes:width===390 ? 30 : 120,
      dailyLimit:width===390 ? 0 : 4,urgentDuringQuiet:width===390}
    await mobile.getByLabel('勿扰开始',{exact:true}).fill(reminders.quietFrom)
    await mobile.getByLabel('勿扰结束',{exact:true}).fill(reminders.quietUntil)
    await mobile.getByRole('combobox',{name:'非紧急提醒频次'}).selectOption(String(reminders.digestMinutes))
    await mobile.getByLabel('每日非紧急推送上限',{exact:true}).fill(String(reminders.dailyLimit))
    await mobile.getByRole('checkbox',{name:/勿扰期间仍提醒/}).setChecked(reminders.urgentDuringQuiet)
    const nextTime = {timeZone:width === 390 ? 'America/Toronto' : 'Asia/Shanghai',reminders,
      notifyUrl:new URL('/settings-acceptance-push-' + width,host.mobileBase).href}
    await time.fill(nextTime.timeZone)
    const push = mobile.getByLabel('推送地址',{exact:true})
    if (!await push.isVisible()) await mobile.getByText('额外推送地址（选填）',{exact:true}).click()
    await push.fill(nextTime.notifyUrl)
    assert.deepEqual(await saveSettings(mobile,button(mobile,'保存时间与提醒'),scope),nextTime)
    await mobile.getByText('时间与提醒已保存。',{exact:true}).waitFor()
    await shot(mobile,'settings-mobile-' + width)

    await chooseSettingsSection(mobile,'手机访问')
    const signOut = mobile.getByRole('link',{name:'退出本机登录'})
    await signOut.waitFor()
    await mobile.getByText(/已通过手机密码入口登录/).waitFor()
    assert.equal(await mobile.getByLabel('端口',{exact:true}).count(),0)
    assert.equal(await button(mobile,'更换手机密码').count(),0)
    const access = await mobile.evaluate(async ({resource,scope}) => {
      const root = '/chief/api'
      const read = path => fetch(root + path)
      const write = (path,body = {}) => fetch(root + path + '?scope=' + encodeURIComponent(scope), {
        method:'POST',headers:{'content-type':'application/json','x-chief-request':'1'},body:JSON.stringify(body),
      })
      const [projection,...restricted] = await Promise.all([
        read(resource),read('/settings'),read('/v2/settings?scope=stale'),write('/v2/settings'),
        write('/settings',{mobile:{enabled:true}}),write('/settings/password'),write('/settings/brain'),read('/settings/workforce'),write('/settings/workforce'),
      ])
      return {value:await projection.json(),restricted:restricted.map(r => r.status)}
    },{resource,scope})
    const allowed = ['scope','timeZone','activeModel','concurrency','liaisonModel','liaisonReasoningEffort','liaisonTools','notifyUrl','backgroundModels','reminders']
    assert.ok(Object.keys(access.value).every(key => allowed.includes(key)))
    assert.equal(access.value.scope,scope)
    assert.deepEqual(access.value.backgroundModels,before.backgroundModels)
    assert.deepEqual({timeZone:access.value.timeZone,notifyUrl:access.value.notifyUrl,reminders:access.value.reminders},nextTime)
    assert.equal(access.value.concurrency,nextConcurrency)
    assert.deepEqual(access.restricted,[403,409,405,403,403,403,403,403])
    await mobile.goBack()
    await mobile.getByRole('heading',{name:'日历',level:1}).waitFor()
    assert.equal(new URL(mobile.url()).hash,prior)
    assert.equal(await calendarDate.inputValue(),'2026-12-08')
    await until(() => focused(button(mobile,'设置')),'浏览器后退到日历的设置入口')
    await button(mobile,'设置').click()
    await chooseSettingsSection(mobile,'手机访问')
    await signOut.click()
    await mobile.getByLabel('密码').waitFor()
    const denied = await mobile.evaluate(async resource => (await fetch('/chief/api' + resource)).status,resource)
    assert.equal(denied,401)
    await mobile.close()
    passed(width + ' 像素手机从目录访问七分区，实际保存团队、时区和推送，返回原日历日期，退出后会话失效')
  }
  activePage = desktop
  await desktop.bringToFront()
  await button(desktop,'设置').click()
  await chooseSettingsSection(desktop,'资料与诊断')
  await brainEntry.press('Enter')
  const nextBrain = join(host.work,'另一个第二大脑')
  await brainDrawer.getByLabel('目标目录',{exact:true}).fill(nextBrain)
  assert.deepEqual(await saveSettings(desktop,button(brainDrawer,'确认切换目录'),scope,'/settings/brain'),{dir:nextBrain})
  await heading(desktop,'今天').waitFor()
  const {scope:nextScope} = await host.api('/v2/bootstrap')
  assert.notEqual(nextScope,scope)
  await assert.rejects(host.api(resource),{status:409})
  await button(desktop,'设置').click()
  await chooseSettingsSection(desktop,'资料与诊断')
  assert.equal(locationParams(desktop).get('scope'),nextScope)
  await desktop.getByText(nextBrain,{exact:true}).waitFor()
  passed('桌面切换第二大脑后重载新作用域，旧设置地址失效')
  assert.deepEqual(errors,[])
  if (process.env.CHIEF_SETTINGS_UI_EVIDENCE) writeFileSync(process.env.CHIEF_SETTINGS_UI_EVIDENCE,JSON.stringify({checks},null,2))
} catch (error) {
  if (activePage && !activePage.isClosed()) console.error((await activePage.locator('.v2-page').ariaSnapshot().catch(() => '')).slice(-2200))
  throw error
} finally {
  await browser?.close()
  await host.dispose()
}
