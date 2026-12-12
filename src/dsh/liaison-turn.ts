import type { Agent, SessionEventLike, Tools } from './ports.ts'

/** Only self-contained, ordinary conversation. An uncertain request, edit, attachment or interruption gets
 * the usual catalogue. The independent guard and the host's own schema validation remain installed. */
const optional = ['chief_connector', 'chief_connectors', 'chief_staff', 'chief_record', 'chief_import',
  'chief_export', 'chief_settings', 'chief_ui', 'chief_schedule', 'chief_room_note']

export class LiaisonTurnTools {
  private lift?: () => void
  private selected?: string
  constructor(private tools: Pick<Tools,'schemas'>) {}

  observe(id: string) {
    if (id !== this.selected) this.reset()
  }

  reset() {
    try { this.lift?.() } catch { /* agent was disposed */ }
    this.lift = undefined
    this.selected = undefined
  }

  start(agent: Agent, requestId: string, text: string) {
    this.reset()
    if (process.env.CHIEF_LIAISON_FULL_TOOLS === '1') return
    const question = text.trim().replace(/[。！!？?]+$/u, '')
    if (!/^(?:你好(?:呀|啊)?|您好|早上好|晚上好|谢谢|辛苦了|你是谁|hi|hello|[\d .+*/()-]{3,50}(?:等于几|是多少)?)$/iu.test(question)) return
    try {
      // DSH resolves first-step tools before emitting user/message, and rejects the entire mask for one unknown name.
      const deny = this.tools.schemas?.(agent).map(tool => tool.name).filter(name => optional.includes(name))
      if (deny?.length) {
        this.lift = agent.ctx?.tools?.restrict({deny})
        this.selected = requestId
      }
    } catch { /* unsupported host keeps full definitions */ }
  }
}

type Stage = 'received' | 'quick' | 'recall' | 'admitted' | 'firstTool' | 'firstReply' | 'finished'

/** Opt-in, bounded timings only. Correlation IDs never leave memory. Parallel preflight durations overlap;
 * the other stages are cumulative from receipt. The first visible text excludes tool calls and reasoning. */
export class LiaisonTiming {
  private pending = new Map<string, number>()
  private active?: {start: number; tools: number; replied: boolean}
  constructor(private emit: (line: string) => void) {}

  private record(stage: Stage, start: number, outcome: string, calls = 1) {
    this.emit('chief-turn ' + JSON.stringify({role:'liaison', stage, ms:Math.round(performance.now() - start), outcome, calls}))
  }

  receive(id: string) {
    if (this.pending.size >= 64) this.pending.delete(this.pending.keys().next().value!)
    const start = performance.now()
    this.pending.set(id, start)
    this.record('received', start, 'ok')
  }

  async measure<T>(stage: 'quick' | 'recall', work: () => Promise<T>, outcome: (value: T) => string) {
    const start = performance.now()
    try {
      const result = await work()
      this.record(stage, start, outcome(result))
      return result
    } catch (error) {
      this.record(stage, start, 'failed')
      throw error
    }
  }

  admit(id: string) {
    const start = this.pending.get(id)
    this.pending.delete(id)
    this.active = start === undefined ? undefined : {start, tools: 0, replied: false}
    if (start !== undefined) this.record('admitted', start, 'ok')
  }

  observe(event: SessionEventLike) {
    const turn = this.active
    if (!turn) return
    if (event.type === 'tool/call' && ++turn.tools === 1) this.record('firstTool', turn.start, 'called')
    if (event.type === 'assistant/message' && !turn.replied) {
      const data = event.data as {message?: {content?: {type?: string; text?: string}[]}} | undefined
      if (data?.message?.content?.some(block => block.type === 'text' && block.text?.trim())) {
        turn.replied = true
        this.record('firstReply', turn.start, 'text')
      }
    }
    if (event.type === 'turn/end') {
      this.record('finished', turn.start, turn.replied ? 'text' : 'silent', turn.tools)
      this.active = undefined
    }
  }
}
