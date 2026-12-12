/** Linux, Node 24. No brain argument: only temporary, synthetic boards. */
import {randomUUID} from 'node:crypto'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {performance} from 'node:perf_hooks'
import {setTimeout as delay} from 'node:timers/promises'
import {WorkspaceV2Store, workspaceBoardFile, workspaceScope, mutationKey} from '../src/dsh/workspace-v2-store.ts'
import {workspaceFingerprint} from '../src/dsh/superhub-goals.ts'

const root = mkdtempSync(join(tmpdir(), 'superhub-board-bench-'))
const scope = workspaceScope(root), path = join(root, workspaceBoardFile(scope))
const writes = () => Number(/^wchar:\s+(\d+)/m.exec(readFileSync('/proc/self/io','utf8'))[1])
const id = () => workspaceFingerprint(randomUUID())
const request = name => mutationKey([name], {requestId:randomUUID()})
const sample = () => ({id:id(), workspaceId:randomUUID(), orderId:randomUUID(), sessionId:randomUUID(),
  kind:'report', at:new Date().toISOString(), version:id(), title:'合成回报', read:false, text:'文'.repeat(420), attachments:[]})
const pair = values => {
  const sorted = values.slice(1).sort((a,b) => a-b)
  return [sorted[12], sorted[23]].map(x => Number(x.toFixed(3)))
}

function prepare(template, space, session, n, operation) {
  const board = structuredClone(template)
  const history = Array.from({length:n}, sample)
  const reads = operation === 'read' || operation === 'mixed' ? Array.from({length:26}, sample) : []
  board.resultNotices = Object.fromEntries([...history,...reads].map(row => [row.id,row]))
  const tasks = Array.from({length:26}, (_,seq) => ({id:id(), workspaceId:space.id, sessionId:session.id, seq, turn:'member'}))
  if (operation === 'close' || operation === 'mixed') board.engagementJobs = Object.fromEntries(tasks.map(row => [row.id,row]))
  const raw = JSON.stringify(board) + '\n'
  return async function bench(mode) {
    writeFileSync(path, raw)
    if (mode === 'sqlite') {
      const {workspaceStorage} = await import('../src/dsh/workspace-board-migration.ts')
      workspaceStorage(root, 'apply', workspaceStorage(root).digest)
    }
    const store = new WorkspaceV2Store(root, scope)
    const elapsed = [], written = [], lag = []
    try {
      for (let i=0; i<26; i++) {
        const name = operation === 'mixed' ? ['goal','read','receipt','close'][i % 4] : operation
        const body = request(name)
        const bytes = writes()
        const start = performance.now()
        const timer = delay(1).then(() => Math.max(0, performance.now() - start - 1))
        const at = performance.now()
        if (name === 'goal') store.updateWorkspace(body, space.id, {goal:'合成目标' + i})
        if (name === 'read') store.readResult(reads[i].id, body)
        if (name === 'receipt') store.recordGroupSay(body, session)
        if (name === 'close') store.closeEngagement(tasks[i].id)
        elapsed.push(performance.now() - at)
        written.push(writes() - bytes)
        lag.push(await timer)
      }
      console.log(JSON.stringify({mode, n, operation, size:Buffer.byteLength(raw), ms:pair(elapsed), bytes:pair(written), lag:pair(lag)}))
    } finally { store.dispose() }
  }
}

try {
  const seed = new WorkspaceV2Store(root, scope, 40, {rosterGroups:true})
  const {workspace} = seed.createWorkspace(request('new'), {name:'合成基准'})
  const {session} = seed.createSession(request('group'), workspace.id, {title:'核对'})
  seed.dispose()
  const template = JSON.parse(readFileSync(path, 'utf8'))
  for (const n of [0, 1000, 5000, 10000]) {
    for (const operation of ['goal','read','receipt','close','mixed']) {
      const bench = prepare(template, workspace, session, n, operation)
      for (const mode of process.argv.includes('--baseline') ? ['json'] : ['json','sqlite']) {
        await bench(mode)
      }
    }
  }
} finally { rmSync(root, {recursive:true, force:true}) }
