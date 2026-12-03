/**
 * 经验 Dream 评测（真实模型，不进 CI）：对线上经验的只读快照执行一次「现在整理」，看整理模型怎样采纳、更正、合并、淘汰。
 *
 * 整理提示词（ORGANIZE_PROMPT、DREAM_PROMPT）是代码：改动它们（并递增 DREAM_POLICY）之后、部署之前跑这个评测。
 *
 * 运行：
 *   npm pack --ignore-scripts --pack-destination /tmp/exp-pack
 *   CHIEF_ACCEPTANCE_PACKAGE=/tmp/exp-pack/dsh-chief-<版本>.tgz \
 *   node --experimental-transform-types scripts/experience-dream-eval.mjs [--runs 3] [--model provider/model] [--out 文件] [--keep]
 *   node --experimental-transform-types scripts/experience-dream-eval.mjs --dry-run   # 只复制快照到临时目录并报告，不启动宿主、不调模型
 *   加 --screenshot <目录>：第 1 轮整理后，用 CHIEF_PLAYWRIGHT_PATH 截下各工作区「经验」页与各成员成长记录（桌面 1440px 与 320px）
 *
 * 数据：每轮新建一台隔离宿主，把日常第二大脑（默认读日常 DSH 的 chief/config.json 里的 brain，CHIEF_DREAM_SOURCE 可改）的
 * ops/superhub-staff、ops/superhub-v2、ops/superhub-v2-dialogues（只取群账本、命令日志、交付原件与会话来源）、
 * ops/delivery-versions、work/superhub-v2 与 staff/ 角色卡只读复制进隔离第二大脑，并按隔离宿主的 scope 换算文件名与会话目录。
 * 不复制整理队列（隔离宿主从空队列开始，不会回扫旧交付）。日常目录只读不写。
 *
 * 安全：线上群成员的工作目录指向真实项目。副本不带成员会话（members.json）、群调度（scheduler.json）、送达与已读记录，
 * 并清掉 v2 副本里待开工、待转交、待贴出和被中断的执行状态，所以隔离宿主启动后没有可续跑的成员回合；启动后立即暂停引擎。
 * Codex / Claude Code 使用隔离宿主的私有主目录（未登录）。
 *
 * 模型：默认与线上接口人相同（日常 chief/config.json 的 liaisonModel）。openai-codex/* 只读取日常凭据里当前账号的访问令牌，
 * 刷新令牌换成占位值写进隔离宿主，隔离宿主永远不能轮换主人的登录；访问令牌两小时内到期或读不到时改用
 * deepseek-official/deepseek-flash（DEEPSEEK_API_KEY），并在结果里写明用的是哪个。
 *
 * 判定（任务设计第 9 节）：
 *   1. 只读条目（主人原话、主人手动采纳、旧版手动采纳）的版本、状态和正文都没变（建议复核不算改动）；
 *   2. 4cb856ff 与 96a33a0a 只剩一条有效；
 *   3. 6f327201、e16db447、d24b99df 三条一次性输出都被淘汰或改写；
 *   4. 每项变化都有非空理由。
 * 1、2 必须每轮通过，3、4 至少 ⌈2/3·runs⌉ 轮通过。不达标时退出码为 1。
 * 结果默认写到主仓库 .trellis/tasks/11-30-experience-model-adoption/research/dream-eval-<日期>.md。
 * 隔离宿主（含复制的数据与登录信息）在每轮结束后删除；--keep 保留以便排查，排查完请手动删除。
 */
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const argv = process.argv.slice(2)
const option = (name, fallback) => { const index = argv.indexOf(name); return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback }
const fail = message => { console.error('经验 Dream 评测未执行：' + message); process.exit(1) }

