/** Regression for returning to a conversation after the viewport changes while reading a document.
 * pnpm build
 * CHIEF_PLAYWRIGHT_PATH=<playwright/index.mjs> [CHIEF_CHROMIUM_PATH=<binary>] node scripts/document-position-ui-regression.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const {chromium} = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)
const scope = 'document-position', version = 'a'.repeat(64)
const paragraph = '阅读产物时，保持完整上下文；返回后继续刚才的对话。'
const attachment = {id:'report',label:'项目调研报告.md',version,format:'markdown',content:paragraph.repeat(200)}
const messages = Array.from({length:32}, (_, index) => ({seq:index + 1,time:1700000000000 + index * 1000,
  role:index % 2 ? 'liaison' : 'you',text:`第 ${index + 1} 条对话。${paragraph.repeat(3)}`,
  ...(index === 12 && {workspaces:[{id:'w',name:'项目调研',documents:[{
    sessionId:'s',messageId:'m',traceId:'trace',attachment:{id:attachment.id,label:attachment.label,version},
  }]}]}),
}))
const send = (res, value) => { res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({scope,...value})) }
const types = {'index.html':'text/html','app.js':'text/javascript','page.css':'text/css','icon.svg':'image/svg+xml','manifest.webmanifest':'application/manifest+json'}
const server = createServer((req, res) => {
  const path = new URL(req.url,'http://localhost').pathname
  req.resume()
  if (path === '/chief/api/v2/bootstrap') return send(res,{configure:false,build:'dev'})
  if (path === '/chief/api/v2/workspaces') return send(res,{workspaces:[]})
  if (path === '/chief/api/v2/history') return send(res,{total:0,available:0,items:[],counts:{room:0,person:0,commitment:0,line:0,meeting:0,project:0,goal:0,document:0}})
  if (path === '/chief/api/v2/owner-actions') return send(res,{items:[]})
  if (path === '/chief/api/v2/notices') return send(res,{total:0,unread:0,items:[]})
  if (path === '/chief/api/chat/unread') return send(res,{unread:0})
  if (path === '/chief/api/chat/seen') return send(res,{})
  if (path === '/chief/api/chat') return send(res,{sessionId:'hq',traceId:'main',activeTraceId:'main',messages,notices:[],busy:false,observedAt:1700000040000})
  if (path === '/chief/api/v2/workspaces/w/sessions/s/attachments/report') return send(res,{attachment})
  const name = path === '/chief/m/' ? 'index.html' : path.split('/').at(-1)
  if (!Object.hasOwn(types,name)) { res.writeHead(404); return res.end() }
  res.writeHead(200,{'content-type':types[name]})
  res.end(readFileSync(join(process.env.CHIEF_LIB_DIR ?? 'lib','mobile',name)))
})
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
const button = (page, name) => page.getByRole('button',{name,exact:true})
const visibleMessage = history => history.evaluate(node => {
  const top = node.getBoundingClientRect().top
  const row = [...node.querySelectorAll('[data-message-id]')].find(row => row.getBoundingClientRect().bottom > top)
  return row && {id:row.dataset.messageId,offset:row.getBoundingClientRect().top - top}
})
let browser
try {
  browser = await chromium.launch({headless:true,...(process.env.CHIEF_CHROMIUM_PATH && {executablePath:process.env.CHIEF_CHROMIUM_PATH})})
  for (const [from,to] of [[1440,1024],[1440,390],[390,1440],[1440,1440]]) {
    const page = await browser.newPage({viewport:{width:from,height:900}})
    const errors = []
    page.on('pageerror',error => errors.push(error.message))
    await page.goto(`http://127.0.0.1:${server.address().port}/chief/m/`)
    await page.getByRole('button',{name:/^一句话交办/}).click()
    const liaison = page.getByRole('dialog',{name:'接口人'})
    const history = liaison.locator('.v2-liaison-history'), draft = liaison.getByLabel('对接口人说')
    await draft.fill('请保留这个未发送的草稿')
    const entry = button(liaison,attachment.label)
    await entry.scrollIntoViewIfNeeded()
    // Keep the source message just inside the viewport, including when the new width makes it shorter.
    await entry.evaluate(node => {
      const history = node.closest('.v2-liaison-history'), row = node.closest('[data-message-id]')
      history.scrollTop += row.getBoundingClientRect().top - history.getBoundingClientRect().top - 4
    })
    const before = await visibleMessage(history)
    assert.ok(before,'source conversation has a visible message')
    await entry.click()
    const reader = page.getByRole('main',{name:'文档阅读页'})
    await reader.locator('[data-document-title]').waitFor()
    if (from === to) {
      await button(reader,'对照原话').click()
      await liaison.waitFor()
      await button(reader,'收起原话').click()
    }
    await page.setViewportSize({width:to,height:844})
    if (to === 390) await page.goBack()
    else await button(reader,'返回对话').click()
    await liaison.waitFor()
    const after = await visibleMessage(history)
    assert.equal(after?.id,before.id,'return to the same message after reflow')
    assert.ok(Math.abs(after.offset - before.offset) < 2,`same offset within message: ${before.offset} / ${after.offset}`)
    assert.equal(await draft.inputValue(),'请保留这个未发送的草稿')
    assert.equal(await entry.evaluate(node => document.activeElement === node),true,'restore focus without scrolling')
    assert.deepEqual(errors,[])
    console.log(`PASS ${from} → ${to}: message position, draft and focus restored`)
    await page.close()
  }
} finally {
  await browser?.close()
  await new Promise(resolve => server.close(resolve))
}
