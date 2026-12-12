/** Real DSH transport, group ledger, published archives and restart. Only model responses are scripted. */
import assert from 'node:assert/strict'
import {createHash, randomUUID} from 'node:crypto'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

export const inject = ['llm']
const draft = '首稿。抽查 100 个请求，超时率为 7%。可以优先排查网络延迟，再检查服务端耗时。'
const concise = '超时率 7%，优先查网络延迟。'
const report = '工单回报\n[报告](报告.md)'
const summary = '工单回报\n[摘要](摘要.md)'
const both = report + ' [摘要](摘要.md)'
const rate = '请修改报告.md，把超时率从7%改为8%。'
const pair = '请修改报告.md 和 摘要.md，把两份简报的超时率都从7%改为8%。'
const replace = '请只替换截图，其余附件沿用。'
const add = '请再补一张截图，保留原图。'
const initial = {promise:'请提交报告.md。',first:report}
const pictured = {promise:'请提交报告.md，必须配图。',first:report,images:1}
const illustratedPair = {promise:'请提交报告.md 和 摘要.md，必须配图。',first:both,images:1}
const edit = '请精简后再发给我一版。'
const tests = [
  {...initial,name:'修改数值却原样重链',words:rate,reply:report,blocked:true},
  {name:'两份都要改却只交报告',first:both,words:pair,reply:report,update:['报告'],blocked:true},
  {...illustratedPair,name:'只换图却仅重交摘要',words:replace,reply:summary,blocked:true},
  {...pictured,name:'追加截图却沿用旧图',words:add,reply:report,blocked:true,requiredImages:2},
  {...pictured,name:'提案追加一图却未增加',words:'再补一张截图，保留原图。',reply:report,blocked:true,requiredImages:2,
    proposal:{intent:'supplement',add:{names:[],minFiles:0,images:1}}},
  {name:'仍在核查',words:edit,reply:'我还在核查数据，完成后会把报告发给你。',blocked:true},
  {name:'尚未开始',words:edit,reply:'尚未开始撰写，明天再交。',blocked:true},
  {name:'误将引用当作命令',words:'上条写的是“请重新修订”。',reply:concise,query:true,proposal:{intent:'revise',quote:'请重新修订'}},
  {name:'模型凭空追加五份文件六张图',words:'请精简正文。',reply:concise,proposal:{intent:'revise',add:{names:[],minFiles:5,images:6}}},
  {...initial,name:'指定报告却只交文字',words:rate,reply:'数据已核准，超时率为 8%。',blocked:true},
  {...initial,name:'报告数值确实改变',words:rate,reply:report,update:['报告']},
  {name:'报告和摘要一起更新',promise:'请提交报告.md 和 摘要.md。',first:both,words:pair,reply:both,update:['报告','摘要']},
  {...illustratedPair,name:'只换图并保留摘要',words:replace,reply:report,replace:true,latest:both},
  {...pictured,name:'实增一张截图',words:'请再补一张截图，保留原图，需包含两张截图。',reply:report,append:true,requiredImages:2},
  {name:'首稿仅交正文'},
  {name:'正文确实精简',words:edit,reply:concise},
  {name:'普通处理中回执',words:edit,reply:'还在处理中，稍后交稿。',blocked:true},
  {name:'询问进度不改约定',words:'修订好了吗？',reply:'还在处理中，稍后交稿。',query:true},
  {...illustratedPair,name:'改报告沿用未改摘要',words:'请修改报告.md，把超时率改为8%，其余附件沿用。',reply:report,update:['报告'],latest:both},
]