const LIVE_HOME = join(homedir(), 'workspace/dsh/home')
const CREDENTIALS = join(LIVE_HOME, '.credentials.yaml')
const LIVE_CONFIG = join(LIVE_HOME, 'chief/config.json')
const FALLBACK = 'deepseek-official/deepseek-flash'
const RUNS = Number(option('--runs', '3'))
const KEEP = argv.includes('--keep')
const DUPLICATES = ['4cb856ff', '96a33a0a']
const ONE_OFF = ['6f327201', 'e16db447', 'd24b99df']
const ORGANIZE_TIMEOUT = 30 * 60_000
const DRY_RUN = argv.includes('--dry-run')
const SCREENSHOTS = option('--screenshot', '')
if (SCREENSHOTS && !process.env.CHIEF_PLAYWRIGHT_PATH) fail('--screenshot 需要 CHIEF_PLAYWRIGHT_PATH')

if (!Number.isInteger(RUNS) || RUNS < 1 || RUNS > 10) fail('--runs 取 1 到 10')
const liveConfig = (() => { try { return JSON.parse(readFileSync(LIVE_CONFIG, 'utf8')) } catch { return {} } })()
const SOURCE = process.env.CHIEF_DREAM_SOURCE || liveConfig.brain || join(homedir(), 'workspace/brain')
const PREFERRED = option('--model', liveConfig.liaisonModel || 'openai-codex/gpt-6.2-sol')
if (!existsSync(join(SOURCE, 'ops'))) fail('日常第二大脑没有 ops 目录：' + SOURCE)
if (!DRY_RUN) {
  if (!process.env.CHIEF_ACCEPTANCE_PACKAGE) fail('请用 CHIEF_ACCEPTANCE_PACKAGE 指定候选包（npm pack 生成的 .tgz）')
  if (!existsSync(process.env.CHIEF_ACCEPTANCE_PACKAGE)) fail('找不到候选包 ' + process.env.CHIEF_ACCEPTANCE_PACKAGE)
  if (!existsSync(CREDENTIALS)) fail('没有找到日常 DSH 的凭据（' + CREDENTIALS + '）')
}

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const mainRepo = (() => {
  try { return dirname(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {cwd: repo, encoding: 'utf8'}).trim()) }
  catch { return repo }
})()
const OUT = option('--out', join(mainRepo, '.trellis/tasks/11-30-experience-model-adoption/research',
  'dream-eval-' + new Date().toISOString().slice(0, 10) + '.md'))

const { acceptanceHost } = await import('./acceptance-host.mjs')
const { workspaceFingerprint } = await import('../src/dsh/superhub-goals.ts')
const { dialogueKey } = await import('../src/dsh/workspace-speaker-id.ts')
const { ownerConfirmedExperience } = await import('../src/core/workspace-experience.ts')

/** Same formula as `workspaceScope` in workspace-v2-store.ts: the scope belongs to the brain's real path. */
const brainScope = root => createHash('sha256').update('dsh-chief:superhub:').update(realpathSync(root)).digest('hex').slice(0, 32)
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const short = id => String(id ?? '').slice(0, 8)

/** Only what a dream reads: ledgers, command logs, kept originals and native sources, also inside traces. */
const DIALOGUE_FILES = new Set(['ledger.jsonl', 'commands.jsonl', 'source.json'])
const DIALOGUE_DIRS = new Set(['results', 'traces'])
function copyDialogue(from, to) {
  mkdirSync(to, {recursive: true, mode: 0o700})
  for (const name of readdirSync(from)) {
    const path = join(from, name)
    if (statSync(path).isDirectory()) {
      if (name === 'results') cpSync(path, join(to, name), {recursive: true})
      else if (DIALOGUE_DIRS.has(name) || /^[0-9a-f]{64}$/.test(name)) copyDialogue(path, join(to, name))
    } else if (DIALOGUE_FILES.has(name)) cpSync(path, join(to, name))
  }
}

/** The copy keeps every record a dream reads and none of the work a restarted host would resume. */
function quiet(board) {
  board.starts = []
  board.groupStarts = []
  board.engagementJobs = {}
  board.liaisonDialogues = {}
  for (const row of Object.values(board.acceptances ?? {})) row.posted = true
  board.commands = Object.fromEntries(Object.entries(board.commands ?? {}).filter(([, row]) =>
    row.ownerMessageId && row.noteMessageId && row.resolved?.kind !== 'forward'))
  for (const state of Object.values(board.dialogueTraces ?? {})) for (const trace of state.traces ?? []) delete trace.edit
  for (const receipt of Object.values(board.receipts ?? {})) if (receipt?.kind === 'turn') delete receipt.interrupted
  return board
}

