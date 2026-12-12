import type {StoredResult} from './workspace-notices.ts'
import {INITIAL_WORKSPACE_TRACE} from './workspace-dialogue-trace.ts'

// Match whole clauses. A status prefix followed by an actual finding, link or
// figure is still a deliverable, even when the finding is only a few characters.
function statusClause(clause: string) {
  const words = clause.trim().replace(/^(?:工单回报|阶段回报|成果|进度|状态|status|progress)\s*[：:]?\s*/i, '')
  if (!words || /^(?:好的?|明白|已?收到|了解|请(?:耐心)?等待|请稍(?:等|候|后)(?:片刻)?|请查收|(?:详?见|请看)附件)(?:了|一下)?$/.test(words)) return true
  const zh = words.replace(/^(?:我(?:们)?|这边|目前|现在|当前|报告|稿件|文档|任务|工作|修订稿|文件|附件)/, '')
    .replace(/^(?:已经?|按要求|现已|还在|正在|仍在|还|仍|正|在|继续|刚刚?|开始|将会?|会|预计|打算|尚未|还没(?:有)?)+/, '')
    .replace(/^(?:稍后|晚点|很快|一会儿?|马上|尽快|明天|今天|今晚|早上|上午|中午|下午|傍晚|晚上|待会儿?|随后|弄好后|完成后|改好后|整理好后|重新|再|会)+/, '')
    .replace(/(?:并(?:重新)?(?:提交|交付|重交))?了?呢?$/, '')
  if (/^(?:接单|附上|处理|整理|准备|制作|编写|写|撰写|修改|修订|重写|改|做|完成|提交|交付|交稿|重交|发给你|发出|发送|返工|生成)(?:了?(?:报告|文档|稿件|终稿|初稿|定稿|文件|附件|任务|工作))?(?:中|过|完毕|好了?|完成|完)?$/.test(zh)
    || /^(?:完成(?:修订|修改|重写|整理)|(?:修改|修订|重交|重写)已经?完成|好了?)$/.test(zh)) return true

  const en = words.toLowerCase().replace(/’/g,"'")
    .replace(/^(?:i(?: am|'m|'ll| will|'ve| have)?|we(?: are|'re|'ll| will|'ve| have)?|(?:the )?(?:report|draft|revision|work|task|file) (?:is|has been))\s+/, '')
    .replace(/^(?:(?:still|currently|already|just|now|almost|have|am|are|will|being)\s+)+/, '')
    .replace(/ (?:shortly|soon|later|as requested|now|today|tomorrow)$/, '')
    .replace(/ (?:on )?(?:it|this|that|the (?:report|file|attachment|draft|revision))$/, '')
  return /^(?:ok(?:ay)?|got it|understood|done|completed?|finished|ready|submitted|resubmitted|delivered|sent|in progress|working|processing|preparing|revising|writing|editing|finishing|send|submit|resubmit|deliver|please (?:wait|check|see))(?: and submitted)?$/.test(en)
}

