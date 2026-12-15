/**
 * 幕僚的执行设置按所在设备选：所在设备 → 由谁执行 → 模型 → 思考深度 → 项目目录（只有工作节点才有）。
 * 后三项的选项只来自所选设备：中心本机读 GET /v2/run-options，工作节点用它最近一次上报（名册里随设备带回，
 * 同一接口再读一次取最新）。模型留空 = 跟随该设备配置；中心本机的 DSH 仍用模型目录下拉（留空沿用接口人模型）。
 *
 * 三种用法：
 * - global：全局角色卡，在中心本机运行，没有设备一项。
 * - home：工作区专属幕僚，执行设置在所选设备上解释。
 * - placement：全局幕僚在本区的位置。中心本机时按全局执行设置运行，只剩设备一项；放到工作节点上时本区有独立的一份。
 */
import { useId, useRef, useState } from 'react'
import { codingModelOf, EXECUTOR_LABEL, LEGACY_DEVICE_RUN, readCapabilities, type RunExecutor, type RunModel, type RunOptions } from '../core/device-capabilities.ts'
import { isStaffMemberExecutor, type StaffMemberExecutor, type StaffMemberView, type WorkforceDevice } from '../core/workspace-staff.ts'
import { FOLLOW_LIAISON, ModelPicker } from './model-select.tsx'
import { deviceLabel } from './workforce-devices.ts'
import { WORKFORCE_FILE_NOTE } from './workforce-files.ts'
import { readableTime } from './workspace-v2-elements.tsx'
import { useV2Read } from './workspace-v2-api.ts'
import type { Scoped } from './superhub-api.ts'

export type PlacementMode = 'global' | 'home' | 'placement'
export type RunExecutorId = StaffMemberExecutor | 'remote'
export const FOLLOW_DEVICE = '跟随该设备配置'
const ALL_EXECUTORS: StaffMemberExecutor[] = ['dsh','codex','claude-code']
export const executorName = (id: RunExecutorId) => id === 'remote' ? '远程' : EXECUTOR_LABEL[id]
const isCoding = (id: string) => id === 'codex' || id === 'claude-code'

// ---------- 读取 ----------

export function runOptionsPath(deviceId?: string, refresh?: boolean) {
  const query = new URLSearchParams({...deviceId && {device:deviceId}, ...refresh && {refresh:'1'}}).toString()
  return '/v2/run-options' + (query ? '?' + query : '')
}

/** 响应必须是所问的那台设备：中心本机不带 deviceId，工作节点带同一个 deviceId。 */
export function isRunOptions(value: Scoped, resource: string): value is Scoped & RunOptions {
  const v = value as unknown as Record<string, unknown>
  if (!v || typeof v !== 'object' || typeof v.scope !== 'string' || typeof v.name !== 'string' || typeof v.online !== 'boolean') return false
  const asked = new URLSearchParams(resource.split('?')[1] ?? '').get('device') || undefined
  if ((v.deviceId ?? undefined) !== asked || (v.deviceId !== undefined && typeof v.deviceId !== 'string')) return false
  if (v.reportedAt !== undefined && !(typeof v.reportedAt === 'number' && Number.isFinite(v.reportedAt) && v.reportedAt >= 0)) return false
  if (v.legacy !== undefined && v.legacy !== true) return false
  if (v.message !== undefined && typeof v.message !== 'string') return false
  return Array.isArray(v.executors) && !!readCapabilities({executors:v.executors,at:0})
}

/** 名册里的设备记录本身就带最近一次上报：先用它显示，接口读回后换成最新的。 */
export function deviceRunOptions(device: WorkforceDevice): RunOptions {
  return device.capabilities
    ? {deviceId:device.deviceId,name:device.name,online:device.online,reportedAt:device.capabilities.at,executors:device.capabilities.executors}
    : {deviceId:device.deviceId,name:device.name,online:device.online,executors:[],legacy:true,message:LEGACY_DEVICE_RUN}
}

/**
 * 某台设备的执行选项，按设备记住上一次读到的结果：换回之前的设备时立刻有选项，后台再读最新的。
 * deviceId 为空字符串表示中心本机；active=false 时不发请求。
 */
