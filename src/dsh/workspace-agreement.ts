import {quoteScope,type QuoteScope} from './workspace-quote-proof.ts'
import {executionTargets} from './workspace-execution-targets.ts'
import type {ComparisonClock} from '../core/workspace-comparison.ts'
import {planComparison} from './workspace-comparison.ts'
import {codingPermission, type V2Delegation} from '../core/workspace-v2.ts'
import {requestedValues,type ValueChange} from './workspace-revision-values.ts'
import {workspaceFingerprint} from './superhub-goals.ts'
import {groundedProposal, type AgreementProposal} from './workspace-agreement-model.ts'
import {extractRequirements, type DeliveryRequirements} from './workspace-delivery-check.ts'
import {cancellationTarget,independentInstructions,revisionIntent} from './workspace-revision.ts'

export type AgreementOrigin = 'initial' | 'group' | 'follow' | 'result' | 'answer' | 'edit' | 'access' | 'scope'
export type RevisionOperation = {
  kind:'keep'|'append'|'replace'|'remove'|'set'
  target:'files'|'images'
  names?:string[]
  count?:number
  /** One-based position in the previous delivery, scoped by names if present. */
  index?:number
  all?:true
  forbidden?:true
}
export interface Agreement {
  executionInputs?:string[]
  pricing?:QuoteScope
  /** Concrete targets only. The model points to nouns, never numbers or permissions. */
  targets?: ValueChange[]
  operations?:RevisionOperation[]
  version: number
  generation: number
  traceId: string
  source: AgreementOrigin
  requestId: string
  // Keep a reference to the existing owner receipt, not a second copy of their message.
  instructionHash: string
  owner: string
  staffId?: string
  permission: ReturnType<typeof codingPermission>
  accessVersion: number
  boundaryHash: string
  criteria: DeliveryRequirements
  change: {added:string[]; removed:string[]; files:number; images:number}
  interpreted?: boolean
}

export interface Reading {
  stamp?:ComparisonClock
  token: string
  proposal?: AgreementProposal
}

const empty = (): DeliveryRequirements => ({names:[], minFiles:0, images:0})
const union = (a: DeliveryRequirements, b: DeliveryRequirements) => {
  const names = [...new Set([...a.names, ...b.names])]
  return {names, minFiles:Math.max(a.minFiles,b.minFiles,names.length), images:Math.max(a.images,b.images)}
}

export function actionable(text:string, proposal?:AgreementProposal) {
  const intent = revisionIntent(text)
  if (intent.progress) return false
  if (intent.request) return true
  proposal = groundedProposal(text,proposal)
  if (!proposal) return false
  return (proposal.intent === 'revise' || proposal.intent === 'supplement') && !revisionIntent(proposal.quote).progress
}

/** A proposal may identify a positive obligation the offline extractor missed.
 * It cannot choose a different order, lower a minimum, change a recipient or authorize a write. */
function additions(text:string, proposal?:AgreementProposal) {
  const required = extractRequirements(text)
  proposal = groundedProposal(text,proposal)
  const add = proposal?.add
  if (!add || !actionable(text,proposal) || !text.includes(proposal!.quote)) return required
  if (/无需|不用|不要|撤销|取消|可选|例如|比如|不要求|not required|optional/i.test(proposal!.quote)) return required
  return union(required,add)
}

