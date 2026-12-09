/** A failed or expired connection must never be presented as an empty brain. */
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
const scope = 'workspace-connection-fixture'
const workspace = { id:'w1', name:'保留的工作区', goal:'找回上一次保存的工作', owner:'我', createdAt:'2026-01-01T00:00:00Z' }
const library = {scope,total:0,available:0,items:[],counts:{room:0,person:0,commitment:0,line:0,meeting:0,project:0,goal:0,document:0}}
const {chromium}=await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)

async function checkProfileReview(browser, base) {
 const page = await browser.newPage({viewport:{width:390,height:844}, colorScheme:'dark'})
 try {
  const id = 'profile-' + 'e'.repeat(64)
  const path = '/v2/profile/imports/' + id
  const itemId = 'item-' + 'a'.repeat(32)
  const where = '关于我 · 身体健康'
  const paragraph = '跑步时我会留意腿部的感受。'
  const addition = '这周长跑后，我的腿有些酸痛。'
  const latest = paragraph + '我会在训练当天做记录。'
  const ownerEdit = latest + '本周长跑后我有过酸痛。'
  const covered = {id:'item-' + 'b'.repeat(32),version:1,category:'person',sourceType:'connector',confidential:false,status:'covered',targets:[],
   text:'还清了上次借款。', quote:'上次的借款已经结清了。', proposal:{kind:'covered',label:'小舟 · 往来',before:'五月六日已归还借款。'}}
  let item = {id:itemId,version:1,category:'stage',sourceType:'connector',confidential:false,status:'pending',text:paragraph + addition,
   quote:'我这周长跑后腿部有些酸。',targets:[{id:'old',label:where,version:'1'.repeat(64),current:paragraph}],
   proposal:{kind:'revise',label:where,targetId:'old',before:paragraph}}
  const writes = []
  await page.route(/\/chief\/api\/v2\/profile\/imports(?:\/|\?)/, async route => {
   const request = route.request(), url = new URL(request.url())
   assert.equal(url.searchParams.get('scope'),scope)
   const reply = json => route.fulfill({json})
   if (request.method() === 'GET') {
    if (url.pathname.endsWith('/v2/profile/imports')) return reply({scope,imports:[]})
    assert.ok(url.pathname.endsWith(path))
    const pending = item.status === 'pending' ? 1 : 0
    return reply({scope,record:{id,source:'练习手记',at:workspace.createdAt,status:pending ? 'review' : 'processed',
     pending,total:2,text:item.quote + '\n' + covered.quote,items:[item,covered]}})
   }
   const body = request.postDataJSON()
   if (url.pathname.endsWith(path + '/retry')) {
    item = {...item,version:2,text:latest + addition,targets:[{id:'revised',label:where,version:'2'.repeat(64),current:latest}],
     proposal:{kind:'revise',label:where,targetId:'revised',before:latest}}
    return reply({scope,importId:id,status:'review'})
   }
   assert.ok(url.pathname.endsWith(path + '/items/' + itemId))
   writes.push(body)
   if (writes.length === 1) {
    item = {...item,proposal:{...item.proposal,stale:true},targets:[{...item.targets[0],current:latest,version:'2'.repeat(64)}]}
    return route.fulfill({status:409,json:{error:'资料已更新，请重新核对。'}})
   }
   const saved = {targetId:body.targetId,label:where,text:body.text}
   item = {...item,version:3,status:'saved',saved}
   return reply({scope,importId:id,itemId,status:'saved',version:3,saved})
  })
  await page.goto(base + '/mounted/chief/m/#v2?' + new URLSearchParams({scope,view:'profile',item:id}))
  const card = page.getByRole('article',{name:where})
  await card.getByText(paragraph,{exact:true}).waitFor()
  await card.getByText(paragraph + addition,{exact:true}).waitFor()
  const coveredGroup = page.locator('summary').filter({hasText:'资料中已有（1）'})
  await coveredGroup.focus()
  await page.keyboard.press('Enter')
  const existing = page.getByRole('article',{name:'小舟 · 往来'})
  await existing.getByText(covered.proposal.before,{exact:true}).waitFor()
  assert.equal(await existing.getByRole('button').count(),0)
  assert.equal(await page.getByRole('region',{name:'核对条目'}).getByRole('article').count(),1)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  await card.getByRole('button',{name:'修改',exact:true}).click()
  const draft = card.getByLabel('确认后的文字')
  await draft.fill(ownerEdit)
  const save = card.getByRole('button',{name:'保存',exact:true})
  await save.click()
  await card.getByText('目标资料已经更新。',{exact:false}).waitFor()
  assert.equal(await save.isDisabled(),true)
  assert.equal(await draft.inputValue(),ownerEdit)
  await page.getByRole('button',{name:'重新整理待核对项'}).click()
  await card.getByText(latest + addition,{exact:true}).waitFor()
  assert.equal(await save.isDisabled(),true)
  assert.equal(await draft.inputValue(),ownerEdit)
  await card.getByRole('button',{name:'已核对现值'}).click()
  await save.click()
  await page.getByText('已保存到' + where,{exact:true}).waitFor()
  assert.deepEqual(writes.map(r => [r.text,r.targetId,r.expectedVersion,r.expectedTargetVersion]),[
   [ownerEdit,'old',1,'1'.repeat(64)], [ownerEdit,'revised',2,'2'.repeat(64)],
  ])
  assert.equal(await page.getByRole('region',{name:'核对条目'}).count(),0)
  console.log('PASS 手机核对资料的语义改写、已有事实、并发冲突、重整保留草稿与定稿版本')
 } finally { await page.close() }
}

