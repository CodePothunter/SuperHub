import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {afterEach, beforeEach, expect, it, vi} from 'vitest'
import {approvalReminder, defaultReminders, reminderWindow, validReminders, type ReminderPolicy} from '../src/core/reminder-policy.ts'
import {todayItems} from '../src/core/workspace-today.ts'
import {approvalNotice,commandApprovals} from '../src/dsh/approvals.ts'
import {CodingGate} from '../src/dsh/coding-gate.ts'
import type {HostContext} from '../src/dsh/ports.ts'
import {privateBrainData} from '../src/dsh/brain-private.ts'
import {mutationKey, WorkspaceV2Store} from '../src/dsh/workspace-v2-store.ts'
import {currentOrderReminder, inactiveReminder, orderReminderBinding, retainOwnerNotice} from '../src/dsh/liaison-notices.ts'
import {makeNotifier, Outbox, type Notice} from '../src/dsh/outbox.ts'
import {remoteSettingsRejection, SettingsStore} from '../src/dsh/settings.ts'

let root:string, file:string
beforeEach(()=>{
  root=mkdtempSync(join(tmpdir(),'superhub-reminders-'))
  file=join(root,'ops','outbox.json')
})
afterEach(()=>rmSync(root,{recursive:true,force:true}))

const now=new Date('2026-12-10T10:00:00Z')
const plus=(minutes:number)=>new Date(+now+minutes*60_000)
const clock=(at:Date,extra:Partial<ReminderPolicy>={},timeZone='UTC')=>({now:at,timeZone,policy:{...defaultReminders,...extra}})
const order={workspaceId:'w',orderId:'o'}
const decision=(id:string)=>({...order,sessionId:'s',workspaceName:'项目',sessionTitle:'团队',workOrderId:order.orderId,id,
  turnId:id,tool:'codex' as const,command:'生成报告',cwd:'/',reason:'需要授权',requestedAt:now.toISOString(),expiresAt:plus(9).toISOString()})
const view={scope:'local',orders:[],items:[]}

it('persists only an explicitly valid policy, including zero limits, on both settings surfaces',()=>{
  const store=new SettingsStore(root)
  const reminders={...defaultReminders,quietFrom:'21:00',urgentDuringQuiet:true,digestMinutes:30,dailyLimit:0}
  expect(store.get().reminders).toBeUndefined()
  expect(remoteSettingsRejection({reminders})).toBeUndefined()
  expect(remoteSettingsRejection({reminders,brain:'other'})).toBeTruthy()
  store.update({reminders})
  for(const patch of [{quietFrom:'21'},{quietUntil:'24:30'},{digestMinutes:1},{dailyLimit:-1},{dailyLimit:0.5},
    {dailyLimit:101},{urgentDuringQuiet:1},{url:'unrelated'}]) {
    const next={...reminders,...patch}
    expect(validReminders(next)).toBe(false)
    expect(()=>store.update({reminders:next as ReminderPolicy})).toThrow('勿扰')
  }
  expect(new SettingsStore(root).get().reminders).toEqual(reminders)
})

it('handles inclusive start, exclusive end, overnight, travel and two distinct instants at one DST wall time',()=>{
  const allowed=(time:string,zone='UTC',patch:Partial<ReminderPolicy>={})=>
    reminderWindow(clock(new Date(time),patch,zone),[]).ordinary
  expect(['22:29','22:30','23:59','00:00','07:59','08:00'].map(time=>allowed('2026-12-10T'+time+':00Z')))
    .toEqual([true,false,false,false,false,true])
  expect(allowed('2026-12-10T01:00:00Z','Asia/Shanghai')).toBe(true)
  expect(allowed('2026-12-10T01:00:00Z','UTC',{quietFrom:'08:00'})).toBe(true)
  for(const time of ['05:30','06:30']) expect(allowed('2026-11-01T'+time+':00Z','America/New_York')).toBe(false)
  expect(allowed(now.toISOString(),'UTC',{quietFrom:'10:00',quietUntil:'11:00'})).toBe(false)
})

