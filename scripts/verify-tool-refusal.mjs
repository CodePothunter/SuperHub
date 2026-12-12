import assert from 'node:assert/strict'

/** Only a new call followed by its own error in this session is proof. Model prose is not observed here. */
export function verifyToolRefusal(turn, id, name, refusal) {
  const attempts = turn.requests.filter(row => row.calls?.some(call => call.id === id && call.name === name))
  assert.equal(attempts.length, 1, '未观察到唯一的本轮调用 ' + id)
  const [attempt] = attempts
  const receipt = turn.requests.find(row => row.id > attempt.id && row.sessionId === attempt.sessionId && row.result?.id === id)?.result
  assert.ok(receipt?.isError && receipt.text.includes(refusal), '本轮未收到预期的工具拒绝 ' + id)
}
