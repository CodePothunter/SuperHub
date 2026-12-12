import {getEventListeners} from 'node:events'
import {setImmediate} from 'node:timers/promises'
import {describe, expect, it, vi} from 'vitest'
import type {Llm} from '../src/dsh/ports.ts'
import {withinDeadline} from '../src/dsh/workspace-deadline.ts'
import {llmAcceptanceReviewer} from '../src/dsh/workspace-acceptance.ts'
import {llmEngagementCoordinator} from '../src/dsh/workspace-engagement.ts'

const model = () => ({provider:'synthetic', model:'fixture'})
const source = {seq:1,speakerId:'editor',author:'编辑',text:'验收全部通过。'}
const service = (stream:NonNullable<Llm['stream']>): Llm => ({
  stream, listProviders:() => [], listModels:async () => [], resolveModelInfo:async () => ({}),
})

describe.each([
  {
    name:'engagement coordinator', answer:{kind:'none'},
    run:(llm:()=>Llm,signal:AbortSignal) => llmEngagementCoordinator(llm,model)({
      turn:'member',source,messages:[source],members:[],pending:[],
    },signal),
  },
  {
    name:'acceptance reviewer', answer:{verdict:'pass',message:'验收通过',gaps:[]},
    run:(llm:()=>Llm,signal:AbortSignal) => llmAcceptanceReviewer(llm,model)({
      title:'演练',promise:'说明验收结果',original:'验收如何？',results:source.text,
    },signal),
  },
])('$name deadline', ({run,answer}) => {
  it('does not acquire a model for an already cancelled turn', async () => {
    const reason = new Error('cancelled before dispatch')
    const llm = vi.fn(() => service(async function* () { yield {type:'text-delta',text:JSON.stringify(answer)} }))
    await expect(run(llm,AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(llm).not.toHaveBeenCalled()
  })

  it('preserves normal model answers and detaches from the caller signal', async () => {
    const controller = new AbortController()
    const llm = service(async function* ({signal}) {
      expect(signal).toBe(controller.signal)
      yield {type:'text-delta',text:JSON.stringify(answer)}
      yield {type:'finish',reason:{kind:'stop'}}
    })
    await expect(run(() => llm,controller.signal)).resolves.toEqual(answer)
    expect(getEventListeners(controller.signal,'abort')).toHaveLength(0)
  })

  it.each(['success','failure'])('stops waiting before an uncooperative stream returns a late %s', async late => {
    const controller = new AbortController()
    const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>()
    const llm = service(async function* () {
      // A stream can stall before the first chunk or after an otherwise complete
      // answer. In the latter case it can finish without another cancellation check.
      if (late === 'success') yield {type:'text-delta',text:JSON.stringify(answer)}
      started.resolve()
      await gate.promise
    })
    const pending = run(() => llm,controller.signal).catch(error => error)
    await started.promise
    const reason = new DOMException('deadline expired','TimeoutError')
    controller.abort(reason)
    const settled = await Promise.race([pending,setImmediate('still waiting')])
    if (late === 'failure') gate.reject(new Error('late model failure'))
    else gate.resolve()
    await setImmediate()
    expect(settled).toBe(reason)
    expect(await pending).toBe(reason)
    expect(getEventListeners(controller.signal,'abort')).toHaveLength(0)
  })
})

it('propagates task failure and releases only its own listener', async () => {
  const controller = new AbortController()
  const {signal} = controller
  const observer = vi.fn()
  signal.addEventListener('abort',observer)
  const failure = new Error('unavailable')
  await expect(withinDeadline(signal,() => { throw failure })).rejects.toBe(failure)
  await expect(withinDeadline(signal,async () => { throw failure })).rejects.toBe(failure)
  expect(getEventListeners(signal,'abort')).toEqual([observer])
  controller.abort()
  expect(observer).toHaveBeenCalledOnce()
})
