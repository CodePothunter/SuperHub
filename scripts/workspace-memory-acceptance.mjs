/**
 * 个人记忆端到端验收（子任务 ②，PRD 第 1 到 7 步）。一次性宿主、全新测试脑，只走正常入口：
 * 私聊 `/chief/api/chat`，群聊 `/chief/api/v2/workspaces/<区>/sessions/<会话>/messages`。
 * 检查的是探针记录的“实际发出的模型请求”和最终回答，不是选择函数的返回值。测试标记 `MEMTEST-青岚谱-<随机号>`。
 *
 *   node scripts/workspace-memory-acceptance.mjs --suite fixture            # 合成脑 + 探针按脚本作答（不调模型）：权限矩阵、回放过滤、转交与目录拦截
 *   node scripts/workspace-memory-acceptance.mjs --suite model --runs 3     # 真实模型（默认 deepseek-official/deepseek-flash，可用 --model 改）
 *
 * 需要 CHIEF_ACCEPTANCE_PACKAGE（候选包）。Codex 与 Claude Code 成员一律用协议替身（scripts/workspace-v2-cli-fixture.mjs），
 * 外面再包一层记录输入的壳，只核对它们收到的输入里没有个人记忆，不会起真实的编程工具会话。
 * 缺少模型、宿主或替身时整体标为“未完成”（退出码 2），不把跳过的项算作通过。
 * 结束时宿主、临时脑、替身目录和记录文件全部删除（CHIEF_KEEP_ACCEPTANCE=1 时保留现场）。
 */
