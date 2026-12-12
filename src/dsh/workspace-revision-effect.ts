import {normalizeLengthLimits} from './workspace-revision.ts'
import {evidenceSpans} from './workspace-evidence-context.ts'
import {historicalHeading,historicalLabel} from './workspace-evidence-structure.ts'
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
  recommendation?: true
}

const shorter = /精简|压缩(?!包|图|文件)|缩短(?!时间|耗时|时长)|写短|更简短|简短一?点|\b(?:shorten|condense|shorter)\b/i
const longer = /扩写|扩充|展开(?!表格|菜单|列表|图片)|写长|写得更详细|\b(?:expand|lengthen|longer)\b/i
const limit = /(?<![.\d一二两三四五六七八九十百千万零])(\d{1,6}|[零一二两三四五六七八九十百千万]{1,10})\s*(?:个)?(汉字|字符|字(?!节|号|体|典|形)|词|words?\b|characters?\b)/gi
const explicitLength = /(?:字数|词数|篇幅)(?:[上下]限|限制|不超过|不少于)|(?:不超过|不少于|至少|最多|少于|多于|至多|控制在|限制在|限制为|[上下]限|(?:精简|压缩|扩写|缩短)(?:正文)?[到至]|at most|at least|limit to).{0,24}(?:字(?!节|号|体|典|形)|词|words?\b|characters?\b)/i
const file = /^[\p{L}\d_.-]{1,120}?\.(?:md|txt|html?)\b/iu
const intro = /^(?:并且?|同时|请你?|麻烦你?|可否|能否|能不能|可以|帮我|务必|必须|只|再|重新|把|将|对|修改|修订|改写|精简|压缩|缩短|扩写|扩充|取消|撤销|(?:please|only|the|shorten|condense|expand|revise|edit)\s+|\s)+/i

