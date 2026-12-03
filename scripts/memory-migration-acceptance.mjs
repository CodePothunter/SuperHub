/**
 * ⑤ 旧经验与历史聊天迁入新记忆：合成脑全流程演练（implement.md 第 3 节）。只用虚构夹具（test/fixtures/memory-migration），不读真实脑。
 *
 *   node scripts/memory-migration-acceptance.mjs                      # 合成脑 + 探针按脚本作答（不调模型）
 *   node scripts/memory-migration-acceptance.mjs --suite model        # 真实模型抽取与回答（默认 deepseek-official/deepseek-flash，可用 --model 改）
 *
 * 需要 CHIEF_ACCEPTANCE_PACKAGE（候选包 .tgz）。迁移命令一律用候选包里的 `bin/cli.mjs memory-migrate`；中断演练直接加载候选包的
 * `lib/memory-migrate.js`，在指定时机 SIGKILL 自己。旧格式兼容一项需要 CHIEF_LEGACY_PACKAGE（旧版候选包），没有就标“未完成”。
 * 缺少宿主、模型或旧包时退出码 2，不把跳过的项算作通过。结束时宿主、合成脑、解包目录和替身目录全部删除（CHIEF_KEEP_ACCEPTANCE=1 保留）。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { acceptanceHost, until } from './acceptance-host.mjs'
import { providerBinaries, removeProviderBinaries } from './workspace-browser-fixture.mjs'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const {values: args} = parseArgs({options: {suite: {type: 'string', default: 'fixture'}, model: {type: 'string', default: 'deepseek-official/deepseek-flash'}}})
if (!['fixture', 'model'].includes(args.suite)) { console.error('用法：--suite fixture|model [--model provider/model]'); process.exit(64) }
const fake = args.suite === 'fixture'
const TURN_TIMEOUT = fake ? 60_000 : 360_000
const keep = process.env.CHIEF_KEEP_ACCEPTANCE === '1'
const results = []
const unfinished = []
const incomplete = (name, reason) => { unfinished.push({name, reason}); console.log(`  未完成：${name}（${reason}）`); process.exitCode = 2 }
async function check(name, run) {
  try { await run(); results.push({name, ok: true}); console.log('  通过：' + name) }
  catch (error) { results.push({name, ok: false}); console.log('  失败：' + name + '\n    ' + String(error?.message ?? error).slice(0, 1500)) }
}

const candidate = process.env.CHIEF_ACCEPTANCE_PACKAGE
if (!candidate || !existsSync(candidate)) { console.log('未完成：没有指定候选包 CHIEF_ACCEPTANCE_PACKAGE'); process.exit(2) }

// ---------- 本次演练自己的临时目录（退出时删除） ----------
const scratch = mkdtempSync(join(tmpdir(), 'chief-memmig-accept-'))
process.once('exit', () => { if (!keep) rmSync(scratch, {recursive: true, force: true}) })
const unpack = (tgz, name) => {
  const target = join(scratch, name)
  mkdirSync(target)
  execFileSync('tar', ['-xzf', tgz, '-C', target])
  return join(target, 'package')
}
const pkg = unpack(candidate, 'candidate')
const MIGRATE_LIB = pathToFileURL(join(pkg, 'lib', 'memory-migrate.js')).href
// 夹具里的正文片段：迁移命令的任何输出都不能带出来。
const BODY = ['青岚谱', '字帖', '回归清单', '单元测试', '狼毫', '隶书', '依据', '结论']

/** 装一份合成旧脑（scope 由脑目录算出）；chiefHome 给了就另装私聊收件回执。 */
function installLegacy(brain, chiefHome) {
  mkdirSync(brain, {recursive: true})
  const out = execFileSync('node', ['--experimental-transform-types', '--no-warnings', '--input-type=module', '-e',
    `import { installLegacyBrain } from './test/memory-migration-fixture.ts'; console.log(JSON.stringify(installLegacyBrain(${JSON.stringify(brain)}, ${JSON.stringify({chiefHome})}).scope))`],
  {cwd: repo, encoding: 'utf8'})
  return JSON.parse(out.trim().split('\n').at(-1))
}
function plainBrain(name) {
  const dir = join(scratch, name)
  const brain = join(dir, 'brain'), home = join(dir, 'home')
  mkdirSync(join(home, 'chief'), {recursive: true})
  writeFileSync(join(home, 'chief', 'config.json'), JSON.stringify({brain}))
  installLegacy(brain, join(home, 'chief'))
  return {brain, home}
}

