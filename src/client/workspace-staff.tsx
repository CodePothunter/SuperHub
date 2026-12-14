import {ownerCheckTask} from '../core/workspace-experience.ts'
import {assessments,type Assessment,type Observation} from '../core/workspace-experience-observation.ts'
import { useState, type FormEvent } from 'react'
import { isStaffMemberExecutor, workforceBlock, WORKFORCE_BLOCK_LABEL, type StaffMemberView, type StaffView } from '../core/workspace-staff.ts'
import { deviceLabel } from './workforce-devices.ts'
import { WORKFORCE_FILE_NOTE } from './workforce-files.ts'
import { FOLLOW_LIAISON, ModelPicker, type ModelValue } from './model-select.tsx'
import type { ExperienceEvidence, ExperienceMemory } from '../core/workspace-experience.ts'
import { workspaceArchived, type V2Workspace, type V2WorkspaceView } from '../core/workspace-v2.ts'
import { ARCHIVED_NOTE, Issue, readableTime, useArchived, V2Dialog, V2Icon } from './workspace-v2-elements.tsx'
import { useV2Read, useV2Write } from './workspace-v2-api.ts'
import { defaultStaffPortrait } from '../core/workspace-avatars.ts'
import { ChatAvatar } from './workspace-chat-avatar.tsx'
import { StaffPortraitPicker } from './workspace-staff-portrait.tsx'
import { DreamScheduleNote } from './workspace-schedules.tsx'
import { canTakeOrder, isExperienceVersion, isSharedExperienceVersion, isStaffImpact, isStaffRecipients, isStaffView, staffPath } from './workspace-staff-response.ts'
import { useOpenDocument } from './workspace-document.tsx'

interface Props {
  workspace?: V2WorkspaceView
  spaces: V2Workspace[]
  selected?: string
  experience?: boolean
  select:(id?:string)=>void
  openMembership:(workspace:string,staffId:string)=>void
  openOrder:(workspace:string,order:string)=>void
  openEvidence?:(source:ExperienceEvidence)=>void
  openGlobal?:(id?:string)=>void
  /** 「设置 → 定时安排」：每周经验整理在那里开关。 */
  openSchedules?:()=>void
  assign?:(member:StaffMemberView)=>void
}
type Action = 'location' | 'execution' | 'create' | 'invite' | 'join' | 'duty' | 'edit' | 'leave' | 'learn' | 'revise' | 'share' | 'reset'
type Operation = {action:Action; memory?:ExperienceMemory; shared?:boolean}
type Save = (body:Record<string,unknown>,message:string,path?:string)=>Promise<boolean>

function formData(event:FormEvent<HTMLFormElement>) { event.preventDefault(); return new FormData(event.currentTarget) }
const field = (data:FormData,key:string) => String(data.get(key) ?? '').trim()
type Executor = NonNullable<StaffMemberView['executor']>
const EXECUTORS: Record<Executor,string> = {dsh:'DSH', codex:'Codex', 'claude-code':'Claude Code', remote:'远程'}

/** Why a node member cannot take a call, judged like the scheduler and the group badge (the view's executor is the effective one). */
function placementLabel(member: StaffMemberView) {
  const block = workforceBlock(member)
  return block && WORKFORCE_BLOCK_LABEL[block]
}

export function expectedRun(member: StaffMemberView, includeLocation = true) {
  return {executor:member.unknownExecutor ?? member.executor ?? 'dsh',model:member.model ?? '',reasoningEffort:member.reasoningEffort ?? '',...includeLocation && member.location && {location:member.location}}
}

export function runLabel(member: Pick<StaffMemberView,'unknownExecutor'|'executor'|'model'|'reasoningEffort'|'effectiveModel'|'effectiveReasoningEffort'>) {
  if (member.unknownExecutor !== undefined) return `执行：${member.unknownExecutor || '未知'}（暂不支持此执行器，执行设置只读）`
  const executor = member.executor ?? 'dsh'
  if (executor !== 'dsh') return '执行：' + EXECUTORS[executor] + '（模型以它自己的配置为准）'
  const model = member.effectiveModel ?? member.model
  const effort = member.effectiveModel ? member.effectiveReasoningEffort : member.reasoningEffort
  return '执行：DSH · ' + (model ? model + (effort ? '（思考深度 ' + effort + '）' : '') : '沿用接口人的模型')
}

/** Compare against the opening snapshot, not a later roster poll. Never send hidden DSH fields. */
export function executionPatch(saved:StaffMemberView | undefined, executor:Executor, run:ModelValue, location:StaffMemberView['location'] | null = saved?.location) {
  const changedModel = run.model !== (saved?.model ?? '')
  return {
    ...((location?.deviceId !== saved?.location?.deviceId || location?.directory !== saved?.location?.directory) && {location:location ?? null}),
    ...(executor !== (saved?.executor ?? 'dsh') && {executor}),
    ...(executor === 'dsh' && changedModel && {model:run.model}),
    ...(executor === 'dsh' && run.model && (changedModel || run.effort !== (saved?.reasoningEffort ?? '')) && {reasoningEffort:run.effort}),
  }
}

function expiryDay(expiresAt: string, timeZone?: string) {
  const last = new Date(Date.parse(expiresAt) - 1)
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(last)
  return ['year','month','day'].map(type=>parts.find(part=>part.type===type)?.value).join('-')
}

function dateExpired(memory: ExperienceMemory) {
  return memory.status === 'retired' && memory.maintenance?.action === 'expire'
    && memory.expiresAt === memory.maintenance.at
}

/** Retired by the organizer (not paused, expired or reset): the owner can bring back the version before it in one step. */
function systemRetired(memory: ExperienceMemory) {
  return memory.status === 'retired' && memory.maintenance?.actor === 'system' && memory.maintenance.action === 'retire'
    && !memory.conflict?.length && !!memory.previousVersions?.length
}

function experienceState(memory: ExperienceMemory) {
  if (memory.pendingInference && memory.status==='active') return '待确认推断 · 尚未使用'
  if (memory.conflict?.length) return '暂停使用 · 待裁决'
  if (memory.replacementPending) return '来源已更新 · 暂停使用'
  return memory.status === 'retired' ? '已停用' : '已采纳'
}

/** Candidates have ended: an older host may still list them, but they are not shown. */
const shown = (memory: Pick<ExperienceMemory,'status'>) => memory.status !== 'proposed'

