import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { workspaceArchived, type V2Workspace } from '../core/workspace-v2.ts'
import { recommendWorkspaceIcon, workspaceIconLabel, type WorkspaceIcon as IconId } from '../core/workspace-icons.ts'
import { WORKSPACE_COLOR_LABELS, type WorkspaceColor } from '../core/workspace-colors.ts'
import type { Scoped } from './superhub-api.ts'
import { WorkspaceColorMark, WorkspaceColorPicker } from './workspace-color.tsx'
import { WorkspaceIcon, WorkspaceIconPicker } from './workspace-icon.tsx'
import { segment, useV2Write, V2_ROOT } from './workspace-v2-api.ts'
import { Issue, useArchived, V2Dialog, V2Icon } from './workspace-v2-elements.tsx'

interface Draft { name: string; goal: string; icon: IconId | null; color?: WorkspaceColor }
type WorkspaceReceipt = Scoped & { workspace: V2Workspace }
const labels = {name:'工作区名称', goal:'当前目标', icon:'工作区头像', color:'工作区颜色'} satisfies Record<keyof Draft, string>
const keys = ['name', 'goal', 'icon', 'color'] as const

function fieldsOf(workspace?: V2Workspace): Draft {
  return {name:workspace?.name ?? '', goal:workspace?.goal ?? '', icon:workspace?.iconMode === 'manual' ? workspace.icon ?? null : null,
    color:workspace?.color}
}

function describeField(draft: Draft, key: keyof Draft) {
  if (key === 'icon') return draft.icon ? workspaceIconLabel(draft.icon) : '自动推荐'
  if (key === 'color') return draft.color ? WORKSPACE_COLOR_LABELS[draft.color] : '未分配'
  return draft[key] || '（空）'
}

function WorkspaceFields({value, change, disabled}: {value: Draft; change: (value: Draft) => void; disabled: boolean}) {
  return <>
    <label>工作区名称<input name="name" required maxLength={160} placeholder="例如，产品研发" value={value.name} disabled={disabled}
      onChange={event => change({...value, name:event.currentTarget.value})}/></label>
    <label>当前目标（选填）<textarea name="goal" maxLength={4000} placeholder="你希望团队达成什么结果？" value={value.goal} disabled={disabled}
      onChange={event => change({...value, goal:event.currentTarget.value})}/><small className="v2-quiet">成员执行时会参考当前目标。</small></label>
    <WorkspaceIconPicker recommendation={recommendWorkspaceIcon(value.name,value.goal)} selected={value.icon ?? undefined}
      choose={icon => change({...value, icon:icon ?? null})} disabled={disabled}/>
  </>
}

export function CreateSpace({close, done}: {close: () => void; done: (id: string) => Promise<void>}) {
  const write = useV2Write()
  const [draft, setDraft] = useState(() => fieldsOf())
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const owner = String(new FormData(event.currentTarget).get('owner') ?? '').trim()
    const result = await write.post<WorkspaceReceipt>(V2_ROOT, {
      name:draft.name.trim(), goal:draft.goal.trim(), owner, ...(draft.icon && {icon:draft.icon}),
    })
    if (result) await done(result.workspace.id)
  }
  return <V2Dialog title="创建工作区" close={close}><form onSubmit={submit}>
    <WorkspaceFields value={draft} change={setDraft} disabled={write.busy}/>
    <label>负责人<input name="owner" required maxLength={160} defaultValue="我" disabled={write.busy}/></label>
    <Issue text={write.error}/>
    <button className="v2-button primary" disabled={write.busy}>{write.busy ? '正在创建…' : '创建并进入'}</button>
  </form></V2Dialog>
}

