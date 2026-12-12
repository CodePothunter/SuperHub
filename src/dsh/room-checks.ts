import { createHash, randomUUID } from 'node:crypto'
import type { Agent, HostContext } from './ports.ts'
import { roomText } from './room-results.ts'

export interface CheckBranch {
  childId: string
  status: 'pending' | 'completed' | 'failed' | 'timeout' | 'interrupted'
  summary?: string
  truncated?: boolean
}
export interface RoomCheck {
  id: string
  source: string
  caller: string
  batch: string
  retryOf?: string
  digest: string
  branches: CheckBranch[]
}
export interface Evidence {
  id: string
  source: string
  sender: string
  recipient: string
  replyTo: string
  text: string
}

export const receiptId = (...fields: string[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
export function checkState(check: RoomCheck) {
  return check.branches.some(b => b.status === 'pending') ? 'collecting'
    : check.branches.every(b => b.status === 'completed') ? 'ready' : 'partial'
}

/** Activation promises are process-local. Keep confirmed results, never restart uncertain work on hydration. */
export function interruptPending(check: RoomCheck): RoomCheck {
  return { ...check, branches: check.branches.map(b => b.status === 'pending' ? { ...b, status: 'interrupted' } : b) }
}

export function checkRequest(session: string, caller: string, source: string, batch: unknown, tasks: unknown) {
  if (typeof batch !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(batch)) throw Error('请指定稳定的 batch 批次标识')
  if (!Array.isArray(tasks) || tasks.length < 2 || tasks.length > 4 ||
      !tasks.every(t => typeof t === 'string' && t.trim() && t.length <= 4000)) throw Error('请提供 2 到 4 项独立核查，每项最多 4000 字')
  const prompts = tasks.map((t: string) => t.trim())
  const id = receiptId(session, caller, source, batch)
  return { id, caller, source, batch, digest: receiptId(...prompts), prompts }
}

export function reserveCheck(request: ReturnType<typeof checkRequest>, prior?: RoomCheck): RoomCheck {
  const { prompts, ...meta } = request
  if (prior && (prior.digest !== request.digest || checkState(prior) !== 'partial')) throw Error('只能补跑任务和顺序一致的未完成批次')
  return { ...meta, ...(prior && {retryOf:prior.batch}), branches: prompts.map((_, i) => {
    const old = prior?.branches[i]
    return old?.status === 'completed' ? old : { childId: randomUUID(), status: 'pending' }
  }) }
}

/** One tool call owns the fan-in. Caller delivery suppresses native parent notifications.
 * No synthetic user prompts or peer messages are used to resume the parent. */
export async function runChecks(ctx: HostContext, parent: Agent, check: RoomCheck, prompts: string[],
  signal: AbortSignal, finish: (branch: CheckBranch) => void) {
  const run = async ({ childId, status }: CheckBranch, i: number) => {
    if (status !== 'pending') return
    let branch: CheckBranch = { childId, status: 'failed' }
    try {
      signal.throwIfAborted()
      const activation = await ctx.subagents.startActivation({
        parent, childId, provider: 'spawn', delivery: 'caller', signal, label: `独立核查 ${i + 1}`,
        prompt: [{ type: 'text', text: '只根据以下材料独立核查，直接返回结论与缺项，不调用工具。\n' + prompts[i] }],
      })
      const cancel = () => { void activation.dispose().catch(() => undefined) }
      if (signal.aborted || activation.childId !== childId) { cancel(); return }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        const result = await activation.result
        const text = roomText(result.output).trim()
        if (result.stopReason === 'completed' && text) {
          branch = { childId, status: 'completed', summary: text.slice(0, 2000), ...(text.length > 2000 && { truncated: true }) }
        }
      } finally { signal.removeEventListener('abort', cancel) }
    } catch { /* A failed child must not erase sibling results or expose provider errors. */ }
    if (!signal.aborted) finish(branch)
  }
  const closed = Promise.withResolvers<void>()
  const close = () => closed.resolve()
  signal.addEventListener('abort', close, { once: true })
  try {
    signal.throwIfAborted()
    await Promise.race([Promise.all(check.branches.map(run)), closed.promise])
  } finally { signal.removeEventListener('abort', close) }
}