function maintenanceLabel(memory: ExperienceMemory) {
  const operation = memory.maintenance
  if (!operation) return '历史未记录操作方式'
  if (operation.actor === 'owner') return '按本人指示'
  if (operation.action === 'accept' || operation.actor === 'system' && operation.action === 'learn' && memory.status === 'active') {
    return operation.actor === 'system' ? '自动采纳' : '手动采纳'
  }
  if (operation.action === 'expire') return '自动过期'
  if (operation.action === 'pause') return '自动暂停'
  if (operation.action === 'revise') return operation.actor === 'system' ? '自动更正' : '手动更正'
  if (operation.action === 'restore') return '手动恢复'
  if (operation.action === 'retire') return operation.actor === 'system' ? '自动停用' : '手动停用'
  return operation.actor === 'system' ? '自动整理' : '手动添加'
}

export function StaffBoard(props:Props) {
  const {workspace,spaces,selected,experience,select,openMembership,openOrder,openGlobal,openEvidence,openSchedules,assign} = props
  const workspaceId = workspace?.workspace.id
  const path = staffPath(workspaceId,experience)
  const query = useV2Read(path,isStaffView,10000)
  const write = useV2Write(isStaffView,false)
  const [operation,setOperation] = useState<Operation | 'portrait'>()
  const [message,setMessage] = useState('')
  const [showError,setShowError] = useState(false)
  // In an archived workspace the panel only reads: no invite, create, duty, experience, share, portrait or reset.
  const readOnly = useArchived() && !!workspace
  // Joining or sharing goes only to workspaces that take changes.
  const activeSpaces = spaces.filter(space => !workspaceArchived(space))
  // A revoked or reset entry must not reappear from the previous observation after a failed refresh.
  const view = query.error ? undefined : query.data
  const member = view?.members.find(m=>m.id === selected)
  const memberships = member?.memberships ?? []
  const belongsOnCard = (memory: {staffId?:string;workspaceId?:string}) => memory.staffId === selected && (!workspaceId || memory.workspaceId === workspaceId)
  const memories: ExperienceMemory[] = [
    ...(view?.memories.filter(belongsOnCard).map(m=>({...m,audience:'staff' as const})) ?? []),
    ...(view?.retiredMemories?.filter(belongsOnCard) ?? []),
  ].filter(shown)
  const received = view?.received.filter(s=>s.staffId === selected) ?? []
  const label = (id:string) => spaces.find(w=>w.id === id)?.name ?? '工作区'
  const open = (action:Action,memory?:ExperienceMemory,shared=false) => { setShowError(false); setMessage(''); setOperation({action,memory,shared}) }
  const save:Save = async (body,success,destination=path) => {
    setShowError(true)
    const result = await write.post<StaffView>(destination,body,receipt=>
      destination === path ? query.refresh(()=>receipt) : query.refresh())
    if (!result) return false
    setOperation(undefined)
    setMessage(success)
    if (body.action === 'leave' && workspaceId) select()
    return true
  }
  function choose(id?:string) { setOperation(undefined); setMessage(''); setShowError(false); select(id) }
  const scopeTitle = experience ? '工作区经验' : workspace ? '工作区幕僚' : '我的幕僚'
  const showMemory = (memory: ExperienceMemory) => {
    const editable = workspaceId === memory.workspaceId && !readOnly
    const shared = memory.audience === 'shared'
    const identity = shared ? {audience:'shared'} : {staffId:memory.staffId}
    const command = (action: string, text: string, extra?: Record<string,unknown>) =>
      void save({action,...identity,memoryId:memory.id,version:memory.version,...extra},text)
    const needsDecision = !!memory.conflict?.length
    const shares = view?.shares.filter(s=>s.memoryId === memory.id) ?? []
    return <article key={memory.id} className="v2-card v2-staff-memory">
      <div className="v2-experience-meta">
        <strong>{experienceState(memory)}</strong>
        <small>{maintenanceLabel(memory)}</small>
        <small>{memory.workspaceId ? label(memory.workspaceId) : '全局'} · <time dateTime={memory.maintenance?.at ?? memory.at}>
          {readableTime(memory.maintenance?.at ?? memory.at)}</time></small>
      </div>
      <p>{memory.text}</p>
      <ExperienceDetails memory={memory} openEvidence={openEvidence} timeZone={view?.timeZone}/>
      {memory.observation && <ObservationDetails observation={memory.observation} openEvidence={openEvidence}
        openOrder={id=>openOrder(memory.workspaceId!,id)} editable={editable && !write.busy}
        assess={extra=>command('assess','已更新这版交付的反馈。',extra)}/>}
      {editable && <div className="v2-actions">
        {workspaceId && memory.status === 'active' && !memory.pendingInference && !needsDecision && !memory.replacementPending && (memory.observation ?
          <button className="v2-link" disabled={write.busy} onClick={()=>{
            if (window.confirm('停止观察并删除本规则的观察记录和反馈？原有要求仍然生效。')) command('stopObservation','已清除观察记录，原有要求仍然生效。')
          }}>停止并清除观察</button>
          : <button className="v2-link" disabled={write.busy} onClick={()=>{
            if (window.confirm('只在本机记录新工单的适用情况、送达和交付反馈。不会改变权限或停用要求。更正或停用此版本将清除观察记录。开启观察？')) command('observe','已开始本地观察。')
          }}>开始本地观察</button>)}
        <button className="v2-link" disabled={write.busy} onClick={()=>{
          if (window.confirm('永久清除此经验的所有版本、共享、衍生经验与观察记录？原始会话和交付成果将保留。此操作无法撤销。')) command('forget','已清除经验及衍生记录。')
        }}>永久清除</button>
      </div>}
      <div className="v2-actions">{memory.orderDeletedAt ? <span className="v2-quiet">来源工单已删除</span>
        : memory.orderId && memory.workspaceId && <button className="v2-link" onClick={()=>openOrder(memory.workspaceId!,memory.orderId!)}>查看来源工单</button>}
        {memory.lastUsed?.orderDeletedAt ? <span className="v2-quiet">最近提供给工单 · 已删除</span>
          : memory.lastUsed && <button className="v2-link" onClick={()=>openOrder(memory.lastUsed!.workspaceId,memory.lastUsed!.orderId)}>最近提供给工单 · {readableTime(memory.lastUsed.at)}</button>}</div>
      {editable && systemRetired(memory) && <div className="v2-actions">
        <button className="v2-link" disabled={write.busy} onClick={()=>command('restore','已恢复这条经验。',{restoreVersion:memory.previousVersions!.at(-1)})}>
          恢复停用前的版本</button></div>}
      {editable && (memory.status !== 'retired' || needsDecision || dateExpired(memory)) && <div className="v2-actions">
        {workspaceId && memory.status === 'active' && !memory.pendingInference && !needsDecision && !memory.replacementPending
          && <button className="v2-link" onClick={()=>open('share',memory,shared)}>共享经验</button>}
        <button className="v2-link" onClick={()=>open('revise',memory,shared)}>{memory.pendingInference ? '核对并确认' : dateExpired(memory) ? '更新期限' : '更正'}</button>
        {(memory.status !== 'retired' || needsDecision) && <button className="v2-link" disabled={write.busy}
          onClick={()=>command('retire','这条经验已停用。')}>{needsDecision ? '确认停用' : '停用'}</button>}
      </div>}
      {!shared && !editable && memory.workspaceId && memory.workspaceId !== workspaceId && memory.staffId &&
        <button className="v2-link" onClick={()=>openMembership(memory.workspaceId!,memory.staffId!)}>到来源工作区管理</button>}
      {!!memory.previousVersions?.length && <ExperienceVersions memory={memory} editable={editable && !write.busy}
        openEvidence={openEvidence} sharedOnly={experience} timeZone={view?.timeZone}
        restore={version=>command('restore','已恢复所选经验版本。',{restoreVersion:version})}/>}
      {shares.map(s=><div className="v2-staff-share" key={s.id}>
        <strong>已共享给{label(s.targetWorkspaceId)}{s.targetStaffName ? ' · '+s.targetStaffName : s.targetAudience === 'shared' ? ' · 本区成员' : ''}</strong><p>{s.text}</p>
        {s.purpose && <small>用途 · {s.purpose}</small>}{s.expiresAt && <small>有效期至 {readableTime(s.expiresAt)}</small>}
        {editable && <button className="v2-link" disabled={write.busy} onClick={()=>command('revoke','已撤回共享。',{shareId:s.id})}>撤回共享</button>}
      </div>)}
    </article>
  }
  const showShared = (shared: ExperienceMemory[], heading = '共同经验') =>
    <section className="v2-staff-section" aria-label={heading}><div className="v2-section-head"><h3>{heading}</h3>
      {!readOnly && <div className="v2-actions">
        <button className="v2-link" onClick={()=>open('learn',undefined,true)}>添加共同经验</button>
      </div>}</div>
      {!shared.length && <p className="v2-quiet">尚未登记共同经验。</p>}
      {shared.map(showMemory)}
    </section>

  const sharedMemories = view?.sharedExperiences?.filter(shown) ?? []
  const inheritedShared = sharedMemories.filter(m=>!m.workspaceId)
  return <section className="v2-staff" aria-label={scopeTitle}>
    <Issue text={query.error} retry={query.refresh}/>
    {!view && !query.error && <p role="status">{experience ? '正在读取经验…' : '正在读取幕僚…'}</p>}
    {view && (experience ? <>
      <header className="v2-section-head"><h2>工作区经验</h2></header>
      <DreamScheduleNote openSchedules={openSchedules}/>
      {showShared(sharedMemories.filter(m=>m.workspaceId === workspaceId),'本区共同经验')}
      {inheritedShared.length > 0 && <section className="v2-staff-section" aria-label="全局共同经验">
        <div className="v2-section-head"><h3>全局共同经验</h3>
          {openGlobal && <button className="v2-link" onClick={()=>openGlobal()}>到「我的幕僚」管理</button>}
        </div>
        {inheritedShared.map(showMemory)}
      </section>}
      {!!view.sharedReceived?.length && <section className="v2-staff-section" aria-label="本区获准借入的共同经验">
        <h3>本区获准借入的共同经验</h3>{view.sharedReceived.map(showBorrowed)}
      </section>}
    </> : selected ? <>
      <button className="v2-link" onClick={()=>choose()}><V2Icon name="back"/>返回名册</button>
      {member ? <>
        <header className="v2-section-head"><div className="v2-staff-identity"><ChatAvatar portrait={member.portrait ?? defaultStaffPortrait(member.id)}/><div><small>{member.homeWorkspaceId ? label(member.homeWorkspaceId)+'专属' : '全局幕僚'}</small><h2>{member.name}</h2></div></div>
          {assign && canTakeOrder(member) && !readOnly && <button className="v2-button primary" onClick={()=>assign(member)}>交给这位幕僚</button>}</header>
        <p className="v2-staff-brief">{member.brief}</p>
        {member.location && <p className="v2-quiet">{member.deviceName ?? '工作节点'} · {placementLabel(member) ?? (canTakeOrder(member) ? '在线，可接工单' : '在线，仅限群聊讨论')} · <code>{member.location.directory}</code></p>}
        <p className="v2-quiet">{runLabel(member)}{member.modelSource && ' · 来源：'+member.modelSource}
          {member.modelNote && <small>{member.modelNote}</small>}</p>
        {!readOnly && member.unknownExecutor === undefined && (!member.homeWorkspaceId || member.homeWorkspaceId === workspaceId) &&
          <button className="v2-link" onClick={()=>open('execution')}>{member.homeWorkspaceId ? '编辑执行设置' : '编辑全局执行设置'}</button>}
        {workspaceId && !readOnly && !member.homeWorkspaceId && (member.unknownExecutor !== undefined || member.executor === 'remote'
          ? member.location && <button className="v2-link" onClick={()=>open('location')}>清除本区工作节点</button>
          : (!!view.devices?.length || view.device || member.location) && <button className="v2-link" onClick={()=>open('location')}>设置本区所在设备</button>)}
        {workspaceId === member.homeWorkspaceId ? !readOnly && <div className="v2-actions">
          <button className="v2-link" onClick={()=>{setShowError(false);setMessage('');setOperation('portrait')}}>更换头像</button>
          <button className="v2-link" onClick={()=>open('edit')}>编辑职责</button></div>
          : member.homeWorkspaceId ? <button className="v2-link" onClick={()=>openMembership(member.homeWorkspaceId!,member.id)}>打开专属幕僚卡</button>
          : openGlobal && <button className="v2-link" onClick={()=>openGlobal(member.id)}>打开全局幕僚卡</button>}
        {workspace ? <section className="v2-staff-section"><h3>本区职责</h3>
          <p>{memberships.find(m=>m.workspaceId === workspaceId)?.duty || member.brief || '沿用通用职责'}</p>
          {!readOnly && <div className="v2-actions"><button className="v2-link" onClick={()=>open('duty')}>调整本区职责</button>
            {!member.homeWorkspaceId && <button className="v2-link" onClick={()=>open('leave')}>移出本区</button>}</div>}
          <h3>负责工单</h3>
          <div className="v2-card">{workspace.orders.filter(o=>o.staffId === member.id).length
            ? workspace.orders.filter(o=>o.staffId === member.id).map(o=><button key={o.id} className="v2-row" onClick={()=>openOrder(workspace.workspace.id,o.id)}>{o.title}</button>)
            : <p className="v2-quiet">还没有负责的工单。</p>}</div>
        </section> : <section className="v2-staff-section"><h3>参与的工作区</h3>
          <div className="v2-actions">{memberships.map(m=><button key={m.workspaceId} className="v2-button" onClick={()=>openMembership(m.workspaceId,member.id)}>{label(m.workspaceId)}</button>)}
            {!member.homeWorkspaceId && activeSpaces.some(w=>!memberships.some(m=>m.workspaceId === w.id)) && <button className="v2-link" onClick={()=>open('join')}>加入工作区</button>}</div>
          {!memberships.length && <p className="v2-quiet">尚未加入工作区。</p>}
        </section>}
        <section className="v2-staff-section"><div className="v2-section-head"><h3>成长记录</h3>
          {(workspaceId || !member.homeWorkspaceId) && !readOnly && <button className="v2-button" onClick={()=>open('learn')}>添加经验</button>}</div>
          {!memories.length && <p className="v2-quiet">尚未登记经验。</p>}
          {memories.map(showMemory)}
          {received.length > 0 && <><h3>本区获准使用</h3>{received.map(showBorrowed)}</>}
        </section>
        {!readOnly && <button className="v2-link" onClick={()=>open('reset')}>{workspaceId ? '重置本区记忆' : '重置全部记忆'}</button>}
      </> : <p className="v2-empty">这位幕僚已不在当前名册中。</p>}
    </> : <>
      <div className="v2-section-head">{workspace && <h2>工作区幕僚</h2>}{!readOnly && <div className="v2-actions">
        {workspace && view.available.length > 0 && <button className="v2-link" onClick={()=>open('invite')}>邀请幕僚</button>}
        <button className="v2-button" onClick={()=>open('create')}><V2Icon name="plus"/>{workspace ? '创建专属幕僚' : '创建全局幕僚'}</button></div>}</div>
      {readOnly && <p className="v2-quiet">{ARCHIVED_NOTE}</p>}
      <div className="v2-card">{view.members.map(m=><button key={m.id} className="v2-row" aria-label={m.name} onClick={()=>choose(m.id)}>
        <span className="v2-row-title"><span className="v2-staff-identity"><ChatAvatar portrait={m.portrait ?? defaultStaffPortrait(m.id)}/><strong>{m.name}</strong>{m.location && <small>{m.deviceName ?? '工作节点'}{placementLabel(m) && ' · ' + placementLabel(m)}</small>}</span><V2Icon name="next"/></span>
        <small>{m.homeWorkspaceId ? label(m.homeWorkspaceId)+'专属' : '全局幕僚'}{m.brief && ' · '+m.brief.split('\n')[0]}</small></button>)}
        {!view.members.length && <p className="v2-quiet">{workspace ? '这个工作区还没有幕僚。' : '尚未建立幕僚名册。'}</p>}</div>
      {!workspace && showShared(sharedMemories)}
    </>)}
    {message && <p role="status">{message}</p>}
    {!operation && showError && <Issue text={write.error}/>}
    {operation === 'portrait' && !readOnly && member && workspaceId === member.homeWorkspaceId && <StaffPortraitPicker member={member}
      busy={write.busy} error={showError ? write.error : undefined} close={()=>setOperation(undefined)}
      save={portrait=>void save({action:'portrait',staffId:member.id,portrait},'已保存头像。')}/>}
    {operation && operation !== 'portrait' && !readOnly && view && (operation.action !== 'execution' || (member && member.unknownExecutor === undefined)) && <StaffForm key={path+'/'+selected+'/'+operation.action+'/'+(operation.memory?.id ?? '')} operation={operation} member={member} view={view}
      spaces={spaces} workspace={workspace} path={path} busy={write.busy} error={showError ? write.error : undefined}
      close={()=>setOperation(undefined)} save={save}/>}
  </section>
}

