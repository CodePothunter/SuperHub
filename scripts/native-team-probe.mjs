/** Test-only host plugin, installed only in the disposable smoke-test DSH_HOME. */
export const name = 'chief-native-team-probe'
export const inject = ['agentTeams', 'sessionController', 'webServer', 'connection', 'agents', 'sessionQuery', 'llm', 'subagents', 'tools']
export function apply(ctx) {
  // Keep only fixture-native turns alive long enough to inspect transport, without a model account.
  ctx.on('llm/stream', (request, next) => {
    const candidate = ctx.agents.get(request.sessionId)
    if (!candidate) return next()
    try { if (!ctx.subagents.rootOf(candidate).id.startsWith('chief-room-')) return next() } catch { return next() }
    return (async function* () {
      await new Promise(resolve => setTimeout(resolve, 5000))
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  })
  ctx.webServer.register({ kind: 'exact', path: '/chief-native-team-probe', handler: async (req, res) => {
    const rejection = ctx.connection.requestRejection(req)
    if (rejection || req.method !== 'POST' || req.headers['x-chief-request'] !== '1') { res.writeHead(rejection || 403); res.end(); return }
    try {
      let raw = ''; for await (const part of req) { raw += part; if (raw.length > 4096) throw new Error('body too large') }
      const { session } = JSON.parse(raw)
      const resolved = await ctx.sessionController.resolveAgent(session)
      if ('error' in resolved) throw new Error('lead unavailable')
      const lead = resolved.agent
      const signal = AbortSignal.timeout(15000)
      if (!ctx.agentTeams.isEnabled(lead)) throw new Error('room Team mode is disabled')
      if (!ctx.tools.checkGuards({ agent: lead, name: 'run_code' })) throw new Error('room program execution must be guarded')
      const task = await ctx.agentTeams.createTask(lead, { subject: '原生共享任务', description: '核对原生讨论投递' }, signal)
      for (const name of ['researcher', 'engineer']) {
        await ctx.subagents.startActivation({ parent: lead, name, label: 'Native transport acceptance fixture',
          prompt: [{ type: 'text', text: 'Transport fixture. No external operations.' }], provider: 'spawn', delivery: 'parent', signal })
      }
      const descendants = await ctx.subagents.listDescendants(lead.id, signal)
      const members = [{id:lead.id,name:'lead'}, ...descendants.filter(m => m.kind === 'child' && m.mode === 'continuable').map(m => ({id:m.id,name:m.path}))]
      const researcher = { agent: ctx.agents.get(members.find(m => m.name === 'researcher').id) }
      const engineerId = members.find(m => m.name === 'engineer').id
      if (!researcher.agent) throw new Error('native child unavailable: ' + JSON.stringify(members))
      const humanRequest = { requestId: 'native-human-request', childSessionId: engineerId, delivery: 'steer', content: [{ type: 'text', text: 'native-human-acceptance-message' }] }
      const human = await ctx.subagents.prompt(humanRequest, signal)
      const receipt = await ctx.subagents.sendMessage(researcher.agent, engineerId, [{ type: 'text', text: 'native-a2a-acceptance-message' }], { signal })
      const observation = await ctx.sessionQuery.observeSession(engineerId, { projectionMode: 'none' })
      const events = observation.events
      observation[Symbol.dispose]()
      const inputs = events.flatMap(e => e.type === 'agent/inbox/spliced' ? e.data.inserted : e.type === 'user/message' ? [e.data] : [])
      const received = inputs.some(m => m.source?.kind === 'agent-message' && m.source.senderSessionId === researcher.agent.id)
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ members, taskId: task.id, receipt, received, humanAccepted: !!human.messageId, humanCount: new Set(inputs.filter(m => m.source?.kind === 'user' && m.source.rpcId === 'native-human-request').map(m => m.id)).size }))
    } catch (e) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(e) })) }
  } })
}
