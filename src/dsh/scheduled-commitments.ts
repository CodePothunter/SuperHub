import { receiptEvidence } from './scheduled-receipt.ts'
import { civilTime, localClock } from './workspace-civil-time.ts'
import { currentWait, continueWait, receiveWait } from './workspace-wait.ts'
import { INITIAL_WORKSPACE_TRACE } from './workspace-dialogue-trace.ts'
import { orderEnded } from '../core/workspace-v2.ts'
import { slotKey } from '../core/clock.ts'
import { calendarDate, mondayOf, shiftDate } from '../core/workspace-calendar.ts'
import type { ConnectorScheduleGrant, ConnectorScheduleResult } from '../core/schedules.ts'
import type { CommitmentSource, WaitTracking } from '../core/workspace-followup.ts'
import { workspaceFingerprint } from './superhub-goals.ts'
import type { StoredCommitment } from './workspace-followup.ts'
import { mutationKey, type WorkspaceV2Store } from './workspace-v2-store.ts'
import type { workspaceV2Routes } from './workspace-v2.ts'

export type WorkspaceRef = ConnectorScheduleResult['workspaces'][number]
export type ScheduledBoard = Pick<WorkspaceV2Store, 'list' | 'workspace' | 'session' | 'createDelegation' | 'saveFollowup' | 'followupsIn' | 'assertActiveTrace'>
type Follow = ReturnType<typeof workspaceV2Routes>['follow']
export interface Waiting { person:string; material:string; dueAt:string; owner:string; checkAt?:string; requiredAttachment?:string }
export interface Identity { workspaceId:string; entryId:string; item:string }
type Receipt = {field:string; otherFields:string[]; original?:{unchangedSince:number;fingerprint?:string}}
export interface Event extends Identity {target?:string; kind:'cancel'|'received'; forEntry:string; quote:string}

// The scheduler slot identifies a read, never a business object. In particular an
// entry can contain several independent instructions, and edits keep their IDs.
export function sourceKey(grant:ConnectorScheduleGrant, kind:string, entryId:string, item:string, workspaceId?:string) {
  return workspaceFingerprint([grant.scope,grant.connectorId,grant.connection,grant.tool,workspaceId,kind,entryId,item])
}

type ServiceRow = Record<string,unknown>
type Candidate = {row:ServiceRow; revision?:number; fingerprint:string; pages:Set<string>; conflict?:true}

/** Build the version index before consulting a model quotation. A correction
 * or withdrawal often no longer contains the earlier text. All pages in this
 * authorized read participate, including pages the planner didn't cite. */
export function sourceCatalog(pages:readonly string[]) {
  const catalog = new Map<string,Candidate>()
  function visit(value:unknown,page:string) {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) return value.forEach(v=>visit(v,page))
    const row = value as ServiceRow
    const id = row.id ?? row.entryId ?? row.entry_id
    if (typeof id === 'string' && id.trim() && id.length <= 256 || Number.isSafeInteger(id)) {
      const key = String(id), version = row.revision ?? row.version
      const revision = typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : undefined
      const prior = catalog.get(key), fingerprint = workspaceFingerprint(row)
      if (!prior || revision !== undefined && prior.revision !== undefined && revision > prior.revision) {
        catalog.set(key,{row,revision,fingerprint,pages:new Set([page])})
      } else if (prior.fingerprint === fingerprint) prior.pages.add(page)
      else if (revision === undefined || prior.revision === undefined || prior.revision === revision) {
        prior.conflict = true
        if (revision === undefined) prior.revision = undefined
      }
    }
    // Attached documents may have IDs and free text of their own. They
    // cannot impersonate the service record that authorizes a handoff.
    for (const [key,child] of Object.entries(row)) if (key !== 'attachments') visit(child,page)
  }
  for (const page of pages) for (const block of new Set([page,...page.split(/\n\s*\n/)])) {
    let value:unknown
    try { value=JSON.parse(block) } catch { continue }
    visit(value,page)
  }
  return catalog
}

const unavailable = (record:Candidate) => record.conflict || record.row.deleted || record.row.revoked || record.row.readable===false