function showBorrowed(share: NonNullable<StaffView['sharedReceived']>[number]) {
  return <article className="v2-card v2-staff-memory" key={share.id}>
    <small>获准借入 · 只读</small><p>{share.text}</p>
    {share.purpose && <p>用途 · {share.purpose}</p>}
    {share.expiresAt && <small>有效期至 {readableTime(share.expiresAt)}</small>}
  </article>
}

const evidenceLabels: Record<ExperienceEvidence['kind'], string> = {
  owner:'主人原话', group:'群消息', delivery:'交付', tool:'工具结果', test:'测试结果',
  'model-review':'模型评议', 'owner-acceptance':'主人验收', order:'来源工单', artifact:'交付原件',
}
function ExperienceSources({sources, openEvidence}: {sources:ExperienceEvidence[]; openEvidence?:Props['openEvidence']}) {
  const openDocument = useOpenDocument()
  return <>{sources.map(source=>{
    const artifact = source.kind === 'artifact' && source.resultId && source.fileId ? {
      kind:'evidence' as const,itemId:source.resultId,attachmentId:source.fileId,version:source.version,
    } : undefined
    return <div key={JSON.stringify([source.kind,source.id,source.traceId,source.version,source.quote])}>
      <strong>{evidenceLabels[source.kind]}</strong>
      <div><small>来源编号 · {source.id}{source.version && ' · 来源版本 '+source.version}</small></div>
      {source.quote && <p>{source.quote}</p>}
      <div className="v2-actions">
        {artifact && <button className="v2-link" onClick={event => openDocument({
          target:artifact, label:'交付原件', sourceDeleted:!!source.sessionDeletedAt,
          source:source.workspaceId && source.sessionId && source.messageId ? {kind:'workspace', workspaceId:source.workspaceId,
            sessionId:source.sessionId, messageId:source.messageId, traceId:source.traceId, orderId:source.orderId} : undefined,
        },event.currentTarget)}>查看交付原件</button>}
        {source.orderDeletedAt && <span className="v2-quiet">工单已删除</span>}
        {source.sessionDeletedAt && <span className="v2-quiet">来源会话已删除</span>}
        {openEvidence && source.workspaceId && (source.messageId && source.sessionId && !source.sessionDeletedAt || source.orderId && !source.orderDeletedAt)
          && <button className="v2-link" onClick={()=>openEvidence(source)}>打开来源</button>}
      </div>
    </div>
  })}
  </>
}

