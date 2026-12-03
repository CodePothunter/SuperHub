import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkspaceStaffStore } from '../src/dsh/workspace-staff-store.ts'
import { workspaceFingerprint } from '../src/dsh/superhub-goals.ts'
import { renderExperience, type ExperienceEvidence } from '../src/core/workspace-experience.ts'

const roots: string[] = []
afterEach(()=>{ for (const directory of roots.splice(0)) rmSync(directory,{recursive:true,force:true}) })
function setup() {
  const root = mkdtempSync(join(tmpdir(),'chief-staff-'))
  roots.push(root)
  let now = '2026-11-20T13:00:00Z'
  const open = (scope='my-brain') => new WorkspaceStaffStore(root,scope,()=>[{id:'researcher',name:'研究员',brief:'访谈和验证'}],
    id=>{ if (id !== 'alpha' && id !== 'beta') throw new Error('工作区不存在') },()=>new Date(now))
  const store = open()
  const apply = (workspaceId: string | undefined, action: string, body: Record<string,unknown>={}) =>
    store.apply(workspaceId,{action,staffId:'researcher',requestId:randomUUID(),...body})
  const ctx = (workspaceId: string) => store.context(workspaceId,'researcher')
  apply('alpha','join',{duty:'整理甲的访谈'})
  apply('beta','join',{duty:'研究产品'})
  return {root,open,store,apply,ctx,at:(when:string)=>{ now=when }}
}

