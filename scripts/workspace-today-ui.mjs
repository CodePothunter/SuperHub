/** Synthetic, local-only browser benchmark. Optionally point CHIEF_BASELINE_LIB_DIR to an older built lib. */
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'

const {chromium} = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)
const browser = await chromium.launch({headless:true,...process.env.CHIEF_CHROMIUM_PATH && {executablePath:process.env.CHIEF_CHROMIUM_PATH}})
const scope = 'synthetic-today'
const at = '2026-11-25T08:00:00Z'
const place = {workspaceId:'design', workspaceName:'设计审查', sessionId:'draft', orderId:'blog',orderTitle:'技术博客'}
const question = {...place,id:'recipient',messageId:'g-12', question:'报告给哪一组同事使用？', sessionTitle:'报告草案',at,canContinue:true}
const approval = (id,minutes,workOrderId=place.orderId) => ({...place,id,workOrderId,turnId:id,tool:'codex',command:'生成文件 ' + id,
  cwd:'/',reason:'生成图表',sessionTitle:'报告草案',traceId:'initial',requestedAt:new Date().toISOString(),
  expiresAt:new Date(Date.now()+minutes*60_000).toISOString()})
const old = {...place,id:'first',at,title:'技术博客稿',version:'a',delivery:1,read:true,kind:'report',attachments:[],supersededBy:'second'}
const progress = Array.from({length:10}, (_,i) => ({...place,id:'progress'+i,at,title:'中间回报 '+i,version:String(i),read:false,kind:'partial',attachments:[]}))
const before = '研究结论待核实。', after = '研究结论还缺一条来源。'
const request = '补充可核查的来源。'