function targets(clause:string, advice:boolean) {
  let rest = clause.replace(intro,'')
  if (advice) {
    const location = /\b(?:in|to|from)\s+(?=[\p{L}\d_.-]+\.(?:md|txt|html?)\b)/iu.exec(rest)
    rest = location ? rest.slice(location.index+location[0].length) : rest.replace(/^(?:在|向|给|往|于|为|不再要求)\s*/,'')
  }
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

// A recommendation is the requested object, not the owner's tone of voice.
// A mere “建议把…” cannot create or withdraw an obligation.
const addAdvice = /(?:补充?|补上|加上?|增加|加入|添加|附上|追加|给出|提供|提出|写上?|写入|包含|需要)(?:\s*(?:一|1)?(?:句|条|个|点|段)?)(?:具体|可行|实用|明确|实际|简短|可执行|可操作|改进|改善|优化|处理|行动|应对|后续|操作|解决|的|\s){0,6}建议(?!书|稿|标题|栏|箱)|\b(?:add|include|append|provide|give|offer)\s+(?:(?:a|an|one|actionable|practical|specific|brief|short)\s+)*(?:suggestion|recommendation|advice)\b/i
const cancelAdvice = /^(?:请)?(?:撤销|取消|不再要求|去掉|解除|删除|移除|(?:please )?(?:cancel|remove|drop)\b).*(?:建议|recommendation|suggestion|advice)/i

/** Keep the last instruction per object and constraint. Never store the source text. */
export function revisionEffects(text:string, pending:readonly RevisionEffect[] = []): RevisionEffect[] {
  const effects = new Map(pending.map(effect=>[effect.name,{...effect}]))
  let scope: (string|undefined)[] = [undefined]
  // Only unmask quoted filenames, leaving quoted verbs and example requests inert.
  const source = normalizeLengthLimits(text).replace(/[“‘「《"'`]([^\s“”‘’「」《》"'`]{1,120}\.(?:md|txt|html?))[”’」》"'`]/gi,
    (whole,name:string) => file.exec(name)?.[0] === name && !shorter.test(name) && !longer.test(name) ? name : whole)
  for (const {body:raw} of ownerClauses(source,source)) {
    const clause = raw.normalize('NFKC').trim()
    if (/(?:是否|假设|如果|考虑|已经|正在|不要|不得|不能|不允许|不可|禁止|别再|不必|无需|不用|请勿|不取消|不撤销|\b(?:avoid|never|do not)\b)/i.test(clause)) continue
    const removeAdvice = cancelAdvice.test(clause)
    const advice = addAdvice.exec(clause)
    const prefix = clause.slice(0,advice?.index)
    if (!removeAdvice && (/建议/.test(prefix) ||
      advice && /(?:或许|不妨|\b(?:i suggest|i recommend|maybe)\b)/i.test(prefix))) continue
    if (/^(?:字数|词数|篇幅)(?:限制|要求|[上下]限)?(?:保持)?(?:不变|照旧)$/.test(clause)) continue
    const names = targets(clause,!!advice || removeAdvice)
    if (names.length) scope = names
    else if (/\.(?:md|txt|html?)\b/i.test(clause)) continue
    else if (/^(?:请)?(?:在|修改|修订|精简|扩写|压缩)?(?:正文|全文)/.test(clause)) scope = [undefined]
    if (/(?:精简|压缩|扩写|扩充)(?:版|稿|得不错|得很好|很棒|完成|好了)/.test(clause)) continue
    const direction = shorter.test(clause) ? 'shorten' : longer.test(clause) ? 'expand' : undefined
    const constraints = bounds(clause,direction)
    const cancel = /^(?:请)?(?:撤销|取消|不再要求|去掉|解除)/.test(clause)
    if (!advice && !removeAdvice && !direction && !constraints.unit && !constraints.unresolvedLength && !cancel) continue
    for (const name of scope) {
      const effect:RevisionEffect = effects.get(name) ?? (name ? {name} : {})
      if (removeAdvice) delete effect.recommendation
      else if (advice && !cancel) effect.recommendation = true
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
      if (!effect.recommendation && !effect.direction && !effect.unit && !effect.unresolvedLength) effects.delete(name)
      else effects.set(name,effect)
    }
  }
  return [...effects.values()]
}

// Count visible letters and digits. Host receipts, markdown wrappers,
// link labels, URLs and version banners cannot establish a change in length.
function contentOnly(content:string) {
  return reportBody(content)
    .replace(/!?\[[^\]\n]*\](?:\([^\n)]*\)|\[[^\]\n]*\])/g,' ')
    .replace(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi,' ')
    .replace(/(?:https?:\/\/|www\.)[^\s<>，。；！]+/ig,' ')
    .replace(/^[ \t]*#{0,6}\s*(?:工单回报|阶段回报)[：:]?\s*/,'')
}

function measure(content:string,name='body.md') {
  const plain = body({name,content:contentOnly(content),images:[],version:''}).normalize('NFKC').toLowerCase()
    .replace(/^(?:(?:第[一二三四五六七八九十\d]+|首|初|新|精简|修订|改后|扩写|最终|正式)(?:版|稿)(?:简报|报告|正文)?|正文|工单回报|阶段回报|新增内容如下|(?:shortened|expanded|revised) (?:draft|version))[\s:。.!-]*/i,'')
  const letters = plain.replace(/[^\p{L}\p{N}]/gu,'')
  return {letters,characters:[...letters].length,words:plain.match(/[\p{L}\p{N}]+/gu)?.length ?? 0}
}

// Compare actions, not the metric or heading attached to them. Count explicit
// advice and direct instructions, never a promise to provide advice later.
const adviceCue = /^(?:(?:我(?:们)?|具体|改进|操作|处理|后续)?建议(?:是|为)?|不妨|可以|应(?!用|答|对|急|收|付|届|聘)(?:当|该)?|最好|推荐|宜|请|(?:we |i )?(?:recommend|suggest)\b|(?:you |we )should\b|(?:suggestion|recommendation)\s*:)[\s:：]*/i
const action = /^(?:检查|核对|复查|复核|排查|监测|监控|观察|降低|提高|增加|减少|调整|关闭|开启|暂停|停止|限制|启用|禁用|优化|修复|更新|重试|切换|重启|收集|记录|对比|确认|验证|保留|采用|避免|设置|安排|跟踪|联系|处理|check\b|monitor\b|review\b|reduce\b|increase\b|verify\b|restart\b|retry\b)/i
const placeholder = /^(?:如[下上]|见|暂无|有待|待|已|尚未|没有|为空|正在|不提供|无$|无具体|先不提|内容$|标题$|部分$|再补|会再|稍等|稍候|to follow|pending|none\b|tbd\b)|[?？]|(?:稍后|随后|晚点|稍晚|后续|以后|明天|将会?|会在|另行).{0,16}(?:提供|补|整理|发送|提交|给出)|^(?:[\p{L}]{0,10}(?:率|比例|数值)\s*[为是:]?\s*\d)/iu
const attributed = /(?:转述|举例|示例|对方说|他说|她说|原文|引述|\b(?:example|quoted?|said)\b)/i

function recommendations(content:string) {
  const visible = contentOnly(content)
    .replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|head|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'')
    .replace(/<\/?[a-z!][^>]*>/gi,' ')
  const actions = new Set<string>()
  for (const span of evidenceSpans(visible)) {
    if (span.inactive || span.section.some(title=>historicalHeading.test(title)) ||
        historicalLabel(span.text) || attributed.test(span.text)) continue
    for (const clause of span.text.normalize('NFKC').split(',')) {
      const text = clause.replace(/\*\*|__/g,'').trim()
      const advice = adviceCue.test(text)
      const rest = text.replace(adviceCue,'').replace(/^(?:先|优先|尽快|立即|首先|重点|继续|下一步[:：]?)+/,'').trim()
      if (placeholder.test(rest) || addAdvice.test(rest)) continue
      if (!advice) {
        const verb = action.exec(rest)
        if (!verb) continue
        const object = rest.slice(verb[0].length).trim()
        if (!object || /^(?:结果|发现|情况|显示|结束|完成|成功|通过|正常|失败|中$|已|了)/.test(object)) continue
      }
      const key = rest.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
      if (/\p{L}.*\p{L}/u.test(key)) actions.add(key)
    }
  }
  return actions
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
    const prior = name ? previous.find(f=>f.name===name)?.content ?? '' : previousBody
    const before = direction || unit ? measure(prior,name) : undefined
    const existing = effect.recommendation ? recommendations(prior) : undefined
    const submissions = name ? [[`「${name}」`,current.find(f=>f.name===name)?.content ?? '']] as const
      : [['本轮成员正文',submittedBody],['正式正文',finalBody]] as const
    for (const [label,value] of submissions) {
      if (existing && ![...recommendations(value)].some(item=>!existing.has(item))) {
        issues.push(label+'缺少新增的可执行建议，请补充一条具体做法。')
      }
      if (!before) continue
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
