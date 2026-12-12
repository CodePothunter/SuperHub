/** Stop waiting on the caller's deadline even when a model ignores its signal. */
export function withinDeadline<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  const {promise, resolve, reject} = Promise.withResolvers<T>()
  const cancel = () => reject(signal.reason)
  signal.addEventListener('abort', cancel, {once: true})
  try {
    // Keep observing the task after cancellation so late failures are handled.
    task().then(resolve, reject)
  } catch (error) {
    reject(error)
  }
  return promise.finally(() => signal.removeEventListener('abort', cancel))
}

/** Bound even injected providers. Cancelling the transport alone is not a
 * completion event: a provider can ignore it, or finish just after expiry. */
export async function timedTask<T>(parent:AbortSignal, ms:number, task:(signal:AbortSignal)=>Promise<T>) {
  const expired = new DOMException('核查已到截止时间', 'TimeoutError')
  if (ms <= 0) throw expired
  const due = Date.now()+ms
  const controller = new AbortController()
  const signal = AbortSignal.any([parent,controller.signal])
  const timer = setTimeout(()=>controller.abort(expired),ms)
  timer.unref?.()
  try {
    const result = await withinDeadline(signal,()=>task(signal))
    signal.throwIfAborted()
    if (Date.now()>=due) throw expired
    return result
  } finally {
    clearTimeout(timer)
  }
}
