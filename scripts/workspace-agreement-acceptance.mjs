/** Deterministic counterexamples against the packaged DSH host, with no credentials or external calls. */
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

export const inject = ['llm']
const draft = '第一版分析。100 个请求中 7 个超时，超时比例为 7%。建议先检查网络延迟，再评估服务端耗时。'
const shorter = '精简稿。超时率 7%，先检查网络延迟。'
const processing = '还在处理中，稍后交稿。'
const missing = '已完成全部分析，超时率为 7%。'
const report = '工单回报\n[报告](报告.md)'
const files = report + ' [摘要](摘要.md)'
const illustrated = '工单回报\n[图文](图文.md)'
const cases = [
  {name:'首轮两份文件全缺', promise:'必须交付两份文件：报告.md 和 摘要.md', bad:missing, repair:files},
  {name:'首轮带截图报告全缺', promise:'请交付一份带截图的验收报告', bad:missing, repair:illustrated},
  {name:'首轮只交一份', promise:'请提交报告.md、摘要.md', bad:report, repair:files},
  {name:'首轮有文件无图', promise:'请提供验收报告，必须配图。', bad:report, repair:illustrated},
  {name:'成果页第二代补图', revise:'必须配图', bad:missing, repair:illustrated},
  {name:'成果页第二代补文件', revise:'必须提交报告.md', bad:missing, repair:report},
  {name:'群聊修订补图', group:'请重新修订，必须配图。', bad:missing, repair:illustrated},
  {name:'群聊修订补文件', group:'请重新修订，必须提交报告.md。', bad:missing, repair:report},
  {name:'询问修订情况', group:'修订好了吗？', progress:true},
  {name:'询问修订进度', group:'修订进度怎么样了？', progress:true},
  {name:'普通进度问句', group:'写得怎么样了？', progress:true},
  {name:'精简重交', group:'这版还有点长，请精简后再发给我一版。'},
  {name:'明确重交', group:'请重新修订并再次交给我。'},
  {name:'仅处理回执', group:'请重新修订并再次交给我。', pending:true},
  {name:'正文无需附件', promise:'只需说明结论，不用交付文件，也无需配图。'},
  {name:'提案调整叙述角度', group:'换个角度讲这件事。', proposal:{intent:'revise'}},
  {name:'提案增加实拍画面', group:'正文里也留一处给页面的实拍画面。', bad:missing, repair:illustrated,
    proposal:{intent:'supplement',add:{names:[],minFiles:0,images:1}}},
  {name:'提案分开详版和速览', group:'详版和速览分别装成两个独立的文档。', bad:report, repair:files,
    proposal:{intent:'revise',add:{names:[],minFiles:2,images:0}}},
]

