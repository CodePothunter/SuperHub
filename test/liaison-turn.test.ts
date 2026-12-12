import {afterEach, expect, it, vi} from 'vitest'
import {LiaisonTiming, LiaisonTurnTools} from '../src/dsh/liaison-turn.ts'
import type {Agent} from '../src/dsh/ports.ts'

afterEach(() => vi.unstubAllEnvs())

it('寒暄的临时限制只影响本轮；任何实体请求、能力查询或恢复开关仍沿用宿主完整定义', () => {
  vi.stubEnv('CHIEF_LIAISON_FULL_TOOLS','0')
  const lift = vi.fn()
  const restrict = vi.fn((_filter: {deny: string[]}) => lift)
  const agent = {ctx:{tools:{restrict}}} as unknown as Agent
  const rules = new LiaisonTurnTools({schemas:() => [{name:'chief_connectors'},{name:'chief_workspace'}]})
  rules.start(agent,'qa','你好！')
  rules.observe('qa')
  expect(lift).not.toHaveBeenCalled()
  const denied = restrict.mock.calls[0]![0].deny
  expect(denied).toContain('chief_connectors')
  for (const required of ['chief_workspace','chief_order_followup','chief_memory','chief_lookup','chief_ticket']) {
    expect(denied).not.toContain(required)
  }
  for (const text of ['你能做什么','你好，看看我的连接器','帮我列出所有幕僚','继续写','进度如何','还记得我的偏好吗','请谋士写博客','整理资料']) {
    rules.start(agent,'task',text)
  }
  expect(lift).toHaveBeenCalledOnce()
  vi.stubEnv('CHIEF_LIAISON_FULL_TOOLS','1')
  rules.start(agent,'test','你好')
  expect(restrict).toHaveBeenCalledOnce()
})

it('诊断只输出角色、阶段、结果类、计数和耗时，跳过思考和工具参数，不关联其他消息', async () => {
  const rows:string[] = []
  const timing = new LiaisonTiming(line => rows.push(line))
  const event = (type:string, data:unknown) => timing.observe({type,seq:1,time:1,data})
  timing.receive('secret-user-id')
  await timing.measure('recall',async () => ({text:'secret-user-text'}),() => 'none')
  timing.admit('secret-user-id')
  event('assistant/message',{message:{content:[{type:'reasoning',text:'secret-reason'}]}})
  event('tool/call',{name:'secret-tool'})
  event('tool/call',{name:'secret-tool'})
  for (let i=0;i<2;i++) event('assistant/message',{message:{content:[{type:'text',text:'secret-answer'}]}})
  event('turn/end',{})
  event('tool/call',{})
  expect(rows.join('')).not.toContain('secret')
  const metrics = rows.map(row => JSON.parse(row.slice('chief-turn '.length)))
  expect(metrics.map(row => row.stage)).toEqual(['received','recall','admitted','firstTool','firstReply','finished'])
  expect(metrics.at(-1)).toMatchObject({outcome:'text',calls:2})
})
