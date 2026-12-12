import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { type V2Attachment, type WorkOrderOutput } from '../core/workspace-v2.ts'
import { chiefApiBase } from './api.ts'
import { Markdown } from './markdown.tsx'
import { attachmentResource } from './workspace-output-source.ts'
import { resourceQuery, scopedResource, segment, useV2Read, V2Client, V2_ROOT } from './workspace-v2-api.ts'
import { Issue, readableTime, V2Dialog, V2Icon } from './workspace-v2-elements.tsx'
import { isAttachmentView, isSessionView } from './workspace-v2-response.ts'
import { type OrderResultNotice } from '../core/workspace-notices.ts'
import { captureAnchor, restoreAnchor, scrollParent, type ScrollAnchor } from './scroll-anchor.ts'

interface FileTarget { attachmentId: string; version?: string }
interface WorkspaceTarget extends FileTarget {
  kind: 'workspace'; workspaceId: string; sessionId: string; messageId: string
  traceId?: string; orderId?: string; retained?: boolean; viaOrder?: boolean
}
interface ItemTarget extends FileTarget { kind: 'history' | 'person' | 'saved' | 'evidence'; itemId: string }
interface NoticeTarget { kind: 'notice'; itemId: string; version?: string; attachmentId?: string }
export type DocumentTarget = WorkspaceTarget | ItemTarget | NoticeTarget
export type DocumentSource =
  | {kind:'workspace'; workspaceId: string; sessionId: string; messageId: string; traceId?: string; orderId?: string}
  | {kind:'liaison'; sessionId: string; messageId: string; traceId: string}
export interface DocumentRequest {
  showChanges?: boolean
  target: DocumentTarget
  label?: string
  context?: string
  source?: DocumentSource
  sourceDeleted?: boolean
  versions?: {request: DocumentRequest; label: string}[]
}
type OpenDocument = (request: DocumentRequest, trigger?: HTMLElement) => void
export const WorkspaceDocumentNavigation = createContext<OpenDocument>(() => {})
export const useOpenDocument = () => useContext(WorkspaceDocumentNavigation)

export function workspaceDocument(workspaceId: string, row: WorkOrderOutput, context?: string, viaOrder?: boolean): DocumentRequest {
  const {sessionId, messageId, traceId, orderId, sessionDeletedAt, attachment} = row
  return {
    target:{kind:'workspace', workspaceId, sessionId, messageId, traceId, orderId, retained:!!(sessionDeletedAt && orderId && attachment.version),
      attachmentId:attachment.id, version:attachment.version, viaOrder:!!(viaOrder && orderId && attachment.version)},
    label:attachment.label, context, sourceDeleted:!!sessionDeletedAt,
  }
}

export function outputDocument(workspaceId: string, row: WorkOrderOutput, versions: (WorkOrderOutput & {at: string})[],
  context: string, orderTitle: (id: string) => string | undefined): DocumentRequest {
  const request = workspaceDocument(workspaceId, row, context)
  if (versions.length < 2) return request
  return {...request, versions:versions.map((item, index) => ({
    request:workspaceDocument(workspaceId, item, context),
    label:[index === 0 ? '最近交付' : '较早交付 ' + (versions.length - index), readableTime(item.at),
      item.orderId && orderTitle(item.orderId)].filter(Boolean).join(' · '),
  }))}
}

export function noticeDocument(row: OrderResultNotice): DocumentRequest {
  const request: DocumentRequest = {
    target:{kind:'notice', itemId:row.id, version:row.version}, label:row.title,
    context:row.workspaceName + ' · ' + row.orderTitle, sourceDeleted:!!row.sessionDeletedAt,
    source: row.messageId && !row.sessionDeletedAt ? {
      kind:'workspace', workspaceId:row.workspaceId, sessionId:row.sessionId, messageId:row.messageId,
      traceId:row.traceId, orderId:row.orderId,
    } : undefined,
  }
  const files = row.attachments.map(ref => ({
    request:{...request, target:{kind:'notice' as const,itemId:row.id,attachmentId:ref.id,version:ref.version}, label:ref.label},
    label:ref.label,
  }))
  return files[0] ? {...files[0].request, versions:files.length > 1 ? files : undefined} : request
}