export function progressOnly(text: string): boolean {
  const plain = text.replace(/[*_#]/g, '').trim()
  return plain.split(/[，,。；;！!\n]|\.(?=\s|$)/).every(statusClause)
}

// A condition may govern later clauses. Ordinary prohibitions apply locally:
// “不要修改项目，必须提交报告.md” is a read-only job with a required file.
const hypothetical = /如果|假如|假设|倘若|只是举例|例如|比如|\b(?:if|unless|suppose)\b/i
// A condition governs its dependent clauses, not a separate request.
// Mask quotes before locating sentence boundaries so an example cannot
// reopen an order or donate a second, unrequested delivery obligation.
export function independentInstructions(text:string) {
  if (!hypothetical.test(text)) return text
  const outline=text.replace(/^\s*>.*$|“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"|`[^`]*`/gm,quote=>'…'.repeat(quote.length))
  const parts:string[]=[]
  let last=0
  for (const stop of outline.matchAll(/[。；;！!？?]|\.(?=\s|$)|$/g)) {
    const end=stop.index+stop[0].length
    if (!hypothetical.test(outline.slice(last,end))) parts.push(text.slice(last,end))
    last=end
  }
  return parts.join('')
}

const negative = /不用|不必|不要|别再|先别|别改|别重|无需|不需要|不想|不打算|不是让|请勿|勿再|暂缓|暂不|停止|(?:不|别)(?:取消|撤销|移除|删除|去掉)|\b(?:never|not|don['’]t|no need|stop|avoid|without|shouldn['’]t)\b/i
const removing = /取消|撤销|去掉|删除|移除|撤回|\b(?:remove|drop|revoke|withdraw|cancel|omit)\b/i

export function cancellationTarget(words: string) {
  const prefix = /^(?:请|这次|本次|现在|改为|改成|以后|这版|把|将|\s)*(?:取消|撤销|移除|删除|去掉|撤回|不用|不需(?:要)?|不必|无需|不再(?:需要|要求)?|不要(?:再)?|免去|省去|drop\b|omit\b|remove\b|no longer need\b)\s*/i.exec(words)
  if (!prefix || removing.test(words.slice(prefix[0].length)) ||
    /^(?:改|修改|修订|更新|替换|重写|更换)/.test(words.slice(prefix[0].length)) && /不|无需/.test(prefix[0])) return
  const target = words.slice(prefix[0].length).replace(/^(?:必须|提交|交付|提供|保留|附上|附带|包含|要求|生成|所有|全部|原有)+/,'').trim()
  return /^(配图|图片|截图|插图|图像|附件|文件|images?|screenshots?|files?|attachments?|[^\s/:：<>]{1,240}\.(?:md|txt|html?))(?:了|要求|限制|即可|这项要求|的要求)?$/i.exec(target)?.[1]
}
const status = /进度|进展|怎么样|怎样了|到哪|好了没|好了[吗么]|了吗|了没|还要多久|什么时候|何时|多久|是否需要|有没有|怎么|如何|什么变化|\b(?:status|progress|eta|update me|any updates?|how|when|where|why|what|whether|did you|have you|are you|is it|is the|do we need|should we)\b/i
const polite = /(?:能否|能不能|可不可以|是否可以|可否|可以帮我|可以请你|方便帮我|麻烦你|请帮我)|\b(?:can|could|would|will) you\b/i
const question = /[?？]|[吗呢](?:\s|$)|是否|能不能|可不可以|能否|有没有|有无|需不需要|要不要|还用/
const inheritance = /(?:其余|其他|其它|未改|剩下).{0,12}(?:沿用|保留|不变|照旧|不动)|(?:保留|沿用).{0,10}(?:其余|其他|其它|未改)|只(?:替换|更换|修改|更新|改|换).{0,12}(?:图|附件|文件)|\b(?:keep|retain|reuse|leave) (?:all )?(?:the rest|everything else|other (?:files|attachments))\b|\bonly (?:update|change|replace|edit)\b/i

// Normalize prohibitions on length before detecting a negated edit. Keep
// “不要精简到十字” and “不要超过十分钟” outside this exception.
export function normalizeLengthLimits(text:string) {
  return text
    .replace(/(字数|词数)(\s*(?:[上下]限(?:是|为|改为|[:：])?|(?:不要|不得|不能|不)?(?:超过|超出|多于|少于|低于))\s*[０-９\d一二两三四五六七八九十百千万零]+)(?=\s*(?:吧|哦|即可)?\s*(?:[，,；;。！？!?\n]|$))/g,
      (_,unit:string,amount:string) => unit+amount+unit[0])
    .replace(/(?<!要|能)(?:不(?:要|得|能|可(?:以)?|允许|准|应(?:该)?)?|请勿|切勿|别|勿)\s*(?:再\s*)?(超过|超出|高于|多于|大于|少于|低于)(?=[^，,；;。！？!?\n]{0,24}(?:字(?!节|号|体|典|形)|词))/g,
      (_,comparison:string) => /少于|低于/.test(comparison) ? '不少于' : '不超过')
    .replace(/\b(?:(?:must|do|should) not exceed|don['’]t exceed|no more than)(?=\s+[^,;?!\n]{1,24}\b(?:words?|characters?)\b)/gi,'at most')
    .replace(/\bno less than(?=\s+[^,;?!\n]{1,24}\b(?:words?|characters?)\b)/gi,'at least')
}

function revisionClause(clause: string) {
  const words = clause.trim()
  if (!words) return false
  // Discard a direct address, polite introduction or object before the action.
  const action = words.replace(/^(?:请问|请你|请|麻烦你?|能否|能不能|可不可以|是否可以|可否|可以|方便|帮我|给我|你|务必|必须|需要|继续|只|再|重新|再一次|再次|\s)+/, '')
    .replace(/^(?:按(?:照)?|根据|把|将|用|基于).{1,60}?(?=修订|修改|重做|重写|改成|改为|替换|换成|精简|压缩|缩短|扩写|扩充|展开|控制在|限制在|写短|重交|补充)/,'')
  if (/^(?:取消|删除|恢复|移除)(?:必交|提交)?(?:摘要|报告|\S+\.(?:md|txt|html?))/.test(action)) return true
  if (/^(?:改看|改为比较|改为对比|追加|增加|新增|再加|比较|对比)\s*[\d一二两三四五六七八九十]+家/.test(action) ||
      /^(?:重点看|改期到|改期至|截止时间改为|仅?豁免|每家|每个对象|恢复每家|取消每家|只用公开材料|预算上限|预算改为)/.test(action) ||
      /^(?:把|将)?(?:[A-Za-z][\w-]{0,23}|[\p{L}][\p{L}\d-]{0,23}(?:、[\p{L}\d-]{1,24})+)\s*(?:换成|替换成|替换为)\s*[\p{L}\d、\s-]+$/u.test(action) ||
      /^(?:追加|再加|新增)\s*[A-Za-z][A-Za-z\d-]{0,20}$/.test(action) ||
      /^(?:截图|配图)?合计[\d一二两三四五六七八九十]+张/.test(action)) return true
  if (/^(?:把|将)?(?:文件|附件|截图|配图|图片|插图)(?:数量|总数)?(?:从.{1,12}?)?(?:改为|改成|调整为|设置为|设为|总共|共计|一共)/.test(action)) return true
  if (/^(?:总共|共计|一共|合计|额外|另外|另附|补|加|删除|移除|去掉).{0,20}(?:张|份|幅)(?:截图|配图|图片|文件|附件)/.test(action)) return true
  if (/^(?:把|将)?[^\s/\\:：<>]{1,240}\.(?:md|txt|html?)\s*(?:改为|改成|更名为|重命名为|替换为|换成)/i.test(action)) return true
  if (/^(?:修订|修改|重写|重做|精简|扩写|扩充|展开|改写|配图)(?:稿|得|的|后|版|已经?|完成|中|好|了)/.test(action) && !/(?:再发|重交|提交|交给|交付)/.test(action)) return false
  if (/^(?:正文|全文|字数|篇幅|词数)?(?:控制在|限制在|限制为|最多|不超过|至少|不低于|少于|多于|不多于|不少于|[上下]限(?:是|为|改为|:)?)\s*[\d一二两三四五六七八九十百千万]+\s*(?:个)?(?:汉字|字(?!节|号|体|典|形)|词)/.test(action.normalize('NFKC'))) return true
  if (/^(?:修订|修改|重写|重做|重交|改稿|改写|返工|改成|改为|换成|替换|更换|精简|压缩|缩短|扩写|扩充|展开|写短一点|润色|改一版|改一下|收窄(?:范围|材料)|配图|补图)/.test(action)) return true
  if (/^(?:改|换)(?:第?[一二三四五六七八九十0-9]+[张幅份个]?)?(?:图片?|附件|文件)/.test(action)) return true
  if (/^(?:补充?|加上|增加|给出|提供|附上)(?:一|1)?(?:条|句|点|个)?(?:改进|处置|行动|具体)?建议(?:[。!！]|$)/.test(action)) return true
  if (/^(?:追加|补充|补上|补入|补交|补齐|补一|补个|增加|加上|添加|附上|附加|更新|提交|提供|上传|交付).{0,48}(?:图|表|附件|文件|数据|资料|报告|来源|引用|证据|材料|(?:报价|运费|税费|服务费|安装费)(?:说明|金额|明细)?$|\.[a-z0-9]{1,8}\b)/i.test(action)) return true
  if (/^(?:撤销|取消|去掉|删除|移除|撤回).{0,32}(?:要求|条件|限制|约定)/.test(action)) return true
  if (/(?:重新|再次?)(?:提交|交付|出一版|做一版|发给|交给|整理|制作|生成|排版|画|发(?:给我)?(?:一版|一份|一次)?$)/.test(words)) return true
  const en = words.toLowerCase()
    .replace(/^(?:you|(?:the |this )?(?:report|draft|revision)) must /, '')
    .replace(/^(?:(?:(?:can|could|would|will) you|please|kindly|only|just|also|then)\s+)+/, '')
  if (/^mind (?:rewriting|revising|resubmitting|shortening|adding|replacing)\b/.test(en)) return true
  return /^(?:at most|at least)\s+\d+\s+(?:words?|characters?)\b/.test(en) ||
    /^(?:revise|rewrite|redo|rework|shorten|condense|expand|simplify|resubmit|resend|redraft|reformat|rephrase|replace|edit|update|change)\b/.test(en) ||
    /^(?:add|include|attach|append|supply|provide|submit|send)\b.{0,64}\b(?:chart|image|screenshot|figure|diagram|attachment|file|report|version|draft|data|source|citation|illustration|table|suggestion|recommendation)s?\b/.test(en) ||
    /^(?:remove|drop|revoke|withdraw|cancel)\b.{0,30}\b(?:requirement|constraint|restriction)s?\b/.test(en)
}

/** Only explicit requests reopen an existing delivery. Questions and denials
 * never authorize an automatic rewrite. Unclear feedback is for review. */
export function revisionIntent(text: string) {
  // Quoted examples and source excerpts are not instructions from this turn.
  const words = independentInstructions(text).replace(/(^|\s)@[^\s，。；！？,;:：!?]+/g,' ')
    .replace(/^\s*>.*$|‘[^’\n]*’|\x27[^\x27\n]*\x27|“[^”\n]*”|「[^」\n]*」|"[^"\n]*"/gm,'…').trim()
  const inherit = inheritance.test(words) || /(?:保留|沿用|继承)(?:原有|已有|之前|原来|原先)?的?(?:图片|配图|截图|文件|附件|[^\s，。；]{1,240}\.(?:md|txt|html?))|\b(?:keep|retain|reuse) (?:the )?(?:existing|previous|original)\b/i.test(words)
  const clauses = normalizeLengthLimits(words).split(/[，,。；;！!\n]|(?<=[?？])|\.(?=\s|$)/).map(part => part.trim()).filter(Boolean)
  let blocked = !clauses.length || hypothetical.test(text) || /(?:上条|上一条|原文|之前|上次|原话).{0,10}(?:写的|说的|写着|提到|说过|是).*…/.test(words)
  const request = clauses.some(clause => {
    const inquiry = question.test(clause) && (!polite.test(clause) || removing.test(clause))
    const statement = /已|正在|完成|过了|\b(?:done|completed|submitted)\b/i.test(clause) && progressOnly(clause)
    const subject = clause.replace(/(?:进度|进展)(?=报告|表|简报|说明|统计|图|\.)/g,'…')
    const lengthQuestion = /(?:字数|词数|篇幅|[十百千万零一二两三四五六七八九\d]\s*个?(?:字|词))/.test(subject) && /(?:多少|什么意思|是不是|要不要|能不能超过)/.test(subject)
    if (status.test(subject) || inquiry || statement || lengthQuestion) {
      blocked = true
      return false
    }
    if (cancellationTarget(clause) || /^(?:请)?(?:取消|撤销|不再要求)(?:精简|缩短|压缩|扩写|扩充|字数|篇幅)(?:要求|限制)?$/.test(clause)) return true
    const deniedEdit = /^(?:请|务必|这次|本次|正文|全文|报告|\s)*(?:不得|不允许|禁止|不准|不能|不可|勿|别).{0,30}(?:精简|压缩|缩短|扩写|扩充|改成|改为|字数|词数)/.test(clause)
    if (negative.test(clause) || deniedEdit) {
      blocked = true
      return false
    }
    const action = revisionClause(clause)
    if (!action && question.test(clause)) blocked = true
    return action
  })
  const progress = !request && blocked
  return {request,progress,inherit,ambiguous:!request && !progress}
}

/** A final is unique within one order, dialogue branch and instruction generation. */
export function finalGeneration(row: StoredResult) {
  return row.kind === 'report' ? Number(/^checkpoint:(\d+):final$/.exec(row.requestId ?? '')?.[1]) || undefined : undefined
}

export function latestFinal(rows: readonly StoredResult[], orderId: string, sessionId: string, traceId: string) {
  let latest: StoredResult | undefined
  for (const row of rows) {
    if (row.orderId !== orderId || row.sessionId !== sessionId || (row.traceId ?? INITIAL_WORKSPACE_TRACE) !== traceId) continue
    const generation = finalGeneration(row)
    if (generation && (!latest || generation > finalGeneration(latest)!)) latest = row
  }
  return latest
}
