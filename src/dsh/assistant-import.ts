import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { CONNECTOR_KEY_LABEL_MAX } from '../core/connector-studio.ts'
import { IMPORT_MAX, IMPORT_SOURCES } from '../core/onboarding.ts'
import {
  isProfileConnectorOrigin, isProfileImportCategory, isProfileTargetVersion, profileImportId, profileItemId, suggestedPersonTarget,
  type ProfileConnectorOrigin,
  type ProfileImportDetail, type ProfileImportReceipt, type ProfileImportStatus, type ProfileImportSummary,
  type ProfileItemReceipt, type ProfileSourceType, PROFILE_PARAGRAPH_MAX,
} from '../core/profile-import.ts'
import { json, type Route } from './http.ts'
import { PROFILE_IMPORT_FOLDER, profileDirectory, readProfileFile, writeProfileFile } from './profile-import-files.ts'
import { isPrivateProfileText, ProfileImportTargets, profileText, type ProfileCandidate, type ProfilePatch, type ProfileWrite } from './profile-import-targets.ts'
import { editProfile, ProfileOrganizerError, sourceFacts, type ProfileEditor } from './profile-reconciliation.ts'
import { workspaceError, workspaceFingerprint, type SuperhubGoals } from './superhub-goals.ts'
import { DSH_VERSION } from './dsh-version.ts'

const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/
const MAX_ITEMS = 50
const TIMEOUT_MS = 150_000
const INTERRUPTED = '整理已中断，可以重新整理这份原文。'
const ORGANIZE_FAILED = '暂时无法整理这份回答，可以重试。'
const INVALID_REPLY = '整理模型返回的条目格式有误，可以重试。'


