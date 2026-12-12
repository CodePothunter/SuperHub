/** Exercise the static delivery demo without a DSH account. Use --published for Pages. */
import assert from 'node:assert/strict'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {resolve, sep} from 'node:path'

const {chromium} = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)
const browser = await chromium.launch({headless:true, executablePath:process.env.CHIEF_CHROMIUM_PATH})
const published = process.argv.includes('--published')
const base = published ? 'https://codepothunter.github.io/SuperHub/' : 'http://127.0.0.1/SuperHub/'
const site = fileURLToPath(new URL('../site/',import.meta.url))

async function exercise(width,height) {
  const page = await browser.newPage({viewport:{width,height}, reducedMotion:'reduce',
    colorScheme:width===390?'dark':'light',locale:'zh-CN'})
  const errors = []
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(7000)
  // Use the same subdirectory as Pages, including for local relative links.
  await page.route('**/*',route=>{
    const url = new URL(route.request().url())
    if (!url.href.startsWith(base)) return route.abort()
    if (published) return route.continue()
    const file = resolve(site,url.pathname.slice('/SuperHub/'.length) || 'index.html')
    if (!file.startsWith(resolve(site)+sep)) return route.abort()
    return route.fulfill({path:file})
  })
  const checkWidth = async () => {
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth), 'Page overflow at '+width)
  }
  const view = page.locator('#delivery-demo')
  const button = name => view.getByRole('button',{name,exact:true})
  const text = id => page.locator('#delivery-'+id).innerText()
  await page.goto(base+'#delivery-demo')
  assert.equal(await view.locator('[aria-pressed=true]').count(),1)
  assert.match(await text('headline'),/8\.00%/)
  assert.match(await text('next'),/建议/)
  assert.ok(await page.locator('#delivery-trace').isHidden())
  await checkWidth()
  for (const [label,correct,headline] of [
    ['只有历史数据','模拟补交本期数据','本期超时率为 8%'],
    ['漏了适用条件','模拟补回适用条件','验收通过。仅限测试环境。'],
  ]) {
    await button(label).press('Enter')
    assert.match(await text('status'),/保留第 1 版/)
    assert.equal(await button(label).getAttribute('aria-pressed'),'true')
    if (!published && width===1100 && label==='只有历史数据' && process.argv.includes('--capture')) {
      await view.locator('.delivery-desk').screenshot({path:fileURLToPath(new URL('../screenshots/superhub/delivery.png',import.meta.url))})
    }
    await button('查看核对过程').click()
    assert.equal(await button('收起核对过程').getAttribute('aria-expanded'),'true')
    await button(correct).click()
    assert.ok((await text('headline')).includes(headline))
    assert.match(await text('status'),/第 2 版待你收单/)
    assert.match(await text('trace'),/首次退回/)
    assert.ok(await page.locator('#delivery-repair').isHidden())
    await checkWidth()
  }
  await button('措辞复核超时').click()
  assert.equal(await text('headline'),'经复查，超时率为 8%。')
  await button('查看核对过程').click()
  assert.match(await text('trace'),/4 秒/)
  await page.locator('#delivery-reset').click()
  assert.match(await text('headline'),/8\.00%/)
  assert.ok(await page.locator('#delivery-trace').isHidden())
  await view.locator('a[href$="#delivery-review"]').click()
  await page.waitForURL('**/superhub-design.html#delivery-review')
  assert.ok(await page.locator('#delivery-review').isVisible())
  await checkWidth()
  await page.locator('#delivery-review a[href$="#delivery-demo"]').click()
  await page.waitForURL('**/index.html#delivery-demo')
  await page.locator('#workspace-tab-execution').click()
  assert.match(await page.locator('.ws-order-info').innerText(),/约定第 1 版/)
  await page.locator('#workspace-tab-outputs').click()
  await page.locator('.ws-output').first().click()
  assert.equal(await page.locator('#demo-document-title').innerText(),'接入排查报告.md')
  await page.locator('#demo-document-back').click()
  await page.locator('#document-preview').waitFor({state:'hidden'})
  assert.deepEqual(errors,[])
  console.log('PASS',width,'px',published?'Pages':'local')
  await page.close()
}

try {
  for (const [width,height] of [[1440,920],[1100,850],[768,940],[390,844],[320,680]]) await exercise(width,height)
} finally { await browser.close() }
