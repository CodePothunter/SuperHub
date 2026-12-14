import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { StaffMember } from '../src/core/workspace-staff.ts'
import type { ChatInputAttachment } from '../src/core/chat-attachments.ts'
import { memoryFileMarks } from '../src/dsh/memory-file-marks.ts'
import { GroupEngine, GROUP_ADMIN_NOTE, GROUP_DELIVERY, linkedGroupFiles, memberIdentity, memberPrompt, type GroupEngineOptions } from '../src/dsh/workspace-group-engine.ts'
import { groupRoster, GroupMemberSessions, LIAISON_MEMBER_ID, type GroupRosterMember, type MemberCall, type MemberCallSink, type MemberReattach, type MemberReattachResult, type MemberRunner } from '../src/dsh/workspace-group-members.ts'
import {planKey} from '../src/dsh/workspace-plan-budget.ts'
import { GROUP_LIMITS, type GroupEffect } from '../src/dsh/workspace-group-scheduler.ts'
import { MEMORY_BINDING, type MemoryRef, type MemoryTurnContext } from '../src/core/personal-memory.ts'
import { WorkspaceStaffStore } from '../src/dsh/workspace-staff-store.ts'
import { workforceOrigin } from '../src/dsh/workforce-delivery.ts'

const roots: string[] = []
function temp() { const p = mkdtempSync(join(tmpdir(), 'chief-group-engine-')); roots.push(p); return p }
const engines: GroupEngine[] = []
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose()
  for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true })
})

/** A runner whose members answer when the test says so. */
class FakeRunner implements MemberRunner {
  calls: MemberCall[] = []
  sinks = new Map<string, MemberCallSink>()
  continued: { callId: string; text: string }[] = []
  cancelled: string[] = []
  alive = new Set<string>()
  reattached: MemberReattach[] = []
  refuse?: string
  run(call: MemberCall, sink: MemberCallSink) {
    if (this.refuse) return Promise.reject(new Error(this.refuse))
    this.calls.push(call)
    this.sinks.set(call.callId, sink)
    call.group.sessions.setMember(call.member.id, { kind: call.member.kind, cwd: call.group.workDir, session: 'native-' + call.member.id })
    return Promise.resolve()
  }
  continue(callId: string, text: string) { this.continued.push({ callId, text }); return Promise.resolve() }
  cancel(callId: string) { this.cancelled.push(callId); return true }
  async reattach(call: MemberReattach, sink: MemberCallSink): Promise<MemberReattachResult> {
    this.reattached.push(call)
    if (!this.alive.has(call.callId)) return false
    this.sinks.set(call.callId, sink)
    return true
  }
  dispose() {}
  last(memberId: string) {
    const call = this.calls.findLast(row => row.member.id === memberId)
    if (!call) throw new Error(`${memberId} was never called`)
    return { call, sink: this.sinks.get(call.callId)! }
  }
  count(memberId: string) { return this.calls.filter(row => row.member.id === memberId).length }
}

const ROSTER: GroupRosterMember[] = [
  { id: LIAISON_MEMBER_ID, name: '接口人', admin: true, kind: 'dsh' },
  { id: 'eng', name: '工程师', kind: 'codex', brief: '写代码、跑命令', duty: '效果评测' },
  { id: 'res', name: '研究员', kind: 'dsh', duty: '调研' },
  { id: 'adv', name: '谋士', kind: 'dsh', duty: '出主意' },
]

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

function setup(options: { handoff?:Pick<GroupEngineOptions,'admit'|'pickedUp'|'mayDeliver'|'planClaimed'|'canRunPlan'|'engage'|'onChange'|'orderTask'|'recoveryRefusal'|'archiveRemoteFiles'|'trace'>; dir?: string; devices?: GroupEngineOptions['devices']; roster?: GroupRosterMember[]; remote?: FakeRunner; workDir?: () => string; dsh?: FakeRunner; codex?: FakeRunner; now?: () => number;
  experience?: GroupEngineOptions['experience']; memory?: GroupEngineOptions['memory']; memoryInOrders?: () => boolean; memoryFiles?: GroupEngineOptions['memoryFiles'] } = {}) {
  const dir = options.dir ?? temp()
  const dsh = options.dsh ?? new FakeRunner(), codex = options.codex ?? new FakeRunner()
  const effects: GroupEffect[] = []
  let roster = options.roster ?? ROSTER
  const engineOptions: GroupEngineOptions = {
    ...options.handoff, scope: 'brain', workspaceId: 'w1', groupId: 'g1', dir: join(dir, 'group'), workDir: options.workDir ?? (() => join(dir, 'project')),
    info: () => ({ workspaceName: '方舟评测', goal: '评测方舟模型服务', title: '端点排查' }),
    roster: () => roster, runners: { dsh, codex, remote: options.remote }, onEffects: rows => effects.push(...rows), experience: options.experience, memory: options.memory,
    ...options.memoryInOrders && { memoryInOrders: options.memoryInOrders },
    ...options.memoryFiles && { memoryFiles: options.memoryFiles },
    approvals: { pending: filter => [{ id: 'a1', workspaceId: filter.workspaceId!, sessionId: filter.sessionId!, workOrderId: null, turnId: 'c3.1', tool: 'codex', memberId: 'eng',
      command: 'rm -rf build', cwd: dir, reason: '删除文件', requestedAt: '2026-11-24T00:00:00.000Z', expiresAt: '2026-11-24T00:30:00.000Z' }] },
    ...options.now && { now: options.now },
    ...options.devices && { devices: options.devices },
  }
  const engine = new GroupEngine(engineOptions)
  engines.push(engine)
  const lines = () => engine.ledger.all().map(line => `${line.kind}:${line.author}:${line.text}`)
  return { engine, dsh, codex, effects, lines, dir, setRoster: (next: GroupRosterMember[]) => { roster = next } }
}

describe('组装成员可见的经验和群历史', () => {
  it('将成员行关联到实际原生会话的经验版本，并在换成员、撤回和重启后滤掉无范围授权的回放', async () => {
    const dir = temp()
    const store = new WorkspaceStaffStore(dir,'brain',()=>[],()=>{})
    const join = (name: string, requestId: string) => store.apply('w1',{action:'create',name,brief:'团队协作',requestId}).members.find(member=>member.name===name)!
    const lead = join('研究员','lead'), teammate = join('新成员','teammate')
    const roster = [ROSTER[0]!,{id:lead.id,name:lead.name,kind:'dsh' as const},{id:teammate.id,name:teammate.name,kind:'dsh' as const}]
    store.apply('w1',{action:'learn',audience:'shared',text:'检查缓存路径：协作例程',requestId:'shared'})
    store.apply('w1',{action:'learn',staffId:lead.id,text:'检查缓存路径：专属依据',requestId:'private'})
    const local = store.experienceMemories('w1')
    const t = setup({dir,roster,experience:store})
    await t.engine.start()
    t.engine.ownerSay('@研究员 先列公开结果', {workOrderId:'w'})
    const publicWork = t.dsh.last(lead.id)
    expect(publicWork.call.experience?.entries).toEqual([])
    publicWork.sink.finished(publicWork.call.callId,{text:'可传递的普通团队回报',toolCalls:0,status:'completed'})
    t.engine.ownerSay('@研究员 检查缓存路径', {workOrderId:'w'})
    const restricted = t.dsh.last(lead.id)
    expect(restricted.call.experience?.entries.map(row=>row.id).sort()).toEqual(local.map(row=>row.id).sort())
    restricted.sink.finished(restricted.call.callId,{text:'专属资料摘录及其结论',toolCalls:0,status:'completed'})
    expect(t.engine.ledger.all().find(line=>line.text==='专属资料摘录及其结论')?.experienceRefs)
      .toEqual(expect.arrayContaining(local.map(({id,version})=>({id,version}))))
    // The liaison reads a member's result built on that member's own staff experience; other members stay isolated.
    expect(t.engine.projectLiaisonHistory(t.engine.ledger.all(),t.engine.ledger.lastSeq,'w').map(line=>line.text))
      .toContain('专属资料摘录及其结论')

    t.engine.ownerSay('@新成员 检查缓存路径', {workOrderId:'w'})
    const first = t.dsh.last(teammate.id)
    expect(first.call.prompt).toContain('可传递的普通团队回报')
    expect(first.call.prompt).not.toContain('专属资料摘录及其结论')
    first.sink.finished(first.call.callId,{text:'共享经验衍生成果',toolCalls:0,status:'completed'})
    const shared = local.find(row=>row.audience==='shared')!
    store.apply('w1',{action:'retire',audience:'shared',memoryId:shared.id,version:shared.version,requestId:'retire'})
    t.engine.dispose()

    const reopened = setup({dir,roster,experience:store})
    await reopened.engine.start()
    reopened.engine.ownerSay('@研究员 检查缓存路径', {workOrderId:'w'})
    const current = reopened.dsh.last(lead.id).call
    expect(current.recap?.()).toContain('可传递的普通团队回报')
    expect(current.recap?.()).not.toContain('共享经验衍生成果')
    expect(current.recap?.()).not.toContain('专属资料摘录及其结论')
    // The shared version is retired: neither result is readable to the liaison any more, each stays as a host note.
    const gaps = reopened.engine.projectLiaisonGaps(reopened.engine.ledger.all(),reopened.engine.ledger.lastSeq,'w')
    expect(gaps.lines.map(line=>line.text)).not.toContain('专属资料摘录及其结论')
    expect(gaps.lines.map(line=>line.text)).not.toContain('共享经验衍生成果')
    expect(gaps.gaps).toEqual([expect.objectContaining({author:'研究员',reason:'retired'}),expect.objectContaining({author:'新成员',reason:'retired'})])
  })

  it('接口人读成员本人专属成果并派活给他人，派活不带专属标记；停用、改版和他区共享的成果换成宿主说明', async () => {
    const dir = temp()
    const native = [{id:'bazi',name:'八字',brief:'八字命理',executor:'dsh' as const},{id:'ziwei',name:'紫微',brief:'紫微斗数',executor:'dsh' as const}]
    const store = new WorkspaceStaffStore(dir,'brain',()=>native,()=>{})
    for (const ws of ['w1','w2']) for (const {id} of native) store.apply(ws,{action:'join',staffId:id,duty:'命理',requestId:ws+id})
    store.apply('w1',{action:'learn',staffId:'bazi',text:'命理分析先列结论再列依据',requestId:'own'})
    const [own] = store.experienceMemories('w1').filter(row=>row.staffId==='bazi')
    expect(store.staffOwnExperience('w1','bazi')).toEqual([{id:own!.id,version:own!.version}])
    expect(store.staffOwnExperience('w1','ziwei')).toEqual([])
    const roster: GroupRosterMember[] = [ROSTER[0]!,{id:'bazi',name:'八字',kind:'dsh'},{id:'ziwei',name:'紫微',kind:'dsh'}]
    const t = setup({dir,roster,experience:store})
    await t.engine.start()
    t.engine.ownerSay('@八字 做命理分析', {workOrderId:'w'})
    const bazi = t.dsh.last('bazi')
    expect(bazi.call.experience?.entries.map(row=>row.id)).toEqual([own!.id])
    bazi.sink.finished(bazi.call.callId,{text:'八字结论：宜十二月入职',toolCalls:0,status:'completed'})
    const result = t.engine.ledger.all().find(line=>line.text==='八字结论：宜十二月入职')!
    expect(result.experienceRefs).toEqual([{id:own!.id,version:own!.version}])
    const all = () => t.engine.ledger.all()
    expect(t.engine.projectLiaisonHistory(all(),t.engine.ledger.lastSeq,'w')).toContainEqual(result)
    expect(t.engine.canUseLiaisonExperience(result.experienceRefs!,t.engine.ledger.lastSeq,'w')).toBe(true)
    expect(t.engine.liaisonExperienceRefs(all(),t.engine.ledger.lastSeq,'w')).toEqual([])

    // The liaison's own turn reads the result; its hand-over to another member carries no member-private version.
    t.engine.ownerSay('请汇总命理结果', {workOrderId:'w'})
    const liaison = t.dsh.last('liaison')
    expect(liaison.call.prompt).toContain('八字结论：宜十二月入职')
    liaison.sink.finished(liaison.call.callId,{text:'先请紫微补充',toolCalls:0,status:'completed'})
    const refs = t.engine.liaisonExperienceRefs(all(),t.engine.ledger.lastSeq,'w')
    const handoff = t.engine.dispatchEngagement('handoff-1',['ziwei'],'紫微参考八字的结论补充分析','w',{experienceRefs:refs})
    expect(handoff.experienceRefs).toEqual([])
    const ziwei = t.dsh.last('ziwei').call
    expect(ziwei.prompt).toContain('紫微参考八字的结论补充分析')
    expect(ziwei.prompt).not.toContain('八字结论：宜十二月入职')
    t.dsh.last('ziwei').sink.finished(ziwei.callId,{text:'紫微结论：同意',toolCalls:0,status:'completed'})

    // A share from another workspace to the member is not the member's own: the liaison gets a host note.
    store.apply('w2',{action:'learn',staffId:'bazi',text:'吠陀旁证核对',requestId:'other'})
    const [source] = store.experienceMemories('w2').filter(row=>row.staffId==='bazi')
    store.apply('w2',{action:'share',staffId:'bazi',memoryId:source!.id,sourceVersion:source!.version,targetWorkspaceId:'w1',
      targetAudience:'staff',targetStaffId:'bazi',text:'吠陀旁证核对',requestId:'grant'})
    // A private version derived from that share is not the member's own either.
    const grant = store.selectExperience({workspaceId:'w1',staffId:'bazi',task:''}).authorized.find(ref=>ref.id!==own!.id)!
    store.apply('w1',{action:'learn',staffId:'bazi',text:'吠陀旁证的本区整理',dependencies:[grant],requestId:'derived'})
    const derived = store.experienceMemories('w1').find(row=>row.text==='吠陀旁证的本区整理')!
    expect(store.selectExperience({workspaceId:'w1',staffId:'bazi',task:''}).authorized).toContainEqual({id:derived.id,version:derived.version})
    expect(store.staffOwnExperience('w1','bazi')).toEqual([{id:own!.id,version:own!.version}])
    store.apply('w1',{action:'retire',staffId:'bazi',memoryId:derived.id,version:derived.version,requestId:'derived-off'})
    t.engine.ownerSay('@八字 用吠陀旁证核对', {workOrderId:'w'})
    const shared = t.dsh.last('bazi')
    expect(shared.call.experience?.entries.some(row=>row.shareId)).toBe(true)
    shared.sink.finished(shared.call.callId,{text:'吠陀旁证：一致',toolCalls:0,status:'completed'})
    const sharedLine = all().find(line=>line.text==='吠陀旁证：一致')!
    let view = t.engine.projectLiaisonGaps(all(),t.engine.ledger.lastSeq,'w')
    expect(view.lines.map(line=>line.text)).toContain('八字结论：宜十二月入职')
    expect(view.lines.map(line=>line.text)).not.toContain('吠陀旁证：一致')
    expect(view.gaps).toEqual([{seq:sharedLine.seq,speakerId:'bazi',author:'八字',reason:'shared'}])
    const note = view.lines.find(line=>line.seq===sharedLine.seq)!
    expect(note).toMatchObject({speakerId:'bazi',author:'八字',workOrderId:'w'})
    expect(note.experienceRefs).toBeUndefined()
    expect(note.text).toContain('他区共享或临时转交')
    expect(note.text).toContain('不要向主人索要授权')
    expect(note.text).not.toContain('未获准读取')

    // Revising the member's own version: the old result is no longer readable; the next liaison turn shows the note.
    store.apply('w1',{action:'revise',staffId:'bazi',memoryId:own!.id,version:own!.version,text:'命理分析先列依据再列结论',requestId:'revise'})
    view = t.engine.projectLiaisonGaps(all(),t.engine.ledger.lastSeq,'w')
    expect(view.lines.map(line=>line.text)).not.toContain('八字结论：宜十二月入职')
    expect(view.gaps.map(gap=>[gap.seq,gap.reason])).toEqual([[result.seq,'retired'],[sharedLine.seq,'shared']])
    expect(view.lines.find(line=>line.seq===result.seq)?.text).toContain('八字在这里交回了结果，但它依据的经验已停用或已更新')
    expect(t.engine.canUseLiaisonExperience(result.experienceRefs!,t.engine.ledger.lastSeq,'w')).toBe(false)
    const calls = t.dsh.count('liaison')
    t.engine.ownerSay('再汇总一次命理结果', {workOrderId:'w'})
    expect(t.dsh.count('liaison')).toBe(calls + 1)
    const recap = t.dsh.last('liaison').call.recap?.() ?? ''
    expect(recap).not.toContain('八字结论：宜十二月入职')
    expect(recap).toContain('（宿主说明）八字在这里交回了结果')
    expect(recap).toContain('紫微结论：同意')
  })

  it('使用主人来源判断共享用途，成员交接文本不能代替授权', async () => {
    const dir = temp()
    const store = new WorkspaceStaffStore(dir,'brain',()=>[],()=>{})
    store.apply('w2',{action:'learn',audience:'shared',text:'续约专用的私有经验',requestId:'source'})
    const [memory] = store.experienceMemories('w2')
    store.apply('w2',{action:'share',audience:'shared',memoryId:memory!.id,sourceVersion:memory!.version,
      targetWorkspaceId:'w1',targetAudience:'shared',text:'续约专用的外区摘要',purpose:'续约',requestId:'grant'})
    const eng = store.apply('w1',{action:'create',name:'工程师',brief:'执行',requestId:'engineer'}).members[0]!
    const t = setup({dir,roster:[ROSTER[0]!,{id:eng.id,name:'工程师',kind:'codex'}],experience:store})
    await t.engine.start()
    t.engine.ownerSay('核对软硬件库存',{workOrderId:'w'})
    const liaison = t.dsh.last('liaison')
    liaison.sink.finished(liaison.call.callId,{text:'@工程师 附带查一下续约',toolCalls:0,status:'completed'})
    const call = t.codex.last(eng.id).call
    expect(call.prompt).toContain('附带查一下续约')
    expect(call.experience?.authorized).toEqual([])
  })

  it('经验撤回后不发布先前缓冲的中途发言', async () => {
    const dir = temp()
    const store = new WorkspaceStaffStore(dir,'brain',()=>[],()=>{})
    const [memory] = store.apply('w1',{action:'learn',audience:'shared',text:'版本缓存需要回归测试',requestId:'learn'}).sharedExperiences!
    let now = Date.now()
    const t = setup({dir,experience:store,roster:[ROSTER[0]!],now:()=>now})
    await t.engine.start()
    t.engine.ownerSay('查询版本缓存',{workOrderId:'w'})
    const {call,sink} = t.dsh.last('liaison')
    expect(call.experience?.entries).toHaveLength(1)
    sink.stepped(call.callId,'第一句已公开中途发言')
    sink.stepped(call.callId,'根据所获经验继续核查的缓冲文字')
    expect(t.engine.ledger.all().map(line=>line.text)).not.toContain('根据所获经验继续核查的缓冲文字')
    store.apply('w1',{action:'retire',audience:'shared',memoryId:memory!.id,version:memory!.version,requestId:'retire'})
    now += GROUP_LIMITS.stepGapMs
    t.engine.tick()
    sink.finished(call.callId,{text:'撤回之后迟到的结果',status:'completed',toolCalls:0})
    expect(t.engine.ledger.all().map(line=>line.text)).not.toContain('根据所获经验继续核查的缓冲文字')
    expect(t.engine.ledger.all().map(line=>line.text)).not.toContain('撤回之后迟到的结果')
    expect(t.lines().some(line=>line.includes('本轮经验授权已变化'))).toBe(true)
  })
})

