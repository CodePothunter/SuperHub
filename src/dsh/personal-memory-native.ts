/**
 * 个人记忆进入原生请求（子任务 ②）：与 NativeExperience 同一种做法。
 *
 * - 回合开始前异步 `prepare` 一次，结果绑定到这一轮、这位读者。
 * - 同步的提示钩子 `prompt` 只取准备好的结果；取用前再核对一次，失效就丢弃，本轮不带记忆。
 * - `llm/stream` 中间件 `request`：请求里留着的记忆版本标记必须仍对这位读者可用，否则拒绝这次请求（宿主随后换段）；
 *   本轮的记忆块确实在请求里、模型开始回应时才记“已送达”。
 * 日志只写 ID 和条数。
 */
import { MEMORY_BINDING, MemoryStaleError, memoryRefsInText, type MemoryDeliveryTarget, type MemoryReader, type MemoryRef,
  type MemoryTurnContext, type PreparedMemory } from '../core/personal-memory.ts'
import type { PersonalMemoryService } from './personal-memory.ts'
import type { LlmToolRequest, SessionEventLike } from './ports.ts'

export type NativeMemoryPort = Pick<PersonalMemoryService, 'prepareTurn' | 'assertCurrent' | 'recordDelivery' | 'historyUsable'>

interface Pending { prepared: PreparedMemory; target: MemoryDeliveryTarget; included: boolean; delivered: boolean; dropped: boolean }

type Message = {content?: readonly {type: string; text?: string}[]; source?: {kind?: string}}

/** 原生会话事件里系统提示和运行时上下文的文字行（本轮之前注入过的记忆块就在这里）。 */
export function contextLines(events: readonly SessionEventLike[]): string[] {
  return events.flatMap(event => {
    const data = event.data as (Message & {message?: Message}) | undefined
    const message = event.type === 'system/message' ? data?.message : event.type === 'user/message' && data?.source?.kind === 'runtime-context' ? data : undefined
    return message?.content?.flatMap(block => block.type === 'text' && block.text ? block.text.split('\n') : []) ?? []
  })
}

/** 文字里所有记忆版本标记合起来的 refs；标记行坏了返回 undefined（按“含未知记忆”处理）。 */
export function boundRefs(lines: readonly string[]): MemoryRef[] | undefined {
  const bound = lines.filter(line => line.includes(MEMORY_BINDING))
  if (!bound.length) return []
  return memoryRefsInText(bound.join('\n'))
}

export class NativePersonalMemory {
  private readonly pending = new Map<string, Pending>()

  /**
   * `keyOf`：原生会话 id → 这位读者的槽位（接口人各段共用一个槽位）；不是记忆读者的会话返回 undefined。
   * `readerOf`：没有准备结果时，按槽位核对历史标记用的读者。
   */
  constructor(private readonly port: NativeMemoryPort, private readonly keyOf: (sessionId: string) => string | undefined,
    private readonly readerOf: (key: string) => MemoryReader | undefined, private readonly problem: (error: unknown) => void = () => {}) {}

  /** 回合开始前准备一次。出错时本轮不用记忆，普通聊天照常。 */
  async prepare(key: string, context: MemoryTurnContext, target: MemoryDeliveryTarget, signal?: AbortSignal): Promise<PreparedMemory> {
    this.pending.delete(key)
    let prepared: PreparedMemory
    try { prepared = await this.port.prepareTurn(context, signal) }
    catch (error) {
      this.problem(error)
      prepared = {turnId: context.turnId, reader: context.reader, epoch: 0, facts: [], refs: [], text: '', outcome: 'unavailable'}
    }
    this.pending.set(key, {prepared, target, included: false, delivered: false, dropped: false})
    return prepared
  }

