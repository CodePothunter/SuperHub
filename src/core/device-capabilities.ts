/**
 * 一台设备（中心本机或工作节点）上实际能用的执行器、模型与思考深度。中心、节点和页面共用这里的类型与校验；
 * 没有 node 依赖，页面也能直接引用。
 *
 * - 模型缺省（不选）= 跟随这台设备自己的配置，不是目录里的一项。
 * - 思考深度只能跟着一个选定的模型：DSH 的模型选择和原生角色卡都不能单独记深度。
 */
import { isStaffMemberExecutor, type StaffMemberExecutor } from './workspace-staff.ts'

export interface RunEffort { id: string; name: string }
export interface RunModel { id: string; name: string; efforts: RunEffort[]; defaultEffort?: string }
export interface RunExecutor { id: StaffMemberExecutor; models: RunModel[]; problem?: string }
/** `at`: when the device built this list (Unix milliseconds). */
export interface DeviceCapabilities { executors: RunExecutor[]; at: number }
/** The run settings of one placement. Absent model or effort: the device's own configuration decides. */
export interface PlacementRun { executor: StaffMemberExecutor; model?: string; reasoningEffort?: string }

/** Serialized limit of one report, well inside the 256 KiB poll body. */
export const MAX_CAPABILITIES_BYTES = 64 * 1024
/** DSH catalogs beyond this are cut, with a note. */
export const MAX_RUN_MODELS = 300
export const CLAUDE_MODEL_ALIASES = ['opus', 'sonnet', 'haiku'] as const
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export const EXECUTOR_LABEL: Record<StaffMemberExecutor, string> = {dsh: 'DSH', codex: 'Codex', 'claude-code': 'Claude Code'}

const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)

function readEffort(value: unknown): RunEffort | undefined {
  const row = value as Partial<RunEffort> | undefined
  if (!row || typeof row !== 'object' || !text(row.id, 80)) return undefined
  return {id: row.id, name: text(row.name, 80) ? row.name : row.id}
}

function readModel(value: unknown): RunModel | undefined {
  const row = value as Partial<RunModel> | undefined
  if (!row || typeof row !== 'object' || !text(row.id, 200) || !Array.isArray(row.efforts) || row.efforts.length > 20) return undefined
  const efforts = row.efforts.map(readEffort)
  if (efforts.some(effort => !effort)) return undefined
  const unique = [...new Map(efforts.map(effort => [effort!.id, effort!])).values()]
  const fallback = text(row.defaultEffort, 80) && unique.some(effort => effort.id === row.defaultEffort) ? row.defaultEffort : undefined
  return {id: row.id, name: text(row.name, 200) ? row.name : row.id, efforts: unique, ...fallback && {defaultEffort: fallback}}
}

/**
 * Structural check of a report from a node (or the center's own builder). Unknown executors, malformed models or an
 * oversized report make the whole report invalid: nothing half-read is stored. The result has a fixed field order,
 * so center and node produce the same serialization for the same content.
 */
export function readCapabilities(value: unknown): DeviceCapabilities | undefined {
  const row = value as Partial<DeviceCapabilities> | undefined
  if (!row || typeof row !== 'object' || !Array.isArray(row.executors) || row.executors.length > 3 ||
      typeof row.at !== 'number' || !Number.isSafeInteger(row.at) || row.at < 0) return undefined
  const executors: RunExecutor[] = []
  for (const item of row.executors as unknown[]) {
    const executor = item as Partial<RunExecutor> | undefined
    if (!executor || typeof executor !== 'object' || !isStaffMemberExecutor(executor.id) || executors.some(e => e.id === executor.id) ||
        !Array.isArray(executor.models) || executor.models.length > MAX_RUN_MODELS ||
        (executor.problem !== undefined && !text(executor.problem, 500))) return undefined
    const models = executor.models.map(readModel)
    if (models.some(model => !model)) return undefined
    executors.push({id: executor.id, models: [...new Map(models.map(model => [model!.id, model!])).values()],
      ...executor.problem !== undefined && {problem: executor.problem}})
  }
  const result = {executors, at: row.at}
  return capabilitiesSize(result) <= MAX_CAPABILITIES_BYTES ? result : undefined
}

const encoder = new TextEncoder()
export const capabilitiesSize = (capabilities: DeviceCapabilities) => encoder.encode(JSON.stringify(capabilities)).length