describe('幕僚与工作区的经验',()=>{
  it('依来源记下、按指定版本共享并核对重置后的原始证据与重试',()=>{
    const f = setup()
    const original = {action:'learn',staffId:'researcher',text:'客户甲姓名及其全部访谈原文',orderId:'ticket-A',requestId:'learn-once'}
    const memory = f.store.apply('alpha',original).memories[0]!
    expect(f.ctx('alpha').memories).toEqual([{id:memory.id,text:original.text}])
    expect(f.store.view('beta').memories).toEqual([])
    expect(()=>f.apply('beta','accept',{memoryId:memory.id})).toThrow('此处没有')
    const shared = f.apply('alpha','share',{memoryId:memory.id,sourceVersion:1,targetWorkspaceId:'beta',text:'首屏按钮容易混淆'}).shares[0]!
    const before = f.ctx('beta')
    expect(before.memories).toEqual([{id:shared.id,text:'首屏按钮容易混淆',shared:true}])
    expect(()=>f.apply('beta','learn',{text:'来自共享内容的新推论',proposed:true})).toThrow('跨区共享')
    expect(JSON.stringify(f.store.view('beta'))).not.toContain('ticket-A')
    f.store.markUsed(before,'ticket-B')
    expect(f.store.view().memories[0]?.lastUsed?.orderId).toBe('ticket-B')
    expect(f.store.view('alpha').memories[0]?.lastUsed).toBeUndefined()
    f.apply('beta','learn',{text:'独立研发经验'})
    const impact = f.store.impact('researcher','alpha')
    expect(impact).toMatchObject({memories:1,shares:1})
    expect(impact.workspaceIds.sort()).toEqual(['alpha','beta'])
    f.apply('alpha','reset',{confirmation:impact.token})
    expect(()=>f.store.assertCurrent(before)).toThrow()
    expect(f.store.apply('alpha',original).memories).toEqual([])
    const reopened = f.open()
    expect(reopened.context('beta','researcher').memories.map(x=>x.text)).toEqual(['独立研发经验'])
    const persisted=readFileSync(join(f.root,'ops','superhub-staff',workspaceFingerprint('my-brain')+'.json'),'utf8')
    expect(persisted).not.toContain(original.text)
    expect(persisted).not.toContain('首屏按钮容易混淆')
    f.apply(undefined,'reset',{confirmation:reopened.impact('researcher').token})
    expect(reopened.context('beta','researcher').memories).toEqual([])
    expect(reopened.view('beta').members[0]?.memberships).toEqual([{workspaceId:'beta',duty:'研究产品'}])
  })

  it('可撤销、有期限的共享仅供选中的接收幕僚，修订后旧授权作废',()=>{
    const f = setup()
    const peer = f.apply('beta','create',{name:'研究员',brief:'独立角色'}).members.find(m=>m.homeWorkspaceId)!
    expect(()=>f.apply('alpha','join',{staffId:peer.id})).toThrow()
    const memoryId = f.apply('alpha','learn',{text:'客户内部访谈笔记'}).memories[0]!.id
    const grant = (sourceVersion=1) => f.apply('alpha','share',{memoryId,sourceVersion,targetWorkspaceId:'beta',targetStaffId:peer.id,text:'被允许的一句',expiresAt:'2026-11-22T00:00:00Z'}).shares[0]!
    const first = grant()
    expect(f.ctx('beta').memories).toEqual([])
    const shared = f.store.context('beta',peer.id)
    expect(shared.memories.map(x=>x.text)).toEqual(['被允许的一句'])
    f.apply('alpha','revoke',{shareId:first.id})
    expect(()=>f.store.assertCurrent(shared)).toThrow()
    grant()
    f.apply('alpha','revise',{memoryId,text:'新调查的结论'})
    expect(f.store.context('beta',peer.id).memories).toEqual([])
    expect(()=>grant()).toThrow('来源经验已变化')
    grant(2)
    const valid = f.store.context('beta',peer.id)
    f.at('2026-11-22T00:00:00Z')
    expect(()=>f.store.assertCurrent(valid)).toThrow()
    expect(f.store.view('beta').received).toEqual([])
    expect(()=>f.store.context('alpha',peer.id)).toThrow()
  })

  it('请求与脑隔离、重复提交与旧确认均保持一致',()=>{
    const f = setup()
    const global = {action:'create',name:'研究员',brief:'协调访谈',requestId:'create'}
    const first=f.store.apply(undefined,global)
    expect(f.open().apply(undefined,global)).toEqual(first)
    expect(()=>f.store.apply(undefined,{...global,name:'改名'})).toThrow('已用于')
    const oldImpact=f.store.impact('researcher','alpha')
    f.apply('alpha','learn',{text:'今天的新经验'})
    expect(()=>f.apply('alpha','reset',{confirmation:oldImpact.token})).toThrow('重新查看')
    f.apply(undefined,'learn',{text:'本人明确要求所有项目遵循的准则'})
    expect(f.ctx('beta').memories.map(x=>x.text)).toEqual(['本人明确要求所有项目遵循的准则'])
    expect(f.open('other-brain').view().memories).toEqual([])
    const former = f.ctx('alpha')
    f.apply('alpha','leave')
    expect(()=>f.store.assertCurrent(former)).toThrow()
    f.apply('alpha','join',{duty:former.duty})
    expect(()=>f.store.assertCurrent(former)).toThrow()
  })

  it('旧提议不改变会话上下文且不能再采纳；派生经验可复用，纠正依据时会撤回派生经验及其共享',()=>{
    const f = setup()
    const base = f.apply('alpha','learn',{text:'原调查结论'}).memories[0]!
    const before = f.ctx('alpha')
    f.apply('alpha','learn',{text:'依据调查得出的做法',proposed:true,witnessedToken:before.token})
    const proposal = f.store.experienceMemories('alpha').find(m=>m.status==='proposed')!
    expect(f.store.view('alpha').memories.map(m=>m.id)).toEqual([base.id])
    expect(f.ctx('alpha').token).toBe(before.token)
    expect(()=>f.apply('alpha','accept',{memoryId:proposal.id})).toThrow(expect.objectContaining({status:410,message:'待采纳经验已停用。要记住什么，直接告诉接口人。'}))
    expect(f.store.experienceMemories('alpha').find(m=>m.id===proposal.id)).toMatchObject({status:'proposed',version:1})
    expect(f.ctx('alpha').token).toBe(before.token)
    f.store.applyExperienceBatch('alpha',{id:'derived',changes:[{action:'learn',staffId:'researcher',text:'依据调查得出的做法',
      reason:'调查结论支持这样做',dependencies:[{id:base.id,version:base.version}]}]})
    const derived = f.store.experienceMemories('alpha').find(m=>m.status==='active' && m.text==='依据调查得出的做法')!
    const granted = f.apply('alpha','share',{memoryId:derived.id,sourceVersion:1,targetWorkspaceId:'beta',text:'只带走做法'}).shares[0]!
    expect(f.ctx('beta').memories[0]?.id).toBe(granted.id)
    f.apply('alpha','revise',{memoryId:base.id,text:'新调查改变了结论'})
    expect(f.store.view('alpha').memories.map(m=>m.text)).toEqual(['新调查改变了结论'])
    expect(f.ctx('beta').memories).toEqual([])
    expect(()=>f.apply('alpha','learn',{text:'过期结果',proposed:true,witnessedToken:before.token})).toThrow('来源已变化')
  })

  it('整理改写来源经验不会连带停用主人确认的派生经验；主人更正来源仍会撤回',()=>{
    const f = setup()
    const batch = (id: string, changes: Record<string,unknown>[]) => f.store.applyExperienceBatch('alpha',{id,changes})
    batch('learn-a',[{action:'learn',audience:'shared',text:'登录缺陷先按账号类型复测',reason:'两次交付都按账号类型复测后定位',actor:'system'}])
    const source = f.store.experienceMemories('alpha').find(m=>m.text==='登录缺陷先按账号类型复测')!
    f.store.apply('alpha',{action:'learn',audience:'shared',text:'复测登录缺陷时保留各账号类型的失败截图',
      dependencies:[{id:source.id,version:source.version}],requestId:randomUUID()})
    const derived = f.store.experienceMemories('alpha').find(m=>m.text.startsWith('复测登录缺陷时保留'))!
    batch('revise-a',[{action:'revise',audience:'shared',memoryId:source.id,version:source.version,
      text:'登录缺陷先按账号类型和登录方式复测',reason:'新交付表明登录方式也会影响结果',actor:'system'}])
    const kept = f.store.experienceMemories('alpha').find(m=>m.id===derived.id)!
    expect(kept).toMatchObject({status:'active',maintenance:{actor:'manual'}})
    expect(f.store.selectExperience({workspaceId:'alpha',task:'复测登录缺陷，保留失败截图'}).entries.map(m=>m.id)).toContain(derived.id)
    const current = f.store.experienceMemories('alpha').find(m=>m.id===source.id)!
    f.store.apply('alpha',{action:'revise',audience:'shared',memoryId:source.id,version:current.version,text:'登录缺陷改由服务端日志定位',requestId:randomUUID()})
    expect(f.store.experienceMemories('alpha').find(m=>m.id===derived.id)).toMatchObject({status:'retired',maintenance:{action:'expire'}})
  })

  it('已接管名册的原角色退休后不能借旧授权工作，恢复角色要重新加入',()=>{
    const f = setup()
    const retired = new WorkspaceStaffStore(f.root,'my-brain',()=>[],()=>true)
    const former = f.ctx('alpha')
    expect(retired.view('alpha').members).toEqual([])
    expect(()=>retired.assertCurrent(former)).toThrow()
    expect(f.store.view('alpha').available).toEqual([{id:'researcher',name:'研究员'}])
    expect(()=>f.store.assertCurrent(former)).toThrow()
  })
})

