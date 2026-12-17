import {changesQuoteFees,quoteScope} from './workspace-quote-proof.ts'
import type {ComparisonClock} from '../core/workspace-comparison.ts'
import {gapIdentity, reserveReview, verification, type ReviewMeter} from './workspace-verification.ts'
import {BoardDatabase, databasePath, draftBoard} from './workspace-board-database.ts'
import { isEngagementReporting, type EngagementDecision, type EngagementReporting, type OwnerAction } from '../core/workspace-engagement.ts'
import { mergeMemoryRefs, type MemoryRef } from '../core/personal-memory.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { ChatInputAttachment } from '../core/chat-attachments.ts'
import type { MessageReply } from '../core/message-reply.ts'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { V2Acceptance, V2Carry, V2CodingPermission, V2Decision, V2Delegation, V2DelegationAction, V2DialogueSource, V2DirectorySuggestions, V2DirectoryWait, V2Executor, V2Held, V2Interjection, V2Message, V2MessageAction, V2OrderAccess, V2OrderOriginal, V2PermissionChange, V2Session, V2WorkDirectory, V2Workspace, V2WorkspaceView } from '../core/workspace-v2.ts'
import { requestsReadOnly } from '../core/workspace-access.ts'
import { CODING_PERMISSIONS, ORDER_ACTIONS, WORKSPACE_ARCHIVED, codingPermission, defaultTalkOrder, messageWorkOrder, orderEnded, workspaceArchived } from '../core/workspace-v2.ts'
import { isWorkspaceIcon, recommendWorkspaceIcon, type WorkspaceIcon } from '../core/workspace-icons.ts'
import { isWorkspaceColor, WORKSPACE_COLORS, type WorkspaceColor } from '../core/workspace-colors.ts'
import { nextSlot } from '../core/clock.ts'
import type { IntakeContext } from '../core/superhub-intake.ts'
import { workspaceError, workspaceFingerprint } from './superhub-goals.ts'
import { liaisonPortrait, registerSpeakers, type SpeakerPortraits } from '../core/workspace-avatars.ts'
import { groupLeadId, liaisonSpeakerId } from './workspace-speaker-id.ts'
import type { WorkspaceStaffStore } from './workspace-staff-store.ts'
import { currentWait, handoffFor, stampPickup, stampQueue, type WaitAccess } from './workspace-wait.ts'
import type { OrderFollowupState, StoredCommitment } from './workspace-followup.ts'
import { checkedOrderBrief, interimOrderBrief, type OrderBrief } from './workspace-order-brief.ts'
import {specifyReport} from './workspace-revision-values.ts'
import {planRevision, type RevisionPlan} from './workspace-revision-plan.ts'
import {actionable, agreementView, snapshot, type Agreement, type AgreementOrigin, type Reading} from './workspace-agreement.ts'
import {finalGeneration, latestFinal, revisionIntent} from './workspace-revision.ts'
import { weeklyResult, type StoredResult } from './workspace-notices.ts'
import { checkProjectDirectory, suggestDirectories, type DirectoryRules } from './project-directory.ts'
import { INITIAL_WORKSPACE_TRACE, initialTraceState, type WorkspaceDialogueEdit, type WorkspaceTraceState } from './workspace-dialogue-trace.ts'

export type WorkspaceTarget = 'session' | 'order'
interface Deletion { id: string; deletedAt: string }
type MutationResult = { workspace: V2Workspace; outcome?: 'created' | 'existing' } | { delegation: V2Delegation }
  | { session: V2Session; stopped?: string } | { order: string[] } | Deletion
interface SavedMutation { kind: 'mutation'; hash: string; result: MutationResult }
interface Turn {
  ownerWords?:true
  staffToken?:string
  kind: 'turn'
  hash: string
  sessionId: string
  traceId?: string
  replySource?: MessageReply
  state: 'pending' | 'sent' | 'unknown' | 'unsent'
  reserved: { id: string; generation: number }[]
  at: string
  resultCheck?: 'pending' | 'done'
  /** New results of this turn get one liaison acceptance review (turns reserved before reviews existed have none). */
  review?: true
  /** A restart cut this turn off (it was `pending`); kept until the owner has been reminded (`clearInterrupted`). */
  interrupted?: string
}
interface QueuedFollow { kind: 'follow'; ownerWords?: true; hash: string; state: 'queued' | 'stopped'; query?:true }
/**
 * Owner words sent while a turn of the session ran (`parent`). `steering` while the running turn may still take them;
 * `steered` when it did (no budget used); `queued` as the next turn (a start row, then a `turn` receipt with budget);
 * `unsent`/`stopped` when they could not be queued; `unknown` when a restart interrupted the hand-over.
 */
interface Interjected {
  kind: 'interject'; hash: string; sessionId: string; parent?: string; workOrderId: string | null; generation?: number; text: string
  traceId?: string
  replySource?: MessageReply
  staffToken?: string; at: string; state: 'steering' | 'steered' | 'queued' | 'unsent' | 'stopped' | 'unknown'; reason?: string
  /** Said while the turn `mergedInto` waited for its project directory: part of that turn's input, no budget of its own. */
  mergedInto?: string
}
interface FollowupReceipt { kind: 'followup'; hash: string; reportId?: string }
/** Owner words said in a roster group (one ledger line, found again by its request id), or held words handed to it. */
interface GroupSaid { kind: 'group-say'; targetOrder?: string | null; query?: true; revision?: number; hash: string; sessionId: string; at: string; traceId?: string; replySource?: MessageReply }
type Receipt = SavedMutation | Turn | QueuedFollow | Interjected | FollowupReceipt | GroupSaid | {kind: 'notice-read'; hash: string}
  | {kind: 'access-only'; hash: string}
  | {kind: 'plan-claim'; hash: string; binding: string; published?: string; partials?: string[]}
  | {kind: 'plan-call'; hash: string}
  | {kind: 'trace-edit'; hash: string; traceId: string; sessionId: string}
/**
 * Work the liaison hands to a roster group (an assignment, a supplement, a staff order from the order form), saved in
 * the same write as the order; the group line is posted once (by `requestId`) and the row is removed after it.
 */
export interface GroupStart {
  kind: 'assign' | 'follow' | 'order' | 'revision'
  replySource?: MessageReply
  requestId: string; workspaceId: string; sessionId: string; orderId: string; generation?: number
  /** The liaison's words; `original` is the owner's wording it relays (absent for an order from the form). */
  handoff: string; original?: string
  inputAttachments?: ChatInputAttachment[]
  /** The staff member the owner named: the line @-mentions them. Absent: the liaison member decides whom to @. */
  staffId?: string
  /**
   * ④：交办里可能带着的个人记忆版本（起草它的接口人回合用过的）。群行照样盖上，发给成员前按接收者现查。
   * 已按接收者核对、不带私事重拟过的交办没有这一项。
   */
  memoryRefs?: MemoryRef[]
  /** ④：交办因接收者不能用其中的私事而不带私事重拟过：贴出交办前先给主人留一条说明（不写私事）。 */
  memoryNote?: {receiver: string; refs: MemoryRef[]}
}

export interface LiaisonOwnerTurn { requestId: string; messageId: string; text: string }

export interface LiaisonDialogueRequest {
  mode: 'start' | 'send'
  /** A newly requested conversation may repeat a prior question as a separate action. */
  actionRequestId?: string
  liaisonTraceId?: string
  workspaceId: string
  sessionId?: string
  traceId?: string
  title?: string
  conversationId: string
  source: LiaisonOwnerTurn
  original: LiaisonOwnerTurn
  question?: string
  handoff?: string
  staffId?: string
  inputAttachments?: ChatInputAttachment[]
}

export interface LiaisonOrderContext {
  /** ④：起草这张工单的接口人回合用过的个人记忆版本（宿主按原生上下文核出，不由模型标注），按接收者核对后留下的部分。 */
  memoryRefs?: MemoryRef[]
  /** ④：交办已不带私事重拟（给主人的说明）。 */
  memoryNote?: {receiver: string; refs: MemoryRef[]}
  actionRequestId?: string
  original: LiaisonOwnerTurn
  source: LiaisonOwnerTurn
  /** A separate owner-authored input admitted by the current private liaison turn. */
  conversationId: string
  orderMode: 'explicit' | 'fallback'
  authorizationQuote?: string
}

export interface LiaisonDialogueCancellation {
  originalRequestId: string
  workspaceId: string
  source: LiaisonOwnerTurn
  conversationId: string
}

type LiaisonDialogueProgress =
  | { state: 'created' }
  | { state: 'replaced' }
  | { state: 'cancelled'; by?: LiaisonOwnerTurn; reason?: string; seq?: number }
  | { state: 'pending'; posting?: true; reason?: string }
  | { state: 'failed'; reason?: string }
  | { state: 'sent'; seq: number }

export type LiaisonDialogueRecord = Omit<LiaisonDialogueRequest, 'sessionId' | 'traceId'>
  & { ref: string; sessionId: string; traceId: string; progress: LiaisonDialogueProgress; scheduled?: { id:string; slot:string } }

const dialogueRef = (requestId: string) => 'liaison-question-' + workspaceFingerprint(requestId)
/**
 * A turn accepted before its conversation was free. `interject` rows are owner words moved to the next turn; they keep
 * the owner's own request (`hash`) and have no `delegationId` when they belong to the session discussion.
 */
export interface AssignmentStart {
  staffToken?:string; kind?: 'follow' | 'interject'; workspaceId: string; sessionId: string; delegationId?: string; generation: number; requestId: string; text: string; hash?: string
  replySource?: MessageReply
  /** The turn waits for another turn using the same project directory; `waitingSince` keeps the queue order across restarts. */
  waitingFor?: V2DirectoryWait
  waitingSince?: string
  /** Owner words said while this turn waited; they go with it. */
  merged?: V2Interjection[]
}
export type InterjectionState = Interjected['state']
/** The liaison's hand-over for a turn it speaks (`handoff` absent: the turn text is the liaison's own words). */
export interface LiaisonTurn { handoff?: string }
/**
 * One acceptance review per turn with new results, keyed by the turn's request id. `pending` until the review answers;
 * `cancelled` when the owner spoke meanwhile (no automatic follow-up then). `note` is the liaison message to post and
 * `posted` records that it reached the conversation, so a restart posts it once.
 */
export interface AcceptanceRecord {
  verification?: ReviewMeter
  /** Absent on older boards, where only the initial conversation can be assumed. */
  traceId?: string
  workspaceId: string; sessionId: string; orderId: string; generation: number; at: string
  state: 'pending' | 'done' | 'failed' | 'skipped'; cancelled?: true; note?: string; posted?: true; followUp?: string
  /** The note is a passing verdict: it offers the owner to complete the order. */
  pass?: true
  /** The conversation message of the posted note, and when the owner completed the order from it. */
  messageId?: string
  completedAt?: string
  /**
   * A roster group's batch for this order landed (`results`: its ledger lines; `done`: the members who handed back). A
   * gap is followed up by the liaison @-mentioning `done` again in the group (`followUp: 'group'`).
   */
  group?: { batchId: string; done: string[]; results: number[] }
}
/**
 * Owner words about completing or closing the order itself, keyed by their request id.
 * They are never dispatched on their own: `completed` or `closed` ends the order at once; `held` waits for a choice
 * (`resolved`: `complete`, `cancel`, or `forward`, the only way the words reach the executor). A
 * completion by words can be undone once from its message (`resolved: reopen`). The owner's words and the liaison's
 * note are posted after the decision is saved (`ownerMessageId`, `noteMessageId` once they are in the conversation).
 */
export interface OwnerCommand {
  inputAttachments?: ChatInputAttachment[]
  replySource?: MessageReply
  traceId?: string
  workspaceId: string; sessionId: string; orderId: string; generation: number; text: string; hash: string; at: string
  /** The liaison's reading (`failed`: no reading, treated as ambiguous; `reason` says why). */
  judged: 'complete' | 'close' | 'ambiguous' | 'failed'
  reason?: string
  /** For unresolved cancellation language, offer the cancellation action instead of completion. */
  closeChoice?: true
  /** The order had an enabled recurring schedule when the words were read. */
  scheduled?: true
  outcome: 'completed' | 'closed' | 'held'
  resolved?: { kind: 'complete' | 'cancel' | 'forward' | 'reopen'; at: string }
  ownerMessageId?: string
  noteMessageId?: string
}
/** Liaison wording when it acts on (or asks about) the owner's words about the order itself. */
export const commandText = {
  completed: '已按你的话收单。',
  closed: '已按你的话关闭工单。',
  held: (judged: OwnerCommand['judged'], scheduled: boolean) => (scheduled
    ? '这张工单有启用中的周期安排，我没有直接收单。'
    : judged === 'failed' ? '我没能确认这句话是不是要收单。' : '这句话像是在确认收单，但不够明确。')
    + '这句话还没有发给执行者，请选择' + (scheduled ? '收单并停止周期安排' : '确认收单') + '，或继续交给执行者。',
  message(row: OwnerCommand) {
    if (row.outcome !== 'held') return commandText[row.outcome]
    if (row.closeChoice) return '我没能确认这句话是不是要关闭工单。这句话还没有发给执行者，请选择确认关闭工单，或继续交给执行者。'
    return commandText.held(row.judged, !!row.scheduled)
  },
}
export type AcceptanceOutcome = {kind: 'failed' | 'skipped'; reason: string} | {kind: 'verdict'; verdict: 'pass' | 'gap'; message: string; gaps: string[]}
/** The longest hand-over the liaison writes in its own words. */
export const HANDOFF_LIMIT = 600
const trimEnd = (text: string) => text.trim().replace(/[。.！!；;，,\s]+$/u, '')
export const assignHandoff = (title: string, promise: string) => '我把这件事交给你：' + trimEnd(title) + '。完成标准：' + trimEnd(promise) + '。主人原话如下。'
export const followHandoff = (title: string) => '主人对「' + trimEnd(title) + '」有新的补充，请按补充继续。主人原话如下。'
export function handoffOf(value: unknown): string | undefined {
  if (value === undefined) return
  if (typeof value !== 'string' || !value.trim() || value.trim().length > HANDOFF_LIMIT) return workspaceError(400, '交办说明需要 1 到 ' + HANDOFF_LIMIT + ' 字')
  return value.trim()
}
/** Liaison wording for the outcome of its acceptance review. */
export const acceptanceText = {
  pass: (message: string) => message.startsWith('已对照约定') ? message : '已对照约定核对：' + message,
  followUp: (message: string, gaps: string[]) => message + '\n\n还缺：\n' + gaps.map((gap, i) => (i + 1) + '. ' + gap).join('\n') + '\n\n请补齐以上各项后重新交付。',
  decide: (message: string, gaps: string[], followed: boolean) => (followed ? '追问后仍有缺口，转给主人决定。' : '仍有缺口，本单额度不足以自动追问，转给主人决定。')
    + (message ? '\n\n' + message : '') + (gaps.length ? '\n\n' + gaps.map(gap => '- ' + gap).join('\n') : ''),
}
/**
 * The owner's words come first on `orderId` (absent: the session discussion, every order of the session): reviews still
 * running record their verdict only, a queued automatic follow-up is dropped (its receipt `stopped`), and a waiting
 * acceptance decision counts as answered. `apply: false` only tells whether anything would change.
 */
function ownerFirst(board: Board, sessionId: string, orderId: string | undefined, apply: boolean) {
  const matches = (row: {sessionId: string; orderId?: string; delegationId?: string}) => row.sessionId === sessionId && (!orderId || (row.orderId ?? row.delegationId) === orderId)
  const reviews = Object.values(board.acceptances ?? {}).filter(row => row.state === 'pending' && !row.cancelled && matches(row))
  const queued = (board.starts ?? []).filter(row => row.requestId.startsWith(AUTO_FOLLOW_UP) && matches(row))
  const waiting = board.delegations.filter(row => row.acceptance?.awaitingOwner && matches({sessionId: row.sessionId, orderId: row.id}))
  if (!apply) return reviews.length + queued.length + waiting.length > 0
  for (const row of reviews) row.cancelled = true
  if (queued.length) board.starts = board.starts!.filter(row => {
    if (!queued.includes(row)) return true
    const receipt = board.receipts['req-' + row.requestId]
    if (receipt?.kind === 'follow') receipt.state = 'stopped'
    return false
  })
  for (const row of waiting) delete row.acceptance!.awaitingOwner
  return true
}
/** A start row that will not run: its queued receipt and the owner words merged into it stop with it. */
function dropStart(board: Board, start: AssignmentStart) {
  const queued = board.receipts['req-' + start.requestId]
  if (queued?.kind === 'follow' || queued?.kind === 'interject') queued.state = 'stopped'
  for (const words of start.merged ?? []) {
    const merged = board.receipts['req-' + words.id]
    if (merged?.kind === 'interject') merged.state = 'stopped'
  }
}
/** Owner words for a busy session, checked like a turn of the order (`parent`: the turn they were said into). */
function recordInterjection(board: Board, mutation: Mutation, session: V2Session, workOrderId: string | undefined, parent: string | undefined, text: string, staffToken?: string, replySource?: MessageReply) {
  if (board.receipts[mutation.key]) return workspaceError(409, '这条请求已用于另一项操作，请重新确认')
  writable(board, session.workspaceId)
  if (findSession(board, session.workspaceId, session.id).closed) return workspaceError(409, '这场会话已关闭，重新打开原会话即可继续补充')
  let generation: number | undefined
  if (workOrderId) {
    const d = findDelegation(board, session.workspaceId, workOrderId)
    if (d.sessionId !== session.id) return workspaceError(409, '这张工单属于另一场会话')
    if (orderEnded(d) || d.paused) return workspaceError(409, stoppedReason(d))
    const access = d.accessHistory?.length
    narrowAccess(board, d, text)
    if (access !== d.accessHistory?.length) saveAgreement(board,d,'access',mutation.id)
    generation = d.generation
  }
  const receipt: Interjected = {kind: 'interject', hash: mutation.hash, sessionId: session.id, ...(parent && {parent}), workOrderId: workOrderId ?? null,
    ...(generation !== undefined && {generation}), text, ...(staffToken && {staffToken}), ...replySource && {replySource,traceId:session.traceId}, at: now(), state: 'steering'}
  board.receipts[mutation.key] = receipt
  return receipt
}
/** Move recorded words to the next turn of the same order (a start row), with budget left for everything queued. */
function queueRow(board: Board, id: string): {state: 'queued'} | {state: 'unsent' | 'stopped'; reason: string} {
  const receipt = board.receipts['req-' + id]
  if (receipt?.kind !== 'interject') return workspaceError(409, '这条请求已用于另一项操作，请重新确认')
  if (receipt.state === 'queued') return {state: 'queued' as const}
  if (receipt.state !== 'steering') return {state: receipt.state === 'stopped' ? 'stopped' as const : 'unsent' as const, reason: receipt.reason ?? '这句话没有送达'}
  const starts = board.starts ??= []
  const session = findSession(board, board.sessions.find(row => row.id === receipt.sessionId)!.workspaceId, receipt.sessionId)
  let order: V2Delegation | undefined
  if (receipt.workOrderId) {
    order = findDelegation(board, session.workspaceId, receipt.workOrderId)
    const stopped = order.generation !== receipt.generation || orderEnded(order) || order.paused || order.sessionId !== session.id
    const waiting = starts.filter(row => row.delegationId === order!.id && row.generation === order!.generation).length
    if (stopped || order.remainingTurns <= waiting) {
      receipt.state = stopped ? 'stopped' : 'unsent'
      receipt.reason = stopped ? '工单已变更，这句话没有送达' : '这张工单的对话额度已用完，这句话没有送达'
      return {state: receipt.state, reason: receipt.reason}
    }
  }
  starts.push({kind: 'interject', ...(receipt.staffToken && {staffToken: receipt.staffToken}), workspaceId: session.workspaceId, sessionId: session.id,
    ...(order && {delegationId: order.id}), generation: order?.generation ?? 0, requestId: id, text: receipt.text, hash: receipt.hash,
    ...receipt.replySource && {replySource: receipt.replySource}})
  receipt.state = 'queued'
  // The words run next: a review of the turn they missed must not send its own follow-up ahead of or after them.
  ownerFirst(board, session.id, order?.id, true)
  return {state: 'queued' as const}
}
/**
 * The owner's choice on held words is taken. A forward counts once the words have their own delivery receipt: a
 * crash or a refusal between recording the choice and dispatching leaves the choice open (and `recover` retries it).
 */
function choiceTaken(board: Board, requestId: string, row: OwnerCommand) {
  return !!row.resolved && (row.resolved.kind !== 'forward' || !!board.receipts['req-' + requestId])
}
/** The owner finished the order: no new turns; reviews, queued work and waiting decisions of this order stop with it. */
function finishOrder(board: Board, order: V2Delegation, at: Date, by: 'owner' | 'owner-words', from?: string) {
  const access = order.accessHistory?.at(-1)
  if (access) access.revokedAt = at.toISOString()
  order.status = 'done'
  order.completedAt = at.toISOString()
  resolveWaiting(board,order,order.completedAt)
  order.completedBy = by
  if (from) order.completedFrom = from
  else delete order.completedFrom
  delete order.paused
  order.reason = by === 'owner-words' ? '你已在对话中说明可以收单' : '你已确认收单'
  ownerFirst(board, order.sessionId, order.id, true)
}
function resolveWaiting(board: Board, order: V2Delegation, at: string) {
  for (const row of board.followups?.[order.id]?.commitments ?? []) {
    if (row.condition) row.resolvedAt ??= at
    if (row.condition?.tracking) row.condition.tracking.stoppedAt ??= at
  }
}
function closeOrder(board: Board, order: V2Delegation, reason: string) {
  const access = order.accessHistory?.at(-1)
  if (access) access.revokedAt = now()
  resolveWaiting(board,order,now())
  order.status = 'closed'
  order.reason = reason
  delete order.paused
  ownerFirst(board, order.sessionId, order.id, true)
}
function stopOrderSchedule(board: Board, orderId: string) {
  const schedule = board.followups?.[orderId]?.schedule
  if (!schedule?.enabled) return
  schedule.enabled = false
  schedule.revision = randomUUID()
}
/** A new generation of the order's instructions: work accepted for the old one stops. */
function advance(board: Board, order: V2Delegation) {
  order.generation++
  const pending = board.revisions?.[order.id]
  if (pending && !board.resultNotices?.[pending.previous]?.supersededBy) pending.generation = order.generation
  if (board.starts?.length) board.starts = board.starts.filter(start => {
    if (start.delegationId !== order.id) return true
    dropStart(board, start)
    return false
  })
}
function agreementTrace(board:Board, order:V2Delegation) {
  return board.dialogueTraces?.[order.sessionId]?.active ?? INITIAL_WORKSPACE_TRACE
}

/** Legacy orders retain the original instruction even when a coordinator shortened the brief. */
function initialAgreement(board:Board, order:V2Delegation, requestId:string, legacy=false, stamp?:ComparisonClock) {
  const original = board.originals?.[order.id]
  const text = original?.complete ? original.text : ''
  // Keep old commitments on migration. A new coordinator's paraphrase does
  // not establish a quantity, recipient or permission that the owner omitted.
  return snapshot(order,agreementTrace(board,order),'initial',requestId,
    legacy ? [...new Set([text,order.promise])].filter(Boolean).join('\n') : text || order.promise,undefined,undefined,legacy ? undefined : stamp)
}
function ownerWords(board:Board,order:V2Delegation) {
  const original = board.originals?.[order.id]
  if (original?.complete) return original.text
  const key = board.ownerForms?.[order.id]
  const form = key && board.receipts[key]
  if (form && form.kind === 'mutation' && 'delegation' in form.result && form.result.delegation.id === order.id) {
    return form.result.delegation.promise
  }
  return ''
}

// Earlier boards may have price fields but no party. Recover only the
// missing dimension from the original owner receipt. An explicit removal
// ends that scope, including when a later request for a price is generic.
// Never rewrite older versions during a read or branch edit.
function withOwnerTerms(board:Board,order:V2Delegation,prior:Agreement) {
  const saved=prior.pricing
  if (saved?.cancelled || saved?.supplierChecked || saved?.supplier || saved?.supplierUnresolved) return prior
  if (saved && board.agreements?.[order.id]?.some(row=>row.version<prior.version &&
    row.traceId===prior.traceId && row.pricing?.cancelled)) return prior
  const pricing=quoteScope(ownerWords(board,order))
  if (!saved) return pricing ? {...prior,pricing} : prior
  if (!pricing?.supplier && !pricing?.supplierUnresolved) return prior
  return {...prior,pricing:{...saved,supplier:pricing.supplier,supplierUnresolved:pricing.supplierUnresolved}}
}

function agreementOf(board:Board, order:V2Delegation) {
  const trace = agreementTrace(board,order)
  const history = board.agreements?.[order.id]
  const prior=history?.findLast(row => row.traceId === trace) ?? history?.at(-1)
  return prior ? withOwnerTerms(board,order,prior) : initialAgreement(board,order,order.id,true)
}
function saveAgreement(board:Board, order:V2Delegation, source:AgreementOrigin, id:string, text='', reading?:Reading, stamp?:ComparisonClock) {
  const history = (board.agreements ??= {})[order.id] ??= []
  if (!history.length) history.push(initialAgreement(board,order,source === 'initial' ? id : order.id,source !== 'initial',stamp))
  if (source === 'initial') return
  const next = snapshot(order,agreementTrace(board,order),source,id,text,agreementOf(board,order),reading?.proposal,reading?.stamp ?? stamp,history.length+1)
  if (next.targets?.some(change=>change.report)) workspaceError(409,specifyReport)
  next.version = history.length + 1
  if (next.operations?.some(op => op.kind === 'set' && op.target === 'files' && op.count! < next.criteria.names.length)) {
    workspaceError(409,'必交文件名多于指定的文件总数，请说明要取消哪些文件。')
  }
  history.push(next)
  if (source === 'answer') {
    const pending = board.revisions?.[order.id]
    const prior = pending && board.resultNotices?.[pending.previous]
    if (prior && !prior.supersededBy && (prior.traceId ?? INITIAL_WORKSPACE_TRACE) === next.traceId) {
      board.revisions![order.id] = planRevision(prior,next,text,pending)
    }
  }
}

function agreementToken(board:Board, order:V2Delegation) {
  return workspaceFingerprint([order.workspaceId,order.sessionId,order.id,order.generation,agreementTrace(board,order),
    board.agreements?.[order.id]?.at(-1),order.accessHistory?.length,order.permissionChangedAt,order.staffId,order.owner,order.boundary])
}
/** The scheduler's opaque attempts and calls never enter the public order projection.
 * Index both identities so neither can be reused to charge a different counterpart. */
function planRefs(board: Board, order: V2Delegation, key: string, callId: string) {
  const scope = [order.workspaceId, order.sessionId, agreementTrace(board,order), order.id]
  return {claim: 'plan-claim-' + workspaceFingerprint([...scope,key]), call: 'plan-call-' + workspaceFingerprint([...scope,callId])}
}

/** #83 owns both receipt and pickup. A queued or even charged handoff has not yet
 * been picked up. Bind plan inputs to these transitions, never to reminder ticks. */
function trackedPlanDependency(board: Board, order: V2Delegation): {token?:string;blocked?:string} {
  if (board.orderMemory?.[order.id]?.length) return {blocked:'本单含个人记忆，请在原会话继续，或只用可共享的材料新建工单'}
  let blocked: string | undefined
  const tracked = (board.followups?.[order.id]?.commitments ?? []).flatMap(row => {
    const track = row.condition?.tracking
    if (!track) return []
    const arrival = track.arrival
    if (!track.stoppedAt && !blocked) {
      if (arrival && !arrival.acceptedAt) blocked = '约定资料已收到，等待原负责人接手'
      else if (!row.resolvedAt) blocked = '约定资料尚未收到，请在原工单核对到件'
    }
    return [[row.id,track.traceId,track.version,track.stoppedAt,row.resolvedAt,arrival?.requestId,arrival?.acceptedAt]]
  })
  return tracked.length ? {token:workspaceFingerprint(tracked),blocked} : {}
}