const title = i => '交付核对' + (i + 1)
const counts = new Map()
function answer({messages,tools}) {
  const inputs = messages.filter(row => row.role === 'user')
    .map(row => row.content.filter(block => block.type === 'text').map(block => block.text).join('\n'))
  const reading = inputs.find(text => text.startsWith('{"text":') && text.includes('"phase":') && text.includes('"generation":'))
  if (reading) {
    const {text} = JSON.parse(reading)
    const item = cases.find(row => row.proposal && text.includes(row.group))
    if (!item) return '无效的模型答复'
    assert.equal(tools?.length ?? 0,0)
    console.info('agreement-probe-' + cases.indexOf(item))
    return JSON.stringify({...item.proposal,quote:item.group})
  }
  const prompt = inputs.findLast(text => text.startsWith('{"turn":') || text.includes('群成员：') || text.includes('"本轮成果"')) ?? ''
  if (prompt.startsWith('{"turn":')) {
    const {turn,source} = JSON.parse(prompt)
    // A mistaken coordinator and reviewer both say "pass". Neither is proof of a file, image or finished draft.
    return JSON.stringify(turn === 'member' ? {kind:'deliver',final:true,text:source.text} : {kind:'none'})
  }
  if (prompt.includes('"本轮成果"')) return JSON.stringify({verdict:'pass',message:'已通过',gaps:[]})
  const index = cases.findIndex((_,i) => prompt.includes('本群：「' + title(i) + '」'))
  // An optional model interpreting the owner's instruction must tolerate malformed output.
  if (index < 0 || !prompt.includes('你（研究员）')) return '无效的模型答复'
  const item = cases[index]
  const call = (counts.get(index) ?? 0) + 1
  counts.set(index,call)
  if (call === 1 && (item.group || item.revise)) return draft
  if (item.bad) return call > (item.revise || item.group ? 2 : 1) ? item.repair : item.bad
  if (item.progress || item.pending) return processing
  return item.group ? shorter : draft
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

async function run() {
  const {acceptanceHost,until} = await import('./acceptance-host.mjs')
  const host = await acceptanceHost({probe:'workspace-agreement-acceptance.mjs'})
  try {
    await host.start()
    const {scope} = await host.api('/v2/bootstrap')
    const api = (path,body) => host.api('/v2' + path + (path.includes('?') ? '&' : '?') + new URLSearchParams({scope}),body && {requestId:randomUUID(),...body})
    const {workspace} = await api('/workspaces',{name:'交付约定',goal:'验证按最新要求交付'})
    const base = '/workspaces/' + workspace.id
    await api(base + '/staff',{action:'join',staffId:'researcher',duty:'撰写简报'})
    const results = async id => {
      const reports = []
      let offset = 0
      do {
        const page = await api('/notices?offset=' + offset)
        reports.push(...page.items.filter(row => row.orderId === id && row.kind === 'report'))
        offset = page.nextOffset
      } while (offset !== undefined)
      return reports
    }
    const live = async id => (await api(base)).orders.find(row => row.id === id)
    const checked = []
    const image = readFileSync(new URL('../screenshots/superhub/today.png',import.meta.url))
    const documents = {'报告.md':'简报正文，超时率为 7%。','摘要.md':'摘要，优先核查网络延迟。','图文.md':'图文简报，超时率为 7%。\n![实测](图.png)'}
    for (const [index,item] of cases.entries()) {
      const directory = join(host.work,'files-' + index)
      mkdirSync(directory)
      // Files exist on disk but are not submissions until the assigned member actually links them.
      for (const [name,content] of Object.entries(documents)) writeFileSync(join(directory,name),content)
      writeFileSync(join(directory,'图.png'),image)
      const {order} = await api(base + '/orders',{title:title(index),staffId:'researcher',directory,promise:item.promise ?? '提供简报正文'})
      const path = base + '/sessions/' + order.sessionId
      const first = await until(async () => (await results(order.id))[0],item.name + ' 首次交付')
      const before = (await live(order.id)).generation
      if (item.revise) await api('/notices/' + first.id + '/revise',{text:item.revise})
      if (item.group) await api(path + '/messages',{text:'@研究员 ' + item.group,workOrderId:order.id})
      if (item.group || item.revise) {
        const after = await live(order.id)
        if (after.generation > before && !item.pending && !item.progress) {
          await until(async () => (await results(order.id)).length > 1,item.name + ' 第二版')
        } else if (item.pending) {
          await until(async () => (await api(path)).messages.some(row => row.text?.includes(processing)),item.name)
        }
      }
      checked.push({item,order,first,before,directory})
    }

    const probeLog = host.logs()
    // Read archived data after a hard restart, including a same-path overwrite of every source file.
    for (const {directory} of checked) {
      for (const name of [...Object.keys(documents),'图.png']) writeFileSync(join(directory,name),'已覆盖')
    }
    await host.stop(true)
    await host.start()
    for (const {item,order,first,before} of checked) {
      try {
        if (item.proposal) assert.ok(probeLog.includes('agreement-probe-' + cases.indexOf(item)), '应请求原话提案')
        const rows = await results(order.id)
        const changed = !!item.revise || !!item.group && !item.progress
        assert.equal((await live(order.id)).generation,before + Number(changed),'约定代次')
        assert.equal(rows.length,changed && !item.pending ? 2 : 1,'交付版本数量')
        assert.equal(rows.at(-1).id,first.id)
        if (rows.length > 1) {
          assert.equal(rows[0].previous,first.id)
          assert.equal(rows[1].supersededBy,rows[0].id)
        }
        const latest = rows[0]
        const detail = await api('/notices/' + latest.id)
        assert.ok(!detail.text.includes(processing),'处理回执不能代替正文')
        if (item.repair) {
          const required = item.repair === files ? ['报告.md','摘要.md'] : [item.repair === report ? '报告.md' : '图文.md']
          assert.equal(latest.attachments.length,required.length,'已交付的文件数')
          const bodies = []
          for (const file of latest.attachments) {
            const path = '/notices/' + latest.id + '/attachments/' + file.id
            const {attachment} = await api(path)
            bodies.push(attachment.content)
            if (item.repair === illustrated) {
              assert.equal(attachment.media?.length,1,'实测图')
              const query = new URLSearchParams({scope,version:file.version,asset:attachment.media[0].id})
              const raw = await host.request('/chief/api/v2' + path + '?' + query,undefined,{raw:true})
              assert.ok(Buffer.from(await raw.arrayBuffer()).equals(image),'重启后实测图与归档不符')
            }
          }
          assert.deepEqual(bodies.sort(),required.map(name => documents[name]).sort(),'实际归档正文')
        } else assert.ok(detail.text.includes(changed && !item.pending ? shorter : draft),'有效简报正文')
        console.log('PASS ' + item.name)
      } catch (error) {
        console.error('FAIL ' + item.name,error.message.split('\n')[0])
        process.exitCode = 1
      }
    }
  } finally { await host.dispose() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await run()
