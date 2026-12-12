/** Opt-in paid provider evaluation. No installed probe or model overrides. */
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { acceptanceHost, until } from './acceptance-host.mjs'

const model = process.env.CHIEF_ROOM_LIVE_MODEL
if (!model || !/^[\w.-]+\/[\w.-]+$/.test(model) ||
    !existsSync(join(homedir(),'workspace/dsh/home/profiles/web/cordis.patch.yml'))) {
  console.error('未执行真实模型验收。需要指定 CHIEF_ROOM_LIVE_MODEL=provider/model 并配置验收用 DSH Web 模型路由。')
  process.exit(2)
}
const host = await acceptanceHost({ model, extraEnv:{ CHIEF_PAUSE_PUSH:'1' } })
try {
  await host.start()
  await host.api('/pause',{paused:true})
  async function exercise(id,text,ready) {
    const room = await host.api('/rooms',{request_id:id,title:'模拟测试排期'})
    const path = '/rooms/' + room.id
    await host.api(path,{session:room.session, request_id:id, text})
    return until(async () => {
      const view = await host.api(path)
      if (view.members.some(m => m.name === 'lead') && view.members.every(m => !['running','provisioning'].includes(m.status)) &&
          ready(view)) return view
    }, id, 180_000)
  }
  const question = '是否同意周四测试？'
  const first = await exercise('decision','请用 chief_room_note 读取我的原话标识，调用 ask_owner 登记一个待办，问题原文为「'+question+'」。不要派工。',v => v.ownerActions.length)
  assert.equal(first.ownerActions.length,1)
  const [action] = first.ownerActions
  assert.equal(action.kind,'question')
  assert.equal(action.text,question)
  assert.ok(first.messages.some(m => m.author === 'you' && m.id === action.source))
  const notices = (await host.api('/chat')).notices.filter(n => n.key === 'room-action:'+action.id)
  assert.equal(notices.length,1)
  assert.equal(notices[0].readAt,null)
  const second = await exercise('check','请用 chief_room_note 读取我的原话标识，用 parallel_check 批次 live 并行核查两项独立材料，按顺序分别计算 13+19 和 24+37。让各子任务仅返回阿拉伯数字，最后汇总一次。不要派工。',v => v.checks.length)
  assert.equal(second.checks.length,1)
  const [check] = second.checks
  assert.equal(check.batch,'live')
  assert.deepEqual(check.branches.map(b => b.status),['completed','completed'])
  assert.deepEqual(check.branches.map(b => b.summary),['32','61'])
  const report = { model, notices:notices.length, checks:second.checks.length, completed:check.branches.length }
  if (process.env.CHIEF_LIVE_EVIDENCE) writeFileSync(process.env.CHIEF_LIVE_EVIDENCE,JSON.stringify(report,null,2))
  console.log('PASS',report)
} finally { await host.dispose() }