it('counts accepted non-urgent pushes only once after restart, rechecking local day when the zone changes',async()=>{
  const box=new Outbox(file),send=vi.fn(async()=>{})
  const cap={dailyLimit:1,quietFrom:'08:00'}
  box.enqueue('a','一',now)
  box.enqueue('b','二',now)
  await box.dispatch(send,clock(now,cap))
  const loaded=new Outbox(file)
  loaded.enqueue('c','三',plus(5))
  await loaded.dispatch(send,clock(plus(6),cap))
  expect(send).toHaveBeenCalledTimes(1)
  expect(loaded.get('c')?.push).toBe('pending')
  await loaded.dispatch(send,clock(plus(7*60),cap,'Asia/Shanghai')) // local 01:00 the next day
  expect(send).toHaveBeenCalledTimes(2)
  expect(loaded.get('c')?.push).toBe('pushed')
  expect(privateBrainData(['ops','outbox.json.pushes'])).toBe(true)
  expect(Object.keys(JSON.parse(readFileSync(file+'.pushes','utf8')))).toHaveLength(2)
})

it('does not count a failed push, or repeat a successful push if storing a receipt failed',async()=>{
  const box=new Outbox(file)
  const send=vi.fn(async()=>{}).mockRejectedValueOnce(Error('offline'))
  box.enqueue('a','一',now)
  await box.dispatch(send,clock(now,{dailyLimit:1}))
  expect(box.get('a')?.push).toBe('pending')
  const rooms={pendingQuestions:()=>[],finishQuestions:()=>{throw Error('power lost')}}
  await expect(box.dispatch(send,clock(plus(1),{dailyLimit:1}),rooms)).rejects.toThrow('power lost')
  const loaded=new Outbox(file)
  loaded.enqueue('b','二',plus(2))
  await loaded.dispatch(send,clock(plus(2),{dailyLimit:1}))
  expect(send).toHaveBeenCalledTimes(2)
  expect(loaded.get('b')?.push).toBe('pending')
  await loaded.dispatch(send,clock(plus(1440),{dailyLimit:1}))
  expect(send).toHaveBeenCalledTimes(3)
})

it('only sends near-deadline approvals by opt-in during quiet hours, never after expiry',async()=>{
  const box=new Outbox(file),send=vi.fn(async(_text:string)=>{})
  const start=plus(13*60)
  const options={digestMinutes:360,dailyLimit:0}
  box.enqueue('workspace-approval:x:1','紧急',start,undefined,{expiresAt:new Date(+start+900_000).toISOString()})
  box.enqueue('workspace-approval:x:2','稍后',start,undefined,{expiresAt:new Date(+start+960_000).toISOString()})
  box.enqueue('workspace-question:1','普通',start)
  await box.dispatch(send,clock(start,options))
  expect(send).not.toHaveBeenCalled()
  await box.dispatch(send,clock(start,{...options,urgentDuringQuiet:true}))
  const alert='接口人提醒\n· '+approvalReminder('workspace-approval:x:1',new Date(+start+900_000).toISOString())
  expect(send.mock.calls.map(([text])=>text)).toEqual([alert])
  await box.dispatch(send,clock(plus(1440)))
  expect(send.mock.calls.map(([text])=>text)).toEqual([alert,'接口人提醒\n· 普通'])
  expect(box.get('workspace-approval:x:2')).toMatchObject({push:'local',readAt:null})
})

it('does not transfer a delayed payload to a new recipient, including room questions and legacy queues',async()=>{
  const old='https://example.invalid/private-token'
  const box=new Outbox(file,undefined,()=>old)
  box.enqueue('one','旧工作区消息',now)
  expect(readFileSync(file,'utf8')).not.toContain(old)
  new Outbox(file).enqueue('unbound','旧版未绑定收件人',now)
  const next=new Outbox(file,undefined,()=>old+'/new')
  next.enqueue('two','新消息',now)
  const send=vi.fn(async(_text:string)=>{})
  const rooms={pendingQuestions:()=>[{key:'room',at:now.toISOString(),text:'旧问题',attempts:0,recipient:box.recipientKey()}],
    finishQuestions:vi.fn()}
  await next.dispatch(send,clock(now),rooms)
  expect(rooms.finishQuestions.mock.calls[0]![0].get('room').push).toBe('local')
  expect(send.mock.calls.map(([text])=>text)).toEqual(['接口人提醒\n· 新消息'])
  expect(next.get('one')?.push).toBe('local')
  expect(next.get('unbound')?.push).toBe('local')
})

