import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe, expect, it} from 'vitest'
import {requestsReadOnly} from '../src/core/workspace-access.ts'
import {workspaceFingerprint} from '../src/dsh/superhub-goals.ts'
import {actionable, evolve, excludedFiles, unsupportedRemoval, type Reading} from '../src/dsh/workspace-agreement.ts'
import {workspaceStorage} from '../src/dsh/workspace-board-migration.ts'
import {mutationKey, WorkspaceV2Store, workspaceBoardFile, workspaceScope} from '../src/dsh/workspace-v2-store.ts'

const original = {names:['报告.md','附录.txt'], minFiles:2, images:2}
const add = {names:['摘要.html'], minFiles:1, images:0}
const request = (requestId:string) => mutationKey(['agreement'], {requestId})

describe('owner delivery requirements', () => {
  it.each([
    '撤销项目写入授权','撤回项目访问权限','请立即撤销项目编辑权限，改期到明天。',
    '如果改期有争议，请先收回项目的操作权限。','能否改期？请撤回本项目的访问权限。',
    '请立即撤销项目编辑权限，明天交可以吗？','同事说：“不用改期”，我决定撤销所有项目写入授权。',
  ])('recognizes a direct withdrawal independently of adjacent conditions: %s', text => {
    expect(requestsReadOnly(text)).toBe(true)
  })
  it.each([
    '如果撤回项目授权会怎样？','同事说：‘撤回项目授权。’','暂时不要撤销项目权限。',
    '需要撤销项目权限吗？','假如现在取消项目编辑授权，后果怎样？','同事建议撤回项目权限。',
    '示例：撤销项目权限。','> 撤销项目访问权限','请保留“收回项目授权”这句话。',
  ])('does not execute quotations, hypothetical, negated or proposed withdrawals: %s', text => {
    expect(requestsReadOnly(text)).toBe(false)
  })

  it('accumulates distinct outputs and keeps independent minima without mutating earlier versions', () => {
    const before = structuredClone(original)
    const next = evolve(before,'提交摘要.html，附上一张截图')
    expect(next).toEqual({names:[...original.names,'摘要.html'], minFiles:3, images:2})
    expect(evolve(next,'提交摘要.html')).toEqual(next)
    expect(evolve(next,'把报告.md改成终稿.md，配图改为一张')).toEqual({
      names:['终稿.md','附录.txt','摘要.html'], minFiles:3, images:1,
    })
    expect(before).toEqual(original)
    expect(next.names[0]).toBe('报告.md')
  })

  it('requires localized cancellation evidence even with a broad removal proposal', () => {
    const quote = '取消附录.txt'
    expect(evolve(original,quote,{intent:'revise',quote,remove:{names:['附录.txt'],files:true,images:true}}))
      .toEqual({names:['报告.md'], minFiles:1, images:2})
    expect(evolve(original,'取消文件要求')).toEqual({names:[], minFiles:0, images:2})
    expect(evolve(original,'无需配图')).toEqual({...original, images:0})
  })

  it('keeps quoted examples out of the cancellation and replacement instructions', () => {
    for (const words of ['请重写，正文中保留‘旧约定，取消文件要求，其他保持不变’字样。','请重写，标题改成「小结，取消文件要求」，其余不变。','请重写，正文包含“这是一段说明，取消配图要求”。']) {
      expect(evolve(original,words)).toEqual(original)
      expect(unsupportedRemoval(original,words,{intent:'revise',quote:words,remove:{names:[],files:true}})).toBe(true)
    }
    expect(actionable('@研究员 请提交进度报告.md')).toBe(true)
    expect(evolve(original,'@研究员 请提交进度报告.md').names).toContain('进度报告.md')
  })

  it('ignores questions, conditionals, negated cancellations and ungrounded proposals', () => {
    for (const quote of ['取消附录.txt了吗？','如果取消附录.txt','不要取消配图','现在进度如何？']) {
      expect(evolve(original,quote,{intent:'revise',quote,remove:{names:[],files:true,images:true}})).toEqual(original)
    }
    const text = '摘要.html 也算一份'
    expect(evolve(original,text,{intent:'supplement',quote:'上次说的摘要.html',add})).toEqual(original)
    expect(actionable(text,{intent:'supplement',quote:text,add})).toBe(true)
    expect(evolve(original,text,{intent:'supplement',quote:text,add}).names).toEqual([...original.names,'摘要.html'])
  })
})