export interface ProfileConnectorEvidence extends ProfileConnectorOrigin { service: string; text: string; ownerRequest?: string }
type ProfileConnectorRequest = ProfileConnectorOrigin & { ownerRequest?: string }
export type ProfileOrganizer = (text: string, signal: AbortSignal, connector?: ProfileConnectorRequest) => Promise<unknown>
interface RecordRow {
  id: string
  source: string
  at: string
  text: string
  status: ProfileImportStatus
  items: ProfileCandidate[]
  issue?: string
  connector?: ProfileConnectorRequest
}
interface RequestReceipt {
  hash: string
  result?: ProfileImportReceipt | ProfileItemReceipt
  conflict?: string
}
interface PendingSave {
  key: string
  hash: string
  importId: string
  itemId: string
  change: ProfileWrite
  sameReviewAdds?: string[]
}
interface ImportState {
  schema: 1
  scope: string
  records: RecordRow[]
  receipts: Record<string, RequestReceipt>
  pending?: PendingSave
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Include markers on the source item, even if the model quoted only part of its text. */
function sourceEvidence(original: string, quote: string): string[] {
  if (!quote) return []
  const text = original.replace(/\r\n?/g, '\n')
  const excerpt = quote.replace(/\r\n?/g, '\n')
  const contexts: string[] = []
  const divider = (line: string) => /^\s*$|^ {0,3}(?:#{1,6}\s|[-*+]\s|\d+[.)]\s)/.test(line)
  for (let found = text.indexOf(excerpt); found >= 0;) {
    let start = text.lastIndexOf('\n', found - 1) + 1
    let end = text.indexOf('\n', found + excerpt.length)
    if (end < 0) end = text.length
    if (!divider(text.slice(start, end))) {
      while (start > 0) {
        const previous = text.lastIndexOf('\n', start - 2) + 1
        if (!text.slice(previous, start - 1).trim()) break
        start = previous
        if (divider(text.slice(start, end))) break
      }
    }
    while (end < text.length) {
      const following = text.indexOf('\n', end + 1)
      const stop = following < 0 ? text.length : following
      if (divider(text.slice(end + 1, stop))) break
      end = stop
    }
    contexts.push(text.slice(start, end))
    // The result only depends on surrounding markers. Skip further occurrences inside that same source item.
    found = text.indexOf(excerpt, Math.max(found + 1, end - excerpt.length + 1))
  }
  return contexts
}
const isMark = (context: string, label: string) => new RegExp('[\\[［【]' + label + '(?=[\\]］】\\s])').test(context)
function sourceType(contexts: string[]): ProfileSourceType {
  if (contexts.some(context => isMark(context, '推断'))) return 'inference'
  if (!contexts.length || contexts.some(context => !isMark(context, '对话') && !isMark(context, '记忆'))) return 'unknown'
  return contexts.every(context => isMark(context, '记忆')) ? 'memory' : 'conversation'
}

function organizeRows(original: string, response: unknown, connector?: ProfileConnectorOrigin, limit = 1200): ProfileCandidate[] {
  if (!isObject(response) || !Array.isArray(response.items) || response.items.length > MAX_ITEMS) throw new ProfileOrganizerError(INVALID_REPLY)
  const rows = new Map<string, ProfileCandidate>()
  for (const candidate of response.items) {
    if (!isObject(candidate) || !isProfileImportCategory(candidate.category) || typeof candidate.text !== 'string'
      || typeof candidate.quote !== 'string' || candidate.quote.length > 4000) throw new ProfileOrganizerError(INVALID_REPLY)
    const text = profileText(candidate.text)
    if (!text || text.length > limit) throw new ProfileOrganizerError(INVALID_REPLY)
    const suppliedQuote = candidate.quote.trim()
    const eol = /\r\n|\n|\r/.exec(original)?.[0] ?? '\n'
    const alternate = suppliedQuote.replace(/\r\n?|\n/g, eol)
    const quote = original.includes(suppliedQuote) ? suppliedQuote : original.includes(alternate) ? alternate : ''
    const contexts = sourceEvidence(original, quote)
    const subject = candidate.category === 'person' && typeof candidate.subject === 'string'
      ? candidate.subject.trim() : undefined
    const tracedSubject = subject && subject.length <= 80 && !/[\u0000-\u001f\u007f]/.test(subject)
      && (connector ? quote.includes(subject) : contexts.some(context => context.includes(subject))) ? subject : undefined
    const verified = contexts.length > 0
    const markedSource = sourceType(contexts)
    const source = connector && markedSource !== 'inference'
      ? verified && (candidate.category !== 'person' || tracedSubject) ? 'connector' : 'unknown'
      : markedSource
    const confidential = candidate.confidential === true || contexts.some(isPrivateProfileText)
      || (!verified && isPrivateProfileText(original)) || isPrivateProfileText(text)
    const id = 'item-' + workspaceFingerprint([candidate.category, text, suppliedQuote, tracedSubject ?? '']).slice(0, 32)
    rows.set(id, {
      id, version: 1, category: candidate.category, text: verified ? text : '', quote: verified ? quote : '',
      sourceType: source, confidential, status: 'pending', ...(tracedSubject && {subject: tracedSubject}),
    })
  }
  return [...rows.values()]
}

interface ProfileImportOptions {
  root: string
  scope: string
  goals: SuperhubGoals
  committed?: (message: string, paths: string[]) => void
}

type ProfileImportEditor = {edit: ProfileEditor; preview?: ProfilePatch; organize?: never}
  | {organize: ProfileOrganizer; edit?: never; preview?: never}

export function createProfileImportService({root, scope, goals, organize, edit, preview, committed}: ProfileImportOptions & ProfileImportEditor) {
  const brain = realpathSync(root)
  const ops = join(brain, 'ops')
  const directory = join(ops, PROFILE_IMPORT_FOLDER)
  const file = join(directory, workspaceFingerprint(scope) + '.json')
  const targets = new ProfileImportTargets(brain, goals, committed, preview)
  const jobs = new Map<string, AbortController>()
  let disposed = false

  const active = () => {
    if (disposed) workspaceError(409, '第二大脑已切换，请重新打开个人资料')
  }
  function read(): ImportState {
    active()
    try {
      const stored = profileDirectory(ops) ? readProfileFile(file) : undefined
      if (!stored || stored.version === 0) return {schema: 1, scope, records: [], receipts: {}}
      const value = JSON.parse(stored.text) as ImportState
      if (value?.schema !== 1 || value.scope !== scope || !Array.isArray(value.records) || !isObject(value.receipts)) throw new Error()
      return value
    } catch {
      return workspaceError(503, '个人资料导入记录暂时无法读取，请检查存储后重试')
    }
  }
  function write(state: ImportState) {
    active()
    try {
      profileDirectory(ops, true)
      profileDirectory(directory, true)
      writeProfileFile(file, JSON.stringify(state) + '\n')
    } catch {
      workspaceError(503, '本次导入操作未能保存，请检查存储后重试')
    }
  }
  function rowOf(state: ImportState, id: string): RecordRow {
    const row = profileImportId.test(id) && state.records.find(record => record.id === id)
    if (!row) return workspaceError(404, '这个第二大脑没有找到这份导入资料')
    return row
  }
  function itemOf(row: RecordRow, id: string): ProfileCandidate {
    const item = profileItemId.test(id) && row.items.find(candidate => candidate.id === id)
    if (!item) return workspaceError(404, '这份资料没有找到这条核对记录')
    return item
  }
  function requestKey(requestId: unknown): string {
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return workspaceError(400, '请提供有效的资料导入请求标识')
    return workspaceFingerprint(requestId)
  }
  function repeat<T extends ProfileImportReceipt | ProfileItemReceipt>(state: ImportState, key: string, hash: string): T | undefined {
    const previous = state.receipts[key]
    if (!previous) return undefined
    if (previous.hash !== hash) return workspaceError(409, '此次请求标识已用于另一项资料操作')
    if (previous.conflict) return workspaceError(409, previous.conflict)
    return previous.result as T
  }
  function receipt(row: RecordRow): ProfileImportReceipt {
    return {scope, importId: row.id, status: row.status}
  }
  function linkedItem(data: ImportState, item: ProfileCandidate) {
    const linked = item.proposal?.linked
    return linked && data.records.find(record => record.id === linked.importId)?.items.find(row => row.id === linked.itemId)
  }
  function stale(data: ImportState, item: ProfileCandidate) {
    if (item.status !== 'pending' && item.status !== 'covered') return false
    if (item.proposal?.linked) {
      const origin = linkedItem(data,item)
      if (!origin || origin.text !== item.text || origin.status === 'skipped' || origin.proposal?.linked) return true
      if (origin.saved) return !targets.list(origin).some(target => target.id === origin.saved!.targetId)
      return !origin.proposal?.targetId || targets.bound(origin)?.basis !== origin.basis
    }
    return !!item.proposal?.targetId && targets.bound(item)?.basis !== item.basis
  }
  const pending = (data: ImportState, item: ProfileCandidate) =>
    item.status === 'pending' || item.status === 'covered' && stale(data,item)

  function viewItem(data: ImportState, item: ProfileCandidate) {
    const {facts: _facts, basis: _basis, ...visible} = item
    if (edit && !item.proposal && item.status === 'pending') {
      return {...visible, proposal: {kind: 'clarify' as const, stale: true}, targets: []}
    }
    const proposal = item.proposal
    const old = stale(data,item)
    return {...visible, ...(old && {status:'pending' as const}),
      ...(proposal && {proposal:{...proposal,...(old && {stale:true}),
        ...(proposal.linked && {linked:{...proposal.linked,recorded:!old && !!linkedItem(data,item)?.saved}})}}),
      targets: targets.list(item).filter(target => !item.saved || target.id === item.saved.targetId)}
  }
  function summary(data: ImportState, row: RecordRow): ProfileImportSummary {
    const interrupted = row.status === 'organizing' && !jobs.has(row.id)
    const count = row.items.filter(item => pending(data,item)).length
    return {id: row.id, source: row.source, at: row.at,
      status: interrupted ? 'failed' : row.status === 'processed' && count ? 'review' : row.status, pending: count,
      total: row.items.length, issue: interrupted ? INTERRUPTED : row.issue}
  }
  function decided(row: RecordRow, item: ProfileCandidate, key: string, hash: string, state: ImportState): ProfileItemReceipt {
    row.status = row.items.some(candidate => pending(state,candidate)) ? 'review' : 'processed'
    const result: ProfileItemReceipt = {scope, importId: row.id, itemId: item.id, status: item.status === 'saved' ? 'saved' : 'skipped',
      version: item.version, ...(item.saved && {saved: item.saved})}
    state.receipts[key] = {hash, result}
    write(state)
    return result
  }

  /** Reconcile a confirmed write by reading the target before publishing the final receipt. */
  function state(): ImportState {
    const data = read()
    const pending = data.pending
    if (!pending) return data
    const row = rowOf(data, pending.importId)
    const item = itemOf(row, pending.itemId)
    try {
      item.saved = targets.apply(pending.change)
    } catch (error) {
      const status = (error as {status?: number}).status
      if (status !== 404 && status !== 409) return workspaceError(503, '上一条资料的保存结果待核对，请重试')
      delete data.pending
      data.receipts[pending.key] = {hash: pending.hash, conflict: '目标档案已更新，请重新核对后保存'}
      write(data)
      return data
    }
    item.status = 'saved'
    item.version++
    // Proposals compared together may incorporate this confirmed write. A different import
    // must compare again, since it may have proposed this same fact for a different heading.
    if (pending.sameReviewAdds?.length && pending.change.kind === 'file' && targets.appliedVersion(pending.change)) {
      for (const id of pending.sameReviewAdds) {
        const candidate = itemOf(row,id)
        const location = targets.bound(candidate)
        if (location?.path === pending.change.path) candidate.basis = location.basis
      }
    }
    delete data.pending
    decided(row, item, pending.key, pending.hash, data)
    return data
  }

  function start(id: string, original: string, connector?: ProfileConnectorRequest) {
    const controller = new AbortController()
    jobs.set(id, controller)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)])
    const run = async () => {
      let items: ProfileCandidate[] | undefined
      let links: Awaited<ReturnType<typeof editProfile>>['links'] = []
      let issue: string | undefined
      let rejectOnAbort: () => void = () => {}
      try {
        const stopped = new Promise<never>((_, reject) => {
          rejectOnAbort = () => reject(signal.reason)
          signal.addEventListener('abort', rejectOnAbort, {once: true})
        })
        signal.throwIfAborted()
        const snapshot = state()
        const initial = rowOf(snapshot,id)
        const prior = initial.items.filter(item => pending(snapshot,item))
        if (edit) {
          if (!preview) throw new ProfileOrganizerError(`当前 DSH 无法预览资料变更，请检查 ${DSH_VERSION} 宿主。`)
          const history = snapshot.records.filter(row => row.id !== id).flatMap(row => row.items
            .map(item => ({item,importId:row.id,source:row.source})))
          const result = await Promise.race([editProfile({source:original,...(connector?.ownerRequest && {scope:connector.ownerRequest})},
            targets,history,prior,edit,raw => organizeRows(original,{items:[raw]},connector,PROFILE_PARAGRAPH_MAX)[0]!,signal),stopped])
          items = result.items
          links = result.links
        } else if (initial.items.length) {
          // Retry the same source facts. Re-extracting the text could resurrect a skipped fact or give it a different ID.
          items = prior.flatMap(item => sourceFacts(item).map(fact =>
            ({...fact, status: 'pending' as const, version: item.version + 1})))
        } else {
          const response = await Promise.race([organize!(original, signal, connector), stopped])
          signal.throwIfAborted()
          items = organizeRows(original, response, connector)
        }
        signal.throwIfAborted()
        items = [...initial.items.filter(item => !prior.includes(item)), ...items]
      } catch (error) {
        // Show only known messages. Provider errors can contain excerpts from this private answer.
        items = undefined
        issue = signal.reason?.name === 'TimeoutError' ? '整理超时，可以重新整理这份原文。'
          : error instanceof ProfileOrganizerError ? error.message : ORGANIZE_FAILED
      }
      finally { signal.removeEventListener('abort', rejectOnAbort) }

      try {
        if (disposed || jobs.get(id) !== controller) return
        const data = state()
        const row = rowOf(data, id)
        if (row.status !== 'organizing') return
        if (items) {
          row.items = items
          for (const {item} of links) {
            const origin = linkedItem(data,item)
            if (!origin?.proposal || origin.status !== 'pending' || stale(data,item)) continue
            const refs = origin.proposal.references ??= []
            const quotes = [...new Set(sourceFacts(item).map(fact => fact.quote).filter(Boolean))]
            for (const quote of quotes) {
              if (refs.length >= 40) break
              if (!refs.some(ref => ref.importId === row.id && ref.quote === quote)) refs.push({importId:row.id,source:row.source,quote})
            }
          }
        }
        row.status = items ? row.items.some(item => pending(data,item)) ? 'review' : 'processed' : 'failed'
        row.issue = issue
        write(data)
      } finally {
        if (jobs.get(id) === controller) jobs.delete(id)
      }
    }
    // On storage errors the persisted organizing state projects as interrupted and remains retryable.
    void run().catch(() => {})
  }

  function submit(raw: unknown, suppliedSource: unknown, requestId: unknown): ProfileImportReceipt {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > IMPORT_MAX) {
      return workspaceError(400, '请粘贴助手的原回答，最多 ' + IMPORT_MAX + ' 字')
    }
    if (typeof suppliedSource !== 'string' || !suppliedSource.trim() || suppliedSource.length > 80) return workspaceError(400, '请选择内容来源')
    const source = IMPORT_SOURCES.find(choice => choice === suppliedSource.trim()) ?? '其他'
    return stageImport(raw, source, requestId, workspaceFingerprint(['submit', suppliedSource.trim(), raw]))
  }

  function submitConnector(evidence: ProfileConnectorEvidence, requestId: string): ProfileImportReceipt {
    const { connectorId, receiptId, service, tool, at, text } = evidence
    const ownerRequest = typeof evidence.ownerRequest === 'string' ? evidence.ownerRequest.trim().slice(0, 500) : ''
    const connector = {connectorId, receiptId, tool, at, ...(ownerRequest && {ownerRequest})}
    if (!isProfileConnectorOrigin(connector) || typeof service !== 'string' || !service.trim()
      || service.length > CONNECTOR_KEY_LABEL_MAX || /[\u0000-\u001f\u007f]/.test(service) || !service.isWellFormed()) {
      return workspaceError(400, '无法核对链接器读取的来源与回执。请在当前对话重新读取。')
    }
    if (typeof text !== 'string' || !text.trim()) return workspaceError(400, '这次链接器读取没有可供核对的原文')
    if (text.length > IMPORT_MAX) return workspaceError(413, '这份链接器返回内容过长，请缩小读取范围后再整理')
    const source = service.trim()
    return stageImport(text, source, requestId, workspaceFingerprint(['submit-connector', connector, source, text]), connector)
  }

  function stageImport(raw: string, source: string, requestId: unknown, hash: string, connector?: ProfileConnectorRequest): ProfileImportReceipt {
    const key = requestKey(requestId)
    const data = state()
    const previous = repeat<ProfileImportReceipt>(data, key, hash)
    if (previous) return previous
    // A connector receipt identifies its evidence. A pasted answer has no connector provenance.
    const existing = connector
      ? data.records.find(row => row.connector?.receiptId === connector.receiptId)
      : data.records.find(row => !row.connector && row.source === source && row.text === raw)
    if (existing) {
      if (connector && (existing.source !== source || existing.text !== raw
        || workspaceFingerprint(existing.connector) !== workspaceFingerprint(connector))) {
        return workspaceError(409, '这份链接器回执已有不同的来源或内容，请核对原记录')
      }
      const result = {...receipt(existing),status:summary(data,existing).status}
      data.receipts[key] = {hash, result}
      write(data)
      return result
    }
    const id = 'profile-' + workspaceFingerprint([scope, key])
    const row: RecordRow = {id, source, at: new Date().toISOString(), text: raw, status: 'organizing', items: [], ...(connector && {connector})}
    data.records.push(row)
    const result = receipt(row)
    data.receipts[key] = {hash, result}
    write(data)
    start(id, raw, connector)
    return result
  }
  function retry(id: string, requestId: unknown): ProfileImportReceipt {
    const data = state()
    const row = rowOf(data, id)
    const key = requestKey(requestId)
    const hash = workspaceFingerprint(['retry', id])
    const previous = repeat<ProfileImportReceipt>(data, key, hash)
    if (previous) return previous
    const current = summary(data,row)
    if (current.status !== 'failed' && !(current.status === 'review' && current.pending)) {
      return workspaceError(409, '当前没有可以重新整理的待核对资料')
    }
    row.status = 'organizing'
    delete row.issue
    const result = receipt(row)
    data.receipts[key] = {hash, result}
    write(data)
    start(id, row.text, row.connector)
    return result
  }
  function decision(id: string, itemId: string, body: Record<string, unknown>): ProfileItemReceipt {
    const data = state()
    const row = rowOf(data, id)
    const item = itemOf(row, itemId)
    const key = requestKey(body.requestId)
    const {action, expectedVersion, expectedTargetVersion, targetId, text} = body
    const hash = workspaceFingerprint(['decision', id, itemId, action, expectedVersion, expectedTargetVersion, targetId, text])
    const previous = repeat<ProfileItemReceipt>(data, key, hash)
    if (previous) return previous
    if (row.status === 'organizing') return workspaceError(409, '资料正在重新整理，请等候新的建议')
    if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      return workspaceError(400, '缺少待核对条目的版本')
    }
    if (item.version !== expectedVersion) return workspaceError(409, '这条资料已由其他页面更新，请重新核对')
    if (item.status === 'covered' && !stale(data,item)) return workspaceError(409, '这项事实已在当前档案或待核对建议中')
    if (action === 'skip') {
      if (item.saved) return workspaceError(409, '这条资料已保存，可核对档案并更正')
      item.status = 'skipped'
      item.version++
      return decided(row, item, key, hash, data)
    }
    if (action !== 'save' || typeof targetId !== 'string' || !isProfileTargetVersion(expectedTargetVersion)
      || typeof text !== 'string' || !text.trim()) return workspaceError(400, '请选择资料档案并确认将要保存的文字')
    if (edit && (!item.proposal && item.status === 'pending' || stale(data,item))) {
      return workspaceError(409, '请先按当前档案重新整理这条旧建议')
    }
    if (item.saved && item.saved.targetId !== targetId) return workspaceError(409, '请在原先保存的资料位置更正这一条')
    const change = targets.plan(item, targetId, expectedTargetVersion, text, key)
    const sameReviewAdds = change.kind === 'file' && item.proposal && row.items.flatMap(candidate => {
      if (candidate === item || candidate.status !== 'pending' || candidate.proposal?.kind !== 'add') return []
      const location = targets.bound(candidate)
      return location?.path === change.path && location.basis === candidate.basis ? [candidate.id] : []
    })
    data.pending = {key,hash,importId:id,itemId,change,...(sameReviewAdds && sameReviewAdds.length > 0 && {sameReviewAdds})}
    write(data)
    return repeat<ProfileItemReceipt>(state(), key, hash)!
  }

  function reviewConnector(id: string) {
    const data = state()
    const row = rowOf(data,id)
    if (!row.connector) return workspaceError(409, '这份资料没有链接器读取回执。')
    return {...receipt(row),status:summary(data,row).status,source:row.source,items:row.items.map(item => {
      const {id, subject, text, quote, status, proposal} = viewItem(data,item)
      return {id, ...(subject && {subject}), text, quote, status, ...(proposal && {proposal})}
    }) }
  }

  /** Chat and the review page both use the same versioned, recoverable write for each accepted item. */
  function adoptConnector(id: string, requestId: string, itemIds?: string[]) {
    const data = state()
    const row = rowOf(data,id)
    if (!row.connector || !['review', 'processed'].includes(row.status)) return workspaceError(409, '请先完成这份链接器资料的整理。')
    if (itemIds && (!itemIds.length || itemIds.some(key => !row.items.some(item => item.id === key)))) {
      return workspaceError(400, '选择的条目不在这份核对资料中。')
    }
    const remaining: string[] = []
    let saved = 0, alreadySaved = 0, alreadyPending = 0
    for (const original of row.items) {
      if (itemIds && !itemIds.includes(original.id) || original.status === 'skipped') continue
      const latest = state()
      const item = itemOf(rowOf(latest,id),original.id)
      const outdated = stale(latest,item)
      if (item.status === 'covered' && !outdated && item.proposal?.linked && !linkedItem(latest,item)?.saved) { alreadyPending++; continue }
      if (item.status === 'saved' || item.status === 'covered' && !outdated) { alreadySaved++; continue }
      if (outdated || item.proposal?.kind === 'clarify' || edit && (!item.proposal || item.sourceType === 'inference' || item.sourceType === 'unknown')) {
        remaining.push(item.id); continue
      }
      const choices = targets.list(item)
      const target = item.proposal ? choices.find(choice => choice.id === item.proposal!.targetId) : item.category === 'person' ? suggestedPersonTarget({...item, targets: choices})
        : choices.find(choice => choice.match) ?? choices.find(choice => choice.id === 'new')
      if (!target || !item.quote || !item.text) { remaining.push(item.id); continue }
      try {
        decision(id,item.id,{action:'save',requestId:workspaceFingerprint([requestId,id,item.id]),
          text:item.text,targetId:target.id,expectedVersion:item.version,expectedTargetVersion:target.version})
        saved++
      } catch (error) {
        if ((error as {status?: number})?.status !== 409) throw error
        remaining.push(item.id)
      }
    }
    const latest = state()
    return {...receipt(row),status:summary(latest,rowOf(latest,id)).status,saved,alreadySaved,remaining,...(alreadyPending && {alreadyPending})}
  }

  const route: Route = async ({method, seg, url, owner, body}, res) => {
    if (seg[0] !== 'v2' || seg[1] !== 'profile' || seg[2] !== 'imports') return false
    if (owner !== true) return workspaceError(403, '请使用主人的连接核对个人资料')
    active()
    if (url.searchParams.get('scope') !== scope || (body.scope !== undefined && body.scope !== scope)) {
      return workspaceError(409, '第二大脑已切换，请重新打开个人资料')
    }
    const id = seg[3]
    let result: object
    if (method === 'GET' && !id && seg.length === 3) {
      const data = state()
      result = {scope,imports:data.records.slice().reverse().map(row => summary(data,row))}
    } else if (method === 'GET' && id && seg.length === 4) {
      const data = state()
      const row = rowOf(data,id)
      const detail: ProfileImportDetail = {scope, record: {...summary(data,row), text: row.text,
        ...(row.connector && {connector: row.connector}), items: row.items.map(item => viewItem(data,item))}}
      result = detail
    } else if (method === 'POST' && !id && seg.length === 3) {
      result = submit(body.text, body.source, body.requestId)
    } else if (method === 'POST' && id && seg.length === 5 && seg[4] === 'retry') {
      result = retry(id, body.requestId)
    } else if (method === 'POST' && id && seg.length === 6 && seg[4] === 'items' && seg[5]) {
      result = decision(id, seg[5], body)
    } else {
      return workspaceError(404, '没有这个个人资料导入操作')
    }
    active()
    json(res, 200, result)
    return true
  }
  return {route, submit, submitConnector, reviewConnector, adoptConnector, dispose() {
    disposed = true
    for (const controller of jobs.values()) controller.abort()
    jobs.clear()
  }}
}
