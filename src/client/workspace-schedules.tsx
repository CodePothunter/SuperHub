import { useState } from 'react'
import { BY_LABEL, connectorOutputLabel } from '../core/schedules.ts'
import type { NoticeSchedule } from '../dsh/outbox.ts'
import { useV2Read, useV2Write } from './workspace-v2-api.ts'
import { Issue, readableTime, V2Icon } from './workspace-v2-elements.tsx'
import { isScheduleList, isScheduleReceipt, type ScheduleListView } from './workspace-v2-response.ts'

export type OpenConnectorIssue = (connectorId:string,runId?:string)=>void

function ConnectorIssueAction({issue,open}:{issue?:NoticeSchedule['connectorIssue']; open?:OpenConnectorIssue}) {
  if (!open || !issue?.connectorId) return null
  return <button type="button" className="v2-button" onClick={()=>open(issue.connectorId,issue.runId)}>
    {issue.runId ? '核对回执' : '查看链接器'}
  </button>
}

const SCHEDULES = '/v2/schedules'
type Row = ScheduleListView['schedules'][number]

export const SCHEDULE_STYLE = `
.wv2 .v2-notice-actions { display:flex; flex-wrap:wrap; gap:2px 14px; margin-top:6px; }
.wv2 .v2-notice-actions .v2-link { min-height:34px; }
@media (max-width:700px) { .wv2 .v2-notice-actions .v2-link { min-height:44px; } }
`

function lastRun(row: Row): { text: string; tone?: 'failed' | 'missed' } {
  const run = row.lastRun
  if (!run) return { text: '还没有触发过' }
  if (run.recovery?.runId) return {text:run.detail ?? '请在链接器中核对原回执',tone:'failed'}
  const time = run.at ? readableTime(run.at) : run.slot.replace('T', ' ')
  if (run.status === 'failed' && row.retryLabel) return { text: `失败，第 ${run.attempts ?? 1} 次，将在 ${row.retryLabel} 重试：${run.detail ?? '原因未知'}`, tone: 'failed' }
  if (run.status === 'failed') return { text: `失败（${time}${run.attempts && run.attempts > 1 ? `，已试 ${run.attempts} 次` : ''}）：${run.detail ?? '原因未知'}`, tone: 'failed' }
  if (run.status === 'missed') return { text: `已错过：${run.detail ?? run.slot.replace('T', ' ')}`, tone: 'missed' }
  // 每周经验整理静默运行，没有送达的提醒。
  if (row.content === 'dream' || row.content === 'connector') return { text: `已完成 · ${time}` }
  return { text: `已送达 · ${time}${run.detail ? `（${run.detail}）` : ''}` }
}

