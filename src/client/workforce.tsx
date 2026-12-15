import { useContext, useEffect, useRef, useState } from 'react'
import { deviceLabel, isDeviceList, isWorkforceDevice } from './workforce-devices.ts'
import { WORKFORCE_FILE_NOTE } from './workforce-files.ts'
import type { WorkforceStatus } from '../dsh/workforce-protocol.ts'
import { scopedResource, V2Client } from './workspace-v2-api.ts'
import { api, ApiError, chiefApiBase } from './api.ts'

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const named = (v: unknown) => object(v) && typeof v.deviceId === 'string' && !!v.deviceId && typeof v.name === 'string'
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const timestamp = (v: unknown) => count(v) && Number.isFinite(new Date(v).getTime())
const dateText = (at: number) => new Date(at).toLocaleString('zh-CN', {hour12:false})

export function isNodeStatus(v: unknown): v is NonNullable<WorkforceStatus['node']> {
  return object(v) && typeof v.name === 'string' && typeof v.connected === 'boolean' && typeof v.confirmed === 'boolean'
    && count(v.active) && (v.pendingEvents === undefined || count(v.pendingEvents))
    && (v.lastSeenAt === undefined || timestamp(v.lastSeenAt)) && (v.retryAt === undefined || timestamp(v.retryAt))
    && (v.centerHost === undefined || typeof v.centerHost === 'string' && /^[a-z0-9.:[\]_-]+$/i.test(v.centerHost))
    && (v.issue === undefined || typeof v.issue === 'string' && !!v.issue && v.issue.length <= 200)
}

function validManagement({device,details,assignments}: Record<string,unknown>) {
  return (device === undefined || isWorkforceDevice(device))
    && (assignments === undefined || device !== undefined && Array.isArray(assignments) && assignments.every(row =>
      object(row) && typeof row.workspace === 'string' && !!row.workspace && typeof row.member === 'string' && !!row.member))
    && (details === undefined || device !== undefined && object(details) && count(details.pending) && count(details.stopping)
      && typeof details.context === 'boolean' && (details.pairedAt === undefined || timestamp(details.pairedAt))
      && (details.lastSeenAt === undefined || timestamp(details.lastSeenAt)))
}

export function isWorkforceStatus(v: unknown): v is WorkforceStatus {
  if (!object(v) || !validManagement(v)) return false
  const {device,devices,managed,pending,node,invitation,invite} = v
  if (node !== undefined) return isNodeStatus(node) && [device,devices,managed,pending,invitation,invite].every(item=>item === undefined)
  if (devices !== undefined && !isDeviceList(devices)) return false
  if (managed !== undefined && (!Array.isArray(managed) || !managed.every(row=>object(row) && validManagement(row))
    || !isDeviceList(managed.map(row=>row.device)))) return false
  if (pending !== undefined) return named(pending) && invitation === undefined && invite === undefined
  return (invite === undefined || typeof invite === 'string' && !!invite)
    && (invitation === undefined || object(invitation) && typeof invitation.id === 'string' && !!invitation.id && timestamp(invitation.expiresAt))
}

type Command = {action:'invite';url:string} | {action:'join';invite:string;name:string}
  | {action:'confirm'|'reject'|'revoke';deviceId:string} | {action:'disconnect'|'stop'|'retry'}
  | {action:'rename';deviceId:string;name:string} | {action:'cancelInvite';invitationId:string}

async function workforce(command?: Command, scope?: string) {
  const path = '/settings/workforce'
  const result = await api<unknown>(scope ? scopedResource(scope,path) : path, command)
  if (!isWorkforceStatus(result)) throw new Error('未收到完整的工作节点状态')
  return result
}

// Never show raw host diagnostics, transport errors or credentials.
function failure(reason: unknown, command?: Command) {
  if (reason instanceof ApiError) {
    if ([401,403].includes(reason.status)) return '当前连接无法管理节点，请刷新页面重新登录。'
    if (reason.status === 409) return '设备或邀请状态已变化，请刷新后核对。'
    // Join reasons are fixed host texts (unreachable center, bad invite), never a URL or a transport error.
    if (command?.action === 'join' && [400,422].includes(reason.status) && reason.message) return reason.message
  }
  if (command?.action === 'invite') return '生成失败，请核对中心的 HTTPS 地址并重试。'
  if (command?.action === 'join') return '接入失败，请确认中心可以访问，使用有效的一次性邀请码。'
  return command ? '未确认操作结果，请刷新状态后再试。' : '暂时无法更新状态，请检查连接后刷新。'
}

