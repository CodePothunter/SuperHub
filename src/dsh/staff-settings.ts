import { checkPlacementRun, codingModelOf, LEGACY_DEVICE_RUN, type DeviceCapabilities, type PlacementRun } from '../core/device-capabilities.ts'
import type { Staff } from '../core/model.ts'
import { isStaffMemberExecutor, type StaffMember, type StaffMemberView, type WorkforceDevice } from '../core/workspace-staff.ts'
import type { BrainRepo } from './brain.ts'
import { effectiveModel, type ModelDefaults } from './staff-models.ts'
import { workspaceError, workspaceFingerprint } from './superhub-goals.ts'
import type { WorkspaceStaffStore } from './workspace-staff-store.ts'
import { mutationKey } from './workspace-v2-store.ts'

type Run = Pick<Staff, 'model' | 'reasoningEffort'> & {executor?: string}
type Selection = {model?: string; effort?: string}
export type StaffBrain = Pick<BrainRepo, 'staff' | 'saveStaff'>
export type CanonicalModel = (wanted: Selection, saved: Selection) => Promise<Required<Selection>>
type Patch = Partial<Record<'name' | 'brief' | 'verifier' | 'location' | 'executor' | 'model' | 'reasoningEffort', unknown>>
/**
 * Checks run settings against the device they run on: a node (`deviceId`), or the center itself (undefined, used for
 * Codex and Claude Code; DSH at the center keeps `canonicalModel`). `saved` values that did not change are kept.
 * Throws an error with `status` and a readable message.
 */
export type RunCheck = (deviceId: string | undefined, run: PlacementRun, saved?: PlacementRun) => Promise<PlacementRun>

const failed = (error: unknown) => workspaceError((error as {status?: number})?.status ?? 400, error instanceof Error ? error.message : '请选择有效的执行设置')

/**
 * The one device-aware check for web create, edit and location and for `chief_staff update`: a node's latest report,
 * or the center's own capabilities. A node that never reported (an older version) keeps running what is saved, but
 * cannot be given a model or effort until it is upgraded.
 */
export function deviceRunCheck(devices: () => readonly WorkforceDevice[], center?: (refresh?: boolean) => Promise<DeviceCapabilities>): RunCheck {
  return async (deviceId, run, saved) => {
    if (deviceId === undefined) {
      if (!center) return workspaceError(400,'暂时读不到中心本机的执行器和模型，只能跟随本机配置')
      const capabilities = await center().catch(() => workspaceError(503,'暂时读不到中心本机的执行器和模型'))
      try { return checkPlacementRun(capabilities,run,saved) } catch (error) { return failed(error) }
    }
    const device = devices().find(row => row.deviceId === deviceId)
    if (!device) return workspaceError(409,'工作节点尚未确认或已移除')
    if (!device.capabilities) {
      // Only what is already saved: the same executor, and a model or effort only when unchanged.
      if (saved && saved.executor !== run.executor) return workspaceError(400,LEGACY_DEVICE_RUN)
      const kept = saved && (run.model ?? '') === (saved.model ?? '') && (run.reasoningEffort ?? '') === (saved.reasoningEffort ?? '')
      if ((run.model || run.reasoningEffort) && !kept) return workspaceError(400,LEGACY_DEVICE_RUN)
      return run
    }
    try { return checkPlacementRun(device.capabilities,run,saved) } catch (error) { return failed(error) }
  }
}

/** Where the checked settings run. A node placement, or Codex and Claude Code anywhere, are checked by `checkRun`. */
export interface RunTarget {
  checkRun?: RunCheck
  /** The node the member will run on after this change; undefined at the center. */
  deviceId?: string
  /** The device changes with this edit: earlier choices are checked again on the new device. */
  moved?: boolean
  /** A new member: nothing was saved, so any executor the device offers may be chosen. */
  create?: boolean
}

/** A dormant DSH override is still editable after switching back, but not used by CLI executors. */
export function staffRunView(run: Run, defaults: ModelDefaults) {
  const executor = run.executor ?? 'dsh'
  // A coding tool's own model id is used; a dormant DSH provider/model reference is not.
  const coding = executor === 'codex' || executor === 'claude-code' ? codingModelOf(run.model) : undefined
  const effective = effectiveModel(executor === 'dsh' ? {...run,executor}
    : coding ? {executor,model:coding,...run.reasoningEffort && {reasoningEffort:run.reasoningEffort}} : {executor}, defaults)
  return {executor, ...(run.model && {model:run.model}), ...(run.reasoningEffort && {reasoningEffort:run.reasoningEffort}),
    modelSource:effective.source, ...(effective.model && {effectiveModel:effective.model}),
    ...(effective.reasoningEffort && {effectiveReasoningEffort:effective.reasoningEffort}), ...(effective.note && {modelNote:effective.note})}
}