const documentIds = ['workspaceId','sessionId','messageId','traceId','orderId','attachmentId','itemId','version'] as const
const safeId = (value: string | null | undefined): value is string => !!value && value.length <= 512
  && value !== '.' && value !== '..' && !/[\/\\?#\u0000-\u0020\u007f]/.test(value)

export function documentHash(scope: string, target: DocumentTarget) {
  const params = new URLSearchParams({scope, view:'document', kind:target.kind})
  for (const key of documentIds) {
    const field = (target as Partial<Record<typeof documentIds[number], string>>)[key]
    if (field) params.set(key, field)
  }
  if (target.kind === 'workspace' && target.retained) params.set('retained', '1')
  if (target.kind === 'workspace' && target.viaOrder) params.set('viaOrder', '1')
  return '#v2?' + params
}

export function readDocumentHash(scope: string, hash: string): DocumentTarget | undefined {
  if (!hash.startsWith('#v2?')) return
  const params = new URLSearchParams(hash.slice(4))
  if (params.get('scope') !== scope || params.get('view') !== 'document') return
  const id = (key: typeof documentIds[number]) => params.get(key) ?? undefined
  if (documentIds.some(key => params.has(key) && !safeId(id(key)))) return
  const kind = params.get('kind')
  const version = id('version'), attachmentId = id('attachmentId')
  if (kind === 'workspace') {
    const workspaceId = id('workspaceId'), sessionId = id('sessionId'), messageId = id('messageId')
    const orderId = id('orderId'), traceId = id('traceId')
    const retained = params.get('retained') === '1'
    const viaOrder = params.get('viaOrder') === '1'
    if (workspaceId && sessionId && messageId && attachmentId && (!(retained || viaOrder) || orderId && version)) {
      return {kind, workspaceId, sessionId, messageId, attachmentId, orderId, traceId, version, retained, viaOrder}
    }
    return
  }
  const itemId = id('itemId')
  if (!itemId) return
  if (kind === 'notice') return {kind, itemId, attachmentId, version}
  if ((kind === 'history' || kind === 'person' || kind === 'saved' || kind === 'evidence') && attachmentId) {
    return {kind, itemId, attachmentId, version}
  }
}

export function documentResource(target: DocumentTarget) {
  if (target.kind === 'workspace') {
    return attachmentResource(V2_ROOT + '/' + segment(target.workspaceId), {
      sessionId:target.sessionId, messageId:target.messageId, traceId:target.traceId, orderId:target.orderId,
      attachment:{id:target.attachmentId,label:'',version:target.version},
    }, target.retained || target.viaOrder)
  }
  const base = (target.kind === 'saved' ? '/v2/library' : target.kind === 'notice' || target.kind === 'evidence' ? '/v2/notices'
    : target.kind === 'person' ? '/v2/people' : '/v2/history') + '/' + segment(target.itemId)
  if (!target.attachmentId) return base
  const file = target.kind === 'saved' ? base + '/document' : base + '/attachments/' + segment(target.attachmentId)
  return target.version ? resourceQuery(file, new URLSearchParams({version:target.version})) : file
}

export function requestSource(request: DocumentRequest): DocumentSource | undefined {
  if (request.sourceDeleted) return
  if (request.source) return request.source
  const target = request.target
  if (target.kind === 'workspace' && !target.retained) {
    return {kind:'workspace', workspaceId:target.workspaceId, sessionId:target.sessionId, messageId:target.messageId,
      traceId:target.traceId, orderId:target.orderId}
  }
}

export function sameDocumentTarget(first: DocumentTarget, second: DocumentTarget) {
  return documentHash('',first) === documentHash('',second)
}

interface Origin {
  hash: string; request: DocumentRequest; kind?: 'conversation' | 'liaison'
  trigger?: HTMLElement; position: ReadingPosition
}
interface ReadingPosition {
  scroll: {node: HTMLElement; top: number; left: number}[]
  conversation?: {container: HTMLElement; rows: HTMLElement; anchor: ScrollAnchor}
}

/** Preserve the visible message when the conversation reflows while reading a document. */
function readingPosition(trigger: HTMLElement | undefined, page: HTMLElement | null): ReadingPosition {
  const nodes = new Set<HTMLElement>()
  if (page) nodes.add(page)
  for (let node = trigger?.parentElement; node && !node.matches('.wv2'); node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth) nodes.add(node)
  }
  const rows = trigger?.closest<HTMLElement>('.v2-liaison-history,.v2-chat-history')
  const container = rows && scrollParent(rows)
  const anchor = container && captureAnchor(container, rows)
  return {scroll:[...nodes].map(node => ({node,top:node.scrollTop,left:node.scrollLeft})),
    conversation:container && anchor ? {container,rows,anchor} : undefined}
}

