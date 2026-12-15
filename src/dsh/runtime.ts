/**
 * 运行时：一个第二大脑上的全部装配——文件存储、引擎、执行者、工作电脑队列、花名册、定时安排、发件箱、接口人、工具、接口。
 *
 * 由 src/index.ts 在第二大脑就绪后创建；换第二大脑、时区或并发数时 dispose 再重建，不重启 DSH。
 * 推送地址每次发送前现读配置，改了立即生效。
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { slotKey } from '../core/clock.ts'
import type { Custom } from '../core/custom.ts'
import { messageReplyContext } from '../core/message-reply.ts'
import { buildExport, confirmedWorkBehavior, type ExportTarget } from '../core/export.ts'
import type { ExperienceEvidence, WorkspaceExperiencePort } from '../core/workspace-experience.ts'
import { IMPORT_PROMPT } from '../core/onboarding.ts'
import { Engine } from '../core/engine.ts'
import { FileStore } from '../core/store.ts'
import { latestAssignment } from '../core/stage.ts'
import type { Assignment, Ticket } from '../core/model.ts'
import { captureUiSource, UI_SOURCE_PROOF_FILENAME } from '../../scripts/ui-source-proof.mjs'
import { approvalNotice, commandApprovals } from './approvals.ts'
import { CodingGate, llmReviewer } from './coding-gate.ts'
import { BrainRepo } from './brain.ts'
import { createProfileImportService } from './assistant-import.ts'
import { dshProfileEditor, dshProfilePatch } from './profile-reconciliation.ts'
import { inboxDispatchState, LIAISON_HISTORY_MAX, LIAISON_PROMPT, LiaisonChat, offsetSpeech, type ChatMessage, type LiaisonParts } from './chat.ts'
import { LiaisonTraces, liaisonEditError, liaisonRotationHistory, workspaceCarryEvents, type LiaisonTraceBinding } from './liaison-traces.ts'
import { chatAttachmentError, ChatAttachments } from './chat-attachments.ts'
import { registerCodexApprovals, type CodexApprovalConfig } from './codex-approvals.ts'
import { deniedLiaisonTool, handoffText, hasRawConnectorHistory, judgeLiaisonSession, liaisonGuard, LiaisonToolVisibility, mergeHistory, nextPartId, SteerCutter, type LiaisonToolStatus } from './liaison.ts'
import { fileAccessUnavailable, installLiaisonFiles, liaisonFileTool } from './liaison-files.ts'
import { applySelection, backgroundSelection, canonicalSelection, liaisonSelection } from './models.ts'
import type { BackgroundRole } from '../core/model-roles.ts'
import { Worklines } from './worklines.ts'
import { NativeRooms, roomActionKey } from './rooms.ts'
import { executorOnly, staffForMember, teammateSelection, type ModelDefaults } from './staff-models.ts'
import { roomExecution } from './room-execution.ts'
import { recentTicketReplies } from './room-work.ts'
import { Connectors } from './connectors.ts'
import { connectorMcp } from './connector-studio-mcp.ts'
import { createManagedConnectorMcp } from './connector-studio-managed-mcp.ts'
import { ConnectorNative } from './connector-studio-native.ts'
import { connectorStudioRoutes } from './connector-studio-routes.ts'
import { createConnectorSkills } from './connector-studio-skill.ts'
import { ConnectorStudioStore } from './connector-studio-store.ts'
import { createLiaisonConnectors, type LiaisonConnectors } from './liaison-connectors.ts'
import { createScheduledConnectors } from './scheduled-connectors.ts'
import { Discussions } from './discussions.ts'
import { DshExecutors, ticketDesk, type ParentFor } from './executors.ts'
import { json, runtimeRoutes, type Route } from './http.ts'
import { WorkspacePlanNative } from './workspace-plan-native.ts'
import { WorkspaceReportChecks } from './workspace-native-report.ts'
import { workspaceV2Routes } from './workspace-v2.ts'
import { orderEnded, workspaceArchived } from '../core/workspace-v2.ts'
import { llmAcceptanceReviewer } from './workspace-acceptance.ts'
import { llmEngagementCoordinator } from './workspace-engagement.ts'
import {llmWordingReviewer} from './workspace-wording.ts'
import {llmAgreementReader} from './workspace-agreement-model.ts'
import { llmCommandJudge } from './workspace-order-command.ts'
import { LiaisonTiming, LiaisonTurnTools } from './liaison-turn.ts'
import { liaisonOrderContext } from './liaison-work-order-action.ts'
import { workspaceTargetHistory } from './liaison-workspace-target.ts'
import { liaisonSurfaceContext } from '../core/workspace-product.ts'
import { WorkspaceStaffStore } from './workspace-staff-store.ts'
import { createExperienceLearning } from './workspace-experience-learning.ts'
import { commandExperienceEvidence, readExperienceEvidence } from './workspace-experience-evidence.ts'
import { NativeExperience } from './workspace-native-experience.ts'
import { groupSourceId, liaisonSourceId, mergeMemoryRefs, stripMemoryBlocks, type MemoryExecutor, type MemoryRef, type MemoryReader, type MemorySourceRef } from '../core/personal-memory.ts'
import { createPersonalMemory, llmMemoryModel, memorySourceWorkspace } from './personal-memory.ts'
import { NativePersonalMemory } from './personal-memory-native.ts'
import type { MemoryDirectory } from './workspace-memory-control.ts'
import { workspaceMemoryRoutes } from './workspace-memory-routes.ts'
import { diskHistory, legacyPaths, legacySync, runLegacyBackfill } from './memory-legacy-migration.ts'
import { practiceExperience, shadowStats, switchingExperience } from './memory-practice-experience.ts'
import type { IntakeContext } from '../core/superhub-intake.ts'
import { isRosterGroup, workspaceScope, WorkspaceV2Store } from './workspace-v2-store.ts'
import { INITIAL_WORKSPACE_TRACE } from './workspace-dialogue-trace.ts'
import { workspaceCalendarRoutes } from './workspace-calendar.ts'
import { workspaceHistoryRoutes } from './workspace-history.ts'
import { llmMaterialTags, materialTitle, WorkspaceMaterials } from './workspace-materials.ts'
import { readDocumentMedia } from './workspace-document-media.ts'
import { createV2DialogueSource } from './workspace-v2-dialogue.ts'
import { executable } from './workspace-v2-coding.ts'
import type { WorkforceHub } from './workforce-hub.ts'
import { WorkforceGate } from './workforce-gate.ts'
import { WorkforceRunner } from './workforce-runner.ts'
import { DshMemberRunner } from './workspace-group-dsh-member.ts'
import { CodingMemberRunner } from './workspace-group-coding-member.ts'
import { groupRoster, LIAISON_MEMBER_ID, memberRunCard } from './workspace-group-members.ts'
import { WorkspaceGroupHost } from './workspace-group-host.ts'
import { memberCompletionEvidenceId } from './workspace-group-ledger.ts'
import { LIAISON_AUTHOR } from '../core/workspace-v2.ts'
import { acquireLock } from './lock.ts'
import { connectorNoticeAccess, currentOrderReminder, inactiveReminder, LiaisonNotices, orderReminderBinding, retainOwnerNotice } from './liaison-notices.ts'
import { defaultReminders } from '../core/reminder-policy.ts'
import { makeNotifier, Outbox, type Notice } from './outbox.ts'
import { dreamNotice, ScheduleRunner, scheduleProducer, scheduleRoutes, ScheduleStore, silentSchedule } from './schedules.ts'
import { LIAISON_SEEN_FILE, LiaisonSeen } from './liaison-seen.ts'
import { enqueueResultNotice, noticeDelivery, resultDelivery } from './result-notices.ts'
import { situationText } from './poc-view.ts'
import type { Agent, HostContext, SessionEventLike } from './ports.ts'
import { FileRemoteQueue } from './remote.ts'
import { Roster } from './roster.ts'
import { CustomStore } from './custom-store.ts'
import { ensureDevStaff, ensureTemplateFiles, migrateStaffNames } from './scaffold.ts'
import type { SettingsStore } from './settings.ts'
import { nativeIntakeSource, SuperhubIntake } from './superhub.ts'
import { SuperhubGoals, workspaceFingerprint } from './superhub-goals.ts'
import { SuperhubSaa } from './superhub-saa.ts'
import { createSuperhubTrace } from './superhub-trace.ts'
import { superhubWorkspaceRoutes } from './superhub-workspace.ts'
import { registerTools, type ChiefControl } from './tools.ts'
import { buildCapabilities, CapabilityCache } from './device-capabilities.ts'
import { stageLabel, ticketThread, warroomState, type WarroomState } from './view.ts'

/** 每一段接口人会话的消息序号偏移：换段后序号仍然递增，作战台按序号确认消息已送达。 */
const PART_SEQ = 1_000_000_000
const CLOCK_INTERVAL = 30_000
const REMOTE_INTERVAL = 15_000
const MEETING_PREP_HOURS = 12
const ROOM_EXECUTION_TOOLS = new Set(['bash', 'write', 'edit', 'apply_patch', 'run_code', 'working_directory', 'subagent_codex', 'subagent_claude_code'])
export const UI_STAFF = 'ui-smith'

export interface RuntimeOptions {
  workforce?: WorkforceHub
  connectorIsolation?: boolean
  root: string
  settings: SettingsStore
  /** $DSH_HOME/chief：部署记录等机器私有的东西放这里。 */
  chiefHome: string
  /** 插件包所在目录。 */
  pluginRoot: string
  /** 从 git 源码运行：界面师可以改源码并部署。 */
  dev: boolean
  /** 当前 profile 的 cordis.patch.yml，开发模式部署时用来触发热重载。 */
  patchPath?: string
  codex?: CodexApprovalConfig
  /** Minutes before an unanswered command approval expires (1 to 1440, default 30). */
  approvalTimeoutMinutes?: number
  liaisonSession: string
  /** 设置类操作（接口人的 chief_settings 工具用），由 src/index.ts 提供。 */
  control: ChiefControl
}

export interface Runtime {
  readonly root: string
  readonly scope: string
  readonly routes: Route
  readonly connectorSession?: ConnectorNative
  state(owner?: boolean, commands?: boolean): WarroomState & { custom: Custom; dev: boolean }
  /** 按需查看工具限制与只读模型请求诊断；只含工具名，不含对话或凭据。 */
  liaisonToolStatus(): LiaisonToolStatus
  deviceAssignments(): ReadonlyMap<string, {workspace: string; member: string}[]>
  settingsStaff(): { id: string; name: string; executor: string; brief: string }[]
  settingsLiaisonModel(): string | undefined
  dispose(): Promise<void>
}

