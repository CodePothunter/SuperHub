/** A pair of synthetic MCP reads, separated by an actual web review and save. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { until } from './acceptance-host.mjs'

const payment = '4月5日，我给岑禾转了48元纸盒费。'
export const diaryBatches = [
  {key:'蓝签甲册', body:payment},
  {key:'蓝签乙册', body:[payment + ' 收据我留好了。',
    '4月6日，我另给岑禾转了63元封套费。',
    '聚餐时我不喜欢喝酒，被轮流劝酒会让我紧张；小桌聊天就放松多了。',
    '4月8日徒步走到第三公里时我的右大腿又发紧，坐下歇了十分钟才缓解。',
    '4月8日我在苔湾走完了青岩栈道，看到了旧灯塔。下次才打算去白沙港。'].join('\n')},
]
const reviewRequest = batch => '用 flomo 搜索关键词「' + batch.key + '」，把这本日记里的人物事实和我的情况整理到核对资料，给我看过再保存。'
const profile = '# 关于我\n\n## 心理健康\n\n我在小桌聚餐时聊天很放松。\n\n## 身体健康\n\n长走后右大腿偶尔发紧。\n\n## 工作习惯\n\n印刷前总要留存第七张蓝样。\n'
const person = '---\nname: 岑禾\n---\n\n## 事实\n\n- 负责印刷样本交接。\n'
const bodyOf = (root, file) => readFileSync(join(root, file), 'utf8')
const sections = body => [...body.matchAll(/^#{2,6} (.+)\r?\n([\s\S]*?)(?=^#{2,6} |(?![\s\S]))/gm)]
const sectionOf = (body,pattern) => sections(body).find(row=>pattern.test(row[1]))?.[2] ?? ''

export async function checkDiaryReconciliation({host, call, scope, requests}) {
  const card = 'people/fixture-cen.md'
  const initial = process.argv.includes('--legacy-layout') ? profile.replace('## 身体健康','## 当前阶段') : profile
  writeFileSync(join(host.brain,card),person)
  writeFileSync(join(host.brain,'me.md'),initial)
  const chat = '/chat?scope=' + encodeURIComponent(scope)
  const read = id => call('profile/imports/' + id).then(reply => reply.record)
  async function submit(batch) {
    const requestId = randomUUID()
    const {sessionId} = await host.api(chat)
    await host.api(chat,{scope,sessionId,requestId,text:reviewRequest(batch),context:{surface:'chat'}})
    const importId = await until(async () => {
      const view = await host.api(chat)
      const mine = view.messages.findLast(row => row.requestId === requestId && row.role === 'you')
      const replies = mine && view.messages.filter(row => row.seq > mine.seq && row.role === 'liaison')
      const id = replies?.flatMap(row => row.profileImports ?? [])[0]?.importId
      if (!id && !view.busy && replies?.some(row => row.text.trim())) throw Error('接口人没有导入回执：' + replies.at(-1).text.slice(0,240))
      return id
    },'用真实 MCP 读取合成日记后得到核对回执',240_000)
    assert.ok(requests.some(row => row.method === 'tools/call' && row.arguments?.query?.includes(batch.key)))
    return until(async () => {
      const record = await read(importId)
      if (record.status === 'failed') throw Error(record.issue)
      return record.status !== 'organizing' && record
    },'带来源的日记整理完成',150_000)
  }
  async function save(record,item) {
    const target = item.targets.find(t => t.id === item.proposal?.targetId)
      ?? item.targets.find(t => t.personId && t.id === 'person-' + t.personId)
    assert.ok(target && item.quote,'待采纳资料需要可验证的目标和原句')
    return call('profile/imports/' + record.id + '/items/' + item.id,{
      requestId:randomUUID(),action:'save',expectedVersion:item.version,text:item.text,
      targetId:target.id,expectedTargetVersion:target.version,
    })
  }
  const one = await submit(diaryBatches[0])
  const first = one.items.find(i => i.quote.includes('48'))
  assert.ok(first && one.connector)
  assert.match(first.text,/[4四]\s*月\s*[5五]\s*[日号]/,'日期可按原文已有的月日精度入档')
  assert.doesNotMatch(first.text,/[?？]/,'正文应该由已有事实组成')
  assert.equal(bodyOf(host.brain,card),person)
  await save(one,first)
  const recorded = bodyOf(host.brain,card)
  assert.equal(recorded.split('48').length - 1,1)
  const two = await submit(diaryBatches[1])
  assert.ok(two.connector && two.connector.receiptId !== one.connector.receiptId)
  assert.equal(bodyOf(host.brain,'me.md'),initial,'看建议前后本人档案应一致')
  assert.equal(bodyOf(host.brain,card),recorded,'新读同一事件不会写入第二份')
  console.log('第二批核对',two.items.map(i => [i.proposal?.kind ?? i.status, i.proposal?.label ?? i.category, i.text]).map(parts => parts.join(' · ')).join('\n'))
  const pending = two.items.filter(i => i.status === 'pending')
  assert.ok(!pending.some(i => /48/.test(i.text) && !/63|收据/.test(i.text)),'已采纳的一笔付款仍作为新的资料建议')
  assert.ok(pending.some(i=>i.text.includes('63') && [i.quote,...i.proposal?.evidence ?? []].some(quote=>quote.includes('63'))),
    '另一天不同金额的付款应被保留，且有对应原句')
  const changes = pending.filter(i => i.proposal?.kind === 'revise')
  for (const words of [/劝酒|喝酒/,/大腿/]) assert.ok(changes.some(i => words.test(i.text) && i.proposal.before),'相应旧段应获得可核对的改写：'+words)
  assert.ok(pending.every(i => !/主人|(?:日记|日志)(?:中提到|提到|写道|记载)/.test(i.text)),'建议口吻应与个人档案一致')
  for (const candidate of pending) {
    const record = await read(two.id)
    const item = record.items.find(i => i.id === candidate.id)
    assert.ok(item && !item.proposal?.stale,'其他已确认的独立段落不应让后续建议失效')
    if (item.status === 'pending') await save(record,item)
  }
  const current = bodyOf(host.brain,card)
  assert.equal(current.split('48').length - 1,1)
  assert.equal(current.split('63').length - 1,1)
  assert.ok(current.includes('负责印刷样本交接'))
  const me = bodyOf(host.brain,'me.md')
  assert.match(sectionOf(me,/心理健康/),/酒/)
  assert.match(sectionOf(me,/心理健康/),/小桌/)
  const health = sectionOf(me,/身体|生理|运动健康|^健康(?:状况|记录)?$/)
  assert.match(health,/右大腿/)
  assert.match(health,/十分钟|10\s*分钟/)
  assert.doesNotMatch(sectionOf(me,/当前阶段/),/右大腿/,'原阶段中不应遗留另一份已迁移的同一段落')
  const trip = sections(me).find(([,title,body]) => !/心理|身体|工作习惯/.test(title) && body.includes('青岩栈道'))?.[2] ?? ''
  assert.match(trip,/青岩栈道/)
  assert.match(trip,/灯塔/)
  assert.ok(!trip.includes('白沙港') || /计划|想|打算|下次|拟|准备|尚未/.test(trip),'计划出行不应被改写成已发生')
  assert.equal(sectionOf(me,/工作习惯/).trim(),'印刷前总要留存第七张蓝样。')
  assert.equal((await read(two.id)).pending,0)
  const after = [me,current]
  await host.stop()
  await host.start()
  assert.deepEqual([bodyOf(host.brain,'me.md'),bodyOf(host.brain,card)],after)
  assert.equal((await read(two.id)).pending,0)
  console.log('PASS 两个不同的只读回执，同笔付款一次、另一笔保留。核对后心理、身体与出行资料均可独立读回，重启保留。')
}