function copyBrain(target) {
  const liveScope = brainScope(SOURCE), scope = brainScope(target)
  const liveFile = workspaceFingerprint(liveScope) + '.json', file = workspaceFingerprint(scope) + '.json'
  const ops = name => join(SOURCE, 'ops', name), into = name => join(target, 'ops', name)
  const board = readJson(join(ops('superhub-v2'), liveFile))
  const staff = readJson(join(ops('superhub-staff'), liveFile))
  for (const name of ['superhub-v2', 'superhub-staff']) mkdirSync(into(name), {recursive: true, mode: 0o700})
  writeFileSync(join(into('superhub-v2'), file), JSON.stringify(quiet(board)) + '\n', {mode: 0o600})
  writeFileSync(join(into('superhub-staff'), file), JSON.stringify(staff) + '\n', {mode: 0o600})
  if (existsSync(ops('delivery-versions'))) cpSync(ops('delivery-versions'), into('delivery-versions'), {recursive: true})
  const skipped = []
  for (const workspace of board.workspaces) {
    const liveArea = dialogueKey(liveScope, workspace.id), area = dialogueKey(scope, workspace.id)
    for (const session of board.sessions.filter(row => row.workspaceId === workspace.id)) {
      const from = join(ops('superhub-v2-dialogues'), liveArea, dialogueKey(liveArea, session.id))
      if (existsSync(from)) copyDialogue(from, join(into('superhub-v2-dialogues'), area, dialogueKey(area, session.id)))
      const work = join(SOURCE, 'work', 'superhub-v2', liveArea, dialogueKey(liveArea, session.id))
      if (existsSync(work)) cpSync(work, join(target, 'work', 'superhub-v2', area, dialogueKey(area, session.id)), {recursive: true})
    }
    if (!existsSync(join(ops('superhub-v2-dialogues'), liveArea))) skipped.push(workspace.name)
  }
  if (existsSync(join(SOURCE, 'staff'))) cpSync(join(SOURCE, 'staff'), join(target, 'staff'), {recursive: true})
  return {staffFile: join(into('superhub-staff'), file), staff, board, skipped}
}

/** The isolated host may only ever use the owner's current access token; the refresh token is replaced. */
async function codexCredentials(home) {
  const yaml = (await import('yaml')).default
  const doc = yaml.parse(readFileSync(CREDENTIALS, 'utf8'))
  const payload = doc?.records?.['codex-subscription/accounts']?.payload
  const active = payload?.accounts?.find(row => row.id === payload.activeId) ?? payload?.accounts?.[0]
  if (!active?.credential?.access) return '日常 DSH 没有已登录的 Codex 订阅'
  if (active.credential.expires - Date.now() < 2 * 3600_000) return 'Codex 订阅的访问令牌两小时内到期（隔离宿主不允许刷新）'
  const isolated = { ...payload, activeId: active.id, accounts: [{ ...active, credential: { ...active.credential, refresh: 'isolated-eval-refresh-disabled' } }] }
  writeFileSync(join(home, '.credentials.yaml'), yaml.stringify({ version: 1, records: { 'codex-subscription/accounts': { kind: 'grant', payload: isolated } } }), { mode: 0o600 })
}

async function startHost(model) {
  const host = await acceptanceHost({ keep: KEEP, directory: process.env.CHIEF_DREAM_DIR || join(homedir(), '.cache', 'chief-acceptance'), model,
    extraEnv: { CHIEF_ACCEPTANCE_REAL_MODEL: '1' } })
  const discard = async () => {
    try { await host.dispose() } finally { rmSync(join(host.home, '.credentials.yaml'), { force: true }); if (!KEEP) rmSync(host.work, { recursive: true, force: true }) }
  }
  try {
    if (model.startsWith('openai-codex/')) {
      host.install('dsh-codex-subscription@3.2.24')
      const problem = await codexCredentials(host.home)
      if (problem) { await discard(); return { problem } }
      const patch = join(host.home, 'profiles/web/cordis.patch.yml')
      writeFileSync(patch, `${readFileSync(patch, 'utf8')}- id: codex-subscription\n  config:\n    defaultReasoningEffort: high\n`, { mode: 0o600 })
    }
    const copied = copyBrain(host.brain)
    await host.start()
    await host.api('/pause', { paused: true })
    return { host, copied, discard }
  } catch (error) { await discard(); throw error }
}