// A quotation may name a document, but the quoted words cannot supply an instruction.
const fileName = /^[^\s/\\:：<>，,。；;！!、]{1,240}\.(?:md|txt|html?)$/i
const split = (text:string) => text
  .replace(/^\s*>.*$|‘[^’\n]*’|\x27[^\x27\n]*\x27|“[^”\n]*”|「[^」\n]*」|《[^》\n]*》|"[^"\n]*"|`[^`\n]*`/gm,
    quote => !quote.startsWith('>') && fileName.test(quote.slice(1,-1)) ? quote : '…')
  .replace(/^\s*@[^\s，,。]+\s*/u,'')
  .replace(/(\.(?:md|txt|html?))\s*[,，]\s*(?!请|保留|删除|移除|取消|修改|参考|追加|新增|再补|替换|沿用|提交|更新|不要|无需|不必|不用|撤销|把|将|提供|附上)(?=[^\s/\\:：<>，,。；;！!、]{1,240}\.(?:md|txt|html?)(?:[,，。；;！!\s]|$))/gi,'$1、')
  .split(/[，,。；;！!\n]|\.(?=\s|$)|(?:并且?|同时|然后|\band\s+)(?=(?:请|只|再|保留|沿用|修改|更换|替换|更新|删除|移除|追加|keep|replace|edit|update|add|remove))/i)
  .map(s=>s.trim()).filter(Boolean)

function quantity(token:string) {
  const english = ['zero','one','two','three','four','five','six','seven','eight','nine','ten']
  const digit = (n:string) => '零一二三四五六七八九'.indexOf(n)
  token = token.replace('两','二')
  const [tens='',ones] = token.split('十')
  return ones !== undefined ? (digit(tens) || 1) * 10 + digit(ones)
    : Math.max(Number(token) || 0,digit(token),english.indexOf(token.toLowerCase()))
}

// Read just the list governed by the verb, never an input or example after it.
function fileList(text:string) {
  const names = new Set<string>()
  let rest = text.trim()
  while (rest) {
    const match = /^([^\s/\\:：<>、]{1,240}?\.(?:md|txt|html?))(?![a-z0-9])/i.exec(rest)
    if (!match) break
    names.add(match[1]!)
    rest = rest.slice(match[0].length).trim()
    const join = /^(?:和|、|以及|及|与|&|\+|and\b)\s*/i.exec(rest)
    if (!join) break
    rest = rest.slice(join[0].length)
  }
  return {names:[...names],rest}
}

const image = /^(?:原图|配图|图片|截图|截屏|插图|图像|图|结果图|实测图|screenshots?|images?|illustrations?)$/i
const files = /^(?:文件|附件|文档|files?|attachments?|documents?)$/i
const targetOf = (text:string) => image.test(text) ? 'images' : files.test(text) ? 'files' : undefined
const quantityPrefix = /^(第)?([一二两三四五六七八九]?十[一二三四五六七八九]?|[零一二两三四五六七八九]|\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:张|幅|个|份|篇|more\b)?\s*/i

const instructionPrefix = /^(?:请你?|帮我|只(?!要|需)|麻烦|务必|必须|please\s+|only\s+|\s)+/i