/** 「设置 → 定时安排」：全部安排，可开关、删除（删除需确认）；修改经接口人。 */
export function ScheduleSettings({ active = true, openTime, openConnectorIssue }: { openConnectorIssue?:OpenConnectorIssue; active?:boolean; openTime?:() => void }) {
  const query = useV2Read(active ? SCHEDULES : undefined, isScheduleList, 30_000)
  const write = useV2Write(isScheduleReceipt, false)
  const [message, setMessage] = useState('')
  const page = query.data
  async function act(row: Row, action: 'enable' | 'disable' | 'remove') {
    if (action === 'remove' && !window.confirm(`删除定时安排「${row.title}」？需要时可以让接口人重新建立。`)) return
    setMessage('')
    const done = await write.post(SCHEDULES + '/' + encodeURIComponent(row.id), { action })
    if (!done) return
    await query.refresh()
    setMessage(action === 'remove' ? `已删除「${row.title}」。` : action === 'enable' ? `已开启「${row.title}」。` : `已停用「${row.title}」。`)
  }
  return <div className="v2-settings-panels" id="schedules">
    <div className="v2-settings-stack">
      <Issue text={query.error} retry={query.refresh}/>
      {!page && !query.error && <p className="v2-quiet" role="status">正在读取定时安排…</p>}
      <Issue text={write.error}/>
      {message && <p className="v2-settings-result" role="status">{message}</p>}
      {page && <>
        {!page.schedules.length && <div className="v2-settings-card emphasis"><p>还没有定时安排。跟接口人说一句，比如“工作日 9 点提醒我未关闭的工单”。</p></div>}
        {page.schedules.length > 0 && <ul className="v2-schedules" aria-label="定时安排">{page.schedules.map(row => {
          const last = lastRun(row)
          return <li key={row.id} className="v2-settings-card" data-schedule-id={row.id}>
            <div className="v2-settings-card-row">
              <div className="v2-settings-card-head"><span className="v2-settings-icon"><V2Icon name="calendar"/></span><strong>{row.title}</strong></div>
              <span className="v2-settings-status" data-tone={row.enabled ? 'ok' : undefined}>{row.enabled ? '已开启' : '已停用'}</span>
            </div>
            <dl>
              <dt>时间</dt><dd>{row.whenLabel}</dd>
              {row.connectorTask && <>
                <dt>执行要求</dt><dd>{row.connectorTask.instruction}</dd>
                <dt>结果去向</dt><dd>{['接口人对话', ...row.connectorTask.outputs.map(o => connectorOutputLabel[o])].join('、')}</dd>
                {row.connectorTask.pendingSlots && <><dt>待补时段</dt><dd>{row.connectorTask.pendingSlots.map(slot=>slot.replace('T',' ')).join('、')}{row.connectorTask.pendingSlots.length===31 && '（仅列前 31 次）'}</dd></>}
              </>}
              <dt>下一次</dt><dd>{row.enabled ? row.lastRun?.recovery?.runId ? '等待核对回执' : row.nextLabel ?? '近期没有' : '停用中'}</dd>
              <dt>上一次</dt><dd className={last.tone}>{last.text}</dd>
              <dt>建立者</dt><dd>{BY_LABEL[row.by]}</dd>
            </dl>
            <div className="v2-actions">
              <ConnectorIssueAction issue={row.connectorTask?.issue} open={openConnectorIssue}/>
              <button type="button" className="v2-button" disabled={write.busy} aria-label={(row.enabled ? '停用' : '开启') + '「' + row.title + '」'}
                onClick={() => { void act(row, row.enabled ? 'disable' : 'enable') }}>{row.enabled ? '停用' : '开启'}</button>
              {row.removable && <button type="button" className="v2-link" disabled={write.busy} aria-label={'删除「' + row.title + '」'}
                onClick={() => { void act(row, 'remove') }}>删除</button>}
            </div>
          </li>
        })}</ul>}
      </>}
    </div>
    {page && <div className="v2-settings-card">
      <div className="v2-settings-card-head">
        <span className="v2-settings-icon" data-mint><V2Icon name="clock"/></span>
        <div><h3>安排使用的时区</h3><p>{page.timeZone}</p></div>
      </div>
      <p className="v2-settings-hint">到点在接口人对话里提醒你{page.push ? '，同时推送到手机' : '；配置推送地址后也会推送到手机'}。</p>
      {!!page.schedules.length && <p className="v2-settings-hint">要新建或修改，跟接口人说一句，比如“工作日 9 点提醒我未关闭的工单”。</p>}
      {openTime && <div className="v2-actions"><button type="button" className="v2-button" onClick={openTime}>调整时区<V2Icon name="forward"/></button></div>}
    </div>}
  </div>
}

/** 接口人对话里定时提醒的处理入口。 */
export function NoticeScheduleActions({ schedule, status, openSchedules, openConnectorIssue }: { openConnectorIssue?:OpenConnectorIssue; schedule: NoticeSchedule; status?: string; openSchedules?: () => void }) {
  const write = useV2Write(isScheduleReceipt, false)
  const [stopped, setStopped] = useState(false)
  const gone = !!status || stopped
  return <div className="v2-notice-actions">
    <ConnectorIssueAction issue={schedule.connectorIssue} open={openConnectorIssue}/>
    {gone ? stopped && !status && <small className="v2-notice-status" role="status">已停用</small>
      : <button type="button" className="v2-link notice-stop" disabled={write.busy} onClick={async () => {
        if (await write.post(SCHEDULES + '/' + encodeURIComponent(schedule.id), { action: 'disable' })) setStopped(true)
      }}>停用这条安排</button>}
    {openSchedules && <button type="button" className="v2-link" onClick={openSchedules}><V2Icon name="forward"/>在设置中查看</button>}
    <Issue text={write.error}/>
  </div>
}

/** 「经验」面板：每周经验整理的定时安排（在设置里管理）。 */
export function DreamScheduleNote({ openSchedules }: { openSchedules?: () => void }) {
  const query = useV2Read(SCHEDULES, isScheduleList, 60_000)
  const dream = query.data?.schedules.find(row => row.content === 'dream')
  if (!dream) return null
  return <p className="v2-quiet v2-dream-schedule"><small>{dream.enabled ? `${dream.whenLabel} 自动整理` : '每周整理已停用'}
    {dream.enabled && dream.nextLabel ? ` · 下一次 ${dream.nextLabel}` : ''}</small>
    {openSchedules && <> · <button type="button" className="v2-link" onClick={openSchedules}>在设置中管理</button></>}</p>
}
