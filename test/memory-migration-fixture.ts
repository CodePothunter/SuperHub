/** ⑤ 迁移测试与演练用的合成脑：虚构的字帖、工作区和成员，按脑目录算出 scope 后装进旧格式文件。不读真实脑。 */
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { legacyPaths } from '../src/dsh/memory-legacy-migration.ts'
import { dialogueKey } from '../src/dsh/workspace-speaker-id.ts'
import { workspaceBoardFile, workspaceScope } from '../src/dsh/workspace-v2-store.ts'

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'memory-migration')
export const HEALTH = 'ws-health', DEV = 'ws-dev', OLD = 'ws-old'
const fixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf8')
const write = (path: string, text: string) => { mkdirSync(dirname(path), {recursive: true}); writeFileSync(path, text) }

export function ledgerPath(root: string, scope: string, workspaceId: string, sessionId: string, traceId = 'initial') {
  const area = dialogueKey(scope, workspaceId), room = dialogueKey(area, sessionId)
  const parts = [root, 'ops', 'superhub-v2-dialogues', area, room]
  if (traceId !== 'initial') parts.push('traces', dialogueKey(traceId))
  return join(...parts, 'ledger.jsonl')
}

/** 装一份旧格式的脑：staff（schema 2 或 1）、整理队列、资料库索引、看板与群账本；给了 chiefHome 时另装私聊收件回执。 */
export function installLegacyBrain(root: string, options: {staff?: 'v2' | 'v1'; chiefHome?: string} = {}) {
  mkdirSync(join(root, 'ops'), {recursive: true})
  const scope = workspaceScope(root)
  const paths = legacyPaths(root, scope)
  write(paths.staff, fixture(options.staff === 'v1' ? 'legacy-staff-v1.json' : 'legacy-staff.json'))
  write(paths.learning, fixture('legacy-learning.json'))
  write(paths.library, fixture('legacy-library-index.json').replace('__SCOPE__', scope))
  const board = JSON.parse(fixture('dialogues/board.json')) as {sessions: {id: string; workspaceId: string}[]}
  write(join(root, workspaceBoardFile(scope)), JSON.stringify({schema: 2, delegations: [], decisions: [], receipts: {}, ...board}) + '\n')
  for (const name of readdirSync(join(FIXTURES, 'dialogues')).filter(file => file.endsWith('.jsonl'))) {
    const [sessionId, traceId] = name.replace(/\.jsonl$/, '').split('.') as [string, string]
    const session = board.sessions.find(row => row.id === sessionId)!
    write(ledgerPath(root, scope, session.workspaceId, sessionId, traceId), fixture('dialogues/' + name))
  }
  if (options.chiefHome) {
    const hash = createHash('sha256').update(JSON.stringify(scope)).digest('hex')
    const receipts = JSON.parse(fixture('liaison-receipts.json')) as {requestId: string; text: string; receivedAt: string; context?: unknown}[]
    write(join(options.chiefHome, 'superhub', hash, 'intake.json'), JSON.stringify({schema: 1, scope, requests: {},
      // 与宿主 SuperhubIntake 写下的原话回执同形（宿主启动时会读这份文件）。
      entries: receipts.map((source, index) => ({receipt: {id: `r-${index}`, scope, version: 1, updatedAt: source.receivedAt, history: [],
        source: {id: `s-${index}`, channel: 'web', ...source},
        items: [{id: `i-${index}`, title: source.text.slice(0, 100), text: source.text, span: {start: 0, end: source.text.length}, intent: 'conversation',
          state: 'conversation', restrictions: [], reason: '', goalIds: [], goalDisposition: 'unassigned'}]},
      commands: [], pending: [], cancelled: []}))}))
  }
  return {scope, paths}
}