const LOCATION_KEY = 'chiefDocumentParent'
export const DOCUMENT_COMPARE_MIN = 1120

/** Keep the originating view mounted so things such as filters, uploads, folds and draft editors survive a read. */
export function useDocumentNavigation(scope: string, page: RefObject<HTMLElement | null>) {
  const [request, setRequest] = useState<DocumentRequest | undefined>(() => {
    const target = readDocumentHash(scope, location.hash)
    return target ? {target} : undefined
  })
  const current = useRef<DocumentRequest | undefined>(request)
  const origin = useRef<Origin>(undefined)
  const restore = useRef<Origin>(undefined)
  const [compare, setCompare] = useState(false)
  const [wide, setWide] = useState(false)
  const frame = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = frame.current
    if (!el) return
    const measure = () => setWide(el.clientWidth >= DOCUMENT_COMPARE_MIN)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const set = useCallback((next: DocumentRequest | undefined) => {
    current.current = next
    setRequest(next)
  }, [])
  function open(next: DocumentRequest, kind?: Origin['kind'], trigger?: HTMLElement) {
    const hash = documentHash(scope,next.target)
    if (!readDocumentHash(scope,hash)) return
    if (current.current) {
      history.replaceState(history.state, '', hash)
      if (origin.current) origin.current.request = next
      set(next)
      return
    }
    const from = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : undefined)
    origin.current = {hash:location.hash, kind, request:next, trigger:from, position:readingPosition(from,page.current)}
    history.pushState({...history.state,[LOCATION_KEY]:{scope, hash:location.hash}}, '', hash)
    setCompare(false)
    set(next)
  }
  const follow = useCallback(() => {
    const target = readDocumentHash(scope,location.hash)
    if (target) {
      if (current.current && sameDocumentTarget(current.current.target,target)) return true
      const parent = origin.current
      set(parent && sameDocumentTarget(parent.request.target,target) ? parent.request : {target})
      return true
    }
    const parent = origin.current
    if (current.current) {
      set(undefined)
      setCompare(false)
      if (parent?.hash === location.hash) restore.current = parent
    }
    if (parent?.hash === location.hash) return true
    origin.current = undefined
    return false
  }, [scope,set])
  const abandon = useCallback(() => {
    if (current.current) set(undefined)
    origin.current = undefined
    restore.current = undefined
    setCompare(false)
  }, [set])
  function back(fallback: () => void) {
    const parent = history.state?.[LOCATION_KEY]
    if (parent?.scope === scope && typeof parent.hash === 'string') history.back()
    else fallback()
  }
  useLayoutEffect(() => {
    if (request || !restore.current) return
    const {trigger,position} = restore.current
    restore.current = undefined
    for (const {node,top,left} of position.scroll) {
      if (!node.isConnected) continue
      node.scrollTop = top
      node.scrollLeft = left
    }
    const conversation = position.conversation
    if (conversation?.container.isConnected && conversation.rows.isConnected) {
      restoreAnchor(conversation.container,conversation.rows,conversation.anchor)
    }
    trigger?.focus({preventScroll:true})
    if (document.activeElement !== trigger) {
      const fallback = page.current?.querySelector<HTMLElement>('[data-document-return]')
        ?? page.current?.querySelector<HTMLElement>('[data-conversation-title]')
        ?? page.current?.querySelector<HTMLElement>('[data-page-title]')
      fallback?.focus({preventScroll:true})
    }
  }, [request, page])
  const originKind = origin.current?.kind
  const canCompare = !!request && wide && (!!originKind || requestSource(request)?.kind === 'workspace')
  const comparing = canCompare && compare
  useLayoutEffect(() => {
    if (!comparing) return
    const trigger = origin.current?.trigger
    if (trigger) trigger.scrollIntoView({block:'center',inline:'nearest'})
  }, [comparing])
  return {request, frame, open, follow, abandon, back, canCompare, comparing, originKind,
    toggleComparison:() => setCompare(value => !value)}
}