describe('已归档工作区的幕僚',()=>{
  it('已归档区不收任何幕僚改动、不能加入或接收共享；全局与其他区照常；恢复后照旧',()=>{
    const f = setup()
    const archived = new Set<string>()
    const store = new WorkspaceStaffStore(f.root,'my-brain',()=>[{id:'researcher',name:'研究员',brief:'访谈和验证'}],
      id=>{ if (id !== 'alpha' && id !== 'beta') throw new Error('工作区不存在') },()=>new Date('2026-11-24T09:00:00Z'),id=>archived.has(id))
    const apply = (workspaceId: string | undefined, action: string, body: Record<string,unknown>={}) =>
      store.apply(workspaceId,{action,staffId:'researcher',requestId:randomUUID(),...body})
    const memory = apply('alpha','learn',{text:'先访谈再出结论'}).memories[0]!
    archived.add('beta')
    const before = store.view('beta')
    expect(()=>apply('beta','join',{duty:'换一份职责'})).toThrow('工作区已归档，请先恢复')
    expect(()=>apply('beta','learn',{text:'不该记下'})).toThrow('工作区已归档，请先恢复')
    expect(()=>store.apply('beta',{action:'create',name:'竞品观察员',brief:'盯竞品动态并每周汇总',requestId:randomUUID()})).toThrow('工作区已归档，请先恢复')
    expect(()=>apply('alpha','share',{memoryId:memory.id,sourceVersion:1,targetWorkspaceId:'beta',text:'带走做法'})).toThrow('工作区已归档，请先恢复')
    expect(store.view('beta')).toEqual(before)
    expect(apply(undefined,'learn',{text:'全局经验照常'}).memories.some(m=>m.text==='全局经验照常')).toBe(true)
    archived.delete('beta')
    expect(apply('beta','learn',{text:'恢复后可以记'}).memories.some(m=>m.text==='恢复后可以记')).toBe(true)
  })

  it('专属幕僚可只给头像造型（配色照常推荐），接口人建的同名专属幕僚被拒绝且重放不重复',()=>{
    const f = setup()
    const created = f.store.apply('alpha',{action:'create',name:'竞品观察员',brief:'盯竞品动态并每周汇总',portraitShape:'lighthouse',uniqueName:true,requestId:'liaison-1'})
    const member = created.members.find(m=>m.name==='竞品观察员')!
    expect(member).toMatchObject({homeWorkspaceId:'alpha',defaultPortrait:{shape:'lighthouse',color:expect.any(String)},memberships:[{workspaceId:'alpha',duty:''}]})
    expect(f.store.apply('alpha',{action:'create',name:'竞品观察员',brief:'盯竞品动态并每周汇总',portraitShape:'lighthouse',uniqueName:true,requestId:'liaison-1'})
      .members.filter(m=>m.name==='竞品观察员')).toHaveLength(1)
    expect(()=>f.store.apply('alpha',{action:'create',name:'竞品观察员',brief:'另一份职责描述写得足够长',uniqueName:true,requestId:'liaison-2'})).toThrow('本工作区已有专属幕僚「竞品观察员」')
    expect(()=>f.store.apply('alpha',{action:'create',name:'画师',brief:'画图',portraitShape:'plane',requestId:'liaison-3'})).toThrow('头像造型')
    expect(f.store.view().members.some(m=>m.name==='竞品观察员' && !m.homeWorkspaceId)).toBe(false)
  })
})

it('matches a legacy Chinese topic split into single characters only inside its authorized workspace', () => {
  const f = setup()
  const stored = f.apply('alpha','learn',{text:'访谈结束复述约定。甲的虚构访谈对象。'}).memories[0]!
  expect(f.store.selectExperience({workspaceId:'alpha',staffId:'researcher',task:'核对访谈方法'}).entries.map(row=>row.id))
    .toContain(stored.id)
  expect(f.store.selectExperience({workspaceId:'alpha',staffId:'researcher',task:'整理公司财报'}).entries).toEqual([])
  expect(f.store.selectExperience({workspaceId:'beta',task:'核对访谈方法'}).entries).toEqual([])
})