const title = index => '证据复核' + (index+1)
const calls = new Map()
function answer({messages,tools}) {
  const inputs = messages.filter(row => row.role === 'user')
    .map(row => row.content.filter(block => block.type === 'text').map(block => block.text).join('\n'))
  const reading = inputs.find(text => text.startsWith('{"text":') && text.includes('"phase":') && text.includes('"generation":'))
  if (reading) {
    const {text} = JSON.parse(reading)
    const index = tests.findIndex(row => row.proposal && row.words === text.replace(/^@研究员\s*/u,''))
    if (index === -1) return '无效提案'
    const item = tests[index]
    assert.equal(tools?.length ?? 0,0)
    console.info('proof-proposal-' + index + '.')
    return JSON.stringify({quote:item.words,...item.proposal})
  }
  const prompt = inputs.findLast(text => text.startsWith('{"turn":') || text.includes('群成员：') || text.includes('"本轮成果"')) ?? ''
  if (prompt.startsWith('{"turn":')) {
    const {turn,source} = JSON.parse(prompt)
    // Deliberately optimistic. Repeating the member's claim cannot prove a revision was performed.
    return JSON.stringify(turn === 'member' ? {kind:'deliver',final:true,text:source.text} : {kind:'none'})
  }
  if (prompt.includes('"本轮成果"')) return JSON.stringify({verdict:'pass',message:'已通过',gaps:[]})
  const index = tests.findIndex((_,i) => prompt.includes('本群：「' + title(i) + '」'))
  if (index < 0 || !prompt.includes('你（研究员）')) return '无效答复'
  const n = (calls.get(index) ?? 0) + 1
  calls.set(index,n)
  console.info('proof-call-' + index + '-' + n + '.')
  return n === 1 ? tests[index].first ?? draft : tests[index].reply ?? draft
}

async function* reply(request) {
  const text = answer(request)
  yield {type:'block-start',index:0,blockType:'text'}
  yield {type:'text-delta',index:0,text}
  yield {type:'block-end',index:0,block:{type:'text',text}}
  yield {type:'finish',reason:{kind:'stop'}}
}

export function apply(ctx) {
  ctx.on('llm/stream', request => reply(request))
}

function documents(item, revised) {
  const body = name => name + '。超时率为 ' + (revised && item.update?.includes(name) ? '8' : '7') + '%。'
  return {报告:body('报告') + (item.images ? '\n![实测](实测.png)' : '') + (revised && item.append ? '\n![新增](新增.png)' : ''),
    摘要:body('摘要')}
}