function useCommand(apply: (status: WorkforceStatus) => void | Promise<void>, scope?: string) {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function send(command: Command) {
    if (pending.current) return false
    pending.current = true
    setBusy(true)
    setError('')
    try { await apply(await workforce(command,scope)); return true }
    catch (reason) { setError(failure(reason,command)); return false }
    finally { pending.current = false; setBusy(false) }
  }
  return {busy, error, send, pending, clearError: () => setError('')}
}

type Controls = Pick<ReturnType<typeof useCommand>,'busy'|'send'>

/** Only the view that generated the active invitation can keep its clear text. */
export function reconcileInvitation(previous: WorkforceStatus | undefined, next: WorkforceStatus, now: number): WorkforceStatus {
  if (previous?.invite && next.invitation && next.invitation.id === previous.invitation?.id && next.invitation.expiresAt > now)
    return {...next, invite:previous.invite}
  return next
}

/** A bare IP rarely carries a certificate the node trusts. A warning, not a block: some owners run their own CA. */
export function addressWarning(url: string): string | undefined {
  let host: string
  try { host = new URL(url.trim()).hostname } catch { return }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('['))
    return '这是 IP 地址。IP 上通常只有自签名证书，节点会因证书不受信任而连不上，建议填写有正式证书的域名。'
}

function Invitation({status,busy,send}: Controls & {status:WorkforceStatus}) {
  const [url, setUrl] = useState(() => typeof document !== 'undefined' && document.baseURI.startsWith('https://')
    ? chiefApiBase(document.baseURI).replace(/\/chief\/api$/, '') : '')
  const {invitation, invite} = status
  const expired = invitation && invitation.expiresAt <= Date.now()
  return <>
    <label className="v2-settings-field">节点可访问的中心 HTTPS 地址
      <input type="url" placeholder="https://hub.example.com" value={url} disabled={busy} onChange={e=>setUrl(e.target.value)} spellCheck={false}/>
    </label>
    {addressWarning(url) && <p role="status" className="v2-settings-hint">{addressWarning(url)}</p>}
    <small>通常就是你在外面打开 SuperHub 的网页地址，端口不是 443 时写成 https://域名:端口。地址和端口都编进邀请码，节点只需粘贴邀请码。</small>
    {expired ? <p role="status">邀请码已过期，请重新生成。</p> : (invitation || invite) && <>
      {invite ? <InviteCopy key={invitation?.id ?? invite} invite={invite} busy={busy}/> :
        <small>已有一份有效邀请。邀请码只在生成时显示，遗失后请重新生成。</small>}
      <small>{invitation ? dateText(invitation.expiresAt) + ' 前有效。' : '邀请码 15 分钟内有效。'}在另一台电脑的 SuperHub 启用页选择“作为工作节点加入”，粘贴邀请码，再回到这里确认接入。</small>
    </>}
    <div className="v2-actions">
      <button type="button" className="v2-button primary" disabled={busy || !url.trim().startsWith('https://')}
        onClick={() => void send({action:'invite',url:url.trim()})}>{invite || invitation ? '重新生成邀请码' : '生成一次性邀请码'}</button>
      {invitation && !expired && <button type="button" className="v2-link" disabled={busy}
        onClick={() => void send({action:'cancelInvite',invitationId:invitation.id})}>取消邀请</button>}
    </div>
    {invitation && !expired && <small>重新生成或取消邀请后，旧码立即失效。</small>}
  </>
}

