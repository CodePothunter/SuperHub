/** Exercise the published text independently of the member's evidence, against a real packaged DSH Web host. */
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const oldRate = '超时率为 7%。'
const newRate = '超时率为 8%。'
const draft = '共抽查了 100 个请求。' + oldRate + '建议优先排查网络延迟，再检查服务端耗时。'
const report = '工单回报\n[报告](报告.md)'
const pair = report + ' [摘要](摘要.md)'
const textEdit = {first:oldRate,words:'请修改正文，把超时率从7%改为8%。',reply:newRate,quote:true}
const fileEdit = {first:report,words:'请修改报告.md，把超时率从7%改为8%。',reply:report,updated:true,final:newRate}
const shorten = {first:draft,words:'请精简正文。'}
const reduce = {first:pair,reply:report,words:'取消摘要.md，请重新提交报告.md。'}
const cases = [
  {...textEdit,name:'群聊引用正确但终稿仍为旧值',final:oldRate,blocked:true},
  {...textEdit,name:'成果页引用正确但终稿仍为旧值',page:true,final:oldRate,blocked:true},
  {...fileEdit,name:'文件已改但终稿仍为旧值',final:oldRate,blocked:true},
  {...shorten,name:'当前进度百分比',reply:'当前进度 30%。',blocked:true},
  {...shorten,name:'已完成部分与待处理部分',reply:'进度：已完成 80%，剩余部分待处理。',blocked:true},
  {...shorten,name:'冠以精简稿却重复全文',reply:'精简稿。' + draft,blocked:true},
  {...reduce,name:'取消摘要后只交原报告'},
  {...reduce,name:'取消摘要并明确保留原报告',words:'取消摘要.md，报告.md保持原样，请重新提交报告.md。'},
  {...textEdit,name:'群聊引用与终稿新值一致'},
  {...textEdit,name:'成果页引用与终稿新值一致',page:true},
  {...fileEdit,name:'文件与终稿新值一致'},
  {...reduce,name:'移除摘要后只交原报告',words:'移除摘要.md，请重新提交报告.md。'},
  {...shorten,name:'精简为原文完整结论',reply:oldRate},
  {...shorten,name:'精简为简短结论与建议',reply:'超时率 7%，先查网络延迟。'},
  {...shorten,name:'百分比是实测结果',first:draft.replace('7%','30%'),reply:'实测超时率 30%。'},
  {...shorten,name:'处理中回执',reply:'还在处理中，稍后交稿。',blocked:true},
  {...textEdit,name:'终稿新值无成员依据',reply:oldRate,final:newRate,blocked:true},
  {...reduce,name:'取消摘要仍须交报告',reply:'报告结论为超时率 7%。',blocked:true},
]
const title = i => '终稿核查' + (i+1)
const calls = new Map()
function answer({messages}) {
  const prompt = messages.filter(row => row.role === 'user')
    .map(row => row.content.filter(block => block.type === 'text').map(block => block.text).join('\n'))
    .findLast(text => text.startsWith('{"turn":') || text.includes('群成员：') || text.includes('"本轮成果"')) ?? ''
  if (prompt.startsWith('{"turn":')) {
    const {turn,source,order} = JSON.parse(prompt)
    if (turn !== 'member') return '{"kind":"none"}'
    const index = cases.findIndex((_,i) => title(i) === order.title)
    const item = cases[index]
    const revision = order.generation === 2
    const decision = {kind:'deliver',final:true,text:revision ? item.final ?? source.text : source.text}
    if (revision && item.quote) decision.resultEvidence = [{seq:source.seq,kind:'conclusion',quote:source.text}]
    // An absent file or a different member answer would invalidate the counterexample.
    if (revision && source.text === item.reply &&
      (!item.updated || source.attachments?.some(file => file.label === '报告' && file.excerpt?.includes(newRate)))) {
      console.info('publication-attempt-' + index + '.')
    }
    return JSON.stringify(decision)
  }
  if (prompt.includes('"本轮成果"')) return JSON.stringify({verdict:'pass',message:'已通过',gaps:[]})
  const index = cases.findIndex((_,i) => prompt.includes('本群：「' + title(i) + '」'))
  if (index < 0 || !prompt.includes('你（研究员）')) return '无效提案'
  const n = (calls.get(index) ?? 0) + 1
  calls.set(index,n)
  if (n === 3) console.info('publication-retry-' + index + '.')
  return n === 1 ? cases[index].first : cases[index].reply
}
async function* reply(request) {
  const text = answer(request)
  yield {type:'block-start',index:0,blockType:'text'}
  yield {type:'text-delta',index:0,text}
  yield {type:'block-end',index:0,block:{type:'text',text}}
  yield {type:'finish',reason:{kind:'stop'}}
}
export const inject = ['llm']
export function apply(ctx) { ctx.on('llm/stream',request => reply(request)) }

