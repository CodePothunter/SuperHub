import {comparisonSummary,type Comparison,type ComparisonField} from '../core/workspace-comparison.ts'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { orderEnded, workspaceArchived, type V2Acceptance, type V2Attachment, type V2Delegation, type V2Session, type V2Workspace, type V2WorkspaceView } from '../core/workspace-v2.ts'
import { recommendWorkspaceIcon } from '../core/workspace-icons.ts'
import { historyItemId } from '../core/workspace-history.ts'
import { SUPERHUB_SURFACES, type SuperhubSurface } from '../core/workspace-product.ts'
import type { Scoped } from './superhub-api.ts'
import { V2Brand } from './workspace-brand.tsx'
import { WorkspaceIcon } from './workspace-icon.tsx'
import { WorkspaceColorMark, WORKSPACE_COLOR_STYLE } from './workspace-color.tsx'
import { CreateSpace, EditSpace, ManageWorkspaces } from './workspace-management.tsx'
import hubEmblem from './artwork/hub-fold.webp'
import { clearV2PrivateCache, resourceQuery, segment, useV2Read, useV2Write, V2Client, V2_ROOT } from './workspace-v2-api.ts'
import { ArchivedWorkspace, delegationState, Issue, readableTime, sessionKind, useArchived, V2Dialog, V2Icon } from './workspace-v2-elements.tsx'
import { isAgreementSource, isOrderOriginal, isWorkspaceIndex, isWorkspaceOrder, isWorkspaceView } from './workspace-v2-response.ts'
import { ConversationBoard, Transcript } from './workspace-v2-talk.tsx'
import { HistoryHome, HistoryPanel, TransferDialog } from './workspace-history.tsx'
import { WorkspaceLiaison } from './workspace-liaison.tsx'
import { UnreadBadge, unreadLabel, useLiaisonUnread } from './workspace-liaison-unread.tsx'
import { WorkspaceProfileImports } from './workspace-profile-import.tsx'
import { WorkspacePeople } from './workspace-people.tsx'
import { WorkspaceCalendar } from './workspace-calendar.tsx'
import { OrderOutputs } from './workspace-coding-delivery.tsx'
import { OutputsBoard, RecentOutputs } from './workspace-outputs.tsx'
import { OrderPlan } from './workspace-plan.tsx'
import { OrderFollowup } from './workspace-followup.tsx'
import { OrderExecution, OrderPermission, PendingCommandApprovals, usePendingApprovals } from './workspace-execution.tsx'
import { DirectoryDialog, directoryText, ProjectDirectory } from './workspace-directory.tsx'
import {TodayWork} from './workspace-today.tsx'
import type {ApprovalListItem} from './workspace-v2-response.ts'
import { NoticeDocumentBody, OrderResultInbox } from './workspace-notices.tsx'
import { OwnerActions, useOwnerActions } from './workspace-owner-actions.tsx'
import type { OwnerAction } from '../core/workspace-engagement.ts'
import { unreadBadge } from '../core/liaison-unread.ts'
import type { StaffMemberView } from '../core/workspace-staff.ts'
import { StaffBoard } from './workspace-staff.tsx'
import { canTakeOrder, isStaffView, staffPath } from './workspace-staff-response.ts'
import { WorkspaceSettings } from './workspace-settings.tsx'
import { DEFAULT_SETTINGS_SECTION, isSettingsSection, type SettingsSection } from './workspace-settings-sections.ts'
import { WorkspaceConnectors, type ConnectorDrawerName } from './workspace-connectors.tsx'
import { WORKSPACE_V2_STYLE } from './workspace-v2-style.ts'
import { DeleteWorkspaceTarget } from './workspace-conversation-actions.tsx'
import type { CommitmentSource } from '../core/workspace-followup.ts'
import type { ExperienceEvidence } from '../core/workspace-experience.ts'
import { DocumentBody, DocumentReader, requestSource, SourceComparison, useDocumentNavigation, WorkspaceDocumentNavigation,
  type DocumentRequest } from './workspace-document.tsx'
import { WORKSPACE_DOCUMENT_STYLE } from './workspace-document-style.ts'
import { materialSource, type MaterialItem } from '../core/workspace-materials.ts'
import { MATERIAL_RECOMMENDATIONS, MaterialNavigation, SaveMaterialButton } from './workspace-materials.tsx'

interface Props { scope: string; native?: () => void; configure: boolean; version?: string; reloadBrain: () => Promise<void> }
type Place = {
  view: SuperhubSurface | 'profile' | 'connectors'; workspace?: string; panel?: 'execution' | 'outputs' | 'staff' | 'experience'
  delegation?: string; session?: string; message?: string; trace?: string; item?: string; date?: string
  connectorReceipt?: string; connectorContext?: 'calendar'; connectorDrawer?: ConnectorDrawerName; calendarSources?: boolean
}
type Popup = 'new-space' | 'switch-space' | 'manage-spaces' | 'edit-space' | 'delegate' | 'new-session' | 'narrow' | 'cancel' | 'liaison' | 'import' | 'export'

export function readPlace(scope: string): Place {
  if (!location.hash.startsWith('#v2?')) return { view: 'today' }
  const params = new URLSearchParams(location.hash.slice(4))
  if (params.get('scope') !== scope) return { view: 'today' }
  const id = (key: string) => params.get(key) || undefined
  const view = params.get('view')
  const staffPanel = params.get('panel') === 'staff' ? 'staff' : undefined
  if (view === 'settings') {
    const item = id('item')
    return {view,panel:staffPanel,item:staffPanel || isSettingsSection(item) ? item : undefined}
  }
  if (view === 'calendar') return {view,date:id('date'),calendarSources:params.get('sources') === '1'}
  if (view === 'connectors') {
    const drawer = params.get('drawer')
    const fromCalendar = params.get('context') === 'calendar'
    return {view,item:id('item'),connectorReceipt:id('receipt'),connectorContext:fromCalendar ? 'calendar' : undefined,date:fromCalendar ? id('date') : undefined,
      connectorDrawer:drawer === 'keys' || drawer === 'records' || drawer === 'mcp' || drawer === 'mcp-details' || drawer === 'skills' ? drawer : undefined}
  }
  if (view === 'people' || view === 'history' || view === 'profile') return {view,item:id('item')}
  const panel = params.get('panel')
  const workPanel = panel === 'execution' || panel === 'outputs' || panel === 'experience' ? panel : staffPanel
  if (view === 'workspace' && workPanel === 'experience') return {view,workspace:id('workspace'),panel:workPanel}
  if (view === 'workspace') return {view,workspace:id('workspace'),panel:workPanel,item:staffPanel && id('item'),
    delegation:id('order') ?? id('delegation'),session:id('session'),message:id('message'),trace:id('trace')}
  return {view:'today',workspace:id('workspace')}
}

function placeHash(scope: string, next: Place) {
  const search = new URLSearchParams({scope,view:next.view})
  if (next.workspace) search.set('workspace', next.workspace)
  if (next.panel) search.set('panel', next.panel)
  if (next.session) search.set('session', next.session)
  if (next.message) search.set('message', next.message)
  if (next.trace) search.set('trace', next.trace)
  if (next.delegation) search.set('order', next.delegation)
  if (next.item) search.set('item', next.item)
  if (next.date) search.set('date', next.date)
  if (next.connectorContext) search.set('context', next.connectorContext)
  if (next.connectorReceipt) search.set('receipt',next.connectorReceipt)
  if (next.connectorDrawer) search.set('drawer', next.connectorDrawer)
  if (next.calendarSources) search.set('sources', '1')
  return '#v2?' + search
}

function settingsTopicPlace(place: Place) {
  return place.view === 'settings' && !place.panel && isSettingsSection(place.item)
}

export function WorkspaceV2(props: Props) { return <BrainWorkspace key={props.scope} {...props}/> }

function BrainWorkspace(props: Props) {
  const [denied, setDenied] = useState('')
  const deniedTitle = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => { if (denied) deniedTitle.current?.focus() }, [denied])
  const client = useMemo(() => ({ scope: props.scope, revoke(message: string) {
    clearV2PrivateCache(props.scope)
    setDenied(message)
  } }), [props.scope])
  return <div className="wv2"><style>{WORKSPACE_V2_STYLE + WORKSPACE_DOCUMENT_STYLE + WORKSPACE_COLOR_STYLE}</style><V2Client.Provider value={client}>
    {denied ? <main className="v2-bound v2-offline"><h1 ref={deniedTitle} tabIndex={-1}>工作区暂不可读</h1><p role="alert">{denied}</p>
      <button className="v2-button primary" onClick={() => setDenied('')}>重新连接</button>
      {props.native && <button className="v2-button" onClick={props.native}>返回 DSH</button>}</main> : <Home {...props}/>}
  </V2Client.Provider></div>
}

interface LiaisonSource extends Scoped {sessionId: string; traceId: string; messageId: string}
function isLiaisonSource(value: Scoped): value is LiaisonSource {
  const row = value as Partial<LiaisonSource>
  return [row.sessionId, row.traceId, row.messageId].every(field => typeof field === 'string' && field.length > 0)
}

function saveDocument(item: V2Attachment, provenance: {workspaceId: string; sessionId: string; messageId?: string; traceId?: string; orderId?: string}) {
  const source = materialSource({...provenance,kind:'document',attachmentId:item.id,version:item.version})
  return source && <div className="v2-document-actions"><SaveMaterialButton key={item.id + '/' + item.version} source={source}/></div>
}

