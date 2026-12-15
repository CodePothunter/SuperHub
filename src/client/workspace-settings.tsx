import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps } from 'react'
import {defaultReminders,digestChoices,validReminders,type ReminderPolicy} from '../core/reminder-policy.ts'
import { api, ApiError, type SettingsView } from './api.ts'
import { BACKGROUND_ROLE_INFO, BACKGROUND_ROLES, MODEL_TIER_LABEL, backgroundModelsOf, mergeBackgroundModels, type BackgroundModels, type BackgroundRole } from '../core/model-roles.ts'
import { FOLLOW_LIAISON, ModelPicker, type ModelValue } from './model-select.tsx'
import { markNodeJoin, WorkforceCenter } from './workforce.tsx'
import { SettingsDiagnostics } from './settings-diagnostics.tsx'
import type { Scoped } from './superhub-api.ts'
import { ConnectorDrawer, ConnectorKeyPanel } from './workspace-connector-keys.tsx'
import { CONNECTORS, isConnectorList, isConnectorMutation } from './workspace-connectors-api.ts'
import { CONNECTOR_STYLE } from './workspace-connectors-style.ts'
import { SCHEDULE_STYLE, ScheduleSettings } from './workspace-schedules.tsx'
import { SETTINGS_GROUPS, SETTINGS_SECTIONS, type SettingsSection } from './workspace-settings-sections.ts'
import { MEMORY_STYLE, MemorySettings } from './workspace-memory.tsx'
import { SETTINGS_STYLE } from './workspace-settings-style.ts'
import { clearV2PrivateCache, scopedResource, segment, useV2Read, useV2Write, V2Client } from './workspace-v2-api.ts'
import { executorName, Issue, V2Icon } from './workspace-v2-elements.tsx'

