/** #82. Prove that each deliberate regression is caught by an existing behavioral test.
 * Only edit disposable, private source copies. Never log raw child output or original documents.
 */
import {spawnSync} from 'node:child_process'
import {cpSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const regressions = [
  ['quote-subject','quote-proof','const supplier=this.scope.supplier','const supplier=undefined','quote-proof'],
  ['quote-verification','quote-proof','unsettled(offer.verification)','false','quote-proof'],
  ['quote-scope','quote-proof','return [...this.gaps]','return []','quote-proof'],
  ['receipt-context','scheduled-receipt','inspect(field,target,{from,to:from+quote.length})',
    'inspect(field.slice(0,from+quote.length),target,{from,to:from+quote.length})','scheduled-receipt'],
  ['date-context','observation-date','const line=row.replace', "const line=row.split('(')[0]!.replace",'experience-observation'],
  ['append','agreement','current[key] += names.length ? fresh.length : count',
    'current[key] = Math.max(current[key], names.length ? fresh.length : count)','agreement-ops'],
  ['version','revision-proof','before.get(name)?.version === after.get(name)?.version','false','revision-proof'],
  ['source','result-evidence','&& (!previous || e.seq === settledSeq)','','result-evidence'],
  ['publication','publication','const unsupported=output.some((span,index)=>{','return []\n  const unsupported=output.some((span,index)=>{','publication'],
  ['deadline','wording','withinDeadline(signal,()=>review(pair,signal))','review(pair,signal)','evidence-context'],
  ['correction','evidence-context',"if (withdrawn) withdrawn.inactive='withdrawn'",'','evidence-context'],
  ['withdrawal','claim-links',"if (kind==='withdrawn') {",'if (false) {','claim-links'],
  ['exact-only','claim-links','const carried=byOrigin.get(origin(row,file)) ?? []',
    'const carried:ClaimConstraint[]=[]','group-routes'],
]
// Require a failure in the relevant expectation, not just an arbitrary failing test in the file.
const targets = {
  'quote-subject':'指定对象不能换成同价乙方','quote-verification':'未定价不能靠摘录发布',
  'quote-scope':'没有本月有效证据','receipt-context':'the original claim no longer holds after',
  'date-context':'无真实且无冲突的同对象日期时保留未知',
  append:'同一条追加只增加一次',version:'点名修改时验证每份正文',source:'requires actual outcome text',
  publication:'不能借正确引文夹带无依据的内容',deadline:'模型忽略取消',correction:'更正只影响相关主体',
  withdrawal:'去掉撤回内容后',
}
const routeCases = ['R02','R03','S02','S03','H02','H03'].flatMap(id => [false,true].map(sqlite =>
  id + ' links=once sqlite=' + sqlite + ' 首次退回后重启再交'))
const suiteName = test => test==='scheduled-receipt' ? test : 'workspace-' + test
const testFile = test => suiteName(test) + '.test.ts'
const work = mkdtempSync(join(tmpdir(),'superhub-mutation-'))
const tests = [...new Set(regressions.map(row => row[4]))]
const env = {HOME:work,TMPDIR:work,PATH:process.env.PATH,CI:'1',NO_COLOR:'1'}

function prepare() {
  const copy = path => cpSync(join(root,path),join(work,path),{recursive:true,filter:file => {
    if (lstatSync(file).isSymbolicLink()) throw Error()
    return true
  }})
  for (const path of ['src','package.json','vitest.config.ts','tsconfig.json','templates','test/global-temp.ts',
    'screenshots/superhub/today.png','scripts/workspace-semantic-acceptance.mjs']) copy(path)
  for (const test of tests) copy('test/' + testFile(test))
  // Share installed dependencies only. Vitest's cache, reports and fixtures stay in work.
  mkdirSync(join(work,'node_modules'))
  for (const dep of ['vitest','marked','ical.js','react','react-dom','yaml']) {
    symlinkSync(join(root,'node_modules',dep),join(work,'node_modules',dep),'junction')
  }
}

let stage = 'prepare'
function run(id,suites) {
  stage = id
  const report = join(work,id + '.json')
  const routes = suites.includes('group-routes')
  const args = [join(root,'node_modules/vitest/vitest.mjs'),'run','--maxWorkers=1','--testTimeout=4500',
    '--reporter=json','--outputFile=' + report,...suites.map(test => 'test/' + testFile(test))]
  if (routes) args.push('-t','[RSH]0[23] links=once sqlite=(?:false|true) 首次退回后重启再交')
  const {status,error,signal} = spawnSync(process.execPath,args,{cwd:work,env,timeout:65000,stdio:'ignore'})
  if (error || signal || ![0,1].includes(status)) throw Error()
  const result = JSON.parse(readFileSync(report,'utf8'))
  const rows = result.testResults.flatMap(file => file.assertionResults.map(test => ({...test,file:basename(file.name)})))
    .filter(row => row.status === 'passed' || row.status === 'failed')
  const failed = rows.filter(row => row.status === 'failed')
  if (result.numFailedTests !== failed.length || result.success !== (status === 0) ||
      status !== Number(failed.length > 0) || result.numFailedTestSuites && !failed.length) throw Error()
  if (suites.some(test => !rows.some(row => row.file === testFile(test)))) throw Error()
  if (routes && (rows.length !== routeCases.length || routeCases.some(title => !rows.some(row => row.title === title)))) throw Error()
  return {rows,failed}
}

function verify() {
  prepare()
  const unit = run('unit',tests.filter(t => t !== 'group-routes'))
  const routes = run('routes',['group-routes'])
  if (unit.failed.length || routes.failed.length) throw Error()
  console.log('Baseline',unit.rows.length,'unit',routes.rows.length,'retry routes')
  let caught = 0
  for (const [id,source,needle,replacement,test] of regressions) {
    const path = join(work,'src',source==='observation-date' ? 'core' : 'dsh',suiteName(source) + '.ts')
    const original = readFileSync(path,'utf8')
    if (original.split(needle).length !== 2) {
      console.log('FAIL',id,'missing or ambiguous mutation location')
      continue
    }
    try {
      writeFileSync(path,original.replace(needle,replacement))
      const {rows,failed} = run(id,[test])
      const baseline = (test === 'group-routes' ? routes : unit).rows.filter(row => row.file === testFile(test))
      if (rows.length !== baseline.length || !rows.every(row => baseline.some(r => r.fullName === row.fullName))) throw Error()
      // A syntax error, a missing suite or a stalled runner cannot stand in for a failed expectation.
      const matched = failed.filter(row => row.failureMessages.some(message => {
        if (id === 'deadline') return /Test timed out/.test(message)
        if (id === 'exact-only') return /AssertionError: .*length of 1 but got 2/.test(message)
        return /AssertionError:/.test(message)
      }))
      const detected = id === 'exact-only' ? matched.length === routeCases.length :
        matched.some(row => row.title.startsWith(targets[id]))
      if (detected) caught++
      console.log(detected ? 'PASS' : 'FAIL',id,'detected=' + matched.length,'tests=' + rows.length)
    } finally { writeFileSync(path,original) }
  }
  console.log('Mutations detected',caught + '/' + regressions.length)
  if (caught !== regressions.length) process.exitCode = 1
}

try { verify() }
catch {
  console.error('未完成',stage,'变异检查需要可运行的独立副本、通过的基线和完整的断言结果。')
  process.exitCode = 2
} finally { rmSync(work,{recursive:true,force:true}) }
