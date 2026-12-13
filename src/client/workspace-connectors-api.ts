import type { ConnectorKey, ConnectorMcpConnection, ConnectorMcpProposal, ConnectorMcpSetup, ConnectorMessage, ConnectorReceipt, ConnectorView } from '../core/connector-studio.ts'
import { ApiError, chiefApiBase } from './api.ts'
import type { Scoped } from './superhub-api.ts'
import { scopedResource, segment } from './workspace-v2-api.ts'

export const CONNECTORS = '/v2/connectors'
export const CONNECTOR_KEYS = '/v2/connector-keys'
export type ConnectorVersion = NonNullable<ConnectorView['candidate']>
export type ConnectorList = Scoped & { connectors: ConnectorView[]; available: boolean }
export type ConnectorDetail = Scoped & { connector: ConnectorView; messages: ConnectorMessage[]; working: boolean; mcp?: ConnectorMcpSetup }
export type ConnectorMutation = Scoped & { connector: ConnectorView; receipt?: ConnectorReceipt; mcp?: ConnectorMcpSetup }
export type ConnectorKeys = Scoped & { keys: ConnectorKey[]; available: boolean; secure: boolean }
export type ConnectorSkillChoice = { name: string; description: string; source: string; selection: string }
export type ConnectorSkills = Scoped & { available: boolean; complete: boolean; skills: ConnectorSkillChoice[];
  active?: { name: string; source: string; revision: string } }

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string'
const bit = (value: unknown): value is boolean => typeof value === 'boolean'
const optional = (value: unknown, valid: (input: unknown) => boolean) => value === undefined || valid(value)
const contentMode = (value: unknown) => value === undefined || value === 'content'
const strings = (row: Record<string, unknown>, ...keys: string[]) => keys.every(key => text(row[key]))
const rows = <T>(value: unknown, valid: (row: unknown) => row is T): value is T[] => Array.isArray(value) && value.every(valid)
const mcpStatus = (value: unknown) => ['connecting','connected','failed','disconnected'].some(status => status === value)

function version(value: unknown): value is ConnectorVersion {
  return record(value) && strings(value, 'id', 'title', 'operation', 'service', 'target', 'resource', 'method')
    && bit(value.needsKey) && bit(value.authorized) && optional(value.keyId, text) && optional(value.credentialLabel, text) && optional(value.credentialHeader,text)
    && contentMode(value.outputMode)
    && (value.calendar === false || value.calendar === 'busy' || value.calendar === 'details')
    && (value.effect === 'read' || value.effect === 'write')
}

function receipt(value: unknown): value is ConnectorReceipt {
  return record(value) && strings(value, 'id', 'version', 'operation', 'at')
    && ['running', 'succeeded', 'failed', 'uncertain', 'cancelled'].some(status => status === value.status)
    && optional(value.schedule, job => record(job) && strings(job,'id','slot','fingerprint')
      && (job.effect === 'verified-read' || job.effect === 'unknown'))
    && optional(value.failure, failure => record(failure) && (failure.phase === 'prepared' || failure.phase === 'dispatched')
      && ['authorization','timeout','service','interrupted'].some(category => category === failure.category))
    && optional(value.count, count => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)
    && optional(value.service,text) && optional(value.resource,text) && optional(value.credentialLabel,text)
    && contentMode(value.outputMode)
    && optional(value.message, text) && optional(value.sample, sample => Array.isArray(sample) && sample.length <= 5
      && sample.every(row => record(row) && (value.outputMode === 'content' ? text(row.text) && Object.keys(row).length === 1
        : Object.values(row).every(field => field === null || ['boolean', 'number', 'string'].includes(typeof field)))))
}

function connector(value: unknown): value is ConnectorView {
  return record(value) && strings(value, 'id', 'title', 'updatedAt') && bit(value.disabled)
    && optional(value.authorizationRevision, revision => typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0)
    && (value.context === undefined || value.context === 'calendar')
    && optional(value.mcpStatus, status => status === 'proposed' || mcpStatus(status)) && optional(value.mcpName,text)
    && optional(value.skillName,text)
    && optional(value.active, version) && optional(value.candidate, version) && optional(value.lastRun, receipt)
    && optional(value.pendingWrites, pending => rows(pending,receipt) && pending.every(row => row.status === 'uncertain'))
}

function mcpProposal(value: unknown): value is ConnectorMcpProposal {
  return record(value) && strings(value,'name','url') && (value.authentication === 'none' || value.authentication === 'bearer')
    && optional(value.credentialLabel,text)
}