const feedbackLabels = {
  'owner-correction':'主人纠正', supported:'有采用依据', 'not-applicable':'不适用',
  contradicted:'依据冲突', 'owner-acceptance':'主人收单', 'model-review':'模型评议',
}
const assessmentLabel:Record<Assessment,string> = {
  unknown:'尚无判断',executed:'确已执行',skipped:'没有执行',corrected:'再次纠正',misapplied:'错误套用',changed:'需求改变',
}
function ObservationDetails({observation:o,openEvidence,openOrder,editable,assess}:{
  observation:Observation; openEvidence?:Props['openEvidence']; openOrder:(order:string)=>void; editable:boolean
  assess:(extra:Record<string,unknown>)=>void
}) {
  return <section aria-label="经验的本地观察">
    <strong>送达覆盖 {o.delivered}/{o.applicable}</strong>
    <p>未选中 {o.unselected}，选中未送达 {o.undelivered}，送达未执行 {o.skipped}，已执行 {o.executed}，送达后无法判断 {o.indeterminate}。</p>
    <p>成果引用 {o.cited}，首稿通过 {o.firstPass}，最终采纳 {o.adopted}，需求改变 {o.changed}。</p>
    <p>适用任务反馈覆盖 {o.withFeedback}/{o.applicable}，未知 {o.unknown}。重复纠正率 {o.withFeedback ? o.correctedAgain+'/'+o.withFeedback : '暂无反馈'}。</p>
    <p>实际使用反馈覆盖 {o.usedWithFeedback}/{o.used}，未知 {o.used-o.usedWithFeedback}。错误套用率 {o.usedWithFeedback ? o.misapplied+'/'+o.usedWithFeedback : '暂无反馈'}，含范围外的使用。</p>
    <small>本机观察 · {readableTime(o.since)} 至 {readableTime(o.through)}。只按本项目工单计数，样本和反馈可能有偏差，无法据此推断因果。</small>
    {o.review && <p>多次出现反例，请核对适用范围。不会自动修改你的要求。</p>}
    <details><summary>逐单核对成果与反馈</summary>
      {o.tasks.length===0 && <p>从开启后新建的工单开始观察。</p>}
      {o.tasks.map(({orderId,sessionId,traceId,scope,difficulty,selected,delivered,reports},i)=><div key={orderId}>
        <button className="v2-link" onClick={()=>openOrder(orderId)}>工单 {i+1}</button>
        <small> · {{applicable:'类型匹配',exception:'本次例外',outside:'范围外'}[scope]} · {{simple:'简单',complex:'复杂',unspecified:'难度未注明'}[difficulty]}
          {' · '}{delivered ? '已送达' : selected ? '入选未送达' : '未选中'}</small>
        {reports.map(({id,version,proof,finding,accepted,assessment},j)=><div className="v2-actions" key={id}>
          {proof && openEvidence ? <button className="v2-link" onClick={()=>openEvidence(proof)}>打开第 {j+1} 稿</button> : <span>第 {j+1} 稿</span>}
          <span>{finding ?? '未核实执行情况'}{accepted && ' · 已收单'}</span>
          {editable ? <label>本稿反馈 <select value={assessment} onChange={event=>assess({orderId,sessionId,traceId,resultId:id,resultVersion:version,assessment:event.target.value})}>
            {assessments.map(value=><option key={value} value={value}>{assessmentLabel[value]}</option>)}
          </select></label> : <span>{assessmentLabel[assessment]}</span>}
        </div>)}
      </div>)}
    </details>
  </section>
}