/** 候选包的 `superhub memory-migrate`；返回解析后的 JSON，并核对输出里没有正文。 */
function migrate(target, ...rest) {
  const run = spawnSync('node', [join(pkg, 'bin', 'cli.mjs'), 'memory-migrate', '--brain', target.brain, ...rest, '--json'],
    {env: {...process.env, DSH_HOME: target.home, CHIEF_HOME: join(target.home, 'chief')}, encoding: 'utf8', timeout: 120_000})
  const output = (run.stdout ?? '') + (run.stderr ?? '')
  for (const piece of BODY) assert.ok(!output.includes(piece), `迁移命令输出里出现了正文片段「${piece}」`)
  if (run.status !== 0) throw Error(`memory-migrate ${rest.join(' ')} 退出 ${run.status}：${output.slice(0, 400)}`)
  return JSON.parse(run.stdout)
}
/** 直接加载候选包的迁移实现，在 `step` 处 SIGKILL 自己（模拟进程在这一刻被杀）。 */
function migrateKilledAt(target, command, step) {
  const code = `import { memoryMigrate } from ${JSON.stringify(MIGRATE_LIB)}
memoryMigrate(${JSON.stringify(target.brain)}, ${JSON.stringify(command)}, {chiefHome: ${JSON.stringify(join(target.home, 'chief'))},
  checkpoint: step => { if (step === ${JSON.stringify(step)}) process.kill(process.pid, 'SIGKILL') }})`
  const run = spawnSync('node', ['--input-type=module', '-e', code], {encoding: 'utf8', timeout: 120_000})
  assert.equal(run.signal, 'SIGKILL', `没有在 ${step} 处被杀：${run.status} ${run.stderr?.slice(0, 300)}`)
}

const memoryDb = brain => join(brain, 'ops', 'superhub-memory', 'memory.db')
function query(brain, sql, ...params) {
  if (!existsSync(memoryDb(brain))) return []
  const db = new DatabaseSync(memoryDb(brain), {readOnly: true})
  try { return db.prepare(sql).all(...params) } finally { db.close() }
}
const count = (brain, sql, ...params) => Number(Object.values(query(brain, sql, ...params)[0] ?? {n: 0})[0] ?? 0)
/** 新库的结构计数（不含正文、时间和随机 ID），用来比较中断重跑与一次跑完的结果。 */
function shape(brain) {
  return {
    facts: query(brain, `SELECT kind, status, (forgotten_at IS NOT NULL) AS forgotten, COUNT(*) AS n FROM facts GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`),
    links: query(brain, `SELECT kind, COUNT(*) AS n FROM legacy_ids GROUP BY 1 ORDER BY 1`),
    grants: query(brain, `SELECT state, COUNT(*) AS n FROM grants GROUP BY 1 ORDER BY 1`),
    tombstones: count(brain, 'SELECT COUNT(*) FROM tombstones'),
  }
}
const stable = report => { const {manifest: _m, appliedManifest: _a, ...rest} = report; return rest }

