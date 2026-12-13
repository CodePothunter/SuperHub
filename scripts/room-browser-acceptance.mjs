/** Real packaged desktop and password-protected mobile, separate browser contexts. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { acceptanceHost, until } from './acceptance-host.mjs'
import { button, signIn } from './workspace-browser-fixture.mjs'

const { default:{ chromium } } = await import(process.env.CHIEF_PLAYWRIGHT_PATH ? pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href : 'playwright')
const host = await acceptanceHost({ mobile:true, probe:'acceptance-surface-probe.mjs' })
const dir = process.env.CHIEF_BROWSER_DIR
const checks = [], errors = []
const pass = label => { checks.push(label); console.log('PASS', label) }
let browser
try {
  await host.start()
  await host.api('/pause', { paused:true })
  const password = randomUUID()
  await host.api('/settings/password', { password })
  const room = await host.api('/rooms', { request_id:'browser', title:'测试窗口' })
  const path = '/rooms/' + room.id
  const probe = (action, extra) => host.request('/chief-acceptance-surface', { session:room.session, action, ...extra })
  const idle = () => until(async () => {
    const view = await host.api(path)
    return view.members.some(m => m.name === 'lead') && view.members.every(m => !['running','provisioning'].includes(m.status)) && view
  }, '讨论就绪')
  await host.api(path, { session:room.session, request_id:'origin', text:'确认测试日期' })
  const source = (await idle()).messages.find(m => m.author === 'you').id
  await probe('spawn', { names:['engineer'] })
  await idle()
  const question = '周四可以安排测试吗？'
  assert.ok((await probe('tool', { actor:'lead', name:'chief_room_note', args:{ action:'ask_owner', source, text:question } })).ok)
  const notice = async () => (await host.api('/chat')).notices.find(n => n.roomId === room.id)
  browser = await chromium.launch({ headless:true, executablePath:process.env.CHIEF_CHROMIUM_PATH })
  const desktop = await browser.newPage({ viewport:{width:1440,height:900}, locale:'zh-CN' })
  const phone = await browser.newPage({ viewport:{width:390,height:844}, isMobile:true, hasTouch:true, colorScheme:'dark', locale:'zh-CN' })
  for (const page of [desktop, phone]) page.on('pageerror', e => errors.push(e.message))
  await signIn(desktop, host)
  await desktop.goto(host.base)
  await phone.goto(host.mobileBase)
  await phone.getByLabel('密码').fill(password)
  await button(phone, '进入').click()
  const turn = page => page.getByRole('listitem').filter({has:button(page,'打开讨论'),hasText:question})
  for (const page of [desktop, phone]) {
    await button(page,/^一句话交办(，|$)/).click()
    const mark = button(turn(page),'标为已读')
    await mark.waitFor()
    const box = await mark.boundingBox()
    const link = await button(turn(page),'打开讨论').boundingBox()
    assert.ok(box.height >= (page === phone ? 44 : 34))
    assert.ok(box.x >= link.x + link.width + 6 || box.y >= link.y + link.height + 6)
    if (dir) await turn(page).locator('.v2-bubble').screenshot({path:join(dir,page === phone ? 'unread-mobile.png' : 'unread.png')})
  }
  assert.equal((await notice()).readAt, null)
  pass('两端可见同一问题，打开未自动标读')
  await button(turn(phone),'标为已读').click()
  for (const page of [phone, desktop]) await turn(page).getByText('已读',{exact:true}).waitFor()
  for (const page of [phone, desktop]) {
    assert.equal(await button(turn(page),'标为已读').count(), 0)
    await turn(page).locator('.notice-read[role="status"]').waitFor()
    if (dir) await turn(page).locator('.v2-bubble').screenshot({path:join(dir,page === phone ? 'read-mobile.png' : 'read.png')})
  }
  const stamp = (await notice()).readAt
  assert.ok(Number.isFinite(Date.parse(stamp)))
  pass('手机显式已读，桌面同步')
  const panel = page => page.getByRole('region',{name:'当前讨论'})
  for (const page of [desktop,phone]) {
    await button(turn(page),'打开讨论').click()
    await panel(page).getByPlaceholder('填写回答').waitFor()
    if (dir) await page.screenshot({path:join(dir,page === phone ? 'phone.png' : 'desktop.png')})
  }
  await panel(phone).getByPlaceholder('填写回答').fill('同意周四测试')
  await button(panel(phone),'回答').click()
  await panel(desktop).getByPlaceholder('填写回答').waitFor({state:'detached'})
  assert.equal((await notice()).done,true)
  assert.equal((await notice()).readAt,stamp)
  pass('手机回答，桌面移除已处理问题并保留回执')
  for (const page of [desktop,phone]) await panel(page).getByText('成员访问权限').click()
  desktop.once('dialog', dialog => dialog.accept())
  await button(panel(desktop),'停止并撤权').click()
  for (const page of [desktop,phone]) await panel(page).getByText(/engineer.*已撤权/).waitFor()
  assert.deepEqual(errors,[])
  pass('桌面确认撤权，手机同步')
  if (dir) writeFileSync(join(dir,'browser.json'),JSON.stringify({checks},null,2))
} catch (error) {
  for (const context of browser?.contexts() ?? []) for (const page of context.pages()) console.error((await page.locator('body').innerText()).slice(-400))
  throw error
} finally {
  await browser?.close()
  await host.dispose()
}
