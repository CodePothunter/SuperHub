import type { SpeakerPortrait } from './workspace-avatars.ts'
import type { ExperienceMemory } from './workspace-experience.ts'
import type { DeviceCapabilities, PlacementRun } from './device-capabilities.ts'
export interface WorkforceLocation { deviceId: string; directory: string }
export interface WorkforceDevice {
  deviceId: string; name: string; online: boolean; orders?: boolean; files?: boolean; coding?: boolean
  /** The device's latest report of its executors and models; `at` is when the center received or reconfirmed it. Absent: an older node. */
  capabilities?: DeviceCapabilities
}
/** Owner-facing projections. Execution receives only StaffContext. */
export interface StaffMember {
  id: string
  name: string
  brief: string
  portrait?: SpeakerPortrait
  defaultPortrait?: SpeakerPortrait
  homeWorkspaceId?: string
  /** `run`: this workspace's own run settings, only while `location` puts the member on a node. */
  memberships: { workspaceId: string; duty: string; location?: WorkforceLocation; run?: PlacementRun }[]
  /** How a member without a global role card runs in group chats. Absent: DSH with the liaison's model. */
  executor?: StaffMemberExecutor
  location?: WorkforceLocation
  /**
   * Workspace projection of a global member placed on a node: this workspace's own run settings. Absent while placed:
   * the global executor, with model and effort following the device's own configuration.
   */
  placementRun?: PlacementRun
  /** Runtime projection only. A missing capability means a first-generation chat-only node. */
  orders?: boolean
  files?: boolean
  coding?: boolean
  /** provider/model for a DSH member, checked against the DSH catalog. */
  model?: string
  reasoningEffort?: string
}
export const STAFF_MEMBER_EXECUTORS = ['dsh', 'codex', 'claude-code'] as const
export type StaffMemberExecutor = typeof STAFF_MEMBER_EXECUTORS[number]
export const isStaffMemberExecutor = (value: unknown): value is StaffMemberExecutor =>
  STAFF_MEMBER_EXECUTORS.some(item => item === value)
export interface StaffMemory extends Omit<ExperienceMemory, 'audience' | 'staffId' | 'status'> {
  audience?: 'staff'
  staffId: string
  status: 'proposed' | 'active'
}
export interface StaffShare {
  id: string
  memoryId: string
  staffId?: string
  workspaceId: string
  targetWorkspaceId: string
  targetStaffId?: string
  sourceVersion?: number
  targetAudience?: 'shared' | 'staff'
  targetStaffName?: string
  text: string
  expiresAt?: string
  purpose?: string
}
/** Only the projection has connectivity information. */
export interface LocatedStaffMember extends StaffMember {
  online?: boolean
  deviceName?: string
  /** The center no longer knows the device: the owner has to choose another one. */
  removed?: boolean
}
/** A member's placement and the capabilities of its device. `executor` (or a roster's `kind`) is the effective executor. */
export interface WorkforcePlacement {
  location?: WorkforceLocation
  online?: boolean
  removed?: boolean
  orders?: boolean
  coding?: boolean
  executor?: string
  kind?: string
}
/** Why a node member cannot take a call. `orders` only applies to order and plan calls. */
export type WorkforceBlock = 'removed' | 'offline' | 'executor' | 'orders'
/** One judgement for the scheduler, the rosters, the tools and the pages. */
export function workforceBlock(member: WorkforcePlacement, order = false): WorkforceBlock | undefined {
  if (!member.location) return undefined
  if (member.removed) return 'removed'
  if (member.online !== true) return 'offline'
  const executor = member.executor ?? member.kind ?? 'dsh'
  if (executor !== 'dsh' && !(isStaffMemberExecutor(executor) && member.coding === true)) return 'executor'
  if (order && member.orders !== true) return 'orders'
  return undefined
}
/** Short labels next to a member's device on the pages. */
export const WORKFORCE_BLOCK_LABEL: Record<WorkforceBlock, string> = {
  removed: '设备已移除', offline: '离线', executor: '需更新节点插件', orders: '仅讨论',
}
/** Reasons given to the liaison and the tools. */
export const WORKFORCE_BLOCK_REASON: Record<WorkforceBlock, string> = {
  removed: '设备已从中心移除，需要主人给这位幕僚重新选设备', offline: '设备离线', executor: '节点版本不支持这位幕僚的执行器', orders: '节点版本不支持工单',
}
export function acceptsStaffOrder(member: WorkforcePlacement) {
  return !workforceBlock(member, true)
}
/** The legacy remote executor belongs only to native role cards. */
export interface StaffMemberView extends Omit<LocatedStaffMember,'executor'> {
  executor?: StaffMemberExecutor | 'remote'
  /** Unrecognized legacy executor: display only, not the implicit DSH default. */
  unknownExecutor?: string
  native?: boolean
  effectiveModel?: string
  effectiveReasoningEffort?: string
  modelSource?: string
  modelNote?: string
}
export interface StaffView {
  device?: WorkforceDevice
  devices?: WorkforceDevice[]
  timeZone?: string
  scope: string
  workspaceId?: string
  members: StaffMemberView[]
  available: { id: string; name: string }[]
  memories: StaffMemory[]
  shares: StaffShare[]
  received: { id: string; staffId: string; text: string; expiresAt?: string; purpose?: string }[]
  sharedExperiences?: ExperienceMemory[]
  retiredMemories?: ExperienceMemory[]
  sharedReceived?: { id: string; text: string; expiresAt?: string; purpose?: string }[]
}
export interface StaffImpact {
  token: string
  memories: number
  shares: number
  workspaceIds: string[]
}
export interface StaffContext {
  workspaceId: string
  staffId: string
  name: string
  brief: string
  duty: string
  memories: { id: string; text: string; purpose?: string; shared?: true }[]
  token: string
}
