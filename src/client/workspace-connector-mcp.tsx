import { useId, useState, type FormEvent, type RefObject } from 'react'
import { CONNECTOR_KEY_LABEL_MAX, connectorHttpsUrl, findConnectorSecrets, type ConnectorMcpAuthentication, type ConnectorMcpProposal, type ConnectorMcpSetup } from '../core/connector-studio.ts'
import { CONNECTOR_KEYS, isConnectorKeys } from './workspace-connectors-api.ts'
import { useV2Read } from './workspace-v2-api.ts'
import { Issue, V2Icon } from './workspace-v2-elements.tsx'

const authenticationLabel: Record<ConnectorMcpAuthentication,string> = {none:'无需认证',bearer:'Bearer 密钥'}
export const mcpConnectionState = {
  connecting:{label:'连接中',tone:'blue'}, connected:{label:'已连接',tone:'mint'},
  failed:{label:'连接失败',tone:'amber'}, disconnected:{label:'已断开',tone:'amber'},
  proposed:{label:'待确认连接',tone:'amber'},
}

export function mcpFormTitle(setup?: ConnectorMcpSetup) {
  const connection = setup?.connection
  const status = connection?.status
  if (!status) return '添加 MCP 服务'
  if (status === 'connected' && !connection?.direct) return '确认使用范围'
  return status === 'failed' || status === 'disconnected' ? '重新连接' : '更新 MCP 服务'
}

function McpFacts({ service }: { service: ConnectorMcpProposal }) {
  return <dl className="connector-facts">
    <dt>服务名称</dt><dd>{service.name}</dd>
    <dt>服务地址</dt><dd>{service.url}</dd>
    <dt>认证方式</dt><dd>{authenticationLabel[service.authentication]}</dd>
    {service.credentialLabel && <><dt>密钥别名</dt><dd>{service.credentialLabel}</dd></>}
  </dl>
}

export function ConnectorMcpControl({ setup, trigger, writable, busy, open }: {
  setup: ConnectorMcpSetup; trigger: RefObject<HTMLButtonElement|null>; writable: boolean; busy: boolean
  open: (origin: HTMLButtonElement) => void
}) {
  const description = useId()
  const { connection, available } = setup
  if (!connection) return available ? <button ref={trigger} type="button" className="v2-button connector-mcp-control" aria-haspopup="dialog"
    disabled={!writable || busy} onClick={event => open(event.currentTarget)}><V2Icon name="plus"/>添加 MCP 服务</button> : null
  const status = mcpConnectionState[connection.status]
  return <>
    <button ref={trigger} type="button" className="v2-button connector-mcp-control" aria-haspopup="dialog"
      aria-label="MCP 服务详情" aria-describedby={description} onClick={event => open(event.currentTarget)}>
      <span className="connector-mcp-name" title={connection.name}>{connection.name}</span>
      <span className="connector-mcp-state" data-tone={status.tone}>{status.label}</span>
      <V2Icon name="down"/>
    </button>
    <span id={description} className="connector-mcp-announcement" role="status">{connection.name} · {status.label}</span>
  </>
}

export function ConnectorMcpDetails({ setup, editRef, writable, busy, disconnecting, error, edit, disconnect }: {
  setup: ConnectorMcpSetup; editRef: RefObject<HTMLButtonElement|null>; writable: boolean; busy: boolean; disconnecting: boolean; error?: string
  edit: () => void; disconnect: () => void
}) {
  const { connection, available } = setup
  if (!connection) return <p className="connector-muted">此对话还没有 MCP 连接。</p>
  const status = mcpConnectionState[connection.status]
  return <div className="connector-mcp-details">
    <span className="connector-status" data-tone={status.tone} role="status">{status.label}</span>
    <McpFacts service={connection}/>
    {connection.problem && <p className="connector-muted connector-operation-note">{connection.problem}</p>}
    {connection.status === 'connected' && (connection.tools.length > 0 ? <details className="connector-manage connector-mcp-tools">
      <summary>已发现的工具（{connection.tools.length}） <V2Icon name="down"/></summary>
      <ul aria-label="已发现的工具">{connection.tools.map(tool => <li key={tool}><code>{tool}</code></li>)}</ul>
    </details> : !connection.problem && <p className="connector-muted connector-operation-note">服务未提供可用工具。</p>)}
    {!available && <p className="connector-muted connector-operation-note">宿主暂时无法连接 MCP 服务。</p>}
    <Issue text={error}/>
    <div className="connector-actions">
      <button ref={editRef} type="button" className="v2-button" disabled={!writable || busy || !available} onClick={edit}>
        {mcpFormTitle(setup)}</button>
      {connection.status !== 'disconnected' && <button type="button" className="v2-link" disabled={!writable || busy}
        onClick={disconnect}>{disconnecting ? '正在断开…' : '断开连接'}</button>}
    </div>
  </div>
}

