import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { isChatInputAttachment, type ChatAttachmentTarget, type ChatInputAttachment } from '../core/chat-attachments.ts'
import {
  isMaterialItem, isMaterialMarker, MATERIAL_VERSION, materialSourceKey,
  type MaterialDetail, type MaterialItem, type MaterialList, type MaterialMarker, type MaterialMarkers, type MaterialSource,
} from '../core/workspace-materials.ts'
import { Markdown } from './markdown.tsx'
import type { Scoped } from './superhub-api.ts'
import { useOpenDocument } from './workspace-document.tsx'
import { resourceQuery, segment, useV2Read, useV2Write } from './workspace-v2-api.ts'
import { Issue, readableTime, V2Icon } from './workspace-v2-elements.tsx'

const ROOT = '/v2/library'
export const MATERIAL_RECOMMENDATIONS = 'recommendations'
const itemPath = (id: string) => ROOT + '/' + segment(id)
const number = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
function listOf(value: Scoped): value is MaterialList {
  const row = value as Partial<MaterialList>
  return Array.isArray(row.items) && row.items.every(isMaterialItem) && number(row.saved) && number(row.candidates) &&
    (row.nextOffset === undefined || number(row.nextOffset))
}
function markersOf(value: Scoped): value is MaterialMarkers {
  const row = value as Partial<MaterialMarkers>
  return Array.isArray(row.items) && row.items.every(isMaterialMarker) && number(row.candidates)
}
type Receipt = Scoped & {item: MaterialItem}
const receiptOf = (value: Scoped): value is Receipt => isMaterialItem((value as Partial<Receipt>).item)
type Detail = Scoped & {item: MaterialDetail}
function detailOf(value: Scoped, path: string): value is Detail {
  const item = (value as Partial<Detail>).item
  if (!item || !isMaterialItem(item) || path !== itemPath(item.id) || typeof item.body !== 'string') return false
  const file = item.document
  return file === undefined || !!file && item.source.kind === 'document' && file.id === item.source.attachmentId &&
    typeof file.label === 'string' && file.version === item.version && MATERIAL_VERSION.test(file.version) &&
    ['markdown','text','html'].includes(file.format)
}
type AttachmentReceipt = Scoped & {attachments: ChatInputAttachment[]; omittedImages: number}
const attachmentOf = (value: Scoped): value is AttachmentReceipt => {
  const row = value as Partial<AttachmentReceipt>
  return Array.isArray(row.attachments) && row.attachments.length > 0 && row.attachments.every(isChatInputAttachment) && number(row.omittedImages)
}

const style = `
.wv2 .v2-material-save { display:inline-flex; align-items:center; gap:5px; font-size:inherit; min-height:36px; }
.wv2 .v2-material-save .v2-link { min-height:36px; color:var(--v-muted); }
.wv2 .v2-bubble > .v2-material-save { display:flex; margin-top:4px; }
.wv2 .v2-material-save .v2-material-status { color:var(--v-muted); }
.wv2 .v2-material-save.err { display:flex; flex-wrap:wrap; }
.wv2 .v2-material-review { border-inline-start:3px solid var(--v-line); margin:16px 0; padding:4px 14px; overflow-wrap:anywhere; }
.wv2 .v2-material-review p { margin:6px 0; }
.wv2 .v2-material-picker { position:relative; flex:none; }
.wv2 .v2-material-picker > small { display:block; max-width:min(152px,30vw); }
.wv2 .v2-material-picker-panel { position:absolute; z-index:8; bottom:calc(100% + 8px); inset-inline-start:-36px;
  width:min(340px, 80vw); max-height:min(48dvh, 380px); overflow:auto; overscroll-behavior:contain;
  background:var(--v-paper); box-shadow:0 10px 22px rgba(0,0,0,.12); padding:9px; }
.wv2 .v2-material-picker .v2-row { min-height:44px; overflow-wrap:anywhere; padding:8px; }
.wv2 .v2-material-picker-panel > .v2-section-head { padding:2px 8px; margin:0 0 5px; align-items:center; }
.wv2 .v2-material-picker-panel > label { display:flex; align-items:center; min-height:36px; margin-inline:8px; }
.wv2 .v2-material-picker-panel h3 { margin:0; font-size:14px; }
.wv2 .v2-material-candidate { padding:14px; }
.wv2 .v2-material-candidate p { overflow-wrap:anywhere; margin:7px 0; }
.wv2 .v2-material-candidate + .v2-material-candidate { margin-top:8px; }
@container (max-width: 640px) {
  .wv2 .v2-material-save .v2-link { min-height:44px; }
}
`