function mcpConnection(value: unknown): value is ConnectorMcpConnection {
  return record(value) && text(value.connection) && mcpProposal(value)
    && mcpStatus(value.status) && rows(value.tools,text) && optional(value.keyId,text) && optional(value.problem,text) && optional(value.direct,bit)
}

function mcpSetup(value: unknown): value is ConnectorMcpSetup {
  return record(value) && bit(value.available) && optional(value.proposal,mcpProposal) && optional(value.connection,mcpConnection)
}

function message(value: unknown): value is ConnectorMessage {
  return record(value) && strings(value, 'id', 'text') && (value.role === 'owner' || value.role === 'dsh') && optional(value.options, opts => rows(opts,text))
}

function key(value: unknown): value is ConnectorKey {
  return record(value) && strings(value, 'id', 'label') && bit(value.configured)
    && Array.isArray(value.bindings) && value.bindings.every(row => record(row) && strings(row, 'id', 'title'))
}

const connectorOnPath = (value: ConnectorView, path: string) => path === CONNECTORS || path.split('/')[3] === segment(value.id)

export function isConnectorList(data: Scoped): data is ConnectorList {
  return record(data) && bit(data.available) && rows(data.connectors,connector)
}

export function isConnectorDetail(data: Scoped, path: string): data is ConnectorDetail {
  return record(data) && connector(data.connector) && connectorOnPath(data.connector,path)
    && bit(data.working) && rows(data.messages,message) && optional(data.mcp,mcpSetup)
}

export function isConnectorMutation(data: Scoped, path: string): data is ConnectorMutation {
  return record(data) && connector(data.connector) && connectorOnPath(data.connector,path)
    && (/\/(runs|reconcile)$/.test(path) ? receipt(data.receipt) : optional(data.receipt,receipt))
    && (/\/(mcp|disconnect-mcp)$/.test(path) ? mcpSetup(data.mcp) : optional(data.mcp,mcpSetup))
}

export function isConnectorKeys(data: Scoped): data is ConnectorKeys {
  return record(data) && bit(data.available) && bit(data.secure) && rows(data.keys,key)
}

export function isConnectorSkills(data: Scoped): data is ConnectorSkills {
  return record(data) && bit(data.available) && bit(data.complete) && Array.isArray(data.skills)
    && data.skills.every(row => record(row) && strings(row,'name','description','source','selection'))
    && optional(data.active, active => record(active) && strings(active,'name','source','revision'))
}

export function isConnectorKeyDeletion(data: Scoped) {
  return record(data) && rows(data.keys,key)
}

const keyWriteErrors: Record<number, string> = {
  400: '无法保存密钥，请检查名称和密钥内容。',
  401: '登录连接已失效，请重新连接 DSH。',
  403: '这里无法写入密钥，请使用电脑上的 DSH 或通过 HTTPS 打开 SuperHub。',
  404: '找不到这条密钥记录，请重新读取密钥列表。',
  409: '密钥记录已发生变化，请重新读取密钥列表。',
  413: '密钥内容超过主机允许的长度。',
  503: 'DSH 凭据服务暂时不可用。',
}

/** The write-only request never enters pendingIntent or an error payload returned by the host. */
export async function writeConnectorKey(scope: string, draft: { label: string; value: string } | { id: string; value: string }, requestId: string, signal: AbortSignal) {
  const path = 'id' in draft ? `${CONNECTOR_KEYS}/${segment(draft.id)}/replace` : CONNECTOR_KEYS
  const body = 'id' in draft ? {value:draft.value} : {label:draft.label,value:draft.value}
  const response = await fetch(chiefApiBase(document.baseURI) + scopedResource(scope,path), {
    method:'POST', credentials:'same-origin', mode:'same-origin', redirect:'error', cache:'no-store',
    headers:{'content-type':'application/json','x-chief-request':'1'}, body:JSON.stringify({...body, requestId}), signal,
  }).catch(() => { throw new Error('无法确认密钥是否已保存，请重新读取密钥列表。') })
  if (!response.ok) throw new ApiError(keyWriteErrors[response.status] ?? '无法保存密钥，请重新读取密钥列表。',response.status)
  const data: unknown = await response.json().catch(() => undefined)
  if (record(data) && typeof data.scope === 'string' && data.scope !== scope) throw new ApiError('工作区归属已改变，请重新连接。',403)
  if (!record(data) || data.scope !== scope || !key(data.key) || ('id' in draft && data.key.id !== draft.id)) {
    throw new Error('主机未确认密钥已保存，请重新读取密钥列表。')
  }
  return {id:data.key.id}
}
