/** Run the exact release tarball with deterministic probes. Child output may contain credentials or user data. */
import {spawnSync} from 'node:child_process'
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const suite = process.argv[2] ?? 'pr'
if (!['pr','rooms','memory','connectors'].includes(suite)) throw Error('Expected pr, rooms, memory or connectors')
const pkg = process.env.CHIEF_ACCEPTANCE_PACKAGE
const required = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).engines.dsh
function incomplete(reason) {
  console.error('未完成', suite, reason)
  process.exit(2)
}
if (!pkg || !existsSync(pkg)) incomplete('缺少 CHIEF_ACCEPTANCE_PACKAGE')
const version = spawnSync('dsh', ['--version'], {encoding:'utf8'})
if (version.status !== 0 || version.stdout.trim() !== required) incomplete('需要 DSH ' + required)
if (suite !== 'pr') {
  if (!process.env.CHIEF_PLAYWRIGHT_PATH) incomplete('缺少 CHIEF_PLAYWRIGHT_PATH')
  try {
    const {chromium} = await import(pathToFileURL(process.env.CHIEF_PLAYWRIGHT_PATH).href)
    const browser = await chromium.launch({headless:true, executablePath:process.env.CHIEF_CHROMIUM_PATH})
    await browser.close()
  } catch { incomplete('无法启动 Playwright Chromium') }
}

const work = mkdtempSync(join(tmpdir(), 'superhub-check-'))
const env = {...process.env, HOME:work}
for (const key of Object.keys(env)) if (key.startsWith('CHIEF_') || /^(?:DSH_HOME|CLAUDE_CONFIG_DIR|CODEX_HOME|GH_TOKEN|GITHUB_TOKEN|.*_API_KEY)$/.test(key)) delete env[key]
env.CHIEF_ACCEPTANCE_PACKAGE = resolve(pkg)
env.CHIEF_ACCEPTANCE_BASE = join(work, 'homes')
if (suite !== 'pr') {
  env.CHIEF_PLAYWRIGHT_PATH = process.env.CHIEF_PLAYWRIGHT_PATH
  if (process.env.CHIEF_CHROMIUM_PATH) env.CHIEF_CHROMIUM_PATH = process.env.CHIEF_CHROMIUM_PATH
}
const current = join(work, 'current.json'), p0 = join(work, 'p0.json'), p1 = join(work, 'p1.json'), ui = join(work, 'browser.json')
const results = []
function report(name, status, detail) {
  results.push(status)
  console.log(status, name, detail)
}

// Never reprint a host's SUMMARY line. Validate both routes against the fixed labels first,
// then emit only allow-listed identifiers and bounded counts, including the expected denominators.
function semanticCounts(output,original) {
  const labels = original ? {legacy:[6,12],semantic:[13,25],context:[12,18]} :
    {'retry-once':[3,9],'retry-always':[3,9],report:[4,4]}
  const lines = output.split('\n').filter(line => line.startsWith('SUMMARY '))
  if (lines.length !== 2) return false
  const totals = []
  for (const [i,route] of ['group','page'].entries()) {
    let summary
    try { summary = JSON.parse(lines[i].slice(8)) } catch { return false }
    if (summary?.route !== route) return false
    for (const [name,[accept,block]] of Object.entries(labels)) {
      const row = summary.byFamily?.[name]
      if (row?.total !== accept + block || row.shouldAccept !== accept || row.shouldBlock !== block) return false
      const counters = ['falseAccept','falseReject','generation','changed','clarifications','timeout','incomplete','unnecessaryRetry']
      if (counters.some(k => !Number.isSafeInteger(row[k]) || row[k] < 0 || row[k] > row.total)) return false
      totals.push([route,name,...counters.map(k => k + '=' + row[k] + '/' +
        (k === 'falseAccept' ? block : k === 'falseReject' ? accept : row.total))])
    }
  }
  for (const fields of totals) console.log('复核',...fields)
  return true
}