function operation(clause:string, previous:DeliveryRequirements): RevisionOperation[] {
  if (/^[「“《"`'‘>]|[?？]|假如|如果|是否|例如|比如|考虑|可能|反例|示例|举例|引用|照录|参考|可选|\b(?:optional|example|if)\b/i.test(clause)) return []
  const words = clause.replace(/[「」“”《》"`'‘’]/g,'').replace(instructionPrefix,'')
  if (/^原?报告(?:照旧|保持不变)$/.test(words)) {
    const names=previous.names.filter(name=>name.includes('报告'))
    if (names.length===1) return [{kind:'keep',target:'files',names}]
  }
  const role=/^(取消|移除|删除)(?:必交|提交)?(摘要|报告)(?:的?必交要求)?$/.exec(words)
  if (role) {
    const names=previous.names.filter(name=>name.includes(role[2]!))
    if (names.length===1) return [{kind:'remove',target:'files',names,...role[1]!=='取消' && {forbidden:true}}]
  }
  const cancel = cancellationTarget(words)
  if (cancel) {
    const forbidden = /^(?:删除|移除|去掉|不要|remove\b|omit\b)/i.test(words) && !/(?:要求|限制)$/.test(words)
    const target = targetOf(cancel)
    const names = target ? [] : fileList(cancel).names
    if (target || names.length) return [{kind:'remove',target:target ?? 'files',...names.length && {names},...forbidden && {forbidden:true}}]
  }
  if (/^(?:不|别|无需|不用|勿|禁止)|\b(?:never|not|avoid|without)\b/i.test(words)) return []
  const lhs = words.replace(/^(?:把|将|replace\s+)/i,'')
  const renamed = /^([^\s/\\:：<>]{1,240}?\.(?:md|txt|html?))\s*(?:改为|改成|换为|换成|替换为|替换成|变更为|更名为|重命名为|→|with\s+)\s*(.+)$/i.exec(lhs)
  if (renamed && fileName.test(renamed[2]!) && renamed[1] !== renamed[2]) {
    return [{kind:'remove',target:'files',names:[renamed[1]!],forbidden:true},
      {kind:'append',target:'files',names:[renamed[2]!],count:1}]
  }
  const effect = /^([^\s/\\:：<>]{1,240}?\.(?:md|txt|html?))(?:的正文)?\s*(?:精简|压缩|缩短|扩写|扩充|写短|控制在|限制在)/i.exec(lhs)
  if (effect) return [{kind:'replace',target:'files',names:[effect[1]!]}]
  const total = /^(配图|图片|截图|插图|文件|附件)(?:数量|总数)?(?:从.{1,12}?)?(?:改为|改成|调整为|设置为|设为|只要|只需|总共|共计|一共|为)\s*(.+)$/.exec(lhs)
  const set = /^(?:总共|共计|一共|合计|总数(?:设)?为|只要|只需)(?:需要|保留|提交|提供|交付|有)?\s*/.exec(lhs)
  if (total || set) {
    const value = total?.[2] ?? lhs.slice(set![0].length)
    const number = quantityPrefix.exec(value)
    if (!number || number[1]) return []
    const rest = value.slice(number[0].length)
    if (total && rest && rest !== total[1]) return []
    const target = targetOf(total?.[1] ?? rest)
    return target ? [{kind:'set',target,count:quantity(number[2]!)}] : []
  }

  const keep = /^(?:沿用|保留|继承|keep\b|retain\b|reuse\b)\s*/i.exec(words)
  const suffix = /(?:沿用|保留|保持原样|保持不变|不变|不动|照旧)$/.exec(words)
  const append = /^(?:恢复(?:提交|必交)?|再(?:多)?(?:补充?|加上?|附上?|提交|提供|增加|添加)|(?:额外|另外|另)(?:附上?|提交|提供|增加|添加|加上?)|增加|追加|新增|添加|加上|append\b|add\b)\s*/i.exec(words)
  const replace = /^(?:修改|更新|改写|修订|重做|重写|精简|压缩|缩短|扩写|扩充|展开|润色|更换|替换|改|换|edit\b|revise\b|rewrite\b|shorten\b|condense\b|expand\b|update\b|replace\b)\s*/i.exec(words)
  const remove = /^(?:移除|删除|去掉|remove\b)\s*/i.exec(words)
  const kind = keep || suffix ? 'keep' : append ? 'append' : replace ? 'replace' : remove ? 'remove' : undefined
  if (!kind) return []
  const verb = keep ?? append ?? replace ?? remove
  let body = words.slice(verb?.[0].length ?? 0,suffix?.index).trim().replace(/^(?:only\s+|the\s+|existing\s+|previous\s+|original\s+|原有的?|已有的?|先前的?|原来的?|之前的?|其余的?|其他的?|其它的?)+/i,'')
  if (kind === 'keep' && (!body || /^(?:rest|everything else)$/.test(body))) return [{kind,target:'files'}]
  const {names,rest} = fileList(body)
  const within = names.length && /^(?:中|里|内)的?|^的/.exec(rest)
  if (names.length && !within) {
    if (/^(?:或|任选|or\b)/i.test(rest)) return []
    return [{kind,target:'files',names,...kind === 'append' && {count:names.length},...kind === 'remove' && {forbidden:true}}]
  }
  if (within) body = rest.slice(within[0].length)
  const all = /^(?:所有|全部|全套|all\b)\s*/i.exec(body)
  if (all) body = body.slice(all[0].length)
  const number = quantityPrefix.exec(body)
  const target = targetOf(body.slice(number?.[0].length ?? 0))
  // A location inside a named file can specify a body edit as well as an image.
  if (within && kind === 'replace' && target !== 'images') return [{kind,target:'files',names}]
  if (!target || within && target !== 'images') return []
  const index = number?.[1] ? quantity(number[2]!) : undefined
  const count = index ? 1 : number ? quantity(number[2]!) : all && !within && kind === 'replace'
    ? Math.max(1,target === 'images' ? previous.images : previous.minFiles) : 1
  if (count < 1 || index === 0) return []
  return [{kind,target,...names.length && {names},...kind !== 'keep' && {count},...index && {index},
    ...all && kind === 'replace' && {all:true},...kind === 'remove' && {forbidden:true}}]
}

/** Operations are grounded in the original text. A proposal can describe a
 * minimum but cannot turn a minimum into a delta or authorize a removal. */
function changes(text:string, previous:DeliveryRequirements, proposal?:AgreementProposal) {
  const operations:RevisionOperation[] = []
  if (revisionIntent(text).progress) return {operations,criteria:structuredClone(previous)}
  text = independentInstructions(text)
  const minima: string[] = []
  let keepOthers = false
  for (const clause of split(text).flatMap(c=>c.split(/并(?:要求)?(?=原报告照旧|原报告保持不变|报告照旧)/))) {
    const parsed = operation(clause,previous)
    if (!parsed.length) minima.push(clause)
    else {
      operations.push(...parsed)
      if (parsed.some(op=>op.kind === 'replace') && /只|only/i.test(instructionPrefix.exec(clause)?.[0] ?? '')) keepOthers = true
    }
  }
  if (keepOthers && !operations.some(op=>op.kind === 'keep' && op.target === 'files' && !op.names && !op.index)) {
    operations.push({kind:'keep',target:'files'})
  }
  // A quantity already consumed by an operation is never also a new minimum.
  // Parse independent output clauses together, preserving comma-separated lists.
  const required = additions(operations.length ? minima.join('，') : text,proposal)
  return {operations,criteria:applyOperations(previous,operations,required)}
}

export function revisionOperations(text:string, previous:DeliveryRequirements, proposal?:AgreementProposal):RevisionOperation[] {
  return changes(text,previous,proposal).operations
}

function applyOperations(previous:DeliveryRequirements, ops:RevisionOperation[], required:DeliveryRequirements) {
  const current = structuredClone(previous)
  let position: number | undefined
  for (const op of ops) {
    const key = op.target === 'images' ? 'images' : 'minFiles'
    const names = op.target === 'files' ? op.names ?? [] : []
    const count = op.count ?? 0
    if (op.kind === 'set') current[key] = count
    if (op.kind === 'remove') {
      if (names.length) {
        for (const name of names) {
          const index = current.names.indexOf(name)
          if (index < 0) continue
          position = index
          current.names.splice(index,1)
          current.minFiles--
        }
      } else {
        current[key] = count ? Math.max(0,current[key]-count) : 0
        if (!count && op.target === 'files') current.names = []
      }
    }
    if (op.kind === 'append') {
      const fresh = names.filter(name=>!current.names.includes(name))
      current[key] += names.length ? fresh.length : count
      current.names.splice(position ?? current.names.length,0,...fresh)
    }
    if (op.kind === 'replace') {
      current[key] = Math.max(current[key],count,op.index ?? 0)
      for (const name of names) if (!current.names.includes(name)) current.names.push(name)
    }
    if (op.kind !== 'remove') position = undefined
    current.minFiles = Math.max(current.minFiles,current.names.length)
  }
  return union(current,required)
}

export function evolve(previous:DeliveryRequirements, text:string, proposal?:AgreementProposal) {
  return changes(text,previous,proposal).criteria
}

// Unconfirmed removal proposals never silently relax a live contract.
export function unsupportedRemoval(before:DeliveryRequirements, text:string, proposal:AgreementProposal) {
  const remove = proposal.remove
  if (!remove || !actionable(text,proposal)) return false
  const after = evolve(before,text,proposal)
  return !!(remove.files && before.minFiles && after.minFiles >= before.minFiles ||
    remove.images && before.images && after.images >= before.images ||
    remove.names.some(name => before.names.includes(name) && after.names.includes(name)))
}

export function excludedFiles(agreement:Agreement, text:string) {
  const ops = agreement.operations && agreement.instructionHash === workspaceFingerprint(text)
    ? agreement.operations : revisionOperations(text,agreement.criteria)
  const changed = new Set<string>()
  for (const op of ops) {
    // A withdrawn file may be resubmitted voluntarily, but should not be silently inherited.
    if (op.kind === 'keep') continue
    for (const name of op.names ?? []) changed.add(name)
    if (op.kind === 'remove' && op.target === 'files' && !op.names) {
      for (const name of agreement.change.removed) changed.add(name)
    }
  }
  return [...changed]
}

export function snapshot(order:V2Delegation, traceId:string, source:AgreementOrigin, requestId:string, text:string,
  prior?:Agreement, proposal?:AgreementProposal, stamp?:ComparisonClock, version=(prior?.version ?? 0)+1): Agreement {
  const before = prior?.criteria ?? empty()
  const {operations,criteria:base} = source === 'initial' ? {operations:undefined,criteria:additions(text,proposal)}
    : source === 'access' || source === 'scope' ? {operations:undefined,criteria:before} : changes(text,before,proposal)
  const criteria:DeliveryRequirements={...base}
  const forbidden=new Set(before.forbiddenNames)
  for (const op of operations ?? []) {
    if (op.target==='files' && op.kind==='remove' && op.forbidden) {
      for (const name of op.names ?? before.names) forbidden.add(name)
    }
  }
  for (const name of criteria.names) forbidden.delete(name)
  if (forbidden.size) criteria.forbiddenNames=[...forbidden]
  else delete criteria.forbiddenNames
  const reading=groundedProposal(text,proposal)
  if (stamp && source!=='scope' && source!=='access') {
    const comparison=planComparison(text,before.comparison,version,stamp,reading?.comparison)
    if (comparison) criteria.comparison=comparison
  } else if (before.comparison) criteria.comparison=before.comparison
  // Commit each explicit value with the owner receipt. A new reading of
  // the same words after a restart may not silently change a pending target.
  const targets = operations && requestedValues(text,reading?.metrics,criteria.names)
  // A value explicitly bound to an existing required file also identifies
  // the exception in “keep the other files”, even without a separate edit verb.
  if (operations && targets) {
    for (const {name} of targets) {
      if (!name || !before.names.includes(name) || !criteria.names.includes(name)) continue
      if (!operations.some(op => op.target === 'files' && op.kind === 'replace' && op.names?.includes(name))) {
        operations.push({kind:'replace',target:'files',names:[name]})
      }
    }
  }
  const instructions=source==='scope' || source==='access' ? '' : text
  const executionInputs=executionTargets(prior?.executionInputs ?? [],instructions)
  const pricing=quoteScope(instructions,prior?.pricing,reading?.subject)
  return {
    ...pricing && {pricing},
    ...(executionInputs.length || prior?.executionInputs ? {executionInputs} : {}),
    ...targets?.length && {targets},
    version, generation:order.generation, traceId, source, requestId,
    instructionHash:workspaceFingerprint(text), owner:order.owner, staffId:order.staffId,
    permission:codingPermission(order), accessVersion:order.accessHistory?.length ?? 0,
    boundaryHash:workspaceFingerprint(order.boundary), criteria, ...operations && {operations},
    change:{added:criteria.names.filter(name=>!before.names.includes(name)), removed:before.names.filter(name=>!criteria.names.includes(name)),
      files:criteria.minFiles-before.minFiles, images:criteria.images-before.images},
    ...(proposal && {interpreted:true}),
  }
}

export function agreementView({version,criteria}:Agreement) {
  return {version, ...structuredClone(criteria)}
}