type StaffEntry = {id:string; name:string; executor:string; brief:string}
/** 主人在任一入口（DSH 或手机密码入口）都能看和改的设置，对应服务端的 REMOTE_SETTINGS_FIELDS 与诊断。 */
type Editable = Pick<SettingsView,'timeZone'|'concurrency'|'notifyUrl'|'reminders'|'liaisonModel'|'liaisonReasoningEffort'|'backgroundModels'|'liaisonTools'>
interface SettingsPage extends Scoped, Editable {
  activeModel?:string
  /** 入口自身（手机访问端口、密码）和主机目录：只在电脑上的 DSH 里给。 */
  admin?:{settings:SettingsView; staff:StaffEntry[]}
}
const object = (v:unknown): v is Record<string,unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const texts = (v:unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string')
const optionalTexts = (o:Record<string,unknown>, keys:string[]) => keys.every(key => o[key] === undefined || typeof o[key] === 'string')
const validTools = (tools:unknown) => tools === undefined || object(tools) && typeof tools.guardInstalled === 'boolean' &&
  (tools.requestAudit === 'available' || tools.requestAudit === 'unavailable') && tools.boundary === 'llm/stream-before-adapter' &&
  Array.isArray(tools.sessions) && tools.sessions.every(row => object(row) && typeof row.sessionId === 'string' &&
    texts(row.maskedGlobal) && texts(row.maskFailed) &&
    ['registeredDenied','requestDenied','historyDenied'].every(key => row[key] == null || texts(row[key])))
/** 后台槽位表：只认识四个槽位，每项是 {model, effort?} 的字符串。 */
const validRoles = (roles:unknown) => roles === undefined || object(roles) && Object.entries(roles).every(([role,entry]) =>
  (BACKGROUND_ROLES as readonly string[]).includes(role) && object(entry) && typeof entry.model === 'string' && optionalTexts(entry,['effort']))
function isEditableSettings(value: Record<string,unknown>): value is Record<string,unknown> & Editable {
  return typeof value.timeZone === 'string' && !!value.timeZone &&
    typeof value.concurrency === 'number' && Number.isInteger(value.concurrency) && value.concurrency >= 1 && value.concurrency <= 6 &&
    optionalTexts(value, ['notifyUrl','liaisonModel','liaisonReasoningEffort']) && validTools(value.liaisonTools) &&
    (value.reminders===undefined || validReminders(value.reminders)) && validRoles(value.backgroundModels)
}
function isHostSettings(value: unknown): value is SettingsView {
  if (!object(value) || !isEditableSettings(value)) return false
  const {mobile} = value
  return typeof value.git === 'boolean' && typeof value.dev === 'boolean' && optionalTexts(value,['brain']) &&
    object(mobile) && typeof mobile.host === 'string' && typeof mobile.enabled === 'boolean' &&
    typeof mobile.running === 'boolean' && typeof mobile.hasPassword === 'boolean' && Number.isInteger(mobile.port) &&
    texts(mobile.addresses) && optionalTexts(mobile,['problem'])
}
export function isWorkspaceSettings(value: unknown): value is SettingsPage {
  if (!object(value) || typeof value.scope !== 'string' || !value.scope || !isEditableSettings(value) ||
    !optionalTexts(value,['activeModel'])) return false
  if (value.admin === undefined) return true
  if (!object(value.admin) || !isHostSettings(value.admin.settings) || !Array.isArray(value.admin.staff)) return false
  return value.admin.settings.timeZone === value.timeZone && value.admin.settings.concurrency === value.concurrency &&
    value.admin.staff.every(member => object(member) && ['id','name','executor','brief'].every(key => typeof member[key] === 'string'))
}

type SettingsChange =
  | {name:'team'; data:Partial<Pick<Editable,'liaisonModel'|'liaisonReasoningEffort'|'concurrency'>> & {backgroundModels?:RoleChanges}}
  | {name:'time'; data:Partial<Pick<Editable,'timeZone'|'notifyUrl'|'reminders'>>}
  | {name:'mobile'; data:{mobile:Partial<Pick<SettingsView['mobile'],'port'|'enabled'>>}}
  | {name:'password'; data:{password:string}}
  | {name:'brain'; data:{dir:string}}
type RoleChanges = Partial<Record<BackgroundRole,{model:string; effort:string}>>
type Change = SettingsChange['name']
type DraftChange = Exclude<Change,'password'|'brain'>
type Save = (change:SettingsChange, message:string, onSaved?:() => void) => Promise<boolean>
type Feedback = { message?:string; problem?:string }
type SaveState = { busy:boolean; saving:boolean; feedback?:Feedback }
type DraftState = SaveState & { edited:() => void; discard:() => void }
type Drawer = 'sections' | 'password' | 'brain' | 'node' | 'diagnostics' | 'keys'
type OpenDrawer = (drawer:Drawer, opener:HTMLElement) => void

function settingsAfterSave(page:SettingsPage, change:Exclude<SettingsChange,{name:'brain'}>, receipt:unknown): SettingsPage {
  const editable = change.name === 'team' || change.name === 'time' ? change.data : {}
  const {admin} = page
  let next:SettingsPage = {...page,...editable,backgroundModels:'backgroundModels' in editable && editable.backgroundModels
    ? mergeBackgroundModels(page.backgroundModels,editable.backgroundModels) : page.backgroundModels}
  if (admin) {
    let settings:SettingsView = {...admin.settings,...editable,backgroundModels:next.backgroundModels}
    if (isHostSettings(receipt)) settings = receipt
    else if (change.name === 'mobile') settings.mobile = {...settings.mobile,...change.data.mobile}
    else if (change.name === 'password') settings.mobile = {...settings.mobile,hasPassword:true}
    const {timeZone,concurrency,notifyUrl,reminders,liaisonModel,liaisonReasoningEffort,backgroundModels,liaisonTools} = settings
    next = {...next,timeZone,concurrency,notifyUrl,reminders,liaisonModel:liaisonModel ?? '',
      liaisonReasoningEffort:liaisonReasoningEffort ?? '',backgroundModels:backgroundModelsOf(backgroundModels),liaisonTools,admin:{...admin,settings}}
  }
  return next.liaisonModel === page.liaisonModel ? next : {...next,activeModel:undefined}
}

/** Follow the latest saved value until this field has a different draft. */
function useSettingsField<T>(saved:T, equal:(left:T,right:T) => boolean = Object.is) {
  const [field,setField] = useState({saved,value:saved})
  if (!equal(field.saved,saved)) {
    const value = equal(field.value,field.saved) || equal(field.value,saved) ? saved : field.value
    setField({saved,value})
  }
  return [
    field.value,
    (value:T) => setField({saved,value}),
    () => setField(current => ({...current,value:current.saved})),
  ] as const
}
const equalModel = (left:ModelValue,right:ModelValue) => left.model === right.model && left.effort === right.effort
type RoleValues = Record<BackgroundRole,ModelValue>
const roleValues = (roles:BackgroundModels | undefined): RoleValues =>
  Object.fromEntries(BACKGROUND_ROLES.map(role => [role,{model:roles?.[role]?.model ?? '',effort:roles?.[role]?.effort ?? ''}])) as RoleValues
const equalRoles = (left:RoleValues,right:RoleValues) => BACKGROUND_ROLES.every(role => equalModel(left[role],right[role]))
const equalText = (left:string,right:string) => left.trim() === right.trim()
const equalNumber = (left:string,right:string) => Number(left) === Number(right)

function SettingsNav({ section, select }: { section:SettingsSection; select:(section:SettingsSection) => void }) {
  return <nav className="v2-settings-nav" aria-label="设置分区">
    {SETTINGS_GROUPS.map(group => ({ title:group.title, entries:group.ids.flatMap(id => SETTINGS_SECTIONS.filter(entry => entry.id === id)) })).map(group =>
      <div key={group.title}><p>{group.title}</p>
        <ul>{group.entries.map(entry => <li key={entry.id}>
          <button type="button" onClick={() => select(entry.id)} aria-current={section === entry.id ? 'page' : undefined}>
            <span className="v2-settings-icon"><V2Icon name={entry.icon}/></span>
            <span>{entry.title}</span><V2Icon name="next"/>
          </button>
        </li>)}</ul>
      </div>)}
  </nav>
}

function CardHeading({ icon, title, description, mint }: {
  icon:ComponentProps<typeof V2Icon>['name']; title:string; description?:string; mint?:boolean
}) {
  return <div className="v2-settings-card-head">
    <span className="v2-settings-icon" data-mint={mint || undefined}><V2Icon name={icon}/></span>
    <div><h3>{title}</h3>{description && <p>{description}</p>}</div>
  </div>
}

function SaveFeedback({ state, dirty }: { state:SaveState; dirty?:boolean }) {
  const text = state.saving ? '正在保存…' : dirty ? '有未保存的更改。' : state.feedback?.message
  return <>{state.feedback?.problem ? <Issue text={state.feedback.problem}/> : text && <p role="status">{text}</p>}</>
}

function SaveBar({ form, label, state, dirty }: { form:string; label:string; state:DraftState; dirty:boolean }) {
  return <div className="v2-settings-savebar">
    <div><SaveFeedback state={state} dirty={dirty}/></div>
    <div className="v2-actions">
      {dirty && <button type="button" className="v2-link" onClick={state.discard} disabled={state.saving}>撤销更改</button>}
      <button form={form} type="submit" className="v2-button primary" disabled={state.busy || !dirty}>{label}</button>
    </div>
  </div>
}

export function WorkspaceSettings({ configure, reloadBrain, openStaff, openConnectors, openConnectorIssue, section, selectSection }: {
  configure:boolean; reloadBrain:() => Promise<void>; openStaff:()=>void; openConnectors?:()=>void; openConnectorIssue?:import('./workspace-schedules.tsx').OpenConnectorIssue;
  section:SettingsSection; selectSection:(section:SettingsSection) => void
}) {
  const {scope,revoke} = useContext(V2Client)
  const query = useV2Read('/v2/settings',isWorkspaceSettings)
  const [saving,setSaving] = useState<Change>()
  const [feedback,setFeedback] = useState<Partial<Record<Change,Feedback>>>({})
  const [draftRevision,setDraftRevision] = useState<Partial<Record<DraftChange,number>>>({})
  const [drawer,setDrawer] = useState<{name:Drawer; section:SettingsSection}>()
  const topic = useRef<HTMLHeadingElement>(null)
  const activeSection = useRef(section)
  const live = useRef(true)
  const pending = useRef(false)
  useLayoutEffect(() => { live.current = true; return () => { live.current = false } },[])
  useLayoutEffect(() => { activeSection.current = section },[section])
  useEffect(() => {
    setDrawer(current => current?.section === section ? current : undefined)
  },[section])

  const save: Save = async (change,message,onSaved) => {
    const {name,data} = change
    const hostOnly = name !== 'team' && name !== 'time'
    if ((hostOnly && !configure) || pending.current) return false
    const path = name === 'brain' ? '/settings/brain' : name === 'password' ? '/settings/password' : '/settings'
    pending.current = true
    setSaving(name)
    setFeedback(previous => ({...previous,[name]:undefined}))
    try {
      const reply = await api<unknown>(scopedResource(scope,path),data)
      if (!object(reply) || reply.ok !== true) throw new Error('主机没有确认设置已保存。')
      if (change.name === 'brain') {
        clearV2PrivateCache(scope)
        await reloadBrain()
      } else if (live.current) {
        onSaved?.()
        void query.refresh(page => settingsAfterSave(page,change,reply.settings))
      }
      if (live.current) setFeedback(previous => ({...previous,[name]:{message}}))
      return true
    } catch (error) {
      if (live.current) {
        if (error instanceof ApiError && [401,403,409].includes(error.status)) revoke(error.message)
        else {
          const problem = error instanceof Error ? error.message : '保存失败，请重试。'
          setFeedback(previous => ({...previous,[name]:{problem}}))
        }
      }
      return false
    } finally {
      pending.current = false
      if (live.current) setSaving(undefined)
    }
  }
  const saveState = (change:Change): SaveState => ({busy:!!saving,saving:saving === change,feedback:feedback[change]})
  const draftState = (change:DraftChange): DraftState => ({
    ...saveState(change),
    edited:() => setFeedback(previous => previous[change]?.message ? {...previous,[change]:undefined} : previous),
    discard:() => {
      setDraftRevision(previous => ({...previous,[change]:(previous[change] ?? 0) + 1}))
      setFeedback(previous => previous[change]?.problem ? {...previous,[change]:undefined} : previous)
      topic.current?.focus({preventScroll:true})
    },
  })
  const openDrawer: OpenDrawer = (name,opener) => {
    opener.focus({preventScroll:true})
    setDrawer({name,section})
  }
  const shownDrawer = drawer?.section === section ? drawer : undefined
  const close = () => setDrawer(current => current === shownDrawer ? undefined : current)
  function restore(opener: Element | null) {
    if (section !== activeSection.current) return
    if (opener instanceof HTMLElement && opener.isConnected) {
      opener.focus({preventScroll:true})
      if (document.activeElement === opener) return
    }
    topic.current?.focus({preventScroll:true})
  }

  const page = query.data
  const admin = configure ? page?.admin : undefined
  const mobile = admin?.settings.mobile
  const tools = page?.liaisonTools
  const entry = SETTINGS_SECTIONS.find(item => item.id === section) ?? SETTINGS_SECTIONS[0]
  const titleId = section === 'schedules' ? 'v2-schedules-title' : 'v2-settings-title'
  const needsSettings = section !== 'connectors' && section !== 'schedules' && section !== 'memory'
  return <div className="v2-settings"><style>{CONNECTOR_STYLE + SCHEDULE_STYLE + MEMORY_STYLE + SETTINGS_STYLE}</style>
    <div className="v2-settings-rail"><SettingsNav section={section} select={selectSection}/></div>
    <button type="button" className="v2-button v2-settings-menu" aria-haspopup="dialog" onClick={event => openDrawer('sections',event.currentTarget)}>
      <V2Icon name="list"/>设置分区
    </button>
    <section className="v2-settings-stage" aria-labelledby={titleId}>
      <header className="v2-settings-heading">
        <span className="v2-settings-icon"><V2Icon name={entry.icon}/></span>
        <div><h2 id={titleId} ref={topic} data-focus="settings-topic" tabIndex={-1}>{entry.title}</h2><p>{entry.summary}</p></div>
      </header>
      {needsSettings && <Issue text={query.error} retry={query.refresh}/>}
      {needsSettings && !page && !query.error && <p className="v2-quiet" role="status">正在读取设置…</p>}
      <div hidden={section !== 'team'}>
        <div className="v2-settings-panels">
          {page && <TeamForm key={draftRevision.team}
            settings={page} save={save} state={draftState('team')}/>}
          <StaffCard staff={admin?.staff} open={openStaff}/>
          {page && section === 'team' && <WorkforceCard/>}
        </div>
      </div>
      <div hidden={section !== 'memory'}>
        <MemorySettings active={section === 'memory'}/>
      </div>
      <div hidden={section !== 'time'}>
        {page && <TimeSettings key={draftRevision.time} settings={page} active={section === 'time'}
          save={save} state={draftState('time')} openSchedules={() => selectSection('schedules')}/>}
      </div>
      <div hidden={section !== 'schedules'}>
        <ScheduleSettings openConnectorIssue={openConnectorIssue} active={section === 'schedules'} openTime={() => selectSection('time')}/>
      </div>
      <div hidden={section !== 'mobile'}>
        {mobile ? <MobileSettings key={draftRevision.mobile} mobile={mobile} save={save}
          state={draftState('mobile')} passwordState={saveState('password')} openDrawer={openDrawer}/>
          : !configure ? <div className="v2-settings-panels">
            <div className="v2-settings-card emphasis">
              <CardHeading icon="phone" title="手机入口" description="已通过手机密码入口登录。端口和登录密码请在电脑上的 DSH 里修改。"/>
              <a className="v2-button" href="/logout" onClick={() => clearV2PrivateCache(scope)}>退出本机登录</a>
            </div>
          </div> : page && <p className="v2-quiet">当前连接无法管理手机入口。</p>}
      </div>
      <div hidden={section !== 'connectors'}>
        <ConnectorSettings active={section === 'connectors'} open={openConnectors} openDrawer={openDrawer}/>
      </div>
      <div hidden={section !== 'data'} className="v2-settings-panels">
        <div className="v2-settings-card emphasis">
          <CardHeading icon="work" title="第二大脑" description="工作区、交付和资料保存在第二大脑中。"/>
          {admin ? <>
            <div className="v2-settings-well"><p>当前目录</p><code>{admin.settings.brain ?? '未找到当前目录'}</code></div>
            <div className="v2-actions"><button type="button" className="v2-button" aria-haspopup="dialog"
              onClick={event => openDrawer('brain',event.currentTarget)}>切换第二大脑<V2Icon name="forward"/></button>
              <button type="button" className="v2-button" aria-haspopup="dialog"
                onClick={event => openDrawer('node',event.currentTarget)}>改作工作节点</button></div>
            {!admin.settings.git && <p className="v2-settings-hint">本机未安装 Git，资料修改历史暂时不可用。</p>}
          </> : !configure ? <p>切换第二大脑请在电脑上的 DSH 里操作。</p>
            : page && <p>当前连接无法切换第二大脑。</p>}
        </div>
        <div className="v2-settings-card">
          <CardHeading icon="shield" title="工具诊断" description="核对接口人的工具范围和请求守卫。" mint/>
          {tools ? <div className="v2-settings-card-row">
            <span className="v2-settings-status" data-tone={tools.guardInstalled ? 'ok' : 'warn'}>{tools.guardInstalled ? '执行守卫已启用' : '执行守卫未启用'}</span>
            <button type="button" className="v2-button" aria-haspopup="dialog" onClick={event => openDrawer('diagnostics',event.currentTarget)}>查看诊断</button>
          </div> : page && <p className="v2-settings-hint">当前没有可用的工具诊断。</p>}
        </div>
      </div>
    </section>
    {shownDrawer?.name === 'sections' && <ConnectorDrawer title="设置分区" side="left" close={close} restore={restore}>
      <SettingsNav section={section} select={next => { close(); selectSection(next) }}/>
    </ConnectorDrawer>}
    {shownDrawer?.name === 'password' && mobile && <ConnectorDrawer title={passwordTitle(mobile.hasPassword)} side="right" close={close} restore={restore}>
      <PasswordForm save={save} state={saveState('password')} close={close}/>
    </ConnectorDrawer>}
    {shownDrawer?.name === 'brain' && admin && <ConnectorDrawer title="切换第二大脑" side="right" close={close} restore={restore}>
      <BrainForm brain={admin.settings.brain} save={save} state={saveState('brain')} close={close}/>
    </ConnectorDrawer>}
    {shownDrawer?.name === 'node' && admin && <ConnectorDrawer title="改作工作节点" side="right" close={close} restore={restore}>
      <BecomeNodeForm brain={admin.settings.brain} reloadBrain={reloadBrain} close={close}/>
    </ConnectorDrawer>}
    {shownDrawer?.name === 'diagnostics' && tools && <ConnectorDrawer title="工具诊断" side="right" close={close} restore={restore}>
      <SettingsDiagnostics tools={tools} disclosure={false} className="v2-settings-diagnostics"/>
    </ConnectorDrawer>}
    {shownDrawer?.name === 'keys' && <ConnectorDrawer title="密钥区" caption="凭据与授权" side="right" close={close} restore={restore}>
      <SettingsKeys/>
    </ConnectorDrawer>}
  </div>
}

function TeamForm({ settings, save, state }: { settings:SettingsPage; save:Save; state:DraftState }) {
  const form = useId()
  const savedModel = {model:settings.liaisonModel ?? '',effort:settings.liaisonReasoningEffort ?? ''}
  const [model,setModel,resetModel] = useSettingsField(savedModel,equalModel)
  const savedRoles = roleValues(settings.backgroundModels)
  const [roles,setRoles,resetRoles] = useSettingsField(savedRoles,equalRoles)
  const roleChanges:RoleChanges = Object.fromEntries(BACKGROUND_ROLES.flatMap(role =>
    equalModel(roles[role],savedRoles[role]) ? [] : [[role,roles[role]]]))
  const [concurrency,setConcurrency,resetConcurrency] = useSettingsField(String(settings.concurrency),equalNumber)
  const number = Number(concurrency)
  const valid = Number.isInteger(number) && number >= 1 && number <= 6
  const modelChanged = model.model !== savedModel.model
  const changes = {
    ...(number !== settings.concurrency && {concurrency:number}),
    ...(modelChanged && {liaisonModel:model.model}),
    ...((modelChanged || model.effort !== savedModel.effort) && {liaisonReasoningEffort:model.effort}),
    ...(Object.keys(roleChanges).length > 0 && {backgroundModels:roleChanges}),
  }
  const dirty = Object.keys(changes).length > 0
  function step(by: number) {
    setConcurrency(String(number + by))
    state.edited()
  }
  return <>
    <form id={form} className="v2-settings-card emphasis" onChange={state.edited} onSubmit={event => {
      event.preventDefault()
      if (dirty && valid) void save({name:'team',data:changes},'接口人与团队设置已保存。',() => {
        resetModel()
        resetRoles()
        resetConcurrency()
      })
    }}>
      <CardHeading icon="terminal" title="接口人配置" description="接收交办、追问和汇报时使用。"/>
      {!settings.liaisonModel && settings.activeModel && <p className="v2-settings-hint">当前接口人模型 · {settings.activeModel}</p>}
      <div className="v2-settings-fields">
        <ModelPicker layout="form" label="接口人模型" effortLabel="思考深度" value={model} savedValue={savedModel} onChange={setModel} disabled={state.saving}/>
      </div>
      <div className="v2-settings-rule v2-settings-background">
        <div><strong>后台模型</strong>
          <small>接口人之外的模型调用按时效和难度分成四类，可以各选一个模型。未设置的沿用接口人模型。</small></div>
        {BACKGROUND_ROLES.map(role => {
          const {name,uses,tier,hint} = BACKGROUND_ROLE_INFO[role]
          return <div key={role} className="v2-settings-role">
            <div><div className="v2-settings-role-head"><strong>{name}</strong>
              <span className="v2-settings-tier" data-tier={tier}>建议：{MODEL_TIER_LABEL[tier]}</span></div>
              <small>{uses}。{hint}。</small></div>
            <div className="v2-settings-fields">
              <ModelPicker layout="form" label={`${name}模型`} effortLabel={`${name}思考深度`} follow={FOLLOW_LIAISON}
                value={roles[role]} savedValue={savedRoles[role]} onChange={value => setRoles({...roles,[role]:value})} disabled={state.saving}/>
            </div>
          </div>
        })}
      </div>
      <div className="v2-settings-card-row v2-settings-rule">
        <div><label htmlFor="v2-settings-concurrency">同时工作的幕僚</label>
          <small id="v2-settings-concurrency-hint">根据主机资源选择 1–6 位。</small></div>
        <div className="v2-settings-counter">
          <button type="button" className="v2-button" aria-label="减少并发" disabled={state.saving || !valid || number <= 1}
            onClick={() => step(-1)}><V2Icon name="minus"/></button>
          <input id="v2-settings-concurrency" name="concurrency" type="number" min={1} max={6} required aria-describedby="v2-settings-concurrency-hint"
            value={concurrency} onChange={event => setConcurrency(event.target.value)} readOnly={state.saving}/>
          <button type="button" className="v2-button" aria-label="增加并发" disabled={state.saving || !valid || number >= 6}
            onClick={() => step(1)}><V2Icon name="plus"/></button>
        </div>
      </div>
    </form>
    <SaveBar form={form} label="保存团队设置" state={state} dirty={dirty}/>
  </>
}

function StaffCard({ staff, open }: { staff?:StaffEntry[]; open:()=>void }) {
  return <div className="v2-settings-card">
    <CardHeading icon="group" title="幕僚名册" description="查看可在各工作区复用的角色。" mint/>
    {staff && staff.length > 0 && <ul className="v2-settings-staff">{staff.slice(0,3).map(member => <li key={member.id}>
      <span className="v2-settings-icon" data-mint><V2Icon name="group"/></span>
      <span><strong>{member.name}</strong><small>{member.brief}</small></span>
      <small>{member.executor === 'dsh' || member.executor === 'codex' || member.executor === 'claude-code' ? executorName[member.executor] : member.executor}</small>
    </li>)}</ul>}
    <button type="button" className="v2-button" data-focus="settings-staff" onClick={open}>我的幕僚<V2Icon name="forward"/></button>
  </div>
}

const sameReminders=(a:ReminderPolicy,b:ReminderPolicy)=>
  a.quietFrom===b.quietFrom && a.quietUntil===b.quietUntil && a.urgentDuringQuiet===b.urgentDuringQuiet &&
  a.digestMinutes===b.digestMinutes && a.dailyLimit===b.dailyLimit

function TimeSettings({ settings, active, save, state, openSchedules }: {
  settings:Editable; active:boolean; save:Save; state:DraftState; openSchedules:()=>void
}) {
  const form = useId()
  const [zone,setZone,resetZone] = useSettingsField(settings.timeZone,equalText)
  const [url,setUrl,resetUrl] = useSettingsField(settings.notifyUrl ?? '',equalText)
  const saved=settings.reminders ?? defaultReminders
  const [reminders,setReminders,resetReminders]=useSettingsField(saved,sameReminders)
  const change=(value:Partial<ReminderPolicy>)=>setReminders({...reminders,...value})
  const timeZone = zone.trim(), notifyUrl = url.trim()
  const changes = {
    ...(timeZone !== settings.timeZone && {timeZone}),
    ...(notifyUrl !== (settings.notifyUrl ?? '') && {notifyUrl}),
    ...!sameReminders(saved,reminders) && {reminders},
  }
  const dirty = Object.keys(changes).length > 0
  return <>
    <div className="v2-settings-panels">
      <form id={form} className="v2-settings-card emphasis" onChange={state.edited} onSubmit={event => {
        event.preventDefault()
        if (dirty) void save({name:'time',data:changes},'时间与提醒已保存。',() => {
          resetZone()
          resetUrl()
          resetReminders()
        })
      }}>
        <CardHeading icon="clock" title="工作区时区" description="日历和定时安排按这里的时区显示。"/>
        <div className="v2-settings-field"><label htmlFor="v2-settings-zone">时区</label>
          <input id="v2-settings-zone" name="timeZone" required value={zone} onChange={event => setZone(event.target.value)}
            readOnly={state.saving} spellCheck={false} autoCapitalize="none" aria-describedby="v2-settings-zone-hint"/>
          <small id="v2-settings-zone-hint">IANA 时区，例如 Asia/Shanghai 或 Etc/UTC。</small>
        </div>
        <div className="v2-settings-rule">
          <strong>外部推送</strong>
          <p>仅影响已配置的推送渠道。首页始终保留有效待办，静音不会批准或关闭任何事项。</p>
          <div className="v2-settings-fields">
            <label className="v2-settings-field">勿扰开始
              <input type="time" required readOnly={state.saving} value={reminders.quietFrom}
                onChange={e=>change({quietFrom:e.target.value})}/>
            </label>
            <label className="v2-settings-field">勿扰结束
              <input type="time" required readOnly={state.saving} value={reminders.quietUntil}
                onChange={e=>change({quietUntil:e.target.value})}/>
            </label>
          </div>
          <small>按上方时区，可跨午夜。起止相同表示关闭勿扰。</small>
          <label className="v2-settings-field">非紧急提醒频次
            <select value={reminders.digestMinutes} disabled={state.saving} onChange={e=>change({digestMinutes:Number(e.target.value)})}>
              {digestChoices.map(n=><option key={n} value={n}>{n===0?'及时推送':n<60?'每 '+n+' 分钟汇总':'每 '+n/60+' 小时汇总'}</option>)}
            </select>
          </label>
          <label className="v2-settings-field">每日非紧急推送上限
            <input type="number" min="0" max="100" step="1" placeholder="不限" value={reminders.dailyLimit ?? ''} readOnly={state.saving}
              onChange={e=>change({dailyLimit:e.target.value==='' ? null : Number(e.target.value)})}/>
          </label>
          <small>按推送次数计算。留空不限，填 0 暂停非紧急推送。次日再检查未处理事项。</small>
          <label><input type="checkbox" checked={reminders.urgentDuringQuiet} disabled={state.saving}
            onChange={e=>change({urgentDuringQuiet:e.target.checked})}/> 勿扰期间仍提醒 15 分钟内到期的审批</label>
          <small>这些审批不计入摘要和每日上限。过期或已处理后不再补推。</small>
        </div>
        <details className="v2-settings-rule v2-settings-fold" open={!!settings.notifyUrl || undefined}
          onInvalidCapture={event => { event.currentTarget.open = true }}>
          <summary>额外推送地址（选填）</summary>
          <div className="v2-settings-field"><label htmlFor="v2-settings-notify">推送地址</label>
            <input id="v2-settings-notify" name="notifyUrl" type="url" value={url} onChange={event => setUrl(event.target.value)}
              readOnly={state.saving} placeholder="https://" autoComplete="off" aria-describedby="v2-settings-notify-hint"/>
            <small id="v2-settings-notify-hint">留空时，提醒只在 SuperHub 中显示。</small>
          </div>
        </details>
      </form>
      <div className="v2-settings-card">
        <CardHeading icon="calendar" title="提醒预览" description="查看定时安排所使用的时间。" mint/>
        {active && <TimePreview timeZone={timeZone}/>}
        <div className="v2-actions"><button type="button" className="v2-button" onClick={openSchedules}>查看定时安排<V2Icon name="forward"/></button></div>
      </div>
    </div>
    <SaveBar form={form} label="保存时间与提醒" state={state} dirty={dirty}/>
  </>
}

function TimePreview({ timeZone }: { timeZone:string }) {
  const [now,setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()),15_000)
    return () => clearInterval(timer)
  },[])
  let display: string
  try {
    display = new Intl.DateTimeFormat('zh-CN',{timeZone,dateStyle:'medium',timeStyle:'short'}).format(now)
  } catch {
    display = '输入有效的 IANA 时区以预览时间。'
  }
  return <div className="v2-settings-well"><p>所选时区的当前时间</p><strong>{display}</strong></div>
}