export function useRunOptions(deviceId: string, active: boolean, device?: WorkforceDevice) {
  const [refresh, setRefresh] = useState(0)
  const resource = active ? runOptionsPath(deviceId || undefined, !deviceId && refresh > 0) : undefined
  const read = useV2Read(resource, isRunOptions, undefined, refresh)
  const seen = useRef(new Map<string, RunOptions>())
  if (read.data) seen.current.set(deviceId, read.data)
  const options = read.data ?? seen.current.get(deviceId) ?? (device ? deviceRunOptions(device) : undefined)
  return {options, error:options ? undefined : read.error, loading:!options && !read.error, refresh:() => setRefresh(value => value + 1)}
}

// ---------- 选项与对账 ----------

export interface RunDraft { deviceId: string; directory: string; executor: RunExecutorId | ''; model: string; effort: string }
/** 打开表单时保存着的设置：原设备上没有列出的旧值照样保留，编辑其他项时不被换掉。 */
export interface RunBaseline { deviceId: string; executor: RunExecutorId; model: string; effort: string }
export interface Reconciled { executor: RunExecutorId | ''; model: string; effort: string; notices: string[] }

/** 设备的选项是否可以作为结论：已读到、不是旧版本节点。 */
const definitive = (options: RunOptions | undefined): options is RunOptions => !!options && !options.legacy

/**
 * 这台设备上可选的执行器。中心本机读不到时退回全部执行器（与原来一样）；旧版本节点只能保留现有执行器（新建时不限）。
 * 原设备上保存着却没被列出的执行器照样列出，带说明。
 */
export function executorChoices(mode: PlacementMode, draft: Pick<RunDraft,'deviceId'>, options: RunOptions | undefined, baseline: RunBaseline | undefined,
  native: boolean): {id: RunExecutorId; label: string}[] {
  let ids: RunExecutorId[]
  if (definitive(options)) ids = ALL_EXECUTORS.filter(id => options.executors.some(row => row.id === id))
  else if (!draft.deviceId || !baseline) ids = [...ALL_EXECUTORS]
  else ids = [baseline.executor]
  if (native && mode === 'global') ids.push('remote')
  const unlisted = baseline && draft.deviceId === baseline.deviceId && !ids.includes(baseline.executor) ? baseline.executor : undefined
  const rows = ids.map(id => ({id, label:executorName(id)}))
  if (unlisted) rows.push({id:unlisted, label:executorName(unlisted) + '（这台设备未检测到）'})
  return rows
}

const findModel = (executor: RunExecutor | undefined, id: string) => executor?.models.find(row => row.id === id)
const modelName = (model: RunModel | undefined, id: string) => model && model.name !== model.id ? `${model.name}（${model.id}）` : id

/**
 * 换设备后：新设备上仍有的值保留，没有的清空并说明“新设备上没有 X，请重选”。原设备上保存着的值不算“没有”。
 * 只有读到了新设备的选项才下结论；还在读、旧版本节点时不动（保存时由中心按设备核对）。
 */
export function reconcileRun(mode: PlacementMode, draft: RunDraft, options: RunOptions | undefined, baseline: RunBaseline | undefined, native: boolean): Reconciled {
  const notices: string[] = []
  const atOrigin = !!baseline && draft.deviceId === baseline.deviceId
  let executor = draft.executor
  if (executor && !executorChoices(mode, draft, options, baseline, native).some(row => row.id === executor)) {
    notices.push(`新设备上没有 ${executorName(executor)}，请重选`)
    executor = ''
  }
  if (!executor || executor === 'remote') return {executor, model:'', effort:'', notices}
  if (options?.legacy) {
    // 旧版本节点只能保留原样保存着的模型和深度。
    const kept = atOrigin && executor === baseline.executor && draft.model === baseline.model
    return {executor, model:kept ? draft.model : '', effort:kept && draft.effort === baseline.effort ? draft.effort : '', notices}
  }
  if (!definitive(options)) return {executor, model:draft.model, effort:draft.effort, notices}
  const listed = options.executors.find(row => row.id === executor)
  const keptModel = atOrigin && executor === baseline.executor && draft.model === baseline.model
  let model = draft.model
  const entry = findModel(listed, model)
  if (model && !entry && !keptModel) {
    notices.push(`新设备上没有模型 ${model}，请重选`)
    model = ''
  }
  let effort = model ? draft.effort : ''
  const keptEffort = keptModel && effort === baseline.effort
  if (effort && entry && !entry.efforts.some(row => row.id === effort) && !keptEffort) {
    notices.push(`新设备上的 ${modelName(entry, model)} 没有思考深度 ${effort}，请重选`)
    effort = ''
  }
  return {executor, model, effort, notices}
}

