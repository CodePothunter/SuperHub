import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { OrderResultNotice, ResultNoticeList } from '../core/workspace-notices.ts'
import { Markdown } from './markdown.tsx'
import type { Scoped } from './superhub-api.ts'
import {isResultNotice as notice} from './workspace-v2-response.ts'
import { segment, useV2Read, useV2Write } from './workspace-v2-api.ts'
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
  today: boolean
  goToday: () => void
  revision?: number
  workspaces?: readonly Pick<V2Workspace, 'id' | 'name' | 'color'>[]
}
export function OrderResultInbox({today, goToday, revision, workspaces}: Props) {
  const openDocument = useOpenDocument()
  const [offset,setOffset] = useState(0)
  const [history,setHistory] = useState(false)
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

export function ReviseDelivery({record, changed}: {record:OrderResultNotice; changed:()=>void}) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const [sent, setSent] = useState(false)
  const write = useV2Write(validRead)
  async function submit() {
    const result = await write.post<NoticeDetail>(path + '/' + segment(record.id) + '/revise', {text})
    if (result?.notice.id === record.id) {
      setSent(true)
      changed()
    }
  }
  if (sent) return <p role="status">已把修改要求交回原工单。</p>
  if (!record.canRevise) return null
  if (!editing) return <button type="button" className="v2-button" onClick={() => setEditing(true)}>继续修改</button>
  return <div className="v2-field">
    <label>修改要求<textarea value={text} rows={3} disabled={write.busy} onChange={event => setText(event.target.value)}
      placeholder="例如，只替换结果图，其余附件沿用上版"/></label>
    <Issue text={write.error}/>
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
      {target?.attachmentId ? <DocumentBody request={request}>{children && (item => children(item,record))}</DocumentBody>
        : <><h1 data-document-title>{record.title}</h1>{children?.(undefined,record)}<Markdown text={query.data!.text} className="v2-markdown"/></>}
      {!request.versions && record.attachments.length > (target?.attachmentId ? 1 : 0) && <div className="v2-actions">{record.attachments.map(ref =>
        <button type="button" key={ref.id} className="v2-link" aria-pressed={target?.attachmentId === ref.id}
          onClick={() => openDocument({...noticeDocument(record), target:{kind:'notice',itemId:record.id,attachmentId:ref.id,version:ref.version}})}>{ref.label}</button>)}</div>}
      <div className="v2-actions">
        <ReviseDelivery key={record.id} record={record} changed={changed}/>
        {record.previous && <button type="button" className="v2-link" onClick={() => openDocument({target:{kind:'notice',itemId:record.previous!}})}>查看上一版</button>}
        {record.supersededBy && <button type="button" className="v2-link" onClick={() => openDocument({target:{kind:'notice',itemId:record.supersededBy!}})}>查看下一版</button>}
        {record.orderDeletedAt ? <span className="v2-quiet">工单已删除</span> : <button className="v2-button" onClick={() => openOrder(record)}>打开工单</button>}
        {record.sessionDeletedAt ? <span className="v2-quiet">来源会话已删除</span>
          : record.messageId && <button className="v2-link" onClick={() => openSource(record)}>定位原话</button>}</div>
    </>}
  </>
}