function supportedExecutor(executor: string, native: boolean): executor is NonNullable<StaffMemberView['executor']> {
  return isStaffMemberExecutor(executor) || native && executor === 'remote'
}

export function staffSettingsView(members: StaffMember[], brain?: StaffBrain, defaults: ModelDefaults = {liaisonPinned:false}): StaffMemberView[] {
  const roster = new Map(brain?.staff().map(card => [card.id,card]))
  return members.map(member => {
    const card = roster.get(member.id)
    const {executor,model:_model,reasoningEffort:_effort,...identity} = member
    const run = staffRunView(card ?? member,defaults)
    // Preserve the legacy absent executor for members using the implicit DSH default.
    const {executor:chosen,...details} = run
    const display = supportedExecutor(chosen,!!card) ? (card || executor ? {executor:chosen} : {}) : {unknownExecutor:chosen}
    return {...identity,native:!!card,...display,...details,
      ...(member.homeWorkspaceId && details.modelSource === '幕僚卡' && {modelSource:'专属幕僚配置'})}
  })
}

export async function checkedRunPatch(patch: Patch, saved: Run, canonicalModel?: CanonicalModel, native = false, target: RunTarget = {}) {
  const executor = patch.executor === undefined ? saved.executor ?? 'dsh' : patch.executor === null || patch.executor === '' ? 'dsh' : patch.executor
  if (saved.executor !== undefined && !supportedExecutor(saved.executor,native) &&
      (patch.executor !== undefined || patch.model !== undefined || patch.reasoningEffort !== undefined)) {
    return workspaceError(409,'无法识别现有执行器，执行设置仅供查看')
  }
  if (patch.executor !== undefined && (typeof executor !== 'string' || !supportedExecutor(executor,native))) {
    return workspaceError(400,'请选择这位幕僚支持的执行器')
  }
  const change = patch.executor === undefined ? {} : {executor}
  const given = patch.model !== undefined || patch.reasoningEffort !== undefined
  const text = (value: unknown) => value === null ? '' : typeof value === 'string' ? value : workspaceError(400,'请选择有效的模型和思考深度')
  const wanted = {...patch.model !== undefined && {model:text(patch.model)}, ...patch.reasoningEffort !== undefined && {effort:text(patch.reasoningEffort)}}
  const onNode = target.deviceId !== undefined
  // A coding tool's own model id (Codex's gpt-…, Claude Code's opus) never carries over to another executor; a dormant
  // DSH provider/model does, so switching back to DSH restores it.
  const foreign = patch.executor !== undefined && executor !== (saved.executor ?? 'dsh') && !!saved.model && !saved.model.includes('/')
  const cleared = foreign ? {model:'',reasoningEffort:''} : {}
  if (onNode || executor === 'codex' || executor === 'claude-code') {
    // The device's own list decides. Nothing to check while nothing changes where or how it runs.
    if (!given && !(onNode && (patch.executor !== undefined || target.moved))) return {...change,...cleared}
    if (!isStaffMemberExecutor(executor)) return workspaceError(400,'此执行器不能指定工作节点')
    // A dormant DSH choice kept across an executor switch is not a coding tool's model.
    const savedModel = foreign ? undefined : executor === 'dsh' ? saved.model || undefined : codingModelOf(saved.model)
    const model = wanted.model !== undefined ? wanted.model.trim() || undefined : savedModel
    const effort = wanted.effort !== undefined ? wanted.effort.trim() || undefined : model && model === savedModel ? saved.reasoningEffort || undefined : undefined
    const run: PlacementRun = {executor, ...model && {model}, ...effort && {reasoningEffort:effort}}
    const previous: PlacementRun | undefined = target.create ? undefined : target.moved ? {executor:isStaffMemberExecutor(saved.executor) ? saved.executor : 'dsh'}
      : {executor:isStaffMemberExecutor(saved.executor) ? saved.executor : 'dsh', ...savedModel && {model:savedModel},
        ...savedModel && saved.reasoningEffort && {reasoningEffort:saved.reasoningEffort}}
    if (!target.checkRun) {
      if (model || effort) return workspaceError(400,'暂时读不到这台设备的执行器和模型，只能跟随该设备配置')
      return {...change,...(given || foreign) && {model:'',reasoningEffort:''}}
    }
    const checked = await target.checkRun(target.deviceId,run,previous).catch(failed)
    return given || foreign ? {...change,model:checked.model ?? '',reasoningEffort:checked.reasoningEffort ?? ''} : change
  }
  if (!given) return {...change,...cleared}
  if (executor !== 'dsh' && (wanted.model || wanted.effort)) return workspaceError(400,'只有 DSH 执行器可以指定模型和思考深度')
  if (!canonicalModel) {
    if (native) return workspaceError(503,'模型目录暂时无法校验')
    return {...change,model:wanted.model,reasoningEffort:wanted.effort}
  }
  const selected = await canonicalModel(wanted,foreign ? {} : {model:saved.model,effort:saved.reasoningEffort})
    .catch(error => workspaceError(400,error instanceof Error ? error.message : '请选择有效的模型'))
  return {...change,model:selected.model,reasoningEffort:selected.effort}
}

