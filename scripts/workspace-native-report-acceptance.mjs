/** Run the packaged candidate in rc.5. A deterministic model drives real present and spawn calls. */
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {copyFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

export const inject = ['llm']
const promise = '请提交报告.md，必须配图，请另两位成员独立核实。'
const body = '# 隔离技术报告\n12 个请求中有 3 个超时。\n![图](图.png)'

export function apply(ctx) {
  ctx.on('llm/stream', request => reply(request))
}

function answer({messages, sessionId, tools}) {
  const text = messages.flatMap(row => row.content ?? []).map(part => part.text ?? '').join('\n')
  if (sessionId?.startsWith('chief-workspace-check-') || text.includes('只根据以下材料独立核查')) {
    assert.equal(tools?.length ?? 0, 0)
    assert.ok(text.includes('12 个请求'))
    assert.ok(!text.includes('PRIVATE-CONTROL'))
    assert.doesNotMatch(text,/技术核查 A|数据核查 B|父会话自评/)
    return JSON.stringify({verdict:'pass',falsifier:'数字没有来源',quote:'12 个请求中有 3 个超时。',
      observation:text.includes('核查技术结论') ? '技术核查 A' : '数据核查 B'})
  }
  if (text.includes('"本轮成果"')) return JSON.stringify({verdict:'pass', message:'资料已齐。', gaps:[]})
  if (text.includes('"turn":"member"')) return JSON.stringify({kind:'deliver', final:true, text:'交付技术报告。'})
  if (text.includes('你（研究员）')) {
    if (messages.some(row => row.role === 'tool' && row.toolCallId === 'fixture-present')) return '工单回报\n[报告](报告.md)\n父会话自评：完全正确。'
    process.env.CHIEF_WORKSPACE_CHECKS = readFileSync(join(process.env.DSH_HOME,'report-workspace'),'utf8')
    if (!messages.some(row => row.role === 'tool' && row.toolCallId === 'fixture-write')) {
      return {type:'tool-call', id:'fixture-write', name:'write', arguments:JSON.stringify({file_path:'报告.md',content:body})}
    }
    return {type:'tool-call', id:'fixture-present', name:'present', arguments:JSON.stringify({files:[{path:'报告.md'}]})}
  }
  return '收到。'
}
async function* reply(request) {
  const response = answer(request)
  const block = typeof response === 'string' ? {type:'text',text:response} : response
  yield {type:'block-start', index:0, blockType:block.type}
  if (block.type === 'text') yield {type:'text-delta', index:0, text:block.text}
  else yield {type:'tool-call-delta', index:0, id:block.id, name:block.name, argumentsDelta:block.arguments}
  yield {type:'block-end', index:0, block}
  yield {type:'finish', reason:{kind:block.type === 'text' ? 'stop' : 'tool-calls'}}
}

async function run() {
  const {acceptanceHost, until} = await import('./acceptance-host.mjs')
  const host = await acceptanceHost({startupTimeout:90_000, probe:'workspace-native-report-acceptance.mjs'})
  try {
    await host.start()
    const {scope} = await host.api('/v2/bootstrap')
    const api = (path, data) => host.api('/v2' + path + '?' + new URLSearchParams({scope}), data && {requestId:randomUUID(), ...data})
    const {workspace} = await api('/workspaces',{name:'报告核查', goal:'只读授权材料'})
    const base = '/workspaces/' + workspace.id
    writeFileSync(join(host.home,'report-workspace'), workspace.id)
    await api(base + '/staff',{action:'join', staffId:'researcher', duty:'写作'})
    const directory = join(host.work,'reports')
    mkdirSync(directory)
    writeFileSync(join(directory,'其他工单.md'), 'PRIVATE-CONTROL')
    copyFileSync(new URL('../screenshots/superhub/today.png', import.meta.url), join(directory,'图.png'))
    // The synthetic owner explicitly allows ordinary file edits in this disposable directory.
    // Unspecified project permissions stay read-only, including on the first turn.
    const {order} = await api(base + '/orders',{title:'技术分析', staffId:'researcher', promise, directory, permission:'ask'})
    const reports = async () => (await api('/notices')).items.filter(row => row.orderId === order.id && row.kind === 'report')
    const report = await until(async () => (await reports())[0], '带图终稿', 60_000).catch(async error => {
      console.error((await api(base + '/sessions/' + order.sessionId)).messages.map(m => m.text))
      throw error
    })
    const detail = await api('/notices/' + report.id)
    assert.equal(report.attachments.length, 1)
    const [file] = report.attachments
    for (const marker of ['改动事件 #','声明 #','fixture-present','技术核查 A','数据核查 B','共同误判风险','图片内容',file.version]) assert.ok(detail.text.includes(marker),detail.text)
    writeFileSync(join(directory,'报告.md'),'覆盖后的文件')
    await host.stop(true)
    await host.start()
    assert.deepEqual((await reports()).map(row => row.id),[report.id])
    assert.equal((await api('/notices/' + report.id)).text,detail.text)
    const {attachment} = await api('/notices/' + report.id + '/attachments/' + file.id)
    assert.equal(attachment.content,body)
    assert.equal(attachment.media.length,1)
    console.log('PASS 真实 DSH 文件声明、两个无工具子会话、唯一终稿、重启和源文件覆盖后归档仍可读')
  } finally { await host.dispose() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await run()
