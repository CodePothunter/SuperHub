/** Desktop and mobile plan controls. Default uses synthetic receipts. Pass --host
 * with CHIEF_ACCEPTANCE_PACKAGE to use isolated DSH with the fixed #85 probe. */
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {button,signIn} from './workspace-browser-fixture.mjs'

const hostMode=process.argv[2]==='--host'
assert.ok(process.argv.length===(hostMode?3:2),'用法：node scripts/workspace-plan-ui.mjs [--host]')
const sizes=[[1440,900],[390,844],[320,568]]
const {chromium} = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)
const browser = await chromium.launch({headless:true,...process.env.CHIEF_CHROMIUM_PATH && {executablePath:process.env.CHIEF_CHROMIUM_PATH}})
const scope = 'synthetic-division'
const createdAt = '2026-12-01T08:00:00Z'
const workspace = {id:'w',name:'开源项目',createdAt,goal:'',owner:'我'}
const session = {id:'s',workspaceId:'w',title:'讨论',kind:'group',engine:'roster',executor:'dsh',delegationIds:['o'],closed:false,createdAt}
const order = {id:'o',workspaceId:'w',sessionId:'s',title:'评估项目',owner:'接口人',promise:'评估项目',
  boundary:'',createdAt,status:'waiting',generation:1,remainingTurns:8}
const base = '/v2/workspaces/w'
const resource = base+'/orders/o/plan'
async function createPlan(page,width) {
  await button(page,'新建工单').click()
  const form=page.getByRole('dialog',{name:'新建工单'})
  await form.getByLabel('你想交办什么？').fill('评估开源项目')
  await form.getByLabel('承诺结果').fill('请分别给出技术、产品和生态的核对结论。')
  const planFirst=form.getByRole('checkbox',{name:'先看分工，确认后再派发'})
  assert.equal(await planFirst.isChecked(),false)
  await planFirst.check()
  await button(form,'只创建工单').click()
  if (width<960) await page.locator('.v2-order-fold>summary').click()
  const open=button(page,'预览分工与预算')
  await open.click()
  const dialog=page.getByRole('dialog',{name:'分工与预算'})
  const cmd=name=>button(dialog,name)
  const fit=async()=>assert.ok(await dialog.evaluate(el=>{
    const body=el.querySelector('.v2-dialog-body')
    return body.scrollWidth<=body.clientWidth+1 && el.getBoundingClientRect().width<=window.innerWidth
  }),width+'px 分工内容溢出')
  const field=dialog.getByLabel('必做方向（每行一项）')
  await field.fill('技术\n产品\n生态')
  await dialog.getByLabel('独立核查次数').fill('2')
  return {open,dialog,cmd,fit,field}
}