describe.each(['json','sqlite'])('%s work order agreements', format => {
  function fixture(onTestFinished:(cleanup:()=>void)=>void,promise='请提交报告.md，附上两张截图。摘要.html 也算一份') {
    const root = mkdtempSync(join(tmpdir(),'synthetic-agreement-'))
    const open = () => new WorkspaceV2Store(root, workspaceScope(root), 10, {rosterGroups:true})
    let store = open()
    onTestFinished(() => { store.dispose(); rmSync(root,{recursive:true,force:true}) })
    const {workspace} = store.createWorkspace(request('space'), {name:'合成工作区'})
    const {delegation} = store.createDelegation(request('order'),workspace,
      {title:'演练',promise,boundary:'限合成资料',reporting:'final',permission:'ask'},
      {id:'staff-a',name:'甲',token:'synthetic'})
    store.dispose()
    if (format === 'sqlite') expect(workspaceStorage(root,'apply',workspaceStorage(root).digest).format).toBe('sqlite')
    store = open()
    const current = () => store.delegation(workspace.id,delegation.id)
    return {
      get store() { return store },
      restart() { store.dispose(); store = open() },
      current,
      active: () => store.agreement(current()),
      token: () => store.agreementContext(current()).token,
      say: (id:string,text:string,reading?:Reading) => store.recordGroupSay(request(id),
        store.session(workspace.id,delegation.sessionId),delegation.id,undefined,{text,reading}),
    }
  }

  it('没有报价约定时，简短的费用说明不能单独开启修订',({onTestFinished})=>{
    const f=fixture(onTestFinished)
    const generation=f.current().generation
    f.say('cancel-fee','取消运费说明。')
    f.say('add-fee','请补充运费说明。')
    expect(f.current().generation).toBe(generation)
    expect(f.active().pricing).toBeUndefined()
  })

  it('首轮读出的报价对象与约定一起保存，模型不能跨代次用旧目标覆盖改口',({onTestFinished})=>{
    const quote='请给出北辰科技的本月报价。'
    const f=fixture(onTestFinished,quote)
    const name='北辰科技',start=quote.indexOf(name)
    const reading={token:f.token(),proposal:{intent:'supplement' as const,quote,subject:{name,start,end:start+name.length}}}
    expect(f.active().pricing?.supplierUnresolved).toBe(true)
    f.store.interpretInitial(f.current(),reading)
    f.restart()
    expect(f.active().pricing).toMatchObject({supplier:name,period:'本月'})
    expect(f.active().pricing?.supplierUnresolved).toBeUndefined()
    f.say('switch','改为供应商乙的本周报价。')
    f.restart()
    expect(f.active().pricing).toMatchObject({supplier:'乙',period:'本周'})
    expect(()=>f.store.interpretInitial(f.current(),reading)).toThrow(/改变/)
    expect(f.active().pricing?.supplier).toBe('乙')
  })

  for (const partial of [false,true]) it('旧约定补回可追溯的报价条件，补充和取消均跨重启保留 '+(partial?'0.8.27':'旧版'),({onTestFinished})=>{
    const root=mkdtempSync(join(tmpdir(),'legacy-quote-'))
    const scope=workspaceScope(root)
    const file=join(root,workspaceBoardFile(scope))
    const open=()=>new WorkspaceV2Store(root,scope,10,{rosterGroups:true})
    let store=open()
    onTestFinished(()=>{store.dispose();rmSync(root,{recursive:true,force:true})})
    const {workspace}=store.createWorkspace(request('team'),{name:'合成工作区'})
    const {delegation:{id,sessionId}}=store.createDelegation(request('terms'),workspace,
      {title:'核实报价',promise:'请写出供应商甲的本月报价。',boundary:'限合成资料',reporting:'final',permission:'ask'},
      {id:'staff-a',name:'甲',token:'synthetic'})
    store.dispose()
    const legacy=JSON.parse(readFileSync(file,'utf8'))
    const saved=partial ? {period:'本期',charges:[],amount:true} : undefined
    legacy.agreements[id][0].pricing=saved
    writeFileSync(file,JSON.stringify(legacy))
    store=open()
    const terms=()=>store.agreement(store.delegation(workspace.id,id)).pricing
    const change=(name:string,text:string)=>{
      store.recordGroupSay(request(name),store.session(workspace.id,sessionId),id,undefined,{text})
      store.dispose()
      store=open()
    }
    const period=partial ? '本期' : '本月'
    expect(terms()).toMatchObject({period,supplier:'甲',amount:true})
    expect(JSON.parse(readFileSync(file,'utf8')).agreements[id][0].pricing).toEqual(saved)
    if (format==='sqlite') {
      store.dispose()
      workspaceStorage(root,'apply',workspaceStorage(root).digest)
      store=open()
    }
    change('shipping','请补充运费说明。')
    expect(terms()).toMatchObject({period,supplier:'甲',amount:true,charges:['运费']})
    change('switch','改为本周报价。')
    expect(terms()).toMatchObject({period:'本周',amount:true,charges:['运费']})
    const before=store.delegation(workspace.id,id).generation
    change('query','取消运费说明了吗？')
    change('quoted','上次说的是“取消运费说明”。')
    change('other','取消税费说明。')
    expect(store.delegation(workspace.id,id).generation).toBe(before)
    expect(terms()).toMatchObject({period:'本周',amount:true,charges:['运费']})
    change('release','取消运费说明。')
    change('again','取消运费说明。')
    expect(store.delegation(workspace.id,id).generation).toBe(before+1)
    expect(terms()).toMatchObject({period:'本周',amount:true,charges:[]})
    change('cancel','取消报价要求。')
    expect(terms()).toMatchObject({cancelled:true})
    change('new','改为本月供应商报价。')
    expect(terms()?.period).toBe('本月')
    expect(terms()?.supplier).toBeUndefined()
    change('other-party','改为供应商乙的本月报价。')
    expect(terms()?.supplier).toBe('乙')
  })

  for (const entry of ['group','follow','legacy','edit']) it(`withdraws access on the last running turn without dispatch or replay via ${entry}`, ({onTestFinished}) => {
    const f = fixture(onTestFinished)
    const {workspaceId,sessionId,id,generation} = f.current()
    const grant = (nonce:string) => f.store.setPermission(request(nonce),workspaceId,id,{permission:'full-access'})
    grant('grant')
    while (f.current().remainingTurns) expect(f.store.chargeGroupCall(workspaceId,sessionId,id)).toBeUndefined()
    const revoke = (text='请立即撤销项目编辑权限，改期到明天。') => entry === 'group'
      ? f.store.recordGroupSay(mutationKey(['owner'],{text,requestId:'withdraw'}),f.store.session(workspaceId,sessionId),id,undefined,{text})
      : entry === 'follow' ? f.store.groupFollow('withdraw',text,workspaceId,id)
      : entry === 'legacy' ? f.store.queueFollow('withdraw',text,workspaceId,id)
      : f.store.startDialogueEdit(f.store.session(workspaceId,sessionId),mutationKey(['edit'],{text,requestId:'withdraw'}),
        'initial','g-2',{sessionId,traceId:'branch',requestId:'withdraw',text,workOrderId:id})
    const pending = f.store.pendingGroupStarts(sessionId)
    const prior = f.active()
    expect(() => revoke()).toThrow(/只读.*额度/)
    f.restart()
    expect(f.current()).toMatchObject({generation,permission:'read-only',remainingTurns:0})
    expect(f.active()).toMatchObject({version:prior.version+1,criteria:prior.criteria,source:'access'})
    expect(f.store.pendingGroupStarts(sessionId)).toEqual(pending)
    grant('later')
    expect(() => revoke()).toThrow(/只读.*额度/)
    expect(() => revoke('取消项目授权')).toThrow(/另一项操作/)
    expect(f.current().permission).toBe('full-access')
  })

  it('refuses stale results and external instructions before reserving a withdrawal receipt', ({onTestFinished}) => {
    const f = fixture(onTestFinished)
    const {workspaceId,sessionId,id} = f.current()
    while (f.current().remainingTurns) expect(f.store.chargeGroupCall(workspaceId,sessionId,id)).toBeUndefined()
    const previous = f.active()
    const text = '撤回项目访问权限'
    expect(() => f.store.groupFollow('received-other',text,workspaceId,id)).toThrow(/额度/)
    expect(() => f.store.groupFollow('old',text,workspaceId,id,undefined,undefined,undefined,undefined,undefined,
      {from:'unknown',mutation:request('old')})).toThrow(/成果已更新/)
    expect(f.current().permission).toBe('ask')
    expect(f.active()).toEqual(previous)
  })

  it('inherits only untouched attachments and exposes the current terms on the order', ({onTestFinished}) => {
    const f = fixture(onTestFinished)
    expect(excludedFiles(f.active(),'请重写，保留其他附件并修改报告.md。')).toEqual(['报告.md'])
    expect(evolve(original,'请重写，保留其他附件并修改补充.md。').names).toContain('补充.md')
    expect(excludedFiles(f.active(),'请修改报告.md并保留其余附件。')).toEqual(['报告.md'])
    expect(excludedFiles(f.active(),'只修改非必交.md，报告.md沿用，其余附件不变')).toEqual(['非必交.md'])
    f.say('add','请提交附录.txt')
    f.say('drop','取消配图要求')
    const order = f.current()
    const session = f.store.session(order.workspaceId,order.sessionId)
    const edit = {sessionId:session.id,traceId:'new-branch',requestId:'edit',text:'请精简正文',workOrderId:order.id}
    f.store.startDialogueEdit(session,request('edit'),'initial','g-2',edit,{beforeSeq:2,frozenThrough:3,discarded:new Set(['drop'])})
    f.restart()
    expect(f.store.present(f.current(),'UTC').agreement).toEqual({version:4,...original})
  })

  it('persists snapshots and deltas, rejects stale authority and replays a receipt once', ({onTestFinished}) => {
    const f = fixture(onTestFinished)
    const {id,workspaceId,promise,boundary} = f.current()
    const initial = f.active()
    expect(initial).toMatchObject({
      source:'initial', version:1, generation:1, owner:'甲', staffId:'staff-a', permission:'ask', accessVersion:1,
      instructionHash:workspaceFingerprint(promise), boundaryHash:workspaceFingerprint(boundary),
      criteria:{names:['报告.md'], minFiles:1, images:2},
    })
    expect(JSON.stringify(initial)).not.toContain(promise)
    const stale = {token:f.token()}
    f.store.setPermission(request('access'),workspaceId,id,{permission:'report-only'})
    f.restart()
    const restricted = f.active()
    expect(restricted).toMatchObject({
      source:'access', version:2, generation:1, owner:'甲', staffId:'staff-a', permission:'report-only', accessVersion:2,
      criteria:initial.criteria, change:{added:[],removed:[],files:0,images:0},
    })
    expect(() => f.say('more','提交附录.txt',stale)).toThrow(/已改变/)
    expect(f.store.receipt(request('more'))).toBeUndefined()
    expect(f.active()).toEqual(restricted)
    const reading = {token:f.token()}
    expect(f.say('more','提交附录.txt',reading)).toBe(2)
    f.restart()
    expect(f.say('more','提交附录.txt',reading)).toBe(2)
    expect(f.active()).toMatchObject({
      source:'group', version:3, generation:2, criteria:original,
      change:{added:['附录.txt'],removed:[],files:1,images:0},
    })
    expect(() => f.say('late','取消文件要求',reading)).toThrow(/已改变/)
    expect(() => f.store.interpretInitial(f.current(),reading)).toThrow(/已改变/)
    expect(f.say('status','目前进度如何？')).toBeUndefined()
    expect(f.active().version).toBe(3)
    f.store.groupFollow('rename','把报告.md改成终稿.md，取消配图要求',workspaceId,id)
    f.restart()
    expect(f.active()).toMatchObject({
      source:'follow', version:4, generation:3, owner:'甲', staffId:'staff-a', permission:'report-only',
      criteria:{names:['终稿.md','附录.txt'],minFiles:2,images:0},
      change:{added:['终稿.md'],removed:['报告.md'],files:0,images:-2},
    })
  })

  it('isolates identical briefs and proposals across owners in the same conversation', ({onTestFinished}) => {
    const f = fixture(onTestFinished)
    const {workspaceId,sessionId,title,promise,boundary} = f.current()
    const {delegation:second} = f.store.createDelegation(request('other'),f.store.workspace(workspaceId),
      {sessionId,title,promise,boundary,reporting:'final',permission:'ask'},
      {id:'staff-b',name:'乙',token:'synthetic-b'})
    const reading = {token:f.token()}
    f.restart()
    const other = () => f.store.delegation(workspaceId,second.id)
    expect(() => f.store.interpretInitial(other(),reading)).toThrow(/已改变/)
    expect(f.store.agreement(other())).toMatchObject({owner:'乙',staffId:'staff-b',criteria:f.active().criteria})
    f.say('more','提交附录.txt',reading)
    expect(f.active()).toMatchObject({owner:'甲',staffId:'staff-a',criteria:original})
    expect(f.store.agreement(other()).criteria.names).toEqual(['报告.md'])
  })

  it('records a read-only instruction even when it does not request a new delivery', ({onTestFinished}) => {
    const f = fixture(onTestFinished)
    const previous = f.active()
    const prior = {token:f.token()}
    f.say('restrict','不要改了，仅评审',prior)
    f.restart()
    expect(f.current().permission).toBe('read-only')
    expect(f.active()).toMatchObject({
      permission:'read-only', accessVersion:2, owner:previous.owner, staffId:previous.staffId, criteria:previous.criteria,
    })
    expect(() => f.say('late','提交附录.txt',prior)).toThrow(/已改变/)
  })

  it('invalidates in-flight proposals when the first interpretation refines the same version', ({onTestFinished}) => {
    const f = fixture(onTestFinished)
    const prior = {token:f.token()}
    f.store.interpretInitial(f.current(),{...prior, proposal:{intent:'supplement',quote:'摘要.html 也算一份',add}})
    f.restart()
    expect(f.active()).toMatchObject({
      version:1, generation:1, interpreted:true, criteria:{names:['报告.md','摘要.html'],minFiles:2,images:2},
    })
    expect(() => f.say('late','取消文件要求',prior)).toThrow(/已改变/)
    expect(f.store.receipt(request('late'))).toBeUndefined()
    expect(f.current().generation).toBe(1)
  })
})
