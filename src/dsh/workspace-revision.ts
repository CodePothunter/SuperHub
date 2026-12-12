import type {StoredResult} from './workspace-notices.ts'
import {INITIAL_WORKSPACE_TRACE} from './workspace-dialogue-trace.ts'

/** Only explicit requests reopen a completed publication from ordinary conversation. */
export function revisionIntent(text: string) {
  const words = text.replace(/@[^\s，。]+/g, '').trim()
  const request = words.split(/[，。；！\n]/).some(part =>
    !/(?:不用|不必|不要|别再|无需|不需要|是否|怎么|如何|有没有|能否查看)/.test(part) &&
    /(?:重交|重写|重做|修订|改稿|改写|返工|重新(?:提交|交付|发给|整理|制作|生成|排版|画)|再(?:次)?(?:交给|交付|提交|发一版|改一版|改一下)|(?:请|继续|再|帮我)修改|改成|换成|替换|补上.{0,12}(?:图|附件|文件|数据)|收窄(?:范围|材料)|改为)/.test(part))
  const progress = !request && /(?:进度|进展|怎么样了|怎样了|到哪了|做好了[吗没]|还要多久|什么时候能)/.test(words)
  const inherit = /(?:其余|其他|其它|未改|剩下).{0,10}(?:沿用|保留|不变|照旧)|(?:保留|沿用).{0,10}(?:其余|其他|其它|未改)|只(?:替换|更换|修改|更新|改|换).{0,10}(?:图|附件|文件)/.test(words)
  return {request, progress, inherit}
}

/** A final is unique within one order, dialogue branch and instruction generation. */
export function finalGeneration(row: StoredResult) {
  return row.kind === 'report' ? Number(/^checkpoint:(\d+):final$/.exec(row.requestId ?? '')?.[1]) || undefined : undefined
}

export function latestFinal(rows: readonly StoredResult[], orderId: string, sessionId: string, traceId: string) {
  let latest: StoredResult | undefined
  for (const row of rows) {
    if (row.orderId !== orderId || row.sessionId !== sessionId || (row.traceId ?? INITIAL_WORKSPACE_TRACE) !== traceId) continue
    const generation = finalGeneration(row)
    if (generation && (!latest || generation > finalGeneration(latest)!)) latest = row
  }
  return latest
}
