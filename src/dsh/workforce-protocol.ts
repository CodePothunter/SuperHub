import type { ModelSelection } from './ports.ts'

import type { WorkforceDevice } from '../core/workspace-staff.ts'
export type { WorkforceLocation, WorkforceDevice } from '../core/workspace-staff.ts'
export interface WorkforceCommand {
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
  toolCalls?: number
}
export interface WorkforceStatus {
  device?: WorkforceDevice
  pending?: {deviceId: string; name: string}
  node?: {name: string; connected: boolean; confirmed: boolean; active: number}
  invite?: string
}
