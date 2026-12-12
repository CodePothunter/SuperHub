import { useContext, useState } from 'react'
import type { NativeRooms } from '../dsh/rooms.ts'
import { api } from './api.ts'
import type { Scoped } from './superhub-api.ts'
import { scopedResource, segment, useV2Read, V2Client } from './workspace-v2-api.ts'
import { Issue } from './workspace-v2-elements.tsx'

type Activity = Scoped & Awaited<ReturnType<NativeRooms['activity']>>
const valid = (input: Scoped): input is Activity => {
  const row = input as Activity
  return typeof row.session === 'string' && [row.members,row.checks,row.evidence,row.revoked,row.ownerActions].every(Array.isArray)
}
const labels = {pending:'核查中',completed:'已完成',interrupted:'已中断',timeout:'超时',failed:'未完成'}

export function RoomActivity({id}: {id:string}) {
  const {scope} = useContext(V2Client)
  const base = '/rooms/' + segment(id)
  const {data, error, refresh, status} = useV2Read(base + '/activity', valid, 4000)
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState('')
  const [answers, setAnswers] = useState<Record<string,string>>({})
  if (!data) return status === 404 ? null : <Issue text={error}/>
  const name = (member:string) => data.members.find(m => m.id === member)?.name ?? member
  const act = async (action:string, fields:Record<string,string> = {}) => {
    setBusy(true)
    setIssue('')
    try {
      await api(scopedResource(scope, base + '/' + action), { scope, session:data.session, ...fields })
      await refresh()
    } catch (e) { setIssue(e instanceof Error ? e.message : '操作未确认，请刷新核对') }
    finally { setBusy(false) }
  }
  const questions = data.ownerActions.filter(a => a.kind === 'question' && !a.answered)
  const active = data.members.some(m => m.status === 'running') || data.checks.some(c => c.branches.some(b => b.status === 'pending'))
  return <section className="v2-card v2-history-content" aria-label="当前讨论">
    <header className="v2-section-head"><h2>当前讨论</h2>
      <button type="button" className="v2-link" disabled={busy || !active} onClick={() => act('stop')}>停止本轮</button></header>
    <Issue text={issue || error}/>
    {questions.map(q => <form key={q.id} onSubmit={event => { event.preventDefault(); void act('answer-action',{id:q.id,text:answers[q.id]!}) }}>
      <label>{q.text}<textarea value={answers[q.id] ?? ''} placeholder="填写回答" onChange={e => setAnswers({...answers,[q.id]:e.target.value})}/></label>
      <button disabled={busy || !answers[q.id]?.trim()}>回答</button>
    </form>)}
    {data.checks.map(c => <details key={c.id} open={c.branches.some(b => b.status === 'pending')}>
      <summary>{name(c.caller)} · 核查 {c.batch}{c.retryOf && `（补跑自 ${c.retryOf}）`} · 完成 {c.branches.filter(b => b.status === 'completed').length}/{c.branches.length}</summary>
      <ol>{c.branches.map(b => <li key={b.childId}>{labels[b.status]} {b.summary}{b.truncated && '（摘要已截短）'}</li>)}</ol>
    </details>)}
    {data.evidence.map(e => <div key={e.id}><strong>{name(e.sender)} → {name(e.recipient)} · 补证</strong>
      <small> 引用 {e.replyTo}</small><p>{e.text}</p></div>)}
    <details><summary>成员访问权限</summary>
      <p>停止本轮会保留成员权限。撤权会同时停止本轮，阻止旧成员会话再次运行和读取讨论。已传出的内容无法收回。</p>
      {data.members.filter(m => m.role === 'teammate').map(m => <p key={m.id}>{m.name} · {data.revoked.includes(m.id) ? '已撤权' :
        <button type="button" className="v2-link" disabled={busy} onClick={() => {
          if (window.confirm(`停止本轮并撤销 ${m.name} 的访问权限？该会话不能重新启用。`)) void act('revoke',{member:m.id})
        }}>停止并撤权</button>}</p>)}
    </details>
  </section>
}
