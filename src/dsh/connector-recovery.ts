/** No provider text, arguments or secrets cross the scheduler boundary. */
export class ConnectorBlocked extends Error {
  constructor(readonly runId: string, readonly at: string, readonly tool: string, readonly sourceSlot?: string) {
    super(`链接器读取未成功，结果待核对。请在链接器的「核对写入结果」检查 ${tool}（${at}，${runId}）。确认未写入后按原时段补跑，已写入的时段不会重发。`)
  }
}

export class ConnectorAuthorizationError extends Error {}

export function connectorFailure(error: unknown) {
  const status = (error as {status?:unknown})?.status
  if (status === 401 || status === 403 || error instanceof ConnectorAuthorizationError) return 'authorization'
  if (error instanceof Error && ['TimeoutError','AbortError'].includes(error.name)) return 'timeout'
  return 'service'
}
