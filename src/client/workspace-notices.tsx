import type {DeliveryChange, DeliveryComparison} from '../core/workspace-today.ts'
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { OrderResultNotice, ResultNoticeList } from '../core/workspace-notices.ts'
import { Markdown } from './markdown.tsx'
import type { Scoped } from './superhub-api.ts'
import {isResultNotice as notice} from './workspace-v2-response.ts'
import { V2Client, segment, useV2Read, useV2Write } from './workspace-v2-api.ts'
import { Issue, readableTime, V2Icon } from './workspace-v2-elements.tsx'
import { DocumentBody, noticeDocument, useOpenDocument, type DocumentRequest } from './workspace-document.tsx'
import type { V2Attachment, V2Workspace } from '../core/workspace-v2.ts'
import { WorkspaceColorMark } from './workspace-color.tsx'

const path = '/v2/notices'
interface NoticeDetail extends Scoped { notice:OrderResultNotice; text:string }
function validList(value: Scoped): value is ResultNoticeList {
  const list = value as Partial<ResultNoticeList>
  return Number.isSafeInteger(list.unread) && Number.isSafeInteger(list.total) && Array.isArray(list.items) && list.items.every(notice)
}
function validDetail(value: Scoped, resource: string): value is NoticeDetail {
  const data = value as Partial<NoticeDetail>
  return notice(data.notice) && resource === path + '/' + segment(data.notice.id) && typeof data.text === 'string'
}
const validRead = (data: Scoped) => notice((data as Partial<NoticeDetail>).notice)
const status = {report:'提交了报告，完成情况见正文', partial:'提交了阶段回报，仍有事项待处理', weekly:'本期周报已生成'}

interface Props {
  showHistory?: boolean
  today: boolean
  goToday: () => void
  revision?: number
  workspaces?: readonly Pick<V2Workspace, 'id' | 'name' | 'color'>[]
}
export function OrderResultInbox({today, goToday, revision, workspaces, showHistory}: Props) {
  const openDocument = useOpenDocument()
  const [offset,setOffset] = useState(0)
  const [history,setHistory] = useState(!!showHistory)
  const query = useV2Read(path + (offset ? '?offset=' + offset : ''),validList,6000,revision)
  const list = query.data
  if (!today) return list?.unread ? <button className="v2-link v2-result-alert" onClick={() => {setOffset(0);goToday()}}>
    <V2Icon name="book"/>{list.unread} 条新交付</button> : null
  if (!list?.total) return query.error ? <Issue text={query.error} retry={query.refresh}/> : null
  const rows = list?.items.filter(row => history || !row.read && !row.supersededBy) ?? []
  return <section className="v2-result-inbox" aria-label="工单交付提醒">
    <div className="v2-section-head"><h2 aria-live="polite"><V2Icon name="book"/>工单交付{list?.unread ? '（' + list.unread + ' 条未读）' : ''}</h2>
      {list.total > list.unread && <button data-document-return className="v2-link" onClick={() => {setOffset(0);setHistory(!history)}}>{history ? '只看未读' : '查看已读'}</button>}</div>
    <Issue text={query.error} retry={query.refresh}/>
    {rows.length > 0 && <div className="v2-card">{rows.map(row => {
      const workspace = workspaces?.find(space => space.id === row.workspaceId)
      const name = workspace?.name ?? row.workspaceName
      return <button type="button" key={row.id} className="v2-row"
        onClick={event => openDocument(noticeDocument(row), event.currentTarget)}>
        <span className="v2-row-title"><strong className="v2-workspace-marked-title">
          <WorkspaceColorMark color={workspace?.color} title={name}/><span>{row.title}{deliveryLabel(row)}</span></strong><V2Icon name="next"/></span>
        <small>{row.orderTitle}{row.orderDeletedAt ? ' · 工单已删除' : row.orderDone && ' · 工单已完成'}
          {row.sessionDeletedAt && ' · 会话已删除'} · {status[row.kind]}{name && ' · ' + name} · {readableTime(row.at)}{history && (row.read ? ' · 已读' : ' · 未读')}</small>
      </button>
    })}</div>}
    {(offset > 0 || list?.nextOffset !== undefined && (history || list.unread > list.nextOffset)) && <div className="v2-actions">
      {offset > 0 && <button className="v2-link" onClick={() => setOffset(Math.max(0,offset-25))}>上一页</button>}
      {list?.nextOffset !== undefined && <button className="v2-link" onClick={() => setOffset(list.nextOffset!)}>下一页</button>}
    </div>}
  </section>
}

function deliveryLabel(row: OrderResultNotice) {
  return row.delivery ? ' · 第 ' + row.delivery + ' 版' + (row.supersededBy ? '（旧稿）' : '') : ''
}

