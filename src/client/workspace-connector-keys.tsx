import { useContext, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react'
import { CONNECTOR_KEY_LABEL_MAX, CONNECTOR_SECRET_MAX, connectorMayWrite, findConnectorSecrets, type ConnectorKey } from '../core/connector-studio.ts'
import { ApiError } from './api.ts'
import { requestId } from './request-id.ts'
import { CONNECTOR_KEYS, isConnectorKeyDeletion, isConnectorKeys, writeConnectorKey, type ConnectorVersion } from './workspace-connectors-api.ts'
import { segment, useV2Read, useV2Write, V2Client } from './workspace-v2-api.ts'
import { Issue, V2Icon } from './workspace-v2-elements.tsx'

export function ConnectorDrawer({ title, caption, side, close, restore, children }: {
  title: string; caption?: string; side: 'left' | 'right'; close: () => void; restore: (opener: Element|null) => void; children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const restoreRef = useRef(restore)
  restoreRef.current = restore
  useLayoutEffect(() => {
    const node = dialog.current!
    const opener = document.activeElement
    node.showModal()
    return () => {
      node.close()
      requestAnimationFrame(() => restoreRef.current(opener))
    }
  }, [])
  useLayoutEffect(() => { heading.current?.focus({preventScroll:true}) }, [title])
  return <dialog ref={dialog} className="connector-drawer" data-side={side} aria-label={title}
    onCancel={event => {event.preventDefault(); close()}}>
    <header>{caption && <span className="connector-kicker"><V2Icon name="lock"/>{caption}</span>}
      <button className="connector-icon" type="button" onClick={close} aria-label={'关闭' + title}><V2Icon name="close"/></button></header>
    <div className="connector-drawer-body"><h2 ref={heading} tabIndex={-1}>{title}</h2>{children}</div>
  </dialog>
}

export function OperationScope({version}: {version: ConnectorVersion}) {
  const mayWrite = connectorMayWrite(version.method,version.effect)
  const permission = version.effect === 'write' ? '写入' : mayWrite ? '可能写入' : '读取'
  return <><dl className="connector-facts">
    <dt>服务</dt><dd>{version.service}</dd>
    <dt>资源</dt><dd>{version.resource}</dd>
    <dt>权限</dt><dd>{version.operation} · {permission}</dd>
    <dt>目标</dt><dd>{version.method} {version.target}</dd>
    {version.credentialLabel && <><dt>账号</dt><dd>{version.credentialLabel}</dd></>}
    {version.credentialHeader && <><dt>凭据位置</dt><dd>{version.credentialHeader}</dd></>}
    {version.outputMode === 'content' && <><dt>结果</dt><dd>在此对话中显示读取内容节选</dd></>}
    {version.calendar && <><dt>日历</dt><dd>{version.calendar === 'busy' ? '仅忙闲' : '日程详情'}</dd></>}
  </dl>{version.inputs !== undefined && <details className="connector-manage" open={mayWrite || undefined}>
    <summary>请求参数 <V2Icon name="down"/></summary><pre>{JSON.stringify(version.inputs,null,2)}</pre></details>}</>
}

type KeyDraft = { label: string; value: string } | { id: string; value: string }

function KeyForm({ keyInfo, transfer, busy, cancel, save }: {
  keyInfo?: ConnectorKey; transfer: RefObject<string[]>; busy: boolean; cancel: () => void; save: (draft: KeyDraft) => void
}) {
  const label = useRef<HTMLInputElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const [issue,setIssue] = useState('')
  useLayoutEffect(() => {
    const input = field.current!
    // Populate the confined password control without storing its value in React state.
    if (!keyInfo) input.value = transfer.current.shift() ?? ''
    const initialFocus = label.current ?? input
    initialFocus.focus({preventScroll:true})
    return () => { input.value = '' }
  }, [keyInfo,transfer])
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !field.current) return
    const value = field.current.value
    const name = label.current?.value.trim() ?? ''
    if (!value.trim() || value.length > CONNECTOR_SECRET_MAX) { setIssue('请检查密钥内容。'); field.current.focus(); return }
    if (!keyInfo && (!name || findConnectorSecrets(name).length || name.includes(value))) {
      setIssue('请使用容易识别的名称，密钥请填在下方。')
      if (label.current) {label.current.value = ''; label.current.focus()}
      return
    }
    field.current.value = ''
    setIssue('')
    save(keyInfo ? {id:keyInfo.id,value} : {label:name,value})
  }
  return <form className="connector-key-form" onSubmit={submit}>
    <h3>{keyInfo ? '替换密钥' : '新增密钥'}</h3>
    {keyInfo ? <p className="connector-muted">{keyInfo.label} · {keyInfo.bindings.length} 处绑定</p>
      : <label>密钥名称<input ref={label} autoComplete="off" spellCheck={false} maxLength={CONNECTOR_KEY_LABEL_MAX}
        placeholder="例如，工作账号" required readOnly={busy}/></label>}
    <label>{keyInfo ? '新密钥' : '密钥'}<input ref={field} type="password" autoComplete="new-password" spellCheck={false}
      autoCapitalize="none" maxLength={CONNECTOR_SECRET_MAX} required readOnly={busy}/></label>
    <Issue text={issue}/>
    <div className="connector-actions"><button type="submit" className="v2-button primary" disabled={busy}>{busy ? '正在保存…' : '保存密钥'}</button>
      <button type="button" className="v2-button" onClick={cancel} disabled={busy}>取消录入</button></div>
  </form>
}

