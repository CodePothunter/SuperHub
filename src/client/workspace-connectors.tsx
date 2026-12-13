import { useCallback, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type RefObject } from 'react'
import { CONNECTOR_SECRET_MAX, CONNECTOR_TEXT_MAX, connectorMayWrite, findConnectorSecrets, type ConnectorMessage, type ConnectorReceipt, type ConnectorView } from '../core/connector-studio.ts'
import { ownerPortrait } from '../core/workspace-avatars.ts'
import hubEmblem from './artwork/hub-fold.webp'
import { Markdown } from './markdown.tsx'
import { V2Brand, WorkspaceMark } from './workspace-brand.tsx'
import { ChatAvatar } from './workspace-chat-avatar.tsx'
import { ConnectorDrawer, ConnectorKeyPanel, OperationScope } from './workspace-connector-keys.tsx'
import { ConnectorMcpControl, ConnectorMcpDetails, ConnectorMcpForm, ConnectorMcpStep, mcpConnectionState, mcpFormTitle, type McpRegistration } from './workspace-connector-mcp.tsx'
import { ConnectorSkillPicker } from './workspace-connector-skills.tsx'
import { CONNECTORS, isConnectorDetail, isConnectorList, isConnectorMutation, type ConnectorList, type ConnectorMutation, type ConnectorSkillChoice, type ConnectorVersion } from './workspace-connectors-api.ts'
import { CONNECTOR_STYLE } from './workspace-connectors-style.ts'
import { segment, useV2Read, useV2Write } from './workspace-v2-api.ts'
import { Issue, readableTime, V2Icon } from './workspace-v2-elements.tsx'

export type ConnectorDrawerName = 'keys' | 'records' | 'mcp' | 'mcp-details' | 'skills'
interface StudioProps {
  receiptId?: string
  selected?: string; context?: 'calendar'; drawer?: ConnectorDrawerName
  choose: (id?: string) => void; showDrawer: (drawer?: ConnectorDrawerName) => void; back: () => void; home: () => void
}

const examples = {
  general:'读取示例服务的公开活动清单，返回活动名称和日期。请先核对我提供的接口文档。',
  calendar:'把滴答清单中带日期的工作任务显示到我的 SuperHub 日历，只读取任务标题和日期。\n官方说明：https://help.dida365.com/articles/7464976698707017728',
}
const continueMcp = '请用本对话已连接的服务继续处理我上面明确提出的任务，按已经给出的目标和范围使用相应工具。'
const summarizeReceipt = '请根据最新一次读取的回执总结刚返回的内容。只使用这次已有结果。'
const omittedValue = '[密钥已移除]'

function separateSecrets(text: string) {
  const matches = findConnectorSecrets(text)
  const values = [...new Set(matches.map(match => match.value))]
  let clean = matches.reduceRight((plain, match) => plain.slice(0,match.start) + omittedValue + plain.slice(match.end),text)
  // A marked value may also appear unlabelled elsewhere in the same input.
  for (const value of values) if (value.length >= 6) clean = clean.replaceAll(value,omittedValue)
  return {plain:clean.slice(0,CONNECTOR_TEXT_MAX),values}
}

function rememberDraft(drafts: Map<string,string>, id: string, text: string) {
  if (text) drafts.set(id,text)
  else drafts.delete(id)
}

function connectorState(connector: ConnectorView, mcpStatus = connector.mcpStatus, working = false) {
  if (connector.disabled) return {label:'已停用',tone:'amber'}
  if (working) return {label:'处理中',tone:'blue'}
  if (mcpStatus) return mcpConnectionState[mcpStatus]
  if (connector.skillName) return {label:'已就绪',tone:'mint'}
  if (connector.candidate && !connector.candidate.authorized) return {label:'待授权',tone:'amber'}
  if (connector.active?.authorized) return {label:'已可用',tone:'mint'}
  if (connector.candidate?.authorized) return {label:'待试运行',tone:'blue'}
  if (connector.active) return {label:'待授权',tone:'amber'}
  return {label:'待设置',tone:'neutral'}
}

function Records({ selected, state, records, choose }: {
  selected?: string; state?: ReturnType<typeof connectorState>; records: ConnectorView[]; choose: StudioProps['choose']
}) {
  return <>
    <button className="connector-new" type="button" aria-current={selected ? undefined : 'page'} onClick={() => choose()}>
      <V2Icon name="plus"/>新建链接器</button>
    <div className="connector-records-label"><span>我的链接器</span><span>{records.length}</span></div>
    {records.length > 0 ? <ul className="connector-records">{records.map(item => {
      const service = item.mcpName ?? item.skillName
      const status = item.id === selected && state ? state : connectorState(item)
      return <li key={item.id}><button type="button" className="connector-record" aria-current={selected === item.id ? 'page' : undefined}
        onClick={() => choose(item.id)}>
        <span className="connector-symbol"><V2Icon name="link"/></span><span><strong>{item.title}</strong>
          <small>{service && service !== item.title && `${service} · `}{status.label}</small></span>
      </button></li>
    })}</ul> : <p className="connector-rail-empty"><V2Icon name="link"/>创建后，在这里继续上次的对话。</p>}
  </>
}