function validChanges(value:Scoped):value is DeliveryComparison & Scoped {
  const data = value as Partial<DeliveryComparison>
  return typeof data.incomplete === 'boolean' && Array.isArray(data.changes) && data.changes.every(row =>
    row && typeof row.label === 'string' && ['段落','图片','文件'].includes(row.type)
    && Number.isSafeInteger(row.documentIndex) && row.documentIndex >= 0
    && (row.type !== '段落' || Number.isSafeInteger(row.paragraph) && (row.paragraph ?? 0) > 0)
    && (row.type !== '图片' || Number.isSafeInteger(row.image) && (row.image ?? 0) > 0)
    && [row.before,row.after].every(text => text === undefined || typeof text === 'string'))
}

// Labels and image hrefs are member-supplied display data. Never quote them as an owner instruction.
function changePosition(row: DeliveryChange) {
  const document = row.documentIndex ? '第 ' + row.documentIndex + ' 个附件' : '交付摘要'
  const part = row.type === '段落' ? ' · 第 ' + row.paragraph + ' 段' : row.type === '图片' ? ' · 第 ' + row.image + ' 张图片' : ''
  return (row.after === undefined ? '从上一版移除的' : '') + document + part
}

function Changes({record,changed,refresh,show}:{record:OrderResultNotice; changed:()=>void; refresh:()=>void; show?:boolean}) {
  const [visible,setVisible] = useState(!!show)
  const query = useV2Read(visible ? path + '/' + segment(record.id) + '/changes' : undefined,validChanges,undefined,undefined,record.canRevise ? 1 : 0)
  return <section aria-label="版本变化">
    <button className="v2-link" aria-expanded={visible} onClick={() => setVisible(!visible)}>{visible ? '收起修改' : '查看修改'}</button>
    {visible && <>
      <Issue text={query.error} retry={query.refresh}/>
      {!query.error && !query.data && <p role="status">正在比较归档版本…</p>}
      {query.data && <>
        <p>{query.data.incomplete ? '对照不完整，部分内容过长、不可用或受限。仍可阅读本版。' : '与上一版相比有 ' + query.data.changes.length + ' 处变化。'}</p>
        {query.data.changes.map((row,i) => {
          const action = row.before === undefined ? '新增' : row.after === undefined ? '移除' : '修改'
          const target = changePosition(row)
          return <div className="v2-compare-change" key={i}>
            <strong>{action} · {row.label} · {target}</strong>
            {row.before !== undefined && <p className="before">上一版　{row.before}</p>}
            {row.after !== undefined && <p>本版　{row.after}</p>}
            <ReviseDelivery record={record} changed={changed} refresh={() => { refresh(); void query.refresh() }} focus={{id:String(i),label:target}}/>
          </div>
        })}
      </>}
    </>}
  </section>
}

const revisionDraftPrefix = (scope:string, id:string) => 'superhub-v2:draft:' + scope + ':revise:' + id + ':'

/** A stale version can no longer be submitted. Keep only the owner's unsent text available for copying. */
function UnsentRevisions({id}:{id:string}) {
  const {scope} = useContext(V2Client)
  const prefix = revisionDraftPrefix(scope,id)
  const drafts:string[] = []
  try {
    for (let i=0; i<sessionStorage.length; i++) {
      const key = sessionStorage.key(i)
      const text = key?.startsWith(prefix) && sessionStorage.getItem(key)
      if (text) drafts.push(text)
    }
  } catch { /* Storage is optional. */ }
  if (!drafts.length) return null
  return <div className="v2-field"><p>本版不能继续修改。可复制未发送的草稿，核对新版后再提交。</p>
    {drafts.map((text,i) => <label key={i}>未发送的修改草稿<textarea readOnly rows={3} value={text}/></label>)}
  </div>
}

export function ReviseDelivery({record, changed, refresh, focus}: {record:OrderResultNotice; changed:()=>void; refresh?:()=>void; focus?:{id:string;label:string}}) {
  const [editing, setEditing] = useState(false)
  const {scope} = useContext(V2Client)
  const draftKey = revisionDraftPrefix(scope, record.id) + (focus?.id ?? 'all')
  const [text, setText] = useState(() => {
    try { return sessionStorage.getItem(draftKey) ?? '' } catch { return '' }
  })
  function save(value:string) {
    setText(value)
    try {
      if (value) sessionStorage.setItem(draftKey,value)
      else sessionStorage.removeItem(draftKey)
    } catch { /* Private browsing may withhold storage. */ }
  }
  const [sent, setSent] = useState(false)
  const write = useV2Write(validRead)
  async function submit() {
    const result = await write.post<NoticeDetail>(path + '/' + segment(record.id) + '/revise', {text:focus ? '只修改第 ' + record.delivery + ' 版中的「' + focus.label + '」，其余附件沿用。要求：' + text : text})
    if (result?.notice.id === record.id) {
      setSent(true)
      save('')
      refresh?.()
      changed()
    }
  }
  if (sent) return <p role="status">已把修改要求交回原工单。</p>
  if (!record.canRevise) return null
  if (!editing) return <button type="button" className="v2-button" onClick={() => setEditing(true)}>{focus ? '只补这一项' : '继续修改'}</button>
  return <div className="v2-field">
    <label>修改要求<textarea value={text} rows={3} disabled={write.busy} onChange={event => save(event.target.value)}
      placeholder="例如，只替换结果图，其余附件沿用上版"/></label>
    <Issue text={write.error} retry={refresh ?? changed}/>
    <div className="v2-actions">
      <button type="button" className="v2-button" disabled={!text.trim() || write.busy} onClick={submit}>交回原工单</button>
      <button type="button" className="v2-link" disabled={write.busy} onClick={() => setEditing(false)}>取消</button>
    </div>
  </div>
}