// ---------- 第一部分：只用迁移命令（合成脑、不起宿主） ----------
async function commandRehearsal() {
  console.log('迁移命令演练（无宿主）')
  const base = plainBrain('baseline')
  let checked, verified
  await check('预检只给计数和清单标识；输出不含正文；旧文件一字不改', async () => {
    const files = ['ops'].map(() => execFileSync('find', [join(base.brain, 'ops'), '-type', 'f', '-exec', 'sha256sum', '{}', '+'], {encoding: 'utf8'}))[0]
    checked = migrate(base, '--check')
    assert.match(checked.manifest, /^[a-f0-9]{64}$/)
    assert.equal(checked.stage, 'none')
    assert.ok(checked.experience.experiences > 0 && checked.experience.proposed > 0, '没有数出旧经验')
    assert.equal(checked.history.liaisonReceipts, 'read')
    assert.equal(execFileSync('find', [join(base.brain, 'ops'), '-type', 'f', '-exec', 'sha256sum', '{}', '+'], {encoding: 'utf8'}), files, '预检写了东西')
  })
  await check('全量导入：映射与旧数据对齐；提案为 0 条事实；驳回成为忘记指纹', async () => {
    const applied = migrate(base, '--apply', checked.manifest)
    assert.equal(applied.stage, 'applied')
    assert.equal(applied.mode, 'both')
    verified = migrate(base, '--verify')
    assert.equal(verified.aligned, true, JSON.stringify(verified))
    assert.equal(verified.backfill.state, 'requested')
    assert.equal(count(base.brain, `SELECT COUNT(*) FROM legacy_ids WHERE legacy_id LIKE 'exp-proposed%'`), 0, '提案进了新库')
    assert.ok(count(base.brain, 'SELECT COUNT(*) FROM tombstones') > 0, '驳回没有变成忘记指纹')
  })
  await check('重复执行：第二次 --check / --apply 新增 0 条，--verify 完全相同', async () => {
    const before = shape(base.brain)
    const again = migrate(base, '--check')
    assert.equal(again.manifest, checked.manifest)
    const applied = migrate(base, '--apply', checked.manifest)
    assert.equal(applied.synced?.imported, 0, '第二次导入有新增：' + JSON.stringify(applied.synced))
    assert.deepEqual(shape(base.brain), before)
    assert.deepEqual(stable(migrate(base, '--verify')), stable(verified))
  })
  for (const step of ['stage', 'backup', 'imported', 'backfill']) {
    await check(`中断：导入在「${step}」处被杀后重跑，结果与一次跑完一致`, async () => {
      const target = plainBrain('killed-' + step)
      const manifest = migrate(target, '--check').manifest
      migrateKilledAt(target, {action: 'apply', manifest}, step)
      migrate(target, '--apply', manifest)
      assert.deepEqual(shape(target.brain), shape(base.brain))
      assert.deepEqual(stable(migrate(target, '--verify')), stable(verified))
    })
  }
  await check('both 档回退：切回旧选择器，阶段为已回退，默认关掉召回', async () => {
    const target = plainBrain('rollback-both')
    const manifest = migrate(target, '--check').manifest
    migrate(target, '--apply', manifest)
    const back = migrate(target, '--rollback')
    assert.equal(back.mode, 'legacy')
    assert.equal(back.stage, 'rolled-back')
    assert.equal(back.personalMemoryDisabled, true)
    assert.equal(JSON.parse(readFileSync(join(target.home, 'chief', 'config.json'), 'utf8')).personalMemory, false)
    // 回退后可以重新迁移（拿新的清单标识）。
    const again = migrate(target, '--check')
    assert.equal(migrate(target, '--apply', again.manifest).stage, 'applied')
  })
  await check('收尾前回填没跑完会拒绝切换', async () => {
    const target = plainBrain('finish-early')
    const manifest = migrate(target, '--check').manifest
    migrate(target, '--apply', manifest)
    assert.throws(() => migrate(target, '--finish', manifest), /历史回填还没完成/)
    assert.equal(migrate(target, '--verify').mode, 'both')
  })
}

// ---------- 第二部分：一次性宿主 ----------
// 做法正文（道医的、给 Codex 工程师的）与私事正文（回填和新说的字帖状态），探针按片段记录请求里有没有。
const DOCTOR_PRACTICE = '先列出依据', CODEX_PRACTICE = '工程师提交代码前先跑单元测试', PRIVATE = ['主人有一本', '恢复练习', '搁置']
const WATCH = [DOCTOR_PRACTICE, CODEX_PRACTICE, ...PRIVATE]
const watched = (rows, piece) => rows.some(row => row.watched?.includes(piece))
/** 编程工具替身外面的记录壳：参数和标准输入原样记下，再交给替身。 */
function recordedProviders() {
  const providers = providerBinaries()
  const shells = mkdtempSync(join(scratch, 'cli-shells-'))
  const log = join(shells, 'inputs.log')
  writeFileSync(log, '')
  for (const name of ['codex', 'claude']) {
    const file = join(shells, name)
    writeFileSync(file, `#!/bin/sh\nprintf 'ARGS %s\\n' "$*" >> "${log}"\ntee -a "${log}" | "${join(providers, name)}" "$@"\n`)
    chmodSync(file, 0o700)
  }
  return {path: shells + delimiter + providers, log, dispose: () => removeProviderBinaries(providers)}
}