type Navigation = {
  revision: number
  candidates: number
  bySource: Map<string, MaterialMarker>
  changed: (item?: MaterialItem, hiddenId?: string) => void
  openItem: (id: string) => void
  openSource: (item: MaterialItem) => void
}
const Context = createContext<Navigation | undefined>(undefined)
export const useMaterials = () => useContext(Context)

export function MaterialNavigation({openItem,openSource,children}: Pick<Navigation,'openItem'|'openSource'> & {children:ReactNode}) {
  const [revision,setRevision] = useState(0)
  const [changes,setChanges] = useState(new Map<string,MaterialItem|undefined>())
  const index = useV2Read(ROOT + '/markers',markersOf,15_000)
  const rows = new Map(index.data?.items.map(item => [item.id,item]))
  const bySource = new Map<string,MaterialMarker>()
  let candidates = index.data?.candidates ?? 0
  for (const [id,item] of changes) {
    const previous = rows.get(id)
    if (previous?.state === 'candidate' && item?.state !== 'candidate') candidates--
    if (item) rows.set(id,item)
    else rows.delete(id)
  }
  for (const item of rows.values()) bySource.set(materialSourceKey(item.source),item)
  const changed: Navigation['changed'] = (item,hiddenId) => {
    const id = item?.id ?? hiddenId
    if (id) setChanges(previous => new Map(previous).set(id,item))
    setRevision(value => value+1)
    void index.refresh()
  }
  return <Context.Provider value={{revision,bySource,candidates,changed,openItem,openSource}}><style>{style}</style>{children}</Context.Provider>
}

export function SaveMaterialButton({source,openItem}: {source:MaterialSource;openItem?:(id:string)=>void}) {
  const navigation = useMaterials()
  const write = useV2Write(receiptOf)
  const [saved,setSaved] = useState<{key:string;item:MaterialItem}>()
  const key = materialSourceKey(source)
  const resolved = navigation?.bySource.get(key)
  const item = saved?.key === key ? saved.item : resolved
  const open = openItem ?? navigation?.openItem
  if (item?.state === 'saved') return <span className="v2-material-save">{open
    ? <button type="button" className="v2-link" onClick={() => open(item.id)}><V2Icon name="book"/>已保存 · 查看资料</button>
    : <small className="v2-material-status">已存为资料</small>}</span>
  const pending = item?.state === 'candidate'
  return <span className={'v2-material-save' + (write.error ? ' err' : '')}>
    <button type="button" className="v2-link" disabled={write.busy} onClick={async () => {
      const result = pending ? await write.post<Receipt>(itemPath(item.id) + '/accept',{}) : await write.post<Receipt>(ROOT + '/save',{source})
      if (result) {setSaved({key,item:result.item});navigation?.changed(result.item)}
    }}><V2Icon name="book"/>{write.busy ? '正在保存…' : '存为资料'}</button>
    {pending && open && <button type="button" className="v2-link" onClick={() => open(item.id)}>查看推荐</button>}
    {write.error && <span role="alert" className="v2-source-status">{write.error}</span>}
  </span>
}