function MobileSettings({ mobile, save, state, passwordState, openDrawer }: {
  mobile:SettingsView['mobile']; save:Save; state:DraftState; passwordState:SaveState; openDrawer:OpenDrawer
}) {
  const form = useId()
  const [port,setPort,resetPort] = useSettingsField(String(mobile.port),equalNumber)
  const [enabled,setEnabled,resetEnabled] = useSettingsField(mobile.enabled)
  const portChanged = Number(port) !== mobile.port
  const enabledChanged = enabled !== mobile.enabled
  const dirty = portChanged || enabledChanged
  const mobileStatus = !mobile.enabled ? '入口已关闭' : mobile.running ? '入口已开启' : '等待入口启动'
  const message = !enabledChanged ? '手机端口已保存。' : enabled ? '手机访问已开启。' : '手机访问已关闭。'
  return <>
    <div className="v2-settings-panels">
      <form id={form} className="v2-settings-card emphasis" onChange={state.edited} onSubmit={event => {
        event.preventDefault()
        const changes = {...(portChanged && {port:Number(port)}),...(enabledChanged && {enabled})}
        if (dirty) void save({name:'mobile',data:{mobile:changes}},message,() => {
          resetPort()
          resetEnabled()
        })
      }}>
        <CardHeading icon="phone" title="手机入口" description="在同一网络内通过密码访问工作区。"/>
        <label className="v2-settings-card-row v2-settings-switch">
          <span>允许手机访问</span><input type="checkbox" role="switch" name="enabled" checked={enabled}
            onChange={event => setEnabled(event.target.checked)} disabled={state.saving}/>
        </label>
        <label className="v2-settings-field v2-settings-rule">端口<input name="port" type="number" min={1024} max={65535} required
          value={port} onChange={event => setPort(event.target.value)} readOnly={state.saving}/></label>
        <p><span className="v2-settings-status" data-tone={mobile.running ? 'ok' : undefined}>{mobileStatus}</span></p>
        {mobile.enabled && mobile.problem && <Issue text={mobile.problem}/>}
        {mobile.enabled && mobile.addresses.length > 0 && <MobileAddresses addresses={mobile.addresses}/>}
      </form>
      <div className="v2-settings-card">
        <CardHeading icon="shield" title="登录密码" description="更换后，手机需要重新登录。" mint/>
        <div className="v2-settings-card-row">
          <span className="v2-settings-status" data-tone={mobile.hasPassword ? 'ok' : 'warn'}>{mobile.hasPassword ? '已设置' : '尚未设置'}</span>
          <button type="button" className="v2-button" aria-haspopup="dialog" onClick={event => openDrawer('password',event.currentTarget)}>
            {passwordTitle(mobile.hasPassword)}
          </button>
        </div>
        {passwordState.feedback?.message && <div className="v2-settings-result"><SaveFeedback state={passwordState}/></div>}
      </div>
    </div>
    <SaveBar form={form} label="保存手机访问" state={state} dirty={dirty}/>
  </>
}