async function run() {
  const {acceptanceHost,until} = await import('./acceptance-host.mjs')
  const host = await acceptanceHost({probe:'workspace-proof-acceptance.mjs'})
  const original = readFileSync(new URL('../screenshots/superhub/today.png',import.meta.url))
  const different = readFileSync(new URL('../screenshots/superhub/workspace.png',import.meta.url))
  try {
    await host.start()
    const {scope} = await host.api('/v2/bootstrap')
    const api = (path,body) => host.api('/v2' + path + (path.includes('?') ? '&' : '?') + new URLSearchParams({scope}),
      body && {requestId:randomUUID(),...body})
    const {workspace} = await api('/workspaces',{name:'证据验收',goal:'核对归档的实际变化'})
    const base = '/workspaces/' + workspace.id
    await api(base + '/staff',{action:'join',staffId:'researcher',duty:'核对数据'})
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
    function prepare(directory,item,revised) {
      for (const [name,text] of Object.entries(documents(item,revised))) writeFileSync(join(directory,name + '.md'),text)
      writeFileSync(join(directory,'实测.png'),revised && item.replace ? different : original)
      if (revised && item.append) writeFileSync(join(directory,'新增.png'),different)
    }
    async function archive(result,item,revised) {
      const sent = revised ? item.latest ?? item.reply : item.first ?? draft
      const labels = sent === both ? ['报告','摘要'] : sent === report ? ['报告'] : []
      const detail = await api('/notices/' + result.id)
      if (!labels.length) assert.ok(detail.text.includes(sent),'归档简报正文不符')
      assert.deepEqual(result.attachments.map(file => file.label).sort(),labels.sort(),'归档附件')
      for (const file of result.attachments) {
        const path = '/notices/' + result.id + '/attachments/' + file.id
        const {attachment} = await api(path)
        assert.ok(file.version && file.version === attachment.version,'档案版本摘要不符')
        assert.equal(attachment.content,documents(item,revised)[file.label],'实际归档正文')
        const expected = file.label === '报告' && item.images ? (revised && item.append ? 2 : 1) : 0
        assert.equal(attachment.media?.length ?? 0,expected,'正文配图张数')
        assert.equal(new Set(attachment.media?.map(asset => asset.id)).size,expected,'归档独立配图数')
        for (const asset of attachment.media ?? []) {
          const query = new URLSearchParams({scope,version:file.version,asset:asset.id})
          const raw = await host.request('/chief/api/v2' + path + '?' + query,undefined,{raw:true})
          const bytes = revised && (item.replace || asset.href === '新增.png') ? different : original
          assert.equal(raw.status,200)
          assert.equal(asset.id,createHash('sha256').update(bytes).digest('hex'),'归档配图摘要不符')
          assert.ok(Buffer.from(await raw.arrayBuffer()).equals(bytes),'归档配图字节不符')
        }
      }
    }
    const checks = []
    for (const [index,item] of tests.entries()) {
      const directory = join(host.work,'proof-' + index)
      mkdirSync(directory)
      prepare(directory,item,false)
      const {order} = await api(base + '/orders',{title:title(index),promise:item.promise ?? '提供简报正文',staffId:'researcher',directory})
      const path = base + '/sessions/' + order.sessionId
      const first = await until(async () => (await reports(order.id))[0],item.name + ' 首次交付')
      const before = await live(order.id)
      if (item.words) {
        prepare(directory,item,true)
        await api(path + '/messages',{text:'@研究员 ' + item.words,workOrderId:order.id})
        // No publication yet is not proof of a refusal. Wait for the attempted revision, then a
        // decision or a retry. For ordinary queries observe the member reply in the idle session.
        await until(async () => {
          if (!host.logs().includes('proof-call-' + index + '-2.')) return false
          if ((await reports(order.id)).length > 1 || host.logs().includes('proof-call-' + index + '-3.')) return true
          if ((await api('/owner-actions')).items.some(row => row.orderId === order.id)) return true
          if (item.query) {
            const view = await api(path)
            return !view.working && view.messages.some(row => row.role === 'agent' && row.text?.includes(item.reply))
          }
        },item.name + ' 交付判断')
      }
      checks.push({index,item,order,first,before,directory,after:await live(order.id),rows:await reports(order.id)})
    }
    const logs = host.logs()
    await host.stop(true)
    for (const {directory} of checks) {
      for (const file of ['报告.md','摘要.md','实测.png','新增.png']) writeFileSync(join(directory,file),'原件已被覆盖')
    }
    await host.start()
    for (const {index,item,order,first,before,after,rows} of checks) {
      try {
        const changed = !!item.words && !item.query
        const delivered = changed && !item.blocked
        const restored = await reports(order.id)
        const current = await live(order.id)
        if (item.proposal) assert.ok(logs.includes('proof-proposal-' + index + '.'),'未触发预设提案')
        assert.deepEqual(current.agreement,after.agreement,'重启后交付约定不符')
        assert.equal(current.generation,before.generation + Number(changed),'约定代次')
        assert.equal(current.agreement.version,before.agreement.version + Number(changed),'约定版本')
        const initialNames = item.promise ? (item.first === both ? ['报告.md','摘要.md'] : ['报告.md']) : []
        const required = item.words === pair ? ['报告.md','摘要.md'] : initialNames
        assert.deepEqual(before.agreement.names.toSorted(),initialNames,'首轮文件要求')
        assert.equal(before.agreement.minFiles,initialNames.length,'首轮文件数量')
        assert.equal(before.agreement.images,item.images ?? 0,'首轮配图要求')
        assert.deepEqual(current.agreement.names.toSorted(),required,'最新文件要求')
        assert.equal(current.agreement.minFiles,required.length,'最新文件数量')
        assert.equal(current.agreement.images,item.requiredImages ?? item.images ?? 0,'最新配图要求')
        assert.deepEqual(restored.map(row => row.id),rows.map(row => row.id),'重启前后的交付不同')
        assert.equal(restored.length,delivered ? 2 : 1,'正式交付数量')
        assert.equal(restored[0].id,first.id)
        await archive(restored[0],item,false)
        if (delivered) {
          assert.equal(restored[1].delivery,2)
          assert.equal(restored[0].supersededBy,restored[1].id)
          assert.equal(restored[1].previous,first.id)
          for (const file of restored[1].attachments) {
            const previous = restored[0].attachments.find(row => row.label === file.label)
            assert.equal(file.version !== previous?.version, !!(item.update?.includes(file.label) ||
              file.label === '报告' && (item.replace || item.append)),'归档附件版本是否发生预期变化')
          }
          await archive(restored[1],item,true)
        } else assert.equal(restored[0].supersededBy,undefined)
        console.log('PASS ' + item.name)
      } catch (error) {
        console.log('FAIL ' + item.name,error.message.split('\n')[0])
        process.exitCode = 1
      }
    }
  } finally { await host.dispose() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await run()