  /**
   * 同步提示钩子：只取准备好的结果。取用前核对一次，失效就丢弃。
   * `turnId`：当前回合对应的主人发言；给了就只在准备结果属于这一句时注入（排队中的下一句不会提前混进本轮）。
   */
  prompt(sessionId: string, turnId?: string): string {
    const key = this.keyOf(sessionId)
    const pending = key ? this.pending.get(key) : undefined
    if (!pending || pending.dropped) return ''
    const {prepared} = pending
    if (turnId !== undefined && prepared.turnId !== turnId) return ''
    if (prepared.outcome === 'ask' && prepared.clarify) { pending.included = true; return `〔SuperHub 记忆提示〕${prepared.clarify}` }
    if (prepared.outcome !== 'used' || !prepared.refs.length) return ''
    try { this.port.assertCurrent(prepared) }
    catch (error) {
      if (!(error instanceof MemoryStaleError)) this.problem(error)
      pending.dropped = true
      return ''
    }
    if (!pending.included) {
      pending.included = true
      try { this.port.recordDelivery(prepared, {...pending.target, nativeSessionId: sessionId}, 'selected') } catch (error) { this.problem(error) }
    }
    return prepared.text
  }

  /** 本轮已经把记忆放进了提示（工单、派单前要挡住）。 */
  touched(key: string): boolean {
    const pending = this.pending.get(key)
    return !!pending && pending.included && !pending.dropped && pending.prepared.refs.length > 0
  }
  /** 本轮的准备结果（宿主内部用）。 */
  current(key: string): PreparedMemory | undefined { return this.pending.get(key)?.prepared }

  /** 原生历史里留着的记忆标记（含交接文本等额外文字）。 */
  historyRefs(events: readonly SessionEventLike[], extra: readonly string[] = []): MemoryRef[] | undefined {
    return boundRefs([...contextLines(events), ...extra.flatMap(text => text.split('\n'))])
  }

  /** 历史里有这位读者现在不能再留着的记忆版本：要换段（或开新会话）。 */
  needsFreshHistory(events: readonly SessionEventLike[], reader: MemoryReader, extra: readonly string[] = []): boolean {
    const refs = this.historyRefs(events, extra)
    if (refs === undefined) return true
    return refs.length > 0 && !this.port.historyUsable(refs, reader)
  }

  /** `llm/stream` 中间件。 */
  request(options: LlmToolRequest, next: () => AsyncIterable<unknown>): AsyncIterable<unknown> {
    const sessionId = options.sessionId
    if (!sessionId) return next()
    const texts = options.messages?.filter(message => message.role === 'system' || message.role === 'user' && message.source?.kind === 'runtime-context')
      .flatMap(message => message.content).flatMap(block => block.type === 'text' && block.text ? [block.text] : []) ?? []
    const system = [options.system ?? '', ...texts].join('\n')
    if (!system.includes(MEMORY_BINDING)) return next()
    const key = this.keyOf(sessionId)
    const pending = key ? this.pending.get(key) : undefined
    const reader = pending?.prepared.reader ?? (key ? this.readerOf(key) : undefined)
    const refs = boundRefs(system.split('\n'))
    if (!reader || refs === undefined || !this.port.historyUsable(refs, reader)) {
      throw Error('原生会话里留着已经失效的个人记忆，请重新开始这次对话。')
    }
    if (!pending?.included || pending.dropped || !pending.prepared.text || !system.includes(pending.prepared.text)) return next()
    const {prepared, target} = pending
    this.port.assertCurrent(prepared)
    const receipt = () => {
      if (pending.delivered) return
      pending.delivered = true
      try { this.port.recordDelivery(prepared, {...target, nativeSessionId: sessionId}, 'delivered') } catch (error) { this.problem(error) }
    }
    return (async function* () {
      let taken = false
      for await (const chunk of next()) {
        const frame = chunk as {type?: string; reason?: {kind?: string}} | null
        if (!taken && (frame?.type === 'block-start' || frame?.type === 'text-delta' || frame?.type === 'tool-call-delta' ||
          frame?.type === 'finish' && frame.reason?.kind && !['error', 'aborted'].includes(frame.reason.kind))) {
          taken = true
          receipt()
        }
        yield chunk
      }
    })()
  }

  /** 回合结束：已经用过（或已丢弃）的准备结果清掉；还没轮到的那一句（排队中）留着给它自己的回合。 */
  finishTurn(sessionId: string) {
    const key = this.keyOf(sessionId)
    const pending = key ? this.pending.get(key) : undefined
    if (key && pending && (pending.included || pending.dropped || pending.prepared.outcome !== 'used')) this.pending.delete(key)
  }
  clear(key: string) { this.pending.delete(key) }
}