it('retains read unresolved actions past 30/400/401 without resurrecting a resolved or revoked decision',async()=>{
  const approvals=commandApprovals({} as HostContext,()=>undefined)
  const gate=()=>new CodingGate({scope:view.scope,socketDir:root,hookScript:'unused',approvals,
    order:()=>({title:'验收',promise:'报告'})})
  const request=approvals.request({ticket:'o',title:'验收',staff:'团队',staffId:'team',command:'生成报告',
    workdir:'/',mode:'danger-full-access',reason:'核验',workspace:{...order,scope:view.scope,sessionId:'s',turnId:'a',tool:'codex'}},
    new AbortController().signal,()=>true,'a')
  const key='workspace-approval:o:a'
  const live=new Set([key,'workspace-acceptance:o:turn:1','workspace-question:q','workspace-wait:o:check'])
  const state=(n:Notice)=>n.key===key ? {done:gate().status('a')!=='pending'} :
    live.has(n.key) ? {} : n.key.startsWith('workspace-approval:') ? undefined : {done:true}
  const load=()=>{
    const box=new Outbox(file)
    box.retainOpen(row=>retainOwnerNotice(row,state(row),0))
    return box
  }
  const box=load()
  for(const key of live) box.enqueue(key,key,now,undefined,{localOnly:true})
  box.markRead(live,now.toISOString())
  for(let i=1;i<=401;i++) {
    box.enqueue('passive'+i,'其他提醒',new Date(+now+i),undefined,{localOnly:true})
    if ([30,400,401].includes(i)) expect(load().get('workspace-approval:o:a')?.readAt).toBe(now.toISOString())
  }
  const restored=load()
  expect(restored.recent(30).some(n=>live.has(n.key))).toBe(false)
  const reopened=gate()
  const actions=()=>todayItems(view,[],reopened.pending().map(a=>({...a,workspaceName:'项目',sessionTitle:'团队'})),[])
  expect(actions()[0]?.approvals.map(a=>a.id)).toEqual(['a'])
  for(const key of live) restored.enqueue(key+'-retry',key,now)
  expect(reopened.answer('a',false,order)).toBe(true)
  await expect(request).resolves.toBe('rejected')
  expect(reopened.answer('a',true,order)).toBe(false)
  live.clear()
  expect(actions()).toEqual([])
  restored.keepLocal(row=>inactiveReminder(row,state))
  const send=vi.fn(async()=>{})
  await restored.dispatch(send,clock(now))
  expect(send).not.toHaveBeenCalled()
  expect(restored.get('workspace-wait:o:check-retry')?.push).toBe('local')
  expect(restored.has('workspace-approval:o:a')).toBe(false)
})