export function ConnectorKeyPanel({ target, targetChanged, transfer, startAdd, authorityBusy, authorityError, bind, unbind }: {
  target?: {id: string; version: ConnectorVersion}; targetChanged?: boolean; transfer: RefObject<string[]>; startAdd: boolean;
  authorityBusy: boolean; authorityError?: string; bind?: (version: ConnectorVersion, keyId: string) => Promise<boolean>; unbind: (id: string, keyId: string) => Promise<boolean>
}) {
  const {scope,revoke} = useContext(V2Client)
  const list = useV2Read(CONNECTOR_KEYS,isConnectorKeys)
  const remove = useV2Write(isConnectorKeyDeletion)
  const canStore = list.data?.secure === true && globalThis.isSecureContext
  const [editor,setEditor] = useState<'add' | ConnectorKey | undefined>(startAdd ? 'add' : undefined)
  const [formNumber,setFormNumber] = useState(0)
  const [confirm,setConfirm] = useState<string>()
  const [busy,setBusy] = useState(false)
  const [issue,setIssue] = useState('')
  const [notice,setNotice] = useState('')
  const inFlight = useRef<AbortController>(undefined)
  const saveAttempt = useRef<{target: string; requestId: string}>(undefined)
  const add = useRef<HTMLButtonElement>(null)
  const focusKey = useRef<{id: string; action: 'bind' | 'manage'}>(undefined)
  const keyList = useRef<HTMLUListElement>(null)
  useLayoutEffect(() => () => { inFlight.current?.abort(); transfer.current.length = 0 }, [transfer])
  useLayoutEffect(() => { saveAttempt.current = undefined }, [editor])
  useLayoutEffect(() => {
    if (list.data?.secure === false) {transfer.current.length = 0; setEditor(undefined)}
  }, [list.data?.secure,transfer])
  useLayoutEffect(() => {
    if (editor || !focusKey.current || !list.data) return
    const pointed = focusKey.current
    const card = Array.from(keyList.current?.children ?? []).find(item => (item as HTMLElement).dataset.keyId === pointed.id)
    const button = card?.querySelector<HTMLElement>(pointed.action === 'bind' ? '[data-bind-key]' : 'summary')
    if (button || !list.data.keys.some(item => item.id === pointed.id)) {
      focusKey.current = undefined
      const focus = button ?? add.current
      focus?.focus({preventScroll:true})
    }
  }, [editor,list.data])

  function abandon() {
    transfer.current.length = 0
    setEditor(undefined); setIssue('')
    requestAnimationFrame(() => add.current?.focus({preventScroll:true}))
  }
  async function save(draft: KeyDraft) {
    if (!canStore || inFlight.current) return
    const draftTarget = 'id' in draft ? `replace:${draft.id}` : `add:${draft.label}`
    const previous = saveAttempt.current
    const id = previous?.target === draftTarget ? previous.requestId : requestId()
    saveAttempt.current = {target:draftTarget,requestId:id}
    const controller = new AbortController()
    inFlight.current = controller
    setBusy(true); setIssue(''); setNotice('')
    try {
      const saved = await writeConnectorKey(scope,draft,id,controller.signal)
      if (controller.signal.aborted) return
      saveAttempt.current = undefined
      setNotice('id' in draft ? '密钥已替换。' : '密钥已保存。')
      await list.refresh()
      if (controller.signal.aborted) return
      if (transfer.current.length) setFormNumber(number => number + 1)
      else {
        focusKey.current = {id:saved.id,action:target ? 'bind' : 'manage'}
        setEditor(undefined)
      }
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof ApiError && error.status === 401) revoke(error.message)
      else setIssue(error instanceof Error ? error.message : '密钥保存状态待核对，请重新读取。')
      await list.refresh()
    } finally {
      inFlight.current = undefined
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  async function deleteKey(id: string) {
    const result = await remove.post(CONNECTOR_KEYS + '/' + segment(id) + '/delete',{})
    if (!result) return
    setConfirm(undefined); setNotice('密钥已删除。')
    await list.refresh()
    add.current?.focus({preventScroll:true})
  }
  const keys = list.data?.keys ?? []
  const updating = busy || authorityBusy || remove.busy
  const canEdit = canStore && list.data?.available === true && !list.error
  return <>
    <p className="connector-drawer-intro">在这里保存凭据，选择允许使用它的链接器。</p>
    {target && <section className="connector-claim" aria-label="本次授权范围"><h3>本次授权范围</h3><OperationScope version={target.version}/></section>}
    {targetChanged && <Issue text="链接器的授权范围已更新，请回到对话核对新版本。"/>}
    {list.data?.secure === false && <p className="connector-callout">请在电脑上的 DSH 或通过 HTTPS 打开 SuperHub 来新增或更换密钥。</p>}
    {list.data && !list.data.available && <p className="connector-callout">DSH 凭据服务暂时不可用。</p>}
    <Issue text={list.error} retry={list.refresh}/>
    <Issue text={issue || authorityError || remove.error}/>
    {notice && <p className="connector-notice" role="status">{notice}</p>}
    {editor && canStore && list.data?.available !== false ? <KeyForm key={formNumber} keyInfo={editor === 'add' ? undefined : editor}
      transfer={transfer} busy={updating} cancel={abandon} save={draft => void save(draft)}/>
      : <><div className="connector-key-tools"><h3>已保存的密钥</h3><button type="button" className="v2-button" ref={add} disabled={!canEdit || updating}
        onClick={() => {setEditor('add');setNotice('');setIssue('')}}><V2Icon name="plus"/>新增密钥</button></div>
      {!list.data && !list.error && <p role="status" className="connector-muted">正在读取密钥…</p>}
      {list.data && !keys.length && <div className="connector-empty-keys"><span className="connector-symbol mint"><V2Icon name="key"/></span>
        <h3>还没有保存密钥</h3><p className="connector-muted">可以用服务商提供的 Token 或 API Key 新增一项。</p></div>}
      <ul className="connector-key-list" ref={keyList}>{keys.map(item => {
        const bound = target && item.id === target.version.keyId && target.version.authorized
        return <li key={item.id} className="connector-key-card" data-key-id={item.id}>
          <div className="connector-key-row"><div className="connector-key-name"><span className="connector-symbol mint"><V2Icon name="key"/></span>
            <div><strong>{item.label}</strong><small>{item.configured ? '已保存' : '凭据不可用'} · {item.bindings.length ? `${item.bindings.length} 处绑定` : '尚未绑定'}</small></div></div>
            {target && bind && (bound ? <span className="connector-muted">已用于此版本</span>
              : <button type="button" className="v2-button primary" data-bind-key disabled={updating || !item.configured || !!list.error}
                onClick={() => void bind(target.version,item.id)}>绑定到此链接器</button>)}</div>
          <details className="connector-manage"><summary>管理密钥 <V2Icon name="down"/></summary>
            {item.bindings.length > 0 && <ul className="connector-key-bindings">{item.bindings.map(binding => <li key={binding.id}>
              <span>{binding.title}</span><button type="button" className="v2-link" disabled={updating}
                onClick={async () => {if (await unbind(binding.id,item.id)) {setNotice('已撤回此密钥对该链接器的授权。');await list.refresh()}}}>解除密钥绑定</button>
            </li>)}</ul>}
            <div className="connector-actions"><button type="button" className="v2-button" disabled={updating || !canEdit}
              onClick={() => {setEditor(item);setNotice('');setIssue('')}}>替换密钥</button>
              <button type="button" className="v2-link connector-danger" disabled={updating} onClick={() => setConfirm(item.id)}>删除密钥</button></div>
            {confirm === item.id && <div className="connector-callout">
              <p>删除「{item.label}」{item.bindings.length > 0 && `并撤销 ${item.bindings.length} 个本脑链接器对此密钥的使用` }？</p>
              <div className="connector-actions"><button type="button" className="v2-button" disabled={updating} onClick={() => void deleteKey(item.id)}>确认删除</button>
                <button type="button" className="v2-link" onClick={() => setConfirm(undefined)}>保留密钥</button></div>
            </div>}
          </details>
        </li>
      })}</ul></>}
    <p className="connector-muted connector-vault-foot">密钥原文由 DSH 凭据服务保管。模型看到的是别名、授权状态和获准的业务结果。</p>
  </>
}
