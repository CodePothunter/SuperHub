/**
 * 「设置 → 记忆」（子任务 ③）：系统记住了主人什么、从哪句话来、谁能用；可以更正、归区、收窄或放宽、忘记和重新记住。
 * 桌面与独立手机是同一个组件。服务端返回的数据是唯一事实来源：表单打开时记下版本号和权限代次，
 * 收到 409 时保留草稿、提示核对并重新读取。列表为空时只显示一行说明，不推送、不加红点。
 */
import { useContext, useEffect, useRef, useState, type FormEvent } from 'react'
import { api, ApiError } from './api.ts'
import { requestId } from './request-id.ts'
import { hubRead } from './superhub-api.ts'
import { ConnectorDrawer } from './workspace-connector-keys.tsx'
import { scopedResource, segment, useV2Read, V2Client } from './workspace-v2-api.ts'
import { Issue, readableTime, V2Icon } from './workspace-v2-elements.tsx'
import { isMemoryList, isMemoryReceipt, isMemorySource, type MemoryItemRow, type MemoryListView, type MemorySourceView } from './workspace-v2-response.ts'

const MEMORY = '/v2/memory'
const KIND_LABEL: Record<MemoryItemRow['kind'], string> = { self: '自述', preference: '偏好', state: '状态', practice: '做法' }
const STALE = '这条记忆已被别处更新，请核对后再提交。'

export const MEMORY_STYLE = `
.wv2 .v2-memory-tools { display:flex; flex-wrap:wrap; align-items:end; justify-content:space-between; gap:10px; width:100%; }
.wv2 .v2-memory-tools label { display:grid; gap:5px; font-size:13px; }
.wv2 .v2-memory-tools select { min-height:40px; border-radius:9px; padding:6px 10px; }
.wv2 .v2-memory-list { display:grid; gap:10px; padding:0; margin:0; list-style:none; width:100%; }
.wv2 .v2-memory-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:6px 14px; align-items:start;
  padding:14px 16px; border:1px solid var(--v-line); border-radius:12px; background:var(--v-surface); }
.wv2 .v2-memory-open { display:grid; gap:4px; min-width:0; padding:0; border:0; background:none; text-align:start; color:var(--v-ink); font:inherit; cursor:pointer; }
.wv2 .v2-memory-open strong { font-size:15px; font-weight:650; line-height:1.5; overflow-wrap:anywhere; }
.wv2 .v2-memory-open small,.wv2 .v2-memory-tag { color:var(--v-muted); font-size:12.5px; }
.wv2 .v2-memory-tag { white-space:nowrap; }
.wv2 .v2-memory-actions { display:flex; flex-wrap:wrap; gap:4px 12px; grid-column:1 / -1; }
.wv2 .v2-memory-actions .v2-link,.wv2 .v2-memory-drawer .v2-link { min-height:34px; }
.wv2 .v2-memory-drawer { display:grid; gap:12px; }
.wv2 .v2-memory-drawer dl { display:grid; grid-template-columns:auto minmax(0,1fr); gap:6px 12px; margin:0; font-size:14px; }
.wv2 .v2-memory-drawer dt { color:var(--v-muted); }
.wv2 .v2-memory-drawer form,.wv2 .v2-memory-drawer fieldset { display:grid; gap:10px; margin:0; padding:0; border:0; }
.wv2 .v2-memory-drawer :is(textarea,select) { width:100%; min-height:40px; border-radius:9px; padding:8px 10px; font:inherit; }
.wv2 .v2-memory-drawer blockquote { margin:0; padding:10px 12px; border-inline-start:3px solid var(--v-line); background:var(--v-tint); border-radius:8px; overflow-wrap:anywhere; }
.wv2 .v2-memory-drawer mark { background:var(--v-leaf); color:inherit; }
.wv2 .v2-memory-limits { display:grid; gap:6px; padding:0; margin:0; list-style:none; }
.wv2 .v2-memory-limits li { display:flex; flex-wrap:wrap; justify-content:space-between; gap:6px; align-items:center; }
.wv2 .v2-memory-forgotten { display:grid; gap:6px; padding:0; margin:0; list-style:none; width:100%; }
.wv2 .v2-memory-forgotten li { display:flex; flex-wrap:wrap; justify-content:space-between; gap:6px; align-items:center; font-size:13.5px; }
@media (max-width:700px) {
  .wv2 .v2-memory-row { grid-template-columns:minmax(0,1fr); }
  .wv2 .v2-memory-actions .v2-link,.wv2 .v2-memory-drawer .v2-link { min-height:44px; }
}
`