it('compares the same 6 progress, 3 active orders, 2 decisions and 4 versions with/without a digest',async()=>{
  const replay=async(digestMinutes:number)=>{
    const box=new Outbox(file+digestMinutes)
    const send=vi.fn(async(_text:string)=>{})
    const dispatch=(minute:number)=>box.dispatch(send,clock(plus(minute),{digestMinutes}))
    const plan={...order,workspaceName:'测试',orderTitle:'核查',sessionId:'s',traceId:'initial',status:'active' as const}
    const progress=Array.from({length:6},(_,i)=>({...plan,id:'p'+i,kind:'partial' as const,title:'核查受阻',
      at:plus(i).toISOString(),version:'p'+i,attachments:[],read:false}))
    const active=Array.from({length:3},(_,i)=>({...plan,orderId:'run'+i}))
    const reports=Array.from({length:4},(_,i)=>({...progress[i]!,orderId:'review'+i,id:'r'+i,kind:'report' as const,version:'v'+i}))
    const approvals=[decision('a'),decision('b')]
    for (const [i,event] of progress.entries()) {
      box.enqueue('workspace-stalled:o:'+i,event.title,plus(i),undefined,{order,orderGeneration:2})
      await dispatch(i)
    }
    for(const row of reports) box.enqueue('workspace-done:'+row.id,'成果',plus(6),undefined,{localOnly:true})
    for(const row of approvals) box.enqueue('workspace-approval:o:'+row.id,'待审批'+row.id,plus(6),undefined,{expiresAt:row.expiresAt})
    await dispatch(6)
    const items=todayItems({...view,orders:[plan,...active],items:[...progress,...reports]},[],approvals,[],+plus(6))
    expect(items.filter(i=>i.category==='active')).toHaveLength(3)
    const ids=items.flatMap(i=>i.approvals.map(a=>a.id))
    const versions=items.filter(i=>i.category==='review').map(i=>[i.latest!.id,i.latest!.version])
    expect(items[0]?.results).toHaveLength(6)
    box.markRead(new Set(['workspace-stalled:o:0']),plus(7).toISOString())
    await dispatch(30)
    await dispatch(60)
    expect(box.entries().filter(n=>n.readAt)).toHaveLength(1)
    expect(box.entries().filter(n=>n.push==='pending')).toHaveLength(0)
    expect(send.mock.calls.filter(([text])=>text.match(/待审批/g)?.length===2)).toHaveLength(1)
    return {ids,versions,pushes:send.mock.calls.map(([text])=>text)}
  }
  const immediate=await replay(0), digest=await replay(30)
  expect(immediate.ids).toEqual(['a','b'])
  expect(digest.ids).toEqual(immediate.ids)
  expect(immediate.versions).toEqual([['r0','v0'],['r1','v1'],['r2','v2'],['r3','v3']])
  expect(digest.versions).toEqual(immediate.versions)
  expect(immediate.pushes).toHaveLength(7)
  expect(digest.pushes).toEqual([immediate.pushes.at(-1),'接口人提醒\n· 核查受阻（共 6 次）'])
})

it('never groups different orders, versions, recipients or causes on equal wording',async()=>{
  const box=new Outbox(file), send=vi.fn(async(_text:string)=>{})
  for(const [i,title] of ['超时','超时','超时','权限不足','超时'].entries()) {
    box.enqueue('workspace-stalled:'+i,title,now,undefined,{order:i===1?{...order,orderId:'other'}:order,orderGeneration:i===2?2:1})
  }
  await box.dispatch(send,clock(now))
  expect(send.mock.calls[0]![0]).toBe('接口人提醒\n· 超时（共 2 次）\n· 超时\n· 超时\n· 权限不足')
})

it('does not let a failed ordinary retry block an urgent exception, then retries the original batch intact',async()=>{
  const box=new Outbox(file)
  const send=vi.fn(async(_text:string,_items:string[])=>{}).mockRejectedValueOnce(Error('offline'))
  const before=plus(12*60+29)
  box.enqueue('workspace-question:a','待答复',before)
  await box.dispatch(send,clock(before))
  box.enqueue('workspace-approval:o:b','将过期',plus(750),undefined,{expiresAt:plus(752).toISOString()})
  const retry=new Outbox(file)
  await retry.dispatch(send,clock(plus(750),{urgentDuringQuiet:true}))
  expect(send.mock.calls[1]?.[0]).toBe('接口人提醒\n· '+approvalReminder('workspace-approval:o:b',plus(752).toISOString()))
  expect(retry.get('workspace-question:a')?.push).toBe('pending')
  await new Outbox(file).dispatch(send,clock(plus(1440)))
  expect(send.mock.calls[2]).toEqual(send.mock.calls[0])
})