function MobileAddresses({ addresses }: { addresses:string[] }) {
  const [copy,setCopy] = useState<Feedback>()
  async function copyAddress(address: string) {
    try {
      await navigator.clipboard.writeText(address)
      setCopy({message:'已复制访问地址。'})
    } catch {
      setCopy({problem:'无法复制，请选中访问地址后手动复制。'})
    }
  }
  return <div className="v2-settings-well">
    <p>访问地址</p>
    <ul className="v2-settings-addresses">{addresses.map(address => <li key={address}>
      <code>{address}</code>
      <button type="button" className="v2-link" aria-label={`复制访问地址 ${address}`} onClick={() => void copyAddress(address)}>复制</button>
    </li>)}</ul>
    {copy?.message && <p role="status">{copy.message}</p>}
    <Issue text={copy?.problem}/>
  </div>
}

const passwordTitle = (hasPassword:boolean) => hasPassword ? '更换手机密码' : '设置手机密码'

function PasswordForm({ save, state, close }: { save:Save; state:SaveState; close:()=>void }) {
  const [password,setPassword] = useState('')
  return <form className="v2-settings-drawer-form" onSubmit={async event => {
    event.preventDefault()
    if (password.length >= 8 && await save({name:'password',data:{password}},'手机密码已保存。')) close()
  }}>
    <div className="v2-settings-field"><label htmlFor="v2-settings-password">新密码</label>
      <input id="v2-settings-password" type="password" minLength={8} autoComplete="new-password" required
        value={password} onChange={event => setPassword(event.target.value)} readOnly={state.saving} aria-describedby="v2-settings-password-hint"/>
      <small id="v2-settings-password-hint">至少 8 位。更换后，手机需要重新登录。</small>
    </div>
    <SaveFeedback state={state}/>
    <div className="v2-actions"><button type="submit" className="v2-button primary" disabled={state.busy || password.length < 8}>保存密码</button>
      <button type="button" className="v2-button" onClick={close}>取消</button></div>
  </form>
}