type Mode = 'detail' | 'source' | 'correct' | 'assign' | 'restrict' | 'forget'
type Drawer = { mode: 'remember' } | { mode: Mode; factId: string; revision: number; epoch: number }
type Post = (body: Record<string, unknown>) => Promise<{ ok: true; epoch: number; revision?: number } | { ok: false; conflict?: string }>

/** 「设置 → 记忆」分区。 */
export function MemorySettings({ active = true }: { active?: boolean }) {
  const { scope, revoke } = useContext(V2Client)
  const [filter, setFilter] = useState('all')
  const query = useV2Read(active ? MEMORY + '?workspace=' + encodeURIComponent(filter) : undefined, isMemoryList)
  const [more, setMore] = useState<{ key: string; items: MemoryItemRow[]; next?: string }>()
  const [drawer, setDrawer] = useState<Drawer>()
  const [message, setMessage] = useState('')
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const live = useRef(true)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  const page = query.data
  const pageKey = page ? filter + ':' + page.epoch + ':' + page.items.map(item => item.factId + '@' + item.revision).join(',') : ''
  const items = [...page?.items ?? [], ...more?.key === pageKey ? more.items : []]
  const next = more?.key === pageKey ? more.next : page?.next
  const find = (factId: string) => items.find(item => item.factId === factId)

  async function loadMore() {
    if (!next || busy) return
    setBusy(true)
    try {
      const data = await hubRead(scope, scopedResource(scope, MEMORY + '?workspace=' + encodeURIComponent(filter) + '&cursor=' + encodeURIComponent(next)))
      if (!isMemoryList(data)) throw new Error('记忆列表返回的内容不完整，请重新读取。')
      if (live.current) setMore({ key: pageKey, items: [...more?.key === pageKey ? more.items : [], ...data.items], ...data.next && { next: data.next } })
    } catch (error) {
      if (live.current) setProblem(error instanceof Error ? error.message : '读取失败，请重试。')
    } finally { if (live.current) setBusy(false) }
  }

  /** 每次提交用新的请求号；版本号与代次由表单打开时记下。 */
  const post: Post = async body => {
    if (busy) return { ok: false }
    setBusy(true); setProblem(''); setMessage('')
    try {
      const data = await api<unknown>(scopedResource(scope, MEMORY), { ...body, scope, requestId: requestId() })
      if (!isMemoryReceipt(data) || data.scope !== scope) throw new Error('主机没有确认这次修改，请重新读取后核对。')
      void query.refresh()
      return { ok: true, epoch: data.epoch, ...data.item && { revision: data.item.revision } }
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 409 && /第二大脑/.test(error.message))) {
        revoke(error.message)
        return { ok: false }
      }
      if (error instanceof ApiError && error.status === 409) {
        await query.refresh()
        return { ok: false, conflict: error.message || STALE }
      }
      if (live.current) setProblem(error instanceof Error ? error.message : '保存失败，请重试。')
      return { ok: false }
    } finally { if (live.current) setBusy(false) }
  }
  const done = (text: string, back?: Drawer) => { setMessage(text); setDrawer(back) }
  const open = (item: MemoryItemRow, mode: Mode) => setDrawer({ mode, factId: item.factId, revision: item.revision, epoch: page?.epoch ?? 0 })
  const restore = (opener: Element | null) => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true }) }
  const close = () => setDrawer(undefined)

  return <div className="v2-settings-panels" id="memory">
    <div className="v2-settings-stack">
      <Issue text={query.error} retry={query.refresh}/>
      {!page && !query.error && <p className="v2-quiet" role="status">正在读取记忆…</p>}
      <Issue text={problem}/>
      {message && <p className="v2-settings-result" role="status">{message}</p>}
      {page && <>
        <div className="v2-memory-tools">
          <label>按工作区筛选
            <select aria-label="按工作区筛选" value={filter} onChange={event => { setFilter(event.target.value); setMore(undefined) }}>
              <option value="all">全部</option>
              <option value="private">私聊（未归区）</option>
              {page.workspaces.map(space => <option key={space.id} value={space.id}>{space.name}{space.archived ? '（已归档）' : ''}</option>)}
            </select>
          </label>
          <button type="button" className="v2-button" aria-haspopup="dialog" onClick={() => setDrawer({ mode: 'remember' })}>
            <V2Icon name="plus"/>记住一件事</button>
        </div>
        {!items.length && <p className="v2-quiet">{filter === 'all' ? '还没有记住你的私事。你在聊天里说过的个人情况，会在这里列出来。' : '这里还没有记忆。'}</p>}
        {items.length > 0 && <ul className="v2-memory-list" aria-label="记忆">{items.map(item =>
          <li key={item.factId} className="v2-memory-row" data-fact-id={item.factId}>
            <button type="button" className="v2-memory-open" aria-haspopup="dialog" aria-label={'查看记忆「' + item.text + '」'} onClick={() => open(item, 'detail')}>
              <strong>{item.text}</strong>
              <small><time dateTime={item.observedAt}>{readableTime(item.observedAt)}</time> · {item.readersLabel}</small>
            </button>
            <span className="v2-memory-tag">{KIND_LABEL[item.kind]} · {item.workspaceName}</span>
            <div className="v2-memory-actions">
              <button type="button" className="v2-link" aria-haspopup="dialog" onClick={() => open(item, 'source')}>原话</button>
              {!item.workspaceId && item.kind !== 'practice' && <button type="button" className="v2-link" aria-haspopup="dialog" onClick={() => open(item, 'assign')}>归到某区</button>}
              <button type="button" className="v2-link" aria-haspopup="dialog" onClick={() => open(item, 'detail')}>更多</button>
            </div>
          </li>)}</ul>}
        {next && <button type="button" className="v2-button" disabled={busy} onClick={() => { void loadMore() }}>再读 30 条</button>}
      </>}
    </div>
    {page && <div className="v2-settings-card">
      <div className="v2-settings-card-head">
        <span className="v2-settings-icon" data-mint><V2Icon name="shield"/></span>
        <div><h3>谁能用</h3><p>在某个区说的事，接口人和该区的 DSH 成员能用；私聊里说的，默认只有接口人能用。Codex、Claude Code 成员不会拿到你的私事。</p></div>
      </div>
      <p className="v2-settings-hint">忘记的事会删掉内容，只留指纹，以后不会从旧消息里学回来。</p>
      {page.forgotten.length > 0 && <>
        <h3>已忘记 {page.forgotten.length} 件</h3>
        <ul className="v2-memory-forgotten" aria-label="已忘记">{page.forgotten.map(row =>
          <li key={row.fingerprintId}><span><time dateTime={row.at}>{readableTime(row.at)}</time> 忘记</span>
            <button type="button" className="v2-link" disabled={busy} onClick={async () => {
              const result = await post({ action: 'remember_again', fingerprintId: row.fingerprintId })
              if (result.ok) done('已解除忘记标记。原话还在的会重新整理回来；原话已删的，请在聊天里再说一遍。')
              else if (result.conflict) setProblem(result.conflict)
            }}>重新记住</button></li>)}</ul>
      </>}
    </div>}
    {drawer && page && <MemoryDrawer drawer={drawer} page={page} item={drawer.mode === 'remember' ? undefined : find(drawer.factId)} busy={busy}
      post={post} setDrawer={setDrawer} done={done} close={close} restore={restore} filterWorkspace={filter !== 'all' && filter !== 'private' ? filter : undefined}/>}
  </div>
}

