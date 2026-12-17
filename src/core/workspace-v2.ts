import type { PageInfo } from './paging.ts'
import type { EngagementReporting } from './workspace-engagement.ts'
import type { SpeakerPortraits } from './workspace-avatars.ts'
import type { ChatInputAttachment } from './chat-attachments.ts'
import type { MessageReply } from './message-reply.ts'
import type { SavedOrderResults } from './workspace-notices.ts'
import type { WorkspaceIcon } from './workspace-icons.ts'
import type { WorkspaceColor } from './workspace-colors.ts'
import type { V2DocumentAsset } from './workspace-document-media.ts'

/** Public SuperHub 2.0 objects. Native handles and filesystem paths stay with the source. */
export type V2Executor = 'codex' | 'claude-code' | 'dsh'
export const ORDER_ACTIONS = {
  pause: {label: '暂停工单'},
  resume: {label: '恢复执行'},
  narrow: {label: '更新工单操作范围', parameters: {boundary: '新的操作范围'}},
  cancel: {label: '取消工单', parameters: {reason: '取消理由（可选）'}},
  complete: {label: '收单', parameters: {stopSchedule: '有启用的周期安排时填 true 一并停用，或填 false 保留'}},
  reopen: {label: '重新打开已完成工单'},
} as const
export type V2DelegationAction = keyof typeof ORDER_ACTIONS

export interface V2Workspace {
  id: string
  name: string
  goal: string
  owner: string
  createdAt: string
  icon?: WorkspaceIcon
  /** Older boards only have the icon assigned by the original three-image catalogue. */
  iconMode?: 'auto' | 'manual'
  color?: WorkspaceColor
  /**
   * Absolute, resolved project directory where this workspace's Codex and Claude Code orders run by default. Absent: the
   * SuperHub working directory of each session (older workspaces included). A change applies from the next turn.
   */
  projectDirectory?: string
  projectDirectoryChangedAt?: string
  /** Set while the workspace is archived: read-only, out of the everyday views, restorable. Absent (older data): active. */
  archivedAt?: string
}

/** An archived workspace keeps everything but takes no new work until the owner restores it. */
export const workspaceArchived = (workspace: Pick<V2Workspace, 'archivedAt'>) => !!workspace.archivedAt
/** The one refusal every write to an archived workspace returns (409). */
export const WORKSPACE_ARCHIVED = '工作区已归档，请先恢复'

/** Where a coding turn runs: the order's own directory, the workspace default, or SuperHub's working directory. */
export type V2DirectorySource = 'order' | 'workspace' | 'superhub'
export const DIRECTORY_SOURCE_LABEL: Record<V2DirectorySource, string> = { order: '本单指定', workspace: '工作区默认', superhub: 'SuperHub 工作目录' }
/** The directory a coding order's next turn uses. `path` can be absent for SuperHub's directory before it is known. */
export interface V2WorkDirectory { source: V2DirectorySource; path?: string }
/** A directory offered while the owner types a project directory; one that cannot be bound can still be opened. */
export interface V2DirectorySuggestion { path: string; name: string; bindable: boolean; reason?: string }
/**
 * `GET …/:w/directory?path=`: `parent` is the directory listed (empty when the input is no path), `home` what `~` stands
 * for, `more` that entries were cut off, `issue` why nothing could be listed (the input stays editable).
 */
export interface V2DirectorySuggestions { parent: string; home: string; entries: V2DirectorySuggestion[]; more: boolean; issue?: string }
/** A coding turn waits for another turn using the same project directory (`title` names that order or conversation). */
export interface V2DirectoryWait { workOrderId?: string; sessionId: string; title: string }

export interface DeliveryAgreementView {
  comparison?: import('./workspace-comparison.ts').Comparison
  forbiddenNames?:string[]
  version: number
  minFiles: number
  names: string[]
  images: number
}

