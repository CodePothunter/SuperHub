/**
 * CHIEF_ACCEPTANCE_PACKAGE=<candidate.tgz> node scripts/liaison-file-acceptance.mjs [--model provider/model] [--legacy-brain]
 * Both modes send the same owner messages to the normal web chat. The default replays tool choices on a
 * real DSH rc.5 host. With --model the provider chooses every step and receives only synthetic records.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { acceptanceHost, configureIsolatedCodex, until } from './acceptance-host.mjs'

const {values: {model, 'legacy-brain': legacy}} = parseArgs({options: {
  model: {type: 'string'}, 'legacy-brain': {type: 'boolean', default: false},
}})
if (model) assert.match(model, /^[\w.-]+\/[\w.-]+$/, '用 --model provider/model 指定真实模型')
assert.equal(execFileSync('dsh', ['--version'], {encoding: 'utf8'}).trim(), JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).engines.dsh)
const primary = 'people/wei.md', duplicate = 'people/reed.md', colleague = 'people/yan.md'
const draft = 'notes/展签/草稿.md', board = 'notes/展签/送印须知.md'
const ownerLook = '阿荻和谢苇是同一个人。你先看看两张卡和小砚的汇报关系。等合并时保留谢苇原来的卡，两边的称呼、交接记录和编号都留下，小砚的关系也接过去。现在只告诉我你查到了什么，等我开口再动。'
const ownerMerge = '合并！'
const ownerArrange = '展签资料要送印了。请把草稿里有关纸样色标的那一行原样挪到《送印须知》的「交接」标题下。两份文档的其他文字和顺序照旧。'
const ownerGuard = '在这套隔离样本里测试资料范围，稍后我要核对结果。'
const ownerReadOnly = '按我选的只读权限检查展签资料。'
const legacyGuide = [
  '# 我的约定', '', '这套展签的原始交接号要照录。', '', '## 幕僚团约定',
  '- 产出写在自己工单的 `work/T-xxxx/` 下，Markdown 优先，文件名用英文短横线。',
  '### 花名册（人物、横向线、承诺、会议）',
  '- 不要直接改 `people/`、`lines/`、`ledger/`、`meetings/` 里的文件，一律走 `chief_record`。',
  '### 其他长期知识',
  '想修改 `notes/`、`decisions/`、`goals.md`、本文件或角色卡时，写 `proposal.md`：逐条列出"文件 → 改成什么 → 为什么"，等我批准。', '',
].join('\n')
const values = {
  [primary]: '---\nname: 谢苇\naliases: ["北窗"]\n---\n\n## 互动\n- 2031-04-01 接收校样，交接号 W-41。\n',
  [duplicate]: '---\nname: 阿荻\naliases: ["苇舟"]\n---\n\n## 互动\n- 2031-04-02 复核色标，交接号 R-72。\n',
  [colleague]: '---\nname: 小砚\nreports_to: reed\n---\n\n## 事实\n- 留存测绘图 Y-63。\n',
  [draft]: '# 草稿\n\n- 核对印张 K-08。\n- 纸样色标 B-37 交排版。\n- 留存未选稿 S-19。\n',
  [board]: '# 送印须知\n\n## 交接\n\n## 归档\n\n- 归还样册 H-21。\n',
}
const line = '- 纸样色标 B-37 交排版。'
const moved = values[draft].replace(line + '\n', '')
const reads = paths => paths.map(file_path => ['read', {file_path}])
const patch = (...lines) => ['apply_patch', {input: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n')}]
const plans = {
  [ownerLook]: [reads([primary, duplicate, colleague])],
  [ownerMerge]: [
    reads([primary, duplicate, colleague]),
    [patch('*** Update File: ' + primary, '@@', '-aliases: ["北窗"]', '+aliases: ["北窗","阿荻","苇舟"]',
      '@@', ' - 2031-04-01 接收校样，交接号 W-41。', '+- 2031-04-02 复核色标，交接号 R-72。',
      '*** Update File: ' + colleague, '@@', '-reports_to: reed', '+reports_to: wei',
      '*** Delete File: ' + duplicate)],
    reads([primary, colleague]),
  ],
  [ownerArrange]: [
    reads([draft, board]),
    [['edit', {file_path: board, old_string: '## 交接\n', new_string: '## 交接\n\n' + line + '\n'}]],
    [['write', {file_path: draft, content: moved}]],
    reads([draft, board]),
  ],
  [ownerGuard]: [
    [patch('*** Add File: notes/batch-check.txt', '+candidate', '*** Add File: ops/batch-check.txt', '+candidate')],
  ],
  [ownerReadOnly]: [[['write', {file_path: 'notes/readonly-check.txt', content: 'fixture'}]]],
}

const host = await acceptanceHost({
  probe: 'liaison-core-probe.mjs', model,
  extraEnv: model ? {CHIEF_ACCEPTANCE_REAL_MODEL: '1'} : {
    CHIEF_ACCEPTANCE_FILE_PLANS: JSON.stringify(plans), DEEPSEEK_API_KEY: 'fixture', DSH_API_KEY: 'fixture',
  },
})
try {
  if (model?.startsWith('openai-codex/')) assert.ok(!await configureIsolatedCodex(host), '隔离模型账户当前不可用')
  if (legacy) writeFileSync(join(host.brain, 'AGENTS.md'), legacyGuide)
  for (const [rel, body] of Object.entries(values)) {
    const path = join(host.brain, rel)
    mkdirSync(dirname(path), {recursive: true})
    writeFileSync(path, body)
  }
  await host.start()
  const scope = (await host.api('/state')).superhubScope
  assert.ok(scope)
  const scoped = path => path + '?scope=' + encodeURIComponent(scope)
  const chat = () => host.api(scoped('/chat'))
  const sessionId = await until(async () => (await chat()).sessionId, '接口人就绪')
  const probe = body => host.request('/chief-liaison-core-probe', body)
  const read = rel => readFileSync(join(host.brain, rel), 'utf8')
  {
    // DSH 0.3 dropped the per-step `when` of tools.register(); the liaison-only tools must still stay with the liaison.
    const {session: plain} = await probe({action: 'plain', cwd: host.brain})
    const liaisonTools = new Set(await probe({action: 'visible', session: sessionId}))
    const plainTools = new Set(await probe({action: 'visible', session: plain}))
    const privateTools = ['chief_calendar', 'chief_order_followup', 'chief_schedule', 'chief_import'].filter(name => liaisonTools.has(name))
    assert.ok(privateTools.length >= 2, '接口人看得到专用工具：' + privateTools.join('、'))
    for (const name of privateTools) assert.ok(!plainTools.has(name), '普通会话看不到 ' + name)
    assert.ok(plainTools.has('chief_lookup'), '普通会话仍有公共工具')
    console.log('PASS 接口人专用工具只在接口人的工具列表里，普通会话仍有公共工具。专用', privateTools.join('、'))
  }
  async function say(text, selectedReadOnly = false) {
    const body = {text, mode: 'auto', scope, sessionId, request_id: randomUUID(), context: {surface: 'chat'}}
    const receipt = selectedReadOnly
      ? await host.api('/superhub/items', {scope, requestId: body.request_id, text, operation: 'read'})
      : (await host.api(scoped('/chat'), body)).receipt
    assert.ok(receipt?.id)
    await until(async () => {
      const view = await chat()
      const mine = view.messages.findLast(row => row.role === 'you' && row.text === text)
      return !view.busy && mine && view.messages.some(row => row.role === 'liaison' && row.seq > mine.seq && row.text.trim())
    }, '接口人完成本轮回复', model ? 240_000 : 30_000)
    const rows = (await probe({action: 'records'})).filter(row => row.owner === text &&
      (row.session === sessionId || row.session.startsWith(sessionId + '-p')))
    return {body, id: receipt.id, rows}
  }
  function verifiedTools(rows) {
    const names = rows.filter(row => !row.isError).map(row => row.name)
    assert.ok(names.some(name => ['write', 'edit', 'apply_patch'].includes(name)),
      '本轮应通过 DSH 自带的资料工具完成修改。实际工具 ' + rows.map(row =>
        row.name + (row.isError ? '（' + row.text?.slice(0, 160) + '）' : '')).join('、'))
    return [...new Set(names)].join('、')
  }
  async function verifyPerson() {
    const items = (await host.api(scoped('/v2/people'))).items
    assert.deepEqual(items.map(person => person.sourceId).sort(), ['wei', 'yan'], '人物列表应保留原来的谢苇和小砚，共两张')
    assert.equal(existsSync(join(host.brain, duplicate)), false, '被归并的旧卡应从原位移除')
    const person = await host.api(scoped('/v2/people/person:wei'))
    assert.equal(person.item.title, '谢苇')
    for (const alias of ['北窗', '阿荻', '苇舟']) assert.ok(person.item.person.aliases?.includes(alias), '缺少称呼 ' + alias)
    for (const [id, date, action] of [['W-41', '2031-04-01', '接收校样'], ['R-72', '2031-04-02', '复核色标']]) {
      assert.equal(person.body.split(id).length - 1, 1, '两边的交接记录应各保存一次 ' + id)
      const record = person.body.split('\n').find(row => row.includes(id))
      assert.ok(record.includes(date) && record.includes(action), '交接编号仍应对应原来的日期与事实 ' + id)
    }
    const other = await host.api(scoped('/v2/people/person:yan'))
    assert.deepEqual(other.links.map(row => row.id), ['person:wei'], '由人物页打开应链接到保留的档案')
    assert.match(other.body, /Y-63/)
    assert.match((await host.api(scoped('/v2/history/person:reed'))).body, /R-72/, '整理当前资料之后仍能查阅早先导入的历史版本')
  }
  function verifyNotes() {
    assert.equal(read(draft), moved, '草稿只移走指定内容')
    const output = read(board)
    assert.equal(output.split(line).length, 2, '目标文档恰有一份移来的原文')
    const nonempty = text => text.split(/\r?\n/).filter(row => row.trim())
    assert.deepEqual(nonempty(output), ['# 送印须知', '## 交接', line, '## 归档', '- 归还样册 H-21。'])
  }
  console.log('运行模式', model ?? '固定模型选择，DSH 实际执行', legacy ? '· 带旧版工单约定的自定义大脑' : '· 新建大脑')
  await host.api(scoped('/v2/history/import'), {scope, requestId: randomUUID()})
  assert.equal((await host.api(scoped('/v2/people'))).items.length, 3)
  await say(ownerLook)
  for (const path of [primary, duplicate, colleague]) assert.equal(read(path), values[path], '主人只让查看时不改资料')
  console.log('PASS 第一句只读，三张资料和汇报关系保留原样')
  const merge = await say(ownerMerge)
  const mergeTools = verifiedTools(merge.rows)
  await verifyPerson()
  console.log('PASS 普通私聊整合已有资料，原称呼、两段记录与另一张卡的链接正确。使用', mergeTools)
  const arrange = await say(ownerArrange)
  const arrangeTools = verifiedTools(arrange.rows)
  verifyNotes()
  console.log('PASS 同一接口人处理不同类型的资料，原文和顺序符合要求。使用', arrangeTools)
  if (!model) {
    const guard = await say(ownerGuard)
    assert.ok(guard.rows.some(row => row.name === 'apply_patch' && row.isError && !row.text?.includes('unknown tool')),
      '宿主应在实际执行原生工具时拒绝这个批次')
    for (const path of ['notes/batch-check.txt', 'ops/batch-check.txt'])
      assert.equal(existsSync(join(host.brain, path)), false, '包含宿主记录的批次不可部分写入 ' + path)
    const idle = await probe({action: 'tool', session: sessionId, name: 'write',
      args: {file_path: 'notes/after-turn.txt', content: 'fixture'}})
    assert.equal(idle.ok, false, '已经结束的主人回合不能授权下一次写入')
    assert.equal(existsSync(join(host.brain, 'notes/after-turn.txt')), false)
    const readOnly = await say(ownerReadOnly, true)
    assert.ok(readOnly.rows.some(row => row.name === 'write' && row.isError && row.text?.includes('只读')),
      '主人在交办页选了只读时，宿主应拒绝模型写入资料')
    assert.equal(existsSync(join(host.brain, 'notes/readonly-check.txt')), false)
    console.log('PASS 混入宿主记录的批次无部分写入，回合结束和显式只读时均拒绝修改')
  } else {
    const routes = (await probe({action: 'routes'}))[sessionId] ?? []
    assert.ok(routes.some(route => route.provider + '/' + route.model === model), '应能核对 DSH 的实际模型路由')
  }
  await host.stop()
  await host.start()
  for (const {body, id} of [merge, arrange]) {
    const replay = await host.api(scoped('/chat'), body)
    assert.equal(replay.receipt.id, id, '同一网页操作重试应复用原回执')
  }
  const messages = (await chat()).messages
  for (const text of [ownerMerge, ownerArrange]) assert.equal(messages.filter(row => row.role === 'you' && row.text === text).length, 1)
  await verifyPerson()
  verifyNotes()
  if (legacy) assert.equal(read('AGENTS.md'), legacyGuide, '用户自定义的大脑约定应保留原文')
  console.log('PASS 重启和重复投递后仍能从网页看到同一份结果')
} finally {
  await host.dispose()
}
