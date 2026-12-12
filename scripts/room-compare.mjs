/** Compare completed, independently captured runs. Never rewrites or reruns the original assertions. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const read = path => JSON.parse(readFileSync(path,'utf8'))
const baseline = read(new URL('../test/fixtures/room-cases-0.8.2.json',import.meta.url))
const hash = createHash('sha256').update(readFileSync(new URL('./room-cases-acceptance.mjs',import.meta.url))).digest('hex')
assert.equal(hash,'260038ddd4452d3ae29476edb65611e59c3763247907a44e53af1de22d048fc3')
const [current,p0,p1,ui] = process.argv.slice(2).map(read)
assert.ok(baseline.completed && current.completed)
assert.equal(current.checks.length,8)
const changes = baseline.checks.map((before,index) => {
  const after = current.checks[index]
  assert.equal(before.id,after.id)
  assert.equal(before.name,after.name)
  // The formal notice now has durable read receipts. The original three passes are mandatory.
  if (before.status === '通过' || index === 7) assert.equal(after.status,'通过',after.name)
  else if (after.status !== '通过') {
    assert.equal(after.status,'失败')
    assert.equal(after.error,before.error,after.name)
  }
  return {name:after.name, before:before.status, after:after.status}
})
assert.deepEqual(current.noticeFormal,{pendingAttempts:1,pushes:2,logicalNotice:1,consistentAfterReply:true})
assert.equal(current.accessBoundary.foreign,false)
assert.equal(current.accessBoundary.search,false)
assert.equal(current.accessBoundary.stopCycles,10)
assert.equal(current.roomNotices.progress,10)
assert.equal(current.roomNotices.unsolicited,0)
assert.equal(p0.pushes,5)
assert.equal(p0.accepted,3)
for (const [suite,count] of [[p0,8],[p1,8],[ui,4]]) {
  assert.equal(suite.checks.length,count)
  assert.equal(new Set(suite.checks).size,count)
}
console.table(changes)
console.log('原始通过',changes.filter(c => c.after === '通过').length,'/ 8，新增验收分别通过',p0.checks.length,p1.checks.length,ui.checks.length)
