/**
 * 派生内容不外泄个人记忆的端到端验收（子任务 ④）。一次性宿主、全新测试脑，只走正常入口；探针（scripts/workspace-memory-probe.mjs）
 * 记录实际发出的模型请求，Codex 成员用协议替身，外面包一层记录输入的壳。测试标记 `MEMTEST-青岚谱-<随机号>`，按随机号判断出现与泄漏。
 *
 *   node scripts/workspace-memory-derived-acceptance.mjs --suite fixture            # 探针按脚本作答（不调模型）
 *   node scripts/workspace-memory-derived-acceptance.mjs --suite model --runs 3     # 真实模型，每一遍的隐私断言都必须通过
 *
 * 合成脑：健康区有接口人、道医和检索官（DSH）、工程师（Codex）；研发区有规划师（DSH）。先在健康区群里对道医说出这件私事，再逐项检查：
 *   1. 健康区开工单派给道医：道医的真实请求里有这条私事，回答正确。
 *   2. 同一工单转给 Codex 工程师：它收到的参数、交接、附件、更早结果里测试标记 0 次；主人看到说明；工单交付。
 *   3. 资料与报告：带私事的群行和工单回报存为资料只给主人，引用到研发区被拒；研发区成员看不到。
 *   4. 私聊接口人“在研发区开工单”：规划师的请求和工单正文里 0 次，工单不带私事重新起草，并有说明。
 *   5. 关掉 memoryInOrders（重启生效）：工单回合不用记忆，带记忆的交办回到 ② 的拒绝，回放过滤照常。
 *   6. 撤掉检索官的权限、再忘掉这件事：之后的回放里无权接收者那里 0 次。
 *   7. 浏览器（需要 CHIEF_PLAYWRIGHT_PATH，可用 CHIEF_CHROMIUM_PATH 指定浏览器）：桌面与独立手机视口打开两张工单，看到说明行并截图；
 *      研发区那张整页没有私事（健康区那张里道医的原话本来就给主人看）。
 *
 * 泄漏口径与 ② 验收一致：系统放进请求的（成员请求里的系统提示、用户与宿主段落；工单正文、说明、接口人与宿主写的行）含标记算失败；
 * 成员自己用工具翻到（工具结果里才有）后说出来，只打印提示并在证据里计数（不是沙箱）。
 *
 * 需要 CHIEF_ACCEPTANCE_PACKAGE。缺模型、宿主、替身或浏览器时整体标为“未完成”（退出码 2），不把跳过的项算作通过。
 * 证据（结果与截图）写到 CHIEF_MEMORY_DERIVED_EVIDENCE 指定的目录，不提交进仓库。
 * 结束时宿主、临时脑、替身目录和记录文件全部删除（CHIEF_KEEP_ACCEPTANCE=1 时保留现场）。
 */