function Home({ scope, native, configure, version, reloadBrain }: Props) {
  const [place, setPlace] = useState<Place>(() => readPlace(scope))
  const [opening, setOpening] = useState<Place>()
  const [popup, setPopup] = useState<Popup>()
  const [liaisonSource, setLiaisonSource] = useState<CommitmentSource>()
  const oldLiaisonSource = liaisonSource && !liaisonSource.traceId
  const sourceLookup = useV2Read(oldLiaisonSource ? resourceQuery('/chat/source',
    new URLSearchParams({sessionId:liaisonSource.sessionId, messageId:liaisonSource.messageId})) : undefined, isLiaisonSource)
  const shownLiaisonSource = oldLiaisonSource ? sourceLookup.data : liaisonSource
  const [orderStaff,setOrderStaff] = useState<StaffMemberView>()
  const [orderSession, setOrderSession] = useState<string>()
  const [visibleSession, setVisibleSession] = useState<string>()
  const [notice, setNotice] = useState('')
  const [noticeRevision, setNoticeRevision] = useState(0)
  const page = useRef<HTMLElement>(null)
  const documents = useDocumentNavigation(scope, page)
  const {abandon:abandonDocument,follow:followDocument} = documents
  const settingsButton = useRef<HTMLButtonElement>(null)
  const liaisonButton = useRef<HTMLButtonElement>(null)
  const currentPlace = useRef(place)
  useLayoutEffect(() => { currentPlace.current = place }, [place])
  const returnFocus = useRef<string | undefined>(settingsTopicPlace(place) ? 'settings-topic' : undefined)
  const connectorOriginScroll = useRef<number>(undefined)
  const afterConnectorDrawer = useRef<{hash:string;place:Place}>(undefined)
  const profileParent = useRef<{place:Place; scrollTop:number; fromLiaison:boolean}>(undefined)
  const profileListScroll = useRef(0)
  const returnScroll = useRef<number>(undefined)
  const showSpaces = place.view === 'today' || place.view === 'workspace' || place.panel === 'staff'
  const index = useV2Read(showSpaces ? V2_ROOT : undefined, isWorkspaceIndex, 15000)
  const spaces = index.data?.workspaces ?? []
  // An archived workspace opens only when asked for by id (「切换工作区 → 已归档」, a link); the default skips it.
  const activeSpaces = spaces.filter(space => !workspaceArchived(space))
  const chosenId = place.workspace || activeSpaces[0]?.id
  useLayoutEffect(() => {
    if (place.view !== 'workspace' || place.workspace || !chosenId || !location.hash.startsWith('#v2?')) return
    const params = new URLSearchParams(location.hash.slice(4))
    if (params.get('scope') !== scope || params.get('view') !== 'workspace' || params.get('workspace')) return
    // Resolve a workspace-less entry once, before another device can change the displayed order.
    params.set('workspace', chosenId)
    history.replaceState(history.state, '', '#v2?' + params)
    setPlace(previous => previous === place ? {...place, workspace:chosenId} : previous)
  }, [place, scope, chosenId])
  const workspace = spaces.find(row => row.id === chosenId)
  const base = workspace && V2_ROOT + '/' + segment(workspace.id)
  const current = useV2Read(place.view === 'workspace' ? base : undefined, isWorkspaceView, 8000)
  const view = current.data?.workspace.id === workspace?.id ? current.data : undefined
  // The one place that decides whether this workspace takes changes; everything below reads `ArchivedWorkspace`.
  const shown = view?.workspace ?? workspace
  const archived = place.view === 'workspace' && !!shown && workspaceArchived(shown)
  const personalId = index.data?.personalWorkspaceId ?? view?.personalWorkspaceId
  const delegation = view?.orders.find(row => row.id === place.delegation)
  const panel = place.panel === 'execution'
  const entering = place === opening
  const navigate = useCallback((next: Place, replace = false) => {
    const hash = placeHash(scope,next)
    const state = history.state
    const from = readPlace(scope).view
    if (location.hash !== hash) history[replace ? 'replaceState' : 'pushState']({...state, chiefDocumentParent:undefined,
      chiefSettingsParent:next.view === 'settings' ? replace ? state?.chiefSettingsParent : scope : undefined,
      chiefConnectorParent:next.view === 'connectors' ? from === 'connectors' ? state?.chiefConnectorParent : scope : undefined,
      chiefConnectorDrawer:next.connectorDrawer ? scope : undefined}, '', hash)
    abandonDocument()
    setPlace(next); setPopup(undefined); setLiaisonSource(undefined); setNotice('')
  }, [scope,abandonDocument])
  useEffect(() => {
    const follow = () => {
      if (followDocument()) return
      const next = readPlace(scope)
      const after = afterConnectorDrawer.current
      afterConnectorDrawer.current = undefined
      if (after && location.hash === after.hash) { navigate(after.place,true); return }
      const previous = currentPlace.current
      if (previous.view === 'settings' && next.view !== 'settings' && next.view !== 'connectors') returnFocus.current = 'settings-button'
      if (previous.view === 'settings' && previous.panel === 'staff' && next.view === 'settings' &&
        !next.panel && (next.item ?? DEFAULT_SETTINGS_SECTION) === DEFAULT_SETTINGS_SECTION) returnFocus.current = 'settings-staff'
      if (previous.view === 'connectors' && (next.view === 'calendar' || next.view === 'settings')) {
        returnScroll.current = connectorOriginScroll.current
        returnFocus.current = next.view === 'calendar' ? 'calendar-connectors'
          : next.item === 'connectors' ? 'open-connectors' : 'settings-topic'
      }
      if (settingsTopicPlace(next) && !returnFocus.current &&
        (previous.view !== next.view || previous.panel !== next.panel || previous.item !== next.item)) returnFocus.current = 'settings-topic'
      setPlace(next); setPopup(undefined); setLiaisonSource(undefined); setNotice('')
    }
    window.addEventListener('popstate', follow); window.addEventListener('hashchange', follow)
    return () => { window.removeEventListener('popstate', follow); window.removeEventListener('hashchange', follow) }
  }, [scope,followDocument,navigate])
  useLayoutEffect(() => {
    if (page.current) page.current.scrollTop = returnScroll.current ?? 0
    returnScroll.current = undefined
    if (entering) return
    const key = returnFocus.current
    if (key === 'settings-button') {
      settingsButton.current?.focus({preventScroll:true})
      returnFocus.current = undefined
      return
    }
    if (key === 'liaison-button') {
      liaisonButton.current?.focus({preventScroll:true})
      returnFocus.current = undefined
      return
    }
    const target = key && Array.from(page.current?.querySelectorAll<HTMLElement>('[data-focus]') ?? [])
      .find(el => el.dataset.focus === key && !el.closest('[hidden]'))
    if (target) { target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'nearest' }); returnFocus.current = undefined }
    else if (key === '') {
      const heading = place.session ? page.current?.querySelector<HTMLElement>('[data-conversation-title]') : page.current?.querySelector<HTMLElement>('[data-page-title]')
      if (heading) { heading.focus({ preventScroll: true }); returnFocus.current = undefined }
    }
  }, [place, view?.workspace.id, entering])
  function go(next: Place, focus = '') { returnFocus.current = focus; navigate(next) }
  const settingsSection = isSettingsSection(place.item) ? place.item : DEFAULT_SETTINGS_SECTION
  function selectSettingsSection(section: SettingsSection) {
    if (settingsSection === section) return
    returnFocus.current = 'settings-topic'
    navigate({view:'settings',item:section === DEFAULT_SETTINGS_SECTION ? undefined : section},true)
  }
  function openConnectors(connectorContext?: 'calendar', date?: string) {
    connectorOriginScroll.current = page.current?.scrollTop
    if (connectorContext && date && place.date !== date) navigate({view:'calendar',date,calendarSources:true},true)
    go({view:'connectors',connectorContext,date})
  }
  function openConnectorIssue(item:string,connectorReceipt?:string) {
    connectorOriginScroll.current = page.current?.scrollTop
    go({view:'connectors',item,connectorReceipt})
  }
  function backFromConnectors() {
    if (history.state?.chiefConnectorParent === scope) { history.back(); return }
    returnScroll.current = connectorOriginScroll.current
    const calendar = place.connectorContext === 'calendar'
    returnFocus.current = calendar ? 'calendar-connectors' : 'open-connectors'
    navigate(calendar ? {view:'calendar',date:place.date,calendarSources:true} : {view:'settings',item:'connectors'},true)
  }
  function changeConnectorDrawer(drawer?: ConnectorDrawerName) {
    if (!drawer && history.state?.chiefConnectorDrawer === scope) history.back()
    else navigate({...place,connectorDrawer:drawer},!drawer)
  }
  function chooseConnector(item?: string) {
    const next = {...place,item,connectorReceipt:undefined,connectorDrawer:undefined}
    if (place.connectorDrawer && history.state?.chiefConnectorDrawer === scope) {
      // Replace the conversation URL on the window's own entry after closing the list overlay.
      afterConnectorDrawer.current = {hash:placeHash(scope,{...place,connectorDrawer:undefined}),place:next}
      history.back()
    } else navigate(next,true)
  }
  async function enterCreated(next: Place, refresh: () => Promise<void>) {
    setOpening(next)
    go(next)
    await refresh()
    setOpening(current => current === next ? undefined : current)
  }
  function openWorkspaceReceipt(workspace: string, target: Pick<Place, 'panel' | 'session' | 'delegation' | 'trace' | 'message'> = {}) {
    void enterCreated({ view: 'workspace', workspace, ...target }, async () => {
      await Promise.all([index.refresh(), workspace === chosenId && current.refresh()])
    })
  }
  const openWorkspace = (id = activeSpaces[0]?.id) => go({ view: 'workspace', workspace: id })
  const openDelegation = (id: string) => go({ view: 'workspace', workspace: chosenId, delegation: id })
  const openSession = (id: string, from?: string, message?: string, trace?: string) =>
    go({ view: 'workspace', workspace: chosenId, panel: 'execution', session: id, delegation: from, message, trace })
  const openLiaisonSource = (source: CommitmentSource) => { setLiaisonSource(source); setPopup('liaison') }
  function openEvidence(source: ExperienceEvidence) {
    if (!source.workspaceId) return
    if (!source.sessionDeletedAt && source.sessionId && source.messageId &&
      (source.kind !== 'owner' || view?.sessions.some(session => session.id === source.sessionId))) {
      go({view:'workspace',workspace:source.workspaceId,delegation:source.orderId,
        panel:'execution',session:source.sessionId,message:source.messageId,trace:source.traceId})
    } else if (!source.orderDeletedAt && source.orderId) go({view:'workspace',workspace:source.workspaceId,delegation:source.orderId})
  }
  const openHistory = (item?: string) => go({ view: 'history', item })
  function openMaterialSource({source,author,at}: MaterialItem) {
    if (source.kind === 'liaison') return openLiaisonSource({...source,author,at})
    const workspace = source.workspaceId, delegation = source.orderId
    if (source.kind !== 'decision' && source.messageId) {
      go({view:'workspace',workspace,delegation,panel:'execution',session:source.sessionId,message:source.messageId,trace:source.traceId})
    } else if (delegation) go({view:'workspace',workspace,delegation})
  }
  const documentRequest = documents.request
  const documentSource = documentRequest && requestSource(documentRequest)
  const documentProvenance = documentRequest?.target.kind === 'workspace' ? documentRequest.target
    : documentRequest?.target.kind === 'evidence' && documentSource?.kind === 'workspace' ? documentSource : undefined
  const comparingConversation = documents.comparing && documents.originKind === 'conversation'
  const comparingLiaison = documents.comparing && documents.originKind === 'liaison'
  function openDocument(request: DocumentRequest, trigger?: HTMLElement) {
    const origin = popup === 'liaison' ? 'liaison' : trigger?.closest('.v2-reader') ? 'conversation' : undefined
    documents.open(request, origin, trigger)
  }
  const openDocumentSource = documentSource?.kind === 'workspace' ? () => go({view:'workspace',
    workspace:documentSource.workspaceId, panel:'execution', session:documentSource.sessionId, message:documentSource.messageId,
    trace:documentSource.traceId, delegation:documentSource.orderId}) : documentSource?.kind === 'liaison' ? () => {
      go({view:'today'})
      openLiaisonSource({...documentSource,author:'接口人',at:''})
    } : undefined
  function backFromDocument() {
    documents.back(() => {
      if (openDocumentSource) return openDocumentSource()
      const target = documentRequest?.target
      if (target?.kind === 'workspace') go({view:'workspace',workspace:target.workspaceId,
        ...(target.orderId ? {delegation:target.orderId} : {panel:'outputs'})})
      else if (target?.kind === 'history' || target?.kind === 'saved') openHistory(target.itemId)
      else if (target?.kind === 'person') go({view:'people',item:target.itemId})
      else go({view:'today'})
    })
  }
  /** 「设置 → 定时安排」：从接口人的定时提醒或「经验」面板进入，落在这一节。 */
  const openSchedules = () => go({ view: 'settings', item: 'schedules' },'settings-topic')
  const openProfile = (item?: string) => {
    const scrollTop = page.current?.scrollTop ?? 0
    if (place.view !== 'profile') profileParent.current = {place,scrollTop,fromLiaison:popup === 'liaison'}
    else if (!place.item) profileListScroll.current = scrollTop
    go({view:'profile',item})
  }
  const backFromProfile = () => {
    if (place.item) {
      returnScroll.current = profileListScroll.current
      go({view:'profile'}, 'profile-' + place.item)
      return
    }
    const parent = profileParent.current
    returnScroll.current = parent?.scrollTop
    go(parent?.place ?? {view:'today'}, parent?.fromLiaison ? 'liaison-button' : 'transfer-import')
  }
  function newOrder(sessionId?: string, staff?: StaffMemberView) { setOrderStaff(staff); setOrderSession(sessionId); setPopup('delegate') }
  const staffPanel = place.panel === 'staff'
  const experiencePanel = place.panel === 'experience'
  const outputsPanel = place.panel === 'outputs'
  const openOutputs = () => go({view:'workspace',workspace:chosenId,panel:'outputs'})
  // Outputs are re-read while an order can still deliver, and whenever the orders change (a turn spent, a new order).
  const outputsFeed = {live: !archived && !!view?.orders.some(order => !orderEnded(order) && !order.paused && !order.sessionDeletedAt),
    revision: view && [view.sessions.length, ...view.orders.map(order => [order.id, order.remainingTurns, order.sessionDeletedAt])].flat().join('/')}
  const selecting = place.view === 'workspace' && !!workspace
  const workspaceHeading = selecting && !panel && !place.delegation && shown
  const titleWorkspace = workspaceHeading || (selecting && !panel && delegation && shown)
  const reading = selecting && panel && !!place.session
  const libraryDetail = place.view === 'history' && !!place.item && place.item !== MATERIAL_RECOMMENDATIONS && !place.item.startsWith('ticket:')
  const liaisonSession = selecting && view?.sessions.find(s => s.id === (panel ? visibleSession : delegation?.sessionId))
  const liaisonOrder = liaisonSession && (delegation?.sessionId === liaisonSession.id ? delegation.id
    : !place.delegation && liaisonSession.delegationIds.length === 1 ? liaisonSession.delegationIds[0] : undefined)
  const lostWorkspace = place.workspace && index.data && !workspace
  // Preserve the count while a document covers the conversation and refresh it on visibility changes.
  const liaisonVisible = popup === 'liaison' && (!documentRequest || comparingLiaison)
  const unread = useLiaisonUnread(liaisonVisible, liaisonVisible ? 1 : 0)
  const ownerActions = useOwnerActions()
  const pending = ownerActions.data?.items ?? []
  const approvals = usePendingApprovals()
  const pendingDecisions = approvals.data ?? { approvals: [], acceptances: [] }
  const pendingCount = pending.length + new Set(pendingDecisions.approvals.map(row => row.id)).size
    + new Set(pendingDecisions.acceptances?.map(row => row.orderId)).size
  const pendingBadge = unreadBadge(pendingCount)
  const liaisonLabel = unreadLabel('一句话交办', unread)
    + (pendingBadge ? '，' + (pendingCount > 99 ? '超过 99' : pendingCount) + ' 件待回应' : '')
  const openOwnerAction = (row: OwnerAction) => go({view:'workspace', workspace:row.workspaceId, panel:'execution',
    session:row.sessionId, delegation:row.orderId, message:row.messageId})
  const openApproval = (row: ApprovalListItem) => go(row.workOrderId
    ? {view:'workspace',workspace:row.workspaceId,delegation:row.workOrderId}
    : {view:'workspace',workspace:row.workspaceId,panel:'execution',session:row.sessionId})
  const pendingList = (today: boolean) => <PendingCommandApprovals today={today} goToday={() => go({view:'today'})}
    list={pendingDecisions} ownerActions={pending} openOwnerAction={openOwnerAction} ownerActionError={ownerActions.error} retryOwnerActions={ownerActions.refresh}
    open={openApproval}
    openOrder={row => go({view:'workspace',workspace:row.workspaceId,delegation:row.orderId})}/>
  const lostOrder = !panel && place.delegation && (index.data && !workspace || view && !delegation)
  const reread = useCallback(async () => { await Promise.all([index.refresh(), current.refresh()]) }, [index.refresh, current.refresh])
  if (place.view === 'connectors') return <WorkspaceConnectors receiptId={place.connectorReceipt} selected={place.item} context={place.connectorContext} drawer={place.connectorDrawer}
    choose={chooseConnector} showDrawer={changeConnectorDrawer} back={backFromConnectors} home={() => go({view:'today'})}/>
  const pageTitle = place.view === 'workspace' ? (panel ? '执行对话' : delegation?.title ?? shown?.name ?? '工作区')
    : place.view === 'settings' && staffPanel ? '我的幕僚' : place.view === 'history' ? '资料库'
    : place.view === 'profile' ? place.item ? '核对资料' : '从别的助手导入' : SUPERHUB_SURFACES[place.view].label
  return <ArchivedWorkspace.Provider value={archived}><OwnerActions.Provider value={{ items:pending, refresh:ownerActions.refresh }}>
    <MaterialNavigation openItem={openHistory} openSource={openMaterialSource}>
    <WorkspaceDocumentNavigation.Provider value={openDocument}>
    <header className="v2-mast" hidden={!!documentRequest}><div className="v2-bound">
      <V2Brand home={() => go({ view: 'today' })}/>
      <nav aria-label="日常入口" className="v2-primary-nav">
        <button aria-current={place.view === 'today' || place.view === 'history' || place.view === 'profile' ? 'page' : undefined} onClick={() => go({ view: 'today', workspace: place.workspace })}><V2Icon name="today"/>{SUPERHUB_SURFACES.today.label}</button>
        <button aria-current={place.view === 'workspace' ? 'page' : undefined} onClick={() => openWorkspace(place.workspace)}><V2Icon name="work"/>{SUPERHUB_SURFACES.workspace.label}</button>
        <button aria-current={place.view === 'people' ? 'page' : undefined} onClick={() => go({ view:'people' })}><V2Icon name="group"/>{SUPERHUB_SURFACES.people.label}</button>
        <button aria-current={place.view === 'calendar' ? 'page' : undefined} onClick={() => go({ view:'calendar' })}><V2Icon name="calendar"/>{SUPERHUB_SURFACES.calendar.label}</button>
      </nav>
      <div className="v2-mast-actions">
        {native && <button className="v2-link" onClick={native} aria-label="返回 DSH"><V2Icon name="back"/><span className="v2-wide">DSH</span></button>}
        <button ref={settingsButton} className="v2-link" aria-current={place.view === 'settings' ? 'page' : undefined}
          onClick={() => { if (place.view !== 'settings') go({view:'settings'}) }} aria-label="设置">设置</button>
        <button ref={liaisonButton} className="v2-button primary v2-liaison-button" aria-label={liaisonLabel}
          onClick={() => setPopup('liaison')}><V2Icon name="chat"/>一句话交办
          {pendingBadge && <span className="v2-owner-action-count" aria-hidden="true">待回应 {pendingBadge}</span>}
          <UnreadBadge count={unread}/></button>
      </div>
    </div></header>
    <div className="v2-document-stage" ref={documents.frame} data-reading={!!documentRequest} data-compare={documents.comparing}>
    <div className="v2-document-origin" hidden={!!documentRequest && !comparingConversation && !comparingLiaison}
      data-comparing={comparingConversation || comparingLiaison || undefined}>
    <main ref={page} hidden={comparingLiaison} className={'v2-page' + (reading ? ' reading' : '')} tabIndex={-1}><div className={'v2-bound' + (place.view === 'today' ? ' v2-home' : '')}>
      {!libraryDetail && <div className={'v2-hero' + (place.view === 'workspace' ? ' v2-work-hero' : '')}><div>{place.view === 'today' && <div className="v2-eyebrow">
        {new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })}</div>}
        {place.view === 'history' && <button className="v2-link" onClick={() => go({ view: 'today' })}><V2Icon name="back"/>返回今天</button>}
        {place.view === 'profile' && <button className="v2-link" onClick={backFromProfile}><V2Icon name="back"/>{place.item ? '返回导入记录' : '返回'}</button>}
        {place.view === 'settings' && <button className="v2-link" onClick={() => {
          if (history.state?.chiefSettingsParent === scope) history.back()
          else if (staffPanel) go({view:'settings'},'settings-staff')
          else go({view:'today'},'settings-button')
        }}><V2Icon name="back"/>返回</button>}
        {selecting && (panel || delegation) && <div className="v2-eyebrow">{shown?.name}</div>}
        <div className={workspaceHeading ? 'v2-workspace-title' : undefined}>
          {workspaceHeading && <WorkspaceIcon icon={workspaceHeading.icon ?? recommendWorkspaceIcon(workspaceHeading.name, workspaceHeading.goal)}/>}
          <h1 data-page-title tabIndex={-1} className={titleWorkspace ? 'v2-workspace-marked-title' : undefined}>
            {titleWorkspace ? <><WorkspaceColorMark color={titleWorkspace.color} title={titleWorkspace.name}/><span>{pageTitle}</span></> : pageTitle}
          </h1>
        </div>
        {workspaceHeading && workspaceHeading.goal && <p>{workspaceHeading.goal}</p>}
      </div>{place.view === 'workspace' && spaces.length > 0 && <div className="v2-actions v2-workspace-actions">
        {selecting && !archived && <button className="v2-button" onClick={() => setPopup('edit-space')}><V2Icon name="pencil"/>编辑工作区</button>}
        <button className="v2-button" onClick={() => setPopup('switch-space')}>切换工作区<V2Icon name="down"/></button>
      </div>}
        {(place.view === 'today' || place.view === 'history') && <div className="v2-actions v2-transfer" aria-label="资料交换">
          <button className="v2-link" data-focus="transfer-import" onClick={() => setPopup('import')}>导入</button>
          <button className="v2-link" onClick={() => setPopup('export')}>导出</button>
        </div>}
        {place.view === 'profile' && <button className="v2-link" onClick={() => setPopup('export')}>导出</button>}
      </div>}
      {place.view === 'today' ? <>
        <Issue text={ownerActions.error} retry={ownerActions.refresh}/>
        <Issue text={approvals.error} retry={approvals.refresh}/>
        <TodayWork questions={pending} approvals={pendingDecisions.approvals} acceptances={pendingDecisions.acceptances ?? []}
          revision={noticeRevision} openQuestion={openOwnerAction} refresh={ownerActions.refresh}
          openOrder={(workspace,delegation) => go({view:'workspace',workspace,delegation})}
          approvalDecided={row => approvals.refresh(previous => ({
            ...previous, approvals:previous.approvals.filter(item => item.id !== row.id),
          }))}/>
      </> : <>{pendingList(false)}
        <OrderResultInbox today={false} goToday={() => go({view:'today'})} revision={noticeRevision} workspaces={spaces}/></>}
      {selecting && <nav className="v2-subnav" aria-label="工作区版面">
        <button aria-current={!place.panel ? 'page' : undefined} onClick={() => openWorkspace(chosenId)}><V2Icon name="work"/>概览</button>
        <button aria-current={panel ? 'page' : undefined} onClick={() => go({ view: 'workspace', workspace: chosenId, panel: 'execution' })}><V2Icon name="chat"/>执行</button>
        <button aria-current={outputsPanel ? 'page' : undefined} onClick={openOutputs}><V2Icon name="box"/>产物</button>
        <button aria-current={staffPanel ? 'page' : undefined} onClick={() => go({view:'workspace',workspace:chosenId,panel:'staff'})}><V2Icon name="group"/>幕僚</button>
        <button aria-current={experiencePanel ? 'page' : undefined} onClick={() => go({view:'workspace',workspace:chosenId,panel:'experience'})}><V2Icon name="book"/>经验</button>
      </nav>}
      {selecting && archived && shown && <ArchivedBanner workspace={shown} restored={async () => { await reread(); setNotice('已恢复「' + shown.name + '」。') }}/>}
      {place.view === 'history' && <HistoryPanel itemId={place.item} openItem={openHistory} back={() => openHistory()}/>}
      {place.view === 'profile' && <WorkspaceProfileImports selected={place.item} open={openProfile}/>}
      {place.view === 'settings' && !staffPanel && <WorkspaceSettings configure={configure} reloadBrain={reloadBrain}
        section={settingsSection} selectSection={selectSettingsSection}
        openConnectorIssue={openConnectorIssue} openConnectors={() => openConnectors()}
        openStaff={() => go({view:'settings',panel:'staff'})}/>}
      {place.view === 'settings' && staffPanel && <StaffBoard key={place.item ?? 'list'} spaces={spaces} selected={place.item}
        select={item => go({view:'settings',panel:'staff',item})} openOrder={(workspace,delegation) => go({view:'workspace',workspace,delegation})}
        openEvidence={openEvidence}
        openMembership={(workspace,item) => go({view:'workspace',workspace,panel:'staff',item})}/>}
      {place.view === 'people' && <WorkspacePeople selected={place.item} open={item => go({view:'people',item})}
        back={() => go({view:'people'},place.item)}/>}
      {place.view === 'calendar' && <WorkspaceCalendar selectedDate={place.date} selectDate={date => navigate({view:'calendar',date})}
        sourcesOpen={place.calendarSources} changeSources={(calendarSources,date) => {
          returnScroll.current = page.current?.scrollTop
          navigate({...place,calendarSources,date:date ?? place.date},true)
        }} openConnectors={date => openConnectors('calendar',date)}
        openDelegation={(workspace, delegation) => go({view:'workspace',workspace,delegation})}/>}
      {place.view === 'today' && <>
        <img className="v2-home-emblem" src={hubEmblem} width={420} height={420} alt="" aria-hidden="true"/>
        <section className="v2-liaison-card">
          <div><h2>接口人</h2><p>把想办的事交给我，或接着上次的对话。</p></div>
          <button className="v2-button primary" onClick={() => setPopup('liaison')}>打开对话<V2Icon name="next"/></button></section>
        <HistoryHome openLibrary={() => openHistory()} openItem={openHistory}/>
        <section className="v2-today" aria-label="我的工作区"><div className="v2-section-head"><h2>我的工作区</h2>
          <div className="v2-actions v2-workspace-list-actions">
            {activeSpaces.length > 0 && <button className="v2-link" aria-label="管理工作区" onClick={() => setPopup('manage-spaces')}>管理</button>}
            <button className="v2-link" onClick={() => setPopup('new-space')}><V2Icon name="plus"/>创建工作区</button>
          </div></div>
          <Issue text={index.error} retry={index.refresh}/>
          {index.data ? <TodaySpaces spaces={spaces} open={openWorkspace} showArchived={() => setPopup('switch-space')}/>
            : !index.error && <p role="status" className="v2-quiet">正在读取工作区…</p>}
        </section>
      </>}
      {place.view === 'workspace' && <Issue text={index.error} retry={index.refresh}/>}
      {place.view === 'workspace' && !index.data && !index.error && <p role="status" className="v2-quiet">正在读取工作区…</p>}
      {index.data && place.view === 'workspace' && (entering ? <p role="status" className="v2-quiet">正在打开…</p>
        : lostOrder && place.delegation ? <MissingOrder base={base} id={place.delegation} back={() => openWorkspace(workspace?.id)}/>
        : !spaces.length || !place.workspace && !activeSpaces.length ? <section className="v2-welcome"><V2Icon name="work"/><h2>按项目整理会话和工单</h2>
          {spaces.length > 0 && <p>工作区都已归档，可在「切换工作区 → 已归档」查看或恢复。</p>}
          <button className="v2-button" onClick={() => setPopup('new-space')}><V2Icon name="plus"/>创建工作区</button></section>
        : lostWorkspace ? <div className="v2-empty">这份工作区已不可用。 <button className="v2-link" onClick={() => setPopup('switch-space')}>选择工作区</button></div>
        : <><Issue text={current.error} retry={current.refresh}/>
          {!view && !current.error && <p role="status" className="v2-quiet">正在读取会话和工单…</p>}
          {view && base && (panel ? <ConversationBoard key={view.workspace.id} base={base} view={view} selected={place.session} origin={place.delegation} sourceMessage={place.message} trace={place.trace}
            visible={setVisibleSession}
            open={id => openSession(id, delegation?.sessionId === id ? delegation.id : undefined)}
            target={(id,orderId) => openSession(id,orderId)} newOrder={newOrder}
            back={() => go({ view: 'workspace', workspace: chosenId, panel: 'execution' }, 'session-' + place.session)}
            openDelegation={openDelegation} create={() => setPopup('new-session')} changed={current.refresh}/>
            : outputsPanel ? <OutputsBoard key={view.workspace.id} base={base} feed={outputsFeed}/>
            : staffPanel || experiencePanel ? <StaffBoard key={view.workspace.id+'/'+place.panel+'/'+(place.item ?? 'list')}
              workspace={view} spaces={spaces} selected={place.item} experience={experiencePanel}
              select={item => go({view:'workspace',workspace:chosenId,panel:'staff',item})}
              openOrder={(workspace,delegation) => go({view:'workspace',workspace,delegation})}
              openEvidence={openEvidence}
              openMembership={(workspace,item) => go({view:'workspace',workspace,panel:'staff',item})}
              openGlobal={item=>go({view:'settings',panel:'staff',item})} openSchedules={openSchedules}
              assign={staff => newOrder(undefined,staff)}/>
            : place.delegation ? delegation ? <WorkOrderPage key={delegation.id} job={delegation} view={view} base={base} message={place.message} trace={place.trace}
              back={() => go({ view: 'workspace', workspace: chosenId }, 'job-' + delegation.id)}
              open={(id,message,trace) => id === delegation.sessionId && !trace ? go({view:'workspace',workspace:chosenId,delegation:delegation.id,message}) : openSession(id, delegation.id, message, trace)}
              openLiaisonSource={openLiaisonSource}
              openOrder={openDelegation} target={(id,orderId) => orderId ? openDelegation(orderId) : openSession(id)} newOrder={newOrder}
              popup={setPopup} changed={current.refresh}/>
              : null
            : <><ProjectDirectory key={view.workspace.id} workspace={view.workspace} changed={current.refresh}/>
              <RecentOutputs key={'outputs-' + view.workspace.id} base={base} feed={outputsFeed} showAll={openOutputs} openOrder={openDelegation}/>
              <Overview view={view} openJob={openDelegation} openSession={openSession} delegate={() => newOrder()} create={() => setPopup('new-session')}/>
              <ArchiveWorkspace key={view.workspace.id} workspace={view.workspace} personalId={personalId} done={async () => {
                const name = view.workspace.name
                go({view:'today'})
                setNotice('已归档「' + name + '」，可在「切换工作区 → 已归档」恢复。')
                await reread()
              }}/></>)}
        </>)}
      {notice && <p className="v2-feedback" role="status">{notice}</p>}
      {place.view === 'today' && version && <footer className="v2-home-version">SuperHub {version}</footer>}
    </div></main>
    {popup === 'liaison' && oldLiaisonSource && !shownLiaisonSource && <V2Dialog title="定位接口人原话" close={() => {setPopup(undefined);setLiaisonSource(undefined)}}>
      {sourceLookup.error ? <Issue text={sourceLookup.error} retry={sourceLookup.refresh}/> : <p role="status">正在查找原话…</p>}
    </V2Dialog>}
    {popup === 'liaison' && (!oldLiaisonSource || shownLiaisonSource) && <WorkspaceLiaison key={JSON.stringify([shownLiaisonSource?.sessionId, shownLiaisonSource?.traceId, shownLiaisonSource?.messageId])} scope={scope}
      presentation={documentRequest ? comparingLiaison ? 'inline' : 'hidden' : 'modal'}
      surface={place.view === 'profile' ? 'history' : place.view} workspace={selecting ? workspace : undefined}
      trace={shownLiaisonSource?.traceId} sourceMessage={shownLiaisonSource?.messageId} sourceSession={shownLiaisonSource?.sessionId}
      currentTrace={() => setLiaisonSource(undefined)}
      sessionId={liaisonSession ? liaisonSession.id : undefined} sessionTraceId={liaisonSession ? place.trace : undefined} workOrderId={liaisonOrder || undefined}
      selectedId={place.view === 'people' ? place.item : place.view === 'calendar' ? place.date : selecting ? workspace.id : undefined}
      close={() => {setPopup(undefined);setLiaisonSource(undefined)}} openProfileImport={openProfile}
      pending={(pendingCount > 0 || ownerActions.error) ? pendingList(true) : undefined}
      changed={reread} openWorkspace={openWorkspaceReceipt}
      openDelegation={(workspace, delegation) => openWorkspaceReceipt(workspace, { delegation })}
      openSession={(workspace, session, message, trace) => openWorkspaceReceipt(workspace, { panel: 'execution', session, message, trace })}
      openRoom={id => openHistory(historyItemId('room', id))} openSchedules={openSchedules} openConnectorIssue={openConnectorIssue}/>}
    {(popup === 'import' || popup === 'export') && <TransferDialog key={popup} mode={popup} close={() => setPopup(undefined)}
      openProfile={() => openProfile()} openLibrary={() => openHistory()}/>}
    {popup === 'switch-space' && <V2Dialog title="切换工作区" close={() => setPopup(undefined)}>
      <WorkspaceSwitcher spaces={spaces} current={selecting ? workspace.id : undefined} open={openWorkspace} create={() => setPopup('new-space')}/></V2Dialog>}
    {popup === 'new-space' && <CreateSpace close={() => setPopup(undefined)} done={id => enterCreated({ view: 'workspace', workspace: id }, index.refresh)}/>}
    {popup === 'manage-spaces' && <ManageWorkspaces spaces={spaces} close={() => setPopup(undefined)} refresh={index.refresh}/>}
    {popup === 'edit-space' && selecting && shown && <EditSpace key={shown.id} workspace={shown} close={() => setPopup(undefined)} refresh={reread}
      saved={space => { setPopup(undefined); setNotice('已更新「' + space.name + '」。') }}/>}
    {popup === 'delegate' && view && !archived && <CreateWorkOrder view={view} inSession={orderSession} staff={orderStaff} close={() => setPopup(undefined)}
      done={job => enterCreated(orderSession ? {view:'workspace',workspace:view.workspace.id,panel:'execution',session:orderSession,delegation:job.id}
        : {view:'workspace',workspace:view.workspace.id,delegation:job.id}, current.refresh)}/>}
    {popup === 'new-session' && view && base && !archived && <CreateSession base={base} view={view} close={() => setPopup(undefined)}
      done={id => enterCreated({ view: 'workspace', workspace: chosenId, panel: 'execution', session: id }, current.refresh)}/>}
    {(popup === 'narrow' || popup === 'cancel') && delegation && base && !archived && <ChangeDelegation action={popup} job={delegation} base={base} close={() => setPopup(undefined)}
      done={async () => { setPopup(undefined); setNotice(popup === 'narrow' ? '已记录新的执行范围。' : '工单已取消。'); await current.refresh() }}/>}
    </div>
    {documentRequest && <DocumentReader request={documentRequest} close={backFromDocument}
      returnLabel={documents.originKind ? '返回对话' : '返回'}
      choose={openDocument} canCompare={documents.canCompare} comparing={documents.comparing}
      toggleComparison={documents.toggleComparison} openSource={openDocumentSource}>
      {documentRequest.target.kind === 'notice' ? <NoticeDocumentBody request={documentRequest}
        changed={() => setNoticeRevision(revision => revision + 1)}
        openOrder={row => go({view:'workspace',workspace:row.workspaceId,delegation:row.orderId})}
        openSource={row => go({view:'workspace',workspace:row.workspaceId,delegation:row.orderId,panel:'execution',
          session:row.sessionId,message:row.messageId,trace:row.traceId})}>
        {(item,row) => {
          if (item) return saveDocument(item,row)
          const source = materialSource({...row,kind:'report',reportId:row.id})
          return source && <div className="v2-document-actions"><SaveMaterialButton key={row.id + '/' + row.version} source={source}/></div>
        }}
      </NoticeDocumentBody> : <DocumentBody request={documentRequest}>
        {item => documentProvenance && saveDocument(item,documentProvenance)}
      </DocumentBody>}
    </DocumentReader>}
    {documents.comparing && !comparingConversation && !comparingLiaison && documentSource?.kind === 'workspace' && openDocumentSource &&
      <SourceComparison source={documentSource} open={openDocumentSource}/>}
    </div>
    </WorkspaceDocumentNavigation.Provider>
  </MaterialNavigation></OwnerActions.Provider></ArchivedWorkspace.Provider>
}

