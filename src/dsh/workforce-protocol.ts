import type { ChatInputAttachment } from '../core/chat-attachments.ts'
import type { ModelSelection } from './ports.ts'

import type { WorkforceDevice } from '../core/workspace-staff.ts'
export type { WorkforceLocation, WorkforceDevice } from '../core/workspace-staff.ts'
export interface WorkforceOrder {
  memberId: string
  id: string
  permission: import('../core/workspace-v2.ts').V2CodingPermission
  generation?: number
  revision?: number
  planKey?: string
  performanceFile?: string
}
export interface WorkforceCheck {
  executionId: string
  deliveryId: string
  requestId: string
  request?: Omit<import('./coding-gate.ts').GateRequest, 'token'>
}
export interface WorkforceInput extends ChatInputAttachment {
  data: string
  sha256: string
  /** Historical, already-authorized material. Do not attach it as a new owner input. */
  readOnly?: boolean
}
export interface WorkforceFile {
  name: string
  /** A relative link from the node project. Never a path on the center. */
  path: string
  data: string
  sha256: string
}
/** The center's 403 `code` when the device is unknown, its key does not match, or its pairing was refused or removed. */
export const WORKFORCE_CREDENTIAL = 'workforce-credential'
/** Only a definitive rejection of this event may advance or rewrite the node outbox. */
export const WORKFORCE_EVENT_REJECTED = 'workforce-event-rejected'
export const WORKFORCE_UPGRADE = 'workforce-upgrade'
/**
 * A node sends its credential in headers too, so the center can refuse before it reads a request body. A join sends
 * only its key: a node whose first answer was lost can still retry after the owner confirmed it.
 */
export const WORKFORCE_DEVICE_HEADER = 'x-chief-workforce-device'
export const workforceHeaders = (key: string, deviceId?: string): Record<string, string> =>
  ({...deviceId !== undefined && {[WORKFORCE_DEVICE_HEADER]: deviceId}, authorization: 'Bearer ' + key})
/** The header credential. Absent or repeated fields are undefined; formats are checked by the center. */
export function workforceCredential(headers: Record<string, string | string[] | undefined>): {deviceId?: string; key?: string} {
  const deviceId = headers[WORKFORCE_DEVICE_HEADER], authorization = headers.authorization
  const key = typeof authorization === 'string' ? /^Bearer ([^\s]+)$/.exec(authorization)?.[1] : undefined
  return {...typeof deviceId === 'string' && {deviceId}, ...key && {key}}
}
export interface WorkforceContextQuery {
  query?: string
  before?: number
  limit?: number
}
export function readContextQuery(body: Record<string, unknown>): WorkforceContextQuery {
  const {query, before, limit = 8} = body
  if ((query !== undefined && (typeof query !== 'string' || !query.trim() || query.length > 100 || query.includes('\0')))
    || (before !== undefined && (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 1))
    || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 12) throw new Error('背景查询参数无效')
  return {limit, ...query !== undefined && {query:query.trim()}, ...before !== undefined && {before}}
}

export interface WorkforceContextPage {
  messages: {seq: number; author: string; text: string}[]
  nextBefore?: number
}
export interface WorkforceCommand {
  /** Only nodes advertising the coding protocol may consume these runs. */
  executor?: 'codex' | 'claude-code'
  /** Offered only to compatible nodes and scoped to this run or continuation. */
  context?: boolean
  inputs?: WorkforceInput[]
  order?: WorkforceOrder
  executionId: string
  deliveryId: string
  kind: 'run' | 'continue' | 'steer' | 'stop'
  directory: string
  sessionKey: string
  identity: string
  text: string
  /**
   * DSH: the provider/model selection, with its reasoning effort. Codex / Claude Code: `{provider: executor, model}`.
   * Absent: the node's own configuration decides.
   */
  model?: ModelSelection
  /** Codex / Claude Code reasoning effort chosen for this placement. */
  effort?: string
  /**
   * The model and effort are the owner's explicit choice for this device: refuse the turn rather than run another
   * model. Older centers sent their liaison's model as a hint, without this flag.
   */
  strict?: true
}
/** Optional poll fields. Older nodes send neither, older centers ignore both. */
export interface WorkforcePollReport {
  /** Digest of the node's current capabilities (without their build time). */
  capabilitiesHash?: string
  /** Sent only while the center's acknowledged digest differs. */
  capabilities?: import('../core/device-capabilities.ts').DeviceCapabilities
}
export interface WorkforceEvent {
  files?: WorkforceFile[]
  deliveryIssues?: string[]
  executionId: string
  deliveryId: string
  eventId: string
  /** `received`: the node recorded this run, continuation or steer. Delivery only; never progress or admission. */
  kind: 'received' | 'accepted' | 'rejected' | 'stepped' | 'tool' | 'touched' | 'finished' | 'stopped' | 'unknown'
  text?: string
  status?: 'completed' | 'failed' | 'cancelled'
  planUsage?: {tools: number; calls?: number; actions?: number}
  toolCalls?: number
}
export interface WorkforceStatus {
  /** The first device is retained for older clients. */
  device?: WorkforceDevice
  devices?: WorkforceDevice[]
  managed?: {
    device: WorkforceDevice
    details?: WorkforceStatus['details']
    assignments?: WorkforceStatus['assignments']
  }[]
  pending?: {deviceId: string; name: string}
  /** Owner-only management details. Timestamps are Unix milliseconds. */
  assignments?: {workspace: string; member: string}[]
  details?: {lastSeenAt?: number; pairedAt?: number; pending: number; stopping: number; context: boolean}
  /** The public invitation id identifies the version to cancel. It cannot be used to join. */
  invitation?: {id: string; expiresAt: number}
  node?: {
    name: string; connected: boolean; confirmed: boolean; active: number
    lastSeenAt?: number; pendingEvents?: number; retryAt?: number; centerHost?: string
    /** Readable reason for the current retry. Never contains a key, URL path or transport error text. */
    issue?: string
  }
  invite?: string
}