/** Render static HTML with an opaque origin and a closed content policy. */
function staticPreview(content: string) {
  const template = document.createElement('template')
  template.innerHTML = content
  template.content.querySelectorAll('meta,base,script,noscript,template,iframe,frame,object,embed,link,svg,math').forEach(node => node.remove())
  template.content.querySelectorAll('[href],[action],[formaction]').forEach(node => {
    node.removeAttribute('href'); node.removeAttribute('action'); node.removeAttribute('formaction')
  })
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">' + template.innerHTML
}

interface ImageSource { url: string; alt: string }

function DocumentImage({image, zoom}: {image:ImageSource; zoom:(image:ImageSource)=>void}) {
  const [failed,setFailed] = useState(false)
  if (failed) return <span className="v2-document-missing-image">{image.alt} · 配图暂不可读</span>
  return <button type="button" className="v2-document-image" aria-label={`放大图片：${image.alt}`} onClick={() => zoom(image)}>
    <img src={image.url} alt={image.alt} loading="lazy" decoding="async" onError={() => setFailed(true)}/></button>
}

function ImageZoom({image, close}: {image: ImageSource; close:()=>void}) {
  const [actual,setActual] = useState(false)
  return <V2Dialog title={image.alt} close={close} size="image">
    <div className="v2-document-zoom-actions"><button className="v2-link" type="button" aria-pressed={actual}
      onClick={() => setActual(value => !value)}>{actual ? '适应窗口' : '实际大小'}</button></div>
    <div className="v2-document-zoom-content" tabIndex={0} aria-label={image.alt + '，可滚动查看'} data-actual={actual}>
      <img src={image.url} alt={image.alt}/></div>
  </V2Dialog>
}

export function DocumentContent({item, resource}: {item: V2Attachment; resource?: string}) {
  const {scope} = useContext(V2Client)
  const [zoom,setZoom] = useState<ImageSource>()
  if (item.format === 'text') return <pre className="v2-file">{item.content}</pre>
  if (item.format === 'html') return <iframe sandbox="" referrerPolicy="no-referrer" className="v2-document-html"
    title={item.label} srcDoc={staticPreview(item.content)}/>
  const assets = new Map(item.media?.map(media => [media.href, media.id]))
  return <>
    <Markdown text={item.content} className="v2-markdown" image={(href, alt) => {
      const asset = assets.get(href)
      const label = alt || '文档配图'
      if (!asset || !resource || !item.version || typeof document === 'undefined') return /^https?:/i.test(href) ? undefined
        : <span className="v2-document-missing-image">［图：{label}］ 此版本未保存配图</span>
      const url = chiefApiBase(document.baseURI) + scopedResource(scope,resourceQuery(resource,new URLSearchParams({asset, version:item.version})))
      return <DocumentImage key={url} image={{url,alt:label}} zoom={setZoom}/>
    }}/>
    {zoom && <ImageZoom image={zoom} close={() => setZoom(undefined)}/>}
  </>
}