function InviteCopy({invite,busy}: {invite:string;busy:boolean}) {
  const [feedback,setFeedback] = useState('')
  const input = useRef<HTMLInputElement>(null)
  async function copy() {
    try { await navigator.clipboard.writeText(invite); setFeedback('已复制，请只发给自己的设备。') }
    catch { input.current?.focus(); input.current?.select(); setFeedback('浏览器未允许复制，请手动复制。') }
  }
  return <>
    <label className="v2-settings-field">一次性邀请码
      <input readOnly ref={input} value={invite} autoComplete="off" spellCheck={false} onFocus={e=>e.target.select()}/>
    </label>
    <div className="v2-actions">
      <button className="v2-button" type="button" disabled={busy} onClick={copy}>复制邀请码</button>
      <small role="status">{feedback}</small>
    </div>
  </>
}

export function PairedDevice({device,details,assignments,busy,send}: Controls & {device:NonNullable<WorkforceStatus['device']>;details:WorkforceStatus['details'];assignments:WorkforceStatus['assignments']}) {
  const [draft,setDraft] = useState<string>()
  const [remove,setRemove] = useState(false)
  const [saved,setSaved] = useState('')
  const {deviceId,name,online} = device
  const nextName = (draft ?? name).trim()
  async function rename() {
    if (await send({action:'rename',deviceId,name:nextName})) { setDraft(undefined); setSaved(nextName) }
  }
  return <>
    <div className="v2-settings-card-row" role="status"><strong>{name}</strong>
      <span className="v2-settings-status" data-tone={online ? 'ok' : 'warn'}>{online ? '在线' : '离线'}</span>
    </div>
    {details && <dl className="v2-node-facts">
      {details.pairedAt !== undefined && <><dt>确认接入</dt><dd>{dateText(details.pairedAt)}</dd></>}
      <dt>最近联系</dt><dd>{details.lastSeenAt === undefined ? '等待节点连接' : dateText(details.lastSeenAt)}</dd>
      <dt>待确认</dt><dd>{details.pending} 次投递 · {details.stopping} 次停止</dd>
      {online && <><dt>可用功能</dt><dd>{['群聊',device.orders && '工单',device.files && '附件',details.context && '背景查询',device.coding && 'Codex / Claude Code 协议'].filter(Boolean).join(' · ')}</dd></>}
    </dl>}
    {!online && <p>请在节点电脑检查网络和 DSH 是否运行。重连后会自动核对进度，请勿重复派工。</p>}
    {!!details?.stopping && <p>尚未确认停止。需要立即叫停时，请在节点电脑上选择“停止本机任务”。</p>}
    {online && !device.orders && <small>当前节点仅支持群聊讨论。更新节点插件后可接工单。</small>}
    {online && <small>{device.files ? WORKFORCE_FILE_NOTE : '当前节点不能收发附件，请更新节点插件。'}</small>}
    <label className="v2-settings-field">中心显示名称
      <input maxLength={100} value={draft ?? name} disabled={busy} onChange={e=>{setDraft(e.target.value); setSaved('')}}/>
    </label>
    <div className="v2-actions">
      <button type="button" disabled={busy || !nextName || nextName === name} className="v2-button" onClick={rename}>保存名称</button>
      <small role="status">{saved === name ? '名称已保存。' : '仅修改中心显示名称。'}</small>
    </div>
    {assignments?.length ? <details className="v2-settings-rule">
      <summary>已分配幕僚（{assignments.length}）</summary>
      <ul className="v2-node-members">
        {assignments.map(({workspace,member},index)=><li key={index}><strong>{member}</strong> · {workspace}</li>)}
      </ul>
    </details> : <small>{assignments && '尚未分配幕僚。'}在工作区的幕僚详情里选择这台设备和项目目录。</small>}
    {remove ? <div className="v2-settings-field" role="group" aria-label="移除工作节点">
      <p>移除「{name}」将立即撤销连接凭据，未回传的结果可能丢失。离线任务仍可能在运行，请先在节点上核对。</p>
      <div className="v2-actions">
        <button className="v2-button" type="button" disabled={busy} onClick={()=>setRemove(false)}>取消移除</button>
        <button className="v2-button" type="button" disabled={busy} onClick={()=>void send({action:'revoke',deviceId})}>确认移除</button>
      </div>
    </div> : <button className="v2-link" type="button" disabled={busy} onClick={()=>setRemove(true)}>移除设备并撤销凭据</button>}
  </>
}

