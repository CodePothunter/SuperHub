import {normalizeLengthLimits} from './workspace-revision.ts'
import {reportBody} from './workspace-publication.ts'
import {ownerClauses} from './workspace-owner-grounding.ts'
import type {RevisionPlan} from './workspace-revision-plan.ts'
import {body, type ProofFile} from './workspace-revision-proof.ts'

export interface RevisionEffect {
  /** No name means the member's text AND the published text, never a substitute attachment. */
  name?: string
  direction?: 'shorten' | 'expand'
  maximum?: number
  minimum?: number
  unit?: 'characters' | 'words'
  unresolvedLength?: true
}

const shorter = /精简|压缩(?!包|图|文件)|缩短(?!时间|耗时|时长)|写短|更简短|简短一?点|\b(?:shorten|condense|shorter)\b/i
const longer = /扩写|扩充|展开(?!表格|菜单|列表|图片)|写长|写得更详细|\b(?:expand|lengthen|longer)\b/i
const limit = /(?<![.\d一二两三四五六七八九十百千万零])(\d{1,6}|[零一二两三四五六七八九十百千万]{1,10})\s*(?:个)?(汉字|字符|字(?!节|号|体|典|形)|词|words?\b|characters?\b)/gi
const explicitLength = /(?:字数|词数|篇幅)(?:[上下]限|限制|不超过|不少于)|(?:不超过|不少于|至少|最多|少于|多于|至多|控制在|限制在|限制为|[上下]限|(?:精简|压缩|扩写|缩短)(?:正文)?[到至]|at most|at least|limit to).{0,24}(?:字(?!节|号|体|典|形)|词|words?\b|characters?\b)/i
const file = /^[\p{L}\d_.-]{1,120}?\.(?:md|txt|html?)\b/iu
const intro = /^(?:并且?|同时|请你?|麻烦你?|可否|能否|能不能|可以|帮我|务必|必须|只|再|重新|把|将|对|修改|修订|改写|精简|压缩|缩短|扩写|扩充|取消|撤销|(?:please|only|the|shorten|condense|expand|revise|edit)\s+|\s)+/i

function targets(clause:string) {
  let rest = clause.replace(intro,'')
  const names: string[] = []
  for (let match = file.exec(rest); match; match = file.exec(rest)) {
    names.push(match[0])
    rest = rest.slice(match[0].length)
    const separator = /^\s*(?:和|以及|与|及|、|and\b)\s*/i.exec(rest)
    if (!separator) break
    rest = rest.slice(separator[0].length)
  }
  return names
}

function numeral(text:string) {
  if (/^\d+$/.test(text)) return Number(text)
  // Only accept unambiguous Chinese units. “八九个字” is not nine.
  if (!/^(?:[一二两三四五六七八九]万)?(?:零?[一二两三四五六七八九]千)?(?:零?[一二两三四五六七八九]百)?(?:零?[一二三四五六七八九]?十)?(?:零?[一二两三四五六七八九])?$/.test(text)) return
  let result = 0, digit = 0
  for (const ch of text.replace('两','二')) {
    const scale = ch === '万' ? 10000 : ch === '千' ? 1000 : ch === '百' ? 100 : ch === '十' ? 10 : 0
    if (scale) {
      result += (digit || 1) * scale
      digit = 0
    } else digit = '零一二三四五六七八九'.indexOf(ch)
  }
  return result + digit
}

function bounds(clause:string,direction:RevisionEffect['direction']) {
  const result:RevisionEffect = {}
  for (const match of clause.matchAll(limit)) {
    const value = numeral(match[1]!)
    const left = clause.slice(0,match.index).trimEnd().replace(/:$/,'').trimEnd()
    const right = clause.slice(match.index + match[0].length).trimStart()
    if (!value || /(?:原有|原来|从|由)$/.test(left)) continue
    const upper = /(?:不超过|至多|最多|上限(?:是|为|改为)?|控制在|限制在|限制为|限于|不多于|at most|up to|no more than|limit to)$/i.test(left) || /^(?:以内|以下|内|为限|or less)/i.test(right)
    const lower = /(?:不少于|至少|最低|下限(?:为|改为)?|不低于|at least|no fewer than)$/i.test(left) || /^(?:以上|起|or more)/i.test(right)
    const target = /(?:到|至|为|to)$/i.test(left)
    if (/(?<!不)少于$|less than$/i.test(left)) result.maximum = value-1
    else if (/(?<!不)多于$|(?<!no )more than$/i.test(left)) result.minimum = value+1
    else if (lower || !upper && target && direction === 'expand') result.minimum = value
    else if (upper || target && direction === 'shorten') result.maximum = value
    else continue
    result.unit = /^(?:词|word)/i.test(match[2]!) ? 'words' : 'characters'
  }
  if (!result.unit && explicitLength.test(clause)) result.unresolvedLength = true
  return result
}

