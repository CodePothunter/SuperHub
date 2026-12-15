import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { capabilitiesSize, checkPlacementRun, limitCapabilities, MAX_CAPABILITIES_BYTES, readCapabilities, type DeviceCapabilities } from '../src/core/device-capabilities.ts'
import { buildCapabilities, capabilitiesDigest, CapabilityCache, codexModelList } from '../src/dsh/device-capabilities.ts'
import type { Llm, Subprocess } from '../src/dsh/ports.ts'

const device: DeviceCapabilities = {at: 1, executors: [
  {id: 'dsh', models: [{id: 'demo/one', name: 'One', efforts: [{id: 'high', name: '高'}, {id: 'low', name: '低'}], defaultEffort: 'low'}, {id: 'demo/two', name: 'Two', efforts: []}]},
  {id: 'codex', models: [{id: 'gpt-5.5', name: 'GPT-5.5', efforts: [{id: 'medium', name: 'medium'}, {id: 'high', name: 'high'}]}]},
]}

it('只接受结构完整、不超限的上报，字段顺序固定', () => {
  expect(readCapabilities(device)).toEqual(device)
  expect(readCapabilities({...device, extra: true})).toEqual(device)
  expect(readCapabilities({at: 1, executors: [{id: 'remote', models: []}]})).toBeUndefined()
  expect(readCapabilities({at: 1, executors: [{id: 'dsh', models: [{id: '', efforts: []}]}]})).toBeUndefined()
  expect(readCapabilities({at: 1, executors: [{id: 'dsh', models: []}, {id: 'dsh', models: []}]})).toBeUndefined()
  expect(readCapabilities({executors: []})).toBeUndefined()
  const reordered = {executors: [{models: [{efforts: [], name: 'x', id: 'p/x'}], id: 'dsh'}], at: 2}
  expect(JSON.stringify(readCapabilities(reordered))).toBe('{"executors":[{"id":"dsh","models":[{"id":"p/x","name":"x","efforts":[]}]}],"at":2}')
  const huge = {at: 1, executors: [{id: 'dsh', models: Array.from({length: 300}, (_, i) => ({id: 'p/' + 'm'.repeat(190) + i, name: 'n'.repeat(190), efforts: []}))}]}
  expect(readCapabilities(huge)).toBeUndefined()
})

it('超过上限时截断模型并注明原因', () => {
  const many = {at: 1, executors: [{id: 'dsh' as const, models: Array.from({length: 400}, (_, i) => ({id: 'p/' + 'm'.repeat(150) + i, name: 'n'.repeat(150) + i, efforts: []}))}]}
  const limited = limitCapabilities(many)
  expect(capabilitiesSize(limited)).toBeLessThanOrEqual(MAX_CAPABILITIES_BYTES)
  expect(limited.executors[0]!.models.length).toBeLessThan(300)
  expect(limited.executors[0]!.problem).toContain('模型太多')
  expect(readCapabilities(limited)).toEqual(limited)
  expect(limitCapabilities(device)).toEqual(device)
})

it('按设备校验执行器、模型与深度，已存的旧值不变时保留', () => {
  expect(checkPlacementRun(device, {executor: 'dsh'})).toEqual({executor: 'dsh'})
  expect(checkPlacementRun(device, {executor: 'dsh', model: 'ONE', reasoningEffort: '高'})).toEqual({executor: 'dsh', model: 'demo/one', reasoningEffort: 'high'})
  expect(checkPlacementRun(device, {executor: 'codex', model: 'gpt-5.5', reasoningEffort: 'high'})).toEqual({executor: 'codex', model: 'gpt-5.5', reasoningEffort: 'high'})
  expect(() => checkPlacementRun(device, {executor: 'claude-code'})).toThrow('没有 Claude Code')
  expect(() => checkPlacementRun(device, {executor: 'codex', model: 'gpt-4'})).toThrow('没有模型 gpt-4')
  expect(() => checkPlacementRun(device, {executor: 'codex', model: 'gpt-5.5', reasoningEffort: 'max'})).toThrow('没有思考深度 max')
  expect(() => checkPlacementRun(device, {executor: 'dsh', model: 'demo/two', reasoningEffort: 'high'})).toThrow('不支持调节')
  expect(() => checkPlacementRun(device, {executor: 'codex', reasoningEffort: 'high'})).toThrow('跟随')
  const saved = {executor: 'codex' as const, model: 'gpt-old', reasoningEffort: 'xhigh'}
  expect(checkPlacementRun(device, saved, saved)).toEqual(saved)
  expect(() => checkPlacementRun(device, {...saved, reasoningEffort: 'high'}, saved)).toThrow('思考深度')
  expect(() => checkPlacementRun(device, saved, {...saved, executor: 'dsh'})).toThrow('没有模型 gpt-old')
})

