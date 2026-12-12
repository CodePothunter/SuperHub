/** Real rc.5 sessions and tools with controlled completion order. No external model or webhook. */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { acceptanceHost, until } from './acceptance-host.mjs'

const host = await acceptanceHost({ probe:'acceptance-surface-probe.mjs', extraEnv:{ CHIEF_P1:'1' } })
const checks = []
const pass = name => { checks.push(name); console.log('PASS', name) }
const start = async () => { await host.start(); await host.api('/pause',{paused:true}) }
const create = id => host.api('/rooms',{request_id:id,title:id})
const path = room => '/rooms/' + room.id
const get = room => host.api(path(room))
const probe = (room, action, data = {}) => host.request('/chief-acceptance-surface',{session:room.session, action, ...data})
const tool = (room,actor,args) => probe(room,'tool',{ actor,name:'chief_room_note',args })
const idle = room => until(async () => {
  const view = await get(room)
  return view.members.some(m => m.name === 'lead') && view.members.every(m => !['running','provisioning'].includes(m.status)) && view
},'native room idle')
async function speak(room,id,text) {
  await host.api(path(room),{session:room.session, request_id:id, text})
  return (await idle(room)).messages.find(m => m.author === 'you' && m.text === text).id
}
async function begin(room) {
  const source = await speak(room,'seed','两项独立核查')
  const calls = async () => (await probe(room,'check-state')).calls[room.session]
  const before = await calls()
  await host.api(path(room),{session:room.session,request_id:'start',text:'P1_START ' + source})
  const branches = await until(async () => {
    const view = await get(room)
    const pair = view.checks[0]?.branches
    if (pair?.some(b => b.status === 'failed') || view.messages.some(m => m.text === 'P1_MISSING')) throw Error(JSON.stringify(pair ?? view.messages))
    return pair?.[0].status === 'completed' && (await probe(room,'check-state')).waiting.includes(pair[1].childId) && pair
  },'第一份可见，第二份仍在等待')
  assert.equal(branches[0].summary,'FIRST_RESULT')
  assert.equal(branches[1].status,'pending')
  assert.equal(await calls(),before+1)
  return { source, branches, before, calls }
}
try {
  await start()
  const {scope} = await host.api('/v2/bootstrap')
  const room = await create('join')
  const {source,branches,before,calls} = await begin(room)
  await probe(room,'check-state',{release:branches[1].childId})
  const view = await idle(room)
  assert.equal(await calls(),before+2)
  assert.equal(view.messages.filter(m => m.text === 'P1_JOINED').length,1)
  assert.deepEqual(view.checks[0].branches.map(b => b.summary),['FIRST_RESULT','SECOND_RESULT'])
  assert.deepEqual(view.members.map(m => m.name),['lead'])
  assert.equal((await probe(room,'observe',{markers:[]})).toolCalls.filter(t => t === 'chief_room_note').length,1)
  pass('首份即时可见，两个受限原生子任务只产生一次父模型接续')
  const retry = {action:'parallel_check', source, batch:'trial', tasks:['P1_FAST','P1_SLOW']}
  assert.equal((await tool(room,'lead',{...retry,tasks:['different','tasks']})).ok,false)
  const peer = await create('peer')
  const old = await speak(peer,'old','旧批次')
  await probe(peer,'spawn',{names:['engineer']})
  const engineer = (await idle(peer)).members.find(m => m.name === 'engineer')
  await probe(peer,'send',{actor:'lead',target:'engineer',text:'请补交证据'})
  const assignment = (await idle(peer)).messages.find(m => m.author === 'lead' && m.to === 'engineer' && m.text === '请补交证据')
  await speak(peer,'new','新的批次')
  const evidence = {action:'return_evidence', source:assignment.id, reply_to:old, text:'迟到的补证'}
  const submit = args => tool(peer,'engineer',args)
  const first = await submit(evidence)
  assert.equal(first.ok,true,first.message)
  assert.equal(first.value.replyTo,old)
  assert.equal(first.value.recipient,peer.session)
  assert.equal((await submit({...evidence,source:old})).ok,false)
  await probe(peer,'release',{names:['engineer']})
  await idle(peer)
  const crashed = await create('crashed')
  const interrupted = await begin(crashed)
  await host.stop(true)
  await start()
  const resumed = await tool(room,'lead',retry)
  assert.equal(resumed.value.id,view.checks[0].id)
  assert.equal((await get(room)).checks.length,1)
  assert.deepEqual((await get(crashed)).checks[0].branches.map(b => b.status),['completed','interrupted'])
  assert.deepEqual((await probe(room,'check-state')).waiting,[])
  pass('重启不重派，已完成结果可重取，未完成分支明确中断')
  const again = {...retry,source:interrupted.source,batch:'retry',retry_of:'trial'}
  const result = tool(crashed,'lead',again)
  const waiting = await until(async () => (await probe(crashed,'check-state')).waiting[0], '补跑只启动未完成项')
  assert.notEqual(waiting,interrupted.branches[1].childId)
  await probe(crashed,'check-state',{release:waiting})
  const complete = await result
  assert.equal(complete.ok,true,complete.message)
  assert.deepEqual(complete.value.branches[0],interrupted.branches[0])
  assert.equal(complete.value.branches[1].summary,'SECOND_RESULT')
  assert.deepEqual(await tool(crashed,'lead',again),complete)
  assert.equal((await get(crashed)).checks.length,2)
  pass('强杀后显式补跑只启动缺失分支，原批次不变，重复提交返回同一结果')
  assert.deepEqual((await submit(evidence)).value,first.value)
  assert.equal((await submit({...evidence,text:'冲突'})).ok,false)
  assert.equal((await get(peer)).evidence.length,1)
  assert.deepEqual((await tool(peer,'lead',{action:'read'})).value.evidence,[first.value])
  await probe(peer,'release',{names:['engineer']})
  await idle(peer)
  await probe(peer,'send',{actor:'lead',target:'engineer',text:'请补交证据'})
  const another = (await idle(peer)).messages.find(m => m.author === 'lead' && m.text === '请补交证据' && m.id !== assignment.id)
  assert.ok(another)
  const other = await submit({...evidence,source:another.id})
  assert.equal(other.ok,true,other.message)
  assert.notEqual(other.value.id,first.value.id)
  assert.equal((await get(peer)).evidence.length,2)
  await probe(peer,'release',{names:['engineer']})
  await idle(peer)
  pass('同文不同委托分别保留，不用正文或引用去重')
  pass('旧委托绑定真实发件人与收件人，迟到重放不重复，同键改文拒绝')
  await host.api(path(peer)+'/stop',{session:peer.session})
  assert.equal((await submit({action:'source',source:old})).ok,true)
  const revoke = {scope,session:peer.session,member:engineer.id}
  const url = path(peer)+'/revoke?scope='+encodeURIComponent(scope)
  await assert.rejects(host.api(url,{...revoke,member:peer.session}))
  await assert.rejects(host.api(url,{...revoke,scope:'foreign'}),{status:409})
  await host.api(url,revoke)
  await probe(peer,'release',{names:['engineer']})
  assert.deepEqual((await get(peer)).revoked,[engineer.id])
  await assert.rejects(host.api(path(peer),{session:peer.session,request_id:'blocked',to:'engineer',text:'blocked'}))
  await host.stop(true)
  await start()
  const status = await host.api(path(peer)+'/activity?scope='+encodeURIComponent(scope))
  assert.deepEqual(status.revoked,[engineer.id])
  const denied = await probe(peer,'tool',{actor:'lead',name:'send_message',args:{agent:'engineer',message:'MUST_NOT_DELIVER'}})
  assert.equal(denied.ok,false)
  assert.equal((await probe(peer,'observe',{session:engineer.id,markers:['MUST_NOT_DELIVER']})).messageHits.MUST_NOT_DELIVER,false)
  await probe(peer,'resume-member',{actor:'engineer'})
  const admission = await until(async () => (await probe(peer,'check-state')).admissions[engineer.id], '原生会话恢复时重新校验成员')
  assert.equal(admission.decision,'reject')
  assert.equal(admission.visible,false)
  assert.equal(admission.denied,true)
  assert.equal((await probe(peer,'check-state')).calls[engineer.id] ?? 0,0)
  pass('冷启动直接恢复已撤权原生成员，拒绝模型步骤与工具访问')
  assert.equal((await tool(peer,'lead',{action:'source',source:old})).ok,true)
  await assert.rejects(host.api(path(peer),{session:peer.session,request_id:'still-blocked',to:'engineer',text:'blocked'}))
  pass('停止保留访问，显式撤权阻止再次定向，冷启动后继续生效')
  const stopped = await create('stopped')
  const pending = await begin(stopped)
  await host.api(path(stopped)+'/stop',{session:stopped.session})
  await probe(stopped,'check-state',{release:pending.branches[1].childId})
  assert.deepEqual((await idle(stopped)).checks[0].branches.map(b => b.status),['completed','interrupted'])
  pass('停止期间的迟到回调不能重新提交汇总')
  if (process.env.CHIEF_P1_EVIDENCE) writeFileSync(process.env.CHIEF_P1_EVIDENCE,JSON.stringify({checks},null,2))
} finally { await host.dispose() }