const TITLES: Record<Drawer['mode'], string> = { remember: '记住一件事', detail: '记忆详情', source: '原话', correct: '更正记忆', assign: '归到某区', restrict: '收窄范围', forget: '忘记这件事' }

function MemoryDrawer({ drawer, page, item, busy, post, setDrawer, done, close, restore, filterWorkspace }: {
  drawer: Drawer; page: MemoryListView; item?: MemoryItemRow; busy: boolean; post: Post; setDrawer: (next: Drawer | undefined) => void
  done: (text: string, back?: Drawer) => void; close: () => void; restore: (opener: Element | null) => void; filterWorkspace?: string
}) {
  const [conflict, setConflict] = useState('')
  useEffect(() => { setConflict('') }, [drawer.mode])
  // 409 之后重新读到的版本：表单（和草稿）留着，下一次提交按刚读到的版本与代次核对。
  const latestRevision = item?.revision, latestEpoch = page.epoch
  useEffect(() => {
    if (!conflict || drawer.mode === 'remember' || latestRevision === undefined) return
    if (latestRevision !== drawer.revision || latestEpoch !== drawer.epoch) setDrawer({ ...drawer, revision: latestRevision, epoch: latestEpoch })
  }, [conflict, latestRevision, latestEpoch, drawer, setDrawer])
  const body = () => {
    if (drawer.mode === 'remember') return <RememberForm page={page} busy={busy} filterWorkspace={filterWorkspace} submit={async (text, workspaceId) => {
      const result = await post({ action: 'remember', text, ...workspaceId && { workspaceId } })
      if (result.ok) done('已记住。')
      else if (result.conflict) setConflict(result.conflict)
    }}/>
    if (!item) return <p role="status">这条记忆已不在（可能已被忘记或更新），请关闭后重新查看。</p>
    const fact = { factId: drawer.factId, expectedRevision: drawer.revision }
    // 409：保留草稿，记下刚读到的新版本，请主人核对后再提交。
    const submit = async (payload: Record<string, unknown>, success: string, back = false) => {
      const result = await post({ ...payload, ...fact, ...payload.action !== 'correct' && payload.action !== 'forget' && { expectedEpoch: drawer.epoch } })
      // 自己这次改动换了代次（和版本）：回到详情时按回执记下，接着操作不会被自己的改动挡成 409。
      if (result.ok) { done(success, back ? { ...drawer, mode: 'detail', epoch: result.epoch, revision: result.revision ?? drawer.revision } : undefined); return }
      if (result.conflict) setConflict(result.conflict === STALE || /更新|代次/.test(result.conflict) ? STALE : result.conflict)
    }
    const members = page.members.filter(member => member.kind === 'dsh' && (!item.workspaceId || member.workspaceIds.includes(item.workspaceId))
      && !item.limitNames?.exclude?.some(row => row.key === 'staff:' + member.id))
    switch (drawer.mode) {
      case 'detail': return <>
        <blockquote>{item.text}</blockquote>
        <dl>
          <dt>类型</dt><dd>{KIND_LABEL[item.kind]}</dd>
          <dt>时间</dt><dd><time dateTime={item.observedAt}>{readableTime(item.observedAt)}</time></dd>
          <dt>属于</dt><dd>{item.workspaceName}</dd>
          <dt>谁能用</dt><dd>{item.readersLabel}</dd>
        </dl>
        {(item.limitNames?.only || item.limitNames?.exclude) && <ul className="v2-memory-limits" aria-label="你加的限制">
          {item.limitNames.only && <li><span>只给：{item.limitNames.only.map(row => row.name).join('、')}</span>
            <button type="button" className="v2-link" disabled={busy} onClick={() => { void submit({ action: 'unrestrict', clearOnly: true }, '已撤销“只给”的限制。', true) }}>撤销只给</button></li>}
          {item.limitNames.exclude?.map(row => <li key={row.key}><span>不给：{row.name}</span>
            <button type="button" className="v2-link" disabled={busy} aria-label={'撤销对' + row.name + '的排除'}
              onClick={() => { void submit({ action: 'unrestrict', exclude: [row.key] }, `已撤销对${row.name}的排除。`, true) }}>撤销排除</button></li>)}
        </ul>}
        <div className="v2-actions">
          <button type="button" className="v2-link" onClick={() => setDrawer({ ...drawer, mode: 'source' })}>原话</button>
          {item.kind !== 'practice' && <button type="button" className="v2-link" onClick={() => setDrawer({ ...drawer, mode: 'correct' })}>更正</button>}
          {!(item.limitNames?.only?.length === 1 && item.limitNames.only[0]!.key === 'liaison') && <button type="button" className="v2-link" disabled={busy}
            onClick={() => { void submit({ action: 'restrict', only: ['liaison'] }, '已收窄：现在只有接口人能用。', true) }}>只让接口人知道</button>}
          <button type="button" className="v2-link" onClick={() => setDrawer({ ...drawer, mode: 'restrict' })}>排除某位成员</button>
          {!item.workspaceId && item.kind !== 'practice' && <button type="button" className="v2-link" onClick={() => setDrawer({ ...drawer, mode: 'assign' })}>归到某区</button>}
          <button type="button" className="v2-link" onClick={() => setDrawer({ ...drawer, mode: 'forget' })}>忘记</button>
        </div>
      </>
      case 'source': return <MemorySource factId={item.factId} revision={item.revision} back={() => setDrawer({ ...drawer, mode: 'detail' })}/>
      case 'correct': return <CorrectForm item={item} busy={busy} submit={text => submit({ action: 'correct', text }, '已更正，旧说法停用。')}
        back={() => setDrawer({ ...drawer, mode: 'detail' })}/>
      case 'assign': return <ChoiceForm label="归到哪个区" busy={busy} button="归到这个区"
        note="该区的 DSH 成员都能用，Codex / Claude Code 成员不会拿到。已经归区的事不能再改到别的区。"
        options={page.workspaces.filter(space => !space.archived).map(space => ({ value: space.id, label: space.name }))}
        submit={workspaceId => submit({ action: 'assign_workspace', workspaceId }, `已归到「${page.workspaces.find(space => space.id === workspaceId)?.name ?? ''}」。`)}
        back={() => setDrawer({ ...drawer, mode: 'detail' })}/>
      case 'restrict': return <ChoiceForm label="不让谁知道" busy={busy} button="排除这位成员"
        note="只影响这位成员；接口人和其他成员照旧。"
        options={[...item.limitNames?.exclude?.some(row => row.key === 'liaison') ? [] : [{ value: 'liaison', label: '接口人' }],
          ...members.map(member => ({ value: 'staff:' + member.id, label: member.name }))]}
        submit={key => submit({ action: 'restrict', exclude: [key] }, '已排除。', true)}
        back={() => setDrawer({ ...drawer, mode: 'detail' })}/>
      case 'forget': return <>
        <blockquote>{item.text}</blockquote>
        <p>忘记后内容会删掉，只留指纹，以后谁都不会再用，也不会从旧消息里学回来。需要时可以“重新记住”。</p>
        <div className="v2-actions">
          <button type="button" className="v2-button primary" disabled={busy} onClick={() => { void submit({ action: 'forget' }, '已忘记，以后不再使用。') }}>忘记，以后不再使用</button>
          <button type="button" className="v2-link" onClick={() => setDrawer({ ...drawer, mode: 'detail' })}>返回</button>
        </div>
      </>
    }
  }
  return <ConnectorDrawer title={TITLES[drawer.mode]} side="right" close={close} restore={restore}>
    <div className="v2-memory-drawer">
      {conflict && <Issue text={conflict}/>}
      {conflict && item && drawer.mode !== 'remember' && <p className="v2-settings-hint">现在的内容：{item.text}（{item.readersLabel}）</p>}
      {body()}
    </div>
  </ConnectorDrawer>
}

