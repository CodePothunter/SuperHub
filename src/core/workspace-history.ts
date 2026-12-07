import type { V2Attachment, V2AttachmentRef } from './workspace-v2.ts'
import type { SpeakerPortraits } from './workspace-avatars.ts'
import type { Person } from './poc.ts'
import { MATERIAL_SOURCE_LABELS, type MaterialFilters, type MaterialSource } from './workspace-materials.ts'

export const HISTORY_KINDS = ['room', 'person', 'commitment', 'line', 'meeting', 'project', 'goal', 'document', 'material'] as const
export type HistoryKind = typeof HISTORY_KINDS[number]
export const LIBRARY_TYPE_LABELS: Record<Exclude<HistoryKind, 'material'> | MaterialSource['kind'], string> = {
  ...MATERIAL_SOURCE_LABELS,
  document:'文档', room:'群聊记录', person:'人物', commitment:'承诺', line:'工作线', meeting:'会议', project:'项目', goal:'目标',
}

/** A source key is only a lookup in the active brain's catalog. */
export const historyItemId = (kind: HistoryKind, sourceId: string) => kind + ':' + sourceId

export interface HistoryItem {
  id: string
  kind: HistoryKind
  sourceId: string
  title: string
  subtitle?: string
  at?: string
  material?: {kind:MaterialSource['kind']; workspaceId:string; tags?:string[]}
  person?: Pick<Person, 'organization' | 'team' | 'role' | 'influence' | 'groups' | 'aliases'>
}

export interface HistoryList {
  scope: string
  available: number
  total: number
  counts: Record<Exclude<HistoryKind, 'material'>, number> & {material?: number}
  items: HistoryItem[]
  matched?: number
  filters?: MaterialFilters
  nextOffset?: number
  importedAt?: string
  sourceIssue?: string
}

/** The personal directory reads the current roster and preserves imported-only people. */
export interface PeopleList { scope: string; items: HistoryItem[]; issue?: string }

export interface HistoryImport {
  scope: string
  added: number
  updated: number
  unchanged: number
  total: number
  importedAt: string
  retained?: number
  incomplete?: number
}

export interface HistoryMessage { id: string; author: string; text: string; at?: string; replyTo?: string; speakerId?: string }
export interface HistoryDetail {
  portraits?: SpeakerPortraits
  scope: string
  item: HistoryItem
  body?: string
  messages: HistoryMessage[]
  attachments: V2AttachmentRef[]
  links: { id: string; label: string }[]
  issue?: string
  origin?: 'roster' | 'import'
}
export interface HistoryAttachment { scope: string; attachment: V2Attachment }