function BrainForm({ brain, save, state, close }: { brain?:string; save:Save; state:SaveState; close:()=>void }) {
  const [directory,setDirectory] = useState(brain ?? '')
  const dir = directory.trim()
  return <form className="v2-settings-drawer-form" onSubmit={async event => {
    event.preventDefault()
    if (dir && dir !== brain && await save({name:'brain',data:{dir}},'已切换第二大脑。')) close()
  }}>
    <p>确认后，SuperHub 会重新打开所填目录中的工作区和资料。</p>
    <div className="v2-settings-field"><label htmlFor="v2-settings-brain">目标目录</label>
      <input id="v2-settings-brain" name="brain" value={directory} onChange={event => setDirectory(event.target.value)}
        spellCheck={false} autoCapitalize="none" required readOnly={state.saving} aria-describedby="v2-settings-brain-hint"/>
      <small id="v2-settings-brain-hint">可选择已有的第二大脑，或用空目录开始。</small>
    </div>
    <SaveFeedback state={state}/>
    <div className="v2-actions"><button type="submit" className="v2-button primary" disabled={state.busy || !dir || dir === brain}>确认切换目录</button>
      <button type="button" className="v2-button" onClick={close}>取消</button></div>
  </form>
}

/** 中心改作工作节点：服务端放下第二大脑设置（目录原样保留），页面回到启用页并直接打开加入表单。 */
function BecomeNodeForm({ brain, reloadBrain, close }: { brain?:string; reloadBrain:() => Promise<void>; close:()=>void }) {
  const {scope} = useContext(V2Client)
  const [busy,setBusy] = useState(false)
  const [problem,setProblem] = useState('')
  async function confirm() {
    setBusy(true); setProblem('')
    try {
      await api(scopedResource(scope,'/settings/workforce'),{action:'becomeNode'})
      clearV2PrivateCache(scope)
      markNodeJoin()
      await reloadBrain()
    } catch (error) {
      setProblem(error instanceof ApiError && error.status === 409 ? error.message : '没有改成，请刷新后再试。')
      setBusy(false)
    }
  }
  return <div className="v2-settings-drawer-form">
    <p>这台电脑将不再作为中心运行，改为接收另一台中心派来的任务。</p>
    <ul>
      <li>第二大脑目录{brain ? <> <code>{brain}</code> </> : ''}里的工作区、会话和资料原样保留，只是不再打开。</li>
      <li>这台电脑上的接口人、幕僚团和手机访问会停止；加入后由另一台中心的群聊点名这里的幕僚。</li>
      <li>以后想改回中心：在节点页断开连接，再在启用页选同一个目录。</li>
    </ul>
    <p>确认后会进入“作为工作节点加入”，准备好另一台中心生成的邀请码。</p>
    {problem && <p role="alert">{problem}</p>}
    <div className="v2-actions"><button type="button" className="v2-button primary" disabled={busy} onClick={() => void confirm()}>{busy ? '正在停止中心…' : '确认改作工作节点'}</button>
      <button type="button" className="v2-button" disabled={busy} onClick={close}>取消</button></div>
  </div>
}

