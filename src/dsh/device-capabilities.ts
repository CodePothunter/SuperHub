/**
 * 本机能力：这台设备上实际能用的执行器、模型和思考深度。中心本机（页面选“中心本机”时）和工作节点（轮询上报）
 * 用同一个构建器，规则相同：DSH 恒有，模型来自 DSH 的模型目录；Codex 以命令行工具可执行为准，模型来自
 * `codex app-server` 的 `model/list`；Claude Code 以 `claude` 可执行为准，模型为固定别名。
 */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import { CLAUDE_EFFORTS, CLAUDE_MODEL_ALIASES, limitCapabilities, readCapabilities, type DeviceCapabilities, type RunExecutor, type RunModel } from '../core/device-capabilities.ts'
import { modelCatalog } from './models.ts'
import type { Llm, Subprocess } from './ports.ts'
import { ownerEnvironment } from './workspace-v2-coding.ts'

/** Codex lists models online. A slow account check must not hold up the other executors. */
export const CODEX_LIST_TIMEOUT_MS = 15_000
export const CAPABILITIES_TTL_MS = 10 * 60_000

export interface CapabilitySources {
  llm: () => Llm | undefined
  subprocess: () => Subprocess | undefined
  /** Resolved executable paths; undefined when the tool is not installed. */
  codex: () => string | undefined
  claude: () => string | undefined
  now?: () => number
  codexTimeoutMs?: number
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200) || '原因不明'
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

async function dshExecutor(llm: Llm | undefined): Promise<RunExecutor> {
  const catalog = await modelCatalog(llm)
  const models: RunModel[] = catalog.models.map(model => ({id: model.ref, name: model.providerName === model.name ? model.name : `${model.name}（${model.providerName}）`,
    efforts: model.efforts.map(({id, name}) => ({id, name})), ...model.defaultEffort && {defaultEffort: model.defaultEffort}}))
  const problem = catalog.problem ?? (catalog.unavailable.length ? '部分厂商读不到模型：' + catalog.unavailable.map(row => row.providerName).join('、') : undefined)
  return {id: 'dsh', models, ...problem && {problem: problem.slice(0, 500)}}
}

/** One `model/list` entry of codex-cli (0.177): `{id, displayName, hidden, supportedReasoningEfforts[{reasoningEffort}], defaultReasoningEffort}`. */
function codexModel(value: unknown): RunModel | undefined {
  const row = record(value)
  if (!row || row.hidden === true || typeof row.id !== 'string' || !row.id.trim()) return undefined
  const efforts = Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts.flatMap(item => {
    const effort = typeof item === 'string' ? item : record(item)?.reasoningEffort
    return typeof effort === 'string' && effort ? [{id: effort, name: effort}] : []
  }) : []
  const fallback = typeof row.defaultReasoningEffort === 'string' && efforts.some(effort => effort.id === row.defaultReasoningEffort) ? row.defaultReasoningEffort : undefined
  return {id: row.id, name: typeof row.displayName === 'string' && row.displayName.trim() ? row.displayName : row.id, efforts, ...fallback && {defaultEffort: fallback}}
}

/**
 * `codex app-server --stdio`: initialize, then `model/list` (following `nextCursor` a few pages). Its input stays open
 * until the answer arrives: the server exits as soon as its input closes.
 */
export async function codexModelList(subprocess: Subprocess, command: string, timeoutMs = CODEX_LIST_TIMEOUT_MS): Promise<RunModel[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  const child = subprocess.spawn({argv: [command, 'app-server', '--stdio'], cwd: homedir(), env: ownerEnvironment(), signal: controller.signal,
    stdio: {stdin: 'pipe', stdout: 'pipe', stderr: 'pipe'}, graceMs: 1000})
  child.stderr?.resume()
  const done = child.done.then(() => undefined, () => undefined)
  try {
    const {stdin, stdout} = child
    if (!stdin || !stdout) throw new Error('Codex 没有提供可读取的消息流')
    stdin.on('error', () => {})
    let next = 1
    const waiting = new Map<number, {resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void}>()
    const failAll = (error: Error) => { for (const entry of waiting.values()) entry.reject(error); waiting.clear() }
    controller.signal.addEventListener('abort', () => failAll(new Error('读取 Codex 模型列表超时')), {once: true})
    const lines = createInterface({input: stdout, crlfDelay: Infinity})
    void (async () => {
      try {
        for await (const line of lines) {
          let message: Record<string, unknown> | undefined
          try { message = record(JSON.parse(line)) } catch { continue }
          if (!message) continue
          if (typeof message.method === 'string') {
            // A server request: nothing is answered on the owner's behalf.
            if (message.id !== undefined) stdin.write(JSON.stringify({id: message.id, error: {code: -32601, message: 'not handled'}}) + '\n')
            continue
          }
          const pending = typeof message.id === 'number' ? waiting.get(message.id) : undefined
          if (!pending) continue
          waiting.delete(message.id as number)
          const error = record(message.error)
          if (error) pending.reject(new Error(typeof error.message === 'string' ? error.message : 'Codex 拒绝了请求'))
          else pending.resolve(record(message.result) ?? {})
        }
      } finally { failAll(new Error('Codex 进程已退出')) }
    })()
    const request = (method: string, params: object) => new Promise<Record<string, unknown>>((resolve, reject) => {
      if (controller.signal.aborted) return reject(new Error('读取 Codex 模型列表超时'))
      const id = next++
      waiting.set(id, {resolve, reject})
      stdin.write(JSON.stringify({id, method, params}) + '\n')
    })
    await request('initialize', {clientInfo: {name: 'superhub', title: null, version: '1'}, capabilities: {experimentalApi: true, requestAttestation: false}})
    stdin.write(JSON.stringify({method: 'initialized'}) + '\n')
    const models: RunModel[] = []
    let cursor: string | undefined
    for (let page = 0; page < 5; page++) {
      const result = await request('model/list', cursor ? {cursor} : {})
      for (const item of Array.isArray(result.data) ? result.data : []) {
        const model = codexModel(item)
        if (model && !models.some(row => row.id === model.id)) models.push(model)
      }
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined
      if (!cursor) break
    }
    return models
  } finally {
    clearTimeout(timer)
    child.stdin?.end()
    // The server exits once its input closes; one that lingers is stopped.
    const settled = await Promise.race([done.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1500).unref?.())])
    if (!settled) controller.abort()
  }
}

