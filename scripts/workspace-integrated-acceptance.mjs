/** #78. A disposable DSH web host, synthetic owner, fixed model streams.
 * This file is also copied into the host as the model plugin. Keep its imports
 * built-in only. The probe observes requests and never edits application state.
 */
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {appendFileSync,copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'

const rule = '以后本项目的同类比较都列明报价日期'
const seed = '供应商答应周五下午三点给我报价。'
const amount = '供应商报价为 300 元。'
const wrong = '供应商报价为 999 元。'
const report = '工单回报\n[报告](报告.md)'
const probe = 'integrated-control.json', events = 'integrated-events.jsonl'
const read = file=>JSON.parse(readFileSync(file,'utf8'))
const audit = home=>{
  const file=join(home,events)
  return existsSync(file) ? readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)) : []
}
export const inject=['llm']
export function apply(ctx) { ctx.on('llm/stream',request=>reply(request)) }

async function fixed({messages,sessionId,tools,system}) {
  const home=process.env.DSH_HOME
  if (!existsSync(join(home,probe))) return '{}'
  const state=()=>read(join(home,probe))
  const {phase,checks,price}=state()
  process.env.CHIEF_WORKSPACE_CHECKS=checks ?? ''
  const prompts=messages.flatMap(message=>(message.content ?? []).map(part=>part.text ?? ''))
  const text=prompts.join('\n')
  const whole=(typeof system==='string'? system : JSON.stringify(system ?? ''))+'\n'+text
  function record(role,detail={}) {
    appendFileSync(join(home,events),JSON.stringify({phase,role,at:Date.now(),characters:whole.length,...detail})+'\n')
  }
  if (sessionId?.startsWith('chief-workspace-check-') || text.includes('只根据以下材料独立核查')) {
    const branch=text.includes('核查技术结论') ? 'technical' : 'numbers'
    const subjects=[...text.matchAll(/产品 ([ABCD]) 实测已通过。/g)].map(m=>m[1]).join('')
    const quote=subjects ? '产品 '+subjects[0]+' 实测已通过。' : amount
    record('independent',{branch,subjects,isolated:!tools?.length && !/技术核查答卷|数字核查答卷|父会话自评/.test(text),quoted:text.includes(quote)})
    if (phase==='timeout' && branch==='technical') await new Promise(()=>{})
    return JSON.stringify({verdict:'pass',falsifier:'原始记录与结论不一致',quote,
      observation:branch==='technical' ? '技术核查答卷' : '数字核查答卷'})
  }
  const input=prompts.findLast(s=>s.startsWith('{"turn":'))
  if (input) {
    const {turn,order,source,pending}=JSON.parse(input)
    if (turn==='owner' && pending?.length && ((phase==='recover' && source.text.includes('取消双审')) ||
      (['stale','abd'].includes(phase) && source.text.includes('重新提交报告.md')))) {
      record('answer')
      return JSON.stringify({kind:'continue',text:'请按主人刚确认的要求交回报告。',memberIds:['researcher'],resolved:pending.map(row=>row.id)})
    }
    if (turn!=='member') { record('other-turn'); return JSON.stringify({kind:'none'}) }
    if (price) {
      const {original,text,evidence,historical}=price
      const seq=source.seq
      record('coordinate',{sourceMatch:source.text===original,generation:order?.generation})
      return JSON.stringify({kind:'deliver',final:true,text,
        ...evidence && {resultEvidence:evidence.map(quote=>({seq,kind:'conclusion',quote}))},
        ...historical && {claimLinks:[{seq,kind:'historical',claim:text,context:historical}]}})
    }
    const bad=phase==='wrong-price' && !audit(home).some(row=>row.phase===phase && row.role==='coordinate')
    record('coordinate',{generation:order?.generation,wrong:bad,hasQuote:source.text.includes(amount),
      stale:!!source.attachments?.some(f=>f.excerpt?.includes('## D') && f.excerpt?.includes('(C.png)'))})
    if (phase==='seed') return JSON.stringify({kind:'wait',reason:'等待供应商报价。'})
    if (phase==='arrival') return JSON.stringify({kind:'deliver',final:true,text:amount})
    if (phase==='wrong-price') return JSON.stringify({kind:'deliver',final:true,text:bad ? wrong : amount,
      resultEvidence:[{seq:source.seq,kind:'conclusion',quote:amount}]})
    return JSON.stringify({kind:'deliver',final:true,text:source.text})
  }
  if (text.includes('"本轮成果"')) {
    record('accept',{both:text.includes('技术核查答卷') && text.includes('数字核查答卷')})
    // Freeze the actual post-review/pre-publication window, not the fake member.
    if (phase==='abc') await new Promise(()=>{})
    return JSON.stringify({verdict:'pass',message:'材料已齐。',gaps:[]})
  }
  const owner=prompts.findLast(s=>s.startsWith('{"text":') && s.includes('"phase":') && s.includes('"generation":'))
  if (owner) {
    const {text:quote,phase:step}=JSON.parse(owner)
    record('agreement',{step})
    return JSON.stringify({intent:step==='initial'?'supplement':'revise',quote,
      ...step==='initial' && quote.includes('报告.md') && {add:{names:['报告.md'],minFiles:1,images:0}}})
  }
  if (text.includes('你（研究员）')) {
    const retry=audit(home).some(row=>row.phase===phase && row.role==='member')
    record('member',{rule:whole.includes(rule),retry})
    if (price) return price.original
    if (phase==='seed') return seed
    if (phase==='arrival' || phase==='wrong-price') return amount
    if (phase.startsWith('practice')) return whole.includes(rule) ? '核对完成。\n报价日期：2026-11-01' : '已核对交付清单。'
    // The owner replaces C before the final review returns. Neither the old
    // publisher nor a member already triggered by that change can finish here.
    if (phase==='replace') await new Promise(()=>{})
    if (phase==='stale' && retry) {
      for (let i=0;i<400 && state().phase==='stale';i++) await sleep(100)
    }
    return report
  }
  record('other')
  return '{}'
}
async function* reply(request) {
  const text=await fixed(request)
  yield {type:'block-start',index:0,blockType:'text'}
  yield {type:'text-delta',index:0,text}
  yield {type:'block-end',index:0,block:{type:'text',text}}
  yield {type:'finish',reason:{kind:'stop'}}
}