/** Keep the last instruction per object and constraint. Never store the source text. */
export function revisionEffects(text:string, pending:readonly RevisionEffect[] = []): RevisionEffect[] {
  const effects = new Map(pending.map(effect=>[effect.name,{...effect}]))
  let scope: (string|undefined)[] = [undefined]
  // Only unmask quoted filenames, leaving quoted verbs and example requests inert.
  const source = normalizeLengthLimits(text).replace(/[“‘「《"'`]([^\s“”‘’「」《》"'`]{1,120}\.(?:md|txt|html?))[”’」》"'`]/gi,
    (whole,name:string) => file.exec(name)?.[0] === name && !shorter.test(name) && !longer.test(name) ? name : whole)
  for (const {body:raw} of ownerClauses(source,source)) {
    const clause = raw.normalize('NFKC').trim()
    if (/(?:是否|假设|如果|考虑|建议|已经|正在|不要|不得|不能|不允许|不可|禁止|别再|不必|无需|不用|请勿|不取消|不撤销|\b(?:avoid|never|do not)\b)/i.test(clause)) continue
    if (/^(?:字数|词数|篇幅)(?:限制|要求|[上下]限)?(?:保持)?(?:不变|照旧)$/.test(clause)) continue
    const names = targets(clause)
    if (names.length) scope = names
    else if (/\.(?:md|txt|html?)\b/i.test(clause)) continue
    else if (/^(?:请)?(?:修改|修订|精简|扩写|压缩)?(?:正文|全文)/.test(clause)) scope = [undefined]
    if (/(?:精简|压缩|扩写|扩充)(?:版|稿|得不错|得很好|很棒|完成|好了)/.test(clause)) continue
    const direction = shorter.test(clause) ? 'shorten' : longer.test(clause) ? 'expand' : undefined
    const constraints = bounds(clause,direction)
    const cancel = /^(?:请)?(?:撤销|取消|不再要求|去掉|解除)/.test(clause)
    if (!direction && !constraints.unit && !constraints.unresolvedLength && !cancel) continue
    for (const name of scope) {
      const effect:RevisionEffect = effects.get(name) ?? (name ? {name} : {})
      if (cancel) {
        if (direction === effect.direction) delete effect.direction
        if (/字数|字符|词数|长度|篇幅/.test(clause) || constraints.unit || constraints.unresolvedLength) {
          delete effect.unresolvedLength
          if (!/下限/.test(clause)) delete effect.maximum
          if (!/上限/.test(clause)) delete effect.minimum
        }
      } else {
        if (direction) {
          if (effect.direction && direction !== effect.direction) {
            if (direction === 'expand') delete effect.maximum
            else delete effect.minimum
          }
          effect.direction = direction
        }
        if (constraints.unit) delete effect.unresolvedLength
        Object.assign(effect,constraints)
      }
      if (effect.maximum === undefined && effect.minimum === undefined) delete effect.unit
      if (!effect.direction && !effect.unit && !effect.unresolvedLength) effects.delete(name)
      else effects.set(name,effect)
    }
  }
  return [...effects.values()]
}

// Count visible letters and digits. Host receipts, markdown wrappers,
// link labels, URLs and version banners cannot establish a change in length.
function measure(content:string,name='body.md') {
  content = reportBody(content)
    .replace(/!?\[[^\]\n]*\](?:\([^\n)]*\)|\[[^\]\n]*\])/g,' ')
    .replace(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi,' ')
    .replace(/(?:https?:\/\/|www\.)[^\s<>，。；！]+/ig,' ')
    .replace(/^[ \t]*#{0,6}\s*(?:工单回报|阶段回报)[：:]?\s*/,'')
  const plain = body({name,content,images:[],version:''}).normalize('NFKC').toLowerCase()
    .replace(/^(?:(?:第[一二三四五六七八九十\d]+|首|初|新|精简|修订|改后|扩写|最终|正式)(?:版|稿)(?:简报|报告|正文)?|正文|工单回报|阶段回报|新增内容如下|(?:shortened|expanded|revised) (?:draft|version))[\s:。.!-]*/i,'')
  const letters = plain.replace(/[^\p{L}\p{N}]/gu,'')
  return {letters,characters:[...letters].length,words:plain.match(/[\p{L}\p{N}]+/gu)?.length ?? 0}
}

export function effectIssues(plan:RevisionPlan, previousBody:string, submittedBody:string, finalBody:string,
  previous:readonly ProofFile[], current:readonly ProofFile[]):string[] {
  const issues:string[] = []
  for (const effect of plan.effects ?? (plan.shorten ? [{direction:'shorten'}] : [])) {
    const {name,direction,unit,maximum,minimum} = effect
    if (effect.unresolvedLength) {
      issues.push((name ? '「'+name+'」' : '正文')+'的篇幅限制无法核实，请主人明确字数或词数上限、下限后再提交。')
      continue
    }
    const before = measure(name ? previous.find(f=>f.name===name)?.content ?? '' : previousBody,name)
    const submissions = name ? [[`「${name}」`,current.find(f=>f.name===name)?.content ?? '']] as const
      : [['本轮成员正文',submittedBody],['正式正文',finalBody]] as const
    for (const [label,value] of submissions) {
      const next = measure(value,name)
      // Reject any number of verbatim copies, even with different punctuation.
      const copies = next.letters.length / before.letters.length
      if (!before.letters || !next.letters || Number.isInteger(copies) && next.letters === before.letters.repeat(copies)) {
        issues.push(label+'缺少可核实的正文变化，请提交实质修订。')
      } else if (direction === 'shorten' && next.characters >= before.characters) {
        issues.push(label+'仍未精简，请缩短正文。')
      } else if (direction === 'expand' && next.characters <= before.characters) {
        issues.push(label+'仍未扩写，请补充正文。')
      }
      if (unit) {
        const suffix = unit === 'words' ? '词' : '字'
        if (maximum !== undefined && next[unit] > maximum) issues.push(label+'应不超过 '+maximum+' '+suffix+'。')
        if (minimum !== undefined && next[unit] < minimum) issues.push(label+'应不少于 '+minimum+' '+suffix+'。')
      }
    }
  }
  return issues
}
