import {codingPermission, type V2Delegation} from '../core/workspace-v2.ts'
import {workspaceFingerprint} from './superhub-goals.ts'
import type {AgreementProposal} from './workspace-agreement-model.ts'
import {extractRequirements, type DeliveryRequirements} from './workspace-delivery-check.ts'
import {cancellationTarget,revisionIntent} from './workspace-revision.ts'

export type AgreementOrigin = 'initial' | 'group' | 'follow' | 'result' | 'answer' | 'edit' | 'access' | 'scope'
export interface Agreement {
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
  if (!proposal || !text.includes(proposal.quote)) return false
  return (proposal.intent === 'revise' || proposal.intent === 'supplement') && !revisionIntent(proposal.quote).progress
}

/** A proposal may identify a positive obligation the offline extractor missed.
 * It cannot choose a different order, lower a minimum, change a recipient or authorize a write. */
function additions(text:string, proposal?:AgreementProposal) {
  const required = extractRequirements(text)
  const add = proposal?.add
  if (!add || !actionable(text,proposal) || !text.includes(proposal!.quote)) return required
  if (/无需|不用|不要|撤销|取消|可选|例如|比如|不要求|not required|optional/i.test(proposal!.quote)) return required
  return union(required,add)
}

// A deletion needs affirmative, local evidence about that exact obligation, even
// when the model proposes remove.files. Do not apply unscoped model deletions.
const media = /^(?:所有|全部|原有|原来的|原先的)?(?:配图|图片|截图|插图|图像|images?|screenshots?)(?:了|要求|限制|即可|这项要求|的要求)?$/i
const files = /^(?:所有|全部|原有|原来的|原先的)?(?:文件|附件|files?|attachments?)(?:了|要求|限制|即可|这项要求|的要求)?$/i
const replacement = /^(?:改为|改成|换为|换成|替换为|替换成|变更为|更名为|重命名为|→|with\s+)\s*(.+)$/i
const fileName = /^[^\s\/\\:：<>]{1,240}\.(?:md|txt|html?)$/i
const split = (text:string) => text
  .replace(/^\s*>.*$|‘[^’\n]*’|\x27[^\x27\n]*\x27|“[^”\n]*”|「[^」\n]*」|《[^》\n]*》|"[^"\n]*"|`[^`\n]*`/gm,
    quote => fileName.test(quote.slice(1,-1)) ? quote : '…')
  .replace(/^\s*@[^\s，,。]+\s*/u,'').split(/[，,。；;！!\n]/).map(s=>s.trim()).filter(Boolean)

export function evolve(previous:DeliveryRequirements, text:string, proposal?:AgreementProposal) {
  const current = structuredClone(previous)
  if (revisionIntent(text).progress) return current
  for (const clause of split(text)) {
    if (/[?？]|假如|如果|是否|例如|比如|不要取消|不取消|别取消|考虑|可能/.test(clause)) continue
    // A quotation can name the file, but cannot be an instruction in itself.
    if (/^[「“《"`>]|反例|示例|举例|引用|照录/.test(clause)) continue
    const plain = clause.replace(/[「」“”《》"`]/g,'').trim()
    const target = cancellationTarget(plain)
    if (target) {
      if (media.test(target)) current.images = 0
      if (files.test(target)) {
        current.names = []
        current.minFiles = 0
      }
      for (const name of [...current.names]) {
        if (target === name) {
          current.names = current.names.filter(item => item !== name)
          current.minFiles = Math.max(current.names.length,current.minFiles - 1)
        }
      }
      continue
    }
    for (const name of current.names) {
      const lhs = plain.replace(/^(?:请)?(?:把|将|用|replace\s+)?/i,'')
      if (!lhs.startsWith(name)) continue
      const next = replacement.exec(lhs.slice(name.length).trim())?.[1]?.trim()
      if (next && fileName.test(next)) current.names = current.names.map(item => item === name ? next : item)
    }
    const revised = /^(?:请)?(?:把|将)?(配图|图片|截图|文件|附件)(?:数量)?(?:从.+?)?(?:改为|改成|调整为|只要|只需)([一二两三四五六七八九十]|\d{1,2})(张|个|份)$/.exec(plain)
    if (revised) {
      const count = Number(revised[2]) || '零一二三四五六七八九十'.indexOf(revised[2]!.replace('两','二'))
      if (count > 0 && media.test(revised[1]!)) current.images = count
      if (count > 0 && files.test(revised[1]!)) current.minFiles = Math.max(current.names.length,count)
    }
  }
  const next = union(current, additions(text,proposal))
  // Naming a file as the target of an edit makes its new version mandatory,
  // even if the first delivery included that file voluntarily.
  for (const name of editTargets(text)) if (!next.names.includes(name)) next.names.push(name)
  next.minFiles = Math.max(next.minFiles,next.names.length)
  return next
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

function editTargets(text:string) {
  const changed = new Set<string>()
  for (const clause of split(text)) {
    if (/[?？]|例如|示例|不必|不需|别改|不要|不用|参考/.test(clause)) continue
    const actions = clause.matchAll(/(?:修改|更新|改写|重做|\b(?:edit|rewrite|update)\s+)\s*[「“《"`]?([^\s/\\:：<>]{1,240}?\.(?:md|txt|html?))\b/gi)
    for (const action of actions) changed.add(action[1]!)
  }
  return changed
}

export function excludedFiles(agreement:Agreement, text:string) {
  const changed = new Set([...agreement.change.removed,...editTargets(text)])
  for (const clause of split(text)) {
    if (/沿用|保留|不变|照旧|不动|\b(?:keep|retain|reuse)\b/i.test(clause)) continue
    for (const name of agreement.criteria.names) if (clause.includes(name)) changed.add(name)
  }
  return [...changed]
}

export function snapshot(order:V2Delegation, traceId:string, source:AgreementOrigin, requestId:string, text:string,
  prior?:Agreement, proposal?:AgreementProposal): Agreement {
  const before = prior?.criteria ?? empty()
  const criteria = source === 'initial' ? additions(text,proposal) :
    source === 'access' || source === 'scope' ? before : evolve(before,text,proposal)
  return {
    version:(prior?.version ?? 0)+1, generation:order.generation, traceId, source, requestId,
    instructionHash:workspaceFingerprint(text), owner:order.owner, staffId:order.staffId,
    permission:codingPermission(order), accessVersion:order.accessHistory?.length ?? 0,
    boundaryHash:workspaceFingerprint(order.boundary), criteria,
    change:{added:criteria.names.filter(name=>!before.names.includes(name)), removed:before.names.filter(name=>!criteria.names.includes(name)),
      files:criteria.minFiles-before.minFiles, images:criteria.images-before.images},
    ...(proposal && {interpreted:true}),
  }
}

export function agreementView({version,criteria}:Agreement) {
  return {version, ...structuredClone(criteria)}
}