describe('AC1：主人不 @ → 接口人 @工程师 → 工程师交回 → 接口人只被唤醒一次', () => {
  it('runs the whole relay with the right prompts', async () => {
    const t = setup()
    await t.engine.start()
    t.engine.ownerSay('看一下 arkcli 能不能拿到当前开通的端点', { workOrderId: 'd1' })
    await flush()
    // Only the liaison is called; its prompt has the roster with duties, the notice and the owner's line.
    expect(t.dsh.calls.map(call => call.member.id)).toEqual(['liaison'])
    const liaison = t.dsh.last('liaison')
    expect(liaison.call.workOrderId).toBe('d1')
    expect(liaison.call.prompt).toContain('群成员：主人、工程师（Codex，分工：效果评测）、研究员（分工：调研）、谋士（分工：出主意） 和 你（接口人）。')
    expect(liaison.call.prompt).toContain('群公告：工作区「方舟评测」的目标：评测方舟模型服务；本群：「端点排查」。')
    expect(liaison.call.prompt).toContain('这次：主人发了新消息。')
    expect(liaison.call.prompt).toContain('#1 主人：看一下 arkcli 能不能拿到当前开通的端点')
    expect(liaison.call.identity).toContain(GROUP_ADMIN_NOTE)
    expect(liaison.call.group).toMatchObject({ workspaceId: 'w1', groupId: 'g1', workDir: join(t.dir, 'project'), title: '端点排查' })
    expect(t.engine.ledger.seen('liaison')).toBe(1)

    liaison.sink.finished(liaison.call.callId, { text: '@工程师 请在项目目录用 arkcli 列出当前开通的端点。', status: 'completed', toolCalls: 0 })
    await flush()
    expect(t.codex.calls.map(call => call.member.id)).toEqual(['eng'])
    const eng = t.codex.last('eng')
    expect(eng.call.workOrderId).toBe('d1')
    expect(eng.call.prompt).toContain('这次：接口人 @ 了你。')
    expect(eng.call.prompt).toContain('#2 接口人：@工程师 请在项目目录用 arkcli 列出当前开通的端点。')

    eng.sink.tool(eng.call.callId, { name: 'shell', team: false })
    eng.sink.stepped(eng.call.callId, '我先跑 arkcli endpoint list。')
    eng.sink.finished(eng.call.callId, { text: '当前开通 3 个端点：ep-1、ep-2、ep-3。', status: 'completed', toolCalls: 1 })
    await flush()
    // The batch landed: the liaison is woken exactly once, with the result lines.
    expect(t.effects.filter(effect => effect.type === 'wake')).toEqual([expect.objectContaining({ memberId: 'liaison', done: ['eng'], workOrderId: 'd1' })])
    expect(t.dsh.count('liaison')).toBe(2)
    const woken = t.dsh.last('liaison')
    expect(woken.call.prompt).toContain('这次：工程师 做完了你交代的活，结果见 #3、#4。')
    expect(woken.call.prompt).toContain('群里的新消息（自你上次读后）：\n#3 工程师（进行中）：我先跑 arkcli endpoint list。\n#4 工程师：当前开通 3 个端点：ep-1、ep-2、ep-3。')
    expect(woken.call.prompt).not.toContain('#1 主人')

    woken.sink.finished(woken.call.callId, { text: '工程师查到当前开通 3 个端点：ep-1、ep-2、ep-3。', status: 'completed', toolCalls: 0 })
    await flush()
    expect(t.dsh.count('liaison')).toBe(2)
    expect(t.lines()).toEqual([
      'message:主人:看一下 arkcli 能不能拿到当前开通的端点',
      'message:接口人:@工程师 请在项目目录用 arkcli 列出当前开通的端点。',
      'progress:工程师:我先跑 arkcli endpoint list。',
      'message:工程师:当前开通 3 个端点：ep-1、ep-2、ep-3。',
      'message:接口人:工程师查到当前开通 3 个端点：ep-1、ep-2、ep-3。',
    ])
    expect(t.engine.ledger.all().every(line => line.kind === 'event' || line.workOrderId === 'd1')).toBe(true)
    expect(t.engine.view().members.every(member => member.status === 'idle')).toBe(true)
  })
})

describe('材料沿群里的实际叫人链路传递', () => {
  const first: ChatInputAttachment = {id:'original',name:'@谋士 A.pdf',kind:'file',bytes:7}
  const second: ChatInputAttachment = {id:'update',name:first.name,kind:'file',bytes:9}

  it('新消息各自通过图片限额后，重建会话只对当前消息发原生块，上一版可按授权读取', async () => {
    const t = setup()
    await t.engine.start()
    const a = {...first,kind:'image' as const}, b = {...second,kind:'image' as const}
    t.engine.ownerSay('@研究员 看第一版',{workOrderId:'d1',inputAttachments:[a]})
    await flush()
    const res = t.dsh.last('res')
    res.sink.finished(res.call.callId,{status:'completed',text:'已核对第一版。',toolCalls:1})
    t.engine.ownerSay('@研究员 比较新图',{workOrderId:'d1',inputAttachments:[b]})
    await flush()
    expect(t.dsh.last('res').call.recapInputs).toEqual({inputAttachments:[b],readAttachments:[a]})
  })

  it('管理员把主人发来的材料转给点到的人；另一位未接单成员和另一工单均不重放原件', async () => {
    const t = setup()
    await t.engine.start()
    const source = t.engine.ownerSay('请安排人核对', {workOrderId:'d1',inputAttachments:[first]})
    await flush()
    expect(source.mentions).toEqual([])
    const lead = t.dsh.last('liaison')
    expect(lead.call.inputAttachments).toEqual([first])
    lead.sink.finished(lead.call.callId, {text:'@工程师 请核对原件。',status:'completed',toolCalls:0})
    await flush()
    const eng = t.codex.last('eng')
    expect(eng.call.inputAttachments).toEqual([first])
    expect(eng.call.recapInputs?.inputAttachments).toEqual([first])
    t.engine.ownerSay('@谋士 看本周天气', {workOrderId:'d1'})
    expect(t.dsh.last('adv').call.inputAttachments).toBeUndefined()
    const update = t.engine.say('@工程师 读新版', {workOrderId:'d2',inputAttachments:[second]})
    await expect(update.deliveries[0]!.outcome).resolves.toBe('queued')
    eng.sink.finished(eng.call.callId, {text:'核对完毕。',status:'completed',toolCalls:1})
    await flush()
    expect(t.codex.last('eng').call).toMatchObject({workOrderId:'d2',inputAttachments:[second],recapInputs:{inputAttachments:[second]}})
    expect(t.codex.last('eng').call.prompt).not.toContain('请安排人核对')
  })

  it('同一张图发给两人时，只在拒收成员的投递结果中记录原因；重开群仍可见', async () => {
    const codex = new FakeRunner()
    codex.refuse = '当前模型不支持图片输入'
    const t = setup({codex})
    await t.engine.start()
    const line = t.engine.ownerSay('@研究员 @工程师 看这张图', {inputAttachments:[{...first,kind:'image'}]})
    await flush()
    expect(t.engine.deliveryOf(line.seq)).toEqual(expect.arrayContaining([
      {memberId:'eng',outcome:'failed',detail:expect.stringContaining('不支持图片')}, {memberId:'res',outcome:'started'},
    ]))
    t.engine.dispose()
    const reopened = setup({dir:t.dir})
    await reopened.engine.start()
    expect(reopened.engine.deliveryOf(line.seq)).toEqual(t.engine.deliveryOf(line.seq))
  })
})

describe('AC2：@研究员 @谋士 并行，主人直接叫的不唤醒接口人', () => {
  it('starts both at once and wakes nobody when they finish', async () => {
    const t = setup()
    await t.engine.start()
    t.engine.ownerSay('@研究员 @谋士 各自查一下方舟的计费规则')
    await flush()
    expect(t.dsh.calls.map(call => call.member.id)).toEqual(['res', 'adv'])
    expect(t.dsh.last('res').call.prompt).toContain('同时被叫的还有：谋士（同时回答，在对方发言前看不到彼此的回复）。')
    expect(t.dsh.last('adv').call.prompt).toContain('同时被叫的还有：研究员')
    expect(t.dsh.last('adv').call.prompt).toContain('仍在忙的：研究员（正在答）')
    expect(t.engine.view().members.filter(member => member.status === 'speaking').map(member => member.memberId)).toEqual(['res', 'adv'])
    for (const id of ['res', 'adv']) {
      const { call, sink } = t.dsh.last(id)
      sink.tool(call.callId, { name: 'web_search', team: false })
      sink.finished(call.callId, { text: `${id} 的结论`, status: 'completed', toolCalls: 1 })
    }
    await flush()
    expect(t.dsh.count('liaison')).toBe(0)
    expect(t.effects.filter(effect => effect.type === 'wake')).toEqual([])
  })
})

describe('续推、空转守卫、超时', () => {
  it('「收到，我去查」且 0 工具：续推一次，同一回合', async () => {
    const t = setup()
    await t.engine.start()
    t.engine.ownerSay('@研究员 查一下')
    await flush()
    const { call, sink } = t.dsh.last('res')
    sink.finished(call.callId, { text: '收到，我去排查一下。', status: 'completed', toolCalls: 0 })
    await flush()
    expect(t.dsh.continued).toEqual([{ callId: call.callId, text: expect.stringContaining('没有调用任何工具') }])
    expect(t.lines().at(-1)).toBe('progress:研究员:收到，我去排查一下。')
  })

  it('两位幕僚互相客套 6 次后暂停自动叫人，主人一说话恢复', async () => {
    const t = setup()
    await t.engine.start()
    t.engine.ownerSay('@研究员 跟谋士打个招呼')
    await flush()
    let speaker = 'res'
    for (let i = 0; i < 12 && !t.engine.view().paused; i++) {
      const { call, sink } = t.dsh.last(speaker)
      const other = speaker === 'res' ? '谋士' : '研究员'
      sink.finished(call.callId, { text: `@${other} 好的，收到`, status: 'completed', toolCalls: 0 })
      await flush()
      speaker = speaker === 'res' ? 'adv' : 'res'
    }
    const pausedLine = t.engine.ledger.all().filter(line => line.event === 'paused')
    expect(pausedLine).toHaveLength(1)
    // The pause is explicit in the view: its reason is that line, with when it started and how many calls wait.
    expect(t.engine.view().paused).toEqual({ reason: pausedLine[0]!.text, since: expect.any(Number), parked: 1, seq: pausedLine[0]!.seq })
    expect(pausedLine[0]!.text).toMatch(/^已暂停自动叫人：/)
    // It survives a restart of the engine (the scheduler state keeps the reason).
    const again = setup({ dir: t.dir })
    await again.engine.start()
    expect(again.engine.view().paused).toMatchObject({ reason: pausedLine[0]!.text, parked: 1 })
    again.engine.dispose()
    const before = t.dsh.calls.length
    t.engine.ownerSay('继续，研究员先说结论')
    await flush()
    expect(t.engine.view().paused).toBeUndefined()
    expect(t.dsh.calls.length).toBeGreaterThan(before)
  })

  it('240 秒没动静记超时；有动静就重新计时', async () => {
    let now = 1_000_000
    const t = setup({ now: () => now })
    await t.engine.start()
    t.engine.ownerSay('@研究员 查一下')
    await flush()
    const { call, sink } = t.dsh.last('res')
    now += GROUP_LIMITS.replyTimeoutMs - 1000
    sink.touched(call.callId)
    now += 2000
    t.engine.tick()
    expect(t.engine.ledger.all().some(line => line.event === 'missed')).toBe(false)
    now += GROUP_LIMITS.replyTimeoutMs
    t.engine.tick()
    expect(t.engine.ledger.all().filter(line => line.event === 'missed')).toHaveLength(1)
    expect(t.engine.view().members.find(member => member.memberId === 'res')!.status).toBe('missed')
    // The late answer still lands.
    sink.finished(call.callId, { text: '迟到的结论', status: 'completed', toolCalls: 0 })
    expect(t.lines().at(-1)).toBe('message:研究员:迟到的结论')
  })
})

describe('叫停', () => {
  it('停一位成员：取消它在跑的回合，迟到的上报不入账本；全部停止也一样', async () => {
    const t = setup()
    await t.engine.start()
    t.engine.ownerSay('@工程师 @研究员 跑一下评测')
    await flush()
    const eng = t.codex.last('eng'), res = t.dsh.last('res')
    t.engine.stop('eng')
    expect(t.codex.cancelled).toEqual([eng.call.callId])
    expect(t.lines().at(-1)).toBe('event:SuperHub:主人叫停了 工程师 在本群的工作。')
    eng.sink.finished(eng.call.callId, { text: '跑完了', status: 'cancelled', toolCalls: 0 })
    expect(t.lines().some(line => line.includes('跑完了'))).toBe(false)
    t.engine.stop()
    expect(t.dsh.cancelled).toEqual([res.call.callId])
    expect(t.engine.view().members.every(member => member.status === 'idle')).toBe(true)
  })
})

