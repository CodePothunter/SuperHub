// The model points to a passage, never to the state of a wait. Read assertions
// in service order and keep the offsets of the one still in force. Quoted
// examples, other suppliers and other subjects cannot update this assertion.
interface Subject { person:string; material:string; item:string }
interface Scope { person:boolean; material:boolean; item:boolean }
const same:Scope = {person:true,material:true,item:true}
const quoted = /^[ \t]*>.*$|```[\s\S]*?(?:```|(?![\s\S]))|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)|`[^`\n]*`/gm
const reported = /(?:示例|例如|举例|样例|假设|假如|摘录|转述|示范|原话|引用|模板|写道|说|example|quoted?)\s*[:：]?\s*$/i
const positive = /^(?:(?:更正|更新|补记|补充|后来|随后|之后|最终|目前|现在|今天|今日|刚刚|这次)[:：\s]*){0,4}(?:我(?:们)?)?(?:已经?|刚刚?|确认|确实|现已|重新|再次|终于){1,4}(?:收到|收悉|拿到)了?\s*|^(?:我(?:们)?)?收到了\s*/
const links = ['的','发来的','提供的','寄来的','提交的','送来的']
function receipt(text:string, {person,material}:Subject) {
  const match=(head:string)=>text.startsWith(head) && /^[。；！.!;]?\s*$/.test(text.slice(head.length))
  const start=positive.exec(text)
  if (start) return links.some(link=>match(start[0]+person+link+material))
  const english=/^(?:(?:we|I) )?received\s+/i.exec(text)
  return !!english && match(english[0]+material+' from '+person)
}

const lead = /^(?:再次说明|但是?|不过|其实|实际(?:上)?|经核实|核实后|刚才|此前|上条|以上|刚刚|之前|最后|原来|目前|仍然|现在|我(?:们)?|这次|那次|这才|现|又|后来|确认|[:：\s])+/
const correction = /^(?:更正|勘误|纠正|订正|修正|澄清|correction)(?:为)?\s*[:：]?\s*/i
const adverse = /(?:未|没有|没|不曾|并非|不是|并无)(?:能|曾|实际|真的|已|如期)?(?:收到|拿到|收悉|接收|交付|提交|送来|送达|到达?|发(?:送|来)?|交来|寄(?:来|出)?|提供|齐)|未收(?:到)?|没给|尚待|待补|延期|推迟|延迟|将于|稍后|改为|改到|尚缺|缺少|退回|不再授权|属于另|作废|无效|撤回|撤销|收回|取消|有误|(?:记|看|弄|搞|收|发)错|不属实|(?:请勿|请不要|不要|不得|勿|不能|不可|禁止)(?:再)?(?:使用|采信|采纳|采用|处理|派发)|(?:只|仅)(?:是|有|收)|(?:并非|不是)|\b(?:not (?:yet )?received|never received|withdrawn|retracted|invalid|disregard)\b/i
const withdrawal = /撤回|撤销|收回|作废|取消|无效|withdrawn|retracted/i
const hypothetical = /^(?:如果|假[如设]|如若|一旦|若|假使|比如|例如|示例|样例)|[?？]|\b(?:if|suppose)\b/i
const doubtful = /如果|假[如设]|也许|可能|是否|收到后|[?？]|\b(?:if|maybe)\b/i
const purpose = /(?:用于|仅供|属于|针对|关于|对应(?:的)?(?:委托|工单))\s*[：:]?\s*[“「"]?([^”」",，。！\n]+)/
const dataLabel = /^(?:原文|正文|内容|资料内容|材料内容|报价|价格|单价|金额|总价|数量|明细|数据)\s*[:：]\s*\S/
const amount = /^(?:报价|价格|单价|金额|总价|数量|合计|含税价)\s*(?:是|为)?\s*[￥¥$]?\s*\d[\d.]*\s*[\p{L}%/]{0,8}[。！.!]?$|^[￥¥$]?\s*\d[\d.]*\s*(?:元|美元|万元)[。！.!]?$/u
const mapping = /^[\p{L}\p{N}_-]{1,20}\s*(?:对应|=|→|=>)\s*[\p{L}\p{N}_-]{1,40}[。！.!]?$/u

// Extend a citation only over identifiable data or the explicit destination.
// Arbitrary prose following a comma can be another person's private note.
function payload(value:string, prior:string, target:Subject) {
  if (purpose.exec(value)?.[1]?.trim()===target.item) return true
  return dataLabel.test(value) || amount.test(value) ||
    mapping.test(value) && mapping.test(prior.replace(/^[^：:]+[:：]\s*/,''))
}

// Decide which noun the predicate acts on. Remove auxiliaries from the
// predicate side, not from the material or supplier in the source citation.
const predicate = /收到|收悉|拿到|撤回|撤销|收回|送达|交付|到达?|作废|取消|无效|给|延期|待补|退回|未收(?!到)|确认(?=资料)|发出|寄出?|提交(?!的)|(?:发来|送来|寄来|提供)(?!的)/
const modifier = /(?:还|尚|刚才|刚刚|后来|其后|仍|也|都|均|已经?|并|一再|暂时|暂|一直|实际|如期|明确|再次|没有|没|未|不曾|被|只|仅|又|将|通知|表示|说|要求|来信|能|真正|真的|发送|仍然|刚|现|再)$/
function beforeVerb(text:string) {
  // Consume one auxiliary at a time to avoid backtracking on long journal lines.
  for (let i=0;i<12;i++) {
    const tail=modifier.exec(text)
    if (!tail) break
    text=text.slice(0,tail.index)
  }
  return text
}
const generic = /^(?:他|她|它|其|对方|供应商|材料|资料|文件|附件|记录|原文|上述|延期(?:说明|通知)|的|了|那|这|通知|此|该|原|所|前|上|另|旧|本次|刚才|上句|上条|此前|收到|自己)?$/
const objectEnding = /(?:单|款|清单|发票|资料|材料|合同|报价|报告|清册|说明|文件|附件|图片|索引|证明|文档|申请|表|项目|通知|数据)$/
function refers(noun:string, target:string):boolean|undefined {
  const value=noun.trim().replace(/^(?:该|这|此|那|原|其|上|一|新|旧)(?:一)?(?:份|个|条|笔|件|项)?/,'')
  if (!value || generic.test(noun) || generic.test(value)) return
  if (noun===target || value.split(/[、及和与]/).includes(target)) return true
  if (!value.includes(target)) return false
  // An additional noun can be a different entity ("小舟公司", "索引资料补充说明").
  return !value.startsWith(target) || !/(?:公司|集团|部门|团队|说明|附件|副本|通知|清单|摘要)$/.test(value)
}

function subjectOf(clause:string, prior:Scope, target:Subject, task?:string):Scope {
  const text=clause.replace(lead,'').replace(correction,'').replace(lead,'').replace(/^(?:只是|仅仅是|只有)/,'').replace(/[。！.!；;]+$/,'').trim()
  const verb=predicate.exec(text)
  const left=beforeVerb(verb ? text.slice(0,verb.index) : text)
  // In “取消发送这份资料”, 发送 belongs to the predicate. In “撤回小舟
  // 这份资料”, 小舟 names the supplier even without the possessive 的.
  const right=verb ? text.slice(verb.index+verb[0].length)
    .replace(/^(?:了|的是指|的是一份|的是|的只是|的仅是)/,'')
    .replace(/^(?:发送|寄送|提交|提供|转发|交付)(?=[这那]一?份)/,'') : ''
  const possessive = /^(.{1,160}?)(?:发来|寄来|提供|提交|送来)?(?:的|[这那]一?份)(.*)/
  const pair=possessive.exec(left) ?? possessive.exec(right)
  let person:boolean|undefined, material:boolean|undefined
  if (pair) {
    person=refers(pair[1]!,target.person) ?? (left && right ? refers(left,target.person) : undefined)
    material=refers(pair[2]!,target.material)
  } else {
    // “小舟撤回合同” has two roles. “合同撤回” has only a subject.
    const object=right || left
    if (object.includes(target.material) || objectEnding.test(object)) material=refers(object,target.material)
    const actor=left && (right || material===undefined) && !left.includes(target.material)
    if (actor && (verb || left.includes(target.person))) person=refers(left,target.person)
  }
  return {person:person ?? prior.person,material:material ?? (person===undefined ? prior.material : true),
    item:task ? task===target.item : prior.item}
}

function inspect(field:string, target:Subject, cite?:{from:number;to:number}) {
  const masked=field.replace(quoted,part=>'…'.repeat(part.length)).replace(/\.(?=\s|$)/g,'。')
  let focus=same, selected:string|undefined, disputed=false, example=false
  for (const line of masked.matchAll(/[^。！？；!?;\n]+(?:[。！？；!?;]|\n|$)/g)) {
    const sentence=line[0].trim()
    if (!sentence) continue
    const offset=line.index+line[0].indexOf(sentence)
    const skip=example
    example=reported.test(sentence)
    if (skip || example || hypothetical.test(sentence) || /^>/.test(sentence)) continue
    const rawLine=field.slice(offset,offset+sentence.length)
    const assignment=purpose.exec(rawLine)
    const task=assignment?.[1]?.trim()
    // A destination can qualify a different object, or correct the purpose
    // of the preceding receipt. Resolve the grammatical subject before either.
    const redirect=assignment && task!==target.item && !/^(?:针对|关于)/.test(assignment[0]) &&
      !/^[”」"]?的/.test(rawLine.slice(assignment.index+assignment[0].length)) &&
      !/(?:的|撤回|作废|没有|未到)/.test(assignment[1]!)
    const unrelated=/与本(?:次|单|项)(?:委托|任务|工单)?无关/.exec(sentence)
    if (redirect || unrelated) {
      const subject=sentence.slice(0,redirect ? assignment.index : unrelated!.index).split(/[，,]/).at(-1)!
      const origin=subjectOf(subject,focus,target)
      if (origin.person && origin.material && origin.item) {
        selected=undefined
        disputed=true
      }
    }
    let start=false, end=sentence.length, previous=''
    for (const part of sentence.matchAll(/[^，,]+/g)) {
      const value=part[0].trim(), clean=value.replace(lead,'')
      const raw=rawLine.slice(part.index,part.index+part[0].length).trim()
      if (start && !payload(raw,previous,target)) end=Math.min(end,part.index-1)
      previous=raw
      if (!value || /^…+$/.test(value)) continue
      if (!part.index && receipt(value,target) && !doubtful.test(sentence)) {
        focus={...same,item:!task || task===target.item}
        start=focus.item
        continue
      }
      const corrected=correction.test(clean)
      const verb=adverse.exec(value)
      const retracted=verb && !(withdrawal.test(verb[0]) &&
        /(?:未|没有|没|不曾|不是|并非)(?:被|曾|打算)?$|\bnot\s+$/i.test(value.slice(0,verb.index)))
      if (retracted || corrected || /收到|收悉|拿到|确认/.test(value)) {
        const replaced=/^(?:只是|仅仅是|只有|(?:只|仅)?收到的(?:只是|是|仅是)|这(?:条|份)?(?:是|不是)|并非|不是)/.test(clean.replace(correction,'').replace(lead,'')) ||
          corrected && /(?:仅|只)(?:有|收)/.test(value)
        // A quoted predicate is not an assertion. An outside predicate can
        // still name a quoted actor or withdraw a previously quoted receipt.
        const subject=raw.replace(quoted,part=>part.slice(1,-1).replace(positive,''))
        if (!replaced) focus=subjectOf(subject,focus,target,task)
        if (focus.person && focus.material && focus.item && (retracted || corrected || replaced)) {
          selected=undefined
          disputed=true
          start=false
        }
      }
      if (start && part.index && (verb || corrected)) {
        end=Math.min(end,part.index-1)
      }
    }
    if (start) {
      // Never switch from an overturned short quote to a different, uncited
      // receipt. A complete passage may include an explicit new receipt.
      const body=rawLine.slice(0,end).trimEnd()
      const length=body.replace(/[。！.!；;]$/,'').length
      selected=cite && offset>=cite.from && offset+length<=cite.to
        ? body.slice(0,cite.to-offset) : undefined
      disputed=false
    }
  }
  return {selected,disputed}
}

export function receiptEvidence(field:string, quote:string, target:Subject, otherFields:readonly string[]=[]) {
  const from=field.indexOf(quote)
  if (from<0) return
  const {selected}=inspect(field,target,{from,to:from+quote.length})
  if (!selected || otherFields.some(other=>inspect(other,target).disputed)) return
  return selected
}
