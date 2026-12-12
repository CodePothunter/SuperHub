import {executionNames,executionTargets,inputType,type Action} from './workspace-execution-targets.ts'
import {evidenceSpans} from './workspace-evidence-context.ts'
import {workspaceFingerprint as digest} from './superhub-goals.ts'
import {inputVersion,targetId,validExecution} from './workspace-native-execution.ts'
import {ProofGraph,type Fact} from './workspace-proof-graph.ts'
import type {GroupLine} from './workspace-group-ledger.ts'

const names:Record<Action,string>={install:'安装',test:'测试',build:'构建'}
// Identify execution *topics*, not a list of allowed success phrases. When
// the contract or sentence names an executable input, an unqualified report
// on that action needs evidence. Questions, instructions, failures and
// explicitly unverified scope cannot establish success.
const topic:Record<Action,RegExp>={
  install:/安装(?!包|教程|说明|步骤|指南|命令|方法)|\binstall(?:ation|ed|s|ing)?\b/i,
  test:/(?:测试|用例)(?!用例|计划|方案|报告|数据|说明|步骤|脚本)|\btests?(?:ed|ing)?\b/i,
  build:/(?:构建|编译)(?!配置|脚本|步骤|命令|说明)|\b(?:builds?|built|compil(?:e|ed|ation))\b/i,
}
const nonAssertion=/(?:假如|如果|假设|建议|尚未|无法|不能|未能|未通过|未安装|未测试|未构建|未编译|还没|没有|不通过|不成功|失败|未验证|待验证|计划|是否|能否|尚待|请先|尚不|待确认|\b(?:not|never|cannot|failed|failure|unverified|pending|whether|if)\b)|(?:吗|么|[?？])[。.!！]?$/i

/** Stable, explicit inputs only. Tool names or success-like text can create
 * an obligation but never discharge it. Unscoped advice and progress updates
 * are not executable claims. */
function obligations(requested:readonly string[],materials:readonly string[]) {
  const required=new Set<string>()
  for (const material of materials) {
    if (!Object.values(topic).some(expression=>expression.test(material))) continue
    for (const span of evidenceSpans(material)) {
      if (span.inactive || span.qualifies) continue
      const local=executionNames([...span.section,span.text].join(' '))
      // A qualification or question in a subsequent clause must not
      // erase an affirmative claim in the preceding one.
      for (const clause of span.text.split(/[，,；;]/)) {
        if (nonAssertion.test(clause.trim())) continue
        for (const kind of Object.keys(topic) as Action[]) {
          if (!topic[kind].test(clause)) continue
          const targets=local.filter(name=>inputType(name)===kind)
          // Naming A locally cannot discharge an owner requirement for B.
          // A file-specific claim must have evidence for its own input too.
          for (const name of [...targets,...requested.filter(name=>inputType(name)===kind)]) required.add(name)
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
  sources:readonly GroupLine[],words:string|readonly string[],materials:readonly string[]) {
  const required=obligations(typeof words==='string' ? executionTargets([],words) : words,materials)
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