it.each(['workspace-approval','approval'].flatMap(prefix=>['example.invalid','open.feishu.cn','ntfy.invalid'].map(host=>({prefix,host}))))(
  'never persists or forwards private parameters for $prefix via $host, including delayed and urgent retries',async({prefix,host})=>{
  const secret='private@example.invalid'
  const workspace=prefix==='workspace-approval' ? {...order,scope:view.scope,sessionId:'s',turnId:'call',tool:'dsh' as const} : undefined
  const details={ticket:'o',title:secret,staff:secret,staffId:'team',command:'mcp__send '+secret,reason:secret,workdir:secret,
    mode:'danger-full-access' as const,workspace}
  const row={...details,id:'123',expiresAt:plus(85).toISOString()}
  const notice=approvalNotice(row)
  expect(notice.key).toBe(prefix+':o:123')
  expect(notice.text).not.toContain(secret)
  const calls:string[]=[]
  const request=vi.spyOn(globalThis,'fetch').mockImplementation(async(_url,init)=>{
    calls.push(JSON.stringify(init))
    return new Response('',{status:calls.length===2 ? 503 : 200})
  })
  try {
    const box=new Outbox(file)
    const send=makeNotifier('https://'+host+'/test')
    box.enqueue(notice.key,secret,now,undefined,{expiresAt:row.expiresAt})
    await box.dispatch(send,clock(now,{digestMinutes:30}))
    expect(calls).toHaveLength(0)
    await box.dispatch(send,clock(plus(30),{digestMinutes:30}))
    expect(calls).toHaveLength(1)
    box.enqueue(prefix+':o:456',secret,plus(31),undefined,{expiresAt:plus(33).toISOString()})
    await box.dispatch(send,clock(plus(31),{dailyLimit:0}))
    await new Outbox(file).dispatch(send,clock(plus(32),{dailyLimit:0}))
    expect(calls).toHaveLength(3)
    expect(calls[2]).toEqual(calls[1])
    expect(calls.join('')).not.toContain(secret)
    expect(readFileSync(file,'utf8')).not.toContain(secret)
    expect(box.entries().every(row=>row.text.includes('待审批'))).toBe(true)
    // Old installations wrote the whole command. On upgrade preserve receipts
    // while removing plaintext from the outbox and refusing queued legacy sends.
    const stale={...box.entries()[0]!,text:secret,push:'pending',readAt:now.toISOString()}
    writeFileSync(file,JSON.stringify([stale]))
    const upgraded=new Outbox(file)
    expect(upgraded.get(notice.key)).toMatchObject({push:'local',readAt:now.toISOString()})
    expect(readFileSync(file,'utf8')).not.toContain(secret)
    await upgraded.dispatch(send,clock(plus(40)))
    expect(calls).toHaveLength(3)
  } finally {request.mockRestore()}
})

it.each(['trace','permission'])('invalidates delayed progress and acceptance notices after a %s change at the same generation',async change=>{
  const mutation=(requestId:string)=>mutationKey(['fixture'],{requestId})
  const store=new WorkspaceV2Store(root,'test',10,{rosterGroups:true})
  try {
    const {workspace}=store.createWorkspace(mutation('space'),{name:'合成项目'})
    const {delegation:job}=store.createDelegation(mutation('order'),workspace,{title:'报告',permission:'ask',reporting:'final'})
    const session=store.session(workspace.id,job.sessionId)
    const ref={workspaceId:workspace.id,orderId:job.id}
    const box=new Outbox(file)
    for (const kind of ['stalled','acceptance']) {
      box.enqueue('workspace-'+kind+':'+job.id+':turn','旧提醒',now,undefined,{order:ref,...orderReminderBinding(store,ref)})
    }
    const send=vi.fn(async(_text:string)=>{})
    await box.dispatch(send,clock(now,{dailyLimit:0}))
    expect(box.entries().every(n=>currentOrderReminder(store,n))).toBe(true)
    if (change==='trace') {
      store.startDialogueEdit(session,mutation('edit'),'initial','g-2',{sessionId:session.id,traceId:'branch',requestId:'edit',
        text:'精简正文',workOrderId:job.id},{beforeSeq:2,frozenThrough:3})
    } else {
      store.setPermission(mutation('revoke'),workspace.id,job.id,{permission:'read-only'})
      store.setPermission(mutation('restore'),workspace.id,job.id,{permission:'ask'})
    }
    expect(store.delegation(workspace.id,job.id).generation).toBe(job.generation)
    const restored=new Outbox(file)
    restored.enqueue('workspace-stalled:'+job.id+':legacy','旧版无绑定',now,undefined,{order:ref,orderGeneration:job.generation})
    restored.enqueue('workspace-stalled:'+job.id+':after','新提醒',now,undefined,{order:ref,...orderReminderBinding(store,ref)})
    restored.keepLocal(n=>inactiveReminder(n,row=>({done:!currentOrderReminder(store,row)})))
    await restored.dispatch(send,clock(plus(30),{digestMinutes:30}))
    expect(send.mock.calls).toHaveLength(1)
    expect(send.mock.calls[0]![0]).toBe('接口人提醒\n· 新提醒')
    expect(restored.entries().filter(n=>n.push==='local')).toHaveLength(3)
  } finally { store.dispose() }
})