describe('重启', () => {
  it('仍在跑的回合续上（不重复执行、不写中断），没续上的写中断，排队的照常开始', async () => {
    const dir = temp()
    const first = setup({ dir })
    await first.engine.start()
    first.engine.ownerSay('@研究员 查计费')
    first.engine.ownerSay('@研究员 顺便查配额')
    first.engine.ownerSay('@工程师 跑评测')
    await flush()
    const res = first.dsh.last('res'), eng = first.codex.last('eng')
    res.sink.tool(res.call.callId, { name: 'bash', team: false })
    first.engine.dispose()

    const dsh = new FakeRunner(), codex = new FakeRunner()
    dsh.alive.add(res.call.callId)
    const second = setup({ dir, dsh, codex })
    await second.engine.start()
    await flush()
    expect(dsh.reattached.map(call => [call.callId, call.member.id, call.identity.startsWith('〔群成员身份〕你是「研究员」')])).toEqual([[res.call.callId, 'res', true]])
    expect(codex.reattached.map(call => call.callId)).toEqual([eng.call.callId])
    // The engineer's turn could not be resumed; the researcher's still runs and was not started again.
    expect(second.lines().filter(line => line.startsWith('event:'))).toEqual(['event:SuperHub:工程师 的工作因重启中断了；还需要的话可以让它接着做。'])
    expect(dsh.calls).toHaveLength(0)
    dsh.sinks.get(res.call.callId)!.finished(res.call.callId, { text: '计费按 token。', status: 'completed', toolCalls: 1 })
    await flush()
    expect(second.lines().at(-1)).toBe('message:研究员:计费按 token。')
    // Its queued call starts next, with only the lines it has not seen.
    expect(dsh.calls.map(call => call.member.id)).toEqual(['res'])
    expect(dsh.calls[0]!.prompt).toContain('#2 主人：@研究员 顺便查配额')
    expect(dsh.calls[0]!.prompt).not.toContain('#1 主人')
  })

  it('补读期间运行器报来的结束，在调度器续上之后再处理', async () => {
    const dir = temp()
    const first = setup({ dir })
    await first.engine.start()
    first.engine.ownerSay('@研究员 查计费')
    await flush()
    const res = first.dsh.last('res')
    first.engine.dispose()
    const dsh = new FakeRunner()
    dsh.reattach = async (call, sink) => { sink.finished(call.callId, { text: '不在时做完了', status: 'completed', toolCalls: 2 }); return true }
    const second = setup({ dir, dsh })
    await second.engine.start()
    expect(second.lines()).toEqual(['message:主人:@研究员 查计费', 'message:研究员:不在时做完了'])
    expect(res.call.callId).toBeTruthy()
  })
})

describe('名册、视图与送达失败', () => {
  it('view 带成员状态与本群待批准命令；送达失败记为没能答完', async () => {
    const t = setup()
    await t.engine.start()
    t.codex.refuse = '当前宿主没有可用的 Codex'
    t.engine.ownerSay('@工程师 跑一下')
    await flush()
    await flush()
    expect(t.lines().at(-1)).toMatch(/^event:SuperHub:工程师 没能答完：工程师 没收到：当前宿主没有可用的 Codex/)
    const view = t.engine.view()
    expect(view.members.map(member => [member.memberId, member.name, member.kind, member.admin, member.status])).toEqual([
      ['liaison', '接口人', 'dsh', true, 'idle'], ['eng', '工程师', 'codex', false, 'idle'], ['res', '研究员', 'dsh', false, 'idle'], ['adv', '谋士', 'dsh', false, 'idle']])
    expect(view.approvals).toEqual([expect.objectContaining({ id: 'a1', sessionId: 'g1', memberId: 'eng' })])
    // Each member carries its duty in this workspace (the @ menu needs nothing else).
    expect(view.members.map(member => member.duty)).toEqual([undefined, '效果评测', '调研', '出主意'])
  })

  it('成员在做什么：最近的工具（隐去密钥、截短）和最近的中途发言；回合结束就清掉', async () => {
    const t = setup()
    await t.engine.start()
    t.engine.ownerSay('@工程师 跑一下 arkcli')
    await flush()
    const eng = t.codex.last('eng')
    const secret = 'sk-' + 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z'
    eng.sink.tool(eng.call.callId, { name: 'shell', team: false, detail: `ARK_API_KEY=${secret} arkcli endpoint list\n  --region cn-beijing ` + 'x'.repeat(300) })
    eng.sink.stepped(eng.call.callId, '我先列一下端点，\n稍等。')
    await flush()
    const doing = t.engine.view().members.find(member => member.memberId === 'eng')!
    expect(doing.tool).toMatchObject({ name: 'shell', at: expect.any(Number) })
    expect(doing.tool!.detail).toMatch(/^ARK_API_KEY=‹已隐去› arkcli endpoint list --region cn-beijing x+…$/)
    expect(doing.tool!.detail).not.toContain(secret)
    expect(doing.tool!.detail!.length).toBeLessThanOrEqual(161)
    expect(doing.progress).toMatchObject({ text: '我先列一下端点， 稍等。' })
    eng.sink.finished(eng.call.callId, { text: '列好了', status: 'completed', toolCalls: 1 })
    await flush()
    const after = t.engine.view().members.find(member => member.memberId === 'eng')!
    expect(after.tool).toBeUndefined()
    expect(after.progress).toBeUndefined()
  })

  it('重启后在跑的成员的中途发言从账本补上', async () => {
    const t = setup()
    await t.engine.start()
    t.engine.ownerSay('@研究员 查计费')
    await flush()
    const res = t.dsh.last('res')
    res.sink.tool(res.call.callId, { name: 'bash', team: false, detail: 'curl https://example.com/price' })
    res.sink.stepped(res.call.callId, '正在查官网的价目表')
    res.sink.tool(res.call.callId, { name: 'web_search', team: false, detail: '方舟 计费' })
    await flush()
    t.engine.dispose()
    t.dsh.alive.add(res.call.callId)
    const again = setup({ dir: t.dir, dsh: t.dsh })
    await again.engine.start()
    const member = again.engine.view().members.find(row => row.memberId === 'res')!
    expect(member.status).toBe('speaking')
    expect(member.progress).toMatchObject({ text: '正在查官网的价目表' })
    expect(member.tool).toBeUndefined()
  })

  it('幕僚离开工作区：在跑的回合取消，离群', async () => {
    const t = setup()
    await t.engine.start()
    t.engine.ownerSay('@谋士 想想')
    await flush()
    const adv = t.dsh.last('adv')
    t.setRoster(ROSTER.filter(member => member.id !== 'adv'))
    t.engine.refreshMembers()
    expect(t.dsh.cancelled).toEqual([adv.call.callId])
    expect(t.engine.view().members.map(member => member.memberId)).toEqual(['liaison', 'eng', 'res'])
  })

  it('调度状态原子存盘', async () => {
    const t = setup()
    await t.engine.start()
    t.engine.ownerSay('@研究员 查一下')
    await flush()
    const saved = JSON.parse(readFileSync(join(t.dir, 'group', 'scheduler.json'), 'utf8'))
    expect(saved).toMatchObject({ version: 1, state: { version: 1, calls: [expect.objectContaining({ memberId: 'res', status: 'speaking' })] } })
  })
})

describe('提示与身份', () => {
  it('身份写明分工、经验、管理员说明与群规则', () => {
    const text = memberIdentity({ id: 'eng', name: '工程师', kind: 'codex', brief: '写代码', duty: '效果评测', memories: ['先跑 --help'] }, { workspaceName: '方舟评测', goal: '', title: 't' }, '/p')
    expect(text).toContain('你是「工程师」，在工作区「方舟评测」的群聊里。')
    expect(text).toContain('在本工作区的分工：效果评测')
    expect(text).toContain('- 先跑 --help')
    expect(text).toContain('/p')
    expect(text).not.toContain(GROUP_ADMIN_NOTE)
    // How results reach the owner's 「工单交付」: linked files and a report's first line.
    expect(text).toContain(GROUP_DELIVERY)
    expect(GROUP_DELIVERY).toMatch(/\[名字\]\(相对路径\).*工单回报.*阶段回报/)
  })

  it('重开会话时看最近几行；没有新消息时明说', () => {
    const base = { member: ROSTER[2]!, members: ROSTER, info: { workspaceName: 'w', goal: '', title: 't' }, start: { note: '主人 @ 了你', coAnswering: [] }, results: [], busy: [] }
    expect(memberPrompt({ ...base, lines: [], fresh: false })).toContain('群里没有新消息。')
    expect(memberPrompt({ ...base, lines: [{ seq: 1, at: '', kind: 'event', speakerId: 'host', author: 'SuperHub', text: '已暂停', mentions: [] }], fresh: true }))
      .toContain('群里最近的消息：\n#1 [已暂停]')
  })
})

describe('groupRoster 与 members.json', () => {
  const staff = (id: string, name: string, duty = '', workspaceId = 'w1'): StaffMember => ({ id, name, brief: name + '的职责', memberships: [{ workspaceId, duty }] })
  it('接口人当管理员排第一；执行方式与模型按幕僚卡；远程、叫不到、重名、别的工作区的跳过', () => {
    const roster = groupRoster({ workspaceId: 'w1', liaisonName: '接口人',
      staff: [staff('engineer', '工程师', '效果评测'), staff('researcher', '研究员'), staff('advisor', '谋士'), staff('remote-op', '外务'), staff('x', '@坏名'), staff('dup', '研究员'), staff('other', '别区', '', 'w2'), staff('own', '专属')],
      native: [{ id: 'engineer', executor: 'codex' }, { id: 'researcher', executor: 'dsh', model: 'zhipu/glm-5.3', reasoningEffort: 'high' }, { id: 'advisor', executor: 'dsh' }, { id: 'remote-op', executor: 'remote' }],
      defaults: { liaison: { provider: 'deepseek', model: 'deepseek-v4' }, liaisonPinned: true },
      context: id => id === 'researcher' ? { workspaceId: 'w1', staffId: id, name: '研究员', brief: '调研', duty: '查资料', memories: [{ id: 'm', text: '先看官方文档' }], token: 't' } : undefined })
    expect(roster).toEqual([
      { id: 'liaison', name: '接口人', admin: true, kind: 'dsh', model: { provider: 'deepseek', model: 'deepseek-v4' } },
      { id: 'engineer', name: '工程师', kind: 'codex', brief: '工程师的职责', duty: '效果评测' },
      { id: 'researcher', name: '研究员', kind: 'dsh', brief: '调研', duty: '查资料', memories: ['先看官方文档'], model: { provider: 'zhipu', model: 'glm-5.3', reasoningEffort: 'high' }, token: 't' },
      { id: 'advisor', name: '谋士', kind: 'dsh', brief: '谋士的职责', model: { provider: 'deepseek', model: 'deepseek-v4' } },
      { id: 'own', name: '专属', kind: 'dsh', brief: '专属的职责', model: { provider: 'deepseek', model: 'deepseek-v4' } },
    ])
  })

  it('全局角色卡决定工作节点的执行器，旧 SSH 和未知执行器不降级', () => {
    const local = {location:{deviceId:'second',directory:'/node'},coding:true,online:true,orders:true}
    const roster = groupRoster({workspaceId:'w1',staff:[{...staff('eng','工程师'),...local},{...staff('ssh','旧版'),...local},
      {...staff('unknown','未知'),...local}],native:[{id:'eng',executor:'claude-code'},{id:'ssh',executor:'remote'},
        {id:'unknown',executor:'future' as 'dsh'}], defaults:{liaisonPinned:false}})
    expect(roster).toHaveLength(2)
    expect(roster[1]).toMatchObject({...local,kind:'claude-code'})
  })

  it('不超过 12 人', () => {
    const many = Array.from({ length: 20 }, (_, i) => staff('s' + i, '幕僚' + i))
    expect(groupRoster({ workspaceId: 'w1', staff: many, native: [], defaults: { liaisonPinned: false } })).toHaveLength(GROUP_LIMITS.maxMembers)
  })

  it('members.json：成员会话与在跑的投递原子存取，重新打开后还在', () => {
    const dir = temp()
    const sessions = new GroupMemberSessions(dir)
    sessions.setMember('eng', { kind: 'codex', cwd: '/p', session: 'thread-1' })
    sessions.setLive('c1', { memberId: 'res', session: 's', request: 'r', push: 1 })
    sessions.advanceLive('c1', 7)
    sessions.advanceLive('c1', 3)
    const reopened = new GroupMemberSessions(dir)
    expect(reopened.member('eng')).toMatchObject({ kind: 'codex', cwd: '/p', session: 'thread-1' })
    expect(reopened.live('c1')).toMatchObject({ memberId: 'res', request: 'r', push: 1, eventSeq: 7 })
    reopened.clearLive('c1')
    expect(new GroupMemberSessions(dir).lives()).toEqual({})
  })
})

/** A runner whose running calls take owner words (`answer` decides each one). */
class SteerRunner extends FakeRunner {
  steered: { callId: string; id: string; text: string }[] = []
  answer: 'steered' | 'pending' | 'rejected' = 'steered'
  steer(callId: string, words: { id: string; text: string }) {
    this.steered.push({ callId, ...words })
    return Promise.resolve(this.answer)
  }
}

describe('主人的话立即送到正在干活的成员（steer）', () => {
  it('被点名的成员在干活：送进它在跑的回合（带它没读过的新行），记已读，不另开一次', async () => {
    const dsh = new SteerRunner()
    const t = setup({ dsh })
    await t.engine.start()
    t.engine.ownerSay('@研究员 查计费')
    await flush()
    const res = t.dsh.last('res')
    t.engine.liaisonSay('研究员在查，别急', { ref: 'n1' })
    const { line, deliveries } = t.engine.say('@研究员 先查包月的', { requestId: 'r2' })
    expect(deliveries.map(row => row.memberId)).toEqual(['res'])
    await expect(deliveries[0]!.outcome).resolves.toBe('steered')
    await flush()
    expect(t.engine.deliveryOf(line.seq)).toEqual([{ memberId: 'res', outcome: 'steered' }])
    expect(dsh.steered).toEqual([{ callId: res.call.callId, id: `steer-${line.seq}`, text: expect.stringContaining('#3 主人：@研究员 先查包月的') }])
    expect(dsh.steered[0]!.text).toContain('#2 接口人：研究员在查，别急')
    expect(t.engine.ledger.seen('res')).toBe(line.seq)
    res.sink.finished(res.call.callId, { text: '包月 99 元', status: 'completed', toolCalls: 1 })
    await flush()
    expect(t.dsh.count('res')).toBe(1)
    // The same request again is not said twice.
    expect(t.engine.say('@研究员 先查包月的', { requestId: 'r2' }).line.seq).toBe(line.seq)
    expect(t.engine.ledger.all().filter(row => row.requestId === 'r2')).toHaveLength(1)
  })

  it('没有在干活的成员照常开一次；送不进（rejected）就排队，回合一结束主人的话先到', async () => {
    const dsh = new SteerRunner()
    dsh.answer = 'rejected'
    const t = setup({ dsh })
    await t.engine.start()
    const first = t.engine.say('@研究员 查计费')
    await expect(first.deliveries[0]!.outcome).resolves.toBe('started')
    await flush()
    expect(t.engine.deliveryOf(first.line.seq)).toEqual([{ memberId: 'res', outcome: 'started' }])
    const res = t.dsh.last('res')
    const { line, deliveries } = t.engine.say('@研究员 换个方向')
    await expect(deliveries[0]!.outcome).resolves.toBe('queued')
    await flush()
    // Read back for the owner's line (also after the engine is rebuilt): it waits behind the member's current work.
    expect(t.engine.deliveryOf(line.seq)).toEqual([{ memberId: 'res', outcome: 'queued' }])
    expect(JSON.parse(readFileSync(join(t.dir, 'group', 'deliveries.json'), 'utf8')).lines[String(line.seq)]).toEqual([{ memberId: 'res', outcome: 'queued' }])
    expect(t.engine.view().members.find(row => row.memberId === 'res')).toMatchObject({ status: 'speaking', queued: 1 })
    res.sink.finished(res.call.callId, { text: '查完了', status: 'completed', toolCalls: 1 })
    await flush()
    expect(t.dsh.count('res')).toBe(2)
    expect(t.dsh.last('res').call.prompt).toContain(`#${line.seq} 主人：@研究员 换个方向`)
    // Its next call answers the words that waited.
    expect(t.engine.deliveryOf(line.seq)).toEqual([{ memberId: 'res', outcome: 'started' }])
  })

  it('运行器不支持送进去：直接排队（第 3 阶段的行为）', async () => {
    const t = setup()
    await t.engine.start()
    t.engine.ownerSay('@研究员 查计费')
    await flush()
    const { deliveries } = t.engine.say('@研究员 顺便查配额')
    await expect(deliveries[0]!.outcome).resolves.toBe('queued')
  })
})