export interface V2Delegation {
  /** View only. The material requirements in effect on the current branch. */
  agreement?: DeliveryAgreementView
  /** Stable identity of a staff member entrusted with this order. */
  staffId?: string
  id: string
  workspaceId: string
  /** The only conversation allowed to advance this work order. */
  sessionId: string
  /** Liaison conversation that opened the order. Lets the owner's next words there refer to it without naming it; never sent to clients. */
  conversationId?: string
  /** Earlier conversations from boards that supported multiple links remain readable. */
  historySessionIds?: string[]
  /** The order is deleted. Its row still proves the identity of historical references. */
  deletedAt?: string
  /** View only: the order's responsible conversation has been deleted. */
  sessionDeletedAt?: string
  /** View only: deleted conversations listed in `historySessionIds`. */
  deletedHistorySessions?: {id: string; title: string; deletedAt: string}[]
  title: string
  owner: string
  promise: string
  /** When a coordinated order publishes results to its owner. */
  reporting?: EngagementReporting
  /** The authenticated order detail may load the owner's original wording on demand. */
  hasOriginal?: boolean
  /** Older boards can carry a preview hint. New work orders are defined by their promise. */
  deliveryKind?: 'mobile-signup'
  /**
   * Stored: an old default (24 hours after creation) or a time the owner gave; kept but never shown. Views carry the
   * next run of the order's enabled recurring schedule instead, and nothing when there is none.
   */
  nextCheckAt?: string
  /**
   * View only: the order has an enabled recurring schedule (also while paused), so completing it offers to stop the
   * schedule too. Never stored.
   */
  hasSchedule?: true
  /** `done`: the owner said the work is finished (or confirmed it); `closed`: the owner cancelled it. Both end the work. */
  status: 'accepted' | 'active' | 'waiting' | 'closed' | 'done'
  /** Set while `done`: when, whether by a button (`owner`) or the owner's words in the conversation, and those words' request. */
  completedAt?: string
  completedBy?: 'owner' | 'owner-words'
  completedFrom?: string
  /** Set by an explicit owner pause. A running responsibility may otherwise be waiting for follow-up. */
  paused?: boolean
  reason?: string
  boundary: string
  generation: number
  remainingTurns: number
  createdAt: string
  /** Project directory of this order only (absolute, resolved); overrides the workspace default. Coding orders only. */
  directory?: string
  /** Command tier of a coding work order. Absent means full access (older orders included). */
  permission?: V2CodingPermission
  permissionChangedAt?: string
  /** Access is specific to this order and project. A later decision supersedes the prior one. */
  accessHistory?: V2OrderAccess[]
  /** View-only confirmation for the current project, order and purpose. */
  projectAccess?: {project: string; token: string; active: boolean; instruction?:string}
  lastReportPath?: string
  reportWriteFailed?: true
  /** Follow-ups the liaison sent on its own after an acceptance review (at most one until the owner changes the terms). */
  autoFollowUps?: number
  /** Last liaison acceptance review of a turn's results. */
  acceptance?: V2Acceptance
}

/**
 * The liaison checked a turn's results against the order's promise: `pass`, `gap` (missing items in `gaps`), or `failed`
 * (no review: model unavailable, timeout, unreadable answer; `reason` says why). `awaitingOwner`: still short after the
 * one automatic follow-up, the owner decides.
 */
export interface V2Acceptance {
  verdict: 'pass' | 'gap' | 'failed'
  at: string
  turnId: string
  reason?: string
  gaps?: string[]
  awaitingOwner?: true
}
/** A finished (`done`) or cancelled (`closed`) order: no new turns, no budget, no queued work. */
export const orderEnded = (order: Pick<V2Delegation, 'status'>) => order.status === 'closed' || order.status === 'done'

/**
 * Where a session message goes when the sender names no order. A session holds many orders over time and outlives each
 * of them: only its own close stops the talk. So the one order of a session is the default only while it has not
 * ended; otherwise (none, several, an ended one, or a distributed group) the words are the session's own discussion.
 * Host and browser share this rule so the composer shows the destination the host will use.
 */
export function defaultTalkOrder<T extends Pick<V2Delegation, 'id' | 'status'>>(orders: readonly T[], distributed = false): T | undefined {
  const only = orders.length === 1 && !distributed ? orders[0] : undefined
  return only && !orderEnded(only) ? only : undefined
}

/** Display name of the liaison in an order's conversation. */
export const LIAISON_AUTHOR = '接口人'

export interface V2Decision {
  id: string
  workspaceId: string
  delegationId: string
  text: string
  version: number
  at: string
}

