/**
 * 子任务 ④ 的兜底补标（`superhub memory-backfill-derived --brain <目录> [--apply]`）：给 ② 上线后、④ 上线前生成的派生产物补上个人记忆标记。
 *
 * - 结果通知与内部成果：来源群行带的 `memoryRefs`，加上产物表（`artifact_refs`）里该行的印章与该回合的送达、工具记录。
 * - 工单：交办那一行（`ref` 为 `start-` 交办请求号）的印章、产物表印章和产出它的群回合记录。私聊里起草它的接口人回合查不到
 *   （交办请求号是哈希），② 期间那类回合用过记忆就会被拒绝转交，所以有交办行而无版本的记为已核实的空标记。
 * 只加不减，可以重复执行（第二次报告 0 处改动）。来源读不出的产物列在 `unresolved` 里，不放宽、不当作已核实。
 * 需要第二大脑的写锁：DSH 运行时持锁时拒绝执行，请先停掉 dsh-web。
 */
import { realpathSync } from 'node:fs'
import { groupLineArtifact, mergeMemoryRefs, type MemoryRef } from '../core/personal-memory.ts'
import { acquireLock } from './lock.ts'
import { createPersonalMemory } from './personal-memory.ts'
import { INITIAL_WORKSPACE_TRACE } from './workspace-dialogue-trace.ts'
import { WorkspaceGroupHost } from './workspace-group-host.ts'
import type { GroupLine } from './workspace-group-ledger.ts'
import { WorkspaceV2Store, workspaceScope } from './workspace-v2-store.ts'

export interface DerivedBackfillReport {
  apply: boolean
  /** 补上（或将补上）标记的结果通知、内部成果。 */
  results: {id: string; refs: number}[]
  /** 补上（或将补上）标记的工单。 */
  orders: {id: string; refs: number}[]
  /** 来源读不出、无法确定标记的产物：保持原样，交付前仍按未知来源处理。 */
  unresolved: {kind: 'result' | 'order'; id: string; reason: string}[]
}

export function backfillDerivedMemory(brain: string, apply = false): DerivedBackfillReport {
  const root = realpathSync(brain)
  const unlock = acquireLock(root, true)
  const memory = createPersonalMemory({root, model: () => undefined, paused: true})
  let opened: WorkspaceV2Store | undefined
  try {
    if (!memory.store) throw new Error('个人记忆库打不开，无法补标。')
    const scope = workspaceScope(root)
    const store = new WorkspaceV2Store(root, scope, undefined, {rosterGroups: true})
    opened = store
    const host = new WorkspaceGroupHost({root, scope, store, roster: () => [], runners: {}})
    const report: DerivedBackfillReport = {apply, results: [], orders: [], unresolved: []}
    const ledgers = new Map<string, GroupLine[] | undefined>()
    const ledger = (workspaceId: string, sessionId: string, traceId: string) => {
      const key = sessionId + '\u0000' + traceId
      if (!ledgers.has(key)) {
        try { ledgers.set(key, host.lines(store.session(workspaceId, sessionId), traceId)) } catch { ledgers.set(key, undefined) }
      }
      return ledgers.get(key)
    }
    /** 一行群消息实际可能用到的记忆：行上的印章、产物表的印章、产出这一行的回合送达与工具记录。 */
    const lineRefs = (sessionId: string, line: GroupLine): MemoryRef[] => mergeMemoryRefs(line.memoryRefs,
      memory.artifactRefs(groupLineArtifact(sessionId, line.traceId ?? INITIAL_WORKSPACE_TRACE, line.seq)),
      line.memberCallId ? memory.turnRefs(`group:${sessionId}:${line.memberCallId}`) : [])
    for (const result of [...store.resultNotices(), ...store.groupEvidence()]) {
      if (result.kind === 'weekly' || !result.messageId?.startsWith('g-')) continue
      const lines = ledger(result.workspaceId, result.sessionId, result.traceId ?? INITIAL_WORKSPACE_TRACE)
      const line = lines?.find(row => 'g-' + row.seq === result.messageId)
      if (!line) { report.unresolved.push({kind: 'result', id: result.id, reason: '来源群行读不出'}); continue }
      const refs = lineRefs(result.sessionId, line)
      const next = mergeMemoryRefs(result.memoryRefs, refs)
      if (next.length === (result.memoryRefs?.length ?? 0)) continue
      report.results.push({id: result.id, refs: next.length})
      if (apply) store.addResultMemory(result.id, refs)
    }
    for (const session of store.rosterSessions()) {
      for (const order of store.view(session.workspaceId).orders.filter(row => row.sessionId === session.id)) {
        const lines = ledger(session.workspaceId, session.id, store.traceState(session).active)
        if (!lines) { report.unresolved.push({kind: 'order', id: order.id, reason: '群账本读不出'}); continue }
        // 交办行：接口人替这张单写的第一行（ref 是交办请求号），以及它们用过的记忆。
        const handoffs = lines.filter(line => line.workOrderId === order.id && line.ref?.startsWith('start-'))
        const refs = mergeMemoryRefs(...handoffs.map(line => lineRefs(session.id, line)))
        const before = store.orderMemoryRefs(order.id)
        const next = mergeMemoryRefs(before, refs)
        if (before && next.length === before.length) continue
        // 没有交办行可核对的旧单不动（仍是“未核实”）；有交办行而无记忆的记成已核实的空标记。
        if (!before && !handoffs.length) continue
        report.orders.push({id: order.id, refs: next.length})
        if (apply) store.addOrderMemory(order.id, refs)
      }
    }
    return report
  } finally {
    try { opened?.dispose() } finally {
      try { memory.close() } finally { unlock() }
    }
  }
}