function run(name, minimum, args = [], extra = {}) {
  const script = 'scripts/' + name + '.mjs'
  const {status, stdout, stderr} = spawnSync(process.execPath, ['--experimental-transform-types', script, ...args], {
    env:{...env, ...extra}, encoding:'utf8', maxBuffer:8 * 1024 * 1024,
  })
  const output = (stdout ?? '') + '\n' + (stderr ?? '')
  const complete = name !== 'workspace-semantic-acceptance' || semanticCounts(output,args.includes('all'))
  const scenarios = output.split('\n').filter(line => /^(?:PASS |FAIL |  [✓✗] |  (?:通过|失败)：)/.test(line))
  const count = scenarios.filter(line => /^(?:PASS |  ✓ |  通过：)/.test(line)).length
  // Only report static scenario ordinals and stack locations; never print captured child output.
  const where = output.match(/scripts\/[\w-]+\.mjs:\d+(?::\d+)?/)?.[0] ?? script
  const failures = scenarios
    .flatMap((line,i) => /^(FAIL |  ✗ |  失败：)/.test(line) ? [i + 1] : [])
  const detail = 'exit=' + status + (name === 'room-compare' ? '' : ' passed=' + count) + (failures.length ? ' failed_cases=' + failures.join(',') : '')
  if (name === 'room-cases-acceptance' && status === 1 && failures.length) {
    // The immutable script must still fail for historical differences. The comparison below verifies each one.
    console.log('冻结脚本', name, detail)
    return failures
  }
  if (!complete || status === 2 || /等待超时 隔离宿主登录地址|隔离 DSH 启动失败|browserType\.launch:/.test(output)) report(name,'未完成',detail)
  else if (status !== 0 || failures.length || count < minimum) report(name,'失败',detail + ' ' + where)
  else report(name,'通过',detail)
}

try {
  if (suite === 'pr') {
    run('smoke', 50, ['--tarball',env.CHIEF_ACCEPTANCE_PACKAGE])
    run('workspace-engagement-acceptance', 4)
    run('workspace-revision-acceptance', 1)
    run('workspace-agreement-acceptance', 18)
    run('workspace-proof-acceptance', 19)
    run('workspace-publication-acceptance', 18)
    run('workspace-semantic-acceptance', 172, ['--route','both','--sample','all','--seed','82'])
    run('workspace-semantic-acceptance', 64, ['--route','both','--sample','retry,report','--links','both','--seed','89'])
    run('workspace-native-report-acceptance', 1)
    run('workspace-execution-acceptance', 1)
    run('workspace-integrated-acceptance', 5)
    run('workspace-integrated-acceptance', 20, ['review','--sample','all','--seed','82'])
    run('connector-arrival-acceptance', 5)
    run('liaison-unread-acceptance', 1)
    run('liaison-file-acceptance', 5)
    console.log('跳过 发布前扩展套件 rooms memory connectors')
  } else if (suite === 'rooms') {
    const old = run('room-cases-acceptance', 8, [], {CHIEF_ROOM_CASE_EVIDENCE:current})
    run('room-p0-acceptance', 8, [], {CHIEF_P0_EVIDENCE:p0})
    run('room-p1-acceptance', 8, [], {CHIEF_P1_EVIDENCE:p1})
    run('room-browser-acceptance', 4, [], {CHIEF_BROWSER_DIR:work})
    if (results.every(status => status === '通过')) {
      run('room-compare', 0, [current, p0, p1, ui])
      if (old && results.at(-1) === '通过') console.log('冻结基线差异', old.join(','))
    } else console.log('跳过 room-compare，前置验收未通过')
  } else if (suite === 'memory') {
    run('workspace-memory-acceptance', 13)
    run('workspace-memory-derived-acceptance', 8)
    run('workspace-memory-ui', 8)
  } else {
    run('connector-studio-acceptance', 11, ['--workflow'])
  }
  process.exitCode = results.includes('失败') ? 1 : results.includes('未完成') ? 2 : 0
} finally {
  rmSync(work,{recursive:true, force:true})
}