function ExperienceDetails({memory, openEvidence, timeZone}: {
  memory:ExperienceMemory; openEvidence?:Props['openEvidence']; timeZone?:string
}) {
  const reason = memory.maintenance?.reason ?? memory.reason
  return <>
    <small>{memory.source === 'suggestion' ? '幕僚建议' : memory.source === 'observation' ? '结果观察' : memory.source === 'owner' ? '本人指示' : '来源未注明'} · 版本 {memory.version}
      {memory.recordedAt ? ' · 登记于 '+readableTime(memory.recordedAt) : ''}
      {memory.adoptedAt && memory.adoptedAt !== memory.recordedAt ? ' · 采纳于 '+readableTime(memory.adoptedAt) : ''}</small>
    {memory.source === 'suggestion' && !memory.evidence?.some(row => ['artifact','test','tool'].includes(row.kind)) &&
      <p className="v2-quiet">仅供参考，尚无原件核实成效。</p>}
    {memory.workspaceId && memory.status==='active' && <p className="v2-quiet">
      {memory.source==='owner' ? '长期要求' : '推断做法，需核对依据'} · 仅用于本项目{ownerCheckTask(memory.text) ?? memory.taskTypes?.join('、') ?? ''}。
      新委托优先，明确例外只影响本次。{!ownerCheckTask(memory.text) && !memory.taskTypes?.length && '如要观察，请先更正并填写任务类型。'}</p>}
    {memory.impact && !memory.observation && <p className="v2-quiet">历史回执，仅覆盖已送达任务。收到长期检查要求的工单 {memory.impact.tasks} 张，按工单去重。
      有依据采纳 {memory.impact.adopted} 张，首稿通过 {memory.impact.firstPass} 张，主人改变要求 {memory.impact.changed} 张，
      结果未知 {memory.impact.unknown} 张。重复纠正率 {memory.impact.correctedAgain}/{memory.impact.tasks}，
      错误套用率 {memory.impact.misapplied}/{memory.impact.tasks}。只统计有直接依据的情况，不能据此判断节省了多少返工。</p>}
    {memory.situation && <p>适用情境 · {memory.situation}</p>}
    {memory.boundary && <p>适用边界 · {memory.boundary}</p>}
    {!!memory.domains?.length && <p>领域 · {memory.domains.join('、')}</p>}
    {!!memory.taskTypes?.length && <p>任务类型 · {memory.taskTypes.join('、')}</p>}
    {memory.expiresAt && <p>有效期至 <time dateTime={memory.expiresAt}>{expiryDay(memory.expiresAt,timeZone)}</time> 当天结束</p>}
    {memory.replacementPending && <p className="v2-quiet">正在核对替代材料及适用范围。</p>}
    {reason && <p>{reason}</p>}
    {!!memory.conflict?.length && <details>
      <summary>查看冲突依据</summary>
      <p>这条经验暂不提供给任务。你可以更正、恢复仍有效的历史版本或确认停用。</p>
      <ExperienceSources sources={memory.conflict} openEvidence={openEvidence}/>
    </details>}
    <details>
      <summary>查看依据</summary>
      <small>经验编号 · {memory.id}</small>
      {!memory.evidence?.length && <p>暂无可定位的原始记录。</p>}
      {!!memory.evidence?.length && <ExperienceSources sources={memory.evidence} openEvidence={openEvidence}/>}
      {memory.feedback?.map(feedback=><p key={feedback.id}>版本 {feedback.memory.version} · {feedbackLabels[feedback.kind]} · {evidenceLabels[feedback.evidence.kind]}
        {feedback.evidence.quote && ' · '+feedback.evidence.quote}</p>)}
    </details>
  </>
}

