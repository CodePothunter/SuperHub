/** CHIEF_ACCEPTANCE_PACKAGE=/absolute/path.tgz node --experimental-transform-types scripts/liaison-unread-acceptance.mjs */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Outbox } from '../src/dsh/outbox.ts'
import { acceptanceHost } from './acceptance-host.mjs'

const host = await acceptanceHost({ mobile:true, extraEnv:{CHIEF_PAUSE_PUSH:'1'} })
try {
  const box = new Outbox(join(host.brain, 'ops', 'outbox.json'))
  const key = i => 'schedule:local:' + i
  const later = new Set()
  for (let i = 0; i <= 400; i++) {
    box.enqueue(key(i), '测试提醒 ' + i, new Date(1000 + i), undefined, {localOnly:true})
    if (i > 1) later.add(key(i))
  }
  box.markRead(later, new Date().toISOString())
  await host.start()
  const {scope} = await host.api('/v2/bootstrap')
  const unread = async phone => (await host.api('/chat/unread?scope=' + encodeURIComponent(scope), undefined, phone)).unread
  const first = async phone => (await host.api('/chat', undefined, phone)).notices.find(row => row.oldestUnread)
  const read = (i, phone) => host.api('/notices/read', {scope, keys:[key(i)]}, phone)
  const password = randomUUID()
  await host.api('/settings/password', {password})
  const login = await fetch(host.mobileBase + '/login', {method:'POST', body:new URLSearchParams({password}), redirect:'manual'})
  assert.equal(login.status, 303)
  const phone = {baseUrl:host.mobileBase, login:login.headers.getSetCookie().map(row => row.split(';')[0]).join('; ')}
  assert.equal(await unread(), 2)
  assert.equal((await first(phone))?.text, '测试提醒 0')
  const {receipts} = await read(0, phone)
  assert.equal(receipts[0].key, key(0))
  assert.equal(await unread(), 1)
  assert.equal((await first())?.key, key(1))
  await host.stop(true)
  await host.start()
  assert.equal(await unread(), 1)
  assert.equal((await first())?.key, key(1))
  await read(1)
  assert.equal(await unread(), 0)
  assert.equal(await first(), undefined)
  console.log('PASS 第 401 条未挤掉旧提醒，手机逐条已读后桌面计数更新，重启保留另一条未读')
} finally {
  await host.dispose()
}