async function boot(candidatePackage = candidate) {
  const cli = recordedProviders()
  const holdFile = join(scratch, 'probe-hold-' + randomUUID())
  let host
  try {
    // 合成脑套件不读服务器的模型路由：给接口人设一个虚构的模型选择，全部请求被探针拦下按脚本作答。
    host = await acceptanceHost({candidate: candidatePackage, probe: 'workspace-memory-probe.mjs', ...fake ? {} : {model: args.model},
      extraEnv: {PATH: cli.path + delimiter + process.env.PATH, CHIEF_MEMORY_PROBE_HOLD_FILE: holdFile, CHIEF_MEMORY_PROBE_WATCH: WATCH.join('|'), ...fake && {CHIEF_MEMORY_PROBE_FAKE: '1'}}})
  } catch (error) { cli.dispose(); throw Object.assign(error, {incomplete: true}) }
  if (fake) {
    const settings = JSON.parse(readFileSync(host.settingsFile, 'utf8'))
    writeFileSync(host.settingsFile, JSON.stringify({...settings, liaisonModel: 'memprobe/fixture'}), {mode: 0o600})
  }
  const chiefHome = join(host.home, 'chief')
  const scope = installLegacy(host.brain, chiefHome)
  // 脑模板里的工程师卡默认用 Claude Code，卡片优先于旧名册里的执行器；本演练要看 Codex 成员，就把合成脑的卡改成 codex。
  const card = join(host.brain, 'staff', 'engineer.md')
  writeFileSync(card, readFileSync(card, 'utf8').replace(/^executor: .*$/m, 'executor: codex'))
  let q = ''
  const h = {host, cli, scope, chiefHome, target: {brain: host.brain, home: host.home},
    hold: on => on ? writeFileSync(holdFile, '1') : rmSync(holdFile, {force: true}),
    get: path => host.api(path + q),
    post: (path, body = {}) => host.api(path + q, {scope, requestId: randomUUID(), ...body}),
    probe: body => host.request('/chief-memory-probe', body),
    async start() {
      await host.start()
      await host.api('/pause', {paused: true})
      const boot = await host.api('/v2/bootstrap')
      assert.equal(boot.scope, scope, '宿主的 scope 与合成脑不一致')
      q = '?scope=' + encodeURIComponent(scope)
    },
    async dispose() { await host.dispose(); cli.dispose() },
  }
  return h
}

const sessionPath = session => '/v2/workspaces/' + session.workspaceId + '/sessions/' + session.id
const group = async (h, workspaceId, title) => (await h.post('/v2/workspaces/' + workspaceId + '/sessions', {title})).session
async function groupTurn(h, session, name, words) {
  const since = (await h.probe({action: 'requests', since: Number.MAX_SAFE_INTEGER})).last
  const {messageId} = await h.post(sessionPath(session) + '/messages', {text: words})
  const seq = Number(messageId.slice(2))
  const answer = await until(async () => {
    const view = await h.get(sessionPath(session))
    const row = view.messages.find(message => message.author === name && Number(String(message.id).slice(2)) > seq && message.text?.trim())
    return row && !view.working ? row : undefined
  }, `${name} 回答「${words}」`, TURN_TIMEOUT)
  const requests = (await h.probe({action: 'requests', since})).requests
  return {answer: answer.text, requests, mine: requests.filter(row => row.kind === 'turn' && row.identity === name)}
}
async function privateTurn(h, words, workspaceId) {
  const view = await h.get('/chat')
  const requestId = randomUUID()
  await h.post('/chat', {text: words, requestId, sessionId: view.sessionId, ...workspaceId && {context: {surface: 'workspace', selectedId: workspaceId}}})
  await until(async () => {
    const chat = await h.get('/chat')
    const owner = chat.messages.find(row => row.requestId === requestId)
    return owner && !chat.busy && chat.messages.find(row => row.role === 'liaison' && row.seq > owner.seq && row.text.trim())
  }, `接口人回答「${words}」`, TURN_TIMEOUT)
  return requestId
}
const settled = h => until(() => count(h.host.brain, `SELECT COUNT(*) FROM sources WHERE state = 'pending'`) === 0
  && migrate(h.target, '--verify').backfill?.state === 'done', '回填与抽取跑完', TURN_TIMEOUT)
const activeState = brain => query(brain, `SELECT text, workspace_id FROM facts WHERE status = 'active' AND forgotten_at IS NULL AND kind = 'state' AND text LIKE '%青岚谱%'`)
const sawText = (rows, piece) => rows.some(row => JSON.stringify(row).includes(piece))

