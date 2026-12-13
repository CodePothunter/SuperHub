import type { ExperienceRef } from './workspace-experience.ts'
import type { MemoryRef } from './personal-memory.ts'

/** One pending request for the owner, linked to its original group message. */
export interface OwnerAction {
  id: string
  workspaceId: string
  sessionId: string
  orderId?: string
  messageId: string
  question: string
  /** Host interruption with budget left to resume on the existing order. */
  canContinue?: true
  at: string
  workspaceName: string
  sessionTitle: string
}

export const ENGAGEMENT_REPORTING = ['final', 'milestone', 'each'] as const
export type EngagementReporting = typeof ENGAGEMENT_REPORTING[number]

export function isEngagementReporting(value: unknown): value is EngagementReporting {
  return ENGAGEMENT_REPORTING.some(mode => mode === value)
}

export interface EngagementMessage {
  seq: number
  speakerId: string
  author: string
  text: string
  replyTo?: number
  /** Owner-selected prior speech, placed beside the newly sent words. */
  replyContext?: string
  workOrderId?: string
  ownerActionId?: string
  attachments?: readonly {label: string; excerpt?: string}[]
}

export interface EngagementInput {
  turn: 'liaison' | 'member' | 'owner'
  /** The ordinary group scheduler has already handled this member's mentions. */
  ownerQuestionCheck?: true
  source: EngagementMessage
  messages: readonly EngagementMessage[]
  order?: {
    id: string
    title: string
    promise: string
    agreement?: import('./workspace-v2.ts').DeliveryAgreementView
    original: string
    generation?: number
    remainingTurns?: number
    reporting?: EngagementReporting
  }
  pending: readonly {id: string; question: string; messageId: string; answerMessageId?: string}[]
  members: readonly {id: string; name: string}[]
  activeMembers?: readonly {id: string; workOrderId?: string}[]
  deliveredCheckpoints?: readonly string[]
  triggerSeq?: number
  now?: string
}

export interface ResultExcerpt {
  seq: number
  kind: 'body' | 'conclusion' | 'support'
  quote: string
}

// Only host-computed fingerprints cross handoffs. Sections retain their
// ordered ancestry, so identical statements under siblings stay independent.
interface ClaimLocation {
  origin:string
  statement:string
  // Absent for a heading on the claim's own path.
  contextStatement?:string
  // Scoped price identity for a pending check, stable across role order.
  offer?:string
}

// Host-grounded, content-addressed relations inside a single contribution.
export interface ClaimLink {
  seq:number
  file?:string
  kind:'withdrawn'|'requires'|'historical'|'pending'|'confirmed'
  claim:string
  context:string
  /** Added when restoring a verified relation. Not a model field. */
  location?:ClaimLocation
}

/** A verified relationship tied to the speaker and complete source, not its path. */
export type ClaimConstraint = Pick<ClaimLink,'kind'|'claim'|'context'|'location'> & {basis:string;observed?:true}

export interface EngagementDecision {
  kind: 'none' | 'continue' | 'ask' | 'deliver' | 'wait'
  text?: string
  memberIds?: string[]
  resolved?: string[]
  checkpoint?: string
  reviewAt?: string
  waitForMember?: string
  blockReason?: 'missing-capability'|'deferred-by-owner'
  reporting?: EngagementReporting
  final?: boolean
  reason?: string
  title?: string
  promise?: string
  report?: string
  sourceSeq?: number
  evidenceSeqs?: number[]
  resultEvidence?: ResultExcerpt[]
  claimLinks?: ClaimLink[]
  /** Host only. Survives a rejected handoff even when its next action changes. */
  claimConstraints?: ClaimConstraint[]
  /** Host only. Binds the reviewed proposal to the actual sources and the separate review record. */
  publication?: {digest:string; record?:string; equivalent?:true}
  /** Host only. A completed native review is bound to the exact publication evidence. */
  nativeReview?: string
  /** The host stamps versions that informed a durable handoff. */
  experienceRefs?: ExperienceRef[]
  /** ④：协调读到的个人记忆版本，并排盖到它写出的追问、交办和交付上（宿主盖章，不让模型标注）。 */
  memoryRefs?: MemoryRef[]
}

export type EngagementCoordinator = (input: EngagementInput, signal: AbortSignal) => Promise<EngagementDecision>
