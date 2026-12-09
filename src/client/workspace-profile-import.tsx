import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { IMPORT_MAX, IMPORT_PROMPT, IMPORT_SOURCES } from '../core/onboarding.ts'
import {
  PROFILE_IMPORT_ROOT, PROFILE_PARAGRAPH_MAX, isProfileImportDetail, isProfileImportList, isProfileImportReceipt, isProfileItemReceipt, profileImportId,
  type ProfileImportDetail, type ProfileImportItem, type ProfileImportReceipt, type ProfileImportStatus, type ProfileImportTarget,
  type ProfileItemReceipt, type ProfileTargetVersion,
} from '../core/profile-import.ts'
import type { Scoped } from './superhub-api.ts'
import { segment, useV2Read, useV2Write } from './workspace-v2-api.ts'
import { Issue, readableTime, V2Icon } from './workspace-v2-elements.tsx'

const labels: Record<ProfileImportStatus, string> = {
  organizing: '正在整理', review: '待核对', processed: '已处理', failed: '整理失败',
}
const sourceLabels = { memory: '记忆', conversation: '对话', connector: '链接器原文', inference: '推断', unknown: '待核实' }
const categoryLabels = {
  identity: '身份与背景', stage: '当前阶段', preferences: '偏好', collaboration: '协作方式',
  principles: '原则', goal: '个人目标', person: '人物事实',
}
const reviewPath = (id: string) => PROFILE_IMPORT_ROOT + '/' + segment(id)
const itemPath = (importId: string, itemId: string) => reviewPath(importId) + '/items/' + segment(itemId)
const reviewOf = (value: Scoped, path: string): value is ProfileImportDetail =>
  isProfileImportDetail(value) && path === reviewPath(value.record.id)
const retryOf = (value: Scoped, path: string) => isProfileImportReceipt(value) && path === reviewPath(value.importId) + '/retry'
const decisionOf = (value: Scoped, path: string) => isProfileItemReceipt(value) && path === itemPath(value.importId, value.itemId)
const needsConfirmation = (item: ProfileImportItem) =>
  item.sourceType === 'inference' || item.sourceType === 'unknown' || item.proposal?.kind === 'clarify'
function targetLabel(target: ProfileImportTarget, options: ProfileImportTarget[]) {
  if (!target.current || !options.some(option => option.id !== target.id && option.label === target.label)) return target.label
  const excerpt = target.current.replace(/\s+/g, ' ').trim()
  return `${target.label} · ${excerpt.length > 60 ? excerpt.slice(0, 60) + '…' : excerpt}`
}

const profileStyle = `
.wv2 .v2-profile { width:min(100%,53rem); display:grid; gap:16px; margin-block:20px; }
.wv2 .v2-profile :is(.v2-profile-form,.v2-profile-item,.v2-profile-original) { min-width:0; padding:clamp(12px,2.5cqw,24px); }
.wv2 .v2-profile :is(.v2-profile-form,.v2-profile-item,section,.v2-profile-fields) { display:grid; gap:12px; }
.wv2 .v2-profile :is(.v2-profile-form,.v2-profile-item) label { display:grid; gap:4px; font-weight:550; min-width:0; }
.wv2 .v2-profile textarea { font-size:16px; }
.wv2 .v2-profile :is(.v2-quiet,.v2-eyebrow,.v2-issue) { padding-block:0; margin:0; }
.wv2 .v2-profile .v2-quiet { padding-inline:0; }
.wv2 .v2-profile .v2-issue { padding-block:7px; }
.wv2 .v2-profile :is(.v2-profile-status,.v2-profile-meta) { color:var(--v-muted); font-size:13px; }
.wv2 .v2-profile .v2-profile-meta { display:flex; align-items:baseline; flex-wrap:wrap; gap:4px 12px; }
.wv2 .v2-profile .v2-profile-heading { margin:0; font-size:16px; color:var(--v-ink); }
.wv2 .v2-profile .v2-profile-review-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px 16px; }
.wv2 .v2-profile .v2-profile-review-bar p { margin:0; }
.wv2 .v2-profile .v2-profile-history[open]>section { margin-top:12px; }
.wv2 .v2-profile summary { cursor:pointer; color:var(--hub-brand-text); font-weight:550; }
.wv2 .v2-profile :is(.v2-profile-quote,.v2-profile-value) { white-space:pre-wrap; overflow-wrap:anywhere; }
.wv2 .v2-profile .v2-profile-quote { margin:6px 0 0; padding-inline-start:10px; border-inline-start:2px solid var(--v-line); }
.wv2 .v2-profile .v2-profile-original pre { margin-block:8px 0; max-height:45dvh; overflow:auto; font:inherit; }
.wv2 .v2-profile .v2-profile-compare { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; margin:0; }
.wv2 .v2-profile .v2-profile-compare>div { min-width:0; padding:9px 12px; background:var(--v-tint); border-radius:6px; }
.wv2 .v2-profile .v2-profile-compare>div:only-child { grid-column:1/-1; }
.wv2 .v2-profile dt { color:var(--v-muted); font-size:13px; }
.wv2 .v2-profile dd { margin:4px 0 0; }
.wv2 .v2-profile .v2-profile-actions { margin-top:0; }
.wv2 .v2-profile .v2-profile-actions button { min-height:44px; }
@container(max-width:740px) { .wv2 .v2-profile .v2-profile-compare { grid-template-columns:minmax(0,1fr); } }
`