function planBinding(board: Board, order: V2Delegation) {
  const {token} = trackedPlanDependency(board,order)
  return workspaceFingerprint([agreementToken(board,order), sessionRecord(board,order.workspaceId,order.sessionId)?.lifecycleVersion,
    board.decisions.filter(row => row.delegationId === order.id).map(row => [row.id,row.version]),...token ? [token] : []])
}

/** Accept only canonical planKey() identities. Alternate encodings cannot claim a second turn. */
function planAttempt(key: string, orderId: string): {step:string; version:number} | undefined {
  if (!key.startsWith('plan:')) return
  try {
    const tuple: unknown = JSON.parse(key.slice(5))
    if (!Array.isArray(tuple) || tuple.length !== 4 || 'plan:' + JSON.stringify(tuple) !== key) return
    const [order,version,step,attempt] = tuple
    if (order === orderId && typeof step === 'string' && step.trim() &&
        Number.isSafeInteger(version) && version > 0 && Number.isSafeInteger(attempt) && attempt > 0) return {step,version}
  } catch { return }
}

function assertReading(board:Board, order:V2Delegation, reading?:Reading) {
  if (reading && reading.token !== agreementToken(board,order)) workspaceError(409,'工单约定、授权或对话分支已改变，请刷新后重试')
}
function isQuery(text:string, reading?:Reading) {
  const intent = revisionIntent(text)
  return !requestsReadOnly(text) && (intent.progress || !intent.request && reading?.proposal?.intent === 'query')
}

function revisionBase(board:Board, order:V2Delegation, expected?:string) {
  const prior = latestFinal(Object.values(board.resultNotices ?? {}), order.id, order.sessionId, agreementTrace(board,order))
  if (expected !== undefined && (!order.reporting || !prior || finalGeneration(prior) !== order.generation || prior.id !== expected)) {
    return workspaceError(409, '成果已更新或正在修订，请打开当前交付版本')
  }
  return prior
}

/** Commit the new generation with the request receipt and the recoverable dispatch. */
function beginRevision(board: Board, order: V2Delegation, requestId: string, text: string, entry: 'group' | 'follow' | 'result', expected?: string, reading?:Reading, stamp?:ComparisonClock) {
  if (text && isQuery(text,reading)) return false
  if (entry === 'group' && !actionable(text,reading?.proposal) && !changesQuoteFees(text,agreementOf(board,order).pricing)) return false
  const prior = revisionBase(board,order,entry === 'result' ? expected ?? '' : undefined)
  if (!order.remainingTurns) return workspaceError(409, BUDGET_USED)
  advance(board, order)
  saveAgreement(board,order,entry,requestId,text,reading,stamp)
  if (prior) {
    const revisions = board.revisions ??= {}
    revisions[order.id] = planRevision(prior,agreementOf(board,order),text,revisions[order.id])
    order.reason = '正在修订交付成果'
  }
  delete order.autoFollowUps
  return true
}

/**
 * A pass belongs to one submitted result in one version of the conversation and the order. A new submission
 * takes precedence as soon as it enters review, even when the previous pass is still shown on the order.
 * Use the same snapshot for projecting choices and for validating them inside act's write.
 */
function currentAcceptances(board: Board, workspaceId: string, sessionId: string) {
  const trace = board.dialogueTraces?.[sessionId]?.active ?? INITIAL_WORKSPACE_TRACE
  const current = new Map<string, AcceptanceRecord>()
  for (const order of board.delegations) {
    if (order.workspaceId !== workspaceId || order.sessionId !== sessionId || order.deletedAt || orderEnded(order) ||
        order.acceptance?.verdict !== 'pass') continue
    const row = board.acceptances?.[order.acceptance.turnId]
    if (row?.pass && row.posted && !row.cancelled && !row.completedAt && row.state === 'done' &&
        row.workspaceId === workspaceId && row.sessionId === sessionId && row.orderId === order.id &&
        row.generation === order.generation && (row.traceId ?? INITIAL_WORKSPACE_TRACE) === trace) current.set(order.id, row)
  }
  if (current.size) for (const other of Object.values(board.acceptances ?? {})) {
    const row = current.get(other.orderId)
    if (row && other !== row && other.workspaceId === workspaceId && other.sessionId === sessionId &&
        other.generation === row.generation && (other.traceId ?? INITIAL_WORKSPACE_TRACE) === trace &&
        (other.at > row.at || other.at === row.at && other.state === 'pending')) current.delete(other.orderId)
  }
  return current
}
const STALE_ACCEPTANCE = '要求或成果已更新，请查看当前成果后再确认。'

/**
 * The liaison message a choice was taken on (`from`), checked against the order and the choice: completing from held
 * owner words or a passing acceptance verdict, or undoing a completion by the owner's words. Each is taken once.
 */
function messageOrigin(board: Board, order: V2Delegation, from: unknown, action: unknown) {
  if (typeof from !== 'string' || !from) return workspaceError(400, '请选择有效的消息')
  const stale = () => workspaceError(409, '这个选项已经处理过或已失效，请刷新对话')
  const command = Object.entries(board.commands ?? {}).find(([, row]) => row.noteMessageId === from && row.orderId === order.id && row.workspaceId === order.workspaceId)
  if (command) {
    const [requestId, row] = command
    if (choiceTaken(board, requestId, row)) return stale()
    if (row.outcome === 'held' && !orderEnded(order)) {
      if (!row.closeChoice && action === 'complete') return {kind: 'command' as const, requestId, row}
      if (row.closeChoice && action === 'cancel' && order.generation === row.generation
        && (row.traceId ?? INITIAL_WORKSPACE_TRACE) === (board.dialogueTraces?.[row.sessionId]?.active ?? INITIAL_WORKSPACE_TRACE)) {
        return {kind: 'command' as const, requestId, row}
      }
    }
    if (action === 'reopen' && row.outcome === 'completed' && order.status === 'done' && order.completedFrom === requestId) return {kind: 'command' as const, requestId, row}
    return stale()
  }
  const review = Object.values(board.acceptances ?? {}).find(row => row.messageId === from && row.orderId === order.id && row.workspaceId === order.workspaceId)
  if (review) {
    if (action !== 'complete' || review.completedAt) return stale()
    if (currentAcceptances(board, order.workspaceId, order.sessionId).get(order.id) !== review) return workspaceError(409, STALE_ACCEPTANCE)
    return {kind: 'acceptance' as const, row: review}
  }
  return workspaceError(404, '这张工单的对话里没有这条消息')
}
/** The choices of the liaison messages of a session with their current state. */
const ACTION_LABEL = {complete: '确认收单', completeSchedule: '收单并停止周期安排', cancel: '确认关闭工单', reopen: '撤销', forward: '继续交给执行者'}
/** Why a finished, cancelled or paused order takes no more turns. */
export const stoppedReason = (order: V2Delegation) => order.status === 'done' ? '这张工单已完成，重新打开后才能继续' : '关联工单已取消或暂停，请先查看工单'
/** Request ids of the liaison's automatic follow-ups after its acceptance review. */
const AUTO_FOLLOW_UP = 'accept-'
export const INTERJECTION_UNKNOWN = '这句话的送达结果待核对，请先查看原会话'
type LegacyDelegation = V2Delegation & { legacyTicketId: string }
interface RetiredOrders {
  orders: LegacyDelegation[]
  sessions: V2Session[]
}
export interface EngagementJob {
  verification?: ReviewMeter
  id: string
  workspaceId: string
  sessionId: string
  traceId?: string
  seq: number
  orderId?: string
  generation?: number
  triggerSeq?: number
  intakeSeq?: number
  turn: 'liaison' | 'member' | 'owner'
  memberId?: string
  answerTo?: string
  decision?: EngagementDecision
  until?: string
  waitForMember?: string
  attempts?: number
  done?: true
}
interface StoredOwnerAction extends Omit<OwnerAction, 'workspaceName' | 'sessionTitle'> {
  traceId?: string
  generation?: number
  answerMessageId?: string
  interruptedJob?: string
  resolved?: true
}

export interface Board {
  schema: 1 | 2
  dialogueTraces?: Record<string, WorkspaceTraceState>
  portraits?: Record<string, SpeakerPortraits>
  personalWorkspaceId?: string
  /** Committed with the assignment, removed in the same write as the first turn reservation. */
  starts?: AssignmentStart[]
  signupStarts?: AssignmentStart[]
  workspaces: V2Workspace[]
  workspaceDisplayOrder?: string[]
  delegations: V2Delegation[]
  sessions: V2Session[]
  decisions: V2Decision[]
  followups?: Record<string, OrderFollowupState>
  agreements?: Record<string,Agreement[]>
  originals?: Record<string,V2OrderOriginal>
  /** Immutable creation receipts for owner-entered forms. A model can later rewrite the public promise. */
  ownerForms?: Record<string,string>
  projectInstructions?: Record<string,{revision:string; text:string}>
  resultNotices?: Record<string, StoredResult>
  /** The version the owner chose to revise. Only the current turn can inherit from its predecessor. */
  revisions?: Record<string,RevisionPlan>
  resultNoticesBackfilled?: boolean
  /** Roster groups: the last ledger line whose results were published (lines after it are checked next). */
  groupResultsChecked?: Record<string, number>
  engagementJobs?: Record<string, EngagementJob>
  ownerActions?: Record<string, StoredOwnerAction>
  groupEvidence?: Record<string, StoredResult>
  liaisonTurns?: Record<string, LiaisonTurn>
  acceptances?: Record<string, AcceptanceRecord>
  /** Owner words about the order itself (completing it), by request id. */
  commands?: Record<string, OwnerCommand>
  /** Liaison work for roster groups whose group line is not posted yet. */
  groupStarts?: GroupStart[]
  /**
   * ④：工单产物（交办说明、简介）的个人记忆印章，按工单 ID。`[]` 是已核实不带私事；没有这一项的是 ② 之前或未接入的旧单。
   * 与订单记录分开存，不进工单视图。
   */
  orderMemory?: Record<string, MemoryRef[]>
  liaisonDialogues?: Record<string, LiaisonDialogueRecord>
  /** Bound, changed and removed project directories of workspaces, oldest first. */
  directoryChanges?: { workspaceId: string; at: string; from?: string; to?: string }[]
  /** Workspaces archived and restored, oldest first. */
  archiveChanges?: { workspaceId: string; at: string; action: 'archive' | 'restore' }[]
  receipts: Record<string, Receipt>
  /** Older boards can be opened before the owner runs the offline cleanup. */
  retiredOrders?: RetiredOrders
}
type Body = Record<string, unknown>
export interface Mutation { id: string; key: string; hash: string }

export const workspaceScope = (root: string) => createHash('sha256').update('dsh-chief:superhub:').update(realpathSync(root)).digest('hex').slice(0, 32)
export const workspaceBoardFile = (scope: string) => join('ops','superhub-v2',workspaceFingerprint(scope) + '.json')

const ACCESS_ONLY = Symbol('access-only')
const ACCESS_RECEIPT = '该请求已将工单收窄为只读，当时可用对话额度不足，其他要求未派发'
const BUDGET_USED = '这张工单的对话额度已用完'

const orderActionNeedsSession = (action: unknown) => action !== 'complete' && action !== 'cancel'

/** Undefined means a change is possible. Null means the requested state is already satisfied. */
function orderActionPrecondition(order: V2Delegation, action: unknown): string | null | undefined {
  if (order.status === 'closed') return action === 'cancel' ? null : '这张工单已经关闭'
  if (order.status === 'done') {
    if (action === 'complete') return null
    if (action !== 'reopen') return '这张工单已经完成，重新打开后才能继续'
    return
  }
  if (action === 'reopen' || action === 'pause' && order.paused) return null
  if (action === 'resume') {
    if (!order.remainingTurns) return BUDGET_USED
    if (!order.paused && order.status !== 'waiting') return null
  }
}
export const UNKNOWN_TURN = '上次发言的派发结果待核对，请先查看原会话'
const now = () => new Date().toISOString()

export function mutationKey(path: string[], body: Body): Mutation {
  const id = body.requestId
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return workspaceError(400, '请提供有效的请求标识')
  // Prefixing also keeps caller-chosen object keys away from Object.prototype.
  return { id, key: 'req-' + id, hash: workspaceFingerprint([path, body]) }
}
export function assignmentTurn(workspaceId: string, sessionId: string, requestId: string, text: string, workOrderId?: string, inputAttachments?: ChatInputAttachment[]) {
  return mutationKey(['v2', 'workspaces', workspaceId, 'sessions', sessionId, 'messages'], { requestId, text, ...(workOrderId && {workOrderId}),
    ...inputAttachments?.length && {inputAttachments: inputAttachments.map(({id, name}) => [id, name])} })
}
function field(value: unknown, label: string, max: number, fallback?: string) {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'string' || !value.trim() || value.length > max) return workspaceError(400, '请填写有效的' + label)
  return value.trim()
}
/** A follow-up time the owner gave is kept (never shown); a new order gets no default. */
function nextCheck(value: unknown) {
  if (typeof value !== 'string' || !/(Z|[+-]\d{2}:\d{2})$/i.test(value) || !Number.isFinite(Date.parse(value))) {
    return workspaceError(400, '复查时间需要包含日期、时间和时区')
  }
  return new Date(value).toISOString()
}
/** The liaison's words when the owner's request lands on an archived workspace (assign, follow, directory, staff, same name). */
export const archivedRefusal = (name: string) => '「' + name + '」已归档，请先在工作区页恢复'
/** The personal workspace (「我的交办」) stays the liaison's default and cannot be archived. */
export const PERSONAL_NOT_ARCHIVABLE = '「我的交办」不能归档'
/** Shown on 「归档」 while work is in flight (a coding turn, a turn waiting for its directory, a busy group member). */
export const ARCHIVE_RUNNING = '有回合正在运行，请等它结束或叫停后再归档'
/** Every write to a workspace's content checks this first: an archived workspace takes nothing new until it is restored. */
function writable(board: Board, workspaceId: string | undefined) {
  if (board.workspaces.some(row => row.id === workspaceId && workspaceArchived(row))) workspaceError(409, WORKSPACE_ARCHIVED)
}
const ORDER_DELETED = '这张工单已删除'
const SESSION_DELETED = '这场会话已删除'
function orderRecord(board: Board, workspaceId: string, id: string) {
  return board.delegations.find(row => row.workspaceId === workspaceId && row.id === id)
}
function sessionRecord(board: Board, workspaceId: string, id: string) {
  return board.sessions.find(row => row.workspaceId === workspaceId && row.id === id)
}
function deletedReason(board: Board, workspaceId: string, sessionId: string, orderId?: string) {
  if (sessionRecord(board, workspaceId, sessionId)?.deletedAt) return SESSION_DELETED
  if (orderId && orderRecord(board, workspaceId, orderId)?.deletedAt) return ORDER_DELETED
}
function findDelegation(board: Board, workspaceId: string, id: string): V2Delegation {
  const order = orderRecord(board, workspaceId, id) ?? workspaceError(404, '这个工作区没有这张工单')
  if (order.deletedAt) return workspaceError(410, ORDER_DELETED)
  return order
}
function findSession(board: Board, workspaceId: string, id: string): V2Session {
  const session = sessionRecord(board, workspaceId, id) ?? workspaceError(404, '这个工作区没有这场会话')
  if (session.deletedAt) return workspaceError(410, SESSION_DELETED)
  return session
}
function newBoard(): Board {
  return { schema: 2, workspaces: [], delegations: [], sessions: [], decisions: [], receipts: {} }
}

function displayWorkspaces(board: Board): V2Workspace[] {
  if (!Array.isArray(board.workspaceDisplayOrder)) return board.workspaces
  const remaining = new Map(board.workspaces.map(space => [space.id, space]))
  const ordered: V2Workspace[] = []
  for (const id of board.workspaceDisplayOrder) {
    const space = remaining.get(id)
    if (!space) continue
    ordered.push(space)
    remaining.delete(id)
  }
  return [...ordered, ...remaining.values()]
}

function workspaceIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === 'string' && !!id) && new Set(value).size === value.length
}

function parseBoard(raw: string) {
  return validateBoard(JSON.parse(raw))
}

export function validateBoard(board: Board): Board {
  if ((board?.schema !== 1 && board?.schema !== 2) || ![board.workspaces, board.delegations, board.sessions, board.decisions].every(Array.isArray)
    || !board.receipts || typeof board.receipts !== 'object' || Array.isArray(board.receipts)
    || board.retiredOrders && (!Array.isArray(board.retiredOrders.orders) || !board.retiredOrders.orders.every(isLegacyOrder)
      || !Array.isArray(board.retiredOrders.sessions))) throw new Error('工作区数据格式无效')
  return board
}

export function isLegacyOrder(order: V2Delegation): order is LegacyDelegation {
  return 'legacyTicketId' in order && typeof order.legacyTicketId === 'string' && /^T-\d+$/.test(order.legacyTicketId)
}

/** Source records remain available to the explicit cleanup if this brain is opened first. */
function retireLegacyOrders(board: Board, scope: string, activeSessionIds: ReadonlySet<string> = new Set()): RetiredOrders {
  const prior = board.retiredOrders ?? {orders:[],sessions:[]}
  const orders = [...prior.orders, ...board.delegations.filter(isLegacyOrder)]
  if (!orders.length) return prior
  const orderIds = new Set(orders.map(order => order.id))
  board.delegations = board.delegations.filter(order => !orderIds.has(order.id))
  const sessionIds = new Set(prior.sessions.map(session => session.id))
  const sharedSessions = new Set(activeSessionIds)
  for (const row of board.delegations) {
    sharedSessions.add(row.sessionId)
    for (const id of row.historySessionIds ?? []) sharedSessions.add(id)
  }
  for (const row of Object.values(board.receipts)) {
    if (row.kind === 'interject' && !orderIds.has(row.workOrderId ?? '') ||
      row.kind === 'turn' && (!row.reserved.length || row.reserved.some(hold => !orderIds.has(hold.id)))) sharedSessions.add(row.sessionId)
  }
  const synthetic = new Set(orders.map(order => 'native-' + workspaceFingerprint([scope,order.legacyTicketId]).slice(0,32)))
  const sessions = [...prior.sessions]
  board.sessions = board.sessions.filter(session => {
    if (!synthetic.has(session.id) || sharedSessions.has(session.id) || session.delegationIds.some(id => !orderIds.has(id))) return true
    sessions.push(session)
    sessionIds.add(session.id)
    return false
  })
  const detach = (session: V2Session) => { session.delegationIds = session.delegationIds.filter(id => !orderIds.has(id)) }
  for (const session of board.sessions) detach(session)
  board.decisions = board.decisions.filter(row => !orderIds.has(row.delegationId))
  const reports = new Set<string>()
  for (const id of orderIds) {
    for (const report of board.followups?.[id]?.reports ?? []) reports.add(report.id)
    delete board.followups?.[id]
    delete board.agreements?.[id]
    delete board.revisions?.[id]
    delete board.originals?.[id]
    delete board.ownerForms?.[id]
  }
  for (const id of sessionIds) { delete board.portraits?.[id]; delete board.groupResultsChecked?.[id] }
  for (const [key, row] of Object.entries(board.resultNotices ?? {})) {
    if (orderIds.has(row.orderId) || sessionIds.has(row.sessionId)) delete board.resultNotices![key]
  }
  const staleRequests = new Set<string>()
  for (const [key, row] of Object.entries(board.acceptances ?? {})) {
    if (!orderIds.has(row.orderId) && !sessionIds.has(row.sessionId)) continue
    staleRequests.add(key)
    if (row.followUp) staleRequests.add(row.followUp)
    delete board.acceptances![key]
  }
  const activeStart = (start: AssignmentStart) => {
    if (!sessionIds.has(start.sessionId) && !orderIds.has(start.delegationId ?? '')) return true
    staleRequests.add(start.requestId)
    return false
  }
  if (board.starts) board.starts = board.starts.filter(activeStart)
  if (board.signupStarts) board.signupStarts = board.signupStarts.filter(activeStart)
  for (const [key, row] of Object.entries(board.receipts)) {
    let retired = staleRequests.has(key.slice(4))
    if (row.kind === 'mutation') {
      const value = row.result
      retired ||= 'delegation' in value && orderIds.has(value.delegation.id) || 'session' in value && sessionIds.has(value.session.id)
      if (!retired && 'session' in value) detach(value.session)
    } else if (row.kind === 'turn') {
      const retained = row.reserved.filter(hold => !orderIds.has(hold.id))
      retired ||= sessionIds.has(row.sessionId) || row.reserved.length > 0 && !retained.length
      row.reserved = retained
    } else if (row.kind === 'interject') {
      retired ||= sessionIds.has(row.sessionId) || orderIds.has(row.workOrderId ?? '')
    } else if (row.kind === 'followup') {
      retired ||= reports.has(row.reportId ?? '')
    }
    if (retired) {
      delete board.receipts[key]
      delete board.liaisonTurns?.[key.slice(4)]
    }
  }
  board.retiredOrders = {orders,sessions}
  return board.retiredOrders
}

export function cleanupLegacyWorkspaceBoard(raw: string, scope: string, activeSessionIds: ReadonlySet<string>) {
  const board = parseBoard(raw)
  const sources = structuredClone([...board.sessions,...(board.retiredOrders?.sessions ?? [])])
  if (board.retiredOrders && activeSessionIds.size) {
    const restore = board.retiredOrders.sessions.filter(session => activeSessionIds.has(session.id))
    board.sessions.push(...restore)
    board.retiredOrders.sessions = board.retiredOrders.sessions.filter(session => !activeSessionIds.has(session.id))
  }
  const retired = retireLegacyOrders(board,scope,activeSessionIds)
  if (!retired.orders.length) return {retired, sources, sessions:board.sessions}
  delete board.retiredOrders
  const orderIds = new Set(retired.orders.map(row => row.id))
  for (const session of board.sessions) {
    if (session.legacyMessageOrder && orderIds.has(session.legacyMessageOrder.id)) delete session.legacyMessageOrder
  }
  return {retired, sources, sessions:board.sessions, text:JSON.stringify(board) + '\n'}
}

function assignmentId(action: 'assign' | 'signup' | 'staff', sourceId: string) {
  return createHash('sha256').update(action + ':' + sourceId).digest('hex')
}

const needsWorkspaceIcon = (space: V2Workspace) =>
  !isWorkspaceIcon(space.icon) || (space.iconMode !== 'auto' && space.iconMode !== 'manual')

function recommendIcon(space: V2Workspace) {
  space.icon = recommendWorkspaceIcon(space.name, space.goal)
  space.iconMode = 'auto'
}

function workspaceColorAllocator(workspaces: readonly V2Workspace[]) {
  const counts = new Map<WorkspaceColor, number>()
  const uses = (color: WorkspaceColor) => counts.get(color) ?? 0
  for (const {color} of workspaces) if (isWorkspaceColor(color)) counts.set(color, uses(color) + 1)
  return () => {
    const color = WORKSPACE_COLORS.reduce((least, candidate) => uses(candidate) < uses(least) ? candidate : least)
    counts.set(color, uses(color) + 1)
    return color
  }
}

function newWorkspace(workspaces: readonly V2Workspace[], name: string, goal: string, owner: string,
  projectDirectory?: string, icon?: WorkspaceIcon): V2Workspace {
  const id = randomUUID(), at = now()
  const allocateColor = workspaceColorAllocator(workspaces)
  return { id, name, goal, owner, createdAt: at, color: allocateColor(), icon: icon ?? recommendWorkspaceIcon(name, goal), iconMode: icon ? 'manual' : 'auto',
    ...(projectDirectory && {projectDirectory, projectDirectoryChangedAt: at}) }
}
const CODING_ONLY = '项目目录只用于 Codex 或 Claude Code 的编程工单'
const GROUP_DIRECTORY = '本单的项目目录只能在开新群时指定：群里的成员共用一个目录，请新开一张工单（不选现有会话）'
const directoryInput = (value: unknown) => value === undefined || value === null || value === '' ? undefined : value

function executorOf(value: unknown): V2Executor {
  if (value === undefined) return 'dsh'
  if (value === 'dsh' || value === 'codex' || value === 'claude-code') return value
  return workspaceError(400, '请选择工作区团队、Codex 或 Claude Code')
}

function newSession(workspaceId: string, title: string, executor: V2Executor): V2Session {
  return { id: randomUUID(), workspaceId, title, kind: executor === 'dsh' ? 'group' : 'coding', executor,
    delegationIds: [], closed: false, createdAt: now() }
}
/** A group chat on the group engine: the liaison and the workspace's staff; `directory` when opened for an order's own. */
function rosterSession(workspaceId: string, title: string, directory?: string): V2Session {
  return { id: randomUUID(), workspaceId, title, kind: 'group', executor: 'dsh', engine: 'roster', ...(directory && {directory}),
    delegationIds: [], closed: false, createdAt: now() }
}
export const isRosterGroup = (session: Pick<V2Session, 'engine'>) => session.engine === 'roster'

export function permissionOf(value: unknown): V2CodingPermission | undefined {
  if (value === undefined) return
  if (typeof value === 'string' && (CODING_PERMISSIONS as readonly string[]).includes(value)) return value as V2CodingPermission
  return workspaceError(400, '请选择只读、仅写报告、请求批准、代为批准或完全访问')
}

function setAccess(order: V2Delegation, permission: V2CodingPermission, source: V2OrderAccess['source'],
  project?: string, at = now()) {
  const previous = order.accessHistory?.at(-1)
  if (previous) previous.revokedAt ??= at
  order.permission = permission
  if (source !== 'order') order.permissionChangedAt = at
  const access: V2OrderAccess = {permission, source, at, ...project && {project}}
  ;(order.accessHistory ??= []).push(access)
  return access
}

function narrowAccess(board: Board, order: V2Delegation, text: string) {
  // The request receipt is checked before this mutation. Even a repeated phrase is a new confirmation context.
  if (order.directory || board.workspaces.find(ws => ws.id === order.workspaceId)?.projectDirectory) {
    ;(board.projectInstructions ??= {})[order.id] = {revision:randomUUID(), text:text.trim()}
  }
  const access = order.accessHistory?.at(-1)
  if ((order.permission !== 'read-only' || access?.projectTrust) && (!text.trim() || requestsReadOnly(text))) {
    setAccess(order, 'read-only', 'instruction', order.directory ?? access?.project)
  } else if (access?.projectTrust && text.trim() !== access.projectTrust.purpose) {
    // An additional owner instruction can change purpose before a coordinator revises the brief.
    setAccess(order, 'read-only', 'purpose', access.project)
  }
}

// The last running turn can still be using a grant. A refusal to start more work
// must not also roll back the withdrawal or let a later replay revoke a fresh grant.
function withdrawOnly(board:Board, order:V2Delegation, mutation:Mutation, text:string):typeof ACCESS_ONLY {
  const previous = order.accessHistory?.length
  narrowAccess(board,order,text)
  if (order.accessHistory?.length !== previous) saveAgreement(board,order,'access',mutation.id)
  board.receipts[mutation.key] = {kind:'access-only', hash:mutation.hash}
  return ACCESS_ONLY
}