async function exercise(width,height,baseline) {
  const page = await browser.newPage({viewport:{width,height},isMobile:width<700,hasTouch:width<700})
  page.setDefaultTimeout(6000)
  const errors = [], posts = []
  page.on('pageerror',error => errors.push(error.message))
  const latest = {...place,id:'second',at,title:'技术博客稿',version:'b',delivery:2,read:false,kind:'report',
    attachments:[],previous:'first',messageId:'g-9',canRevise:true,preview:after}
  let stale = false, answered = false, denied = false, replay = false
  const reportRows = Array.from({length:4},(_,i)=>({...place,orderId:'review'+i,orderTitle:'验收稿 '+i,
    sessionId:'report'+i,id:'final'+i,at,title:'报告 '+i,version:'v'+i,delivery:1,read:false,kind:'report',attachments:[],
    preview:'结论 '+i+'。仅限测试环境。'}))
  const matrix = () => ({
    orders:[{...place,status:'active',progressCount:6,traceId:'initial'},
      ...reportRows.map(row=>({...row,status:'waiting',traceId:'initial'})),
      ...[1,2,3].map(i=>({...place,orderId:'active'+i,orderTitle:'自行推进 '+i,status:'active',traceId:'initial'}))],
    items:[...progress.slice(0,6),...reportRows],
  })
  let approvals = [approval('1',120),approval('2',2)]
  const intercept = async route => {
    const req = route.request(), url = new URL(req.url())
    const send = body => route.fulfill({json:{scope,...body}})
    const path = url.pathname.replace('/chief/api','')
    if (path.startsWith('/chief/m/')) {
      const name = path.split('/').at(-1) || 'index.html'
      if (!['index.html','app.js','page.css','icon.svg','manifest.webmanifest'].includes(name)) return route.abort()
      return route.fulfill({path:join(baseline ? process.env.CHIEF_BASELINE_LIB_DIR : process.env.CHIEF_LIB_DIR ?? 'lib','mobile',name)})
    }
    if (path === '/v2/bootstrap') return send({configure:false,build:'dev'})
    if (url.searchParams.get('scope') !== scope) return route.fulfill({status:409})
    if (req.method() === 'POST') posts.push({path,body:req.postDataJSON()})
    if (replay && path==='/v2/notices') return send(matrix())
    if (replay) for (const row of reportRows) {
      if (path==='/v2/notices/'+row.id) return send({notice:row,text:row.preview})
      if (path==='/v2/notices/'+row.id+'/read') {row.read=true;return send({notice:row})}
    }
    switch (path) {
      case '/v2/workspaces': return send({workspaces:[{id:'design',name:'设计审查',createdAt:at,goal:'',owner:'我'}]})
      case '/v2/history': return send({total:0,available:0,items:[],counts:{room:0,person:0,commitment:0,line:0,meeting:0,project:0,goal:0,document:0}})
      case '/v2/approvals': return denied ? route.fulfill({status:403,json:{error:'已撤回访问权限'}}) : send({approvals})
      case '/v2/workspaces/design/orders/blog/approvals/1':
      case '/v2/workspaces/design/orders/blog/approvals/2':
        approvals = approvals.filter(row=>row.id!==path.split('/').at(-1))
        return send({decided:true,order:{id:'blog',workspaceId:'design',sessionId:'draft',title:'技术博客',owner:'我',
          promise:'提交报告',boundary:'',createdAt:at,status:'active',generation:1,remainingTurns:5}})
      case '/chat/unread': return send({unread:0})
      case '/v2/owner-actions': return send({items:answered ? [] : [question]})
      case '/v2/owner-actions/recipient/reply': answered=true; return send({ok:true})
      case '/v2/notices': return send({orders:[{...place,status:'waiting',traceId:'initial'}],items:[latest,...progress,old],total:12,unread:latest.read ? 10 : 11})
      case '/v2/notices/first': return send({notice:old,text:before})
      case '/v2/notices/second': return send({notice:latest,text:after})
      case '/v2/notices/second/changes': return send({incomplete:false,changes:[{type:'段落',label:'成员填写的文档标题',documentIndex:1,paragraph:1,before,after}]})
      case '/v2/notices/second/read': latest.read=true; return send({notice:latest})
      case '/v2/notices/second/revise':
        if (stale) {
          latest.supersededBy = 'third'
          delete latest.canRevise
          return route.fulfill({status:409,json:{error:'已有更新版本，请刷新'}})
        }
        return send({notice:latest})
      default: return route.fulfill({status:404})
    }
  }
  await page.route('**/*',intercept)
  try {
    await page.goto('http://localhost/chief/m/')
    const button = name => page.getByRole('button',{name,exact:typeof name === 'string'})
    const card = page.locator('[data-today-order="blog"]')
    const field = page.getByRole('textbox',{name:'修改要求'})
    const open = baseline ? button(/技术博客稿 · 第 2 版/) : button('查看修改')
    await open.waitFor()
    const choice = id => card.locator('[data-approval-id="'+id+'"]')
    const visibleChoice = async id => {
      const row = choice(id)
      assert.ok(await row.isVisible(),width+'px 审批 '+id+' 未经展开即应可见')
      assert.ok(await row.isEnabled())
      assert.ok(await row.evaluate(node=>!node.closest('details:not([open])')))
      await row.click({trial:true})
    }
    const inViewport = async id => {
      const visible = await choice(id).evaluate(node=>{
        const r=node.getBoundingClientRect()
        const viewport = node.closest('.v2-page').getBoundingClientRect()
        return r.top>=viewport.top && r.bottom<=viewport.bottom && r.left>=viewport.left && r.right<=viewport.right &&
          node.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))
      })
      assert.ok(visible,width+'px 审批 '+id+' 应无需滚动即可点击')
    }
    if (!baseline) {
      await choice('2').waitFor({state:'attached'})
      await inViewport('2')
      await visibleChoice('2')
      assert.equal(await card.locator('[data-approval-id], [data-owner-action-id]').first().getAttribute('data-approval-id'),'2')
      assert.match(await choice('2').innerText(),/过期|失效/)
      assert.deepEqual(posts,[])

      // Move this card and its two approvals while the owner is typing.
      await card.getByRole('button',{name:'答复',exact:true}).click()
      const reply = card.getByRole('textbox',{name:'答复这件事'})
      await reply.fill('未发送的答复')
      // Restoring the same request after refresh must recover only its draft.
      if (width===390) {
        await page.reload()
        await card.getByRole('button',{name:'继续编辑答复',exact:true}).click()
        await reply.waitFor()
        assert.equal(await reply.inputValue(),'未发送的答复')
      }
      const order = ids => page.waitForFunction(expected=>Array.from(document.querySelectorAll('[data-approval-id]'),
        node=>node.dataset.approvalId).join(',')===expected,ids,{timeout:15000})
      const selected = approvals[1]
      approvals = [selected,approval('3',1,'another'),approval('1',1.5)]
      await order('3,1,2')
      assert.equal(await reply.inputValue(),'未发送的答复')
      assert.ok(await reply.evaluate(node=>node===document.activeElement))
      await visibleChoice('1')
      await visibleChoice('2')
      await choice('2').click()
      const dialog = page.getByRole('dialog',{name:'技术博客'})
      const command = dialog.getByLabel('命令全文')
      const focused = async locator => assert.ok(await locator.evaluate(node=>node===document.activeElement))
      const today = page.getByRole('region',{name:'今天的事项'})
      await command.waitFor()
      await page.keyboard.press('Escape')
      await dialog.waitFor({state:'detached'})
      await focused(choice('2'))
      await choice('2').click()
      assert.equal(await command.textContent(),'生成文件 2')
      approvals = [approval('1',3),selected]
      await order('2,1')
      assert.equal(await command.textContent(),'生成文件 2')
      assert.deepEqual(posts,[])
      const allow = width===390
      await dialog.getByRole('button',{name:allow?'批准':'拒绝',exact:true}).click()
      await order('1')
      await dialog.waitFor({state:'detached'})
      await focused(today)
      assert.deepEqual(posts.map(row=>row.path),['/v2/workspaces/design/orders/blog/approvals/2'])
      assert.equal(posts[0].body.allow,allow)
      assert.equal(posts[0].body.expectedTraceId,'initial')
      assert.equal(await reply.inputValue(),'未发送的答复')
      await choice('1').click()
      assert.equal(await command.textContent(),'生成文件 1')
      // A withdrawn request must not be replaced by an actionable new command in the open dialog.
      await dialog.getByRole('button',{name:'批准',exact:true}).focus()
      approvals = [approval('4',2)]
      await order('4')
      await dialog.waitFor({state:'detached'})
      await focused(today)
      if (width===390) {
        await choice('4').click()
        await command.waitFor()
        // The same id with different command text is a different review.
        approvals = [{...approvals[0],command:'更新后的命令'}]
        await dialog.waitFor({state:'detached',timeout:12000})
        await focused(today)
        await choice('4').click()
        assert.equal(await command.textContent(),'更新后的命令')
        denied = true
        const blocked = page.getByRole('heading',{name:'工作区暂不可读'})
        await blocked.waitFor({timeout:12000})
        await focused(blocked)
        assert.equal(await dialog.count(),0)
        assert.equal(await page.locator('[data-approval-id]').count(),0)
        denied = false
      }
      assert.equal(posts.length,1)
      posts.length = 0
      approvals = [approval('0',-1),approval('1',3),approval('2',2)]
      await page.reload()
      await open.waitFor()
      await order('2,1,0')
      assert.ok(await choice('0').isDisabled())
      await inViewport('2')
      await inViewport('1')
      approvals = approvals.filter(row=>row.id!=='0')
      await order('2,1')
    }
    const start = performance.now()
    let steps = 0
    const click = async item => { await item.click(); steps++ }
    await button(/报告给哪一组同事使用/).scrollIntoViewIfNeeded()
    await click(open)
    if (baseline) {
      await page.getByText(after,{exact:true}).waitFor()
      await click(button('查看上一版'))
      await page.getByText(before,{exact:true}).waitFor()
      await click(button('查看下一版'))
      await click(button('继续修改'))
    } else {
      const comparison = page.getByRole('region',{name:'版本变化'})
      await comparison.getByText(before,{exact:false}).waitFor()
      await comparison.getByText(after,{exact:false}).waitFor()
      await click(button('只补这一项'))
    }
    await field.fill((baseline ? '只修改第 2 版中的「交付摘要 · 第 1 段」，其余附件沿用。要求：' : '') + request)
    steps++
    await click(button('交回原工单'))
    await page.getByText('已把修改要求交回原工单。').waitFor()
    const elapsed = Math.round(performance.now() - start)
    assert.deepEqual(posts.map(row=>row.path),['/v2/notices/second/read','/v2/notices/second/revise'])
    assert.ok(posts[1].body.requestId && posts[1].body.text.includes('第 1 段') && posts[1].body.text.endsWith(request))
    if (!baseline) {
      assert.ok(posts[1].body.text.includes('第 1 个附件') && !posts[1].body.text.includes('成员填写'))
      await page.locator('.v2-document-back').click()
      await card.waitFor()
      assert.equal(await card.count(),1)
      assert.equal(await card.locator('[data-owner-action-id]').count(),1)
      assert.deepEqual(await card.locator('[data-approval-id]').evaluateAll(list=>list.map(node=>node.dataset.approvalId)),['2','1'])
      await card.getByText('其他回报（10）').click()
      assert.equal(await card.getByRole('button',{name:/中间回报/}).count(),10)
      await open.evaluate(node=>node.scrollIntoView({block:'center'}))
      const top = await page.locator('.v2-page').evaluate(node=>node.scrollTop)
      await open.click()
      await button('只补这一项').click()
      await field.fill('草稿')
      await page.locator('.v2-document-back').click()
      await open.waitFor()
      assert.equal(await page.locator('.v2-page').evaluate(node=>node.scrollTop),top)
      await open.click()
      await button('只补这一项').click()
      assert.equal(await field.inputValue(),'草稿')
      stale = true
      await button('交回原工单').click()
      await page.getByText('已有更新版本，请刷新').waitFor()
      await button(/重试|重新读取/).click()
      await button('查看下一版').waitFor()
      assert.equal(await page.getByRole('textbox',{name:'未发送的修改草稿'}).inputValue(),'草稿')
      assert.equal(await page.getByRole('region',{name:'版本变化'}).count(),0)
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
      if (width === 1440) {
        await page.locator('.v2-document-back').click()
        const item = card.locator('[data-owner-action-id="recipient"]')
        await item.waitFor()
        const phone = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true})
        await phone.route('**/*',intercept)
        await phone.goto('http://localhost/chief/m/')
        await phone.getByRole('button',{name:'答复',exact:true}).click()
        await phone.getByRole('textbox',{name:'答复这件事'}).fill('给核对组')
        await phone.getByRole('button',{name:'发送答复'}).click()
        await item.waitFor({state:'detached',timeout:12000})
        assert.equal(posts.at(-1).path,'/v2/owner-actions/recipient/reply')
        assert.equal(posts.at(-1).body.text,'给核对组')
        assert.equal(await card.locator('[data-approval-id]').count(),2)
        await phone.close()

        // All receipts remain independent after a page refresh and a decision.
        replay=true
        posts.length=0
        await page.reload()
        await choice('2').waitFor()
        await visibleChoice('2')
        await visibleChoice('1')
        const rows=category=>page.locator('[data-today-category="'+category+'"]')
        await rows('review').first().waitFor()
        assert.equal(await rows('review').count(),4)
        assert.equal(await rows('active').count(),3)
        assert.equal(await rows('decide').count(),1)
        await card.getByText(/阶段回报 6 条/).waitFor()
        for (const [i,row] of reportRows.entries()) {
          const current=page.locator('[data-today-order="'+row.orderId+'"]')
          await current.getByText(row.preview,{exact:true}).waitFor()
          await current.getByRole('button',{name:'前往验收'}).waitFor()
          await current.getByRole('button',{name:'查看成果'}).click()
          await page.locator('.v2-document-back').click()
          assert.equal(posts.at(-1).path,'/v2/notices/'+row.id+'/read')
          assert.equal(reportRows.filter(item=>item.read).length,i+1)
        }
        await choice('2').click()
        await page.getByRole('dialog',{name:'技术博客'}).getByRole('button',{name:'批准',exact:true}).click()
        await choice('2').waitFor({state:'detached'})
        await visibleChoice('1')
        assert.equal(await rows('review').count(),4)
        assert.equal(posts.length,5)
        assert.equal(posts.at(-1).body.allow,true)
        assert.equal(posts.at(-1).path,'/v2/workspaces/design/orders/blog/approvals/2')
        await choice('1').click()
        await page.getByRole('dialog',{name:'技术博客'}).getByRole('button',{name:'拒绝',exact:true}).click()
        await choice('1').waitFor({state:'detached'})
        assert.equal(await rows('review').count(),4)
        assert.equal(posts.length,6)
        assert.equal(posts.at(-1).body.allow,false)
        assert.equal(posts.at(-1).path,'/v2/workspaces/design/orders/blog/approvals/1')
      }
    }
    assert.deepEqual(errors,[])
    console.log(`PASS ${width}px · ${baseline?'baseline':'today'} · ${steps} actions · ${elapsed} ms`)
  } finally {await page.close()}
}
try {
  for (const [width,height] of [[1440,900],[390,844],[320,568]]) {
    if (process.env.CHIEF_BASELINE_LIB_DIR) await exercise(width,height,true)
    await exercise(width,height,false)
  }
} finally { await browser.close() }
