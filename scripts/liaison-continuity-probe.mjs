/** Observations for the disposable DSH host. No conversation text leaves the observer. */
import { createHash } from 'node:crypto'

export const inject = ['llm', 'webServer', 'connection']

const digest = text => createHash('sha256').update(text.trim()).digest('hex')
const contentText = content => Array.isArray(content) ? content.filter(block => block?.type === 'text').map(block => block.text).join('\n\n') : ''
const articleCues = ['Agent Harness', 'Lance Martin', '反复核验', '固定流程', '强制分工', '资源信号']

export function apply(ctx) {
  const routes = []
  const marker = process.env.CHIEF_CONTINUITY_MEMORY_MARKER
  ctx.on('llm/stream', (request, next) => {
    const messages = request.messages ?? []
    const system = typeof request.system === 'string' ? request.system
      : messages.filter(message => message.role === 'system').map(message => contentText(message.content)).join('\n')
    const quick = system.includes('判断主页接口人该续聊还是另开会话')
    const session = typeof request.sessionId === 'string' ? request.sessionId : null
    if (quick || session) {
      const owner = messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')
      const ownerText = owner && contentText(owner.content)
      const context = [system, ...messages.map(message => contentText(message.content))].join('\n')
      const strategist = context.includes('〔群成员身份〕你是「谋士」')
      const row = {
        quick, session,
        model: typeof request.provider === 'string' && typeof request.model === 'string' ? `${request.provider}/${request.model}` : null,
        effort: request.reasoningEffort ?? null,
        owner: ownerText ? digest(ownerText) : null,
        memory: !!marker && context.includes(marker),
        strategist,
        ...(strategist && {articleCues:articleCues.filter(cue => context.includes(cue)).length}),
      }
      routes.push(row)
      if (quick) return (async function* observeDecision() {
        const started = Date.now()
        let output = ''
        try {
          for await (const event of await next()) {
            if (event.type === 'text-delta' && output.length < 32) output += event.text
            yield event
          }
        } finally {
          const [answer] = output.trim().toLowerCase().split(' ')
          row.decision = answer === 'continue' || answer === 'new' ? answer : null
          row.durationMs = Date.now() - started
        }
      })()
    }
    return next()
  })
  ctx.webServer.register({ kind: 'exact', path: '/chief-continuity-probe', handler(req, res) {
    const rejection = ctx.connection.requestRejection(req)
    if (rejection || req.method !== 'GET') { res.writeHead(rejection || 405); res.end(); return }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(routes))
  } })
}
