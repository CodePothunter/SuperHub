import type { DeliveryAgreementView } from './workspace-v2.ts'

/** A comparison can have its own owner deadline even when the supplier ETA changes. */
export type WaitAgreement = DeliveryAgreementView & {comparison?:{deadline?:{due:string;timeZone:string}}}

export type CommitmentKind = 'mine' | 'theirs' | 'request'
export type DueState = 'unscheduled' | 'upcoming' | 'today' | 'overdue' | 'resolved'

export interface CommitmentSource {
  /** For connectors the locator is connector ID / receipt ID / entry ID. */
  kind: 'session' | 'liaison' | 'connector' | 'manual'
  tool?: string
  revision?: number
  sessionId: string
  traceId?: string
  messageId: string
  author: string
  at: string
  /** Clock of the original entry, distinct from observation by SuperHub. */
  sourceAt?: string
  supplierId?: string
  attachments?: {id:string; name:string; version:string}[]
  /** View only, for an explicitly deleted workspace conversation. */
  sessionDeletedAt?: string
}

/** Supplier ETA remains OrderCommitment.dueAt (date or instant). Never use it as an owner's deadline. */
export interface WaitTracking {
  version: number
  traceId: string
  owner: string
  zone: string
  checkAt: string
  ownerDeadline?: string
  requiredAttachment?: string
  schedule?: {id:string; since?:string}
  needsReview?: true
  stoppedAt?: string
  notice?: {key:string; at:string}
  arrival?: {
    action: string
    requestId: string
    observedAt: string
    generation: number
    attempts: number
    recovery?: number
    queuedAt?: string
    claim?: string
    acceptedAt?: string
    acceptedBy?: string
  }
}

export interface OrderCommitment {
  id: string
  kind: CommitmentKind
  quote: string
  person?: string
  dueAt?: string
  resolved: boolean
  dueState: DueState
  source: CommitmentSource
  condition?: {
    grant: string
    tracking?: WaitTracking
    item: string
    material: string
    notified?: { dueAt: string; slot: string }
    history: { event: 'revised' | 'cancelled' | 'received'; source: CommitmentSource; quote: string; dueAt?: string }[]
  }
}

export interface WeeklySchedule {
  enabled: boolean
  weekday: number
  time: string
}

export interface WeeklyReport {
  id: string
  /** Local calendar date of the Monday opening this period. */
  week: string
  title: string
  markdown: string
  createdAt: string
  sources: CommitmentSource[]
}

export interface FollowupView {
  scope: string
  workspaceId: string
  orderId: string
  timeZone: string
  currentWeek: string
  sessionDeletedAt?: string
  nextAction?: {owner:string; text:string; checkAt?:string}
  commitments: OrderCommitment[]
  schedule: WeeklySchedule | null
  reports: WeeklyReport[]
  /** Stable receipt for manual generation, including replay after a week boundary. */
  reportId?: string
}