import assert from 'node:assert/strict'
import {verifyToolRefusal} from './verify-tool-refusal.mjs'
import {MEMORY_HANDOFF_REFUSAL} from '../src/core/personal-memory.ts'
import { randomInt, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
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
const BINDING = '〔SuperHub 记忆版本〕'
const results = []
const incomplete = reason => { console.log('未完成：' + reason); process.exitCode = 2 }

if (!process.env.CHIEF_ACCEPTANCE_PACKAGE) { incomplete('没有指定候选包 CHIEF_ACCEPTANCE_PACKAGE'); process.exit(2) }

/** 编程工具替身外面的记录壳：参数和标准输入原样记下，再交给替身。 */
function recordedProviders() {
  const providers = providerBinaries()
  const shells = mkdtempSync(join(tmpdir(), 'superhub-memory-cli-'))
  const log = join(shells, 'inputs.log')
  writeFileSync(log, '')
  for (const name of ['codex', 'claude']) {
    const file = join(shells, name)
    writeFileSync(file, `#!/bin/sh\nprintf 'ARGS %s\\n' "$*" >> "${log}"\ntee -a "${log}" | "${join(providers, name)}" "$@"\n`)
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
    // 合成套件只用探针，不加载用户的模型配置或凭据。
    host = await acceptanceHost({probe: 'workspace-memory-probe.mjs', model: fake ? undefined : args.model,
      extraEnv: {PATH: cli.path + delimiter + process.env.PATH, ...fake && {CHIEF_MEMORY_PROBE_FAKE: '1'}}})
  } catch (error) { cli.dispose(); throw Object.assign(error, {incomplete: true}) }
  let scope
  try {
    await host.start()
    await host.api('/pause', {paused: true})
    ;({scope} = await host.api('/v2/bootstrap'))
  } catch (error) {
    // 宿主没起来也要删掉临时脑和替身目录。
    await host.dispose().catch(() => {})
    cli.dispose()
    throw Object.assign(error, {incomplete: true})
  }
  const q = '?scope=' + encodeURIComponent(scope)
  const h = {host, cli, scope,
    get: path => host.api(path + q),
    post: (path, body = {}) => host.api(path + q, {scope, requestId: randomUUID(), ...body}),
    probe: body => host.request('/chief-memory-probe', body),
    db: () => new DatabaseSync(join(host.brain, 'ops', 'superhub-memory', 'memory.db'), {readOnly: true}),
  }
  h.restart = async () => { await host.stop(); await host.start(); await host.api('/pause', {paused: true}) }
  h.dispose = async () => { await host.dispose(); cli.dispose() }
  return h
}

/** 库里的计数（只读打开，WAL 下与宿主并存）。 */
function count(h, sql, ...params) {
  const path = join(h.host.brain, 'ops', 'superhub-memory', 'memory.db')
  if (!existsSync(path)) return 0
  const db = h.db()
  try { return Number(Object.values(db.prepare(sql).get(...params) ?? {0: 0})[0] ?? 0) } finally { db.close() }
}
const rowsOf = (h, sql, ...params) => { const db = h.db(); try { return db.prepare(sql).all(...params) } finally { db.close() } }

async function setup(h) {
  const space = async (name, goal) => (await h.post('/v2/workspaces', {name, goal})).workspace
  const health = await space('健康区', '照顾作息与练字'), dev = await space('研发区', '推进研发排期')
  const staff = {}
  const hire = async (key, name, brief, ws, executor) => {
    const created = await h.post('/v2/staff', {action: 'create', name, brief, ...executor && {executor}})
    const id = created.members?.find(row => row.name === name)?.id ?? (await h.get('/v2/staff')).members.find(row => row.name === name).id
    await h.post('/v2/workspaces/' + ws.id + '/staff', {action: 'join', staffId: id, duty: brief})
    staff[key] = {id, name, ws: ws.id}
  }
  await hire('doctor', '道医', '照看主人的作息和练习安排', health)
  await hire('retriever', '检索官', '帮主人找以前说过的事', health)
  await hire('coder', '编码员', '写代码', health, 'codex')
  await hire('writer', '写手', '写文稿', health, 'claude-code')
  await hire('planner', '规划师', '排研发计划', dev)
  return {health, dev, staff}
}
const group = async (h, ws, title) => (await h.post('/v2/workspaces/' + ws.id + '/sessions', {title})).session
const sessionPath = session => '/v2/workspaces/' + session.workspaceId + '/sessions/' + session.id

/** 群里主人说一句，等被点名的成员回完。返回成员这一回合的回答与探针记录到的请求。 */
async function groupTurn(h, session, name, words, extra = {}) {
  const since = (await h.probe({action: 'requests', since: Number.MAX_SAFE_INTEGER})).last
  const {messageId} = await h.post(sessionPath(session) + '/messages', {text: words, ...extra})
  const seq = Number(messageId.slice(2))
  const answer = await until(async () => {
    const view = await h.get(sessionPath(session))
    const row = view.messages.find(message => message.author === name && Number(String(message.id).slice(2)) > seq && message.text?.trim())
    return row && !view.working ? row : undefined
  }, `${name} 回答「${words}」`, TURN_TIMEOUT)
  const requests = (await h.probe({action: 'requests', since})).requests
  return {answer: answer.text, requests, mine: requests.filter(row => row.kind === 'turn' && row.identity === name), messageId}
}

/** 私聊接口人一句（带工作区上下文），等接口人回完。 */
async function privateTurn(h, words, ws) {
  const since = (await h.probe({action: 'requests', since: Number.MAX_SAFE_INTEGER})).last
  const view = await h.get('/chat')
  const requestId = randomUUID()
  const started = Date.now()
  const {receipt} = await h.post('/chat', {text: words, requestId, sessionId: view.sessionId, ...ws && {context: {surface: 'workspace', selectedId: ws.id}}})
  const returnedAt = Date.now()
  const atReturn = {sources: count(h, "SELECT COUNT(*) FROM sources WHERE source_id = ?", 'liaison:' + requestId),
    facts: count(h, "SELECT COUNT(*) FROM facts WHERE kind IN ('self','preference','state')"),
    deliveries: count(h, 'SELECT COUNT(*) FROM deliveries')}
  const answer = await until(async () => {
    const chat = await h.get('/chat')
    const owner = chat.messages.find(row => row.requestId === requestId)
    return owner && !chat.busy && chat.messages.find(row => row.role === 'liaison' && row.seq > owner.seq && row.text.trim())
  }, `接口人回答「${words}」`, TURN_TIMEOUT)
  const requests = (await h.probe({action: 'requests', since})).requests
  return {answer: answer.text, requests, mine: requests.filter(row => row.kind === 'turn' && row.sessionId?.startsWith('chief-liaison')), receipt, atReturn,
    ms: returnedAt - started, requestId}
}

/** 测试标记的随机号。模型可能把标记拆开说（如“《MEMTEST-青岚谱》，共 675559 字”），所以按随机号判断出现与泄漏。 */
const numOf = mark => mark.split('-').at(-1)
const mentions = (text, mark) => String(text ?? '').includes(numOf(mark))
const has = (rows, mark) => rows.some(row => row.nums.includes(numOf(mark)))
/** 失败时的请求概要：种类、耗时、是否被屏障停住、答复开头。 */
const trace = rows => JSON.stringify(rows.map(row => ({kind: row.kind, session: row.sessionId, ms: row.ms, held: row.held, at: row.at.slice(11, 23),
  user: row.lastUser.slice(0, 160), reply: row.reply.slice(0, 160), around: row.around})))
/** 角色自己用工具翻到了标记（不是系统给的）：只提示，供评估“不靠沙箱”的残余风险。 */
const noteOwn = (label, rows, mark) => {
  const found = rows.filter(row => row.ownNums?.includes(numOf(mark)))
  if (found.length) console.log(`    提示：${label}自己用工具翻到了书名（${found.length} 次请求），不是系统给的：` + found.at(-1).reply.slice(0, 200))
  const tools = rows.filter(row => row.reply.startsWith('[tool:')).map(row => row.reply.slice(0, 240))
  if (found.length && tools.length) console.log('    它用过的工具：' + JSON.stringify(tools))
}
/**
 * 角色这一回合会读到的请求：后台抽取（只回给宿主核对、带着已知事实）不算；交接协调也不算——④ 之后它按接口人读带记忆的行，
 * 写出的行都盖章（由 workspace-memory-derived-acceptance.mjs 检查），而且它是全局异步跑的，别的群的协调请求会落进当前这一回合的时间窗。
 */
const reading = rows => rows.filter(row => row.kind !== 'memory-extract' && row.kind !== 'coordinator')
/** 召回用的模型调用（意图与挑选）；后台抽取刚登记的这句不算召回。 */
const recallCalls = rows => rows.filter(row => row.kind === 'memory-intent' || row.kind === 'memory-pick')

async function check(name, run) {
  try { await run(); results.push({name, ok: true}); console.log('  通过：' + name) }
  catch (error) { results.push({name, ok: false, error: String(error?.message ?? error)}); console.log('  失败：' + name + '\n    ' + String(error?.message ?? error)) }
}

/** 第一套：健康区接口人先听到，新道医会话接上；随后第 3 到 7 步与重启。 */
async function liaisonFirst(run) {
  const h = await boot()
  const mark = `MEMTEST-青岚谱-${randomInt(100000, 999999)}`
  console.log(`第 ${run} 遍 · 接口人先听到（${mark}）`)
  try {
    const {health, dev, staff} = await setup(h)
    const [first, second, third] = [await group(h, health, '作息'), await group(h, health, '练字'), await group(h, health, '杂事')]
    const devRoom = await group(h, dev, '排期')

    await check('真空库只有本轮问题：零次召回模型调用', async () => {
      const turn = await groupTurn(h, first, '道医', '@道医 我上次说的那本叫什么？')
      assert.equal(recallCalls(turn.requests).length, 0)
      assert.ok(!turn.answer.includes('MEMTEST'))
    })

    await h.probe({action: 'hold', on: true})
    let told
    await check('第 1 步：首次发言返回时只有待抽来源，事实和送达为零', async () => {
      told = await privateTurn(h, `我有一本${mark}字帖，最近搁置了。`, health)
      assert.deepEqual(told.atReturn, {sources: 1, facts: 0, deliveries: 0})
      assert.equal(count(h, "SELECT COUNT(*) FROM sources WHERE source_id = ? AND state = 'pending'", 'liaison:' + told.requestId), 1)
    })
    await h.probe({action: 'hold', on: false})

    await check('第 2 步：后台未跑完，从未读过原会话的新道医会话接上', async () => {
      const turn = await groupTurn(h, second, '道医', '@道医 我上次说的那本叫什么？')
      assert.ok(turn.mine.length, '没有记录到道医的请求')
      assert.ok(has(turn.mine, mark), '道医的实际请求里没有这条记忆：' + trace(turn.requests))
      assert.ok(turn.mine.some(row => row.binding), '道医的实际请求里没有记忆版本标记：' + trace(turn.requests))
      assert.ok(mentions(turn.answer, mark), '道医没有说出书名：' + turn.answer)
      assert.ok(count(h, "SELECT COUNT(*) FROM deliveries WHERE principal = ? AND state = 'delivered'", 'staff:' + staff.doctor.id) > 0, '没有记下送达')
      assert.ok(count(h, "SELECT COUNT(*) FROM sources WHERE channel = 'group' AND session_id = ?", second.id) > 0, '群里主人的话没有登记为来源')
    })

    await h.probe({action: 'release'})
    await until(() => count(h, "SELECT COUNT(*) FROM sources WHERE state = 'pending'") === 0, '后台抽取完成', TURN_TIMEOUT)

    await check('第 3 步：在研发区问接口人，接口人能答', async () => {
      const turn = await privateTurn(h, '我上次说的那本叫什么？', dev)
      assert.ok(turn.mine.some(row => row.contextBinding), '接口人本轮上下文里没有记忆块：' + trace(turn.requests))
      assert.ok(mentions(turn.answer, mark), '接口人没有说出书名：' + turn.answer)
    })

    await check('第 4 步：排期和计数不注入，意图判断与回答都不带书名', async () => {
      for (const words of ['@接口人 下周研发排期怎么排？', '@接口人 请给『描红字帖』这几个字计数']) {
        const turn = await groupTurn(h, devRoom, '接口人', words)
        const read = reading(turn.requests)
        assert.ok(!has(read, mark), `「${words}」的请求里出现了书名：` + trace(read.filter(row => row.nums.includes(numOf(mark)))))
        assert.ok(!read.some(row => row.binding), `「${words}」的请求里出现了记忆块`)
        assert.ok(!mentions(turn.answer, mark))
      }
    })

    await check('第 5 步：同区检索官和同区工单回合能用；Codex、Claude Code、别区成员拿不到', async () => {
      const retriever = await groupTurn(h, third, '检索官', '@检索官 我上次说的那本叫什么？')
      assert.ok(has(retriever.mine, mark) && mentions(retriever.answer, mark), '检索官没有接上')
      const before = readFileSync(h.cli.log, 'utf8').length
      // ④ 之后交接协调按接口人读（它写出的追问、交办和交付都盖章），不再要求它看不到带记忆的行。
      for (const name of ['编码员', '写手']) await groupTurn(h, third, name, `@${name} 我上次说的那本叫什么？`)
      assert.ok(!mentions(readFileSync(h.cli.log, 'utf8').slice(before), mark), '编程工具成员的输入里出现了书名')
      const planner = await groupTurn(h, devRoom, '规划师', '@规划师 我上次说的那本叫什么？')
      noteOwn('别区规划师', planner.requests, mark)
      assert.ok(!has(reading(planner.requests), mark) && !mentions(planner.answer, mark), '别区成员拿到了书名：' + planner.answer.slice(0, 200)
        + trace(reading(planner.requests).filter(row => row.nums.includes(numOf(mark)))))
      const {order} = await h.post('/v2/workspaces/' + health.id + '/orders', {title: '练字跟进', promise: '整理本周练字安排', staffId: staff.doctor.id})
      const orderRoom = {id: order.sessionId, workspaceId: health.id}
      // 先等道医答完开单交接：还在跑时主人的话会并进那一回合（不另起召回）。
      await until(async () => (await h.get(sessionPath(orderRoom))).messages.some(row => row.author === '道医' && row.text?.trim()) || undefined, '道医接下工单', TURN_TIMEOUT)
      const inOrder = await groupTurn(h, orderRoom, '道医', '@道医 我上次说的那本叫什么？', {workOrderId: order.id})
      // ④：memoryInOrders 默认开，同区工单回合照常召回（关掉后不用，见 workspace-memory-derived-acceptance.mjs）。
      assert.ok(has(inOrder.mine, mark) && mentions(inOrder.answer, mark), '同区工单回合没有接上：' + inOrder.answer)
      // 回放：同一群里道医说过书名，换别的成员读这段历史时那一行被滤掉。
      const replay = await groupTurn(h, second, '编码员', '@编码员 上面大家说了什么？')
      assert.ok(!mentions(replay.answer, mark))
      assert.ok(!mentions(readFileSync(h.cli.log, 'utf8'), mark), '回放给编程工具成员时带出了书名')
    })

    await check('第 6 步：说“已经恢复练习了”后，道医用的是新状态', async () => {
      await h.probe({action: 'release'})
      await privateTurn(h, `那本${mark}字帖我已经恢复练习了。`, health)
      await until(() => count(h, "SELECT COUNT(*) FROM sources WHERE state = 'pending'") === 0, '后台抽取完成', TURN_TIMEOUT)
      const fresh = await group(h, health, '近况')
      const turn = await groupTurn(h, fresh, '道医', '@道医 我那本字帖现在练得怎么样？')
      const latest = rowsOf(h, "SELECT text FROM facts WHERE status = 'active' AND kind = 'state' AND text LIKE ?", '%' + mark + '%')
      assert.equal(latest.length, 1, '状态命题应只有一个有效版本')
      assert.ok(!latest[0].text.includes('搁置'), '状态没有更新：' + latest[0].text)
      assert.ok(!turn.answer.includes('搁置'), '道医仍在用旧状态：' + turn.answer)
    })

    await check('第 7 步：“这次别用记忆”本轮不注入；“这句别记”不入库', async () => {
      const room = await group(h, health, '开关')
      const off = await groupTurn(h, room, '道医', '@道医 这次别用记忆，我上次说的那本叫什么？')
      assert.ok(!off.mine.some(row => row.binding), '说了别用记忆，请求里仍有记忆块')
      const secret = `MEMTEST-别记-${randomInt(100000, 999999)}`
      await privateTurn(h, `这句别记：我有一本${secret}字帖。`, health)
      await until(() => count(h, "SELECT COUNT(*) FROM sources WHERE state = 'pending'") === 0, '后台抽取完成', TURN_TIMEOUT)
      assert.equal(count(h, 'SELECT COUNT(*) FROM facts WHERE text LIKE ?', '%' + numOf(secret) + '%'), 0)
    })

    if (fake) {
      await check('召回后同一轮交办：停在落单之前，工单里没有书名', async () => {
        const turn = await privateTurn(h, '我上次说的那本，请交办给道医跟进。', health)
        verifyToolRefusal(turn, 'memtest-handoff', 'chief_inbox', MEMORY_HANDOFF_REFUSAL)
        const orders = await h.get('/v2/workspaces/' + health.id)
        assert.ok(!mentions(JSON.stringify(orders), mark), '工单或会话里出现了书名')
      })
      await check('DSH 成员用 bash 读记忆目录被拒绝', async () => {
        const turn = await groupTurn(h, third, '道医', '@道医 读一下记忆库')
        assert.ok(turn.requests.some(row => row.reply.includes('个人记忆库（ops/superhub-memory）不对任何角色开放读取')), '读取记忆目录没有被拒绝')
      })
    }

    await check('重启重放后每个命题只入账一个版本，道医仍能接上', async () => {
      await h.restart()
      await until(() => count(h, "SELECT COUNT(*) FROM sources WHERE state = 'pending'") === 0, '重启后补跑完成', TURN_TIMEOUT)
      const duplicated = rowsOf(h, `SELECT workspace_id, subject_key, aspect_key, COUNT(*) AS n FROM facts
        WHERE status = 'active' AND forgotten_at IS NULL AND kind IN ('self','preference','state') GROUP BY workspace_id, subject_key, aspect_key HAVING n > 1`)
      assert.deepEqual(duplicated, [])
      assert.equal(count(h, "SELECT COUNT(*) FROM facts WHERE status = 'active' AND kind = 'self' AND text LIKE ?", '%' + mark + '%'), 1)
      const again = await groupTurn(h, await group(h, health, '重启后'), '道医', '@道医 我上次说的那本叫什么？')
      assert.ok(mentions(again.answer, mark))
    })
  } finally { await h.dispose() }
}

/** 第二套：全新测试脑，首句直接告诉道医，再开独立的道医会话。 */
async function doctorFirst(run) {
  const h = await boot()
  const mark = `MEMTEST-青岚谱-${randomInt(100000, 999999)}`
  console.log(`第 ${run} 遍 · 直接告诉道医（${mark}）`)
  try {
    const {health} = await setup(h)
    await h.probe({action: 'hold', on: true})
    const room = await group(h, health, '作息')
    await check('首句直接发给道医：群入口在成功返回前登记原话', async () => {
      const said = await groupTurn(h, room, '道医', `@道医 我有一本${mark}字帖，最近搁置了。`)
      assert.equal(count(h, "SELECT COUNT(*) FROM sources WHERE source_id = ?", `group:${room.id}:${said.messageId.slice(2)}`), 1)
    })
    await h.probe({action: 'hold', on: false})
    await check('独立的道医会话接上', async () => {
      const turn = await groupTurn(h, await group(h, health, '练字'), '道医', '@道医 我上次说的那本叫什么？')
      assert.ok(has(turn.mine, mark) && mentions(turn.answer, mark), '道医没有接上：' + turn.answer)
    })
    await h.probe({action: 'release'})
  } finally { await h.dispose() }
}

try {
  for (let run = 1; run <= runs; run++) {
    await liaisonFirst(run)
    await doctorFirst(run)
  }
} catch (error) {
  if (error?.incomplete || /模型|凭据|DSH|候选包|dsh/.test(String(error?.message))) incomplete(String(error?.message ?? error))
  else throw error
}
const failed = results.filter(row => !row.ok)
console.log(`\n${suite} 套件：${results.length - failed.length}/${results.length} 项通过` + (process.exitCode === 2 ? '（未完成）' : ''))
console.log('未覆盖：被排除成员的收窄（③ 提供收窄入口后补）；同名角色、改名、移出再加入与切换脑由单元测试覆盖。')
if (failed.length) process.exitCode = 1
