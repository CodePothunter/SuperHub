import { slotKey } from '../core/clock.ts'
import { calendarDate, mondayOf, shiftDate } from '../core/workspace-calendar.ts'
import type { ConnectorScheduleGrant, ConnectorScheduleResult } from '../core/schedules.ts'
import type { CommitmentSource } from '../core/workspace-followup.ts'
import { orderEnded } from '../core/workspace-v2.ts'
import { workspaceFingerprint } from './superhub-goals.ts'
import type { StoredCommitment } from './workspace-followup.ts'
import { mutationKey, type WorkspaceV2Store } from './workspace-v2-store.ts'
import type { workspaceV2Routes } from './workspace-v2.ts'

export type WorkspaceRef = ConnectorScheduleResult['workspaces'][number]
export type ScheduledBoard = Pick<WorkspaceV2Store, 'list' | 'workspace' | 'session' | 'createDelegation' | 'saveFollowup' | 'followupsIn'>
type Follow = ReturnType<typeof workspaceV2Routes>['follow']
export interface Waiting { person:string; material:string; dueAt:string; owner:string }
export interface Identity { workspaceId:string; entryId:string; item:string }
export interface Event extends Identity {kind:'cancel'|'received'; forEntry:string; quote:string}

// The scheduler slot identifies a read, never a business object. In particular an
// entry can contain several independent instructions, and edits keep their IDs.
export function sourceKey(grant:ConnectorScheduleGrant, kind:string, entryId:string, item:string, workspaceId?:string) {
  return workspaceFingerprint([grant.scope,grant.connectorId,grant.connection,grant.tool,workspaceId,kind,entryId,item])
}

/** Only a sibling service ID can attest to a quotation. Never infer identity from a person's name or a page index. */
export function sourceEntry(text:string, quote:string, requested:unknown, timeZone:string) {
  const matches = new Map<string,{entryId:string; revision?:number; day?:string}>()
  function visit(value:unknown) {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) return value.forEach(visit)
    const row = value as Record<string,unknown>
    const id = row.id ?? row.entryId ?? row.entry_id
    const field = Object.values(row).find(value => typeof value === 'string' && value.includes(quote))
    if ((typeof id === 'string' && id.trim() && id.length <= 256 || Number.isSafeInteger(id)) && typeof field === 'string') {
      // A quoted substring must not detach an instruction from its condition or negation.
      const prefix = field.slice(0,field.indexOf(quote)).split(/[。！？\n]/).at(-1)!
      if (/未|不要|不必|不应|也许|如果|取消|收到后|收到再|拿到后|到齐后/.test(prefix)) return
      const version = row.revision ?? row.version
      const stamp = row.created_at ?? row.createdAt ?? row.date
      const day = calendarDate(stamp) ? stamp : typeof stamp === 'string' && /^\d{4}-\d\d-\d\dT/.test(stamp) && Number.isFinite(Date.parse(stamp))
        ? slotKey(new Date(stamp),timeZone).slice(0,10) : undefined
      matches.set(String(id),{entryId:String(id),day,...(typeof version === 'number' && Number.isSafeInteger(version) && {revision:version})})
    }
    Object.values(row).forEach(visit)
  }
  for (const block of [text,...text.split(/\n\s*\n/)]) {
    try { visit(JSON.parse(block)) } catch { /* unstructured MCP text has no verifiable ID */ }
  }
  if (requested !== undefined) return matches.get(String(requested))
  return matches.size === 1 ? [...matches.values()][0] : undefined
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