async function codexExecutor(sources: CapabilitySources, command: string): Promise<RunExecutor> {
  const subprocess = sources.subprocess()
  if (!subprocess) return {id: 'codex', models: [], problem: '这个版本的 DSH 不能启动子进程，读不到 Codex 的模型'}
  try { return {id: 'codex', models: await codexModelList(subprocess, command, sources.codexTimeoutMs)} }
  catch (error) { return {id: 'codex', models: [], problem: '读不到 Codex 的模型：' + reason(error)} }
}

function claudeExecutor(): RunExecutor {
  const efforts = CLAUDE_EFFORTS.map(id => ({id, name: id}))
  return {id: 'claude-code', models: CLAUDE_MODEL_ALIASES.map(id => ({id, name: id, efforts}))}
}

/** Build this machine's capabilities. Never throws: an executor that cannot be read is listed with its problem. */
export async function buildCapabilities(sources: CapabilitySources): Promise<DeviceCapabilities> {
  const codex = sources.codex(), claude = sources.claude()
  const executors = await Promise.all([
    dshExecutor(sources.llm()).catch(error => ({id: 'dsh' as const, models: [], problem: '读不到 DSH 的模型目录：' + reason(error)})),
    ...codex ? [codexExecutor(sources, codex)] : [],
    ...claude ? [Promise.resolve(claudeExecutor())] : [],
  ])
  const built = limitCapabilities({executors, at: (sources.now ?? Date.now)()})
  // The same normalization the center applies, so both sides hash the same bytes.
  return readCapabilities(built) ?? {executors: [{id: 'dsh', models: [], problem: '本机能力无法整理'}], at: built.at}
}

/** Content digest without the build time: an unchanged list is not reported again. */
export function capabilitiesDigest(capabilities: DeviceCapabilities): string {
  return createHash('sha256').update(JSON.stringify(capabilities.executors)).digest('hex')
}

/** A failed Codex listing (often a network or login hiccup) is tried again sooner than a good list is rebuilt. */
export const CAPABILITIES_RETRY_MS = 60_000
/** A build still running after this long (a model provider that never answers) no longer holds later readers. */
export const CAPABILITIES_STALE_BUILD_MS = 60_000

const failedRead = (capabilities: DeviceCapabilities) =>
  capabilities.executors.some(executor => executor.id === 'codex' && !executor.models.length && !!executor.problem)

/**
 * A cached build. Concurrent readers share one build; `refresh` starts a new one. A list whose Codex models could not
 * be read expires after `CAPABILITIES_RETRY_MS`, and a build that hangs is replaced after `CAPABILITIES_STALE_BUILD_MS`.
 */
export class CapabilityCache {
  private value?: {capabilities: DeviceCapabilities; builtAt: number}
  private building?: {promise: Promise<DeviceCapabilities>; since: number}
  constructor(private readonly build: () => Promise<DeviceCapabilities>, private readonly ttl = CAPABILITIES_TTL_MS,
    private readonly now: () => number = Date.now) {}

  /** The latest finished build, if any. Never waits. */
  peek() { return this.value?.capabilities }

  async get(refresh = false): Promise<DeviceCapabilities> {
    const now = this.now()
    const value = this.value
    if (!refresh && value && now - value.builtAt < Math.min(this.ttl, failedRead(value.capabilities) ? CAPABILITIES_RETRY_MS : Infinity)) return value.capabilities
    if (this.building && !refresh && now - this.building.since < CAPABILITIES_STALE_BUILD_MS) return this.building.promise
    const promise: Promise<DeviceCapabilities> = this.build().then(capabilities => {
      if (this.building?.promise === promise) {
        this.value = {capabilities, builtAt: this.now()}
        this.building = undefined
      }
      return capabilities
    }, error => {
      if (this.building?.promise === promise) this.building = undefined
      throw error
    })
    this.building = {promise, since: now}
    return promise
  }
}