/** 换执行器时的模型：回到原执行器恢复原值；DSH 恢复切走前留着的 DSH 模型；其他从“跟随”开始。 */
export function modelForExecutor(executor: RunExecutorId, baseline: RunBaseline | undefined, dormant?: {model: string; effort: string}) {
  if (baseline && executor === baseline.executor) return {model:baseline.model, effort:baseline.effort}
  if (executor === 'dsh' && dormant?.model) return {model:dormant.model, effort:dormant.effort}
  return {model:'', effort:''}
}

// ---------- 打开时的基线与保存内容 ----------

const rawExecutor = (member: StaffMemberView | undefined): RunExecutorId => member?.executor ?? 'dsh'

/** 全局卡和专属幕僚：打开时这个执行器实际用的模型（编程工具不认 DSH 的“厂商/模型”）。 */
export function memberBaseline(member: StaffMemberView | undefined, deviceId: string): RunBaseline | undefined {
  if (!member) return undefined
  const executor = rawExecutor(member)
  const model = executor === 'dsh' ? member.model ?? '' : isCoding(executor) ? codingModelOf(member.model) ?? '' : ''
  return {deviceId, executor, model, effort:model ? member.reasoningEffort ?? '' : ''}
}

/** 全局幕僚在本区的位置：放在节点上时用本区那一份，没有则沿用全局执行器、模型跟随设备。 */
export function placementBaseline(member: StaffMemberView): RunBaseline {
  const run = member.location ? member.placementRun : undefined
  const executor = run?.executor ?? rawExecutor(member)
  return {deviceId:member.location?.deviceId ?? '', executor, model:run?.model ?? '', effort:run?.model ? run.reasoningEffort ?? '' : ''}
}

/** 编辑时用来防并发的“打开时的设置”，与中心核对的口径一致。 */
export function placementExpected(member: StaffMemberView) {
  const executor = member.unknownExecutor ?? member.executor ?? 'dsh'
  return member.location
    ? {executor:member.placementRun?.executor ?? executor, model:member.placementRun?.model ?? '', reasoningEffort:member.placementRun?.reasoningEffort ?? '', location:member.location}
    : {executor, model:member.model ?? '', reasoningEffort:member.reasoningEffort ?? ''}
}

/**
 * 全局幕僚的本区位置：只送变了的。回到中心本机只送 `location:null`；换了设备而本区原来有自己的设置时，
 * 三项都明确送出，让中心按新设备核对页面上看到的值。
 */
export function placementPatch(member: StaffMemberView, run: Pick<RunDraft,'deviceId'|'directory'> & Reconciled) {
  const placed = member.location
  if (!run.deviceId) return placed ? {location:null} : {}
  const location = {deviceId:run.deviceId, directory:run.directory.trim()}
  const base = placementBaseline(member)
  const moved = placed?.deviceId !== location.deviceId
  const relocated = moved || placed?.directory !== location.directory
  const effort = run.model ? run.effort : ''
  const changed = run.executor !== base.executor || run.model !== base.model || effort !== base.effort
  return {...relocated && {location}, ...(changed || moved && !!member.placementRun) && {executor:run.executor, model:run.model, reasoningEffort:effort}}
}

// ---------- 组件 ----------

