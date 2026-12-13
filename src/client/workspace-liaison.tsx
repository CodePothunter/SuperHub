import { NoticeRead } from './notice-read.tsx'
import { useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { type ChatMessage, type DiscussionResult, useChat } from './api.ts'
import type { SuperhubSurface } from '../core/workspace-product.ts'
import { DiscussionReply, RoomReceipts } from './chat.tsx'
import { Markdown } from './markdown.tsx'
import { V2Client } from './workspace-v2-api.ts'
import { Issue, readableTime, V2Dialog, V2Icon } from './workspace-v2-elements.tsx'
import { ChatAvatar, chatAvatarStyle, usePortraitArrivals } from './workspace-chat-avatar.tsx'
import { liaisonPortrait, ownerPortrait } from '../core/workspace-avatars.ts'
import { hasPublicReply, liaisonNotice } from '../core/liaison-unread.ts'
import type { ChatView } from '../dsh/chat.ts'
import { useMarkLiaisonSeen } from './workspace-liaison-unread.tsx'
import { ChatComposer, MessageInputAttachments, useChatAttachments } from './chat-attachments.tsx'
import { MessageReplyQuote, ReplyDraft, useMessageReplyDraft } from './chat-reply.tsx'
import { type OpenConnectorIssue, NoticeScheduleActions, SCHEDULE_STYLE } from './workspace-schedules.tsx'
import { NewerEdge, OlderEdge, historyEdgeStyle } from './history-edge.tsx'
import { useEdgeSentinel, usePrependAnchor } from './scroll-anchor.ts'
import { speechCursor } from '../core/paging.ts'
import { MessageByline, MessageEditor, type MessageEdit } from './workspace-conversation-actions.tsx'
import { MaterialPicker, SaveMaterialButton } from './workspace-materials.tsx'
import type { MaterialSource } from '../core/workspace-materials.ts'
import { useOpenDocument, workspaceDocument } from './workspace-document.tsx'
import { messageReplyIdentity, type MessageReply, type MessageReplySource } from '../core/message-reply.ts'

interface Links {
  openProfileImport: (id: string) => void
  openRoom?: (id: string) => void
  openWorkspace: (id: string) => void
  openDelegation?: (workspaceId: string, delegationId: string) => void
  openSession?: (workspaceId: string, sessionId: string, messageId?: string, traceId?: string) => void
  /** 「设置 → 定时安排」：定时提醒下的「在设置中查看」。 */
  openSchedules?: () => void
  openConnectorIssue?: OpenConnectorIssue
}
interface Props extends Links {
  scope: string; surface: SuperhubSurface; selectedId?: string; sessionId?: string; sessionTraceId?: string; workOrderId?: string; changed: () => void; close: () => void
  workspace?: { id: string; name: string }
  pending?: ReactNode
  trace?: string
  sourceMessage?: string
  sourceSession?: string
  currentTrace?: () => void
  presentation?: 'modal' | 'inline' | 'hidden'
}

const style = `
.wv2 .v2-liaison { flex:1; display:flex; flex-direction:column; min-height:0; }
.wv2 .v2-liaison-actions { flex:none; }
.wv2 .v2-liaison-history { flex:1; min-height:120px; overflow:auto; overscroll-behavior:contain; overflow-anchor:none; padding:2px; scrollbar-gutter:stable; }
.wv2 .v2-liaison .v2-turns { margin:3px 0 10px; }
.wv2 .v2-liaison .v2-compose { flex:none; margin:13px 0 0; }
.wv2 .v2-liaison .wr-room-receipts { display:flex; flex-wrap:wrap; gap:3px 10px; }
.wv2 .v2-liaison .wr-room-receipts button { color:var(--v-green); font-weight:650; text-align:left; min-height:34px; }
.wv2 .v2-liaison .wr-room-receipts button { display:flex; align-items:center; gap:5px; }
.wv2 .v2-liaison .wr-room-receipts small { margin-inline-end:4px; }
.wv2 .v2-liaison .v2-receipt-actions {
  display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:10px; padding-top:10px; border-top:1px solid var(--v-soft);
}
.wv2 .v2-liaison .v2-receipt-actions:empty { display:none; }
.wv2 .v2-liaison .v2-receipt-actions .v2-notice-actions { display:contents; }
.wv2 .v2-liaison .v2-receipt-actions :is(.v2-link,.v2-button) {
  min-width:0; max-width:100%; min-height:34px; padding:6px 10px; border:1px solid transparent; border-radius:9px;
  font-size:13px; line-height:1.45; gap:5px; overflow-wrap:anywhere; white-space:normal;
  background:color-mix(in srgb,var(--hub-brand) 11%,transparent); color:var(--hub-brand-text);
}
.wv2 .v2-liaison .v2-receipt-actions .v2-icon { width:16px; height:16px; flex:none; }
.wv2 .v2-liaison .v2-receipt-actions .v2-link:is(.notice-mark,.notice-stop) {
  background:transparent; border-color:var(--v-line); color:var(--v-muted); font-weight:500;
}
.wv2 .v2-liaison .v2-receipt-actions .notice-mark[data-error] { color:var(--v-alert); }
.wv2 .v2-liaison .v2-receipt-actions :is(.v2-link,.v2-button):enabled:hover {
  background:color-mix(in srgb,currentColor 15%,transparent); text-decoration:none;
}
.wv2 .v2-liaison .v2-receipt-actions .notice-stop:enabled:hover { color:var(--v-alert); }
.wv2 .v2-liaison .v2-receipt-actions :is(.notice-mark,.notice-read) { margin-inline-start:auto; }
.wv2 .v2-liaison .notice-read { display:inline-flex; align-items:center; gap:3px; color:var(--v-muted); font-size:12px; font-weight:400; }
.wv2 .v2-liaison .notice-read .v2-icon { color:var(--v-green); }
@media (max-width:700px), (pointer:coarse) {
  .wv2 .v2-liaison .v2-receipt-actions :is(.v2-link,.v2-button) { min-height:44px; }
}
.wv2 .v2-liaison .v2-notice-text { margin:0; white-space:pre-wrap; overflow-wrap:anywhere; }
.wv2 .v2-liaison .v2-notice-status { display:block; color:var(--v-muted); font-size:13px; margin-top:4px; }
.wv2 .v2-liaison .v2-conversation-receipt { display:flex; width:fit-content; max-width:100%; min-height:44px; overflow-wrap:anywhere; }
.wv2 .v2-liaison .v2-turn.settled .v2-notice-text { color:var(--v-muted); }
`

const speechId = (m: Pick<ChatMessage, 'role' | 'seq' | 'firstSeq' | 'messageId'>) => m.role + '-' + speechCursor(m)
type LiaisonSpeech = Pick<ChatMessage, 'role' | 'time' | 'text' | 'discussions' | 'workspaces' | 'profileImports' | 'inputAttachments' | 'materialTraceId' | 'replySource'>
type ChatNotice = ChatView['notices'][number]
const sourceKey = (source: MessageReplySource) => JSON.stringify(messageReplyIdentity(source))

function WorkspaceReceipts({ receipts, openWorkspace, openDelegation, openSession }: Pick<Links, 'openWorkspace' | 'openDelegation' | 'openSession'> & {
  receipts: ChatMessage['workspaces']
}) {
  return receipts?.map(({ id, name, delegationId, delegationTitle, orderStatus, workOrderDeletedAt,
    sessionId, sessionTitle, sessionTraceId, sourceMessageId, sessionDeletedAt, sessionUnavailable }) => {
    if (delegationId && workOrderDeletedAt) {
      return <small key={id + '/' + delegationId} className="v2-notice-status">{delegationTitle && delegationTitle + ' · '}工单已删除</small>
    }
    if (delegationId && openDelegation) {
      return <button type="button" key={id + '/' + delegationId} className="v2-link" onClick={() => openDelegation(id, delegationId)}>
        <V2Icon name="file"/>{delegationTitle ? '打开工单「' + delegationTitle + '」' : '打开工单'}
        {orderStatus && (orderStatus === 'closed' ? ' · 已关闭' : ' · 已完成')}</button>
    }
    if (sessionId) {
      const key = [id, sessionId, sessionTraceId, sourceMessageId].join('/')
      if (sessionDeletedAt || sessionUnavailable) return <small key={key} className="v2-notice-status">
        {sessionTitle && '「' + sessionTitle + '」 · '}{sessionDeletedAt ? '对话已删除' : '对话已不可用'}</small>
      if (openSession) return <button type="button" key={key} className="v2-link v2-conversation-receipt"
        onClick={() => openSession(id, sessionId, sourceMessageId, sessionTraceId)}>
        <V2Icon name="chat"/>{sessionTitle ? '打开对话「' + sessionTitle + '」' : '打开对话'}</button>
    }
    return <button type="button" key={id} className="v2-link" onClick={() => openWorkspace(id)}><V2Icon name="work"/>打开工作区「{name}」</button>
  })
}

function WorkspaceReceiptDocuments({receipts}: {receipts:ChatMessage['workspaces']}) {
  const openDocument = useOpenDocument()
  return receipts?.flatMap(receipt => (receipt.documents ?? []).map(file =>
    <button type="button" className="v2-link v2-attachment"
      key={JSON.stringify([receipt.id,receipt.delegationId,file.sessionId,file.messageId,file.attachment.id,file.attachment.version])}
      onClick={event => openDocument(workspaceDocument(receipt.id,{...file,orderId:receipt.delegationId},
        receipt.delegationTitle ?? receipt.sessionTitle ?? receipt.name,!!receipt.delegationId),event.currentTarget)}>
      <V2Icon name="file"/>{file.attachment.label}</button>))
}

/** A reminder the liaison sends on its own (an order completed, waits for the owner, or stopped short), as one of its turns. */
function NoticeActions({ notice, openRoom, openDelegation, openSchedules, openConnectorIssue }: Pick<Links, 'openRoom' | 'openDelegation' | 'openSchedules' | 'openConnectorIssue'> & { notice: ChatNotice }) {
  return <>
    {notice.order?.orderDeletedAt ? <small className="v2-notice-status">工单已删除</small>
      : notice.order && openDelegation && <button type="button" className="v2-link" onClick={() => openDelegation(notice.order!.workspaceId, notice.order!.orderId)}><V2Icon name="file"/>打开工单</button>}
    {notice.roomId && openRoom && <button type="button" className="v2-link" onClick={() => openRoom(notice.roomId!)}><V2Icon name="chat"/>打开讨论</button>}
    {notice.schedule && <NoticeScheduleActions schedule={notice.schedule} status={notice.status} openSchedules={openSchedules} openConnectorIssue={openConnectorIssue}/>}
  </>
}

function LiaisonTurn({ message, result, notice, onRead, id, scope, sessionId, material, editMessage, replyMessage, locate, highlighted, quoteUnavailable, jumping,
  sending, editor, openProfileImport, openRoom, openWorkspace, openDelegation, openSession, openSchedules, openConnectorIssue }: Links & {
  id?: string; scope: string; sessionId?: string; message: LiaisonSpeech; result?: DiscussionResult; notice?: ChatNotice; onRead: () => void; editMessage?: () => void; editor?: ReactNode
  material?: MaterialSource; replyMessage?: () => void; locate: (source: MessageReplySource) => void; highlighted?: boolean; quoteUnavailable?: boolean; jumping?: boolean; sending?: boolean
}) {
  const mine = message.role === 'you'
  const projectedReply = message.replySource
  const at = new Date(message.time).toISOString()
  return <li data-message-id={id} className={'v2-turn' + (mine ? ' mine' : '') + (notice?.done ? ' settled' : '') + (highlighted ? ' v2-source-turn' : '')} tabIndex={-1}>
    <ChatAvatar portrait={mine ? ownerPortrait : liaisonPortrait}/>
    <div className="v2-message"><MessageByline edit={editMessage} reply={replyMessage} disabled={sending}>
      <strong>{mine ? '我' : '接口人'}</strong><time dateTime={at}>{readableTime(at)}</time></MessageByline>
      {editor ?? <div className="v2-bubble">
        {projectedReply && <MessageReplyQuote reply={projectedReply} locate={() => locate(projectedReply.source)} unavailable={quoteUnavailable} jumping={jumping}/>}
        {notice && <>
          <p className="v2-notice-text">{notice.text}</p>
          {notice.schedule?.summary && <Markdown text={notice.schedule.summary} className="v2-markdown"/>}
          {notice.status && <small className="v2-notice-status">{notice.status}</small>}
        </>}
        {result && <DiscussionReply result={result} open={openRoom} className="v2-markdown"/>}
        {message.text && <Markdown text={message.text} className="v2-markdown"/>}
        <MessageInputAttachments scope={scope} target={sessionId ? {sessionId} : undefined} attachments={message.inputAttachments}/>
        <RoomReceipts discussions={message.discussions} open={openRoom}/>
        <div className="v2-receipt-actions">
          {notice && <NoticeActions notice={notice} openRoom={openRoom} openDelegation={openDelegation} openSchedules={openSchedules} openConnectorIssue={openConnectorIssue}/>}
          <WorkspaceReceipts receipts={message.workspaces ?? notice?.schedule?.workspaces} openWorkspace={openWorkspace} openDelegation={openDelegation} openSession={openSession}/>
          <WorkspaceReceiptDocuments receipts={message.workspaces}/>
          {(message.profileImports ?? notice?.schedule?.profileImports)?.map(({importId}) => <button type="button" key={importId} className="v2-link" onClick={() => openProfileImport(importId)}><V2Icon name="book"/>核对资料</button>)}
          {notice && <NoticeRead scope={scope} notice={notice} onRead={onRead}/>}
        </div>
        {material && <SaveMaterialButton source={material}/>}
      </div>}
    </div>
  </li>
}

export function WorkspaceLiaison({ scope, close, openProfileImport, openRoom, openWorkspace, openDelegation, openSession, openSchedules, openConnectorIssue, workspace, surface, selectedId, sessionId, sessionTraceId, workOrderId, changed, pending, trace, sourceMessage, sourceSession, currentTrace, presentation }: Props) {
  const { revoke } = useContext(V2Client)
  const following = useRef(!sourceMessage)
  const chat = useChat(changed, scope, revoke, () => following.current, {trace, message:sourceMessage, sessionId:sourceSession})
  const { activeTraceId, sessionId: chatSessionId } = chat
  const historical = !!chat.traceId && !!activeTraceId && chat.traceId !== activeTraceId
  const [revision, setRevision] = useState<{rowId: string; message: LiaisonSpeech; sessionId: string; edit: MessageEdit}>()
  const activeEdit = revision?.sessionId === chatSessionId ? revision : undefined
  const [savedMessage, setSavedMessage] = useState<string>()
  const key = 'superhub-v2:draft:' + scope + ':liaison:' + (['people','calendar'].includes(surface) ? surface + ':' + (selectedId ?? '') : workspace?.id ?? '')
  const [draft, setDraft] = useState(() => { try { return sessionStorage.getItem(key) ?? '' } catch { return '' } })
  const latestDraft = useRef(draft)
  latestDraft.current = draft
  const destination = JSON.stringify([key, sessionId, sessionTraceId, workOrderId, chat.sessionId])
  const replyDestination = chatSessionId ? JSON.stringify([destination, chat.traceId]) : undefined
  const composer = useRef<HTMLTextAreaElement>(null)
  const reply = useMessageReplyDraft(key, replyDestination, composer)
  const files = useChatAttachments(scope, chat.sessionId ? {sessionId:chat.sessionId} : undefined, destination, revoke)
  const openDestination = useRef<string | undefined>(destination)
  useLayoutEffect(() => {
    openDestination.current = destination
    return () => { openDestination.current = undefined }
  }, [destination])
  const [sending, setSending] = useState(false)
  const [delivered, setDelivered] = useState(false)
  const active = useRef(false)
  const history = useRef<HTMLDivElement>(null)
  const openReplyDestination = useRef(replyDestination)
  useLayoutEffect(() => { openReplyDestination.current = replyDestination; return () => { openReplyDestination.current = undefined } }, [replyDestination])
  const [jumping, setJumping] = useState(false)
  const [focusedQuote, setFocusedQuote] = useState<{destination: string; id: string}>()
  const [jumpTarget, setJumpTarget] = useState<{destination: string; original: MessageReplySource}>()
  const [missingQuote, setMissingQuote] = useState<{destination: string; key: string}>()
  const [jumpIssue, setJumpIssue] = useState<{destination: string; text: string}>()
  const messages = chat.messages.filter(hasPublicReply)
  const live = chat.live
  const livePublic = live && hasPublicReply(live)
  const liveId = live?.firstSeq !== undefined ? 'liaison-' + live.firstSeq : undefined
  // Reminders and discussion results interleave by time: only those inside the loaded range show, the rest come with their page.
  const loaded = chat.confirmedMessages
  const inRange = (at: number) => (!chat.hasOlder || !loaded.length || at >= loaded[0]!.time) && (!chat.hasNewer || !loaded.length || at <= loaded.at(-1)!.time)
  const results = (chat.discussionResults ?? []).filter(result => inRange(Date.parse(result.at)))
  const oldestUnread = chat.notices.find(notice => notice.oldestUnread && liaisonNotice(notice))
  const notices = chat.notices.filter(notice => liaisonNotice(notice) && inRange(Date.parse(notice.at)))
  const confirmed = new Set(loaded.map(speechId))
  const feed: { id: string | undefined; message: LiaisonSpeech; editableId?: string; materialId?: string;
    result?: DiscussionResult; notice?: ChatNotice; original?: MessageReply }[] = messages.map(message => {
      const id = speechId(message), originalTrace = message.materialTraceId ?? chat.traceId
      const published = confirmed.has(id)
      return {id, message, ...(message.role === 'you' && message.canEdit && {editableId:speechCursor(message)}),
        ...(message.text.trim() && published && {materialId:speechCursor(message)}),
        ...(chatSessionId && originalTrace && published && {original: {
          source:{kind:'liaison', id:speechCursor(message), trace:originalTrace, sessionId:chatSessionId}, author:message.role === 'you' ? '我' : '接口人',
          text:message.text.trim() || [...message.inputAttachments?.map(file => file.name) ?? [],
            ...message.workspaces?.map(link => link.delegationTitle ?? link.sessionTitle ?? link.name) ?? [],
            ...message.discussions?.map(link => link.title) ?? []].join('、') || '查看原消息', at:new Date(message.time).toISOString(),
        }}),
      }
    })
  for (const result of results) feed.push({ id: result.id, result, message: { role: 'liaison', text: '', time: Date.parse(result.at) },
    original: {source:{kind:'discussion', id:result.id}, author:'接口人', text:result.text || result.title, at:result.at} })
  for (const notice of notices) feed.push({ id: 'notice-' + notice.key, notice, message: { role: 'liaison', text: '', time: Date.parse(notice.at) },
    original: {source:{kind:'schedule', id:notice.key}, author:'接口人', text:notice.text, at:notice.at} })
  if (live && livePublic && !chat.hasNewer) feed.push({ id: liveId, message: { ...live, role: 'liaison', time: live.firstSpokenAt ?? live.since } })
  if (activeEdit && !feed.some(row => row.id === activeEdit.rowId)) feed.push({id:activeEdit.rowId, message:activeEdit.message})
  feed.sort((a, b) => a.message.time - b.message.time)
  const timeline = chat.confirmedMessages.filter(hasPublicReply)
    .map(m => ({id:speechId(m), at:m.time}))
  for (const result of results) timeline.push({ id: result.id, at: Date.parse(result.at) })
  for (const notice of notices) timeline.push({ id: 'notice-' + notice.key, at: Date.parse(notice.at) })
  if (liveId && livePublic) timeline.push({id:liveId, at:live!.firstSpokenAt ?? live!.since})
  usePortraitArrivals(history, JSON.stringify([chat.sessionId, chat.traceId]), historical ? undefined : timeline, chat.observedAt)
  // Older pages load as the top comes near; the first visible message stays where it was.
  const scroller = useCallback(() => history.current, [])
  const top = useRef<HTMLDivElement>(null), bottom = useRef<HTMLDivElement>(null)
  const capture = usePrependAnchor(scroller, history, loaded[0] && speechId(loaded[0]))
  const loadOlder = () => void chat.loadOlder(capture)
  // A page appended below while catching up is read where it is, not followed to its end.
  const appending = useRef(false)
  const loadNewer = () => void chat.loadNewer(() => { appending.current = true })
  useEdgeSentinel(top, scroller, 'top', chat.hasOlder && !chat.loadingOlder && !chat.olderError && !jumping, loadOlder, loaded.length)
  useEdgeSentinel(bottom, scroller, 'bottom', chat.hasNewer && !chat.loadingNewer && !chat.newerError && !jumping, loadNewer, loaded.length)
  useLayoutEffect(() => {
    const element = history.current
    const skip = appending.current || chat.hasNewer
    appending.current = false
    if (element && following.current && !activeEdit && !skip && !jumping) element.scrollTop = element.scrollHeight
  }, [chat.traceId, messages.length, messages.at(-1)?.seq, results.length, results.at(-1)?.id, notices.length, notices.at(-1)?.key, live?.text, live?.discussions?.length, live?.workspaces?.length, live?.profileImports?.length])
  const source = savedMessage ?? sourceMessage
  const sourceRow = source && messages.find(message => speechCursor(message) === source)
  const anchored = sourceRow ? speechId(sourceRow) : undefined
  function focusMessage(id: string) {
    const node = Array.from(history.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? []).find(el => el.dataset.messageId === id)
    node?.focus({preventScroll:true})
    node?.scrollIntoView({block:'center'})
  }
  useLayoutEffect(() => { if (anchored) focusMessage(anchored) }, [anchored])
  const rowFor = (source: MessageReplySource) => {
    const key = sourceKey(source)
    return feed.find(row => row.original && sourceKey(row.original.source) === key)?.id
  }
  const arrivedQuote = jumpTarget?.destination === replyDestination && jumpTarget ? rowFor(jumpTarget.original) : undefined
  useLayoutEffect(() => {
    if (!replyDestination || !jumpTarget || jumpTarget.destination !== replyDestination) return
    if (arrivedQuote) {
      setFocusedQuote({destination:replyDestination, id:arrivedQuote})
      focusMessage(arrivedQuote)
    } else setMissingQuote({destination:replyDestination, key:sourceKey(jumpTarget.original)})
    setJumpTarget(undefined)
  }, [arrivedQuote, jumpTarget, replyDestination])
  async function locate(original: MessageReplySource) {
    if (!replyDestination || jumping) return
    following.current = false
    setJumpIssue(undefined)
    const row = rowFor(original)
    if (row) {
      setFocusedQuote({destination:replyDestination, id:row})
      focusMessage(row)
      return
    }
    setJumping(true)
    try {
      const found = await chat.jumpTo(original)
      if (openReplyDestination.current !== replyDestination) return
      if (found) setJumpTarget({destination:replyDestination, original})
      else if (found === false) setMissingQuote({destination:replyDestination, key:sourceKey(original)})
    } catch (error) {
      if (openReplyDestination.current === replyDestination) setJumpIssue({destination:replyDestination, text:(error as Error).message})
    } finally { setJumping(false) }
  }
  // What the owner sees here is read: on opening, and whenever the newest message (or a reminder) changes.
  // A reply still being written is not counted as unread, so it is marked when it lands.
  useMarkLiaisonSeen(historical || presentation === 'hidden' ? undefined : chat.observedAt,
    feed.filter(row => !live || row.id !== liveId).map(row => row.id + (row.notice?.done ? '!' : '')).join('|'))

  function edit(value: string) {
    setDraft(value)
    setDelivered(false)
    try { if (value) sessionStorage.setItem(key, value); else sessionStorage.removeItem(key) } catch { /* The draft remains in this window. */ }
  }
  async function send() {
    if (active.current || activeEdit || historical || !chatSessionId || !files.canSend(draft) || reply.stale || reply.unresolved) return
    const sentReply = reply.value
    active.current = true
    setSending(true)
    setDelivered(false)
    following.current = true
    if (chat.hasNewer) void chat.toLatest()
    try {
      if (await chat.say(draft, 'auto', {surface, ...(selectedId && {selectedId}),
        ...(surface === 'workspace' && sessionId && {sessionId, ...(sessionTraceId && {sessionTraceId}), ...(workOrderId && {workOrderId})})}, files.ready, chat.traceId, sentReply)) {
        reply.sent(sentReply)
        if (openDestination.current !== destination) {
          try { if (sessionStorage.getItem(key) === draft) sessionStorage.removeItem(key) } catch { /* Optional in embedded hosts. */ }
          return
        }
        if (draft && latestDraft.current.startsWith(draft)) edit(latestDraft.current.slice(draft.length).trimStart())
        files.sent()
        setDelivered(true)
      }
    } finally {
      active.current = false
      setSending(false)
    }
  }

  return <V2Dialog title="接口人" meta={workspace?.name} close={close} size="wide" presentation={presentation}>
    <style>{style + chatAvatarStyle + SCHEDULE_STYLE + historyEdgeStyle}</style><div className="v2-liaison">
      {oldestUnread && !historical && <div className="v2-liaison-actions">
        <button type="button" className="v2-link" disabled={jumping}
          onClick={() => void locate({kind:'schedule', id:oldestUnread.key})}>定位最早未读提醒</button>
      </div>}
      {pending && !historical && <div className="v2-liaison-actions">{pending}</div>}
      {historical && <div className="v2-source-status">编辑前的对话 {currentTrace && <button type="button" className="v2-link" onClick={currentTrace}>返回当前对话</button>}</div>}
      <div className="v2-liaison-history" ref={history} onScroll={event => {
        const el = event.currentTarget
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
      }}>
        <OlderEdge edge={top} hasOlder={chat.hasOlder} loading={chat.loadingOlder} error={chat.olderError} count={loaded.length} load={loadOlder}/>
        {feed.length > 0 && <ol className="v2-turns" aria-label="接口人对话">
          {feed.map(({ id, message, editableId, materialId, result, notice, original }) => {
            const editing = activeEdit?.rowId === id ? activeEdit : undefined
            return <LiaisonTurn key={id ?? 'liaison-live'} id={id} scope={scope} sessionId={chatSessionId} message={message} result={result} notice={notice} onRead={chat.refresh}
              locate={source => void locate(source)} jumping={jumping} sending={sending}
              highlighted={!!focusedQuote && focusedQuote.destination === replyDestination && focusedQuote.id === id}
              quoteUnavailable={message.replySource && missingQuote?.destination === replyDestination && missingQuote?.key === sourceKey(message.replySource.source)}
              replyMessage={original && chat.traceId && replyDestination && !activeEdit && !historical ? () => reply.choose(original) : undefined}
              material={chatSessionId && chat.traceId && materialId ? {kind:'liaison',sessionId:chatSessionId,traceId:message.materialTraceId ?? chat.traceId,messageId:materialId} : undefined}
              editMessage={!activeEdit && !historical && !sending && editableId && id && activeTraceId && chatSessionId ? () => {
                following.current = false
                setRevision({rowId:id, message, sessionId:chatSessionId,
                  edit:{id:editableId, text:message.text, traceId:activeTraceId, attachments:message.inputAttachments}})
              } : undefined}
              editor={editing && <MessageEditor base="/chat" sessionId={editing.sessionId} edit={editing.edit}
                maxLength={40_000} close={() => setRevision(undefined)} saved={receipt => {
                  setRevision(undefined)
                  if ((trace || sourceMessage) && currentTrace) currentTrace()
                  else { following.current = true; setSavedMessage(receipt.messageId); void chat.toLatest() }
                }}/>}
              openProfileImport={openProfileImport} openRoom={openRoom} openWorkspace={openWorkspace} openDelegation={openDelegation}
              openSession={openSession} openSchedules={openSchedules} openConnectorIssue={openConnectorIssue}/>
          })}
        </ol>}
        <NewerEdge edge={bottom} hasNewer={chat.hasNewer} loading={chat.loadingNewer} error={chat.newerError} load={loadNewer}
          latest={() => { following.current = true; void chat.toLatest() }}/>
      </div>
      <Issue text={jumpIssue?.destination === replyDestination ? jumpIssue?.text : undefined}/>
      {historical && <Issue text={chat.error} retry={chat.refresh}/>}
      {!historical && <form className="v2-compose" onSubmit={event => { event.preventDefault(); void send() }}>
        <ChatComposer draft={files} text={draft} sending={sending} disabled={!chatSessionId || !!activeEdit}
          submitBlocked={reply.stale || reply.unresolved} reply={<ReplyDraft reply={reply.value} stale={reply.stale} cancel={reply.cancel} sending={sending}/>}
          accessory={chatSessionId && <MaterialPicker key={chatSessionId + '/' + (chat.traceId ?? '')} target={{sessionId:chatSessionId}}
            add={files.addReferences} disabled={sending || !!activeEdit}/>}
          status={chat.busy ? '正在等待接口人回复…' : delivered && !draft && !files.items.length ? '已送达接口人' : !chat.sessionId && !chat.error ? '正在连接接口人…' : ''}>
          <textarea ref={composer} rows={1} aria-label="对接口人说" maxLength={40_000} value={draft} disabled={!chatSessionId || !!activeEdit} placeholder="你想交办什么事？" onChange={event => edit(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              if (event.key === 'Escape' && !sending && (reply.value || reply.stale)) {
                event.preventDefault(); reply.cancel()
              } else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit() }
            }}/>
        </ChatComposer>
        <Issue text={chat.error} retry={chat.refresh}/>
      </form>}
    </div>
  </V2Dialog>
}