function MissingOrder({base, id, back}: {base?: string; id: string; back: () => void}) {
  const state = useV2Read(base && base + '/orders/' + segment(id), isWorkspaceOrder)
  const message = state.status === 410 ? '工单已删除。' : state.status === 404 || !base ? '这张工单已不可用。' : !state.error && '正在读取工单…'
  return <div className="v2-empty">
    {message ? <span role="status">{message}</span> : <Issue text={state.error} retry={state.refresh}/>}
    {' '}<button className="v2-link" onClick={back}>返回工作区</button>
  </div>
}

export { V2Brand } from './workspace-brand.tsx'

function WorkspaceRow({space, open}: {space: V2Workspace; open: (id: string) => void}) {
  return <button type="button" className="v2-space-card" data-workspace-id={space.id} onClick={() => open(space.id)}>
    <WorkspaceIcon icon={space.icon ?? recommendWorkspaceIcon(space.name, space.goal)}/>
    <span className="v2-space-description"><strong className="v2-workspace-marked-title">
      <WorkspaceColorMark color={space.color} title={space.name}/><span>{space.name}</span></strong>{space.goal && <small>{space.goal}</small>}
      {space.archivedAt && <small>已归档 · {archivedTime(space.archivedAt)}</small>}</span>
    <span className="v2-open">进入工作区<V2Icon name="next"/></span>
  </button>
}