export function ConnectorMcpStep({ setup, connect, next, writable, busy, canContinue }: {
  setup: ConnectorMcpSetup; connect: (origin: HTMLButtonElement) => void; next: (origin: HTMLButtonElement) => void
  writable: boolean; busy: boolean; canContinue: boolean
}) {
  const { connection, proposal, available } = setup
  if (available && proposal) return <section className="connector-mcp-step" aria-label="连接确认">
    <div><h2>MCP 服务提案</h2><p><strong>{proposal.name}</strong>{proposal.credentialLabel && ` · ${proposal.credentialLabel}`}</p></div>
    <button type="button" className="v2-button" aria-haspopup="dialog" data-mcp-step
      disabled={!writable || busy} onClick={event => connect(event.currentTarget)}>核对并连接</button>
  </section>
  if (available && connection?.status === 'failed') return <section className="connector-mcp-step" aria-label="连接失败">
    <div><h2>{connection.name} 连接失败</h2><p>{connection.problem || '请核对服务地址和密钥别名。'}</p></div>
    <button type="button" className="v2-button" aria-haspopup="dialog" data-mcp-step
      disabled={!writable || busy} onClick={event => connect(event.currentTarget)}>重新连接</button>
  </section>
  if (available && connection?.status === 'connected' && !connection.direct) {
    return <section className="connector-mcp-step" aria-label="确认使用范围">
      <div><h2>{connection.name} 已连接</h2><p>确认这个服务在对话中的使用范围。</p></div>
      <button type="button" className="v2-button" aria-haspopup="dialog" data-mcp-step
        disabled={!writable || busy} onClick={event => connect(event.currentTarget)}>确认使用范围</button>
    </section>
  }
  if (canContinue && connection?.status === 'connected' && connection.direct && connection.tools.length > 0) {
    return <div className="connector-mcp-step"><button type="button" className="v2-button" disabled={busy}
      onClick={event => next(event.currentTarget)}>按上文继续 <V2Icon name="forward"/></button></div>
  }
  return null
}

export type McpRegistration = Pick<ConnectorMcpProposal,'name'|'url'|'authentication'> & { keyId?: string }

export function ConnectorMcpForm({ setup, revision, disabled, busy, error, connect }: {
  setup: ConnectorMcpSetup; revision: number; disabled: boolean; busy: boolean; error?: string
  connect: (target: McpRegistration, revision: number) => void
}) {
  const [target] = useState(() => setup.proposal ?? setup.connection)
  const [reviewedRevision] = useState(revision)
  const [authentication,setAuthentication] = useState<ConnectorMcpAuthentication>(target?.authentication ?? 'none')
  const [chosenKey,setChosenKey] = useState(setup.proposal ? undefined : setup.connection?.keyId)
  const [issue,setIssue] = useState('')
  const authField = useId()
  const keyField = useId()
  const bearer = authentication === 'bearer'
  const keys = useV2Read(bearer ? CONNECTOR_KEYS : undefined,isConnectorKeys,5_000)
  const configuredKeys = keys.data?.available && !keys.error ? keys.data.keys.filter(key => key.configured) : []
  const suggested = target?.credentialLabel ? configuredKeys.filter(key => key.label === target.credentialLabel) : []
  const keyId = chosenKey ?? (suggested.length === 1 ? suggested[0]?.id : '')
  const validKey = configuredKeys.find(key => key.id === keyId)
  const stale = revision !== reviewedRevision
  const locked = disabled || busy || stale

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (locked || (bearer && !validKey)) return
    const fields = new FormData(event.currentTarget)
    const name = String(fields.get('name') ?? '').trim()
    if (!name || findConnectorSecrets(name).length) {
      setIssue('请填写服务名称。凭据请使用密钥区。')
      return
    }
    let url: string
    try { url = connectorHttpsUrl(String(fields.get('url') ?? '').trim()).href }
    catch (problem) { setIssue(problem instanceof Error ? problem.message : '请检查服务地址。'); return }
    setIssue('')
    connect({name,url,authentication,...(bearer && validKey ? {keyId:validKey.id} : {})},reviewedRevision)
  }

  return <form className="connector-mcp-form" onSubmit={submit}>
    <label>服务名称<input name="name" required autoComplete="off" maxLength={CONNECTOR_KEY_LABEL_MAX} defaultValue={target?.name} readOnly={busy}/></label>
    <label>服务地址<input name="url" type="url" required autoComplete="off" autoCapitalize="none" spellCheck={false}
      maxLength={2_048} defaultValue={target?.url} placeholder="https://example.com/mcp" readOnly={busy}/></label>
    <div className="connector-mcp-field">
      <label htmlFor={authField}>认证方式</label>
      <select id={authField} value={authentication} disabled={busy} onChange={event => setAuthentication(event.currentTarget.value === 'bearer' ? 'bearer' : 'none')}>
        <option value="none">{authenticationLabel.none}</option><option value="bearer">{authenticationLabel.bearer}</option>
      </select>
    </div>
    {bearer && <>
      <div className="connector-mcp-field">
        <label htmlFor={keyField}>选择密钥</label>
        <select id={keyField} value={validKey?.id ?? ''} required disabled={busy || !configuredKeys.length} onChange={event => setChosenKey(event.currentTarget.value)}>
          <option value="" disabled>选择已保存的别名</option>
          {configuredKeys.map(key => <option key={key.id} value={key.id}>{key.label}</option>)}
        </select>
      </div>
      <Issue text={keys.error} retry={keys.refresh}/>
      {!keys.data && !keys.error && <p role="status" className="connector-muted">正在读取密钥…</p>}
      {keys.data?.available === false && <p className="connector-muted">DSH 凭据服务暂时不可用。</p>}
      {keys.data?.available && !keys.error && !configuredKeys.length && <p className="connector-muted">请先到密钥区保存服务凭据。</p>}
    </>}
    <p className="connector-mcp-consent">确认后，DSH 可在此对话及当前第二大脑的接口人私聊中按你的要求使用工具。工具可能读取或修改服务数据。
      {bearer && 'Token 由宿主发送给此服务。'}</p>
    <Issue text={stale && !busy ? '连接授权已更新，请关闭表单后重新打开核对。' : issue || error}/>
    <div className="connector-actions"><button type="submit" className="v2-button primary" disabled={locked || (bearer && !validKey)}>
      {busy ? '正在连接…' : '连接并授权'}</button></div>
  </form>
}