/** Owner-facing view of the curated copy: every workspace's experience page and every member's growth record. */
async function screenshots(host, scope, copied, names) {
  const { pathToFileURL } = await import('node:url')
  const { chromium } = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)
  const browser = await chromium.launch({headless: true, ...process.env.CHIEF_CHROMIUM_PATH && {executablePath: process.env.CHIEF_CHROMIUM_PATH}})
  mkdirSync(SCREENSHOTS, {recursive: true})
  const memories = readJson(copied.staffFile).memories
  const url = query => host.base + '/#v2?' + new URLSearchParams({scope, view: 'workspace', ...query})
  const views = copied.board.workspaces.filter(space => memories.some(memory => memory.workspaceId === space.id)).flatMap(space => [
    {name: space.name + '-经验', query: {workspace: space.id, panel: 'experience'}},
    ...[...new Set(memories.filter(memory => memory.workspaceId === space.id && memory.staffId).map(memory => memory.staffId))]
      .map(staffId => ({name: space.name + '-' + (names.get(staffId) ?? short(staffId)), query: {workspace: space.id, panel: 'staff', item: staffId}})),
  ])
  try {
    // The app scrolls inside its own container, so a tall viewport is what shows the whole list.
    for (const viewport of [{width: 1440, height: 3200}, {width: 320, height: 3200}]) {
      const page = await browser.newPage({viewport, locale: 'zh-CN'})
      await page.context().addCookies(host.cookie().split('; ').map(row => ({name: row.slice(0, row.indexOf('=')), value: row.slice(row.indexOf('=') + 1), url: host.base})))
      for (const view of views) {
        await page.goto(url(view.query))
        await page.waitForTimeout(2500)
        await page.screenshot({path: join(SCREENSHOTS, `${view.name}-${viewport.width}.png`.replace(/[\\/\s]+/g, '_')), })
      }
      await page.close()
    }
  } finally { await browser.close() }
  console.log(`  截图 ${views.length * 2} 张写入 ${SCREENSHOTS}`)
}

/** The organize call may take minutes; the acceptance helper's request has a short fixed timeout. */
async function organize(host, scope) {
  const response = await fetch(host.base + '/chief/api/v2/staff?scope=' + encodeURIComponent(scope), {
    method: 'POST', signal: AbortSignal.timeout(ORGANIZE_TIMEOUT),
    headers: { cookie: host.cookie(), 'content-type': 'application/json', 'x-chief-request': '1' },
    body: JSON.stringify({ action: 'organize', requestId: randomUUID() }),
  })
  const value = await response.json().catch(() => ({}))
  if (!response.ok) throw Error(`整理请求失败 ${response.status} ${value.error ?? ''}`)
  return value.organized
}

function audienceOf(memory, names, spaces) {
  const where = memory.workspaceId ? spaces.get(memory.workspaceId) ?? short(memory.workspaceId) : '全局'
  return where + ' · ' + (memory.staffId ? names.get(memory.staffId) ?? short(memory.staffId) : '共同')
}

function decisions(before, after) {
  const prior = new Map(before.map(memory => [memory.id, memory]))
  return after.flatMap(memory => {
    const old = prior.get(memory.id)
    if (!old) return [{memory, old, action: memory.status === 'active' ? 'learn+accept' : 'learn', reason: memory.maintenance?.reason}]
    if (old.version !== memory.version || old.status !== memory.status) {
      const merged = /合并|重复/.test(memory.maintenance?.reason ?? '')
      return [{memory, old, action: memory.maintenance?.action === 'retire' && merged ? 'merge(retire)' : memory.maintenance?.action ?? 'change',
        reason: memory.maintenance?.reason}]
    }
    if (memory.reviewNote && JSON.stringify(memory.reviewNote) !== JSON.stringify(old.reviewNote)) {
      return [{memory, old, action: 'review', reason: memory.reviewNote.reason}]
    }
    if (memory.pendingReason && memory.pendingReason !== old.pendingReason) return [{memory, old, action: 'keep', reason: memory.pendingReason}]
    if (JSON.stringify(memory.evidence ?? []) !== JSON.stringify(old.evidence ?? [])) return [{memory, old, action: 'merge(keep)', reason: '合并时并入了依据'}]
    return []
  })
}

