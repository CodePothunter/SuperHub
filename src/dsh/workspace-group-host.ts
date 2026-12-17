/**
 * 本脑所有工作区群聊（`engine: 'roster'` 的会话）的引擎宿主：每场群一个 `GroupEngine`，第一次用到时建好并 `start()`；
 * 宿主启动时，为还有在跑回合、排队、批次或挂起叫人的群立即建好，这样跑到一半的成员接着被把关、被续上。
 *
 * - 记录目录 `ops/superhub-v2-dialogues/<工作区>/<群>`（与旧会话来源同一位置，群 id 不同所以不会混）。
 * - 成员干活的目录：群自己的目录（为一张自带目录的工单开的群）→ 工作区绑定的项目目录 → 群的 SuperHub 工作目录
 *   （`work/superhub-v2/<工作区>/<群>`，里面放一个空的 `.git`，DSH 找项目说明时到此为止，不会读到第二大脑的说明）。
 *   项目目录每次被叫时再校验一次，不可用时那一次记为「没能答完」。
 * - 同目录排队：群在项目目录里有成员在干活时占着那个目录的锁（与编程会话的回合同一把锁、同一套先来先得），
 *   别的会话的编程回合等它；群里的成员之间不互相排队（他们本来就并行）。锁随最后一个在跑的成员回合结束而释放。
 * - 运行器由运行时提供（DSH 模型成员一个、Codex / Claude Code 各一个），这里只给它们套上目录锁。
 */
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { orderEnded, workspaceArchived, type V2Session } from '../core/workspace-v2.ts'
import { directoryLocks, type DirectoryHolder, type DirectoryLocks } from './directory-locks.ts'
import { directoryKey } from './project-directory.ts'
import type { Logger } from './ports.ts'
import { GroupEngine, GROUP_SCHEDULER_FILE, type GroupEngineOptions } from './workspace-group-engine.ts'
import { pendingProposals } from './workspace-plan-budget.ts'
import { archiveWorkforceFiles } from './workforce-delivery.ts'
import { keepGroupFile, readGroupFile } from './workspace-group-files.ts'
import type { ChatAttachments } from './chat-attachments.ts'
import { snapshotDocumentMedia } from './workspace-document-media.ts'
import { redactSecrets } from '../core/redact.ts'
import { GROUP_LEDGER_FILE, readGroupLedger, type GroupLine } from './workspace-group-ledger.ts'
import { INITIAL_WORKSPACE_TRACE } from './workspace-dialogue-trace.ts'
import { GROUP_MEMBERS_FILE, groupCallKey, GroupMemberSessions, type GroupContext, type GroupIdentity, type GroupMemberKind, type GroupRosterMember, type MemberCall, type MemberCallSink, type MemberReattach, type MemberReattachResult, type MemberRunner, type MemberWords } from './workspace-group-members.ts'
import type { GroupEffect, GroupLimits } from './workspace-group-scheduler.ts'
import { dialogueKey } from './workspace-speaker-id.ts'
import { scopedDirectory } from './workspace-v2-dialogue.ts'
import type { WorkspaceV2Store } from './workspace-v2-store.ts'
import { memoryFileMarks, type MemoryFileMarks } from './memory-file-marks.ts'
import type { MemoryRef } from '../core/personal-memory.ts'

export interface GroupHostOptions {
  /** The brain root (resolved). */
  root: string
  scope: string
  store: WorkspaceV2Store
  /** The group's roster: the liaison as admin and the workspace's staff (`groupRoster`), read fresh each time. */
  roster: (workspaceId: string) => GroupRosterMember[]
  devices?: GroupEngineOptions['devices']
  runners: Partial<Record<GroupMemberKind | 'remote', MemberRunner>>
  experience?: GroupEngineOptions['experience']
  /** 个人记忆：DSH 成员回合前准备、群账本行盖记忆来源（Codex/CC 不接入）。 */
  /** `sourceRefs`（④）：带记忆的文件登记按主人原话来源回查私事版本。 */
  memory?: GroupEngineOptions['memory'] & {sourceRefs?: (sourceIds: readonly string[]) => MemoryRef[]}
  /** ④ 的 memoryInOrders 开关（每次现读）。 */
  memoryInOrders?: GroupEngineOptions['memoryInOrders']
  /** 拦截说明里的区名（不含正文）。 */
  memoryZones?: GroupEngineOptions['memoryZones']
  approvals?: GroupEngineOptions['approvals']
  inputAttachments?: Pick<ChatAttachments, 'deliveryImage'>
  locks?: DirectoryLocks
  logger?: Logger
  now?: () => number
  limits?: Partial<GroupLimits>
}