function RememberForm({ page, busy, filterWorkspace, submit }: { page: MemoryListView; busy: boolean; filterWorkspace?: string
  submit: (text: string, workspaceId?: string) => Promise<void> }) {
  const [text, setText] = useState('')
  const [workspaceId, setWorkspaceId] = useState(filterWorkspace ?? '')
  const onSubmit = (event: FormEvent) => { event.preventDefault(); if (text.trim()) void submit(text.trim(), workspaceId || undefined) }
  return <form onSubmit={onSubmit}>
    <label>要记住的事<textarea value={text} maxLength={500} rows={3} onChange={event => setText(event.target.value)} required/></label>
    <label>属于<select value={workspaceId} onChange={event => setWorkspaceId(event.target.value)}>
      <option value="">私聊（只有接口人能用）</option>
      {page.workspaces.filter(space => !space.archived).map(space => <option key={space.id} value={space.id}>{space.name}（接口人和该区 DSH 成员能用）</option>)}
    </select></label>
    <div className="v2-actions"><button type="submit" className="v2-button primary" disabled={busy || !text.trim()}>记住</button></div>
  </form>
}

function CorrectForm({ item, busy, submit, back }: { item: MemoryItemRow; busy: boolean; submit: (text: string) => Promise<void>; back: () => void }) {
  const [text, setText] = useState(item.text)
  const onSubmit = (event: FormEvent) => { event.preventDefault(); if (text.trim() && text.trim() !== item.text) void submit(text.trim()) }
  return <form onSubmit={onSubmit}>
    <label>更正为<textarea value={text} maxLength={500} rows={3} onChange={event => setText(event.target.value)} required/></label>
    <p className="v2-settings-hint">更正会生成新版本，旧说法停用。</p>
    <div className="v2-actions">
      <button type="submit" className="v2-button primary" disabled={busy || !text.trim() || text.trim() === item.text}>保存更正</button>
      <button type="button" className="v2-link" onClick={back}>返回</button>
    </div>
  </form>
}