/** When a workspace was archived, in the reader's own time zone (with the year: an archive can be old). */
const archivedTime = (at: string) => new Date(at).toLocaleString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })

/** 「今天」's 「我的工作区」: the active workspaces. Archived ones wait under 「切换工作区 → 已归档」. */
export function TodaySpaces({ spaces, open, showArchived }: { spaces: V2Workspace[]; open: (id: string) => void; showArchived: () => void }) {
  const active = spaces.filter(space => !workspaceArchived(space))
  const archived = spaces.length - active.length
  if (active.length) return <div className="v2-space-grid">{active.map(space => <WorkspaceRow key={space.id} space={space} open={open}/>)}</div>
  return <p className="v2-empty">{archived ? '没有进行中的工作区。' : '还没有工作区。'}
    {archived > 0 && <> <button type="button" className="v2-link" onClick={showArchived}>查看已归档（{archived}）</button></>}</p>
}

/** 「切换工作区」: the active workspaces, then the archived ones folded under 「已归档（N）」 (open when the current one is archived). */
export function WorkspaceSwitcher({ spaces, current, open, create }: {
  spaces: V2Workspace[]; current?: string; open: (id: string) => void; create: () => void
}) {
  const active = spaces.filter(space => !workspaceArchived(space))
  const archived = spaces.filter(space => workspaceArchived(space))
  return <>
    {active.length ? <div className="v2-space-grid v2-rows">{active.map(space => <WorkspaceRow key={space.id} space={space} open={open}/>)}</div>
      : <p className="v2-quiet">没有进行中的工作区。</p>}
    {archived.length > 0 && <details className="v2-archived-spaces" open={archived.some(space => space.id === current) || undefined}>
      <summary>已归档（{archived.length}）</summary>
      <div className="v2-space-grid v2-rows">{archived.map(space => <WorkspaceRow key={space.id} space={space} open={open}/>)}</div>
    </details>}
    <button className="v2-button" onClick={create}><V2Icon name="plus"/>创建工作区</button>
  </>
}