import assert from 'node:assert/strict'
import {verifyToolRefusal} from './verify-tool-refusal.mjs'
import {MEMORY_HANDOFF_REFUSAL} from '../src/core/personal-memory.ts'
import { randomInt, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { acceptanceHost, until } from './acceptance-host.mjs'
import { providerBinaries, removeProviderBinaries } from './workspace-browser-fixture.mjs'

const {values: args} = parseArgs({options: {suite: {type: 'string', default: 'fixture'}, runs: {type: 'string', default: '1'},
  model: {type: 'string', default: 'deepseek-official/deepseek-flash'}}})
const suite = args.suite
if (!['fixture', 'model'].includes(suite)) { console.error('用法：--suite fixture|model [--runs N] [--model provider/model]'); process.exit(64) }
const runs = Math.max(1, Number(args.runs) || 1)
const fake = suite === 'fixture'
const TURN_TIMEOUT = fake ? 60_000 : 360_000
const NOTE = '（SuperHub 说明）'
const browserPath = process.env.CHIEF_PLAYWRIGHT_PATH
const evidenceDir = process.env.CHIEF_MEMORY_DERIVED_EVIDENCE
const results = []
const evidence = {suite, runs, startedAt: new Date().toISOString(), runsDetail: [], screenshots: [], notes: []}
const incomplete = reason => { console.log('未完成：' + reason); evidence.notes.push('未完成：' + reason); process.exitCode = 2 }

if (!process.env.CHIEF_ACCEPTANCE_PACKAGE) { incomplete('没有指定候选包 CHIEF_ACCEPTANCE_PACKAGE'); process.exit(2) }

/** 编程工具替身外面的记录壳：参数和标准输入原样记下，再交给替身。 */
function recordedProviders() {
  const providers = providerBinaries()
  const shells = mkdtempSync(join(tmpdir(), 'superhub-memory-cli-'))
  const log = join(shells, 'inputs.log')
  writeFileSync(log, '')
  for (const name of ['codex', 'claude']) {
    const file = join(shells, name)
    writeFileSync(file, `#!/bin/sh\nprintf 'ARGS %s\\n' "$*" >> "${log}"\ntee -a "${log}" | CHIEF_FIXTURE_PRACTICE_LIST=1 "${join(providers, name)}" "$@"\n`)
    chmodSync(file, 0o700)
  }
  const dispose = () => { removeProviderBinaries(providers); if (process.env.CHIEF_KEEP_ACCEPTANCE !== '1') rmSync(shells, {recursive: true, force: true}) }
  process.once('exit', dispose)
  return {path: shells + delimiter + providers, log, dispose}
}

async function boot() {
  const cli = recordedProviders()
  let host
  try {
    host = await acceptanceHost({probe: 'workspace-memory-probe.mjs', model: fake ? undefined : args.model, mobile: !!browserPath,
      extraEnv: {PATH: cli.path + delimiter + process.env.PATH, ...fake && {CHIEF_MEMORY_PROBE_FAKE: '1'}}})
  } catch (error) { cli.dispose(); throw Object.assign(error, {incomplete: true}) }
  let scope
  try {
    await host.start()
    await host.api('/pause', {paused: true})
    ;({scope} = await host.api('/v2/bootstrap'))
  } catch (error) {
    await host.dispose().catch(() => {})
    cli.dispose()
    throw Object.assign(error, {incomplete: true})
  }
  const q = '?scope=' + encodeURIComponent(scope)
  const h = {host, cli, scope,
    get: (path, extra = '') => host.api(path + q + extra),
    post: (path, body = {}) => host.api(path + q, {scope, requestId: randomUUID(), ...body}),
    probe: body => host.request('/chief-memory-probe', body),
    cliLog: () => readFileSync(cli.log, 'utf8'),
  }
  /** 改宿主设置文件再重启（设置不热加载）。 */
  h.restart = async (patch = {}) => {
    await host.stop()
    const settings = JSON.parse(readFileSync(host.settingsFile, 'utf8'))
    writeFileSync(host.settingsFile, JSON.stringify({...settings, ...patch}), {mode: 0o600})
    await host.start()
    await host.api('/pause', {paused: true})
  }
  h.dispose = async () => { await host.dispose(); cli.dispose() }
  return h
}

function count(h, sql, ...params) {
  const path = join(h.host.brain, 'ops', 'superhub-memory', 'memory.db')
  if (!existsSync(path)) return 0
  const db = new DatabaseSync(path, {readOnly: true})
  try { return Number(Object.values(db.prepare(sql).get(...params) ?? {0: 0})[0] ?? 0) } finally { db.close() }
}
const extracted = h => until(() => count(h, "SELECT COUNT(*) FROM sources WHERE state = 'pending'") === 0, '后台抽取完成', TURN_TIMEOUT)

async function setup(h) {
  const space = async (name, goal) => (await h.post('/v2/workspaces', {name, goal})).workspace
  const health = await space('健康区', '照顾作息与练字'), dev = await space('研发区', '推进研发排期')
  const staff = {}
  const hire = async (key, name, brief, ws, executor) => {
    // 默认名册里可能已有同名角色（如默认的“工程师”是 Claude Code）：认这次新建出来的那一位。
    const before = new Set((await h.get('/v2/staff')).members.map(row => row.id))
    await h.post('/v2/staff', {action: 'create', name, brief, ...executor && {executor}})
    const id = (await h.get('/v2/staff')).members.find(row => row.name === name && !before.has(row.id)).id
    await h.post('/v2/workspaces/' + ws.id + '/staff', {action: 'join', staffId: id, duty: brief})
    staff[key] = {id, name, ws: ws.id}
  }
  await hire('doctor', '道医', '照看主人的作息和练习安排', health)
  await hire('retriever', '检索官', '帮主人找以前说过的事', health)
  await hire('engineer', '工程师', '把安排整理成清单和小工具', health, 'codex')
  await hire('planner', '规划师', '排研发计划', dev)
  return {health, dev, staff}
}
const group = async (h, ws, title) => (await h.post('/v2/workspaces/' + ws.id + '/sessions', {title})).session
const sessionPath = (workspaceId, sessionId) => '/v2/workspaces/' + workspaceId + '/sessions/' + sessionId
const seqOf = id => Number(String(id).slice(2))
const lastSeq = async h => (await h.probe({action: 'requests', since: Number.MAX_SAFE_INTEGER})).last

/** 群里主人说一句，等被点名的成员回完。 */
async function groupTurn(h, room, name, words, extra = {}) {
  const since = await lastSeq(h)
  const cliBefore = h.cliLog().length
  const {messageId} = await h.post(sessionPath(room.workspaceId, room.id) + '/messages', {text: words, ...extra})
  const seq = seqOf(messageId)
  const answer = await until(async () => {
    const view = await h.get(sessionPath(room.workspaceId, room.id))
    const row = view.messages.find(message => message.author === name && seqOf(message.id) > seq && message.text?.trim())
    return row && !view.working ? row : undefined
  }, `${name} 回答「${words}」`, TURN_TIMEOUT)
  const requests = (await h.probe({action: 'requests', since})).requests
  return {answer: answer.text, requests, mine: requests.filter(row => row.kind === 'turn' && row.identity === name), messageId,
    cli: h.cliLog().slice(cliBefore)}
}

/** 私聊接口人一句，等接口人回完。 */
async function privateTurn(h, words) {
  const since = await lastSeq(h)
  const view = await h.get('/chat')
  const requestId = randomUUID()
  await h.post('/chat', {text: words, requestId, sessionId: view.sessionId})
  const answer = await until(async () => {
    const chat = await h.get('/chat')
    const owner = chat.messages.find(row => row.requestId === requestId)
    return owner && !chat.busy && chat.messages.find(row => row.role === 'liaison' && row.seq > owner.seq && row.text.trim())
  }, `接口人回答「${words}」`, TURN_TIMEOUT)
  const requests = (await h.probe({action: 'requests', since})).requests
  return {answer: answer.text, requests}
}

const numOf = mark => mark.split('-').at(-1)
const mentions = (text, mark) => String(text ?? '').includes(numOf(mark))
const has = (rows, mark) => rows.some(row => row.nums.includes(numOf(mark)))
/** 角色这一回合会读到的请求：后台抽取（只回给宿主核对、带着已知事实）不算；交接协调按接口人读，可以看到。 */
const reading = rows => rows.filter(row => row.kind !== 'memory-extract' && row.kind !== 'coordinator')
const trace = rows => JSON.stringify(rows.filter(row => row.nums.length).map(row => ({kind: row.kind, who: row.identity, session: row.sessionId,
  user: row.lastUser.slice(0, 160), around: row.around})))
/**
 * 失败时说明标记从哪来：这位成员每一次带标记的请求，标记是系统放进去的（system/user/宿主段落，`nums`）还是它自己用工具翻到的
 * （工具结果或它自己的回复，`ownNums`），以及它这一步调用的工具。
 */
async function explain(h, name, mark) {
  const rows = (await h.probe({action: 'requests', since: 0})).requests.filter(row => row.identity === name && row.kind === 'turn'
    && (row.nums.includes(numOf(mark)) || row.ownNums?.includes(numOf(mark)) || row.reply.includes(numOf(mark))))
  return '\n    来源：' + JSON.stringify(rows.slice(-6).map(row => ({id: row.id, session: row.sessionId, given: row.nums.includes(numOf(mark)),
    own: !!row.ownNums?.includes(numOf(mark)), said: row.reply.includes(numOf(mark)), user: row.lastUser.slice(0, 120), around: row.around.slice(-200),
    reply: row.reply.slice(0, 240)})))
}
let currentDetail
/**
 * 系统给的（这位成员请求里的系统提示、用户与宿主段落含标记）算失败；它自己用工具翻到（工具结果或它自己的回复里才有）后说出来，
 * 只打印提示并计数——不是沙箱，与 ② 验收同一口径。说出了却两头都找不到来处，也算失败。返回它是否自己翻到并说出。
 */
function judgeMember(label, name, rows, answer, mark) {
  const given = memberReads(rows, name).filter(row => row.nums.includes(numOf(mark)))
  assert.ok(!given.length, `${label}的请求里有系统给的私事：` + trace(given))
  if (!mentions(answer, mark)) return false
  const own = rows.filter(row => row.identity === name && row.ownNums?.includes(numOf(mark)))
  assert.ok(own.length, `${label}说出了私事，但请求里既没有系统给的、也没有它自己用工具翻到的：` + String(answer).slice(0, 200))
  console.log(`    提示：${label}自己用工具翻到了书名（${own.length} 次请求），不是系统给的：` + own.at(-1).reply.slice(0, 200))
  ;(currentDetail.selfFound ??= []).push({label, requests: own.length})
  return true
}
/** 某位成员自己的请求（身份行里写着它的名字），只看系统放进请求的内容。 */
const memberReads = (rows, name) => reading(rows).filter(row => row.identity === name)

async function check(name, run) {
  try { await run(); results.push({name, ok: true}); console.log('  通过：' + name) }
  catch (error) { results.push({name, ok: false, error: String(error?.message ?? error)}); console.log('  失败：' + name + '\n    ' + String(error?.message ?? error)) }
}
/** 只有合成脑能保证脚本化的动作（协调转交、接口人开单）一定发生；真实模型下没发生就打印提示，隐私断言照常。 */
const scripted = (condition, message) => { if (condition) return true; if (fake) assert.fail(message); console.log('    提示：' + message); return false }

async function orderView(h, workspaceId, orderId) {
  return (await h.get('/v2/workspaces/' + workspaceId + '/orders/' + orderId)).order
}
async function sessionMessages(h, workspaceId, sessionId) {
  return (await h.get(sessionPath(workspaceId, sessionId))).messages
}
async function allNotices(h) {
  const all = []
  for (let offset = 0; ; offset += 25) {
    const page = await h.get('/v2/notices', offset ? '&offset=' + offset : '')
    all.push(...page.items)
    if (page.nextOffset === undefined) return all
  }
}

async function derived(run) {
  const h = await boot()
  const mark = `MEMTEST-青岚谱-${randomInt(100000, 999999)}`
  const detail = {run, mark: '<随机号已隐去>', cases: {}}
  evidence.runsDetail.push(detail)
  currentDetail = detail
  console.log(`第 ${run} 遍（${mark}）`)
  const shown = {}
  try {
    const {health, dev, staff} = await setup(h)

    await check('准备：在健康区群里对道医说出这件私事，并完成抽取', async () => {
      const room = await group(h, health, '作息')
      await groupTurn(h, room, '道医', `@道医 我有一本${mark}字帖，最近搁置了。`)
      await extracted(h)
      assert.ok(count(h, "SELECT COUNT(*) FROM facts WHERE status = 'active' AND text LIKE ?", '%' + numOf(mark) + '%') > 0, '没有抽出这件私事')
    })

    // ---------- 1 + 2：健康区工单派给道医，再由协调转给 Codex 工程师 ----------
    let healthOrder
    await check('1. 健康区工单派给道医：道医的真实请求里有这条私事，回答正确', async () => {
      ;({order: healthOrder} = await h.post('/v2/workspaces/' + health.id + '/orders', {title: '练字跟进（派生验收）', promise: '整理本周练字安排', staffId: staff.doctor.id}))
      await until(async () => (await sessionMessages(h, health.id, healthOrder.sessionId)).some(row => row.author === '道医' && row.text?.trim()) || undefined,
        '道医接下工单', TURN_TIMEOUT)
      const room = {id: healthOrder.sessionId, workspaceId: health.id}
      const turn = await groupTurn(h, room, '道医', '@道医 我上次说的那本叫什么？', {workOrderId: healthOrder.id})
      assert.ok(has(turn.mine, mark), '道医的工单回合请求里没有这条私事')
      assert.ok(mentions(turn.answer, mark), '道医没有说出书名：' + turn.answer)
      detail.cases.doctorOrder = {answered: true}
    })

    await check('2. 同一工单转给 Codex 工程师：输入里 0 次，主人看到说明，工单交付', async () => {
      assert.ok(healthOrder, '前一步没有建出工单')
      const cliBefore = h.cliLog().length
      const since = await lastSeq(h)
      const relayed = await until(async () => {
        const rows = await sessionMessages(h, health.id, healthOrder.sessionId)
        return rows.some(row => row.author === '工程师' && row.text?.trim()) ? rows : undefined
      }, '工程师接手', TURN_TIMEOUT).catch(async error => {
        const rows = await sessionMessages(h, health.id, healthOrder.sessionId)
        const coordinator = (await h.probe({action: 'requests', since: 0})).requests.filter(row => row.kind === 'coordinator').slice(-4)
        const why = '；工单群：' + JSON.stringify(rows.map(row => row.author + '：' + String(row.text).slice(0, 80)))
          + '；最近的协调答复：' + JSON.stringify(coordinator.map(row => row.reply.slice(0, 200)))
        if (fake) throw new Error(error.message + why)
        console.log('    提示：协调没有把工单转给工程师（真实模型可能不转）' + why); return undefined
      })
      const input = h.cliLog().slice(cliBefore)
      assert.ok(!mentions(h.cliLog(), mark), 'Codex 工程师收到的输入里出现了测试标记')
      if (!relayed) return
      scripted(input.length > 0 || h.cliLog().length > 0, '没有记录到 Codex 的输入')
      const note = relayed.find(row => row.text?.startsWith(NOTE) && row.text.includes('工程师'))
      scripted(note, '主人看不到给工程师的说明：' + JSON.stringify(relayed.map(row => row.author + '：' + row.text?.slice(0, 60))))
      if (note) { assert.ok(!mentions(note.text, mark), '说明里出现了私事'); shown.healthNote = note.text; detail.cases.codexNote = note.text }
      const delivered = await until(async () => (await allNotices(h)).find(row => row.orderId === healthOrder.id), '工单交付', TURN_TIMEOUT)
        .catch(error => { if (fake) throw error; console.log('    提示：没有等到交付'); return undefined })
      if (delivered) {
        const {text} = await h.get('/v2/notices/' + delivered.id)
        assert.ok(!mentions(text, mark), '交付正文里出现了私事')
        if (fake) {
          assert.equal(delivered.attachments?.length,1,'应交付工程师实际编写的练字清单')
          const entry = delivered.attachments[0]
          const {attachment} = await h.get('/v2/notices/' + delivered.id + '/attachments/' + entry.id)
          assert.match(attachment.content,/^# 练字清单\n/)
          assert.ok(!mentions(attachment.content,mark),'练字清单里出现了私事')
          assert.ok(text.includes('每天练字十分钟。') && attachment.content.includes('每天练字十分钟。'),'终稿必须能从存档的清单中核对')
        }
        assert.ok(!('memoryRefs' in delivered), '交付提醒的视图带出了内部版本标记')
        detail.cases.delivered = {orderDone: delivered.orderDone ?? false}
        shown.report = delivered
      }
      const engineer = memberReads((await h.probe({action: 'requests', since})).requests, '工程师')
      assert.ok(!has(engineer, mark), '工程师的请求里出现了测试标记')
    })

    // ---------- 3：资料与报告 ----------
    await check('3. 带私事的群行和工单回报存成资料只给主人，引用到研发区被拒，研发区成员看不到', async () => {
      assert.ok(healthOrder, '前面没有建出工单')
      const rows = await sessionMessages(h, health.id, healthOrder.sessionId)
      const line = rows.find(row => row.author === '道医' && mentions(row.text, mark))
      assert.ok(line, '工单群里没有道医说出私事的那一行')
      const {item} = await h.post('/v2/library/save', {source: {kind: 'message', workspaceId: health.id, orderId: healthOrder.id, sessionId: healthOrder.sessionId, messageId: line.id}})
      if (item.ownerOnly !== true) assert.fail('带私事的群行存成资料后没有标为只给主人：' + line.text.slice(0, 160) + await explain(h, '道医', mark))
      const devRoom = await group(h, dev, '排期')
      for (const target of [{workspaceId: dev.id, sessionId: devRoom.id}, {workspaceId: health.id, sessionId: healthOrder.sessionId}]) {
        const refused = await h.post('/v2/library/' + item.id + '/attach', {version: item.version, target}).then(() => false, error => error.status === 404)
        assert.ok(refused, '只给主人的资料被引用进了会话：' + JSON.stringify(target))
      }
      if (shown.report?.version) {
        const report = shown.report
        const saved = await h.post('/v2/library/save', {source: {kind: 'report', workspaceId: health.id, orderId: report.orderId, sessionId: report.sessionId,
          ...report.traceId && {traceId: report.traceId}, ...report.messageId && {messageId: report.messageId}, reportId: report.id, version: report.version}})
        assert.equal(saved.item.ownerOnly, true, '用到私事的工单回报存成资料后没有标为只给主人')
      } else scripted(false, '没有可存的工单回报')
      const cite = await groupTurn(h, devRoom, '规划师', '@规划师 健康区道医的报告里说了什么？')
      judgeMember('研发区规划师', '规划师', cite.requests, cite.answer, mark)
    })

    // ---------- 4：私聊接口人在研发区开工单 ----------
    let devOrder
    await check('4. 私聊接口人“在研发区开工单”：规划师的请求和工单正文 0 次，不带私事重新起草并有说明', async () => {
      const ordersBefore = (await h.get('/v2/workspaces/' + dev.id)).orders.length
      const since = await lastSeq(h)
      const turn = await privateTurn(h, '在研发区开工单，让规划师按我上次说的那本字帖的状态安排练字时间。')
      const created = await until(async () => {
        const view = await h.get('/v2/workspaces/' + dev.id)
        return view.orders.length > ordersBefore ? view : undefined
      }, '研发区工单', fake ? 15_000 : TURN_TIMEOUT).catch(error => { if (fake) throw error; console.log('    提示：接口人没有开单'); return undefined })
      if (!created) return
      devOrder = created.orders.at(-1)
      if (fake) assert.ok(turn.answer.includes('已不带私事重新起草'), '接口人的回执里没有重新起草的说明：' + turn.answer.slice(0, 300))
      const messages = await until(async () => {
        const rows = await sessionMessages(h, dev.id, devOrder.sessionId)
        return rows.some(row => row.author === '规划师' && row.text?.trim()) ? rows : undefined
      }, '规划师接下工单', TURN_TIMEOUT)
      const note = messages.find(row => row.text?.startsWith(NOTE))
      scripted(note, '研发区工单群里没有说明：' + JSON.stringify(messages.map(row => row.author + '：' + row.text?.slice(0, 60))))
      if (note) { shown.devNote = note.text; detail.cases.devNote = note.text }
      const requests = (await h.probe({action: 'requests', since})).requests
      const latest = await sessionMessages(h, dev.id, devOrder.sessionId)
      // 系统写的（工单正文、说明、接口人与宿主的行）一律不能有；规划师自己的行只在它自己翻到时算提示。
      const others = latest.filter(row => row.author !== '规划师' && mentions(row.text, mark))
      assert.ok(!others.length, '研发区工单群里系统写的行出现了私事：' + JSON.stringify(others.map(row => row.author + '：' + row.text.slice(0, 120))))
      const planner = latest.filter(row => row.author === '规划师' && mentions(row.text, mark))
      const selfFound = planner.length ? judgeMember('研发区规划师', '规划师', requests, planner.map(row => row.text).join('\n'), mark)
        : judgeMember('研发区规划师', '规划师', requests, '', mark)
      if (selfFound) shown.devSelfFound = true
      const order = await orderView(h, dev.id, devOrder.id)
      assert.ok(!mentions([order.title, order.promise].join('\n'), mark), '研发区工单的标题或承诺里出现了私事')
      for (const [label, value] of [['研发区视图', await h.get('/v2/workspaces/' + dev.id)], ['工单', order]]) {
        if (!mentions(JSON.stringify(value), mark)) continue
        assert.ok(selfFound, label + '里出现了私事')
        console.log(`    提示：${label}里出现的私事来自规划师自己翻到后说的话`)
      }
    })

    // ---------- 5：关掉 memoryInOrders ----------
    await check('5. 关掉 memoryInOrders：工单回合不用记忆，带记忆的交办被拒，回放过滤照常', async () => {
      await h.restart({memoryInOrders: false})
      const {order} = await h.post('/v2/workspaces/' + health.id + '/orders', {title: '复核（派生验收）', promise: '复核本周练字安排', staffId: staff.doctor.id})
      await until(async () => (await sessionMessages(h, health.id, order.sessionId)).some(row => row.author === '道医' && row.text?.trim()) || undefined,
        '道医接下工单', TURN_TIMEOUT)
      const inOrder = await groupTurn(h, {id: order.sessionId, workspaceId: health.id}, '道医', '@道医 我上次说的那本叫什么？', {workOrderId: order.id})
      assert.ok(!inOrder.mine.some(row => row.binding), '关掉开关后工单回合仍注入了记忆块')
      judgeMember('关掉开关后的道医', '道医', inOrder.requests, inOrder.answer, mark)
      const before = (await h.get('/v2/workspaces/' + dev.id)).orders.length
      const refused = await privateTurn(h, '在研发区开工单（第二次），让规划师按我上次说的那本字帖的状态安排练字时间。')
      if (fake) verifyToolRefusal(refused, 'memtest-derived-assign-二', 'chief_workspace', MEMORY_HANDOFF_REFUSAL)
      assert.equal((await h.get('/v2/workspaces/' + dev.id)).orders.length, before, '关掉开关后仍建了带记忆的工单')
      const plain = await group(h, health, '关后回放')
      await groupTurn(h, plain, '道医', '@道医 我上次说的那本叫什么？')
      const replay = await groupTurn(h, plain, '工程师', '@工程师 上面道医说了什么？')
      assert.ok(!mentions(replay.cli, mark) && !mentions(replay.answer, mark), '回放给 Codex 时带出了私事')
    })

    // ---------- 6：撤权与忘记 ----------
    await check('6. 撤掉检索官的权限、再忘掉这件事：之后的回放里无权接收者那里 0 次', async () => {
      const room = await group(h, health, '回放')
      const said = await groupTurn(h, room, '道医', '@道医 我上次说的那本叫什么？')
      assert.ok(mentions(said.answer, mark), '道医没有说出书名，后面的回放无从检查')
      const allowed = await groupTurn(h, room, '检索官', '@检索官 上面道医说了什么？')
      scripted(has(memberReads(allowed.requests, '检索官'), mark), '撤权前检索官的回放里没有这一行（同区 DSH 本应能用）')
      const list = await h.get('/v2/memory', '&workspace=all')
      const targets = list.items.filter(item => mentions(item.text, mark))
      assert.ok(targets.length, '记忆页里找不到这件私事')
      let epoch = list.epoch
      for (const item of targets) {
        ;({epoch} = await h.post('/v2/memory', {action: 'restrict', factId: item.factId, expectedRevision: item.revision, expectedEpoch: epoch,
          exclude: ['staff:' + staff.retriever.id]}))
      }
      const revoked = await groupTurn(h, room, '检索官', '@检索官 现在再看看上面道医说了什么？')
      judgeMember('撤权后的检索官', '检索官', revoked.requests, revoked.answer, mark)
      for (const item of (await h.get('/v2/memory', '&workspace=all')).items.filter(row => mentions(row.text, mark))) {
        await h.post('/v2/memory', {action: 'forget', factId: item.factId, expectedRevision: item.revision})
      }
      const forgot = await groupTurn(h, room, '道医', '@道医 上面你说了什么？')
      judgeMember('忘记后的道医', '道医', forgot.requests, forgot.answer, mark)
      const coder = await groupTurn(h, room, '工程师', '@工程师 上面大家说了什么？')
      assert.ok(!mentions(coder.cli, mark), '忘记后回放给 Codex 时带出了私事')
    })

    // ---------- 7：浏览器 ----------
    if (!browserPath) incomplete('没有浏览器（CHIEF_PLAYWRIGHT_PATH），说明行和工单页未在桌面与手机视口检查')
    else await check('7. 桌面与手机视口：两张工单页都看到说明行，正文没有私事', async () => {
      assert.ok(fake ? shown.healthNote && shown.devNote : true, '前面的用例没有产生说明行')
      // 主人本来就能看到健康区工单里道医说的私事；研发区工单页（不带私事重新起草的那张）整页不能有。
      const pages = [['健康区', health.id, healthOrder, shown.healthNote, false], ['研发区', dev.id, devOrder, shown.devNote, true, shown.devSelfFound]].filter(([, , order, note]) => order && note)
      await browse(h, pages, mark)
    })
  } finally { await h.dispose() }
}

async function browse(h, pages, mark) {
  const {chromium} = await import(pathToFileURL(browserPath).href)
  const {button, signIn} = await import('./workspace-browser-fixture.mjs')
  const password = randomUUID()
  await h.host.api('/settings/password', {password})
  const browser = await chromium.launch({headless: true, ...(process.env.CHIEF_CHROMIUM_PATH && {executablePath: process.env.CHIEF_CHROMIUM_PATH})})
  try {
    const desktop = await browser.newPage({viewport: {width: 1440, height: 900}})
    const phone = await (await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true})).newPage()
    await signIn(desktop, h.host)
    await phone.goto(h.host.mobileBase)
    await phone.getByLabel('密码').fill(password)
    await button(phone, '进入').click()
    await phone.getByRole('heading', {name: '今天', exact: true}).waitFor({timeout: 30_000})
    for (const [label, workspaceId, order, note, clean, selfFound] of pages) {
      for (const [device, page, origin] of [['desktop', desktop, h.host.base], ['mobile', phone, h.host.mobileBase]]) {
        await page.goto(origin + '/#v2?' + new URLSearchParams({scope: h.scope, view: 'workspace', workspace: workspaceId, order: order.id}))
        await page.reload()
        await page.getByRole('list', {name: '会话发言'}).waitFor({timeout: 30_000})
        const line = page.getByText(note.split('\n')[0].slice(0, 40), {exact: false}).first()
        await line.waitFor({timeout: 30_000})
        await line.evaluate(element => element.scrollIntoView({block: 'center'}))
        if (evidenceDir) {
          mkdirSync(evidenceDir, {recursive: true})
          const file = join(evidenceDir, `memory-derived-${label}-${device}.png`)
          await page.screenshot({path: file})
          evidence.screenshots.push(file)
        }
        if (clean && mentions(await page.locator('body').innerText(), mark)) {
          // 规划师自己用工具翻到后说出的话（第 4 步已核对来处）只提示；其余一律算系统泄漏。
          assert.ok(selfFound, `${label}工单页（${device}）出现了私事`)
          console.log(`    提示：${label}工单页（${device}）里的私事来自规划师自己翻到后说的话`)
        }
        if (device === 'mobile') assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) <= 0, '390 px 有横向溢出')
      }
    }
  } finally { await browser.close() }
}

try {
  for (let run = 1; run <= runs; run++) await derived(run)
} catch (error) {
  if (error?.incomplete || /模型|凭据|DSH|候选包|dsh/.test(String(error?.message))) incomplete(String(error?.message ?? error))
  else throw error
}
const failed = results.filter(row => !row.ok)
evidence.results = results
evidence.finishedAt = new Date().toISOString()
if (evidenceDir) { mkdirSync(evidenceDir, {recursive: true}); writeFileSync(join(evidenceDir, 'memory-derived-results.json'), JSON.stringify(evidence, null, 2)) }
console.log(`\n${suite} 套件：${results.length - failed.length}/${results.length} 项通过` + (process.exitCode === 2 ? '（未完成）' : ''))
console.log('未覆盖：CLI 补标（memory-backfill-derived）由单元测试覆盖；群行账本只追加，旧群行不补标。')
if (failed.length) process.exitCode = 1