function ChoiceForm({ label, note, options, button, busy, submit, back }: { label: string; note: string; options: { value: string; label: string }[]
  button: string; busy: boolean; submit: (value: string) => Promise<void>; back: () => void }) {
  const [value, setValue] = useState(options[0]?.value ?? '')
  if (!options.length) return <><p>没有可以选的。</p><button type="button" className="v2-link" onClick={back}>返回</button></>
  return <form onSubmit={event => { event.preventDefault(); if (value) void submit(value) }}>
    <label>{label}<select value={value} onChange={event => setValue(event.target.value)}>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
    <p className="v2-settings-hint">{note}</p>
    <div className="v2-actions">
      <button type="submit" className="v2-button primary" disabled={busy || !value}>{button}</button>
      <button type="button" className="v2-link" onClick={back}>返回</button>
    </div>
  </form>
}

/** 原话：宿主核对原话还在、版本一致才返回含引文的那一段。 */
function MemorySource({ factId, revision, back }: { factId: string; revision: number; back: () => void }) {
  const { scope } = useContext(V2Client)
  const [state, setState] = useState<{ data?: MemorySourceView; gone?: string; error?: string }>({})
  useEffect(() => {
    let live = true
    hubRead(scope, scopedResource(scope, MEMORY + '/' + segment(factId) + '/source?revision=' + revision)).then(data => {
      if (!live) return
      if (!isMemorySource(data)) setState({ error: '原话返回的内容不完整，请重试。' })
      else setState({ data })
    }, error => {
      if (!live) return
      if (error instanceof ApiError && error.status === 404) setState({ gone: error.message || '原话已不在' })
      else setState({ error: error instanceof Error ? error.message : '读取原话失败，请重试。' })
    })
    return () => { live = false }
  }, [scope, factId, revision])
  return <>
    {!state.data && !state.gone && !state.error && <p role="status">正在读取原话…</p>}
    <Issue text={state.error}/>
    {state.gone && <p role="status">{state.gone}。原话已被删除或改过，这条记忆不再引用它。</p>}
    {state.data && !state.data.originals.length && <p>这条是在记忆页登记的，没有聊天原话。</p>}
    {state.data?.originals.map(original => <blockquote key={original.sourceId}>
      {original.text.slice(0, original.quoteStart)}<mark>{original.text.slice(original.quoteStart, original.quoteEnd)}</mark>{original.text.slice(original.quoteEnd)}
      <small>{original.channel === 'group' ? '工作区群聊' : original.channel === 'liaison' ? '接口人私聊' : '旧记录'}</small>
    </blockquote>)}
    <button type="button" className="v2-link" onClick={back}>返回</button>
  </>
}