export interface RunPlacementState {
  mode: PlacementMode
  draft: RunDraft
  run: Reconciled
  baseline?: RunBaseline
  options?: RunOptions
  loading: boolean
  error?: string
  devices: WorkforceDevice[]
  device?: WorkforceDevice
  native: boolean
  create: boolean
  /** 全局幕僚放在中心本机：只剩设备一项。 */
  centerOnly: boolean
  /** 工作节点上的旧版本节点不支持编程执行器。 */
  incompatible: boolean
  invalid: boolean
  /** 换回打开时的设备时恢复原目录。 */
  originalDirectory: string
  pickDevice: (deviceId: string) => void
  setDirectory: (directory: string) => void
  setModel: (next: {model: string; effort: string}) => void
  pickExecutor: (executor: RunExecutorId) => void
  refresh: () => void
}

/** 表单状态：设备、执行器、模型、深度和目录一起记，显示和保存都用对账后的值。 */
export function useRunPlacement({mode, member, devices, create, active, dormant}: {
  mode: PlacementMode; member?: StaffMemberView; devices: WorkforceDevice[]; create: boolean
  /** 表单里有执行设置时才读设备选项。 */
  active: boolean
  /** 全局卡和专属幕僚切到编程工具时留着的 DSH 模型（切回 DSH 时恢复）。 */
  dormant?: {model: string; effort: string}
}): RunPlacementState {
  const [baseline] = useState(() => mode === 'placement' && member ? placementBaseline(member)
    : memberBaseline(member, mode === 'home' ? member?.location?.deviceId ?? '' : ''))
  const [draft, setDraft] = useState<RunDraft>(() => ({deviceId:baseline?.deviceId ?? '', directory:mode === 'global' ? '' : member?.location?.directory ?? '',
    executor:baseline?.executor ?? 'dsh', model:baseline?.model ?? '', effort:baseline?.effort ?? ''}))
  const device = devices.find(row => row.deviceId === draft.deviceId)
  const centerOnly = mode === 'placement' && !draft.deviceId
  // A removed device has nothing to read: the form asks for another one.
  const read = useRunOptions(draft.deviceId, active && !centerOnly && (!draft.deviceId || !!device), device)
  const native = !!member?.native
  const run = centerOnly ? {executor:draft.executor, model:'', effort:'', notices:[]} : reconcileRun(mode, draft, read.options, baseline, native)
  const coding = isCoding(run.executor)
  const incompatible = !!device && !device.capabilities && coding && device.online && !device.coding
  const invalid = !centerOnly && (!run.executor || !!draft.deviceId && (!draft.directory.trim() || !device || incompatible))
  const [originalDirectory] = useState(draft.directory)
  const set = (patch: Partial<RunDraft>) => setDraft(previous => ({...previous, ...patch}))
  return {mode, draft, run, baseline, options:read.options, loading:read.loading, error:read.error, devices, device, native, create, centerOnly, incompatible, invalid,
    originalDirectory,
    // 换设备只换设备和目录：草稿里的值留着，换回原设备时还在；显示和保存用对账后的值。
    pickDevice:deviceId => set({deviceId, directory:deviceId && deviceId === baseline?.deviceId ? originalDirectory : ''}),
    setDirectory:directory => set({directory}),
    setModel:next => set({executor:run.executor || draft.executor, ...next}),
    pickExecutor:executor => set({executor, ...modelForExecutor(executor, baseline && draft.deviceId === baseline.deviceId ? baseline : undefined, dormant)}),
    refresh:read.refresh}
}