async function verify(width,height) {
  const page = await browser.newPage({viewport:{width,height},colorScheme:width===390?'dark':'light'})
  page.setDefaultTimeout(7000)
  const posts = [], errors = []
  const plan = {order:'o',enabled:true,native:true,turns:8,input:'input1',project:true,
    members:['工程师','产品','生态','核查员甲','核查员乙'].map((name,i)=>({
      id:'m'+i,name,executor:'dsh',available:true,capabilities:['分析','项目测试'],
    }))}
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    const req=route.request(), url=new URL(req.url()), path=url.pathname.replace('/chief/api','')
    const send=body=>route.fulfill({json:{scope,...body}})
    if (path.startsWith('/chief/m/')) {
      const asset=path.split('/').at(-1) || 'index.html'
      if (!['index.html','app.js','page.css','icon.svg','manifest.webmanifest'].includes(asset)) return route.abort()
      return route.fulfill({path:join(process.env.CHIEF_LIB_DIR ?? 'lib','mobile',asset)})
    }
    if (path==='/v2/bootstrap') return send({configure:false,build:'dev'})
    if (url.searchParams.get('scope')!==scope) return route.fulfill({status:409})
    const body = req.method()==='POST' ? req.postDataJSON() : undefined
    if (body) posts.push({path,body})
    if (path==='/v2/workspaces') return send({workspaces:[workspace]})
    if (path===base) return send({workspace,sessions:posts.length ? [session] : [],orders:posts.length ? [order] : [],decisions:[]})
    if (path===base+'/orders') return send({order})
    if (path===base+'/sessions/s') return send({session,traceId:'initial',activeTraceId:'initial',messages:[]})
    if (path==='/chat/unread') return send({unread:0})
    if (path==='/v2/owner-actions') return send({items:[]})
    if (path==='/v2/approvals') return send({approvals:[]})
    if (path===resource) {
      if (body?.action==='propose') {
        plan.turns--
        return send({plan,proposal:body.proposal})
      }
      if (body?.action==='start' || body?.action==='revise') {
        plan.run={version:body.expectedVersion+1,input:body.input,status:'running',reason:'已提交分工。',options:body.options,
          performance:body.performance,performanceFile:body.performanceFile,directions:body.directions,draft:body.proposal,
          hard:body.hard,used:{turns:1},reserved:{turns:1},unknown:['micros'],
          steps:body.proposal.steps.map(({id,label,kind},i)=>({id,label,kind,
            member:'m'+(kind==='review' ? 2+Number(id.at(-1)) : kind==='work' ? i : 0),
            state:kind==='performance'?'running':kind==='work'?'done':'pending',attempt:1}))}
      }
      if (body?.action==='stop') {
        plan.run.steps.find(s=>s.id===body.step).state='stopped'
        plan.run.status='waiting'
        plan.run.reason='加测已停止。'
      }
      if (body?.action==='resume') {
        plan.run.status='completed'
        plan.run.reason='已经交回。'
        for (const step of plan.run.steps) step.state='done'
        plan.run.result='限公开资料。尚未验证性能。'
      }
      return send({plan})
    }
    return route.fulfill({status:404})
  })
  try {
    await page.goto('http://localhost/chief/m/#v2?'+new URLSearchParams({scope,view:'workspace',workspace:'w'}))
    const {open,dialog,cmd,fit,field}=await createPlan(page,width)
    assert.equal(posts.length,1)
    assert.equal(posts[0].body.planFirst,true)
    await dialog.getByLabel('模型调用上限').fill('5')
    await dialog.getByText(/调用差 1 次/).waitFor()
    assert.ok(await cmd('检查并启用').isDisabled())
    await dialog.getByLabel('模型调用上限').fill('6')
    assert.ok(await cmd('检查并启用').isDisabled(),'内部重试不透明时无法保证六次调用硬上限')
    await dialog.getByLabel('模型调用上限').fill('')
    const replay=dialog.getByText('复制步骤或回放 DSH 提案')
    await replay.click()
    const altered=JSON.parse(await dialog.getByLabel('当前步骤（保留输入版本）').inputValue())
    altered.steps[0].stop='跳过核对'
    await dialog.getByLabel('计划 JSON（清空恢复试算）').fill(JSON.stringify(altered))
    assert.ok(await cmd('检查并启用').isDisabled(),'试算不能绕过已授权的停止条件')
    await cmd('清除提案，按当前范围重新试算').click()
    await replay.click()
    await dialog.getByRole('combobox',{name:'性能加测'}).selectOption('pending')
    await dialog.getByText('发现风险后再安排').waitFor()
    await dialog.getByRole('combobox',{name:'性能加测'}).selectOption('risk')
    const file=dialog.getByLabel('项目根目录下的测试文件')
    await file.fill('../perf.js')
    assert.equal(await dialog.getByRole('checkbox').count(),0)
    await file.fill('perf.js')
    await dialog.getByRole('checkbox').check()
    await file.fill('perf.test.mjs')
    assert.equal(await dialog.getByRole('checkbox').isChecked(),false,'改文件名须重新确认')
    await dialog.getByRole('checkbox').check()
    await fit()
    await cmd('检查并启用').click()
    await cmd('确认启用分工').waitFor()
    assert.equal(posts.length,1,'检查分工时不派活')
    await cmd('返回编辑').click()
    await cmd('让 DSH 提议分工（用 1 回合）').click()
    await dialog.getByText(/已取得 DSH 提案/).waitFor()
    assert.equal(posts[1].body.action,'propose')
    assert.equal(posts[1].body.allowPerformance,undefined)
    await cmd('检查并启用').click()
    await cmd('确认启用分工').click()
    const perf=dialog.locator('[data-plan-step="perf"]')
    const stop=button(perf,'停止这一步')
    await stop.waitFor()
    await page.waitForFunction(()=>document.activeElement?.hasAttribute('data-plan-status'))
    assert.equal(posts[2].body.action,'start')
    assert.equal(posts[2].body.hard.turns,7)
    assert.equal(posts[2].body.allowPerformance,true)
    assert.equal(posts[2].body.performanceFile,'perf.test.mjs')
    await fit()
    await stop.click()
    await button(perf,'取消').click()
    assert.equal(posts.length,3)
    await stop.click()
    await button(perf,'确认停止').click()
    await dialog.getByText('加测已停止。').waitFor()
    assert.equal(posts[3].body.action,'stop')
    assert.equal(posts[3].body.attempt,1)
    assert.equal(posts[3].body.step,'perf')
    assert.equal(posts[3].body.expectedVersion,1)
    await cmd('调整范围与预算').click()
    await field.fill('只分析技术')
    plan.input='input2'
    await cmd('刷新输入和成员状态').click()
    await cmd('保留草稿并按新版试算').waitFor()
    assert.equal(await field.inputValue(),'只分析技术')
    assert.equal(await cmd('检查调整').count(),0)
    await cmd('保留草稿并按新版试算').click()
    await dialog.getByRole('combobox',{name:'性能加测'}).selectOption('none')
    await cmd('检查调整').click()
    await cmd('确认调整并执行').click()
    await dialog.getByText(/第 2 版/).waitFor()
    assert.equal(posts[4].body.action,'revise')
    assert.equal(posts[4].body.input,'input2')
    assert.equal(posts[4].body.allowPerformance,undefined)
    assert.equal(posts[4].body.performanceFile,undefined)
    plan.run.status='waiting'
    await cmd('刷新输入和成员状态').click()
    await cmd('继续办理').click()
    await dialog.getByText('限公开资料。尚未验证性能。').waitFor()
    assert.equal(posts[5].body.expectedVersion,2)
    assert.equal(posts[5].body.action,'resume')
    assert.equal(new Set(posts.map(p=>p.body.requestId)).size,6)
    assert.ok(posts.every(p=>p.body.requestId))
    await fit()
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    assert.ok(await open.evaluate(node=>node===document.activeElement))
    assert.deepEqual(errors,[])
    console.log(width+'px OK')
  } finally { await page.close() }
}