describe('宿主代写的行、被叫前的核对', () => {
  it('liaisonSay 的 @ 叫人；没叫到人时 callAdmin 叫接口人自己，提示里带上那一行（含主人原话）', async () => {
    const t = setup()
    await t.engine.start()
    const handed = t.engine.liaisonSay('我把这件事交给你：查端点。', { workOrderId: 'd1', ref: 'start-1', quote: { label: '主人原话', text: '看看 arkcli 能不能列端点' }, onBehalfOfOwner: true,
      callAdmin: '主人交给你这张工单，按分工 @ 成员' })
    await flush()
    expect(t.engine.liaisonSay('again', { ref: 'start-1' }).seq).toBe(handed.seq)
    const liaison = t.dsh.last('liaison')
    expect(liaison.call.workOrderId).toBe('d1')
    expect(liaison.call.prompt).toContain('这次：主人交给你这张工单，按分工 @ 成员。')
    expect(liaison.call.prompt).toContain('#1 接口人：我把这件事交给你：查端点。\n主人原话：\n> 看看 arkcli 能不能列端点')
    const named = t.engine.liaisonSay('@工程师 你来跑', { workOrderId: 'd2', ref: 'start-2', callAdmin: '不该叫我' })
    await flush()
    expect(t.codex.last('eng').call.workOrderId).toBe('d2')
    expect(t.dsh.count('liaison')).toBe(1)
    expect(named.mentions).toEqual(['eng'])
  })

  it('admit 拒绝（额度用完等）：这一次不叫，账本记没能答完并带工单', async () => {
    const t = setup()
    const refusals: string[] = []
    const engine = new GroupEngine({ scope: 'brain', workspaceId: 'w1', groupId: 'g2', dir: join(t.dir, 'g2'), workDir: () => t.dir, info: () => ({ workspaceName: 'w', goal: '', title: 't' }),
      roster: () => ROSTER, runners: { dsh: t.dsh, codex: t.codex }, onEffects: rows => t.effects.push(...rows),
      admit: call => { refusals.push(call.member.id); return call.workOrderId ? '这张工单的对话额度已用完' : undefined } })
    engines.push(engine)
    await engine.start()
    engine.ownerSay('@研究员 查', { workOrderId: 'd1' })
    await flush()
    await flush()
    expect(t.dsh.count('res')).toBe(0)
    expect(engine.ledger.all().at(-1)).toMatchObject({ kind: 'event', event: 'failed', workOrderId: 'd1', text: expect.stringContaining('这张工单的对话额度已用完') })
    expect(t.effects.find(effect => effect.type === 'event')).toMatchObject({ memberId: 'res', workOrderId: 'd1' })
    engine.ownerSay('@研究员 随便聊聊')
    await flush()
    expect(t.dsh.count('res')).toBe(1)
    expect(refusals).toEqual(['res', 'res'])
  })

  it('note 只记一行不叫人，按 ref / 请求号去重；名册里已不在的人被叫时记为不在本群', async () => {
    const t = setup()
    await t.engine.start()
    const held = t.engine.note({ speaker: 'owner', text: '可以收单了', requestId: 'r9', workOrderId: 'd1' })
    expect(t.engine.note({ speaker: 'owner', text: '可以收单了', requestId: 'r9' }).seq).toBe(held.seq)
    t.engine.note({ speaker: 'liaison', text: '这句话像是要收单。', ref: 'command-r9' })
    await flush()
    expect(t.dsh.calls).toHaveLength(0)
    expect(t.lines()).toEqual(['message:主人:可以收单了', 'message:接口人:这句话像是要收单。'])
    t.engine.callOwnerLine(held.seq)
    await flush()
    expect(t.dsh.last('liaison').call.prompt).toContain('#1 主人：可以收单了')
    t.setRoster(ROSTER.filter(member => member.id !== 'adv'))
    t.engine.ownerSay('@谋士 想想')
    await flush()
    await flush()
    expect(t.lines().some(line => line.includes('谋士 没能答完：这位成员已不在本群'))).toBe(true)
  })
})

describe('成员发言里链接的文件', () => {
  it('only files the member links inside the working directory become attachments; host-written lines never do', async () => {
    const t = setup()
    const work = join(t.dir, 'project')
    mkdirSync(join(work, 'docs'), { recursive: true })
    mkdirSync(join(work, '.secret'), { recursive: true })
    writeFileSync(join(work, '报名表.md'), '# 报名表\n')
    writeFileSync(join(work, 'docs', 'index.html'), '<h1>hi</h1>')
    writeFileSync(join(work, '.secret', 'key.md'), 'x')
    writeFileSync(join(work, 'run.sh'), 'echo')
    writeFileSync(join(t.dir, 'outside.md'), 'x')
    symlinkSync(join(t.dir, 'outside.md'), join(work, 'link.md'))
    expect(linkedGroupFiles('[打开报名表](报名表.md) [页](docs/index.html) [k](.secret/key.md) [s](run.sh) [o](../outside.md) [l](link.md) [a](/etc/passwd.md) [m](missing.md)', work))
      .toEqual([{ name: '打开报名表', path: join(work, '报名表.md'), size: 12 }, { name: '页', path: join(work, 'docs', 'index.html'), size: 11 }])
    await t.engine.start()
    t.engine.ownerSay('@工程师 整理报名表 [打开报名表](报名表.md)')
    await flush()
    const eng = t.codex.last('eng')
    eng.sink.finished(eng.call.callId, { text: '报名表已整理好。[打开报名表](报名表.md)', status: 'completed', toolCalls: 1 })
    await flush()
    const lines = t.engine.ledger.all()
    expect(lines[0]!.attachments).toBeUndefined()
    expect(lines.at(-1)).toMatchObject({ author: '工程师', attachments: [{ name: '打开报名表', path: join(work, '报名表.md') }] })
    const handed = t.engine.liaisonSay('@工程师 参考 [打开报名表](报名表.md)', { ref: 'start-x' })
    expect(handed.attachments).toBeUndefined()
  })
})

/** 假个人记忆：给研究员准备一条记忆；能用的读者由测试决定。 */
function fakeMemory(allowed: Set<string>) {
  const prepared: MemoryTurnContext[] = [], stamped: { artifactId: string; turnId: string; refs: readonly MemoryRef[] }[] = []
  const refs: MemoryRef[] = [{ factId: 'f-1', revision: 1 }]
  const memory: NonNullable<GroupEngineOptions['memory']> = {
    async prepareTurn(context) {
      prepared.push(context)
      return { turnId: context.turnId, reader: context.reader, epoch: 1, facts: [], refs, text: `${MEMORY_BINDING}[["f-1",1]]\n- 主人有一本青岚谱字帖`, outcome: 'used' }
    },
    assertCurrent() {}, recordDelivery() {},
    usable: (_refs, reader) => allowed.has(reader.principal.kind === 'liaison' ? 'liaison' : reader.principal.staffId),
    historyUsable: (_refs, reader) => allowed.has(reader.principal.kind === 'liaison' ? 'liaison' : reader.principal.staffId),
    turnRefs: () => [],
    stampArtifact: (artifactId, turnId, extra) => { stamped.push({ artifactId, turnId, refs: extra ?? [] }); return [...extra ?? []] },
  }
  return { memory, prepared, stamped, refs }
}

describe('个人记忆在群里', () => {
  it('memoryInOrders 关着时（② 的做法）只给非工单的 DSH 成员回合准备记忆，读者是名册里的接收者；Codex 与工单回合不准备', async () => {
    const fake = fakeMemory(new Set(['res', 'liaison']))
    const t = setup({ memory: fake.memory, memoryInOrders: () => false })
    await t.engine.start()
    const owner = t.engine.ownerSay('@研究员 我有哪本字帖？')
    await flush()
    const res = t.dsh.last('res').call
    expect(fake.prepared).toHaveLength(1)
    expect(fake.prepared[0]).toMatchObject({ reader: { principal: { kind: 'staff', staffId: 'res' }, executor: 'dsh', workspaceId: 'w1' },
      ownerText: '@研究员 我有哪本字帖？', currentSource: { sourceId: `group:g1:${owner.seq}`, channel: 'group', messageId: 'g-' + owner.seq } })
    expect(res.memory?.prepared?.outcome).toBe('used')
    t.engine.ownerSay('@工程师 跑一下测试')
    await flush()
    expect(t.codex.last('eng').call.memory?.prepared).toBeUndefined()
    t.engine.ownerSay('@谋士 看看工单', { workOrderId: 'o1' })
    await flush()
    expect(t.dsh.last('adv').call.memory?.prepared).toBeUndefined()
    expect(fake.prepared).toHaveLength(1)
  })

  it('memoryInOrders 关着时，用了记忆的成员回复盖上记忆印章；没权限的成员、Codex 和工单回合都看不到这一行，接口人能看到', async () => {
    const fake = fakeMemory(new Set(['res', 'liaison']))
    const t = setup({ memory: fake.memory, memoryInOrders: () => false })
    await t.engine.start()
    t.engine.ownerSay('@研究员 我有哪本字帖？')
    await flush()
    const { call, sink } = t.dsh.last('res')
    sink.finished(call.callId, { text: '你有一本青岚谱字帖', toolCalls: 0, status: 'completed' })
    const line = t.engine.ledger.all().find(row => row.text === '你有一本青岚谱字帖')!
    expect(line.memoryRefs).toEqual(fake.refs)
    expect(fake.stamped).toEqual([{ artifactId: `group-line:g1:${line.traceId ?? 'initial'}:${line.seq}`, turnId: expect.stringContaining('group:g1:'), refs: fake.refs }])

    t.engine.ownerSay('@谋士 上面说了什么？')
    await flush()
    expect(t.dsh.last('adv').call.prompt).not.toContain('青岚谱')
    t.engine.ownerSay('@工程师 上面说了什么？')
    await flush()
    expect(t.codex.last('eng').call.prompt).not.toContain('青岚谱')
    expect(t.engine.projectLiaisonHistory(t.engine.ledger.all(), t.engine.ledger.lastSeq).map(row => row.text)).toContain('你有一本青岚谱字帖')
    expect(t.engine.projectLiaisonHistory(t.engine.ledger.all(), t.engine.ledger.lastSeq, 'o1').map(row => row.text)).not.toContain('你有一本青岚谱字帖')
    // 交接协调写出的追问和交办不带记忆标记，所以它的输入里没有带记忆的行。
    expect(t.engine.projectLiaisonGaps(t.engine.ledger.all(), t.engine.ledger.lastSeq).lines.map(row => row.text)).not.toContain('你有一本青岚谱字帖')
  })

  it('权限收回后，接口人历史里也滤掉这一行；没有记忆服务时带印章的行一律不给', async () => {
    const allowed = new Set(['res', 'liaison'])
    const fake = fakeMemory(allowed)
    const dir = temp()
    const t = setup({ dir, memory: fake.memory })
    await t.engine.start()
    t.engine.ownerSay('@研究员 我有哪本字帖？')
    await flush()
    const { call, sink } = t.dsh.last('res')
    sink.finished(call.callId, { text: '你有一本青岚谱字帖', toolCalls: 0, status: 'completed' })
    allowed.delete('liaison')
    expect(t.engine.projectLiaisonHistory(t.engine.ledger.all(), t.engine.ledger.lastSeq).map(row => row.text)).not.toContain('你有一本青岚谱字帖')
    t.engine.dispose()
    const plain = setup({ dir })
    await plain.engine.start()
    plain.engine.ownerSay('@研究员 刚才说了什么？')
    await flush()
    expect(plain.dsh.last('res').call.prompt).not.toContain('青岚谱')
  })
})

describe('个人记忆的二次转述', () => {
  /** 只有研究员这一回合真的召回了记忆；其余成员靠回放读到。 */
  function recallFor(allowed: Set<string>, recaller: string) {
    const fake = fakeMemory(allowed)
    const base = fake.memory.prepareTurn
    fake.memory.prepareTurn = async (context, signal) => context.reader.principal.kind === 'staff' && context.reader.principal.staffId === recaller
      ? base(context, signal) : {turnId: context.turnId, reader: context.reader, epoch: 1, facts: [], refs: [], text: '', outcome: 'not-needed'}
    return fake
  }

  it('同区成员读到带印章的群行后自己转述：它的发言也盖章，Codex 读不到', async () => {
    const fake = recallFor(new Set(['res', 'adv', 'liaison']), 'res')
    const t = setup({ memory: fake.memory })
    await t.engine.start()
    t.engine.ownerSay('@研究员 我有哪本字帖？')
    await flush()
    const first = t.dsh.last('res')
    first.sink.finished(first.call.callId, { text: '你有一本青岚谱字帖', toolCalls: 0, status: 'completed' })
    t.engine.ownerSay('@谋士 把上面研究员说的复述一遍')
    await flush()
    const adv = t.dsh.last('adv')
    expect(adv.call.prompt).toContain('青岚谱')
    expect(adv.call.memory?.prepared?.outcome).toBe('not-needed')
    expect(adv.call.memory?.inputRefs).toEqual(fake.refs)
    adv.sink.finished(adv.call.callId, { text: '研究员说的是青岚谱', toolCalls: 0, status: 'completed' })
    const retold = t.engine.ledger.all().find(row => row.text === '研究员说的是青岚谱')!
    expect(retold.memoryRefs).toEqual(fake.refs)
    t.engine.ownerSay('@工程师 上面说了什么？')
    await flush()
    expect(t.codex.last('eng').call.prompt).not.toContain('青岚谱')
  })

  it('这场原生会话以前放进过、仍可续用的记忆：本回合没召回，发言照样盖章', async () => {
    const fake = recallFor(new Set(['res', 'liaison']), 'nobody')
    const t = setup({ memory: fake.memory })
    await t.engine.start()
    t.engine.sessions.setMember('res', { kind: 'dsh', cwd: join(t.dir, 'project'), session: 'native-res', memory: fake.refs })
    t.engine.ownerSay('@研究员 随便聊聊')
    await flush()
    const res = t.dsh.last('res')
    expect(res.call.memory?.prepared?.outcome).toBe('not-needed')
    res.sink.finished(res.call.callId, { text: '还记得那本青岚谱吗', toolCalls: 0, status: 'completed' })
    expect(t.engine.ledger.all().find(row => row.text === '还记得那本青岚谱吗')!.memoryRefs).toEqual(fake.refs)
  })
})