export function EditSpace({workspace, close, saved, refresh}: {
  workspace: V2Workspace; close: () => void; saved: (workspace: V2Workspace) => void; refresh: () => Promise<void>
}) {
  const readOnly = useArchived() || workspaceArchived(workspace)
  const write = useV2Write()
  const [base, setBase] = useState(() => fieldsOf(workspace))
  const [draft, setDraft] = useState(base)
  const next = {...draft, name:draft.name.trim(), goal:draft.goal.trim()}
  const live = fieldsOf(workspace)
  const changed = keys.filter(key => next[key] !== base[key])
  const conflicts = changed.filter(key => live[key] !== base[key])
  const reviewCurrent = () => {
    setDraft({...live, ...Object.fromEntries(changed.map(key => [key, draft[key]]))})
    setBase(live)
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!changed.length || readOnly) return
    const expected = Object.fromEntries(changed.map(key => [key, base[key]]))
    const result = await write.post<WorkspaceReceipt>(V2_ROOT + '/' + segment(workspace.id) + '/edit', {
      ...Object.fromEntries(changed.map(key => [key, next[key]])), expected,
    }, refresh)
    if (result) saved(result.workspace)
    else await refresh()
  }
  return <V2Dialog title="编辑工作区" meta={workspace.name} close={close}><form onSubmit={submit}>
    <WorkspaceFields value={draft} change={setDraft} disabled={write.busy || readOnly}/>
    {draft.color && <WorkspaceColorPicker value={draft.color} choose={color => setDraft({...draft,color})} disabled={write.busy || readOnly}/>}
    {readOnly && <Issue text="工作区已归档，恢复后可继续编辑。"/>}
    {!readOnly && conflicts.length > 0 && <div className="v2-issue v2-workspace-conflict" role="status">
      <p>其他页面已保存这些值：</p>
      <dl>{conflicts.map(key => <div key={key}><dt>{labels[key]}</dt>
        <dd>{describeField(live,key)}</dd></div>)}</dl>
      <button className="v2-button" type="button" disabled={write.busy} onClick={event => {
        reviewCurrent()
        event.currentTarget.form?.querySelector<HTMLInputElement>('input[name="name"]')?.focus({preventScroll:true})
      }}>保留我的输入并核对当前值</button>
    </div>}
    {!readOnly && !conflicts.length && <Issue text={write.error} retry={refresh}/>}
    <button className="v2-button primary" disabled={write.busy || readOnly || !changed.length}>{write.busy ? '正在保存…' : '保存修改'}</button>
  </form></V2Dialog>
}

interface OrderDraft { expected: string[]; order: string[] }
type Move = 'up' | 'down'
const sameOrder = (a: string[], b: string[]) => a.length === b.length && a.every((id, index) => id === b[index])
const isOrderReceipt = (value: Scoped) => 'order' in value && Array.isArray(value.order)
  && value.order.every(id => typeof id === 'string' && !!id) && new Set(value.order).size === value.order.length