/** Only a sibling service ID can attest to a quotation. Never infer identity from a person's name or a page index. */
export function sourceEntry(text:string, quote:string, requested:unknown, timeZone:string, event = false,
  catalog=sourceCatalog([text])) {
  const matches = []
  for (const [entryId,record] of catalog) {
    if (requested !== undefined && String(requested)!==entryId || !record.pages.has(text) || unavailable(record)) continue
    const {row,revision} = record
    const fields=Object.entries(row).flatMap(([name,value]) =>
      typeof value==='string' && !/^(?:id|entry_?id|supplier_?id|sender_?id|sender|supplier|required_?attachment|attachments|created_?at|date)$/i.test(name)
        ? [value] : [])
    const field=fields.find(value=>value.includes(quote))
    if (!field) continue
    // A quoted substring must not detach an instruction from its condition or negation.
    const prefix = field.slice(0,field.indexOf(quote)).split(/[。！？\n]/).at(-1)!
    if (/未|不要|不必|不应|也许|如果|取消|收到后|收到再|拿到后|到齐后/.test(prefix)) continue
    if (event) {
      const end = field.indexOf(quote) + quote.length
      if (prefix.trim() || field.indexOf(quote, end) >= 0 ||
          (!/[。！.\n]$/.test(quote) && !/^\s*(?:[。！.\n]|$)/.test(field.slice(end)))) continue
    }
    const stamp = row.created_at ?? row.createdAt ?? row.date
    const day = calendarDate(stamp) ? stamp : typeof stamp === 'string' && calendarDate(stamp.slice(0,10)) &&
      /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(stamp) && Number.isFinite(Date.parse(stamp))
      ? slotKey(new Date(stamp),timeZone).slice(0,10) : undefined
    const supplierId = row.supplier_id ?? row.supplierId ?? row.sender_id ?? row.senderId
    const sender = row.sender ?? row.supplier
    const requiredAttachment = row.required_attachment ?? row.requiredAttachment
    const tag = (v:unknown):v is string => typeof v === 'string' && !!v.trim() && v.length <= 256
    if (supplierId !== undefined && !tag(supplierId) || sender !== undefined && !tag(sender) ||
        requiredAttachment !== undefined && !tag(requiredAttachment)) continue
    const attachments = Array.isArray(row.attachments) ? row.attachments.flatMap(file => {
      if (!file || !tag(file.id) || !tag(file.name) || typeof file.content !== 'string' || !file.content.trim() ||
          file.deleted || file.revoked || file.readable === false) return []
      return [{id:file.id,name:file.name,version:workspaceFingerprint([file.version,file.content])}]
    }) : undefined
    const otherFields=fields.filter(other=>other!==field)
    matches.push({entryId,field,otherFields,day,...(day && typeof stamp === 'string' && {sourceAt:stamp}),
      supplierId,sender,requiredAttachment,attachments,revision})
  }
  return matches.length === 1 ? matches[0] : undefined
}

// A date is compared as a civil day, never as midnight UTC. For an
// independent entry its source date must be known, even if observed today.
function timelyArrival(request:CommitmentSource,arrival:CommitmentSource,zone:string) {
  const day = (value:string) => calendarDate(value) ? value : slotKey(new Date(value),zone).slice(0,10)
  const before = (left:string,right:string) => calendarDate(left) || calendarDate(right)
    ? day(left) < day(right) : Date.parse(left) < Date.parse(right)
  if (!arrival.sourceAt || !request.sourceAt) return arrival.messageId === request.messageId
  return !before(arrival.sourceAt,request.sourceAt) && !before(arrival.at,arrival.sourceAt)
}

const directive = /请|交办|待办|委托|务必|\b(?:please|todo|assign)\b/i
const condition = /(?:收到|拿到|到达|到齐)(?:以后|之后|后|再)/
const clean = (text:string) => text.trim().replace(/[。！？；.!?]+$/,'').trim()

/** A model-supplied anchor is a locator, not the identity. Use the complete
 * directive in the service field, keeping the adjacent promise local to it. */
export function sourceInstruction(field:string, quote:string, anchor:string, kind:'order'|'session', wait?:Waiting, day?:string) {
  const start = field.indexOf(quote)
  if (start < 0 || field.indexOf(quote,start+1) >= 0 || !clean(anchor)) return
  const sentences = [...field.matchAll(/[^。！？；\n]+[。！？；]?/g)]
  const candidates = sentences.flatMap(({0:text,index},i) => {
    if (index >= start + quote.length || index + text.length <= start || !clean(text).includes(clean(anchor))) return []
    const sentence = text.trim()
    if (kind === 'session') return [{item:clean(sentence),quote}]
    const begin = sentence.search(directive)
    if (begin < 0 || /也许|或许|不必|不要|取消|不用|是否|[?？]|\b(?:maybe|perhaps)\b/i.test(sentence)) return []
    const item = clean(sentence.slice(begin))
    if (!item || item.length > 4000 || /[，,、]\s*(?:请|交办|待办|委托|务必)/.test(item)) return []
    if (!wait) return condition.test(sentence) ? [] : [{item,quote}]
    if (!item.includes(wait.owner) || !condition.test(sentence) || !quote.includes(item)) return []
    // Accept the promise in this sentence, or the one immediately before it.
    // Never search the whole journal for a person and date to attach to a task.
    const lead = sentence.slice(0,begin)
    const previous = sentences[i-1]?.[0].trim()
    const promise = /答应|承诺|约定|给我/.test(lead) || lead.includes(wait.material) ? lead : previous
    if (!promise || !quote.includes(promise) || promisedDate(promise,wait.person,wait.material,day) !== wait.dueAt) return []
    const fragment = promise === lead ? sentence : field.slice(sentences[i-1]!.index,index + text.length).trim()
    if (!quote.includes(clean(fragment))) return []
    return [{item,quote:quote.includes(fragment) ? fragment : clean(fragment)}]
  })
  return candidates.length === 1 ? candidates[0] : undefined
}