function ConnectorSettings({ active, open, openDrawer }: { active:boolean; open?:()=>void; openDrawer:OpenDrawer }) {
  const query = useV2Read(active ? CONNECTORS : undefined,isConnectorList)
  const total = query.data?.connectors.length
  return <div className="v2-settings-panels">
    <div className="v2-settings-card emphasis">
      <CardHeading icon="link" title="链你所需" description="在链接器对话里交代接入目标和操作范围。"/>
      <Issue text={query.error} retry={query.refresh}/>
      {!query.error && <div className="v2-settings-well">
        {!query.data ? <p role="status">正在读取链接器…</p>
          : <p>{!query.data.available ? '链接器服务暂时不可用。'
            : total ? `已有 ${total} 个链接器。` : '还没有链接器。打开工作台，从一句接入需求开始。'}</p>}
      </div>}
      {open && <div className="v2-actions"><button type="button" className="v2-button primary" data-focus="open-connectors" onClick={open}>
        打开链接器<V2Icon name="forward"/>
      </button></div>}
    </div>
    <div className="v2-settings-card">
      <CardHeading icon="key" title="密钥与授权" description="查看命名密钥和它允许的操作。" mint/>
      <button type="button" className="v2-button" aria-haspopup="dialog" onClick={event => openDrawer('keys',event.currentTarget)}>
        打开密钥区<V2Icon name="forward"/>
      </button>
    </div>
  </div>
}

function SettingsKeys() {
  const transfer = useRef<string[]>([])
  const authority = useV2Write(isConnectorMutation)
  return <ConnectorKeyPanel transfer={transfer} startAdd={false} authorityBusy={authority.busy} authorityError={authority.error}
    unbind={async (id,keyId) => !!await authority.post(`${CONNECTORS}/${segment(id)}/unbind`,{keyId})}/>
}

function WorkforceCard() {
  const [open,setOpen] = useState(false)
  return <div className="v2-settings-card">
    <CardHeading icon="link" title="工作节点" description="连接你自己的电脑，在各工作区为幕僚选择设备和项目目录。"/>
    <details className="v2-settings-rule" onToggle={e=>setOpen(e.currentTarget.open)}>
      <summary>管理工作节点</summary>
      {open && <WorkforceCenter/>}
    </details>
  </div>
}