function ExperienceVersions({memory,editable,sharedOnly,restore,openEvidence,timeZone}: {
  memory:ExperienceMemory; editable:boolean; sharedOnly?:boolean; restore:(version:number)=>void; openEvidence?:Props['openEvidence']; timeZone?:string
}) {
  const [version,setVersion] = useState<number>()
  const path = version === undefined ? undefined : staffPath(memory.workspaceId) + '?' +
    new URLSearchParams({memory:memory.id,version:String(version),...(sharedOnly && {experience:'shared'})})
  const query = useV2Read(path,sharedOnly ? isSharedExperienceVersion : isExperienceVersion)
  const record = query.data?.memory
  const previous = !query.error && record?.version === version && record?.id === memory.id && record.workspaceId === memory.workspaceId
    && record.staffId === memory.staffId && record.audience === memory.audience ? record : undefined
  const expired = !!previous?.expiresAt && Date.parse(previous.expiresAt) <= Date.now()
  return <details><summary>历史版本</summary>
    <div className="v2-actions">{[...(memory.previousVersions ?? [])].reverse().map(number=><button type="button" key={number}
      aria-pressed={version === number} className="v2-link" onClick={()=>setVersion(number)}>版本 {number}</button>)}</div>
    <Issue text={query.error} retry={query.refresh}/>
    {previous && <><small>{experienceState(previous)} · {maintenanceLabel(previous)}
      {previous.maintenance && <> · <time dateTime={previous.maintenance.at}>{readableTime(previous.maintenance.at)}</time></>}</small>
      <p>{previous.text}</p><ExperienceDetails memory={previous} openEvidence={openEvidence} timeZone={timeZone}/>
      {expired && <p className="v2-quiet">这版的有效期已结束。{editable && dateExpired(memory) && '可以在当前条目中更新期限。'}</p>}
      {editable && !expired && !memory.replacementPending && previous.status !== 'retired' && !previous.conflict?.length &&
        <button className="v2-link" onClick={()=>restore(previous.version)}>恢复这个版本</button>}</>}
  </details>
}

export interface FormProps {
  operation:Operation
  member?:StaffMemberView
  view:StaffView
  spaces:V2Workspace[]
  workspace?:V2WorkspaceView
  path:string
  busy:boolean
  error?:string
  close:()=>void
  save:Save
}
const formTitles = {location:'设置本区所在设备',execution:'编辑执行设置',create:'创建幕僚',invite:'邀请幕僚',join:'加入工作区',duty:'调整本区职责',edit:'编辑职责',leave:'移出本区',learn:'添加经验',revise:'更正经验',share:'共享经验',reset:'重置记忆'}