// Relative words are anchored to the original entry, never the read window.
// Only the clause describing this person's promised material can supply a date.
export function promisedDate(quote:string, person:string, material:string, day?:string) {
  const clauses = quote.split(/[。！？；\n]/).filter(clause => clause.includes(person) && clause.includes(material))
  if (clauses.length !== 1) return
  const tokens = clauses[0]!.match(/\d{4}-\d{2}-\d{2}|(?:\d{4}年)?\d{1,2}月\d{1,2}日|(?:本|这|下)?(?:周|星期)[一二三四五六日天]|今天|明天|后天/g)
  if (tokens?.length !== 1) return
  const token = tokens[0]!
  if (token.includes('-')) return token
  const date = /^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日$/.exec(token)
  if (date) {
    const year = date[1] ?? day?.slice(0,4)
    if (year) return year+'-'+date[2]!.padStart(2,'0')+'-'+date[3]!.padStart(2,'0')
  }
  if (!day) return
  const offset = ['今天','明天','后天'].indexOf(token)
  if (offset >= 0) return shiftDate(day,offset)
  const weekday = '一二三四五六日'.indexOf(token.at(-1)!.replace('天','日'))
  if (weekday >= 0) return shiftDate(mondayOf(day),weekday + (token.startsWith('下') ? 7 : 0))
}

export function promisedCheck(quote:string,wait:Waiting,zone:string) {
  const clause = quote.split(/[。！？；\n]/).find(s=>s.includes(wait.person) && s.includes(wait.material))
  if (!clause) return
  const clock = localClock(clause)
  if (!clock && /(?:[零一二两三四五六七八九十\d]点|\d[:：]\d)/.test(clause)) return
  // Date-only promises stay dates. 09:00 is the system's first check, not a supplier deadline.
  const checkAt = civilTime(wait.dueAt,clock?.hour ?? 9,clock?.minute ?? 0,zone)
  if (checkAt) return {checkAt,dueAt:clock ? checkAt : wait.dueAt}
}