/** What the routes add: budget and staff checks before a call, acceptance after a batch, order status after a change. */
export interface GroupHostHandlers {
  canRunPlan?: (session: V2Session, engine: GroupEngine, order:string, key:string, member:string)=>boolean
  pickedUp?: GroupEngineOptions['pickedUp']
  admit?: (session: V2Session, call: Parameters<NonNullable<GroupEngineOptions['admit']>>[0]) => string | undefined
  onEffects?: (session: V2Session, effects: readonly GroupEffect[], engine: GroupEngine) => void
  onChange?: (session: V2Session, engine: GroupEngine) => void
  /** Hold the wake of the liaison's order batches for an acceptance review (see `GroupEffect` `wake.held`). */
  holdOrderWakes?: boolean
  engage?: (session: V2Session, workOrderId: string | undefined, memberId?: string) => {generation?: number} | undefined
  checkOwnerQuestions?: boolean
}

export class WorkspaceGroupHost {
  /** `readOnly`: opened for reading while its workspace was archived (`GroupEngine.open`). */
  private readonly engines = new Map<string, { engine: GroupEngine; ready: Promise<GroupEngine>; readOnly: boolean }>()
  private readonly history = new Map<string, Map<string, Promise<GroupEngine>>>()
  private readonly retired = new Map<string, Map<string, GroupEngine>>()
  private readonly sequences = new Map<string, number>()
  private handlers: GroupHostHandlers = {}
  private readonly locked: GroupDirectoryLocks
  private readonly runners: Partial<Record<GroupMemberKind | 'remote', MemberRunner>>
  private disposed = false

  /** ④：全脑共用的“带记忆的文件”登记（只有接了个人记忆时才有）。 */
  private readonly memoryFiles: MemoryFileMarks | undefined
  constructor(private readonly options: GroupHostOptions) {
    const memory = options.memory
    this.memoryFiles = memory ? memoryFileMarks(join(options.root, 'ops', 'superhub-memory', 'files.json'), ids => memory.sourceRefs?.(ids) ?? []) : undefined
    this.locked = new GroupDirectoryLocks(options.locks ?? directoryLocks, group => 'dir:' + directoryKey(group.workDir), options.logger)
    this.runners = Object.fromEntries(Object.entries(options.runners).map(([kind, runner]) => [kind, kind === 'remote' ? runner : runner && this.locked.wrap(runner)]))
  }

  get scope() { return this.options.scope }

  /** Set once by the routes before the first engine starts. */
  attach(handlers: GroupHostHandlers) { this.handlers = handlers }

  private groupLocation(session: Pick<V2Session, 'id' | 'workspaceId'>, traceId: string) {
    const area = dialogueKey(this.options.scope, session.workspaceId), room = dialogueKey(area, session.id)
    const records = ['ops', 'superhub-v2-dialogues', area, room]
    if (traceId !== INITIAL_WORKSPACE_TRACE) records.push('traces', dialogueKey(traceId))
    return {area,room,records}
  }

  /** The group's record directory and its SuperHub working directory (created when missing). */
  paths(session: Pick<V2Session, 'id' | 'workspaceId'>, traceId = INITIAL_WORKSPACE_TRACE): { dir: string; work: string } {
    const {area,room,records} = this.groupLocation(session,traceId)
    const dir = scopedDirectory(this.options.root, records)
    const work = scopedDirectory(this.options.root, ['work', 'superhub-v2', area, room])
    // DSH discovers project instructions from cwd up to the nearest .git marker: stop it inside the group's directory.
    scopedDirectory(work, ['.git'])
    return { dir, work }
  }