export function DeviceList({status,busy,send}:Controls & {status:WorkforceStatus}) {
  const rows = status.managed ?? (status.devices ?? (status.device ? [status.device] : [])).map(device=>({
    device, details:device.deviceId === status.device?.deviceId ? status.details : undefined,
    assignments:device.deviceId === status.device?.deviceId ? status.assignments : undefined,
  }))
  const devices = rows.map(row=>row.device)
  return <>{rows.map(({device,details,assignments})=>{
    const label = deviceLabel(device,devices)
    return <section className="v2-device" key={device.deviceId} aria-label={label}>
      {label !== device.name && <small>{label}</small>}
      <PairedDevice device={device} details={details} assignments={assignments} busy={busy} send={send}/>
    </section>
  })}</>
}

/** Only mounted while the owner has opened the device controls. */
export function WorkforceCenter() {
  const {scope} = useContext(V2Client)
  return <Center key={scope} scope={scope}/>
}

function Center({scope}: {scope:string}) {
  const [status, setStatus] = useState<WorkforceStatus>()
  const [readError, setReadError] = useState('')
  const [reload, setReload] = useState(0)
  const generation = useRef(0)
  const {busy, error, send, pending, clearError} = useCommand(result => {
    generation.current++
    setStatus(previous => reconcileInvitation(previous,result,Date.now()))
    setReadError('')
  },scope)
  useEffect(() => {
    if (busy) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      clearTimeout(timer)
      const request = ++generation.current
      if (document.visibilityState === 'visible') {
        try {
          const result = await workforce(undefined,scope)
          if (stopped || pending.current || request !== generation.current) return
          setStatus(previous => reconcileInvitation(previous,result,Date.now()))
          setReadError('')
        } catch (reason) {
          if (stopped || pending.current || request !== generation.current) return
          if (reason instanceof ApiError && [401,403,409].includes(reason.status)) setStatus(undefined)
          setReadError(failure(reason))
        }
      }
      if (!stopped && request === generation.current) timer = setTimeout(poll, 4000)
    }
    void poll()
    document.addEventListener('visibilitychange',poll)
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange',poll) }
  }, [busy,scope,reload,pending])
  const expires = status?.invitation?.expiresAt
  useEffect(() => {
    if (expires === undefined) return
    const timer = setTimeout(() => setStatus(current => current?.invitation?.expiresAt === expires
      ? {...current, invite:undefined} : current), Math.max(0, Math.min(expires - Date.now(), 2147483647)))
    return () => clearTimeout(timer)
  }, [expires])

  const awaiting = status?.pending
  return <div className="v2-device" aria-busy={busy}>
    <div className="v2-settings-card-row">
      <small>{readError ? '状态可能已过时' : '此页会自动更新'}</small>
      <button type="button" className="v2-link" disabled={busy} onClick={() => {
        clearError(); generation.current++; setReload(n=>n+1)
      }}>刷新状态</button>
    </div>
    {status && <DeviceList status={status} send={send} busy={busy || !!readError}/>}
    {awaiting ? <>
      <p role="status"><strong>{awaiting.name}</strong> · 等待确认</p>
      <p>请核对设备名称。确认后，这台设备可以接收任务、群聊上下文和获准使用的附件。</p>
      <div className="v2-actions">
        <button type="button" className="v2-button primary" disabled={busy || !!readError}
          onClick={() => void send({action:'confirm',deviceId:awaiting.deviceId})}>确认接入</button>
        <button type="button" className="v2-link" disabled={busy || !!readError}
          onClick={() => void send({action:'reject',deviceId:awaiting.deviceId})}>拒绝接入</button>
      </div>
    </> : status ? <section className="v2-device" aria-label="邀请工作节点">
      {status.device && <strong>接入另一台设备</strong>}
      <Invitation status={readError ? {...status,invite:undefined} : status} busy={busy || !!readError} send={send}/>
    </section>
      : !readError && <p role="status">正在读取工作节点…</p>}
    {(error || readError) && <p role="alert">{error || readError}</p>}
  </div>
}

