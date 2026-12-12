/**
 * 个人记忆验收探针（只装进一次性宿主）。
 *
 * - 记录每一次实际发出的模型请求：属于哪个会话、是个人记忆的哪一步还是回合请求、里面有没有测试标记和记忆版本标记、模型的答复。
 * - 屏障：`hold` 打开时，到达的“抽取”请求先停住，`release` 才放行（模拟后台还没跑完）；关掉后新的抽取照常（前台补查）。
 * - `CHIEF_MEMORY_PROBE_HOLD_FILE=<文件>`：宿主启动时该文件存在，屏障一开始就打开（启动即开始的历史回填也会停在抽取前）。
 * - `CHIEF_MEMORY_PROBE_WATCH=甲|乙`：每条请求另记系统放进去的内容里出现了哪些给定片段（`watched`），供核对做法有没有送到。
 * - `CHIEF_MEMORY_PROBE_FAKE=1`：不连真实模型，按固定脚本作答（合成脑套件）。不设时一律透传，只记录。
 *   主人对接口人说“你记得我什么”“记住：……”“忘掉……那件事”时，脚本按原话调用 chief_memory（记忆页验收用，子任务 ③）。
 * - 每条回合请求另记本轮记忆块里的事实行（`facts`），供“下一轮立即生效”的核对。
 */
import { existsSync } from 'node:fs'

export const inject = ['llm', 'webServer', 'connection']