export function StaffForm(props:FormProps) {
  const {operation:{action,memory,shared},workspace,member,spaces,view,path,save,busy,error,close} = props
  const workspaceId = workspace?.workspace.id
  const sourceOrders = workspace?.orders.filter(order=>shared || order.staffId === member?.id) ?? []
  const [destination,setDestination] = useState('')
  const [recipient,setRecipient] = useState('')
  const [shareDraft,setShareDraft] = useState<{text:string;purpose:string;expiresAt?:string}>()
  const shareWithWorkspace = recipient === 'workspace'
  const recipients = useV2Read(action === 'share' && destination ? staffPath(destination) + '?recipients=1' : undefined,isStaffRecipients)
  const reset = useV2Read(action === 'reset' && member ? path + '?impact=' + encodeURIComponent(member.id) : undefined,isStaffImpact)
  const impact = reset.data?.impact
  // Only a workspace that takes changes can receive a member or a share.
  const candidates = spaces.filter(space=>!workspaceArchived(space) && (action === 'join' ? !member?.memberships.some(m=>m.workspaceId === space.id) : space.id !== workspaceId))
  const targetMembers = recipients.data?.members ?? []
  const target = targetMembers.find(m=>m.id === (recipient || member?.id))
  const targetName = spaces.find(w=>w.id === destination)?.name
  const resetScope = workspace ? workspace.workspace.name : '所有工作区和通用经验'
  const originalExpiryDay = memory?.expiresAt ? expiryDay(memory.expiresAt,view.timeZone) : ''
  const [editing] = useState(action === 'execution' || action === 'location' ? member : undefined)
  const [executor,setExecutor] = useState<Executor>(editing?.executor ?? 'dsh')
  const saved = {model:editing?.model ?? '',effort:editing?.reasoningEffort ?? ''}
  const [run,setRun] = useState(saved)
  const globalRun = action === 'create' ? !workspace : action === 'execution' && !editing?.homeWorkspaceId
  const devices = view.devices ?? (view.device ? [view.device] : [])
  const original = globalRun ? undefined : editing?.location
  const [deviceId,setDeviceId] = useState(original?.deviceId ?? '')
  const [directory,setDirectory] = useState(original?.directory ?? '')
  const device = devices.find(item=>item.deviceId === deviceId)
  const coding = executor === 'codex' || executor === 'claude-code'
  const clearOnly = action === 'location' && (executor === 'remote' || editing?.unknownExecutor !== undefined)
  const location = !clearOnly && deviceId ? {deviceId,directory:directory.trim()} : null
  const incompatible = coding && device?.online && !device.coding
  const invalidLocation = !!location && (!location.directory || !device || incompatible)
  const settings = executionPatch(editing,executor,run,globalRun ? editing?.location : location)
  const canSaveLocation = !!workspaceId && editing && editing.id === member?.id && !editing.homeWorkspaceId && !member.homeWorkspaceId
    && settings.location !== undefined
  const canSaveRun = editing && editing.unknownExecutor === undefined && editing.id === member?.id && editing.homeWorkspaceId === member.homeWorkspaceId
    && editing.native === member.native && (globalRun || editing.homeWorkspaceId === workspaceId) && Object.keys(settings).length > 0
  const submit = (event:FormEvent<HTMLFormElement>) => {
    const data = formData(event)
    if (invalidLocation) return
    const identity = shared ? {audience:'shared'} : {staffId:member?.id}
    if (action === 'location') {
      if (!canSaveLocation) return
      void save({action:'edit',staffId:editing.id,staffScope:'workspace',expectedRun:expectedRun(editing),location},
        '已保存本区所在设备，下次调用时使用。')
    } else if (action === 'execution') {
      if (!canSaveRun) return
      void save({action:'edit',staffId:editing.id,expectedRun:expectedRun(editing,!globalRun),staffScope:globalRun ? 'global' : 'workspace',...settings},
        '已保存'+(globalRun ? '全局' : '本区')+'执行设置，下次调用时使用。')
    } else if (action === 'create' || action === 'edit') {
      void save({action,...(action === 'edit' ? identity : settings),name:field(data,'name'),brief:field(data,'brief')},action === 'edit' ? '已更新职责。' : '已创建幕僚。')
    } else if (action === 'join' || action === 'duty' || action === 'invite') {
      const id = action === 'invite' ? field(data,'member') : member?.id
      void save({action:'join',staffId:id,duty:field(data,'duty')},action === 'duty' ? '已保存本区职责。' : '幕僚已加入工作区。',action === 'join' ? staffPath(field(data,'workspace')) : path)
    } else if (action === 'learn' || action === 'revise') {
      const orderId = field(data,'order')
      const expiresOn = field(data,'expiresOn')
      const tags = (key:string) => field(data,key).split(/[,，]/).map(tag=>tag.trim()).filter(Boolean)
      void save({action,...identity,text:field(data,'text'),situation:field(data,'situation'),boundary:field(data,'boundary'),
        domains:tags('domains'),taskTypes:tags('taskTypes'),...(orderId && {orderId}),
        ...(expiresOn !== originalExpiryDay && {expiresOn:expiresOn || null}),
        ...(memory && {memoryId:memory.id,version:memory.version})},'已保存经验。')
    } else if (action === 'leave') {
      void save({action,...identity},'已移出工作区。')
    } else if (action === 'reset' && impact) {
      void save({action,...identity,confirmation:impact.token},'记忆已重置。')
    } else if (action === 'share' && (target || shareWithWorkspace)) {
      if (shareDraft) void save({action,...identity,memoryId:memory?.id,sourceVersion:memory?.version,targetWorkspaceId:destination,
        ...(shareWithWorkspace ? {targetAudience:'shared'} : {targetStaffId:target?.id}),...shareDraft},'已共享所选内容。')
      else {
        const date = field(data,'expires')
        setShareDraft({text:field(data,'text'),purpose:field(data,'purpose'),...(date && {expiresAt:new Date(date).toISOString()})})
      }
    }
  }
  const shareReady = !!destination && (!!target || shareWithWorkspace)
  const submitLabel = {location:'保存本区所在设备',execution:globalRun ? '保存全局执行设置' : '保存执行设置',create:'创建',edit:'保存职责',invite:'确认邀请',join:'确认加入',duty:'保存本区职责',leave:'确认移出',learn:'保存经验',revise:'保存更正',share:shareDraft ? '确认共享' : '预览共享',reset:'确认重置'}[action]
  return <V2Dialog title={formTitles[action]} meta={member?.name ?? workspace?.workspace.name} close={close}>
    <form onSubmit={submit}>
      {(action === 'create' || action === 'edit') && <>
        <label>名称<input name="name" required maxLength={80} defaultValue={action === 'edit' ? member?.name : ''}/></label>
        <label>职责<textarea name="brief" required maxLength={3000} defaultValue={action === 'edit' ? member?.brief : ''}/></label>
      </>}
      {(action === 'create' || action === 'execution') && <>
        <p>{globalRun ? '全局设置，适用于这位幕僚参与的所有工作区。' : '专属设置，仅适用于本工作区。'}下次调用时使用。</p>
        <label>由谁执行<select value={executor} disabled={busy} onChange={event=>{
          const value = event.target.value
          if (isStaffMemberExecutor(value) || (editing?.native && value === 'remote')) setExecutor(value)
        }}>
          {Object.entries(EXECUTORS).map(([id,name])=>(id !== 'remote' || editing?.native) && <option key={id} value={id}>{name}</option>)}</select></label>
        {executor === 'dsh' ? <ModelPicker layout="form" label="基础模型（Base Model）" effortLabel="思考深度" follow={FOLLOW_LIAISON}
          savedValue={saved} value={run} onChange={setRun} disabled={busy}/>
          : <p className="v2-quiet">模型和思考深度以{executor === 'remote' ? '远程工作端' : EXECUTORS[executor]}的配置为准，不使用这里的 DSH 模型设置。</p>}
      </>}
      {action === 'location' && <p>仅修改「{workspace?.workspace.name}」中的执行位置。其他工作区和全局执行设置保持不变。</p>}
      {clearOnly && <p role="alert">当前执行器不支持工作节点。保存后将清除本区工作节点，保留全局执行器。</p>}
      {!clearOnly && (action === 'location' || action === 'create' || action === 'execution') && !globalRun && executor !== 'remote' && (!!devices.length || deviceId) && <>
        <label>所在设备<select value={deviceId} disabled={busy} onChange={event=>{
          const next = event.target.value
          setDeviceId(next)
          setDirectory(next === original?.deviceId ? original.directory : '')
        }}>
          <option value="">中心本机</option>
          {devices.map(item=><option key={item.deviceId} value={item.deviceId} disabled={coding && item.online && !item.coding}>
            {deviceLabel(item,devices)}{!item.online ? ' · 离线' : coding && !item.coding ? ' · 需更新节点插件' : ''}
          </option>)}
          {deviceId && !device && <option value={deviceId} disabled>设备已移除</option>}
        </select></label>
        {deviceId && <>
          <label>设备上的项目目录<input required value={directory} onChange={event=>setDirectory(event.target.value)}
            disabled={busy} spellCheck={false} placeholder="填写这台设备上的完整路径"/></label>
          {!device ? <p role="alert">设备已移除，请重新选择。</p>
            : incompatible ? <p role="alert">请先更新节点插件，再用 {EXECUTORS[executor]} 执行。</p>
            : <>
              <p className="v2-quiet">幕僚使用这台设备的账号读写文件、执行命令。
                {!device.online ? '设备上线后才能接活。' : device.orders ? '工单按本单命令档位执行，中心的项目信任仅适用于中心目录。' : '请更新工作节点后再接工单。'}</p>
              {coding && <p className="v2-quiet">请在这台设备上安装并登录 {EXECUTORS[executor]}。此执行器无法主动查询群历史。</p>}
              {device.online && <p className="v2-quiet">
                {device.files ? WORKFORCE_FILE_NOTE : '当前节点不支持附件，更新节点插件后可收发文件。'}
              </p>}
            </>}
        </>}
      </>}
      {action === 'invite' && <label>选择幕僚<select required name="member" defaultValue=""><option value="" disabled>选择全局幕僚</option>
        {view.available.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select></label>}
      {action === 'join' && <label>选择工作区<select name="workspace" required defaultValue=""><option value="" disabled>选择工作区</option>
        {candidates.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select></label>}
      {['join','invite','duty'].includes(action) && <label>本区职责<textarea name="duty" maxLength={3000} placeholder="留空时沿用通用职责"
        defaultValue={action === 'duty' ? member?.memberships.find(m=>m.workspaceId === workspaceId)?.duty : ''}/></label>}
      {action === 'leave' && <p>将{member?.name}移出「{workspace?.workspace.name}」？</p>}
      {(action === 'learn' || action === 'revise') && <><label>经验内容<textarea name="text" maxLength={3000} required defaultValue={memory?.text}/></label>
        <label>适用情境（选填）<input name="situation" maxLength={500} defaultValue={memory?.situation}/></label>
        <label>适用边界（选填）<input name="boundary" maxLength={500} defaultValue={memory?.boundary}/></label>
        <label>领域（用逗号分隔）<input name="domains" maxLength={500} defaultValue={memory?.domains?.join('，')}/></label>
        <label>任务类型（用逗号分隔）<input name="taskTypes" maxLength={500} defaultValue={memory?.taskTypes?.join('，')}/></label>
        <label>有效期至（选填）<input name="expiresOn" type="date" defaultValue={originalExpiryDay}/>
          <small>含当天，按工作区时区{view.timeZone && `（${view.timeZone}）`}计算。留空表示不限日期。</small></label>
        {action === 'learn' && sourceOrders.length > 0 && <label>经验来源<select name="order" defaultValue=""><option value="">本人指示</option>
          {sourceOrders.map(o=><option key={o.id} value={o.id}>{o.title}</option>)}</select></label>}
        {action === 'learn' && !workspace && <p>{shared ? '本脑各工作区的相关任务可使用这条共同经验。' : '通用做法会随这位幕僚用于它参与的工作区。'}</p>}
        {action === 'revise' && <p>更正后，需重新选择要共享的文字。</p>}</>}
      {action === 'share' && <>
        <div hidden={!!shareDraft}>
          <label>接收工作区<select required value={destination} onChange={e=>{setDestination(e.target.value); setRecipient('')}}>
            <option value="" disabled>选择工作区</option>{candidates.map(w=><option value={w.id} key={w.id}>{w.name}</option>)}</select></label>
          {destination && <><Issue text={recipients.error} retry={recipients.refresh}/>
            <label>接收幕僚<select required value={shareWithWorkspace ? 'workspace' : target?.id ?? ''} onChange={e=>setRecipient(e.target.value)}>
              <option value="" disabled>选择接收人</option>{shared && <option value="workspace">本区成员</option>}
              {targetMembers.map(m=><option value={m.id} key={m.id}>{m.name}</option>)}</select></label>
            {!shared && recipients.data && !targetMembers.length && <p>请先在接收区邀请一位幕僚。</p>}</>}
          <label>共享内容<textarea name="text" defaultValue={memory?.text} required maxLength={3000}/></label>
          <label>用途（选填）<input name="purpose" maxLength={500}/></label>
          <label>有效期至（选填）<input name="expires" type="datetime-local"/></label>
        </div>
        {shareDraft && <section className="v2-staff-memory" aria-label="共享预览"><h3>{targetName} · {shareWithWorkspace ? '本区成员' : target?.name}</h3>
          <p>{shareDraft.text}</p>{shareDraft.purpose && <p>用途 · {shareDraft.purpose}</p>}
          <small>{shareDraft.expiresAt ? '有效期至 '+readableTime(shareDraft.expiresAt) : '有效期至撤回'}</small>
          <button className="v2-link" type="button" onClick={()=>setShareDraft(undefined)}>修改共享内容</button></section>}
      </>}
      {action === 'reset' && <><Issue text={reset.error} retry={reset.refresh}/>
        {impact ? <><p>将重置{member?.name}在「{resetScope}」的记忆。</p>
          <p>{impact.memories} 条经验，{impact.shares} 条关联共享。</p>
          {impact.workspaceIds.length > 0 && <p>影响的工作区 · {impact.workspaceIds.map(id=>spaces.find(w=>w.id === id)?.name ?? '工作区').join('、')}</p>}
          <p>重置后，原始工单、你的个人资料和人物档案仍可查看。</p></> : !reset.error && <p role="status">正在核对影响范围…</p>}</>}
      <Issue text={error}/>
      {action === 'reset' && error && <button type="button" className="v2-link" onClick={()=>void reset.refresh()}>重新核对影响范围</button>}
      <button className="v2-button primary" disabled={busy || invalidLocation || (action === 'location' && !canSaveLocation) || (action === 'execution' && !canSaveRun) || (action === 'reset' && !impact) || (action === 'share' && !shareReady)}>{submitLabel}</button>
    </form>
  </V2Dialog>
}
