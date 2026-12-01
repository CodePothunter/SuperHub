/** Built production UI with fixture responses; no DSH or real workspace required.
 * pnpm build
 * CHIEF_PLAYWRIGHT_PATH=<playwright/index.mjs> [CHIEF_CHROMIUM_PATH=<binary>] node scripts/document-preview-ui-regression.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

if (!process.env.CHIEF_PLAYWRIGHT_PATH) throw new Error('Set CHIEF_PLAYWRIGHT_PATH to playwright/index.mjs (see this script’s header).')
const { chromium } = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)
const scope = 'document-preview', version = 'a'.repeat(64), asset = 'b'.repeat(64)
const paragraph = '阅读产物时，保持完整上下文；返回后继续刚才的对话。'
const files = [
  { id:'markdown', label:'项目调研报告.md', format:'markdown', version,
    content:'# 调研结果\n\n' + paragraph.repeat(5) + '\n\n![工作区截图](assets/workspace.png)\n\n'
      + '| 项目 | 结论 |\n| --- | --- |\n| 阅读体验 | 使用独立文件预览 |\n\n'
      + Array.from({length:55}, (_, i) => `## 分析 ${i + 1}\n\n${paragraph.repeat(5)}`).join('\n\n'),
    media:[{href:'assets/workspace.png', id:asset, type:'image/png'}] },
  { id:'html', label:'页面原型.html', format:'html', version,
    content:'<style>body{font:18px system-ui;padding:32px;background:#f3f5ff}h1{color:#354fbd}</style><h1>页面原型</h1><p>完整页面空间里的 HTML 预览。</p><script>parent.postMessage("unsafe","*")</script>' },
  { id:'text', label:'运行日志.txt', format:'text', version,
    content:Array.from({length:80}, (_, i) => `${i + 1}\t${'日志内容 '.repeat(70)}`).join('\n') },
  { id:'missing', label:'暂不可读.md', version },
]
const messages = Array.from({length:32}, (_, i) => ({seq:i + 1, time:1700000000000 + i * 1000,
  role:i % 2 ? 'liaison' : 'you', text:`第 ${i + 1} 条对话。${paragraph.repeat(3)}`,
  ...(i === 12 && {workspaces:[{id:'w',name:'项目调研',documents:files.map(file => ({
    sessionId:'s',messageId:'m',traceId:'trace',attachment:{id:file.id,label:file.label,version},
  }))}]}),
}))
const send = (res, value, status = 200) => {
  res.writeHead(status, {'content-type':'application/json'})
  res.end(JSON.stringify({scope,...value}))
}
const types = {'index.html':'text/html', 'app.js':'text/javascript', 'page.css':'text/css', 'icon.svg':'image/svg+xml', 'manifest.webmanifest':'application/manifest+json'}
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost'), path = url.pathname
  req.resume()
  if (path === '/chief/api/v2/bootstrap') return send(res, {configure:false,build:'dev'})
  if (path === '/chief/api/v2/workspaces') return send(res, {workspaces:[]})
  if (path === '/chief/api/v2/history') return send(res, {total:0,available:0,items:[],counts:{room:0,person:0,commitment:0,line:0,meeting:0,project:0,goal:0,document:0}})
  if (path === '/chief/api/v2/owner-actions') return send(res, {items:[]})
  if (path === '/chief/api/v2/notices') return send(res, {total:0,unread:0,items:[]})
  if (path === '/chief/api/chat/unread') return send(res, {unread:0})
  if (path === '/chief/api/chat/seen') return send(res, {})
  if (path === '/chief/api/chat') return send(res, {sessionId:'hq',traceId:'main',activeTraceId:'main',messages,notices:[],busy:false,observedAt:1700000040000})
  if (path.startsWith('/chief/api/v2/workspaces/w/sessions/s/attachments/')) {
    if (url.searchParams.has('asset')) {
      res.writeHead(200, {'content-type':'image/png'})
      return res.end(readFileSync(new URL('../screenshots/superhub/workspace.png', import.meta.url)))
    }
    const file = files.find(file => path.endsWith('/' + file.id))
    return file?.content ? send(res, {attachment:file}) : send(res, {error:'暂时无法读取这个文件'}, 503)
  }
  const name = path === '/chief/m/' ? 'index.html' : path.split('/').at(-1)
  if (!Object.hasOwn(types, name)) { res.writeHead(404); return res.end() }
  res.writeHead(200, {'content-type':types[name]})
  let body = readFileSync(join(process.env.CHIEF_LIB_DIR ?? 'lib', 'mobile', name))
  // Model the host's left sidebar and right content region without changing the production bundle.
  if (name === 'index.html') body = body.toString().replace('</head>', `<style>
    @media(min-width:741px){#root{margin-left:224px;width:calc(100% - 224px)}body:before{content:'宿主侧栏';position:fixed;inset:0 auto 0 0;width:224px;padding-top:28px;text-align:center;background:#edf0f6;color:#525966}}
    </style></head>`)
  res.end(body)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const near = (a,b,label) => assert.ok(Math.abs(a-b) < 2, `${label}: ${a} / ${b}`)
const button = (page, name) => page.getByRole('button', {name,exact:true})
let browser
try {
  browser = await chromium.launch({headless:true,...(process.env.CHIEF_CHROMIUM_PATH && {executablePath:process.env.CHIEF_CHROMIUM_PATH})})
  for (const [width,height] of [[1920,1080],[1440,900],[1024,768],[900,768],[740,844],[390,844],[320,568]]) {
    const page = await browser.newPage({viewport:{width,height},colorScheme:width === 390 ? 'dark' : 'light'})
    page.setDefaultTimeout(8000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(`http://127.0.0.1:${server.address().port}/chief/m/`)
    await page.getByRole('button',{name:/^一句话交办/}).click()
    const liaison = page.getByRole('dialog',{name:'接口人'}), history = liaison.locator('.v2-liaison-history')
    const draft = liaison.getByLabel('对接口人说')
    await draft.fill('请保留这个未发送的草稿')
    for (const file of files) {
      const entry = button(liaison,file.label)
      await entry.scrollIntoViewIfNeeded()
      const before = await history.evaluate(node => node.scrollTop)
      await entry.click()
      const reader = page.getByRole('main',{name:'文档阅读页'})
      const back = button(reader,'返回对话'), content = reader.getByRole('region',{name:'文档内容'})
      await back.waitFor()
      const box = await reader.boundingBox()
      near(box.x,width > 740 ? 224 : 0,'preview left')
      near(box.y,0,'preview top')
      near(box.width,width > 740 ? width - 224 : width,'preview width')
      near(box.height,height,'preview height')
      assert.equal(await page.locator('dialog:modal').count(),0,'file is not a modal')
      assert.equal(await liaison.isVisible(),false,'conversation is hidden while reading')
      assert.equal(await button(reader,'宽幅预览').isVisible(),box.width > 740)
      const backTop = (await back.boundingBox()).y
      if (file.id === 'missing') {
        await reader.getByRole('alert').waitFor()
        await button(reader,'重新读取').click()
      } else {
        await reader.locator('[data-document-title]').waitFor()
        assert.equal(await reader.locator('[data-document-title]').textContent(),file.label)
        if (file.id === 'markdown') {
          await reader.getByRole('table').waitFor()
          const prose = reader.locator('.v2-markdown>p').first()
          assert.ok((await prose.boundingBox()).width > box.width * .88,'wide preview uses available space')
          if (box.width > 1000) {
            await button(reader,'宽幅预览').click()
            assert.ok((await prose.boundingBox()).width <= 720,'comfortable reading width remains available')
            await button(reader,'宽幅预览').click()
          }
          const photo = button(reader,'放大图片：工作区截图')
          await photo.click()
          const zoom = page.getByRole('dialog',{name:'工作区截图'})
          await button(zoom,'实际大小').click()
          await page.keyboard.press('Escape')
          await zoom.waitFor({state:'detached'})
          assert.equal(await reader.isVisible(),true,'Escape closes only the image')
          if (width === 1440) {
            await button(reader,'对照原话').click()
            assert.equal(await liaison.isVisible(),true)
            await button(reader,'收起原话').click()
          }
          await content.evaluate(node => {node.scrollTop = node.scrollHeight})
          near((await back.boundingBox()).y,backTop,'return stays visible while reading')
        }
        if (file.id === 'html') {
          const frame = reader.locator('iframe'), frameBox = await frame.boundingBox()
          assert.ok(frameBox.width > box.width * .85 && frameBox.height > box.height * .5,'HTML has usable space')
          assert.ok(box.y + box.height - frameBox.y - frameBox.height <= 24,'HTML fills the remaining height')
          assert.equal(await frame.getAttribute('sandbox'),'')
          assert.ok(!(await frame.getAttribute('srcdoc')).includes('<script>'))
          await reader.frameLocator('iframe').getByRole('heading',{name:'页面原型'}).waitFor()
        }
        if (file.id === 'text') {
          assert.equal(await reader.locator('pre').evaluate(node => {
            return getComputedStyle(node).whiteSpace === 'pre-wrap' && node.scrollWidth <= node.clientWidth + 1
          }),true,'plain text still wraps within the file')
        }
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true,'no horizontal page overflow')
      if (process.env.CHIEF_SCREENSHOT_DIR && file.id !== 'missing') {
        await content.evaluate(node => {node.scrollTop = 0})
        mkdirSync(process.env.CHIEF_SCREENSHOT_DIR,{recursive:true})
        await page.screenshot({path:join(process.env.CHIEF_SCREENSHOT_DIR,`document-${file.id}-${width}.png`)})
      }
      if (file.id === 'html') await page.goBack()
      else await back.click()
      await liaison.waitFor()
      near(await history.evaluate(node => node.scrollTop),before,'restored conversation position')
      assert.equal(await draft.inputValue(),'请保留这个未发送的草稿')
      assert.equal(await entry.evaluate(node => document.activeElement === node),true,'focus returns to file')
      if (file.id === 'html') {
        await page.goForward()
        await back.waitFor()
        await back.click()
        await liaison.waitFor()
      }
    }
    if (width === 1440) {
      const entry = button(liaison,files[0].label)
      await entry.scrollIntoViewIfNeeded()
      await entry.click()
      const reader = page.getByRole('main',{name:'文档阅读页'})
      await reader.locator('[data-document-title]').waitFor()
      await page.reload()
      await reader.locator('[data-document-title]').waitFor()
      assert.equal(await reader.locator('[data-document-title]').textContent(),files[0].label,'direct document URL resolves its filename')
      await button(reader,'返回').click()
      await reader.waitFor({state:'detached'})
    }
    assert.deepEqual(errors,[])
    console.log(`PASS ${width}x${height}: wide preview, Markdown/image/HTML/text/error, back/forward, scroll, focus and draft restoration`)
    await page.close()
  }
} finally {
  await browser?.close()
  await new Promise(resolve => server.close(resolve))
}