export function WorkspaceProfileImports({ selected, open }: { selected?: string; open: (id: string) => void }) {
  const list = useV2Read(PROFILE_IMPORT_ROOT, isProfileImportList, selected ? undefined : 6000)
  return <>
    <style>{profileStyle}</style>
    <div className="v2-profile" hidden={!!selected}>
      <ImportForm done={open}/>
      <section aria-labelledby="profile-import-history">
        <h2 id="profile-import-history">导入记录</h2>
        <Issue text={list.error} retry={list.refresh}/>
        {!list.data && !list.error && <p role="status" className="v2-quiet">正在读取导入记录…</p>}
        {list.data && (list.data.imports.length ? <div className="v2-card">
          {list.data.imports.map(record => <button type="button" key={record.id} className="v2-row" data-focus={'profile-' + record.id} onClick={() => open(record.id)}>
            <span className="v2-row-title"><strong>{record.source}</strong><V2Icon name="next"/></span>
            <small><time dateTime={record.at}>{readableTime(record.at)}</time> · {labels[record.status]}{record.pending > 0 && ` · ${record.pending} 条待核对`}</small>
          </button>)}
        </div> : <p className="v2-quiet">还没有导入记录。</p>)}
      </section>
    </div>
    {selected && (profileImportId.test(selected) ? <ImportReview key={selected} id={selected} open={open}/>
      : <p className="v2-empty">这份导入记录已不可用。</p>)}
  </>
}

function ImportForm({ done }: { done: (id: string) => void }) {
  const [source, setSource] = useState<string>(IMPORT_SOURCES[0])
  const [text, setText] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const prompt = useRef<HTMLDetailsElement>(null)
  const promptText = useRef<HTMLTextAreaElement>(null)
  // Pasted personal information only lives in this tab's React state until it reaches the current brain.
  const write = useV2Write(isProfileImportReceipt, false)
  const tooLong = text.length > IMPORT_MAX

  async function copy() {
    try {
      await navigator.clipboard.writeText(IMPORT_PROMPT)
      setCopyStatus('已复制提示词')
    } catch {
      if (prompt.current) prompt.current.open = true
      promptText.current?.focus()
      promptText.current?.select()
      setCopyStatus('提示词已选中，请手动复制')
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!text.trim() || tooLong) return
    const receipt = await write.post<ProfileImportReceipt>(PROFILE_IMPORT_ROOT, {source,text})
    if (receipt) {
      setText('')
      setCopyStatus('')
      done(receipt.importId)
    }
  }

  return <form className="v2-card v2-profile-form" onSubmit={submit}>
    <div className="v2-profile-fields">
      <p>把提示词发给你常用的助手，再贴回它对你的了解。</p>
      <div className="v2-actions v2-profile-actions">
        <button type="button" className="v2-button" onClick={() => { void copy() }}>复制提示词</button>
        <small role="status" className="v2-profile-status">{copyStatus}</small>
      </div>
      <details ref={prompt}><summary>查看提示词</summary>
        <textarea ref={promptText} value={IMPORT_PROMPT} rows={7} readOnly aria-label="给助手的提示词"/>
      </details>
    </div>
    <label>来源助手<select value={source} onChange={event => setSource(event.target.value)} disabled={write.busy}>
      {IMPORT_SOURCES.map(option => <option value={option} key={option}>{option}</option>)}
    </select></label>
    <label>助手的回答<textarea value={text} onChange={event => setText(event.target.value)} rows={8} readOnly={write.busy}
      placeholder="粘贴助手的完整回答" aria-describedby={tooLong ? 'profile-import-limit' : undefined}/></label>
    {tooLong && <p id="profile-import-limit" role="alert">每次最多导入 {IMPORT_MAX.toLocaleString('zh-CN')} 字，请分段提交。</p>}
    <Issue text={write.error}/>
    <div className="v2-actions"><button className="v2-button primary" disabled={!text.trim() || tooLong || write.busy}>
      {write.busy ? '正在提交…' : '整理并核对'}</button></div>
  </form>
}