/** Atop an archived workspace: since when, that it is read-only, and 「恢复」. */
export function ArchivedBanner({ workspace, restored }: { workspace: V2Workspace; restored: () => Promise<void> }) {
  const write = useV2Write()
  return <section className="v2-archived-banner" aria-label="工作区已归档">
    <div><strong>已归档{workspace.archivedAt && ' · ' + archivedTime(workspace.archivedAt)}</strong>
      <small>只读：工单、对话和交付照常可看；恢复后才能发言、开单或修改。</small></div>
    <button type="button" className="v2-button" disabled={write.busy} onClick={async () => {
      if (await write.post<Scoped & { workspace: V2Workspace }>(V2_ROOT + '/' + segment(workspace.id) + '/restore', {})) await restored()
    }}>{write.busy ? '正在恢复…' : '恢复'}</button>
    <Issue text={write.error}/>
  </section>
}

/**
 * 「归档工作区」 at the foot of the overview, with a confirmation; not offered for 「我的交办」 (`personalId`) or an
 * archived workspace. A refusal (unfinished orders, something running) is the host's own words, shown in the dialog.
 */
export function ArchiveWorkspace({ workspace, personalId, done }: { workspace: V2Workspace; personalId?: string; done: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false)
  const write = useV2Write()
  const archived = useArchived()
  if (archived || workspace.id === personalId) return null
  return <section className="v2-archive-workspace" aria-label="归档">
    <button type="button" className="v2-link" onClick={() => setConfirming(true)}>归档工作区</button>
    {confirming && <V2Dialog title="归档这个工作区？" meta={workspace.name} close={() => setConfirming(false)}>
      <p>归档后工作区只读，从「今天」收起，可随时在「切换工作区 → 已归档」恢复。</p>
      <p className="v2-quiet">工单、对话、交付、项目目录和幕僚都会原样保留。还有没完成、没取消的工单（含已暂停的）或正在运行的回合时不能归档。</p>
      <Issue text={write.error}/>
      <div className="v2-actions">
        <button type="button" className="v2-button primary" disabled={write.busy} onClick={async () => {
          const receipt = await write.post<Scoped & { workspace: V2Workspace }>(V2_ROOT + '/' + segment(workspace.id) + '/archive', {})
          if (receipt) { setConfirming(false); await done() }
        }}>{write.busy ? '正在归档…' : '确认归档'}</button>
        <button type="button" className="v2-link" onClick={() => setConfirming(false)}>取消</button>
      </div>
    </V2Dialog>}
  </section>
}