function makeDelegation(workspace: V2Workspace, sessionId: string, body: Body, turns: number, directory: string | undefined,
  origin: 'owner' | 'relay' = 'relay'): V2Delegation {
  const title = field(body.title, '工单名称', 500)
  const chosen = permissionOf(body.permission)
  const project = directory ?? workspace.projectDirectory
  // Read-only only when the owner's own words ask for it. An order the liaison opens works like one the owner opens:
  // the chosen tier, full access by default, also in a bound project (recorded with the order's access).
  const review = [title, body.promise, body.boundary, body.text, body.authorization].some(value => typeof value === 'string' && requestsReadOnly(value))
  const permission = review ? 'read-only' : chosen ?? (project ? 'full-access' : undefined)
  const order: V2Delegation = {
    ...(directory && {directory}),
    id: randomUUID(), workspaceId: workspace.id, sessionId, title, owner: field(body.owner, '负责人', 160, workspace.owner),
    promise: field(body.promise, '结果约定', 8000, title), boundary: field(body.boundary, '操作范围', 4000, '在本工作区内准备，外部操作另行授权。'),
    ...(isEngagementReporting(body.reporting) && {reporting: body.reporting}),
    status: 'accepted', ...(body.nextCheckAt !== undefined && {nextCheckAt: nextCheck(body.nextCheckAt)}), generation: 1, remainingTurns: turns, createdAt: now(),
  }
  if (permission) setAccess(order, permission, 'order', directory ?? workspace.projectDirectory, order.createdAt)
  return order
}

/** Preserve every prior source while assigning each existing order one conversation. */
function migrateBoard(board: Board) {
  board.starts = board.signupStarts ?? board.starts ?? []
  delete board.signupStarts
  const receipts = Object.values(board.receipts)
  const migratedAt = now()
  for (const session of board.sessions) {
    const original = [...new Set(session.delegationIds)]
    if (original.length > 1) session.sharedHistory = true
    else if (original.length === 1 && board.delegations.some(d => d.id === original[0] && d.workspaceId === session.workspaceId)) {
      session.legacyMessageOrder = {id: original[0]!, through: migratedAt}
    }
  }
  for (const job of board.delegations) {
    const links = board.sessions.filter(s => s.workspaceId === job.workspaceId && s.delegationIds.includes(job.id))
    const start = board.starts.find(row => row.delegationId === job.id)
    const assigned = receipts.find(r => r.kind === 'mutation' && 'delegation' in r.result && r.result.delegation.id === job.id && 'session' in r.result)
    const latest = receipts.findLast(r => r.kind === 'turn' && r.reserved.some(hold => hold.id === job.id))
    const known = [start?.sessionId, assigned?.kind === 'mutation' && 'session' in assigned.result && assigned.result.session.id,
      latest?.kind === 'turn' && latest.sessionId]
    let owner = known.map(id => links.find(s => s.id === id)).find(s => !!s) ?? links[0]
    if (!owner) {
      owner = newSession(job.workspaceId, job.title, 'dsh')
      owner.createdAt = job.createdAt
      owner.delegationIds.push(job.id)
      board.sessions.push(owner)
    }
    job.sessionId = owner.id
    const history = links.filter(s => s.id !== owner.id)
    if (history.length) job.historySessionIds = history.map(s => s.id)
    for (const session of history) session.delegationIds = session.delegationIds.filter(id => id !== job.id)
  }
  // Published request identities and their historical result stay valid across the schema change.
  for (const receipt of receipts) if (receipt.kind === 'mutation') {
    const result = receipt.result
    if ('delegation' in result) {
      const order = findDelegation(board, result.delegation.workspaceId, result.delegation.id)
      result.delegation.sessionId = order.sessionId
      if (order.historySessionIds) result.delegation.historySessionIds = [...order.historySessionIds]
    }
    if ('session' in result) {
      const original = findSession(board,result.session.workspaceId,result.session.id)
      result.session.delegationIds = [...original.delegationIds]
    }
  }
  board.schema = 2
}

/** The owning runtime already holds the brain lock. A synchronous rename commits the
 * mutation and its receipt together before another request can reserve the same work. */
export class WorkspaceV2Store {
  waitAccess?: WaitAccess

  /** Checked again on recovery and on actual execution, not just on connector read. */
  mayTakeWait(order:V2Delegation, requestId:string) {
    const row = handoffFor(this.board.followups?.[order.id]?.commitments,requestId)
    if (!row) return true
    const arrival = row.condition!.tracking!.arrival!
    return arrival.generation === order.generation && !arrival.acceptedAt && currentWait(this,order,row,this.waitAccess)
  }

  /** Only an enqueued #83 receipt can pick up an order while a plan owns it.
   * chargeGroupCall still verifies authorization and atomically claims the receipt. */
  isWaitHandoff(orderId:string, requestId?:string): boolean {
    if (!requestId) return false
    this.current()
    const arrival = handoffFor(this.board.followups?.[orderId]?.commitments,requestId)?.condition?.tracking?.arrival
    return !!arrival?.queuedAt && !arrival.claim && !arrival.acceptedAt
  }

  /** A budget claim is not proof of pickup. Only the runner can acknowledge that exact call. */
  acceptHandoff(orderId:string, requestId:string, callId:string, by:string) {
    const arrival = handoffFor(this.board.followups?.[orderId]?.commitments,requestId)?.condition?.tracking?.arrival
    if (!arrival || arrival.claim !== callId) return
    const order = this.board.delegations.find(o=>o.id===orderId && !o.deletedAt)
    if (!order || !this.mayTakeWait(order,requestId)) return
    this.commit(board=>stampPickup(board.followups?.[orderId]?.commitments,order,requestId,by))
  }

  private waitingOn(order:V2Delegation) {
    return this.board.followups?.[order.id]?.commitments
      .filter(row=>!row.resolvedAt && row.condition?.tracking && currentWait(this,order,row,this.waitAccess))
      .map(row=>row.condition!.tracking!).sort((a,b)=>a.checkAt.localeCompare(b.checkAt))[0]
  }

  private readonly file: string
  private readonly retiredOrderIds: ReadonlySet<string>
  private board: Board
  private readonly database?: BoardDatabase
  private disposed = false
  private checkedOldResults = false
  private lastResultCheck?: string

  private stamp:(at?:string)=>ComparisonClock = (at=now())=>({at,timeZone:''})
  configureAgreementClock(timeZone:string,clock?:()=>Date) {
    this.stamp=(at=clock?.().toISOString() ?? now())=>({at,timeZone})
  }

  private readonly rules: DirectoryRules
  /** New sessions (from the form, the liaison or an order) are roster groups; older sessions keep their old path. */
  readonly rosterGroups: boolean

  /**
   * `internal`: private storage outside the brain that is never a project directory (e.g. the plugin home).
   * `rosterGroups`: every new session is a group on the group engine (the host wires the engine).
   */
  constructor(readonly root: string, readonly scope: string, private readonly turnLimit = 40, options: { internal?: string[]; directoryRules?: Partial<DirectoryRules>; rosterGroups?: boolean } = {}) {
    if (!Number.isSafeInteger(turnLimit) || turnLimit < 1) throw new Error('执行额度必须是正整数')
    this.rosterGroups = options.rosterGroups === true
    this.rules = {brainRoot: root, internal: options.internal ?? [], ...options.directoryRules}
    this.file = join(root, workspaceBoardFile(scope))
    const source = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : newBoard()
    const path = databasePath(this.file, source)
    if (path) this.database = new BoardDatabase(path, scope, 'open')
    try {
      this.board = validateBoard(this.database?.snapshot() ?? source)
      this.retiredOrderIds = this.initialize()
    } catch (error) { this.database?.close(); throw error }
  }