interface EditDraft {
  text: string
  itemVersion: number
  targetId?: string
  targetVersion?: ProfileTargetVersion
}

function ImportReview({ id, open }: { id: string; open: (id: string) => void }) {
  const path = reviewPath(id)
  const query = useV2Read(path, reviewOf, 3000)
  const retry = useV2Write(retryOf, false)
  const [drafts, setDrafts] = useState<Record<string, EditDraft>>({})
  const [lastDecision, setLastDecision] = useState<ProfileItemReceipt>()
  const feedback = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => { if (lastDecision) feedback.current?.focus({preventScroll:true}) }, [lastDecision])
  const record = query.data?.record
  const items = record?.items ?? []
  const pending = items.filter(item => item.status === 'pending')
  const confirmed = pending.filter(item => !needsConfirmation(item))
  const uncertain = pending.filter(needsConfirmation)
  const linked = items.filter(item => item.status === 'covered' && item.proposal?.linked && !item.proposal.linked.recorded)
  const covered = items.filter(item => item.status === 'covered' && !linked.includes(item))
  const decided = items.filter(item => item.status === 'saved' || item.status === 'skipped')
  const arranging = retry.busy || record?.status === 'organizing'
  const canRetry = record?.status === 'failed' || record?.status === 'review' && pending.length > 0
  const unboundDrafts = record && !arranging ? Object.entries(drafts).filter(([id]) =>
    !items.some(item => item.id === id && item.status !== 'covered')) : []

  function editDraft(id: string, draft?: EditDraft) {
    setDrafts(current => {
      const next = {...current}
      if (draft) next[id] = draft
      else delete next[id]
      return next
    })
  }

  function showItem(item: ProfileImportItem) {
    return <ReviewItem key={item.id} importId={id} item={item} locked={arranging} refresh={query.refresh}
      draft={drafts[item.id]} edit={draft => editDraft(item.id, draft)} open={open} onDecision={setLastDecision}/>
  }

  return <div className="v2-profile" aria-label="核对资料">
    <Issue text={query.error} retry={query.refresh}/>
    {!record && !query.error && <p className="v2-quiet" role="status">正在读取导入记录…</p>}
    {record && <>
      <div className="v2-profile-review-bar">
        <div className="v2-profile-meta"><strong>{record.source}</strong><time dateTime={record.connector?.at ?? record.at}>
          {record.connector && '读取于 '}{readableTime(record.connector?.at ?? record.at)}
        </time><span role="status">{record.status === 'review' ? record.pending + ' 条待核对' : labels[record.status]}</span></div>
        {canRetry && <button type="button" className="v2-link" disabled={retry.busy} onClick={async () => {
          setLastDecision(undefined)
          await retry.post<ProfileImportReceipt>(path + '/retry', {})
          await query.refresh()
        }}>{retry.busy ? '正在整理…' : record.status === 'failed' ? '重新整理' : '重新整理待核对项'}</button>}
      </div>
      <Issue text={record.issue}/>
      <Issue text={retry.error}/>
      {lastDecision && <p ref={feedback} role="status" tabIndex={-1} className="v2-profile-status">
        {lastDecision.saved ? '已保存到' + lastDecision.saved.label : '已跳过这条建议。'}
      </p>}
      {record.status === 'processed' && !items.length && <p className="v2-empty">
        {record.connector ? '这次读取没有可核对的个人资料。' : '这份回答里没有可核对的个人资料。'}
      </p>}
      {confirmed.length > 0 && <section aria-label="核对条目">{confirmed.map(showItem)}</section>}
      {uncertain.length > 0 && <section aria-labelledby="profile-unverified">
        <h2 id="profile-unverified">待核实</h2>
        {uncertain.map(showItem)}
      </section>}
      {covered.length > 0 && <details className="v2-card v2-profile-original v2-profile-history">
        <summary>资料中已有（{covered.length}）</summary>
        <section aria-label="资料中已有">{covered.map(showItem)}</section>
      </details>}
      {linked.length > 0 && <details className="v2-card v2-profile-original v2-profile-history">
        <summary>已并入待核对建议（{linked.length}）</summary>
        <section aria-label="已并入待核对建议">{linked.map(showItem)}</section>
      </details>}
      {decided.length > 0 && <details className="v2-card v2-profile-original v2-profile-history">
        <summary>已处理的条目（{decided.length}）</summary>
        <section aria-label="已处理的条目">{decided.map(showItem)}</section>
      </details>}
      {unboundDrafts.map(([id, draft]) => <div key={id} className="v2-card v2-profile-item">
        <label>原建议已更新，编辑中的草稿<textarea readOnly rows={3} value={draft.text}/></label>
        <button type="button" className="v2-link" onClick={() => editDraft(id)}>清除这份草稿</button>
      </div>)}
      <details className="v2-card v2-profile-original"><summary>{record.connector ? '查看返回原文' : '查看完整回答'}</summary>
        <pre className="v2-profile-value" tabIndex={0}>{record.text}</pre>
      </details>
    </>}
  </div>
}