function Welcome({ heading, context }: {heading: RefObject<HTMLHeadingElement|null>; context?: 'calendar'}) {
  return <header className="connector-welcome">
    <div className="connector-intro"><p className="connector-kicker"><span/>{context === 'calendar' ? '日历来源 · 链接器' : '链接器工作台'}</p>
      <h1 ref={heading} tabIndex={-1}>链你所需<span aria-hidden="true">。</span></h1>
      <p>{context === 'calendar' ? '让 DSH 把所需的日程和任务接到你的日历。' : '从一句需求开始，让 DSH 为你接入工具和服务。'}</p></div>
    <div className="connector-art" aria-hidden="true"><div/><i/><i/>
      <img src={hubEmblem} alt="" width={200} height={200}/>
      <span className="connector-node"><V2Icon name="file"/></span><span className="connector-node mint"><V2Icon name="calendar"/></span></div>
  </header>
}

function ThreadMessage({ message, options, busy, choose }: {
  message: ConnectorMessage; options: boolean; busy: boolean; choose: (value: string, opener: HTMLElement) => void
}) {
  const mine = message.role === 'owner'
  return <article className="connector-message" data-mine={mine || undefined} data-message-id={message.id}>
    <span className="connector-avatar">{mine ? <ChatAvatar portrait={ownerPortrait}/> : <WorkspaceMark size={21}/>}</span>
    <div><small>{mine ? '你' : 'DSH'}</small>
      {mine ? <p className="connector-message-text">{message.text}</p> : <Markdown className="connector-message-text" text={message.text}/>}
      {options && !!message.options?.length && <div className="connector-options" aria-label="回答 DSH" role="group">
        {message.options.map((option,index) => <button key={index} type="button" className="v2-button" disabled={busy}
          onClick={event => choose(option,event.currentTarget)}>{option}</button>)}
      </div>}
    </div>
  </article>
}

function ConnectionCard({ version, trial, stopped, locked, canAuthorize, authorityBusy, runBusy, approve, keys, run }: {
  version: ConnectorVersion; trial: boolean; stopped: boolean; locked: boolean; authorityBusy: boolean; runBusy: boolean
  canAuthorize: boolean;
  approve: () => void; keys: (opener: HTMLButtonElement) => void; run: () => void
}) {
  const ready = version.authorized && !stopped
  const mayWrite = connectorMayWrite(version.method,version.effect)
  const action = trial ? '试运行' : '运行'
  return <section className="connector-operation" aria-label={trial ? '候选版本' : '已保存版本'}>
    <div className="connector-card-title"><span className="connector-symbol"><V2Icon name="shield"/></span><div>
      <h2>{trial ? '候选版本' : stopped || !version.authorized ? '已保存版本' : '当前可用版本'}</h2>
      <p>{version.title}</p>
    </div></div>
    <OperationScope version={version}/>
    {version.method === 'MCP' && <p className="connector-muted connector-operation-note">使用已确认的 MCP 连接及其认证设置。</p>}
    {version.method !== 'MCP' && !version.needsKey && <p className="connector-muted connector-operation-note">此操作无需填写密钥。</p>}
    {mayWrite && <p className="connector-callout">{action}{version.effect === 'write' ? '会向目标服务发送写入请求。' : '可能修改服务端的数据。'}
      {version.method === 'MCP' && version.effect === 'read' && 'DSH 无法确认该工具为只读。'}</p>}
    <div className="connector-actions">
      {ready ? <>
        <button type="button" className="v2-button primary" data-run-version={version.id} disabled={runBusy || authorityBusy || locked} onClick={run}>
          {trial ? '开始试运行' : '再次运行'}</button>
        {version.needsKey && canAuthorize && <button className="v2-button" type="button" aria-haspopup="dialog" disabled={authorityBusy || runBusy} onClick={event => keys(event.currentTarget)}>更换绑定</button>}
      </> : !canAuthorize ? <p className="connector-muted">授权候选版本后可重新试运行。</p>
        : version.needsKey ? <button type="button" className="v2-button primary" aria-haspopup="dialog" disabled={authorityBusy || runBusy}
        onClick={event => keys(event.currentTarget)}>{stopped ? '重新授权' : '选择密钥'}</button>
        : <button type="button" className="v2-button primary" disabled={authorityBusy || runBusy} onClick={approve}>{stopped ? '重新授权' : '确认授权'}</button>}
    </div>
  </section>
}

const resultTitle: Record<ConnectorReceipt['status'],string> = {
  running:'正在运行', succeeded:'运行成功', failed:'运行失败', uncertain:'结果待核对', cancelled:'运行已取消',
}