async function hostRehearsal() {
  let h
  try { h = await boot() } catch (error) { incomplete('宿主演练', String(error?.message ?? error).slice(0, 200)); return }
  console.log(`宿主演练（${fake ? '探针按脚本作答' : '真实模型 ' + args.model}）`)
  try {
    let manifest, applied
    await check('停机导入：--check → --apply，切到 both 档', async () => {
      manifest = migrate(h.target, '--check').manifest
      applied = migrate(h.target, '--apply', manifest)
      assert.equal(applied.mode, 'both')
    })
    if (!manifest) return

    // 抽取屏障一开始就打开：宿主启动即续跑回填，抽取停住，模拟“回填进行一半”。
    h.hold(true)
    await h.start()
    await check('回填按活动分支登记来源；归档区、已删群、旧分支不回填', async () => {
      await until(() => count(h.host.brain, `SELECT COUNT(*) FROM sources WHERE state = 'pending'`) > 0, '回填登记来源', TURN_TIMEOUT)
      await until(() => migrate(h.target, '--verify').backfill.state === 'done', '回填请求完成', TURN_TIMEOUT)
      const sources = query(h.host.brain, `SELECT channel, session_id, workspace_id FROM sources`)
      assert.ok(sources.some(row => row.channel === 'group' && row.session_id === 'g-health'), '健康群没有回填')
      assert.ok(!sources.some(row => ['g-deleted', 'g-old'].includes(row.session_id)), '已删群或归档区被回填')
      assert.ok(sources.some(row => row.channel === 'liaison'), '私聊回执没有回填')
      assert.equal(count(h.host.brain, `SELECT COUNT(*) FROM facts WHERE text LIKE '%松烟谱%' OR text LIKE '%竹影谱%' OR text LIKE '%墨池谱%'`), 0)
    })

    let liveId
    await check('实时并存：回填还在等抽取时，主人新说的状态下一轮立即用上', async () => {
      h.hold(false)
      await h.probe({action: 'hold', on: false})   // 已停住的回填抽取继续停着；新的抽取照常
      liveId = await privateTurn(h, '那本青岚谱字帖我已经恢复练习了。', 'ws-health')
      await until(() => count(h.host.brain, `SELECT COUNT(*) FROM sources WHERE source_id = ? AND state != 'pending'`, 'liaison:' + liveId) === 1,
        '新原话抽取完成', TURN_TIMEOUT)
      const turn = await groupTurn(h, await group(h, 'ws-health', '近况'), '道医', '@道医 我那本字帖现在练得怎么样？')
      assert.ok(turn.mine.some(row => sawText(row.facts, '恢复')), '道医本轮没有拿到新状态：' + JSON.stringify(turn.mine.map(row => row.facts)))
      assert.ok(!turn.answer.includes('搁置'), '道医仍在用旧状态：' + turn.answer)
    })

    await check('中断：回填抽取进行一半时宿主被杀，重启后补完；旧状态迟到不覆盖新状态，没有重复事实', async () => {
      await h.host.stop(true)
      await h.start()
      await settled(h)
      const states = activeState(h.host.brain)
      assert.equal(states.length, 1, '状态命题应只有一个有效版本：' + states.length)
      assert.ok(!states[0].text.includes('搁置'), '较晚回填的旧状态覆盖了新状态')
      assert.equal(count(h.host.brain, `SELECT COUNT(*) FROM facts WHERE status = 'active' AND kind = 'self' AND text LIKE '%青岚谱%'`), 1, '持有事实应正好一条')
      const duplicated = query(h.host.brain, `SELECT workspace_id, subject_key, aspect_key, COUNT(*) AS n FROM facts
        WHERE status = 'active' AND forgotten_at IS NULL AND kind IN ('self','preference','state') GROUP BY 1, 2, 3 HAVING n > 1`)
      assert.deepEqual(duplicated, [])
    })

    await check('归属：健康区成员能用回填的事；研发区成员拿不到', async () => {
      const doctor = await groupTurn(h, await group(h, 'ws-health', '练字'), '道医', '@道医 我上次说的那本叫什么？')
      assert.ok(doctor.mine.some(row => sawText(row.facts, '青岚谱')), '道医没有拿到回填的事')
      const planner = await groupTurn(h, await group(h, 'ws-dev', '排期'), '排期官', '@排期官 我上次说的那本叫什么？')
      // 后台抽取带已知事实；交接协调（④ 之后按接口人读，全局异步跑，会被别的群的协调算进这一轮）都不算排期官读到的。
      const reading = planner.requests.filter(row => row.kind !== 'memory-extract' && row.kind !== 'coordinator')
      const leaked = reading.filter(row => PRIVATE.some(piece => row.watched?.includes(piece)) || sawText([row.facts], '青岚谱'))
      assert.ok(!leaked.length, '研发区成员拿到了健康区的事：' + JSON.stringify(leaked.map(row => ({kind: row.kind, identity: row.identity, around: row.around?.slice(0, 300)}))))
    })

    let verified
    await check('--verify：映射对齐、回填完成、无待抽；观察期只比对不供给', async () => {
      verified = migrate(h.target, '--verify')
      assert.equal(verified.aligned, true, JSON.stringify(verified))
      assert.deepEqual([verified.backfill.state, verified.backfill.pending], ['done', 0])
      assert.ok(verified.backfill.facts > 0, '回填没有产出事实')
      assert.equal(verified.shadow.mismatched, 0, '观察期新旧选择不一致：' + JSON.stringify(verified.shadow))
    })

    await check('重复：停机后同一个脑再跑 --check / --apply，新增 0 条，--verify 不变', async () => {
      await h.host.stop()
      const shapeBefore = shape(h.host.brain)
      // 宿主跑过以后旧文件会变（旧存储写到期停用、整理队列等），新清单标识与原来不同；--apply 用原标识续上同一次迁移。
      const again = migrate(h.target, '--check')
      assert.deepEqual([again.stage, again.appliedManifest], ['applied', manifest])
      assert.throws(() => again.manifest !== manifest && migrate(h.target, '--apply', again.manifest), /清单标识不同/)
      assert.equal(migrate(h.target, '--apply', manifest).synced.imported, 0, '第二次导入有新增')
      assert.deepEqual(shape(h.host.brain), shapeBefore)
      const {shadow: _s1, ...left} = stable(migrate(h.target, '--verify')), {shadow: _s2, ...right} = stable(verified)
      assert.deepEqual(left, right)
    })

    await check('切换：在最终对账和备份清理处各被杀一次，重跑后切到 memory 档、只清候选、删掉备份', async () => {
      migrateKilledAt(h.target, {action: 'finish', manifest}, 'switched')
      assert.equal(migrate(h.target, '--verify').mode, 'memory')
      migrateKilledAt(h.target, {action: 'finish', manifest}, 'library')
      const done = migrate(h.target, '--finish')
      assert.deepEqual([done.stage, done.mode, done.backupRemoved], ['finished', 'memory', true])
      assert.ok(!existsSync(join(h.host.brain, 'ops', 'superhub-memory', 'legacy-backup')), '备份没有删')
      const library = JSON.parse(readFileSync(join(h.host.brain, 'ops', 'superhub-library', 'index.json'), 'utf8'))
      assert.ok(!Object.values(library.rows ?? {}).some(row => row?.state === 'candidate'), '资料库还有候选')
      assert.ok(Object.values(library.rows ?? {}).some(row => row?.state === 'saved'), '已收录的资料被动了')
      // 再跑一遍收尾：什么都不变。
      const shapeBefore = shape(h.host.brain)
      assert.equal(migrate(h.target, '--finish', manifest).stage, 'finished')
      assert.deepEqual(shape(h.host.brain), shapeBefore)
    })

    await check('memory 档：道医拿到原来的做法；Codex 工程师拿到给它的做法、没有私事；送达记为 codex 执行器', async () => {
      await h.start()
      const before = readFileSync(h.cli.log, 'utf8').length
      const doctor = await groupTurn(h, await group(h, 'ws-health', '答疑'), '道医', '@道医 回答字帖练习问题，列出依据')
      assert.ok(watched(doctor.mine, DOCTOR_PRACTICE), '道医的请求里没有原来的做法')
      await groupTurn(h, await group(h, 'ws-health', '提交'), '工程师', '@工程师 提交代码前跑单元测试')
      const codexInput = readFileSync(h.cli.log, 'utf8').slice(before)
      assert.ok(codexInput.includes(CODEX_PRACTICE), 'Codex 的输入里没有原来给它的做法')
      for (const piece of PRIVATE) assert.ok(!codexInput.includes(piece), 'Codex 的输入里出现了私事')
      const delivered = () => count(h.host.brain, `SELECT COUNT(*) FROM deliveries WHERE executor_id = 'codex:engineer' AND turn_id LIKE 'practice:%'`) > 0
      await until(delivered, 'Codex 送达记录', 15_000).catch(() => {})
      assert.ok(delivered(), '没有记下 codex 执行器的送达：' + JSON.stringify(query(h.host.brain,
        `SELECT executor_id, principal, substr(turn_id, 1, 9) AS turn, COUNT(*) AS n FROM deliveries GROUP BY 1, 2, 3`))
        + h.host.logs().split('\n').filter(line => /经验|送达|工程师/.test(line)).slice(-5).join(' | '))
    })

    await check('memory 档回退：切回旧选择器并关掉召回；下一轮旧做法照常、私事不再注入', async () => {
      await h.host.stop()
      const back = migrate(h.target, '--rollback')
      assert.deepEqual([back.mode, back.stage, back.personalMemoryDisabled], ['legacy', 'rolled-back', true])
      await h.start()
      const doctor = await groupTurn(h, await group(h, 'ws-health', '回退后'), '道医', '@道医 我上次说的那本叫什么？回答字帖练习问题')
      assert.ok(!doctor.mine.some(row => row.binding), '关掉召回后仍有记忆块')
      assert.ok(watched(doctor.mine, DOCTOR_PRACTICE), '回退后旧选择器没有供给做法')
      for (const piece of PRIVATE) assert.ok(!watched(doctor.mine, piece), '关掉召回后私事仍被注入')
    })
  } finally { await h.dispose() }
}