export function Overview({ view, openJob, openSession, delegate, create }: {
  view: V2WorkspaceView; openJob: (id: string) => void; openSession: (id: string) => void; delegate: () => void; create: () => void
}) {
  const archived = useArchived()
  const {color, name} = view.workspace
  const orphaned = view.orders.filter(order => order.sessionDeletedAt)
  const orderRow = (order: V2Delegation) => <button data-focus={'job-' + order.id} className="v2-row v2-order-row" key={order.id} onClick={() => openJob(order.id)}>
    <span className="v2-row-title"><strong className="v2-workspace-marked-title"><WorkspaceColorMark color={color} title={name}/><span>{order.title}</span></strong>
      <span className="v2-status">{delegationState(order)}</span></span>
    <small>{order.owner}{order.promise !== order.title && ' · ' + order.promise}</small>
    {order.status === 'done' ? <span className="v2-next" data-state="done">已完成{order.completedAt && ' · ' + readableTime(order.completedAt)}</span>
      : order.status === 'closed' ? order.reason && <span className="v2-next">{order.reason}</span>
      : !order.sessionDeletedAt && order.nextCheckAt && <span className="v2-next">下次跟进 · {readableTime(order.nextCheckAt)}</span>}</button>
  return <section className="v2-work-orders" aria-label="会话与工单">
    <div className="v2-section-head"><h2><V2Icon name="chat"/>会话与工单</h2>
      {!archived && <div className="v2-actions"><button className="v2-link" onClick={create}>新建会话</button><button className="v2-button" onClick={delegate}>新建工单</button></div>}</div>
    {view.sessions.length || orphaned.length ? <div className="v2-order-groups">{view.sessions.map(session => {
      const orders = view.orders.filter(order => order.sessionId === session.id)
      return <section key={session.id} className="v2-card" aria-label={session.title}>
        <button className="v2-row v2-order-session" data-focus={'session-' + session.id} onClick={() => openSession(session.id)}>
          <span className="v2-row-title"><strong className="v2-workspace-marked-title">
            <WorkspaceColorMark color={color} shape="line" title={name}/><span>{session.title}</span></strong><V2Icon name="next"/></span>
          <small>{sessionKind(session)}{session.closed && ' · 已关闭'} · {orders.length} 张工单</small></button>
        {orders.map(orderRow)}
      </section>
    })}{orphaned.length > 0 && <section className="v2-card" aria-label="所属会话已删除">
      <h3 className="v2-orphaned-heading">所属会话已删除</h3>{orphaned.map(orderRow)}</section>}</div> : <div className="v2-empty">还没有会话或工单。</div>}
  </section>
}

/** The liaison's last acceptance review, as the order page states it. */
export function acceptanceState(row: V2Acceptance) {
  if (row.verdict === 'failed') return '未完成验收' + (row.reason ? '：' + row.reason : '')
  if (row.verdict === 'pass') return '已对照约定核对，达标 · ' + readableTime(row.at)
  const gaps = row.gaps?.length ? '：' + row.gaps.join('；') : ''
  return (row.awaitingOwner ? '追问后仍有缺口，等你决定' : row.reason ? '有缺口（' + row.reason + '）' : '有缺口，已追问执行者') + gaps
}