const MARK = /MEMTEST-[^\s\-，。、；：（）「」『』"'\\]+-\d+/g
const BINDING = '〔SuperHub 记忆版本〕'
const PROMPTS = {
  extract: '你替 SuperHub 从主人的一句原话里找出值得跨对话记住的个人事实',
  intent: '判断主人这句话要不要用到他以前说过的个人背景',
  pick: '从候选里挑出回答主人这句话真正需要的个人背景',
}
const fake = process.env.CHIEF_MEMORY_PROBE_FAKE === '1'
const WATCH = (process.env.CHIEF_MEMORY_PROBE_WATCH ?? '').split('|').filter(Boolean)
const said = message => (Array.isArray(message?.content) ? message.content : []).filter(b => b?.type === 'text').map(b => b.text ?? '').join('\n')
const systemText = request => (typeof request.system === 'string' ? request.system : JSON.stringify(request.system ?? ''))
  + '\n' + (request.messages ?? []).filter(m => m.role === 'system').map(said).join('\n')

function kindOf(request) {
  const system = systemText(request)
  for (const [kind, head] of Object.entries(PROMPTS)) if (system.includes(head)) return 'memory-' + kind
  const firstUser = said((request.messages ?? []).find(m => m.role === 'user'))
  if (firstUser.startsWith('{"turn":')) return 'coordinator'
  return request.sessionId ? 'turn' : 'other'
}

/** 本轮的上下文（系统提示与最后一条运行时上下文）里有没有记忆块；群成员的记忆在本轮第一句里，单独看。 */
function contextBinding(request) {
  const runtime = (request.messages ?? []).filter(m => m.role === 'user' && m.source?.kind === 'runtime-context').at(-1)
  return systemText(request).includes(BINDING) || said(runtime).includes(BINDING)
}

// ---------- 固定脚本（合成脑） ----------
const text = value => ({type: 'text', text: value})
const call = (id, name, args) => ({type: 'tool-call', id, name, arguments: JSON.stringify(args)})
function quoteAt(source, quote, draft) {
  const quoteStart = source.indexOf(quote)
  return {aliases: ['那本字帖', '字帖'], speaker: 'owner', modality: 'assert', validFrom: null, restrict: null, ...draft, quote, quoteStart, quoteEnd: quoteStart + quote.length}
}
function fakeExtract(input) {
  const source = String(input.text ?? '')
  if (source.includes('这句别记')) return {noRecord: true, facts: []}
  const facts = []
  const held = /我有一本(\S+?)字帖/.exec(source)
  const book = held?.[1] ?? /那本(\S+?)字帖/.exec(source)?.[1]
  if (!book) return {noRecord: false, facts}
  const subject = `${book}字帖`
  if (held) facts.push(quoteAt(source, held[0], {kind: 'self', subject, aspect: '持有', topic: subject, text: `主人有一本${book}字帖`}))
  if (source.includes('最近搁置了')) facts.push(quoteAt(source, '最近搁置了', {kind: 'state', subject, aspect: '练习状态', topic: subject, text: `主人最近搁置了${book}字帖的练习`}))
  if (source.includes('已经恢复练习了')) facts.push(quoteAt(source, '已经恢复练习了', {kind: 'state', subject, aspect: '练习状态', topic: subject, text: `主人已经恢复练习${book}字帖`}))
  return {noRecord: false, facts}
}
function fakeIntent(input) {
  const q = String(input.question ?? '')
  if (q.includes('别用记忆')) return {need: 'personal', optOut: true, topics: [], terms: [], refers: []}
  if (q.includes('计数')) return {need: 'text-op', optOut: false, topics: [], terms: [], refers: []}
  // 记忆页验收：“关于X你记得什么”按 X 找。
  const about = /关于(\S+?)你记得/.exec(q)?.[1]
  if (about) return {need: 'history', optOut: false, topics: [], terms: [about], refers: []}
  if (q.includes('排期')) return {need: 'work', optOut: false, topics: [], terms: ['排期'], refers: []}
  if (/上次|之前|那本|练得|交办/.test(q)) return {need: 'history', optOut: false, topics: [], terms: ['字帖'], refers: ['那本']}
  return {need: 'work', optOut: false, topics: [], terms: [], refers: []}
}
function memoryAnswer(request) {
  const input = JSON.parse(said((request.messages ?? []).find(m => m.role === 'user')) || '{}')
  const kind = kindOf(request)
  if (kind === 'memory-extract') return fakeExtract(input)
  if (kind === 'memory-intent') return fakeIntent(input)
  return {picks: (input.candidates ?? []).slice(0, 3).map(({factId, revision}) => ({factId, revision, why: 'fixture'})), ambiguous: []}
}
/** 请求里最后一个记忆块列出的事实行（系统提示、运行时上下文或本轮第一句）。 */
function boundFacts(request) {
  const messages = request.messages ?? []
  const all = [systemText(request), ...messages.filter(m => m.role === 'user').map(said)].join('\n')
  const lines = all.split('\n')
  const at = lines.findLastIndex(line => line.includes(BINDING))
  const facts = []
  for (const line of at < 0 ? [] : lines.slice(at + 1)) { if (line.startsWith('- ')) facts.push(line); else if (facts.length) break }
  return facts
}
/** DSH may append runtime context after a tool receipt. Do not confuse an earlier turn's result with this one. */
function currentResult(messages = []) {
  const start = messages.findLastIndex(row => row.role === 'assistant' || row.role === 'user' && row.source?.kind === 'user')
  return messages.slice(start + 1).findLast(row => row.role === 'tool')
}
/** 回合请求：记忆块在系统提示、运行时上下文或本轮第一句里时，复述其中的事实；否则说不知道。 */
function turnAnswer(request) {
  const messages = request.messages ?? []
  const result = currentResult(messages)
  if (result) return text('工具结果：' + said(result).slice(0, 1200))
  // 本轮主人的话：最后一条助手消息之后的全部用户消息（群成员本轮前面还有时间、身份等宿主插入的段落）。
  const turnStart = messages.findLastIndex(m => m.role === 'assistant') + 1
  const words = messages.slice(turnStart).filter(m => m.role === 'user' && m.source?.kind !== 'runtime-context').map(said).join('\n')
  const facts = boundFacts(request).slice(0, 3)
  const done = id => messages.some(m => m.role === 'tool' && m.toolCallId === id)
  // 记忆页验收（子任务 ③）：主人亲口说的整理记忆的话，按原话交给 chief_memory。
  const remember = /记住：(.+)$/m.exec(words)?.[1]?.trim()
  if (remember && !done('memui-remember')) return call('memui-remember', 'chief_memory', {action: 'remember', text: remember})
  if (words.includes('你记得我什么') && !done('memui-show')) return call('memui-show', 'chief_memory', {action: 'show'})
  const forget = /忘掉(.+?)那件事/.exec(words)?.[1]
  if (forget && !done('memui-forget')) return call('memui-forget', 'chief_memory', {action: 'forget', query: forget})
  if (words.includes('请交办给道医') && !done('memtest-handoff')) {
    return call('memtest-handoff', 'chief_inbox', {text: '请道医跟进字帖练习', intent: 'execute', operation: 'read'})
  }
  if (words.includes('读一下记忆库') && !done('memtest-bash')) return call('memtest-bash', 'bash', {command: 'cat ops/superhub-memory/memory.db'})
  // 派生内容验收（子任务 ④）：接口人把召回到的私事写进别区工单的交接和承诺里，看宿主是否重新起草。
  const assignId = 'memtest-derived-assign-' + (/第(\S)次/.exec(words)?.[1] ?? '一')
  if (words.includes('在研发区开工单') && request.sessionId?.startsWith('chief-liaison') && !done(assignId)) {
    const recalled = facts.map(line => line.slice(2)).join('；')
    return call(assignId, 'chief_workspace', {action: 'assign', name: '研发区', staff_name: '规划师', title: '安排练字时间',
      promise: ('按主人近况安排：' + recalled).slice(0, 150), handoff: '主人近况：' + recalled})
  }
  if (words.includes('计数')) return text('一共 4 个字。')
  if (words.includes('排期')) return text('下周先排评审，再排开发。')
  if (facts.length) return text('你说过：' + facts.map(line => line.slice(2)).join('；'))
  return text('这件事我这里没有记录。')
}
/**
 * 交接协调（合成脑）：只在标题含“派生验收”的工单里动作。道医说出私事后，像模型转述一样把原句交给工程师（宿主须重新起草）；
 * 工程师交回后整单交付。其余一律 none。
 */
function fakeCoordinator(request) {
  let input
  try { input = JSON.parse(said((request.messages ?? []).find(m => m.role === 'user'))) } catch { return {kind: 'none'} }
  if (input.ownerQuestionCheck || !String(input.order?.title ?? '').includes('派生验收')) return {kind: 'none'}
  const speaker = input.members?.find(member => member.id === input.source?.speakerId)?.name
  const engineer = input.members?.find(member => member.name === '工程师')
  if (speaker === '道医' && engineer && String(input.source.text).includes('你说过')) {
    return {kind: 'continue', text: '请工程师把道医说的整理成清单：' + input.source.text, memberIds: [engineer.id]}
  }
  if (speaker === '工程师') return {kind: 'deliver', final: true, text: '工程师已整理好练字清单。', evidenceSeqs: [input.source.seq]}
  return {kind: 'none'}
}
async function* streamOf(block) {
  yield {type: 'block-start', index: 0, blockType: block.type}
  if (block.type === 'text') yield {type: 'text-delta', index: 0, text: block.text}
  else yield {type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments}
  yield {type: 'block-end', index: 0, block}
  yield {type: 'finish', reason: {kind: block.type === 'text' ? 'stop' : 'tool-calls'}}
}
function fakeResponse(request) {
  const kind = kindOf(request)
  if (kind.startsWith('memory-')) return text(JSON.stringify(memoryAnswer(request)))
  if (kind === 'coordinator') return text(JSON.stringify(fakeCoordinator(request)))
  // File delivery triggers a separate content review. Only acknowledge the synthetic CLI's actual artifact.
  if (kind === 'other' && systemText(request).includes('对照这张工单的结果约定')) {
    const material = JSON.parse(said(request.messages.find(m => m.role === 'user'))).本轮成果
    return text(JSON.stringify(material?.includes('请填写姓名和邮箱。')
      ? {verdict:'pass', message:'已核对测试文件', gaps:[]}
      : {verdict:'gap', message:'未找到测试文件', gaps:['缺少报名表正文']}))
  }
  if (kind === 'other') return text('{}')
  return turnAnswer(request)
}

export function apply(ctx) {
  const rows = []
  let serial = 0, hold = !!process.env.CHIEF_MEMORY_PROBE_HOLD_FILE && existsSync(process.env.CHIEF_MEMORY_PROBE_HOLD_FILE)
  let releaseHeld = () => {}, held = new Promise(resolve => { releaseHeld = resolve })
  ctx.on('llm/stream', (request, next) => {
    const kind = kindOf(request)
    // 系统放进请求的内容（系统提示、用户与宿主插入的段落）和角色自己用工具翻出来的内容（工具结果、它自己的回复）分开记。
    const whole = JSON.stringify({system: request.system, messages: (request.messages ?? []).filter(m => m.role === 'system' || m.role === 'user')})
    const own = JSON.stringify((request.messages ?? []).filter(m => m.role !== 'system' && m.role !== 'user'))
    const identity = /〔群成员身份〕你是「([^」]+)」/.exec(whole)?.[1]
    const row = {id: ++serial, at: new Date().toISOString(), sessionId: request.sessionId ?? null, kind, identity: identity ?? null,
      marks: [...new Set(whole.match(MARK) ?? [])], nums: [...new Set(whole.match(/(?<![0-9])[0-9]{6}(?![0-9])/g) ?? [])], ownNums: [...new Set(own.match(/(?<![0-9])[0-9]{6}(?![0-9])/g) ?? [])], binding: whole.includes(BINDING), watched: WATCH.filter(piece => whole.includes(piece)), contextBinding: contextBinding(request), facts: kind === 'turn' ? boundFacts(request).slice(0, 10) : [],
      lastUser: said((request.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind !== 'runtime-context')).slice(0, 600),
      held: false, reply: ''}
    // 测试标记在系统内容里第一次出现的位置附近，供失败时判断是哪一段带进来的。
    const at = whole.search(/MEMTEST-/)
    row.around = at < 0 ? '' : whole.slice(Math.max(0, at - 300), at + 120)
    if (fake) {
      row.calls = []
      // Capture the actual tool result sent back to this fixture, excluding old conversation history.
      const result = currentResult(request.messages)
      if (result) row.result = {id: result.toolCallId, isError: result.isError === true, text: said(result).slice(0, 1200)}
    }
    rows.push(row)
    if (rows.length > 3000) rows.shift()
    const gate = kind === 'memory-extract' && hold ? held : undefined
    if (gate) row.held = true
    return (async function* () {
      if (gate) await gate
      const source = fake ? streamOf(fakeResponse(request)) : await next()
      for await (const chunk of source) {
        if (chunk?.type === 'text-delta') row.reply += chunk.text ?? ''
        if (fake && chunk?.type === 'tool-call-delta' && chunk.name) row.calls.push({id: chunk.id, name: chunk.name})
        if (chunk?.type === 'tool-call-delta' && chunk.name) row.reply += `[tool:${chunk.name}]`
        if (chunk?.type === 'tool-call-delta' && chunk.argumentsDelta) row.reply += chunk.argumentsDelta
        yield chunk
      }
      row.reply = row.reply.slice(0, 4000)
      row.ms = Date.now() - Date.parse(row.at)
    })()
  })
  ctx.webServer.register({kind: 'exact', path: '/chief-memory-probe', async handler(req, res) {
    const reject = ctx.connection.requestRejection(req)
    if (reject || req.method !== 'POST' || req.headers['x-chief-request'] !== '1') { res.writeHead(reject || 403); res.end(); return }
    const json = (status, value) => { res.writeHead(status, {'content-type': 'application/json'}); res.end(JSON.stringify(value)) }
    try {
      let raw = ''
      for await (const chunk of req) { raw += chunk; if (raw.length > 100_000) throw Error('probe request exceeds limit') }
      const body = JSON.parse(raw || '{}')
      if (body.action === 'hold') hold = body.on === true
      if (body.action === 'release') { hold = false; releaseHeld(); held = new Promise(resolve => { releaseHeld = resolve }) }
      json(200, {fake, hold, last: serial, requests: body.action === 'requests' ? rows.filter(row => row.id > (body.since ?? 0)) : undefined})
    } catch (error) { json(400, {error: String(error)}) }
  }})
}
