import {mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {afterEach, describe, expect, it} from 'vitest'
import {workspaceFingerprint} from '../src/dsh/superhub-goals.ts'
import {databasePath} from '../src/dsh/workspace-board-database.ts'
import {workspaceStorage} from '../src/dsh/workspace-board-migration.ts'
import type {StoredResult} from '../src/dsh/workspace-notices.ts'
import {planKey} from '../src/dsh/workspace-plan-budget.ts'
import {receiveWait} from '../src/dsh/workspace-wait.ts'
import {mutationKey, WorkspaceV2Store, workspaceBoardFile, workspaceScope} from '../src/dsh/workspace-v2-store.ts'

const cleanup: (()=>void)[] = []
afterEach(() => { for (const release of cleanup.splice(0).reverse()) release() })
const request = (requestId:string) => mutationKey(['plan-store'],{requestId})

function fixture(sqlite:boolean, turns=6, reporting='final') {
  const root = mkdtempSync(join(tmpdir(),'synthetic-plan-'))
  cleanup.push(() => rmSync(root,{recursive:true,force:true}))
  const scope = workspaceScope(root), file = join(root,workspaceBoardFile(scope))
  const open = () => new WorkspaceV2Store(root,scope,turns,{rosterGroups:true})
  let store = open()
  cleanup.push(() => store.dispose())
  const {workspace} = store.createWorkspace(request('team'),{name:'合成测试'})
  const {delegation:initial} = store.createDelegation(request('new'),workspace,
    {planFirst:true,title:'比较方案',reporting,permission:'ask'})
  const {workspaceId,sessionId,id:orderId} = initial
  store.dispose()
  if (sqlite) workspaceStorage(root,'apply',workspaceStorage(root).digest)
  store = open()
  const current = () => store.delegation(workspaceId,orderId)
  const key = (step:string,version=1,attempt=1) => planKey({order:orderId,version,step,attempt,
    input:'synthetic',kind:'work',member:'researcher',reserve:{turns:1}})
  const claim = (id:string,call:string) => store.chargeGroupCall(workspaceId,sessionId,orderId,undefined,call,id)
  const claimed = (id:string,call:string) => store.planClaimed(workspaceId,sessionId,orderId,id,call)
  const result = (text:string):StoredResult => {
    const generation = current().generation
    return {workspaceId,sessionId,orderId,id:workspaceFingerprint([scope,sessionId,orderId,generation,'final']),
      kind:'report',title:'工单回报',messageId:'g-'+generation,at:new Date().toISOString(),read:false,
      requestId:'checkpoint:'+generation+':final',version:workspaceFingerprint([text,[]]),text,attachments:[]}
  }
  const partial = (version:number):StoredResult => ({
    ...result('技术资料已齐，产品资料待核对。'), kind:'partial', title:'阶段回报', messageId:'g-'+(100+version),
    id:workspaceFingerprint([scope,sessionId,orderId,current().generation,'plan-'+version]),
    requestId:'checkpoint:'+current().generation+':plan-'+version,
  })
  return {workspace,workspaceId,sessionId,orderId,current,key,claim,claimed,result,partial,file,get store(){return store},
    restart(){store.dispose(); store=open()}}
}

describe.each([false,true])('计划工单认领和交付（SQLite %s）', sqlite => {
  it('个人记忆标记阻止跨成员派发和已认领步骤的发布，重启后保留原有来源', () => {
    const f = fixture(sqlite), key = f.key('summary')
    const refs = [{factId:'private-source',revision:3}]
    expect(f.claim(key,'old')).toBeUndefined()
    f.store.addOrderMemory(f.orderId,refs)
    f.restart()
    const reason = f.store.planDependency(f.current()).blocked
    expect(reason).toContain('个人记忆')
    expect(reason).not.toContain('private-source')
    expect(f.claim(f.key('work1'),'new')).toBe(reason)
    expect(f.store.publishPlanResult(f.result('不可转交。'),key,'old',f.current().generation)).toBe(false)
    expect(f.current().remainingTurns).toBe(5)
    expect(f.store.orderMemoryRefs(f.orderId)).toEqual(refs)
  })

  it('到件并由原负责人接手后才能重新分工，旧版回报不能越过等待条件', () => {
    const f = fixture(sqlite), generation = f.current().generation
    const fresh = f.key('work1',2), summary = f.key('summary'), result = f.result('报价 300 元。')
    const save = (id:string,change:Parameters<WorkspaceV2Store['saveFollowup']>[4]) =>
      f.store.saveFollowup(f.workspaceId,f.orderId,generation,request(id),change)
    const source = {kind:'session' as const,sessionId:f.sessionId,traceId:'initial',messageId:'m',author:'我',at:new Date().toISOString()}
    const dependency = () => f.store.planDependency(f.current())
    expect(dependency()).toEqual({})
    expect(f.claim(summary,'old')).toBeUndefined()
    save('track',state => {
      state.commitments.push({kind:'theirs',id:'co',quote:'供应商答应提供报价。',person:'供应商',source,recordedAt:source.at,
        condition:{grant:'manual',item:'报价',material:'报价',history:[],
          tracking:{version:1,traceId:'initial',owner:'接口人',checkAt:'2030-01-01T09:00:00Z',zone:'UTC'}}})
      return undefined
    })
    const waiting = dependency()
    expect(waiting.blocked).toContain('尚未收到')
    expect(f.claim(fresh,'new')).toBeTruthy()
    expect(f.store.publishPlanResult(result,summary,'old',generation)).toBe(false)
    save('receive',(state,order) => {
      receiveWait(order,state.commitments[0]!,source,'供应商报价 300 元。',source.at)
      return undefined
    })
    const arrival = f.store.followupState(f.workspaceId,f.orderId).commitments[0]!.condition!.tracking!.arrival!
    expect(dependency().blocked).toContain('接手')
    expect(f.claim(fresh,'new')).toBeTruthy()
    expect(f.store.isWaitHandoff(f.orderId,arrival.requestId)).toBe(false)
    f.store.groupFollow(arrival.action,'已收到报价',f.workspaceId,f.orderId,'继续核实报价',undefined,'final')
    f.store.groupStartPosted(arrival.requestId)
    expect(f.store.isWaitHandoff(f.orderId,'other')).toBe(false)
    expect(f.store.isWaitHandoff(f.orderId,arrival.requestId)).toBe(true)
    const pickup = () => f.store.chargeGroupCall(f.workspaceId,f.sessionId,f.orderId,arrival.requestId,'pickup')
    expect(pickup()).toBeUndefined()
    expect(f.store.isWaitHandoff(f.orderId,arrival.requestId)).toBe(false)
    f.store.acceptHandoff(f.orderId,arrival.requestId,'wrong','研究员')
    f.restart()
    expect(f.claim(fresh,'new')).toBeTruthy()
    expect(pickup()).toBeTruthy()
    expect(f.current().remainingTurns).toBe(4)
    f.store.acceptHandoff(f.orderId,arrival.requestId,'pickup','研究员')
    f.restart()
    expect(dependency().blocked).toBeUndefined()
    expect(dependency().token).toBeTruthy()
    expect(dependency().token).not.toBe(waiting.token)
    expect(f.store.publishPlanResult(result,summary,'old',generation)).toBe(false)
    expect(f.claim(fresh,'new')).toBeUndefined()
  })

  it('仅明确选择先分工的群工单延后首次派发，沿用原工单和汇报约定', () => {
    const f = fixture(sqlite)
    expect(f.current()).toMatchObject({status:'waiting',reason:'等待主人确认分工与预算',remainingTurns:6,reporting:'final'})
    expect(f.store.pendingGroupStarts()).toHaveLength(0)
    const member = {id:'staff',name:'研究员',token:'synthetic'}
    const plain = {title:'另一单',reporting:'final'}
    expect(() => f.store.createDelegation(request('invalid'),f.workspace,{...plain,planFirst:true},member)).toThrow('未点名')
    expect(() => f.store.createDelegation(request('wrong-type'),f.workspace,{...plain,planFirst:'true'})).toThrow('确认分工')
    const a = f.store.createDelegation(request('ordinary'),f.workspace,plain).delegation
    const b = f.store.createDelegation(request('named'),f.workspace,{...plain,planFirst:false},member).delegation
    f.restart()
    expect(f.store.pendingGroupStarts().map(row=>[row.orderId,row.staffId])).toEqual([[a.id,undefined],[b.id,'staff']])
  })

  it('同一计划尝试和调用只认领一次，换步骤、跨群、旧请求和重启重放均不多扣', () => {
    const f = fixture(sqlite), key = f.key('work1'), retry = f.key('work1',1,2)
    const call = 'sensitive-call-id'
    expect(f.claimed(key,call)).toBe(false)
    expect(f.claim(key,call)).toBeUndefined()
    expect(f.claimed(key,call)).toBe(true)
    expect(f.claim(key,call)).toBeTruthy()
    f.restart()
    expect(f.claimed(key,call)).toBe(true)
    expect(f.claimed(key,'another')).toBe(false)
    expect(f.claimed(retry,call)).toBe(false)
    expect(f.store.planClaimed(f.workspaceId,'wrong',f.orderId,key,call)).toBe(false)
    expect(f.claim(key,'another')).toBeTruthy()
    expect(f.claim(retry,call)).toBeTruthy()
    expect(f.claim(key.replace('plan:[','plan:[ '),'another')).toBeTruthy()
    expect(f.claim(key.replace(f.orderId,'wrong-order'),'another')).toBeTruthy()
    expect(f.claim('plan:{','another')).toBeTruthy()
    expect(f.claim(retry,'')).toBeTruthy()
    expect(f.current().remainingTurns).toBe(5)
    expect(f.claim(retry,'another')).toBeUndefined()
    expect(f.current().remainingTurns).toBe(4)
    expect(JSON.stringify(f.store.view(f.workspaceId))).not.toMatch(/sensitive-call-id|plan-claim-|plan-call-/)
  })

  it('两支争最后一份额度只扣一次，最后一支仍能交付', () => {
    const f = fixture(sqlite,1)
    expect(f.claim(f.key('summary'),'s')).toBeUndefined()
    expect(f.claim(f.key('other'),'o')).toContain('用完')
    f.restart()
    expect(f.current().remainingTurns).toBe(0)
    expect(f.claimed(f.key('other'),'o')).toBe(false)
    expect(f.store.publishPlanResult(f.result('建议试用甲。'),f.key('summary'),'s',1)).toBe(true)
  })

  it('写入失败时同时回滚回合与认领，重启后可按原键继续', () => {
    const f = fixture(sqlite)
    const path = databasePath(f.file,JSON.parse(readFileSync(f.file,'utf8')))
    const db = path && new DatabaseSync(path)
    if (db) {
      db.exec(`CREATE TRIGGER fail BEFORE INSERT ON records WHEN NEW.key LIKE 'plan-call-%'
        BEGIN SELECT RAISE(ABORT, 'injected'); END;`)
    } else {
      renameSync(f.file,f.file+'.saved')
      mkdirSync(f.file)
    }
    try {
      expect(() => f.claim(f.key('work1'),'c1')).toThrow('无法保存')
      expect(f.claimed(f.key('work1'),'c1')).toBe(false)
      expect(f.current().remainingTurns).toBe(6)
    } finally {
      if (db) { db.exec('DROP TRIGGER fail'); db.close() }
      else { rmdirSync(f.file); renameSync(f.file+'.saved',f.file) }
    }
    f.restart()
    expect(f.current().remainingTurns).toBe(6)
    expect(f.claimed(f.key('work1'),'c1')).toBe(false)
    expect(f.claim(f.key('work1'),'c1')).toBeUndefined()
    expect(f.current().remainingTurns).toBe(5)
  })

  it('旧会话或撤权后的汇总不能发布，暂停和结单不接收迟到状态', () => {
    const f = fixture(sqlite), id = f.key('summary')
    expect(f.claim(id,'s')).toBeUndefined()
    const publish = () => f.store.publishPlanResult(f.result('建议试用甲。'),id,'s',1)
    f.store.setSessionClosed(request('close-session'),f.workspaceId,f.sessionId,true)
    expect(f.claim(f.key('another'),'x')).toBeTruthy()
    expect(publish()).toBe(false)
    f.store.setSessionClosed(request('reopen-session'),f.workspaceId,f.sessionId,false)
    expect(publish()).toBe(false)
    const revised = f.key('summary',2)
    expect(f.claim(revised,'s2')).toBeUndefined()
    f.store.setPermission(request('revoke'),f.workspaceId,f.orderId,{permission:'read-only'})
    expect(f.store.publishPlanResult(f.result('建议试用乙。'),revised,'s2',1)).toBe(false)
    f.store.planWaiting(f.workspaceId,f.orderId,'确认是否缩小范围')
    expect(f.current().reason).toBe('确认是否缩小范围')
    for (const action of ['pause','cancel']) {
      f.store.act(request(action),f.workspaceId,f.orderId,{action},new Date())
      const prior = structuredClone(f.current())
      f.store.planWaiting(f.workspaceId,f.orderId,'不应生效')
      expect(f.current()).toEqual(prior)
      expect(f.claim(f.key('later'),'new')).toBeTruthy()
    }
    f.restart()
    expect(f.store.resultNotices()).toEqual([])
  })

  it.each(['milestone','final'])('没有逐项授权不能提前发布计划片段（%s）', reporting => {
    const f = fixture(sqlite,6,reporting)
    const key = f.key('work1')
    expect(f.claim(key,'work')).toBeUndefined()
    expect(f.store.publishPlanPartial(f.partial(1),key,'work',1)).toBe(false)
    expect(f.store.resultNotices()).toEqual([])
  })

  it('逐项汇报只用当轮有效研究，跨版复用保留已读和缺口，不占终稿版本或替代收单', () => {
    const f = fixture(sqlite,6,'each')
    const key = f.key('work1'), summary = f.key('summary',2), first = f.partial(1)
    const publish = (row:StoredResult) => f.store.publishPlanPartial(row,key,'work',f.current().generation)
    expect(publish(first)).toBe(false)
    expect(f.claim(key,'work')).toBeUndefined()
    expect(f.claim(summary,'sum')).toBeUndefined()
    expect(f.store.publishPlanPartial(f.partial(2),summary,'sum',1)).toBe(false)
    expect(f.store.publishPlanPartial(first,key,'other',1)).toBe(false)
    expect(f.store.publishPlanResult(first,key,'work',1)).toBe(false)
    expect(publish({...first,traceId:'earlier'})).toBe(false)
    expect(publish({...first,requestId:'checkpoint:1:plan-2'})).toBe(false)
    expect(publish({...first,delivery:1})).toBe(false)
    expect(publish({...first,text:'改写'})).toBe(false)
    f.store.planWaiting(f.workspaceId,f.orderId,'需要产品资料')
    const before = structuredClone(f.current())
    expect(publish(first)).toBe(true)
    f.store.readResult(first.id,request('partial-seen'))
    f.restart()
    expect(publish(first)).toBe(true)
    expect(publish({...first,messageId:'g-200'})).toBe(false)
    expect(publish(f.partial(2))).toBe(true)
    expect(f.current()).toEqual(before)
    expect(f.store.agreementContext(f.current()).published).toBe(false)
    expect(f.store.publishPlanResult(f.result('建议试用甲。'),summary,'sum',1)).toBe(true)
    expect(publish(f.partial(3))).toBe(false)
    f.restart()
    const notices = f.store.resultNotices()
    expect(notices).toMatchObject([{kind:'partial',read:true},{kind:'partial',read:false},{kind:'report',delivery:1}])
    expect(notices.every(n => !n.supersededBy && !n.previous)).toBe(true)
    expect(f.current()).toMatchObject({status:'waiting',reason:'交付材料已核对，待主人收单'})
    f.store.recordGroupSay(request('edit'),f.store.session(f.workspaceId,f.sessionId),f.orderId,undefined,{text:'请重新修订并再次提交。'})
    expect(f.current().generation).toBe(2)
    expect(publish(f.partial(3))).toBe(false)
    const next = f.key('work2',4)
    expect(f.claim(next,'w2')).toBeUndefined()
    expect(f.store.publishPlanPartial(f.partial(3),next,'w2',2)).toBe(false)
    expect(f.store.publishPlanPartial(f.partial(4),next,'w2',2)).toBe(true)
    expect(f.store.resultNotices()[2]?.supersededBy).toBeUndefined()
  })

  it('只发布当前代次已认领的终稿，重放保留已读和历史，下一代修订另成一版', () => {
    const f = fixture(sqlite), id = f.key('summary')
    const first = f.result('建议试用甲。')
    const publish = (result:StoredResult=first) => f.store.publishPlanResult(result,id,'s',1)
    expect(publish()).toBe(false)
    expect(f.claim(id,'s')).toBeUndefined()
    expect(publish({...first,text:'改写'})).toBe(false)
    expect(publish({...first,traceId:'other'})).toBe(false)
    expect(publish({...first,incomplete:true})).toBe(false)
    expect(publish({...first,requestId:'checkpoint:2:final'})).toBe(false)
    expect(publish()).toBe(true)
    f.store.readResult(first.id, request('seen'))
    f.restart()
    expect(publish()).toBe(true)
    expect(publish(f.result('另一稿。'))).toBe(false)
    expect(f.claim(f.key('other',2),'new')).toContain('已交付')
    expect(f.current().remainingTurns).toBe(5)
    f.store.planWaiting(f.workspaceId,f.orderId,'过期通知')
    expect(f.current().reason).toContain('待主人收单')
    expect(f.store.resultNotices()).toMatchObject([{id:first.id,delivery:1,read:true,agreementVersion:1}])
    f.store.recordGroupSay(request('edit'),f.store.session(f.workspaceId,f.sessionId),f.orderId,undefined,{text:'请重新修订并再次提交。'})
    expect(f.current().generation).toBe(2)
    expect(publish()).toBe(false)
    const second = f.result('更新后建议试用乙。')
    expect(f.store.publishPlanResult(second,id,'s',2)).toBe(false)
    const revised = f.key('summary',2)
    expect(f.claim(revised,'s2')).toBeUndefined()
    expect(f.store.publishPlanResult(second,revised,'s2',2)).toBe(true)
    f.restart()
    expect(f.store.resultNotices()).toMatchObject([
      {id:first.id,delivery:1,read:true,supersededBy:second.id,text:first.text},
      {id:second.id,delivery:2,read:false,previous:first.id,text:second.text,agreementVersion:2},
    ])
  })
})