/** 编程工具和工作节点上的模型 + 思考深度：选项来自这台设备的上报。 */
export function RunModelPicker({executor, value, kept, onChange, disabled, waiting}: {
  executor?: RunExecutor; value: {model: string; effort: string}; kept?: {model: string; effort: string}
  onChange: (next: {model: string; effort: string}) => void; disabled?: boolean
  /** 还读不到这台设备的选项时的说明。 */
  waiting?: string
}) {
  const [notice, setNotice] = useState<string>()
  const modelNote = useId(), effortNote = useId()
  const models = executor?.models ?? []
  const entry = findModel(executor, value.model)
  const keptModel = value.model && !entry ? value.model : kept?.model && !findModel(executor, kept.model) && kept.model !== value.model ? kept.model : ''
  const efforts = entry?.efforts ?? []
  const keptEffort = value.effort && !efforts.some(row => row.id === value.effort) ? value.effort : ''
  const fallback = efforts.find(row => row.id === entry?.defaultEffort)
  const note = waiting ?? (executor?.problem ? `这台设备没有完整列出 ${EXECUTOR_LABEL[executor.id]} 的模型：${executor.problem}` : undefined)
    ?? (executor && !models.length ? `这台设备没有列出 ${EXECUTOR_LABEL[executor.id]} 的模型，只能跟随该设备配置。` : undefined)
  const effortText = !value.model ? '模型跟随该设备配置时，思考深度也跟随。'
    : !entry ? '这台设备没有列出这个模型，读不到它的思考深度档位。'
    : !efforts.length ? '此模型不支持调节思考深度。' : undefined
  const pickModel = (model: string) => {
    const next = findModel(executor, model)
    const keep = !!value.effort && !!next?.efforts.some(row => row.id === value.effort)
    setNotice(value.effort && model && !keep ? `${modelName(next, model)} 不支持思考深度“${value.effort}”，已改回模型默认。` : undefined)
    onChange({model, effort:keep ? value.effort : model === kept?.model && !value.effort ? kept.effort : ''})
  }
  return <>
    <label className="wr-model-cell">模型<select className="wr-model-select" aria-label="模型" value={value.model} disabled={disabled || !!waiting}
      onChange={event => pickModel(event.target.value)} {...note && {'aria-describedby':modelNote}}>
      <option value="">{FOLLOW_DEVICE}</option>
      {keptModel && <option value={keptModel}>{keptModel}（这台设备未列出）</option>}
      {models.map(row => <option key={row.id} value={row.id}>{modelName(row, row.id)}</option>)}
    </select>{note && <span id={modelNote} className={'hint wr-model-note' + (executor?.problem ? ' warn' : '')} role="status">{note}</span>}</label>
    <label className="wr-model-cell">思考深度<select className="wr-model-select" aria-label="思考深度" value={value.effort}
      disabled={disabled || !!waiting || !value.model || (!efforts.length && !keptEffort)} onChange={event => { setNotice(undefined); onChange({model:value.model, effort:event.target.value}) }}
      {...(effortText || notice) && {'aria-describedby':effortNote}}>
      {!value.model ? <option value="">{FOLLOW_DEVICE}</option> : <>
        <option value="">{fallback ? `模型默认（${fallback.name}）` : efforts.length ? '模型默认' : '此模型不支持调节'}</option>
        {efforts.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        {keptEffort && <option value={keptEffort}>{keptEffort}（无法确认）</option>}
      </>}
    </select>{(notice || effortText) && <span id={effortNote} className={'hint wr-model-note' + (notice ? ' warn' : '')} role="status">{notice ?? effortText}</span>}</label>
  </>
}

const reported = (at: number) => readableTime(new Date(at).toISOString())

/**
 * 所在设备 → 由谁执行 → 模型 → 思考深度 → 项目目录。全局角色卡没有设备一项；全局幕僚在中心本机时只剩设备一项。
 */
export function RunPlacementForm({state, busy, workspaceName}: {state: RunPlacementState; busy: boolean; workspaceName?: string}) {
  const {mode, draft, run, baseline, options, devices, device, native, create, centerOnly, incompatible} = state
  const showDevice = mode !== 'global' && (!!devices.length || !!draft.deviceId)
  const choices = executorChoices(mode, draft, options, baseline, native)
  const legacy = !!options?.legacy
  const atCenter = !draft.deviceId
  const waiting = state.loading ? (atCenter ? '正在读取中心本机的执行器和模型…' : '正在读取这台设备的执行器和模型…') : undefined
  const centerFallback = atCenter && !definitive(options)
  const listed = options?.executors.find(row => row.id === run.executor)
  const atOrigin = !!baseline && draft.deviceId === baseline.deviceId && run.executor === baseline.executor
  const kept = atOrigin ? {model:baseline.model, effort:baseline.effort} : {model:'', effort:''}
  return <>
    {mode === 'global' && <p>全局设置，适用于这位幕僚参与的所有工作区。在中心本机运行，放在工作节点上的工作区按本区设置运行。下次调用时使用。</p>}
    {mode === 'home' && <p>专属设置，仅适用于本工作区。下次调用时使用。</p>}
    {mode === 'placement' && <p>仅修改「{workspaceName}」中的执行位置和执行设置。其他工作区和全局执行设置保持不变。</p>}
    {showDevice && <label>所在设备<select value={draft.deviceId} disabled={busy} onChange={event => state.pickDevice(event.target.value)}>
      <option value="">中心本机</option>
      {devices.map(item => <option key={item.deviceId} value={item.deviceId}
        disabled={!item.capabilities && isCoding(run.executor || draft.executor) && item.online && !item.coding}>
        {deviceLabel(item, devices)}{!item.online ? ' · 离线' : !item.capabilities && isCoding(run.executor || draft.executor) && !item.coding ? ' · 需更新节点插件' : ''}
      </option>)}
      {draft.deviceId && !device && <option value={draft.deviceId} disabled>设备已移除</option>}
    </select></label>}
    {centerOnly ? <p className="v2-quiet">在中心本机按全局执行设置运行。</p> : <>
      {draft.deviceId && device && !device.online && options?.reportedAt !== undefined &&
        <p className="v2-quiet" role="status">设备离线，按上次上报的执行器和模型编辑 · 上次上报 · {reported(options.reportedAt)}</p>}
      {legacy && <p role="alert">{options?.message ?? LEGACY_DEVICE_RUN}</p>}
      {state.error && (device || atCenter) && <p role="alert">读不到{atCenter ? '中心本机' : '这台设备'}的执行器和模型：{state.error}</p>}
      <label>由谁执行<select value={run.executor} disabled={busy || legacy && !create} required onChange={event => {
        const value = event.target.value
        if (isStaffMemberExecutor(value) || (native && value === 'remote')) state.pickExecutor(value)
      }}>
        {!run.executor && <option value="" disabled>请选择执行器</option>}
        {choices.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
      </select></label>
      {run.notices.map(text => <p key={text} className="hint wr-model-note warn" role="status">{text}</p>)}
      {!run.executor ? null
        : run.executor === 'remote' ? <p className="v2-quiet">模型和思考深度以远程工作端的配置为准，不使用这里的 DSH 模型设置。</p>
        : atCenter && run.executor === 'dsh' ? <ModelPicker layout="form" label="基础模型（Base Model）" effortLabel="思考深度" follow={FOLLOW_LIAISON}
          savedValue={kept} value={{model:run.model, effort:run.effort}} onChange={state.setModel} disabled={busy}/>
        : centerFallback && !state.loading ? <p className="v2-quiet">模型和思考深度以{EXECUTOR_LABEL[run.executor]}的配置为准，不使用这里的 DSH 模型设置。</p>
        : <RunModelPicker executor={listed} value={{model:run.model, effort:run.effort}} kept={kept} disabled={busy || legacy}
          waiting={waiting} onChange={state.setModel}/>}
      {atCenter && !centerFallback && <button type="button" className="v2-link" disabled={busy || state.loading} onClick={state.refresh}>重新检测中心本机</button>}
      {draft.deviceId && <>
        <label>设备上的项目目录<input required value={draft.directory} onChange={event => state.setDirectory(event.target.value)}
          disabled={busy} spellCheck={false} placeholder="填写这台设备上的完整路径"/></label>
        {!device ? <p role="alert">设备已移除，请重新选择。</p>
          : incompatible ? <p role="alert">请先更新节点插件，再用 {executorName(run.executor || 'dsh')} 执行。</p>
          : <>
            <p className="v2-quiet">幕僚使用这台设备的账号读写文件、执行命令。
              {!device.online ? '设备上线后才能接活。' : device.orders ? '工单按本单命令档位执行，中心的项目信任仅适用于中心目录。' : '请更新工作节点后再接工单。'}</p>
            {isCoding(run.executor) && <p className="v2-quiet">请在这台设备上安装并登录 {executorName(run.executor || 'dsh')}。此执行器无法主动查询群历史。</p>}
            {device.online && <p className="v2-quiet">{device.files ? WORKFORCE_FILE_NOTE : '当前节点不支持附件，更新节点插件后可收发文件。'}</p>}
          </>}
      </>}
    </>}
  </>
}