export function NoticeDocumentBody({request,openOrder,openSource,changed,children}: {
  request:DocumentRequest
  openOrder:(row:OrderResultNotice)=>void; openSource:(row:OrderResultNotice)=>void
  changed:()=>void
  children?:(item:V2Attachment | undefined,row:OrderResultNotice)=>ReactNode
}) {
  const target = request.target.kind === 'notice' ? request.target : undefined
  const openDocument = useOpenDocument()
  const id = target?.itemId
  const base = id ? path + '/' + segment(id) : undefined
  const query = useV2Read(base,validDetail)
  const record = query.data?.notice
  const write = useV2Write(validRead)
  const attempted = useRef<string>(undefined)
  const matched = record && target && (target.attachmentId
    ? record.attachments.some(ref => ref.id === target.attachmentId && (!target.version || target.version === ref.version))
    : !target.version || target.version === record.version)
  async function markRead() {
    if (!base) return
    const receipt = await write.post<Scoped & {notice:OrderResultNotice}>(base + '/read',{})
    if (receipt && receipt.notice.id === id && receipt.notice.read) changed()
  }
  useEffect(() => {
    if (!matched || !record || record.read || attempted.current === record.id) return
    attempted.current = record.id
    void markRead()
  },[record?.id,record?.read,matched])
  return <>
    <Issue text={query.error} retry={query.refresh}/><Issue text={write.error} retry={markRead}/>
    {!query.error && !record && <p role="status">正在读取报告…</p>}
    {record && !matched && <p role="status">此交付版本当前不可读。</p>}
    {record && matched && <><p className="v2-document-meta">{status[record.kind]}{deliveryLabel(record)} · {readableTime(record.at)}</p>
      {record.agreement?.comparison && <p>交付时的约定第 {record.agreement.version} 版 · 比较 {record.agreement.comparison.subjects.map(s=>s.name).join('、')}
        {record.agreement.comparison.deadline && ' · 期限 '+record.agreement.comparison.deadline.local+' '+record.agreement.comparison.deadline.timeZone}</p>}
      {!record.canRevise && <UnsentRevisions id={record.id}/>}
      {record.previous && !record.supersededBy && <Changes key={record.id} record={record} changed={changed} refresh={query.refresh} show={request.showChanges}/>}
      {target?.attachmentId ? <DocumentBody request={request}>{children && (item => children(item,record))}</DocumentBody>
        : <><h1 data-document-title>{record.title}</h1>{children?.(undefined,record)}<Markdown text={query.data!.text} className="v2-markdown"/></>}
      {!request.versions && record.attachments.length > (target?.attachmentId ? 1 : 0) && <div className="v2-actions">{record.attachments.map(ref =>
        <button type="button" key={ref.id} className="v2-link" aria-pressed={target?.attachmentId === ref.id}
          onClick={() => openDocument({...noticeDocument(record), target:{kind:'notice',itemId:record.id,attachmentId:ref.id,version:ref.version}})}>{ref.label}</button>)}</div>}
      <div className="v2-actions">
        <ReviseDelivery key={record.id} record={record} changed={changed} refresh={query.refresh}/>
        {record.previous && <button type="button" className="v2-link" onClick={() => openDocument({target:{kind:'notice',itemId:record.previous!}})}>查看上一版</button>}
        {record.supersededBy && <button type="button" className="v2-link" onClick={() => openDocument({target:{kind:'notice',itemId:record.supersededBy!}})}>查看下一版</button>}
        {record.orderDeletedAt ? <span className="v2-quiet">工单已删除</span> : <button className="v2-button" onClick={() => openOrder(record)}>打开工单</button>}
        {record.sessionDeletedAt ? <span className="v2-quiet">来源会话已删除</span>
          : record.messageId && <button className="v2-link" onClick={() => openSource(record)}>定位原话</button>}</div>
    </>}
  </>
}