/** A Codex app server that answers initialize and model/list, and exits once its input closes. */
function codexServer(answer: (method: string, params: Record<string, unknown>) => object | undefined) {
  const spawned: {argv: string[]; methods: string[]}[] = []
  const subprocess: Subprocess = {
    spawn(spec) {
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
      const call = {argv: spec.argv, methods: [] as string[]}
      spawned.push(call)
      const done = new Promise<unknown>(resolve => {
        const finish = () => { stdout.end(); stderr.end(); resolve({exitCode: 0}) }
        stdin.on('end', finish)
        spec.signal?.addEventListener('abort', finish)
      })
      void (async () => {
        for await (const line of createInterface({input: stdin})) {
          const message = JSON.parse(line) as {id?: number; method: string; params?: Record<string, unknown>}
          call.methods.push(message.method)
          if (message.id === undefined) continue
          const result = answer(message.method, message.params ?? {})
          if (result) stdout.write(JSON.stringify({id: message.id, result}) + '\n')
        }
      })()
      return {stdin, stdout, stderr, done}
    },
  }
  return {subprocess, spawned}
}

const llm = {
  listProviders: () => [{id: 'demo', name: 'Demo'}],
  listModels: async () => [{id: 'one', name: 'One'}],
  resolveModelInfo: async () => ({reasoning: {efforts: [{id: 'high', name: '高'}], defaultEffort: 'high'}}),
} as unknown as Llm

it('Codex 列出账号可用模型，跳过隐藏项，读到深度与默认深度', async () => {
  const pages: Record<string, object> = {
    '': {data: [{id: 'gpt-5.5', displayName: 'GPT-5.5', hidden: false, supportedReasoningEfforts: [{reasoningEffort: 'low'}, {reasoningEffort: 'high'}], defaultReasoningEffort: 'high'},
      {id: 'secret', displayName: 'Hidden', hidden: true, supportedReasoningEfforts: []}], nextCursor: 'p2'},
    p2: {data: [{id: 'gpt-mini', displayName: 'Mini', supportedReasoningEfforts: [], defaultReasoningEffort: 'medium'}]},
  }
  const {subprocess, spawned} = codexServer((method, params) => method === 'initialize' ? {userAgent: 'x'}
    : method === 'model/list' ? pages[String(params.cursor ?? '')] : undefined)
  const models = await codexModelList(subprocess, '/bin/codex')
  expect(spawned[0]!.argv).toEqual(['/bin/codex', 'app-server', '--stdio'])
  expect(spawned[0]!.methods).toEqual(['initialize', 'initialized', 'model/list', 'model/list'])
  expect(models).toEqual([
    {id: 'gpt-5.5', name: 'GPT-5.5', efforts: [{id: 'low', name: 'low'}, {id: 'high', name: 'high'}], defaultEffort: 'high'},
    {id: 'gpt-mini', name: 'Mini', efforts: []},
  ])
})

