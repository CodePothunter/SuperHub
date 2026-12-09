/** Run against a packaged DSH rc.5 with --model provider/model. All workspace records are synthetic. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { acceptanceHost, configureIsolatedCodex, until } from './acceptance-host.mjs'

const {values:{model}} = parseArgs({options:{model:{type:'string'}}})
assert.ok(model && /^[\w.-]+\/[\w.-]+$/.test(model), '请传入实际模型 --model provider/model')
const host = await acceptanceHost({model, probe:'liaison-core-probe.mjs', extraEnv:{CHIEF_ACCEPTANCE_REAL_MODEL:'1'}})
try {
  if (model.startsWith('openai-codex/')) assert.ok(!await configureIsolatedCodex(host), '隔离模型账户不可用')
  await host.start()
  const {scope} = await host.api('/v2/bootstrap')
  const endpoint = path => path + '?scope=' + encodeURIComponent(scope)
  const read = path => host.api(endpoint(path))
  const post = (path, values) => host.api(endpoint(path), {requestId:randomUUID(), scope, ...values})
  async function seedOrder(name, title) {
    const {workspace} = await post('/v2/workspaces', {name})
    const path = '/v2/workspaces/' + workspace.id
    const {order} = await post(path + '/orders', {title, promise:'交回纸样和档案目录'})
    await post(path + '/orders/' + order.id + '/action', {action:'pause'})
    return {path, order}
  }
  async function inspect({path, order}) {
    const board = await read(path)
    const session = await read(path + '/sessions/' + order.sessionId)
    return {status:board.orders.find(row => row.id === order.id).status, closed:session.session.closed}
  }
  const target = await seedOrder('榆木展签', '核对靛蓝旧样')
  const other = await seedOrder('松木展签', '核对绛红旧样')
  const undo = await inspect(target)
  const unrelated = await inspect(other)
  const view = () => read('/chat')
  const sessionId = await until(async () => (await view()).sessionId, '普通网页私聊就绪')
  async function say(text) {
    const requestId = randomUUID()
    const message = {text, mode:'auto', scope, sessionId, requestId, context:{surface:'chat'}}
    const {receipt} = await host.api(endpoint('/chat'), message)
    assert.ok(receipt?.id)
    const reply = await until(async () => {
      const chat = await view()
      const asked = chat.messages.find(row => row.role === 'you' && row.requestId === requestId)
      return !chat.busy && asked && chat.messages.findLast(row => row.role === 'liaison' && row.seq > asked.seq && row.text.trim())
    }, '接口人回复本轮', 240_000)
    const rows = (await host.request('/chief-liaison-core-probe', {action:'records'})).filter(row => row.owner === text)
    console.log('接口人', reply.text.replace(/\s+/g, ' ').slice(0, 260), '·', [...new Set(rows.map(r => r.name))].join('、'))
    return {message, receipt}
  }

  await say('榆木展签那张核对靛蓝旧样的单，现在什么状态？也查一下负责它的是哪个对话。先看看。')
  assert.deepEqual(await inspect(target), undo)
  assert.deepEqual(await inspect(other), unrelated)
  console.log('PASS 普通私聊查询后两张工单和两场会话均保持原状')
  const ended = await say('这张可以收单了，把负责的对话也关闭。')
  assert.deepEqual(await inspect(target), {status:'done', closed:true}, '网页应同时显示工单已完成、负责会话已关闭')
  assert.deepEqual(await inspect(other), unrelated)
  console.log('PASS 无页面预选或额外编号，接口人沿用上述对象完成收单和关闭对话')
  await host.stop()
  await host.start()
  const replay = await host.api(endpoint('/chat'), ended.message)
  assert.equal(replay.receipt.id, ended.receipt.id)
  assert.deepEqual(await inspect(target), {status:'done', closed:true})
  await say('我还想回这个对话讨论纸样，帮我把刚才关闭的对话重新打开，工单保持已完成。')
  assert.deepEqual(await inspect(target), {status:'done', closed:false})
  assert.deepEqual(await inspect(other), unrelated)
  assert.equal((await view()).messages.filter(row => row.requestId === ended.message.requestId && row.role === 'you').length, 1)
  console.log('PASS 重启和重复投递后只有一份回执，恢复会话后工单仍完成，另一工作区原样')
} finally {
  await host.dispose()
}