async function verifyHost() {
  assert.ok(process.env.CHIEF_ACCEPTANCE_PACKAGE,'请指定安装包 CHIEF_ACCEPTANCE_PACKAGE')
  const candidate=resolve(process.env.CHIEF_ACCEPTANCE_PACKAGE)
  const sha256=createHash('sha256').update(readFileSync(candidate)).digest('hex')
  const home=mkdtempSync(join(tmpdir(),'chief-plan-browser-'))
  process.once('exit',()=>rmSync(home,{recursive:true,force:true}))
  process.env.HOME=home
  for (const key of Object.keys(process.env)) {
    if (/^(?:CHIEF_|CODEX_|CLAUDE|ANTHROPIC_|DSH_HOME$|GH_TOKEN$|GITHUB_TOKEN$|.*_API_KEY$)/.test(key)) delete process.env[key]
  }
  process.env.CHIEF_ACCEPTANCE_BASE=join(home,'tools')
  const {acceptanceHost}=await import('./acceptance-host.mjs')
  const {createPlanWorkspace,stagePlan}=await import('./workspace-plan-acceptance.mjs')
  const host=await acceptanceHost({candidate,mobile:true,probe:'workspace-plan-acceptance.mjs',startupTimeout:120_000})
  try {
    await host.start()
    const scope=(await host.api('/v2/bootstrap')).scope
    const api=(path,body)=>host.api('/v2'+path+'?'+new URLSearchParams({scope}),body && {requestId:randomUUID(),...body})
    const workspace=await createPlanWorkspace(api)
    const password=randomUUID()
    await host.api('/settings/password',{password})
    for (const [width,height] of sizes) {
      stagePlan(host.home,workspace)
      const mobile=width<960
      const page=await browser.newPage({viewport:{width,height},locale:'zh-CN',isMobile:mobile,hasTouch:mobile})
      const actions=[],errors=[]
      page.on('pageerror',e=>errors.push(e.message))
      page.on('request',req=>{
        if (req.method()!=='POST' || !/\/orders(\/[^/]+\/plan)?$/.test(new URL(req.url()).pathname)) return
        const body=req.postDataJSON()
        actions.push(body.action ?? (body.planFirst?'planFirst':'legacy'))
      })
      try {
        if (!mobile) await signIn(page,host)
        else {
          await page.goto(host.mobileBase)
          await page.getByLabel('密码').fill(password)
          await button(page,'进入').click()
          await page.getByRole('heading',{name:'今天',exact:true}).waitFor()
        }
        await page.goto((mobile?host.mobileBase:host.base)+'/#v2?'+new URLSearchParams({scope,view:'workspace',workspace}))
        const {dialog,cmd,fit}=await createPlan(page,width)
        const turns=dialog.getByLabel('可用回合上限')
        await turns.fill('5')
        await dialog.getByText(/回合差 1 次/).waitFor()
        assert.ok(await cmd('检查并启用').isDisabled())
        await turns.fill(mobile?'6':'7')
        if (!mobile) {
          await cmd('让 DSH 提议分工（用 1 回合）').click()
          await dialog.getByText(/已取得 DSH 提案/).waitFor()
        }
        await cmd('检查并启用').click()
        await cmd('确认启用分工').click()
        await dialog.getByText('计划执行结束',{exact:true}).waitFor({timeout:45000})
        const result=await dialog.locator('.v2-plan-result').innerText()
        for (const topic of ['技术','产品','生态']) assert.ok(result.includes(topic+'验证通过。'))
        assert.deepEqual(actions,mobile?['planFirst','start']:['planFirst','propose','start'])
        assert.equal(await dialog.locator('[data-plan-step]').count(),6)
        assert.deepEqual(errors,[])
        await fit()
        console.log('PASS DSH '+width+'px')
      } finally { await page.close() }
    }
    console.log(JSON.stringify({sha256,passed:sizes.length}))
  } finally { await host.dispose() }
}

try {
  if (hostMode) await verifyHost()
  else for (const size of sizes) await verify(...size)
} finally { await browser.close() }