  /** A child reads the exact inherited prefix from the parent and owns all newly appended lines. */
  lines(session: Pick<V2Session, 'id' | 'workspaceId'>, traceId?: string, readOnly = false): GroupLine[] {
    const state = this.options.store.traceState(session)
    const rows = (id: string): GroupLine[] => {
      const trace = state.traces.find(trace => trace.id === id)
      if (!trace) throw new Error('这场会话没有这个历史版本')
      const prefix = trace.parentId && trace.beforeSeq !== undefined ? rows(trace.parentId).filter(line => line.seq < trace.beforeSeq!) : []
      if (!readOnly) return [...prefix, ...readGroupLedger(join(this.paths(session, id).dir, GROUP_LEDGER_FILE))]
      let dir = this.options.root
      for (const part of this.groupLocation(session,id).records) {
        dir = join(dir,part)
        if (!existsSync(dir)) return prefix
        if (!lstatSync(dir).isDirectory()) throw new Error('会话目录已改变，无法核对来源。')
      }
      return [...prefix,...readGroupLedger(join(dir,GROUP_LEDGER_FILE))]
    }
    return rows(traceId ?? state.active)
  }

  private allocator(session: V2Session) {
    return (minimum: number) => {
      let latest = this.sequences.get(session.id)
      if (latest === undefined) latest = Math.max(0, ...this.options.store.traceState(session).traces.map(trace =>
        readGroupLedger(join(this.paths(session, trace.id).dir, GROUP_LEDGER_FILE)).at(-1)?.seq ?? 0))
      const next = Math.max(minimum, latest + 1)
      this.sequences.set(session.id, next)
      return next
    }
  }

  /** Where the members work now; a project directory is checked again (and throws its reason when unusable). */
  workDir(session: Pick<V2Session, 'id' | 'workspaceId'>): string {
    const current = this.options.store.session(session.workspaceId, session.id)
    const project = current.directory ?? this.options.store.workspace(session.workspaceId).projectDirectory
    if (project) {
      try { return this.options.store.checkDirectory(project) }
      catch (error) { throw new Error('项目目录不可用：' + (error instanceof Error ? error.message : String(error))) }
    }
    return this.paths(session).work
  }

  /**
   * The engine of a roster group, started (built on first use). In an archived workspace it is only opened for reading:
   * nothing resumes, nobody is called and nothing is written; once the workspace is restored the next use starts it.
   */
  engine(session: Pick<V2Session, 'id' | 'workspaceId'>): Promise<GroupEngine> {
    if (this.disposed) return Promise.reject(new Error('群聊运行环境已切换，请重新打开'))
    const stored = this.options.store.session(session.workspaceId, session.id)
    if (stored.engine !== 'roster') return Promise.reject(new Error('这场会话不是群聊'))
    const traceId = this.options.store.traceState(stored).active
    const known = this.engines.get(session.id)
    const archived = workspaceArchived(this.options.store.workspace(session.workspaceId))
    if (known?.engine.traceId === traceId && known.readOnly === archived) return known.ready
    if (known?.engine.traceId !== traceId) this.retire(session.id)
    else if (known) { known.engine.dispose(); this.engines.delete(session.id) }
    const engine = this.build(stored, traceId)
    const ready = (archived ? engine.open() : engine.start()).then(() => engine)
    ready.catch(() => { if (this.engines.get(stored.id)?.engine === engine) this.engines.delete(stored.id) })
    this.engines.set(stored.id, { engine, ready, readOnly: archived })
    return ready
  }

  /** Read an old trace without starting its scheduler or accepting work. */
  historical(session: V2Session, traceId: string): Promise<GroupEngine> {
    const previous = this.retired.get(session.id)?.get(traceId)
    if (previous?.started) return Promise.resolve(previous)
    const cached = this.history.get(session.id) ?? new Map<string, Promise<GroupEngine>>()
    this.history.set(session.id, cached)
    const known = cached.get(traceId)
    if (known) return known
    const engine = this.build(session, traceId)
    const ready = engine.open().then(() => engine)
    ready.catch(() => cached.delete(traceId))
    cached.set(traceId, ready)
    return ready
  }