function CandidateActions({item,changed}: {item:MaterialItem;changed:(hidden:boolean)=>void}) {
  const navigation = useMaterials()
  const accept = useV2Write(receiptOf)
  const dismiss = useV2Write(value => (value as Scoped & {ok?:unknown}).ok === true)
  return <>
    <div className="v2-actions">
      <button type="button" className="v2-button primary" disabled={accept.busy || dismiss.busy} onClick={async () => {
        const result = await accept.post<Receipt>(itemPath(item.id) + '/accept',{})
        if (result) {navigation?.changed(result.item);changed(false)}
      }}>{accept.busy ? '正在保存…' : '存为资料'}</button>
      <button type="button" className="v2-link" disabled={dismiss.busy || accept.busy} onClick={async () => {
        if (await dismiss.post(itemPath(item.id) + '/dismiss',{})) {navigation?.changed(undefined,item.id);changed(true)}
      }}>忽略推荐</button>
    </div>
    <Issue text={accept.error || dismiss.error}/>
  </>
}

export function MaterialCandidates({openItem}: {openItem:(id:string)=>void}) {
  const revision = useMaterials()?.revision
  const [offset,setOffset] = useState(0)
  const list = useV2Read(ROOT + '?state=candidate&limit=20&offset=' + offset,listOf,15_000,revision)
  const data = list.data
  return <section aria-label="待确认资料">
    <Issue text={list.error} retry={list.refresh}/>
    {!data && !list.error && <p role="status">正在读取推荐…</p>}
    {data && !data.items.length && <p className="v2-empty">这一页没有待确认资料。</p>}
    {data?.items.map(item => <article key={item.id} className="v2-card v2-material-candidate">
      <button className="v2-link" type="button" onClick={() => openItem(item.id)}><strong>{item.title}</strong><V2Icon name="next"/></button>
      <p>{item.excerpt}</p><p className="v2-quiet">{item.reason}</p>
      <p className="v2-quiet">{item.sourceLabel} · {item.author} · {readableTime(item.at)}</p>
      <CandidateActions item={item} changed={() => void list.refresh()}/>
    </article>)}
    {(offset > 0 || data?.nextOffset !== undefined) && <nav aria-label="推荐翻页">
      <button type="button" className="v2-link" disabled={!offset} onClick={() => setOffset(Math.max(0,offset-20))}>上一页</button>
      <button type="button" className="v2-link" disabled={data?.nextOffset === undefined} onClick={() => data?.nextOffset !== undefined && setOffset(data.nextOffset)}>下一页</button>
    </nav>}
  </section>
}

export function MaterialRecord({id,back}: {id:string;back:()=>void}) {
  const navigation = useMaterials()
  const query = useV2Read(itemPath(id),detailOf,undefined,navigation?.revision)
  const openDocument = useOpenDocument()
  const item = query.data?.item
  return <article className="v2-history" aria-label="资料详情">
    <button type="button" className="v2-link" onClick={back}><V2Icon name="back"/>返回资料列表</button>
    <Issue text={query.error} retry={query.refresh}/>
    {!item && !query.error && <p role="status">正在读取这份资料…</p>}
    {item && <>
      <header className="v2-section-head"><div><h2>{item.title}</h2>
        <p className="v2-quiet">{item.sourceLabel} · {item.author} · {readableTime(item.at)}</p>
        {item.savedAt && <p className="v2-quiet">保存于 {readableTime(item.savedAt)}</p>}</div>
        {item.sourceState !== 'deleted' && navigation && <button type="button" className="v2-link" onClick={() => navigation.openSource(item)}>打开出处</button>}
      </header>
      {item.sourceState === 'deleted' && <p className="v2-quiet">原来源已删除，仍可阅读保存的版本。</p>}
      {item.sourceState === 'archived' && <p className="v2-quiet">来源工作区已归档。</p>}
      {item.ownerOnly && <p className="v2-quiet">此资料适用原来源的权限，只供主人查看。</p>}
      {item.state === 'candidate' && <><blockquote className="v2-material-review"><p>{item.excerpt}</p>
        <p className="v2-quiet">{item.reason}</p></blockquote>
        <CandidateActions item={item} changed={hidden => hidden ? back() : void query.refresh()}/></>}
      {item.document && item.source.kind === 'document' && item.state === 'saved'
        ? <button type="button" className="v2-button" onClick={event => {
          const file = item.document!
          const {workspaceId,sessionId,messageId,traceId,orderId} = item.source as Extract<MaterialSource,{kind:'document'}>
          openDocument({target:{kind:'saved',itemId:id,attachmentId:file.id,version:file.version},label:file.label,context:item.sourceLabel,
            sourceDeleted:item.sourceState === 'deleted',source:{kind:'workspace',workspaceId,sessionId,messageId,traceId,orderId}},event.currentTarget)
        }}><V2Icon name="file"/>阅读保存的文档</button>
        : <div className="v2-card v2-history-content"><Markdown className="v2-markdown" text={item.body}/></div>}
    </>}
  </article>
}