describe('共享智能体经验',()=>{
  it('升级旧经验为具名专属，并按来源区、接收身份和任务适用性选取',()=>{
    const f = setup()
    const path = join(f.root,'ops','superhub-staff',workspaceFingerprint('my-brain')+'.json')
    const legacy = JSON.parse(readFileSync(path,'utf8')) as Record<string,unknown>
    const old = {id:'old-experience',staffId:'researcher',workspaceId:'alpha',text:'缺陷修复检查同类调用路径',
      status:'active',version:3,at:'2026-11-19T13:00:00Z'}
    writeFileSync(path,JSON.stringify({...legacy,schema:1,memories:[old]}))
    const request = {task:'处理登录缺陷',taskTypes:['缺陷修复']}
    expect(f.store.selectExperience({...request,workspaceId:'alpha'}).entries).toEqual([])
    expect(f.store.selectExperience({...request,workspaceId:'alpha',staffId:'researcher'}).entries)
      .toEqual([expect.objectContaining({id:old.id,version:3})])
    expect(f.store.selectExperience({...request,workspaceId:'beta',staffId:'researcher'}).entries).toEqual([])
    expect(f.open().experienceMemories('alpha')[0]).toMatchObject({audience:'staff',...old})
    const common = (workspaceId: string | undefined, text: string, taskTypes: string[]) => f.store.apply(workspaceId,
      {action:'learn',audience:'shared',requestId:randomUUID(),text,taskTypes})
    common(undefined,'提交版本前保存测试回执',['缺陷修复'])
    common('alpha','甲区登录缺陷需要覆盖旧账号',['缺陷修复'])
    common('beta','乙区内部登录方案',['缺陷修复'])
    common('alpha','研读采购报价',['采购'])
    const alpha = f.store.selectExperience({...request,workspaceId:'alpha'})
    expect(alpha.entries.map(x=>x.text)).toEqual(['甲区登录缺陷需要覆盖旧账号','提交版本前保存测试回执'])
    expect(alpha.authorized).toHaveLength(3)
    const beta = f.open().selectExperience({...request,workspaceId:'beta'})
    expect(beta.entries.map(x=>x.text)).toEqual(['乙区内部登录方案','提交版本前保存测试回执'])
    const delegated = f.store.selectExperience({...request,workspaceId:'alpha',delegated:[{id:old.id,version:3}]})
    expect(delegated.entries.some(ref=>ref.id===old.id)).toBe(true)
    expect(f.store.selectExperience({...request,workspaceId:'beta',delegated:[{id:old.id,version:3}]}).authorized)
      .not.toContainEqual({id:old.id,version:3})
    expect(f.store.selectExperience({workspaceId:'alpha',task:'编排行政日历'}).entries).toEqual([])
    expect(renderExperience({...alpha,behavior:'共同偏好'})).toMatch(/^共同偏好\n\n/)
  })

  it('只分享批准文字，限制用途并将派生权限绑到共享版本',()=>{
    const f = setup()
    const input = {action:'learn',audience:'shared',requestId:'source',text:'访谈含内部名字张三与联系方式',
      evidence:[{id:'message-a',kind:'owner',workspaceId:'alpha',quote:'甲区私密原话'}]}
    const source = f.store.apply('alpha',input).sharedExperiences![0]!
    const shared = f.store.apply('alpha',{action:'share',audience:'shared',requestId:'share',memoryId:source.id,
      sourceVersion:source.version,targetAudience:'shared',targetWorkspaceId:'beta',text:'续约前安排访谈',
      purpose:'客户续约',expiresAt:'2026-11-22T00:00:00Z'}).shares[0]!
    expect(f.store.selectExperience({workspaceId:'beta',task:'客户投诉'}).authorized).toEqual([])
    expect(f.store.selectExperience({workspaceId:'beta',task:'客户投诉',domains:['客户续约'],taskTypes:['客户续约']}).authorized).toEqual([])
    expect(f.store.selectExperience({workspaceId:'beta',task:'客户续约作为接口人补充',purposeTask:'客户投诉'}).authorized).toEqual([])
    const selected = f.store.selectExperience({workspaceId:'beta',task:'客户续约'})
    expect(selected.entries).toEqual([{id:shared.id,version:1,shareId:shared.id,text:'续约前安排访谈',
      purpose:'客户续约',workspaceId:'beta',staffId:undefined}])
    const rendered = renderExperience(selected)
    expect(rendered).toContain('续约前安排访谈')
    expect(rendered).not.toMatch(/张三|message-a|甲区私密原话/)
    expect(()=>f.store.experienceVersion('beta',source.id,1)).toThrow('此处没有')
    f.store.apply('beta',{action:'learn',audience:'shared',requestId:'derived',text:'续约经验的衍生整理',
      dependencies:[{id:shared.id,version:1}]})
    const derived = f.store.experienceMemories('beta')[0]!
    expect(()=>f.store.apply('beta',{action:'share',audience:'shared',requestId:'share-derived',
      memoryId:derived.id,sourceVersion:derived.version,targetAudience:'shared',targetWorkspaceId:'alpha',text:derived.text}))
      .toThrow('原有共享未覆盖这次接收范围')
    expect(f.store.selectExperience({workspaceId:'beta',task:'其他类型续约'}).entries).toEqual([])
    f.at('2026-11-22T00:00:00Z')
    expect(()=>f.store.assertExperienceCurrent(selected)).toThrow('授权已经变化')
    expect(f.open().experienceMemories('beta')).toMatchObject([{status:'retired',reason:'来源经验或共享授权已失效'}])
  })

  it('幂等登记真实送达，批次遇旧版本保持原状，停用后可审阅及恢复旧版本',()=>{
    const f = setup()
    const source = f.store.apply('alpha',{action:'learn',audience:'shared',requestId:'learn',text:'登录缺陷按历史账号复测'})
      .sharedExperiences![0]!
    const selection = f.store.selectExperience({workspaceId:'alpha',task:'复测登录缺陷'})
    const target = {sessionId:'group-one',nativeSessionId:'native-one',executorId:'temp-one',turnId:'reply-1',orderId:'order-1'}
    const readDelivery = () => f.open().experienceDeliveries({workspaceId:'alpha',sessionId:'group-one'})
    expect(readDelivery()).toEqual([])
    f.store.recordExperienceDelivery(selection,target)
    f.open().recordExperienceDelivery(selection,target)
    expect(readDelivery()).toMatchObject([{...target,entries:[{id:source.id,version:1}]}])
    const evidence = {kind:'owner',id:'message-id',workspaceId:'alpha'}
    const feedback = {id:'feedback-id',memory:{id:source.id,version:1},kind:'owner-correction',evidence,sessionId:'group-one'}
    const revise = {action:'revise',audience:'shared',memoryId:source.id,version:1,text:'登录缺陷按账号类型复测',reason:'主人改为按账号类型',actor:'owner'}
    const batch = {id:'change-set',basedOn:[source],changes:[revise,{action:'feedback',feedback}]}
    const stale = {id:'stale-set',basedOn:[source],changes:[{action:'learn',audience:'shared',text:'可能使已停用经验复活'}]}
    expect(()=>f.store.applyExperienceBatch('alpha',{id:'failed-set',changes:[revise,{...revise,version:5}]}))
      .toThrow('经验已变化')
    expect(f.open().experienceMemories('alpha')).toMatchObject([{version:1,text:source.text}])
    expect(f.store.applyExperienceBatch('alpha',batch)).toBe('applied')
    expect(f.open().applyExperienceBatch('alpha',batch)).toBe('duplicate')
    expect(()=>f.store.applyExperienceBatch('alpha',stale)).toThrow('经验已经变化')
    expect(f.store.experienceVersion('alpha',source.id,1).text).toBe(source.text)
    expect(f.store.experienceMemories('alpha')).toMatchObject([{version:2,feedback:[{kind:'owner-correction',memory:{version:1}}]}])
    expect(()=>f.store.assertExperienceCurrent(selection)).toThrow('经验或使用授权已经变化')
    const apply = (action: string, version: number, extra: Record<string,unknown> = {}) => f.store.apply('alpha',
      {action,audience:'shared',version,memoryId:source.id,requestId:randomUUID(),...extra})
    apply('retire',2,{reason:'这项流程不再适用'})
    expect(f.store.selectExperience({workspaceId:'alpha',task:'复测登录缺陷'}).entries).toEqual([])
    expect(f.store.view('alpha').sharedExperiences).toMatchObject([{version:3,status:'retired',reason:'这项流程不再适用'}])
    apply('restore',3,{restoreVersion:1})
    expect(f.open().selectExperience({workspaceId:'alpha',task:'复测登录缺陷'}).entries)
      .toMatchObject([{id:source.id,version:4,text:source.text}])
  })
})

