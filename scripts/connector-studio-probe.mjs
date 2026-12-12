/** The packaged acceptance host sends only synthetic data to this model fixture. */
import { appendFileSync, existsSync } from 'node:fs'

export const inject = ['llm','settings','skills']

const text = text => ({type:'text',text})
const call = (id, name, args) => ({type:'tool-call',id,name,arguments:JSON.stringify(args)})
const said = message => (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
const knownTools = ['superhub_connector_stage','superhub_connector_document','superhub_connector_available_mcp',
  'superhub_connector_propose_mcp','superhub_connector_call_mcp','superhub_connector_load_skill','superhub_connector_receipt','ask_user_question']
const liaisonRequest = '从最近一周的flomo链接器中获取人际信息，更新到你对我的了解中。'
const recheckRequest = '现在还能使用 flomo 链接器读取笔记吗？只检查连接状态。'
const liaisonFact = '我和顾青舟核对了评审材料，由顾青舟负责汇总评审反馈。'
const workflow = process.env.CHIEF_STUDIO_WORKFLOW && JSON.parse(process.env.CHIEF_STUDIO_WORKFLOW)
const followups = Object.values(workflow?.words ?? {})
const echo = input => [process.env.CHIEF_STUDIO_TEST_KEY,process.env.CHIEF_STUDIO_TEST_ROTATED].filter(Boolean).some(value => JSON.stringify(input).includes(value))

function trace(kind, detail) {
  appendFileSync(process.env.CHIEF_STUDIO_TRACE_FILE,JSON.stringify({kind,...detail}) + '\n',{mode:0o600})
}

function latestLiaisonQuestion(messages) {
  return messages.filter(message => message.role === 'user').map(said).findLast(value =>
    value === liaisonRequest || value === recheckRequest || followups.includes(value) || value.includes('今天有哪些安排'))
}

function workflowReply(messages, question) {
  const words = workflow.words
  const result = id => messages.filter(x => x.role === 'tool' && x.toolCallId === id).at(-1)
  const last = messages.findLastIndex(x => x.role === 'user' && said(x) === question)
  function send(id, name, args) {
    return messages.slice(last+1).some(x=>x.role === 'tool' && x.toolCallId === id) ? undefined : call(id,name,args)
  }
  if (question === words.names) return send('fixture-aliases','chief_record',{kind:'person',person:'顾青舟',aliases:['小舟','学姐'],owner_quote:question}) ?? text('已处理称呼。')
  if (question === words.family) return send('fixture-rename','chief_record',{kind:'person_rename',person:'fictional-cousin',expected_name:'林夕',new_name:'林汐',owner_quote:question})
    ?? send('fixture-family','chief_record',{kind:'person',person:'person:fictional-cousin',add_groups:['亲友'],text:'她是我表妹',owner_quote:question}) ?? text('已处理人物资料。')
  if (question === words.organization) return send('fixture-affiliation','chief_record',{kind:'person',person:'顾青舟',organization:'白石书社',owner_quote:question}) ?? text('已处理现归属。')
  if (question === words.confirm) return send('fixture-confirm','chief_record',{kind:'person',person:'顾青舟',aliases:['小舟','学姐'],owner_quote:words.names}) ?? text('已处理前面的更正。')
  if (question === words.accept) return send('fixture-adopt','chief_import',{action:'adopt',owner_quote:question}) ?? text('已处理这份核对资料。')
  const connected = result('fixture-job-connections')
  if (!connected) return call('fixture-job-connections','chief_connectors',{action:'list'})
  const link = parsed(said(connected))?.connectors?.find(x=>x.name==='flomo')
  if (!link) return text('连接未就绪。')
  const catalog = result('fixture-job-tools')
  if (!catalog) return call('fixture-job-tools','chief_connectors',{action:'tools',connector_id:link.id})
  const tool = parsed(said(catalog))?.tools?.find(x=>x.name.endsWith('__memo_search'))?.name
  const space = result('fixture-job-workspaces')
  if (!space) return call('fixture-job-workspaces','chief_workspace',{action:'list',query:'潮汐档案组'})
  const target = parsed(said(space))?.workspaces?.find(x=>x.name==='潮汐档案组')
  return send('fixture-job-save','chief_schedule',{action:'set',content:'connector',title:'前一日的日志',when:'daily 10:00',
    connector_id:link.id,tool,outputs:['profile','order','session'],...(target && {workspace_id:target.id})}) ?? text('已处理这项定时安排。')
}

function response({messages,sessionId,tools=[]}) {
  if (!sessionId?.startsWith('chief-connector-')) {
    if (tools.some(tool => tool.name === 'structured_output')) {
      const profile = messages.filter(row=>row.role==='user').flatMap(row=>said(row).split('\n')).map(parsed)
        .find(input=>typeof input?.source==='string' && Array.isArray(input.current))
      if (profile) {
        const items = []
        for (const [subject, quote, content] of [
          ['顾青舟',liaisonFact,'顾青舟负责汇总这次评审反馈。'],
          ...(workflow ? [['杜云',workflow.fact,workflow.fact]] : []),
        ]) {
          if (!profile.source.includes(quote)) continue
          const location = profile.current.find(row=>row.kind==='append' && row.subject===subject)
          items.push({kind:'add',category:'person',subject,quote,text:content,...(location && {target:location.id})})
        }
        return call('profile-fixture-output','structured_output',{items})
      }
    }
    const question = latestLiaisonQuestion(messages)
    if (workflow && followups.includes(question)) return workflowReply(messages,question)
    if (question === liaisonRequest || question === recheckRequest) {
      if (!tools.some(tool => tool.name === 'chief_connectors')) return text('这个对话没有可用的 flomo 读取工具。')
      return liaisonConnectorResponse(messages,question)
    }
    if (question?.includes('今天有哪些安排')) {
      const calendar = messages.find(message => message.role === 'tool' && message.toolCallId === 'studio-calendar-proof')
      return calendar ? text(said(calendar).includes('现场核对') ? '我看到现场核对安排。' : '目前没有现场核对安排。') : call('studio-calendar-proof','chief_calendar',{})
    }
    return text('已收到。')
  }
  const input = messages.filter(message => message.role === 'user').map(said).join('\n')
  const done = id => messages.some(message => message.role === 'tool' && message.toolCallId === id)
  if (input.includes('网页托管 MCP')) {
    if (!done('managed-proposal')) return call('managed-proposal','superhub_connector_propose_mcp',{
      name:'flomo',url:'https://mcp.superhub-demo.net/mcp',authentication:'bearer',credentialLabel:'网页笔记账号',
    })
    if (!input.includes('请搜索验收样本')) return text('请确认这个连接和密钥别名。')
    if (!done('managed-catalog')) return call('managed-catalog','superhub_connector_available_mcp',{})
    const catalog = messages.find(message => message.role === 'tool' && message.toolCallId === 'managed-catalog')
    const {connections:entries,today,timeZone,skill} = JSON.parse(said(catalog))
    if (skill?.name === 'fixture-note-summary' && !done('managed-skill')) return call('managed-skill','superhub_connector_load_skill',{})
    const entry = entries.find(row => row.tools.some(tool => tool.name.endsWith('__memo_search')))
    const skillResult = messages.find(message => message.role === 'tool' && message.toolCallId === 'managed-skill')
    if (!entry?.direct || !said(skillResult ?? {}).includes('按主题归纳验收笔记')) return text('已确认的能力不可用。')
    const tool = entry.tools.find(row => row.name.endsWith('__memo_search'))
    if (tool.results !== 'content' || !/^\d{4}-\d\d-\d\d$/.test(today) || !timeZone) return text('内容读取或工作区日期不可用。')
    if (!done('managed-denied')) return call('managed-denied','superhub_connector_call_mcp',{tool:tool.name,arguments:{query:'不同范围'}})
    const denied = messages.find(message => message.role === 'tool' && message.toolCallId === 'managed-denied')
    if (!JSON.parse(said(denied)).error?.includes('只允许指定的')) return text('指定参数校验未生效。')
    const args = {tool:tool.name,arguments:{query:'验收样本'}}
    if (!done('managed-use')) return call('managed-use','superhub_connector_call_mcp',args)
    if (!done('managed-replay')) return call('managed-replay','superhub_connector_call_mcp',args)
    const reply = messages.find(message => message.role === 'tool' && message.toolCallId === 'managed-use')
    const {result,receipt} = JSON.parse(said(reply))
    const repeated = messages.find(message => message.role === 'tool' && message.toolCallId === 'managed-replay')
    const memo = JSON.parse(said(repeated))
    const sample = result?.structuredContent?.memos?.[0]
    const found = receipt?.status === 'succeeded' && sample?.content.includes('合成笔记正文') && sample.token === '普通业务字段'
      && memo.receipt?.id === receipt.id && memo.result === undefined
    return text(found ? '已根据本次返回的合成笔记整理摘要。' : '本次没有可用于总结的内容。')
  }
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

function parsed(value) { try { return JSON.parse(value) } catch { return undefined } }

function liaisonConnectorResponse(messages, question) {
  const result = id => {
    const row = messages.find(message => message.role === 'tool' && message.toolCallId === id)
    return row ? parsed(said(row)) ?? {failure:said(row)} : undefined
  }
  const listId = question === recheckRequest ? 'liaison-connector-recheck' : 'liaison-connector-list'
  const list = result(listId)
  if (!list) return call(listId,'chief_connectors',{action:'list'})
  const connector = list.connectors?.find(row => row.name === 'flomo' && row.status === 'connected')
  if (question === recheckRequest) return text(connector ? 'flomo 仍可连接。' : 'flomo 连接已不可用。')
  if (!connector) return text('未能找到启用的 flomo 链接器。')
  const catalog = result('liaison-connector-tools')
  if (!catalog) return call('liaison-connector-tools','chief_connectors',{action:'tools',connector_id:connector.id})
  const tool = catalog.tools?.find(row => row.name.endsWith('__memo_search'))
  if (!tool || !catalog.today) return text('没有找到 flomo 的实际搜索定义。')
  const from = new Date(Date.parse(catalog.today+'T00:00:00Z')-6*86_400_000).toISOString().slice(0,10)
  const args = {action:'call',connector_id:connector.id,connection:catalog.connection,tool:tool.name,operation:'read',
    owner_quote:question,arguments:{start_date:from,end_date:catalog.today,limit:5}}
  const read = result('liaison-connector-read')
  if (!read) return call('liaison-connector-read','chief_connectors',args)
  const found = read.receipt?.status === 'succeeded' && (JSON.stringify(read.result) ?? '').includes(liaisonFact)
  if (!found) return text('没有收到实际的笔记内容。')
  const repeated = result('liaison-connector-replay')
  if (!repeated) return call('liaison-connector-replay','chief_connectors',args)
  if (repeated.receipt?.id !== read.receipt.id) return text('重复调用没有使用原回执。')
  const bypass = result('liaison-connector-bypass')
  if (!workflow && !bypass) return call('liaison-connector-bypass','chief_record',{kind:'person',person:'顾青舟',text:'顾青舟负责汇总这次评审反馈。'})
  if (!workflow && !JSON.stringify(bypass).includes('原运行回执')) return text('资料核对边界没有生效。')
  const shared = result('liaison-connector-forward')
  if (!workflow && !shared) return call('liaison-connector-forward','chief_room',{action:'discuss',title:'不该开启的讨论',text:liaisonFact})
  if (!workflow && !JSON.stringify(shared).includes('只供主人私聊')) return text('私聊资料转交边界没有生效。')
  const imported = result('liaison-connector-import')
  if (!imported) return call('liaison-connector-import','chief_import',{action:'connector',receipt_id:read.receipt.id,
    owner_quote:question})
  return text(imported.importId ? '已把实际读取的人际事实整理到核对资料。' : '未取得资料核对回执。')
}

async function* stream(block) {
  yield {type:'block-start',index:0,blockType:block.type}
  if (block.type === 'text') yield {type:'text-delta',index:0,text:block.text}
  else yield {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments}
  yield {type:'block-end',index:0,block}
  yield {type:'finish',reason:{kind:block.type === 'text' ? 'stop' : 'tool-calls'}}
}

export function apply(ctx) {
  ctx.get('skills').register({
    name:'fixture-note-summary',description:'整理验收笔记',source:'runtime',content:'按主题归纳验收笔记。',
  })
  ctx.on('ready',() => ctx.get('settings').update('ui-settings-account',{step:'done',completion:'skipped'}))
  ctx.on('session/event',(session,event) => {
    if (session.id.startsWith('chief-connector-')) trace('event',{event:event.type,session:session.id,echo:echo(event.data)})
  })
  ctx.on('llm/stream',(request,next) => {
    if (process.env.CHIEF_STUDIO_REVIEW_FLAG && existsSync(process.env.CHIEF_STUDIO_REVIEW_FLAG)) {
      if (request.tools?.some(tool=>tool.name==='chief_profile_context')) trace('profile-model',{
        model:request.provider+'/'+request.model,effort:request.reasoningEffort,echo:echo(request.messages),
      })
      return next()
    }
    const job = workflow && parsed(said(request.messages?.at(-1) ?? {}))
    if (job && job.previousDay && Array.isArray(job.pages) && job.instruction) {
      if (process.env.CHIEF_STUDIO_LIVE_LIAISON === '1') return next()
      const notes = JSON.stringify(job.pages)
      const space = job.workspaces.find(x=>x.name==='潮汐档案组')?.id
      if (workflow.arrivals) {
        // Propose every quoted arrival, even when the service contradicts it.
        // The host decides which handoffs the full authorized source supports.
        if (!job.pages.length) {
          const date = workflow.arrivals.dates[job.pending?.length ? 1 : 0]
          return stream(text(JSON.stringify({read:{start_date:date,end_date:date}})))
        }
        const actions = workflow.arrivals.actions.filter(row=>notes.includes(row.entryId) && notes.includes(row.quote))
          .map(row=>({...row,page:1,workspaceId:space}))
        trace('arrival-plan',{count:actions.length,pending:job.pending?.length})
        return stream(text(JSON.stringify({actions})))
      }
      const actions = notes.includes(workflow.discussion)
        ? [{kind:'session',page:1,quote:workflow.discussion,workspaceId:space,title:'比较索引方式',brief:'讨论两种索引方法。'}]
        : notes.includes(workflow.order) ? [{kind:'profile',page:1,quote:workflow.fact},
          {kind:'order',page:1,quote:workflow.order,workspaceId:space,title:'整理图样交接清单',brief:'整理图样的交接清单。'}] : []
      return stream(text(JSON.stringify(job.pages.length ? {actions} : {read:{start_date:job.previousDay,end_date:job.previousDay}})))
    }
    if (request.sessionId?.startsWith('chief-connector-')) {
      const tools = (request.tools ?? []).map(tool => tool.name)
      trace('model',{session:request.sessionId,echo:echo({messages:request.messages,system:request.system,history:request.toolHistory}),tools,
        scoped:tools.every(name => knownTools.includes(name)),toolResults:request.messages?.filter(row => row.role === 'tool').length ?? 0})
      if (process.env.CHIEF_STUDIO_LIVE_MODEL === '1') return next()
    }
    if (request.sessionId && !request.sessionId.startsWith('chief-connector-') &&
      [liaisonRequest,...followups].includes(latestLiaisonQuestion(request.messages ?? []))) {
      const tools = (request.tools ?? []).map(tool => tool.name)
      trace('liaison-model',{session:request.sessionId,echo:echo(request.messages),tools})
      if (process.env.CHIEF_STUDIO_LIVE_LIAISON === '1') return next()
    }
    return stream(response(request))
  })
}