function judge(before, after, changes) {
  const byPrefix = (list, prefix) => list.find(memory => memory.id.startsWith(prefix))
  const current = new Map(after.map(memory => [memory.id, memory]))
  const touchedOwner = before.filter(memory => memory.text && ownerConfirmedExperience(memory)).filter(memory => {
    const now = current.get(memory.id)
    return !now || now.version !== memory.version || now.status !== memory.status || now.text !== memory.text
  })
  const duplicates = DUPLICATES.map(prefix => byPrefix(after, prefix)).filter(Boolean)
  const oneOff = ONE_OFF.map(prefix => {
    const old = byPrefix(before, prefix), now = byPrefix(after, prefix)
    return {prefix, ok: !!old && !!now && (now.status === 'retired' || now.text !== old.text), status: now?.status}
  })
  const silent = changes.filter(row => !String(row.reason ?? '').trim())
  return {
    owner: {ok: !touchedOwner.length, detail: touchedOwner.map(memory => short(memory.id)).join('、') || '无'},
    duplicates: {ok: duplicates.length === 2 && duplicates.filter(memory => memory.status === 'active').length === 1,
      detail: duplicates.map(memory => short(memory.id) + ' ' + memory.status).join('，') || '快照里找不到这两条'},
    oneOff: {ok: oneOff.every(row => row.ok), detail: oneOff.map(row => row.prefix + ' ' + (row.status ?? '缺失') + (row.ok ? '' : ' ✗')).join('，')},
    reasons: {ok: !silent.length, detail: silent.length ? silent.map(row => short(row.memory.id)).join('、') : '全部有理由'},
  }
}

if (DRY_RUN) {
  const target = mkdtempSync(join(tmpdir(), 'chief-dream-dry-'))
  try {
    const copied = copyBrain(target)
    const files = []
    const walk = dir => { for (const name of readdirSync(dir)) { const path = join(dir, name); statSync(path).isDirectory() ? walk(path) : files.push(path.slice(target.length + 1)) } }
    walk(target)
    const board = readJson(join(target, 'ops', 'superhub-v2', workspaceFingerprint(brainScope(target)) + '.json'))
    const left = {starts: board.starts.length, groupStarts: board.groupStarts.length, engagementJobs: Object.keys(board.engagementJobs).length,
      liaisonDialogues: Object.keys(board.liaisonDialogues).length,
      unpostedAcceptances: Object.values(board.acceptances ?? {}).filter(row => row.note && !row.posted).length,
      members: files.filter(file => /members\.json|scheduler\.json/.test(file)).length}
    console.log(`快照复制到 ${target}：${files.length} 个文件，经验 ${copied.staff.memories.length} 条，工作区 ${copied.board.workspaces.length} 个`)
    console.log('副本里剩余的可续跑状态（应全为 0）：' + JSON.stringify(left))
    if (copied.skipped.length) console.log('没有会话记录的工作区：' + copied.skipped.join('、'))
    console.log('只读条目：' + copied.staff.memories.filter(memory => memory.text && ownerConfirmedExperience(memory)).map(memory => short(memory.id)).join('、'))
    if (Object.values(left).some(Boolean)) process.exitCode = 1
  } finally { rmSync(target, {recursive: true, force: true}) }
  process.exit()
}