const NODE_JOIN = 'superhub:node-join'
/** 设置页刚把中心改作节点：启用页直接打开加入表单（只用一次）。 */
export function markNodeJoin() { try { sessionStorage.setItem(NODE_JOIN,'1') } catch { /* 无存储时退回启用页按钮 */ } }
export function takeNodeJoin() {
  try { const marked = sessionStorage.getItem(NODE_JOIN) === '1'; sessionStorage.removeItem(NODE_JOIN); return marked } catch { return false }
}

export function NodeSetup({node,refresh,back}: {node?: WorkforceStatus['node']; refresh: () => Promise<void>; back: () => void}) {
  const [name,setName] = useState('')
  const [invite,setInvite] = useState('')
  const [exit,setExit] = useState(false)
  const {busy,error,send} = useCommand(async () => {
    setInvite('')
    setExit(false)
    await refresh()
    back()
  })
  return <>
    <h1>{node ? '工作节点 · ' + node.name : '作为工作节点加入'}</h1>
    {node ? <>
      <p role="status">{node.connected ? (node.confirmed ? '已连接中心' : '等待中心确认接入') : (node.confirmed ? '中心连接中断' : '正在连接中心')} · {node.active} 个任务执行中</p>
      <dl className="wr-node-facts">
        {node.centerHost && <><dt>中心地址</dt><dd>{node.centerHost}</dd></>}
        {node.lastSeenAt !== undefined && <><dt>最近联系</dt><dd>{dateText(node.lastSeenAt)}</dd></>}
        {node.pendingEvents !== undefined && <><dt>待回传</dt><dd>{node.pendingEvents} 条回执</dd></>}
      </dl>
      <p>节点在后台接收任务，回到 DSH 照常使用不受影响，左侧栏的 SuperHub 随时可以回来查看。</p>
      {!node.confirmed && node.connected && <p>请在中心的“管理工作节点”中核对本机名称并确认接入。</p>}
      {!node.connected && <p>请检查网络和中心服务。连接恢复后会自动核对进度，请勿重复派工。</p>}
      {node.issue && <p>{node.issue}。</p>}
      {node.retryAt !== undefined && <p>下次自动重试时间为 {dateText(node.retryAt)}。</p>}
      <div className="wr-setup-form">
        {(!node.connected || node.retryAt !== undefined) && <button type="button" disabled={busy} onClick={()=>void send({action:'retry'})}>立即重试</button>}
        <button type="button" className="stop" disabled={busy || !node.active} onClick={()=>void send({action:'stop'})}>停止本机任务</button>
        {!exit && <button type="button" disabled={busy} onClick={()=>setExit(true)}>断开并退出节点</button>}
      </div>
      {exit && <>
        <p>退出将停止本机任务并清除连接凭据。未送达的回执会丢失，重新接入需要在中心移除旧设备并生成新邀请。退出后回到启用页，选择第二大脑即可让本机改回中心。</p>
        <div className="wr-setup-form">
          <button type="button" disabled={busy} onClick={()=>setExit(false)}>取消退出</button>
          <button type="button" className="stop" disabled={busy} onClick={()=>void send({action:'disconnect'})}>确认退出</button>
        </div>
      </>}
    </> : <form className="wr-node-form" onSubmit={e=>{e.preventDefault();void send({action:'join',invite:invite.trim(),name:name.trim()})}}>
      <p>只加入你自己的中心。幕僚将以本机账号读取文件和运行命令，可接收获准使用的群附件。发言、进度和交付文件会传回中心。</p>
      <label>本机名称<input required maxLength={100} value={name} onChange={e=>setName(e.target.value)} placeholder="工作电脑" disabled={busy}/></label>
      <label>一次性邀请码<input type="password" required autoComplete="off" value={invite} onChange={e=>setInvite(e.target.value)} disabled={busy}/></label>
      <div className="wr-setup-form">
        <button className="go" disabled={busy || !name.trim() || !invite.trim()}>申请加入</button>
        <button type="button" disabled={busy} onClick={back}>返回</button>
      </div>
    </form>}
    {error && <p role="alert" className="wr-err">{error}</p>}
  </>
}
