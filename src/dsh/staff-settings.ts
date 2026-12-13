import type { Staff } from '../core/model.ts'
import { isStaffMemberExecutor, type StaffMember, type StaffMemberView } from '../core/workspace-staff.ts'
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

/** A dormant DSH override is still editable after switching back, but not used by CLI executors. */
export function staffRunView(run: Run, defaults: ModelDefaults) {
  const executor = run.executor ?? 'dsh'
  const effective = effectiveModel(executor === 'dsh' ? {...run,executor} : {executor}, defaults)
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

export async function checkedRunPatch(patch: Patch, saved: Run, canonicalModel?: CanonicalModel, native = false) {
  const executor = patch.executor === undefined ? saved.executor ?? 'dsh' : patch.executor === null || patch.executor === '' ? 'dsh' : patch.executor
  if (saved.executor !== undefined && !supportedExecutor(saved.executor,native) &&
      (patch.executor !== undefined || patch.model !== undefined || patch.reasoningEffort !== undefined)) {
    return workspaceError(409,'无法识别现有执行器，执行设置仅供查看')
  }
  if (patch.executor !== undefined && (typeof executor !== 'string' || !supportedExecutor(executor,native))) {
    return workspaceError(400,'请选择这位幕僚支持的执行器')
  }
  const change = patch.executor === undefined ? {} : {executor}
  if (patch.model === undefined && patch.reasoningEffort === undefined) return change
  const text = (value: unknown) => value === null ? '' : typeof value === 'string' ? value : workspaceError(400,'请选择有效的模型和思考深度')
  const wanted = {...patch.model !== undefined && {model:text(patch.model)}, ...patch.reasoningEffort !== undefined && {effort:text(patch.reasoningEffort)}}
  if (executor !== 'dsh' && (wanted.model || wanted.effort)) return workspaceError(400,'只有 DSH 执行器可以指定模型和思考深度')
  if (!canonicalModel) {
    if (native) return workspaceError(503,'模型目录暂时无法校验')
    return {...change,model:wanted.model,reasoningEffort:wanted.effort}
  }
  const selected = await canonicalModel(wanted,{model:saved.model,effort:saved.reasoningEffort})
    .catch(error => workspaceError(400,error instanceof Error ? error.message : '请选择有效的模型'))
  return {...change,model:selected.model,reasoningEffort:selected.effort}
}

interface Edit {
  staff?: WorkspaceStaffStore
  brain?: StaffBrain
  canonicalModel?: CanonicalModel
  refresh?: (workspaceId?: string) => void
  workspaceId?: string
  staffId: string
  patch: Patch
  /** Opening snapshot of the configured override, not the model inherited at runtime. */
  expectedRun?: unknown
  requestId: unknown
  assertCurrent: () => void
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
export async function updateStaffSettings({staff,brain,canonicalModel,refresh,workspaceId,staffId,patch,expectedRun,requestId,assertCurrent}: Edit) {
  const mutation = mutationKey(['v2','staff',workspaceId ?? ''],{action:'edit',staffId,requestId,expectedRun,...patch})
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
  const localBinding = patch.location !== undefined && !before.member.homeWorkspaceId
  if (patch.location !== undefined && !workspaceId) return workspaceError(400,'请在工作区指定工作节点')
  if (localBinding && Object.entries(patch).some(([key,value]) => key !== 'location' && value !== undefined)) {
    return workspaceError(400,'本区设备与全局角色卡请分开保存')
  }
  if (expectedRun !== undefined) {
    const configured = {executor:saved.executor ?? 'dsh',model:saved.model ?? '',reasoningEffort:saved.reasoningEffort ?? '',
      ...(localBinding || before.member.homeWorkspaceId) && before.member.location && {location:before.member.location}}
    if (workspaceFingerprint(expectedRun) !== workspaceFingerprint(configured)) {
      return workspaceError(409,'执行设置已变化，请重新打开后再修改')
    }
  }
  if (!before.card && patch.verifier !== undefined) return workspaceError(400,'只有原生角色卡可设置核验人')
  const changes = {...patch,...await checkedRunPatch(patch,saved,canonicalModel,!!before.card)}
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
  refresh?.(localBinding ? workspaceId : after.member.homeWorkspaceId)
  return readBack(target())
}
