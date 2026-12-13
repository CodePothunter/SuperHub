import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { slotKey } from '../src/core/clock.ts'
import { until } from './acceptance-host.mjs'

export const workflowWords = {
  names: '顾青舟也是我说的小舟，我叫她学姐。把这两个别名写在同一份档案。',
  family: '林夕是笔误，应是林汐，她是我表妹。新增亲友分类，把她放进去。',
  organization: '顾青舟现在属于白石书社，之前在海岬编辑部的经历保留。',
  confirm: '前面这些都需要写入。更正也应落档。',
  accept: '刚才那一份链接器核对资料，我都同意，直接保存到对应档案。',
  schedule: '设定一个定时任务，每天十点导入前一天的 flomo 日志，均以 #日志/YYYY/M月D日 开头。把人物事实交我核对；如果有明确需要分配的任务，在潮汐档案组建工单，需要讨论才开会话。',
}
export const scheduledFact = '杜云向我演示了新的索引方法。'
export const scheduledDiscussion = '讨论：请潮汐档案组开会话比较两种索引方法，再决定是否立项。'
export const scheduledOrder = '待办：请潮汐档案组整理这批图样的交接清单。'

export async function connectorWorkflowCase({host, scope, call, serviceCalls, dailyFixture, profileId, real, checkBlocked}) {
  const people = join(host.brain, 'people')
  const cards = () => readdirSync(people).filter(n => n.endsWith('.md')).map(file => ({file,body:readFileSync(join(people,file),'utf8')}))
  const original = cards().find(row => row.body.includes('name: 顾青舟'))
  assert.ok(original, '先确认一条有来源的外部资料')
  writeFileSync(join(people,'fictional-cousin.md'),'---\nname: 林夕\n---\n\n## 事实\n- 收藏手绘地图。\n')
  const count = cards().length
  const work = await call('workspaces',{requestId:randomUUID(),name:'潮汐档案组',goal:'整理公开图样'})
  const chat = '/chat?scope='+encodeURIComponent(scope)
  async function say(words) {
    const before = await host.api(chat)
    const requestId = randomUUID()
    await host.api(chat,{scope,sessionId:before.sessionId,requestId,text:words})
    return until(async () => {
      const state = await host.api(chat)
      const i = state.messages.findIndex(row => row.role === 'you' && row.requestId === requestId)
      const after = i >= 0 && state.messages.slice(i+1).find(row => row.role === 'liaison' && row.text)
      return !state.live && after
    },'接口人回应 '+words.slice(0,18),real ? 160_000 : 30_000)
  }
  await say(workflowWords.names)
  await say(workflowWords.family)
  await say(workflowWords.organization)
  await say(workflowWords.confirm)
  await say(workflowWords.accept)
  const reviewed = (await call('profile/imports/'+profileId)).record
  assert.ok(reviewed.items.some(item=>item.status==='saved' && item.subject==='顾青舟'),'私聊采纳应产生真实档案回执')
  const teacher = cards().find(row => row.file === original.file)?.body ?? ''
  assert.match(teacher,/aliases:.*小舟/,'更正应写入现有档案，别名未保存')
  assert.match(teacher,/aliases:.*学姐/,'第二个称呼应保留')
  assert.match(teacher,/organization: 白石书社/,'应更新现归属')
  assert.ok(teacher.includes('曾在海岬编辑部担任评审。'),'历史事实应保留')
  const family = readFileSync(join(people,'fictional-cousin.md'),'utf8')
  assert.match(family,/name: 林汐/)
  assert.match(family,/groups:.*亲友/)
  assert.ok(family.includes('表妹') && family.includes('收藏手绘地图'))
  assert.equal(cards().length,count,'别名和更名不可制造重复档案')
  console.log('PASS 主人连续更正落入原卡，别名、亲属分类与当前机构已保存')
  await say(workflowWords.schedule)
  const jobs = (await call('schedules')).schedules.filter(s => s.content === 'connector')
  assert.equal(jobs.length,1,'请求应创建一个实际可执行的定时链接器任务')
  const job=jobs[0]
  assert.equal(job.when,'daily 10:00')
  assert.ok(job.enabled && job.next)
  const instant=new Date(job.next)
  const day=slotKey(instant,'Asia/Shanghai').slice(0,10)
  const previous=new Date(Date.parse(day+'T00:00:00Z')-86_400_000).toISOString().slice(0,10)
  dailyFixture(previous)
  const before = serviceCalls()
  const tick = async (time = instant) => {
    const reply = await fetch(host.base+'/chief/api/v2/schedules/debug/tick?scope='+encodeURIComponent(scope),{
      method:'POST',headers:{cookie:host.cookie(),'x-chief-request':'1','content-type':'application/json'},
      body:JSON.stringify({now:time.toISOString()}),signal:AbortSignal.timeout(real ? 240_000 : 45_000),
    })
    assert.ok(reply.ok, '拨钟应经过正常定时执行入口')
  }
  await tick()
  const row=(await call('schedules')).schedules.find(s=>s.id===job.id)
  assert.equal(row.lastRun?.status,'delivered', '应取得时段执行回执；'+(row.lastRun?.detail ?? ''))
  const reads=serviceCalls().slice(before.length)
  assert.ok(reads.length && reads.every(r=>r.tool==='memo_search' && r.arguments.start_date===previous && r.arguments.end_date===previous),'读取窗口应取时段所在时区的前一日')
  const projectId=work.workspace?.id ?? work.id
  const project=await call('workspaces/'+projectId)
  assert.equal(project.orders.length,1,'工作区应收到实际工单')
  assert.equal(project.sessions.filter(s=>!s.delegationIds?.length).length,0,'无额外会议')
  const scheduledReview = await until(async () => {
    const candidates = (await call('profile/imports')).imports.filter(candidate=>candidate.id!==profileId)
    for (const {id} of candidates) {
      const {record} = await call('profile/imports/'+id)
      if (!record.text.includes(scheduledFact)) continue
      if (record.status==='failed') throw Error(record.issue ?? '定时资料整理失败')
      if (record.items.some(item=>item.quote.includes(scheduledFact))) return record
    }
  }, '定时资料经过原生整理后可读回来源', real ? 150_000 : 30_000)
  assert.ok(scheduledReview.connector?.receiptId,'定时读取的资料应有来源回执')
  await host.stop()
  await host.start()
  await tick()
  assert.equal(serviceCalls().length,before.length+reads.length,'重启重试同一时段不能重复调用服务')
  assert.equal((await call('workspaces/'+projectId)).orders.length,1)
  const execDay = async (offset, kind) => {
    const time = new Date(instant.getTime() + offset * 86_400_000)
    const localYesterday = slotKey(new Date(time.getTime() - 86_400_000),'Asia/Shanghai').slice(0,10)
    dailyFixture(localYesterday,kind)
    const calls = serviceCalls().length
    await tick(time)
    const outcome = (await call('schedules')).schedules.find(item=>item.id === job.id)?.lastRun
    assert.equal(outcome?.status,'delivered', '时段应处理 '+kind+'；'+(outcome?.detail ?? ''))
    assert.ok(serviceCalls().slice(calls).some(item=>item.arguments.start_date===localYesterday && item.arguments.end_date===localYesterday))
    return call('workspaces/'+projectId)
  }
  const noMatch = await execDay(1,'empty')
  assert.equal(noMatch.orders.length,1)
  assert.equal(noMatch.sessions.length,project.sessions.length,'无匹配日志不派发任何工作')
  const discussion = await execDay(2,'discussion')
  assert.equal(discussion.orders.length,1,'需要讨论时只开会话')
  const session = discussion.sessions.find(s=>!project.sessions.some(before=>before.id===s.id))
  assert.ok(session)
  const transcript=await call('workspaces/'+projectId+'/sessions/'+session.id)
  assert.ok(transcript.messages.some(m=>[m.text,m.quote].some(t=>typeof t==='string' && t.includes('索引'))),'应投递实际讨论问题')
  console.log('PASS 日志分别产生资料与工单、零动作或一次真实会话，重启重放维持同一结果')
  if (checkBlocked) {
    const failureTime = new Date(instant.getTime()+3*86_400_000)
    dailyFixture(slotKey(new Date(failureTime.getTime()-86_400_000),'Asia/Shanghai').slice(0,10),'blocked')
    await tick(failureTime)
    const failed = (await call('schedules')).schedules.find(item=>item.id===job.id)
    assert.ok(failed.lastRun.recovery?.runId,JSON.stringify(failed.lastRun))
    assert.equal(failed.lastRun.retryAt,undefined)
    const beforeCheck = serviceCalls().length
    await checkBlocked(failed.lastRun.recovery.runId)
    assert.equal(serviceCalls().length,beforeCheck,'打开核对入口不调用上游')
  }
  return async () => {
    const beforeRevoke=serviceCalls().length
    await tick(new Date(instant.getTime()+(checkBlocked ? 4 : 3)*86_400_000))
    const saved=(await call('schedules')).schedules.find(item=>item.id===job.id)
    assert.equal(saved.lastRun?.status,'failed','被撤销的定时读取应有失败回执')
    assert.equal(serviceCalls().length,beforeRevoke)
  }
}
