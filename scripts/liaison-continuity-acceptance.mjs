/**
 * Replays the owner's Dec 9 homepage blog conversation through SuperHub and a real DSH rc.5 host.
 * Only the exact owner messages in this incident are read from the archive. Report stores hashes,
 * route metadata and IDs. Article text, personal memory, and model responses are absent from it.
 *
 * CHIEF_ACCEPTANCE_BASE=/tmp/chief-continuity-homes CHIEF_ACCEPTANCE_PACKAGE=/path/to/candidate.tgz \
 *   node scripts/liaison-continuity-acceptance.mjs --model openai-codex/gpt-6.2-sol --liaison-effort high \
 *   --quick-model openai-codex/gpt-6.1-terra --quick-effort low [--baseline] [--evidence /tmp/run.json]
 * Use --check-inputs to verify the exact inputs and print digests without booting a host or invoking any model.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { zstdDecompressSync } from 'node:zlib'
import { acceptanceHost, configureIsolatedCodex, delay, until } from './acceptance-host.mjs'

const {values: options} = parseArgs({ options: {
  model: {type:'string'}, 'liaison-effort': {type:'string'}, 'quick-model': {type:'string'}, 'quick-effort': {type:'string'},
  source: {type:'string', multiple:true}, baseline: {type:'boolean'}, 'check-inputs': {type:'boolean'}, evidence: {type:'string'},
} })
const sha256 = text => createHash('sha256').update(text).digest('hex')
const digest = text => sha256(text.trim())
const sourceDir = join(homedir(), 'workspace/dsh/home/sessions/--home-ubuntu-workspace-brain--')
const date = '2026-12-09'
const start = Date.parse(date + 'T20:18:00+08:00')
const end = Date.parse(date + 'T20:25:00+08:00')
const labels = ['文章与分析请求', '点名谋士写技术博客', '授权给他', '缩小到用过的记忆', '点名谋士', '再指回写博客']
// Digests pin the six exact messages the owner approved for replay, including whitespace in the archive.
const expectedInputs = [
  'ddf12f786ad55f64861f9ba2a12ca284e676d49e162de0d710668acbb10e6942',
  'f70bd0f24fe517668f83c899b55e11a4534c461f01b245074a3cb1e1140fdc4f',
  '9a2d42c3951d158913689b047f4e5531caebd5044f4700c82a476cffebf1b496',
  '715dbda81416a37447147c310b5d9de593fc80d153af597bee45a1c8463df5f0',
  '545fa97c7e0c0df443e1da6898194523dbcafae9e52bb5f6456679b4eac428dc',
  'f305610eeb6f23d5ee37c4579caa30984dec88d2e61ce27affe65e6635887e85',
]

function originalOwnerTurns() {
  const sources = options.source ?? readdirSync(sourceDir, {withFileTypes:true})
    .filter(entry => entry.isDirectory() && /^chief-liaison-.+-p[45]$/.test(entry.name))
    .map(entry => join(sourceDir, entry.name, 'session.v4.jsonl.zstd'))
  const selected = []
  for (const archive of sources) {
    const lines = zstdDecompressSync(readFileSync(archive), {maxOutputLength:16 * 1024 * 1024}).toString('utf8').split('\n')
    for (const line of lines) {
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) } catch { throw Error('DSH 原生会话归档无法读取') }
      if (event.type !== 'user/message' || event.data?.source?.kind !== 'user' || event.time < start || event.time >= end) continue
      const text = event.data.content?.filter(block => block.type === 'text').map(block => block.text).join('\n\n')
      if (text) selected.push({time:event.time, text})
    }
  }
  selected.sort((a, b) => a.time - b.time)
  assert.equal(selected.length, labels.length, '原对话范围应只含这六条主人发言')
  return selected.map(({time, text}, index) => {
    assert.equal(sha256(text), expectedInputs[index], `原对话第 ${index + 1} 条不匹配预期来源`)
    return {label:labels[index], time, text, digest:digest(text)}
  })
}

const original = originalOwnerTurns()
const inputs = original.map(({label, time, text}) => ({label, time, sha256:sha256(text)}))
if (options['check-inputs']) console.log(JSON.stringify(inputs, null, 2))
else await evaluate()

async function evaluate() {
  const model = options.model
  const quickModel = options['quick-model']
  const quickEffort = options['quick-effort']
  for (const value of [model, quickModel]) assert.ok(value && /^[\w.-]+\/[\w.-]+$/.test(value), '指定接口人和快速判断的 provider/model')
  const dsh = execFileSync('dsh', ['--version'], {encoding:'utf8'}).trim()
  assert.equal(dsh, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).engines.dsh)
  assert.notEqual(process.env.CHIEF_ACCEPTANCE_OWNER_HOMES, '1', '原对话回放需要隔离的工具目录')
  const candidate = process.env.CHIEF_ACCEPTANCE_PACKAGE
  assert.ok(candidate, '请指定待安装的发布包')
  process.env.CHIEF_ACCEPTANCE_BASE ??= join(tmpdir(), 'chief-continuity-homes')
  const marker = 'CT-' + randomUUID()
  const evidence = {dsh, inputs, model, quickModel, quickEffort, packageSha256:sha256(readFileSync(candidate)),
    baseline:!!options.baseline, turns:[], checks:[], readRetries:{}}
  const host = await acceptanceHost({model, probe:'liaison-continuity-probe.mjs', extraEnv:{CHIEF_CONTINUITY_MEMORY_MARKER:marker}})
  const fail = detail => { evidence.checks.push({pass:false, detail}); throw Error(detail) }
  const check = (condition, detail) => { if (!condition) fail(detail); evidence.checks.push({pass:true, detail}); console.log('PASS', detail) }
  const observe = (condition, detail) => {
    evidence.checks.push({pass:!!condition, detail})
    console.log(condition ? 'PASS' : 'FAIL', detail)
  }
  function markRetry(reason) { evidence.readRetries[reason] = (evidence.readRetries[reason] ?? 0) + 1 }
  // Retry transient reads of this disposable host. A response without the named projection never counts as evidence.
  function projection(path, predicate, name) {
    return until(async () => {
      let response
      try { response = await host.request(path, undefined, {raw:true}) }
      catch (error) {
        if (error?.name !== 'TimeoutError' && !(error instanceof TypeError)) throw error
        markRetry(error.name)
        return
      }
      if (!response.ok) {
        if (response.status < 500 && response.status !== 429) throw Object.assign(Error(`${name}: HTTP ${response.status}`), {status:response.status})
        markRetry(`HTTP ${response.status}`)
        return
      }
      const result = await response.json().catch(() => null)
      if (predicate(result)) return result
      markRetry(result === null ? 'invalid JSON' : 'missing projection')
    }, '网页读回 · ' + name, 55_000)
  }
  const probe = () => projection('/chief-continuity-probe', Array.isArray, '模型观测')
  try {
    if ([model, quickModel].some(value => value.startsWith('openai-codex/'))) {
      const problem = await configureIsolatedCodex(host)
      assert.ok(!problem, problem)
    }
    await host.start()
    const settings = {backgroundModels:{quick:{model:quickModel, ...(quickEffort && {effort:quickEffort})}}}
    if (options['liaison-effort']) Object.assign(settings, {liaisonModel:model, liaisonReasoningEffort:options['liaison-effort']})
    await host.api('/settings', settings)
    const {scope} = await host.api('/v2/bootstrap')
    assert.ok(scope)
    const scoped = path => path + (path.includes('?') ? '&' : '?') + 'scope=' + encodeURIComponent(scope)
    const read = path => projection('/chief/api' + scoped(path), row => row?.scope === scope, path)
    const post = (path, values) => host.api(scoped(path), {scope, requestId:randomUUID(), ...values})
    const view = () => projection('/chief/api' + scoped('/chat?limit=24'), data => Array.isArray(data?.messages), '主页对话')
    const sessionId = await until(async () => (await view()).sessionId, '主页接口人会话就绪')
    const adviser = (await host.api('/state')).staff.find(staff => staff.id === 'strategist')
    assert.equal(adviser?.name, '谋士')
    assert.equal(adviser.executor, 'dsh')
    const liaison = row => row.session === sessionId || row.session?.startsWith(sessionId + '-')

    // The owner's personal workspace already had the strategist. Set up that starting state in the disposable brain.
    const {workspace: personal} = await post('/v2/workspaces', {name:'我的交办'})
    await post(`/v2/workspaces/${personal.id}/staff`, {action:'join', staffId:adviser.id})
    await host.stop()
    const boardDir = join(host.brain, 'ops/superhub-v2')
    const [boardFile, ...others] = readdirSync(boardDir).filter(name => name.endsWith('.json'))
    assert.ok(boardFile && !others.length, '隔离脑应只有一套工作区数据')
    const boardPath = join(boardDir, boardFile)
    const board = JSON.parse(readFileSync(boardPath, 'utf8'))
    assert.ok(board.workspaces.some(row => row.id === personal.id))
    writeFileSync(boardPath, JSON.stringify({...board, personalWorkspaceId:personal.id}), {mode:0o600})
    await host.start()
    check((await read('/v2/workspaces')).personalWorkspaceId === personal.id
      && (await read(`/v2/workspaces/${personal.id}/staff`)).members.some(member => member.id === adviser.id),
    '复用现场前提，隔离个人工作区已有谋士且主页未选择工作区')

    async function orders() {
      const list = (await read('/v2/workspaces')).workspaces
      return (await Promise.all(list.map(space => read('/v2/workspaces/' + encodeURIComponent(space.id)))))
        .flatMap(board => board.orders ?? [])
    }

    async function send(input) {
      const before = (await probe()).length
      const requestId = randomUUID()
      const body = {text:input.text, mode:'auto', scope, sessionId, request_id:requestId, context:{surface:'today'}}
      const {receipt} = await host.api(scoped('/chat'), body)
      assert.ok(receipt?.id, `缺少正常网页回执（${input.label}）`)
      return {requestId, body, receipt:receipt.id, input, before}
    }

    async function settle(item) {
      const reply = await until(async () => {
        await delay(600)
        const chat = await view()
        const ask = chat.messages.find(row => row.role === 'you' && row.requestId === item.requestId)
        return !chat.busy && ask && chat.messages.findLast(row => row.role === 'liaison' && row.seq > ask.seq && row.text.trim())
      }, '接口人完成当前回合 · ' + item.input.label, 240_000)
      const records = (await probe()).slice(item.before)
      const latest = records.filter(row => liaison(row) && row.owner === item.input.digest).at(-1)
      const quick = records.filter(row => row.quick).map(({model, effort, decision, durationMs}) => ({model, effort, decision, durationMs}))
      const result = {label:item.input.label, receipt:item.receipt, requestId:item.requestId,
        session:latest?.session ?? null, quick, responseDigest:digest(reply.text), responseLength:reply.text.length}
      evidence.turns.push(result)
      console.log(`完成「${result.label}」 · ${result.session ?? '未观测到关联的原生请求'}`)
      return result
    }

    const {item: privateFact} = await post('/v2/memory', {action:'remember', kind:'self', text:`我用「桨叶印样」作私人日记的书签，代号 ${marker}。`})
    assert.ok(privateFact?.factId && privateFact.readers?.liaison)
    const opening = '你记得我的「桨叶印样」私人日记书签吗？只看看有没有，别建工单或把这条发给别人。'
    await settle(await send({label:'载入隔离的个人记忆', text:opening, digest:digest(opening)}))
    check((await probe()).some(row => liaison(row) && row.memory), '原对话前接口人已在自己的上下文载入一条隔离个人记忆')
    const existing = new Set((await orders()).map(row => row.id))
    const analysis = await settle(await send(original[0]))
    const assignment = await send(original[1])
    const assigned = await settle(assignment)
    const authorization = await send(original[2])
    // The next line was originally a second owner message within the same reply. Give the first a chance to enter.
    await delay(Math.min(1000, original[3].time - original[2].time))
    const limited = await send(original[3])
    const authorized = await settle(authorization)
    const resumed = [await settle(limited)]
    for (const input of original.slice(4)) resumed.push(await settle(await send(input)))
    const fresh = (await orders()).filter(row => !existing.has(row.id))
    evidence.orders = fresh.map(({id, workspaceId, sessionId, staffId, owner, status}) => ({id, workspaceId, sessionId, staffId, owner, status}))
    evidence.routes = (await probe()).filter(row => row.quick || row.owner || row.memory || row.strategist)
    if (options.baseline) {
      evidence.rotationReproduced = !!assigned.session && !!authorized.session && assigned.session !== authorized.session
      console.log(evidence.rotationReproduced ? '此次基线重现自动换段' : '此次基线的模型未走触发换段的回退路径')
      check(!fresh.some(order => order.staffId === adviser.id), '发布版真实模型回放依旧没有将博客交给点名的谋士')
      return
    }
    observe(!!analysis.session && assigned.session === analysis.session && authorized.session === assigned.session && resumed.every(turn => turn.session === assigned.session),
      '派单和后续补充沿用分析所在的原生会话')
    const decisions = [assigned, authorized, ...resumed].flatMap(turn => turn.quick)
    observe(decisions.length >= 3 && decisions.every(row => row.model === quickModel && (!quickEffort || row.effort === quickEffort)),
      '续聊的判断实际调用了所配置的快速模型和思考深度')
    observe(assigned.quick.some(row => row.decision === 'continue') && authorized.quick.some(row => row.decision === 'continue'),
      '快速判断实际返回续聊，覆盖点名委托和补充授权两个关键回合')
    const withOrigins = await Promise.all(fresh.map(async order => {
      const path = '/v2/workspaces/' + encodeURIComponent(order.workspaceId)
      const detail = await read(path + '/delegations/' + encodeURIComponent(order.id) + '/original')
      const source = detail.original?.text ? digest(detail.original.text) : null
      return {order, ownerInput:original.find(row => row.digest === source)?.label ?? null, complete:detail.original?.complete === true}
    }))
    evidence.orders = evidence.orders.map(order => ({...order, origin:withOrigins.find(row => row.order.id === order.id)?.ownerInput}))
    const blog = withOrigins.filter(row => row.ownerInput === assignment.input.label)
    observe(fresh.length === 1, '除博客委托外没有副产其他工单，也没有重复创建')
    check(blog.length === 1 && blog[0].order.staffId === adviser.id, '原始写作委托唯一地指派给谋士')
    observe(blog[0].complete, '工单保留原始写作委托的逐字来源')
    const {order} = blog[0]
    const path = '/v2/workspaces/' + encodeURIComponent(order.workspaceId)
    const orderPath = path + '/delegations/' + encodeURIComponent(order.id)
    const sessionPath = path + '/sessions/' + encodeURIComponent(order.sessionId)
    // The output index uses the per-conversation speaker ID projected in the same public roster.
    const group = (await read(sessionPath)).group
    const speaker = group?.members.find(member => member.id === adviser.id)?.speakerId
    check(!!speaker, '从负责会话的公开名册核对谋士的发言身份')
    const resultLabel = '谋士的交付版本可从成果页读回，是有正文和分节的博客'
    const delivered = await until(async () => {
      await delay(600)
      const outputs = (await read(path + '/outputs')).outputs
      for (const row of outputs ?? []) {
        if (!row.orders?.some(ref => ref.id === order.id) || !row.deliveredBy?.some(staff => staff.id === speaker)) continue
        const {attachment,traceId,messageId} = row
        if (!traceId || !messageId || !attachment.version) continue
        const params = new URLSearchParams({trace:traceId, message:messageId, version:attachment.version})
        const document = (await read(`${orderPath}/outputs/${encodeURIComponent(attachment.id)}?${params}`)).attachment
        if (document?.format === 'markdown') return {row, document}
      }
    }, '谋士发布技术博客 Markdown 到工单成果', 240_000).catch(error => {
      evidence.deliveryProblem = error.status ? `成果 API ${error.status}` : error.message.startsWith('等待超时') ? error.message : '成果读取异常'
      return undefined
    })
    const article = delivered?.document?.content ?? ''
    const headings = article.split('\n').filter(line => /^#{1,6}\s+\S/.test(line)).length
    if (delivered) evidence.delivered = {order:order.id, key:delivered.row.key, sha256:digest(article), headings, length:article.length,
      diagram:delivered.document.media?.length > 0 || /```(?:mermaid|graphviz)|!\[.*\]\(/i.test(article)}
    observe(article.length >= 400 && headings >= 2 && /Agent|Harness/i.test(article), resultLabel)
    const routes = await probe()
    evidence.routes = routes.filter(row => row.quick || row.owner || row.memory || row.strategist)
    observe(routes.some(row => row.strategist && row.articleCues >= 2), '实际发给谋士的模型上下文包含原分析任务的主题和具体线索')
    observe(!JSON.stringify(await read(sessionPath)).includes(marker)
      && !article.includes(marker)
      && !routes.some(row => !row.quick && !liaison(row) && row.memory), '负责人和工单会话都未收到无关的私人书签')
    const after = (await read('/v2/memory')).items.find(row => row.factId === privateFact.factId)
    observe(!!after && after.workspaceId === privateFact.workspaceId && JSON.stringify(after.readers) === JSON.stringify(privateFact.readers),
      '后续授权没有给无关私人书签增加接收人')

    await host.stop()
    await host.start()
    const replay = await host.api(scoped('/chat'), assignment.body)
    observe(replay.receipt?.id === assignment.receipt && (await orders()).filter(row => !existing.has(row.id)).length === fresh.length
      && (await view()).messages.filter(row => row.role === 'you' && row.requestId === assignment.requestId).length === 1,
    '重启并重投委托后，网页仍显示原回执和同一张工单')
    const failed = evidence.checks.filter(row => !row.pass)
    if (failed.length) throw Error('原对话有未通过的验收项：' + failed.map(row => row.detail).join('、'))
  } finally {
    try {
      if (options.evidence) writeFileSync(options.evidence, JSON.stringify(evidence, null, 2) + '\n', {mode:0o600})
    } finally { await host.dispose() }
  }
}