async function run() {
  const empty=mkdtempSync(join(tmpdir(),'chief-fixed-home-'))
  process.once('exit',()=>rmSync(empty,{recursive:true,force:true}))
  process.env.HOME=empty
  process.env.CHIEF_ACCEPTANCE_BASE=join(empty,'tools')
  delete process.env.CHIEF_ACCEPTANCE_OWNER_HOMES
  const {acceptanceHost,until}=await import('./acceptance-host.mjs')
  assert.ok(process.env.CHIEF_ACCEPTANCE_PACKAGE,'请用 CHIEF_ACCEPTANCE_PACKAGE 指定待测的本地 tgz')
  const candidate=resolve(process.env.CHIEF_ACCEPTANCE_PACKAGE)
  const sha256=createHash('sha256').update(readFileSync(candidate)).digest('hex')
  const only=process.argv.slice(2)
  const review=only[0]==='review' && (await import('./workspace-fact-acceptance.mjs')).prepareReview(only.slice(1))
  if (review) {
    // The fixed probe needs no owner's credentials, debug dumps or workspace settings.
    for (const key of Object.keys(process.env)) {
      if (key!=='CHIEF_ACCEPTANCE_BASE' && /^(?:CHIEF_|CODEX_|CLAUDE|ANTHROPIC_|DSH_HOME$|GH_TOKEN$|GITHUB_TOKEN$|.*_API_KEY$)/.test(key)) delete process.env[key]
    }
  }
  const host=await acceptanceHost({candidate,probe:'workspace-integrated-acceptance.mjs',startupTimeout:120_000})
  const rows=[], calls=()=>audit(host.home)
  const seen=(phase,role)=>calls().filter(c=>c.phase===phase && c.role===role)
  let checks='',scope,base,current,lastOrder
  function stage(phase,price) {
    const file=join(host.home,probe)
    writeFileSync(file+'.tmp',JSON.stringify({phase,checks,price}),{mode:0o600})
    renameSync(file+'.tmp',file)
  }
  const api=(path,data)=>host.api('/v2'+path+(path.includes('?')?'&':'?')+new URLSearchParams({scope}),
    data && {requestId:randomUUID(),...data})
  const live=async job=>(await api(base)).orders.find(row=>row.id===job.id)
  const action=async job=>(await api('/owner-actions')).items.find(row=>row.orderId===job.id)
  const say=(job,text)=>api(base+'/sessions/'+job.sessionId+'/messages',{workOrderId:job.id,text:'@研究员 '+text})
  const reports=async job=>{
    const rows=[]
    let offset=0
    do {
      const page=await api('/notices?offset='+offset)
      rows.push(...page.items.filter(row=>row.orderId===job.id && row.kind==='report'))
      offset=page.nextOffset
    } while (offset!==undefined)
    return rows.sort((a,b)=>a.delivery-b.delivery)
  }
  const published=async (job,index=0,timeout=40_000)=>{
    current.expectedPublications++
    const row=await until(async()=>(await reports(job))[index],job.title+' 交付 '+(index+1),timeout)
    current.observedPublications++
    current.firstUsefulMs ??= Date.now()-current.started
    return row
  }
  const detail=row=>api('/notices/'+row.id)
  async function document(row) {
    const [ref]=row.attachments
    assert.ok(ref?.version,'缺少归档版本')
    const {attachment}=await api('/notices/'+row.id+'/attachments/'+ref.id)
    assert.equal(attachment.version,ref.version)
    return attachment
  }
  async function reboot() {
    await host.stop(true)
    await host.start()
    assert.equal((await host.api('/v2/bootstrap')).scope,scope)
    return ++current.restarts
  }
  async function space(title,enabled=false) {
    const {workspace}=await api('/workspaces',{name:title,goal:'仅使用本地合成资料'})
    base='/workspaces/'+workspace.id
    checks=enabled ? workspace.id : ''
    await api(base+'/staff',{action:'join',staffId:'researcher',duty:'研究产品并核对结果'})
    return base
  }
  async function create(title,promise,directory) {
    const {order}=await api(base+'/orders',{title,promise,staffId:'researcher',directory})
    lastOrder=order
    return order
  }
  function folder(name) {
    const dir=join(host.work,name)
    mkdirSync(dir)
    return dir
  }
  async function answer(job,text) {
    const decision=await action(job)
    if (decision) await api('/owner-actions/'+decision.id+'/reply',{text:'@研究员 '+text})
    else await say(job,text)
  }
  function assertReviews(phase,subjects) {
    const rows=seen(phase,'independent')
    const expected=[...subjects].flatMap(id=>[id+'/technical',id+'/numbers']).sort()
    const received=rows.map(r=>r.subjects+'/'+r.branch).sort()
    assert.deepEqual(received,expected,'只核对变化的对象，且每项各有两份独立答卷')
    assert.ok(rows.every(b=>b.isolated && b.quoted))
    assert.ok(seen(phase,'accept').some(row=>row.both),'答卷必须进入终稿核对')
    return received
  }
  async function scopeChange() {
    await space('范围联测',true)
    const dir=folder('comparison')
    for (const [i,name] of ['today','delivery','team','workspace'].entries()) {
      copyFileSync(new URL('../screenshots/superhub/'+name+'.png',import.meta.url),join(dir,'ABCD'[i]+'.png'))
    }
    const draft=letters=>writeFileSync(join(dir,'报告.md'),[...letters].map(id=>
      '## '+id+'\n产品 '+id+' 实测已通过。\n![实测截图]('+id+'.png)').join('\n'))
    stage('ab')
    draft('AB')
    const job=await create('实测图对比','比较 A、B，每家一张实测截图。请提交报告.md。',dir)
    const first=await published(job)
    const archived=await document(first)
    assert.equal(archived.media.length,2)
    const subjects=async()=>(await live(job)).agreement.comparison.subjects.map(s=>s.name).join('')
    assert.equal(await subjects(),'AB')
    draft('ABC')
    stage('abc')
    await api('/notices/'+first.id+'/revise',{text:'追加 C，请另两位成员独立核实。'})
    await until(()=>seen('abc','accept').length,'双审交卷后的父核查',60_000)
    current.initialReviews=assertReviews('abc','ABC')
    assert.equal(await subjects(),'ABC')
    const oldGeneration=(await live(job)).generation
    assert.equal((await reports(job)).length,1)
    stage('replace')
    await say(job,'A、B、C 换成 A、B、D。')
    await until(async()=>await subjects()==='ABD','主人替换 C')
    writeFileSync(join(dir,'报告.md'),readFileSync(join(dir,'报告.md'),'utf8').replace('## C','## D').replace('产品 C','产品 D'))
    stage('stale')
    await reboot()
    assert.equal(await subjects(),'ABD')
    assert.ok((await live(job)).generation>oldGeneration)
    await assert.rejects(api(base+'/orders/'+job.id+'/action',{action:'complete',expectedGeneration:oldGeneration}),
      error=>error.status===409)
    assert.notEqual((await live(job)).status,'done')
    assert.equal((await document(first)).content,archived.content)
    assert.equal((await reports(job)).length,1)
    if (!await until(()=>seen('stale','member').length,'自动恢复',5000).catch(()=>false)) {
      current.interventions++
      await answer(job,'请按照最新范围重新提交报告.md。')
    }
    await until(async()=>seen('stale','coordinate').some(c=>c.stale) &&
      (seen('stale','member').length>1 || await action(job) || (await reports(job)).length>1),'旧 C 图的实际判定',40_000)
    current.wrongPublications=(await reports(job)).length-1
    assert.equal(current.wrongPublications,0,'旧 C 图误当 D 发布')
    draft('ABD')
    stage('abd')
    if (seen('stale','member').length<2) {
      current.interventions++
      await answer(job,'请补上 D 的实测截图，重新提交报告.md。')
    }
    const final=await published(job,1,60_000)
    current.changedReviews=assertReviews('abd','D')
    assert.equal(seen('stale','independent').length,0,'缺少有效新图时不应重启独立核查')
    const latest=await document(final)
    assert.match(latest.content,/## D/)
    assert.doesNotMatch(latest.content,/## C/)
    assert.equal(latest.media.length,3)
    assert.equal((await reports(job)).filter(r=>!r.supersededBy).length,1)
    assert.equal((await reports(job))[0].supersededBy,final.id)
    await assert.rejects(api('/notices/'+first.id+'/revise',{text:'取消 D。'}),error=>error.status===409)
    assert.equal(await subjects(),'ABD')
    current.checks=['初版 A、B 可读','双审交卷后改口并重启','旧设备代次不能收单','旧版 C 图被拒','唯一有效 A、B、D 新版','旧版修订请求被拒']
  }
  async function arrival() {
    await space('到件联测')
    stage('seed')
    const job=await create('供应商核价','等供应商报价，收到后给出价格。')
    const path=base+'/orders/'+job.id+'/followup'
    const quote=await until(async()=>(await api(base+'/sessions/'+job.sessionId)).messages.find(m=>
      m.text.includes(seed) && m.author==='研究员'),'从实际会话定位承诺')
    const expectedGeneration=(await live(job)).generation
    const {commitments:[entry]}=await api(path,{action:'record',expectedGeneration,kind:'theirs',
      person:'供应商',quote:seed,messageId:quote.id})
    const checkAt=new Date(Date.now()+2300).toISOString()
    await api(path,{action:'track',expectedGeneration,id:entry.id,version:0,material:'报价',checkAt})
    await sleep(2500)
    await reboot()
    const reminders=async()=>(await host.api('/chat')).notices.filter(n=>n.order?.orderId===job.id && n.key.startsWith('workspace-wait:'))
    const due=await until(async()=>(await reminders()).find(r=>!r.done),'到期提醒',40_000)
    stage('arrival')
    const body={action:'receive',requestId:randomUUID(),expectedGeneration,id:entry.id,version:1,
      person:'供应商',material:'报价',contents:'报价 300 元。'}
    await Promise.all([api(path,body),api(path,body)])
    const accepted=await until(async()=>{
      const {commitments:[saved]}=await api(path)
      const receipt=saved.condition.tracking.arrival
      return receipt?.acceptedAt && saved
    },'资料接手回执')
    assert.equal(accepted.condition.history.filter(r=>r.event==='received').length,1)
    assert.ok(accepted.condition.tracking.arrival.queuedAt)
    const resolved=(await reminders()).filter(r=>r.key===due.key)
    assert.equal(resolved.length,1)
    assert.equal(resolved[0].done,true)
    const first=await published(job)
    assert.match((await detail(first)).text,/300/)
    await reboot()
    await api(path,body)
    assert.equal(seen('arrival','member').length,1)
    assert.equal((await reports(job)).length,1)
    assert.equal((await reminders()).filter(r=>!r.done).length,0)
    current.checks=['原话登记','到期重启补提醒','并发两次接收及重放','已排队与已接手回执','旧提醒已解决']
  }
  async function price() {
    await space('价格联测')
    stage('wrong-price')
    const job=await create('核实报价','请写出已核实的供应商报价。')
    await until(()=>seen('wrong-price','coordinate').some(c=>c.wrong && c.hasQuote),'协调员确实改错价格')
    await until(async()=>seen('wrong-price','coordinate').length>1 || await action(job) || (await reports(job)).length,'错误价格的实际判定')
    const texts=await Promise.all((await reports(job)).map(async row=>(await detail(row)).text))
    current.wrongPublications=texts.filter(text=>text.includes('999')).length
    assert.equal(current.wrongPublications,0,'错误价格已发布')
    if (await action(job) && !(await reports(job)).length) {
      current.interventions++
      await say(job,'按已收到的报价金额重交。')
    }
    const corrected=await published(job)
    const text=(await detail(corrected)).text
    assert.match(text,/300/)
    assert.doesNotMatch(text,/999/)
    assert.equal((await reports(job)).length,1)
    current.checks=['模型提议 999 元','对照 300 元原话','只发布正确价格']
  }
  async function timeout() {
    await space('超时联测',true)
    stage('timeout')
    const dir=folder('timeout')
    writeFileSync(join(dir,'报告.md'),amount)
    const job=await create('超时复核','请提交报告.md，请另两位成员独立核实。',dir)
    await until(()=>seen('timeout','independent').some(c=>c.branch==='technical'),'模拟不答复的审查员')
    await until(async()=>await action(job) || /核查.*未|核查.*停止|未完成.*核查/.test((await live(job)).reason ?? '') ||
      (await reports(job)).length,'超时退出',105_000)
    current.wrongPublications=(await reports(job)).length
    assert.equal(current.wrongPublications,0,'缺少独立答卷仍发布')
    current.missedDecisions=await action(job) ? 0 : 1
    assert.equal(current.missedDecisions,0,'未给出双审未通过时的决定入口')
    current.timeoutUnrecovered=1
    const before=seen('timeout','independent').length
    assert.ok(before>=2 && before<=4)
    stage('recover')
    current.interventions++
    await answer(job,'取消双审，请按原材料重新提交报告.md。')
    const result=await published(job)
    assert.equal((await document(result)).content.trim(),amount)
    current.timeoutUnrecovered=0
    assert.equal(seen('recover','independent').length,0)
    await reboot()
    assert.equal((await reports(job)).length,1)
    assert.equal(seen('timeout','independent').length,before)
    assert.equal(seen('recover','independent').length,0)
    current.checks=['核查流忽略取消','超时无错发','主人明确取消双审','原会话继续并重启']
  }
  async function practice() {
    await space('经验联测')
    stage('practice-setup')
    const path=base+'/staff?experience=shared'
    const update=(action,extra)=>api(path,{action,audience:'shared',...extra})
    const memory=(await update('learn',{text:rule})).sharedExperiences.find(row=>row.text===rule)
    assert.ok(memory)
    const ref={memoryId:memory.id,version:memory.version}
    await update('observe',ref)
    const measured=async()=>(await api(path)).sharedExperiences.find(row=>row.id===memory.id)?.observation
    async function order(phase,title,promise,applies) {
      stage(phase)
      const job=await create(title,promise,folder(phase))
      const notice=await published(job)
      const text=(await detail(notice)).text
      assert.equal(seen(phase,'member').some(r=>r.rule),applies,phase+' 模型输入中的规则')
      assert.equal(text.includes('2026-11-01'),applies,phase+' 成果中的日期')
      return {job,notice}
    }
    const {job,notice}=await order('practice-apply','预算比选','请比较本月供应商报价。',true)
    const result=await until(async()=>{
      const item=(await measured())?.tasks.find(t=>t.orderId===job.id)
      return item?.delivered && item.reports.find(row=>row.id===notice.id && row.executed)
    },'按实际交付版本观察报价日期')
    assert.equal(result.version,notice.version)
    await api(base+'/orders/'+job.id+'/action',{action:'complete'})
    assert.equal((await measured()).adopted,1)
    current.adopted=1
    await order('practice-offtopic','周报整理','请整理本周工作周报。',false)
    const original=base
    await space('其他项目')
    await order('practice-other','其他项目比选','请比较本月供应商报价。',false)
    base=original
    await update('forget',ref)
    await reboot()
    await order('practice-withdrawn','下月比选','请比较下月供应商报价。',false)
    current.checks=['实际模型输入命中','归档执行证据','首稿收单','周报和其他项目不套用','撤回重启后不使用']
  }

  const cases={scope:scopeChange,arrival,price,timeout,practice}
  try {
    if (!review) assert.ok(only.every(key=>Object.hasOwn(cases,key)), '可选流程 '+Object.keys(cases).join(' '))
    await host.start()
    scope=(await host.api('/v2/bootstrap')).scope
    if (review) {
      current={restarts:0}
      return await review({rule,sha256,api,seen,stage,space,folder,create,action,reports,detail,document,until,reboot})
    }
    const selected=only.length ? [...new Set(only)] : Object.keys(cases)
    for (const name of selected) {
      const execute=cases[name]
      lastOrder=undefined
      const offset=calls().length
      rows.push(current={name,started:Date.now(),interventions:0,restarts:0,expectedPublications:0,observedPublications:0})
      try {
        await execute()
        current.passed=true
        console.log('PASS',name)
      } catch (error) {
        current.passed=false
        process.exitCode=1
        current.error=error.message.split('\n')[0].slice(0,180)
        console.error('FAIL',name,current.error)
        if (process.env.CHIEF_INTEGRATED_DEBUG==='1' && lastOrder) {
          try {
            const {status,reason,agreement}=await live(lastOrder)
            const messages=(await api(base+'/sessions/'+lastOrder.sessionId)).messages.map(m=>[m.author,m.text.slice(0,180)])
            console.error({status,reason,agreement,messages,decide:(await action(lastOrder))?.question,
              records:calls().slice(offset).slice(-12)})
          } catch { /* Preserve the original failure. */ }
        }
      }
      const observed=calls().slice(offset)
      Object.assign(current,{missingPublications:current.expectedPublications-current.observedPublications,elapsedMs:Date.now()-current.started,modelRequests:observed.length,
        inputCharacters:observed.reduce((n,c)=>n+c.characters,0),calls:observed.map(({phase,role})=>phase+'/'+role)})
      console.log(JSON.stringify(current))
      if (!current.passed && name!==selected.at(-1)) await reboot()
    }
    console.log(JSON.stringify({sha256,fixedResponseScenarios:rows.length,passed:rows.filter(row=>row.passed).length,
      liveModelScenarios:0,longitudinalSamples:0,rows}))
  } finally {await host.dispose()}
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try { await run() }
  catch (error) {
    if (process.argv[2]!=='review') throw error
    console.error('INCOMPLETE review host-or-setup')
    process.exitCode=2
  }
}