export interface V2Session {
  id: string
  /** The internal conversation version when a source adapter reads or writes a particular trace. */
  traceId?: string
  workspaceId: string
  title: string
  kind: 'coding' | 'group'
  executor: V2Executor
  /**
   * `roster`: a group chat on the group engine (members = the liaison as admin + the workspace's staff, a shared ledger,
   * @-mentions). Absent: an older session on its old path (a temporary-lead group or a coding session), read as before.
   */
  engine?: 'roster'
  /**
   * Roster groups opened for an order with its own project directory (absolute, resolved): the members work there.
   * Absent: the workspace's project directory, else the group's SuperHub working directory.
   */
  directory?: string
  delegationIds: string[]
  /** Some pre-migration messages were shared by multiple work orders. */
  sharedHistory?: boolean
  /** Original single-order binding and the end of the unlabelled historical data. */
  legacyMessageOrder?: { id: string; through: string }
  closed: boolean
  /** Increments on each close or reopen, including on older sessions starting at 0. */
  lifecycleVersion?: number
  createdAt: string
  /** Explicit deletion in this workspace. Independent of whether the conversation was closed. */
  deletedAt?: string
}

export interface V2AttachmentRef { id: string; label: string; version?: string }
export interface V2OrderOriginal {
  text: string
  complete: boolean
  liaisonSource?: {
    requestId: string
    messageId: string
    authorization: { requestId: string; messageId: string; text: string }
  }
}
export interface WorkOrderOutput {
  sessionId: string
  messageId: string
  attachment: V2AttachmentRef
  traceId?: string
  sessionDeletedAt?: string
  orderId?: string
  at?: string
}
/**
 * One delivered file across a workspace's orders (`GET …/:w/outputs`), listed once however many orders or lines linked it.
 * `key` is stable and never the file path. `sessionId`, `messageId` and `attachment` are its latest reference (what opens
 * when the owner reads it); `orders` are the orders that delivered it, latest first; `deliveredBy` the speakers who linked it.
 */
export interface WorkspaceOutput extends WorkOrderOutput {
  key: string
  label: string
  at: string
  orders: { id: string; title: string; deletedAt?: string }[]
  deliveredBy: { id: string; name: string }[]
  /** Other deliveries of this file when their exact source is recorded. */
  versions?: (WorkOrderOutput & {at: string; orderId: string})[]
}
export type V2DocumentReceipt = Pick<WorkOrderOutput, 'sessionId' | 'messageId' | 'sessionDeletedAt'> & {
  traceId: string
  attachment: V2AttachmentRef & {version: string}
}
export interface V2Attachment extends V2AttachmentRef {
  format: 'markdown' | 'text' | 'html'
  content: string
  media?: V2DocumentAsset[]
}
export interface V2Message {
  id: string
  /** The conversation version in which this message first appeared. */
  traceId?: string
  /** This row is authenticated owner speech and can be used as a revision anchor. */
  canEdit?: boolean
  role: 'user' | 'agent'
  author: string
  /** Absent for historical messages that carry only a display name. */
  speakerId?: string
  at: string
  text: string
  workOrderId?: string
  /** View only: the explicitly attributed work order has been deleted. */
  workOrderDeletedAt?: string
  replyTo?: string
  /** Owner-selected source. Independent of the scheduler's replyTo. */
  replySource?: MessageReply
  attachments?: V2AttachmentRef[]
  /** The host could not keep an offered document complete, e.g. a local figure was missing. */
  deliveryIssues?: string[]
  /** Materials the owner supplied with this message or the liaison relayed to this order. */
  inputAttachments?: ChatInputAttachment[]
  /**
   * Owner words sent while the executor was working: taken into that running turn (`steered`), still waiting for the
   * executor to take them (`pending`), moved to the next turn (`queued`), not delivered (`unsent`), or left uncertain by
   * a restart (`unknown`). Absent for ordinary turns.
   */
  delivery?: V2Delivery
  /** Words the liaison relays with its own message, shown collapsed (the owner's original wording). */
  quote?: { label: string; text: string }
  /** Owner words an older liaison hand-over put into the conversation as they were (before the liaison spoke itself). */
  relayed?: true
  /**
   * Owner words the liaison read as being about the order itself and held back from the executor: waiting for the
   * owner's choice (`choosing`), taking the order to `completed` or `closed`, or left unsent (`kept`).
   */
  held?: V2Held
  /** Choices on a liaison message (complete the order, reopen it, or hand held words to the executor). */
  actions?: V2MessageAction[]
}
export type V2Held = 'choosing' | 'completed' | 'closed' | 'kept'
export const V2_HELD: readonly V2Held[] = ['choosing', 'completed', 'closed', 'kept']
/**
 * One choice on a liaison message. `complete`: finish the order (`stopSchedule`: also stop its recurring schedule). `cancel`: close it.
 * `reopen`: undo a completion; `forward`: send the held owner words `messageId` to the executor. `done` once taken.
 */
