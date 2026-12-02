/** The packaged acceptance host sends only synthetic data to this model fixture. */
import { appendFileSync } from 'node:fs'

export const inject = ['llm','settings']

const text = text => ({type:'text',text})
const call = (id, name, args) => ({type:'tool-call',id,name,arguments:JSON.stringify(args)})
const said = message => (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
const knownTools = ['superhub_connector_stage','superhub_connector_document','superhub_connector_available_mcp','superhub_connector_receipt','ask_user_question']
const echo = input => [process.env.CHIEF_STUDIO_TEST_KEY,process.env.CHIEF_STUDIO_TEST_ROTATED].filter(Boolean).some(value => JSON.stringify(input).includes(value))

function trace(kind, detail) {
  appendFileSync(process.env.CHIEF_STUDIO_TRACE_FILE,JSON.stringify({kind,...detail}) + '\n',{mode:0o600})
}

function response({messages,sessionId}) {
  if (!sessionId?.startsWith('chief-connector-')) {
    if (messages.some(message => said(message).includes('今天有哪些安排'))) {
      const calendar = messages.find(message => message.role === 'tool' && message.toolCallId === 'studio-calendar-proof')
      return calendar ? text(said(calendar).includes('现场核对') ? '我看到现场核对安排。' : '目前没有现场核对安排。') : call('studio-calendar-proof','chief_calendar',{})
    }
    return text('已收到。')
  }
  const input = messages.filter(message => message.role === 'user').map(said).join('\n')
  const done = id => messages.some(message => message.role === 'tool' && message.toolCallId === id)
  if (input.includes('已有日历 MCP')) {
    const published = input.includes('公开目录')
    const connection = published ? 'calendar-public' : 'calendar-trial'
    if (!done('mcp-catalog')) return call('mcp-catalog','superhub_connector_available_mcp',{})
    if (!done('mcp-plan')) return call('mcp-plan','superhub_connector_stage',{spec:{
      title:published ? '公开日历目录' : '已连接的日历目录',operation:'读取日历目录',service:'测试 MCP 服务',resource:published ? '公开' : '已登录账号',effect:'read',
      transport:{type:'mcp',connection,tool:`mcp__${connection}__list_calendars`,args:{}},
      output:published ? {mode:'rows',root:'calendars',fields:{name:'summary'}} : {mode:'status'},
    }})
    return text('已找到 DSH 连接及读取目录的操作。')
  }
  if (input.includes('验收回执')) {
    if (!done('studio-receipt')) return call('studio-receipt','superhub_connector_receipt',{})
    return text('已核对执行回执。')
  }
  if (input.includes('清单日历') && !input.includes('交付小组')) {
    if (!done('studio-question')) return call('studio-question','ask_user_question',{questions:[{id:'list',question:'要读取哪份清单？',options:[{label:'交付小组'},{label:'个人记录'}]}]})
    return text('等你确认清单后继续。')
  }
  const calendar = input.includes('清单日历')
  const write = input.includes('新增设备')
  const base = calendar ? 'https://tasks.superhub-demo.net' : 'https://stations.superhub-demo.net'
  if (!done('studio-docs')) return call('studio-docs','superhub_connector_document',{url:base + '/manual'})
  if (!done('studio-plan')) return call('studio-plan','superhub_connector_stage',{spec:calendar ? {
    title:'交付清单日历',operation:'读取交付小组任务',service:'试点任务服务',resource:'交付小组',effect:'read',
    transport:{type:'http',url:base + '/v1/tasks',method:'GET',query:{list:'delivery'},credential:{type:'bearer'}},
    output:{mode:'rows',root:'items',fields:{id:'taskId',title:'name',start:'dueAt'}},calendar:'details',
  } : write ? {
    title:'登记设备',operation:'新增设备',service:'试点设备服务',resource:'轴温传感器',effect:'write',
    transport:{type:'http',url:base + '/v4/devices',method:'POST',body:{label:'轴温传感器'},idempotencyHeader:'idempotency-key'},
    output:{mode:'status'},
  } : {
    title:'公开站点状态',operation:'读取设备状态',service:'试点设备服务',resource:'轴温传感器',effect:'read',
    transport:{type:'http',url:base + '/v4/status/axle',method:'GET'},output:{mode:'record',fields:{status:'operating',checked:'checked'}},
  }})
  return text('方案已整理，可以核对操作并试运行。')
}

async function* stream(block) {
  yield {type:'block-start',index:0,blockType:block.type}
  if (block.type === 'text') yield {type:'text-delta',index:0,text:block.text}
  else yield {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments}
  yield {type:'block-end',index:0,block}
  yield {type:'finish',reason:{kind:block.type === 'text' ? 'stop' : 'tool-calls'}}
}

export function apply(ctx) {
  ctx.on('ready',() => ctx.get('settings').update('ui-settings-account',{step:'done',completion:'skipped'}))
  ctx.on('session/event',(session,event) => {
    if (session.id.startsWith('chief-connector-')) trace('event',{event:event.type,session:session.id,echo:echo(event.data)})
  })
  ctx.on('llm/stream',(request,next) => {
    if (request.sessionId?.startsWith('chief-connector-')) {
      const tools = (request.tools ?? []).map(tool => tool.name)
      trace('model',{session:request.sessionId,echo:echo({messages:request.messages,system:request.system,history:request.toolHistory}),tools,
        scoped:tools.every(name => knownTools.includes(name)),toolResults:request.messages?.filter(row => row.role === 'tool').length ?? 0})
      if (process.env.CHIEF_STUDIO_LIVE_MODEL === '1') return next()
    }
    return stream(response(request))
  })
}
