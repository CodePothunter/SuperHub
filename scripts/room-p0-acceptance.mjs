/** Native DSH P0 contract. Keep room-cases-acceptance.mjs unchanged for comparison. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { FileStore } from '../src/core/store.ts'
import { acceptanceHost, until } from './acceptance-host.mjs'

const pushes = [], stale = [], attempts = []
const accepted = new Set()
const server = createServer(async (req, res) => {
  let data = ''
  for await (const part of req) data += part
  if (data.includes('T-0009')) stale.push(data)
  if (data.includes('讨论中有问题待回答')) {
    pushes.push(data)
    const key = req.headers['idempotency-key']
    attempts.push({key, items:req.headers['x-superhub-items']})
    if (pushes.length === 1) res.statusCode = 503
    else accepted.add(key)
    if (pushes.length === 3) return // hold response until the real host is killed
  }
  res.end('{}')
})
const host = await acceptanceHost({ mobile: true, probe: 'acceptance-surface-probe.mjs',
  extraEnv: { CHIEF_ACCEPTANCE_SCHEDULE_CLOCK: '1', CHIEF_P0_DECISION: '1' } })
const proof = []
const pass = name => { proof.push(name); console.log('PASS', name) }
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  // Keep real ticks in quiet hours. Advance the existing schedule clock for each dispatch.
  const delta = (2 - new Date().getUTCHours() + 36) % 24 - 12
  const timeZone = delta ? 'Etc/GMT' + (delta > 0 ? '-' : '+') + Math.abs(delta) : 'Etc/UTC'
  const settings = JSON.parse(readFileSync(host.settingsFile, 'utf8'))
  writeFileSync(host.settingsFile, JSON.stringify({ ...settings, timeZone, notifyUrl: 'http://127.0.0.1:' + server.address().port }))
  // Same formal question as the frozen baseline, with the real mobile login below.
  const store = new FileStore(host.brain), ticket = 'T-0009', at = '2026-11-17T04:00:00Z'
  store.appendEvent({ id:ticket, source:'inbox', dedupe:ticket, at, text:'正式工单提醒' })
  store.setDisposition(ticket, { kind:'accepted', ticketId:ticket })
  store.saveTicket({ id:ticket, title:'正式工单提醒', staff:'engineer', createdAt:at, priority:0, inputs:[], events:[ticket],
    mandate:{ eventId:ticket, scope:'供两端核对提醒', doneWhen:['收到用户决策'], level:'think', strength:'explicit', needsReview:true },
    assignments:[{ id:'formal-ask', staff:'engineer', executor:'dsh', state:'reported', round:0, startedAt:at, endedAt:at,
      report:{ status:'question', summary:'等你确认', structured:true, question:'周四可以吗？' } }] })
  const start = async () => { await host.start(); await host.api('/pause', { paused: true }) }
  await start()
  const { scope } = await host.api('/v2/bootstrap')
  const tick = hour => host.api('/v2/schedules/debug/tick?scope=' + encodeURIComponent(scope),
    { now: new Date(Date.UTC(2026, 11, 12, hour - delta)).toISOString() })
  const password = randomUUID()
  await host.api('/settings/password', { password })
  const response = await fetch(host.mobileBase + '/login', { method: 'POST', body: new URLSearchParams({ password }), redirect: 'manual' })
  assert.equal(response.status, 303)
  const phone = { baseUrl: host.mobileBase, login: response.headers.getSetCookie().map(row => row.split(';')[0]).join('; ') }
  const formal = async options => (await host.api('/chat', undefined, options)).notices.find(n => n.ticketId === ticket)
  const pending = await until(() => formal(), '正式工单提醒')
  assert.equal(pending.readAt, null)
  const readTicket = await host.api('/notices/read', {scope, keys:[pending.key]}, phone)
  const stamp = readTicket.receipts[0].readAt
  assert.ok(Number.isFinite(Date.parse(stamp)))
  assert.equal((await formal()).readAt, stamp)
  const thread = await host.api('/tickets/' + ticket + '/thread')
  await host.api('/tickets/' + ticket + '/thread', { text:'可以', request_id:'owner-mobile', thread_id:thread.thread_id,
    ticket_id:ticket, reply_to:thread.reply_to, execution_boundary:thread.execution_boundary }, phone)
  assert.equal((await formal()).done, true)
  assert.equal((await formal(phone)).readAt, stamp)
  pass('正式工单提醒从手机端显式已读并回答，桌面一致')
  const room = await host.api('/rooms', { request_id: 'p0', title: 'PRIVATE_P0_ROOM' })
  const path = '/rooms/' + room.id
  const probe = (action, extra = {}) => host.request('/chief-acceptance-surface', { session: room.session, action, ...extra })
  const notices = async options => (await host.api('/chat', undefined, options)).notices.filter(n => n.roomId === room.id)
  const idle = () => until(async () => {
    const view = await host.api(path)
    return view.members.some(m => m.name === 'lead') && view.members.every(m => !['running','provisioning'].includes(m.status)) && view
  }, '讨论完成')
  await host.api(path, { session: room.session, request_id: 'question-origin', text: 'T09_PERSONAL_DECISION' })
  const view = await idle()
  assert.ok(view.messages.some(m => m.text.includes('请主人决定测试窗口')))
  const source = view.messages.find(m => m.author === 'you' && m.text === 'T09_PERSONAL_DECISION').id
  await probe('spawn', { names: ['engineer'] })
  await idle()
  for (let i = 0; i < 10; i++) await probe('send', { actor: 'engineer', target: 'lead', text: 'PROGRESS_' + i })
  const ask = (actor = 'lead', text = 'PRIVATE_P0_QUESTION') => probe('tool', {
    actor, name: 'chief_room_note', args: { action: 'ask_owner', source, text } })
  assert.equal((await ask('engineer')).ok, false)
  await probe('release', { names: ['engineer'] })
  assert.equal((await idle()).messages.filter(m => /^PROGRESS_/.test(m.text)).length, 10)
  assert.deepEqual(await notices(), [])
  await tick(14)
  assert.equal(pushes.length, 0)
  pass('普通问句、十条进度、非负责人调用均不产生待办')
  await host.api(path, { session: room.session, request_id: 'p0-ask', text: 'P0_ASK_OWNER ' + source })
  await idle()
  const { toolCalls } = await probe('observe', { markers: [] })
  assert.ok(toolCalls.includes('chief_room_note'))
  const [action] = (await host.api('/state')).roomActions.filter(a => a.roomId === room.id)
  assert.equal(action.text, 'PRIVATE_P0_QUESTION')
  const id = action.id, key = 'room-action:' + id
  pass('模拟模型在原生 DSH 回合内调用 ask_owner 并持久化待办')
  assert.equal((await ask()).value.id, id)
  assert.equal((await host.api('/state')).roomActions.filter(a => a.id === id).length, 1)
  assert.deepEqual((await notices()).map(n => [n.key, n.readAt, n.done]), [[key, null, false]])
  assert.deepEqual(await notices(phone), await notices())
  await tick(2)
  assert.equal(pushes.length, 0)
  pass('真实 ask_owner 重复调用只建一条，双端查询和安静时段不写回执')
  await tick(14)
  assert.equal(pushes.length, 1)
  assert.ok(!pushes[0].includes('PRIVATE_P0'))
  const question = async () => (await host.api(path)).ownerActions.find(a => a.id === id)
  assert.deepEqual((await question()).notification, { push: 'pending', attempts: 1 })
  const read = { scope, keys: [key, key, 'unknown'] }
  await assert.rejects(host.api('/notices/read', { ...read, scope: 'old' }), { status: 409 })
  await assert.rejects(host.api('/notices/read', read, { marked: false }), { status: 403 })
  await assert.rejects(host.api('/notices/read', { scope, keys: Array(101).fill(key) }), { status: 400 })
  assert.equal((await notices())[0].readAt, null)
  const { receipts } = await host.api('/notices/read', read, phone)
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].key, key)
  assert.ok(Number.isFinite(Date.parse(receipts[0].readAt)))
  assert.deepEqual((await host.api('/notices/read', read)).receipts, receipts)
  assert.equal((await notices())[0].readAt, receipts[0].readAt)
  assert.equal((await notices())[0].done, false)
  pass('手机登录后显式已读，桌面幂等读回，拒绝旧作用域、缺请求标记和超限写入')
  await host.stop(true)
  await start()
  assert.equal((await formal()).readAt, stamp)
  assert.equal((await ask()).value.id, id)
  await tick(14)
  await tick(15)
  assert.equal(pushes.length, 2)
  assert.deepEqual((await question()).notification, { push: 'pushed', attempts: 1 })
  assert.equal((await notices()).length, 1)
  assert.equal((await notices())[0].readAt, receipts[0].readAt)
  pass('503 后强杀恢复，仅重试一次，外推脱敏，回执保留')
  const answer = (id, text) => host.api(path + '/answer-action', { session: room.session, id, text })
  await answer(id, '周四')
  await idle()
  await answer(id, '周四')
  await assert.rejects(answer(id, '周五'), { status: 409 })
  const lead = (await probe('snapshot')).members.find(m => m.name === 'lead')
  assert.equal(lead.inputIds.filter(r => r === 'answer-' + id).length, 1)
  const other = (await ask('lead', '第二个问题')).value.id
  await answer(other, '取消')
  await tick(14)
  assert.equal(pushes.length, 2)
  assert.deepEqual((await notices()).map(n => [n.done, n.readAt]), [[true, receipts[0].readAt], [true, null]])
  assert.deepEqual(stale, [], '静默期间已回答的正式工单不能再推送')
  pass('同答重放只入箱一次，异答冲突，已回答未读问题不补推')
  assert.deepEqual(attempts[0],attempts[1])
  const third = (await ask('lead','响应丢失')).value.id
  const request = tick(14).catch(() => undefined)
  await until(() => pushes.length === 3, '接收端已提交但没有返回响应')
  await host.stop(true)
  await request
  await start()
  assert.deepEqual((await host.api(path)).ownerActions.find(a => a.id === third).notification,{push:'pending',attempts:0})
  await ask('lead','重启后新问题')
  await tick(14)
  assert.equal(pushes.length,4)
  assert.deepEqual(attempts[2],attempts[3])
  assert.equal(pushes[2],pushes[3])
  assert.equal(accepted.size,2)
  await tick(15)
  assert.equal(pushes.length,5)
  assert.equal(accepted.size,3)
  assert.equal((await notices()).length,4)
  for (const {key,items} of attempts) {
    assert.match(key,/^[0-9a-f]{64}$/)
    assert.match(items,/^[0-9a-f]{64}(,[0-9a-f]{64})*$/)
  }
  pass('接收后响应前强杀，重启沿用同一幂等键，新增问题独立投递')
  if (process.env.CHIEF_P0_EVIDENCE) writeFileSync(process.env.CHIEF_P0_EVIDENCE, JSON.stringify({ checks: proof, pushes: pushes.length, accepted:accepted.size }, null, 2))
} finally {
  await host.dispose()
  await new Promise(resolve => server.close(resolve))
}