export interface V2MessageAction {
  kind: 'complete' | 'cancel' | 'reopen' | 'forward'
  label: string
  messageId?: string
  stopSchedule?: true
  done?: { at: string }
}
export type V2Delivery = 'steered' | 'pending' | 'queued' | 'unsent' | 'unknown'
export const V2_DELIVERIES: readonly V2Delivery[] = ['steered', 'pending', 'queued', 'unsent', 'unknown']

/** Only a single binding recorded before migration can own an unlabelled historical message. */
export function messageWorkOrder(session: V2Session, message: Pick<V2Message, 'at' | 'workOrderId'>): string | undefined {
  if (message.workOrderId) return message.workOrderId
  const legacy = session.legacyMessageOrder
  if (legacy && Date.parse(message.at) < Date.parse(legacy.through)) return legacy.id
}

export interface V2Transcript {
  messages: V2Message[]
  traceId?: string
  activeTraceId?: string
  issue?: string
  /** An informational notice (e.g. a native turn with one reply) can accompany a complete public transcript. */
  complete?: boolean
  /** The executor is working on a turn of this session; owner words go straight into it. */
  working?: boolean
  /** The next turn of this session waits for another turn in the same project directory; owner words join it. */
  waiting?: V2DirectoryWait
  /** Present on a paged read (`limit`/`before`/`after`/`around`): whether messages exist before / after this window. */
  page?: PageInfo
  /**
   * On a paged read: messages outside this window whose choices still wait for the owner (see `awaitingChoice`), so a
   * pending choice is never hidden by paging. Absent when there are none.
   */
  pinned?: V2Message[]
}
/** A liaison message whose choices still wait for the owner: none taken yet, and more than an optional undo. */
export const awaitingChoice = (actions: readonly V2MessageAction[] | undefined) =>
  !!actions?.length && !actions.some(action => action.done) && actions.some(action => action.kind !== 'reopen')
/** Messages of `all` outside the returned window with choices still waiting for the owner. */
export function pinnedOutside<T extends Pick<V2Message, 'id' | 'actions'>>(all: readonly T[], window: readonly T[]): T[] {
  const shown = new Set(window.map(message => message.id))
  return all.filter(message => !shown.has(message.id) && awaitingChoice(message.actions))
}
export interface V2WorkspaceView {
  scope: string
  workspace: V2Workspace
  delegations: V2Delegation[]
  orders: V2Delegation[]
  sessions: V2Session[]
  decisions: V2Decision[]
  /** Directory the next turn of each coding work order uses, by order id. */
  directories?: Record<string, V2WorkDirectory>
}
export interface V2SessionView extends V2Transcript { scope: string; session: V2Session; portraits?: SpeakerPortraits; observedAt?: number }

export interface V2OrderAccess {
  permission: V2CodingPermission
  source: 'owner' | 'order' | 'instruction' | 'directory' | 'purpose'
  project?: string
  at: string
  revokedAt?: string
  /** Extra DSH file capability over the read-only baseline. Old hosts remain read-only. */
  projectTrust?: {binding: string; purpose: string; expiresAt: string}
}
export type V2CodingPermission = 'read-only' | 'report-only' | 'ask' | 'approve-for-me' | 'full-access'
export const CODING_PERMISSIONS: readonly V2CodingPermission[] = ['ask', 'approve-for-me', 'full-access', 'read-only', 'report-only']
export const codingPermission = (order: Pick<V2Delegation, 'permission'> | undefined): V2CodingPermission => order?.permission ?? 'full-access'
export type V2CommandDecision = 'auto' | 'allowed' | 'rejected' | 'expired' | 'reviewer-allowed' | 'reviewer-denied' | 'gate-unavailable'