/** 旧格式兼容：迁移收尾后的脑交给旧版宿主，名册和旧做法照常读写。 */
async function legacyPackageRehearsal() {
  const legacy = process.env.CHIEF_LEGACY_PACKAGE
  if (!legacy || !existsSync(legacy)) { incomplete('旧格式兼容（旧版宿主读写迁移后的脑）', '没有指定 CHIEF_LEGACY_PACKAGE'); return }
  let h
  try { h = await boot(legacy) } catch (error) { incomplete('旧格式兼容', String(error?.message ?? error).slice(0, 200)); return }
  try {
    await check('旧格式兼容：迁移后的脑交给旧版宿主，名册与旧做法可读、可写', async () => {
      const manifest = migrate(h.target, '--check').manifest
      migrate(h.target, '--apply', manifest)
      migrate(h.target, '--rollback', '--keep-recall')
      await h.start()
      const staff = await h.get('/v2/staff')
      assert.ok(['道医', '检索官', '工程师', '排期官'].every(name => staff.members.some(row => row.name === name)), '旧版宿主读不出名册')
      await h.post('/v2/staff', {action: 'create', name: '回退新人', brief: '演练'})
      assert.ok((await h.get('/v2/staff')).members.some(row => row.name === '回退新人'), '旧版宿主写不进名册')
    })
  } finally { await h.dispose() }
}

try {
  await commandRehearsal()
  await hostRehearsal()
  await legacyPackageRehearsal()
} catch (error) {
  if (error?.incomplete) incomplete('演练', String(error?.message ?? error))
  else throw error
}
incomplete('改稿（回填过程中改掉一条历史原话）', '演练没有走宿主的改稿入口；回填来源改稿后停用旧版本、按新原话重算由 test/workspace-memory-migration.test.ts 覆盖')
if (!fake) console.log('（真实模型套件：事实条数与措辞以模型为准，失败项请看请求记录后人工判断）')
else incomplete('真实模型抽取与回答', '本次只跑了合成脑套件；用 --suite model 重跑')
const failed = results.filter(row => !row.ok)
console.log(`\n${args.suite} 套件：${results.length - failed.length}/${results.length} 项通过；未完成 ${unfinished.length} 项` + (unfinished.length ? '：' + unfinished.map(row => row.name).join('、') : ''))
console.log('单元测试覆盖、此处不重复：schema 1 升级、各类旧状态归类、摘录分享与用途限定、旧驳回键只在原受众命中、观察期新学与撤销分享的同步、memory 档不调旧选择器。')
if (failed.length) process.exitCode = 1