describe('派生内容不外泄个人记忆（④）', () => {
  const MARK = 'MEMTEST-青岚谱-4242'
  const owned = (t: ReturnType<typeof setup>) => t.engine.ledger.all().filter(row => row.ref?.startsWith('memory-note:'))

  it('memoryInOrders 开着：工单里的 DSH 成员回合也准备记忆（读者是执行者），Codex 永远不准备', async () => {
    const fake = fakeMemory(new Set(['res', 'liaison']))
    const t = setup({ memory: fake.memory })
    await t.engine.start()
    t.engine.ownerSay('@研究员 按我的情况排一下', { workOrderId: 'o1' })
    await flush()
    expect(fake.prepared.at(-1)).toMatchObject({ workOrderId: 'o1', allowWorkOrder: true, reader: { principal: { kind: 'staff', staffId: 'res' } } })
    const res = t.dsh.last('res')
    expect(res.call.memory?.orders).toBe(true)
    res.sink.finished(res.call.callId, { text: '按青岚谱排好了', toolCalls: 0, status: 'completed' })
    expect(t.engine.ledger.all().find(row => row.text === '按青岚谱排好了')?.memoryRefs).toEqual(fake.refs)
    t.engine.ownerSay('@工程师 也看看', { workOrderId: 'o1' })
    await flush()
    expect(t.codex.last('eng').call.memory?.prepared).toBeUndefined()
    expect(t.codex.last('eng').call.prompt).not.toContain('青岚谱')
    expect(fake.prepared.filter(row => row.reader.principal.kind === 'staff' && row.reader.principal.staffId === 'eng')).toEqual([])
  })

  it('带标记的宿主行、带引文的交办行回放给 Codex 和被排除的成员时都被过滤，同区可用的成员照常读到', async () => {
    const fake = fakeMemory(new Set(['res', 'liaison']))
    const t = setup({ memory: fake.memory })
    await t.engine.start()
    t.engine.note({ speaker: 'liaison', host: true, text: '宿主说明 ' + MARK, memoryRefs: fake.refs })
    t.engine.note({ speaker: 'liaison', text: '交办 ' + MARK, ref: 'h-quote', quote: { label: '主人原话', text: '帮我看看' }, memoryRefs: fake.refs })
    for (const name of ['工程师', '谋士']) {
      t.engine.ownerSay(`@${name} 上面说了什么？`)
      await flush()
    }
    expect(t.codex.last('eng').call.prompt).not.toContain(MARK)
    expect(t.dsh.last('adv').call.prompt).not.toContain(MARK)
    t.engine.ownerSay('@研究员 上面说了什么？')
    await flush()
    expect(t.dsh.last('res').call.prompt).toContain(MARK)
  })

  it('接口人带私事的交办 @ 了不能用的成员：只按主人原话重拟、发出的请求里没有私事，主人留一次说明', async () => {
    const fake = fakeMemory(new Set(['res', 'liaison']))
    const zones: (readonly MemoryRef[])[] = []
    const t = setup({ memory: fake.memory })
    ;(t.engine as unknown as { options: GroupEngineOptions }).options.memoryZones = refs => { zones.push(refs); return ['健康'] }
    await t.engine.start()
    const line = t.engine.liaisonSay('@工程师 主人的' + MARK + '最近搁置了，按这个排练字时间', { ref: 'h1', quote: { label: '主人原话', text: '帮我排一下这周的练字时间' }, memoryRefs: fake.refs })
    expect(line.memoryRefs).toEqual(fake.refs)
    await flush()
    const eng = t.codex.last('eng')
    expect(eng.call.prompt).not.toContain(MARK)
    expect(eng.call.prompt).toContain('帮我排一下这周的练字时间')
    expect(eng.call.prompt).toContain('请按主人的原话处理这项交办')
    const notes = owned(t)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ speakerId: 'host', ref: `memory-note:group-line:g1:${line.traceId ?? 'initial'}:${line.seq}:eng`, memoryRefs: fake.refs })
    expect(notes[0]!.text).toContain('「健康」的私事')
    expect(notes[0]!.text).toContain('工程师不能用')
    expect(notes[0]!.text).not.toContain(MARK)
    // 同一产物重试只留一次说明；说明本身对无权的成员隐去。
    t.engine.memoryNote({ artifactId: `group-line:g1:${line.traceId ?? 'initial'}:${line.seq}`, artifact: '交办', receiver: { id: 'eng', name: '工程师' }, refs: fake.refs, outcome: 'redraft' })
    expect(owned(t)).toHaveLength(1)
    eng.sink.finished(eng.call.callId, { text: '排好了', toolCalls: 0, status: 'completed' })
    t.engine.ownerSay('@工程师 再看一眼')
    await flush()
    expect(t.codex.last('eng').call.prompt).not.toContain('SuperHub 说明')
    // 可用的同区成员收到原稿。
    t.engine.liaisonSay('@研究员 主人的' + MARK + '最近搁置了', { ref: 'h1b', quote: { label: '主人原话', text: '帮我排一下' }, memoryRefs: fake.refs })
    await flush()
    expect(t.dsh.last('res').call.prompt).toContain(MARK)
  })

  it('去掉私事后找不到主人原话：停下、不叫成员，给主人留“请重新交代”的说明', async () => {
    const fake = fakeMemory(new Set(['res', 'liaison']))
    const t = setup({ memory: fake.memory })
    await t.engine.start()
    const before = t.codex.count('eng')
    t.engine.liaisonSay('@工程师 ' + MARK + ' 就按这个办', { ref: 'h2', memoryRefs: fake.refs })
    await flush()
    await flush()
    expect(t.codex.count('eng')).toBe(before)
    const notes = owned(t)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.text).toContain('已停下')
    expect(notes[0]!.text).not.toContain(MARK)
    expect(t.engine.ledger.all().some(row => row.kind === 'event' && row.event === 'failed' && row.text.includes('等主人重新交代') && !row.text.includes(MARK))).toBe(true)
  })

  it('没有主人原文的工单：简介不涉及私事时按简介重新起草，简介来历不明时停下', async () => {
    const fake = fakeMemory(new Set(['res', 'liaison']))
    const t = setup({ memory: fake.memory })
    const briefs: Record<string, {task: string; memoryRefs?: MemoryRef[]}> = {
      clean: { task: '练字跟进\n整理本周练字安排', memoryRefs: [] }, unknown: { task: '练字跟进\n' + MARK },
    }
    ;(t.engine as unknown as { options: GroupEngineOptions }).options.orderTask = id => briefs[id]!
    await t.engine.start()
    t.engine.liaisonSay('@工程师 请整理成清单：' + MARK, { ref: 'h-clean', workOrderId: 'clean', memoryRefs: fake.refs })
    await flush()
    const prompt = t.codex.last('eng').call.prompt
    expect(prompt).toContain('整理本周练字安排')
    expect(prompt).not.toContain(MARK)
    t.codex.last('eng').sink.finished(t.codex.last('eng').call.callId, { text: '好了', toolCalls: 0, status: 'completed' })
    await flush()
    const before = t.codex.count('eng')
    t.engine.liaisonSay('@工程师 请整理成清单：' + MARK, { ref: 'h-unknown', workOrderId: 'unknown', memoryRefs: fake.refs })
    await flush()
    await flush()
    expect(t.codex.count('eng')).toBe(before)
    expect(owned(t).some(row => row.text.includes('已停下'))).toBe(true)
  })

  it('用过记忆的回合写出的文件登记标记；之后 Codex 用工具读到它，说的话带上同样的标记，无权的成员回放时隐去', async () => {
    const fake = fakeMemory(new Set(['res', 'liaison']))
    const dir = temp()
    const files = memoryFileMarks(join(dir, 'marks.json'))
    const t = setup({ dir, memory: fake.memory, memoryFiles: files })
    mkdirSync(join(dir, 'project', 'plans'), { recursive: true })
    await t.engine.start()
    t.engine.ownerSay('@研究员 按我那本字帖排个重启表')
    await flush()
    const res = t.dsh.last('res')
    writeFileSync(join(dir, 'project', 'plans', '重启表.md'), '# ' + MARK + ' 14 天重启表')
    res.sink.finished(res.call.callId, { text: '写好了 plans/重启表.md', toolCalls: 1, status: 'completed' })
    await flush()
    expect(files.reached('cat plans/重启表.md', join(dir, 'project'))).toEqual(fake.refs)
    t.engine.ownerSay('@工程师 看看项目里有什么')
    await flush()
    const eng = t.codex.last('eng')
    expect(eng.call.prompt).not.toContain(MARK)
    eng.sink.tool(eng.call.callId, { name: 'bash', team: false, detail: 'rg -n 字帖' })
    eng.sink.finished(eng.call.callId, { text: '找到一份 ' + MARK + ' 重启表', toolCalls: 1, status: 'completed' })
    await flush()
    const said = t.engine.ledger.all().findLast(line => line.speakerId === 'eng' && line.kind === 'message')!
    expect(said.memoryRefs).toEqual(fake.refs)
    // 写手（Claude Code 一类、无权）回放时看不到这一行。
    expect(t.engine.memoryVisible(said, { id: 'eng', kind: 'codex' })).toBe(false)
    expect(t.engine.memoryVisible(said, { id: 'res', kind: 'dsh' })).toBe(true)
  })

  it('主人在群里亲口说私事、成员当轮没用记忆就写了文件：抽出私事后，别的回合读到这份文件照样盖章（按原话来源回查）', async () => {
    const fake = fakeMemory(new Set(['res', 'liaison']))
    const quiet = { ...fake.memory, prepareTurn: async (context: MemoryTurnContext) => ({ turnId: context.turnId, reader: context.reader, epoch: 1, facts: [], refs: [], text: '', outcome: 'none' as const }) }
    const dir = temp()
    const extracted = new Map<string, MemoryRef[]>()
    const files = memoryFileMarks(join(dir, 'marks.json'), ids => ids.flatMap(id => extracted.get(id) ?? []))
    const t = setup({ dir, memory: quiet, memoryFiles: files })
    mkdirSync(join(dir, 'project'), { recursive: true })
    await t.engine.start()
    const owner = t.engine.ownerSay('@研究员 我有一本' + MARK + '字帖，最近搁置了，帮我写个重启计划')
    await flush()
    const res = t.dsh.last('res')
    writeFileSync(join(dir, 'project', '练字-重启计划.md'), '# ' + MARK)
    res.sink.finished(res.call.callId, { text: '计划写好了：[练字-重启计划.md](练字-重启计划.md)', toolCalls: 1, status: 'completed' })
    await flush()
    // 还没抽出私事：读到也不并章。
    expect(files.reached('cat 练字-重启计划.md', join(dir, 'project'))).toEqual([])
    extracted.set(`group:g1:${owner.seq}`, fake.refs)
    expect(files.reached('cat 练字-重启计划.md', join(dir, 'project'))).toEqual(fake.refs)
    t.engine.ownerSay('@工程师 看看上一级目录里有什么计划')
    await flush()
    const eng = t.codex.last('eng')
    eng.sink.tool(eng.call.callId, { name: 'bash', team: false, detail: 'cat "' + join(dir, 'project', '练字-重启计划.md') + '"' })
    eng.sink.finished(eng.call.callId, { text: '计划里写着 ' + MARK, toolCalls: 1, status: 'completed' })
    await flush()
    const said = t.engine.ledger.all().findLast(line => line.speakerId === 'eng' && line.kind === 'message')!
    expect(said.memoryRefs).toEqual(fake.refs)
  })

  it('用到私事的交办行带的材料不给无权的成员，回复链上主人的原件照常给', async () => {
    const fake = fakeMemory(new Set(['res', 'liaison']))
    const t = setup({ memory: fake.memory })
    await t.engine.start()
    const mine: ChatInputAttachment = { id: 'a-owner', name: '报价.pdf', kind: 'file', bytes: 10 }
    const derived: ChatInputAttachment = { id: 'a-private', name: '私事.txt', kind: 'file', bytes: 10 }
    const owner = t.engine.note({ speaker: 'owner', text: '帮我核对报价', requestId: 'r-owner', inputAttachments: [mine] })
    t.engine.note({ speaker: 'liaison', text: '@工程师 ' + MARK, ref: 'h3', replyTo: owner.seq, inputAttachments: [derived], memoryRefs: fake.refs })
    const handoff = t.engine.ledger.all().at(-1)!
    t.engine.callFor('eng', { triggerSeq: handoff.seq, note: '接口人请你处理' })
    await flush()
    const eng = t.codex.last('eng').call
    const files = [...eng.inputAttachments ?? [], ...eng.readAttachments ?? []].map(file => file.id)
    expect(files).not.toContain('a-private')
    expect(files).toContain('a-owner')
    expect(eng.prompt).toContain('帮我核对报价')
    expect(eng.prompt).not.toContain(MARK)
  })

  it('交接协调按接口人这位读者读带标记的行；开关关着时退回 ② 的一律不读', async () => {
    const fake = fakeMemory(new Set(['res', 'liaison']))
    const on = setup({ memory: fake.memory })
    await on.engine.start()
    on.engine.note({ speaker: 'liaison', text: '成果 ' + MARK, ref: 'r1', memoryRefs: fake.refs })
    expect(on.engine.projectLiaisonGaps(on.engine.ledger.all(), on.engine.ledger.lastSeq).lines.map(row => row.text)).toContain('成果 ' + MARK)
    const off = setup({ memory: fake.memory, memoryInOrders: () => false })
    await off.engine.start()
    off.engine.note({ speaker: 'liaison', text: '成果 ' + MARK, ref: 'r1', memoryRefs: fake.refs })
    expect(off.engine.projectLiaisonGaps(off.engine.ledger.all(), off.engine.ledger.lastSeq).lines.map(row => row.text)).not.toContain('成果 ' + MARK)
    // 撤掉接口人的权限：协调也读不到。
    const revoked = fakeMemory(new Set(['res']))
    const gone = setup({ memory: revoked.memory })
    await gone.engine.start()
    gone.engine.note({ speaker: 'liaison', text: '成果 ' + MARK, ref: 'r1', memoryRefs: revoked.refs })
    expect(gone.engine.projectLiaisonGaps(gone.engine.ledger.all(), gone.engine.ledger.lastSeq).lines.map(row => row.text)).not.toContain('成果 ' + MARK)
  })
})

it.each(['delivered','revoked','failed'])('group handoff acknowledges only the delivered trigger (%s)',async outcome=>{
  const claims:string[] = [], receipts:string[] = []
  const t = setup({ handoff:{
    admit:call=>{claims.push(call.requestId+'-'+call.callId);return undefined},
    mayDeliver:()=>outcome!=='revoked',
    pickedUp:(order,request,call,member)=>receipts.push([order,request,call,member].join('-')),
  }})
  if (outcome==='failed') t.dsh.refuse='offline'
  await t.engine.start()
  t.engine.dispatchEngagement('follow-wait',['res'],'核对报价','order')
  await flush()
  expect(claims[0]).toContain('follow-wait-')
  expect(receipts.filter(text=>text.includes('follow-wait-'))).toEqual(outcome==='delivered' ? ['order-'+claims[0]+'-研究员'] : [])
})

it('预留后重启可以恢复，派发后重启不重复外发，同一个持久回执只落一次', async () => {
  const initial = setup()
  await initial.engine.start()
  const line = initial.engine.note({speaker:'liaison',workOrderId:'order',text:'评估现有公开材料'})
  const limit = {version:1,order:'order',slots:3,hard:{turns:1},reason:'只剩一个回合'}
  const row = {order:'order',version:1,step:'research',member:'res',attempt:1,input:'v1',kind:'work' as const,reserve:{turns:1}}
  const current = {member:'res',input:'v1',authorized:true,available:true,guarantees:['turns'] as const}
  expect(initial.engine.replayPlan({type:'revise',limit})).toBe('revised')
  expect(initial.engine.replayPlan({type:'reserve',row,current})).toBe('reserved')
  expect(initial.engine.replayPlan({type:'reserve',row:{...row,step:'other',member:'adv'},current:{...current,member:'adv'}})).toBe('exhausted')
  expect(initial.dsh.calls).toHaveLength(0)
  initial.engine.dispose()
  const resumed = setup({dir:initial.dir})
  await resumed.engine.start()
  const event = {type:'dispatch' as const,key:planKey(row),triggerSeq:line.seq,current}
  expect(resumed.engine.replayPlan(event)).toBe('dispatched')
  await flush()
  expect(resumed.dsh.count('res')).toBe(1)
  resumed.engine.dispose()
  const reboot = setup({dir:initial.dir})
  await reboot.engine.start()
  expect(reboot.engine.replayPlan(event)).toBe('dispatched')
  await flush()
  expect(reboot.dsh.count('res')).toBe(0)
})

