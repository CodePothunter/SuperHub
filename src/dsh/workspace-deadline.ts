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
