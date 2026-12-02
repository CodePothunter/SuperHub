import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { isChatInputAttachment, type ChatAttachmentTarget, type ChatInputAttachment } from '../core/chat-attachments.ts'
import { isWorkspaceColor } from '../core/workspace-colors.ts'
import { LIBRARY_TYPE_LABELS } from '../core/workspace-history.ts'
import {
  isMaterialItem, isMaterialMarker, MATERIAL_QUERY_MAX, MATERIAL_SOURCE_LABELS, MATERIAL_TITLE_MAX, MATERIAL_VERSION,
  materialSourceKey, materialTextKey,
  type MaterialDetail, type MaterialFilters, type MaterialItem, type MaterialList, type MaterialMarker, type MaterialMarkers, type MaterialSource,
} from '../core/workspace-materials.ts'
import type { Scoped } from './superhub-api.ts'
import { WorkspaceColorMark } from './workspace-color.tsx'
import { useOpenDocument } from './workspace-document.tsx'
import { DeleteLibraryItem, LibraryDetail, LibraryProse } from './workspace-library-detail.tsx'
import { resourceQuery, segment, useV2Read, useV2Write, V2Client } from './workspace-v2-api.ts'
import { Issue, readableTime, V2Icon } from './workspace-v2-elements.tsx'

