/** Local evidence about one already bound field. The caller owns scope
 * (person, field, period and version) and the effect of missing evidence. */
export type VerificationState = 'pending'|'confirmed'|'withdrawn'|'unknown'

// Resolve aspect around the same predicate. A completion marker must not
// mask its own negation ("尚未完成核实", "核实尚未完成").
const action = /核实|核验|核对|核查|复核|查证|验证|证实|确认/g
const participant = /(?:由|向)?(?:供应商|厂商|客户|对方|业务方|第三方)[甲乙丙丁A-Z]?/g
const openBefore = /(?:有待|等待|待|需|要|等|未|没(?:有)?|不能|无法|不曾|尚不|尚无|并非|正|在|仍|尚|还|将|须|请|暂缓|稍后|后续|是否|如果)(?:已经?|经|能|人|被|获得?|得到|予以?|通过|完成|接受|等待|做|进行|另行|再|进一步|最终|继续|重新|再次|在|中|正式|签字|书面|人工){0,5}$/
// A request can name the reviewer or means of confirmation in the gap
// between the modal and the predicate. A fresh assertion ends that gap.
const request = /(?:有待|等待|要等|待|需要?|须|请|(?:未|没(?:有)?|正在)(?:经|由|向|和|与))([\p{L}\p{N}_-]{1,16})$/u
const requested = (before:string) => {
  const gap=request.exec(before)?.[1]
  return !!gap && !/已|完毕|完成|但|却|而|后|经$/.test(gap)
}
// “经核实未收到货物” confirms a negative finding. Only a qualifier on
// the check itself (“核实未完成”) should mark that check open.
const openAfter = /^(?:工作|手续|结果)?(?:仍|尚|还|正)?(?:在(?:进行|办理)|之?中|期间|过程|阶段|之?前|进行|(?:未|没(?:有)?)(?:能?完成|结束|出来|完毕|通过|出结果|得到结果)|待|将|不通过|失败|不了|无(?:结)?果|存疑)/
const conditional = /^(?:完成|完毕|结束|通过|成功)?了?(?:吗\??|\?|之后|以后|后再|后才)/
const completeBefore = /(?:已(?:经)?|经|完成|得到|通过|予以|获得)(?:过|再次|重新|最终|正式|全部|完成|予以|获得?|签字|书面|人工)*$/
const completeAfter = /^(?:工作|手续|结果)?(?:已经?)?(?:无误|完毕|完成|属实|有效|通过|成功|结束|好了|过了|了)/
const withdrawn = /撤回|撤销|作废|无效|有误|勿采|不能采|不可用|不属实|非真实|\b(?:withdrawn|retracted|invalid)\b/i
const outstanding = /有待|待核$|推测|猜测|\b(?:unverified|unconfirmed|tentative|pending|tbd|(?:not\s*(?:yet\s*)?|being\s+)(?:verified|confirmed)|(?:awaiting|under)\s*(?:verification|confirmation|review)|(?:verification|confirmation)\s*in\s*progress)\b/i

function clauseState(text:string):VerificationState {
  const words=text.replace(/(?:没有|并未|未|并非|不曾)(?:被|发现)?(?:撤回|撤销|作废|无效|有误|错误)|\bnot\s+(?:withdrawn|retracted)\b/gi,'')
  if (withdrawn.test(words)) return 'withdrawn'
  if (outstanding.test(words)) return 'pending'
  let confirmed=/(?:^|[^不无])(?:无误|属实|确凿)$|\b(?:verified|confirmed)\b/i.test(words)
  const compact=words.replace(/\s+/g,'')
  for (const match of compact.matchAll(action)) {
    const before=compact.slice(Math.max(0,match.index-24),match.index).replace(participant,'')
    const after=compact.slice(match.index+match[0].length,match.index+match[0].length+10)
    if (openBefore.test(before) || requested(before) || openAfter.test(after) || conditional.test(after)) return 'pending'
    if (completeBefore.test(before) || completeAfter.test(after)) confirmed=true
  }
  return confirmed ? 'confirmed' : 'unknown'
}

/** Unknown is not confirmation. Only an explicit completion can settle an
 * open check; a withdrawn value needs a new assertion from its source. */
export function verificationState(text:string):VerificationState {
  let state:VerificationState='unknown'
  for (const clause of text.normalize('NFKC').split(/[,;。!()\n]/)) {
    const next=clauseState(clause)
    if (next==='withdrawn') return next
    if (next!=='unknown') state=next
  }
  return state
}

const bareBefore = new RegExp('^(?:'+openBefore.source+'|'+completeBefore.source+')')
const bareAfter = new RegExp('^(?:'+openAfter.source+'中?|'+completeAfter.source+'|'+conditional.source+'|过)$')
const bareRequest = new RegExp('^'+request.source,'u')
const standalone = new RegExp('^(?:still\\s+)?(?:'+outstanding.source+'|pending (?:verification|confirmation)|verified|confirmed|withdrawn)$','i')

/** A note with no explicit field can inherit a nearby field only if the
 * entire note is a status. “已确认收货” cannot settle an adjacent date. */
export function bareVerification(text:string) {
  const words=text.normalize('NFKC').trim().replace(/[。.!]+$/,'')
  const state=verificationState(words)
  if (state==='unknown') return false
  const compact=words.replace(/\s+/g,'').replace(/^(?:目前|当前|现(?:在)?|如今|依然|至今|其实|仅|正(?!在)|仍|尚|还|暂|并|进一步|处于|供应商|报价方)+/,'')
  const verb=compact.matchAll(action).next().value
  if (!verb) return standalone.test(words) || /^(?:已?(?:撤回|撤销|作废)|待核|无误|属实|确凿)$/.test(compact)
  const before=compact.slice(0,verb.index), after=compact.slice(verb.index+verb[0].length)
  return (!before || bareBefore.test(before) || bareRequest.test(before) && requested(before) ||
    state==='pending' && bareBefore.test(before.replace(participant,''))) &&
    (!after || bareAfter.test(after))
}

/** For the generic result filter, clauses may refer to different fields.
 * Do not let a neighboring confirmation clear an unrelated open check. */
export function verificationPending(text:string) {
  return text.normalize('NFKC').split(/[,;。!()\n]/).some(clause=>clauseState(clause)==='pending')
}