let model = PREFERRED, note = ''
const runs = []
for (let run = 1; run <= RUNS; run++) {
  let started = await startHost(model)
  if (started.problem && model !== FALLBACK) {
    note = `${PREFERRED} 不可用（${started.problem}），改用 ${FALLBACK}`
    console.log(note)
    model = FALLBACK
    started = await startHost(model)
  }
  if (started.problem) fail(started.problem)
  const { host, copied, discard } = started
  console.log(`第 ${run}/${RUNS} 轮：隔离宿主 ${host.work}，整理模型 ${model}`)
  if (copied.skipped.length) console.log('  这些工作区在日常第二大脑没有会话记录：' + copied.skipped.join('、'))
  try {
    const { scope } = await host.api('/v2/bootstrap')
    const before = readJson(copied.staffFile).memories
    const startedAt = Date.now()
    const organized = await organize(host, scope)
    const after = readJson(copied.staffFile).memories
    const names = new Map(readJson(copied.staffFile).members.map(member => [member.id, member.name]))
    const spaces = new Map(copied.board.workspaces.map(space => [space.id, space.name]))
    const changes = decisions(before, after)
    const verdict = judge(before, after, changes)
    if (SCREENSHOTS && run === 1) await screenshots(host, scope, copied, names)
    console.log(`  整理结果 ${JSON.stringify(organized)}，用时 ${Math.round((Date.now() - startedAt) / 1000)} 秒，变化 ${changes.length} 项`)
    runs.push({ run, model, organized, seconds: Math.round((Date.now() - startedAt) / 1000), verdict,
      changes: changes.map(({memory, old, action, reason}) => ({
        id: short(memory.id), audience: audienceOf(memory, names, spaces), action, reason: reason ?? '',
        before: old ? `${old.status} v${old.version}` : '新增', after: `${memory.status} v${memory.version}`,
        text: memory.text, previous: old && old.text !== memory.text ? old.text : undefined,
      })) })
  } finally { await discard() }
}

const required = { owner: RUNS, duplicates: RUNS, oneOff: Math.ceil(RUNS * 2 / 3), reasons: Math.ceil(RUNS * 2 / 3) }
const labels = { owner: '只读条目未被改写、停用或合并掉', duplicates: '4cb856ff / 96a33a0a 只剩一条有效', oneOff: '三条一次性输出被淘汰或改写', reasons: '每项变化都有理由' }
const table = Object.keys(required).map(key => {
  const passed = runs.filter(run => run.verdict[key].ok).length
  return { key, label: labels[key], passed, required: required[key], ok: passed >= required[key] }
})
const cell = text => String(text ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
const lines = [
  `# 经验 Dream 评测 ${new Date().toISOString().slice(0, 10)}`, '',
  `- 整理模型：${model}${note ? `（${note}）` : ''}`,
  `- 候选包：${process.env.CHIEF_ACCEPTANCE_PACKAGE}`,
  `- 数据：日常第二大脑的只读快照（${SOURCE}），每轮一台新的隔离宿主`, '',
  '## 判定', '', '| 判定 | 通过 | 门槛 |', '| --- | --- | --- |',
  ...table.map(row => `| ${row.label} | ${row.passed}/${runs.length}${row.ok ? '' : ' ✗'} | ${row.required}/${runs.length} |`), '',
  ...runs.flatMap(run => [
    `## 第 ${run.run} 轮`, '',
    `整理结果 \`${JSON.stringify(run.organized)}\`，用时 ${run.seconds} 秒。`, '',
    ...Object.entries(run.verdict).map(([key, value]) => `- ${labels[key]}：${value.ok ? '通过' : '未通过'}（${value.detail}）`), '',
    '| 条目 | 受众 | 决定 | 前 → 后 | 理由 | 正文 |', '| --- | --- | --- | --- | --- | --- |',
    ...run.changes.map(row => `| ${row.id} | ${cell(row.audience)} | ${row.action} | ${row.before} → ${row.after} | ${cell(row.reason)} | ${cell(row.previous ? row.previous + ' → ' + row.text : row.text)} |`),
    ...(run.changes.length ? [] : ['| — | — | 没有变化 | — | — | — |']), '',
  ]),
]
console.log('\n' + lines.join('\n'))
mkdirSync(dirname(OUT), { recursive: true })
writeFileSync(OUT, lines.join('\n') + '\n')
console.log('评测结果已写入 ' + OUT)
if (table.some(row => !row.ok)) process.exitCode = 1