/** One tool use of a coding session as reported by the tool itself. Text is redacted before it is stored. */
export interface V2CommandRecord {
  id: string
  turnId: string
  workOrderId: string | null
  at: string
  /** Tool name inside the coding tool, e.g. `shell` (Codex) or `Bash` / `Edit` (Claude Code). */
  tool: string
  command: string
  cwd: string
  exitCode?: number | null
  /** The tool reported a failed or declined use, also for tools without an exit code. */
  failed?: boolean
  /** At most 2 KB, redacted. */
  outputTail?: string
  endedAt?: string
  /** The turn ended before the tool reported this command's end. */
  unfinished?: true
  /** The command hook was running this turn, but no ask matched this run's text (shown for review). */
  unmatched?: true
  /** The member of a roster group that ran it (id and the name it had then). */
  memberId?: string
  memberName?: string
  /** Command gate decision; absent when the gate was not asked (older records, tools without hooks). */
  risk?: 'high' | 'normal'
  tier?: V2CodingPermission
  decision?: V2CommandDecision
  by?: string
  reason?: string
}
/** Exit of the coding tool process for one turn. `stderrTail` is at most 4 KB, redacted. */
export interface V2TurnProcess { exitCode: number | null; signal?: string; stderrTail: string }
export interface V2RunRecord {
  turnId: string
  workOrderId: string | null
  tool: 'codex' | 'claude-code'
  startedAt?: string
  endedAt?: string
  /** The turn continued this native session (Codex thread or Claude Code session). */
  resumed?: boolean
  nativeSessionId?: string
  /** Model the tool reported for this turn (Claude Code init, Codex session record). */
  model?: string
  /** Directory the tool ran in (absent in older records). */
  cwd?: string
  state: 'sent' | 'done' | 'unknown' | 'unsent'
  process: V2TurnProcess
}
/** The owner changed the tier of a work order; takes effect from the next command. */
export interface V2PermissionChange { at: string; from: V2CodingPermission; to: V2CodingPermission; projectWrite?: boolean }
/** A high-risk command waiting for the owner, shown as an approval card. */
export interface V2PendingApproval {
  deviceId?: string
  deviceName?: string
  id: string
  workspaceId: string
  sessionId: string
  traceId?: string
  workOrderId: string | null
  turnId: string
  /** `dsh`: a DSH group member. */
  tool: 'codex' | 'claude-code' | 'dsh'
  /** Group member that asked (stable member id); absent for a coding session. */
  memberId?: string
  /** Full command text and the absolute working directory, as the tool asked. */
  command: string
  cwd: string
  reason: string
  requestedAt: string
  expiresAt: string
}
/** Execution record of one work order (or the session discussion) in its coding session, most recent last. */
export interface V2ExecutionView {
  commands: V2CommandRecord[]; runs: V2RunRecord[]; permissions?: V2PermissionChange[]; pending?: V2PendingApproval[]
  /** Directory the next coding turn uses. */
  directory?: V2WorkDirectory
}

export interface V2TurnInput {
  id: string
  text: string
  replySource?: MessageReply
  workOrderId?: string
  /** An already entrusted original owner turn may start after its conversation is closed. */
  acceptedStart?: true
  /**
   * The liaison speaks this turn. With `handoff`, `text` is the owner's original wording it relays after its own
   * hand-over; without, `text` is the liaison's own words (a follow-up after its acceptance review).
   */
  liaison?: { handoff?: string }
  context?: { workspace: V2Workspace; delegations: V2Delegation[]; decisions: V2Decision[] }
  /**
   * Coding turns: the project directory the host chose (and holds) for this turn. Absent: SuperHub's own working
   * directory. The source checks it again before the tool starts.
   */
  directory?: string
  /** Owner words said while this turn waited for its directory; they are part of this turn. */
  merged?: V2Interjection[]
  /**
   * A discussion turn (no `workOrderId`) continues the session's ended orders: their public words are its history, and
   * it works in `from`'s working copy (directory and native thread). The turn itself stays the session's discussion.
   */
  carry?: V2Carry
}

/** The ended orders a session's discussion continues, and the latest worked of them (see `V2TurnInput.carry`). */
export interface V2Carry { orders: string[]; from: string }