export function scheduledCommitments(board:ScheduledBoard, follow:Follow, grant:ConnectorScheduleGrant, zone:string,
  schedule:WaitTracking['schedule'], verify:()=>unknown) {
  const authorization = workspaceFingerprint(grant)
  const allowed = (identity:string,saved:NonNullable<WaitTracking['schedule']>)=>{
    verify()
    return identity === authorization && saved.id===schedule?.id && saved.since===schedule?.since
  }
  const token = ({order,row,condition}:RecordRow)=>workspaceFingerprint([order.id,order.generation,
    condition.tracking?.traceId,row.id,condition.tracking?.version,row.source.revision])
  function records(workspaceId:string) {
    return board.followupsIn(workspaceId).flatMap(({order,commitments}) => commitments.flatMap(row =>
      row.condition?.grant === authorization ? [{order,row,condition:row.condition}] : []))
  }
  type RecordRow = ReturnType<typeof records>[number]
  function active({order,row}:RecordRow) {
    return !row.resolvedAt && currentWait(board,order,row,allowed)
  }
  function find({workspaceId,entryId,item}:Identity) {
    const id = sourceKey(grant,'order',entryId,item,workspaceId)
    return records(workspaceId).find(record => record.row.id === id)
  }
  function reference(order:RecordRow['order']):WorkspaceRef {
    const {id,name} = board.workspace(order.workspaceId)
    return {id,name,sessionId:order.sessionId,sessionTitle:board.session(id,order.sessionId).title,
      delegationId:order.id,delegationTitle:order.title}
  }
  function oldestWait(workspaces:string[]) {
    // A pause must not forget a correction.
    let oldest=Infinity
    for (const id of workspaces) for (const {row,order,condition} of records(id)) {
      const saved=condition.tracking?.schedule
      if (!row.resolvedAt && !orderEnded(order) && saved && saved.id===schedule?.id && saved.since===schedule?.since) {
        oldest=Math.min(oldest,Date.parse(row.recordedAt))
      }
    }
    return oldest
  }
  function pending(workspaces:string[]) {
    return workspaces.flatMap(workspaceId => records(workspaceId).filter(active).map(record =>
      ({workspaceId,entryId:record.row.source.messageId,item:record.condition.item,person:record.row.person,
        material:record.condition.material,target:token(record)})))
  }
  function target(event:Event,known:readonly {target:string}[],catalog:ReturnType<typeof sourceCatalog>) {
    const matches = records(event.workspaceId).filter(record=>record.row.source.messageId===event.forEntry &&
      record.condition.item.includes(clean(event.item)) && active(record))
    const match = matches.length === 1 && matches[0]
    if (!match || !known.some(r=>r.target===token(match))) return
    const original = catalog.get(event.forEntry)
    if (original && event.entryId!==event.forEntry && (unavailable(original) || original.revision===undefined ||
      original.revision!==match.row.source.revision)) return
    return token(match)
  }
  function update({row,order}:RecordRow, event:string, change:(saved:StoredCommitment,current:RecordRow['order'],cancel:(reason:string)=>void)=>void) {
    const mutation = mutationKey(['scheduled-commitment'],{requestId:'condition-'+workspaceFingerprint([row.id,event])})
    board.saveFollowup(order.workspaceId,order.id,order.generation,mutation,(state,current,cancel) => {
      const saved = state.commitments.find(entry => entry.id === row.id)!
      if (!saved.resolvedAt) change(saved,current,cancel)
      return undefined
    })
  }
  function hold(action:Identity & {quote:string; title:string; brief:string}, wait:Waiting, source:CommitmentSource) {
    const {workspaceId,item,entryId,quote} = action
    const id = sourceKey(grant,'order',entryId,item,workspaceId)
    const previous = find(action)
    if (!wait.checkAt) {
      const timing = promisedCheck(quote,wait,zone)
      if (!timing) throw Error('原检查时刻无法核对，请打开工单重新安排。')
      wait = {...wait,...timing}
    }
    if (!previous) {
      const tracking:WaitTracking = {version:1,traceId:INITIAL_WORKSPACE_TRACE,owner:wait.owner,zone,schedule,
        checkAt:wait.checkAt!,requiredAttachment:wait.requiredAttachment}
      const row:StoredCommitment = {id,kind:'theirs',source,quote,person:wait.person,dueAt:wait.dueAt,recordedAt:source.at,
        condition:{grant:authorization,item,material:wait.material,history:[],tracking}}
      const mutation = mutationKey(['scheduled-commitment'],{requestId:'hold-'+id})
      const {delegation} = board.createDelegation(mutation,board.workspace(workspaceId),
        {title:action.title,promise:action.brief,owner:wait.owner,executor:'dsh',permission:'ask'},undefined,row)
      return reference(delegation)
    }
    const {row,condition,order} = previous
    if (!active(previous)) return
    const revision = source.revision
    if (row.source.revision !== undefined && (revision === undefined || revision <= row.source.revision)) return
    if (revision === undefined && (row.quote === quote || condition.history.some(change => change.quote === quote))) return
    if (row.person !== wait.person || condition.material !== wait.material || order.owner !== wait.owner || row.source.supplierId !== source.supplierId) throw Error('原委托的人物或资料有变，请核对原工单。')
    // An explicit new artifact changes the condition even if the journal
    // wording has not changed. Omitted metadata never removes an obligation.
    const prior = condition.tracking
    const requiredAttachment = wait.requiredAttachment && wait.requiredAttachment!=='*' ? wait.requiredAttachment
      : prior?.requiredAttachment ?? wait.requiredAttachment
    const changedFile = prior?.requiredAttachment !== requiredAttachment
    update(previous,'revise-'+workspaceFingerprint([revision,quote,requiredAttachment]),saved => {
      if (saved.quote !== quote || changedFile) saved.condition!.history.push({event:'revised',quote:saved.quote,dueAt:saved.dueAt,source:saved.source})
      if (!prior || saved.dueAt !== wait.dueAt || saved.quote !== quote || changedFile) {
        delete saved.condition!.notified
        saved.condition!.tracking = {version:(prior?.version ?? 0)+1,traceId:board.assertActiveTrace(board.session(workspaceId,order.sessionId)),
          owner:wait.owner,zone,schedule,checkAt:prior && saved.dueAt===wait.dueAt ? prior.checkAt : wait.checkAt!,requiredAttachment,
          ownerDeadline:prior?.ownerDeadline}
      }
      saved.dueAt = wait.dueAt
      saved.quote = quote
      saved.source = source
    })
    if (row.quote !== quote || changedFile) return reference(order)
  }
  async function event(action:Event, source:CommitmentSource, entry?:Receipt) {
    const identity = {...action,entryId:action.forEntry}
    let previous = find(identity)
    if (!previous) {
      // A shortened locator can refer only to one instruction on this exact entry.
      const matches = records(identity.workspaceId).filter(({row,condition}) =>
        row.source.messageId === identity.entryId && !!clean(identity.item) && condition.item.includes(clean(identity.item)))
      if (matches.length !== 1) return 'review' as const
      previous = matches[0]!
      identity.item = previous.condition.item
    }
    if (!active(previous) || action.target !== token(previous)) return
    const {order,row,condition} = previous
    const {kind} = action
    if (kind === 'received') {
      const track = condition.tracking
      const original=entry?.original
      if (!entry || !track || !row.person ||
          source.messageId !== row.source.messageId && original &&
            (!original.fingerprint || row.source.revision===undefined || original.unchangedSince>row.source.revision) ||
          source.supplierId !== row.source.supplierId || source.revision === undefined || !timelyArrival(row.source,source,track.zone) ||
          source.messageId === row.source.messageId && (row.source.revision === undefined || source.revision <= row.source.revision) ||
          track.requiredAttachment && source.attachments?.filter(f=>track.requiredAttachment==='*' || f.name===track.requiredAttachment).length !== 1) return 'review' as const
      const quote = receiptEvidence(entry.field,action.quote,{person:row.person,material:condition.material,item:condition.item},entry.otherFields)
      if (!quote) return
      // The planner's forEntry is a hint. Never let it choose among
      // indistinguishable orders or reuse the same arrival after a restart.
      const candidates = board.list().filter(w => !grant.workspaceId || w.id === grant.workspaceId)
        .flatMap(w => records(w.id))
        .filter(other => other.row.person === row.person && other.condition.material === condition.material)
      if (candidates.some(other => other.row.id !== row.id && (
        other.condition.history.some(h => h.event === 'received' && h.source.messageId === source.messageId) ||
        !other.row.resolvedAt && (!quote.includes(condition.item) || quote.includes(other.condition.item))
      ))) return 'review' as const
      verify()
      update(previous,'receive-'+token(previous),(saved,current)=>receiveWait(current,saved,source,quote,new Date().toISOString()))
      previous = find(identity)
      if (!previous) return
      await continueWait(board,previous.order,previous.row,follow,allowed)
      return reference(order)
    }
    const quote=action.quote
    if (/不|未|没|若|如果|可能|也许|假[如设]|是否|[?？]|\b(?:if|not|maybe|never)\b/i.test(quote)) return
    if (row.source.revision !== undefined && (source.revision === undefined || source.revision <= row.source.revision) ||
               action.entryId !== row.source.messageId ||
               !quote.split(/[。！？；，,\n]/).some(clause => {
                 const target = /^(?:请|已|现|决定)?(?:取消|撤销|作废|cancelled\b)\s*[“「"]?(.*)/i.exec(clause.trim())?.[1]
                 return target?.startsWith(condition.item) && /^(?:[”」"])?(?:的安排|的委托|的任务)?[.!]?$/.test(target.slice(condition.item.length))
               })) return
    update(previous,kind,(saved,_current,cancel) => {
      saved.condition!.history.push({event:'cancelled',source,quote})
      saved.resolvedAt = source.at
      cancel('原始委托已取消。')
    })
    return reference(order)
  }
  function due(workspaces:string[], slot:string) {
    const today = slot.slice(0,10)
    const reminders:WorkspaceRef[] = []
    for (const id of workspaces) for (const current of records(id)) {
      const date = current.row.dueAt
      const notice = current.condition.notified
      if (!active(current) || !date || (date.length === 10 ? date > today : Date.parse(date)>Date.now()) || notice?.dueAt === date && notice.slot !== slot) continue
      reminders.push(reference(current.order))
      update(current,'due-'+date+'-'+current.row.source.revision,saved => {saved.condition!.notified = {dueAt:date,slot}})
    }
    return reminders
  }
  return {pending,oldestWait,hold,event,due,target}
}
