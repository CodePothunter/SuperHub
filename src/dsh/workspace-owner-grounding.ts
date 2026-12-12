import type {AgreementProposal} from './workspace-agreement-model.ts'
import {revisionIntent} from './workspace-revision.ts'

// Mask before locating evidence, retaining UTF-16 offsets into the original message.
// Otherwise selecting a shorter quote inside a quotation can turn it into an order.
const quotation = /^[ \t]*>.*$|```[\s\S]*?(?:```|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|《[^》]*(?:》|$)|"[^"]*(?:"|$)|(?<!\w)'[^'\n]*'|`[^`\n]*`/gm
const reported = /(?:上条|上一条|上次|前面|之前|原来|刚才|刚刚|原文|原句|原要求|消息|字样|文中|材料中|内容|记录|对方|别人|他|她|同事|客户).{0,12}(?:写的|写着|提到|说|要求|提出|表示|是[：:]?|为[：:])|原话|写的是|写道|说道|(?:说|提到|要求)\s*[：:…]|(?:原文|上条|上一条|原句|上文|样例|例子)\s*[：:]|转述|引用|照录|复述|举例|示例|例如|比如|假如|假设|如果|输入材料|输入(?:文档|内容|示范|数据|文本|文件|[：:])|\b(?:said|example|quoted?|input|if|suppose)\b/i
const reference = /参考|阅读|查看|分析|检查|我(?:们)?(?:已经?|将|会|刚)?(?:上传|提供|附上|提交|发给)|已有|原有|可选|无需执行|不是要|不代表|\b(?:read|refer to|provided|optional)\b/i
const negative = /取消|不用|不必|无需|不要|不再|撤销|去掉|移除|删除|\b(?:remove|omit|drop|no|not)\b/i

interface Evidence {
  offset:number
  raw:string
  body:string
  start:number
  end:number
}

// Preserve attribution and offsets for consumers with different rules for
// optional references and questions (e.g. “说明是否含运费”).
export function ownerSegments(text:string, quote=text, context:'instruction'|'pricing'='instruction') {
  const start = text.indexOf(quote), end = start + quote.length
  const masked = text.replace(quotation, part => '…'.repeat(part.length))
  const clauses:Evidence[] = []
  // Carry attribution across commas and introductory headings on a separate line.
  let attributed = false, last = 0
  for (const match of masked.matchAll(/[^。；;！!\n，,]+/g)) {
    const from = match.index, until = from + match[0].length
    if (from >= end) break
    const separator = masked.slice(last,from)
    if (/[。；;！!]/.test(separator) || separator.includes('\n') && !/[：:]/.test(masked.charAt(last-1))) attributed = false
    last = until
    // “Give a quote” uses the commercial noun. “Quote: …” still attributes
    // the following words to someone else. Never change the offset source.
    const attribution=context==='pricing' ? match[0].replace(/\bquote\b(?!\s*[:：…])/gi,'') : match[0]
    attributed ||= reported.test(attribution)
    if (until <= start || attributed) continue
    const body = match[0].replace(/^\s*@\S+\s*/, address => ' '.repeat(address.length))
    const left = Math.max(0,start-from), right = Math.min(end,until)-from
    if (!/[\p{L}\p{N}]/u.test(body.slice(left,right))) continue
    clauses.push({raw:text.slice(from,until),body,start:left,end:right,offset:from})
  }
  return clauses
}

export function ownerClauses(text:string, quote:string) {
  return ownerSegments(text,quote).filter(({body})=>!reference.test(body) && !revisionIntent(body).progress)
}

function outputName({raw,body,start,end}:Evidence, name:string) {
  const at = raw.indexOf(name,start)
  if (at < 0 || at + name.length > end) return false
  const before = raw.slice(0,at), after = raw.slice(at + name.length)
  // A quoted name may be the argument to an outside instruction. An instruction
  // inside a quote is never a source of names, even if it ends with an extension.
  if (body.slice(at,at+name.length) !== name && !(/[“‘「『《"'`]$/.test(before) && /^[”’」』》"'`]/.test(after))) return false
  // Reject partial names and path components.
  return /(?:^|[\s、：:“‘「『《"'`]|提交|提供|交付|生成|附上|输出|看到|收到|给我|改为|改成|换成|替换为|变更为|→|命名为|另存为|以及|和|及|与)$/.test(before) &&
    !/^(?:[\w/\\]|\.\w)/.test(after)
}

const english = ['','one','two','three','four','five','six','seven','eight','nine','ten']
const digit = (n:number) => '零一二三四五六七八九'[n]
function numberPattern(n:number) {
  const zh = n === 100 ? '一百' : n < 10 ? digit(n) :
    (n < 20 ? '' : digit(Math.floor(n/10))) + '十' + (n%10 ? digit(n%10) : '')
  return '(?<![第.\\w零一二两三四五六七八九十百])(?:' + [n, zh, n === 2 && '两', english[n]].filter(Boolean).join('|') + ')'
}

// Require the numeral and a compatible classifier/object together. Time, paragraph
// counts, image ordinals and file counts cannot supply an image quantity or vice versa.
function quantity(clauses:Evidence[], n:number, media:boolean) {
  if (!n) return 0
  const object = media
    ? /(?:张|幅|处|个)?\s*(?:给|正文|页面|界面|实拍|实际|清晰|不同|的|本地){0,6}(?:配图|插图|图片|截图|画面|图(?!表|标|片|书|示|形|像)|images?\b|screenshots?\b|illustrations?\b)/
    : /(?:份|个|篇)?\s*(?:独立|单独|完整|不同|的|文本|可下载|separate\s+){0,4}(?:文档|文件|附件|报告|documents?\b|files?\b|attachments?\b|reports?\b)/
  const proof = new RegExp(numberPattern(n) + '\\s*' + object.source, 'i')
  return clauses.some(({body,start,end}) => {
    const match = proof.exec(body)
    return match && match.index >= start && match.index + match[0].length <= end
  }) ? n : 0
}

export function groundedChange(text:string, proposal:AgreementProposal): AgreementProposal | undefined {
  const clauses = ownerClauses(text,proposal.quote)
  if (!clauses.length) return
  const {add, ...intent} = proposal
  if (!add) return intent
  const positive = clauses.filter(clause => !negative.test(clause.body)).map(clause => {
    // The old side of a replacement may contain an explicit count of its own.
    const change = /改为|改成|换成|替换为|替换成|变更为|→/.exec(clause.body)
    return change ? {...clause,start:Math.max(clause.start,change.index + change[0].length)} : clause
  })
  const names = add.names.filter(name => positive.some(clause => outputName(clause,name)))
  const minFiles = add.minFiles <= names.length ? add.minFiles : quantity(positive,add.minFiles,false)
  const images = quantity(positive,add.images,true)
  return names.length || minFiles || images ? {...intent,add:{names,minFiles,images}} : intent
}