export function MaterialPicker({target,disabled,add}: {target:ChatAttachmentTarget;disabled?:boolean;add:(files:ChatInputAttachment[])=>void}) {
  const navigation = useMaterials()
  const [open,setOpen] = useState(false)
  const [offset,setOffset] = useState(0)
  const [includeImages,setIncludeImages] = useState(true)
  const [omitted,setOmitted] = useState(0)
  const trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLElement>(null)
  const path = resourceQuery(ROOT,new URLSearchParams({state:'saved',workspaceId:target.workspaceId ?? '',limit:'20',offset:String(offset)}))
  const list = useV2Read(open ? path : undefined,listOf,undefined,navigation?.revision)
  const write = useV2Write(attachmentOf)
  const close = () => {setOpen(false);trigger.current?.focus({preventScroll:true})}
  useEffect(() => {if (open) panel.current?.focus({preventScroll:true})},[open])
  return <div className="v2-material-picker" onKeyDown={event => {
    if (!open || event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    close()
  }}>
    <button ref={trigger} type="button" aria-label="引用已有资料" aria-expanded={open} title="引用已有资料" className="chat-attachment-picker"
      disabled={disabled} onClick={() => open ? close() : setOpen(true)}><V2Icon name="book"/></button>
    {!!omitted && <small className="v2-quiet" role="status">另有 {omitted} 张配图可在保存的资料中查看</small>}
    {open && <section className="v2-card v2-material-picker-panel" aria-label="选择引用的资料" tabIndex={-1} ref={panel}>
      <div className="v2-section-head"><h3>引用已有资料</h3><button type="button" className="v2-link" onClick={close}>关闭</button></div>
      <Issue text={list.error} retry={list.refresh}/><Issue text={write.error}/>
      {!list.data && !list.error && <p role="status">正在读取资料…</p>}
      {list.data && !list.data.items.length && <p className="v2-empty">这个范围还没有可选资料。</p>}
      {list.data?.items.some(item => item.imageCount) && <label className="v2-link">
        <input type="checkbox" checked={includeImages} onChange={event => setIncludeImages(event.currentTarget.checked)}/>同时引用配图
      </label>}
      {list.data?.items.map(item => <button key={item.id} className="v2-row" type="button" disabled={write.busy || disabled || item.ownerOnly}
        onClick={async () => {
          const result = await write.post<AttachmentReceipt>(itemPath(item.id) + '/attach',{target,version:item.version,includeImages})
          if (result) {add(result.attachments);setOmitted(result.omittedImages);close()}
        }}><strong>{item.title}</strong><small>{item.ownerOnly ? '仅主人阅读' : item.sourceLabel}</small></button>)}
      {(offset > 0 || list.data?.nextOffset !== undefined) && <div className="v2-actions">
        <button type="button" className="v2-link" disabled={!offset} onClick={() => setOffset(Math.max(0,offset-20))}>上一页</button>
        <button type="button" className="v2-link" disabled={list.data?.nextOffset === undefined}
          onClick={() => list.data?.nextOffset !== undefined && setOffset(list.data.nextOffset)}>下一页</button>
      </div>}
    </section>}
  </div>
}