function RunReceipt({ result, heading, reconciling, reconcile, summarize, summarizeBusy }: {
  result: ConnectorReceipt; heading?: RefObject<HTMLHeadingElement|null>; reconciling?: boolean; reconcile?: (outcome: 'applied'|'not-applied') => void
  summarize?: (origin: HTMLButtonElement) => void; summarizeBusy?: boolean
}) {
  const showsContent = result.outputMode === 'content'
  const excerpts = showsContent ? (result.sample ?? []).flatMap(row => typeof row.text === 'string' && row.text.trim() ? [row.text] : []) : []
  return <section className="connector-receipt" data-status={result.status} aria-label="运行回执">
    <div className="connector-card-title"><span className={'connector-symbol' + (result.status === 'succeeded' ? ' mint' : '')}>
      <V2Icon name={result.status === 'succeeded' ? 'check' : 'file'}/></span><div>
      <h2 ref={heading} tabIndex={-1}>{resultTitle[result.status]}</h2><p>运行回执 · <time dateTime={result.at}>{readableTime(result.at)}</time></p>
    </div></div>
    <dl className="connector-facts"><dt>操作</dt><dd>{result.operation}</dd>
      {result.service && <><dt>服务</dt><dd>{result.service}</dd></>}
      {result.resource && <><dt>资源</dt><dd>{result.resource}</dd></>}
      {result.credentialLabel && <><dt>账号</dt><dd>{result.credentialLabel}</dd></>}
      {result.count !== undefined && <><dt>结果</dt><dd>{result.count ? `${result.count} 项` : '0 项（没有符合条件的数据）'}</dd></>}
    </dl>
    {result.schedule && <p>定时安排 {result.schedule.id} · {result.schedule.slot} · {result.schedule.effect === 'verified-read' ? '服务声明只读' : '未声明只读'}</p>}
    {result.status === 'uncertain' && <p>回执 {result.id} · {result.at}</p>}
    {result.failure && <p>{result.failure.phase === 'dispatched' ? '已发送' : '发送前'} · {{authorization:'请检查凭据与权限',timeout:'请求超时',service:'服务未返回有效结果',interrupted:'执行已中断'}[result.failure.category]}</p>}
    {result.message && <p className="connector-result-note">{result.message}</p>}
    {!showsContent && !!result.sample?.length && <ul className="connector-samples" aria-label="业务结果样例">{result.sample.map((row,index) => <li key={index}>
      <dl className="connector-facts">{Object.entries(row).map(([name,value]) => <div key={name}><dt>{name}</dt><dd>{value === null ? '空值' : String(value)}</dd></div>)}</dl>
    </li>)}</ul>}
    {showsContent && result.status === 'succeeded' && (excerpts.length > 0 ? <>
      <details className="connector-manage connector-readable-result">
        <summary>读取内容节选 <V2Icon name="down"/></summary>
        <ul className="connector-samples" aria-label="读取内容节选">{excerpts.map((excerpt,index) => <li key={index}><p>{excerpt}</p></li>)}</ul>
      </details>
      {summarize && <div className="connector-actions"><button type="button" className="v2-button" disabled={summarizeBusy}
        onClick={event => summarize(event.currentTarget)}>请 DSH 总结</button></div>}
    </> : <p className="connector-muted connector-result-note">本次没有可展示的正文。</p>)}
    {result.status === 'uncertain' && reconcile && <details className="connector-manage"><summary>核对写入结果 <V2Icon name="down"/></summary>
      <p>请先到目标服务查找这次变更，再记录核对结果。</p>
      <div className="connector-actions"><button type="button" className="v2-button" disabled={reconciling} onClick={() => reconcile('applied')}>确认已写入</button>
        <button type="button" className="v2-button" disabled={reconciling} onClick={() => reconcile('not-applied')}>确认未写入</button></div></details>}
  </section>
}

export function WorkspaceConnectors(props: StudioProps) {
  const list = useV2Read(CONNECTORS,isConnectorList,15_000)
  const drafts = useRef(new Map<string,string>())
  return <Studio key={JSON.stringify([props.selected,props.receiptId])} {...props} list={list} drafts={drafts.current}/>
}