  private build(stored: V2Session, traceId: string) {
    const { dir } = this.paths(stored, traceId)
    const state = this.options.store.traceState(stored)
    const trace = state.traces.find(trace => trace.id === traceId)
    if (!trace) throw new Error('这场会话没有这个历史版本')
    const prefix = trace.parentId && trace.beforeSeq !== undefined ? this.lines(stored, trace.parentId).filter(line => line.seq < trace.beforeSeq!) : []
    let inheritedLegacyThrough: number | undefined
    if (prefix.length && this.options.experience) {
      // Retain restrictions on old history while using fresh member bindings for execution.
      for (let parentId = trace.parentId; parentId; parentId = state.traces.find(parent => parent.id === parentId)?.parentId) {
        if (!new GroupMemberSessions(this.paths(stored, parentId).dir).hasLegacyExperience()) continue
        inheritedLegacyThrough = prefix.at(-1)?.seq
        break
      }
    }
    const workspaceId = stored.workspaceId, groupId = stored.id
    const current = () => this.options.store.session(workspaceId, groupId)
    const canStart = () => {
      try { return this.options.store.assertActiveTrace(stored, traceId) === traceId }
      catch { return false }
    }
    let engine!: GroupEngine
    engine = new GroupEngine({
      scope: this.options.scope, workspaceId, groupId, dir,
      trace: {id: traceId, prefix, nextSeq: this.allocator(stored)},
      inheritedLegacyThrough,
      ...traceId !== INITIAL_WORKSPACE_TRACE && {idPrefix: dialogueKey(groupId, traceId).slice(0, 12) + '-'},
      canStart,
      recoveryRefusal: orderId => this.options.store.deletedReason(workspaceId, groupId, orderId),
      archiveRemoteFiles: (files, source) => archiveWorkforceFiles(this.paths(stored).dir, files, source),
      archiveFiles: (files, workDir, source, inputImages) => {
        const deliveryIssues: string[] = []
        const attachments = files.flatMap(file => {
          try {
            const text = readGroupFile(workDir, file)
            if (!text) throw new Error('正文文件不可读，请修正后重新交付。')
            const content = snapshotDocumentMedia(this.options.root, workDir, file.path, text, id => {
              if (!inputImages.has(id)) return
              try { return this.options.inputAttachments?.deliveryImage({workspaceId, sessionId: groupId, workOrderId: source.workOrderId}, id) }
              catch { /* Unreadable or ungranted input has no bytes to publish. */ }
            })
            const version = keepGroupFile(this.paths(stored).dir, content)
            return [{...file, version}]
          } catch (error) {
            this.options.logger?.warn('群交付版本未存下：%s', String(error))
            const message = error instanceof Error && !('code' in error) ? error.message : '无法保存交付，请稍后重新交付。'
            deliveryIssues.push(redactSecrets(`「${file.name}」${message}`).slice(0, 500))
            return []
          }
        })
        return {attachments, ...(deliveryIssues.length && {deliveryIssues})}
      },
      workDir: () => this.workDir(stored),
      info: () => {
        const space = this.options.store.workspace(workspaceId)
        return { workspaceName: space.name, goal: space.goal, title: stored.title }
      },
      roster: () => this.options.roster(workspaceId),
      ...this.options.devices && {devices: this.options.devices},
      runners: this.runners,
      experience: this.options.experience,
      memory: this.options.memory,
      ...this.options.memoryInOrders && {memoryInOrders: this.options.memoryInOrders},
      ...this.options.memoryZones && {memoryZones: this.options.memoryZones},
      ...this.memoryFiles && {memoryFiles: this.memoryFiles},
      orderTask: orderId => {
        const order = this.options.store.delegation(workspaceId,orderId)
        const memoryRefs = this.options.store.orderMemoryRefs(orderId)
        return {task:[order.title,order.promise].join('\n'),
          original:order.hasOriginal ? this.options.store.orderOriginal(workspaceId,orderId).text : undefined, ...memoryRefs && {memoryRefs}}
      },
      ...this.options.approvals && { approvals: this.options.approvals },
      onEffects: effects => { if (canStart()) this.handlers.onEffects?.(current(), effects, engine) },
      onChange: () => { if (canStart()) this.handlers.onChange?.(current(), engine) },
      mayDeliver: (orderId,requestId)=>{
        if (!requestId.startsWith('follow-')) return true
        try { return canStart() && this.options.store.mayTakeWait(this.options.store.delegation(workspaceId,orderId),requestId) }
        catch { return false }
      },
      pickedUp: (...args)=>{if (canStart()) this.handlers.pickedUp?.(...args)},
      canRunPlan: (order,key,member) => canStart() && (this.handlers.canRunPlan?.(current(),engine,order,key,member) ?? false),
      planClaimed: (order,key,callId) => this.options.store.planClaimed(workspaceId,groupId,order,key,callId),
      admit: call => canStart() ? this.handlers.admit?.(current(), call) : '对话版本已更新',
      engage: (orderId, memberId) => this.handlers.engage?.(current(), orderId, memberId),
      ended: orderId => { try { return orderEnded(this.options.store.delegation(workspaceId, orderId)) } catch { return false } },
      checkOwnerQuestions: this.handlers.checkOwnerQuestions,
      ...this.handlers.holdOrderWakes && { holdOrderWakes: true },
      ...this.options.logger && { logger: this.options.logger },
      ...this.options.now && { now: this.options.now },
      ...this.options.limits && { limits: this.options.limits },
    })
    return engine
  }