describe('工单分工的真实成员回合', () => {
  async function plan(options: Parameters<typeof setup>[0] = {}) {
    const t = setup(options)
    await t.engine.start()
    const line = t.engine.note({speaker:'liaison',workOrderId:'order',text:'只核对公开资料',ref:'handoff-placeholder'})
    const limit = {version:1,order:'order',slots:2,hard:{turns:2},reason:'两次独立研究'}
    t.engine.replayPlan({type:'revise',limit})
    const prepare = (member='res') => {
      const row = {order:'order',version:1,step:member,member,attempt:1,input:'v1',kind:'work' as const,reserve:{turns:1}}
      const current = {member,input:'v1',authorized:true,available:true,guarantees:['turns'] as const}
      expect(t.engine.replayPlan({type:'reserve',row,current})).toBe('reserved')
      return {type:'dispatch' as const,key:planKey(row),triggerSeq:line.seq,current,note:'单独核查技术风险'}
    }
    const event = prepare()
    const path = join(t.dir,'group','scheduler.json')
    return {...t,limit,event,path,prepare}
  }

  const location = {deviceId:'laptop',directory:'/remote/engineering'}
  const roster = [ROSTER[0]!, {...ROSTER[2]!,location,orders:true,files:true,online:true,memories:['不应注入的私人经验']}]
  const workDir = () => { throw new Error('不能核对中心目录') }

  it('远程计划通过认领后只传本单公开原话、指令和文本，重启只接回原调用并按用量结算', async () => {
    const remote = new FakeRunner()
    let claimed = ''
    const handoff = {
      planClaimed: (_order:string,_key:string,id:string) => claimed === id,
      admit: ({callId}:{callId:string}) => { claimed = callId; return undefined },
      orderTask: () => ({task:'非公开任务草稿',original:'核对价格，仅供团队讨论'}),
    }
    const t = await plan({roster, remote, handoff, workDir})
    t.engine.note({speaker:'owner',text:'群聊私事'})
    t.engine.ledger.say({kind:'message',speakerId:'owner',author:'我',text:'公开背景',mentions:['res'],workOrderId:'order',
      inputAttachments:[{id:'excluded',name:'不进入计划.md',kind:'file',bytes:10}]})
    t.engine.note({speaker:'owner',text:'其他工单资料', workOrderId:'other'})
    expect(t.engine.replayPlan(t.event)).toBe('dispatched')
    const {call} = remote.last('res')
    expect(call).toMatchObject({callId:claimed,workOrderId:'order',planKey:t.event.key,member:{location}})
    expect(call.group.readContext).toBeUndefined()
    expect(call.prompt).toContain('核对价格，仅供团队讨论')
    expect(call.prompt).toContain(t.event.note)
    expect(call.prompt + call.identity).not.toMatch(/群聊私事|其他工单资料|私人经验|任务草稿|不进入计划.md/)
    expect(call.inputAttachments).toBeUndefined()
    expect(call.readAttachments).toBeUndefined()
    expect(call.deliveryId).toBeTruthy()
    t.engine.dispose()
    remote.alive.add(claimed)
    const restored = setup({dir:t.dir, roster:ROSTER, remote, workDir, handoff})
    await restored.engine.start()
    expect(remote.reattached[0]).toMatchObject({callId:claimed,deliveryId:call.deliveryId,workOrderId:'order',planKey:t.event.key,member:{location}})
    expect(remote.calls).toHaveLength(1)
    expect(restored.dsh.calls).toHaveLength(0)
    remote.last('res').sink.finished(claimed,{text:'报价为 30 元。[报价](报价.md)',status:'completed',toolCalls:2,planUsage:{tools:2,calls:3,actions:1}})
    const reply = restored.engine.ledger.all().at(-1)!
    expect(reply).toMatchObject({planKey:t.event.key,workOrderId:'order',memberCompleted:true,memberCallId:claimed})
    expect(reply.attachments).toBeUndefined()
    expect(reply.nativeTurn).toBeUndefined()
    expect(restored.engine.planBook().receipts[0]).toMatchObject({state:'settled',actual:{tools:2,calls:3},actions:1,result:String(reply.seq)})
  })

  it('没有持久认领回执就不向节点发送计划步骤', async () => {
    const remote = new FakeRunner()
    const t = await plan({roster,remote,handoff:{planClaimed:()=>false}})
    t.engine.replayPlan(t.event)
    await flush()
    expect(remote.calls).toHaveLength(0)
    expect(t.engine.planBook().receipts[0]?.state).toBe('void')
  })

  it.each(['主人叫停','重启撤权'])('远程计划%s等待确认才结算，不能采纳迟到回话', async action => {
    const remote = new FakeRunner()
    const t = await plan({roster,remote,handoff:{planClaimed:()=>true}})
    t.engine.replayPlan(t.event)
    const {callId} = remote.last('res').call
    if (action === '主人叫停') t.engine.replayPlan({type:'stop',key:t.event.key})
    t.engine.dispose()
    remote.alive.add(callId)
    const restored = setup({dir:t.dir,roster,remote,workDir,handoff:{planClaimed:()=>true,canRunPlan:()=>action==='主人叫停'}})
    await restored.engine.start()
    expect(remote.reattached[0]?.group.canStart?.()).toBe(false)
    expect(remote.cancelled).toContain(callId)
    expect(restored.engine.view().members.find(row => row.memberId === 'res')?.status).toBe('stopping')
    const sink = remote.last('res').sink
    sink.finished(callId,{text:'过期结论',status:'completed',toolCalls:1})
    expect(restored.engine.planBook().receipts[0]).toMatchObject({state:'unknown',stopped:true})
    expect(restored.engine.sessions.live(callId)).toBeDefined()
    sink.finished(callId,{text:'',status:'cancelled',toolCalls:1,planUsage:{tools:1,calls:2,actions:1}})
    expect(restored.engine.planBook().receipts[0]).toMatchObject({state:'settled',stopped:true,actual:{tools:1,calls:2},actions:1})
    expect(restored.engine.sessions.live(callId)).toBeUndefined()
    expect(restored.lines().join('')).not.toContain('过期结论')
  })

  it('启用工单记忆时计划也不预加载私人背景，实际读取带标记文件后仍保留标记', async () => {
    const fake = fakeMemory(new Set(['res','liaison']))
    const dir = temp(), files = memoryFileMarks(join(dir,'marks.json'))
    const roster = ROSTER.map(row => ({...row,memories:['私人经验']}))
    const t = await plan({dir,roster,memory:fake.memory,memoryInOrders:()=>true,memoryFiles:files})
    const path = join(dir,'project','quote.md')
    mkdirSync(join(dir,'project'),{recursive:true})
    writeFileSync(path,'报价单')
    files.mark([path],fake.refs)
    t.engine.ledger.say({kind:'message',speakerId:'owner',author:'我',text:'私有交办资料',workOrderId:'order',memoryRefs:fake.refs})
    expect(t.engine.replayPlan(t.event)).toBe('dispatched')
    const {call,sink} = t.dsh.last('res')
    expect(fake.prepared).toHaveLength(0)
    expect(call.memory).toBeUndefined()
    expect(call.member.memories).toBeUndefined()
    expect(call.identity+call.prompt+call.recap?.()).not.toMatch(/私人经验|私有交办资料/)
    sink.tool(call.callId,{name:'read',team:false,args:JSON.stringify({path})})
    sink.finished(call.callId,{text:'已读取报价单。',toolCalls:1,status:'completed'})
    expect(t.engine.ledger.all().at(-1)?.memoryRefs).toEqual(fake.refs)
    expect(fake.stamped.at(-1)?.refs).toEqual(fake.refs)
  })

  it('按尝试认领，不复用到件或参与旧协调，成员中的 @ 不再派人，正式材料有唯一账本引用', async () => {
    const admits: unknown[] = []
    const t = await plan({handoff:{admit:call=>{admits.push(call);return undefined},engage:()=>({generation:1})}})
    expect(t.engine.replayPlan(t.event)).toBe('dispatched')
    const {call,sink} = t.dsh.last('res')
    expect(admits).toMatchObject([{planKey:t.event.key,callId:call.callId,workOrderId:'order',requestId:undefined}])
    expect(call.prompt).toContain(t.event.note)
    sink.stepped(call.callId,'@谋士 麻烦帮忙')
    sink.tool(call.callId,{name:'read',team:false})
    sink.finished(call.callId,{text:'技术结论：@谋士 成本为 30 元。',toolCalls:1,status:'completed',
      planUsage:{tools:1,calls:4,actions:1}})
    sink.finished(call.callId,{text:'迟到结果',toolCalls:4,status:'completed'})
    const last = t.engine.ledger.all().at(-1)!
    expect(last).toMatchObject({memberCompleted:true,memberCallId:call.callId,planKey:t.event.key,mentions:[]})
    expect(last.engagement).toBeUndefined()
    expect(t.dsh.calls).toHaveLength(1)
    expect(t.engine.ledger.all()).toHaveLength(2)
    expect(t.engine.planBook().receipts[0]).toMatchObject({
      state:'settled',result:String(last.seq),actual:{turns:1,tools:1,calls:4},actions:1,done:{seq:last.seq}})
    expect(t.engine.replayPlan(t.event)).toBe('settled')
  })

  it.each(['收到，我现在开始排查。','还在处理中，稍后交稿。'])('成员承诺「%s」不隐式续推也不算交付，计划预留和工单回合仍然可对账', async text => {
    const t = await plan()
    t.engine.replayPlan(t.event)
    const {call,sink} = t.dsh.last('res')
    sink.finished(call.callId,{text,toolCalls:0,status:'completed'})
    expect(t.dsh.continued).toHaveLength(0)
    expect(t.engine.planBook().receipts[0]).toMatchObject({state:'settled',done:{error:expect.any(String)},actual:{turns:1}})
    expect(t.engine.planBook().receipts[0]?.result).toBeUndefined()
  })

  it.each([false,true])('派发落盘后断电，只重启尚未认领的原调用（已认领 %s）', async claimed => {
    const t = await plan()
    t.engine.replayPlan(t.event)
    const prior = t.dsh.last('res').call
    t.engine.dispose()
    const reopened = setup({dir:t.dir,handoff:{planClaimed:()=>claimed}})
    await reopened.engine.start()
    expect(reopened.dsh.calls.map(c=>c.callId)).toEqual(claimed ? [] : [prior.callId])
    expect(reopened.engine.replayPlan(t.event)).toBe(claimed ? 'unknown' : 'dispatched')
    expect(reopened.engine.planBook().receipts[0]?.callId).toBe(prior.callId)
    expect(reopened.dsh.calls).toHaveLength(claimed ? 0 : 1)
  })

  it('账本已追加但结算没落盘时重启只补结算，不能重复派发', async () => {
    const t = await plan()
    t.engine.replayPlan(t.event)
    const before = readFileSync(t.path)
    const {call,sink} = t.dsh.last('res')
    sink.finished(call.callId,{text:'可用结论：延迟 32ms。',status:'completed',toolCalls:1,planUsage:{tools:1,calls:2,actions:1}})
    t.engine.dispose()
    writeFileSync(t.path,before)
    const recovered = setup({dir:t.dir,handoff:{planClaimed:()=>true}})
    await recovered.engine.start()
    expect(recovered.engine.planBook().receipts[0]).toMatchObject({state:'settled',done:{seq:2},actual:{calls:2},actions:1})
    expect(recovered.engine.replayPlan(t.event)).toBe('settled')
    expect(recovered.dsh.calls).toHaveLength(0)
    expect(recovered.dsh.reattached).toHaveLength(0)
  })

  it.each(['单独停止','超时','改版'])('%s 后迟到的结果仅计用量，其他分支不受单支停止影响', async action => {
    let now = 500
    const t = await plan({now:()=>now})
    t.engine.replayPlan(t.event)
    const first = t.dsh.last('res')
    first.sink.tool(first.call.callId,{team:false,name:'read'})
    if (action==='改版') t.engine.replayPlan({type:'revise',limit:{...t.limit,version:2}})
    if (action==='超时') {
      now += GROUP_LIMITS.workGraceMs
      t.engine.tick()
      now += GROUP_LIMITS.replyTimeoutMs
      t.engine.tick()
    }
    if (action==='单独停止') {
      t.engine.replayPlan(t.prepare('adv'))
      t.engine.replayPlan({type:'stop',key:t.event.key})
      const other = t.dsh.last('adv')
      other.sink.finished(other.call.callId,{text:'第二支依据仍有效',status:'completed',toolCalls:0})
      expect(t.engine.planBook().receipts[1]?.result).toBeDefined()
    }
    expect(t.dsh.cancelled).toEqual([first.call.callId])
    expect(t.engine.planBook().receipts[0]).toMatchObject({state:'unknown',stopped:true})
    first.sink.finished(first.call.callId,{text:'过期回报',status:'completed',toolCalls:2,planUsage:{calls:3,tools:2,actions:1}})
    expect(t.engine.planBook().receipts[0]).toMatchObject({state:'settled',stopped:true,actions:1,actual:{calls:3,tools:2}})
    expect(t.engine.planBook().receipts[0]?.result).toBeUndefined()
    expect(t.lines().join('')).not.toContain('过期回报')
  })

  it('分工运行时排队的普通请求在局部停止后可以继续，计划结果不进入新对话', async () => {
    const t = await plan()
    t.engine.replayPlan(t.event)
    const {call,sink}=t.dsh.last('res')
    t.engine.ownerSay('@研究员 查询天气',{workOrderId:'other'})
    expect(t.dsh.calls).toHaveLength(1)
    t.engine.replayPlan({type:'stop',key:t.event.key})
    expect(t.dsh.calls).toHaveLength(2)
    expect(t.dsh.last('res').call.planKey).toBeUndefined()
    expect(t.dsh.last('res').call.prompt).not.toContain(t.event.note)
    sink.finished(call.callId,{text:'迟到结论。',status:'completed',toolCalls:1})
    expect(t.lines().join('')).not.toContain('迟到结论。')
  })

  it.each(['停止','重启时撤权'])('%s 后未收到执行器确认，恢复只做消耗核账和取消，绝不重新启动或采纳迟到输出', async action => {
    const t = await plan()
    t.engine.replayPlan(t.event)
    const {callId} = t.dsh.last('res').call
    t.engine.sessions.setLive(callId,{memberId:'res',session:'native-res',request:'issued',push:1})
    if (action==='停止') t.engine.replayPlan({type:'stop',key:t.event.key})
    t.engine.dispose()
    const dsh = new FakeRunner()
    dsh.alive.add(callId)
    const restored = setup({dir:t.dir,dsh,handoff:{canRunPlan:()=>action==='停止'}})
    await restored.engine.start()
    expect(dsh.reattached[0]?.group.canStart?.()).toBe(false)
    expect(dsh.calls).toHaveLength(0)
    expect(dsh.cancelled).toEqual([callId])
    expect(restored.engine.planBook().receipts[0]?.state).toBe('unknown')
    dsh.sinks.get(callId)!.finished(callId,{text:'迟到的结果',status:'completed',toolCalls:1,planUsage:{tools:1,calls:2,actions:1}})
    const receipt=restored.engine.planBook().receipts[0]
    expect(receipt).toMatchObject({state:'settled',stopped:true,actual:{calls:2,tools:1},actions:1})
    expect(receipt?.result).toBeUndefined()
    expect(restored.engine.sessions.live(callId)).toBeUndefined()
    expect(restored.engine.ledger.all()).toHaveLength(1)
  })

  it('拒绝未认领的操作，已在跑时撤权也不接纳该结果', async () => {
    let allowed = false
    const t = await plan({handoff:{canRunPlan:()=>allowed}})
    t.engine.replayPlan(t.event)
    await flush()
    expect(t.engine.planBook().receipts[0]?.state).toBe('void')
    expect(t.dsh.calls).toHaveLength(0)
    allowed=true
    t.engine.replayPlan(t.prepare('adv'))
    const {call,sink} = t.dsh.last('adv')
    allowed=false
    expect(call.group.canStart?.()).toBe(false)
    sink.finished(call.callId,{text:'已撤权的回报',toolCalls:1,status:'completed'})
    expect(t.engine.planBook().receipts[1]).toMatchObject({state:'settled',done:{error:expect.any(String)}})
    expect(t.engine.ledger.all()).toHaveLength(1)
  })

  it('预留和派发同属单写快照，写入失败无启动效果，空操作不触发重复推进', async () => {
    let changes=0
    const t = await plan({handoff:{onChange:()=>{changes++}}})
    const before = changes
    const book = t.engine.editPlan(value=>value)
    book.receipts.length = 0
    expect(t.engine.planBook().receipts).toHaveLength(1)
    expect(changes).toBe(before)
    mkdirSync(t.path+'.tmp')
    expect(()=>t.engine.replayPlan(t.event)).toThrow()
    expect(t.engine.planBook().receipts[0]?.state).toBe('reserved')
    expect(t.dsh.calls).toHaveLength(0)
  })
})

it('重拟时独立交付本单主人原件，不交付私事和其他工单的材料',async()=>{
  const fake = fakeMemory(new Set(['liaison']))
  const MARK = "私人背景不可见"
  const t = setup({memory:fake.memory,memoryInOrders:()=>true})
  await t.engine.start()
  const file = {id:'document',name:'方案.md',kind:'file' as const,bytes:30}
  t.engine.liaisonSay('@工程师 '+MARK,{workOrderId:'d1',ref:'start-1',onBehalfOfOwner:true,
    quote:{label:'主人原话',text:'整理文档'},inputAttachments:[file],memoryRefs:fake.refs})
  await flush()
  const call = t.codex.last('eng').call
  expect(call.inputAttachments).toEqual([file])
  expect(call.prompt).not.toContain(MARK)
  expect(call.prompt).toContain('方案.md')
})