export async function createRuntime(ctx: HostContext, opts: RuntimeOptions): Promise<Runtime> {
  const { root, settings, chiefHome, pluginRoot, dev, liaisonSession: HQ_SESSION } = opts
  const { timeZone, concurrency } = settings.get()
  const log = (message: string) => ctx.logger.info('%s', message)
  const brain = new BrainRepo(root, message => ctx.logger.warn('%s', message))
  mkdirSync(join(root, 'ops'), { recursive: true })
  const brainScope = workspaceScope(root)
  const releaseLock = acquireLock(root)
  const releases: (() => void | Promise<void>)[] = []
  let releaseManagedMcp: (() => Promise<void>) | undefined
  let releaseLiaisonFiles: (() => Promise<void>) | undefined
  const releaseResources = async () => {
    await releaseLiaisonFiles?.()
    for (const release of releases.splice(0).reverse()) { try { await release() } catch { /* 释放失败不影响其他 */ } }
    await releaseManagedMcp?.()
  }
  let stopEngine: (() => void) | undefined
  try {
    const filled = ensureTemplateFiles(root)
    if (filled.length) brain.commit(`第二大脑：补上新版本的模板文件 ${filled.join('、')}`, { paths: filled })
    const renamed = migrateStaffNames(root)
    if (renamed.length) brain.commit('幕僚：研判事件的幕僚改名为"研判官"，和对话的接口人区分开', { paths: renamed })
    if (dev) {
      brain.extraWorkspaces = [pluginRoot]
      const added = ensureDevStaff(root)
      if (added.length) brain.commit('幕僚：开发模式，加入界面师', { paths: added })
    }
    const store = new FileStore(root)
    // The plugin's home is private storage, never a project directory for coding tools.
    // Every new workspace conversation is a group on the group engine; older sessions keep their old path until migrated.
    const workspaceStore = new WorkspaceV2Store(root, brainScope, undefined, { internal: [chiefHome], rosterGroups: true })
    const workforceDevices = () => {
      const status = opts.workforce?.status()
      return status?.devices ?? (status?.device ? [status.device] : [])
    }
    const staffStore = new WorkspaceStaffStore(root,brainScope,() => brain.staff(),id=>workspaceStore.workspace(id),undefined,
      id=>workspaceArchived(workspaceStore.workspace(id)), workforceDevices)
    // The center's own executors and models, offered when a member runs here (same rules as a node's report).
    const centerRun = new CapabilityCache(() => buildCapabilities({ llm: () => ctx.get('llm'), subprocess: () => ctx.get('subprocess'),
      codex: () => executable(opts.codex?.executable || 'codex'), claude: () => executable('claude') }))
    const centerCapabilities = (refresh?: boolean) => centerRun.get(refresh)
    brain.assertStaffExecutor = (id,executor) => staffStore.assertNativeExecutor(id,executor)
    const learningProblem = (error: unknown) => ctx.logger.warn('经验处理待重试：%s', String(error))
    const liaisonModel = () => {
      try { return liaisonSelection(settings.get(), ctx.get('agentDefaultModel')?.currentSelection()) } catch { return undefined }
    }
    /** 后台槽位的模型（见 src/core/model-roles.ts）：设置了就用它，否则沿用接口人的。每次现取，改设置后下一次调用即生效。 */
    const backgroundModel = (role: BackgroundRole) => () => backgroundSelection(settings.get(), role, liaisonModel())
    const groupLineText = (evidence: ExperienceEvidence) => {
      const {workspaceId, sessionId, traceId, messageId} = evidence
      if (!workspaceId || !sessionId || !/^g-[1-9]\d*$/.test(messageId ?? '')) return
      const session = workspaceStore.session(workspaceId, sessionId)
      if (!isRosterGroup(session)) return
      const seq = Number(messageId!.slice(2)), trace = traceId ?? INITIAL_WORKSPACE_TRACE
      return groupHost.lines(session, trace).find(row => row.seq === seq && (row.traceId ?? INITIAL_WORKSPACE_TRACE) === trace)?.text
    }
    const ownerSourceText = (evidence: ExperienceEvidence) => {
      const receipt = superhub.receipts().find(({source}) => source.requestId === evidence.id
        && (!evidence.workspaceId || workspaceStore.focus(source.context, true)?.workspace.id === evidence.workspaceId))
      if (receipt) return receipt.source.text
      const sessionId = evidence.sessionId
      if (!sessionId || !isLiaison(sessionId) || !ctx.agents.get(sessionId)) return
      for (const event of (ctx.agents.get(sessionId) as unknown as Agent).session?.snapshotEvents() ?? []) {
        const source = nativeIntakeSource([event])
        if (source?.requestId === evidence.id) return source.text
      }
    }
    const verifyExperienceEvidence = (evidence: ExperienceEvidence): boolean => {
      const {workspaceId, sessionId, orderId, traceId} = evidence
      if (workspaceId && workspaceArchived(workspaceStore.workspace(workspaceId))) return false
      if (orderId && !workspaceId) return false
      if (workspaceId && (sessionId && workspaceStore.deletedReason(workspaceId,sessionId,orderId) ||
        orderId && workspaceStore.reference(workspaceId,'order',orderId)?.deletedAt)) return false
      const order = workspaceId && orderId ? workspaceStore.delegation(workspaceId,orderId) : undefined
      if (evidence.kind === 'owner' && !evidence.id.startsWith('group:')) {
        return superhub.receipts().some(({source}) => source.requestId === evidence.id && source.text.includes(evidence.quote ?? '')
          && (!workspaceId || workspaceStore.focus(source.context, true)?.workspace.id === workspaceId))
          || !!(sessionId && isLiaison(sessionId) && ctx.agents.get(sessionId)) && (ctx.agents.get(sessionId) as unknown as Agent).session
            ?.snapshotEvents().some(event => {
              const source = nativeIntakeSource([event])
              return source?.requestId === evidence.id && source.text.includes(evidence.quote ?? '')
            }) === true
      }
      if (!workspaceId || !sessionId || order && order.sessionId !== sessionId) return false
      const session = workspaceStore.session(workspaceId,sessionId)
      if (evidence.kind === 'artifact' || evidence.kind === 'tool' || evidence.kind === 'test') {
        return !!v2Routes.verifyLearningOriginal(evidence, {staffId: evidence.staffId})
      }
      if (evidence.kind === 'owner' && evidence.id.startsWith('group:')) {
        if (!isRosterGroup(session)) return false
        const seq = Number(evidence.messageId?.slice(2))
        const rows = groupHost.lines(session, traceId ?? INITIAL_WORKSPACE_TRACE)
        return evidence.id === 'group:' + sessionId + ':' + seq &&
          rows.some(row=>row.seq === seq && (row.traceId ?? INITIAL_WORKSPACE_TRACE) === (traceId ?? INITIAL_WORKSPACE_TRACE) &&
            row.speakerId === 'owner' && row.workOrderId === orderId && row.text.includes(evidence.quote ?? ''))
      }
      if (evidence.kind === 'group' && evidence.id.startsWith('group-member:')) {
        if (!isRosterGroup(session) || !/^g-[1-9]\d*$/.test(evidence.messageId ?? '')) return false
        const seq = Number(evidence.messageId!.slice(2))
        const rows = groupHost.lines(session, traceId ?? INITIAL_WORKSPACE_TRACE)
        const line = rows.find(row => row.seq === seq && row.workOrderId === orderId &&
          (row.traceId ?? INITIAL_WORKSPACE_TRACE) === (traceId ?? INITIAL_WORKSPACE_TRACE))
        if (!line || [LIAISON_MEMBER_ID, 'owner', 'host'].includes(line.speakerId) || !line.text.includes(evidence.quote ?? '')
          || !staffStore.view(workspaceId).members.some(member => member.id === line.speakerId)) return false
        if (memberCompletionEvidenceId(sessionId, line) === evidence.id) return true
        const formal = orderId && [...workspaceStore.groupEvidence(orderId), ...workspaceStore.resultNotices()].some(result =>
          result.workspaceId === workspaceId && result.sessionId === sessionId && result.orderId === orderId && result.messageId === evidence.messageId &&
          (result.traceId ?? INITIAL_WORKSPACE_TRACE) === (traceId ?? INITIAL_WORKSPACE_TRACE))
        return !!formal && memberCompletionEvidenceId(sessionId, line, true) === evidence.id
      }
      if (evidence.kind === 'delivery' && evidence.version) {
        return workspaceStore.resultNotices().some(row=>row.id === evidence.id && row.workspaceId === workspaceId
          && !row.supersededBy && !row.incomplete && !row.memoryRefs?.length
          && (row.traceId ?? INITIAL_WORKSPACE_TRACE) === workspaceStore.traceState(session).active
          && row.sessionId === sessionId && row.orderId === orderId && row.messageId === evidence.messageId && row.version === evidence.version
          && (row.traceId ?? INITIAL_WORKSPACE_TRACE) === (traceId ?? INITIAL_WORKSPACE_TRACE))
      }
      return true
    }
    const learning = createExperienceLearning({ root, scope: brainScope, staff: staffStore, llm: () => ctx.get('llm'),
      model: backgroundModel('extract'), dreamModel: backgroundModel('consolidate'), timeZone, writable: id => { workspaceStore.writable(id) },
      workspaces: () => workspaceStore.list().filter(row => !workspaceArchived(row)).map(row => row.id),
      verifyOriginal: (evidence, audience) => v2Routes.verifyLearningOriginal(evidence, audience),
      resolveOriginals: (evidence, audience) => v2Routes.resolveLearningOriginals(evidence, audience),
      verifyEvidence: verifyExperienceEvidence,
      readEvidence: (evidence, audience) => readExperienceEvidence(evidence, audience, {
        verify: verifyExperienceEvidence, groupLine: groupLineText, ownerSource: ownerSourceText,
        delivery: item => workspaceStore.resultNotices().find(row => row.id === item.id && row.workspaceId === item.workspaceId
          && row.sessionId === item.sessionId && row.version === item.version)?.text,
      }) })
    releases.push(() => learning.dispose())
    const brainDocument = (name: string) => { try { return readFileSync(join(root, name), 'utf8') } catch { return undefined } }
    const workBehavior = () => confirmedWorkBehavior({me: brainDocument('me.md'), agents: brainDocument('AGENTS.md')})
    /** 旧选择器（legacy / both 档的供给方）。⑤ 切到 memory 档后不再调用。 */
    const legacyExperience: WorkspaceExperiencePort = {
      selectExperience: query => ({...staffStore.selectExperience(query), behavior: workBehavior()}),
      assertExperienceCurrent: selection => staffStore.assertExperienceCurrent(selection),
      recordExperienceSelection: staffStore.recordExperienceSelection.bind(staffStore),
      recordExperienceDelivery: (selection, target, entries) => staffStore.recordExperienceDelivery(selection, target, entries),
      staffOwnExperience: (workspaceId, staffId) => staffStore.staffOwnExperience(workspaceId, staffId),
    }

    // ───────────── 个人记忆 ─────────────
    /**
     * 主人说过的话：登记原话来源、后台抽取、回合前召回。用接口人的模型；settings.personalMemory=false 时整体关闭。
     * 后台队列等运行时全部接好后再启动（readOriginal 要用到下面才建好的回执与群账本）。日志只写 ID 和条数。
     */
    const memoryRoster = (workspaceId: string) => groupRoster({ workspaceId, staff: staffStore.view(workspaceId).members, native: brain.staff(),
      defaults: modelDefaults(), context: id => staffStore.context(workspaceId, id), liaisonName: LIAISON_AUTHOR })
    const liaisonMemoryReader = (workspaceId?: string): MemoryReader => ({principal: {kind: 'liaison'}, executor: 'dsh', ...workspaceId && {workspaceId}})
    const memoryFailure = (error: unknown) => ctx.logger.warn('个人记忆：%s', String((error as Error | null)?.message ?? error).slice(0, 200))
    const readMemoryOriginal = (source: MemorySourceRef) => {
      if (source.channel === 'liaison') {
        const requestId = source.sourceId.slice('liaison:'.length)
        const receipt = superhub.receipts().find(row => row.source.requestId === requestId)
        return receipt ? {current: true as const, text: receipt.source.text} : undefined
      }
      if (source.channel !== 'group' || !source.workspaceId || !source.sessionId) return undefined
      if (workspaceStore.deletedReason(source.workspaceId, source.sessionId)) return {current: false as const}
      let session
      try { session = workspaceStore.session(source.workspaceId, source.sessionId) } catch { return {current: false as const} }
      if (!isRosterGroup(session) || !/^g-[1-9]\d*$/.test(source.messageId ?? '')) return {current: false as const}
      const seq = Number(source.messageId!.slice(2))
      const line = groupHost.lines(session, source.revision).find(row => row.seq === seq && (row.traceId ?? INITIAL_WORKSPACE_TRACE) === source.revision)
      return line && line.speakerId === 'owner' ? {current: true as const, text: line.text} : {current: false as const}
    }
    const personalMemory = createPersonalMemory({ root, paused: true,
      model: () => llmMemoryModel(() => ctx.get('llm'), backgroundModel('extract'), backgroundModel('quick')),
      enabled: () => settings.get().personalMemory !== false,
      readOriginal: readMemoryOriginal,
      resolveStaff: (workspaceId, name) => {
        if (!workspaceId) return undefined
        const wanted = name.trim().toLowerCase()
        return memoryRoster(workspaceId).find(member => member.id !== LIAISON_MEMBER_ID && member.name.toLowerCase() === wanted)?.id
      },
      readerValid: reader => {
        if (reader.principal.kind === 'liaison') return reader.executor === 'dsh'
        const staffId = reader.principal.staffId
        if (!reader.workspaceId) return false
        try { return memoryRoster(reader.workspaceId).find(member => member.id === staffId)?.kind === reader.executor } catch { return false }
      },
      problem: (message, detail, level) => ctx.logger[level === 'warn' ? 'warn' : 'info']('个人记忆：%s %s', message, detail ? JSON.stringify(detail).slice(0, 300) : ''),
    })
    releases.push(() => personalMemory.close())
    // ⑤ 工作做法的供给方按 personalMemory.mode() 每轮现读：legacy 旧选择器；both 旧选择器供给、新库影子比对；memory 只用新库。
    const syncPractices = legacySync(personalMemory, legacyPaths(root, brainScope).staff)
    const experience: WorkspaceExperiencePort = switchingExperience({mode: () => personalMemory.mode(), legacy: legacyExperience,
      memory: practiceExperience({memory: personalMemory, scope: brainScope, behavior: workBehavior, problem: learningProblem,
        sync: syncPractices, recordSelection: staffStore.recordMappedSelection.bind(staffStore),
        // 名册仍由旧 staff 存储管：已移出、已退役的成员和归档区，与旧选择器一样拒绝。
        admit: query => staffStore.admitExperienceQuery(query),
        recordChecks: staffStore.recordMappedChecks.bind(staffStore),
        memberActive: (staffId, workspaceId) => staffStore.experienceMemberActive(staffId, workspaceId),
        executor: (workspaceId, staffId) => {
          if (!workspaceId) return undefined
          try { return memoryRoster(workspaceId).find(member => member.id === staffId)?.kind as MemoryExecutor | undefined } catch { return undefined }
        }}),
      stats: shadowStats(personalMemory), problem: learningProblem})
    const nativeExperience = new NativeExperience(experience, learningProblem)
    {
      const state = personalMemory.diagnostics()
      if (!state.available) ctx.logger.warn('个人记忆库没有打开（%s），本次运行不登记、不召回。', state.reason ?? 'unknown')
    }
    /** 记忆页与 chief_memory 用的名册：本脑工作区和各区成员（不含接口人）。 */
    const memoryDirectory: MemoryDirectory = {
      workspaces: () => workspaceStore.list().map(space => ({id: space.id, name: space.name, archived: workspaceArchived(space)})),
      members: workspaceId => memoryRoster(workspaceId).filter(member => member.id !== LIAISON_MEMBER_ID)
        .map(({id, name, kind}) => ({id, name, kind})),
    }
    const memoryRoute = workspaceMemoryRoutes({scope: brainScope, memory: personalMemory, directory: memoryDirectory})
    /** 接口人各段共用一个记忆槽位。 */
    const nativeMemory = new NativePersonalMemory(personalMemory, id => isLiaison(id) ? 'liaison' : undefined,
      key => key === 'liaison' ? liaisonMemoryReader() : undefined, memoryFailure)
    /** 换段交接文字（进新一段的系统提示）也算这段上下文的一部分。 */
    const handoffOf = (id: string) => { try { return readFileSync(handoffFile(id), 'utf8') } catch { return '' } }
    const liaisonMemoryStale = (events: readonly SessionEventLike[], id: string) => nativeMemory.needsFreshHistory(events, liaisonMemoryReader(), [handoffOf(id)])
    /**
     * 主人一句私聊进接口人之前：准备本轮记忆（排除这句本身），返回“接口人确认收到后”登记原话来源的回调。
     * 没被接口人接收的话不会成为来源。
     */
    const liaisonMemoryTurn = async (requestId: string, text: string, context: IntakeContext | undefined, recent?: ChatMessage[]) => {
      const workspaceId = memorySourceWorkspace(context, c => workspaceStore.focus(c))
      const source: MemorySourceRef = {sourceId: liaisonSourceId(requestId), channel: 'liaison', revision: 'r1',
        ...workspaceId && {workspaceId}, sessionId: baseId(), messageId: requestId}
      let recentLines: string[] = []
      try {
        const messages = recent ?? (hqAgent ? chat.project(hqAgent.session?.snapshotEvents() ?? []).messages : [])
        recentLines = messages.slice(-6)
          .map(message => `${message.role === 'you' ? '主人' : '接口人'}：${stripMemoryBlocks(message.text).replace(/\s+/g, ' ').slice(0, 300)}`)
      } catch { recentLines = [] }
      const prepared = await nativeMemory.prepare('liaison', {reader: liaisonMemoryReader(workspaceId), turnId: source.sourceId, sessionId: baseId(),
        ownerText: text, recentLines, currentSource: source}, {turnId: source.sourceId, sessionId: baseId(), executorId: LIAISON_MEMBER_ID})
      return {prepared, register: () => {
        try { personalMemory.recordOwnerSource({...source, text, at: new Date().toISOString()}) } catch (error) { memoryFailure(error) }
      }}
    }
    releases.push(() => workspaceStore.dispose())
    const commitPaths = (message: string, paths: string[]) => brain.commit(message, { paths })
    const goals = new SuperhubGoals(root, commitPaths)
    const saa = new SuperhubSaa(root, commitPaths)
    /** 本地时间：now 形如 2026-11-15T09:30，today 是它的日期部分。 */
    const clock = () => { const now = slotKey(new Date(), timeZone); return { now, today: now.slice(0, 10) } }
    const roster = new Roster(root, brain, () => clock().today)
    const recipient = () => settings.get().notifyUrl ?? process.env.CHIEF_NOTIFY_URL
    const outbox = new Outbox(join(root, 'ops', 'outbox.json'), message => ctx.logger.warn('%s', message),recipient)
    // 定时安排：第一次启动时迁入旧 rules.yaml 的 rules 与 ops/timers.json 的跟进（之后不再读取它们）。
    const schedules = new ScheduleStore(root, { timeZone, takeLegacyRules: save => brain.takeLegacyRules(save), warn: message => ctx.logger.warn('%s', message) })
    // 每周经验整理已改为静默：先撤下发件箱里旧的整理提醒，之后的页面投影和推送都不会再出现或补推它们。
    const retiredDreamNotices = outbox.retire(notice => dreamNotice(notice, schedules))
    if (retiredDreamNotices) log(`已撤下 ${retiredDreamNotices} 条旧的经验整理提醒`)
    if (schedules.migrated) log('定时安排已初始化：' + schedules.list().map(row => row.title + (row.enabled ? '' : '（停用）')).join('、'))
    else if (brain.hasLegacyRules()) ctx.logger.warn('rules.yaml 里又出现了 rules：定时规则已不再读取，请改用接口人建立定时安排（「设置 → 定时安排」可查看）。')
    const liaisonSeen = new LiaisonSeen(join(root, 'ops', LIAISON_SEEN_FILE))
    /** 推送地址：设置里的优先，其次是旧版本用的环境变量。每次现读，改了马上生效。 */
    const notifier = () => makeNotifier(recipient())
    brain.extraContext = () => {
      const lines = roster.lines().map(l => `${l.name}${l.health ? `（${l.health}）` : ''}${l.blocker ? `，受阻：${l.blocker}` : ''}`)
      const people = roster.people().map(p => `${p.name}${p.organization || p.role || p.team || p.groups?.length ? `（${[p.organization, p.groups?.join('、'), p.team, p.role].filter(Boolean).join('，')}）` : ''}`)
      return [lines.length ? `横向线：${lines.join('；')}` : '', people.length ? `人物：${people.join('、')}` : ''].filter(Boolean).join('\n')
    }
    const remote = new FileRemoteQueue(root)

    // ───────────── 接口人会话 ─────────────
    /**
     * 接口人会话：所有子代理的默认父节点，也是主人对话的入口；不承载工单状态。
     * hqSession 是当前原生段。主页仍按同一个逻辑会话读取各段历史。
     */
    let hqWorkspace: string | undefined
    let titled: string | undefined
    /** 最近一次拿到的接口人 Agent（插话打断和换段检查用）。 */
    let hqAgent: Agent | undefined
    /** 接口人会话第一次打开（启动时在续写恢复之后异步打开）。历史回填等它，才读得到当前绑定段里的原生输入。 */
    let liaisonOpened: () => void = () => {}
    const liaisonOpen = new Promise<void>(resolve => { liaisonOpened = resolve })
    /** 已经带上接口人设定的 Agent 实例（会话卸载后重新加载会是新实例）。 */
    const briefed = new WeakSet<Agent>()
    const liaisonDir = join(chiefHome, 'liaison')
    const legacyBinding = () => { const b = settings.get().liaison; return b?.brain === root ? b : undefined }
    const traces = new LiaisonTraces(join(chiefHome, brainScope, 'liaison-traces.json'), legacyBinding()?.base ?? HQ_SESSION)
    const hqSession = () => traces.binding?.segments.at(-1)?.id ?? legacyBinding()?.session ?? HQ_SESSION
    const earlier = () => traces.binding?.segments.slice(0,-1).map(part => part.id) ?? legacyBinding()?.parts ?? []
    const baseId = () => traces.sessionId
    const isLiaison = (id: string) => id === hqSession() || traces.nativeIds().has(id) || earlier().includes(id)
    const historyFile = () => join(liaisonDir, `${baseId()}.history.json`)
    const handoffFile = (id: string) => join(liaisonDir, `${id}.handoff.md`)
    const workspaceHandoff = (id: string) => join(liaisonDir, `${id}.workspace-context.json`)
    const savedWorkspaceHistory = (id: string): SessionEventLike[] => {
      try {
        const saved = JSON.parse(readFileSync(workspaceHandoff(id), 'utf8')) as {traceId?: string; events?: SessionEventLike[]}
        return saved.traceId === traces.activeTraceId && Array.isArray(saved.events) ? saved.events : []
      } catch { return [] }
    }
    let archive: ChatMessage[] | undefined
    const archived = (): ChatMessage[] => {
      if (traces.binding) return traces.binding.archived
      if (archive) return archive
      try { archive = JSON.parse(readFileSync(historyFile(), 'utf8')) as ChatMessage[] } catch { archive = [] }
      return archive
    }
    const traceBinding = (): LiaisonTraceBinding => traces.binding ?? {
      segments: [...earlier(), hqSession()].map((id, index) => ({ id, offset: index * PART_SEQ })),
      archived: archived(),
    }
    const ownerOrigin = (source: {requestId:string;text:string}) => superhub.ownerTurnOrigin(source)
    const legacyHandoff = (id: string) => !traces.binding && !!legacyBinding()?.parts?.length
      && !savedWorkspaceHistory(id).length
    const legacyOwnerEvents = () => archived().slice(-30).flatMap(message => message.role === 'you' && message.requestId
      ? [{type:'user/message',seq:message.seq,time:message.time,data:{source:{kind:'user',rpcId:message.requestId},
        content:[{type:'text',text:message.text}]}}] : [])
    const workspaceHistory = (id: string) => id !== hqSession() ? []
      : legacyHandoff(id) ? workspaceCarryEvents(legacyOwnerEvents(),ownerOrigin) : savedWorkspaceHistory(id)
    let rotating: Promise<void> | undefined
    let connectorCleanRotation = false
    const parts: LiaisonParts = { current: hqSession, base: baseId,
      offset: () => traces.binding?.segments.at(-1)?.offset ?? earlier().length * PART_SEQ, archived, ready: async () => {
      await rotating
      const agent = hqAgent?.id === hqSession() ? hqAgent : await hq()
      if (!connectorCleanRotation && !hasRawConnectorHistory(agent.session?.toolHistory?.())) return
      await rotateLiaison(agent, 'access')
      await rotating
      if (hqSession() === agent.id) throw Object.assign(new Error('上一轮正在收尾，接口人稍后会在同一段对话中接收你的话。'), { status: 503 })
    } }
    const inputAttachments = new ChatAttachments({ root, scope: brainScope, ctx, profilePatch: opts.patchPath, validateTarget(target, action) {
      const fail = (message: string) => { throw Object.assign(new Error(message), { status: 409 }) }
      if (!target.workspaceId) {
        if (target.sessionId !== parts.base() || target.workOrderId) fail('接口人对话已切换，请刷新后再打开附件')
        if (action === 'upload' && hqAgent?.id === hqSession()) return hqAgent.id
        return
      }
      const group = workspaceStore.session(target.workspaceId, target.sessionId)
      if (!isRosterGroup(group)) fail('请在工作区群聊或工单对话中使用附件')
      if (action !== 'upload') return
      // An archived workspace takes nothing new, attachments included (409 like every other write there).
      workspaceStore.writable(target.workspaceId)
      if (group.closed) fail('群聊已关闭，请重新打开后发送附件')
      const orderId = workspaceStore.target(group, target.workOrderId, groupHost.loaded(group.id)?.hasRemote ?? staffStore.view(group.workspaceId).members.some(m => !!m.location))
      if (orderId) {
        const order = workspaceStore.delegation(target.workspaceId, orderId)
        if (order.paused || orderEnded(order)) fail('工单已暂停或结束，恢复后可继续发送附件')
      }
    } })
    /** 接口人自己的问题：显示在作战台顶部，同一句只显示一次。 */
    const flag = (text: string) => { ctx.logger.warn('%s', text); engine.report(text) }

    /**
     * 工具限制分两层：执行时拦截（guard，真正的边界，每段会话都算）和逐名遮住真实全局工具。
     * 执行拦截安装失败时立即报告，注册表屏蔽无法覆盖会话自己的工具。
     */
    let guarded = false
    let liaisonActive = true
    let fileIndexReady = false
    let liaisonFiles: ReturnType<typeof installLiaisonFiles>
    try {
      const off = ctx.tools.guard?.(liaisonGuard(isLiaison, undefined, id => id !== hqSession() && traces.nativeIds().has(id),
        call => liaisonFiles ? liaisonFiles.guard(call) : fileAccessUnavailable))
      if (off) { releases.push(off); guarded = true }
    } catch (error) { ctx.logger.warn('接口人的工具拦截没装上：%s', String(error)) }
    if (!guarded) flag('宿主未提供接口人执行守卫，接口人会话暂不可用。')
    if (guarded) liaisonFiles = installLiaisonFiles(ctx, {root, isLiaison, owner: agent => {
      if (!fileIndexReady || !liaisonActive || agent.id !== hqSession()) return
      const source = nativeIntakeSource(agent.session?.snapshotEvents() ?? [])
      if (!source) return
      return {requestId:source.requestId, operation:superhub.ownerTurnOrigin(source)?.operation}
    }, patchUnavailable: reason => flag(`DSH 原生批量编辑暂不可用，仍可查看和逐项编辑资料。${reason}`), changed(path, present) {
      brain.commit('接口人整理资料', {paths:[path]})
      void historyRoutes.sourceChanged(path, present).catch(error => flag(`资料索引更新失败：${String(error)}`))
    }})
    releaseLiaisonFiles = liaisonFiles?.dispose
    const toolVisibility = new LiaisonToolVisibility(ctx.tools, isLiaison,
      name => liaisonFileTool(name) ? !liaisonFiles : deniedLiaisonTool(name))
    const turnTools = new LiaisonTurnTools(ctx.tools)
    const timing = process.env.CHIEF_LIAISON_TIMING === '1' ? new LiaisonTiming(line => console.info(line)) : undefined
    releases.push(() => { turnTools.reset(); toolVisibility.dispose() })
    let requestAudit: LiaisonToolStatus['requestAudit'] = 'unavailable'
    try {
      const off = ctx.on?.('llm/stream', (options, next) => {
        try { toolVisibility.observe(options) } catch { requestAudit = 'unavailable' }
        return nativeMemory.request(options, () => nativeExperience.request(options, next))
      }, {prepend: true})
      if (typeof off === 'function') { releases.push(off); requestAudit = 'available' }
    } catch { /* 旧宿主没有最终请求事件时，诊断明确显示不可用 */ }
    const offToolChanges = ctx.on?.('tools/change', () => toolVisibility.refresh())
    if (typeof offToolChanges === 'function') releases.push(offToolChanges)
    const offCreated = ctx.on?.('agent/created', ({ agent }) => { if (isLiaison(agent.id)) toolVisibility.attach(agent) })
    if (typeof offCreated === 'function') releases.push(offCreated)

    /**
     * 接口人的模型和思考深度：设置里指定了就用指定的，清空了就回到 DSH 的默认选择（含默认档位）。
     * 指定了模型但没指定档位时不带 reasoningEffort，由适配器用模型默认。只改这个会话，不动 profile 默认。
     */
    const applyModel = (agent: Agent) => {
      if (!agent.model) return
      const want = liaisonSelection(settings.get(), ctx.get('agentDefaultModel')?.currentSelection())
      try { applySelection(agent.model, want) } catch (error) {
        flag(`接口人没能换到模型 ${want?.provider}/${want?.model}${want?.reasoningEffort ? `（思考深度 ${want.reasoningEffort}）` : ''}：${String(error)}`)
      }
    }
    releases.push(settings.onChange((next, prev) => {
      if ((next.liaisonModel !== prev.liaisonModel || next.liaisonReasoningEffort !== prev.liaisonReasoningEffort) && hqAgent) applyModel(hqAgent)
    }))

    const openLiaison = async (sessionId: string, createMissing = false): Promise<Agent> => {
      if (!guarded) throw Error('接口人执行守卫未就绪，请检查 DSH 宿主。')
      let result = await ctx.sessionController.resolveAgent(sessionId)
      if ('error' in result) {
        if (!createMissing || result.error.code !== 'session/not-found') throw new Error(`接口人会话不可用：${result.error.code}`)
        hqWorkspace ??= (await ctx.workspaceRegistry.create(root, '第二大脑')).id
        await ctx.sessionController.create({ sessionId, workspaceId: hqWorkspace })
        result = await ctx.sessionController.resolveAgent(sessionId)
        if ('error' in result) throw new Error(`无法创建接口人会话：${result.error.code}`)
      }
      if (sessionId === hqSession() && titled !== sessionId) {
        // 每次启动设置一次标题：会话活跃后改名才可靠，重复设置无副作用。
        titled = sessionId
        const renamed = await ctx.sessionController.rename({ sessionId, title: '接口人' }).catch((e: unknown) => ({ error: e }))
        if (renamed && typeof renamed === 'object' && 'error' in renamed) ctx.logger.warn('接口人会话改名失败：%o', renamed)
      }
      const agent = result.agent
      if (sessionId === hqSession()) await liaisonFiles?.attach(agent)
      if (!briefed.has(agent)) {
        briefed.add(agent)
        try {
          // 换段后的新会话：交接内容接在设定后面，进系统提示（不占一轮对话，重启后也还在）
          const legacy = legacyHandoff(sessionId) ? liaisonRotationHistory(legacyOwnerEvents(),ownerOrigin).messages : []
          const handoff = legacy.length ? handoffText(earlier().at(-1)!,legacy,clock().now.replace('T',' ')) : handoffOf(sessionId)
          const prompt = handoff ? `${LIAISON_PROMPT}\n\n${handoff}` : LIAISON_PROMPT
          const system = agent.ctx?.systemPrompt
          const currentContext = () => {
            const ownerTurn = nativeExperience.ownedInput(agent.id) ?? nativeIntakeSource(agent.session?.snapshotEvents() ?? [])
            const origin = ownerTurn && superhub.ownerTurnOrigin(ownerTurn)
            const focus = workspaceStore.focus(origin?.context)
            const surface = liaisonSurfaceContext(origin?.context, workspaceStore.list(), {
              personName:historyRoutes.personName, today:clock().today, focus })
            nativeExperience.clear(agent.id)
            const inherited = ownerTurn ? nativeExperience.prompt(agent.id, {workspaceId: focus?.workspace.id, task: ownerTurn.text},
              {turnId: ownerTurn.requestId, sessionId: focus?.session?.id ?? agent.id, nativeSessionId: agent.id,
                executorId: 'liaison', orderId: focus?.order?.id}, agent.session?.snapshotEvents()) : ''
            // 只在主人这句话自己的回合里注入为它准备的记忆（排队中的下一句不会提前混进别的回合）。
            const memory = ownerTurn ? nativeMemory.prompt(agent.id, liaisonSourceId(ownerTurn.requestId)) : ''
            const nativeEvents = agent.session?.snapshotEvents() ?? []
            const boundary = ownerTurn ? nativeEvents.findLastIndex(event => nativeIntakeSource([event])?.requestId === ownerTurn.requestId) : -1
            const previous = workspaceHistory(agent.id)
            const orderContext = ownerTurn && !origin?.replySource ? liaisonOrderContext(workspaceStore, ownerTurn, outbox.recent(30),
              [...previous, ...boundary < 0 ? [] : nativeEvents.slice(0, boundary)], origin?.context, ownerOrigin, inputAttachments) : ''
            const ownerSources = ownerTurn ? workspaceTargetHistory(nativeEvents,ownerTurn,previous).earlier
              .filter(source => ownerOrigin(source)).map(source => ({id:source.requestId,text:source.text.slice(0,140)})) : []
            const sourceContext = ownerSources.length
              ? '〔最近经宿主验证的主人原话，可用于定位先前委托或材料〕' + JSON.stringify(ownerSources) : ''
            const reply = origin?.replySource && chat.replyInTurn(origin.replySource,agent.session?.snapshotEvents() ?? [])
            return [surface, inherited, memory, messageReplyContext(reply), orderContext, sourceContext].filter(Boolean).join('\n\n')
          }
          const dynamic = system?.context?.({name:'dsh-chief-liaison-turn',order:130,required:true,interpolate:false,text:currentContext})
          if (dynamic) releases.push(dynamic)
          const release = system?.section({ name: 'dsh-chief-liaison', order: 9000, interpolate: false, text: () => {
            const recent = recentTicketReplies(store.tickets(), [], 5).map(({ ticketId, title, at }) => ({ ticketId, title: title.slice(0, 120), at }))
            return [prompt, dynamic ? '' : currentContext(), recent.length ? `最近有主人补充的工单索引（仅供定位）：${JSON.stringify(recent)}。查询原话时用 chief_ticket view。` : ''].filter(Boolean).join('\n\n')
          } })
          if (release) releases.push(release)
          else flag('接口人设定没有生效：这个版本的 DSH 不支持按会话追加系统提示')
        } catch (error) { flag(`接口人设定没有生效：${String(error)}`) }
        toolVisibility.attach(agent)
        applyModel(agent)
      }
      if (sessionId === hqSession()) { hqAgent = agent; liaisonOpened() }
      return agent
    }
    const hq = () => openLiaison(hqSession(), !traces.binding)
    releases.push(() => { liaisonActive = false })
    let studioStore: ConnectorStudioStore | undefined
    let needsWait = (_key:string,_workspaceId:string,_orderId:string)=>true
    workspaceStore.waitAccess = (grant,binding)=>{
      const saved = schedules.get(binding.id), connector = saved?.connector
      if (!studioStore || !saved?.enabled || saved.by !== 'owner' || saved.since !== binding.since ||
        saved.content !== 'connector' || !connector || connector.scope !== brainScope || workspaceFingerprint(connector) !== grant) return false
      try {
        const tool = studioStore.scheduledTool(connector.connectorId,connector.tool)
        return tool.connection===connector.connection && tool.toolFingerprint===connector.toolFingerprint
      } catch { return false }
    }
    const ownerNotices = new LiaisonNotices(outbox, roomNotices, () => liaisonSeen.get(), ownerNoticeState, projectNotice)
    const chat = new LiaisonChat(ctx.sessionController, parts, hq,
      ownerNotices,
      eventId => inboxDispatchState(store, eventId),
      () => recentTicketReplies(store.tickets(), rooms.list()), (workspaceId,orderId) => workspaceStore.reference(workspaceId,'order',orderId),
      (receipts, options) => rooms.discussionResults(receipts, options),
      { service: inputAttachments, forRequest: source => superhub.ownerTurnOrigin(source)?.inputAttachments },
      async (requestId, text, delivery) => {
        const origin = superhub.ownerTurnOrigin({requestId,text}), context = origin?.context
        const agent = hqAgent
        if (!agent || delivery.admitted) return (await liaisonMemoryTurn(requestId, text, context)).register
        timing?.receive(requestId)
        const query = {workspaceId: workspaceStore.focus(context)?.workspace.id, task:text}
        const events = agent.session?.snapshotEvents() ?? []
        const lastSeq = events.at(-1)?.seq
        const needsFresh = (rows: readonly SessionEventLike[]) => nativeExperience.needsFreshHistory(rows,query) || liaisonMemoryStale(rows, agent.id)
        const restricted = needsFresh(events)
        const activeLines = restricted ? [] : chat.project(events).messages
        const recent = activeLines.length >= 2 ? activeLines : [...ownedLiaisonHistory(agent.id,events).messages, ...activeLines.filter(line => line.role !== 'you')]
        const homepage = context?.surface === 'today'
        const eligible = origin && (homepage || !origin.operation) && delivery.mode !== 'steer' && text.trim()
          && idleLiaison(agent) && traceBinding().segments.at(-1)?.startedBy !== requestId
        const trace = traces.activeTraceId
        const reply = origin?.replySource && !restricted ? chat.replyInTurn(origin.replySource,events)?.text : undefined
        const judge = () => judgeLiaisonSession(ctx.get('llm'), backgroundModel('quick')(), recent, text, reply)
        const recall = () => liaisonMemoryTurn(requestId, text, context, recent)
        const [choice, memory] = await Promise.all([
          eligible ? timing ? timing.measure('quick', judge, row => row.decision) : judge() : undefined,
          timing ? timing.measure('recall', recall, row => row.prepared.outcome) : recall(),
        ])
        await rotating
        if (!liaisonActive || traces.activeTraceId !== trace) throw liaisonEditError(409, '接口人对话已变更，请刷新后继续')
        if (choice?.readOnly) await superhub.limitLiaisonTurnToRead({requestId,text})
        if (agent.id !== hqSession()) return memory.register // An access recovery already moved this turn to its safe segment.
        const latest = agent.session?.snapshotEvents() ?? []
        const stable = latest.at(-1)?.seq === lastSeq
        const fresh = needsFresh(latest) || memory.prepared.optOut
          && (nativeMemory.historyRefs(latest, [handoffOf(agent.id)]) ?? [null]).length > 0
        if (homepage && choice?.decision === 'new' && stable) await rotateLiaison(agent, 'topic', requestId)
        if (fresh && agent.id === hqSession()) {
          await rotateLiaison(agent, 'access', requestId)
          if (agent.id === hqSession()) throw liaisonEditError(409, '原回合仍在收尾。请稍后继续，你的原话仍保留在主页。')
        }
        if (origin && !origin.replySource && !origin.inputAttachments?.length && stable && idleLiaison(agent)
          && hqSession() === agent.id && delivery.mode !== 'steer') turnTools.start(agent,requestId,text)
        return memory.register
      }, {
        traces, binding: traceBinding,
        waitRotation: async () => { await rotating },
        events: async sessionId => {
          const query = ctx.get('sessionQuery')
          if (!query) throw liaisonEditError(503, '当前 DSH 宿主无法读取原来的对话段')
          const snapshot = await query.observeSession(sessionId, {projectionMode:'none', signal:AbortSignal.timeout(10_000)})
          try { return snapshot.events.slice() } finally { snapshot[Symbol.dispose]() }
        },
        origin: source => superhub.ownerTurnOrigin(source),
        checkPrefix: (events, context, text) => {
          const workspaceId = workspaceStore.focus(context)?.workspace.id
          if (nativeExperience.needsFreshHistory(events,{workspaceId,task:text}) || nativeMemory.needsFreshHistory(events, liaisonMemoryReader())) {
            throw liaisonEditError(409, '这段历史包含已退出当前授权范围的经验或个人记忆，无法从此处继续')
          }
        },
        create: async sessionId => {
          hqWorkspace ??= (await ctx.workspaceRegistry.create(root, '第二大脑')).id
          await ctx.sessionController.create({ sessionId, workspaceId: hqWorkspace })
        },
        prepare: async (sessionId, sourceId, traceId) => {
          const handoff = handoffOf(sourceId)
          if (handoff) {
            if (nativeMemory.needsFreshHistory([], liaisonMemoryReader(), [handoff])) {
              throw liaisonEditError(409, '上一段交接中有已退出当前授权范围的个人记忆，无法从此处继续')
            }
            if (!existsSync(handoffFile(sessionId))) writeFileSync(handoffFile(sessionId), handoff, { mode:0o600 })
          }
          // Only the source segment's initial handoff predates every edit point in that segment.
          // A branch never inherits owner evidence from the later active segment or the abandoned suffix.
          const inherited = workspaceCarryEvents(savedWorkspaceHistory(sourceId), source => superhub.ownerTurnOrigin(source))
          if (inherited.length) writeFileSync(workspaceHandoff(sessionId), JSON.stringify({traceId, events:inherited}), {mode:0o600})
          const child = await openLiaison(sessionId)
          if (hasRawConnectorHistory(child.session?.toolHistory?.())) {
            throw liaisonEditError(409, '这段原生对话包含已退出当前授权范围的连接器上下文，无法从此处继续')
          }
          return child
        },
        deliver: async (edit, agent, send) => {
          const receipt = await superhub.submit({ scope: brainScope, requestId: edit.messageId, text: edit.request.text, context: edit.context },
            { channel: 'chat', sessionId: baseId(), chatMode: 'queue', inputAttachments: edit.attachments, readOnly: edit.readOnly })
          // 改稿：旧那句的来源作废（只靠它的记忆停用），新版本被接口人接收后按新原话登记。
          if (edit.originalRequestId) {
            try { personalMemory.supersedeOwnerSource(liaisonSourceId(edit.originalRequestId)) } catch (error) { memoryFailure(error) }
          }
          const text = receipt.source.text
          const recent = chat.project(agent.session?.snapshotEvents() ?? []).messages
          const [memory, choice] = await Promise.all([
            liaisonMemoryTurn(edit.messageId, text, edit.context),
            edit.phase === 'ready' && !edit.readOnly && text.trim()
              ? judgeLiaisonSession(ctx.get('llm'), backgroundModel('quick')(), recent, text) : undefined,
          ])
          if (choice?.readOnly) await superhub.limitLiaisonTurnToRead({requestId:edit.messageId,text})
          await superhub.deliver(receipt.id, receipt.items[0]!.id, text, edit.messageId, send)
          memory.register()
        },
        assertCurrent: () => {
          if (!liaisonActive || settings.get().brain && settings.get().brain !== root) {
            throw liaisonEditError(409, '第二大脑已切换，请刷新接口人对话')
          }
        },
      }, (workspaceId, sessionId) => workspaceStore.reference(workspaceId, 'session', sessionId), key => ownerNotices.get(key))

    /** Recipient authorization uses the memory references, without resetting the owner's session on refusal. */
    const liaisonMemoryTouched = (agentId: string) => {
      if (!isLiaison(agentId)) return false
      const agent = hqAgent?.id === agentId ? hqAgent : ctx.agents?.get?.(agentId) as unknown as Agent | undefined
      const refs = nativeMemory.historyRefs(agent?.session?.snapshotEvents() ?? [], [handoffOf(agentId)])
      return nativeMemory.touched('liaison') || refs === undefined || refs.length > 0
    }
    /**
     * ④：接口人这一轮和这段上下文（含换段交接）里用过的个人记忆版本：本轮召回送进去的、历史里留着的、chief_memory 读到的。
     * 只读，不触发换段。标记行坏了返回 undefined（按“含未知记忆”处理，转交照 ② 拒绝）。
     */
    const liaisonMemoryRefs = (agentId: string): MemoryRef[] | undefined => {
      if (!isLiaison(agentId)) return undefined
      const agent = hqAgent?.id === agentId ? hqAgent : ctx.agents?.get?.(agentId) as unknown as Agent | undefined
      const events = agent?.session?.snapshotEvents() ?? []
      const history = nativeMemory.historyRefs(events, [handoffOf(agentId)])
      if (history === undefined) return undefined
      const source = nativeIntakeSource(events)
      const current = nativeMemory.touched('liaison') ? nativeMemory.current('liaison')?.refs ?? [] : []
      let turn: MemoryRef[] = []
      try { turn = source ? personalMemory.turnRefs(liaisonSourceId(source.requestId)) : [] } catch { return undefined }
      return mergeMemoryRefs(history, current, turn)
    }
    const idleLiaison = (agent: Agent) => liaisonActive && agent.id === hqSession() && agent.status !== 'running'
      && !rotating && !chat.sending() && !chat.editingHistory()
      && (agent.inbox?.nextTurn.length ?? 0) + (agent.inbox?.nextStep.length ?? 0) === 0
    const ownedLiaisonHistory = (id: string, events: readonly SessionEventLike[]) => liaisonRotationHistory(
      [...workspaceHistory(id), ...events], ownerOrigin)

    const rotateLiaison = async (agent: Agent, reason: 'topic' | 'access', requestId?: string) => {
      if (!idleLiaison(agent)) return
      const previous = agent.id, next = nextPartId(previous), trace = traces.activeTraceId
      const events = agent.session?.snapshotEvents() ?? []
      const lastSeq = events.at(-1)?.seq
      const bound = traceBinding()
      const offset = parts.offset()
      const carry = reason === 'access' ? ownedLiaisonHistory(previous, events) : {messages: [], events: []}
      rotating = (async () => {
        mkdirSync(liaisonDir, { recursive:true, mode:0o700 })
        writeFileSync(handoffFile(next), carry.messages.length
          ? handoffText(previous,carry.messages,clock().now.replace('T',' ')) : '', {mode:0o600})
        writeFileSync(workspaceHandoff(next),JSON.stringify({traceId:trace,events:carry.events}),{mode:0o600})

        hqWorkspace ??= (await ctx.workspaceRegistry.create(root,'第二大脑')).id
        const created = await ctx.sessionController.create({sessionId:next,workspaceId:hqWorkspace})
        if (created && typeof created === 'object' && 'sessionId' in created && created.sessionId !== next) {
          throw Error('DSH 返回了不同的接口人会话')
        }
        // A native (non-web) turn may have arrived while the blank session was being created.
        if (!liaisonActive || hqSession() !== previous || traces.activeTraceId !== trace || agent.status === 'running'
          || agent.session?.snapshotEvents().at(-1)?.seq !== lastSeq) return
        for (const event of carry.events) {
          const source = nativeIntakeSource([event])
          const files = source && ownerOrigin(source)?.inputAttachments
          if (files?.length) {
            try { inputAttachments.allowRead(next,files) }
            catch (error) { ctx.logger.warn('接口人恢复原话附件失败：%s',chatAttachmentError(error)) }
          }
        }
        const messages = chat.project(events).messages
        const startedBy = requestId ?? (!nativeIntakeSource(events) ? bound.segments.at(-1)?.startedBy : undefined)
        traces.rotate({
          archived:mergeHistory(bound.archived,messages.map(message => offsetSpeech(message,offset)),LIAISON_HISTORY_MAX),
          segments:[...bound.segments,{id:next,offset:offset + PART_SEQ,...startedBy && {startedBy},
            ...reason === 'access' && {accessRecovery:true}}],
        })
        connectorCleanRotation = false
        await hq()
        await ctx.sessionController.rename({sessionId:previous,title:`接口人（第 ${earlier().length} 段，已归档）`}).catch(() => undefined)
        log(`接口人对话换段：${previous} → ${next}（${reason === 'topic' ? '快速判断选择新任务' : '恢复当前授权范围'}）`)
      })().finally(() => { rotating = undefined })
      await rotating
    }

    /** DSH handles ordinary context compaction. Outside an owner turn only access changes require a new segment. */
    const cutter = new SteerCutter(() => hqAgent)
    let accessCheck: ReturnType<typeof setTimeout> | undefined
    const needsAccessRecovery = (agent: Agent) => connectorCleanRotation || hasRawConnectorHistory(agent.session?.toolHistory?.())
      || liaisonMemoryStale(agent.session?.snapshotEvents() ?? [], agent.id)
    const recoverAccess = () => {
      const agent = hqAgent
      if (agent && needsAccessRecovery(agent)) void rotateLiaison(agent,'access').catch(e => flag(`接口人恢复授权范围失败：${String(e)}`))
    }
    const offEvents = ctx.on?.('session/event', (session, event) => {
      if (event.type === 'turn/end') { nativeExperience.finishTurn(session.id); nativeMemory.finishTurn(session.id) }
      if (session.id !== hqSession()) return
      if (event.type === 'turn/end') turnTools.reset()
      if (event.type === 'user/message' || event.type === 'agent/inbox/spliced') {
        const input = nativeIntakeSource([event])
        // Queue bookkeeping and host-injected context are not a change of owner request.
        if (input) {
          turnTools.observe(input.requestId)
          timing?.admit(input.requestId)
        }
      }
      timing?.observe(event)
      cutter.observe(event)
      if (event.type === 'turn/end' && hqAgent && needsAccessRecovery(hqAgent)) {
        clearTimeout(accessCheck)
        accessCheck = setTimeout(recoverAccess, 2_000)
      }
    })
    if (typeof offEvents === 'function') releases.push(offEvents)
    else ctx.logger.warn('收不到会话事件：主人插话要等接口人这一步做完')
    releases.push(personalMemory.onChange(recoverAccess))
    releases.push(settings.onChange((next, prev) => { if (next.personalMemory !== prev.personalMemory) recoverAccess() }))
    releases.push(() => clearTimeout(accessCheck))

    /**
     * 工坊会话：改第二大脑以外的仓库（rules.yaml 的 workspaces）时用作子代理的父会话。
     * 子代理的文件沙箱跟随父会话的工作区，接口人会话只能写第二大脑。每个工作区一个，会话 id 固定。
     */
    const workshops = new Map<string, Promise<Agent>>()
    const workshop = (dir: string): Promise<Agent> => {
      const cached = workshops.get(dir)
      if (cached) return cached
      const sessionId = `chief-workshop-${createHash('sha256').update(dir).digest('hex').slice(0, 10)}`
      const made = (async () => {
        let result = await ctx.sessionController.resolveAgent(sessionId)
        if ('error' in result) {
          const workspace = await ctx.workspaceRegistry.create(dir)
          await ctx.sessionController.create({ sessionId, workspaceId: workspace.id })
          await ctx.sessionController.rename({ sessionId, title: `工坊 · ${dir.split('/').at(-1)}` }).catch(() => undefined)
          result = await ctx.sessionController.resolveAgent(sessionId)
          if ('error' in result) throw new Error(`无法创建工坊会话：${result.error.code}`)
        }
        return result.agent
      })()
      made.catch(() => workshops.delete(dir))
      workshops.set(dir, made)
      return made
    }
    /** 工单目录用工单桌（executors.ts 的 ticketDesk）；工作目录在哪个允许的工作区里，就用那个工坊；否则（第二大脑）用接口人会话。 */
    const desk = ticketDesk(ctx, join(root, 'work'), hq)
    const parentFor: ParentFor = async cwd => {
      if (desk.owns(cwd)) return desk.open(cwd)
      const dir = brain.workspaces().find(w => cwd === w || cwd.startsWith(`${w}/`))
      return dir ? workshop(dir) : hq()
    }
    const executors = new DshExecutors(ctx, parentFor, !!opts.codex)

    // ───────────── 开发模式：界面修改的部署 ─────────────
    const deployLog = join(chiefHome, 'deploys.jsonl')
    let deploying = false
    /**
     * 在独立进程里部署：部署会热重载本插件，所以不能在插件进程的生命周期里等它。
     * 结果写进 $DSH_HOME/chief/deploys.jsonl，下一轮检查时变成提醒。
     */
    const startDeploy = (args: string[], ticketId?: string) => {
      if (!dev) throw new Error('只有从 git 源码安装时才能改源码')
      if (!opts.patchPath) throw new Error('不知道当前 profile 在哪里，没法热重载')
      if (deploying) throw new Error('上一次部署还没结束')
      deploying = true
      const id = String(Date.now())
      mkdirSync(chiefHome, { recursive: true, mode: 0o700 })
      const out = openSync(join(chiefHome, `deploy-${id}.log`), 'a')
      const child = spawn(process.execPath, [join(pluginRoot, 'scripts', 'deploy.mjs'), ...args, '--log', deployLog, '--patch', opts.patchPath, '--home', chiefHome, ...ticketId ? ['--ticket', ticketId] : []],
        { cwd: pluginRoot, detached: true, stdio: ['ignore', out, out], env: { ...process.env, CHIEF_DEPLOY_ID: id } })
      child.on('exit', () => { deploying = false })
      child.unref()
    }
    const deploys = () => existsSync(deployLog) ? readFileSync(deployLog, 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as { id: string; ticket?: string; ok: boolean; title: string; detail: string; at: string }] } catch { return [] } }) : []

    let intake: SuperhubIntake | undefined
    const sourceTicket = (ticket: Ticket) => dev && ticket.superhub && ticket.staff === UI_STAFF && ticket.workspace === pluginRoot
    const uiProofPath = (id: string) => `work/${id}/${UI_SOURCE_PROOF_FILENAME}`
    const approvedUiDigest = (ticket: Ticket, assignment: Assignment): string => {
      const evidence = assignment.verification?.criteria?.flatMap(criterion => criterion.status === 'pass' ? criterion.evidence : [])
        .find(ref => ref.kind === 'delivery' && ref.path === uiProofPath(ticket.id))
      if (!evidence || evidence.kind !== 'delivery') throw Error('请核验本次界面改动的源代码快照')
      const saved = brain.deliveryEvidence(ticket.id, evidence)
      const current = captureUiSource(pluginRoot)
      if (!current.paths.length || current.proof !== saved) throw Error('界面源代码已变化，请重新生成并核验交付快照')
      return current.digest
    }
    brain.hostOutputs = id => {
      const ticket = store.ticket(id)
      if (!ticket || !sourceTicket(ticket)) return []
      try {
        const snapshot = captureUiSource(pluginRoot)
        if (!snapshot.paths.length) return []
        if (realpathSync(brain.workdir(id)) !== join(realpathSync(root), 'work', id)) throw Error('无法确认工单目录')
        const file = join(root, uiProofPath(id)), temp = `${file}.${randomUUID()}.tmp`
        writeFileSync(temp, snapshot.proof, { mode: 0o600, flag: 'wx' })
        renameSync(temp, file)
        return [uiProofPath(id)]
      } catch (error) {
        log(`${id} 界面源代码快照采集失败：${(error as Error).message}`)
        return []
      }
    }
    const engine = new Engine(store, brain, executors, remote, {
      brainScope,
      canStartSuperhub: auth => intake?.allowsCommand(auth) === true,
      checkSuperhubAcceptance: (ticket, assignment) => {
        if (!sourceTicket(ticket)) return
        try { approvedUiDigest(ticket, assignment) } catch (error) { return (error as Error).message }
      },
      onEnded: ticket => {
        // 界面师的工单核验通过：自动部署（只在开发模式下）。
        if (dev && ticket.staff === UI_STAFF && ticket.ended?.outcome === 'done' && (!ticket.superhub || ticket.superhub.ownerAcceptance?.kind === 'accepted')) {
          try {
            const args = [ticket.title]
            if (ticket.superhub) {
              const assignment = latestAssignment(ticket)
              if (!assignment || !sourceTicket(ticket)) throw Error('缺少已核验的界面源代码工作区')
              args.push('--source-digest', approvedUiDigest(ticket, assignment))
            }
            startDeploy(args, ticket.id)
          } catch (e) { ctx.logger.warn('自动部署没有开始：%s', String(e)) }
        }
      },
      concurrency,
      timeZone,
      log,
    })
    const superhub = new SuperhubIntake({ root, chiefHome, brainScope, engine, hasGoal: id => !!goals.get(id),
      staff: () => brain.staff(), uiWorkspace: dev ? pluginRoot : undefined,
      // SuperHub 交办与补充原话：作为主人的消息交给接口人理解（与网页对话同一个入口）。
      liaison: (text, requestId, refs) => chat.say(text, 'auto', undefined, requestId, refs),
      uiCanBegin: () => {
        if (deploying || store.tickets().some(ticket => !ticket.ended && sourceTicket(ticket))) throw Error('已有界面工单或部署在办，请先处理那个工作区')
        if (captureUiSource(pluginRoot).paths.length) throw Error('工作区有尚未归属的界面改动，请先处理这些改动再交办')
      } })
    intake = superhub
    const trace = createSuperhubTrace(ctx, engine, brainScope, {
      storage: join(chiefHome, brainScope, 'superhub-trace.jsonl'), brainRoot: root, staff: () => brain.staff(), log,
    })
    executors.observeExecution = trace.observeExecution
    releases.push(() => trace.dispose())
    /**
     * 提醒发出之后事情会变：每次显示时对照工单的现状，处理过的标上现在的状态（页面上变暗），
     * 不然"等你验收"的提醒在验收后还原样挂着。
     */
    const OUTCOME_LABEL: Record<string, string> = { done: '已完成', stopped: '已停止', dropped: '已放弃', failed: '失败了' }
    const APPROVAL_LABEL: Record<string, string> = { 'allowed-once': '已允许本次', rejected: '已拒绝', expired: '已过期', cancelled: '已撤回' }
    /** Live command approvals are created after the chat; until then nothing is pending. */
    let approvalPending = (_id: string) => false
    /** Coding-session approvals answered through the command gate (pending, a decision, or unknown after a restart). */
    let workspaceApproval = (_id: string): string | undefined => undefined
    const WORKSPACE_APPROVAL_LABEL: Record<string, string> = { allowed: '已允许本次', rejected: '已拒绝', expired: '已过期' }
    function roomNotices() {
      return rooms.ownerActions().filter(action => !action.ticketId).map(action => ({
        key: roomActionKey(action), at: action.at, readAt: action.readAt ?? null, legacySeen: action.readAt === undefined,
        text: `「${action.roomTitle}」${action.text}`, roomId: action.roomId,
        status: action.answered ? '已回答' : action.kind === 'question' ? '待回答' : '待提交工单', done: action.answered === true,
      }))
    }
    function orderRemoved(notice: Notice) {
      if (!notice.order) return false
      const { workspaceId, orderId } = notice.order
      const order = workspaceStore.reference(workspaceId, 'order', orderId)
      return !!(order?.deletedAt || order?.sessionId && workspaceStore.deletedReason(workspaceId, order.sessionId, orderId))
    }
    function connectorAccess(notice: Notice) {
      const studio = studioStore
      return connectorNoticeAccess(notice, brainScope, id => schedules.get(id), studio && (id => studio.approvedConnector(id)?.mcp?.connection))
    }
    function retireRevoked() {
      outbox.retire(row => connectorAccess(row) === 'revoked')
    }
    function ownerNoticeState(notice: Notice) {
      if (connectorAccess(notice) !== 'visible') return
      if (notice.order && (orderRemoved(notice) || !workspaceStore.reference(notice.order.workspaceId, 'order', notice.order.orderId))) return
      if (/^workspace-(?:stalled|acceptance):/.test(notice.key)) {
        try {
          if (!currentOrderReminder(workspaceStore,notice)) return {done:true,status:'工单或授权已更新'}
        } catch { return {done:true,status:'工单已不可用'} }
      }
      const ticket = notice.ticketId ? store.ticket(notice.ticketId) : undefined
      if (ticket?.superhub && ticket.superhub.brainScope !== brainScope) return
      // A schedule's label is descriptive only. Badge polls never need its body or settings.
      return notice.key.startsWith('schedule:') ? {} : noticeState(notice.key, notice.ticketId, notice.order)
    }
    function readNotices(keys: string[]) {
      const questions = new Map(roomNotices().map(n => [n.key, n]))
      const now = new Date().toISOString()
      const receipts = keys.flatMap(key => {
        const notice = questions.get(key) ?? ownerNotices.get(key)
        return notice ? [{ key, readAt: notice.readAt ?? now }] : []
      })
      const allowed = new Set(receipts.map(n => n.key))
      rooms.markRead(allowed, now)
      for (const key of questions.keys()) allowed.delete(key)
      outbox.markRead(allowed, now)
      return receipts
    }
    function projectNotice(stored: Notice, state: {status?: string; done?: boolean}) {
      const notice = outbox.forOwner(stored)
      const ticket = notice.ticketId ? store.ticket(notice.ticketId) : undefined
      // Older decision receipts did not persist a document target. Bind them to their original round.
      const reviewRound = /^need:[^:]+:you\/review:(\d+)$/.exec(notice.key)?.[1]
      const original = ticket && (notice.assignmentId ? ticket.assignments.find(row => row.id === notice.assignmentId)
        : reviewRound ? ticket.assignments[Number(reviewRound) - 1] : undefined)
      const delivery = ticket && (notice.delivery ? noticeDelivery(root, ticket, notice)
        : original ? resultDelivery(root, ticket, original) : undefined)
      const order = notice.order
      return { key: notice.key, at: notice.at, readAt: notice.readAt ?? null, legacySeen: notice.readAt === undefined, text: notice.text, ...notice.ticketId ? { ticketId: notice.ticketId } : {},
        ...notice.kind ? { kind: notice.kind } : {}, ...delivery ? { delivery } : {}, ...order ? { order } : {},
        ...notice.delivery && !delivery ? { deliveryUnavailable: true } : {}, ...notice.schedule ? { schedule: notice.schedule } : {},
        ...notice.key.startsWith('schedule:') ? noticeState(notice.key) : state }
    }
    function noticeState(key: string, ticketId?: string, order?: Notice['order']): { status?: string; done?: boolean } {
      if (key.startsWith('schedule:')) {
        // The reminder itself stays unread until seen; its line only says what became of the schedule since.
        const current = schedules.get(key.split(':')[1] ?? '')
        if (!current) return { status: '这条定时安排已删除' }
        if (current.at && current.lastRun?.slot === current.at) return { status: '一次性安排，已完成' }
        return current.enabled ? {} : { status: '已停用' }
      }
      if (key.startsWith('workspace-wait:') && order) return needsWait(key,order.workspaceId,order.orderId)
        ? {status:'待跟进'} : {status:'已解决',done:true}
      if (key.startsWith('workspace-question:')) {
        return workspaceStore.ownerAction(key.slice('workspace-question:'.length)) ? {} : {status:'已处理',done:true}
      }
      if (key.startsWith('workspace-approval:')) {
        const status = workspaceApproval(key.split(':').at(-1) ?? '')
        return status === 'pending' ? {} : { status: status ? WORKSPACE_APPROVAL_LABEL[status] ?? '已处理' : '已结束', done: true }
      }
      if (key.startsWith('workspace-acceptance:') && order) {
        // Waiting for the owner until the owner answers, the order moves on to a newer verdict, or it ends.
        const turnId = key.slice(('workspace-acceptance:'+order.orderId+':').length)
        let current: ReturnType<typeof workspaceStore.delegation> | undefined
        try { current = workspaceStore.delegation(order.workspaceId, order.orderId) } catch { return { status: '工单已不可用', done: true } }
        if (orderEnded(current)) return { status: current.status === 'done' ? '工单已完成' : '工单已关闭', done: true }
        return current.acceptance?.awaitingOwner && current.acceptance.turnId === turnId ? {} : { status: '已处理', done: true }
      }
      if (key.startsWith('workspace-stalled:') && order) {
        let current: ReturnType<typeof workspaceStore.delegation> | undefined
        try { current = workspaceStore.delegation(order.workspaceId, order.orderId) } catch { return { status: '工单已不可用', done: true } }
        if (orderEnded(current)) return { status: current.status === 'done' ? '工单已完成' : '工单已关闭', done: true }
        return {}
      }
      if (key.startsWith('approval:') && ticketId) {
        const id = key.split(':')[2] ?? ''
        if (approvalPending(id)) return {} // 还在等你决定
        const settled = store.ticket(ticketId)?.assignments.flatMap(row => row.commandApprovals ?? []).filter(row => row.id === id && row.status !== 'requested').at(-1)
        return { status: settled ? APPROVAL_LABEL[settled.status] ?? '已处理' : '已结束', done: true }
      }
      if (key.startsWith('result:') && ticketId) {
        const view = engine.ticketView(ticketId)
        return { status: view?.ticket.ended ? view.ticket.ended.outcome === 'done' ? '已办结' : OUTCOME_LABEL[view.ticket.ended.outcome]
          : view ? `已有结果 · 当前${stageLabel(view.stage)}` : '工作记录暂不可读', done: true }
      }
      if (key.startsWith('need:') && ticketId) {
        const [, , stage, rounds] = key.split(':')
        const view = engine.views().find(v => v.ticket.id === ticketId)
        if (!view) return {}
        const t = view.ticket
        if (t.ended) {
          const applied = engine.views().some(v => v.ticket.title === `执行提案 ${t.id}`)
          const label = t.ended.outcome === 'done' && stage === 'you/review' ? (applied ? '已验收并执行' : '已验收') : t.ended.outcome === 'done' && stage === 'you/approve' ? '已批准，已完成' : OUTCOME_LABEL[t.ended.outcome] ?? '已结束'
          return { status: label, done: true }
        }
        if (view.stage === stage && String(t.assignments.length) === rounds) return {} // 还在等你
        if (view.stage === stage) return { status: stage === 'you/review' ? '改过一版，又在等你验收' : `现在：${stageLabel(view.stage)}`, done: true }
        if (view.stage.startsWith('you/')) return { status: `现在：${stageLabel(view.stage)}`, done: true }
        return { status: stage === 'you/approve' ? '已批准，处理中' : stage === 'you/review' ? '已退回修改，处理中' : stage === 'you/answer' ? '已回答，处理中' : '处理中', done: true }
      }
      if (key.startsWith('stuck:')) {
        const kind = store.disposition(key.slice('stuck:'.length))?.kind
        return kind && kind !== 'unavailable' ? { status: '已处理', done: true } : {}
      }
      if (key.startsWith('morning:')) return key.slice('morning:'.length) === clock().today ? {} : { done: true }
      if (key.startsWith('deploy:')) return { done: true }
      return {}
    }
    const offResultNotices = engine.onTicketSaved(ticket => {
      try { enqueueResultNotice(outbox, root, brainScope, ticket) }
      catch (error) { ctx.logger.warn('记录工作结果提醒失败：%s', String(error)) }
    })
    if (offResultNotices) releases.push(offResultNotices)
    const available = (executor: string) => executors.available(executor)
    const lookup = {
      info: (id: string) => {
        const deskCreator = desk.creatorOf(id)
        if (deskCreator) return {subagent:true,parent:deskCreator}
        const header = ctx.agents.get(id)?.session.header
        return header ? { subagent: header.origin === 'subagent', ...header.parentSession ? { parent: header.parentSession } : {} } : undefined
      },
    }

    /** 事件来源一览。前几个是固定的；后面是花名册驱动的来源，可以调档（rules.yaml 的 sources）。 */
    const ROSTER_SOURCES = [
      { id: 'meeting-prep', name: '会议临近', what: '登记过的会议开始前 12 小时，让谋士写准备材料', fallback: 'auto' },
      { id: 'commitment-due', name: '承诺逾期', what: '别人答应你的事过了约定日期，让谋士起草催办（不发送）', fallback: 'auto' },
      { id: 'stale-contact', name: '该联系了', what: '影响力高的人超过 14 天没联系，建议一个联系的由头', fallback: 'observe' },
    ] as const
    const modeOf = (id: typeof ROSTER_SOURCES[number]['id']) => brain.sourceMode(id, ROSTER_SOURCES.find(s => s.id === id)!.fallback)
    const sources = () => [
      { id: 'inbox', name: '你的交办', what: '你对接口人说的、在台面上点的', mode: 'auto' as const, fixed: true },
      { id: 'remote', name: '工作电脑回传', what: '外务在工作电脑上办完的事', mode: 'auto' as const, fixed: true },
      ...ROSTER_SOURCES.map(s => ({ id: s.id, name: s.name, what: s.what, mode: modeOf(s.id), fixed: false })),
    ]
    let roomGuardInstalled = false
    /** 幕僚没写模型时各执行器的默认（chief_staff list 与讨论成员身份共用）。 */
    const modelDefaults = (): ModelDefaults => {
      let liaison
      try { liaison = liaisonSelection(settings.get(), ctx.get('agentDefaultModel')?.currentSelection()) } catch { liaison = undefined }
      return { ...liaison ? { liaison } : {}, liaisonPinned: !!settings.get().liaisonModel, ...opts.codex?.model ? { codexModel: opts.codex.model } : {} }
    }
    const rooms = new NativeRooms(ctx, root, () => brain.staff(), () => roomGuardInstalled, {
      links: () => {
        const links = new Map<string, string[]>()
        for (const ticket of store.tickets()) for (const eventId of ticket.events) {
          const room = store.event(eventId)?.meta?.room_id
          if (typeof room !== 'string') continue
          const ids = links.get(room) ?? []
          if (!ids.includes(ticket.id)) ids.push(ticket.id)
          links.set(room, ids)
        }
        return links
      },
      thread: id => ticketThread(engine, brain, id),
      executionTicket: (roomId, source) => store.tickets().find(ticket => {
        const meta = store.event(ticket.mandate.eventId)?.meta
        return (meta?.channel === 'room-review' || meta?.channel === 'superhub') && meta.room_id === roomId && meta.room_source === source
      })?.id,
    }, modelDefaults, staffStore, nativeExperience, (id, orderId) => {
      if (workspaceArchived(workspaceStore.workspace(id))) return false
      if (!orderId) return true
      const order = workspaceStore.reference(id, 'order', orderId)
      return !!order?.sessionId && !workspaceStore.deletedReason(id, order.sessionId, orderId) && order.status !== 'done' && order.status !== 'closed'
    }, () => outbox.recipientKey())
    const offRoomCreated = ctx.on?.('agent/created', ({ agent }) => rooms.attachContext(agent))
    if (offRoomCreated) releases.push(offRoomCreated)
    const offNativeExperience = ctx.on?.('agent/pre-step', async ({agent}, next) => {
      if (!rooms.canStep(agent)) return { kind: 'reject' }
      const selected = isLiaison(agent.id) || !!rooms.roomIdForAgent(agent)
      const decision = await next()
      if (!rooms.canStep(agent)) return { kind: 'reject' }
      if (decision.kind === 'enter' && agent.id !== hqSession() && traces.nativeIds().has(agent.id)
        && decision.messages.some(message => message.source?.kind === 'user')) return { kind: 'reject' }
      return selected ? nativeExperience.step(agent.id, decision, !agent.ctx?.systemPrompt?.context) : decision
    })
    if (offNativeExperience) releases.push(offNativeExperience)
    const connectors = new Connectors(join(chiefHome, createHash('sha256').update(root).digest('hex').slice(0, 20), 'connectors'))
    releases.push(() => rooms.dispose())
    const requestRoomExecution = roomExecution({ rooms, superhub, engine, ticket: id => store.ticket(id), outbox,
      available: executor => executors.available(executor, true) })
    // Let DSH resolve aliases and nested names. A blocked recipient must not receive the payload at all.
    const offRoomSend = ctx.on?.('tools/pre-execute', async (call, next) => {
      if (call.name !== 'send_message' || !call.agent || !rooms.containsAgent(call.agent.id)) return next()
      const target = (call.arguments as { agent?: unknown })?.agent
      if (typeof target !== 'string' || !ctx.subagents.resolveName) return next()
      const id = await ctx.subagents.resolveName(call.agent, target, call.signal)
      if (rooms.isRevoked(id) || rooms.isCheck(id)) return { kind: 'deny', reason: '此会话已撤权或仅用于独立核查' }
      return next()
    })
    if (offRoomSend) releases.push(offRoomSend)
    const roomGuard = ctx.tools.guard?.(execution => {
      const id = execution.agent?.id
      if (id && (rooms.isRevoked(id) || rooms.isCheck(id))) return '该会话无权使用讨论工具'
      if (!id || !rooms.containsAgent(id)) return undefined
      const candidate = ctx.agents.get(id) as Agent | undefined
      const membership = candidate && rooms.membership(candidate)
      if (!membership || !rooms.team.permits(id, membership.root)) return '原生讨论身份已失效，请由主人重新授权。'
      const args = execution.arguments as { name?: string; provider?: unknown; cwd?: unknown; agent_preset?: unknown; model?: unknown; reasoning_effort?: unknown } | undefined
      const spawn = execution.name === rooms.delegationTool
      const externalSpawn = spawn && ['codex', 'claude-code'].includes(String(args?.provider ?? ''))
      // Codex、Claude Code、远程幕僚只能经工单在自己的执行器上运行：讨论成员不能以他的名字冒充。
      const impersonated = spawn ? staffForMember(brain.staff(), String(args?.name ?? '')) : undefined
      if (impersonated && executorOnly(impersonated)) {
        return `${impersonated.name}（${impersonated.id}）的执行器是 ${impersonated.executor}，只能经工单在那个执行器上运行，讨论成员不能代他回答，未拉起。请在讨论里如实说明他的配置（执行器 ${impersonated.executor}${impersonated.model ? `，模型 ${impersonated.model}` : ''}）；主人要他本人回答时，用 chief_room_note 的 request_execution 交给他一张只读工单。`
      }
      if (spawn && rooms.team.usesSubagents) {
        if (membership.role !== 'lead') return '请由讨论接口人邀请新成员。已有成员可用 send_message 协作。'
        if (args?.name && rooms.team.keepsLegacyName(membership.root, args.name)) return '这位幕僚已经在讨论里。请用 chief_room_note read 查其原生会话标识，通过 send_message 继续会话。'
        if (args && [args.cwd, args.agent_preset, args.model, args.reasoning_effort, args.provider].some(value => value !== undefined)) return '讨论成员沿用当前讨论的目录、工具和幕僚卡模型。请填写 name、description 和 prompt。'
      }
      if (rooms.allowsTool(execution.name) && !externalSpawn) return undefined
      if (execution.callId && (externalSpawn || ROOM_EXECUTION_TOOLS.has(execution.name))) {
        const action = rooms.executionBlocked(membership.roomId, membership.root)
        const detail = action.ticketId ? `已关联正式工单 ${action.ticketId}，请查看该工单状态。` : '已在接口人私聊和等你决定登记待办。请让讨论接口人用 chief_room_note request_execution 提交正式工单，等待主人批准。'
        return `本讨论仅开放原生团队协作、公开检索、获准连接器，以及只读的 chief_ticket（view）、chief_brief、chief_lookup。${detail}`
      }
      return '本讨论仅开放原生团队协作、公开检索、获准连接器，以及只读的 chief_ticket（view）、chief_brief、chief_lookup。实际执行需经主人授权工单。'
    })
    if (roomGuard) { roomGuardInstalled = true; releases.push(roomGuard) }
    else engine.report('幕僚室的调用守卫未启用，请修复后再创建讨论')
    const approvalTarget = (binding: { ticketId: string; assignmentId: string }, codex = false) => {
      const ticket = store.ticket(binding.ticketId)
      const assignment = ticket && latestAssignment(ticket)
      if (!ticket || ticket.ended || assignment?.id !== binding.assignmentId || assignment.state !== 'running' || assignment.executor === 'remote') return
      if (codex && (assignment.executor !== 'codex' || ctx.get('approval')?.config.policy === 'never')) return
      return { ticket: ticket.id, assignmentId: assignment.id, title: ticket.title, staff: assignment.role?.name ?? assignment.staff, staffId: assignment.staff, consolidation: !!ticket.executionPlan }
    }
    const approvals = commandApprovals(ctx, agentId => {
      const binding = executors.binding(agentId)
      if (binding?.canAsk && !executors.readOnly(agentId)) return approvalTarget(binding)
    }, {
      timeoutMinutes: opts.approvalTimeoutMinutes,
      // Ask the owner where they already look: the liaison reminders and the optional push channel.
      onRequest: row => {
        const {key,text}=approvalNotice(row)
        const orderId=row.workspace?.orderId
        outbox.enqueue(key,text,new Date(),row.workspace ? undefined : row.ticket,{
          expiresAt:row.expiresAt,
          ...row.workspace && orderId && {order:{workspaceId:row.workspace.workspaceId,orderId}},
          ...!row.workspace && row.assignmentId && {assignmentId:row.assignmentId},
        })
      },
      audit: (binding, id, status, detail) => {
        void engine.recordCommandApproval(binding, id, status, detail).catch(error => ctx.logger.warn('工单 %s 的命令审批记录写入失败：%s', binding.ticketId, String(error)))
      },
    })
    approvalPending = id => approvals.list().some(row => row.id === id)
    releases.push(approvals.dispose)
    const bundledHook = fileURLToPath(new URL('./coding-gate-hook.js', import.meta.url))
    const gate = new CodingGate({ scope: brainScope, socketDir: join(chiefHome, 'run'), approvals, logger: ctx.logger,
      hookScript: existsSync(bundledHook) ? bundledHook : join(pluginRoot, 'lib', 'coding-gate-hook.js'),
      executionRefusal: ({workspaceId, sessionId, orderId, traceId}) => {
        try {
          const deleted = workspaceStore.deletedReason(workspaceId, sessionId, orderId)
          if (deleted) return deleted
          workspaceStore.assertActiveTrace({workspaceId, id: sessionId}, traceId ?? INITIAL_WORKSPACE_TRACE)
        }
        catch (error) { return error instanceof Error ? error.message : '这场会话已不可用' }
      },
      order: (workspaceId, orderId) => {
        const order = workspaceStore.delegation(workspaceId, orderId)
        if (order.paused || orderEnded(order)) throw new Error('工单已暂停或结束')
        let original: string | undefined
        try { original = order.hasOriginal ? workspaceStore.orderOriginal(workspaceId, orderId).text : undefined } catch { original = undefined }
        return { generation:order.generation, permission: order.permission, project: workspaceStore.directoryOf(workspaceId,orderId)?.path,
          projectWrite: order.accessHistory?.at(-1)?.projectTrust && workspaceStore.projectWrite(order),
          revision: order.accessHistory?.length, title: order.title, promise: order.promise, ...original ? { original } : {} }
      },
      review: llmReviewer(() => ctx.get('llm'), backgroundModel('review')) })
    try { await gate.start() }
    catch (error) { engine.report(`SuperHub 命令把关服务未启动，编程会话的高危命令将一律拒绝：${(error as Error).message}`) }
    workspaceApproval = id => gate.status(id)
    outbox.retire(orderRemoved)
    outbox.retainOpen(row => {
      if (connectorAccess(row) === 'unavailable') return !row.readAt
      return retainOwnerNotice(row,ownerNoticeState(row),liaisonSeen.get())
    })
    releases.push(() => gate.dispose())
    if (opts.codex) {
      try {
        if (!opts.patchPath) throw Error('找不到当前 DSH profile')
        executors.codexApprovals = await registerCodexApprovals(ctx, opts.codex, opts.patchPath, binding => approvalTarget(binding, true), approvals,
          (binding, id, status, detail) => engine.recordCommandApproval(binding, id, status, detail))
        releases.push(executors.codexApprovals.dispose)
      } catch (error) {
        engine.report(`Codex 单次命令审批未启用：${(error as Error).message}`)
      }
    }
    const worklines = new Worklines(engine, brain, roster)
    const discussions = new Discussions(engine, brain, executors, remote)
    const deps = { rooms, requestRoomExecution, connectors, discussions, worklines, engine, brain, brainScope, remote, roster, available, clock, sources, push: () => notifier() !== undefined }
    const custom = new CustomStore(root, (message, paths) => brain.commit(message, { paths }))
    const ui = {
      dev,
      custom,
      request: (request: string) => {
        if (!dev) throw new Error('改源码只在从 git 源码安装时可用；先看看界面定制（chief_ui set）能不能满足')
        return engine.commission({
          text: `主人要改作战台界面：${request}`, title: `改界面：${request.replace(/\s+/g, ' ').slice(0, 24)}`, staff: UI_STAFF, level: 'write' as const, workspace: pluginRoot,
          scope: `按主人的要求修改作战台界面：${request}。只改 src/client/、src/mobile/ 下的文件，不碰引擎和服务端代码。`,
          doneWhen: ['改动满足主人的要求，并且只涉及界面文件', '在仓库根目录运行 node scripts/deploy.mjs --check 通过（类型检查、测试、改动范围）', '汇报里用一两句话写清改了哪里、看起来会是什么样'],
          needsReview: false, priority: 3,
        })
      },
      rollback: () => startDeploy(['--rollback']),
      status: () => ({ build: typeof __BUILD__ === 'string' ? __BUILD__ : 'dev', dev, deploying, recent: deploys().slice(-5).map(({ ok, title, detail, at }) => ({ ok, title, detail, at })) }),
    }
    const profilePatch = await dshProfilePatch(ctx).catch(() => undefined)
    const profileImports = createProfileImportService({ root, scope: brainScope, goals, committed: commitPaths,
      edit: dshProfileEditor(ctx, hq, backgroundModel('extract')), preview:profilePatch,
    })
    releases.push(() => profileImports.dispose())
    const importer = { prompt: IMPORT_PROMPT, submit: profileImports.submit, submitConnector:profileImports.submitConnector,
      reviewConnector:profileImports.reviewConnector, adoptConnector:profileImports.adoptConnector }
    /** 反哺：把主人确认过的内容整理成别的系统能用的形式（见 src/core/export.ts）。 */
    const cliEnv = process.env.DSH_HOME ? `DSH_HOME=${process.env.DSH_HOME} ` : ''
    const cli = `${cliEnv}${process.execPath} ${join(pluginRoot, 'bin', 'cli.mjs')}`
    const exporter = {
      build: (target: ExportTarget) => ({
        ...buildExport(target, { me: brainDocument('me.md'), agents: brainDocument('AGENTS.md'), goals: brain.goals() }, clock().today),
        // 本机的 Claude Code / Codex 可以自动同步：给出这台机器上能直接用的命令
        commands: {
          session: `${cli} export --for session`,
          claudeMd: `${cli} export --for agents-md --write ~/.claude/CLAUDE.md`,
          codexMd: `${cli} export --for agents-md --write ~/.codex/AGENTS.md`,
        },
      }),
    }
    const mcpConnectors = connectorMcp(ctx)
    const stopNoticeCleanup = schedules.onChange(id => {
      if (!schedules.get(id)) outbox.retire(row => row.schedule?.content === 'connector' && row.schedule.id === id)
    })
    releases.push(() => { stopNoticeCleanup() })
    let connectorSession: ConnectorNative | undefined
    let studioRoutes: Route | undefined
    let liaisonConnectors: LiaisonConnectors | undefined
    try {
      const managedMcp = opts.connectorIsolation === true ? await createManagedConnectorMcp(ctx).catch(() => undefined) : undefined
      if (managedMcp) releaseManagedMcp = async () => {
        try { await managedMcp.dispose() } catch { /* The host may already have closed the MCP scope. */ }
      }
      const store = new ConnectorStudioStore(root,{credentials:ctx.get('credentials'),transport:{mcp:mcpConnectors},managedMcp,onChange:retireRevoked})
      releases.push(() => store.close())
      await store.restoreKeys()
      const connectorDate = () => ({today:clock().today,timeZone})
      const native = new ConnectorNative(ctx,store,root,brainScope,opts.connectorIsolation === true,mcpConnectors.catalog,
        connectorDate,createConnectorSkills(ctx))
      store.restoreMcp()
      studioStore = store
      retireRevoked()
      connectorSession = native
      releases.push(() => native.dispose())
      studioRoutes = connectorStudioRoutes(brainScope,store,native)
      liaisonConnectors = createLiaisonConnectors(store,native,connectorDate)
    } catch {
      await releaseManagedMcp?.()
      releaseManagedMcp = undefined
      ctx.logger.warn('链接器登记无法加载，其他工作区功能可以继续使用。')
    }
    const calendarRoutes = workspaceCalendarRoutes({root,scope:brainScope,timeZone,roster,workspaces:workspaceStore,tools:ctx.tools,connectors:studioStore})
    releases.push(() => calendarRoutes.dispose())
    const materials = new WorkspaceMaterials({
      root,scope:brainScope,workspaces:() => workspaceStore.list(),
      async resolve(source) {
        if (source.kind !== 'liaison') return v2Routes.materialOriginal(source)
        const {message,traceId} = await chat.materialMessage(source.sessionId,source.traceId,source.messageId)
        return {source:{...source,traceId},body:message.text,title:materialTitle(message.text,'接口人对话'),
          author:message.role === 'you' ? '你' : LIAISON_AUTHOR,at:new Date(message.time).toISOString(),sourceLabel:'私人接口人对话'}
      },
      state: source => source.kind === 'liaison' ? (source.sessionId === baseId() ? 'available' : 'unavailable') : v2Routes.materialSourceState(source),
      // Recommendations have ended: no background scan and no proposer. Labels for manually saved items stay automatic.
      tag:llmMaterialTags(() => ctx.get('llm'),backgroundModel('extract')),
      readMedia:(document,id) => readDocumentMedia(root,document,id),
      attach:(target,file,signal) => inputAttachments.attachMaterial(target,file,signal),
      problem:() => ctx.logger.warn('资料后台整理暂未完成，下次检查会重试。'),
    })
    releases.push(() => materials.dispose())
    const historyRoutes = workspaceHistoryRoutes({brain,rooms,roster,goals,scope:brainScope}, materials)
    fileIndexReady = true
    releases.push(() => historyRoutes.dispose())
    const dialogue = createV2DialogueSource({ ctx, root, scope: brainScope, codex: opts.codex, gate, internalDirectories: [chiefHome], experience,
      onCodingResult(result) {
        const {workspaceId, sessionId, orderId, turnId} = result
        if (workspaceStore.deletedReason(workspaceId, sessionId, orderId)) return
        const session = workspaceStore.turnTrace(workspaceStore.session(workspaceId, sessionId), turnId)
        const original = dialogue.experienceSource?.(session, turnId)
        if (!original) return
        const staffId = original.staffId
        const where = {workspaceId, sessionId, traceId: session.traceId, orderId, staffId}
        const commands = result.commands.slice(-8)
        const messages = result.messages.filter(item => item.text.trim()).reverse().slice(0, Math.min(6, 8 - commands.length)).reverse()
        const evidence: ExperienceEvidence[] = messages.map(message => ({
          kind: 'delivery', id: message.id, messageId: message.id, ...where}))
        for (const command of commands) evidence.push(commandExperienceEvidence({...where, turnId}, command.itemId, command))
        const summary = result.messages.map(message => message.text).join('\n').trim().slice(-8000) ||
          evidence.flatMap(item => item.quote ? [item.quote] : []).join('\n').slice(-8000)
        if (summary && evidence.length) void learning.settle({id: 'coding-evidence:' + sessionId + ':' + turnId, ...where, turnId, sourceExperienceRefs: original.refs,
          kind: result.recovered ? 'recovery' : 'delivery', summary,
          evidence}).catch(learningProblem)
      }, staff:{
      context:(workspace,id)=>staffStore.context(workspace,id,true), current:context=>staffStore.assertCurrent(context),
      used:(context,order)=>staffStore.markUsed(context,order),
      model(id) {
        const native = brain.staff().find(s=>s.id===id)
        const member = native ? undefined : staffStore.view().members.find(row=>row.id===id)
        const card = member ? memberRunCard(member) : native
        return card?.executor === 'dsh' ? teammateSelection(card,modelDefaults()) ?? modelDefaults().liaison : modelDefaults().liaison
      },
    } })
    releases.push(() => dialogue.dispose())
    workspaceStore.restoreAssignmentBriefs(() => superhub.receipts().filter(row => row.source.channel === 'owner' || row.source.channel === 'chat').map(row => row.source),
      (session,turnId,orderId) => {
        try { return dialogue.briefEvidence?.(session,turnId,orderId) ?? {} }
        catch { return {} } // A missing native archive can still be restored from its accepted owner RPC.
      })
    // Workspace group chats: one DSH member runner (the liaison and DSH staff, gated like coding turns) and one runner per
    // coding tool, with the executable, model and subprocess setup of the coding sessions.
    // 群成员不读宿主内部记录：大脑 ops/（各区群账本、收件事件、记忆库）、DSH 会话日志与配置、插件私有目录。原路径和真实路径都算。
    // 大脑不在 DSH home 里时整个 DSH home 都不给（会话日志、配置、凭据、插件代码）；在里面时只挡会话日志和配置。
    const both = (path: string) => { try { return [path, realpathSync(path)] } catch { return [path] } }
    const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
    const brainReal = both(root).at(-1)!, homeReal = both(dshHome).at(-1)!
    const brainInHome = brainReal === homeReal || brainReal.startsWith(homeReal.replace(/\/+$/, '') + '/')
    const hostRecords = [...new Set([join(root, 'ops'), chiefHome, ...brainInHome ? [join(dshHome, 'sessions'), join(dshHome, 'profiles')] : [dshHome]].flatMap(both))]
    const dshMembers = new DshMemberRunner(ctx, { scope: brainScope, gate, logger: ctx.logger, inputAttachments, hostRecords, hostRoots: both(root) })
    releases.push(() => dshMembers.dispose())
    const codingMembers = (tool: 'codex' | 'claude-code') => new CodingMemberRunner({ tool, subprocess: () => ctx.get('subprocess'), gate, logger: ctx.logger, inputAttachments,
      executable: () => executable(tool === 'codex' ? opts.codex?.executable || 'codex' : 'claude'), ...tool === 'codex' && opts.codex?.model && { model: opts.codex.model } })
    const codexMembers = codingMembers('codex'), claudeMembers = codingMembers('claude-code')
    releases.push(() => codexMembers.dispose(), () => claudeMembers.dispose())
    /** ④ 的开关：工单回合用个人记忆、转交按接收者现查（缺省开，只存 false）。 */
    const memoryInOrders = () => settings.get().memoryInOrders !== false
    /** 拦截说明里的区名：只给区名，不给私事；没有区的写“私聊”。 */
    const memoryZones = (refs: readonly MemoryRef[]) => personalMemory.refWorkspaces(refs).map(id => {
      if (!id) return '私聊'
      try { return workspaceStore.workspace(id).name } catch { return '另一个工作区' }
    })
    const workforceGate = opts.workforce && new WorkforceGate(gate)
    if (opts.workforce && workforceGate) releases.push(opts.workforce.attachGate(workforceGate))
    const workforceRunner = opts.workforce && new WorkforceRunner(opts.workforce, workforceGate, inputAttachments)
    if (workforceRunner) releases.push(() => workforceRunner.dispose())
    const groupHost = new WorkspaceGroupHost({ root: realpathSync(root), scope: brainScope, store: workspaceStore, approvals: gate, logger: ctx.logger, experience, inputAttachments,
      memory: personalMemory, memoryInOrders, memoryZones,
      runners: { remote: workforceRunner, dsh: dshMembers, codex: codexMembers, 'claude-code': claudeMembers },
      ...opts.workforce && { devices: workforceDevices },
      roster: workspaceId => groupRoster({ workspaceId, staff: staffStore.view(workspaceId).members, native: brain.staff(), defaults: modelDefaults(),
        context: id => staffStore.context(workspaceId, id), liaisonName: LIAISON_AUTHOR }) })
    releases.push(() => groupHost.dispose())
    const reportChecks = new WorkspaceReportChecks(ctx)
    releases.push(() => reportChecks.dispose())
    const planNative = new WorkspacePlanNative(ctx)
    releases.push(() => planNative.dispose())
    const v2Routes = workspaceV2Routes({ centerCapabilities, planNative, reportChecks, syncPractices, staff:staffStore, staffBrain:brain, modelDefaults, store: workspaceStore, canonicalModel: (wanted, saved) => canonicalSelection(ctx.get('llm'), wanted, saved), source: dialogue, timeZone, approvals: gate, groups: groupHost, inputAttachments, learning, learningProblem,
      memory: personalMemory, memoryInOrders, experience,
      liaisonTrace: () => traces.activeTraceId,
      coordinate: llmEngagementCoordinator(() => ctx.get('llm'), liaisonModel),
      // The liaison reviews new results with its own model, and reminds the owner when an order still falls short.
      review: llmAcceptanceReviewer(() => ctx.get('llm'), backgroundModel('review')),
      // It also reads the owner's short words about an order itself (可以收单) before they go to the executor.
      wording: llmWordingReviewer(() => ctx.get('llm'), backgroundModel('quick')),
      agreementReader: llmAgreementReader(() => ctx.get('llm'), backgroundModel('quick')),
      judge: llmCommandJudge(() => ctx.get('llm'), backgroundModel('quick')),
      retireReminders: () => { outbox.retire(orderRemoved) },
      remind: (key, text, order, options) => { outbox.enqueue(key, text, new Date(), undefined, {
        ...order && {order,.../^workspace-(?:stalled|acceptance):/.test(key) && orderReminderBinding(workspaceStore,order)},
        ...options?.localOnly && {localOnly:true},
      }) } })
    needsWait = (key,ws,id)=>v2Routes.followup.waitNeeded(key,ws,id)
    releases.push(() => v2Routes.dispose())
    v2Routes.recover()
    // 运行时接好了：开始处理待抽取的原话（含重启前登记、尚未处理完的）。
    personalMemory.resume()
    // ⑤ 迁移命令留下的历史回填请求：后台按来源流续跑（只登记来源，抽取在记忆队列里排在实时来源之后）。
    // 主人关掉了个人记忆时不回填：实时发言此时也不登记，历史原话同样不该悄悄进库；重新打开后下次启动接着跑。
    if (settings.get().personalMemory !== false) {
      const backfill = runLegacyBackfill(personalMemory, () => ({
        ...diskHistory(root, brainScope, () => {
          const rows = superhub.receipts().map(({source}) => ({requestId: source.requestId, text: source.text, at: source.receivedAt,
            ...source.context && {context: source.context}}))
          // 接口人当前绑定的原生会话里认出的主人输入（不带当时的页面上下文，按无区处理，只给接口人）。
          const native = (hqAgent?.session?.snapshotEvents() ?? []).flatMap(event => nativeIntakeSource([event]) ?? [])
          return [...rows, ...native.flatMap(source => source.at ? [{requestId: source.requestId, text: source.text, at: source.at}] : [])]
        }, context => {
          const focus = workspaceStore.focus(context, true)
          if (focus && workspaceArchived(focus.workspace)) return null
          return memorySourceWorkspace(context, () => focus)
        }),
        liaisonSessionId: baseId(),
      }), (message, detail) => ctx.logger.info('个人记忆：%s %s', message, detail ? JSON.stringify(detail).slice(0, 300) : ''),
      // 不在这里主动打开接口人：启动流程要先恢复续写再打开，抢先打开可能绑错段。最多等一分钟，打不开就只用收件回执。
      () => new Promise<void>(resolve => { const timer = setTimeout(resolve, 60_000); timer.unref?.(); void liaisonOpen.then(() => { clearTimeout(timer); resolve() }) }))
      releases.push(backfill.stop)
    }
    materials.refresh()
    const scheduledConnectors = studioStore && liaisonConnectors ? createScheduledConnectors({
      root,scope:brainScope,timeZone,store:studioStore,bridge:liaisonConnectors,schedule:id => schedules.get(id),
      workspaces:workspaceStore,routes:v2Routes,orderReminders:true,submit:profileImports.submitConnector,llm:() => ctx.get('llm'),model:liaisonModel,
    }) : undefined
    releases.push(...registerTools(ctx, { ...deps, calendarWeek: day => calendarRoutes.week(day), personDetail:historyRoutes.personDetail, isLiaison, lookup, readOnlyExecution: (id: string) => executors.readOnly(id), executionBinding: (id: string) => executors.binding(id), schedules: { store: schedules, timeZone, bindConnector:scheduledConnectors?.bindConnector }, ui, control: opts.control, importer, exporter, superhub, modelDefaults, workspaceStore, staffStore, centerCapabilities, learning, assign: v2Routes.assign, follow: v2Routes.follow, orderFollowup: v2Routes.followup, groups: groupHost, inputAttachments,
      activeLiaison: id => liaisonActive && id === hqSession(),
      liaisonConnectors,
      cleanConnectorContext: id => { if (liaisonActive && id === hqSession()) connectorCleanRotation = true },
      workspaceHistory, archivedProfileImports: () => archived().flatMap(message => message.profileImports ?? []),
      workspaceDialogue: v2Routes.liaisonDialogue, workspaceDialogueStatus: v2Routes.liaisonDialogueStatus, workspaceDialogueCancel: v2Routes.liaisonDialogueCancel,
      liaisonOrderDocuments: v2Routes.liaisonOrderDocuments,
      orderAction:v2Routes.orderAction, sessionAction:v2Routes.sessionAction, sessionActions:v2Routes.sessionActions,
      judgeOrderAction:v2Routes.judgeOrderAction, orderNotices:outbox,
      replyOrderReferences: chat.replyOrderReferences.bind(chat),
      liaisonSource: chat.source.bind(chat),
      memoryTouched: agentId => liaisonMemoryTouched(agentId) || dshMembers.memoryTouched(agentId),
      memoryRefsOf: liaisonMemoryRefs,
      memoryUsed: agentId => {
        if (isLiaison(agentId)) { const refs = liaisonMemoryRefs(agentId); return refs === undefined || refs.length > 0 }
        return dshMembers.memoryUsed(agentId)
      },
      memoryInOrders,
      groupMemoryUsed: (agentId, refs) => dshMembers.noteMemory(agentId, refs),
      memoryOwnerChanged: (agentId, refs) => nativeMemory.ownerChange(agentId, refs),
      memory: personalMemory, memoryDirectory,
      groupTurn: agentId => {
        if (!dshMembers.isMemberSession(agentId)) return undefined
        const call = dshMembers.callOf(agentId)
        const liaison = call?.memberId === LIAISON_MEMBER_ID
        const owner = call && liaison ? groupHost.ownerTurn(call.groupId, call.callId) : undefined
        // 群接口人本轮的记忆授权：主人这一行（和上一句）在记忆库里登记的来源版本，与群账本写入时一致。
        const ownerSource = (line: { seq: number; traceId?: string }): MemorySourceRef => ({ sourceId: groupSourceId(call!.groupId, line.seq), channel: 'group',
          revision: line.traceId ?? INITIAL_WORKSPACE_TRACE, workspaceId: call!.workspaceId, sessionId: call!.groupId, ...line.traceId && { traceId: line.traceId },
          messageId: 'g-' + line.seq })
        const documentHandoff = call && liaison && !owner ? groupHost.loaded(call.groupId)?.documentHandoff(call.callId) : undefined
        const previous = call && owner ? groupHost.previousOwnerLine(call.groupId, owner.seq) : undefined
        const prior = call && owner ? groupHost.loaded(call.groupId)?.previousStaffRequest(owner) : undefined
        return { documentHandoff, ...call && { workspaceId: call.workspaceId, groupId: call.groupId, callId: call.callId, liaison, ...call.workOrderId && { workOrderId: call.workOrderId } },
          ...owner?.requestId && { owner: { requestId: owner.requestId, text: owner.text, fileIds:owner.inputAttachments?.map(file=>file.id),
            ...prior && {previousText: prior.text, previousRequestId: prior.requestId} },
            memory: { turnId: `group:${call!.groupId}:${call!.callId}`, source: ownerSource(owner),
              ...previous && { previous: { source: ownerSource(previous), text: previous.text } } } } }
      } }))
    for (const agent of ctx.agents.list?.() ?? []) rooms.attachContext(agent)
    const legacyRoutes = runtimeRoutes({ ...deps, approvals, chat, liaisonSeen, readNotices, custom, exporter, superhub, inputAttachments, llm: () => ctx.get('llm') })
    const workspaceRoutes = superhubWorkspaceRoutes({ scope: brainScope, engine, brain, trace, superhub, goals, saa, rooms, commands: () => approvals.list() })
    const scheduleRunner = new ScheduleRunner({ store: schedules, outbox, timeZone, silent: silentSchedule, warn: message => ctx.logger.warn('%s', message),
      reconciliation: id => studioStore?.reconciliation(id),
      legacyBlock: s => s.connector && s.lastRun && studioStore?.legacyBlock(s.connector.connectorId,s.connector.connection,s.connector.tool,s.lastRun.at),
      produce: scheduleProducer({ timeZone, workspaces: workspaceStore, learning, llm: () => ctx.get('llm'), model: backgroundModel('extract'),
        calendarWeek: day => calendarRoutes.week(day), runConnector:scheduledConnectors?.runConnector }) })
    releases.push(() => scheduleRunner.dispose())
    const dispatchNotices = (now: Date) => {
      // Filter revoked sources even after a failed cleanup or an interrupted deletion.
      outbox.retire(orderRemoved)
      // A decision can be answered during quiet hours or between two attempts.
      outbox.keepLocal(n => {
        if (connectorAccess(n) !== 'visible') return true
        if (n.key.startsWith('need:') && (!n.ticketId || !store.ticket(n.ticketId))) return true
        return inactiveReminder(n,ownerNoticeState)
      })
      if (process.env.CHIEF_PAUSE_PUSH === '1') return
      return outbox.dispatch(notifier(), {now,timeZone,policy:settings.get().reminders ?? defaultReminders}, rooms)
    }
    const schedulesRoute = scheduleRoutes({ scope: brainScope, timeZone, store: schedules, push: () => notifier() !== undefined,
      // 验收专用的拨钟入口：只有以 CHIEF_ACCEPTANCE_SCHEDULE_CLOCK=1 启动的隔离宿主才有（scripts/schedules-ui-regression.mjs）。
      ...process.env.CHIEF_ACCEPTANCE_SCHEDULE_CLOCK === '1' && { debugTick: async (now: Date) => {
        await scheduleRunner.tick(now)
        const failure = await dispatchNotices(now)
        if (failure) throw Error(failure)
      } } })
    const routes: Route = async (call, res) => {
      if (call.seg[0] === 'input-attachments') return inputAttachments.route(call, res)
      if (call.seg[0] === 'v2' && call.seg[1] === 'schedules') return schedulesRoute(call, res)
      if (call.seg[0] === 'v2' && (call.seg[1] === 'connectors' || call.seg[1] === 'connector-keys')) {
        if (!studioRoutes) { json(res,503,{error:'链接器暂时无法读取本脑登记。'}); return true }
        return studioRoutes(call,res)
      }
      if (call.seg[0] === 'v2' && (call.seg[1] === 'calendar' || call.seg[1] === 'connections')) return calendarRoutes(call,res)
      if (call.seg[0] === 'v2' && (call.seg[1] === 'history' || call.seg[1] === 'people')) return historyRoutes(call, res)
      if (call.seg[0] === 'v2' && call.seg[1] === 'library') return materials.route(call,res)
      if (call.seg[0] === 'v2' && call.seg[1] === 'memory') return memoryRoute(call,res)
      if (call.seg[0] === 'v2' && call.seg[1] === 'profile') return profileImports.route(call, res)
      if (call.seg[0] === 'v2') return v2Routes(call, res)
      return await workspaceRoutes(call, res) || legacyRoutes(call, res)
    }

    /** 会议开始前 12 小时内，自动开一张准备材料的工单（每场会议只触发一次）。 */
    const prepMeetings = async () => {
      const mode = modeOf('meeting-prep')
      if (mode === 'off') return
      const { now } = clock()
      for (const m of roster.meetings()) {
        const hours = (Date.parse(m.at) - Date.parse(now)) / 3_600_000
        if (hours < 0 || hours > MEETING_PREP_HOURS) continue
        await engine.receive({
          source: 'clock', dedupe: `meeting:${m.id}:prep`, meta: { meeting: m.id, purpose: 'prep', rule: 'meeting-prep' }, observe: mode === 'observe',
          text: `会议准备：「${m.title}」，时间 ${m.at.replace('T', ' ')}${m.with.length ? `，参与者：${m.with.join('、')}` : ''}${m.line ? `，横向线：${m.line}` : ''}。`
            + '交给谋士：用 chief_lookup 读参与者的人物卡、相关横向线和未结承诺，写一份一页的准备材料 prep.md：每位参与者现在关心什么、上次聊到哪、我欠对方和对方欠我的、这场会我要拿到什么、建议的开场和要问的问题。不需要主人验收。',
        })
      }
    }

    /**
     * 花名册驱动的两个来源。去重键里带上日期，所以同一件事只触发一次：
     * 承诺逾期按"承诺 + 约定日期"，该联系了按"人 + 最近接触日期"（联系过之后会重新计时）。
     */
    const rosterSources = async () => {
      const { today } = clock()
      const dueMode = modeOf('commitment-due'), staleMode = modeOf('stale-contact')
      if (dueMode !== 'off') for (const c of roster.ledger()) {
        if (c.status !== 'open' || c.direction !== 'theirs' || !c.due || c.due >= today) continue
        await engine.receive({
          source: 'clock', dedupe: `due:${c.id}:${c.due}`, meta: { rule: 'commitment-due', commitment: c.id }, observe: dueMode === 'observe',
          text: `承诺逾期：${c.who} 答应的「${c.what}」约定 ${c.due}，还没有给到${c.line ? `（横向线：${c.line}）` : ''}。交给谋士：读 ${c.who} 的人物卡，起草一条催办消息，写一个轻提醒和一个明确要时间点的版本。只起草不发送，需要主人验收。`,
        })
      }
      if (staleMode !== 'off') for (const p of roster.people()) {
        if (p.influence !== 'high') continue
        const days = p.lastContact ? Math.round((Date.parse(today) - Date.parse(p.lastContact)) / 86_400_000) : undefined
        if (days !== undefined && days <= 14) continue
        await engine.receive({
          source: 'clock', dedupe: `stale:${p.id}:${p.lastContact ?? 'never'}`, meta: { rule: 'stale-contact', person: p.id }, observe: staleMode === 'observe',
          text: `该联系了：${p.name}（影响力高）${days === undefined ? '还没有任何互动记录' : `已经 ${days} 天没有联系`}。交给谋士：读人物卡和相关横向线，给出一个自然的联系由头和一句开场白，不需要主人验收。`,
        })
      }
    }

    /**
     * 发件箱：待主人决定、工作结果、每天早上一条态势及研判失败的事。
     * 每类都有稳定的 key，同一件事只说一次。勿扰与摘要设置只影响外部推送。
     */
    const notify = async () => {
      const state = warroomState(deps)
      const now = new Date(), { now: local, today } = clock()
      // The action store, not the 30-row history window, is authoritative.
      // Do not disclose private questions in notifications or on a webhook.
      for (const action of workspaceStore.ownerActions()) {
        outbox.enqueue('workspace-question:'+action.id,'有一项工作需要你答复，请到首页查看。',new Date(action.at),undefined,
          action.orderId ? {order:{workspaceId:action.workspaceId,orderId:action.orderId}} : {})
      }
      for (const c of state.you) {
        const ticket = store.ticket(c.id), last = ticket && latestAssignment(ticket)
        // A native command failure report can quote the rejected command.
        const detail = c.stage==='you/blocked' && last?.commandApprovals?.length
          ? '请打开原工单查看审批结果并决定下一步。'
          : (c.latest?.question ?? c.latest?.summary ?? c.scope).split('\n')[0]!.slice(0, 120)
        const delivery = c.stage === 'you/review' && ticket ? resultDelivery(root, ticket) : undefined
        outbox.enqueue(`need:${c.id}:${c.stage}:${c.rounds}`, `${stageLabel(c.stage)}：${c.title}（${c.id}）。${detail}`, now, c.id,
          { ...last ? { assignmentId: last.id } : {}, ...delivery ? { delivery } : {} })
      }
      // Recover recent missed completions without announcing the entire historical archive on upgrade.
      for (const c of state.ended) {
        const finished = Date.parse(c.ended?.at ?? '')
        if (!Number.isFinite(finished) || finished < now.valueOf() - 24 * 3600_000 || finished > now.valueOf()) continue
        const ticket = store.ticket(c.id)
        if (ticket) enqueueResultNotice(outbox, root, brainScope, ticket, now)
      }
      for (const e of state.stuck) outbox.enqueue(`stuck:${e.id}`, `有件事没能分派出去，需要你看一眼：${e.text.slice(0, 80)}`, now)
      const hhmm = local.slice(11)
      const s = state.poc.situation
      if (hhmm >= '08:30' && hhmm < '12:00' && (s.overdue || s.dueToday || s.blocked || s.meetingsToday)) {
        const mine = state.poc.ledger.filter(c => c.direction === 'mine' && (c.dueState === 'today' || c.dueState === 'overdue')).slice(0, 3).map(c => `你答应${c.who}的「${c.what}」`)
        outbox.enqueue(`morning:${today}`, `早上好。${situationText({ ...s, decide: 0, stale: 0 })}${mine.length ? `到期的有：${mine.join('、')}。` : ''}`, now)
      }
      // 部署结果：每次部署说一次
      if (dev) for (const d of deploys().slice(-10)) outbox.enqueue(`deploy:${d.id}`, d.ok ? `界面已更新：${d.title}。打开着的作战台会自动刷新；不满意跟接口人说"撤销"。` : `界面修改没有上线（${d.title}）：${d.detail.split('\n')[0]}`, now, d.ticket)
      const failure = await dispatchNotices(now)
      if (failure) ctx.logger.warn('%s', failure)
    }

    const tick = () => {
      void scheduleRunner.tick().catch(e => ctx.logger.warn('定时安排检查失败：%s', String(e)))
      void v2Routes.followup.tick().catch(e => ctx.logger.warn('工单跟进检查失败：%s', String(e)))
      try { v2Routes.notices.collect() } catch (error) { ctx.logger.warn('工单交付提醒待重试：%s', String(error)) }
      void engine.sweepRemote().catch(e => ctx.logger.warn('工作电脑超时检查失败：%s', String(e)))
      void prepMeetings().catch(e => ctx.logger.warn('会议准备检查失败：%s', String(e)))
      void rosterSources().catch(e => ctx.logger.warn('花名册来源检查失败：%s', String(e)))
      void notify().catch(e => ctx.logger.warn('发件箱处理失败：%s', String(e)))
    }
    stopEngine = () => engine.stop()
    await superhub.resume(error => engine.report(`恢复 SuperHub 交办失败：${(error as Error).message}`))
    await engine.recover()
    // 定时器在恢复成功之后才开：恢复失败时不能留下一个没人管的引擎继续跑
    const clockTimer = setInterval(tick, CLOCK_INTERVAL)
    const remotePoll = setInterval(() => {
      void remote.drain(async r => (await discussions.remoteReport(r.ticketId, r.assignmentId, r.report)) ?? engine.remoteReport(r.ticketId, r.assignmentId, r.report), m => ctx.logger.warn('%s', m))
        .catch(e => ctx.logger.warn('读取工作电脑回传失败：%s', String(e)))
    }, REMOTE_INTERVAL)
    void chat.recoverEdit().catch(e => ctx.logger.warn('接口人续写接收状态待核对：%s', String(e)))
      .then(() => hq()).then(recoverAccess)
      .catch(e => ctx.logger.warn('接口人会话初始化失败：%s', String(e)))
    // 热重载只处理已经加载的旧段，避免为诊断把全部历史上下文都加载进内存。
    // Agents.get 的实际返回值是存活 Agent；ports 只声明了其他调用处需要的祖先头信息。
    for (const id of new Set([...earlier(), ...traces.nativeIds()])) {
      const loaded = ctx.agents.get(id) as unknown as Agent | undefined
      if (loaded?.id === id) toolVisibility.attach(loaded)
    }
    tick()
    ctx.logger.info('SuperHub 就绪：第二大脑 %s%s', root, dev ? '（开发模式）' : '')

    let disposed = false
    return {
      root,
      scope: brainScope,
      routes,
      connectorSession,
      // 待审批命令只进主人自己的视图（电脑端宿主连接），和 /settings/approvals 的可见范围一致。
      state: (owner = true, commands = owner) => ({ ...warroomState(owner ? { ...deps, ...commands ? { commands: () => approvals.list() } : {} } : { ...deps, brainScope: undefined }), custom: custom.get(), dev,
        ...owner ? { superhubScope: brainScope } : {} }),
      liaisonToolStatus: () => toolVisibility.status(guarded, requestAudit),
      deviceAssignments: () => staffStore.deviceAssignments(new Map(workspaceStore.list()
        .filter(space => !workspaceArchived(space)).map(space => [space.id, space.name]))),
      settingsStaff: () => brain.staff().map(({id, name, executor, brief}) => ({id, name, executor, brief})),
      settingsLiaisonModel: () => {
        const model = modelDefaults().liaison
        return model && model.provider + '/' + model.model
      },
      dispose: async () => {
        if (disposed) return
        disposed = true
        clearInterval(clockTimer)
        clearInterval(remotePoll)
        engine.stop()
        discussions.dispose()
        await releaseResources()
        try { await brain.flush() } finally { releaseLock() }
      },
    }
  } catch (error) {
    try { stopEngine?.() } catch { /* 忽略 */ }
    await releaseResources()
    releaseLock()
    throw error
  }
}