  retire(sessionId: string) {
    const known = this.engines.get(sessionId)
    if (!known) return
    this.engines.delete(sessionId)
    const retired = this.retired.get(sessionId) ?? new Map<string, GroupEngine>()
    retired.set(known.engine.traceId ?? INITIAL_WORKSPACE_TRACE, known.engine)
    this.retired.set(sessionId, retired)
    known.engine.retire()
  }

  stopSession(sessionId: string) {
    this.engines.get(sessionId)?.engine.shutdown()
    for (const engine of this.retired.get(sessionId)?.values() ?? []) engine.shutdown()
    this.engines.delete(sessionId)
    this.retired.delete(sessionId)
    this.history.delete(sessionId)
  }

  stopOrder(sessionId: string, orderId: string, text?: string) {
    const engines = [this.loaded(sessionId), ...this.retired.get(sessionId)?.values() ?? []]
    for (const engine of engines) if (engine?.started && !engine.readOnly) engine.stopOrder(orderId, text)
  }

  /** 这个工作区现在的群名册（接口人 + 本区幕僚）：④ 建单时按它核对谁能读交办里的个人记忆。 */
  roster(workspaceId: string) { return this.options.roster(workspaceId) }

  /** An engine already built for this group (not necessarily started). */
  loaded(sessionId: string): GroupEngine | undefined { return this.engines.get(sessionId)?.engine }

  /** The host-recorded owner words a running liaison call in this group acts on (`GroupEngine.ownerSourceOf`). */
  ownerTurn(groupId: string, callId: string) {
    const held = this.engines.get(groupId)
    return held && !held.readOnly ? held.engine.ownerSourceOf(callId) : undefined
  }

  /** The owner line before `seq` in this group (chief_memory's 「刚才那句」). */
  previousOwnerLine(groupId: string, seq: number) {
    const held = this.engines.get(groupId)
    return held && !held.readOnly ? held.engine.previousOwnerLine(seq) : undefined
  }

  /**
   * On host start: every roster group that still has work in flight (running, queued or parked calls, open batches,
   * a delivered call) gets its engine now, so members mid-call are gated again and their turns resumed.
   */
  async boot(): Promise<void> {
    // An archived workspace's groups stay asleep: nothing ran there when it was archived, and nothing new may start.
    const archived = new Set(this.options.store.list().filter(workspaceArchived).map(space => space.id))
    const sessions = this.options.store.rosterSessions().filter(session => !archived.has(session.workspaceId))
    await Promise.all(sessions.map(async session => {
      const {active, traces} = this.options.store.traceState(session)
      try {
        for (const trace of traces) {
          if (trace.id === active || !this.inFlight(session, trace.id)) continue
          const retired = this.retired.get(session.id) ?? new Map<string, GroupEngine>()
          if (retired.has(trace.id)) continue
          const engine = this.build(session, trace.id)
          retired.set(trace.id, engine)
          this.retired.set(session.id, retired)
          engine.retire()
          await engine.start()
        }
        if (this.inFlight(session, active)) await this.engine(session)
      }
      catch (error) { this.options.logger?.warn('群聊「%s」没能恢复：%s', session.title, String(error)) }
    }))
  }