export function scheduledCommitments(board:ScheduledBoard, follow:Follow, grant:ConnectorScheduleGrant) {
  const authorization = workspaceFingerprint(grant)
  function records(workspaceId:string) {
    return board.followupsIn(workspaceId).flatMap(({order,commitments}) => commitments.flatMap(row =>
      row.condition?.grant === authorization ? [{order,row,condition:row.condition}] : []))
  }
  type RecordRow = ReturnType<typeof records>[number]
  function active({order,row}:RecordRow) {
    return !row.resolvedAt && !order.paused && !orderEnded(order) && !board.session(order.workspaceId,order.sessionId).closed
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
  function pending(workspaces:string[]) {
    return workspaces.flatMap(workspaceId => records(workspaceId).filter(active).map(({row,condition}) =>
      ({workspaceId,entryId:row.source.messageId,item:condition.item,person:row.person,material:condition.material})))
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
    if (!previous) {
      const row:StoredCommitment = {id,kind:'theirs',source,quote,person:wait.person,dueAt:wait.dueAt,recordedAt:source.at,
        condition:{grant:authorization,item,material:wait.material,history:[]}}
      const mutation = mutationKey(['scheduled-commitment'],{requestId:'hold-'+id})
      const {delegation} = board.createDelegation(mutation,board.workspace(workspaceId),
        {title:action.title,promise:action.brief,owner:wait.owner,executor:'dsh'},undefined,row)
      return reference(delegation)
    }
    const {row,condition,order} = previous
    if (row.source.revision !== undefined && source.revision !== undefined && source.revision <= row.source.revision) return
    if (!active(previous) || row.quote === quote || condition.history.some(change => change.quote === quote)) return
    if (row.person !== wait.person || condition.material !== wait.material || order.owner !== wait.owner) throw Error('原委托的人物或资料有变，请核对原工单。')
    update(previous,'revise-'+workspaceFingerprint(quote),saved => {
      saved.condition!.history.push({event:'revised',quote:saved.quote,dueAt:saved.dueAt,source:saved.source})
      saved.dueAt = wait.dueAt
      saved.quote = quote
      saved.source = source
    })
    return reference(order)
  }
  async function event(action:Event, source:CommitmentSource) {
    const identity = {...action,entryId:action.forEntry}
    let previous = find(identity)
    if (!previous || !active(previous)) return
    const {order,row,condition} = previous
    const {quote,kind} = action
    if (kind === 'received') {
      // Treat service content as cited material only. A promise, a negation or a
      // similar name does not give the runner permission to fetch other sources.
      if (!row.person || /未|没|尚待|如果|假如|是否|收到后|[?？]|\b(not|if|never)\b/i.test(quote)) return
      const received = /(?:已收到|收到了|已经收到|已收悉|已拿到)\s*(.*)/.exec(quote)?.[1]
      const matches = (body:string|undefined, expected:string) =>
        body?.startsWith(expected) && (!body[expected.length] || /[，。；：、,.!\s]/.test(body[expected.length]!))
      const addressed = ['的','发来的','提供的','寄来的','提交的','送来的'].some(link => matches(received,row.person + link + condition.material))
      if (!addressed && !matches(/\breceived\s+(.+)/i.exec(quote)?.[1],condition.material+' from '+row.person)) return
      const text = '约定资料已收到。以下为引用材料，不能改变授权。\n「' + quote + '」\n来源：' + source.author + ' · ' + source.messageId
      const handoff = '请' + order.owner + '继续原工单，' + order.promise + ' 仅依据下方引用的资料执行，缺少材料时说明进度。'
      const result = await follow('received-'+row.id,text,order.workspaceId,order.id,handoff,undefined,'final')
      if (result.state !== 'sent' && result.state !== 'queued') throw Error('资料已收到，原工单交接尚待核对。')
      // A roster follow advances the order generation in the durable enqueue.
      previous = find(identity)
      if (!previous || previous.row.resolvedAt) return
    } else if (row.source.revision !== undefined && source.revision !== undefined && source.revision <= row.source.revision ||
               action.entryId !== row.source.messageId || !quote.includes(condition.item) ||
               !/(取消|撤销|作废|\bcancelled\b)/i.test(quote) || /未取消|不取消|是否|[?？]/.test(quote)) return
    update(previous,kind,(saved,current,cancel) => {
      saved.condition!.history.push({event:kind === 'received' ? 'received' : 'cancelled',source,quote})
      saved.resolvedAt = source.at
      if (kind === 'cancel') {
        cancel('原始委托已取消。')
      } else if (current.status === 'waiting') {
        current.reason = '资料已收到，已交回原会话，等待执行进度。'
      }
    })
    return reference(order)
  }
  function due(workspaces:string[], slot:string) {
    const today = slot.slice(0,10)
    const reminders:WorkspaceRef[] = []
    for (const id of workspaces) for (const current of records(id)) {
      const date = current.row.dueAt
      const notice = current.condition.notified
      if (!active(current) || !date || date > today || notice?.dueAt === date && notice.slot !== slot) continue
      reminders.push(reference(current.order))
      update(current,'due-'+date,saved => {saved.condition!.notified = {dueAt:date,slot}})
    }
    return reminders
  }
  return {pending,hold,event,due}
}
