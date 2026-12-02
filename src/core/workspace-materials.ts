import type { V2Attachment, V2Workspace } from './workspace-v2.ts'

type WorkspaceSource = { workspaceId: string; orderId?: string }
type ConversationSource = { sessionId: string; traceId?: string; messageId: string }
export type MaterialSource =
  | { kind: 'liaison'; sessionId: string; traceId: string; messageId: string }
  | ({ kind: 'message' } & WorkspaceSource & ConversationSource)
  | ({ kind: 'document'; attachmentId: string; version: string } & WorkspaceSource & ConversationSource)
  | { kind: 'decision'; workspaceId: string; orderId: string; decisionId: string; version: number }
  | { kind: 'report'; workspaceId: string; orderId: string; reportId: string; version: string; sessionId: string; traceId?: string; messageId?: string }

export const MATERIAL_VERSION = /^[0-9a-f]{64}$/
export const MATERIAL_TITLE_MAX = 160
export const MATERIAL_TAG_MAX = 24
export const MATERIAL_TAGS_MAX = 8
export const MATERIAL_QUERY_MAX = 160
export const MATERIAL_SOURCE_LABELS: Record<MaterialSource['kind'], string> = {
  document: '交付文档', report: '工单回报', decision: '工单决定', message: '群聊原话', liaison: '接口人私聊',
}
export const isMaterialId = (value: unknown): value is string => typeof value === 'string' && /^material:[0-9a-f]{64}$/.test(value)
const sourceId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/.test(value)
const optionalId = (value: unknown): value is string | undefined => value === undefined || sourceId(value)

/** Only identities cross the command boundary. The host supplies the author, text, scope and version. */
export function materialSource(value: unknown): MaterialSource | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const row = value as Record<string, unknown>
  const {kind, workspaceId, orderId, sessionId, traceId, messageId, version, attachmentId, decisionId, reportId} = row
  if (kind === 'liaison') return sourceId(sessionId) && sourceId(traceId) && sourceId(messageId)
    ? {kind, sessionId, traceId, messageId} : undefined
  if (!sourceId(workspaceId) || !optionalId(orderId) || !optionalId(traceId)) return
  const workspace = {workspaceId, ...orderId && {orderId}}
  if (kind === 'decision' && orderId && sourceId(decisionId) && typeof version === 'number' && Number.isSafeInteger(version) && version > 0) {
    return {kind, workspaceId, orderId, decisionId, version}
  }
  if (!sourceId(sessionId)) return
  const conversation = {sessionId, ...traceId && {traceId}}
  if (kind === 'report' && orderId && sourceId(reportId) && typeof version === 'string' && MATERIAL_VERSION.test(version) && optionalId(messageId)) {
    return {kind, workspaceId, orderId, ...conversation, ...messageId && {messageId}, reportId, version}
  }
  if (!sourceId(messageId)) return
  if (kind === 'message') return {kind, ...workspace, ...conversation, messageId}
  if (kind === 'document' && sourceId(attachmentId) && typeof version === 'string' && MATERIAL_VERSION.test(version)) {
    return {kind, ...workspace, ...conversation, messageId, attachmentId, version}
  }
}

/** Inputs are normalized to the original trace/order on the server before computing the durable identity. */
export function materialSourceKey(source: MaterialSource): string {
  switch (source.kind) {
    case 'liaison': return JSON.stringify([source.kind, source.sessionId, source.traceId, source.messageId])
    case 'message': return JSON.stringify([source.kind,source.workspaceId,source.sessionId,source.traceId,source.messageId])
    case 'document': return JSON.stringify([source.kind,source.workspaceId,source.sessionId,source.traceId,source.messageId,source.attachmentId,source.version])
    case 'report': return JSON.stringify([source.kind,source.workspaceId,source.orderId,source.reportId,source.version])
    case 'decision': return JSON.stringify([source.kind,source.workspaceId,source.orderId,source.decisionId,source.version])
  }
}

export type MaterialSourceState = 'available' | 'archived' | 'deleted' | 'unavailable'

export const materialTextKey = (text: string) => text.normalize('NFKC').trim().toLowerCase()

export function materialTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MATERIAL_TAGS_MAX) return
  const tags = new Map<string, string>()
  for (const item of value) {
    if (typeof item !== 'string' || /[\x00-\x1f\x7f,，]/.test(item)) return
    const tag = item.trim()
    if (!tag || tag.length > MATERIAL_TAG_MAX) return
    const key = materialTextKey(tag)
    if (!tags.has(key)) tags.set(key, tag)
  }
  return [...tags.values()]
}

export interface MaterialItem {
  id: string
  source: MaterialSource
  sourceLabel: string
  sourceState: MaterialSourceState
  title: string
  author: string
  at: string
  version: string
  state: 'saved' | 'candidate'
  tags?: string[]
  savedAt?: string
  excerpt?: string
  reason?: string
  imageCount?: number
  /** Artifacts with an additional recipient restriction may be readable by the owner only. */
  ownerOnly?: true
}
export interface MaterialDetail extends MaterialItem { body: string; document?: Omit<V2Attachment, 'content' | 'media'> }
export interface MaterialFilters {tags:string[]; workspaces:Pick<V2Workspace, 'id' | 'name' | 'color'>[]}
export interface MaterialList {
  scope: string
  items: MaterialItem[]
  saved: number
  candidates: number
  nextOffset?: number
  filters?: MaterialFilters
}
export type MaterialMarker = Pick<MaterialItem, 'id' | 'source' | 'state'>
export interface MaterialMarkers {scope:string;items:MaterialMarker[];candidates:number}

export function isMaterialMarker(value: unknown): value is MaterialMarker {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<MaterialMarker>
  return isMaterialId(row.id) && !!materialSource(row.source) && (row.state === 'saved' || row.state === 'candidate')
}

export function isMaterialItem(value: unknown): value is MaterialItem {
  if (!isMaterialMarker(value)) return false
  const row = value as Partial<MaterialItem>
  return typeof row.version === 'string' && MATERIAL_VERSION.test(row.version)
    && [row.title,row.sourceLabel,row.author,row.at].every(field => typeof field === 'string')
    && ['available','archived','deleted','unavailable'].includes(row.sourceState ?? '')
    && (row.ownerOnly === undefined || row.ownerOnly === true)
    && (row.imageCount === undefined || Number.isSafeInteger(row.imageCount) && row.imageCount > 0)
    && (row.tags === undefined || !!materialTags(row.tags))
    && [row.savedAt,row.excerpt,row.reason].every(field => field === undefined || typeof field === 'string')
}