function ReviewItem({ importId, item, locked, refresh, draft, edit, open, onDecision }: {
  importId: string
  item: ProfileImportItem
  locked: boolean
  refresh: () => Promise<void>
  draft?: EditDraft
  edit: (draft?: EditDraft) => void
  open: (id: string) => void
  onDecision: (receipt: ProfileItemReceipt) => void
}) {
  const [choice, setChoice] = useState('')
  const [receipt, setReceipt] = useState<ProfileItemReceipt>()
  const write = useV2Write(decisionOf, false)
  const confirmed = receipt && receipt.version >= item.version ? receipt : item
  const needsReadback = confirmed.version > item.version
  const proposal = item.proposal
  const defaultTarget = item.targets.find(candidate => candidate.id === (draft?.targetId ?? confirmed.saved?.targetId))
    ?? item.targets.find(candidate => candidate.id === proposal?.targetId)
    ?? (item.targets.length === 1 ? item.targets[0] : undefined)
  const target = choice ? item.targets.find(candidate => candidate.id === choice) : defaultTarget
  const chooseTarget = item.targets.length > 1 || !!choice && !target && item.targets.length === 1
  const uncertain = needsConfirmation(item)
  const pending = confirmed.status === 'pending'
  const covered = confirmed.status === 'covered'
  const stalePlan = pending && proposal?.stale === true
  const staleDraft = draft && (draft.itemVersion !== item.version || draft.targetId !== target?.id || draft.targetVersion !== target?.version)
  const limit = item.category === 'goal' ? 200 : proposal ? PROFILE_PARAGRAPH_MAX : 1200
  const busy = locked || write.busy || needsReadback
  const before = stalePlan || confirmed.saved ? target?.current ?? proposal?.before : proposal?.before ?? (!proposal ? target?.current : undefined)
  const sourceLabel = proposal?.sourceLabel && proposal.sourceLabel !== proposal.label ? proposal.sourceLabel : undefined
  const compare = pending || !!draft
  const label = confirmed.saved?.label ?? proposal?.label ?? categoryLabels[item.category] + (item.subject ? ' · ' + item.subject : '')
  const evidence = [...new Set([item.quote, ...(proposal?.evidence ?? [])].filter(Boolean))]

  async function decide(action: 'save' | 'skip') {
    if (busy || covered) return
    const saving = action === 'save'
    const text = draft?.text ?? item.text
    if (saving && (!target || !text.trim() || text.length > limit || stalePlan || staleDraft || uncertain && !draft)) return
    const result = await write.post<ProfileItemReceipt>(itemPath(importId, item.id), {
      expectedVersion: draft?.itemVersion ?? item.version,
      action,
      ...(saving && target && {text, targetId:target.id, expectedTargetVersion:target.version}),
    })
    if (result) {
      edit(undefined)
      setChoice('')
      setReceipt(result)
      onDecision(result)
    }
    await refresh()
  }

  return <article className="v2-card v2-profile-item" aria-label={label}>
    <div className="v2-profile-meta"><h3 className="v2-profile-heading">{label}</h3>
      {pending && proposal?.kind === 'revise' && <span>改写段落</span>}
      {pending && proposal?.kind === 'add' && <span>新增段落</span>}
      {item.confidential && <span>机密</span>}
    </div>
    {covered && <p className="v2-profile-value">{proposal?.before ?? target?.current ?? item.text}</p>}
    {covered && proposal?.linked && <button type="button" className="v2-link"
      onClick={() => open(proposal.linked!.importId)}>{proposal.linked.recorded ? '查看原采纳记录' : '查看原待核对建议'}</button>}
    {confirmed.saved && <p className="v2-profile-value"><strong>已保存</strong> {confirmed.saved.text}</p>}
    {confirmed.status === 'skipped' && <p className="v2-profile-value"><strong>已跳过</strong> {item.text}</p>}
    {compare && <>
      {chooseTarget && <label>保存到<select value={target?.id ?? ''} disabled={busy || stalePlan} onChange={event => {
        const id = event.target.value
        setChoice(id)
        if (draft) edit({...draft, targetId:id, targetVersion:item.targets.find(candidate => candidate.id === id)?.version})
      }}>
        <option value="" disabled>选择目标资料</option>
        {item.targets.map(option => <option key={option.id} value={option.id}>
          {targetLabel(option, item.targets)}{option.match ? ' · 已记录' : ''}
        </option>)}
      </select></label>}
      {!chooseTarget && target && target.label !== label && <p className="v2-profile-status">保存到 {target.label}</p>}
      <dl className="v2-profile-compare">
        {before && <div><dt>{stalePlan && !target?.current ? '整理时的资料' : '现有资料'}
          {sourceLabel && ' · ' + sourceLabel}{!proposal && target?.match && ' · 已记录'}</dt><dd className="v2-profile-value">{before}</dd></div>}
        <div><dt>{proposal?.kind === 'revise' ? '改写后' : proposal?.kind === 'add' ? '拟新增' : '拟保存的文字'}</dt>
          <dd className="v2-profile-value">{item.text || '等待你补充'}</dd></div>
      </dl>
    </>}
    <details>
      <summary>查看依据</summary>
      <p className="v2-profile-status">{sourceLabels[item.sourceType]}</p>
      {evidence.length ? evidence.map(quote => <blockquote key={quote} className="v2-profile-quote">{quote}</blockquote>)
        : <p className="v2-profile-status">没有可核对的原句。</p>}
      {proposal?.references?.map(({importId,source,quote}) => <div key={importId + ':' + quote}>
        <button type="button" className="v2-link" onClick={() => open(importId)}>{source} · 查看来源</button>
        <blockquote className="v2-profile-quote">{quote}</blockquote>
      </div>)}
    </details>
    {stalePlan && <p className="v2-issue" role="status">{proposal?.targetId
      ? '目标资料已经更新。请重新整理待核对项，再核对新段落。'
      : '这条建议还需要和当前档案比对。请先重新整理待核对项。'}</p>}
    {pending && !stalePlan && item.targets.length === 0 && <p className="v2-profile-status">目标位置待核实，可重新整理这条建议。</p>}
    {pending && !stalePlan && proposal?.reason && <p className="v2-profile-status">{proposal.reason}</p>}
    {draft && <label>确认后的文字<textarea rows={4} value={draft.text} readOnly={write.busy} maxLength={limit}
      onChange={event => edit({...draft,text:event.target.value})}/></label>}
    {staleDraft && !stalePlan && <div className="v2-issue" role="status"><span>资料已有更新，请核对现有段落和正在编辑的文字。</span>
      {target && <button type="button" className="v2-link" disabled={busy}
        onClick={() => edit({...draft, itemVersion:item.version, targetId:target.id, targetVersion:target.version})}>已核对现值</button>}
    </div>}
    <Issue text={write.error}/>
    {!covered && <div className="v2-actions v2-profile-actions">
      {draft ? <>
        <button type="button" className="v2-button primary" disabled={busy || !target || !draft.text.trim() || draft.text.length > limit || stalePlan || !!staleDraft} onClick={() => { void decide('save') }}>
          {write.busy ? '正在保存…' : '保存'}</button>
        <button type="button" className="v2-link" disabled={write.busy} onClick={() => edit(undefined)}>取消修改</button>
      </> : <>
        {pending && !uncertain && <button type="button" className="v2-button primary"
          disabled={busy || !target || !item.text.trim() || item.text.length > limit || stalePlan} onClick={() => { void decide('save') }}>
          {target?.match && !proposal ? '确认已有资料' : '采纳'}</button>}
        {item.targets.length > 0 && <button type="button" className="v2-link" disabled={busy || stalePlan} onClick={() => edit({
          text:confirmed.saved?.text ?? item.text, itemVersion:item.version, targetId:target?.id, targetVersion:target?.version,
        })}>{uncertain && pending ? '核实并编辑' : '修改'}</button>}
        {pending && <button type="button" className="v2-link" disabled={busy} onClick={() => { void decide('skip') }}>跳过</button>}
      </>}
    </div>}
  </article>
}
