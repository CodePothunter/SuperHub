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
export interface WorkforceCommand {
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
