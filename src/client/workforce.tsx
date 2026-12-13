import { useContext, useEffect, useRef, useState } from 'react'
import { WORKFORCE_FILE_NOTE } from './workforce-files.ts'
import type { WorkforceStatus } from '../dsh/workforce-protocol.ts'
import { scopedResource, V2Client } from './workspace-v2-api.ts'
import { api, ApiError, chiefApiBase } from './api.ts'

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const named = (v: unknown) => object(v) && typeof v.deviceId === 'string' && !!v.deviceId && typeof v.name === 'string'
export function isNodeStatus(v: unknown): v is NonNullable<WorkforceStatus['node']> {
  return object(v) && typeof v.name === 'string' && typeof v.connected === 'boolean' && typeof v.confirmed === 'boolean'
    && Number.isSafeInteger(v.active) && Number(v.active) >= 0
}

export function isWorkforceStatus(v: unknown): v is WorkforceStatus {
  return object(v) && (v.device === undefined || object(v.device) && named(v.device) && typeof v.device.online === 'boolean'
    && (v.device.orders === undefined || typeof v.device.orders === 'boolean')
    && (v.device.files === undefined || typeof v.device.files === 'boolean'))
    && (v.pending === undefined || named(v.pending)) && (v.node === undefined || isNodeStatus(v.node))
    && (v.invite === undefined || typeof v.invite === 'string')
}

type Command = {action:'invite';url:string} | {action:'join';invite:string;name:string}
  | {action:'confirm'|'revoke';deviceId:string} | {action:'disconnect'|'stop'}

async function workforce(command?: Command, scope?: string) {
  const path = '/settings/workforce'
  const result = await api<unknown>(scope ? scopedResource(scope,path) : path, command)
  if (!isWorkforceStatus(result)) throw new Error('未收到完整的工作节点状态，请刷新后重试。')
  return result
}

function useCommand(apply: (status: WorkforceStatus) => void | Promise<void>, scope?: string) {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function send(command: Command) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try { await apply(await workforce(command,scope)) }
    catch (reason) { setError((reason as Error).message) }
    finally { pending.current = false; setBusy(false) }
  }
  return {busy, error, send}
}

/** Only mounted when the owner opens the device controls. An invitation lives in the current view only. */
export function WorkforceCenter() {
  const {scope} = useContext(V2Client)
  const [status, setStatus] = useState<WorkforceStatus>()
  const [readError, setReadError] = useState('')
  const [url, setUrl] = useState(() => typeof document !== 'undefined' && document.baseURI.startsWith('https://')
    ? chiefApiBase(document.baseURI).replace(/\/chief\/api$/, '') : '')
  const {busy, error, send} = useCommand(result => { setStatus(result); setReadError('') },scope)
  useEffect(() => {
    if (busy) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      if (document.visibilityState === 'visible') {
        try {
          const result = await workforce(undefined,scope)
          if (stopped) return
          setStatus(previous => result.device || result.pending || !previous?.invite ? result : {...result, invite: previous.invite})
          setReadError('')
        } catch (reason) {
          if (stopped) return
          if (reason instanceof ApiError && [401,403,409].includes(reason.status)) setStatus(undefined)
          setReadError((reason as Error).message)
        }
      }
      if (!stopped) timer = setTimeout(poll, 4000)
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [busy,scope])
  const device = status?.device ?? status?.pending
  return <div className="v2-settings-field">
    {device ? <>
      <p role="status"><strong>{device.name}</strong> · {status?.device ? status.device.online ? '在线' : '离线' : '等待确认'}</p>
      {status?.device?.online && !status.device.orders && <small>当前节点仅支持群聊讨论。更新节点插件后可接工单。</small>}
      {status?.device?.online && <small>{status.device.files ? WORKFORCE_FILE_NOTE : '当前节点不能收发附件，请更新节点插件。'}</small>}
      {status?.pending && <p>请核对设备名称。确认后，这台设备可以接收任务、群聊上下文和获准使用的附件。</p>}
      <div className="v2-actions">
        {status?.pending && <button type="button" className="v2-button primary" disabled={busy}
          onClick={() => void send({action:'confirm',deviceId:device.deviceId})}>确认接入</button>}
        <button type="button" className="v2-link" disabled={busy}
          onClick={() => void send({action:'revoke',deviceId:device.deviceId})}>{status?.pending ? '拒绝接入' : '移除设备并撤销凭据'}</button>
      </div>
      {status?.device && <small>在工作区的专属幕僚执行设置里选择这台设备和项目目录。移除设备后，它将无法重新连接。</small>}
    </> : status ? <>
      <label className="v2-settings-field">节点可访问的中心 HTTPS 地址
        <input type="url" placeholder="https://hub.example.com" value={url} disabled={busy} onChange={e=>setUrl(e.target.value)} spellCheck={false}/>
      </label>
      <div className="v2-actions"><button type="button" className="v2-button" disabled={busy || !url.trim().startsWith('https://')}
        onClick={() => void send({action:'invite',url:url.trim()})}>{status.invite ? '重新生成邀请码' : '生成一次性邀请码'}</button></div>
      {status.invite && <>
        <label className="v2-settings-field">一次性邀请码<input readOnly value={status.invite} onFocus={e=>e.target.select()}/></label>
        <small>邀请码 15 分钟内有效。在另一台电脑的 SuperHub 启用页选择“作为工作节点加入”，粘贴邀请码，再回到这里确认接入。</small>
      </>}
    </> : !readError && <p role="status">正在读取工作节点…</p>}
    {(error || readError) && <p role="alert">{error || readError}</p>}
  </div>
}

export function NodeSetup({node,refresh,back}: {node?: WorkforceStatus['node']; refresh: () => Promise<void>; back: () => void}) {
  const [name,setName] = useState('')
  const [invite,setInvite] = useState('')
  const {busy,error,send} = useCommand(async result => {
    setInvite('')
    if (!result.node) back()
    await refresh()
  })
  return <>
    <h1>{node ? '工作节点 · ' + node.name : '作为工作节点加入'}</h1>
    {node ? <>
      <p role="status">{node.connected ? (node.confirmed ? '已连接中心' : '等待中心确认接入') : (node.confirmed ? '中心连接中断' : '正在连接中心')} · {node.active} 个任务执行中</p>
      <div className="wr-setup-form">
        <button type="button" className="stop" disabled={busy || !node.active} onClick={()=>void send({action:'stop'})}>停止本机任务</button>
        <button type="button" disabled={busy} onClick={()=>void send({action:'disconnect'})}>断开并退出节点</button>
      </div>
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