export function ManageWorkspaces({spaces, close, refresh}: {spaces: V2Workspace[]; close: () => void; refresh: () => Promise<void>}) {
  const [draft, setDraft] = useState<OrderDraft>()
  const [editing, setEditing] = useState<string>()
  const [status, setStatus] = useState('')
  const [showError, setShowError] = useState(false)
  const [dragging, setDragging] = useState<string>()
  const [over, setOver] = useState<string>()
  const list = useRef<HTMLOListElement>(null)
  const pendingFocus = useRef<{id: string; action: Move | 'edit'}>(undefined)
  const write = useV2Write(isOrderReceipt)
  const active = spaces.filter(space => !workspaceArchived(space))
  const liveOrder = active.map(space => space.id)
  const stale = !!draft && !sameOrder(liveOrder, draft.expected) && !sameOrder(liveOrder, draft.order)
  const ranks = new Map(draft?.order.map((id, index) => [id, index]))
  const visible = draft ? active.toSorted((a, b) => (ranks.get(a.id) ?? active.length) - (ranks.get(b.id) ?? active.length)) : active
  const editSpace = spaces.find(space => space.id === editing)

  useLayoutEffect(() => {
    if (editSpace || !pendingFocus.current) return
    const {id, action} = pendingFocus.current
    pendingFocus.current = undefined
    const row = Array.from(list.current?.children ?? []).find(node => (node as HTMLElement).dataset.workspaceRow === id)
    const target = row?.querySelector<HTMLButtonElement>(`[data-action="${action}"]:enabled`)
      ?? row?.querySelector<HTMLButtonElement>('[data-action="up"]:enabled,[data-action="down"]:enabled')
      ?? row?.querySelector<HTMLButtonElement>('button:enabled')
    target?.focus({preventScroll:true})
    target?.scrollIntoView({block:'nearest'})
  })

  function move(id: string, to: number, direction?: Move) {
    if (write.busy || stale || to < 0 || to >= visible.length) return
    const from = visible.findIndex(space => space.id === id)
    if (from < 0 || from === to) return
    const order = visible.map(space => space.id)
    order.splice(from, 1)
    order.splice(to, 0, id)
    const expected = draft?.expected ?? liveOrder
    if (direction) pendingFocus.current = {id, action:direction}
    setDraft(sameOrder(expected, order) ? undefined : {expected, order})
    setShowError(false)
    setStatus(`「${visible[from]!.name}」已移到第 ${to + 1} 位。`)
  }
  function endDrag() { setDragging(undefined); setOver(undefined) }

  if (editSpace) {
    const returnToList = () => {
      pendingFocus.current = {id:editSpace.id, action:'edit'}
      setEditing(undefined)
    }
    return <EditSpace key={editSpace.id} workspace={editSpace} close={returnToList} refresh={refresh}
      saved={space => { setStatus('已更新「' + space.name + '」。'); returnToList() }}/>
  }
  const canMove = visible.length > 1 && !write.busy && !stale
  return <V2Dialog title="管理工作区" close={close}>
    {visible.length > 1 && <p className="v2-quiet"><span className="v2-workspace-drag-instruction">拖动工作区，或</span>用上移、下移按钮调整，完成后保存顺序。</p>}
    {!visible.length && <p className="v2-quiet">没有进行中的工作区。</p>}
    <ol ref={list} className="v2-workspace-management-list" aria-label="活动工作区顺序" role="list">
      {visible.map((space, index) => <li key={space.id} data-workspace-row={space.id} data-drop-target={over === space.id || undefined}
        onDragOver={event => {
          if (!dragging || dragging === space.id || !canMove) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'move'
          setOver(space.id)
        }}
        onDrop={event => {
          if (!dragging) return
          event.preventDefault()
          move(dragging, index)
          endDrag()
        }}>
        {visible.length > 1 && <span className="v2-workspace-grip" draggable={canMove} aria-hidden="true" onDragEnd={endDrag}
          onDragStart={event => {
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData('text/plain', space.id)
            setDragging(space.id)
          }}><V2Icon name="grip"/></span>}
        <WorkspaceIcon icon={space.icon ?? recommendWorkspaceIcon(space.name, space.goal)}/>
        <span className="v2-space-description"><strong className="v2-workspace-marked-title">
          <WorkspaceColorMark color={space.color} title={space.name}/><span>{space.name}</span></strong>
          {visible.some(other => other.id !== space.id && other.name === space.name) && <small>{space.goal || space.owner}</small>}</span>
        <div className="v2-workspace-row-actions">
          <button className="v2-button" type="button" data-action="edit" aria-label={'编辑 ' + space.name} disabled={write.busy} onClick={() => setEditing(space.id)}>
            <V2Icon name="pencil"/></button>
          {visible.length > 1 && <>
            <button className="v2-button" type="button" data-action="up" aria-label={'上移 ' + space.name}
              disabled={!canMove || index === 0} onClick={() => move(space.id, index - 1, 'up')}><V2Icon name="down"/></button>
            <button className="v2-button" type="button" data-action="down" aria-label={'下移 ' + space.name}
              disabled={!canMove || index === visible.length - 1} onClick={() => move(space.id, index + 1, 'down')}><V2Icon name="down"/></button>
          </>}
        </div>
      </li>)}
    </ol>
    <Issue text={stale ? '工作区列表或顺序已变更，请重新读取后再排序。' : draft && showError ? write.error : undefined}/>
    <div className="v2-actions v2-workspace-order-actions">
      {visible.length > 1 && <button type="button" className="v2-button primary" disabled={!draft || stale || write.busy} onClick={async () => {
        if (!draft) return
        setShowError(true)
        if (await write.post(V2_ROOT + '/order', {expected:draft.expected, order:draft.order}, refresh)) {
          setDraft(undefined); setStatus('工作区顺序已保存。')
        } else await refresh()
      }}>{write.busy ? '正在保存…' : '保存顺序'}</button>}
      {draft && <button className="v2-link" type="button" disabled={write.busy} onClick={async () => {
        await refresh(); setDraft(undefined); setStatus('已显示当前保存的工作区顺序。')
      }}>重新读取顺序</button>}
    </div>
    <p className="v2-quiet" role="status">{status}</p>
  </V2Dialog>
}