  private initialize() {
    const scope = this.scope
    const repairIcons = this.board.workspaces.some(needsWorkspaceIcon)
    const fillColors = this.board.workspaces.some(space => !isWorkspaceColor(space.color))
    // Persist appearance metadata from the original board including legacy orders.
    if (repairIcons || fillColors) this.commit(board => {
      if (fillColors) {
        const allocateColor = workspaceColorAllocator(board.workspaces)
        const missing = board.workspaces.filter(space => !isWorkspaceColor(space.color)).sort((a,b) =>
          Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))
        for (const space of missing) space.color = allocateColor()
      }
      if (repairIcons) {
        for (const space of board.workspaces) if (needsWorkspaceIcon(space)) recommendIcon(space)
        for (const receipt of Object.values(board.receipts)) {
          if (receipt.kind === 'mutation' && 'workspace' in receipt.result) {
            const snapshot = receipt.result.workspace
            if (typeof snapshot.name === 'string' && typeof snapshot.goal === 'string' && needsWorkspaceIcon(snapshot)) recommendIcon(snapshot)
          }
        }
      }
    })
    const retired = retireLegacyOrders(this.board,scope)
    const unfinished = Object.values(this.board.receipts).some(r => r.kind === 'turn' && r.state === 'pending' || r.kind === 'interject' && r.state === 'steering')
    if (unfinished || this.board.schema === 1) this.commit(board => {
      if (board.schema === 1) migrateBoard(board)
      for (const receipt of Object.values(board.receipts)) {
        if (receipt.kind === 'turn' && receipt.state === 'pending') {
          this.settle(board, receipt, 'unknown')
          receipt.interrupted = now()
        }
        // The running turn may or may not have taken these words; they are never sent again on a guess.
        if (receipt.kind === 'interject' && receipt.state === 'steering') receipt.state = 'unknown'
      }
    })
    return new Set(retired.orders.map(order => order.id))
  }

  dispose() {
    if (!this.disposed) this.database?.close()
    this.disposed = true
  }
  private current() {
    if (this.disposed) workspaceError(409, '第二大脑已切换，请重新打开工作区')
  }

  onExperienceRevision?: (prior:StoredResult, words:string) => void
  private observeRevision(order:V2Delegation, requestId:string, text:string) {
    if (!this.onExperienceRevision || !text) return
    const plan = this.board.revisions?.[order.id]
    const prior = plan && this.board.resultNotices?.[plan.previous]
    if (prior && plan.requestId===requestId && prior.workspaceId===order.workspaceId && prior.sessionId===order.sessionId
      && prior.version===plan.previousVersion && prior.orderId===order.id && !prior.memoryRefs?.length) this.onExperienceRevision(prior,text)
  }
  onAssignment?: (order:V2Delegation, traceId:string) => void

  private commit<T>(change: (next: Board, deliveries: StoredResult[]) => T): T {
    this.current()
    const before = this.board.delegations.length
    const draft = this.database && draftBoard(this.board)
    const next = draft?.next ?? structuredClone(this.board)
    const deliveries: StoredResult[] = []
    const result = change(next, deliveries)
    if (draft && this.database) {
      try { draft.save(this.database) }
      catch { return workspaceError(503, '暂时无法保存工作区，请检查本地存储') }
    } else {
      const temporary = this.file + '.' + randomUUID() + '.tmp'
      try {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
        writeFileSync(temporary, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600 })
        renameSync(temporary, this.file)
      } catch {
        if (existsSync(temporary)) unlinkSync(temporary)
        return workspaceError(503, '暂时无法保存工作区，请检查本地存储')
      }
    }
    this.board = next
    if (this.onAssignment && next.delegations.length > before) {
      for (const order of next.delegations.slice(before)) this.onAssignment(order,agreementTrace(next,order))
    }
    // Save only after the notice was durably published. A failed copy never suppresses the original report.
    const copies = deliveries.filter(row => row.kind === 'report' && row.text.trim() &&
      orderRecord(next, row.workspaceId, row.orderId)?.permission === 'report-only')
    if (copies.length) this.saveReports(copies)
    return result
  }

  private saveReports(copies: StoredResult[]) {
    this.commit(board => {
      for (const report of copies) {
        const order = findDelegation(board, report.workspaceId, report.orderId)
        if (order.permission !== 'report-only' || orderEnded(order) || order.paused || order.sessionId !== report.sessionId) continue
        try {
          // No member-supplied names or paths. Reject links in the directory chain and never overwrite an existing file.
          const project = order.directory ?? board.workspaces.find(ws => ws.id === order.workspaceId)?.projectDirectory
          let folder = realpathSync(this.root)
          if (project && (folder === project || folder.startsWith(project + '/'))) throw new Error('成果目录不能位于源项目内')
          for (const part of ['ops', 'superhub-v2', workspaceFingerprint(this.scope) + '-reports', workspaceFingerprint(order.id)]) {
            folder = join(folder,part)
            if (!existsSync(folder)) mkdirSync(folder, {mode:0o700})
            if (realpathSync(folder) !== folder) throw new Error('成果目录已被替换')
          }
          const path = join(folder, workspaceFingerprint(report.id) + '.md')
          writeFileSync(path, report.text + '\n', {flag:'wx',mode:0o600})
          order.lastReportPath = path
          delete order.reportWriteFailed
        } catch {
          order.reportWriteFailed = true
        }
      }
    })
  }

  receipt(mutation: Mutation) {
    this.current()
    const receipt = this.board.receipts[mutation.key]
    if (receipt && receipt.hash !== mutation.hash) return workspaceError(409, '这条请求已用于另一项操作，请重新确认')
    if (receipt?.kind === 'access-only') return workspaceError(409, ACCESS_RECEIPT)
    return receipt
  }

  /** Return a partial refusal only after recording the withdrawal atomically. */
  private commitInstruction<T>(change:(board:Board) => T | typeof ACCESS_ONLY):T {
    const result = this.commit(change)
    if (result === ACCESS_ONLY) return workspaceError(409, ACCESS_RECEIPT)
    return result
  }

  /** A trace belongs to this business session. Its initial version is implicit on older boards. */
  traceState(session: Pick<V2Session, 'workspaceId' | 'id'>): WorkspaceTraceState {
    this.current()
    if (!this.board.sessions.some(row => row.workspaceId === session.workspaceId && row.id === session.id)) {
      return workspaceError(404, '找不到这场会话')
    }
    return structuredClone(this.board.dialogueTraces?.[session.id] ?? initialTraceState())
  }

  traceBinding(session: V2Session, traceId?: string): V2Session {
    const state = this.traceState(session)
    const id = traceId ?? state.active
    if (!state.traces.some(trace => trace.id === id)) return workspaceError(404, '这场会话没有这个历史版本')
    return {...session, traceId: id}
  }

  assertActiveTrace(session: Pick<V2Session, 'workspaceId' | 'id'>, expected?: string) {
    this.session(session.workspaceId, session.id)
    const active = this.board.dialogueTraces?.[session.id]?.active ?? INITIAL_WORKSPACE_TRACE
    if (expected !== undefined && expected !== active) return workspaceError(409, '对话版本已更新，请刷新后在当前对话继续')
    return active
  }

  turnTrace(session: V2Session, requestId: string): V2Session {
    const receipt = this.board.receipts['req-' + requestId]
    const traceId = receipt?.kind === 'turn' && receipt.sessionId === session.id ? receipt.traceId : undefined
    return this.traceBinding(session, traceId ?? INITIAL_WORKSPACE_TRACE)
  }

  dialogueEditReceipt(session: V2Session, mutation: Mutation) {
    const past = this.receipt(mutation)
    if (!past) return
    if (past.kind !== 'trace-edit' || past.sessionId !== session.id) return workspaceError(409, '这条请求已用于另一项操作，请重新确认')
    const edit = this.traceState(session).traces.find(trace => trace.id === past.traceId)?.edit
    if (!edit) return workspaceError(503, '暂时无法读取历史编辑回执')
    return edit
  }

  pendingDialogueEdits(): V2Session[] {
    this.current()
    return this.board.sessions.filter(session => {
      if (session.deletedAt || session.closed || workspaceArchived(this.workspace(session.workspaceId))) return false
      const state = this.board.dialogueTraces?.[session.id]
      const edit = state?.traces.find(trace => trace.id === state.active)?.edit
      return !!edit && !edit.admitted && !this.deletedReason(session.workspaceId, session.id, edit.workOrderId)
    })
  }

  /** Publish both the new cursor and the pending revision before admitting its first turn. */
  startDialogueEdit(session: V2Session, mutation: Mutation, parentId: string, anchorId: string, edit: WorkspaceDialogueEdit,
    cutoff?: {beforeSeq: number; frozenThrough: number; discarded?:ReadonlySet<string>}) {
    this.assertActiveTrace(session, parentId)
    if (this.receipt(mutation)) return workspaceError(409, '这条请求已用于另一项操作，请重新确认')
    return this.commitInstruction(board => {
      writable(board, session.workspaceId)
      const current = findSession(board, session.workspaceId, session.id)
      if (current.closed) return workspaceError(409, '这场会话已关闭，重新打开后才可编辑')
      if (edit.workOrderId) {
        const order = findDelegation(board, session.workspaceId, edit.workOrderId)
        if (order.sessionId !== session.id) return workspaceError(404, '这张工单不属于本场会话')
        if (orderEnded(order) || order.paused) return workspaceError(409, stoppedReason(order))
        if (!order.remainingTurns && requestsReadOnly(edit.text)) return withdrawOnly(board,order,mutation,edit.text)
        if (!order.remainingTurns) return workspaceError(409, BUDGET_USED)
      }
      const state = (board.dialogueTraces ??= {})[session.id] ??= initialTraceState()
      const parent = state.traces.find(trace => trace.id === parentId)!
      if (cutoff) parent.frozenThrough = cutoff.frozenThrough
      state.traces.push({id: edit.traceId, parentId, anchorId, beforeSeq: cutoff?.beforeSeq, edit})
      // Preserve conditions before the edited message. Later instructions belong only to the old branch.
      const bases = new Map<string,Agreement>()
      for (const id of current.delegationIds) {
        const history = board.agreements?.[id]
        const base = history?.findLast(row => row.source === 'initial' ||
          row.traceId === parentId && !cutoff?.discarded?.has(row.requestId) && row.source !== 'access')
        if (base) bases.set(id,base)
      }
      state.active = edit.traceId
      for (const id of current.delegationIds) delete board.revisions?.[id]
      for (const [id,base] of bases) {
        const order = board.delegations.find(row => row.id === id && !row.deletedAt)
        if (!order) continue
        const history = board.agreements![id]!
        const targeted = id === edit.workOrderId
        if (targeted) narrowAccess(board,order,edit.text)
        const next = snapshot(order,edit.traceId,targeted ? 'edit' : 'access',mutation.id,targeted ? edit.text : '',withOwnerTerms(board,order,base),undefined,this.stamp(),history.length+1)
        history.push({...next,version:history.length + 1})
      }
      if (edit.workOrderId && !bases.has(edit.workOrderId)) {
        const order = findDelegation(board,session.workspaceId,edit.workOrderId)
        narrowAccess(board,order,edit.text)
        saveAgreement(board,order,'edit',mutation.id,edit.text,undefined,this.stamp())
      }
      board.receipts[mutation.key] = {kind: 'trace-edit', hash: mutation.hash, traceId: edit.traceId, sessionId: session.id}

      // Keep the old dialogue and business outcomes. Queued words and unfinished reviews belong to the old trace.
      board.starts = (board.starts ?? []).filter(row => {
        if (row.sessionId !== session.id) return true
        dropStart(board, row)
        return false
      })
      board.groupStarts = (board.groupStarts ?? []).filter(row => row.sessionId !== session.id)
      for (const receipt of Object.values(board.receipts)) {
        if (receipt.kind === 'interject' && receipt.sessionId === session.id && (receipt.state === 'queued' || receipt.state === 'steering')) {
          receipt.state = 'stopped'
          receipt.reason = '这句话属于编辑前的对话'
        }
      }
      for (const row of Object.values(board.engagementJobs ?? {})) if (row.sessionId === session.id) row.done = true
      for (const row of Object.values(board.ownerActions ?? {})) if (row.sessionId === session.id) row.resolved = true
      for (const row of Object.values(board.acceptances ?? {})) if (row.sessionId === session.id) {
        row.cancelled = true
        row.posted = true
        if (row.state === 'pending') row.state = 'skipped'
      }
      return structuredClone(edit)
    })
  }

  finishDialogueEdit(session: V2Session, traceId: string, messageId: string, admitted = true) {
    this.assertActiveTrace(session, traceId)
    this.commit(board => {
      const edit = board.dialogueTraces?.[session.id]?.traces.find(trace => trace.id === traceId)?.edit
      if (!edit) return workspaceError(409, '对话版本已更新，请刷新')
      if (edit.messageId && edit.messageId !== messageId) return workspaceError(409, '编辑结果需要核对')
      edit.messageId = messageId
      if (admitted) edit.admitted = true
    })
  }

  private write<T extends MutationResult>(mutation: Mutation, change: (board: Board) => T): T {
    const past = this.receipt(mutation)
    // receipt() matched the operation path and exact body, so the persisted result has this command's shape.
    if (past?.kind === 'mutation') {
      const result = past.result
      if ('session' in result) this.session(result.session.workspaceId, result.session.id)
      if ('delegation' in result) this.delegation(result.delegation.workspaceId, result.delegation.id)
      return result as T
    }
    return this.commit(board => {
      const result = change(board)
      board.receipts[mutation.key] = { kind: 'mutation', hash: mutation.hash, result: structuredClone(result) }
      return result
    })
  }

  /** Every workspace, archived ones included (`workspace(id)` reads through it). */
  list() { this.current(); return this.board.workspaces }
  /** The owner's display preference applies only to the workspace index. */
  displayList() { this.current(); return displayWorkspaces(this.board) }
  /** The liaison's default workspace 「我的交办」, once it exists. */
  personalWorkspaceId(): string | undefined { this.current(); return this.board.personalWorkspaceId }
  /** The workspace page the owner speaks from. An archived workspace is no target (`archived`: read it anyway). */
  focus(context?: IntakeContext, archived = false) {
    this.current()
    if (context?.surface !== 'workspace' || !context.selectedId) return
    const workspace = this.board.workspaces.find(row => row.id === context.selectedId)
    if (!workspace || !archived && workspaceArchived(workspace)) return
    const session = context.sessionId ? sessionRecord(this.board, workspace.id, context.sessionId) : undefined
    const activeTrace = session && (this.board.dialogueTraces?.[session.id]?.active ?? INITIAL_WORKSPACE_TRACE)
    if (!session || session.deletedAt || context.sessionTraceId && activeTrace !== context.sessionTraceId) {
      return {workspace, session:undefined, order:undefined}
    }
    const order = context.workOrderId ? orderRecord(this.board, workspace.id, context.workOrderId) : undefined
    return {workspace, session, order:order?.sessionId === session.id && !order.deletedAt ? order : undefined}
  }
  isRetiredOrder(id: string | undefined): boolean {
    return !!id && this.retiredOrderIds.has(id)
  }
  speakerPortraits(workspaceId: string, sessionId: string, ids: string[], staff?:Pick<WorkspaceStaffStore,'speakerPortraits'>): SpeakerPortraits {
    this.current()
    this.session(workspaceId, sessionId)
    const known = staff?.speakerPortraits(ids,[{conversation:groupLeadId(this.scope,workspaceId,sessionId),kind:'staff'}])
    const previous = this.board.portraits?.[sessionId] ?? {}
    const liaison = liaisonSpeakerId(groupLeadId(this.scope,workspaceId,sessionId))
    const fixed = {...known, ...(ids.includes(liaison) && {[liaison]: liaisonPortrait})}
    const seeded = Object.keys(fixed).length ? {...previous,...fixed} : previous
    // The liaison's look is reserved before it first speaks (an acceptance verdict can come after the members), so
    // no member of this conversation is given the same portrait.
    const reserved = !Object.hasOwn(seeded, liaison)
    const pool = reserved ? {...seeded, [liaison]: liaisonPortrait} : seeded
    const allocated = registerSpeakers(pool, ids)
    if (allocated === pool) return seeded
    this.commit(board => {
      const generic = Object.entries(allocated).filter(([id])=>!Object.hasOwn(pool,id))
      board.portraits ??= {}
      board.portraits[sessionId] = {...previous,...Object.fromEntries(generic)}
    })
    if (!reserved) return allocated
    const {[liaison]: _liaison, ...portraits} = allocated
    return portraits
  }
  workspace(id: string) { return this.list().find(w => w.id === id) ?? workspaceError(404, '找不到这个工作区') }
  /** Only an existing assignment receipt may bind a new liaison action to this owner turn. */
  assignedOrder(sourceId: string): V2Delegation | undefined {
    this.current()
    const receipt = this.board.receipts['req-' + assignmentId('signup', sourceId)] ??
      this.board.receipts['req-' + assignmentId('assign', sourceId)]
    if (receipt?.kind === 'mutation' && 'delegation' in receipt.result) {
      const original = receipt.result.delegation
      return this.delegation(original.workspaceId, original.id)
    }
  }

  agreement(order:V2Delegation) {
    this.current()
    return structuredClone(agreementOf(this.board,order))
  }

  earlierComparisons(order:V2Delegation,traceId:string) {
    const history=this.board.agreements?.[order.id] ?? []
    return new Map(history.flatMap(row=>row.traceId===traceId && row.generation<order.generation && row.criteria.comparison
      ? [[row.generation,structuredClone(row.criteria.comparison)] as const] : []))
  }

  publishedAgreement(notice:StoredResult) {
    if (!notice.agreementVersion) return
    const row=this.board.agreements?.[notice.orderId]?.[notice.agreementVersion-1]
    if (row && row.generation===finalGeneration(notice) && row.traceId===(notice.traceId??INITIAL_WORKSPACE_TRACE)) return agreementView(row)
  }

  agreementContext(order:V2Delegation) {
    this.current()
    const trace = agreementTrace(this.board,order)
    const prior = latestFinal(Object.values(this.board.resultNotices ?? {}),order.id,order.sessionId,trace)
    return {token:agreementToken(this.board,order), published:!!prior && finalGeneration(prior) === order.generation}
  }

  /** Interpret once before first dispatch. A late response cannot revise another generation. */
  interpretInitial(order:V2Delegation, reading:Reading) {
    const current = this.delegation(order.workspaceId,order.id)
    assertReading(this.board,current,reading)
    if (current.generation !== 1 || this.agreement(current).interpreted || orderEnded(current) || current.paused) return
    this.commit(board => {
      const live = findDelegation(board,order.workspaceId,order.id)
      const previous = agreementOf(board,live)
      const history = (board.agreements ??= {})[order.id] ??= [previous]
      const text = this.ownerReportWords(live)
      const refined = snapshot(live,agreementTrace(board,live),'initial',previous.requestId,
        text || live.promise,undefined,reading.proposal)
      const supplier=text && !previous.pricing?.cancelled && !previous.pricing?.supplier && refined.pricing?.supplier
      // No work has run yet. Finalize this same initial version once, with additive model evidence only.
      history[history.length-1] = {...previous,interpreted:true,
        ...supplier && previous.pricing && {pricing:{...previous.pricing,supplier,supplierUnresolved:undefined,supplierChecked:true}},
        criteria:{...refined.criteria,...previous.criteria.comparison && {comparison:previous.criteria.comparison}},change:{
        added:refined.criteria.names,removed:[],files:refined.criteria.minFiles,images:refined.criteria.images}}
    })
  }

  ownerReportWords(order: V2Delegation) {
    this.current()
    return ownerWords(this.board,order)
  }

  groupQuery(requestId:string) {
    this.current()
    const row = this.board.receipts['req-' + requestId]
    return row?.kind === 'group-say' && row.query === true
  }

  /** Recover only the exact owner clause from this order's active messages.
   * Never fetch a deleted message or cross a branch to fill in an absent source. */
  comparisonSources(order:V2Delegation,ownerWords:readonly {text:string;ref?:string}[]) {
    const live=this.agreement(order)
    const history=this.board.agreements?.[order.id]
    const words=new Map([...ownerWords,{text:this.ownerReportWords(order),ref:undefined}]
      .map(item=>[workspaceFingerprint(item.text)+'/'+(item.ref??''),item.text]))
    const quotes:Record<string,string>={}
    for (const [field,ref] of Object.entries(live.criteria.comparison?.sources ?? {})) {
      const row=history?.[ref.version-1]
      if (!row || row.version!==ref.version) continue
      const text=words.get(row.instructionHash+'/'+row.requestId) ?? words.get(row.instructionHash+'/')
      if (text && ref.end-ref.start<=240 && ref.start>=0 && ref.end<=text.length) quotes[field]=text.slice(ref.start,ref.end).trim()
    }
    return {version:live.version,quotes}
  }

  // Authorize the exact owner supplement against the persisted turn,
  // never an arbitrary quote found in the conversation.
  nativeOwnerSupplements(session:V2Session,orderId:string) {
    return Object.entries(this.board.receipts).flatMap(([key,r])=>
      r.kind==='turn' && r.ownerWords && r.sessionId===session.id && r.reserved.some(row=>row.id===orderId) &&
        r.state!=='unsent' ? [{id:key.slice(4),hash:r.hash}] : [])
  }

  ownerSupplement(ref:string, orderId?:string, quote?:string) {
    const entry = this.board.receipts['req-' + ref]
    if (entry?.kind === 'follow' && entry.ownerWords === true) return true
    // Result-page revisions have a UI mutation id and a distinct group
    // dispatch id. Bind that dispatch to this order and the exact instruction.
    return !!orderId && !!quote && !!this.board.agreements?.[orderId]?.some(row=>
      row.source==='result' && row.requestId===ref && row.instructionHash===workspaceFingerprint(quote))
  }

  orderOriginal(workspaceId:string, orderId:string) {
    this.current()
    this.delegation(workspaceId,orderId)
    return this.board.originals?.[orderId] ?? workspaceError(404, '这张工单没有已留存的原始交办。')
  }

  orderLabel(workspaceId:string, orderId:string) {
    return this.reference(workspaceId, 'order', orderId)?.title
  }

  /** Match a historical order reference without replacing it with a similarly named live order. */
  orderReferences() {
    this.current()
    return this.board.delegations.filter(order => !this.isRetiredOrder(order.id))
  }

  /** Reopening clears completion fields from the live order, while the original completion remains in its receipt. */
  hasOrderCompletionAtOrAfter(order: Pick<V2Delegation, 'workspaceId' | 'id'>, at: number) {
    this.current()
    const completed = (workspaceId: string, id: string, stamp: string | undefined) =>
      workspaceId === order.workspaceId && id === order.id && stamp !== undefined && Date.parse(stamp) >= at
    return Object.values(this.board.receipts).some(receipt => {
      if (receipt.kind !== 'mutation' || !('delegation' in receipt.result)) return false
      const saved = receipt.result.delegation
      return saved.status === 'done' && completed(saved.workspaceId, saved.id, saved.completedAt)
    }) || Object.values(this.board.commands ?? {}).some(row =>
      row.outcome === 'completed' && completed(row.workspaceId, row.orderId, row.at))
  }

  /** An already handled liaison turn stays bound even if the source summary ages out. Validate its hash before replay. */
  liaisonOrderActionRef(requestId: string) {
    this.current()
    const receipt = this.board.receipts['req-' + requestId]
    if (receipt?.kind === 'mutation' && 'delegation' in receipt.result) {
      return {workspaceId: receipt.result.delegation.workspaceId, orderId: receipt.result.delegation.id}
    }
  }

  /** Old liaison assignments can be identified by their joint workspace/order/session receipt and unchanged auto-generated labels. */
  restoreAssignmentBriefs(ownerSources:() => {requestId:string;text:string}[], evidence?:V2DialogueSource['briefEvidence']) {
    type Assignment = {workspace:V2Workspace;delegation:V2Delegation;session:V2Session}
    const candidates:{key:string;receipt:Assignment}[] = []
    const explicitSessions = new Set<string>()
    for (const [key,saved] of Object.entries(this.board.receipts)) {
      if (saved.kind !== 'mutation') continue
      const captured = saved.result
      if ('session' in captured && !('delegation' in captured)) explicitSessions.add(captured.session.id)
      if (!('workspace' in captured && 'session' in captured && 'delegation' in captured)) continue
      const receipt = captured as Assignment
      if (this.board.originals?.[receipt.delegation.id]?.complete) continue
      if (!receipt.delegation.hasOriginal && receipt.delegation.title !== receipt.delegation.promise.trim().slice(0,200)) continue
      candidates.push({key,receipt})
    }
    if (!candidates.length) return
    const owners = new Map<string,string>()
    for (const source of ownerSources()) {
      owners.set('req-'+assignmentId('assign',source.requestId),source.text)
      owners.set('req-'+assignmentId('signup',source.requestId),source.text)
    }
    for (const {key,receipt} of candidates) {
      const before = receipt.delegation
      const order = this.board.delegations.find(row => row.id === before.id && row.workspaceId === receipt.workspace.id)
      if (!order || deletedReason(this.board, order.workspaceId, order.sessionId, order.id)) continue
      const session = this.session(order.workspaceId,order.sessionId), turnId = 'start-'+key.slice('req-'.length)
      const journal = evidence?.(session,turnId,order.id)
      const previous = this.board.originals?.[order.id]
      const stored = previous?.text ?? before.promise
      const original = [owners.get(key),this.board.starts?.find(row => row.requestId === turnId && row.delegationId === order.id)?.text,journal?.text]
        .find(text => typeof text === 'string' && text.trim().startsWith(stored.trim()))
      if (previous && !original) continue
      const text = original ?? stored
      const brief = interimOrderBrief(text,journal?.report)
      this.commit(board => {
        const current = findDelegation(board,order.workspaceId,order.id)
        const room = findSession(board,order.workspaceId,order.sessionId)
        if (room.id === receipt.session.id && !explicitSessions.has(room.id) && receipt.session.delegationIds[0] === order.id &&
          room.title === before.title && receipt.session.title === before.title) room.title = brief.sessionTitle ?? brief.title
        if (current.title === before.title) current.title = brief.title
        if (current.promise === before.promise) current.promise = brief.promise
        current.hasOriginal = true
        const originals = board.originals ??= {}
        originals[order.id] = {text,complete:original !== undefined}
      })
    }
  }

  followupState(workspaceId: string, orderId: string): OrderFollowupState {
    this.current()
    this.delegation(workspaceId, orderId)
    return this.board.followups?.[orderId] ?? { commitments: [], reports: [] }
  }

  scheduledFollowups() {
    this.current()
    const archived = new Set(this.board.workspaces.filter(workspaceArchived).map(row => row.id))
    return this.board.delegations.filter(order => !order.paused && !orderEnded(order) && !archived.has(order.workspaceId) &&
      !deletedReason(this.board, order.workspaceId, order.sessionId, order.id) &&
      this.board.followups?.[order.id]?.schedule?.enabled)
  }

  /** Linear scan over the existing board, once per host sweep. */
  waitingOrders(orderId?:string) {
    this.current()
    const excluded = new Set(this.board.workspaces.filter(workspaceArchived).map(row=>row.id))
    return this.board.delegations.flatMap(order=>{
      if (orderId && order.id!==orderId || order.paused || orderEnded(order) || order.deletedAt ||
        excluded.has(order.workspaceId) || this.isRetiredOrder(order.id)) return []
      const commitments = this.board.followups?.[order.id]?.commitments
      return commitments?.some(row=>row.condition?.tracking) ? [{order,commitments}] : []
    })
  }

  followupsIn(workspaceId: string, sessionId?: string) {
    this.workspace(workspaceId)
    if (sessionId) this.session(workspaceId, sessionId)
    return this.board.delegations.flatMap(order => {
      if (order.workspaceId !== workspaceId || order.deletedAt || sessionId && sessionId !== order.sessionId) return []
      const commitments = this.board.followups?.[order.id]?.commitments
      return commitments?.length ? [{order, commitments}] : []
    })
  }

  saveFollowup(workspaceId: string, orderId: string, generation: number, mutation: Mutation,
    change: (state: OrderFollowupState, order: V2Delegation, cancel: (reason:string)=>void) => string | undefined, notifyWeekly = false) {
    const past = this.receipt(mutation)
    if (past?.kind === 'followup') return past.reportId
    return this.commit((board, deliveries) => {
      writable(board, workspaceId)
      const order = findDelegation(board, workspaceId, orderId)
      if (order.generation !== generation) return workspaceError(409, '工单指示已变更，请重新打开工单')
      const records = board.followups ??= {}
      const state = records[orderId] ??= { commitments: [], reports: [] }
      const reportId = change(state, order, reason => closeOrder(board,order,reason))
      if (reportId && notifyWeekly) {
        const report = state.reports.find(row => row.id === reportId)!
        const notice = weeklyResult(this.scope, this.workspace(workspaceId), order, report)
        const notices = board.resultNotices ??= {}
        if (!notices[notice.id]) deliveries.push(notice)
        notices[notice.id] ??= notice
      }
      board.receipts[mutation.key] = { kind: 'followup', hash: mutation.hash, ...(reportId && {reportId}) }
      return reportId
    })
  }

  startResultBackfill(since: number) {
    this.current()
    if (this.checkedOldResults || this.board.resultNoticesBackfilled) return
    const old = Object.entries(this.board.receipts).flatMap(([key,turn]) =>
      turn.kind === 'turn' && (turn.state === 'sent' || turn.state === 'unknown') && !turn.resultCheck && turn.reserved.length === 1 && Date.parse(turn.at) >= since
        ? [{key,at:turn.at}] : []).sort((a,b) => b.at.localeCompare(a.at)).slice(0,15)
    if (old.length) this.commit(board => {
      for (const {key} of old) (board.receipts[key] as Turn).resultCheck = 'pending'
      board.resultNoticesBackfilled = true
    })
    this.checkedOldResults = true
  }

  uncheckedResults(requestId?: string) {
    this.current()
    const rows = []
    for (const [key, turn] of Object.entries(this.board.receipts)) {
      if (turn.kind !== 'turn' || turn.state !== 'sent' && turn.state !== 'unknown' || turn.resultCheck !== 'pending' || turn.reserved.length !== 1 ||
        requestId && key !== 'req-' + requestId) continue
      const order = this.board.delegations.find(row => row.id === turn.reserved[0]!.id && row.sessionId === turn.sessionId)
      if (order && !deletedReason(this.board, order.workspaceId, order.sessionId, order.id)) rows.push({requestId: key.slice(4), order, at: turn.at, state:turn.state})
    }
    rows.sort((a,b) => b.at.localeCompare(a.at) || a.requestId.localeCompare(b.requestId))
    if (rows.length <= 15) return rows
    // A missing native journal stays retryable without blocking deliveries behind it.
    const start = (rows.findIndex(row => row.requestId === this.lastResultCheck) + 1) % rows.length
    const batch = rows.slice(start, start + 15)
    if (batch.length < 15) batch.push(...rows.slice(0,15 - batch.length))
    this.lastResultCheck = batch.at(-1)!.requestId
    return batch
  }

  publishResults(requestId: string, notices: StoredResult[]) {
    const key = 'req-' + requestId
    const turn = this.board.receipts[key]
    if (turn?.kind !== 'turn' || turn.state !== 'sent' || turn.resultCheck === 'done') return
    this.commit((board, deliveries) => {
      const receipt = board.receipts[key] as Turn
      let fresh = 0
      for (const notice of notices) {
        if (deletedReason(board, notice.workspaceId, notice.sessionId, notice.orderId)) continue
        const order = findDelegation(board, notice.workspaceId, notice.orderId)
        if (order.sessionId !== notice.sessionId || receipt.sessionId !== order.sessionId || !receipt.reserved.some(r => r.id === order.id)) {
          return workspaceError(409, '这份报告的负责工单已经变更')
        }
        const saved = board.resultNotices ??= {}
        if (!saved[notice.id]) { fresh++; deliveries.push(notice) }
        saved[notice.id] ??= notice
      }
      receipt.resultCheck = 'done'
      // New results are reviewed once against the order's promise, in the same write that publishes them.
      const hold = receipt.reserved[0]
      const order = hold && board.delegations.find(row => row.id === hold.id && row.sessionId === receipt.sessionId)
      const currentTrace = (receipt.traceId ?? INITIAL_WORKSPACE_TRACE) === (board.dialogueTraces?.[receipt.sessionId]?.active ?? INITIAL_WORKSPACE_TRACE)
      if (fresh && receipt.review && order && currentTrace) {
        const records = board.acceptances ??= {}
        // Owner words for this order queued while this turn ran (a steer that did not land, a liaison supplement) come
        // first: they run next, so this result gets no automatic follow-up.
        const ownerWaiting = (board.starts ?? []).some(row => row.sessionId === order.sessionId && row.delegationId === order.id
          && (row.kind === 'interject' || row.kind === 'follow') && !row.requestId.startsWith(AUTO_FOLLOW_UP))
        records[requestId] ??= {workspaceId: order.workspaceId, sessionId: order.sessionId, orderId: order.id, generation: hold.generation, traceId: receipt.traceId ?? INITIAL_WORKSPACE_TRACE, at: now(), state: 'pending',
          ...(ownerWaiting && {cancelled: true as const})}
      }
    })
  }

  /** Narrow snapshot for Today. Avoid reconstructing all historical workspace views on every poll. */
  todayOrders() {
    this.current()
    const spaces = new Map(this.board.workspaces.filter(space => !workspaceArchived(space)).map(space => [space.id,space.name]))
    const sessions = new Set(this.board.sessions.filter(row => !row.deletedAt && !row.closed).map(row => row.id))
    return this.board.delegations.flatMap(order => {
      const workspaceName = spaces.get(order.workspaceId)
      if (!workspaceName || order.deletedAt || orderEnded(order) || this.isRetiredOrder(order.id) || !sessions.has(order.sessionId)) return []
      const wait = this.waitingOn(order)
      return [{workspaceId:order.workspaceId, workspaceName, orderId:order.id, orderTitle:order.title,
        ...wait && {checkAt:wait.checkAt,responsible:wait.owner},
        traceId:this.board.dialogueTraces?.[order.sessionId]?.active ?? INITIAL_WORKSPACE_TRACE,
        sessionId:order.sessionId, generation:order.generation, status:order.status, paused:order.paused, reason:order.reason?.slice(0,240)}]
    })
  }

  resultNotices(): StoredResult[] { this.current(); return Object.values(this.board.resultNotices ?? {}) }
  revisable(workspaceId: string, orderId: string, sessionId: string, traceId: string | undefined, generation: number) {
    const order = orderRecord(this.board, workspaceId, orderId)
    const active = this.board.dialogueTraces?.[sessionId]?.active ?? INITIAL_WORKSPACE_TRACE
    const session = this.board.sessions.find(item => item.id === sessionId)
    const workspace = this.board.workspaces.find(item => item.id === workspaceId)
    return !!workspace && !workspaceArchived(workspace) && !!session && !session.closed && order?.reporting && !orderEnded(order) && !order.paused && order.remainingTurns > 0 && order.sessionId === sessionId &&
      order.generation === generation && (traceId ?? INITIAL_WORKSPACE_TRACE) === active
  }
  revisionBase(order: V2Delegation, traceId: string) {
    this.current()
    const revision = this.board.revisions?.[order.id]
    if (!revision || revision.generation !== order.generation) return
    const row = this.board.resultNotices?.[revision.previous]
    if (row && row.orderId === order.id && row.workspaceId === order.workspaceId && row.sessionId === order.sessionId &&
        (row.traceId ?? INITIAL_WORKSPACE_TRACE) === traceId && !row.supersededBy && !row.incomplete &&
        (!revision.previousVersion || revision.previousVersion === row.version)) return {revision,prior:row}
    return {revision,prior:undefined}
  }
  resultNotice(id: string): StoredResult {
    this.current()
    return (/^[a-f0-9]{64}$/.test(id) && this.board.resultNotices?.[id]) || workspaceError(404, '本脑没有这条交付提醒')
  }
  readResult(id: string, mutation: Mutation) {
    this.resultNotice(id)
    const previous = this.receipt(mutation)
    if (!previous) this.commit(board => {
      board.resultNotices![id]!.read = true
      board.receipts[mutation.key] = {kind:'notice-read',hash:mutation.hash}
    })
    return this.resultNotice(id)
  }
  /** The liaison's words for a turn it speaks; absent for owner turns. */
  liaisonTurn(requestId: string): LiaisonTurn | undefined {
    this.current()
    const turn = this.board.liaisonTurns?.[requestId]
    return turn && structuredClone(turn)
  }

  queueEngagement(jobs: EngagementJob[]) {
    this.current()
    const fresh = jobs.filter(row => !this.board.engagementJobs?.[row.id] && !this.deletedReason(row.workspaceId, row.sessionId, row.orderId))
    if (!fresh.length) return
    this.commit(board => {
      const jobs = board.engagementJobs ??= {}
      for (const row of fresh) {
        // A fresh handoff supersedes only the host's interruption, never a substantive owner question.
        if (row.orderId && row.turn !== 'owner') {
          for (const action of Object.values(board.ownerActions ?? {})) {
            if (!action.resolved && action.interruptedJob && action.orderId === row.orderId && action.sessionId === row.sessionId &&
              action.generation === row.generation && (action.traceId ?? INITIAL_WORKSPACE_TRACE) === (row.traceId ?? INITIAL_WORKSPACE_TRACE) &&
              (jobs[action.interruptedJob]?.seq ?? Infinity) < row.seq) action.resolved = true
          }
        }
        for (const waiting of Object.values(jobs)) {
          if (waiting.until && waiting.waitForMember && !waiting.done && waiting.seq < row.seq &&
            waiting.sessionId === row.sessionId && waiting.orderId === row.orderId && waiting.generation === row.generation &&
            (waiting.traceId ?? INITIAL_WORKSPACE_TRACE) === (row.traceId ?? INITIAL_WORKSPACE_TRACE) &&
            row.turn === 'member' && row.memberId === waiting.waitForMember) waiting.done = true
        }
        jobs[row.id] = row
      }
    })
  }

  engagementDeadline(id:string) {
    return this.board.engagementJobs?.[id]?.verification?.until
  }

  /** The handoff and its budget share the same transaction in either store.
   * Persist reservations before dispatch, even when the provider never returns. */
  verification(id:string, parent:AbortSignal, legacy=false) {
    const entry=(board:Board)=>legacy ? board.acceptances?.[id] : board.engagementJobs?.[id]
    return verification(parent,charge=>{
      parent.throwIfAborted()
      const row=entry(this.board)
      if (!row || ('state' in row ? row.state!=='pending' : !this.engagementActive(id))) throw Error('本次核查已失效')
      const generation=row.orderId ? [...Object.values(this.board.engagementJobs ?? {}),...Object.values(this.board.acceptances ?? {})]
        .filter(other=>other.orderId===row.orderId && other.sessionId===row.sessionId && other.generation===row.generation &&
          (other.traceId ?? INITIAL_WORKSPACE_TRACE)===(row.traceId ?? INITIAL_WORKSPACE_TRACE))
        .flatMap(other=>other.verification?.calls ?? []) : row.verification?.calls ?? []
      return this.commit(board=>{
        const meter=entry(board)!.verification ??= {until:charge.started+210_000,calls:[]}
        return reserveReview(meter,generation,charge)
      })
    },(index,duration,outcome)=>{
      if (this.disposed || !entry(this.board)?.verification?.calls[index]) return
      this.commit(board=>Object.assign(entry(board)!.verification!.calls[index]!,{duration,outcome}))
    })
  }

  repeatedEngagement(orderId:string,generation:number,decision:EngagementDecision,seq:number,
    evidenceAt:(seq:number)=>{text:string;attachments?:{version?:string}[]}|undefined,traceId=INITIAL_WORKSPACE_TRACE) {
    const key=(next:EngagementDecision,index:number)=>{
      const line=evidenceAt(index)
      return line && gapIdentity(next.text ?? '',line.text,line.attachments?.map(file=>file.version ?? '') ?? [],next.checkpoint)
    }
    const input=key(decision,seq)
    if (!input) return false
    return Object.values(this.board.engagementJobs ?? {}).filter(row=>row.done && row.orderId===orderId &&
      row.generation===generation && (row.traceId ?? INITIAL_WORKSPACE_TRACE)===traceId &&
      row.decision?.kind==='continue' && key(row.decision,row.seq)===input).length>=2
  }

  /**
   * Older hosts let the model overrule a reply the owner addressed to an item, which left the item pending after its
   * reply job had closed. Each such reply counts as the answer, once, from its own message.
   */
  settleAnsweredReplies() {
    this.current()
    const actions = this.board.ownerActions ?? {}
    const replies = Object.values(this.board.engagementJobs ?? {}).filter(row => row.done && row.turn === 'owner' && row.answerTo &&
      actions[row.answerTo] && !actions[row.answerTo]!.resolved && actions[row.answerTo]!.sessionId === row.sessionId)
      .sort((left, right) => left.seq - right.seq)
    if (!replies.length) return 0
    return this.commit(board => {
      let settled = 0
      for (const row of replies) {
        const action = board.ownerActions![row.answerTo!]!
        if (action.resolved) continue
        action.resolved = true
        action.answerMessageId = 'g-' + row.seq
        settled += 1
      }
      return settled
    })
  }

  pendingEngagement(): EngagementJob[] {
    this.current()
    return structuredClone(Object.values(this.board.engagementJobs ?? {}).filter(row => !row.done && !this.deletedReason(row.workspaceId, row.sessionId, row.orderId)))
  }

  activeEngagement(job: EngagementJob) {
    const workspace = this.board.workspaces.find(item => item.id === job.workspaceId)
    const session = this.board.sessions.find(item => item.id === job.sessionId && item.workspaceId === job.workspaceId)
    if (!workspace || workspaceArchived(workspace) || !session || session.closed || session.deletedAt) return false
    if ((job.traceId ?? INITIAL_WORKSPACE_TRACE) !== (this.board.dialogueTraces?.[session.id]?.active ?? INITIAL_WORKSPACE_TRACE)) return false
    if (!job.orderId) return true
    const order = this.board.delegations.find(item => item.id === job.orderId && item.sessionId === job.sessionId && item.workspaceId === job.workspaceId)
    return !!order && !order.deletedAt && !orderEnded(order) && !order.paused && order.generation === job.generation
  }

  /** Persist the next action before dispatch. Replayed receipts stay visible only within their original generation. */
  recordEngagement(job: EngagementJob, decision: EngagementDecision, question?: {seq: number; at: string},
    intake?: {initial?:Reading['proposal']; at?:string; source: number; text: string; title: string; promise: string; reporting: EngagementReporting}, answer?: OwnerAction, revised?: {reporting?: EngagementReporting; promise?: string}, ownerReply?:string, ownerAt?:string) {
    return this.commit(board => {
      const row = board.engagementJobs?.[job.id]
      if (!row || row.done || !this.activeEngagement(row)) return
      if (row.decision) return structuredClone(row)
      if (intake && !row.orderId) {
        const workspace = board.workspaces.find(item => item.id === row.workspaceId)!
        const session = findSession(board, row.workspaceId, row.sessionId)
        const id = 'group-' + workspaceFingerprint([session.id, intake.source]).slice(0, 32)
        const existing = board.delegations.find(item => item.id === id)
        if (existing?.deletedAt) { row.done = true; return }
        const order = existing ?? makeDelegation(workspace, session.id, {...intake, owner: '接口人', permission: 'ask'}, this.turnLimit, session.directory)
        if (!existing) {
          order.id = id
          order.hasOriginal = true
          ;(board.originals ??= {})[id] = {text: intake.text, complete: true}
          session.delegationIds.push(id)
          board.delegations.push(order)
          saveAgreement(board,order,'initial',job.id,'',undefined,this.stamp(intake.at))
          if (intake.initial) board.agreements![order.id]![0] = snapshot(order,agreementTrace(board,order),'initial',job.id,
            intake.text,undefined,intake.initial,this.stamp(intake.at))
        }
        row.orderId = id
        row.intakeSeq = intake.source
        row.generation = order.generation
        // 协调写的工单标题和承诺可能转述了它读到的私事：工单印章取这次判断的输入（④）。
        if (!existing) (board.orderMemory ??= {})[id] = mergeMemoryRefs(decision.memoryRefs)
      }
      if (answer?.orderId && !job.orderId) {
        row.orderId = answer.orderId
        const target = findDelegation(board, row.workspaceId, answer.orderId)
        if (target.sessionId !== row.sessionId) return workspaceError(409, '待回应项与当前会话不符')
        // Only the original ledger line may inform permissions. The coordinator supplies the link, never consent.
        narrowAccess(board, target, ownerReply ?? '')
        row.generation = target.generation
      }
      row.decision = structuredClone(decision)
      delete row.until
      const actions = board.ownerActions ??= {}
      if (row.turn === 'owner') {
        for (const id of decision.resolved ?? []) {
          const wanted = actions[id]
          if (wanted?.sessionId === row.sessionId && wanted.workspaceId === row.workspaceId && (!row.orderId || wanted.orderId === row.orderId) &&
            (!row.answerTo || id === row.answerTo) && this.actionActive(wanted)) {
            wanted.resolved = true
            wanted.answerMessageId = 'g-' + row.seq
          }
        }
      }
      const order = row.orderId && board.delegations.find(item => item.id === row.orderId)
      if (order) {
        if (revised?.reporting) order.reporting = revised.reporting
        const promise = revised?.promise?.trim()
        if (promise && promise !== order.promise) {
          advance(board, order)
          row.generation = order.generation
          order.promise = promise.slice(0, 8000)
          // A new purpose ends a project trust granted for the old one; the order's tier stays as it was.
          const access = order.accessHistory?.at(-1)
          const project = order.directory ?? board.workspaces.find(ws => ws.id === order.workspaceId)?.projectDirectory
          if (access?.projectTrust) setAccess(order, codingPermission(order), 'purpose', project)
          // 改写后的结果约定出自这次判断：它读过的个人记忆版本并进工单印章（④），重拟时不再把它当作干净简介。
          if (decision.memoryRefs?.length) (board.orderMemory ??= {})[order.id] = mergeMemoryRefs(board.orderMemory?.[order.id], decision.memoryRefs)
          for (const action of Object.values(actions)) {
            if (action.orderId === order.id && !action.resolved && action.generation !== order.generation) action.resolved = true
          }
        }
        if (answer && ownerReply && !revisionIntent(ownerReply).progress) saveAgreement(board,order,'answer',job.id,ownerReply,undefined,this.stamp(ownerAt))
        else if (promise && row.generation !== job.generation || agreementOf(board,order).accessVersion !== (order.accessHistory?.length ?? 0)) saveAgreement(board,order,'access',job.id)
        if (decision.kind === 'ask') order.reason = '等待主人回应'
        if (decision.kind === 'wait') order.reason = decision.reason ?? decision.text ?? '等待后续材料'
        if (decision.kind === 'continue') order.reason = '接口人已安排下一步'
      }
      if (decision.kind === 'ask' && decision.text && question) {
        const id = 'action-' + workspaceFingerprint([row.sessionId, row.orderId, row.generation, question.seq]).slice(0, 40)
        actions[id] ??= {id, workspaceId: row.workspaceId, sessionId: row.sessionId, orderId: row.orderId,
          ...row.traceId && {traceId: row.traceId},
          generation: row.generation, messageId: 'g-' + question.seq, question: decision.text, at: question.at}
      }
      return structuredClone(row)
    })
  }

  /** Link the immutable previous version, current agreement and new report in the publication transaction. */
  private linkFinal(board: Board, workspaceId: string, sessionId: string, result: StoredResult): boolean {
    const trace = board.dialogueTraces?.[sessionId]?.active ?? INITIAL_WORKSPACE_TRACE
    const order = findDelegation(board,workspaceId,result.orderId)
    if (order.generation !== finalGeneration(result) || (result.traceId ?? INITIAL_WORKSPACE_TRACE) !== trace ||
        order.sessionId !== result.sessionId || orderEnded(order) || order.paused) return false
    // Search the read-only snapshot before cloning just the superseded record.
    const prior = latestFinal(Object.values(this.board.resultNotices ?? {}), order.id, sessionId, trace)
    if (prior && finalGeneration(prior)! >= order.generation) return false
    const previous = prior && board.resultNotices?.[prior.id]
    if (previous) {
      previous.delivery ??= 1
      previous.supersededBy = result.id
      result.previous = previous.id
    }
    result.delivery = (previous?.delivery ?? 0) + 1
    const agreement = board.agreements?.[order.id]?.findLast(a => a.traceId === trace && a.generation === order.generation)
    if (agreement) result.agreementVersion = agreement.version
    return true
  }

  planDependency(order: V2Delegation) {
    this.current()
    return trackedPlanDependency(this.board,order)
  }

  private activePlanOrder(workspaceId: string, orderId: string) {
    this.current()
    const order = orderRecord(this.board,workspaceId,orderId)
    if (!order || order.deletedAt || order.paused || orderEnded(order) || trackedPlanDependency(this.board,order).blocked) return
    const session = sessionRecord(this.board,workspaceId,order.sessionId)
    if (!session || session.deletedAt || session.closed || !isRosterGroup(session) || !session.delegationIds.includes(orderId)) return
    if (!this.board.workspaces.some(space => space.id === workspaceId && !workspaceArchived(space))) return
    return order
  }

  /** The same checkpoint identity is used by regular engagement publication. */
  private planCheckpointId(order: V2Delegation, checkpoint = 'final') {
    const trace = agreementTrace(this.board,order)
    return workspaceFingerprint([this.scope,order.sessionId,order.id,order.generation,checkpoint,...trace === INITIAL_WORKSPACE_TRACE ? [] : [trace]])
  }

  /** Caller has checked the actual step outputs. Never use a summary or a reviewer as a source of partial evidence. */
  publishPlanPartial(result: StoredResult, key: string, callId: string, generation: number): boolean {
    const source = planAttempt(key,result.orderId)
    const version = Number(/:plan-([1-9]\d*)$/.exec(result.requestId ?? '')?.[1])
    if (!source || !/^(?:work[1-9]\d*|perf|more)$/.test(source.step) || !Number.isSafeInteger(version) ||
        source.version > version || result.kind !== 'partial' || result.delivery !== undefined || result.previous ||
        result.supersededBy || result.requestId !== 'checkpoint:'+generation+':plan-'+version) return false
    return this.publishPlanCheckpoint(result,key,callId,generation,'plan-'+version)
  }

  publishPlanResult(result: StoredResult, key: string, callId: string, generation: number): boolean {
    if (finalGeneration(result) !== generation) return false
    return this.publishPlanCheckpoint(result,key,callId,generation,'final')
  }

  /** Recovery may replay the same publication. Only a final links versions or changes the order's status. */
  private publishPlanCheckpoint(result: StoredResult, key: string, callId: string, generation: number, checkpoint: string): boolean {
    const {workspaceId,sessionId,orderId} = result
    const order = this.activePlanOrder(workspaceId,orderId)
    const final = checkpoint === 'final'
    if (!order || order.generation !== generation || !final && order.reporting !== 'each' ||
        result.incomplete || !result.text.trim() || !this.planClaimed(workspaceId,sessionId,orderId,key,callId)) return false
    const trace = agreementTrace(this.board,order)
    const id = this.planCheckpointId(order,checkpoint)
    if ((result.traceId ?? INITIAL_WORKSPACE_TRACE) !== trace || result.id !== id ||
        result.version !== workspaceFingerprint([result.text,result.attachments])) return false
    const {claim} = planRefs(this.board,order,key,callId)
    const receipt = this.board.receipts[claim]
    if (receipt?.kind !== 'plan-claim' || receipt.binding !== planBinding(this.board,order)) return false
    const saved = this.board.resultNotices?.[id]
    if (saved) {
      const published = final ? receipt.published === id : receipt.partials?.includes(id)
      return !!published && saved.version === result.version && saved.messageId === result.messageId
    }
    if (!final && this.board.resultNotices?.[this.planCheckpointId(order)]) return false
    return this.commit((board, deliveries) => {
      const current = board.receipts[claim]
      const report = structuredClone(result)
      if (current?.kind !== 'plan-claim' || current.published) return false
      if (final) {
        if (!this.linkFinal(board,workspaceId,sessionId,report)) return false
        current.published = id
        const job = findDelegation(board,workspaceId,orderId)
        job.status = 'waiting'
        job.reason = '交付材料已核对，待主人收单'
      } else {
        // Replanning may reuse a still-current input from the same generation.
        ;(current.partials ??= []).push(id)
      }
      ;(board.resultNotices ??= {})[id] = report
      deliveries.push(report)
      return true
    })
  }

  planWaiting(workspaceId: string, orderId: string, reason: string) {
    const order = this.activePlanOrder(workspaceId,orderId)
    if (!order || !reason.trim() || order.status === 'waiting' && order.reason === reason || this.board.resultNotices?.[this.planCheckpointId(order)]) return
    this.commit(board => {
      const job = findDelegation(board,workspaceId,orderId)
      job.status = 'waiting'
      job.reason = reason
    })
  }

  closeEngagement(id: string, result?: StoredResult, waitUntil?: string, waitForMember?: string, blocked?: string) {
    this.current()
    const saved = this.board.engagementJobs?.[id]
    if (!saved || saved.done) return
    this.commit((board, deliveries) => {
      const row = board.engagementJobs![id]!
      if (deletedReason(board, row.workspaceId, row.sessionId, row.orderId)) { row.done = true; return }
      if (result && !board.resultNotices?.[result.id]) {
        if (finalGeneration(result) && !this.linkFinal(board,row.workspaceId,row.sessionId,result)) { row.done = true; return }
        ;(board.resultNotices ??= {})[result.id] = result
        deliveries.push(result)
      }
      if (row.orderId && (blocked || result?.kind === 'report' && deliveries.includes(result))) {
        findDelegation(board, row.workspaceId, row.orderId).reason = blocked ?? '交付材料已核对，待主人收单'
      }
      if (waitUntil && (row.attempts ?? 0) < 2) {
        if (row.orderId) {
          const reason = row.decision?.reason ?? row.decision?.text ?? '协调暂未完成'
          findDelegation(board, row.workspaceId, row.orderId).reason = reason + '（接口人将于 ' + waitUntil + ' 复核）'
        }
        // A scheduled external dependency starts another observation window.
        // A failed or timed-out call never extends its own deadline.
        if (row.decision?.reviewAt && row.verification) row.verification.until=Date.parse(waitUntil)+210_000
        delete row.decision
        row.until = waitUntil
        row.waitForMember = waitForMember
        row.attempts = (row.attempts ?? 0) + 1
      } else {
        row.done = true
        if (waitUntil && row.orderId) findDelegation(board, row.workspaceId, row.orderId).reason =
          '已完成约定的复核次数，等待新的依赖信息或主人的后续安排'
      }
    })
  }

  /** Only settled, still-current handoffs can lack a successor. A weekly digest is not an execution trigger. */
  unattendedEngagements(orderId?: string): EngagementJob[] {
    this.current()
    const latest = new Map<string, EngagementJob>()
    const scheduled = new Set<string>()
    for (const row of Object.values(this.board.engagementJobs ?? {})) {
      if (!row.orderId || orderId && row.orderId !== orderId || !this.activeEngagement(row)) continue
      if (!row.done) scheduled.add(row.orderId)
      else if (row.seq > (latest.get(row.orderId)?.seq ?? -1)) latest.set(row.orderId, row)
    }
    return [...latest].flatMap(([id, row]) => {
      if (scheduled.has(id) || !row.decision || row.decision.kind === 'ask') return []
      const order = this.delegation(row.workspaceId, id)
      if (!order.reporting || order.acceptance?.awaitingOwner ||
        this.engagementCheckpoints(id, order.generation, row.traceId).includes('final') ||
        this.ownerActions(row.sessionId, id).length ||
        this.board.groupStarts?.some(start => start.orderId === id && start.generation === order.generation) ||
        this.board.starts?.some(start => start.delegationId === id && start.generation === order.generation) ||
        Object.entries(this.board.commands ?? {}).some(([requestId, command]) => command.orderId === id &&
          command.generation === order.generation && command.outcome === 'held' && !choiceTaken(this.board, requestId, command)) ||
        Object.values(this.board.acceptances ?? {}).some(review => review.orderId === id &&
          review.generation === order.generation && !review.cancelled && (review.state === 'pending' || review.pass))) return []
      return [structuredClone(row)]
    })
  }

  /** The ledger note is idempotent. The matching action and its visible order state commit together. */
  interruptEngagement(job: EngagementJob, note: {seq:number; at:string; text:string}) {
    if (!job.orderId || !this.unattendedEngagements(job.orderId).some(row => row.id === job.id)) return
    const orderId = job.orderId
    this.commit(board => {
      const order = findDelegation(board, job.workspaceId, orderId)
      const id = 'action-' + workspaceFingerprint([job.sessionId, orderId, job.generation, note.seq]).slice(0, 40)
      const actions = board.ownerActions ??= {}
      if (actions[id]) return
      actions[id] = {id, workspaceId:job.workspaceId, sessionId:job.sessionId, orderId, traceId:job.traceId,
        generation:job.generation, interruptedJob:job.id, messageId:'g-' + note.seq, question:note.text, at:note.at}
      order.status = 'waiting'
      order.reason = '协调中断，等待主人回应'
    })
  }

  stopEngagement(sessionId: string, memberId?: string) {
    const jobs = this.pendingEngagement().filter(row => row.sessionId === sessionId && (!memberId || row.memberId === memberId || row.decision?.memberIds?.includes(memberId)))
    const actions = memberId ? [] : Object.values(this.board.ownerActions ?? {}).filter(row => row.sessionId === sessionId && !row.resolved)
    if (!jobs.length && !actions.length) return false
    this.commit(board => {
      for (const row of jobs) board.engagementJobs![row.id]!.done = true
      for (const row of actions) board.ownerActions![row.id]!.resolved = true
    })
    return true
  }

  engagementActive(id: string) {
    const row = this.board.engagementJobs?.[id]
    if (!row || row.done || !this.activeEngagement(row)) return false
    return row.turn !== 'member' || !row.orderId || !Object.values(this.board.resultNotices ?? {}).some(result =>
      result.orderId === row.orderId && result.requestId === 'checkpoint:' + row.generation + ':final' &&
      (result.traceId ?? INITIAL_WORKSPACE_TRACE) === (row.traceId ?? INITIAL_WORKSPACE_TRACE))
  }

  private actionActive(row: StoredOwnerAction): boolean {
    return !row.resolved && this.activeEngagement({...row, id: row.id, seq: 0, turn: 'owner'})
  }

  ownerAction(id: string, historical = false): OwnerAction | undefined {
    this.current()
    const row = this.board.ownerActions?.[id]
    if (!row || (!historical && !this.actionActive(row))) return
    const workspace = this.workspace(row.workspaceId)
    const session = this.session(row.workspaceId, row.sessionId)
    const order = row.orderId && this.delegation(row.workspaceId, row.orderId)
    const {generation, resolved, answerMessageId, interruptedJob, ...action} = row
    return {...action, ...interruptedJob && order && order.remainingTurns > 0 && {canContinue:true as const}, workspaceName: workspace.name, sessionTitle: session.title}
  }

  /** Recovery cards have their own explicit reply path. They must not intercept a fresh group instruction. */
  awaitingOwnerAnswer(sessionId: string, orderId?: string) {
    this.current()
    return Object.values(this.board.ownerActions ?? {}).some(row => row.sessionId === sessionId &&
      (!orderId || row.orderId === orderId) && !row.interruptedJob && this.actionActive(row))
  }

  ownerActions(sessionId?: string, orderId?: string): OwnerAction[] {
    this.current()
    return Object.values(this.board.ownerActions ?? {}).flatMap(row => {
      if ((sessionId && row.sessionId !== sessionId) || (orderId && row.orderId !== orderId)) return []
      return this.ownerAction(row.id) ?? []
    })
  }

  /** The latest answer to this order generation that is visible in the current ledger. */
  lastOwnerAnswerSeq(orderId: string, generation: number, visible: (seq: number) => boolean): number | undefined {
    this.current()
    const seqs = Object.values(this.board.ownerActions ?? {}).flatMap(row => {
      const seq = row.resolved && row.orderId === orderId && row.generation === generation ? /^g-(\d+)$/.exec(row.answerMessageId ?? '')?.[1] : undefined
      return seq && visible(Number(seq)) ? [Number(seq)] : []
    })
    return seqs.length ? Math.max(...seqs) : undefined
  }

  /** Earlier decisions only. Replaying the current decision must be idempotent. */
  claimConstraints(orderId:string, generation:number, before:number, traceId=INITIAL_WORKSPACE_TRACE) {
    this.current()
    return Object.values(this.board.engagementJobs ?? {}).flatMap(row =>
      row.orderId===orderId && row.generation===generation && row.seq<before &&
      (row.traceId ?? INITIAL_WORKSPACE_TRACE)===traceId ? row.decision?.claimConstraints ?? [] : [])
  }

  engagementCheckpoints(orderId: string, generation: number, traceId = INITIAL_WORKSPACE_TRACE) {
    this.current()
    const prefix = 'checkpoint:' + generation + ':'
    return Object.values(this.board.resultNotices ?? {}).flatMap(row =>
      row.orderId === orderId && row.requestId?.startsWith(prefix) && (row.traceId ?? INITIAL_WORKSPACE_TRACE) === traceId ? [row.requestId.slice(prefix.length)] : [])
  }

  groupEvidence(orderId?: string): StoredResult[] {
    this.current()
    return structuredClone(Object.values(this.board.groupEvidence ?? {}).filter(row => !orderId || row.orderId === orderId))
  }

  /** Reviews still to run, and verdict notes still to post. */
  pendingAcceptances() {
    this.current()
    return Object.entries(this.board.acceptances ?? {}).flatMap(([turnId, row]) => row.state === 'pending' &&
      !this.deletedReason(row.workspaceId, row.sessionId, row.orderId) ? [{turnId, ...structuredClone(row)}] : [])
  }
  unpostedAcceptances() {
    this.current()
    return Object.entries(this.board.acceptances ?? {}).flatMap(([turnId, row]) => row.note && !row.posted &&
      !this.deletedReason(row.workspaceId, row.sessionId, row.orderId) ? [{turnId, ...structuredClone(row)}] : [])
  }
  acceptance(turnId: string): AcceptanceRecord | undefined {
    this.current()
    const row = this.board.acceptances?.[turnId]
    return row && structuredClone(row)
  }
  /** The verdict note reached the conversation as message `messageId` (absent when the source does not say). */
  acceptancePosted(turnId: string, messageId?: string) {
    const saved = this.board.acceptances?.[turnId]
    if (saved?.posted && (!messageId || saved.messageId === messageId)) return
    this.commit(board => {
      const row = board.acceptances?.[turnId]
      if (!row) return
      row.posted = true
      if (messageId) row.messageId = messageId
    })
  }

  /**
   * Record the liaison's review of `turnId` on its order. A gap the liaison has not followed up yet becomes one
   * follow-up turn in the liaison's words (queued like a supplement, using one turn when it is reserved); a gap after
   * that, or without budget for it, waits for the owner. The owner's words since the review began win: no follow-up.
   */
  finishAcceptance(turnId: string, outcome: AcceptanceOutcome): {note?: string; followUp?: AssignmentStart} {
    this.current()
    if (this.board.acceptances?.[turnId]?.state !== 'pending') return {}
    return this.commit(board => {
      const record = board.acceptances![turnId]!
      if (deletedReason(board, record.workspaceId, record.sessionId, record.orderId)) { record.state = 'skipped'; return {} }
      const order = findDelegation(board, record.workspaceId, record.orderId)
      const at = now()
      // A later turn's result was reviewed first: the order keeps showing that newer verdict, and this one is only recorded.
      const shown = order.acceptance && order.acceptance.turnId !== turnId ? board.acceptances![order.acceptance.turnId] : undefined
      const superseded = !!shown && shown.at > record.at
      if (outcome.kind !== 'verdict') {
        record.state = outcome.kind
        if (outcome.kind === 'failed' && !superseded) order.acceptance = {verdict: 'failed', at, turnId, reason: outcome.reason}
        return {}
      }
      record.state = 'done'
      const gaps = outcome.gaps
      const acceptance: V2Acceptance = {verdict: outcome.verdict, at, turnId, ...(gaps.length ? {gaps} : {})}
      const changed = orderEnded(order) || order.paused || order.generation !== record.generation || order.sessionId !== record.sessionId
      if (superseded) return {}
      if (changed || record.cancelled) {
        order.acceptance = {...acceptance, reason: changed ? '工单已变更，验收意见未发出' : '主人已有新的指示，未自动追问'}
        return {}
      }
      if (outcome.verdict === 'pass') {
        order.acceptance = acceptance
        record.note = acceptanceText.pass(outcome.message)
        record.pass = true
        return {note: record.note}
      }
      const followed = (order.autoFollowUps ?? 0) >= 1
      const starts = board.starts ??= []
      const waiting = starts.filter(row => row.delegationId === order.id && row.generation === order.generation).length
      if (followed || order.remainingTurns <= waiting) {
        order.acceptance = {...acceptance, awaitingOwner: true, ...(!followed && {reason: '额度不足，未自动追问'})}
        record.note = acceptanceText.decide(outcome.message, gaps, followed)
        return {note: record.note}
      }
      if (record.group) {
        // In a group the follow-up is the liaison's own line @-mentioning the members who handed back (posted by the host).
        order.autoFollowUps = (order.autoFollowUps ?? 0) + 1
        order.acceptance = acceptance
        record.note = acceptanceText.followUp(outcome.message, gaps)
        record.followUp = 'group'
        return {note: record.note}
      }
      const requestId = AUTO_FOLLOW_UP + workspaceFingerprint(turnId)
      const text = acceptanceText.followUp(outcome.message, gaps)
      const mutation = assignmentTurn(order.workspaceId, order.sessionId, requestId, text, order.id)
      const start: AssignmentStart = {kind: 'follow', workspaceId: order.workspaceId, sessionId: order.sessionId, delegationId: order.id,
        generation: order.generation, requestId, text}
      starts.push(start)
      board.receipts[mutation.key] = {kind: 'follow', hash: mutation.hash, state: 'queued'}
      const liaisonTurns = board.liaisonTurns ??= {}
      liaisonTurns[requestId] = {}
      order.autoFollowUps = (order.autoFollowUps ?? 0) + 1
      order.acceptance = acceptance
      record.followUp = requestId
      return {followUp: structuredClone(start)}
    })
  }

  /**
   * The owner spoke to an order (or the session discussion): the owner's words come first. Pending reviews will not
   * follow up, an automatic follow-up still waiting to start is dropped, and a waiting acceptance decision is answered.
   */
  ownerSpoke(sessionId: string, orderId?: string) {
    this.current()
    if (!ownerFirst(this.board, sessionId, orderId, false)) return
    this.commit(board => { ownerFirst(board, sessionId, orderId, true) })
  }

  /** Orders whose results are still short after the liaison's follow-up: 「等你决定」. */
  awaitingAcceptance() {
    this.current()
    return this.board.delegations.filter(row => row.acceptance?.awaitingOwner && !orderEnded(row) &&
      !this.deletedReason(row.workspaceId, row.sessionId, row.id))
  }

  /** Owner words about the order itself, by their request (409 when the request id was used for other words). */
  command(mutation: Mutation): OwnerCommand | undefined {
    this.current()
    const row = this.board.commands?.[mutation.id]
    if (row && row.hash !== mutation.hash) return workspaceError(409, '这条请求已用于另一项操作，请重新确认')
    return row && structuredClone(row)
  }

  /**
   * Save the liaison's reading of owner words on `orderId`: a clear completion finishes the order at once (unless it has
   * an enabled recurring schedule); anything else holds the words for the owner's choice. Undefined when the words are
   * already on their way to the executor or the order cannot take them any more (the usual path then answers).
   */
  recordCommand(mutation: Mutation, session: V2Session, orderId: string, text: string, reading: {
    judged: OwnerCommand['judged'] | 'complete-and-stop-schedule'; reason?: string; holdClose?: true; expectedGeneration: number
  }, at = new Date(), inputAttachments?: ChatInputAttachment[], replySource?: MessageReply):
    {command: OwnerCommand; requestId: string; changed: boolean} | undefined {
    const past = this.command(mutation)
    if (past) return {command: past, requestId: mutation.id, changed: false}
    if (this.board.receipts[mutation.key]) return
    writable(this.board, session.workspaceId)
    const order = this.delegation(session.workspaceId, orderId)
    if (order.generation !== reading.expectedGeneration) return workspaceError(409, '工单已变更，请刷新后确认')
    if (order.sessionId !== session.id || orderEnded(order) || findSession(this.board, session.workspaceId, session.id).closed) return
    return this.commit(board => {
      const job = findDelegation(board, session.workspaceId, orderId)
      const scheduled = !!board.followups?.[job.id]?.schedule?.enabled
      const meaning = reading.judged
      const stopSchedule = meaning === 'complete-and-stop-schedule'
      const judged = stopSchedule ? 'complete' : meaning
      const outcome = judged === 'close' ? 'closed' : judged === 'complete' && (!scheduled || stopSchedule) ? 'completed' : 'held'
      const command: OwnerCommand = {workspaceId: session.workspaceId, sessionId: session.id, orderId, generation: job.generation, text, hash: mutation.hash,
        ...session.traceId && {traceId: session.traceId},
        at: at.toISOString(), judged, ...(reading.reason && {reason: reading.reason}), ...(scheduled && {scheduled: true as const}), outcome,
        ...(reading.holdClose && outcome === 'held' && {closeChoice: true as const}),
        ...(inputAttachments?.length && {inputAttachments: structuredClone(inputAttachments)}), ...(replySource && {replySource: structuredClone(replySource)})}
      ;(board.commands ??= {})[mutation.id] = command
      if (outcome === 'completed') {
        finishOrder(board, job, at, 'owner-words', mutation.id)
        if (stopSchedule) stopOrderSchedule(board, job.id)
      }
      if (outcome === 'closed') closeOrder(board, job, '你已在对话中要求关闭这张工单')
      if (outcome !== 'held') advance(board, job)
      return {command: structuredClone(command), requestId: mutation.id, changed: outcome !== 'held'}
    })
  }

  /** The owner's words and the liaison's note of a command reached the conversation. */
  commandPosted(requestId: string, posted: {ownerMessageId?: string; noteMessageId?: string}) {
    const row = this.board.commands?.[requestId]
    if (!row || (!posted.ownerMessageId || row.ownerMessageId === posted.ownerMessageId) && (!posted.noteMessageId || row.noteMessageId === posted.noteMessageId)) return
    this.commit(board => {
      const saved = board.commands![requestId]!
      if (posted.ownerMessageId) saved.ownerMessageId = posted.ownerMessageId
      if (posted.noteMessageId) saved.noteMessageId = posted.noteMessageId
    })
  }
  /** Held words the owner chose to hand to the executor that have no delivery receipt yet (dispatched again on start). */
  unforwardedCommands() {
    this.current()
    return Object.entries(this.board.commands ?? {}).flatMap(([requestId, row]) =>
      row.resolved?.kind === 'forward' && !choiceTaken(this.board, requestId, row) &&
      (row.traceId ?? INITIAL_WORKSPACE_TRACE) === (this.board.dialogueTraces?.[row.sessionId]?.active ?? INITIAL_WORKSPACE_TRACE) &&
      !this.deletedReason(row.workspaceId, row.sessionId, row.orderId) ? [{requestId, ...structuredClone(row)}] : [])
  }
  /** Commands whose words or note are not in the conversation yet (posted again after a restart). */
  unpostedCommands() {
    this.current()
    return Object.entries(this.board.commands ?? {}).flatMap(([requestId, row]) => (!row.ownerMessageId || !row.noteMessageId) &&
      (row.traceId ?? INITIAL_WORKSPACE_TRACE) === (this.board.dialogueTraces?.[row.sessionId]?.active ?? INITIAL_WORKSPACE_TRACE) &&
      !this.deletedReason(row.workspaceId, row.sessionId, row.orderId) ? [{requestId, ...structuredClone(row)}] : [])
  }
  /** Held owner words of a session, by their message id (or their request id). */
  heldCommand(workspaceId: string, sessionId: string, id: string): {requestId: string; command: OwnerCommand} {
    this.current()
    const found = Object.entries(this.board.commands ?? {}).find(([requestId, row]) => row.workspaceId === workspaceId && row.sessionId === sessionId
      && (row.ownerMessageId === id || requestId === id))
    if (!found) return workspaceError(404, '这场会话里没有待你选择的这句话')
    return {requestId: found[0], command: structuredClone(found[1])}
  }

  /**
   * The owner chose to hand held words to the executor: recorded once, before they are dispatched with their own
   * request id (the dispatch itself is idempotent by that request). A replay of `mutation` returns the same session.
   */
  forwardCommand(mutation: Mutation, workspaceId: string, sessionId: string, requestId: string, at = new Date()) {
    return this.write(mutation, board => {
      writable(board, workspaceId)
      const session = findSession(board, workspaceId, sessionId)
      const row = board.commands?.[requestId]
      if (!row || row.workspaceId !== workspaceId || row.sessionId !== sessionId) return workspaceError(404, '这场会话里没有待你选择的这句话')
      if ((row.traceId ?? INITIAL_WORKSPACE_TRACE) !== (board.dialogueTraces?.[sessionId]?.active ?? INITIAL_WORKSPACE_TRACE)) return workspaceError(409, '这项选择来自编辑前的对话')
      if (row.outcome !== 'held') return workspaceError(409, '这句话已按你的话收单，没有可交给执行者的选择')
      if (choiceTaken(board, requestId, row)) return workspaceError(409, row.resolved!.kind === 'forward' ? '这句话已经交给执行者' : '你已为这句话选择收单')
      const order = findDelegation(board, workspaceId, row.orderId)
      if (orderEnded(order) || order.paused) return workspaceError(409, order.paused ? '工单已暂停，恢复后再交给执行者' : stoppedReason(order))
      if (session.closed) return workspaceError(409, '这场会话已关闭，重新打开原会话即可继续')
      const queued = (board.starts ?? []).filter(row => row.delegationId === order.id && row.generation === order.generation).length
      if (order.remainingTurns <= queued) return workspaceError(409, BUDGET_USED)
      row.resolved = {kind: 'forward', at: at.toISOString()}
      return {session}
    })
  }

  /** The order's enabled recurring schedule while the order can run (not finished, cancelled or paused). */
  activeSchedule(order: Pick<V2Delegation, 'id' | 'status' | 'paused'>) {
    this.current()
    const stored = this.board.delegations.find(row => row.id === order.id)
    if (orderEnded(order) || order.paused || stored && this.deletedReason(stored.workspaceId, stored.sessionId, stored.id)) return
    const schedule = this.board.followups?.[order.id]?.schedule
    return schedule?.enabled ? structuredClone(schedule) : undefined
  }
  /** The next run of the order's enabled recurring schedule; nothing without one. */
  nextCheck(order: Pick<V2Delegation, 'id' | 'status' | 'paused'>, timeZone: string, now = new Date()): string | undefined {
    const plan = this.activeSchedule(order)
    if (!plan) return
    const [hour, minute] = plan.time.split(':').map(Number)
    return nextSlot({kind: 'daily', days: [plan.weekday], minute: hour! * 60 + minute!}, now, timeZone)?.toISOString()
  }
  /** The owner confirms the displayed terms of this order. Never infer consent from a model's brief.
   * A path alone is not an identity. Re-check the bound directory and the original owner words on each use. */
  private projectBinding(order: V2Delegation) {
    const project = order.directory ?? this.board.workspaces.find(ws => ws.id === order.workspaceId)?.projectDirectory
    if (!project || orderEnded(order) || order.deletedAt || !this.rosterGroups ||
        !this.board.sessions.some(row => row.id === order.sessionId && isRosterGroup(row))) return
    try {
      if (realpathSync(project) !== project) return
      const stat = lstatSync(project, {bigint:true})
      if (!stat.isDirectory() || !stat.ino || !stat.birthtimeNs) return
      const original = this.board.originals?.[order.id]
      if (order.hasOriginal && !original?.complete) return
      const instruction = this.board.projectInstructions?.[order.id]
      const purpose = instruction?.text ?? order.promise
      const binding = workspaceFingerprint([this.scope, order.workspaceId, order.id, project, String(stat.dev),
        String(stat.ino), String(stat.birthtimeNs), original, order.title, order.promise, order.boundary, purpose])
      return {project, binding, purpose, token: workspaceFingerprint([binding, instruction?.revision, order.accessHistory?.length ?? 0])}
    } catch { return }
  }

  /** Only a current, explicitly confirmed grant may add file editing to a read-only launch. */
  projectWrite(order: V2Delegation, at = new Date(), identity = this.projectBinding(order)) {
    const access = order.accessHistory?.at(-1)
    const trust = access?.projectTrust
    if (identity && trust && access.source === 'owner' && !access.revokedAt && !order.paused &&
        order.permission === 'read-only' && access.permission === 'read-only' && access.project === identity.project &&
        trust.binding === identity.binding && Date.parse(access.at) <= at.getTime() && at.getTime() < Date.parse(trust.expiresAt)) {
      return identity.token
    }
  }

  /** An order as views show it: the stored follow-up time is replaced by the schedule's next run (or left out). */
  present(order: V2Delegation, timeZone: string, now = new Date()): V2Delegation {
    const {nextCheckAt: _stored, hasSchedule: _flag, conversationId: _conversation, ...shown} = order
    const next = this.nextCheck(order, timeZone, now)
    const sessionDeletedAt = this.reference(order.workspaceId, 'session', order.sessionId)?.deletedAt
    const deletedHistorySessions = (order.historySessionIds ?? []).flatMap(id => {
      const reference = this.reference(order.workspaceId, 'session', id)
      return reference?.deletedAt ? [{id, title: reference.title, deletedAt: reference.deletedAt}] : []
    })
    const identity = this.projectBinding(order)
    const projectAccess = identity && {project:identity.project, token:identity.token, active:!!this.projectWrite(order, now, identity),
      ...identity.purpose !== order.promise && {instruction:identity.purpose}}
    const agreement = order.reporting && !sessionDeletedAt && this.board.agreements?.[order.id]?.length
      ? agreementView(agreementOf(this.board,order)) : undefined
    return {...shown, ...agreement && {agreement}, ...projectAccess && {projectAccess}, ...(next && {nextCheckAt: next}), ...(this.hasSchedule(order) && {hasSchedule: true as const}),
      ...(sessionDeletedAt && {sessionDeletedAt}), ...(deletedHistorySessions.length && {deletedHistorySessions})}
  }
  /** Remember which liaison conversation opened an order, so the owner's next words there ("先别改") can refer to it. */
  markConversation(workspaceId: string, orderId: string, conversationId: string) {
    this.commit(board => {
      const order = findDelegation(board, workspaceId, orderId)
      if (!order.conversationId) order.conversationId = conversationId
    })
  }
  /** The orders this liaison conversation opened most recently (newest first), kept only while they can still take words. */
  recentConversationOrders(conversationId: string, limit = 3): V2Delegation[] {
    this.current()
    return this.board.delegations.filter(order => order.conversationId === conversationId &&
      !this.deletedReason(order.workspaceId, order.sessionId, order.id))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit)
      .filter(order => !orderEnded(order) && !order.paused)
  }
  /** The order has an enabled recurring schedule, whether or not it can run now (a paused order keeps it). */
  hasSchedule(order: Pick<V2Delegation, 'id'>) {
    return !!this.activeOrderSchedule(order)
  }

  activeOrderSchedule(order: Pick<V2Delegation, 'id'>) {
    this.current()
    const schedule = this.board.followups?.[order.id]?.schedule
    return schedule?.enabled ? {...schedule} : undefined
  }

  /**
   * What the conversation of `session` shows beyond the messages themselves: owner words held back from the executor
   * (by message id) and the choices on liaison messages, with whether they were taken.
   */
  conversationChoices(session: V2Session): {held: Record<string, V2Held>; actions: Record<string, V2MessageAction[]>} {
    this.current()
    const held: Record<string, V2Held> = {}, actions: Record<string, V2MessageAction[]> = {}
    const orderOf = (row: {workspaceId: string; orderId: string}) => orderRecord(this.board, row.workspaceId, row.orderId)
    // The same rule as the order page's 「标为完成」: an enabled schedule, paused or not, is stopped with the order.
    const completeAction = (order: V2Delegation): V2MessageAction => !orderEnded(order) && this.hasSchedule(order)
      ? {kind: 'complete', label: ACTION_LABEL.completeSchedule, stopSchedule: true} : {kind: 'complete', label: ACTION_LABEL.complete}
    for (const [requestId, row] of Object.entries(this.board.commands ?? {})) {
      const order = orderOf(row)
      if (row.sessionId !== session.id || row.workspaceId !== session.workspaceId || !order) continue
      const resolved = choiceTaken(this.board, requestId, row) ? row.resolved : undefined
      const done = resolved && {done: {at: resolved.at}}
      if (row.ownerMessageId && resolved?.kind !== 'forward') {
        held[row.ownerMessageId] = row.outcome === 'closed' || resolved?.kind === 'cancel' ? 'closed'
          : row.outcome === 'completed' || resolved?.kind === 'complete' ? 'completed' : order.deletedAt || orderEnded(order) ? 'kept' : 'choosing'
      }
      if (!row.noteMessageId) continue
      if (order.deletedAt && !done) continue
      if (row.outcome === 'closed') continue
      if (row.outcome === 'completed') {
        // Undo stays offered while this completion stands; reopened (or completed again) elsewhere, the note has no button.
        if (resolved || order.status === 'done' && order.completedFrom === requestId) actions[row.noteMessageId] = [{kind: 'reopen', label: ACTION_LABEL.reopen, ...done}]
      } else if (resolved?.kind === 'complete') actions[row.noteMessageId] = [{...completeAction(order), ...done}]
      else if (resolved?.kind === 'cancel') actions[row.noteMessageId] = [{kind: 'cancel', label: ACTION_LABEL.cancel, ...done}]
      else if (resolved?.kind === 'forward') actions[row.noteMessageId] = [{kind: 'forward', label: ACTION_LABEL.forward, messageId: row.ownerMessageId ?? requestId, ...done}]
      else actions[row.noteMessageId] = [row.closeChoice ? {kind: 'cancel', label: ACTION_LABEL.cancel} : completeAction(order),
        {kind: 'forward', label: ACTION_LABEL.forward, messageId: row.ownerMessageId ?? requestId}]
    }
    const current = currentAcceptances(this.board, session.workspaceId, session.id)
    for (const row of Object.values(this.board.acceptances ?? {})) {
      if (row.sessionId !== session.id || row.workspaceId !== session.workspaceId || !row.pass || !row.messageId ||
          !row.completedAt && current.get(row.orderId) !== row) continue
      const order = orderOf(row)
      if (!order) continue
      actions[row.messageId] = [{...completeAction(order), ...(row.completedAt && {done: {at: row.completedAt}})}]
    }
    return {held, actions}
  }

  /** Validate a project directory the owner named (400 with the reason); returns the resolved path. */
  checkDirectory(value: unknown): string { return checkProjectDirectory(value, this.rules) }
  /** Directories to offer while the owner types a project directory (read-only; same rules as binding). */
  suggestDirectories(path: string): V2DirectorySuggestions { return suggestDirectories(path, this.rules) }

  /** Bind, change (`directory`) or remove (empty) the workspace's project directory; it applies from the next turn. */
  setDirectory(mutation: Mutation, workspaceId: string, body: Body) {
    return this.write(mutation, board => {
      const workspace = board.workspaces.find(row => row.id === workspaceId) ?? workspaceError(404, '找不到这个工作区')
      writable(board, workspaceId)
      if (!Object.hasOwn(body, 'directory')) return workspaceError(400, '请填写项目目录，或留空以解除绑定')
      const requested = directoryInput(body.directory)
      const to = requested === undefined ? undefined : this.checkDirectory(requested)
      const from = workspace.projectDirectory
      if (from === to) return { workspace }
      const at = now()
      if (to) workspace.projectDirectory = to
      else delete workspace.projectDirectory
      workspace.projectDirectoryChangedAt = at
      // A project trust never moves to a different project; each order keeps its tier. A pinned order retains its own target.
      for (const order of board.delegations) {
        if (order.workspaceId !== workspaceId || order.directory || order.deletedAt || orderEnded(order)) continue
        setAccess(order, codingPermission(order), 'directory', to, at)
        saveAgreement(board,order,'access',mutation.id)
      }
      ;(board.directoryChanges ??= []).push({workspaceId, at, ...(from && {from}), ...(to && {to})})
      return { workspace }
    })
  }

  /**
   * Archive a workspace: it keeps everything (directory, sessions, orders, staff) but takes no new work. Refused for
   * 「我的交办」, while an order is not finished or cancelled (paused counts as open), and while `busy` (work still
   * running, which only the routes know about). Archiving again is a no-op.
   */
  archive(mutation: Mutation, workspaceId: string, busy: () => boolean = () => false, at = new Date()) {
    return this.write(mutation, board => {
      const workspace = board.workspaces.find(row => row.id === workspaceId) ?? workspaceError(404, '找不到这个工作区')
      if (workspace.id === board.personalWorkspaceId) return workspaceError(409, PERSONAL_NOT_ARCHIVABLE)
      if (workspaceArchived(workspace)) return { workspace }
      const open = board.delegations.filter(order => order.workspaceId === workspaceId && !order.deletedAt && !orderEnded(order))
      if (open.length) {
        const titles = open.slice(0, 5).map(order => '「' + order.title + '」').join('、') + (open.length > 5 ? '等' : '')
        return workspaceError(409, '还有 ' + open.length + ' 张工单未结束：' + titles + '。请先完成或取消再归档')
      }
      if (busy()) return workspaceError(409, ARCHIVE_RUNNING)
      workspace.archivedAt = at.toISOString()
      ;(board.archiveChanges ??= []).push({workspaceId, at: workspace.archivedAt, action: 'archive'})
      return { workspace }
    })
  }

  /** Restore an archived workspace exactly as it was; restoring an active workspace is a no-op. */
  restore(mutation: Mutation, workspaceId: string, at = new Date()) {
    return this.write(mutation, board => {
      const workspace = board.workspaces.find(row => row.id === workspaceId) ?? workspaceError(404, '找不到这个工作区')
      if (!workspaceArchived(workspace)) return { workspace }
      delete workspace.archivedAt
      ;(board.archiveChanges ??= []).push({workspaceId, at: at.toISOString(), action: 'restore'})
      return { workspace }
    })
  }

  /** 409 when the workspace is archived (writes that do not go through the board check this first). */
  writable(workspaceId: string) {
    this.current()
    writable(this.board, workspaceId)
  }

  /** The project directory a coding turn of this order (or the session discussion) uses; absent: SuperHub's own. */
  directoryOf(workspaceId: string, orderId?: string): V2WorkDirectory | undefined {
    const order = orderId ? this.delegation(workspaceId, orderId) : undefined
    if (order?.directory) return {source: 'order', path: order.directory}
    const workspace = this.workspace(workspaceId)
    if (workspace.projectDirectory) return {source: 'workspace', path: workspace.projectDirectory}
  }

  delegation(workspace: string, id: string) { this.current(); return findDelegation(this.board, workspace, id) }
  session(workspace: string, id: string) {
    this.current()
    const session = findSession(this.board, workspace, id)
    const delegationIds = session.delegationIds.filter(orderId => !orderRecord(this.board, workspace, orderId)?.deletedAt)
    return delegationIds.length === session.delegationIds.length ? session : {...session, delegationIds}
  }

  /** Resolve one already-authorized historical reference without requiring a live target. */
  reference(workspaceId: string, target: WorkspaceTarget, id: string) {
    this.current()
    const row = target === 'session' ? sessionRecord(this.board, workspaceId, id) : orderRecord(this.board, workspaceId, id)
    return row && {title: row.title, ...(row.deletedAt && {deletedAt: row.deletedAt}), ...'status' in row && {status: row.status, sessionId: row.sessionId}}
  }

  /** A stored result can read its own version even after the linked conversation or order is deleted. */
  resultSource(notice: StoredResult) {
    this.current()
    const order = orderRecord(this.board, notice.workspaceId, notice.orderId)
    const session = sessionRecord(this.board, notice.workspaceId, notice.sessionId)
    if (order && session && order.sessionId === session.id) return {order, session}
  }

  /** Published deliverables keep their original order and session even after removal from navigation. */
  outputSources(workspaceId: string, orderId?: string) {
    this.workspace(workspaceId)
    const selected = this.board.delegations.filter(order => order.workspaceId === workspaceId && (!orderId || order.id === orderId) && !this.isRetiredOrder(order.id))
    return [...new Set(selected.map(order => order.sessionId))].flatMap(sessionId => {
      const session = sessionRecord(this.board, workspaceId, sessionId)
      if (!session) return []
      const orders = selected.filter(order => order.sessionId === sessionId).map(({id, title, deletedAt}) => ({id, title, ...deletedAt && {deletedAt}}))
      return [{session, orders}]
    })
  }

  deletedReason(workspaceId: string, sessionId: string, orderId?: string) {
    this.current()
    return deletedReason(this.board, workspaceId, sessionId, orderId)
  }

  messageReferences<T extends V2Message>(session: V2Session, messages: T[]): T[] {
    this.current()
    return messages.map(message => {
      const orderId = messageWorkOrder(session, message)
      const reference = orderId && this.reference(session.workspaceId, 'order', orderId)
      return reference && reference.deletedAt ? {...message, workOrderId: orderId, workOrderDeletedAt: reference.deletedAt} : message
    })
  }

  deleteTarget(mutation: Mutation, workspaceId: string, target: WorkspaceTarget, id: string, at = new Date()): Deletion {
    return this.write(mutation, board => {
      writable(board, workspaceId)
      const row = target === 'order'
        ? orderRecord(board, workspaceId, id) ?? workspaceError(404, '这个工作区没有这张工单')
        : sessionRecord(board, workspaceId, id) ?? workspaceError(404, '这个工作区没有这场会话')
      if (row.deletedAt) return {id, deletedAt: row.deletedAt}
      row.deletedAt = at.toISOString()
      const matches = (record: {workspaceId: string; sessionId: string}, orderId?: string) => record.workspaceId === workspaceId &&
        (target === 'session' ? record.sessionId === id : orderId === id)
      for (const receipt of Object.values(board.receipts)) {
        // Session IDs are allocated once for the whole brain. These receipts have no workspace field.
        if (receipt.kind !== 'interject' || receipt.state !== 'steering' && receipt.state !== 'queued') continue
        if (target === 'session' ? receipt.sessionId !== id : receipt.workOrderId !== id) continue
        receipt.state = 'stopped'
        receipt.reason = target === 'session' ? SESSION_DELETED : ORDER_DELETED
      }
      for (const order of board.delegations) {
        if (!matches(order, order.id) || order !== row && order.deletedAt) continue
        advance(board, order)
        delete board.agreements?.[order.id]
        delete board.revisions?.[order.id]
        if (order.acceptance?.awaitingOwner) delete order.acceptance.awaitingOwner
        if (target === 'session' && !orderEnded(order)) {
          order.status = 'waiting'
          order.reason = '所属会话已删除'
        }
      }
      if (board.starts) board.starts = board.starts.filter(start => {
        if (!matches(start, start.delegationId)) return true
        dropStart(board, start)
        return false
      })
      if (board.groupStarts) board.groupStarts = board.groupStarts.filter(start => !matches(start, start.orderId))
      return {id, deletedAt: row.deletedAt}
    })
  }

  view(id: string): V2WorkspaceView {
    const workspace = this.workspace(id)
    const latest = new Map<string, string>()
    for (const r of Object.values(this.board.receipts)) {
      if (r.kind === 'turn' && r.state !== 'unsent' && r.at > (latest.get(r.sessionId) ?? '')) latest.set(r.sessionId, r.at)
    }
    const activity = (s: V2Session) => latest.get(s.id) ?? s.createdAt
    const orders = this.board.delegations.filter(d => d.workspaceId === id && !d.deletedAt).map(order => {
      const sessionDeletedAt = sessionRecord(this.board, id, order.sessionId)?.deletedAt
      return sessionDeletedAt ? {...order, sessionDeletedAt} : order
    })
    const activeOrders = new Set(orders.map(order => order.id))
    return {
      scope: this.scope, workspace,
      sessions: this.board.sessions.filter(s => s.workspaceId === id && !s.deletedAt).sort((a, b) => activity(b).localeCompare(activity(a)))
        .map(session => ({...session, delegationIds: session.delegationIds.filter(orderId => activeOrders.has(orderId))})),
      orders, delegations: orders,
      decisions: this.board.decisions.filter(d => d.workspaceId === id),
    }
  }

  createWorkspace(mutation: Mutation, body: Body, reuseName = false) {
    return this.write(mutation, board => {
      const name = field(body.name, '工作区名称', 160)
      const icon = body.icon
      if (icon !== undefined && !isWorkspaceIcon(icon)) return workspaceError(400, '请选择可用的工作区头像')
      if (reuseName) {
        const matches = board.workspaces.filter(space => space.name.normalize('NFC') === name.normalize('NFC'))
        if (matches.length > 1) return workspaceError(409, '已有多份同名工作区，请先列出工作区，请主人按目标或负责人选择。')
        if (matches[0] && workspaceArchived(matches[0])) return workspaceError(409, archivedRefusal(matches[0].name))
        if (matches[0]) return { workspace: matches[0], outcome: 'existing' }
      }
      const goal = body.goal === '' || body.goal === undefined ? '' : field(body.goal, '工作区目标', 4000)
      const requested = directoryInput(body.directory)
      const workspace = newWorkspace(board.workspaces, name, goal, field(body.owner, '负责人', 160, '工作区负责人'),
        requested === undefined ? undefined : this.checkDirectory(requested), icon)
      if (workspace.projectDirectory) (board.directoryChanges ??= []).push({workspaceId: workspace.id, at: workspace.createdAt, to: workspace.projectDirectory})
      board.workspaces.push(workspace)
      return reuseName ? { workspace, outcome: 'created' } : { workspace }
    })
  }

  updateWorkspace(mutation: Mutation, workspaceId: string, body: Body, requireExpected = false) {
    this.workspace(workspaceId)
    this.writable(workspaceId)
    return this.write(mutation, board => {
      const workspace = board.workspaces.find(row => row.id === workspaceId)!
      const fields = ['name', 'goal', 'icon', 'color'] as const
      if (fields.every(key => body[key] === undefined)) return workspaceError(400, '请选择要更新的工作区名称、目标、头像或颜色')
      if (body.expected !== undefined && (!body.expected || typeof body.expected !== 'object' || Array.isArray(body.expected))) {
        return workspaceError(400, '请提供已读取的工作区信息')
      }
      const expected = body.expected as Body | undefined
      if (requireExpected && fields.some(key => body[key] !== undefined && expected?.[key] === undefined)) {
        return workspaceError(400, '请重新读取工作区后提交要修改字段的原值')
      }
      if (body.name !== undefined) {
        if (expected?.name !== undefined && typeof expected.name !== 'string') return workspaceError(400, '请提供有效的原工作区名称')
        if (expected?.name !== undefined && workspace.name !== expected.name) return workspaceError(409, '工作区名称刚刚已变更，请核对当前名称')
        workspace.name = field(body.name, '工作区名称', 160)
      }
      if (body.goal !== undefined) {
        if (expected?.goal !== undefined && typeof expected.goal !== 'string') return workspaceError(400, '请提供有效的原工作区目标')
        if (expected?.goal !== undefined && workspace.goal !== expected.goal) return workspaceError(409, '工作区目标刚刚已变更，请核对当前目标')
        workspace.goal = body.goal === '' ? '' : field(body.goal, '工作区目标', 4000)
      }
      if (body.color !== undefined) {
        const previous = expected?.color
        if (!isWorkspaceColor(body.color) || (previous !== undefined && !isWorkspaceColor(previous))) {
          return workspaceError(400, '请选择可用的工作区颜色')
        }
        if (previous !== undefined && workspace.color !== previous) return workspaceError(409, '工作区颜色刚刚已变更，请核对当前颜色')
        workspace.color = body.color
      }
      if (body.icon !== undefined) {
        const icon = body.icon
        const previous = expected?.icon
        if (icon !== null && !isWorkspaceIcon(icon) || previous !== undefined && previous !== null && !isWorkspaceIcon(previous)) {
          return workspaceError(400, '请选择可用的工作区头像或自动推荐')
        }
        const selection = workspace.iconMode === 'manual' ? workspace.icon ?? null : null
        if (previous !== undefined && previous !== selection) return workspaceError(409, '工作区头像刚刚已变更，请核对当前头像')
        if (icon === null) recommendIcon(workspace)
        else { workspace.icon = icon; workspace.iconMode = 'manual' }
      } else if (workspace.iconMode !== 'manual' && (body.name !== undefined || body.goal !== undefined)) recommendIcon(workspace)
      return { workspace }
    })
  }

  reorderWorkspaces(mutation: Mutation, body: Body) {
    return this.write(mutation, board => {
      const { expected, order } = body
      if (!workspaceIds(expected) || !workspaceIds(order)) return workspaceError(400, '请选择有效的工作区顺序')
      const shown = displayWorkspaces(board)
      const active = shown.filter(space => !workspaceArchived(space)).map(space => space.id)
      if (active.length !== expected.length || active.some((id, index) => id !== expected[index])) {
        return workspaceError(409, '工作区列表或顺序已变更，请重新读取后再排序')
      }
      const known = new Set(active)
      if (order.length !== known.size || order.some(id => !known.has(id))) {
        return workspaceError(400, '排序须包含每个活动工作区且各出现一次')
      }
      let slot = 0
      board.workspaceDisplayOrder = shown.map(space => workspaceArchived(space) ? space.id : order[slot++]!)
      return { order }
    })
  }

  liaisonDialogue(requestId: string): LiaisonDialogueRecord | undefined {
    this.current()
    return this.board.liaisonDialogues?.[dialogueRef(requestId)]
  }

  /** Saving the session and the pending question together lets the host resume the same group. */
  beginLiaisonDialogue(input: LiaisonDialogueRequest, scheduled?: LiaisonDialogueRecord['scheduled']): LiaisonDialogueRecord {
    const { mode, workspaceId, sessionId, traceId, original, question } = input
    const requestId = input.actionRequestId ?? original.requestId
    if (!this.rosterGroups) return workspaceError(503, '当前工作区宿主暂不支持普通群聊')
    this.workspace(workspaceId)
    this.writable(workspaceId)
    const saved = this.liaisonDialogue(requestId)
    if (!scheduled && input.actionRequestId !== undefined && input.actionRequestId !== input.source.requestId &&
      (saved?.original.requestId !== original.requestId || saved.original.text !== original.text)) {
      return workspaceError(400, '请用本轮主人的请求重新开聊，或打开已建立的会话')
    }
    if (saved) {
      if (saved.scheduled?.id !== scheduled?.id || saved.scheduled?.slot !== scheduled?.slot) return workspaceError(409, '这场会话属于其他请求或定时安排')
      if (saved.workspaceId !== workspaceId || saved.mode !== mode || mode === 'send' && sessionId !== saved.sessionId) {
        return workspaceError(409, '这项请求已有负责会话，请核对已保存的工作区和会话')
      }
      if (saved.progress.state === 'replaced') return workspaceError(409, '这项请求已交给工单，请打开原工单')
      return saved
    }
    if (this.assignedOrder(requestId)) return workspaceError(409, '这项请求已交给工单，请打开原工单')
    if (question !== undefined && (!question.trim() || question.length > 64_000 || !original.text.includes(question))) {
      return workspaceError(400, '请引用主人原话中要转交的完整问题')
    }
    if (mode === 'send' && !question) return workspaceError(400, '请提供要转交的主人原话')
    const ref = dialogueRef(requestId)
    const handoff = handoffOf(input.handoff)
    return this.commit(board => {
      const session = mode === 'start'
        ? rosterSession(workspaceId, field(input.title, '会话名称', 300))
        : findSession(board, workspaceId, sessionId ?? '')
      if (session.closed) return workspaceError(409, '这场会话已关闭，请从工作区另开会话')
      if (!isRosterGroup(session)) return workspaceError(409, '请选择工作区群聊来继续普通对话')
      const active = mode === 'start' ? INITIAL_WORKSPACE_TRACE : this.assertActiveTrace(session, traceId)
      if (mode === 'start') board.sessions.push(session)
      const record: LiaisonDialogueRecord = {
        ...structuredClone(input), ...(scheduled && {scheduled}), handoff, ref, sessionId: session.id, traceId: active,
        progress: { state: question ? 'pending' : 'created' },
      }
      ;(board.liaisonDialogues ??= {})[ref] = record
      return record
    })
  }

  pendingLiaisonDialogues(): LiaisonDialogueRecord[] {
    this.current()
    // A scheduled first question is resumed by its original slot after checking the live connector and job.
    return Object.values(this.board.liaisonDialogues ?? {}).filter(row => !row.scheduled && (row.progress.state === 'pending' || row.progress.state === 'failed'))
  }

  saveLiaisonDialogue(requestId: string, progress: LiaisonDialogueProgress) {
    const previous = this.liaisonDialogue(requestId)
    if (!previous || previous.progress.state === 'sent' || previous.progress.state === 'replaced' || previous.progress.state === 'cancelled') return
    this.commit(board => { board.liaisonDialogues![previous.ref]!.progress = progress })
  }

  cancelLiaisonDialogue({originalRequestId,workspaceId,source}: LiaisonDialogueCancellation) {
    const record = this.liaisonDialogue(originalRequestId)
    if (!record || record.progress.state === 'replaced') return
    if (record.workspaceId !== workspaceId) return workspaceError(409, '这项请求属于另一个工作区，请核对目标')
    if (record.progress.state === 'created' || record.progress.state === 'cancelled') return record
    if (record.progress.state === 'sent' || record.progress.state === 'pending' && record.progress.posting) {
      return workspaceError(409, '原问题已进入或正在写入群聊，请打开原会话查看并叫停')
    }
    const {requestId,messageId,text} = source
    this.saveLiaisonDialogue(originalRequestId, {state:'cancelled', by: {requestId,messageId,text}})
    return this.liaisonDialogue(originalRequestId)
  }

  createDelegation(mutation: Mutation, workspace: V2Workspace, body: Body, staff?: {id:string;name:string;token:string}, waiting?: StoredCommitment) {
    return this.write(mutation, board => {
      writable(board, workspace.id)
      let session: V2Session
      const requested = directoryInput(body.directory)
      if (body.sessionId !== undefined) {
        session = findSession(board, workspace.id, field(body.sessionId, '会话', 160))
        if (session.closed) return workspaceError(409, '这场会话已关闭，请选择可继续执行的会话')
        if (!isRosterGroup(session) && body.executor !== undefined && session.executor !== body.executor) return workspaceError(409, '指定的执行者与所选会话不同')
      } else {
        const title = field(body.title, '工单名称', 500)
        session = this.rosterGroups ? rosterSession(workspace.id, title.slice(0,200), requested === undefined ? undefined : this.checkDirectory(requested))
          : newSession(workspace.id, title.slice(0,200), executorOf(body.executor))
        board.sessions.push(session)
      }
      if (body.planFirst !== undefined && typeof body.planFirst !== 'boolean') return workspaceError(400, '请选择是否先确认分工')
      if (body.planFirst === true && (!isRosterGroup(session) || staff || waiting)) {
        return workspaceError(409, '先确认分工只适用于未点名、无需等待到件的群工单')
      }
      // A verified connector condition must be durable in the same commit as its
      // destination. No start (including a roster handoff) exists before arrival.
      if (waiting) {
        // An arrival authorizes resuming the order, never editing a bound project: outside material resumes it unattended.
        const current = board.workspaces.find(row => row.id === workspace.id)!
        const bound = session.directory ?? current.projectDirectory
        const delegation = makeDelegation(current,session.id,{...body,permission:bound ? 'read-only' : 'ask'},this.turnLimit,session.directory,'relay')
        delegation.status = 'waiting'
        delegation.reason = '等待约定资料，收到后继续。'
        ;(board.followups ??= {})[delegation.id] = {commitments:[waiting],reports:[]}
        session.delegationIds.push(delegation.id)
        board.delegations.push(delegation)
        saveAgreement(board,delegation,'initial',mutation.id,'',undefined,this.stamp())
        return {delegation}
      }
      if (isRosterGroup(session)) {
        // The members of a group share one directory: an order's own directory opens its group there.
        if (requested !== undefined && this.checkDirectory(requested) !== session.directory) return workspaceError(400, GROUP_DIRECTORY)
        const delegation = makeDelegation(workspace, session.id, staff ? {...body,owner:staff.name} : body, this.turnLimit, session.directory, 'owner')
        if (staff) delegation.staffId = staff.id
        if (body.planFirst === true) {
          delegation.status = 'waiting'
          delegation.reason = '等待主人确认分工与预算'
        } else if (staff || delegation.reporting) {
          ;(board.groupStarts ??= []).push({kind: 'order', requestId: 'staff-' + assignmentId('staff', mutation.id), workspaceId: workspace.id, sessionId: session.id,
            orderId: delegation.id, generation: delegation.reporting ? delegation.generation : undefined, staffId: staff?.id, handoff: assignHandoff(delegation.title, delegation.promise).replace(/。主人原话如下。$/, '。')})
        }
        session.delegationIds.push(delegation.id)
        board.delegations.push(delegation)
        saveAgreement(board,delegation,'initial',mutation.id,'',undefined,this.stamp())
        ;(board.ownerForms ??= {})[delegation.id] = mutation.key
        // 主人在页面上亲手填的简介不涉及私事（④：群里重新起草时可以按它办）。
        ;(board.orderMemory ??= {})[delegation.id] = []
        return { delegation }
      }
      if (requested !== undefined && session.kind !== 'coding') return workspaceError(400, CODING_ONLY)
      const delegation = makeDelegation(workspace, session.id, {...body, reporting: undefined, ...(staff && {owner:staff.name})}, this.turnLimit,
        requested === undefined ? undefined : this.checkDirectory(requested), 'owner')
      if (staff) {
        if (session.executor !== 'dsh') return workspaceError(409,'具名幕僚使用本区的 DSH 会话')
        delegation.staffId = staff.id
        const starts = board.starts ??= []
        starts.push({workspaceId:workspace.id,sessionId:session.id,delegationId:delegation.id,
          staffToken:staff.token,requestId:'staff-'+assignmentId('staff',mutation.id),generation:delegation.generation,text:delegation.promise})
      }
      session.delegationIds.push(delegation.id)
      board.delegations.push(delegation)
      saveAgreement(board,delegation,'initial',mutation.id,'',undefined,this.stamp())
      ;(board.ownerForms ??= {})[delegation.id] = mutation.key
      return { delegation }
    })
  }

  /** Bind the owner's original words to one work order and the selected native executor. */
  assign(sourceId: string, text: string, requested?: V2Executor, selected?: string, selectedSession?: string, briefInput?:Partial<OrderBrief>, staff?:{id:string;name:string;token:string}, permission?: V2CodingPermission, handoffInput?: string, directoryInputValue?: string, inputAttachments?: ChatInputAttachment[], reporting?: EngagementReporting, ownerContext?: LiaisonOrderContext) {
    this.current()
    permissionOf(permission)
    const handoff = handoffOf(handoffInput)
    const authorization = ownerContext?.authorizationQuote ?? ownerContext?.source.text
    if (ownerContext && (ownerContext.source.requestId !== sourceId || ownerContext.original.text !== text
      || !authorization || !ownerContext.source.text.includes(authorization))) return workspaceError(400, '工单缺少可核对的主人原话或本轮授权')
    if (ownerContext?.actionRequestId && this.liaisonDialogue(ownerContext.actionRequestId)?.original.requestId !== ownerContext.original.requestId) {
      return workspaceError(409, '原问题和负责会话的记录不一致，请核对已有回执')
    }
    sourceId = ownerContext?.actionRequestId ?? ownerContext?.original.requestId ?? sourceId
    const previousId = assignmentId('signup', sourceId)
    const previous = !!this.board.receipts['req-' + previousId]
    const requestId = previous ? previousId : assignmentId('assign', sourceId)
    const bound = selected && selectedSession ? this.session(selected, selectedSession) : undefined
    // A roster group has no executor to choose: the liaison picks people by @ in the group (the parameter is ignored).
    const roster = this.rosterGroups && !previous
    const executor = roster ? 'roster' : requested ?? bound?.executor ?? (previous ? 'codex' : 'dsh')
    // Tiers gate coding tools and every member of a roster group; an older workspace team order has no command hook.
    if (executor === 'dsh') permission = undefined
    const requestedDirectory = directoryInput(directoryInputValue)
    const mutation = mutationKey(['liaison',previous ? 'signup' : 'assign'], {requestId,text,executor,selected:selected ?? null,
      ...(staff && {staffId:staff.id}), ...(!previous && bound && {sessionId:bound.id}), ...(permission && {permission}),
      ...(requestedDirectory !== undefined && {directory:requestedDirectory}), ...inputAttachments?.length && {inputAttachments: inputAttachments.map(({id, name}) => [id, name])}})
    const result = this.write(mutation, board => {
      if (typeof text !== 'string' || !text.trim() || text.length > 64_000) return workspaceError(400, '请填写有效的交办原话，最多 64000 字')
      writable(board, selected ?? board.personalWorkspaceId)
      const dialogue = board.liaisonDialogues?.[dialogueRef(sourceId)]
      if (!dialogue && ownerContext?.orderMode === 'fallback') {
        return workspaceError(409, '请先尝试把原问题发到工作区普通对话')
      }
      if (dialogue) {
        if (!ownerContext || dialogue.workspaceId !== selected || dialogue.progress.state !== 'failed') {
          return workspaceError(409, '原请求已有普通对话，请先核对会话和送达状态')
        }
        dialogue.progress = { state: 'replaced' }
      }
      if (requestedDirectory !== undefined && executor === 'dsh') return workspaceError(400, CODING_ONLY + '，请选择 codex 或 claude-code')
      const directory = requestedDirectory === undefined ? undefined : this.checkDirectory(requestedDirectory)
      if (roster) return this.assignGroup(board, mutation, text, selected, bound, briefInput, staff, permission, handoff, directory, inputAttachments, reporting, ownerContext)
      if (inputAttachments?.length) return workspaceError(409, '请在工作区群聊交办这些材料')
      let workspace = board.workspaces.find(w => w.id === (selected ?? board.personalWorkspaceId))
      if (!workspace) {
        if (selected || board.personalWorkspaceId) return workspaceError(404, '找不到这项交办所在的工作区')
        workspace = newWorkspace(board.workspaces, '我的交办', '', '我')
        board.workspaces.push(workspace)
        board.personalWorkspaceId = workspace.id
      }
      const brief = briefInput ? checkedOrderBrief(text,briefInput) : interimOrderBrief(text)
      let session: V2Session
      if (bound && bound.executor === executor) {
        session = findSession(board,workspace.id,bound.id)
        if (session.closed) return workspaceError(409, '这场会话已关闭，请从工作区另开会话')
      } else {
        session = newSession(workspace.id,brief.sessionTitle ?? brief.title,executor as V2Executor)
        board.sessions.push(session)
      }
      const delegation = makeDelegation(workspace, session.id, { text, authorization:ownerContext?.source.text, title:brief.title, owner:staff?.name ?? '接口人', promise:brief.promise, ...(permission && {permission}) }, this.turnLimit, directory)
      if (staff) delegation.staffId = staff.id
      delegation.hasOriginal = true
      const originals = board.originals ??= {}
      originals[delegation.id] = {text,complete:true}
      session.delegationIds.push(delegation.id)
      board.delegations.push(delegation)
      saveAgreement(board,delegation,'initial',mutation.id,'',undefined,this.stamp())
      const starts = board.starts ??= []
      starts.push({workspaceId: workspace.id, sessionId: session.id, delegationId: delegation.id,
        generation: delegation.generation, ...(staff && {staffToken:staff.token}), requestId: 'start-' + mutation.id, text})
      // The liaison speaks the first turn in its own words; the first hand-over of this owner turn is kept on a retry.
      const liaisonTurns = board.liaisonTurns ??= {}
      liaisonTurns['start-' + mutation.id] = {handoff: handoff ?? assignHandoff(delegation.title, delegation.promise)}
      if (ownerContext?.memoryRefs) (board.orderMemory ??= {})[delegation.id] = structuredClone(ownerContext.memoryRefs)
      return { workspace, delegation, session }
    })
    const current = this.delegation(result.workspace.id,result.delegation.id)
    return { ...result, delegation:{...current},
      session:{...result.session,title:this.session(result.workspace.id,result.session.id).title},firstRequestId:'start-' + requestId }
  }

  /**
   * An assignment on a roster group: the focused group when it can take it (same workspace, open, a roster group, the
   * same directory), otherwise a new group. No executor, no start row: the liaison's hand-over (with the owner's wording
   * quoted) is posted to the group once (`groupStarts`), @-mentioning the staff member the owner named.
   */
  private assignGroup(board: Board, mutation: Mutation, text: string, selected: string | undefined, bound: V2Session | undefined, briefInput: Partial<OrderBrief> | undefined,
    staff: {id:string;name:string;token:string} | undefined, permission: V2CodingPermission | undefined, handoff: string | undefined, directory: string | undefined, inputAttachments?: ChatInputAttachment[], reporting?: EngagementReporting, ownerContext?: LiaisonOrderContext) {
    let workspace = board.workspaces.find(w => w.id === (selected ?? board.personalWorkspaceId))
    if (!workspace) {
      if (selected || board.personalWorkspaceId) return workspaceError(404, '找不到这项交办所在的工作区')
      workspace = newWorkspace(board.workspaces, '我的交办', '', '我')
      board.workspaces.push(workspace)
      board.personalWorkspaceId = workspace.id
    }
    const brief = briefInput ? checkedOrderBrief(text,briefInput) : interimOrderBrief(text)
    const focused = bound && findSession(board, workspace.id, bound.id)
    let session: V2Session
    if (focused && isRosterGroup(focused) && !focused.closed && (directory === undefined || focused.directory === directory)) session = focused
    else {
      session = rosterSession(workspace.id, brief.sessionTitle ?? brief.title, directory)
      board.sessions.push(session)
    }
    const delegation = makeDelegation(workspace, session.id, { text, authorization:ownerContext?.source.text, title:brief.title, owner:staff?.name ?? '接口人', promise:brief.promise, reporting, ...(permission && {permission}) }, this.turnLimit, session.directory)
    if (staff) delegation.staffId = staff.id
    delegation.hasOriginal = true
    const originals = board.originals ??= {}
    const source = ownerContext?.original
    const authorization = ownerContext && {
      requestId:ownerContext.source.requestId,messageId:ownerContext.source.messageId,text:ownerContext.authorizationQuote ?? ownerContext.source.text,
    }
    originals[delegation.id] = {text,complete:true, ...(source && authorization && source.requestId !== authorization.requestId && {
      liaisonSource: {requestId:source.requestId,messageId:source.messageId,authorization},
    })}
    session.delegationIds.push(delegation.id)
    board.delegations.push(delegation)
    saveAgreement(board,delegation,'initial',mutation.id,'',undefined,this.stamp())
    const said = handoff ?? assignHandoff(delegation.title, delegation.promise)
    ;(board.liaisonTurns ??= {})['start-' + mutation.id] = {handoff: said}
    const quoted = source && authorization && source.requestId !== authorization.requestId
      ? text + '\n\n〔主人本次授权〕\n' + authorization.text : text
    const memoryRefs = ownerContext?.memoryRefs
    if (memoryRefs) (board.orderMemory ??= {})[delegation.id] = structuredClone(memoryRefs)
    ;(board.groupStarts ??= []).push({kind: 'assign', requestId: 'start-' + mutation.id, workspaceId: workspace.id, sessionId: session.id, orderId: delegation.id, generation: delegation.reporting ? delegation.generation : undefined,
      handoff: said, original: quoted, ...(staff && {staffId: staff.id}), ...inputAttachments?.length && {inputAttachments: structuredClone(inputAttachments)},
      ...memoryRefs?.length && {memoryRefs: structuredClone(memoryRefs)}, ...ownerContext?.memoryNote && {memoryNote: structuredClone(ownerContext.memoryNote)}})
    return { workspace, delegation, session }
  }

  /** ④：工单产物的个人记忆印章。`undefined` 是 ② 之前或未接入的旧单（未核实），`[]` 是已核实不带私事。 */
  orderMemoryRefs(orderId: string): MemoryRef[] | undefined {
    this.current()
    const refs = this.board.orderMemory?.[orderId]
    return refs && structuredClone(refs)
  }
  /** 兜底补标（只加不减，可以重复执行）：返回补上之后的印章。 */
  addOrderMemory(orderId: string, refs: readonly MemoryRef[]): MemoryRef[] {
    this.current()
    const before = this.board.orderMemory?.[orderId]
    const next = mergeMemoryRefs(before, refs)
    if (before && JSON.stringify(before) === JSON.stringify(next)) return structuredClone(next)
    this.commit(board => { (board.orderMemory ??= {})[orderId] = next })
    return structuredClone(next)
  }
  /** 兜底补标结果通知（只加不减）。 */
  addResultMemory(resultId: string, refs: readonly MemoryRef[]): boolean {
    this.current()
    const row = this.board.resultNotices?.[resultId] ?? this.board.groupEvidence?.[resultId]
    if (!row || !refs.length) return false
    const next = mergeMemoryRefs(row.memoryRefs, refs)
    if (JSON.stringify(row.memoryRefs ?? []) === JSON.stringify(next)) return false
    this.commit(board => {
      const target = board.resultNotices?.[resultId] ?? board.groupEvidence?.[resultId]
      if (target) target.memoryRefs = next
    })
    return true
  }

  /** Roster groups' liaison work whose line is not in the group yet. */
  pendingGroupStarts(sessionId?: string): GroupStart[] {
    this.current()
    return structuredClone((this.board.groupStarts ?? []).filter(row => (!sessionId || row.sessionId === sessionId) &&
      !this.deletedReason(row.workspaceId, row.sessionId, row.orderId)))
  }
  /** The group line of this liaison work is posted. */
  groupStartPosted(requestId: string) {
    if (!(this.board.groupStarts ?? []).some(row => row.requestId === requestId)) return
    this.commit(board => { board.groupStarts = (board.groupStarts ?? []).filter(row => row.requestId !== requestId) })
  }

  /**
   * The owner's supplement on an order of a roster group, relayed by the liaison into the group (no start row: the
   * group line is the delivery). The owner's words come first: a review in flight will not follow up; new terms allow a
   * new follow-up. Replays return the saved state.
   */
  groupFollow(sourceId: string, text: string, workspaceId: string, workOrderId: string, handoffInput?: string, inputAttachments?: ChatInputAttachment[], reporting?: EngagementReporting, memoryRefs?: readonly MemoryRef[],
    memoryNote?: GroupStart['memoryNote'], revision?: {from:string; mutation:Mutation}, ownerWords?: true, reading?:Reading): 'queued' | 'sent' | 'query' {
    this.current()
    const handoff = handoffOf(handoffInput)
    const job = this.delegation(workspaceId, workOrderId)
    const session = this.session(workspaceId, job.sessionId)
    const requestId = 'follow-' + workspaceFingerprint(sourceId)
    const mutation = revision?.mutation ?? assignmentTurn(workspaceId, session.id, requestId, text, workOrderId, inputAttachments)
    const saved = this.receipt(mutation)
    if (saved?.kind === 'follow') return saved.query ? 'query' : (this.board.groupStarts ?? []).some(row => row.requestId === requestId) ? 'queued' : 'sent'
    writable(this.board, workspaceId)
    if (typeof text !== 'string' || !text.trim() || text.length > 64_000) return workspaceError(400,'请填写有效的发言，最多 64000 字')
    if (session.closed) return workspaceError(409,'这场会话已关闭，重新打开原会话即可继续补充')
    if (job.paused || orderEnded(job)) return workspaceError(409, job.status === 'done' ? '这张工单已完成，重新打开后才能补充' : '这张工单已暂停或关闭，请查看工单')
    assertReading(this.board,job,reading)
    const external = !ownerWords && sourceId.startsWith('received-')
    if (!external && isQuery(text,reading)) {
      if (revision) return workspaceError(409,'请填写具体修改要求，查询进度不会发起修订')
      return this.commit(board => {
        board.receipts[mutation.key] = {kind:'follow', hash:mutation.hash, state:'stopped', query:true, ownerWords}
        return 'query' as const
      })
    }
    const queued = this.commitInstruction(board => {
      const order = findDelegation(board, workspaceId, job.id)
      if (!order.remainingTurns) {
        if (external || !requestsReadOnly(text)) return workspaceError(409, BUDGET_USED)
        if (revision) revisionBase(board,order,revision.from ?? '')
        return withdrawOnly(board,order,mutation,text)
      }
      ownerFirst(board, session.id, job.id, true)
      board.receipts[mutation.key] = {kind: 'follow', hash: mutation.hash, state: 'queued', ownerWords}
      const said = handoff ?? followHandoff(job.title)
      ;(board.liaisonTurns ??= {})[requestId] = {handoff: said}
      narrowAccess(board, order, external ? '' : text)
      delete order.autoFollowUps
      if (reporting) order.reporting = reporting
      if (order.reporting) beginRevision(board, order, requestId, external ? '' : text, revision ? 'result' : 'follow', revision?.from,reading,this.stamp())
      else if (revision) return workspaceError(409, '此工单不支持修订交付')
      if (memoryRefs?.length) (board.orderMemory ??= {})[job.id] = mergeMemoryRefs(board.orderMemory?.[job.id], memoryRefs)
      stampQueue(board.followups?.[job.id]?.commitments,order,requestId)
      ;(board.groupStarts ??= []).push({kind: 'follow', requestId, workspaceId, sessionId: session.id, orderId: job.id, generation: order.reporting ? order.generation : undefined, handoff: said, original: text,
        ...(job.staffId && {staffId: job.staffId}), ...inputAttachments?.length && {inputAttachments: structuredClone(inputAttachments)},
        ...memoryRefs?.length && {memoryRefs: mergeMemoryRefs(memoryRefs)}, ...memoryNote && {memoryNote: structuredClone(memoryNote)}})

      return 'queued' as const
    })
    if (!external) this.observeRevision(job,requestId,text)
    return queued
  }

  /**
   * Owner words in a roster group (`mutation` is the owner's request): recorded before the line is written, so a retry
   * finds the same line instead of saying it twice. Checked like a turn: the session is open, the order can take words.
   */
  recordGroupSay(mutation: Mutation, session: V2Session, workOrderId?: string, replySource?: MessageReply, owner?: {text:string; refs?:ChatInputAttachment[]; allowRevision?:boolean; reading?:Reading}) {
    const traceId = this.assertActiveTrace(session, session.traceId)
    if (workOrderId) this.delegation(session.workspaceId, workOrderId)
    const saved = this.receipt(mutation)
    if (saved) {
      if (saved.kind !== 'group-say' || saved.sessionId !== session.id) return workspaceError(409, '这条请求已用于另一项操作，请重新确认')
      if ((saved.traceId ?? INITIAL_WORKSPACE_TRACE) !== traceId) return workspaceError(409, '这条发言已保存在原对话版本')
      return saved.revision
    }
    const recorded = this.commitInstruction(board => {
      writable(board, session.workspaceId)
      if (findSession(board, session.workspaceId, session.id).closed) return workspaceError(409, '这场会话已关闭，重新打开原会话即可继续')
      let revision: number | undefined
      if (workOrderId) {
        const order = findDelegation(board, session.workspaceId, workOrderId)
        if (order.sessionId !== session.id) return workspaceError(409, '这张工单属于另一场会话')
        if (orderEnded(order) || order.paused) return workspaceError(409, stoppedReason(order))
        assertReading(board,order,owner?.reading)
        if (owner && !order.remainingTurns && requestsReadOnly(owner.text)) return withdrawOnly(board,order,mutation,owner.text)
        const accessVersion = order.accessHistory?.length
        // Even a status question can be steered into an executing member. Never let model classification preserve a stale project grant.
        if (owner) narrowAccess(board, order, owner.text)
        if (owner && owner.allowRevision !== false && order.reporting && beginRevision(board, order, mutation.id, owner.text, 'group',undefined,owner.reading,this.stamp())) {
          revision = order.generation
          ;(board.groupStarts ??= []).push({kind:'revision', requestId:mutation.id, workspaceId:session.workspaceId,
            sessionId:session.id, orderId:order.id, generation:revision, handoff:owner.text, inputAttachments:owner.refs, replySource})
        } else if (accessVersion !== order.accessHistory?.length) saveAgreement(board,order,'access',mutation.id)
      }
      board.receipts[mutation.key] = {kind: 'group-say', targetOrder: workOrderId ?? null, hash: mutation.hash, sessionId: session.id, at: now(), traceId, revision,
        ...owner && isQuery(owner.text,owner.reading) && {query:true as const}, ...replySource && {replySource}}
      return revision
    })
    if (recorded && workOrderId && owner) this.observeRevision(this.delegation(session.workspaceId,workOrderId),mutation.id,owner.text)
    return recorded
  }

  /** This is an admission receipt only. A finished turn still needs its native result. */
  planClaimed(workspaceId: string, sessionId: string, orderId: string, key: string, callId: string): boolean {
    this.current()
    const order = orderRecord(this.board,workspaceId,orderId)
    if (!order || order.sessionId !== sessionId) return false
    const {claim,call} = planRefs(this.board,order,key,callId)
    const attempt = this.board.receipts[claim], receipt = this.board.receipts[call]
    return attempt?.kind === 'plan-claim' && attempt.hash === call && receipt?.kind === 'plan-call' && receipt.hash === claim
  }

  /**
   * One member call of a roster group on an order uses one turn of its budget. The refusal reason when the order cannot
   * take a call (finished, cancelled, paused, out of budget, or not this group's).
   */
  chargeGroupCall(workspaceId: string, sessionId: string, orderId: string, requestId?:string, callId?:string, planKey?:string): string | undefined {
    this.current()
    const refusal = this.deletedReason(workspaceId, sessionId, orderId)
    if (refusal) return refusal
    const order = orderRecord(this.board, workspaceId, orderId)
    if (!order || order.sessionId !== sessionId) return '这张工单不属于本群'
    if (this.board.workspaces.some(row => row.id === workspaceId && workspaceArchived(row))) return WORKSPACE_ARCHIVED
    if (orderEnded(order) || order.paused) return stoppedReason(order)
    let plan: ReturnType<typeof planRefs> | undefined
    if (planKey !== undefined) {
      const waiting = trackedPlanDependency(this.board,order).blocked
      if (waiting) return waiting
      if (!this.activePlanOrder(workspaceId,orderId)) return '原群会话已变更，无法执行分工'
      if (this.board.resultNotices?.[this.planCheckpointId(order)]) return '本版已交付，请提出新的修订要求后再分工'
      if (!callId?.trim() || !planAttempt(planKey,orderId)) return '分工步骤或调用标识无效'
      plan = planRefs(this.board,order,planKey,callId)
      if (this.board.receipts[plan.claim] || this.board.receipts[plan.call]) return '这次分工已认领，请先核对执行回执'
    }
    if (!order.remainingTurns) return BUDGET_USED
    if (requestId && (!this.mayTakeWait(order,requestId) ||
      handoffFor(this.board.followups?.[orderId]?.commitments,requestId)?.condition?.tracking?.arrival?.claim))
      return '这次资料交接已处理或授权已变更。'
    this.commit(board => {
      const job = findDelegation(board, workspaceId, orderId)
      const row = requestId && handoffFor(board.followups?.[orderId]?.commitments,requestId)
      if (row && callId) row.condition!.tracking!.arrival!.claim = callId
      if (plan) {
        board.receipts[plan.claim] = {kind:'plan-claim',hash:plan.call,binding:planBinding(board,job)}
        board.receipts[plan.call] = {kind:'plan-call',hash:plan.claim}
      }
      job.remainingTurns--
      job.status = 'active'
      delete job.reason
    })
  }
  /** Orders of a roster group that were working and now have no member call: waiting for the next follow-up. */
  settleGroupOrders(workspaceId: string, sessionId: string, busy: ReadonlySet<string>) {
    this.current()
    if (this.deletedReason(workspaceId, sessionId)) return
    const idle = this.board.delegations.filter(row => row.workspaceId === workspaceId && row.sessionId === sessionId &&
      !row.deletedAt && row.status === 'active' && !busy.has(row.id))
    if (!idle.length) return
    this.commit(board => {
      for (const row of idle) {
        const job = findDelegation(board, workspaceId, row.id)
        job.status = 'waiting'
        job.reason = job.remainingTurns ? job.reporting && job.reason || '群里这一轮已交回，等待下一次跟进' : BUDGET_USED
      }
    })
  }
  /** Roster groups (to start their engines). */
  rosterSessions() {
    this.current()
    return this.board.sessions.filter(session => !session.deletedAt && isRosterGroup(session))
  }

  /** The last line of a roster group whose results were published (undefined: never). */
  groupResultsChecked(sessionId: string): number | undefined {
    this.current()
    return this.board.groupResultsChecked?.[sessionId]
  }

  /**
   * Results of a roster group's lines up to `checkedTo` (the result notices, deduplicated by id), and, when one of its
   * order batches landed (`acceptance`), that batch's acceptance review: all in one write, so a batch under review always
   * has its notices. The review is skipped when the order cannot be reviewed now (finished, paused, another group's) or
   * was already registered; the registered record is returned.
   */
  publishGroupResults(workspaceId: string, sessionId: string, checkedTo: number, notices: StoredResult[],
    acceptance?: {turnId: string; orderId: string; batchId: string; done: string[]; results: number[]}): AcceptanceRecord | undefined {
    this.current()
    if (this.deletedReason(workspaceId, sessionId)) return
    const order = acceptance && orderRecord(this.board, workspaceId, acceptance.orderId)
    const review = !!acceptance && !this.board.acceptances?.[acceptance.turnId] && !!order && !order.deletedAt && order.sessionId === sessionId && !orderEnded(order) && !order.paused
    const fresh = notices.filter(notice => !this.board.resultNotices?.[notice.id] && !this.board.groupEvidence?.[notice.id] &&
      !this.deletedReason(notice.workspaceId, notice.sessionId, notice.orderId))
    if (!review && !fresh.length && (this.board.groupResultsChecked?.[sessionId] ?? 0) >= checkedTo) return
    return this.commit((board, deliveries) => {
      const session = findSession(board, workspaceId, sessionId)
      for (const notice of fresh) {
        const job = findDelegation(board, notice.workspaceId, notice.orderId)
        if (job.sessionId !== session.id || notice.sessionId !== session.id) return workspaceError(409, '这份报告的负责工单已经变更')
        if (job.reporting) (board.groupEvidence ??= {})[notice.id] ??= notice
        else {
          ;(board.resultNotices ??= {})[notice.id] = notice
          deliveries.push(notice)
        }
      }
      const checked = board.groupResultsChecked ??= {}
      checked[sessionId] = Math.max(checked[sessionId] ?? 0, checkedTo)
      if (!review) return undefined
      const record: AcceptanceRecord = {workspaceId, sessionId, orderId: order.id, generation: order.generation, at: now(), state: 'pending',
        traceId: board.dialogueTraces?.[sessionId]?.active ?? INITIAL_WORKSPACE_TRACE,
        group: {batchId: acceptance.batchId, done: [...acceptance.done], results: [...acceptance.results]}}
      ;(board.acceptances ??= {})[acceptance.turnId] = record
      return structuredClone(record)
    })
  }

  /** Choices advertised to read clients use the same state rules as applying an order action. */
  orderActions(order: V2Delegation) {
    if (workspaceArchived(this.workspace(order.workspaceId))) return []
    const hasSession = !this.deletedReason(order.workspaceId, order.sessionId)
    return (Object.keys(ORDER_ACTIONS) as V2DelegationAction[])
      .filter(action => (hasSession || !orderActionNeedsSession(action)) && orderActionPrecondition(order, action) === undefined)
  }

  act(mutation: Mutation, workspaceId: string, id: string, body: Body, at = new Date(), recordEnded = false) {
    const current = this.delegation(workspaceId, id)
    if (orderActionNeedsSession(body.action) || body.from !== undefined) this.session(workspaceId, current.sessionId)
    return this.write(mutation, board => {
      writable(board, workspaceId)
      const delegation = findDelegation(board, workspaceId, id)
      if (body.expectedGeneration !== undefined && body.expectedGeneration !== delegation.generation) {
        return workspaceError(409, body.from !== undefined && body.action === 'complete' ? STALE_ACCEPTANCE : '工单已变更，请重新打开后确认')
      }
      const action = body.action
      if (recordEnded && orderEnded(delegation)) return {delegation}
      const prerequisite = orderActionPrecondition(delegation, action)
      if (delegation.status === 'closed') {
        return prerequisite ? workspaceError(409, prerequisite) : {delegation}
      }
      if (body.stopSchedule !== undefined && (action !== 'complete' || body.stopSchedule !== true)) return workspaceError(400, '只有收单可以同时停止周期安排')
      // A choice taken on a liaison message of this order (`from`: that message).
      const origin = body.from === undefined ? undefined : messageOrigin(board, delegation, body.from, action)
      if (prerequisite === null) return {delegation}
      if (prerequisite) return workspaceError(409, prerequisite)
      switch (action) {
        case 'pause':
          delegation.paused = true
          delegation.status = 'waiting'
          delegation.reason = '你已暂停，等待恢复'
          break
        case 'resume':
          if (delegation.paused) {
            for (const row of board.followups?.[id]?.commitments ?? []) {
              const track = row.condition?.tracking
              if (row.resolvedAt || !track) continue
              track.version++
              delete track.notice
              if (Date.parse(track.checkAt) <= at.getTime()) track.needsReview = true
            }
            const schedule = board.followups?.[id]?.schedule
            if (schedule?.enabled) {
              schedule.enabledAt = at.toISOString()
              schedule.revision = randomUUID()
            }
          }
          delete delegation.paused
          delegation.status = 'accepted'
          delete delegation.reason
          break
        case 'cancel':
          closeOrder(board, delegation, field(body.reason, '取消理由', 2000, '你已取消这张工单'))
          if (origin?.kind === 'command') origin.row.resolved = {kind: 'cancel', at: at.toISOString()}
          break
        case 'complete': {
          finishOrder(board, delegation, at, 'owner', origin?.kind === 'command' ? origin.requestId : undefined)
          if (body.stopSchedule === true) stopOrderSchedule(board, id)
          if (origin?.kind === 'command') origin.row.resolved = {kind: 'complete', at: at.toISOString()}
          if (origin?.kind === 'acceptance') origin.row.completedAt = at.toISOString()
          break
        }
        case 'reopen': {
          // Reopened with its tier; a project trust ended with the order and is granted again if needed.
          const project = delegation.directory ?? board.workspaces.find(ws => ws.id === workspaceId)?.projectDirectory
          if (delegation.accessHistory?.length || project) setAccess(delegation, codingPermission(delegation), 'purpose', project, at.toISOString())
          delegation.status = 'waiting'
          delegation.reason = '你已重新打开这张工单，可以在对话里继续'
          delete delegation.completedAt
          delete delegation.completedBy
          delete delegation.completedFrom
          // A schedule kept while the order was finished starts again from now; missed weeks are not made up.
          const schedule = board.followups?.[id]?.schedule
          if (schedule?.enabled) {
            schedule.enabledAt = at.toISOString()
            schedule.revision = randomUUID()
          }
          if (origin?.kind === 'command') origin.row.resolved = {kind: 'reopen', at: at.toISOString()}
          break
        }
        case 'narrow': {
          const boundary = field(body.boundary, '新的操作范围', 4000)
          if (boundary === delegation.boundary) return { delegation }
          const prior = board.decisions.findLast(d => d.delegationId === id)
          board.decisions.push({ id: prior?.id ?? randomUUID(), workspaceId, delegationId: id, text: boundary, version: (prior?.version ?? 0) + 1, at: now() })
          delegation.boundary = boundary
          // A free-text restriction cannot safely be converted into a set of allowed writes.
          const project = delegation.directory ?? board.workspaces.find(ws => ws.id === workspaceId)?.projectDirectory
          setAccess(delegation, 'read-only', 'instruction', project, at.toISOString())
          if (delegation.status === 'active') {
            delegation.status = 'waiting'
            delegation.reason = '操作范围已变更，等待按新范围继续'
          }
          break
        }
        default: return workspaceError(400, '未知工单操作')
      }
      // The owner acted on the order: a pending acceptance decision is settled, and new terms allow a new follow-up.
      if (delegation.acceptance?.awaitingOwner) delete delegation.acceptance.awaitingOwner
      if (action === 'narrow') delete delegation.autoFollowUps
      advance(board, delegation)
      if (action === 'reopen') saveAgreement(board,delegation,'access',mutation.id)
      if (action === 'narrow') saveAgreement(board,delegation,'scope',mutation.id,delegation.boundary)
      return { delegation }
    })
  }

  /**
   * The owner's command tier for a coding work order. It takes effect from the next command, so it neither bumps
   * the generation nor stops the running turn. `change` is absent when nothing changed (or on a replay).
   */
  setPermission(mutation: Mutation, workspaceId: string, id: string, body: Body, at = new Date()): {delegation: V2Delegation; change?: V2PermissionChange} {
    const replay = this.receipt(mutation)?.kind === 'mutation'
    const result = this.write(mutation, board => {
      writable(board, workspaceId)
      const delegation = findDelegation(board, workspaceId, id)
      if (orderEnded(delegation)) return workspaceError(409, delegation.status === 'done' ? '这张工单已经完成' : '这张工单已经关闭')
      const to = permissionOf(body.permission) ?? workspaceError(400, '请选择只读、仅写报告、请求批准、代为批准或完全访问')
      const from = codingPermission(delegation)
      const previous = delegation.accessHistory?.at(-1)
      const project = delegation.directory ?? board.workspaces.find(ws => ws.id === workspaceId)?.projectDirectory
      const identity = body.projectTrust !== undefined ? this.projectBinding(delegation) : undefined
      if (body.projectTrust !== undefined && (to !== 'read-only' || !identity || body.projectTrust !== identity.token || delegation.paused)) {
        return workspaceError(409, '项目或工单约定已变化，请重新核对后授权')
      }
      if (from === to && !identity && !previous?.projectTrust) return { delegation }
      const access = setAccess(delegation, to, 'owner', project, at.toISOString())
      saveAgreement(board,delegation,'access',mutation.id)
      if (identity) access.projectTrust = {binding:identity.binding, purpose:identity.purpose,
        expiresAt:new Date(at.getTime() + 30 * 86400000).toISOString()}
      return { delegation, change: {at: at.toISOString(), from, to, ...((identity || previous?.projectTrust) && {projectWrite:!!identity})} }
    })
    return replay ? {delegation: result.delegation} : result
  }

  createSession(mutation: Mutation, workspaceId: string, body: Body) {
    return this.write(mutation, board => {
      writable(board, workspaceId)
      if (this.rosterGroups) {
        // Every new conversation is a group: the kind and executor an older client sends are accepted and ignored.
        const ids: unknown = body.delegationIds ?? []
        if (!Array.isArray(ids) || ids.length) return workspaceError(409, '每张工单已有负责会话，请从工单打开原会话')
        this.workspace(workspaceId)
        const session = rosterSession(workspaceId, field(body.title, '会话名称', 300))
        board.sessions.push(session)
        return { session }
      }
      const kind = body.kind
      if (kind !== 'coding' && kind !== 'group') return workspaceError(400, '请选择编程会话或群聊')
      const executor = body.executor ?? (kind === 'group' ? 'dsh' : undefined)
      if (executor !== 'codex' && executor !== 'claude-code' && executor !== 'dsh'
        || (kind === 'group') !== (executor === 'dsh')) return workspaceError(400, '会话类型与执行者不匹配')
      const ids: unknown = body.delegationIds ?? []
      if (!Array.isArray(ids) || ids.length > 100 || !ids.every((id): id is string => typeof id === 'string')) return workspaceError(400, '关联工单列表无效')
      const delegationIds: string[] = [...new Set(ids)]
      for (const id of delegationIds) findDelegation(board, workspaceId, id)
      if (delegationIds.length) return workspaceError(409, '每张工单已有负责会话，请从工单打开原会话')
      const session: V2Session = { id: randomUUID(), workspaceId, title: field(body.title, '会话名称', 300), kind,
        executor, delegationIds, closed: false, createdAt: now() }
      board.sessions.push(session)
      return { session }
    })
  }

  setSessionClosed(mutation: Mutation, workspaceId: string, id: string, closed: boolean, expectedVersion?: unknown) {
    return this.write(mutation, board => {
      writable(board, workspaceId)
      const session = findSession(board, workspaceId, id)
      const version = session.lifecycleVersion ?? 0
      if (expectedVersion !== undefined && expectedVersion !== version) return workspaceError(409, '会话状态已变更，请重新读取后再操作')
      if (session.closed !== closed) {
        session.closed = closed
        session.lifecycleVersion = version + 1
      }
      return { session }
    })
  }

  /**
   * The order a session message is for. Unnamed, it is the session's one order while that order is still open (see
   * `defaultTalkOrder`); an ended order no longer takes the session's words, they are its own discussion. `null` asks
   * for the discussion outright, also beside an open order. A named order is checked as named and never swapped for
   * the discussion.
   */
  target(session: V2Session, requested: unknown, distributed = false): string | undefined {
    const {delegationIds} = this.session(session.workspaceId, session.id)
    if (requested === null) return
    const id = requested === undefined
      ? delegationIds.length === 1 ? defaultTalkOrder([this.delegation(session.workspaceId, delegationIds[0]!)], distributed)?.id : undefined
      : requested
    if (id === undefined) return
    if (typeof id !== 'string' || !id) return workspaceError(400, '请选择有效的工单')
    if (this.delegation(session.workspaceId, id).sessionId !== session.id) return workspaceError(409, '这张工单属于另一场会话，请打开它的负责会话')
    return id
  }

  /**
   * What the session's discussion continues: its ended orders that the session's own executor ran (a named staff
   * member's words stay with that member's authorization), and the one of them worked last, whose working copy the
   * discussion uses. Undefined while no such order has ended.
   */
  carryOver(session: V2Session): V2Carry | undefined {
    const {delegationIds} = this.session(session.workspaceId, session.id)
    const ended = delegationIds.flatMap(id => {
      const order = orderRecord(this.board, session.workspaceId, id)
      return order && !order.deletedAt && orderEnded(order) && !order.staffId ? [order.id] : []
    })
    if (!ended.length) return
    const ids = new Set(ended)
    const last = Object.values(this.board.receipts).findLast(row => row.kind === 'turn' && row.sessionId === session.id && row.reserved.some(hold => ids.has(hold.id)))
    const from = last?.kind === 'turn' ? last.reserved.find(hold => ids.has(hold.id))?.id : undefined
    return {orders: ended, from: from ?? ended.at(-1)!}
  }

  context(session: V2Session, workOrderId?: string) {
    this.session(session.workspaceId, session.id)
    const workspace = this.workspace(session.workspaceId)
    const delegations = workOrderId ? [this.delegation(workspace.id,workOrderId)] : []
    const decisions = this.board.decisions.filter(d => d.workspaceId === workspace.id && d.delegationId === workOrderId)
    const current = new Map(decisions.map(decision => [decision.id, decision]))
    return { workspace, delegations, decisions: [...current.values()] }
  }

  pendingStarts(sessionId?: string) {
    this.current()
    return structuredClone((this.board.starts ?? []).filter(row => (!sessionId || row.sessionId === sessionId) &&
      !this.deletedReason(row.workspaceId, row.sessionId, row.delegationId)))
  }

  /** Accept the owner's supplement before the native conversation is free. Reservation consumes the row. */
  queueFollow(sourceId: string, text: string, workspaceId: string, workOrderId: string, staffToken?:string, handoffInput?: string, ownerWords?:true) {
    this.current()
    const handoff = handoffOf(handoffInput)
    const job = this.delegation(workspaceId,workOrderId)
    const session = this.session(workspaceId,job.sessionId)
    const requestId = 'follow-' + workspaceFingerprint(sourceId)
    const mutation = assignmentTurn(workspaceId,session.id,requestId,text,workOrderId)
    const saved = this.receipt(mutation)
    if (saved?.kind === 'follow' || saved?.kind === 'turn') return saved.state
    writable(this.board, workspaceId)
    if (typeof text !== 'string' || !text.trim() || text.length > 64_000) return workspaceError(400,'请填写有效的发言，最多 64000 字')
    if (session.closed) return workspaceError(409,'这场会话已关闭，重新打开原会话即可继续补充')
    if (job.paused || orderEnded(job)) return workspaceError(409, job.status === 'done' ? '这张工单已完成，重新打开后才能补充' : '这张工单已暂停或关闭，请查看工单')
    return this.commitInstruction(board => {
      const order = findDelegation(board, workspaceId, job.id)
      // A new supplement supersedes automatic follow-ups, but not owner reservations.
      const waiting = (board.starts ?? []).filter(row => row.delegationId === job.id && row.generation === job.generation && !row.requestId.startsWith(AUTO_FOLLOW_UP))
      if (job.remainingTurns <= waiting.length) {
        if (!sourceId.startsWith('received-') && requestsReadOnly(text)) return withdrawOnly(board,order,mutation,text)
        return workspaceError(409,'可用对话额度已全部使用或留给先前接收的要求')
      }
      ownerFirst(board, session.id, job.id, true)
      ;(board.starts ??= []).push({kind:'follow',...(staffToken && {staffToken}),workspaceId,sessionId:session.id,delegationId:job.id,generation:job.generation,requestId,text})
      board.receipts[mutation.key] = {kind:'follow',hash:mutation.hash,state:'queued',ownerWords}
      const liaisonTurns = board.liaisonTurns ??= {}
      liaisonTurns[requestId] = {handoff: handoff ?? followHandoff(job.title)}
      // A supplement changes the terms: the liaison may follow up once more.
      const words = sourceId.startsWith('received-') ? '' : text
      narrowAccess(board, order, words)
      saveAgreement(board,order,'follow',mutation.id,words,undefined,this.stamp())
      stampQueue(board.followups?.[job.id]?.commitments,order,requestId)
      delete order.autoFollowUps
      return 'queued' as const
    })
  }

  /**
   * Record owner words for the running turn `parent` (absent: no turn can take them, they go to the next one). Checked
   * like a turn of the order, but no budget is used unless they are queued.
   */
  interject(mutation: Mutation, session: V2Session, workOrderId: string | undefined, parent: string | undefined, text: string, staffToken?: string, replySource?: MessageReply) {
    this.commit(board => { recordInterjection(board, mutation, session, workOrderId, parent, text, staffToken, replySource) })
  }

  /** Words still waiting for the outcome of the turn they were sent into. */
  steering(sessionId: string, parent: string) {
    this.current()
    return Object.entries(this.board.receipts).flatMap(([key, r]) => r.kind === 'interject' && r.sessionId === sessionId && r.parent === parent && r.state === 'steering'
      ? [{id: key.slice('req-'.length), text: r.text, workOrderId: r.workOrderId ?? undefined, ...r.replySource && {replySource: r.replySource}}] : [])
  }

  interjection(id: string): Interjected | undefined {
    this.current()
    const receipt = this.board.receipts['req-' + id]
    return receipt?.kind === 'interject' ? structuredClone(receipt) : undefined
  }

  /** The running turn took the words. */
  steered(id: string) {
    this.commit(board => {
      const receipt = board.receipts['req-' + id]
      if (receipt?.kind === 'interject' && receipt.state === 'steering') receipt.state = 'steered'
    })
  }

  /**
   * Move words the running turn did not take to the next turn of the same order, which uses one turn of its budget
   * when it is reserved. The order must still be the one they were said to, with budget left for everything queued.
   */
  queueInterjection(id: string): {state: 'queued'} | {state: 'unsent' | 'stopped'; reason: string} {
    return this.commit(board => queueRow(board, id))
  }

  /**
   * Owner words for an idle session whose project directory another turn uses: they become the next turn of the order
   * (a start row, no budget until it is reserved) and wait for the directory. Nothing is saved when they cannot queue.
   */
  queueWaiting(mutation: Mutation, session: V2Session, workOrderId: string | undefined, text: string, staffToken: string | undefined, waitingFor: V2DirectoryWait, replySource?: MessageReply) {
    this.commit(board => {
      recordInterjection(board, mutation, session, workOrderId, undefined, text, staffToken, replySource)
      const queued = queueRow(board, mutation.id)
      if (queued.state !== 'queued') return workspaceError(409, queued.reason)
      const start = board.starts!.find(row => row.sessionId === session.id && row.requestId === mutation.id)!
      start.waitingFor = waitingFor
      start.waitingSince = now()
    })
  }

  /** The start row `requestId` waits for its project directory behind `waitingFor`. False when no such row is queued. */
  markWaiting(sessionId: string, requestId: string, waitingFor: V2DirectoryWait): boolean {
    this.current()
    const start = this.board.starts?.find(row => row.sessionId === sessionId && row.requestId === requestId)
    if (!start) return false
    if (start.waitingSince && JSON.stringify(start.waitingFor) === JSON.stringify(waitingFor)) return true
    this.commit(board => {
      const row = board.starts!.find(item => item.sessionId === sessionId && item.requestId === requestId)!
      row.waitingFor = waitingFor
      row.waitingSince ??= now()
    })
    return true
  }

  /**
   * Owner words for the same order (or discussion) as the turn `into` that waits for its directory: they join that turn's
   * input instead of becoming a turn of their own. False when that turn is not a queued start row of the same target.
   */
  mergeWaiting(mutation: Mutation, session: V2Session, workOrderId: string | undefined, text: string, into: string, staffToken?: string, replySource?: MessageReply): boolean {
    this.current()
    const start = this.board.starts?.find(row => row.sessionId === session.id && row.requestId === into)
    if (!start || start.delegationId !== workOrderId) return false
    this.commit(board => {
      const receipt = recordInterjection(board, mutation, session, workOrderId, into, text, staffToken, replySource)
      receipt.state = 'queued'
      receipt.mergedInto = into
      const row = board.starts!.find(item => item.sessionId === session.id && item.requestId === into)!
      row.merged = [...row.merged ?? [], {id: mutation.id, text, ...replySource && {replySource}}]
      ownerFirst(board, session.id, workOrderId, true)
    })
    return true
  }

  /** The owner stops the turn `requestId` that waits for its directory: it never starts, and words merged into it stop too. */
  stopWaiting(mutation: Mutation, workspaceId: string, sessionId: string, requestId?: string) {
    return this.write(mutation, board => {
      writable(board, workspaceId)
      const session = findSession(board, workspaceId, sessionId)
      const start = requestId ? board.starts?.find(row => row.sessionId === sessionId && row.requestId === requestId) : undefined
      if (!start) return {session}
      board.starts = board.starts!.filter(row => row !== start)
      dropStart(board, start)
      const order = start.delegationId ? board.delegations.find(row => row.id === start.delegationId && row.sessionId === sessionId) : undefined
      if (order && !orderEnded(order) && order.status !== 'active') {
        order.status = 'waiting'
        order.reason = '你已叫停等待项目目录的这一轮，可以在对话里重新发起'
      }
      return {session, stopped: start.requestId}
    })
  }

  reserve(mutation: Mutation, session: V2Session, workOrderId?: string, startGeneration?: number, staffToken?:string, review = false, replySource?: MessageReply) {
    this.assertActiveTrace(session, session.traceId)
    this.commit(board => {
      writable(board, session.workspaceId)
      const storedSession = findSession(board, session.workspaceId, session.id)
      const priorTurn = board.receipts[mutation.key]
      if (priorTurn?.kind === 'turn' && priorTurn.staffToken && priorTurn.staffToken !== staffToken) {
        return workspaceError(409,'原发言所用的幕僚资料已变更，请提出新的要求')
      }
      const start = board.starts?.find(row => row.sessionId === session.id)
      if (start && startGeneration === undefined) return workspaceError(409, '这场会话还有已接收的要求正在排队，请稍后继续')
      if (startGeneration !== undefined) {
        const prior = board.receipts[mutation.key]
        const startHash = start && (start.hash ?? assignmentTurn(start.workspaceId, start.sessionId, start.requestId, start.text, start.kind === 'follow' ? start.delegationId : undefined).hash)
        const initial = start && start.delegationId === workOrderId && start.generation === startGeneration && startHash === mutation.hash
        const retry = prior?.kind === 'turn' && prior.state === 'unsent' && prior.hash === mutation.hash
          && !start && !!workOrderId
          && Object.values(board.receipts).findLast(r => r.kind === 'turn' && r.sessionId === session.id && r.reserved.some(h => h.id === workOrderId)) === prior
        const job = workOrderId ? findDelegation(board, session.workspaceId, workOrderId) : undefined
        if ((!initial && !retry) || job && job.generation !== startGeneration) return workspaceError(409, '这项交办已有新的指示，请按当前工单继续')
      }
      if (storedSession.closed && startGeneration === undefined) return workspaceError(409, '这场会话已关闭，重新打开原会话即可继续补充')
      const reserved: Turn['reserved'] = []
      if (workOrderId) {
        const d = findDelegation(board, session.workspaceId, workOrderId)
        if (d.sessionId !== session.id) return workspaceError(409, '这张工单属于另一场会话')
        if (orderEnded(d) || d.paused) return workspaceError(409, stoppedReason(d))
        if (!d.remainingTurns) return workspaceError(409, BUDGET_USED)
        d.remainingTurns--
        d.status = 'active'
        delete d.reason
        reserved.push({id:d.id, generation:d.generation})
      }
      const prior=board.receipts[mutation.key]
      const ownerWords=(prior?.kind==='follow' || prior?.kind==='turn') && prior.ownerWords
      board.receipts[mutation.key] = { kind: 'turn', ...ownerWords && {ownerWords}, state: 'pending', hash: mutation.hash, sessionId: session.id, reserved, at: now(), ...(staffToken && {staffToken}),
        ...session.traceId && {traceId: session.traceId},
        ...replySource && {replySource},
        ...(review && reserved.length === 1 && {review: true as const}) }
      if (start) board.starts = board.starts!.filter(row => row !== start)
    })
  }

  private settle(board: Board, receipt: Turn, state: 'sent' | 'unknown' | 'unsent', detail?: string) {
    receipt.state = state
    if ((state === 'sent' || state === 'unknown') && receipt.reserved.length === 1) receipt.resultCheck = 'pending'
    const pending = Object.values(board.receipts).filter(r => r.kind === 'turn' && r.state === 'pending')
    for (const hold of receipt.reserved) {
      const delegation = board.delegations.find(d => d.id === hold.id)!
      if (deletedReason(board, delegation.workspaceId, receipt.sessionId, delegation.id)) continue
      if (state === 'unsent') delegation.remainingTurns++
      if ((receipt.traceId ?? INITIAL_WORKSPACE_TRACE) !== (board.dialogueTraces?.[receipt.sessionId]?.active ?? INITIAL_WORKSPACE_TRACE)) continue
      if (delegation.sessionId !== receipt.sessionId || delegation.generation !== hold.generation ||
        pending.some(r => r.kind === 'turn' && r.reserved.some(p => p.id === hold.id && p.generation === hold.generation))) continue
      delegation.status = 'waiting'
      delegation.reason = state === 'unknown' ? UNKNOWN_TURN
        : !delegation.remainingTurns ? BUDGET_USED : state === 'unsent' ? (detail || '消息尚未派发，等待继续') : '本轮对话已返回，等待下一次跟进'
    }
  }

  finishTurn(mutation: Mutation, state: 'sent' | 'unknown' | 'unsent', detail?: string) {
    this.commit(board => {
      const receipt = board.receipts[mutation.key]
      if (receipt?.kind !== 'turn' || receipt.state !== 'pending') return workspaceError(409, '这次发言已结束')
      this.settle(board, receipt, state, detail)
      if (state === 'sent') for (const hold of receipt.reserved) {
        const job = board.delegations.find(row=>row.id===hold.id && row.generation===hold.generation)
        if (job && this.mayTakeWait(job,mutation.id)) stampPickup(board.followups?.[job.id]?.commitments,job,mutation.id,job.owner)
      }
    })
  }

  /** Turns a restart cut off whose owner has not been reminded yet, with the orders they held. */
  interruptedTurns() {
    this.current()
    return Object.entries(this.board.receipts).flatMap(([key, r]) => {
      if (r.kind !== 'turn' || !r.interrupted) return []
      const orders = r.reserved.flatMap(hold => this.board.delegations.filter(d => !d.deletedAt && d.id === hold.id && d.generation === hold.generation && d.sessionId === r.sessionId))
      const session = this.board.sessions.find(row => row.id === r.sessionId && !row.deletedAt)
      // A session no longer on the board has nobody to remind; the mark is still returned so it gets cleared.
      return [{turnId: key.slice('req-'.length), sessionId: r.sessionId, workspaceId: session?.workspaceId ?? '', at: r.interrupted,
        orderIds: session ? orders.map(order => order.id) : []}]
    })
  }
  clearInterrupted(turnIds: readonly string[]) {
    const keys = turnIds.map(id => 'req-' + id).filter(key => { const r = this.board.receipts[key]; return r?.kind === 'turn' && !!r.interrupted })
    if (!keys.length) return
    this.commit(board => { for (const key of keys) delete (board.receipts[key] as Turn).interrupted })
  }

  unknownTurns(sessionId: string, traceId?: string) {
    this.current()
    const session = this.board.sessions.find(row => row.id === sessionId && !row.deletedAt)
    if (!session) return []
    return Object.entries(this.board.receipts)
      .filter(([, r]) => r.kind === 'turn' && r.sessionId === sessionId && r.state === 'unknown' &&
        (!traceId || (r.traceId ?? INITIAL_WORKSPACE_TRACE) === traceId) &&
        !r.reserved.some(hold => this.deletedReason(session.workspaceId, sessionId, hold.id)))
      .map(([key]) => key.slice('req-'.length))
  }

  confirmTurn(session: V2Session, id: string) {
    const key = 'req-' + id
    const receipt = this.board.receipts[key]
    if (receipt?.kind !== 'turn' || receipt.sessionId !== session.id || receipt.state !== 'unknown') return
    this.commit(board => {
      const turn = board.receipts[key] as Turn
      turn.state = 'sent'
      if (turn.reserved.length === 1) turn.resultCheck = 'pending'
      for (const hold of turn.reserved) {
        const job = orderRecord(board, session.workspaceId, hold.id)
        if (!job || deletedReason(board, session.workspaceId, session.id, job.id) || job.sessionId !== session.id || job.generation !== hold.generation || job.reason !== UNKNOWN_TURN || job.status !== 'waiting') continue
        const unresolved = Object.values(board.receipts).some(r => r.kind === 'turn' && r.state === 'unknown'
          && r.reserved.some(h => h.id === job.id && h.generation === job.generation))
        if (!unresolved) job.reason = job.remainingTurns ? '本轮对话已返回，等待下一次跟进' : BUDGET_USED
      }
    })
  }
}