export function SourceComparison({source, open}: {source: Extract<DocumentSource,{kind:'workspace'}>; open:()=>void}) {
  const {workspaceId,sessionId,traceId,messageId} = source
  const params = new URLSearchParams({around:messageId,limit:'12'})
  if (traceId) params.set('trace',traceId)
  const path = resourceQuery(V2_ROOT + '/' + segment(workspaceId) + '/sessions/' + segment(sessionId),params)
  const query = useV2Read(path,isSessionView)
  const message = query.data?.messages.find(message => message.id === messageId)
  return <aside className="v2-document-comparison" aria-label="对照原话">
    <h2>来源原话</h2>
    <Issue text={query.error} retry={query.refresh}/>
    {!query.error && !query.data ? <p role="status">正在读取原话…</p> : query.data && !message ? <p>这条原话当前不可读。</p> : null}
    {message && <><h3>{query.data?.session.title}</h3><p className="v2-quiet">{message.author} · {readableTime(message.at)}</p>
      <Markdown text={message.text} className="v2-markdown"/></>}
    {!query.error && <button className="v2-link" type="button" onClick={open}>在对话中查看<V2Icon name="next"/></button>}
  </aside>
}

export function DocumentBody({request, children}: {request: DocumentRequest; children?:(item:V2Attachment)=>ReactNode}) {
  const target = request.target
  const path = documentResource(target)
  const original = useV2Read(path,isAttachmentView)
  const fallback = original.status === 410 && target.kind === 'workspace' && !target.retained && !target.viaOrder
    && target.orderId && target.traceId && target.version ? documentResource({...target,viaOrder:true}) : undefined
  const retained = useV2Read(fallback,isAttachmentView)
  const read = fallback ? retained : original
  const item = read.data?.attachment.id === target.attachmentId ? read.data?.attachment : undefined
  return <>
    <Issue text={read.error} retry={read.refresh}/>
    {!item && !read.error && <p role="status">{read.data ? '此文档版本当前不可读。' : '正在打开文档…'}</p>}
    {item && <>
      <h1 data-document-title>{item.label || request.label || '文档'}</h1>
      {fallback && <p className="v2-quiet">来源会话已删除 · 由工单保留</p>}
      {children?.(item)}
      <DocumentContent key={fallback ?? path} item={item} resource={fallback ?? path}/>
    </>}
  </>
}

export function DocumentReader({request, close, choose, canCompare, comparing, toggleComparison, openSource, returnLabel = '返回', children}: {
  request: DocumentRequest; close: () => void; choose: OpenDocument; canCompare: boolean; comparing: boolean
  toggleComparison: () => void; openSource?: () => void; returnLabel?: string; children: ReactNode
}) {
  const pane = useRef<HTMLDivElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const [wide,setWide] = useState(true)
  useLayoutEffect(() => { back.current?.focus({preventScroll:true}) }, [])
  const key = documentHash('',request.target)
  useLayoutEffect(() => { if (pane.current) pane.current.scrollTop = 0 }, [key])
  return <main className="v2-document-pane" aria-label="文档阅读页" data-wide={wide}>
    <header className="v2-document-toolbar"><div>
      <button type="button" className="v2-link v2-document-back" ref={back} onClick={close}><V2Icon name="back"/>{returnLabel}</button>
      <div className="v2-document-tools">
        <button type="button" className="v2-button v2-document-width" aria-pressed={wide}
          onClick={() => setWide(value => !value)}>宽幅预览</button>
        {request.versions && <label>{request.target.kind === 'notice' ? '文档' : '交付版本'}
          <select value={key} onChange={event => {
            const next = request.versions?.find(row => documentHash('',row.request.target) === event.target.value)
            if (next) choose({...next.request, versions:request.versions})
          }}>{request.versions.map(row => <option key={documentHash('',row.request.target)}
            value={documentHash('',row.request.target)}>{row.label}</option>)}</select></label>}
        {openSource && <button type="button" className="v2-link" onClick={openSource}>查看来源</button>}
        {canCompare && <button type="button" className="v2-button" aria-pressed={comparing}
          onClick={toggleComparison}>{comparing ? '收起原话' : '对照原话'}</button>}
      </div>
    </div></header>
    <div ref={pane} className="v2-document-content" tabIndex={0} role="region" aria-label="文档内容">
      <article className="v2-document-article">
        {request.context && <p className="v2-document-meta">{request.context}</p>}
        {(request.sourceDeleted || request.target.kind === 'workspace' && request.target.retained) && <p className="v2-quiet">来源会话已删除</p>}
        {children}
      </article>
    </div>
  </main>
}
