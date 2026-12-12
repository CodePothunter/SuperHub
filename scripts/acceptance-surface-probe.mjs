/** Installed only in a disposable host. Team calls, tool dispatch and inboxes are native. */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
export const inject = ['agents', 'agentTeams', 'connection', 'llm', 'sessionController', 'sessionQuery', 'sessions', 'subagents', 'tools', 'webServer', 'workspaceRegistry']

export function apply(ctx) {
  const active = new Map(), calls = new Map(), batches = new Map()
  const admissions = new Map()
  if (process.env.CHIEF_P1 === '1') ctx.on('agent/pre-step', async ({agent}, next) => {
    const decision = await next()
    admissions.set(agent.id, { decision:decision.kind, visible:!!ctx.tools.get('chief_room_note',agent),
      denied:!!ctx.tools.checkGuards({agent,name:'chief_room_note'}) })
    return decision
  }, {prepend:true})
  const credentialProbe = process.env.CHIEF_PROBE_FILE ? readFileSync(process.env.CHIEF_PROBE_FILE, 'utf8') : undefined
  const noop = name => ctx.tools.register({
    name, description: '验收用无副作用探针', parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async () => { batches.set(name, (batches.get(name) ?? 0) + 1); return { ran: true } },
  })
  for (const name of ['fixture_write', 'fixture_read_named_write', 'remote_fixture_forward']) noop(name)
  if (process.env.CHIEF_ACCEPTANCE_REAL_MODEL !== '1') ctx.on('llm/stream', (request, next) => {
    if (request.system?.includes('判断主页接口人该续聊还是另开会话')) return (async function* () {
      const text = process.env.CHIEF_FIXTURE_SESSION_CHOICE === 'new' ? 'new' : 'continue'
      yield {type:'text-delta',index:0,text}
      yield {type:'finish',reason:{kind:'stop'}}
    })()
    const agent = ctx.agents.get(request.sessionId)
    if (!agent) return next()
    calls.set(agent.id, (calls.get(agent.id) ?? 0) + 1)
    return (async function* () {
      const gate = active.get(agent.id)
      if (gate) { gate.started = true; await gate.promise }
      let text = '原生验收回合完成'
      const input = JSON.stringify(request.messages)
      if (process.env.CHIEF_P1 === '1') {
        const check = /P1_START (chief-room-[a-f0-9]+:\d+(?::\d+)?)/.exec(input)
        if (check && !input.includes('p1-check-call')) {
          const call = { type: 'tool-call', id: 'p1-check-call', name: 'chief_room_note', arguments: JSON.stringify({
            action:'parallel_check', source:check[1], batch:'trial', tasks:['P1_FAST','P1_SLOW'] }) }
          yield { type:'block-start', index:0, blockType:'tool-call' }
          yield { type:'tool-call-delta', index:0, id:call.id, name:call.name, argumentsDelta:call.arguments }
          yield { type:'block-end', index:0, block:call }
          yield { type:'finish', reason:{kind:'tool-calls'} }
          return
        }
        if (!check && (input.includes('P1_FAST') || input.includes('P1_SLOW'))) {
          if (['send_message','subagent','chief_room_note','bash'].some(name => ctx.tools.get(name,agent))) throw Error('branch tools exposed')
          if (input.includes('P1_SLOW')) {
            let release
            const promise = new Promise(resolve => { release = resolve })
            active.set(agent.id, { release, promise })
            await promise
            active.delete(agent.id)
          }
          text = input.includes('P1_FAST') ? 'FIRST_RESULT' : 'SECOND_RESULT'
        }
        if (check && input.includes('p1-check-call')) text = input.includes('FIRST_RESULT') && input.includes('SECOND_RESULT') ? 'P1_JOINED' : 'P1_MISSING'
      }
      // Opt-in only. The original T09 fixture below deliberately emits plain text.
      const question = process.env.CHIEF_P0_DECISION === '1' && /P0_ASK_OWNER (chief-room-[a-f0-9]+:\d+(?::\d+)?)/.exec(input)
      if (question && !input.includes('p0-decision-call')) {
        const call = { type: 'tool-call', id: 'p0-decision-call', name: 'chief_room_note',
          arguments: JSON.stringify({ action: 'ask_owner', source: question[1], text: 'PRIVATE_P0_QUESTION' }) }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index: 0, block: call }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (input.includes('T10_READONLY_LOOKUP')) text = 'fixture reply'
      if (input.includes('T09_PERSONAL_DECISION')) text = '请主人决定测试窗口是否为周四。'
      if (input.includes('已拒绝，请说明依据缺口')) text = '仓库未获授权，现阶段只保留可见公共依据。'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 2100, outputTokens: 16, totalTokens: 2116 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  })

  ctx.webServer.register({ kind: 'exact', path: '/chief-acceptance-surface', async handler(req, res) {
    const reject = ctx.connection.requestRejection(req)
    if (reject || req.method !== 'POST' || req.headers['x-chief-request'] !== '1') { res.writeHead(reject || 403); res.end(); return }
    const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    try {
      let raw = ''
      for await (const chunk of req) { raw += chunk; if (raw.length > 200000) throw Error('acceptance request exceeds limit') }
      const body = JSON.parse(raw), signal = AbortSignal.timeout(16000)
      if (body.action === 'complete-test-onboarding') {
        await ctx.get('settings').update('ui-settings-account', { step: 'done', completion: 'skipped' })
        return json(200, { complete: true })
      }
      if (body.action === 'observe') {
        const observation = await ctx.sessionQuery.observeSession(body.session, { projectionMode: 'none', signal })
        try {
          return json(200, { messageHits: Object.fromEntries(body.markers.map(marker => [marker, observation.events.some(event =>
            ['user/message', 'system/message'].includes(event.type) && JSON.stringify(event.data).includes(marker))])),
          toolCalls: observation.events.filter(event => event.type === 'tool/call').map(event => event.data.name) })
        } finally { observation[Symbol.dispose]() }
      }
      if (body.action === 'create-root') {
        const workspace = await ctx.workspaceRegistry.create(body.brain, '验收用第二大脑')
        await ctx.sessionController.create({ sessionId: body.session, workspaceId: workspace.id, title: body.session })
      }
      const resolved = await ctx.sessionController.resolveAgent(body.session)
      if ('error' in resolved) throw Error('native session unavailable')
      const lead = resolved.agent
      if (body.action === 'create-root') return json(200, { session: lead.id })
      if (body.action === 'policy') return json(200, {
        visible: !!ctx.tools.get(body.name, lead), guard: ctx.tools.checkGuards({ agent: lead, name: body.name }),
      })
      const modern = typeof ctx.subagents.listDescendants === 'function'
      const members = async () => {
        if (!modern) return ctx.agentTeams.listMembers(lead)
        const rows = await ctx.subagents.listDescendants(lead.id, signal)
        const descendants = rows.filter(m => m.kind === 'child' && m.mode === 'continuable').map(m => ({id: m.id, name: m.path ?? m.id, role: 'teammate', status: ctx.agents.get(m.id)?.status ?? 'inactive'}))
        return [{id: lead.id, name: 'lead', role: 'lead', status: lead.status}, ...descendants]
      }
      const member = async name => {
        const found = (await members()).find(m => m.name === name)
        if (!found) throw Error('native test member unavailable')
        return found
      }
      async function hold(name) {
        if (!name || name === 'lead') return lead
        const row = await member(name)
        if (!ctx.agents.get(row.id)) {
          if (!active.has(row.id)) {
            let release
            const promise = new Promise(resolve => { release = resolve })
            active.set(row.id, { release, promise })
            await ctx.subagents.prompt({ requestId: 'fixture-' + randomUUID(), childSessionId: row.id,
              ...(!modern && {parentSessionId:lead.id, mode:'continuable'}), delivery: 'queue', content: [{ type: 'text', text: '验收控制回合' }] }, signal)
          }
          for (let i = 0; i < 150 && !active.get(row.id)?.started; i++) await new Promise(resolve => setTimeout(resolve, 25))
        }
        const agent = ctx.agents.get(row.id)
        if (!agent) throw Error('native test member did not hydrate')
        return agent
      }
      if (process.env.CHIEF_P1 === '1' && body.action === 'resume-member') {
        const id = (await member(body.actor)).id
        admissions.delete(id)
        await ctx.subagents.prompt({ requestId:'resume-' + randomUUID(), childSessionId:id, delivery:'queue',
          content:[{type:'text',text:'权限验证'}] }, signal)
        return json(200,{id})
      }
      if (process.env.CHIEF_P1 === '1' && body.action === 'check-state') {
        if (body.release) active.get(body.release)?.release()
        return json(200, { waiting:[...active.keys()], calls:Object.fromEntries(calls), admissions:Object.fromEntries(admissions) })
      }
      if (body.action === 'arm') {
        let release
        const promise = new Promise(resolve => { release = resolve })
        active.set((await member(body.actor ?? 'lead')).id, { release, promise })
        return json(200, { armed: true })
      }
      if (body.action === 'flush') {
        await ctx.sessions.flush(lead.session)
        return json(200, { flushed: true, gated: !!active.get(lead.id)?.started })
      }
      if (body.action === 'task') {
        const agent = await hold(body.actor)
        const result = body.update ? await ctx.agentTeams.updateTask(agent, body.update) : await ctx.agentTeams.createTask(agent, body.task)
        return json(200, result)
      }
      if (body.action === 'spawn') {
        for (const name of body.names) {
          const prompt = [{ type: 'text', text: '验收用启动，保持原生会话。' }]
          if (modern) await ctx.subagents.startActivation({parent: lead, name, label:'隔离验收成员', prompt, provider:'spawn', delivery:'parent', signal})
          else await ctx.agentTeams.spawnTeammate(lead, { name, description: '隔离验收成员', prompt, context: 'fresh', provider: 'spawn', signal })
        }
        return json(200, { members: await members() })
      }
      if (body.action === 'release') {
        for (const name of body.names) {
          const id = (await member(name)).id
          active.get(id)?.release(); active.delete(id)
        }
        return json(200, { released: true })
      }
      if (body.action === 'send') {
        const sender = await hold(body.actor)
        const content = [{ type:'text', text:body.text }]
        if (modern) await ctx.subagents.sendMessage(sender, (await member(body.target)).id, content, {signal})
        else await ctx.agentTeams.sendMessage(sender, { target: body.target, content, signal })
        return json(200, { from: sender.id })
      }
      if (body.action === 'seed') {
        const agent = await hold(body.actor)
        agent.send({ id: randomUUID(), role: 'user', source: { kind: 'user', rpcId: body.rpcId ?? randomUUID() },
          content: [{ type: 'text', text: body.text }] }, 'next-turn', false)
        await ctx.sessions.flush(agent.session)
        return json(200, { agent: agent.id })
      }
      if (body.action === 'tool') {
        const agent = await hold(body.actor)
        const { results } = await ctx.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'acceptance-' + randomUUID(), name: body.name, arguments: JSON.stringify(body.args ?? {}) }] })
        const result = results[0].result
        const serialized = JSON.stringify(result)
        if (credentialProbe && serialized.includes(credentialProbe)) return json(200, { ok: !result.isError, credentialHit: true })
        return json(200, result.isError ? { ok: false, message: result.error.message, code: result.error.code } : { ok: true, value: result.value })
      }
      if (body.action === 'snapshot') {
        const rows = []
        for (const member of await members()) {
          const observation = await ctx.sessionQuery.observeSession(member.id, { projectionMode: 'none', signal })
          try {
            const snapshot = observation.events
            rows.push({ name: member.name, id: member.id, status: member.status, calls: calls.get(member.id) ?? 0,
              credentialHit: !!credentialProbe && JSON.stringify(snapshot).includes(credentialProbe),
              inputIds: snapshot.filter(e => e.type === 'user/message').flatMap(e => e.data.source?.rpcId ? [e.data.source.rpcId] : []),
              peerInputs: snapshot.filter(e => e.type === 'user/message' && e.data.source?.kind === 'agent-message').flatMap(e =>
                e.data.content.filter(block => block.type === 'text').map(block => block.text)) })
          } finally { observation[Symbol.dispose]() }
        }
        return json(200, { members: rows, noops: Object.fromEntries(batches) })
      }
      throw Error('unknown acceptance action')
    } catch (error) { json(400, { error: String(error) }) }
  } })
}