describe('工作节点的群聊回合', () => {
  const location = {deviceId:'node-a', directory:'D:\\orders'}
  const remoteMember = {...ROSTER[2]!, location, online: true, deviceName:'工作电脑'}
  const roster = [ROSTER[0]!, remoteMember]
  class NodeRunner extends FakeRunner {
    words: {id:string; text:string; inputAttachments?:ChatInputAttachment[]; readAttachments?:ChatInputAttachment[]}[] = []
    async steer(_id:string, words:{id:string; text:string}) {
      this.words.push(words)
      return 'pending' as const
    }
  }

  it.each(['codex','claude-code'] as const)('节点 %s 接单，重启并修改名册后仍接回原执行器和项目', async kind => {
    const remote = new NodeRunner()
    const coding = {...remoteMember,kind,coding:true,orders:true}
    const t = setup({roster:[ROSTER[0]!,coding],remote})
    await t.engine.start()
    t.engine.ownerSay('@研究员 核实',{workOrderId:'order'})
    const {call} = remote.last('res')
    expect(call.member).toMatchObject({kind,location})
    expect(call.group.workDir).toBe(location.directory)
    expect(t.codex.calls).toHaveLength(0)
    expect(t.dsh.calls).toHaveLength(0)
    t.engine.dispose()
    remote.alive.add(call.callId)
    const resumed = setup({dir:t.dir,roster:[ROSTER[0]!,{...remoteMember,location:{deviceId:'node-b',directory:'/new'}}],remote})
    await resumed.engine.start()
    expect(remote.reattached[0]?.member).toMatchObject({kind,location})
    expect(resumed.engine.view().members.find(row=>row.memberId==='res')).toMatchObject({kind,location})
    expect(remote.calls).toHaveLength(1)
  })

  it('节点拒绝的插话遇到执行器变更时记为未送达，不转交新执行器', async () => {
    const remote = new NodeRunner()
    const t = setup({roster:[ROSTER[0]!,{...remoteMember,kind:'codex',coding:true}],remote})
    await t.engine.start()
    t.engine.ownerSay('@研究员 核实')
    const {call,sink} = remote.last('res')
    const line = t.engine.ownerSay('@研究员 再查一次')
    await flush()
    t.setRoster(roster)
    t.engine.refreshMembers()
    sink.recoveredSteer?.('res',remote.words[0]!.id,'rejected')
    expect(t.engine.deliveryOf(line.seq)).toMatchObject([{outcome:'failed',detail:expect.stringContaining('执行器已变')}])
    sink.finished(call.callId,{status:'completed',text:'完成',toolCalls:1})
    expect(remote.calls).toHaveLength(1)
    expect(t.dsh.calls).toHaveLength(0)
  })

  it('节点无法确认是否采纳的插话留一句说明，不重新排队，回话照常入账后成员可接新活', async () => {
    const remote = new NodeRunner()
    const t = setup({roster,remote})
    await t.engine.start()
    t.engine.ownerSay('@研究员 核实')
    const {call,sink} = remote.last('res')
    const line = t.engine.ownerSay('@研究员 只看不改')
    await flush()
    expect(remote.words).toHaveLength(1)
    sink.recoveredSteer?.('res',remote.words[0]!.id,'unknown')
    expect(t.lines().at(-1)).toContain('只看不改」')
    expect(t.lines().at(-1)).toMatch(/^event:SuperHub:.*再说一次/)
    sink.recoveredSteer?.('res',remote.words[0]!.id,'unknown')
    expect(t.lines().filter(row => row.includes('只看不改」'))).toHaveLength(1)
    sink.finished(call.callId,{status:'completed',text:'核实完毕',toolCalls:1})
    await flush()
    expect(t.lines().at(-1)).toBe('message:研究员:核实完毕')
    expect(remote.calls).toHaveLength(1)
    expect(t.engine.deliveryOf(line.seq)).toMatchObject([{memberId:'res',outcome:'unknown'}])
    t.engine.ownerSay('@研究员 新任务')
    await flush()
    expect(remote.calls).toHaveLength(2)
  })

  it('旧节点未启用编程执行器，禁止转交中心或换用 DSH', async () => {
    const remote = new NodeRunner()
    const t = setup({roster:[ROSTER[0]!,{...remoteMember,kind:'codex'}],remote})
    await t.engine.start()
    const line = t.engine.ownerSay('@研究员 核实')
    await flush()
    expect(t.engine.deliveryOf(line.seq)).toMatchObject([{outcome:'failed',detail:expect.stringContaining('编程执行器')}])
    expect([...t.codex.calls,...t.dsh.calls,...remote.calls]).toHaveLength(0)
  })

  const material = (id:string): ChatInputAttachment => ({id,name:id + '.md',kind:'file',bytes:20})
  it.each([true,false])('设备离线时普通点名反馈未派发，名册已刷新=%s', async refreshed => {
    const remote = new NodeRunner()
    const t = setup({roster,remote})
    await t.engine.start()
    t.setRoster([ROSTER[0]!,{...remoteMember,online:false}])
    if (refreshed) t.engine.refreshMembers()
    const line = t.engine.ownerSay('@研究员 看订单')
    await flush()
    expect(remote.calls).toHaveLength(0)
    expect(t.engine.deliveryOf(line.seq)).toMatchObject([{memberId:'res',outcome:'failed',detail:expect.stringContaining('离线')}])
  })

  it('首轮回执到达时设备离线，下一张工单从排队变为未派发，重连不重派', async () => {
    const remote = new NodeRunner()
    const online = {...remoteMember,orders:true}
    const t = setup({roster:[ROSTER[0]!,online],remote})
    await t.engine.start()
    t.engine.ownerSay('@研究员 看订单',{workOrderId:'first'})
    const {call,sink} = remote.last('res')
    const line = t.engine.ownerSay('@研究员 看下一单',{workOrderId:'second'})
    await flush()
    expect(t.engine.deliveryOf(line.seq)).toMatchObject([{memberId:'res',outcome:'queued'}])
    t.setRoster([ROSTER[0]!,{...online,online:false}])
    t.engine.refreshMembers()
    sink.finished(call.callId,{status:'completed',toolCalls:1,text:'首轮已完成。'})
    await flush()
    expect(t.engine.deliveryOf(line.seq)).toMatchObject([{memberId:'res',outcome:'failed',detail:expect.stringContaining('离线')}])
    t.setRoster([ROSTER[0]!,online])
    t.engine.refreshMembers()
    expect(remote.calls).toHaveLength(1)
  })

  it('按需翻阅旧发言，按可见正文查关键词，不前移已读游标，回合结束即失效', async () => {
    const remote = new NodeRunner()
    const t = setup({roster,remote})
    await t.engine.start()
    const old = t.engine.note({speaker:'owner',text:'首批 Edge 采用蓝色',inputAttachments:[material('private-handle')]})
    const second = t.engine.note({speaker:'liaison',text:'次批 EDGE 只走灰度',quote:{label:'主人原话',text:'私聊不回传'}})
    const third = t.engine.note({speaker:'owner',text:'前'.repeat(2500)+'最新 edge 版本'})
    for (let n=0;n<22;n++) t.engine.note({speaker:'owner',text:'无关记录'+n})
    t.engine.ownerSay('@研究员 查一下原来的颜色')
    const {call,sink} = remote.last('res')
    expect(call.prompt).not.toContain('首批 Edge')
    const read = call.group.readContext!
    const seen = t.engine.ledger.seen('res')
    const page = read({query:'edge',limit:2})
    expect(page.messages.map(row=>row.seq)).toEqual([second.seq,third.seq])
    expect(page.messages[1]!.text).toContain('最新 edge')
    expect(page.messages[1]!.text.length).toBeLessThanOrEqual(1500)
    expect(page.nextBefore).toBe(second.seq)
    expect(JSON.stringify(page)).not.toContain('私聊')
    expect(read({query:'Edge',before:page.nextBefore})).toEqual({messages:[{seq:old.seq,author:old.author,text:old.text}]})
    expect(read({}).messages).toHaveLength(8)
    expect(t.engine.ledger.seen('res')).toBe(seen)
    sink.finished(call.callId,{status:'completed',text:'首批采用蓝色。',toolCalls:1})
    expect(()=>read({})).toThrow()
  })

  it('背景只读当前对话版本和本单，不回传代写、事件、计划、失效经验和个人记忆', async () => {
    const remote = new NodeRunner()
    const prefix = [{seq:1,at:'',workOrderId:'o',speakerId:'owner',kind:'message' as const,author:'我',mentions:[],text:'边界：旧版本'}]
    const t = setup({roster:[ROSTER[0]!,{...remoteMember,orders:true}],remote,
      handoff:{trace:{id:'current',prefix,nextSeq:seq=>seq}}})
    await t.engine.start()
    const message = {kind:'message' as const,author:'我',speakerId:'owner',workOrderId:'o'}
    const accepted = t.engine.ledger.say({...message,text:'边界：本单',requestId:'private-id'})
    t.engine.ledger.say({...message,text:'边界：代写',ref:'handoff'})
    t.engine.ledger.say({...message,text:'边界：事件',kind:'event'})
    t.engine.ledger.say({...message,text:'边界：进度',kind:'progress'})
    t.engine.ledger.say({...message,text:'边界：计划',speakerId:'res',planKey:'p',memberCompleted:true,memberCallId:'prior',planUsage:{tools:0}})
    t.engine.ledger.say({...message,text:'边界：私事',memoryRefs:[{factId:'f-1',revision:1}]})
    t.engine.ledger.say({...message,text:'边界：经验',speakerId:'res',experienceRefs:[{id:'old',version:1}]})
    t.engine.note({speaker:'owner',text:'边界：另一工单',workOrderId:'other'})
    t.engine.note({speaker:'owner',text:'边界：讨论'})
    t.engine.ownerSay('@研究员 找一下',{workOrderId:'o'})
    const read = remote.last('res').call.group.readContext!
    expect(read({query:'边界'})).toEqual({messages:[{seq:accepted.seq,author:'我',text:'边界：本单'}]})
    t.setRoster([ROSTER[0]!])
    expect(()=>read({})).toThrow()
  })

  it('按需读到的远期记忆版本随回合持久化，重启后继续核权，撤权后拒绝读取', async () => {
    const allowed = new Set(['res'])
    const fake = fakeMemory(allowed)
    fake.memory.prepareTurn = async context => ({turnId:context.turnId,reader:context.reader,epoch:1,facts:[],refs:[],text:'',outcome:'not-needed'})
    const remote = new NodeRunner()
    const t = setup({roster,remote,memory:fake.memory})
    await t.engine.start()
    t.engine.note({speaker:'liaison',text:'可见的旧背景',memoryRefs:fake.refs})
    for (let i=0;i<25;i++) t.engine.note({speaker:'owner',text:'过渡'+i})
    t.engine.ownerSay('@研究员 回顾以前的材料')
    await flush()
    const {call} = remote.last('res')
    expect(call.group.sessions.live(call.callId)?.memory).toEqual([])
    expect(call.group.readContext!({query:'旧背景'}).messages).toHaveLength(1)
    expect(call.group.sessions.live(call.callId)?.memory).toEqual(fake.refs)
    t.engine.dispose()
    expect(()=>call.group.readContext!({})).toThrow()
    remote.alive.add(call.callId)
    const resumed = setup({dir:t.dir,roster,remote,memory:fake.memory})
    await resumed.engine.start()
    const read = remote.reattached[0]!.group.readContext!
    expect(read({query:'旧背景'}).messages).toHaveLength(1)
    allowed.clear()
    expect(()=>read({})).toThrow()
  })

  it('无附件能力的旧节点明确拒绝新附件，随后纯文字仍可派发', async () => {
    const remote = new NodeRunner()
    const t = setup({roster,remote})
    await t.engine.start()
    const line = t.engine.ownerSay('@研究员 阅读资料',{inputAttachments:[material('first')]})
    await flush()
    expect(remote.calls).toHaveLength(0)
    expect(t.engine.deliveryOf(line.seq)).toMatchObject([{memberId:'res',outcome:'failed',detail:expect.stringContaining('更新节点插件')}])
    t.engine.ownerSay('@研究员 换个话题')
    expect(remote.calls).toHaveLength(1)
    expect(remote.calls[0]?.readAttachments).toBeUndefined()
  })

  it('历史原件只来自同一工单内本人获派的消息，不从群窗口或已失效授权收集', async () => {
    const remote = new NodeRunner()
    const t = setup({roster:[ROSTER[0]!, {...remoteMember,orders:true,files:true}],remote})
    await t.engine.start()
    t.engine.note({speaker:'owner',text:'未派发的上下文',workOrderId:'o',inputAttachments:[material('private')]})
    t.engine.ledger.say({kind:'message',speakerId:'owner',author:'我',text:'@研究员 有个人背景的原件',mentions:['res'],workOrderId:'o',
      inputAttachments:[material('memory')],memoryRefs:[{factId:'f-1',revision:1}]})
    t.engine.ledger.say({kind:'message',speakerId:'owner',author:'我',text:'@研究员 另一张工单',mentions:['res'],workOrderId:'other',
      inputAttachments:[material('other')]})
    t.engine.ownerSay('@研究员 核对初版',{workOrderId:'o',inputAttachments:[material('first')]})
    const {call,sink} = remote.last('res')
    expect(call.readAttachments).toBeUndefined()
    sink.finished(call.callId,{status:'completed',text:'初版结果',toolCalls:1})
    t.engine.ownerSay('@研究员 对比修订版',{workOrderId:'o',inputAttachments:[material('second')]})
    expect(remote.last('res').call).toMatchObject({inputAttachments:[material('second')],readAttachments:[material('first')]})
    expect(remote.last('res').call.prompt).not.toMatch(/private.md|memory.md|other.md/)
  })

  it('只为已采纳的远程终稿保存节点版本，重复进度也能交付，账本不记录原始字节', async () => {
    const remote = new NodeRunner()
    const file = {name:'报告',path:'result.md',sha256:'f'.repeat(64),data:'bm9kZQ=='}
    const archived:string[] = []
    const t = setup({roster:[ROSTER[0]!,{...remoteMember,files:true}],remote,workDir:()=>{ throw Error('中心目录不可用') },
      handoff:{archiveRemoteFiles:(files,source)=>{
        archived.push(source.text)
        return {attachments:files.map(f=>({name:f.name,path:f.path,version:f.sha256})),deliveryIssues:['另一个文件缺失']}
      }}})
    await t.engine.start()
    t.engine.ownerSay('@研究员 出报告')
    const {call,sink} = remote.last('res')
    const text = '[报告](result.md)'
    sink.stepped(call.callId,text)
    expect(archived).toEqual([])
    sink.finished(call.callId,{text,status:'completed',toolCalls:1,remoteFiles:[file],deliveryIssues:['一份文件超过限制']})
    sink.finished(call.callId,{text,status:'completed',toolCalls:1,remoteFiles:[file]})
    expect(archived).toEqual([text])
    expect(t.engine.ledger.all().at(-1)).toMatchObject({kind:'message',attachments:[{name:'报告',path:'result.md',version:file.sha256}],
      deliveryIssues:['一份文件超过限制','另一个文件缺失']})
    expect(JSON.stringify(t.engine.ledger.all())).not.toContain(file.data)
    t.engine.ownerSay('@研究员 重做')
    const stopped = remote.last('res')
    t.engine.stop('res')
    stopped.sink.finished(stopped.call.callId,{text,status:'completed',toolCalls:1,remoteFiles:[file]})
    expect(archived).toEqual([text])
  })

  it('续推前回话里交付的节点文件随最终回话入账，标明来源，与最后一次交付按来源和路径合并', async () => {
    const remote = new NodeRunner()
    const design = {name:'设计文档',path:'docs/design.md',sha256:'a'.repeat(64),data:'Zmlyc3Q='}
    const notes = {name:'笔记',path:'notes.md',sha256:'c'.repeat(64),data:'bm90ZXM='}
    const archived:string[] = []
    const t = setup({roster:[ROSTER[0]!,{...remoteMember,files:true}],remote,workDir:()=>{ throw Error('中心目录不可用') },
      handoff:{archiveRemoteFiles:(files,source)=>{
        archived.push(source.text)
        return {attachments:files.map(f=>({name:f.name,path:f.path,version:f.sha256})),
          ...files.some(f=>f.path==='notes.md') && {deliveryIssues:['另一个文件缺失']}}
      }}})
    await t.engine.start()
    const origin = workforceOrigin(location)
    for (const final of [false, true]) {
      t.engine.ownerSay('@研究员 出设计')
      const {call,sink} = remote.last('res')
      const ack = '收到，我去排查一下，草稿见[设计文档](docs/design.md)和[笔记](notes.md)'
      sink.finished(call.callId,{text:ack,status:'completed',toolCalls:0,remoteFiles:[design,notes],deliveryIssues:['一份文件超过限制']})
      expect(remote.continued.at(-1)?.callId).toBe(call.callId)
      expect(t.engine.ledger.all().at(-1)).toMatchObject({kind:'progress',text:ack})
      expect(t.engine.ledger.all().at(-1)?.attachments).toBeUndefined()
      const revised = {...design,sha256:'b'.repeat(64)}
      sink.finished(call.callId,final
        ? {text:'已补齐，见[设计文档](docs/design.md)',status:'completed',toolCalls:1,remoteFiles:[revised],deliveryIssues:['一份文件超过限制']}
        : {text:'设计已补齐。',status:'completed',toolCalls:1})
      expect(archived.splice(0)).toEqual(final ? [ack,'已补齐，见[设计文档](docs/design.md)'] : [ack])
      const line = t.engine.ledger.all().at(-1)!
      expect(line).toMatchObject({kind:'message',memberCompleted:true,deliveryIssues:['一份文件超过限制','另一个文件缺失']})
      expect(line.attachments).toEqual(final
        ? [{name:'设计文档',path:'docs/design.md',version:revised.sha256,origin},{name:'笔记',path:'notes.md',version:notes.sha256,origin}]
        : [{name:'设计文档',path:'docs/design.md',version:design.sha256,origin},{name:'笔记',path:'notes.md',version:notes.sha256,origin}])
    }
    expect(origin).not.toBe(workforceOrigin({...location,directory:'D:\\other'}))
    expect(origin).not.toBe(workforceOrigin({...location,deviceId:'node-b'}))
    expect(JSON.stringify(t.engine.ledger.all())).not.toContain('orders')
  })

  it('回合进行中改了幕僚的项目目录，这一回合交回的文件仍按实际执行的位置标明来源', async () => {
    const remote = new NodeRunner()
    const design = {name:'设计文档',path:'docs/design.md',sha256:'a'.repeat(64),data:'Zmlyc3Q='}
    const t = setup({roster:[ROSTER[0]!,{...remoteMember,files:true}],remote,workDir:()=>{ throw Error('中心目录不可用') },
      handoff:{archiveRemoteFiles:files=>({attachments:files.map(f=>({name:f.name,path:f.path,version:f.sha256}))})}})
    await t.engine.start()
    t.engine.ownerSay('@研究员 出设计')
    const {call,sink} = remote.last('res')
    sink.finished(call.callId,{text:'收到，我去排查一下，草稿见[设计文档](docs/design.md)',status:'completed',toolCalls:0,remoteFiles:[design]})
    const moved = {...location,directory:'D:\\moved'}
    t.setRoster([ROSTER[0]!,{...remoteMember,files:true,location:moved}])
    t.engine.refreshMembers()
    sink.finished(call.callId,{text:'已补齐，见[设计文档](docs/design.md)',status:'completed',toolCalls:1,remoteFiles:[{...design,sha256:'b'.repeat(64)}]})
    const line = t.engine.ledger.all().findLast(row => row.kind === 'message' && row.speakerId === 'res')
    expect(line?.attachments).toEqual([{name:'设计文档',path:'docs/design.md',version:'b'.repeat(64),origin:workforceOrigin(location)}])
    expect(workforceOrigin(location)).not.toBe(workforceOrigin(moved))
  })

  it('续推后被叫停的节点回合，收到停止回执时保留续推前已交回的文件', async () => {
    const remote = new NodeRunner()
    const design = {name:'设计文档',path:'docs/design.md',sha256:'a'.repeat(64),data:'Zmlyc3Q='}
    const t = setup({roster:[ROSTER[0]!,{...remoteMember,files:true}],remote,workDir:()=>{ throw Error('中心目录不可用') },
      handoff:{archiveRemoteFiles:files=>({attachments:files.map(f=>({name:f.name,path:f.path,version:f.sha256}))})}})
    await t.engine.start()
    t.engine.ownerSay('@研究员 出设计')
    const {call,sink} = remote.last('res')
    const ack = '收到，我去排查一下，草稿见[设计文档](docs/design.md)'
    sink.finished(call.callId,{text:ack,status:'completed',toolCalls:0,remoteFiles:[design]})
    t.engine.stop('res')
    sink.finished(call.callId,{text:'',status:'cancelled',toolCalls:0})
    const lines = t.engine.ledger.all()
    const message = lines.findLast(line => line.kind === 'message' && line.speakerId === 'res')
    expect(message).toMatchObject({text:ack,attachments:[{name:'设计文档',path:'docs/design.md',version:design.sha256,origin:workforceOrigin(location)}]})
    expect(message?.memberCompleted).toBeUndefined()
    expect(lines.at(-1)).toMatchObject({kind:'event',event:'stopped'})
    expect(lines.at(-1)?.text).toContain('已交回的文件已保留')
  })

  it('已支持附件的节点能接力，按工单隔离原话、原件和补充要求', async () => {
    const remote = new NodeRunner()
    const t = setup({roster:[ROSTER[0]!,{...remoteMember,orders:true,files:true}],remote})
    await t.engine.start()
    t.engine.note({speaker:'owner', text:'另一单的原话',workOrderId:'other'})
    t.engine.note({speaker:'owner', text:'无工单群聊内容'})
    t.engine.ownerSay('核对本单报价，只看不改', {workOrderId:'order', inputAttachments:[{id:'doc',name:'报价.md',kind:'file',bytes:20}]})
    const lead = t.dsh.last('liaison')
    expect(lead.call.prompt).toContain('工作电脑')
    lead.sink.finished(lead.call.callId,{text:'@研究员 核对报价。',status:'completed',toolCalls:0})
    const {call} = remote.last('res')
    expect(call.workOrderId).toBe('order')
    expect(call.prompt).toContain('工单回报')
    expect(call.prompt).toContain('交给中心把关')
    expect(call.prompt).toContain('〔本次任务的主人原话〕\n核对本单报价，只看不改')
    expect(call.prompt).not.toMatch(/另一单的原话|无工单群聊内容|chief-attachment:/)
    expect(call.prompt).toContain('报价.md')
    expect(call.inputAttachments?.map(file=>file.id)).toEqual(['doc'])
    expect(call.readAttachments).toBeUndefined()
    t.engine.ownerSay('@研究员 只查北区',{workOrderId:'order', inputAttachments:[{id:'north',name:'补充.md',kind:'file',bytes:42}]})
    expect(remote.words[0]?.inputAttachments?.map(file=>file.id)).toEqual(['north'])
    expect(remote.words[0]?.readAttachments).toBeUndefined()
    expect(remote.words[0]?.text).toContain('只查北区')
    expect(remote.words[0]?.text).not.toMatch(/另一单的原话|无工单群聊内容/)
  })

  it('工单代次变化后不再允许执行，重启只接回原节点取消并保留未确认状态', async () => {
    const remote = new NodeRunner()
    let generation = 1
    const handoff = {engage: () => ({generation})}
    const t = setup({roster:[ROSTER[0]!,{...remoteMember,orders:true}], remote, handoff})
    await t.engine.start()
    t.engine.ownerSay('@研究员 核查库存',{workOrderId:'order'})
    const {call} = remote.last('res')
    expect(call.group.canStart?.()).toBe(true)
    generation++
    expect(call.group.canStart?.()).toBe(false)
    expect(()=>call.group.readContext!({})).toThrow()
    t.engine.dispose()
    remote.alive.add(call.callId)
    const resumed = setup({dir:t.dir, roster:ROSTER, remote, handoff})
    await resumed.engine.start()
    expect(remote.reattached[0]?.group.canStart?.()).toBe(false)
    expect(remote.cancelled).toContain(call.callId)
    expect(resumed.engine.view().members.find(row => row.memberId === 'res')?.status).toBe('stopping')
    expect(resumed.dsh.calls).toHaveLength(0)
    remote.last('res').sink.finished(call.callId,{text:'',toolCalls:0,status:'cancelled'})
    expect(resumed.engine.hasRemote).toBe(false)
  })

  it('有工单时接口人名册保留旧版和离线节点成员并写明原因，点名仍不派发', async () => {
    const remote = new NodeRunner()
    const t = setup({roster, remote})
    await t.engine.start()
    t.engine.ownerSay('看看这张工单', {workOrderId:'order'})
    const lead = t.dsh.last('liaison')
    expect(lead.call.prompt).toContain('研究员（设备：工作电脑，项目：D:\\orders，在线，节点版本不支持工单')
    lead.sink.finished(lead.call.callId, {text:'@研究员 看订单。', status:'completed', toolCalls:0})
    await flush()
    expect(remote.calls).toHaveLength(0)
    t.setRoster([ROSTER[0]!,{...remoteMember,online:false,orders:true}])
    t.engine.refreshMembers()
    t.engine.ownerSay('再看看这张工单', {workOrderId:'order'})
    expect(t.dsh.last('liaison').call.prompt).toContain('研究员（设备：工作电脑，项目：D:\\orders，离线')
    t.engine.ownerSay('@研究员 看订单', {workOrderId:'order'})
    await flush()
    expect(remote.calls).toHaveLength(0)
  })

  it('设备已移除：接口人看到显示名或“已移除的设备”，不看原始编号，名册投影标为已移除', async () => {
    const removed = {...remoteMember, online:false, removed:true}
    const base = {member: ROSTER[0]!, info: {workspaceName:'w', goal:'', title:'t'}, start: {note:'主人说话', coAnswering:[]}, lines: [], results: [], busy: [], fresh: false}
    const named = memberPrompt({...base, members:[ROSTER[0]!, removed]})
    expect(named).toContain('研究员（设备：工作电脑，已从中心移除，需要主人给这位幕僚重新选设备')
    const {deviceName:_name, ...unnamed} = removed
    const anonymous = memberPrompt({...base, members:[ROSTER[0]!, unnamed]})
    expect(anonymous).toContain('研究员（设备：已移除的设备，已从中心移除')
    expect(anonymous).not.toContain('node-a')
    expect(memberPrompt({...base, start:{...base.start, workOrderId:'order'}, members:[ROSTER[0]!, unnamed]})).toContain('已移除的设备')
    const self = memberPrompt({...base, member:{...remoteMember, deviceName:undefined}, members:[ROSTER[0]!, remoteMember]})
    expect(self).toContain('你在工作节点的项目目录 D:\\orders 工作。')
    expect(self).not.toContain('node-a')
    expect(memberPrompt({...base, member:remoteMember, members:[ROSTER[0]!, remoteMember]})).toContain('你在设备「工作电脑」的项目目录')
    const remote = new NodeRunner()
    const t = setup({roster:[ROSTER[0]!, unnamed], remote})
    await t.engine.start()
    expect(t.engine.view().members.find(row => row.memberId === 'res')).toMatchObject({removed:true, online:false})
    const line = t.engine.ownerSay('@研究员 看订单')
    await flush()
    expect(remote.calls).toHaveLength(0)
    expect(t.engine.deliveryOf(line.seq)).toMatchObject([{memberId:'res',outcome:'failed',detail:expect.stringContaining('已从中心移除')}])
  })

  it('回合进行中改了位置，状态区仍按实际执行的设备显示在线状态和名字', async () => {
    const remote = new NodeRunner()
    const devices = [{deviceId:'node-a',name:'工作电脑',online:true,orders:true},{deviceId:'node-b',name:'新电脑',online:false}]
    const t = setup({roster, remote, devices:() => devices})
    await t.engine.start()
    t.engine.ownerSay('@研究员 看订单')
    const {call,sink} = remote.last('res')
    t.setRoster([ROSTER[0]!,{...remoteMember,location:{deviceId:'node-b',directory:'/new'},deviceName:'新电脑',online:false}])
    t.engine.refreshMembers()
    expect(t.engine.view().members.find(row => row.memberId === 'res')).toMatchObject({location, online:true, deviceName:'工作电脑', orders:true})
    devices.shift()
    expect(t.engine.view().members.find(row => row.memberId === 'res')).toMatchObject({location, online:false, removed:true})
    expect(t.engine.view().members.find(row => row.memberId === 'res')?.deviceName).toBeUndefined()
    sink.finished(call.callId,{status:'completed',toolCalls:0,text:'好了'})
    await flush()
    expect(t.engine.view().members.find(row => row.memberId === 'res')).toMatchObject({location:{deviceId:'node-b',directory:'/new'}, online:false, deviceName:'新电脑'})
  })

  it('接口人看到设备，接力带回窗口之外的原话，不把相对链接挂成中心附件', async () => {
    const remote = new NodeRunner()
    const dir = temp()
    mkdirSync(join(dir,'project'))
    writeFileSync(join(dir,'project','result.md'), '中心同名文件')
    const t = setup({dir, roster, remote})
    await t.engine.start()
    const original = '看看订单列表为什么慢，只看不改'
    t.engine.ownerSay(original)
    const lead = t.dsh.last('liaison')
    expect(lead.call.prompt).toContain('设备：工作电脑，项目：D:\\orders，在线')
    for (let i = 0; i < 27; ++i) t.engine.note({speaker:'liaison', text:'补充背景' + i})
    t.engine.note({speaker:'owner', text:'另一件事'})
    lead.sink.finished(lead.call.callId, {text:'@研究员 看订单列表。', status:'completed', toolCalls:0})
    const {call,sink} = remote.last('res')
    expect(call.prompt).toContain('〔本次任务的主人原话〕\n' + original)
    expect(call.identity).toContain(location.directory)
    expect(call.identity).not.toContain(join(dir,'project'))
    expect(call.deliveryId).toBeTruthy()
    expect(call.group.workDir).toBe(location.directory)
    sink.finished(call.callId, {text:'[报告](result.md)', toolCalls:1, status:'completed'})
    const reply = t.engine.ledger.all().find(row => row.speakerId === 'res')
    expect(reply?.text).toBe('[报告](result.md)')
    expect(reply?.attachments).toBeUndefined()
    expect(t.engine.sessions.live(call.callId)).toBeUndefined()
  })

  it('重启和切回本机后，正在运行的远程回合继续在原设备补充、续推并等待叫停回执', async () => {
    const remote = new NodeRunner()
    const workDir = () => { throw new Error('中心目录不可用') }
    const t = setup({roster, remote, workDir})
    await t.engine.start()
    t.engine.ownerSay('@研究员 查一下')
    const {call, sink} = remote.last('res')
    sink.finished(call.callId, {text:'收到，我去排查一下。', status:'completed', toolCalls:0})
    const continuation = t.effects.find(row => row.type === 'continue')
    expect(continuation?.deliveryId).toBeTruthy()
    expect(continuation?.deliveryId).not.toBe(call.deliveryId)
    t.engine.dispose()
    remote.alive.add(call.callId)
    const resumed = setup({dir:t.dir, roster: ROSTER, remote, workDir})
    await resumed.engine.start()
    expect(remote.reattached[0]).toMatchObject({member:{location},deliveryId:continuation?.deliveryId})
    expect(resumed.engine.hasRemote).toBe(true)
    const words = resumed.engine.ownerSay('@研究员 不要带回原始订单')
    await flush()
    expect(remote.words[0]).toMatchObject({id:'steer-' + words.seq, text:expect.stringContaining('不要带回原始订单')})
    const reporter = remote.last('res').sink
    reporter.recoveredSteer?.('res',remote.words[0]!.id,'steered')
    expect(resumed.engine.deliveryOf(words.seq)?.[0]?.outcome).toBe('steered')
    reporter.remoteState?.(call.callId,'unknown')
    expect(resumed.engine.view().members.find(row => row.memberId === 'res')?.status).toBe('unknown')
    resumed.engine.stop('res')
    expect(remote.cancelled).toEqual([call.callId])
    expect(resumed.engine.view().members.find(row => row.memberId === 'res')?.status).toBe('stopping')
    reporter.finished(call.callId,{text:'',toolCalls:0,status:'cancelled'})
    expect(resumed.engine.hasRemote).toBe(false)
    expect(resumed.dsh.calls).toEqual([])
  })

  class LostRunner extends NodeRunner {
    lost = new Map<string, 'absent' | 'revoked'>()
    override async reattach(call: MemberReattach, sink: MemberCallSink) {
      const loss = this.lost.get(call.callId)
      if (!loss) return super.reattach(call, sink)
      this.reattached.push(call)
      return loss
    }
  }

  it.each([false,true])('中心从未交给节点的回合重启后按中断或已停止结算，成员可接新活（叫停中=%s）', async stopping => {
    const remote = new LostRunner()
    const t = setup({roster, remote})
    await t.engine.start()
    t.engine.ownerSay('@研究员 查订单')
    const {call} = remote.last('res')
    if (stopping) t.engine.stop('res')
    t.engine.dispose()
    remote.lost.set(call.callId,'absent')
    const resumed = setup({dir:t.dir, roster, remote})
    await resumed.engine.start()
    expect(remote.reattached.at(-1)).toMatchObject({callId:call.callId,member:{location}})
    expect(resumed.lines().at(-1)).toContain(stopping ? '尚未送到工作节点，已停止' : '因重启中断')
    expect(resumed.engine.view().members.find(row => row.memberId === 'res')?.status).toBe('idle')
    expect(resumed.engine.ledger.all().some(line => line.text.includes('不确定'))).toBe(false)
    resumed.engine.ownerSay('@研究员 再查一次')
    await flush()
    expect(remote.calls).toHaveLength(2)
    expect(remote.calls[1]?.member.location).toEqual(location)
  })

  it.each([false,true])('设备移除后的回合带说明结算，不再被跳过（重启=%s）', async restart => {
    const remote = new LostRunner()
    const t = setup({roster, remote})
    await t.engine.start()
    t.engine.ownerSay('@研究员 查订单')
    let {call, sink} = remote.last('res')
    let engine = t
    if (restart) {
      t.engine.dispose()
      remote.lost.set(call.callId,'revoked')
      engine = setup({dir:t.dir, roster, remote})
      await engine.engine.start()
    } else {
      engine.engine.stop('res')
      expect(engine.engine.view().members.find(row => row.memberId === 'res')?.status).toBe('stopping')
      sink.finished(call.callId,{status:'failed',text:'',toolCalls:0,detail:'工作节点已移除，这一回合的结果无法确认',abandoned:true})
    }
    expect(engine.lines().at(-1)).toBe('event:SuperHub:研究员：工作节点已移除，这一回合的结果无法确认。')
    expect(engine.engine.view().members.find(row => row.memberId === 'res')?.status).toBe('idle')
    engine.engine.ownerSay('@研究员 再查一次')
    await flush()
    expect(remote.calls).toHaveLength(2)
  })

  it('准备中收到的补充分开投递，叫停先到则不再开始', async () => {
    const remote = new NodeRunner()
    const fake = fakeMemory(new Set(['res']))
    const t = setup({roster, remote, memory:fake.memory})
    await t.engine.start()
    t.engine.ownerSay('@研究员 先查一次')
    t.engine.stop('res')
    await flush()
    expect(remote.calls).toHaveLength(0)
    expect(t.engine.view().members.find(row => row.memberId === 'res')?.status).toBe('idle')
    t.engine.ownerSay('@研究员 再查')
    t.engine.ownerSay('@研究员 只查北区')
    await flush()
    expect(remote.calls[0]?.prompt).toContain('青岚谱')
    expect(remote.calls[0]?.prompt).not.toContain('只查北区')
    expect(remote.words).toHaveLength(1)
    expect(remote.words[0]?.text).toContain('只查北区')
  })
})