  private inFlight(session: V2Session, traceId: string): boolean {
    let dir: string
    try { dir = this.paths(session, traceId).dir } catch { return false }
    const read = (name: string) => {
      const path = join(dir, name)
      try { return existsSync(path) && lstatSync(path).isFile() ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> : undefined } catch { return undefined }
    }
    const state = (read(GROUP_SCHEDULER_FILE)?.state ?? {}) as { calls?: unknown[]; batches?: unknown[]; parked?: unknown[]; planBudget?: import('./workspace-plan-budget.ts').PlanBudget }
    const live = (read(GROUP_MEMBERS_FILE)?.live ?? {}) as Record<string, unknown>
    return !!state.planBudget?.runs?.length || !!pendingProposals(state.planBudget).length ||
      !!state.calls?.length || !!state.batches?.length || !!state.parked?.length || Object.keys(live).length > 0
  }

  /** Staff joined, left or changed in a workspace: its running groups take the new roster. */
  refresh(workspaceId?: string) {
    for (const { engine } of this.engines.values()) {
      if (workspaceId !== undefined && engine.workspaceId !== workspaceId) continue
      if (!engine.started) continue
      try { engine.refreshMembers() } catch (error) { this.options.logger?.warn('群名册没能刷新：%s', String(error)) }
    }
  }

  /** The workspace was archived: its groups' engines stop (timers, scheduler); reading a group opens it read-only. */
  stopWorkspace(workspaceId: string) {
    for (const [id, { engine }] of this.engines) {
      if (engine.workspaceId !== workspaceId) continue
      engine.dispose()
      this.engines.delete(id)
    }
    for (const [id, engines] of this.retired) if ([...engines.values()].some(engine => engine.workspaceId === workspaceId)) this.stopSession(id)
  }

  dispose() {
    this.disposed = true
    for (const { engine } of this.engines.values()) engine.dispose()
    this.engines.clear()
    for (const engines of this.retired.values()) for (const engine of engines.values()) engine.dispose()
    this.retired.clear()
    this.history.clear()
    this.locked.dispose()
  }
}

interface GroupLock { key: string; holder: DirectoryHolder; held: boolean; active: Set<string>; waiting: { callKey: string; resolve: () => void; reject: (error: Error) => void }[]; cancel?: () => void }

/**
 * A roster group holds its project directory while any member call runs there: the same lock as coding turns, so a coding
 * turn in that directory waits for the group and the group's next call waits for the coding turn. Members of one group
 * never wait for each other. The lock is released when the group's last running call ends.
 */
export class GroupDirectoryLocks {
  private readonly groups = new Map<string, GroupLock>()
  private readonly callGroup = new Map<string, string>()
  private serial = 0

  constructor(private readonly locks: DirectoryLocks, private readonly place: (group: GroupContext) => string | undefined, private readonly logger?: Logger) {}

  wrap(inner: MemberRunner): MemberRunner {
    const self = this
    const sinkFor = (group: GroupIdentity, sink: MemberCallSink): MemberCallSink => ({
      ...sink,
      finished(callId, result) {
        const callKey = groupCallKey(group, callId)
        const name = self.callGroup.get(callKey)
        const lock = name ? self.groups.get(name) : undefined
        lock?.active.delete(callKey)
        try { sink.finished(callId, result) }
        finally { if (name) self.settle(name) }
      },
    })
    return {
      async run(call: MemberCall, sink: MemberCallSink) {
        const callKey = groupCallKey(call.group, call.callId)
        await self.enter(call.group, callKey)
        try {
          if (call.group.canStart?.() === false) throw new Error('对话版本已更新')
          await inner.run(call, sinkFor(call.group, sink))
        }
        catch (error) { self.leave(callKey); throw error }
      },
      async continue(callId: string, text: string, group: GroupIdentity) {
        const callKey = groupCallKey(group, callId)
        const name = self.callGroup.get(callKey)
        const lock = name ? self.groups.get(name) : undefined
        lock?.active.add(callKey)
        try { await inner.continue(callId, text, group) }
        catch (error) { self.leave(callKey); throw error }
      },
      cancel(callId: string, group: GroupIdentity) {
        self.abandon(groupCallKey(group, callId))
        return inner.cancel(callId, group)
      },
      async reattach(call: MemberReattach, sink: MemberCallSink) {
        // Held before the runner catches up (it may report the end at once); given back when the call is gone.
        const callKey = groupCallKey(call.group, call.callId)
        self.resume(call.group, callKey)
        let alive: MemberReattachResult = false
        try { alive = await inner.reattach(call, sinkFor(call.group, sink)) }
        finally { if (alive !== true) self.leave(callKey) }
        return alive
      },
      ...inner.steer && { steer: (callId: string, words: MemberWords, group: GroupIdentity) => inner.steer!(callId, words, group) },
      dispose() { inner.dispose() },
    }
  }