it('本机能力：DSH 恒有，Codex 读不到时仍列出并说明，Claude Code 只在可执行时列出别名', async () => {
  const silent = codexServer(method => method === 'initialize' ? {} : undefined)
  const built = await buildCapabilities({llm: () => llm, subprocess: () => silent.subprocess, codex: () => '/bin/codex', claude: () => '/bin/claude',
    now: () => 5, codexTimeoutMs: 50})
  expect(built.at).toBe(5)
  expect(built.executors.map(row => row.id)).toEqual(['dsh', 'codex', 'claude-code'])
  expect(built.executors[0]!.models).toEqual([{id: 'demo/one', name: 'One（Demo）', efforts: [{id: 'high', name: '高'}], defaultEffort: 'high'}])
  expect(built.executors[1]).toMatchObject({models: [], problem: expect.stringContaining('读不到 Codex 的模型')})
  expect(built.executors[2]!.models.map(row => row.id)).toEqual(['opus', 'sonnet', 'haiku'])
  expect(built.executors[2]!.models[0]!.efforts.map(row => row.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  const bare = await buildCapabilities({llm: () => undefined, subprocess: () => undefined, codex: () => undefined, claude: () => undefined})
  expect(bare.executors).toEqual([{id: 'dsh', models: [], problem: '这个版本的 DSH 没有模型目录'}])
})

it('摘要不含构建时间；缓存 10 分钟内复用，强制刷新时重建', async () => {
  expect(capabilitiesDigest({...device, at: 2})).toBe(capabilitiesDigest(device))
  expect(capabilitiesDigest({...device, executors: device.executors.slice(1)})).not.toBe(capabilitiesDigest(device))
  let now = 0
  const build = vi.fn(async () => ({...device, at: now}))
  const cache = new CapabilityCache(build, 1000, () => now)
  expect(cache.peek()).toBeUndefined()
  await Promise.all([cache.get(), cache.get()])
  expect(build).toHaveBeenCalledTimes(1)
  now = 999
  await cache.get()
  expect(build).toHaveBeenCalledTimes(1)
  now = 1000
  await cache.get()
  expect(build).toHaveBeenCalledTimes(2)
  await cache.get(true)
  expect(build).toHaveBeenCalledTimes(3)
  expect(cache.peek()?.at).toBe(1000)
})

it('读不到 Codex 模型时一分钟后重试；卡住的构建不会一直挡住后来的读取', async () => {
  let now = 0
  let codexFails = true
  const build = vi.fn(async () => ({at: now, executors: [{id: 'dsh' as const, models: []},
    codexFails ? {id: 'codex' as const, models: [], problem: '读不到 Codex 的模型：超时'} : {id: 'codex' as const, models: [{id: 'gpt-5.5', name: 'GPT-5.5', efforts: []}]}]}))
  const cache = new CapabilityCache(build, 600_000, () => now)
  await cache.get()
  now = 59_999
  await cache.get()
  expect(build).toHaveBeenCalledTimes(1)
  codexFails = false
  now = 60_000
  expect((await cache.get()).executors[1]!.models).toHaveLength(1)
  expect(build).toHaveBeenCalledTimes(2)
  // A good list keeps the normal lifetime.
  now = 200_000
  await cache.get()
  expect(build).toHaveBeenCalledTimes(2)

  let hang = true
  const stuck = vi.fn(() => hang ? new Promise<DeviceCapabilities>(() => {}) : Promise.resolve(device))
  const slow = new CapabilityCache(stuck, 600_000, () => now)
  void slow.get()
  now += 59_000
  void slow.get()
  expect(stuck).toHaveBeenCalledTimes(1)
  hang = false
  now += 1_000
  await expect(slow.get()).resolves.toEqual(device)
  expect(stuck).toHaveBeenCalledTimes(2)
})

it('Codex 列表超时或出错时子进程都会被结束', async () => {
  const signals: AbortSignal[] = []
  const subprocess: Subprocess = {
    spawn(spec) {
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
      signals.push(spec.signal!)
      // Ignores its input closing: only the abort ends it.
      const done = new Promise<unknown>(resolve => spec.signal?.addEventListener('abort', () => { stdout.end(); resolve({exitCode: 1}) }))
      void (async () => {
        for await (const line of createInterface({input: stdin})) {
          const message = JSON.parse(line) as {id?: number; method: string}
          if (message.method === 'model/list') stdout.write(JSON.stringify({id: message.id, error: {message: 'not signed in'}}) + '\n')
          else if (message.method === 'initialize' && signals.length > 1) stdout.write(JSON.stringify({id: message.id, result: {}}) + '\n')
        }
      })()
      return {stdin, stdout, stderr, done}
    },
  }
  // First: never answers initialize.
  await expect(codexModelList(subprocess, '/bin/codex', 30)).rejects.toThrow('超时')
  expect(signals[0]!.aborted).toBe(true)
  // Second: model/list is refused; the lingering process is stopped after the grace period.
  await expect(codexModelList(subprocess, '/bin/codex', 5_000)).rejects.toThrow('not signed in')
  expect(signals[1]!.aborted).toBe(true)
})