interface Edit {
  staff?: WorkspaceStaffStore
  brain?: StaffBrain
  canonicalModel?: CanonicalModel
  /** Device-aware check. Absent: the store's devices only, without the center's Codex / Claude Code lists. */
  checkRun?: RunCheck
  refresh?: (workspaceId?: string) => void
  workspaceId?: string
  staffId: string
  patch: Patch
  /**
   * A global member's own run settings for this workspace's node placement (`location` and its executor, model and
   * effort), independent of the global card. Implied by a `location` in the patch.
   */
  placement?: boolean
  /** Opening snapshot of the configured override, not the model inherited at runtime. */
  expectedRun?: unknown
  requestId: unknown
  assertCurrent: () => void
}

/** The next placement run: a field left out keeps its value, unless the executor (or for effort, the model) changed. */
function nextRun(base: PlacementRun, patch: Patch): PlacementRun {
  const text = (value: unknown, label: string) => value === null ? '' : typeof value === 'string' ? value.trim() : workspaceError(400,'请选择有效的' + label)
  const chosen = patch.executor === undefined ? base.executor : patch.executor === null || patch.executor === '' ? 'dsh' : patch.executor
  if (!isStaffMemberExecutor(chosen)) return workspaceError(400,'执行器只能是 DSH、Codex 或 Claude Code')
  const model = patch.model !== undefined ? text(patch.model,'模型') || undefined : chosen === base.executor ? base.model : undefined
  const effort = patch.reasoningEffort !== undefined ? text(patch.reasoningEffort,'思考深度') || undefined
    : model && model === base.model && chosen === base.executor ? base.reasoningEffort : undefined
  return {executor:chosen, ...model && {model}, ...effort && {reasoningEffort:effort}}
}

const deviceOf = (location: unknown) => {
  const deviceId = location && typeof location === 'object' ? (location as {deviceId?: unknown}).deviceId : undefined
  return typeof deviceId === 'string' && deviceId ? deviceId : workspaceError(400,'请选择有效的工作节点')
}

function editedCard(card: Staff, patch: Patch): Staff {
  function field(value: unknown, fallback: string, max: number) {
    if (value === undefined) return fallback
    if (typeof value !== 'string' || !value.trim() || value.length > max) return workspaceError(400,'请核对角色卡内容')
    return value.trim()
  }
  const {model,reasoningEffort,...rest} = card
  const nextModel = patch.model === undefined ? model : patch.model
  const nextEffort = patch.reasoningEffort === undefined ? reasoningEffort : patch.reasoningEffort
  return {...rest,name:field(patch.name,card.name,80),brief:field(patch.brief,card.brief,6000),
    verifier:field(patch.verifier,card.verifier,40),executor:field(patch.executor,card.executor,20),
    ...typeof nextModel === 'string' && nextModel && {model:nextModel},
    ...typeof nextEffort === 'string' && nextEffort && {reasoningEffort:nextEffort}}
}