let failure=''
const server=createServer((req,res)=>{
 const path=new URL(req.url,'http://local').pathname.replace(/^\/mounted/,'')
 if(path.startsWith('/chief/api/')){
  const endpoint=path.slice('/chief/api'.length)
  if(endpoint==='/v2/bootstrap'&&failure){
   res.writeHead(failure==='unauthorized'?401:failure==='offline'?503:200,{'content-type':failure==='html'?'text/html':'application/json'})
   const malformed={invalid:{},setup:{setup:null},configure:{scope,configure:'false',build:'dev'}}
   res.end(failure==='html'?'<html>Wrong host</html>':JSON.stringify(malformed[failure] ?? {error:failure==='unauthorized'?'未登录':'主机暂不可达'}));return
  }
  res.writeHead(200,{'content-type':'application/json'})
  const records={'/v2/bootstrap':{scope,configure:false,build:'dev'},'/v2/workspaces':{scope,workspaces:[workspace]},'/v2/history':library,
    '/v2/notices':{scope,items:[],unread:0,total:0},'/chat/unread':{scope,unread:0},'/v2/approvals':{scope,approvals:[],acceptances:[]},
    '/v2/owner-actions':{scope,items:[]},'/v2/library/markers':{scope,items:[],candidates:0}}
  res.end(JSON.stringify(records[endpoint]??{}));return
 }
 const name=path.endsWith('/')?'index.html':path.split('/').at(-1)
 if(!['index.html','app.js','page.css','icon.svg','manifest.webmanifest'].includes(name)){res.writeHead(404);res.end();return}
 res.writeHead(200,{'content-type':name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'text/html'})
 res.end(readFileSync(join(process.env.CHIEF_LIB_DIR ?? 'lib','mobile',name)))
})
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
const browser=await chromium.launch({headless:true,...process.env.CHIEF_CHROMIUM_PATH?{executablePath:process.env.CHIEF_CHROMIUM_PATH}:{}})
try{
 const page=await browser.newPage({viewport:{width:1440,height:900}}),base=`http://127.0.0.1:${server.address().port}`
 const errors=[];page.on('pageerror',error=>errors.push(error.message))
 for(const kind of ['unauthorized','html','invalid','setup','configure']){
  failure=kind
  await page.goto(base+'/')
  await page.getByRole('heading',{name:'工作区连接中断'}).waitFor()
  assert.equal(await page.getByRole('heading',{name:'今天',exact:true}).count(),0,'failed initial load must not show an empty board')
  if(kind==='unauthorized') await page.getByText('登录连接已失效，请重新连接 DSH',{exact:true}).waitFor()
  failure='';await page.getByRole('button',{name:'重新连接',exact:true}).click()
  await page.getByRole('heading',{name:'今天',exact:true}).waitFor()
  await page.getByRole('button',{name:/保留的工作区/}).waitFor({timeout:6000}).catch(async error=>{
   throw new Error(`恢复连接后缺少工作区（${kind}）：${await page.locator('main').innerText()} ${errors.join(' ')}`,{cause:error})
  })
 }
 const card=page.getByRole('button',{name:/保留的工作区/})
 const text=await card.innerText()
 failure='offline';await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')))
 await page.locator('.chief-connection-banner').waitFor({state:'visible'})
 assert.equal(await card.innerText(),text,'transient failure retains the previous workspace')
 assert.equal(await page.getByRole('heading',{name:'今天',exact:true}).count(),1)
 failure='';await page.locator('.chief-connection-banner').getByRole('button',{name:'重试连接'}).click()
 await page.locator('.chief-connection-banner').waitFor({state:'hidden'})
 await page.goto(base+'/mounted/chief/m/')
 await page.getByRole('heading',{name:'今天',exact:true}).waitFor()
 await card.waitFor()
 const legacyId='T-0011'
 const importId='profile-'+'a'.repeat(64)
 const note='我偏好先核对原文里的日期'
 const profile={scope,record:{id:importId,source:'Claude',at:workspace.createdAt,status:'review',pending:1,total:1,text:note+' [记忆]',
  items:[{id:'item-'+'b'.repeat(32),version:1,category:'preferences',text:note,quote:note+' [记忆]',
   sourceType:'memory',confidential:false,status:'pending',targets:[{id:'me',label:'关于我',version:0}]}]}}
 const apiPaths=[], recordScopes=[]
 await page.route('**/chief/api/**',async route=>{
  const url=new URL(route.request().url()),path=decodeURIComponent(url.pathname).split('/chief/api').at(-1)
  apiPaths.push(path)
  if(path==='/v2/profile/imports' || path==='/v2/profile/imports/'+importId){
   recordScopes.push(url.searchParams.get('scope'))
   return route.fulfill({json:path.endsWith('/'+importId) ? profile : {scope,imports:[]}})
  }
  return route.continue()
 })
 await page.goto(base+'/mounted/chief/m/#v2?'+new URLSearchParams({scope,view:'history',item:'ticket:'+legacyId}))
 await page.getByText(/这张工单已不可用/).waitFor()
 assert.equal(await page.getByRole('button',{name:'原工单操作'}).count(),0)
 assert.ok(!apiPaths.some(path=>/^\/(?:tickets|v2\/orders\/resolve)(?:\/|$)/.test(path)))
 await page.goto(base+'/mounted/chief/m/#v2?'+new URLSearchParams({scope,view:'profile',item:importId}))
 await page.getByRole('heading',{name:'核对资料',exact:true}).waitFor()
 await page.getByText(note,{exact:true}).first().waitFor()
 assert.ok(recordScopes.length>0 && recordScopes.every(seen=>seen===scope),'profile requests retain owner scope on a mounted base')
 await checkProfileReview(browser,base)
 const key=`superhub-v2:draft:${scope}:profile:${importId}`
 await page.evaluate(({key,note})=>sessionStorage.setItem(key,note),{key,note})
 assert.equal(await page.evaluate(note=>Object.values(localStorage).some(text=>text.includes(note)),note),false)
 await page.evaluate(()=>sessionStorage.setItem('superhub-v2:draft:other-owner:notes:sample','other'))
 failure='unauthorized';await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')))
 await page.getByText('登录连接已失效，请重新连接 DSH',{exact:true}).waitFor()
 assert.equal(await card.count(),0,'an expired owner login clears the last workspace')
 assert.equal(await page.getByText(note,{exact:true}).count(),0,'an expired owner login clears private profile data')
 assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),key),null,'revoking the owner removes private drafts')
 assert.equal(await page.evaluate(()=>sessionStorage.getItem('superhub-v2:draft:other-owner:notes:sample')),'other')
 assert.deepEqual(errors,[])
 console.log('PASS expired login, invalid responses, recovery, retired links, scoped profile routing and revocation')
}finally{await browser.close();await new Promise(resolve=>server.close(resolve))}