function Studio({ selected, receiptId, context, drawer, choose, showDrawer, back, home, list, drafts }: StudioProps & {
  list: ReturnType<typeof useV2Read<ConnectorList>>; drafts: Map<string,string>
}) {
  const path = selected ? `${CONNECTORS}/${segment(selected)}` : undefined
  const detail = useV2Read(path,isConnectorDetail,2_000)
  const sender = useV2Write(isConnectorMutation,false)
  const authority = useV2Write(isConnectorMutation)
  const mcpWriter = useV2Write(isConnectorMutation,false)
  const skillWriter = useV2Write(isConnectorMutation)
  const runner = useV2Write(isConnectorMutation)
  const [ack,setAck] = useState<ConnectorView>()
  const [notice,setNotice] = useState('')
  const [secretCount,setSecretCount] = useState(0)
  const [startAdd,setStartAdd] = useState(false)
  const [grant,setGrant] = useState<{version:ConnectorVersion; revision:number}>()
  const [mcpAction,setMcpAction] = useState<'mcp'|'disconnect-mcp'>()
  const [mcpTitle,setMcpTitle] = useState<string>()
  const [answered,setAnswered] = useState<string>()
  const draftId = selected ?? ''
  const [initialDraft] = useState(() => drafts.get(draftId) ?? '')
  const [hasDraft,setHasDraft] = useState(() => !!initialDraft.trim())
  const raw = useRef<string[]>([])
  const transfer = useRef<string[]>([])
  const stage = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const textbox = useRef<HTMLTextAreaElement>(null)
  const setTextbox = useCallback((node: HTMLTextAreaElement|null) => {
    if (!node && textbox.current) {
      rememberDraft(drafts,draftId,separateSecrets(textbox.current.value).plain)
      textbox.current.value = ''
    }
    textbox.current = node
  }, [drafts,draftId])
  const opener = useRef<HTMLElement>(null)
  const mcpTrigger = useRef<HTMLButtonElement>(null)
  const mcpEdit = useRef<HTMLButtonElement>(null)
  const openDrawer = useRef(drawer)
  openDrawer.current = drawer
  const receiptHeading = useRef<HTMLHeadingElement>(null)
  const focusRun = useRef<string>(undefined)
  const [focusReceipt,setFocusReceipt] = useState(receiptId)
  const [checkedReceipt,setCheckedReceipt] = useState<ConnectorReceipt>()
  const nearEnd = useRef(false)
  const current = detail.data?.connector
  const connector = detail.status === 404 || detail.status === 410 ? undefined
    : ack && (!current || (current.authorizationRevision ?? 0) < (ack.authorizationRevision ?? 0) || current.updatedAt < ack.updatedAt) ? ack : current
  const mcp = detail.data?.mcp
  const showMcpForm = drawer === 'mcp' || !!mcpTitle
  const revision = current?.authorizationRevision
  const writableConnection = !detail.error && revision !== undefined && revision === connector?.authorizationRevision
  const writableMcp = !!mcp && writableConnection
  const authorityBusy = authority.busy || mcpWriter.busy || skillWriter.busy
  const readyToSend = list.data?.available === true && (!selected || !!connector)
  const messages = detail.data?.messages ?? []
  const latest = messages.at(-1)
  const working = !!detail.data?.working
  const currentMcpStatus = mcp?.proposal ? 'proposed' : mcp?.connection?.status ?? connector?.mcpStatus
  const state = connector && connectorState(connector,currentMcpStatus,working)
  const run = connector?.lastRun
  const compactReceipt = run?.status === 'succeeded' && run.version === mcp?.connection?.connection && !run.outputMode ? run : undefined
  const pending = connector?.pendingWrites ?? []
  const receipts = [compactReceipt ? undefined : run,...pending.filter(receipt => receipt.id !== run?.id)].filter(receipt => !!receipt)
  if (checkedReceipt && !receipts.some(receipt => receipt.id === checkedReceipt.id)) receipts.push(checkedReceipt)
  const vaultVersion = grant && grant.revision === connector?.authorizationRevision
    ? [connector.candidate,connector.active].find(version => version?.id === grant.version.id) : undefined

  useLayoutEffect(() => {
    if (!drawer) {
      transfer.current.length = 0
      setGrant(undefined); setStartAdd(false); setMcpTitle(undefined)
    }
  }, [drawer])
  useLayoutEffect(() => {
    if (!drawer) heading.current?.focus({preventScroll:true})
    const values = raw.current, moved = transfer.current
    return () => { values.length = 0; moved.length = 0 }
  }, [])
  useLayoutEffect(() => {
    if (!stage.current || !nearEnd.current) return
    stage.current.scrollTop = stage.current.scrollHeight
  }, [latest?.id,working,connector?.candidate?.id])
  useLayoutEffect(() => {
    if (!drawer && focusReceipt && receiptHeading.current) {
      const heading = receiptHeading.current
      if (focusReceipt === receiptId) {
        const details = heading.closest('section')?.querySelector('details.connector-manage')
        if (details instanceof HTMLDetailsElement) details.open = true
      }
      heading.focus({preventScroll:true})
      heading.scrollIntoView({block:'start'})
      setFocusReceipt(undefined)
    }
  }, [focusReceipt,receiptId,run?.id,checkedReceipt?.id,drawer,connector])

  function keepDraft(next: string) {
    if (textbox.current && textbox.current.value !== next) textbox.current.value = next
    rememberDraft(drafts,draftId,next)
    setHasDraft(!!next.trim())
  }
  function acceptDraft({plain,values}: ReturnType<typeof separateSecrets>) {
    if (values.length) {
      raw.current.splice(0,raw.current.length,...values)
      setSecretCount(values.length)
    }
    keepDraft(plain)
  }
  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const {selectionStart,selectionEnd,value} = event.currentTarget
    const combined = (value.slice(0,selectionStart) + event.clipboardData.getData('text/plain') + value.slice(selectionEnd))
      .slice(0,CONNECTOR_TEXT_MAX + CONNECTOR_SECRET_MAX)
    const extracted = separateSecrets(combined)
    if (!extracted.values.length) return
    event.preventDefault()
    acceptDraft(extracted)
  }
  function sendOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    event.currentTarget.form?.requestSubmit()
  }
  async function send(text: string, action?: {messageId?: string; origin: HTMLElement}) {
    if (!readyToSend || sender.busy || raw.current.length) return
    const input = text.trim()
    const extracted = separateSecrets(input)
    if (extracted.values.length) {
      if (action) {setNotice('请用自己的话继续。');textbox.current?.focus()}
      else acceptDraft(extracted)
      return
    }
    if (!input || input.length > CONNECTOR_TEXT_MAX) return
    nearEnd.current = true
    const before = !action ? textbox.current?.value : undefined
    const result = await sender.post<ConnectorMutation>(path ? `${path}/messages` : CONNECTORS,{text:input,...(!path && context && {context})})
    if (!result) return
    if (!action && textbox.current?.value === before) keepDraft('')
    setNotice('')
    if (!path) choose(result.connector.id)
    else {
      update(result.connector)
      if (action) {
        if (action.messageId) setAnswered(action.messageId)
        if (!openDrawer.current && (document.activeElement === action.origin || document.activeElement === document.body)) {
          textbox.current?.focus({preventScroll:true})
        }
      }
    }
  }
  function discardSecrets() { raw.current.length = 0; setSecretCount(0) }
  function openKeys(origin: HTMLElement, version?: ConnectorVersion, move = false) {
    opener.current = origin
    transfer.current.length = 0
    if (move) transfer.current.push(...raw.current)
    discardSecrets()
    const revision = connector?.authorizationRevision
    setGrant(version && revision !== undefined ? {version,revision} : undefined); setStartAdd(move); showDrawer('keys')
  }
  function openMcp(origin: HTMLButtonElement) {
    opener.current = origin
    setMcpAction(undefined)
    setMcpTitle(mcpFormTitle(mcp))
    showDrawer('mcp')
  }
  function openMcpFromTitle(origin: HTMLButtonElement) {
    if (!mcp?.connection) {openMcp(origin);return}
    opener.current = origin
    setMcpAction(undefined)
    showDrawer('mcp-details')
  }
  function restoreFocus(defaultOpener: Element|null) {
    if (!stage.current?.isConnected) return
    const versionId = focusRun.current
    focusRun.current = undefined
    const runButton = Array.from(stage.current.querySelectorAll<HTMLButtonElement>('[data-run-version]')).find(button => button.dataset.runVersion === versionId)
    const target = runButton ?? opener.current ?? defaultOpener
    opener.current = null
    if (target instanceof HTMLElement && target.isConnected && !target.matches(':disabled')) {target.focus({preventScroll:true});return}
    const fallback = target instanceof HTMLElement && target.hasAttribute('data-mcp-step') ? mcpTrigger.current : textbox.current ?? heading.current
    fallback?.focus({preventScroll:true})
  }
  function update(view: ConnectorView) {
    if (view.id === selected) {setAck(view);void detail.refresh()}
    void list.refresh()
  }
  async function authorize(version: ConnectorVersion, keyId?: string) {
    const authorizationRevision = keyId ? grant?.revision : connector?.authorizationRevision
    if (!path || authorizationRevision === undefined) return false
    const result = await authority.post<ConnectorMutation>(path + '/authorization',{version:version.id,authorizationRevision,...(keyId && {keyId})})
    if (!result) return false
    update(result.connector)
    setNotice('已授权此版本。')
    if (drawer === 'keys' && openDrawer.current === 'keys') { focusRun.current = version.id; showDrawer() }
    else if (!openDrawer.current) requestAnimationFrame(() => {
      Array.from(stage.current?.querySelectorAll<HTMLButtonElement>('[data-run-version]') ?? [])
        .find(button => button.dataset.runVersion === version.id)?.focus()
    })
    return true
  }
  async function unbind(id: string, keyId?: string) {
    const result = await authority.post<ConnectorMutation>(`${CONNECTORS}/${segment(id)}/unbind`,keyId ? {keyId} : {})
    if (!result) return false
    update(result.connector)
    setNotice(keyId ? '已解除此密钥的绑定。' : '已解除此链接器的本地授权。')
    return true
  }
  async function disable() {
    if (!path) return
    const result = await authority.post<ConnectorMutation>(path + '/disable',{})
    if (result) {update(result.connector);setNotice('此链接器已停用。')}
  }
  async function changeMcp(action: 'mcp'|'disconnect-mcp', authorizationRevision: number | undefined,
    target?: McpRegistration) {
    if (!path || !writableMcp || authorizationRevision !== revision || authorityBusy) return
    setMcpAction(action)
    const result = await mcpWriter.post<ConnectorMutation>(path + '/' + action,{authorizationRevision,...target},
      async ({connector,mcp}) => {await detail.refresh(view => ({...view,connector,mcp}))})
    if (!result) {void detail.refresh();return}
    setAck(result.connector)
    setNotice('')
    void list.refresh()
    if (action === 'mcp' && (openDrawer.current === 'mcp' || openDrawer.current === 'mcp-details')) showDrawer()
    if (action === 'disconnect-mcp' && openDrawer.current === 'mcp-details') {
      requestAnimationFrame(() => mcpEdit.current?.focus({preventScroll:true}))
    }
  }
  async function changeSkill(action: 'skills'|'disconnect-skill', authorizationRevision: number, choice?: ConnectorSkillChoice) {
    if (!path || !writableConnection || authorizationRevision !== revision || authorityBusy) return
    const result = await skillWriter.post<ConnectorMutation>(path + '/' + action,{authorizationRevision,
      ...(choice ? {name:choice.name,selection:choice.selection} : {})})
    if (!result) {void detail.refresh();return}
    update(result.connector)
    if (openDrawer.current === 'skills') showDrawer()
  }
  async function runAction(action: 'runs'|'reconcile', body: Record<string,unknown>) {
    if (!path) return
    const result = await runner.post<ConnectorMutation>(`${path}/${action}`,body)
    if (result?.receipt) {
      const {receipt,connector} = result
      update(connector)
      setCheckedReceipt(receipt.id === connector.lastRun?.id ? undefined : receipt)
      setFocusReceipt(receipt.id); setNotice('')
    }
    else await detail.refresh()
  }

  const rail = <Records selected={selected} state={state} records={list.data?.connectors ?? []} choose={choose}/>
  const canSubmit = readyToSend && hasDraft && !sender.busy && !secretCount
  const active = connector?.active
  const candidate = connector?.candidate
  const makeCard = (version: ConnectorVersion, trial: boolean) => <ConnectionCard version={version} trial={trial}
    canAuthorize={trial || !candidate}
    stopped={!!connector?.disabled} locked={connectorMayWrite(version.method,version.effect) && (run?.status === 'uncertain' || pending.length > 0)} authorityBusy={authorityBusy}
    runBusy={runner.busy || run?.status === 'running'} approve={() => void authorize(version)} keys={origin => openKeys(origin,version)}
    run={() => void runAction('runs',{version:version.id,trial,authorizationRevision:connector?.authorizationRevision})}/>
  const textarea = <textarea ref={setTextbox} id="connector-request" defaultValue={initialDraft} rows={selected ? 1 : 3} maxLength={CONNECTOR_TEXT_MAX}
    aria-label={selected ? '回复 DSH' : '你想连接什么？'} readOnly={secretCount > 0} autoComplete="off"
    placeholder={selected ? mcp?.connection?.status === 'connected' ? '告诉 DSH 你想完成什么…' : '补充目标、资源或文档…'
      : '描述想办的事或贴上服务文档。Token 请填在密钥区。'}
    onChange={event => setHasDraft(!!event.currentTarget.value.trim())} onBlur={event => acceptDraft(separateSecrets(event.currentTarget.value))}
    onPaste={paste} onKeyDown={sendOnEnter}/>
  const pasteWarning = secretCount > 0 && <div className="connector-callout" role="group" aria-label="密钥处理">
    <p role="status">已从正文取出 {secretCount} 项疑似密钥。可移到密钥区检查后保存，或丢弃这些值。</p>
    <div className="connector-actions"><button type="button" className="v2-button" aria-haspopup="dialog" onClick={event => openKeys(event.currentTarget,undefined,true)}><V2Icon name="key"/>移到密钥区</button>
      <button type="button" className="v2-link" onClick={() => {discardSecrets();textbox.current?.focus()}}>丢弃密钥</button></div>
  </div>
  const form = <form onSubmit={event => {event.preventDefault();void send(textbox.current?.value ?? '')}}>
    {!selected && <label className="connector-prompt" htmlFor="connector-request">你想连接什么？</label>}
    <div className={selected ? 'connector-reply' : 'connector-compose'}>{textarea}
      {selected ? <button type="submit" className="v2-button primary connector-send" aria-label="发送回复" disabled={!canSubmit}><V2Icon name="send"/></button>
        : <div className="connector-compose-actions"><button type="button" className="v2-button connector-example" disabled={secretCount > 0}
          onClick={() => {keepDraft(examples[context ?? 'general']); textbox.current?.focus()}}><V2Icon name="file"/>填入示例</button>
          <button type="submit" className="v2-button primary" disabled={!canSubmit}>{sender.busy ? '正在创建…' : '开始创建'}<V2Icon name="forward"/></button></div>}
    </div>{pasteWarning}<Issue text={sender.error}/>
  </form>

  return <div className="connector-shell"><style>{CONNECTOR_STYLE}</style><div className="connector-frame">
    <header className="v2-mast connector-top"><div className="v2-bound"><div className="connector-top-left">
      <button type="button" className="connector-icon connector-mobile" aria-label="我的链接器" aria-haspopup="dialog" onClick={event => {opener.current = event.currentTarget; showDrawer('records')}}><V2Icon name="list"/></button>
      <V2Brand home={home}/><nav className="connector-breadcrumb" aria-label="来处"><button type="button" className="v2-link" onClick={back}>
        <V2Icon name="back"/><span>{context === 'calendar' ? '日历来源' : '设置'}</span></button><V2Icon name="next"/><span aria-current="page">链接器</span></nav>
    </div><button type="button" className="v2-button connector-vault-button" aria-haspopup="dialog" onClick={event => openKeys(event.currentTarget)}><V2Icon name="key"/>密钥区</button></div></header>
    <div className="v2-bound connector-body"><aside className="connector-rail" aria-label="链接器列表">{rail}</aside>
    <main className="connector-stage" ref={stage} onScroll={event => {
      const pane = event.currentTarget
      nearEnd.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 120
    }}>
      {!selected ? <><Welcome heading={heading} context={context}/><div className="connector-entry">
        <Issue text={list.error} retry={list.refresh}/>
        {!list.data && !list.error && <p className="connector-muted" role="status">正在查看 DSH 制作会话是否可用…</p>}
        {list.data && !list.data.available && <p className="connector-callout">当前 DSH 无法启动制作会话。请检查宿主和模型连接后重试。 <button type="button" className="v2-link" onClick={list.refresh}>重新读取</button></p>}
        {form}
        <details className="connector-privacy"><summary><span className="connector-symbol mint"><V2Icon name="shield"/></span>我的密钥会发给模型吗？ <V2Icon name="down"/></summary>
          <p>请在密钥区录入凭据。获准运行时，宿主向指定服务提供密钥。DSH 模型只看到别名、授权状态和获准的业务结果。{' '}
            <a href="https://github.com/CodePothunter/SuperHub/blob/main/docs/connectors.md" target="_blank" rel="noopener noreferrer">查看机制与安全边界</a></p></details>
      </div></> : <div className="connector-thread">
        <header className="connector-thread-head"><span className="connector-thread-mark connector-symbol"><V2Icon name="link"/></span><div>
          <p className="connector-muted">{connector?.context === 'calendar' ? '制作对话 · 日历来源' : '制作对话'}</p>
          <h1 ref={heading} tabIndex={-1}>{connector?.title ?? '链接器'}</h1></div>
          <div className="connector-thread-actions">
            {state && (!mcp?.connection || connector?.disabled) && <span className="connector-status" data-tone={state.tone}>{state.label}</span>}
            {mcp && <ConnectorMcpControl setup={mcp} trigger={mcpTrigger} writable={writableMcp} busy={authorityBusy}
              open={openMcpFromTitle}/>}
            {connector && <button type="button" className="v2-button connector-skill-control" aria-haspopup="dialog"
              aria-label={connector.skillName ? 'Skill 详情' : undefined} title={connector.skillName}
              onClick={event => {opener.current = event.currentTarget;showDrawer('skills')}}>
              <V2Icon name="book"/><span>{connector.skillName ?? '使用 Skill'}</span>
            </button>}
          </div>
        </header>
        <Issue text={list.error} retry={list.refresh}/><Issue text={detail.error} retry={detail.refresh}/>
        {!connector && !detail.error && <p className="connector-muted" role="status">正在读取制作对话…</p>}
        {connector && <>
          {list.data && !list.data.available && <p className="connector-callout">DSH 制作会话暂不可用。可查看已有对话和版本。</p>}
          {receiptId && !receipts.some(row=>row.id===receiptId) && <p role="status" className="connector-callout">这条回执已处理或不在当前待核对列表中，无需确认其他回执。</p>}
          <div className="connector-messages" role="log" aria-label="制作对话">{messages.map(message => <ThreadMessage key={message.id} message={message}
            options={message.role === 'dsh' && readyToSend && answered !== message.id} busy={sender.busy || secretCount > 0}
            choose={(option,origin) => void send(option,{messageId:message.id,origin})}/>)}</div>
          {working && <p className="connector-working" role="status"><span/>DSH 正在处理…</p>}
          <div className="connector-panels">
            {mcp && <ConnectorMcpStep setup={mcp} writable={writableMcp} busy={authorityBusy || sender.busy || secretCount > 0}
              connect={openMcp} canContinue={readyToSend && !connector.disabled && !candidate && !active && !run && !working && !detail.error}
              next={origin => void send(continueMcp,{origin})}/>}
            {candidate && makeCard(candidate,true)}{active && makeCard(active,false)}
            {receipts.map(receipt => <RunReceipt key={receipt.id} result={receipt} heading={focusReceipt === receipt.id ? receiptHeading : undefined}
              summarize={receipt.id === run?.id && readyToSend ? origin => void send(summarizeReceipt,{origin}) : undefined}
              summarizeBusy={sender.busy || working || secretCount > 0}
              reconciling={runner.busy} reconcile={outcome => void runAction('reconcile',{runId:receipt.id,outcome})}/>)}
            <Issue text={authority.error || runner.error}/>{notice && <p className="connector-notice" role="status">{notice}</p>}
            {runner.busy && run?.status !== 'running' && <p className="connector-muted" role="status">正在等待宿主回执…</p>}
            {(active || candidate) && <div className="connector-actions connector-controls">
              {(active?.authorized || candidate?.authorized) && <button type="button" className="v2-link" disabled={authorityBusy}
                onClick={() => void unbind(connector.id)}>{active?.keyId || candidate?.keyId ? '解除绑定' : '撤销授权'}</button>}
              {!connector.disabled && <button type="button" className="v2-link" disabled={authorityBusy} onClick={() => void disable()}>停用链接器</button>}
            </div>}
          </div>
          {form}
        </>}
      </div>}
    </main></div>
    {drawer === 'records' && <ConnectorDrawer title="我的链接器" side="left" close={() => showDrawer()} restore={restoreFocus}>{rail}</ConnectorDrawer>}
    {drawer === 'keys' && <ConnectorDrawer title="密钥区" caption="凭据与授权" side="right" close={() => showDrawer()} restore={restoreFocus}>
      <ConnectorKeyPanel target={connector && vaultVersion ? {id:connector.id,version:vaultVersion} : undefined} targetChanged={!!grant && !vaultVersion}
        transfer={transfer} startAdd={startAdd} authorityBusy={authorityBusy} authorityError={authority.error} bind={authorize} unbind={unbind}/>
    </ConnectorDrawer>}
    {drawer === 'skills' && path && <ConnectorDrawer title="Skill" side="right" close={() => showDrawer()} restore={restoreFocus}>
      {revision !== undefined ? <ConnectorSkillPicker path={path} revision={revision} writable={writableConnection} busy={authorityBusy}
        error={detail.error || skillWriter.error} useSkill={(choice,reviewed) => void changeSkill('skills',reviewed,choice)}
        disconnect={reviewed => void changeSkill('disconnect-skill',reviewed)}/>
        : detail.error ? <Issue text={detail.error} retry={detail.refresh}/> : <p className="connector-muted" role="status">正在读取授权范围…</p>}
    </ConnectorDrawer>}
    {(drawer === 'mcp' || drawer === 'mcp-details') && selected && <ConnectorDrawer title={showMcpForm ? mcpTitle ?? mcpFormTitle(mcp) : 'MCP 服务'}
      side="right" close={() => showDrawer()} restore={restoreFocus}>
      {drawer === 'mcp-details' && showMcpForm && <button type="button" className="v2-link" disabled={mcpWriter.busy}
        onClick={() => {setMcpAction(undefined);setMcpTitle(undefined)}}><V2Icon name="back"/>返回服务详情</button>}
      {showMcpForm && mcp?.available && revision !== undefined ? <ConnectorMcpForm setup={mcp} revision={revision}
        disabled={!writableMcp || authority.busy} busy={mcpWriter.busy} error={detail.error || (mcpAction === 'mcp' ? mcpWriter.error : undefined)}
        connect={(target,reviewed) => void changeMcp('mcp',reviewed,target)}/>
        : !showMcpForm && mcp ? <><ConnectorMcpDetails setup={mcp} editRef={mcpEdit} writable={writableMcp} busy={authorityBusy}
          disconnecting={mcpAction === 'disconnect-mcp' && mcpWriter.busy} error={detail.error || (mcpAction === 'disconnect-mcp' ? mcpWriter.error : undefined)}
          edit={() => {setMcpAction(undefined);setMcpTitle(mcpFormTitle(mcp))}}
          disconnect={() => void changeMcp('disconnect-mcp',revision)}/>
          {compactReceipt && <details className="connector-manage"><summary>上次调用 · 已完成 <V2Icon name="down"/></summary>
            <RunReceipt result={compactReceipt}/>
          </details>}</>
        : detail.error ? <Issue text={detail.error} retry={detail.refresh}/>
          : <p className="connector-muted" role="status">{detail.data ? '宿主暂时无法连接 MCP 服务。' : '正在读取 MCP 服务…'}</p>}
    </ConnectorDrawer>}
  </div></div>
}