  private nameOf(group: GroupContext) { return [group.scope, group.workspaceId, group.groupId, group.traceId ?? INITIAL_WORKSPACE_TRACE].join('\u0000') }

  /** Join the group's hold on its directory: at once when the group holds it or it is free, otherwise wait in line. */
  private enter(group: GroupContext, callKey: string): Promise<void> {
    let key: string | undefined
    try { key = this.place(group) } catch { key = undefined }
    if (!key) return Promise.resolve()
    const name = this.nameOf(group)
    let lock = this.groups.get(name)
    if (lock && lock.key !== key && lock.active.size === 0 && lock.waiting.length === 0) { this.drop(name); lock = undefined }
    if (!lock) {
      lock = { key, holder: { sessionId: group.groupId, requestId: 'group-' + group.groupId + '-' + ++this.serial, title: '群聊「' + group.title + '」' }, held: false, active: new Set(), waiting: [] }
      this.groups.set(name, lock)
    }
    this.callGroup.set(callKey, name)
    if (!lock.held && this.locks.take(lock.key, lock.holder)) lock.held = true
    if (lock.held) { lock.active.add(callKey); return Promise.resolve() }
    const entered = Promise.withResolvers<void>()
    lock.waiting.push({ callKey, resolve: entered.resolve, reject: entered.reject })
    const current = lock
    current.cancel ??= this.locks.wait(current.key, current.holder, () => {
      current.cancel = undefined
      if (this.groups.get(name) !== current || !this.locks.take(current.key, current.holder)) return
      current.held = true
      for (const row of current.waiting.splice(0)) { current.active.add(row.callKey); row.resolve() }
    })
    return entered.promise
  }

  /** A call that survived a restart runs again in the group's directory: take it back when possible, never block it. */
  private resume(group: GroupContext, callKey: string) {
    let key: string | undefined
    try { key = this.place(group) } catch { key = undefined }
    if (!key) return
    const name = this.nameOf(group)
    let lock = this.groups.get(name)
    if (!lock) {
      lock = { key, holder: { sessionId: group.groupId, requestId: 'group-' + group.groupId + '-' + ++this.serial, title: '群聊「' + group.title + '」' }, held: false, active: new Set(), waiting: [] }
      this.groups.set(name, lock)
    }
    this.callGroup.set(callKey, name)
    lock.active.add(callKey)
    if (!lock.held) lock.held = this.locks.take(lock.key, lock.holder)
    if (!lock.held) this.logger?.warn('群聊「%s」续上的成员回合所在目录正被别的回合占用', group.title)
  }

  /** The call is gone (cancelled before or while waiting): it no longer holds or waits. */
  private abandon(callKey: string) {
    const name = this.callGroup.get(callKey)
    const lock = name ? this.groups.get(name) : undefined
    if (!lock) return
    const waiting = lock.waiting.find(row => row.callKey === callKey)
    if (waiting) {
      lock.waiting = lock.waiting.filter(row => row !== waiting)
      waiting.reject(new Error('这一回合已叫停'))
    }
    this.settle(name!)
  }

  private leave(callKey: string) {
    const name = this.callGroup.get(callKey)
    if (!name) return
    this.groups.get(name)?.active.delete(callKey)
    this.callGroup.delete(callKey)
    this.settle(name)
  }

  /** Release the directory once no call of the group runs or waits. */
  private settle(name: string) {
    const lock = this.groups.get(name)
    if (!lock || lock.active.size > 0 || lock.waiting.length > 0) return
    this.drop(name)
  }

  private drop(name: string) {
    const lock = this.groups.get(name)
    if (!lock) return
    this.groups.delete(name)
    lock.cancel?.()
    if (lock.held) this.locks.release(lock.key, lock.holder.requestId)
    for (const [callKey, group] of this.callGroup) if (group === name) this.callGroup.delete(callKey)
  }

  dispose() {
    for (const name of [...this.groups.keys()]) {
      const lock = this.groups.get(name)!
      for (const row of lock.waiting.splice(0)) row.reject(new Error('群聊运行环境已切换'))
      lock.active.clear()
      this.drop(name)
    }
  }
}