const ROOT = '/v2/library'
export const MATERIAL_RECOMMENDATIONS = 'recommendations'
const itemPath = (id: string) => ROOT + '/' + segment(id)
const number = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
export function isMaterialFilters(value: unknown): value is MaterialFilters {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<MaterialFilters>
  return Array.isArray(row.tags) && row.tags.every(tag => typeof tag === 'string') &&
    Array.isArray(row.workspaces) && row.workspaces.every(space => !!space && typeof space.id === 'string' && typeof space.name === 'string' &&
      (space.color === undefined || isWorkspaceColor(space.color)))
}
function listOf(value: Scoped): value is MaterialList {
  const row = value as Partial<MaterialList>
  return Array.isArray(row.items) && row.items.every(isMaterialItem) && number(row.saved) && number(row.candidates) &&
    (row.nextOffset === undefined || number(row.nextOffset)) &&
    (row.filters === undefined || isMaterialFilters(row.filters))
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
.wv2 .v2-library-list { --v-library-content-start:26px; }
.wv2 .v2-library-list > article { display:flow-root; position:relative; }
.wv2 .v2-library-list > article + article { border-top:1px solid var(--v-soft); }
.wv2 .v2-library-list > article > .v2-row { min-height:44px; padding-inline-start:var(--v-library-content-start); }
.wv2 .v2-home .v2-history .v2-library-list > article > .v2-row { border-bottom:0; padding-inline-start:var(--v-library-content-start); }
.wv2 .v2-library-list > article > .v2-row > .v2-workspace-color {
  position:absolute; inset-inline-start:11px; inset-block:11px; height:auto;
}
.wv2 .v2-library-date { white-space:nowrap; }
.wv2 .v2-library-scope-name { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
.wv2 .v2-library-list > article > .v2-output-tags { margin-block:0 12px; margin-inline:var(--v-library-content-start) 17px; }
.wv2 .v2-library-review { padding:0 0 12px; padding-inline:var(--v-library-content-start) 17px; overflow-wrap:anywhere; }
.wv2 .v2-library-review p { margin:0 0 6px; }
.wv2 :is(.v2-library-review,.v2-material-list-status) .v2-quiet { padding:0; }
.wv2 .v2-material-tools { display:grid; grid-template-columns:minmax(0,2fr) repeat(3,minmax(0,1fr)); gap:10px; margin-bottom:12px; }
.wv2 :is(.v2-material-tools,.v2-material-edit)>label { display:grid; align-content:start; gap:4px; min-width:0; color:var(--v-muted); font-size:13px; }
.wv2 .v2-material-tools :is(input,select) { min-height:42px; min-width:0; }
.wv2 .v2-material-workspace-select { position:relative; min-width:0; }
.wv2 .v2-material-workspace-select > select { display:block; width:100%; }
.wv2 .v2-material-workspace-select > .v2-workspace-color {
  position:absolute; z-index:1; inset-inline-start:8px; inset-block-start:50%; transform:translateY(-50%); pointer-events:none;
}
.wv2 .v2-material-workspace-select > .v2-workspace-color + select { padding-inline-start:22px; }
.wv2 .v2-material-list-status { display:flex; align-items:center; flex-wrap:wrap; gap:8px; margin:8px 0; }
.wv2 .v2-material-edit { display:grid; gap:12px; max-width:640px; padding:clamp(16px,3cqw,24px); margin:0 0 22px; }
.wv2 .v2-material-edit .v2-material-edit-hint { margin-top:-3px; color:var(--v-muted); font-size:13px; }
.wv2 .v2-material-picker-panel .v2-material-picker-search { margin-bottom:8px; }
@container (max-width: 640px) {
  .wv2 .v2-material-tools { grid-template-columns:repeat(3,minmax(0,1fr)); }
  .wv2 .v2-material-tools>.v2-people-search { grid-column:1/-1; }
  .wv2 .v2-material-tools select { padding-inline:6px; }
  .wv2 .v2-material-save .v2-link { min-height:44px; }
}
@container (max-width: 360px) {
  .wv2 .v2-material-tools { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .wv2 .v2-material-tools > label:last-child { grid-column:1/-1; }
}
`

type Navigation = {
  revision: number
  candidates: number
  byId: Map<string, MaterialMarker>
  bySource: Map<string, MaterialMarker>
  changed: (item?: MaterialItem, hiddenId?: string) => void
  openItem: (id: string) => void
  openSource: (item: MaterialItem) => void
}
const Context = createContext<Navigation | undefined>(undefined)
export const useMaterials = () => useContext(Context)

export function MaterialNavigation({openItem,openSource,children}: Pick<Navigation,'openItem'|'openSource'> & {children:ReactNode}) {
  const [revision,setRevision] = useState(0)
  const [changes,setChanges] = useState<{snapshot?:MaterialMarkers; rows:Map<string,MaterialMarker|undefined>}>()
  const index = useV2Read(ROOT + '/markers',markersOf,15_000)
  const byId = new Map(index.data?.items.map(item => [item.id,item]))
  const bySource = new Map<string,MaterialMarker>()
  // A write receipt bridges the gap until the next successful markers read.
  if (changes && changes.snapshot === index.data) {
    for (const [id,item] of changes.rows) {
      if (item) byId.set(id,item)
      else byId.delete(id)
    }
  }
  let candidates = 0
  for (const item of byId.values()) {
    bySource.set(materialSourceKey(item.source),item)
    if (item.state === 'candidate') candidates++
  }
  const changed: Navigation['changed'] = (item,hiddenId) => {
    const id = item?.id ?? hiddenId
    if (id) {
      setChanges(previous => {
        const rows = new Map(previous?.snapshot === index.data ? previous?.rows : undefined)
        rows.set(id,item)
        return {snapshot:index.data,rows}
      })
      void index.refresh()
    }
    setRevision(value => value+1)
  }
  return <Context.Provider value={{revision,byId,bySource,candidates,changed,openItem,openSource}}><style>{style}</style>{children}</Context.Provider>
}

export function SaveMaterialButton({source,openItem}: {source:MaterialSource;openItem?:(id:string)=>void}) {
  const navigation = useMaterials()
  const write = useV2Write(receiptOf)
  const [saved,setSaved] = useState<{key:string;item:MaterialItem}>()
  const key = materialSourceKey(source)
  const resolved = navigation?.bySource.get(key)
  const confirmed = saved?.key === key ? navigation ? navigation.byId.get(saved.item.id) : saved.item : undefined
  const item = confirmed ?? resolved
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

export interface MaterialQuery {q?:string; workspaceId?:string; tag?:string; sourceKind?:string; offset:number}
const pageSize = 20
const candidateTypes = {...MATERIAL_SOURCE_LABELS,document:LIBRARY_TYPE_LABELS.document}

function Tags({tags}: {tags?:string[]}) {
  return tags?.length ? <ul className="v2-output-tags" aria-label="标签">{tags.map(tag =>
    <li className="v2-output-tag" key={materialTextKey(tag)}>{tag}</li>)}</ul> : null
}

function useMaterialKeyword(text: string) {
  const [keyword,setKeyword] = useState(text.trim())
  useEffect(() => {
    const timer = setTimeout(() => setKeyword(text.trim()),250)
    return () => clearTimeout(timer)
  },[text])
  return keyword
}

export function useMaterialParams(query: MaterialQuery) {
  const keyword = useMaterialKeyword(query.q ?? '')
  const {offset,workspaceId,sourceKind,tag} = query
  const params = new URLSearchParams({limit:String(pageSize),offset:String(offset)})
  if (workspaceId !== undefined) params.set('workspaceId',workspaceId)
  if (sourceKind) params.set('sourceKind',sourceKind)
  if (tag) params.set('tag',tag)
  if (keyword) params.set('q',keyword)
  return params
}

export interface LibraryRowData {
  id:string; title:string; description:string; workspaceId?:string; at?:string; tags?:string[]; review?:ReactNode
}

export function LibraryRows({items,workspaces = [],openItem}: {
  items:readonly LibraryRowData[]; workspaces?:ReadonlyArray<MaterialFilters['workspaces'][number]>; openItem:(id:string)=>void
}) {
  const descriptionId = useId()
  const workspacesById = new Map(workspaces.map(space => [space.id,space]))
  return <div className="v2-card v2-library-list">{items.map((item,index) => {
    const id = descriptionId + '-' + index
    const at = item.at && !/^\d{4}-\d{2}-\d{2}$/.test(item.at) && Number.isFinite(Date.parse(item.at)) ? readableTime(item.at) : item.at
    const workspace = item.workspaceId ? workspacesById.get(item.workspaceId) : undefined
    const workspaceName = item.workspaceId === undefined ? '全局资料' : item.workspaceId === '' ? '接口人私聊' : workspace?.name
    const described = !!(item.description || at || workspaceName)
    return <article key={item.id}>
      <button type="button" className="v2-row" aria-label={item.title} aria-describedby={described ? id : undefined} onClick={() => openItem(item.id)}>
        <WorkspaceColorMark color={workspace?.color} shape="line" title={workspaceName}/>
        <span className="v2-row-title"><strong>{item.title}</strong><V2Icon name="next"/></span>
        {described && <small id={id}>{item.description}{at && <span className="v2-library-date">{item.description && ' · '}{at}</span>}
          {workspaceName && <span className="v2-library-scope-name"> · 归属 {workspaceName}</span>}
        </small>}
      </button>
      <Tags tags={item.tags}/>
      {item.review && <div className="v2-library-review">{item.review}</div>}
    </article>
  })}</div>
}

interface LibraryBrowseData {items:LibraryRowData[]; matched:number; filters?:MaterialFilters; nextOffset?:number}

export function LibraryBrowse({query,change,data,error,refresh,openItem,pending=false,empty}: {
  query:MaterialQuery; change:(query:MaterialQuery)=>void; data?:LibraryBrowseData; error?:string; refresh:()=>void;
  openItem:(id:string)=>void; pending?:boolean; empty?:ReactNode;
}) {
  const {scope} = useContext(V2Client)
  const {offset,workspaceId,sourceKind,tag} = query
  const [lastFilters,setLastFilters] = useState<{scope:string;facets:MaterialFilters}>()
  useEffect(() => {if (data?.filters) setLastFilters({scope,facets:data.filters})},[scope,data?.filters])
  const remembered = lastFilters?.scope === scope ? lastFilters.facets : undefined
  const filters = data?.filters ?? remembered
  const tags = filters?.tags ?? []
  const workspaces = filters?.workspaces ?? []
  const selectedWorkspace = workspaces.find(space => space.id === workspaceId)
  const knownWorkspace = selectedWorkspace ?? remembered?.workspaces.find(space => space.id === workspaceId)
  const selectedWorkspaceName = knownWorkspace?.name ?? (workspaceId ? '所选工作区' : '接口人私聊')
  const matched = data?.matched
  useEffect(() => {
    if (offset > 0 && matched !== undefined && offset >= matched) {
      const lastPage = Math.max(0,Math.floor((matched-1)/pageSize)*pageSize)
      change({...query,offset:lastPage})
    }
  },[query,offset,matched,change])
  const filtered = !!(query.q?.trim() || tag || sourceKind || workspaceId !== undefined)
  const narrow = (patch: Partial<MaterialQuery>) => change({...query,...patch,offset:0})
  return <section aria-label={pending ? '待确认资料' : '全部资料'}>
    <div className="v2-material-tools">
      <label className="v2-people-search"><span>搜索资料</span><span><V2Icon name="search"/>
        <input type="search" value={query.q ?? ''} maxLength={MATERIAL_QUERY_MAX} placeholder="标题、标签或正文"
          onChange={event => narrow({q:event.currentTarget.value})}/></span></label>
      <label>标签<select value={tag ?? ''} onChange={event => narrow({tag:event.currentTarget.value || undefined})}>
        <option value="">全部标签</option>
        {tag && !tags.includes(tag) && <option value={tag}>{tag}</option>}
        {tags.map(value => <option key={value}>{value}</option>)}
      </select></label>
      <label>工作区<span className="v2-material-workspace-select">
        {workspaceId !== undefined && <WorkspaceColorMark color={workspaceId ? knownWorkspace?.color : undefined}/>}
        <select value={workspaceId ?? '*'} title={workspaceId !== undefined ? selectedWorkspaceName : undefined}
          onChange={event => narrow({workspaceId:event.currentTarget.value === '*' ? undefined : event.currentTarget.value})}>
          <option value="*">全部工作区</option>
          {workspaceId !== undefined && !selectedWorkspace && <option value={workspaceId}>{selectedWorkspaceName}</option>}
          {workspaces.map(space => <option key={space.id} value={space.id}>{space.name}</option>)}
        </select>
      </span></label>
      <label>类型<select value={sourceKind ?? ''} onChange={event => narrow({sourceKind:event.currentTarget.value || undefined})}>
        <option value="">全部类型</option>
        {Object.entries(pending ? candidateTypes : LIBRARY_TYPE_LABELS).map(([kind,label]) => <option key={kind} value={kind}>{label}</option>)}
      </select></label>
    </div>
    {filtered && <div className="v2-material-list-status">
      {data && <span className="v2-quiet" role="status">{data.matched} 项</span>}
      <button type="button" className="v2-link" onClick={() => change({offset:0})}>清除筛选</button>
    </div>}
    <Issue text={error} retry={refresh}/>
    {!data && !error && <p role="status">正在读取资料…</p>}
    {data && !data.items.length && <div className="v2-empty">{filtered ? '没有符合条件的资料。' : offset ? '这一页没有资料。'
      : pending ? '暂无待确认的推荐。' : empty ?? '可从对话、工单或交付文档保存资料。'}</div>}
    {!!data?.items.length && <LibraryRows items={data.items} workspaces={workspaces} openItem={openItem}/>}
    {(offset > 0 || data?.nextOffset !== undefined) && <nav aria-label="资料翻页">
      <button type="button" className="v2-link" disabled={!offset} onClick={() => change({...query,offset:Math.max(0,offset-pageSize)})}>上一页</button>
      <button type="button" className="v2-link" disabled={data?.nextOffset === undefined} onClick={() => data?.nextOffset !== undefined && change({...query,offset:data.nextOffset})}>下一页</button>
    </nav>}
  </section>
}

export function MaterialRecommendations({query,change,openItem}: {
  query:MaterialQuery; change:(query:MaterialQuery)=>void; openItem:(id:string)=>void;
}) {
  const revision = useMaterials()?.revision
  const params = useMaterialParams(query)
  params.set('state','candidate')
  const list = useV2Read(resourceQuery(ROOT,params),listOf,15_000,revision)
  const data = list.data
  const {offset} = query
  const items = data ? data.items.map(item => ({id:item.id,title:item.title,at:item.at,tags:item.tags,
    workspaceId:item.source.kind === 'liaison' ? '' : item.source.workspaceId,
    description:[MATERIAL_SOURCE_LABELS[item.source.kind],item.sourceLabel,item.author].filter(Boolean).join(' · '),
    review:<><p>{item.excerpt}</p><p className="v2-quiet">{item.reason}</p><CandidateActions item={item} changed={() => {
      if (offset && data.items.length === 1) change({...query,offset:Math.max(0,offset-pageSize)})
      else void list.refresh()
    }}/></>,
  })) : []
  return <LibraryBrowse pending query={query} change={change} openItem={openItem} error={list.error} refresh={list.refresh}
    data={data && {items,matched:data.candidates,filters:data.filters,nextOffset:data.nextOffset}}/>
}

function MaterialMetadataForm({item,close,saved}: {item:MaterialItem;close:()=>void;saved:(item:MaterialItem)=>void}) {
  const write = useV2Write(receiptOf)
  const hintId = useId()
  const showHint = item.sourceState === 'available' && !item.ownerOnly
  return <form className="v2-card v2-material-edit" onSubmit={async event => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const title = String(form.get('title') ?? '').trim()
    const tags = String(form.get('tags') ?? '').split(/[,，]/).map(tag => tag.trim()).filter(Boolean)
    const result = await write.post<Receipt>(itemPath(item.id) + '/metadata',{title,tags})
    if (result) saved(result.item)
  }}>
    <label>标题<input name="title" defaultValue={item.title} required maxLength={MATERIAL_TITLE_MAX} autoFocus/></label>
    <label>标签<input name="tags" defaultValue={item.tags?.join('，')} placeholder="多个标签用逗号分隔"
      aria-describedby={showHint ? hintId : undefined}/></label>
    {showHint && <p className="v2-material-edit-hint" id={hintId}>你改过的标签会供{item.source.kind === 'liaison' ? '接口人私聊' : '本工作区'}后续的自动建议参考。</p>}
    <Issue text={write.error}/>
    <div className="v2-actions">
      <button type="submit" className="v2-button primary" disabled={write.busy}>{write.busy ? '正在保存…' : '保存修改'}</button>
      <button type="button" className="v2-link" disabled={write.busy} onClick={close}>取消</button>
    </div>
  </form>
}

export function MaterialRecord({id,back,removed}: {id:string;back:()=>void;removed:(title:string)=>void}) {
  const navigation = useMaterials()
  const query = useV2Read(itemPath(id),detailOf,15_000,navigation?.revision)
  const openDocument = useOpenDocument()
  const [editing,setEditing] = useState(false)
  const editButton = useRef<HTMLButtonElement>(null)
  const restoreEditFocus = useRef(false)
  useLayoutEffect(() => {
    if (!editing && restoreEditFocus.current) {
      restoreEditFocus.current = false
      editButton.current?.focus({preventScroll:true})
    }
  },[editing])
  const item = query.data?.item
  const file = item?.document
  const source = item?.source.kind === 'document' ? item.source : undefined
  return <LibraryDetail title={item?.title} back={back}
    metadata={item && <>
      <p>{item.sourceLabel}</p>
      <p>{item.author} · <time dateTime={item.at}>{readableTime(item.at)}</time>
        {item.savedAt && <> · 保存于 <time dateTime={item.savedAt}>{readableTime(item.savedAt)}</time></>}</p>
    </>}
    tags={item && !editing && <Tags tags={item.tags}/>}
    actions={item && !editing && <>
      {item.sourceState !== 'deleted' && navigation && <button type="button" className="v2-button" onClick={() => navigation.openSource(item)}>打开出处</button>}
      <button ref={editButton} type="button" className="v2-link" onClick={() => {restoreEditFocus.current = true;setEditing(true)}}>
        <V2Icon name="pencil"/>编辑资料
      </button>
      {item.state === 'saved' && <DeleteLibraryItem path={itemPath(id)} title={item.title} description="随消息发出的引用仍可查看。"
        done={() => {navigation?.changed(undefined,id);removed(item.title)}}/>}
    </>}>
    <Issue text={query.error} retry={query.refresh}/>
    {!item && !query.error && <p className="v2-quiet" role="status">正在读取这份资料…</p>}
    {item && <>
      {editing && <MaterialMetadataForm item={item} close={() => setEditing(false)} saved={updated => {
        navigation?.changed(updated)
        void query.refresh()
        setEditing(false)
      }}/>}
      {item.sourceState === 'deleted' && <p className="v2-quiet v2-library-detail-note">原来源已删除，仍可阅读保存的版本。</p>}
      {item.sourceState === 'archived' && <p className="v2-quiet v2-library-detail-note">来源工作区已归档。</p>}
      {item.ownerOnly && <p className="v2-quiet v2-library-detail-note">此资料适用原来源的权限，只供主人查看。</p>}
      {item.state === 'candidate' && <div className="v2-library-detail-note"><blockquote className="v2-material-review"><p>{item.excerpt}</p>
        <p className="v2-quiet">{item.reason}</p></blockquote>
        {!editing && <CandidateActions item={item} changed={hidden => hidden ? back() : void query.refresh()}/>}</div>}
      {file && source && item.state === 'saved'
        ? <button type="button" className="v2-library-file" data-document-return onClick={event => {
          openDocument({target:{kind:'saved',itemId:id,attachmentId:file.id,version:file.version},label:file.label,
            context:item.sourceLabel,sourceDeleted:item.sourceState === 'deleted',source:{...source,kind:'workspace'}},event.currentTarget)
        }}>
          <span className="v2-library-file-glyph"><V2Icon name="file"/></span>阅读保存的文档<V2Icon name="next"/>
        </button>
        : <LibraryProse text={item.body}/>}
    </>}
  </LibraryDetail>
}

export function MaterialPicker({target,disabled,add}: {target:ChatAttachmentTarget;disabled?:boolean;add:(files:ChatInputAttachment[])=>void}) {
  const navigation = useMaterials()
  const [open,setOpen] = useState(false)
  const [offset,setOffset] = useState(0)
  const [search,setSearch] = useState('')
  const keyword = useMaterialKeyword(search)
  const [includeImages,setIncludeImages] = useState(true)
  const [omitted,setOmitted] = useState(0)
  const trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLElement>(null)
  const params = new URLSearchParams({state:'saved',workspaceId:target.workspaceId ?? '',limit:String(pageSize),offset:String(offset)})
  if (keyword) params.set('q',keyword)
  const list = useV2Read(open ? resourceQuery(ROOT,params) : undefined,listOf,15_000,navigation?.revision)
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
      <label className="v2-material-picker-search"><input type="search" aria-label="搜索可引用的资料" placeholder="标题、标签或正文"
        value={search} maxLength={MATERIAL_QUERY_MAX} onChange={event => {setSearch(event.currentTarget.value);setOffset(0)}}/></label>
      <Issue text={list.error} retry={list.refresh}/><Issue text={write.error}/>
      {!list.data && !list.error && <p role="status">正在读取资料…</p>}
      {list.data && !list.data.items.length && <p className="v2-empty">{keyword ? '没有符合条件的资料。' : '这个范围还没有可选资料。'}</p>}
      {list.data?.items.some(item => item.imageCount) && <label className="v2-link">
        <input type="checkbox" checked={includeImages} onChange={event => setIncludeImages(event.currentTarget.checked)}/>同时引用配图
      </label>}
      {list.data?.items.map(item => <button key={item.id} className="v2-row" type="button" disabled={write.busy || disabled || item.ownerOnly}
        onClick={async () => {
          const result = await write.post<AttachmentReceipt>(itemPath(item.id) + '/attach',{target,version:item.version,includeImages})
          if (result) {add(result.attachments);setOmitted(result.omittedImages);close()}
        }}><strong>{item.title}</strong><small>{item.ownerOnly ? '仅主人阅读' : item.sourceLabel}</small></button>)}
      {(offset > 0 || list.data?.nextOffset !== undefined) && <div className="v2-actions">
        <button type="button" className="v2-link" disabled={!offset} onClick={() => setOffset(Math.max(0,offset-pageSize))}>上一页</button>
        <button type="button" className="v2-link" disabled={list.data?.nextOffset === undefined}
          onClick={() => list.data?.nextOffset !== undefined && setOffset(list.data.nextOffset)}>下一页</button>
      </div>}
    </section>}
  </div>
}
