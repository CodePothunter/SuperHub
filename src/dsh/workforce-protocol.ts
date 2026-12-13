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
export interface WorkforceCommand {
  inputs?: WorkforceInput[]
  order?: WorkforceOrder
  executionId: string
  deliveryId: string
  kind: 'run' | 'continue' | 'steer' | 'stop'
  directory: string
  sessionKey: string
  identity: string
  text: string
  model?: ModelSelection
}
export interface WorkforceEvent {
  files?: WorkforceFile[]
  deliveryIssues?: string[]
  executionId: string
  deliveryId: string
  eventId: string
  kind: 'accepted' | 'rejected' | 'stepped' | 'tool' | 'touched' | 'finished' | 'stopped' | 'unknown'
  text?: string
  status?: 'completed' | 'failed' | 'cancelled'
  planUsage?: {tools: number; calls?: number; actions?: number}
  toolCalls?: number
}
export interface WorkforceStatus {
  device?: WorkforceDevice
  pending?: {deviceId: string; name: string}
  node?: {name: string; connected: boolean; confirmed: boolean; active: number}
  invite?: string
}