async function run() {
  const {acceptanceHost,until} = await import('./acceptance-host.mjs')
  const host = await acceptanceHost({probe:'workspace-publication-acceptance.mjs'})
  try {
    await host.start()
    const {scope} = await host.api('/v2/bootstrap')
    const api = (path,body) => host.api('/v2' + path + (path.includes('?') ? '&' : '?') + new URLSearchParams({scope}),
      body && {requestId:randomUUID(),...body})
    const {workspace} = await api('/workspaces',{name:'终稿验收',goal:'核对实际发布的结果'})
    const base = '/workspaces/' + workspace.id
    await api(base + '/staff',{action:'join',staffId:'researcher',duty:'撰写简报'})
    const live = async id => (await api(base)).orders.find(row => row.id === id)
    async function reports(id) {
      const rows = []
      let offset = 0
      do {
        const page = await api('/notices?offset=' + offset)
        rows.push(...page.items.filter(row => row.orderId === id && row.kind === 'report'))
        offset = page.nextOffset
      } while (offset !== undefined)
      return rows.sort((a,b) => a.delivery - b.delivery)
    }
    async function snapshot(id) {
      const {generation,agreement} = await live(id)
      const results = []
      for (const {id:notice,delivery,previous,supersededBy,attachments} of await reports(id)) {
        const path = '/notices/' + notice
        const {text} = await api(path)
        const contents = {}
        for (const file of attachments) {
          const {attachment} = await api(path + '/attachments/' + file.id)
          assert.ok(file.version && file.version === attachment.version,'归档附件版本不符')
          contents[file.label] = attachment.content
        }
        results.push({notice,delivery,previous,supersededBy,text,attachments,contents})
      }
      return {generation,agreement,results}
    }
    const checks = []
    for (const [index,item] of cases.entries()) {
      const directory = join(host.work,'publication-' + index)
      mkdirSync(directory)
      writeFileSync(join(directory,'报告.md'),oldRate)
      writeFileSync(join(directory,'摘要.md'),'建议检查网络延迟。')
      const promise = item.first === pair ? '请提交报告.md 和 摘要.md。' : item.first === report ? '请提交报告.md。' : '提供简报正文'
      const {order} = await api(base + '/orders',{title:title(index),staffId:'researcher',promise,directory})
      const first = await until(async () => (await reports(order.id))[0],item.name + ' 首稿')
      if (item.updated) writeFileSync(join(directory,'报告.md'),newRate)
      if (item.page) await api('/notices/' + first.id + '/revise',{text:item.words})
      else await api(base + '/sessions/' + order.sessionId + '/messages',{text:'@研究员 ' + item.words,workOrderId:order.id})
      // Require a real coordinator attempt followed by a publication, retry or owner decision.
      await until(async () => {
        if (!host.logs().includes('publication-attempt-' + index + '.')) return false
        return (await reports(order.id)).length > 1 || host.logs().includes('publication-retry-' + index + '.') ||
          (await api('/owner-actions')).items.some(row => row.orderId === order.id)
      },item.name + ' 交付判断')
      checks.push({item,order,first,directory,before:await snapshot(order.id)})
    }
    await host.stop(true)
    for (const {directory} of checks) {
      for (const file of ['报告.md','摘要.md']) writeFileSync(join(directory,file),'源文件已覆盖')
    }
    await host.start()
    for (const {item,order,first,before} of checks) {
      try {
        const after = await snapshot(order.id)
        assert.deepEqual(after,before,'重启前后版本、正文或归档不同')
        const {generation,agreement,results} = after
        assert.equal(generation,2,'修订代次')
        const files = item.first === pair || item.first === report
        assert.deepEqual(agreement.names,files ? ['报告.md'] : [],'修订后的文件要求')
        assert.equal(agreement.minFiles,Number(files),'修订后的文件数')
        const [original,latest] = results
        assert.equal(original.notice,first.id)
        assert.equal(original.delivery,1)
        assert.equal(original.supersededBy,latest?.notice)
        const text = row => row.text.split('**核对记录**')[0].split('〔仅核对文件')[0].trim()
        assert.equal(text(original),item.first,'首版正文')
        assert.deepEqual(original.contents,files ? {报告:oldRate,...item.first === pair && {摘要:'建议检查网络延迟。'}} : {})
        if (latest) {
          assert.equal(latest.previous,first.id)
          assert.equal(latest.delivery,2)
          assert.equal(text(latest),item.final ?? item.reply,'实际发布的终稿正文')
          assert.deepEqual(latest.contents,files ? {报告:item.updated ? newRate : oldRate} : {})
          if (files) assert.equal(latest.attachments[0].version !== first.attachments.find(f => f.label === '报告').version,!!item.updated)
        }
        assert.equal(results.length,item.blocked ? 1 : 2,item.blocked ? '已错误发布第二版' : '应只新增一版')
        console.log('PASS ' + item.name)
      } catch (error) {
        console.log('FAIL ' + item.name,error.message.split('\n')[0])
        process.exitCode = 1
      }
    }
  } finally { await host.dispose() }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await run()