/** Cut the longest model lists until the report fits, and say so on each cut executor. */
export function limitCapabilities(capabilities: DeviceCapabilities): DeviceCapabilities {
  const cut = new Set<StaffMemberExecutor>()
  let executors = capabilities.executors.map(executor => {
    if (executor.models.length <= MAX_RUN_MODELS) return executor
    cut.add(executor.id)
    return {...executor, models: executor.models.slice(0, MAX_RUN_MODELS)}
  })
  const note = (executors: RunExecutor[]) => executors.map(executor => cut.has(executor.id)
    ? {...executor, problem: [executor.problem, '模型太多，只列出了前 ' + executor.models.length + ' 个'].filter(Boolean).join('；').slice(0, 500)} : executor)
  let result = {at: capabilities.at, executors: note(executors)}
  while (capabilitiesSize(result) > MAX_CAPABILITIES_BYTES) {
    const longest = executors.reduce((a, b) => b.models.length > a.models.length ? b : a)
    if (!longest.models.length) break
    cut.add(longest.id)
    const keep = Math.floor(longest.models.length * 0.8)
    executors = executors.map(executor => executor === longest ? {...executor, models: executor.models.slice(0, keep)} : executor)
    result = {at: capabilities.at, executors: note(executors)}
  }
  return {executors: result.executors, at: result.at}
}

const norm = (value: string) => value.trim().toLowerCase()
const list = (names: string[]) => names.slice(0, 12).join('、') + (names.length > 12 ? ' 等' : '')

/**
 * The one check of a placement's run settings against the device it runs on: web create, edit and location, and the
 * liaison's `chief_staff update`. Returns the canonical settings (ids as the device reported them) or throws a
 * readable error. `saved` values that did not change are kept as they are, even when the device no longer lists them:
 * editing another field must not fail on an old choice.
 */
export function checkPlacementRun(capabilities: DeviceCapabilities, run: PlacementRun, saved?: PlacementRun): PlacementRun {
  const executor = capabilities.executors.find(row => row.id === run.executor)
  if (!executor) {
    throw new Error(`这台设备上没有 ${EXECUTOR_LABEL[run.executor] ?? run.executor}。可选：${list(capabilities.executors.map(row => EXECUTOR_LABEL[row.id]))}`)
  }
  const label = EXECUTOR_LABEL[executor.id]
  const unchanged = saved?.executor === run.executor
  const wanted = run.model?.trim() || undefined
  let model: RunModel | undefined
  let modelId: string | undefined
  if (wanted) {
    if (unchanged && wanted === saved.model) modelId = wanted
    else {
      model = executor.models.find(row => row.id === wanted) ?? executor.models.find(row => norm(row.id) === norm(wanted) || norm(row.name) === norm(wanted))
      if (!model) {
        throw new Error(executor.models.length
          ? `这台设备上的 ${label} 没有模型 ${wanted}。可选：${list(executor.models.map(row => row.id))}，或者跟随该设备配置`
          : `这台设备没有列出 ${label} 的模型${executor.problem ? `（${executor.problem}）` : ''}，只能跟随该设备配置`)
      }
      modelId = model.id
    }
  }
  const effort = run.reasoningEffort?.trim() || undefined
  if (!effort) return {executor: executor.id, ...modelId && {model: modelId}}
  if (!modelId) throw new Error('模型跟随该设备配置时，思考深度也跟随，不能单独指定')
  if (unchanged && modelId === saved.model && effort === saved.reasoningEffort) return {executor: executor.id, model: modelId, reasoningEffort: effort}
  model ??= executor.models.find(row => row.id === modelId)
  if (!model) throw new Error(`读不到 ${modelId} 的思考深度，请重选模型`)
  if (!model.efforts.length) throw new Error(`${model.id} 不支持调节思考深度，请选“模型默认”`)
  const hit = model.efforts.find(row => row.id === effort) ?? model.efforts.find(row => norm(row.id) === norm(effort) || norm(row.name) === norm(effort))
  if (!hit) throw new Error(`${model.id} 没有思考深度 ${effort}。可选：${model.efforts.map(row => row.id).join('、')}，或者模型默认`)
  return {executor: executor.id, model: modelId, reasoningEffort: hit.id}
}

/** A device without a report (an older node) runs as before, but nothing new can be chosen for it. */
export const LEGACY_DEVICE_RUN = '这台设备还没有上报可用的执行器和模型，请升级这台设备的 SuperHub 后再选；已保存的设置照常运行'

/**
 * Coding tools never take a DSH `provider/model` reference. A run card keeps a dormant DSH choice when its executor
 * switches to a coding tool (switching back restores it), so only a bare id counts as the tool's own model.
 */
export function codingModelOf(model: string | undefined): string | undefined {
  return model && !model.includes('/') ? model : undefined
}

/**
 * `GET /chief/api/v2/run-options?scope=…&device=<deviceId>` (no device: the center itself; `refresh=1` rebuilds the
 * center's list). What the staff form may offer for a placement on that device.
 */
export interface RunOptions {
  /** Absent: the center itself. */
  deviceId?: string
  name: string
  online: boolean
  /** Node: when the center received or last reconfirmed the report. Center: when its list was built. */
  reportedAt?: number
  executors: RunExecutor[]
  /** A node that never reported (an older version): keep what is saved, choose nothing new until it is upgraded. */
  legacy?: true
  message?: string
}