/** Owner words for the turn that is running in the same session. */
export interface V2Interjection { id: string; text: string; workOrderId?: string; replySource?: MessageReply }
/**
 * `steered`: the running turn took the words. `pending`: the words are with the executor; whether this turn takes them is
 * known when it ends (`interjections`). `rejected`: nothing was delivered, the words can go to the next turn.
 */
export type V2SteerOutcome = 'steered' | 'pending' | 'rejected'
export interface V2TurnEvents {
  /** The owner's words are durably recorded with the source and dispatch has begun; the caller may stop waiting. */
  dispatched?(): void
  /** The turn must still belong to the active trace at the native dispatch boundary. */
  canStart?(): boolean
}

export interface V2DialogueSource {
  /** Verify owner authorship from the persisted receipt, rather than the display name. */
  canEdit?(session: V2Session, message: V2Message): boolean
  /** Seal the parent transcript; seed a new source with the acknowledged prefix and fresh bindings. */
  prepareEdit?(parent: V2Session, child: V2Session, messages: V2Message[], before: number): void
  /** Read a sealed source version without polling or resuming its native conversation. */
  readSnapshot?(session: V2Session, includeLate?: boolean): V2Transcript
  /** Public messages eligible for automatic reuse under this current staff authorization. */
  staffSources?(session:V2Session,orderId:string,token:string):Set<string>
  /** Locally saved first turn and published text, used to restore old automatically named orders. */
  briefEvidence?(session: V2Session, turnId: string, orderId: string): {text?:string; report?:{label?:string;text:string}}
  /** Locally archived final speech for this bound turn, without fetching native history or waking an agent. */
  savedResults?(session: V2Session, requestId: string): SavedOrderResults | undefined
  /** Experience versions and staff scope carried by a locally completed turn. */
  experienceSource?(session: V2Session, turnId: string): {refs: readonly {id: string; version: number}[]; staffId?: string} | undefined
  /** Whether an executor reply must stay with the owner when saved to the library. */
  materialOwnerOnly?(session: V2Session, messageId?: string): boolean
  /** The bound executor can receive this published source again within the same conversation. */
  replyReadable?(session: V2Session, message: V2Message, workOrderId?: string, staffToken?: string): boolean
  /** Opaque identity of the published file's location, when the host archived an explicit output link. */
  resultFileIdentity?(session: V2Session, fileId: string): string | undefined
  /** SuperHub's own working directory for the order (or the discussion) of a coding session; nothing is created. */
  workDirectory?(session: V2Session, workOrderId?: string): string | undefined
  read(session: V2Session): Promise<V2Transcript>
  send(session: V2Session, input: V2TurnInput, signal: AbortSignal, events?: V2TurnEvents): Promise<void>
  /** Deliver owner words into the running turn `turnId` of this session. Never delivers twice; `rejected` delivered nothing. */
  interject?(session: V2Session, turnId: string, input: V2Interjection): Promise<V2SteerOutcome>
  /** Final outcome of each interjection of an ended turn: `delivered` when the turn took the words. */
  interjections?(session: V2Session, turnId: string): {id: string; delivered: boolean}[]
  /** Note in the transcript that an interjection moved to the next turn or was not delivered. */
  markInterjection?(session: V2Session, words: V2Interjection, state: 'queued' | 'unsent'): void
  /** Positive acknowledgment of this exact turn from the durable, bound source. */
  confirmed?(session: V2Session, requestId: string): Promise<boolean>
  attachment(session: V2Session, id: string): Promise<V2Attachment | undefined>
  /** Commands and tool process exits recorded for one work order (or the general discussion when absent). */
  execution?(session: V2Session, workOrderId?: string): V2ExecutionView
  /** Append the owner's tier change to the order's execution record. */
  recordPermission?(session: V2Session, workOrderId: string, change: V2PermissionChange): void
  /** Post a liaison message (an acceptance verdict) to the conversation. Idempotent by `id`; returns the message id. */
  note?(session: V2Session, note: { id: string; text: string; workOrderId?: string }): string | void
  /**
   * Record owner words that were not sent to the executor (the liaison held them back), at the time they were said.
   * Idempotent by the words' request id; returns the message id, which a later dispatch of the same request keeps.
   */
  hold?(session: V2Session, words: V2Interjection & { at?: string }): string | void
}