describe('自动维护的经验版本',()=>{
  const memory = (f: ReturnType<typeof setup>) => f.open().experienceMemories('alpha')[0]!
  const task = {workspaceId:'alpha',task:'核对访谈引文时间戳'}
  const artifact = (id: string, orderId: string, version = 'v1'): ExperienceEvidence => ({
    kind:'artifact',id,orderId,workspaceId:'alpha',sessionId:'interview',fileId:'transcript',resultId:'result-' + id,version,quote:'00:04 原始引文',
  })
  const operate = (f: ReturnType<typeof setup>, action: string, extra: Record<string,unknown>) =>
    f.store.apply('alpha',{action,audience:'shared',requestId:randomUUID(),...extra},true)

  it('补充依据不升版本，记入同一批次的回执；系统直接采纳的条目照常被选中',()=>{
    const f = setup()
    f.store.applyExperienceBatch('alpha',{id:'learn',changes:[{action:'learn',audience:'shared',text:'访谈引文保留时间戳',
      reason:'两场访谈都按时间戳复核了引文',evidence:[artifact('interview-a','interview-a')]}]})
    const entry = memory(f)
    expect(entry).toMatchObject({version:1,status:'active',source:'suggestion',maintenance:{actor:'system',action:'accept'}})
    const support = {id:'support',changes:[{action:'support',audience:'shared',memoryId:entry.id,version:1,
      evidence:[artifact('interview-b','interview-b')],reason:'又一张工单印证'}]}
    f.open().applyExperienceBatch('alpha',support)
    expect(f.open().hasExperienceBatch('alpha',support.id,support.changes)).toBe(true)
    expect(f.open().applyExperienceBatch('alpha',support)).toBe('duplicate')
    expect(memory(f)).toMatchObject({version:1,status:'active',evidence:[{orderId:'interview-a'},{orderId:'interview-b'}]})
    const privateProof = {...artifact('private','private'),staffId:'researcher'}
    expect(()=>f.store.applyExperienceBatch('alpha',{id:'private',changes:[{...support.changes[0],evidence:[privateProof]}]})).toThrow('本范围')
    expect(f.open().selectExperience(task).entries).toMatchObject([{id:entry.id,version:1}])
    expect(f.open().selectExperience({...task,workspaceId:'beta'}).entries).toEqual([])
  })

  it('旧候选不展示也不能被激活：补充、采纳、复核、保持、合并和恢复都不改变它，旧客户端采纳得到 410',()=>{
    const f = setup()
    operate(f,'learn',{text:'访谈引文保留时间戳',proposed:true})
    const candidate = memory(f)
    expect(candidate).toMatchObject({version:1,status:'proposed'})
    expect(f.store.view('alpha',true).sharedExperiences ?? []).toEqual([])
    expect(()=>f.store.experienceVersion('alpha',candidate.id,1,true)).toThrow('对应版本')
    // Page writes of system fields and actions stay refused as before; adopting or keeping a candidate has ended.
    expect(()=>operate(f,'accept',{memoryId:candidate.id,version:1,actor:'system'})).toThrow('只接受主人操作')
    for (const action of ['review','merge']) {
      expect(()=>operate(f,action,{memoryId:candidate.id,version:1,reason:'页面不能代写'})).toThrow('只接受主人操作')
    }
    expect(()=>operate(f,'revise',{memoryId:candidate.id,version:1,pendingReason:'页面不能代写'})).toThrow('只接受主人操作')
    for (const action of ['accept','keep']) {
      expect(()=>operate(f,action,{memoryId:candidate.id,version:1})).toThrow(expect.objectContaining({status:410}))
    }
    const other = f.store.applyExperienceBatch('alpha',{id:'other',changes:[{action:'learn',audience:'shared',text:'访谈引文附页码',reason:'回报写明'}]})
    expect(other).toBe('applied')
    const active = f.store.experienceMemories('alpha').find(m=>m.text==='访谈引文附页码')!
    const changes = [
      {action:'support',audience:'shared',memoryId:candidate.id,version:1,evidence:[artifact('interview-a','interview-a')],reason:'印证',pendingReason:'还缺'},
      {action:'keep',audience:'shared',memoryId:candidate.id,version:1,pendingReason:'还缺不同访谈的结果',reason:'不够'},
      {action:'review',audience:'shared',memoryId:candidate.id,version:1,reason:'建议复核'},
      {action:'accept',audience:'shared',memoryId:candidate.id,version:1,reason:'两场访谈都按时间戳复核了引文'},
      {action:'merge',audience:'shared',memoryId:active.id,version:1,duplicateId:candidate.id,duplicateVersion:1,reason:'同一件事'},
      {action:'learn',audience:'shared',text:'新的候选做法',proposed:true,pendingReason:'还缺',reason:'只有一次'},
    ]
    const replay = {id:'legacy-batch',changes}
    expect(f.open().applyExperienceBatch('alpha',replay)).toBe('applied')
    expect(f.open().applyExperienceBatch('alpha',replay)).toBe('duplicate')
    expect(f.open().hasExperienceBatch('alpha',replay.id,changes)).toBe(true)
    const after = f.open().experienceMemories('alpha')
    expect(after.find(m=>m.id===candidate.id)).toEqual(candidate)
    expect(after.find(m=>m.id===active.id)).toMatchObject({version:1,status:'active'})
    expect(after.map(m=>m.text)).not.toContain('新的候选做法')
    expect(f.open().selectExperience(task).entries.map(e=>e.id)).toEqual([active.id])
    // A retired candidate's snapshot is not brought back either.
    operate(f,'retire',{memoryId:candidate.id,version:1})
    const retired = f.open().experienceMemories('alpha').find(m=>m.id===candidate.id)!
    expect(retired).toMatchObject({version:2,status:'retired'})
    expect(f.open().applyExperienceBatch('alpha',{id:'restore',changes:[{action:'restore',audience:'shared',memoryId:candidate.id,
      version:2,restoreVersion:1,reason:'恢复'}]})).toBe('applied')
    expect(f.open().experienceMemories('alpha').find(m=>m.id===candidate.id)).toMatchObject({version:2,status:'retired'})
    // Nor by an older client's owner restore, which would hide the entry as a candidate again.
    expect(()=>operate(f,'restore',{memoryId:candidate.id,version:2,restoreVersion:1})).toThrow(expect.objectContaining({status:410}))
    expect(f.open().experienceMemories('alpha').find(m=>m.id===candidate.id)).toMatchObject({version:2,status:'retired'})
  })

  it('主人条目、主人手动采纳和旧版手动采纳的条目不受系统改写；复核建议不再写入，旧复核标记不再展示',()=>{
    const f = setup()
    const owner = operate(f,'learn',{text:'核对访谈引文时间戳'}).sharedExperiences![0]!
    f.store.applyExperienceBatch('alpha',{id:'adopted',changes:[{action:'learn',audience:'shared',text:'访谈后复述约定',reason:'回报'}]})
    f.store.applyExperienceBatch('alpha',{id:'legacy',changes:[{action:'learn',audience:'shared',text:'访谈前确认录音许可',reason:'旧版'}]})
    const path = join(f.root,'ops','superhub-staff',workspaceFingerprint('my-brain') + '.json')
    const raw = JSON.parse(readFileSync(path,'utf8'))
    // Saved before candidates ended: an owner's manual adoption (version 2) and a legacy entry without maintenance.
    const proposed = raw.memories.find((m: {text:string})=>m.text==='访谈后复述约定')
    Object.assign(proposed,{version:2,maintenance:{action:'accept',actor:'manual',at:'2026-11-20T13:00:00.000Z'}})
    const legacy = raw.memories.find((m: {text:string})=>m.text==='访谈前确认录音许可')
    delete legacy.maintenance
    legacy.reviewNote = {at:'2026-11-20T13:00:00.000Z',reason:'旧版整理留下的复核建议'}
    writeFileSync(path,JSON.stringify(raw))
    const listed = f.open().view('alpha',true).sharedExperiences?.find(m=>m.id===legacy.id)
    expect(listed).not.toHaveProperty('reviewNote')
    expect(listed).not.toHaveProperty('reviewSuggested')
    const system = (id: string, change: Record<string,unknown>) => ()=>f.open().applyExperienceBatch('alpha',{id,changes:[
      {audience:'shared',reason:'整理',...change}]})
    for (const [ref,version] of [[owner.id,1],[proposed.id,2],[legacy.id,1]] as const) {
      for (const action of ['revise','retire','pause','accept','support']) {
        expect(system(action + ref,{action,memoryId:ref,version,text:'改写',evidence:[artifact('a','a'),artifact('b','b')]}))
          .toThrow('主人确认')
      }
    }
    const entry = f.open().experienceMemories('alpha').find(m=>m.id===legacy.id)!
    // A review flag would ask the owner to act: a replayed batch records its receipt without writing one.
    expect(f.open().applyExperienceBatch('alpha',{id:'review',changes:[{action:'review',audience:'shared',memoryId:owner.id,version:1,
      reason:'与主人条目说的是同一件事'}]})).toBe('applied')
    expect(f.open().experienceMemories('alpha').find(m=>m.id===owner.id)).not.toHaveProperty('reviewNote')
    expect(f.open().experienceMemories('alpha').find(m=>m.id===legacy.id)).toMatchObject({version:entry.version,status:'active'})
    expect(system('review-without-reason',{action:'review',memoryId:legacy.id,version:1,reason:undefined})()).toBe('applied')
    // The owner acting on the entry settles the stored legacy suggestion with the new version.
    operate(f,'revise',{memoryId:legacy.id,version:1,text:'访谈前确认录音许可和用途'})
    expect(memory(f) && f.open().experienceMemories('alpha').find(m=>m.id===legacy.id)).not.toHaveProperty('reviewNote')
  })

  it('主人停用的正文在该受众内拒绝系统记回、采纳和改写；主人自己再记下后解除',()=>{
    const f = setup()
    const owner = operate(f,'learn',{text:'访谈引文保留时间戳'}).sharedExperiences![0]!
    f.store.applyExperienceBatch('alpha',{id:'other',changes:[{action:'learn',audience:'shared',text:'访谈引文用页码',reason:'回报'}]})
    const other = f.store.experienceMemories('alpha').find(m=>m.text==='访谈引文用页码')!
    operate(f,'retire',{memoryId:owner.id,version:1})
    const batch = (id: string, change: Record<string,unknown>) => ()=>f.store.applyExperienceBatch('alpha',{id,changes:[
      {audience:'shared',reason:'整理',...change}]})
    expect(batch('learn',{action:'learn',text:'访谈引文 保留时间戳'})).toThrow('不能自动记回')
    expect(batch('revise',{action:'revise',memoryId:other.id,version:1,text:'访谈引文保留时间戳'})).toThrow('不能自动记回')
    expect(f.store.applyExperienceBatch(undefined,{id:'global',changes:[{action:'learn',audience:'shared',text:'访谈引文保留时间戳',
      reason:'全局'}]})).toBe('applied')
    expect(f.store.rejectedExperience('alpha',undefined,'访谈引文保留时间戳')).toBe(true)
    // A legacy member proposal (manual path) does not lift the owner's decision.
    operate(f,'learn',{text:'访谈引文保留时间戳。',proposed:true})
    expect(f.store.rejectedExperience('alpha',undefined,'访谈引文保留时间戳')).toBe(true)
    operate(f,'restore',{memoryId:owner.id,version:2,restoreVersion:1})
    expect(f.store.rejectedExperience('alpha',undefined,'访谈引文保留时间戳')).toBe(false)
    expect(batch('learn-now',{action:'learn',text:'访谈引文保留时间戳！'})()).toBe('applied')
  })

  it('跨受众合并只保留共同条目，停用本区成员的专属副本且不带走成员材料；主人条目不能被合并掉',()=>{
    const f = setup()
    const own = {...artifact('own','own-order'),staffId:'researcher'}
    f.store.applyExperienceBatch('alpha',{id:'copies',changes:[
      {action:'learn',audience:'shared',text:'核对访谈引文时间戳',reason:'回报'},
      {action:'learn',staffId:'researcher',text:'核对访谈引文时间戳',reason:'回报',evidence:[own]},
    ]})
    const owner = f.store.apply('alpha',{action:'learn',staffId:'researcher',text:'访谈引文附录音位置',requestId:'owner'}).memories
      .find(m=>m.text==='访谈引文附录音位置')!
    const [shared,copy] = f.store.experienceMemories('alpha')
    const merge = (id: string, duplicate: {id:string;version:number}, extra: Record<string,unknown> = {}) =>
      ()=>f.store.applyExperienceBatch('alpha',{id,changes:[{action:'merge',audience:'shared',memoryId:shared!.id,version:1,
        duplicateId:duplicate.id,duplicateVersion:duplicate.version,reason:'同一件事',...extra}]})
    expect(merge('owner',owner)).toThrow('主人确认')
    expect(merge('stale',{id:copy!.id,version:5})).toThrow('经验已变化')
    expect(()=>f.store.applyExperienceBatch('alpha',{id:'reverse',changes:[{action:'merge',staffId:'researcher',memoryId:copy!.id,
      version:1,duplicateId:shared!.id,duplicateVersion:1,reason:'反向'}]})).toThrow('受众')
    merge('merge',copy!)()
    const memories = f.store.experienceMemories('alpha')
    expect(memories.find(m=>m.id===shared!.id)).toMatchObject({version:1,status:'active'})
    expect(memories.find(m=>m.id===shared!.id)?.evidence ?? []).toEqual([])
    expect(memories.find(m=>m.id===copy!.id)).toMatchObject({version:2,status:'retired',maintenance:{actor:'system',action:'retire',reason:'同一件事'}})
    const selected = f.store.selectExperience({workspaceId:'alpha',staffId:'researcher',task:'核对访谈引文时间戳'}).entries.map(e=>e.id)
    expect(selected).toContain(shared!.id)
    expect(selected).not.toContain(copy!.id)
    f.store.apply('alpha',{action:'restore',staffId:'researcher',memoryId:copy!.id,version:2,restoreVersion:1,requestId:'restore'})
    expect(f.store.experienceMemories('alpha').find(m=>m.id===copy!.id)).toMatchObject({version:3,status:'active'})
  })

  it('过期立即影响执行和旧版恢复，修改期限以新版本恢复，长期未用也不再提醒复核',()=>{
    const f = setup()
    const expiring = operate(f,'learn',{text:'核对访谈引文时间戳',experienceExpiresAt:'2026-11-21T09:00:00+08:00'}).sharedExperiences![0]!
    const prior = f.store.selectExperience(task)
    expect(prior.entries).toMatchObject([{id:expiring.id,version:1}])
    f.at('2026-11-21T01:00:00Z')
    expect(()=>f.open().assertExperienceCurrent(prior)).toThrow('使用授权已经变化')
    const expired = memory(f)
    expect(expired).toMatchObject({version:2,status:'retired',expiresAt:'2026-11-21T01:00:00.000Z',
      maintenance:{actor:'system',action:'expire',at:'2026-11-21T01:00:00.000Z'}})
    expect(()=>operate(f,'restore',{memoryId:expiring.id,version:2,restoreVersion:1})).toThrow('有效期')
    operate(f,'revise',{memoryId:expiring.id,version:2,experienceExpiresAt:null})
    expect(f.open().selectExperience(task).entries).toMatchObject([{id:expiring.id,version:3}])
    f.at('2027-02-20T01:00:00Z')
    expect(f.open().view('alpha',true).sharedExperiences?.[0]).toMatchObject({version:3,status:'active'})
    expect(f.open().view('alpha',true).sharedExperiences?.[0]).not.toHaveProperty('reviewSuggested')
    const current = f.store.selectExperience(task)
    f.store.recordExperienceDelivery(current,{sessionId:'conversation',executorId:'liaison',turnId:'conversation-1'})
    expect(f.open().view('alpha',true).sharedExperiences?.[0]?.reviewSuggested).toBeUndefined()
    expect(f.open().selectExperience(task).entries).toHaveLength(1)
  })

  it('自动纠正替代材料后旧前提不能恢复，冲突暂停可由主人裁决',()=>{
    const f = setup()
    const original = artifact('template-old','template-order')
    const replacement = artifact('template-new','template-order-2','v2')
    f.store.applyExperienceBatch('alpha',{id:'learn',changes:[{action:'learn',audience:'shared',reason:'原模板写明',
      text:'访谈引文使用原模板',situation:'访谈引文',source:'observation',evidence:[original],premise:original}]})
    const {id:memoryId} = memory(f)
    const live = f.store.selectExperience(task)
    expect(live.entries).toHaveLength(1)
    f.store.holdReplacedExperience('alpha',undefined,[{id:memoryId,version:1}])
    expect(()=>f.open().assertExperienceCurrent(live)).toThrow('使用授权已经变化')
    expect(memory(f)).toMatchObject({version:1,status:'active',replacementPending:true})
    expect(f.open().view('alpha',true).sharedExperiences?.[0]).toMatchObject({replacementPending:true})
    const revise = {action:'revise',audience:'shared',memoryId,version:1,text:'访谈引文使用新模板',evidence:[replacement],
      premise:replacement,supersedes:true,reason:'新模板替代原模板'}
    f.store.applyExperienceBatch('alpha',{id:'revise',changes:[revise]})
    expect(memory(f)).toMatchObject({version:2,text:revise.text,maintenance:{actor:'system',action:'revise'}})
    expect(()=>operate(f,'restore',{memoryId,version:2,restoreVersion:1})).toThrow('材料已失效')
    const conflict = artifact('alternate','alternate-order')
    const batch = {id:'pause',changes:[{action:'pause',audience:'shared',memoryId,version:2,evidence:[replacement,conflict],reason:'两份模板矛盾'}]}
    f.store.applyExperienceBatch('alpha',batch)
    expect(f.store.selectExperience(task).entries).toEqual([])
    expect(memory(f)).toMatchObject({version:3,status:'retired',maintenance:{actor:'system',action:'pause'},conflict:[replacement,conflict]})
    operate(f,'restore',{memoryId,version:3,restoreVersion:2})
    expect(f.store.applyExperienceBatch('alpha',batch)).toBe('duplicate')
    expect(memory(f)).toMatchObject({version:4,status:'active',maintenance:{actor:'manual',action:'restore'}})
    expect(memory(f)).not.toHaveProperty('conflict')
    expect(f.open().selectExperience(task).entries).toMatchObject([{id:memoryId,version:4}])
    f.store.applyExperienceBatch('alpha',{id:'source-expired',changes:[{action:'expire',audience:'shared',memoryId,version:4,
      reason:'访谈模板已废止',evidence:[artifact('notice','template-order-3')]}]})
    expect(memory(f)).toMatchObject({version:5,status:'retired',maintenance:{actor:'system',action:'expire',reason:'访谈模板已废止'}})
    expect(()=>operate(f,'restore',{memoryId,version:5,restoreVersion:4})).toThrow('材料已失效')
  })
})
