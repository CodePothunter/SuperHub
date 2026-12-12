import {evidenceSpans} from './workspace-evidence-context.ts'
import {workspaceFingerprint as digest} from './superhub-goals.ts'
import {inputVersion,targetId,validExecution,type ExecutionProof} from './workspace-native-execution.ts'
import {ProofGraph,type Fact} from './workspace-proof-graph.ts'
import type {GroupLine} from './workspace-group-ledger.ts'

type Action=ExecutionProof['operation']
const names:Record<Action,string>={install:'安装',test:'测试',build:'构建'}
const positive:Record<Action,RegExp>={
  install:/安装(?:验证|测试)?(?:已|均|全部)?(?:成功|通过|完成)|(?:可以|可|成功)安装|install(?:ed)? (?:successfully|succeeded|passed)/i,
  test:/(?:测试|用例)(?:已|均|全部)?(?:成功|通过|全过)|tests? (?:succeeded|passed)/i,
  build:/(?:构建|编译)(?:已|均|全部)?(?:成功|通过|完成)|build (?:succeeded|passed)/i,
}
const filenames=(text:string)=>[...new Set([...text.matchAll(/(?:^|[^a-zA-Z\d_./\\-])(?:\.\/)?([a-zA-Z\d_./\\-]{1,195}\.(?:tgz|[cm]?js|json))(?![a-zA-Z\d_./\\-])/g)].map(m=>m[1]!))]
const inputType=(name:string):Action=>name.endsWith('.tgz') ? 'install' : name.endsWith('.json') ? 'build' : 'test'

/** Stable, explicit inputs only. Tool names or success-like text can create
 * an obligation but never discharge it. Unscoped advice and progress updates
 * are not executable claims. */
function obligations(words:string,materials:readonly string[]) {
  const required=new Set<string>()
  const requested=filenames(words)
  for (const material of materials) {
    if (!Object.values(positive).some(expression=>expression.test(material))) continue
    for (const span of evidenceSpans(material)) {
      if (span.inactive || span.qualifies) continue
      const local=filenames([...span.section,span.text].join(' '))
      // A qualification or question in a subsequent clause must not
      // erase an affirmative claim in the preceding one.
      for (const clause of span.text.split(/[，,；;]/)) {
        for (const kind of Object.keys(positive) as Action[]) {
          const match=positive[kind].exec(clause)
          if (!match || /(?:假如|如果|假设|建议|尚未|未能|无法|不能|未通过|计划|是否)/.test(clause.slice(0,match.index)) ||
              /(?:吗|么|[?？])$/.test(clause.trim())) continue
          const targets=local.filter(name=>inputType(name)===kind)
          for (const name of targets.length ? targets : requested.filter(name=>inputType(name)===kind)) required.add(name)
        }
      }
    }
  }
  return required
}

/** Only called with the host's current readable branch and generation.
 * Scope is deliberately supplied by the host and not by the coordinator.
 * The coordinator cannot hide a contradictory run by omitting a citation. */
export function executionProof(scope:{order:string;trace:string;generation:number;cwd:()=>string},
  sources:readonly GroupLine[],words:string,materials:readonly string[]) {
  const required=obligations(words,materials)
  const issues=new Set<string>()
  const records=new Set<string>()
  const inputs:string[]=[]
  const graph=new ProofGraph()
  if (required.size>32) issues.add('本次涉及的执行对象过多，请分批核对。')
  if (!required.size || issues.size) return {inputs,records,issues}
  let cwd:string|undefined
  try { cwd=scope.cwd() } catch { /* unavailable work tree is not proof */ }
  for (const name of required) {
    const operation=inputType(name)
    const label=names[operation]
    const target=cwd && targetId(cwd,name)
    const alternatives:Fact[]=[]
    const witnesses:number[]=[]
    let version:string|undefined
    for (const row of sources) {
      if (row.workOrderId!==scope.order || row.traceId!==undefined && row.traceId!==scope.trace ||
          (row.engagement?.generation ?? 1)!==scope.generation || row.kind!=='message' || row.ref ||
          row.memberCallId && !row.memberCompleted || row.speakerId==='owner' || row.speakerId==='host') continue
      const t=row.nativeTurn
      if (!t) continue
      for (const proof of t.executions ?? []) {
        if (proof.target!==target || proof.operation!==operation || !validExecution(proof,t.end)) continue
        // Hash only a relative file already observed in an authorized tool
        // invocation. Never resolve arbitrary model-provided links.
        version ??= inputVersion(cwd!,name)
        if (!version || version!==proof.version) continue
        inputs.push(digest([row.speakerId,row.seq,t.sessionId,t.turn,t.end,proof]))
        alternatives.push(graph.observe(proof.exit===0 ? 'verified' : 'conflict'))
        witnesses.push(row.seq)
      }
    }
    const verdict=graph.verdict(graph.conclude(alternatives))
    if (verdict==='verified') {
      records.add('已核对'+label+'命令的输入版本和退出状态，见群消息 '+[...new Set(witnesses)].map(n=>'#'+n).join('、')+'。')
    } else if (verdict==='conflict') {
      issues.add('该版本有失败的'+label+'回执，请核对差异后说明结果。')
    } else {
      issues.add('缺少当前文件版本的'+label+'回执，请核对原执行记录或明确说明尚未验证。不要自动重做外部操作。')
    }
  }
  return {inputs,records,issues}
}
