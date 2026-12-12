/** Packaged DSH regression. Run with CHIEF_ACCEPTANCE_PACKAGE pointing at the candidate .tgz. */
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

export const inject = ['llm']
export function apply(ctx) {
  ctx.on('llm/stream', request => reply(request))
}

async function* reply({messages}) {
  const prompt = messages.filter(row => row.role === 'user')
    .map(row => row.content.filter(block => block.type === 'text').map(block => block.text).join('\n'))
    .findLast(text => text.startsWith('{"turn":') || text.includes('群成员：')) ?? ''
  let text = '收到。'
  if (prompt.startsWith('{"turn":')) {
    const {turn, source} = JSON.parse(prompt)
    text = JSON.stringify(turn === 'member' ? {kind:'deliver', final:true, text:source.text} : {kind:'none'})
  } else if (prompt.includes('你（研究员）')) {
    text = prompt.includes('补入本月数据') ? '第二稿，含本月数据。' : '第一稿，仅含上月数据。'
  }
  yield {type:'block-start', index:0, blockType:'text'}
  yield {type:'text-delta', index:0, text}
  yield {type:'block-end', index:0, block:{type:'text', text}}
  yield {type:'finish', reason:{kind:'stop'}}
}

async function run() {
  const {acceptanceHost, until} = await import('./acceptance-host.mjs')
  const host = await acceptanceHost({probe:'workspace-revision-acceptance.mjs'})
  try {
    await host.start()
    const {scope} = await host.api('/v2/bootstrap')
    const api = (path, body) => host.api('/v2/' + path + '?' + new URLSearchParams({scope}),
      body && {requestId:randomUUID(), ...body})
    const {workspace} = await api('workspaces', {name:'交付版本', goal:'核对修订流程'})
    const base = 'workspaces/' + workspace.id
    await api(base + '/staff', {action:'join', staffId:'researcher', duty:'整理数据'})
    const {order} = await api(base + '/orders', {title:'数据简报', promise:'提供简报正文', staffId:'researcher'})
    const results = async () => (await api('notices')).items.filter(row => row.orderId === order.id)
    const first = await until(async () => (await results())[0], '首次交付')
    const path = base + '/sessions/' + order.sessionId + '/messages'
    const request = {requestId:randomUUID(), text:'@研究员 请重新修订，补入本月数据并再次交给我', workOrderId:order.id}
    const posted = await api(path, request)
    assert.equal((await api(path, request)).messageId, posted.messageId)
    const second = await until(async () => (await results()).find(row => row.delivery === 2), '重交第二版')
    assert.equal(second.previous, first.id)
    await host.stop(true)
    await host.start()
    assert.equal((await api(path, request)).messageId, posted.messageId)
    const rows = await results()
    assert.deepEqual(rows.map(row => row.id), [second.id, first.id])
    assert.equal(rows[1].supersededBy, second.id)
    assert.match((await api('notices/' + first.id)).text, /第一稿/)
    assert.match((await api('notices/' + second.id)).text, /第二稿/)
    console.log('PASS 群内要求重交生成唯一第二版，重试与重启后保留两版原文')
  } finally {
    await host.dispose()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await run()