/** The caller establishes the owner's intent and resolves names. Only a verified ID crosses this boundary. */
export async function updateStaffSettings({staff,brain,canonicalModel,checkRun,refresh,workspaceId,staffId,patch,placement:explicit,expectedRun,requestId,assertCurrent}: Edit) {
  const mutation = mutationKey(['v2','staff',workspaceId ?? ''],{action:'edit',staffId,requestId,expectedRun,...patch,...explicit && {placement:true}})
  const check = checkRun ?? deviceRunCheck(() => staff?.devices() ?? [])
  function target() {
    const stored = staff?.settingsTarget(workspaceId,staffId,mutation)
    const card = brain?.staff().find(row => row.id === staffId)
    if (!stored && (!card || workspaceId)) return workspaceError(404,'此处没有这位幕僚')
    if (stored && stored.native !== !!card) return workspaceError(409,'这位幕僚以全局角色卡为准，请重新打开设置')
    const member = stored?.member ?? {id:staffId,name:card!.name,brief:card!.brief,memberships:[]}
    return {member,card,authority:stored?.authority,replay:stored?.replay}
  }
  function readBack({member,card}: ReturnType<typeof target>) {
    const {executor,model,reasoningEffort} = card ?? member
    return {...member,executor:executor ?? 'dsh',...(model && {model}),...(reasoningEffort && {reasoningEffort})}
  }
  assertCurrent()
  const before = target()
  if (before.replay) return readBack(before)
  const saved = before.card ?? before.member
  const home = !!before.member.homeWorkspaceId
  const placement = !!workspaceId && !home && (patch.location !== undefined || explicit === true)
  if (patch.location !== undefined && !workspaceId) return workspaceError(400,'请在工作区指定工作节点')
  if (placement && (['name','brief','verifier'] as const).some(key => patch[key] !== undefined)) {
    return workspaceError(400,'本区设备与全局角色卡请分开保存')
  }
  const placed = before.member.location
  const globalExecutor = saved.executor ?? 'dsh'
  // A node placement without its own settings runs the global executor, with the device's own model and effort.
  const current: PlacementRun | undefined = placement && placed
    ? before.member.placementRun ?? {executor:isStaffMemberExecutor(globalExecutor) ? globalExecutor : 'dsh'} : undefined
  if (expectedRun !== undefined) {
    const configured = current
      ? {executor:before.member.placementRun?.executor ?? globalExecutor,model:current.model ?? '',reasoningEffort:current.reasoningEffort ?? '',location:placed}
      : {executor:globalExecutor,model:saved.model ?? '',reasoningEffort:saved.reasoningEffort ?? '',...home && placed && {location:placed}}
    if (workspaceFingerprint(expectedRun) !== workspaceFingerprint(configured)) {
      return workspaceError(409,'执行设置已变化，请重新打开后再修改')
    }
  }
  if (!before.card && patch.verifier !== undefined) return workspaceError(400,'只有原生角色卡可设置核验人')
  const runGiven = patch.executor !== undefined || patch.model !== undefined || patch.reasoningEffort !== undefined
  let changes: Record<string, unknown>
  if (placement) {
    if (patch.location === null) {
      // Back at the center: the global settings apply again, so nothing else can be set here.
      if (runGiven) return workspaceError(400,'回到中心本机后按全局执行设置运行，请分开保存')
      changes = {location:null}
    } else {
      const location = patch.location === undefined ? placed : patch.location
      if (!location) return workspaceError(409,'本区还没有为这位幕僚选择工作节点，请重新打开')
      const deviceId = deviceOf(location)
      const moved = placed?.deviceId !== deviceId
      const prior = before.member.placementRun
      const base: PlacementRun = current ?? {executor:isStaffMemberExecutor(globalExecutor) ? globalExecutor : 'dsh'}
      // Earlier own choices are checked again on another device; inherited ones need nothing.
      const run = runGiven || moved && prior ? await check(deviceId,nextRun(base,patch),moved ? {executor:base.executor} : base).catch(failed) : undefined
      // Inherited settings are not stored, but the new device must still offer the executor that will run there.
      if (!run && moved) await check(deviceId,{executor:base.executor},{executor:base.executor}).catch(failed)
      changes = {...patch.location !== undefined && {location:patch.location}, ...run && {placementRun:run}}
    }
  } else {
    const finalLocation = patch.location !== undefined ? patch.location || undefined : placed
    const deviceId = home && finalLocation ? deviceOf(finalLocation) : undefined
    changes = {...patch,...await checkedRunPatch(patch,saved,canonicalModel,!!before.card,
      {checkRun:check,deviceId,moved:deviceId !== undefined && deviceId !== placed?.deviceId})}
  }
  assertCurrent()
  const after = target()
  if (after.replay) return readBack(after)
  if (workspaceFingerprint(before) !== workspaceFingerprint(after)) return workspaceError(409,'幕僚资料已变化，请重新核对')
  const card = after.card
  const write = card && brain ? () => {
    const next = editedCard(card,changes)
    if (workspaceFingerprint(next) !== workspaceFingerprint(card)) brain.saveStaff(next)
  } : undefined
  if (staff) staff.saveSettings(workspaceId,staffId,mutation,changes,write)
  else if (write) write()
  else return workspaceError(404,'此处没有这位幕僚')
  refresh?.(placement ? workspaceId : after.member.homeWorkspaceId)
  return readBack(target())
}