/** Wide enough for the conversation and the order's details side by side. */
export const ORDER_SIDE_PANEL_MIN = 960

/**
 * A work order opens as its conversation: the executor's dialogue is the main area. The order's terms, tier, results,
 * controls and records sit in a side panel on a wide workspace, and in a collapsible 「工单信息」 above the conversation
 * otherwise. Approval cards stay outside the fold so a waiting command is always visible.
 */
export function WorkOrderPage({ job, view, base, message, trace, back, open, openLiaisonSource, openOrder, target, newOrder, popup, changed, initialWide = false }: {
  job: V2Delegation; view: V2WorkspaceView; base: string; message?: string; trace?: string; back: () => void; open: (id: string, message?: string, trace?: string) => void
  openOrder: (id: string) => void; target: (sessionId: string, orderId?: string) => void; newOrder: (sessionId: string) => void
  popup: (value: Popup) => void; changed: () => Promise<void>
  openLiaisonSource?: (source: CommitmentSource) => void
  /** Layout before the workspace width is measured. */
  initialWide?: boolean
}) {
  const page = useRef<HTMLElement>(null)
  const [wide, setWide] = useState(initialWide)
  useLayoutEffect(() => {
    const el = page.current?.closest<HTMLElement>('.wv2') ?? page.current
    if (!el) return
    const measure = () => setWide(el.clientWidth >= ORDER_SIDE_PANEL_MIN)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const session = view.sessions.find(s => s.id === job.sessionId)
  // A roster group's approval cards stand above its composer; the order keeps its command record here.
  const execution = session && (session.kind === 'coding' || session.engine === 'roster')
    && <OrderExecution key={job.id} base={base} job={job} session={session} cards={session.kind === 'coding'}/>
  const info = <OrderInfo job={job} view={view} base={base} open={open} openLiaisonSource={openLiaisonSource}
    popup={popup} changed={changed} deleted={() => { back(); void changed() }}/>
  return <section ref={page} className="v2-job v2-order-page" data-wide={wide}>
    <button className="v2-link" onClick={back}><V2Icon name="back"/>返回概览</button>
    {!wide && <details className="v2-order-fold"><summary>工单信息<small>{delegationState(job)}</small></summary>{info}</details>}
    {!wide && execution}
    <div className="v2-order-layout">
      <div className="v2-order-chat">{session ? <Transcript key={JSON.stringify([session.id, job.id, trace, message])}
        embedded base={base} session={session} view={view} origin={job.id} trace={trace} currentTrace={() => open(session.id)}
        sourceMessage={message} compact={!wide} back={back} openDelegation={openOrder} target={target} newOrder={newOrder} changed={changed}/>
        : <div className="v2-empty">{job.sessionDeletedAt ? '所属会话已删除。' : '这张工单的会话暂不可用。'}</div>}</div>
      {wide && <aside className="v2-order-info" aria-label="工单信息"><h2>工单信息</h2>{execution}{info}</aside>}
    </div>
  </section>
}

function ComparisonDetails({comparison:c,version,owner,path}:{comparison:Comparison;version:number;owner:string;path:string}) {
  const [opened,setOpened]=useState(false)
  const query=useV2Read(opened?path:undefined,isAgreementSource)
  const labels:Record<ComparisonField,string>={subjects:'比较对象',images:'逐家截图',total:'总张数',deadline:'交付期限',budget:'预算',minimum:'每家最低成本',focus:'重点',access:'材料范围'}
  return <details className="v2-original v2-order-original" onToggle={event=>setOpened(event.currentTarget.open)}>
    <summary>{comparisonSummary(c,owner)}{Object.keys(c.pending).length>0 && '有待确认项。'}</summary>
    {Object.values(c.pending).map(text=><p key={text}>待确认 · {text}</p>)}
    <p>{c.subjects.map(s=>s.name+(s.exempt?'（免图）':c.perSubject?'（'+c.perSubject+' 张）':'')).join('、')}</p>
    {Object.entries(c.sources).map(([key,ref])=><p key={key}>
      {ref.version===version?(version===1?'初始':'变更'):'保留'} · {labels[key as ComparisonField]} · 第 {ref.version} 版
      {query.data?.version===version && query.data.quotes[key] && <q>{query.data.quotes[key]}</q>}
    </p>)}
    <Issue text={query.error} retry={query.refresh}/>
    <small>核对归档文件中对应标题或列表项下的图片引用、可读性和重复内容。图片是否真实反映该对象仍需人工核实。预算和期限不授予付费或登录权限。</small>
  </details>
}

function OrderInfo({ job, view, base, open, openLiaisonSource, popup, changed, deleted }: {
  job: V2Delegation; view: V2WorkspaceView; base: string; open: (id: string, message?: string, trace?: string) => void;
  popup: (value: Popup) => void; changed: () => Promise<void>; deleted: () => void
  openLiaisonSource?: (source: CommitmentSource) => void
}) {
  const action = useV2Write()
  const archived = useArchived()
  const decisions = view.decisions.filter(d => d.delegationId === job.id)
  const session = view.sessions.find(s => s.id === job.sessionId)
  const history = view.sessions.filter(s => s.id !== job.sessionId && job.historySessionIds?.includes(s.id))
  const paused = job.paused === true
  const [binding, setBinding] = useState(false)
  const gated = session?.kind === 'coding' || session?.engine === 'roster'
  const directory = gated ? view.directories?.[job.id] : undefined
  return <div className="v2-order-details">
    <section aria-label="工单约定"><h3>工单约定</h3>
      {job.agreement?.comparison && <ComparisonDetails key={job.agreement.version} comparison={job.agreement.comparison}
        version={job.agreement.version} owner={job.owner} path={base+'/orders/'+segment(job.id)+'/agreement'}/>}
      <dl className="v2-card v2-ledger">{[['负责人', job.owner], ['承诺结果', job.promise],
        ...(job.agreement ? [['交付材料', '约定第 ' + job.agreement.version + ' 版 · ' + ([
          job.agreement.minFiles && '至少 ' + job.agreement.minFiles + ' 份文件',
          job.agreement.names.length && job.agreement.names.join('、'),
          job.agreement.images && '至少 ' + job.agreement.images + ' 张配图',
          job.agreement.comparison?.perSubject && '按比较对象核对截图',
        ].filter(Boolean).join('，') || '未指定必交文件或配图')]] : []),
        ['状态', delegationState(job)],
        ...(job.status === 'closed' ? [['关闭原因', job.reason]] : job.status === 'done' ? [['完成时间', (job.completedAt ? readableTime(job.completedAt) : '')
          + (job.completedBy === 'owner-words' ? ' · 按你在对话中的话收单' : job.completedBy === 'owner' ? ' · 你已确认收单' : '')]]
          : job.nextCheckAt && !job.sessionDeletedAt ? [['下次跟进',readableTime(job.nextCheckAt) + ' · 按周期安排']] : []),
        ...(!orderEnded(job) && job.reason ? [['当前情况', job.reason]] : []),
        ...(job.acceptance ? [['接口人验收', acceptanceState(job.acceptance)]] : []), ['执行范围', job.boundary],
        ...(gated ? [['运行目录', directoryText(directory)]] : []),
        ...(session ? [['所属会话', session.title + ' · ' + sessionKind(session) + (session.closed ? ' · 已关闭' : '')]]
          : job.sessionDeletedAt ? [['所属会话', '已删除']] : [])].map(([label, value]) =>
          <div key={label}><dt>{label}</dt><dd>{value || '尚未登记'}</dd></div>)}</dl>
      {directory?.source === 'superhub' && !archived && <div className="v2-actions"><button className="v2-link" onClick={() => setBinding(true)}>绑定项目目录</button></div>}
      {binding && !archived && <DirectoryDialog workspace={view.workspace} close={() => setBinding(false)} changed={changed}/>}
      {job.status === 'done' && session && !archived && <div className="v2-actions">
          <button className="v2-button" disabled={action.busy} onClick={async () => { await action.post(base + '/orders/' + segment(job.id) + '/action', { action: 'reopen', expectedGeneration: job.generation }); await changed() }}>重新打开</button></div>}
      {!orderEnded(job) && !archived && <div className="v2-actions">
          <button className="v2-button primary" disabled={action.busy} onClick={async () => { await action.post(base + '/orders/' + segment(job.id) + '/action', { action: 'complete', expectedGeneration: job.generation, ...(job.hasSchedule && {stopSchedule: true}) }); await changed() }}>{job.hasSchedule ? '标为完成并停止周期安排' : '标为完成'}</button>
          {session && <button className="v2-button" disabled={action.busy} onClick={async () => { await action.post(base + '/orders/' + segment(job.id) + '/action', { action: paused ? 'resume' : 'pause', expectedGeneration: job.generation }); await changed() }}>{paused ? '恢复工单' : '暂停工单'}</button>}
          {session && <button className="v2-button" onClick={() => popup('narrow')}>收窄范围</button>}<button className="v2-link" onClick={() => popup('cancel')}>取消工单</button></div>}
      <div className="v2-actions"><DeleteWorkspaceTarget path={base + '/orders/' + segment(job.id)} kind="工单" title={job.title} done={deleted}/></div>
      <Issue text={action.error}/>
    </section>
    {gated && <OrderPermission key={job.id} base={base} job={job} changed={changed} archived={archived}/>}
    <OrderOutputs job={job} base={base} sessions={session ? [session,...history] : history}/>
    {job.hasOriginal && <OrderOriginal key={job.id} path={base + '/orders/' + segment(job.id) + '/original'}/>}
    {decisions.length > 0 && <section className="v2-decisions"><h3>决定记录</h3>{decisions.map(d => <div className="v2-decision" key={d.id + '/' + d.version}>
      <small>{readableTime(d.at)}</small><p>{d.text}</p>
      <SaveMaterialButton source={{kind:'decision',workspaceId:d.workspaceId,orderId:d.delegationId,decisionId:d.id,version:d.version}}/>
    </div>)}</section>}
    {session && <OrderPlan key={job.id} base={base} job={job}/>}
    <OrderFollowup base={base} job={job} session={session} openSource={open} openLiaisonSource={openLiaisonSource}/>
    {history.length + (job.deletedHistorySessions?.length ?? 0) > 0 && <details className="v2-delivery-log"><summary>历史会话（{history.length + (job.deletedHistorySessions?.length ?? 0)}）</summary>
      {history.map(s => <button className="v2-row" key={s.id} onClick={() => open(s.id)}>{s.title}</button>)}
      {job.deletedHistorySessions?.map(s => <div className="v2-row" key={s.id}>{s.title} · 会话已删除</div>)}</details>}
  </div>
}

function OrderOriginal({path}:{path:string}) {
  const [opened,setOpened] = useState(false)
  const query = useV2Read(opened ? path : undefined, isOrderOriginal)
  return <details className="v2-original v2-order-original" onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>原始交办</summary><Issue text={query.error} retry={query.refresh}/>
    {query.data ? <>{!query.data.original.complete && <small>原单留存的片段</small>}<p>{query.data.original.text}</p></>
      : opened && !query.error && <p role="status">正在读取原话…</p>}</details>
}

function values(event: FormEvent<HTMLFormElement>) { event.preventDefault(); return new FormData(event.currentTarget) }
const field = (data: FormData, key: string) => String(data.get(key) ?? '').trim()

export function CreateWorkOrder({ view, inSession, staff, close, done }: {
  view: V2WorkspaceView; inSession?: string; staff?: StaffMemberView; close: () => void; done: (order: V2Delegation) => Promise<void>
}) {
  const write = useV2Write()
  const [pickingStaff,setPickingStaff] = useState(false)
  const [pickedId,setPickedId] = useState('')
  const [session,setSession] = useState('')
  const [planFirst,setPlanFirst] = useState(false)
  // Only a roster with a node member is refreshed, for its online state; without one the roster is read once.
  const [located,setLocated] = useState(!!staff?.location)
  const roster = useV2Read(pickingStaff || staff?.location ? staffPath(view.workspace.id) : undefined,isStaffView,located ? 5000 : undefined)
  const nodeRoster = !!staff?.location || (roster.data ? roster.data.members.some(m=>!!m.location) : located)
  if (nodeRoster !== located) setLocated(nodeRoster)
  const target = inSession || session
  const rosterTarget = !target || view.sessions.some(s => s.id === target && s.engine === 'roster')
  const candidates = roster.data?.members.filter(member=>canTakeOrder(member) && (!member.location || rosterTarget)) ?? []
  const assigned = staff?.location ? candidates.find(m=>m.id === staff.id) : staff ?? candidates.find(m => m.id === pickedId)
  const unavailable = !!(pickedId || staff?.location) && !assigned || !!assigned?.location && !!roster.error
  const available = view.sessions.filter(s => !s.closed && (!assigned || s.executor === 'dsh') && (!assigned?.location || s.engine === 'roster'))
  // A chosen conversation the picked member cannot join falls back to a new one instead of silently disabling the form.
  if (session && !available.some(s=>s.id === session)) setSession('')
  const existing = available.find(s => s.id === inSession)
  const canPlan = !unavailable && !assigned && (!target || available.some(s => s.id === target && s.engine === 'roster'))
  const blocked = write.busy || unavailable || !!target && !available.some(s=>s.id === target) || planFirst && !canPlan
  return <V2Dialog title="新建工单" meta={existing?.title ?? view.workspace.name} close={close}><form onSubmit={async event => {
    const data = values(event)
    if (blocked) return
    const title = field(data,'title')
    const sessionId = inSession || field(data,'session')
    const result = await write.post<Scoped & { order: V2Delegation }>(V2_ROOT + '/' + segment(view.workspace.id) + '/orders', {
      title, promise: field(data,'promise') || title, owner: assigned?.name ?? (field(data,'owner') || '接口人'), ...(assigned && {staffId:assigned.id}),
      ...(sessionId && {sessionId}),
      ...(planFirst && {planFirst:true}),
    })
    if (result) await done(result.order)
  }}>
    <label>你想交办什么？<textarea name="title" required maxLength={500} placeholder="写下希望团队完成的事"/></label>
    <label>承诺结果<input name="promise" maxLength={8000} placeholder="可补充怎样才算完成"/></label>
    {!staff && !inSession && available.length > 0 && <label>所属会话<select name="session" value={session} onChange={e=>setSession(e.target.value)}><option value="">新建会话</option>
      {available.map(s => <option value={s.id} key={s.id}>{s.title}</option>)}</select></label>}
    <label>负责人<input key={assigned?.id ?? 'free'} name="owner" defaultValue={assigned?.name} readOnly={!!assigned} maxLength={160} placeholder="接口人"/></label>
    {assigned?.location && <p className="v2-quiet">执行设备 · {assigned.deviceName ?? '工作节点'} · <code>{assigned.location.directory}</code></p>}
    {staff?.location && <Issue text={roster.error} retry={roster.refresh}/>}
    {unavailable && !roster.error && (roster.data ? <Issue text="所选幕僚当前无法接单，请重新选择。"/> : <p role="status">正在核对工作节点…</p>)}
    {!staff && (!existing || existing.executor === 'dsh') && <details className="v2-settings-fold" onToggle={e=>{if (e.currentTarget.open) setPickingStaff(true)}}>
      <summary>从本区幕僚中选择</summary><Issue text={roster.error} retry={roster.refresh}/>
      {roster.data && (candidates.length || pickedId ? <label>指派幕僚<select value={pickedId} onChange={e=>setPickedId(e.target.value)}>
        <option value="">自行填写负责人</option>{pickedId && !assigned && <option value={pickedId} disabled>幕僚暂不可用</option>}
        {candidates.map(m=><option key={m.id} value={m.id}>{m.name}{m.location && ' · '+(m.deviceName ?? '工作节点')}</option>)}</select></label>
        : <p>可在工作区的「幕僚」页邀请一位幕僚。</p>)}</details>}
    {(canPlan || planFirst) && <fieldset>
      <label className="v2-check"><input type="checkbox" checked={planFirst} onChange={e=>setPlanFirst(e.target.checked)}/>先看分工，确认后再派发</label>
      {planFirst && (canPlan
        ? <p role="status">本次只建单。请到「工单信息」打开「预览分工与预算」，核对后再启用。</p>
        : <Issue text="请选用群聊并取消指定幕僚，或取消勾选后直接交办。"/>)}
    </fieldset>}
    <Issue text={write.error}/>
    <button className="v2-button primary" disabled={blocked}>{write.busy ? '正在创建…' : planFirst ? '只创建工单' : '交给团队'}</button></form></V2Dialog>
}

/** Every new conversation is a group of the owner, the liaison and the workspace's staff: there is no executor to choose. */
export function CreateSession({ base, view, close, done }: { base: string; view: V2WorkspaceView; close: () => void; done: (id: string) => Promise<void> }) {
  const write = useV2Write()
  return <V2Dialog title="新建会话" meta={view.workspace.name} close={close}><form onSubmit={async event => {
    const data = values(event)
    // `kind` keeps an older host on its group path; the group engine ignores it.
    const result = await write.post<Scoped & { session: V2Session }>(base + '/sessions', { title: field(data,'title'), kind: 'group', executor: 'dsh' })
    if (result) await done(result.session.id)
  }}><label>会话名称<input name="title" required maxLength={300} placeholder="这场会话要聊什么？"/></label>
    <p className="v2-quiet">新会话是一场群聊：你、接口人和本工作区的幕僚都在里面。没有 @ 人的话先交给接口人；写 @名字 直接叫那位成员。</p>
    <Issue text={write.error}/><button className="v2-button primary" disabled={write.busy}>{write.busy ? '正在创建…' : '创建会话'}</button></form></V2Dialog>
}

function ChangeDelegation({ action, job, base, close, done }: { action: 'narrow'|'cancel'; job: V2Delegation; base: string; close: () => void; done: () => Promise<void> }) {
  const write = useV2Write()
  const [generation] = useState(job.generation)
  const narrow = action === 'narrow'
  return <V2Dialog title={narrow ? '收窄执行范围' : '取消这张工单？'} meta={job.title} close={close}><form onSubmit={async event => {
    const data = values(event)
    const result = await write.post(base + '/orders/' + segment(job.id) + '/action', { action, expectedGeneration: generation,
      ...(narrow ? { boundary: field(data,'detail') } : { reason: field(data,'detail') || '由你取消' }) })
    if (result) await done()
  }}>{!narrow && <p>后续执行会停止，已经发生的工作仍可查看。</p>}
    <label>{narrow ? '新的执行范围' : '取消原因（选填）'}<textarea name="detail" required={narrow} maxLength={narrow ? 4000 : 2000}/></label>
    <Issue text={write.error}/><button className="v2-button primary" disabled={write.busy}>{narrow ? '保存范围' : '确认取消工单'}</button></form></V2Dialog>
}
