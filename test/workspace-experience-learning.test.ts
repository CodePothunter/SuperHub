import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { renderExperience, EXPERIENCE_EVIDENCE_LIMIT, type ExperienceEvidence } from '../src/core/workspace-experience.ts'
import type { Llm } from '../src/dsh/ports.ts'
import { workspaceFingerprint } from '../src/dsh/superhub-goals.ts'
import { createExperienceLearning, type ExperienceSignal } from '../src/dsh/workspace-experience-learning.ts'
import { WorkspaceStaffStore } from '../src/dsh/workspace-staff-store.ts'

const dirs: string[] = []
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, {recursive: true, force: true}) })

type DreamEvidence = {key: string; kind: string; readable: boolean; excerpt?: string}
type DreamEntry = {id: string; version: number; status: string; readOnly: boolean; text: string; evidence: DreamEvidence[]}
type ModelInput = {
  text?: string
  kind?: string
  summary?: string
  evidence: (ExperienceEvidence & {original?: boolean})[]
  existing: {id: string; version?: number; text: string; readOnly?: boolean; replacement?: string}[]
  /** Dream input. */
  audience?: {workspaceId: string | null; member: string | null}
  entries?: DreamEntry[]
  otherAudiences?: {id: string; version: number; audience: string; text: string}[]
}
type Answer = (input: ModelInput) => unknown | Promise<unknown>

function setup(now?: () => Date) {
  const root = mkdtempSync(join(tmpdir(), 'chief-experience-learning-'))
  dirs.push(root)
  const requests: ModelInput[] = []
  /** 每次请求用的模型，和 requests 一一对应。 */
  const models: string[] = []
  const workspace = (id: string) => { if (id !== 'alpha' && id !== 'beta') throw new Error('unknown workspace') }
  const store = new WorkspaceStaffStore(root, 'brain', () => [], workspace, now)
  function open(answer: Answer, extra: Partial<Parameters<typeof createExperienceLearning>[0]> = {}) {
    const llm = {async *stream(request) {
      expect(request.tools).toEqual([])
      const input = JSON.parse(request.messages[0]!.content[0]!.text) as ModelInput
      requests.push(input)
      models.push(request.model)
      yield {type: 'text-delta', text: JSON.stringify(await answer(input))}
    }} satisfies Pick<Llm, 'stream'>
    return createExperienceLearning({root, scope: 'brain', staff: store, writable: workspace, now,
      workspaces: () => ['alpha', 'beta'], llm: () => llm, model: () => ({provider: 'fixture', model: 'fixture'}),
      verifyOriginal: item => item.quote ? {origin: workspaceFingerprint(item.quote), source: item.id} : undefined,
      ...extra})
  }
  const edit = (action: string, requestId: string, fields: Record<string, unknown>) =>
    store.apply('alpha', {action, requestId, audience: 'shared', ...fields})
  /** The organizer's own writes, as a model-judged batch would make them. */
  const system = (id: string, changes: Record<string, unknown>[], workspaceId = 'alpha') =>
    store.applyExperienceBatch(workspaceId, {id, changes})
  const dreams = () => requests.filter(input => input.entries)
  return {root, store, open, edit, system, requests, models, dreams}
}

const resultText = 'pnpm test -- version cache: 3 tests passed'
function result(id = 'native-result-1', kind: ExperienceEvidence['kind'] = 'test'): ExperienceSignal {
  return {id, workspaceId: 'alpha', kind: 'delivery', sessionId: 'test-session', turnId: 'test-turn', summary: resultText,
    evidence: [{kind, id: 'test-proof', workspaceId: 'alpha', sessionId: 'test-session', quote: resultText}]}
}
/** An entry the model adopts directly after a delivery. */
const observe = (input: ModelInput) => input.entries ? {changes: []} : ({
  changes: [{action: 'learn', text: resultText, situation: '版本缓存已有测试', boundary: '只覆盖这三项缓存行为',
    basis: [input.evidence[0]!.id], verdict: 'accept', reason: '测试结果写明了这三项缓存行为'}],
})
const askToRemember = {id: 'owner-1', workspaceId: 'alpha', sessionId: 'test-session',
  text: '以后修版本缓存要检查同类调用路径'}
const queueFile = (root: string) => join(root, 'ops', 'superhub-experience-learning', workspaceFingerprint('brain') + '.json')

function artifact(id: string, orderId: string, quote: string): ExperienceSignal {
  const sessionId = 'interviews', workspaceId = 'alpha'
  return {id, workspaceId, kind: 'delivery', sessionId, orderId, summary: '访谈引文与时间戳',
    evidence: [{kind: 'artifact', id, workspaceId, sessionId, orderId, messageId: 'message-' + id,
      fileId: 'file-' + id, resultId: 'result-' + id, version: 'version-' + id, quote}]}
}

describe('SuperHub 经验学习', () => {
  it('停用后新交付与队列重放均不向整理模型转交旧经验或已失效引文', async () => {
    const f = setup()
    const old = f.edit('learn','before',{text:'以后这个工作区的技术文章都附上可复现实验，旧条目哨兵'}).sharedExperiences![0]!
    f.system('other',[{action:'learn',audience:'shared',text:'技术文章先核对来源', reason:'材料',
      evidence:[{kind:'artifact',id:'gone',workspaceId:'alpha',quote:'过期引文哨兵'}]}])
    const options = {verifyOriginal:(item:ExperienceEvidence) => ({origin:item.id,current:item.id !== 'gone'})}
    const first = f.open(()=>({changes:[]}),options)
    const fresh = {...result('fresh','delivery'),summary:'技术文章'}
    first.observe(fresh)
    first.dispose()
    f.edit('retire','off',{memoryId:old.id,version:1})
    const next = f.open(()=>({changes:[]}),options)
    await next.flush('alpha')
    await next.settle({...fresh,id:'immediate'})
    await next.settle(artifact('gone','o','过期引文哨兵'))
    expect(f.requests.some(row => row.existing?.some(item=>item.text==='技术文章先核对来源'))).toBe(true)
    expect(JSON.stringify(f.requests)).not.toMatch(/旧条目哨兵|过期引文哨兵/)
  })

  it('临时要求不能改写既有经验，实时、显式更正与旧队列重放一致', async () => {
    const f = setup()
    const text = '以后这个工作区的技术文章都需要图表'
    const memory = f.edit('learn','req',{text}).sharedExperiences![0]!
    const once = {...askToRemember,text:'这一篇技术文章多放一张图'}
    const learning = f.open(input => ({action:'revise',id:memory.id,quote:input.text}))
    await learning.interpretOwner(once)
    expect(f.store.experienceMemories('alpha')[0]).toMatchObject({version:1,text})
    expect(()=>learning.correct({requestId:'direct',action:'revise',workspaceId:'alpha',source:once,
      memory:{id:memory.id,version:1},quote:once.text})).toThrow('长期经验')
    learning.dispose()
    const path = queueFile(f.root)
    const queue = JSON.parse(readFileSync(path,'utf8'))
    const changes = [{action:'revise',actor:'owner',memoryId:memory.id,version:1,audience:'shared',text:once.text,reason:once.text}]
    const materials = [{kind:'owner',source:once},{kind:'correction',input:{action:'revise',workspaceId:'alpha',source:once,
      memory:{id:memory.id,version:1},quote:once.text}}]
    for (const material of materials) for (const cached of [true,false]) {
      queue.pending.push({id:material.kind+'-legacy-'+cached,hash:'old',workspaceId:'alpha',material,
        ...cached && {batch:{changes,basedOn:[{id:memory.id,version:1}],evidence:[],policy:3}}})
    }
    writeFileSync(path,JSON.stringify(queue))
    const next = f.open(input => input.entries ? {changes:[]} : {action:'revise',id:memory.id,quote:input.text})
    expect(await next.flush('alpha')).toMatchObject({changes:0,pending:0,failed:0})
    expect(f.store.experienceMemories('alpha')[0]).toMatchObject({version:1,text})
  })

  it('经验核对：同类任务收到主人明确指定的检查，临时要求、其他主题、其他工作区不继承', async () => {
    const f = setup()
    const learning = f.open(input => ({action:'remember', quote:input.text?.replace('这一篇','')}))
    const text = '以后这个工作区的技术文章都附上可复现实验'
    await learning.interpretOwner({...askToRemember,text})
    await learning.interpretOwner({...askToRemember,id:'only-once',text:'这一篇多放一张图'})
    expect(f.store.experienceMemories('alpha')).toHaveLength(1)
    const task = '写一篇缓存优化技术文章'
    const first = f.store.selectExperience({workspaceId:'alpha',task})
    expect(renderExperience(first)).toContain('交付前核对')
    expect(renderExperience(first)).toContain('可复现实验')
    const unrelated = f.store.selectExperience({workspaceId:'alpha',task:'汇总本周实验费用'})
    expect(unrelated.entries).toEqual([])
    expect(unrelated.authorized).toEqual([])
    expect(f.store.selectExperience({workspaceId:'alpha',task,purposeTask:'这次技术文章不需要附上实验'}).entries).toEqual([])
    expect(() => learning.correct({requestId:'temporary',action:'remember',workspaceId:'alpha',quote:'多放一张图',
      source:{...askToRemember,id:'transient',text:'这一篇多放一张图'}})).toThrow('长期经验')
    expect(f.store.selectExperience({workspaceId:'beta',task}).entries).toEqual([])
    f.store.recordExperienceDelivery(first,{orderId:'draft',turnId:'one',sessionId:'s',executorId:'writer'})
    f.store.recordExperienceDelivery(first,{orderId:'draft',turnId:'one',sessionId:'s',executorId:'writer'})
    const stored = new WorkspaceStaffStore(f.root,'brain',()=>[],()=>{})
    expect(stored.experienceDeliveries({workspaceId:'alpha'})).toEqual([expect.objectContaining({entries:[expect.objectContaining({check:true})]})])
    f.edit('retire','off',{memoryId:first.entries[0]!.id,version:1})
    expect(() => stored.assertExperienceCurrent(first)).toThrow()
    expect(stored.selectExperience({workspaceId:'alpha',task}).entries).toEqual([])
  })

  it('经验核对：过期交付、模型自述和部分成果不能充当有效采用或为既有经验增加支持', async () => {
    const f = setup()
    const known = resultText
    f.system('auto',[{action:'learn',audience:'shared',text:known,reason:'以往证据'}])
    const selection = f.store.selectExperience({workspaceId:'alpha',task:'version cache'})
    f.store.recordExperienceDelivery(selection,{sessionId:'interviews',turnId:'turn',executorId:'writer',orderId:'order'})
    const lesson = selection.entries[0]!
    const learning = f.open(input => input.entries ? {changes:[]} : ({
      changes:[{action:'support',id:lesson.id,basis:[input.evidence[0]!.id],verdict:'accept',reason:'据称已经完成'}],
      feedback:[{id:lesson.id, version:lesson.version,kind:'supported',basis:input.evidence[0]!.id,exactEvidenceQuote:'实验'}],
    }),{verifyOriginal:item => ({origin:item.id,current:item.id!=='old',authoritative:item.id!=='partial'})})
    for (const id of ['old','partial','summary']) {
      const signal = artifact(id,'order','附有可复现实验')
      if (id === 'summary') signal.evidence = [{...signal.evidence[0]!,kind:'delivery'}]
      await learning.settle({...signal,turnId:'turn'})
    }
    expect(f.store.experienceMemories('alpha')[0]?.feedback ?? []).toEqual([])
    expect(f.store.experienceMemories('alpha')[0]?.evidence ?? []).toEqual([])
    const signal = {...artifact('latest','order','附有可复现实验'), turnId:'turn'}
    await learning.settle(signal)
    await learning.settle(signal)
    expect(f.store.experienceMemories('alpha')[0]?.feedback).toHaveLength(1)
  })

  it('立即登记主人确切的本区原话，重复请求无需模型，修订证据保留送达的原版本', () => {
    const f = setup(), learning = f.open(() => { throw new Error('unexpected model') })
    const request = {requestId: 'remember', action: 'remember' as const, source: askToRemember,
      workspaceId: 'alpha', quote: askToRemember.text}
    expect(learning.correct(request)).toEqual({recorded: true})
    expect(learning.correct(request)).toEqual({recorded: false})
    expect(() => learning.correct({...request, requestId: 'other', workspaceId: 'beta'})).toThrow('当前范围')
    expect(() => learning.correct({...request, requestId: 'other', quote: '凭空捏造的主人原话'})).toThrow('连续原话')
    expect(f.store.experienceMemories('beta')).toEqual([])
    const [first] = f.store.experienceMemories('alpha')
    expect(first).toMatchObject({text: request.quote, status: 'active', audience: 'shared',
      maintenance: {actor: 'owner'}, evidence: [{id: 'owner-1'}]})
    const selection = f.store.selectExperience({workspaceId: 'alpha', task: '检查版本缓存调用路径'})
    expect(selection.entries).toHaveLength(1)
    f.store.recordExperienceDelivery(selection, {sessionId: 'test-session', turnId: 'test-turn', executorId: 'agent'})
    const revised = {id: 'owner-2', text: '以后也要检查所有缓存清理路径', workspaceId: 'alpha', sessionId: 'test-session'}
    expect(learning.correct({requestId: 'revise', action: 'revise', source: revised, workspaceId: 'alpha',
      quote: revised.text, memory: {id: first!.id, version: first!.version}})).toEqual({recorded: true})
    expect(f.store.experienceMemories('alpha')[0]).toMatchObject({text: revised.text, version: first!.version + 1,
      feedback: [{kind: 'owner-correction', memory: {id: first!.id, version: first!.version}, turnId: 'test-turn'}]})
    expect(f.requests).toHaveLength(0)
  })

  it('模型给出 accept 才直接生效，理由取自模型；没有采纳结论的不再记成候选，复核建议也被丢弃', async () => {
    const f = setup()
    const cited = (input: ModelInput) => input.evidence[0]!.id
    expect(await f.open(input => ({changes: [{action: 'learn', text: resultText, situation: '版本缓存已有测试', boundary: '只覆盖这三项缓存行为',
      basis: [cited(input)], verdict: 'candidate', missing: '另一张工单', reason: '测试输出原样',
      citations: [{basis: cited(input), quote: resultText}]}]})).settle(result())).toMatchObject({processed: 1, changes: 0})
    expect(f.store.experienceMemories('alpha')).toEqual([])

    const reason = '两次修复都在核对同类调用路径后才通过，以后修缓存可以直接照做'
    await f.open(input => ({changes: [{action: 'learn', text: '修版本缓存后逐一检查同类调用路径', situation: '版本缓存修复',
      boundary: '只限本项目的缓存层', basis: [cited(input)], verdict: 'accept', reason}]})).settle(result('second'))
    const adopted = f.store.experienceMemories('alpha').find(memory => memory.text.startsWith('修版本缓存'))
    expect(adopted).toMatchObject({status: 'active', source: 'suggestion', maintenance: {action: 'accept', actor: 'system', reason}})
    expect(adopted).not.toHaveProperty('pendingReason')
    expect(f.store.selectExperience({workspaceId: 'alpha', task: '修版本缓存 同类调用路径'}).entries).toEqual([
      expect.objectContaining({id: adopted!.id})])

    // A review flag or a verdict without adoption asks the owner to act: neither is written.
    expect(await f.open(input => ({changes: [{action: 'review', id: adopted!.id, reason: '建议主人复核'},
      {action: 'support', id: adopted!.id, basis: [cited(input)], verdict: 'candidate', missing: '还缺', reason: '同一份结果'}]}))
      .settle(result('third'))).toMatchObject({processed: 1, changes: 0})
    expect(f.store.experienceMemories('alpha')).toEqual([expect.objectContaining({id: adopted!.id, version: 1})])
    expect(f.store.experienceMemories('alpha')[0]).not.toHaveProperty('reviewNote')
    expect(() => f.system('no-reason', [{action: 'learn', audience: 'shared', text: '没有理由的采纳'}])).toThrow('理由')
    expect(() => f.system('no-accept-reason', [{action: 'accept', audience: 'shared', memoryId: adopted!.id, version: 1}]))
      .toThrow('理由')
  })

  it('引用清单外、他区或已删除工单的证据、引文不在原件里的项被丢弃，其余照写；答复无法解析时不写', async () => {
    const f = setup()
    const ok = result()
    const deleted: ExperienceEvidence = {kind: 'group', id: 'deleted-line', workspaceId: 'alpha', sessionId: 'test-session',
      orderId: 'deleted-order', messageId: 'g-3', quote: '已删除工单里的发言'}
    const signal = {...ok, id: 'mixed', summary:'包含已删除工单里的发言', evidence: [...ok.evidence, deleted,
      {...ok.evidence[0]!, id: 'beta-proof', workspaceId: 'beta'}]}
    const extra = {verifyEvidence: (item: ExperienceEvidence) => item.orderId !== 'deleted-order'}
    const learning = f.open(input => {
      expect(JSON.stringify(input)).not.toContain('已删除工单里的发言')
      expect(input.evidence.map(item => [item.kind, item.workspaceId, item.orderId ?? null])).toEqual([['test', 'alpha', null]])
      const key = input.evidence[0]!.id
      return {changes: [
        {action: 'learn', text: '凭空依据', basis: ['invented-id'], verdict: 'accept', reason: '模型编的编号'},
        {action: 'learn', text: '引文对不上', basis: [key], verdict: 'accept', reason: '引文改了数字',
          citations: [{basis: key, quote: 'version cache: 5 tests passed'}]},
        {action: 'learn', text: '合法的一项', basis: [key], verdict: 'accept', reason: '测试写明了结果', citations: [{basis: key, quote: '3 tests passed'}]},
      ]}
    }, extra)
    expect(await learning.settle(signal)).toMatchObject({processed: 1, changes: 1, failed: 0})
    expect(f.store.experienceMemories('alpha').map(memory => [memory.text, memory.status])).toEqual([['合法的一项', 'active']])
    learning.dispose()

    const before = f.store.experienceMemories('alpha')
    for (const answer of ['不是 JSON', {changes: '没有列表'}, {changes: Array.from({length: 4}, () => ({action: 'review'}))}]) {
      const broken = f.open(() => answer, extra)
      await expect(broken.settle(result('broken'))).rejects.toThrow()
      broken.dispose()
    }
    expect(f.store.experienceMemories('alpha')).toEqual(before)
    expect(JSON.parse(readFileSync(queueFile(f.root), 'utf8')).pending).toHaveLength(1)
  })

  it('主人原话与主人手动采纳的条目只读：改写、停用和合并都被拒，复核建议不再写入', async () => {
    const f = setup()
    const owner = f.edit('learn', 'owner', {text: '以后核对缓存路径'}).sharedExperiences![0]!
    f.system('adopted', [{action: 'learn', audience: 'shared', text: '缓存清理后重新预热', reason: '旧数据'}])
    f.system('legacy', [{action: 'learn', audience: 'shared', text: '以后核对缓存路径。', reason: '旧数据', source: 'suggestion'}])
    const path = join(f.root, 'ops', 'superhub-staff', workspaceFingerprint('brain') + '.json')
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    // Adopted by hand from a candidate (version 2), and adopted by hand before maintenance was recorded.
    Object.assign(raw.memories.find((memory: {text: string}) => memory.text === '缓存清理后重新预热'),
      {version: 2, maintenance: {action: 'accept', actor: 'manual', at: '2026-11-20T00:00:00.000Z'}})
    delete raw.memories.find((memory: {text: string}) => memory.text === '以后核对缓存路径。').maintenance
    writeFileSync(path, JSON.stringify(raw))
    const candidate = f.store.experienceMemories('alpha').find(memory => memory.text === '缓存清理后重新预热')!
    const legacy = f.store.experienceMemories('alpha').find(memory => memory.text === '以后核对缓存路径。')!
    const before = f.store.experienceMemories('alpha').map(memory => [memory.id, memory.version, memory.status])
    const learning = f.open(input => {
      expect(input.entries!.every(entry => entry.readOnly)).toBe(true)
      return {changes: [
        {action: 'revise', id: owner.id, version: owner.version, text: '核对缓存路径和预热', basis: [input.entries![0]!.evidence[0]?.key], reason: '改写'},
        {action: 'retire', id: candidate.id, reason: '模型觉得过时'},
        {action: 'merge', id: owner.id, duplicateId: legacy.id, reason: '同一句话'},
        {action: 'review', id: legacy.id, reason: '与主人原话重复，建议主人决定保留哪条'},
      ]}
    })
    expect(await learning.flush('alpha')).toMatchObject({processed: 1, changes: 0, failed: 0})
    expect(f.store.experienceMemories('alpha').map(memory => [memory.id, memory.version, memory.status])).toEqual(before)
    expect(f.store.experienceMemories('alpha').find(memory => memory.id === legacy.id)).not.toHaveProperty('reviewNote')
    expect(f.store.view('alpha', true).sharedExperiences?.find(memory => memory.id === legacy.id)).not.toHaveProperty('reviewSuggested')
    for (const change of [{action: 'retire', memoryId: candidate.id, version: 2}, {action: 'revise', memoryId: owner.id, version: 1, text: '改'},
      {action: 'merge', memoryId: owner.id, version: 1, duplicateId: legacy.id, duplicateVersion: legacy.version}]) {
      expect(() => f.system('owner-' + change.action, [{...change, audience: 'shared', reason: '整理'}])).toThrow('主人确认')
    }
  })

  it('主人停用过的内容，整理不能以相同内容再次记回或采纳；主人自己重新记下后不再拦截', async () => {
    const f = setup()
    const first = f.edit('learn', 'owner-version', {text: resultText}).sharedExperiences![0]!
    f.edit('retire', 'owner-retires', {memoryId: first.id, version: first.version, reason: '不再适用'})
    const learning = f.open(input => input.entries ? {changes: []} : {changes: [
      {action: 'learn', text: ' PNPM test — version cache:  3 tests passed。', basis: [input.evidence[0]!.id], verdict: 'accept', reason: '原样'},
    ]})
    expect(await learning.settle(result())).toMatchObject({processed: 1, changes: 0})
    expect(f.store.experienceMemories('alpha').map(memory => memory.status)).toEqual(['retired'])
    expect(() => f.system('relearn', [{action: 'learn', audience: 'shared', text: resultText, reason: '原样'}])).toThrow('不能自动记回')
    const staffMember = f.store.apply('alpha', {action: 'create', name: '雪松', brief: '测试', requestId: 'member'}).members[0]!
    // Another audience is not affected by the owner's decision for the shared one.
    f.system('member-copy', [{action: 'learn', audience: 'staff', staffId: staffMember.id, text: resultText, reason: '原样'}])
    f.edit('learn', 'owner-again', {text: resultText})
    f.system('after-owner', [{action: 'learn', audience: 'shared', text: resultText, reason: '原样'}])
    expect(f.store.experienceMemories('alpha').filter(memory => memory.text === resultText)).toHaveLength(4)
  })

  it('主人停用的正文还留在另一条系统条目上时，Dream 只改情境也被单项丢弃，同批其他变更照写', async () => {
    const f = setup()
    const proof: ExperienceEvidence = {kind: 'delivery', id: 'report', workspaceId: 'alpha', sessionId: 'group', orderId: 'order',
      messageId: 'g-1', quote: '交付前核对了每条引文的出处'}
    const owner = f.edit('learn', 'owner', {text: '交付前核对引文出处'}).sharedExperiences![0]!
    f.system('entries', [
      {action: 'learn', audience: 'shared', text: '交付前核对引文出处。', reason: '回报', evidence: [proof]},
      {action: 'learn', audience: 'shared', text: '64 静卦、4032 个组合通过对照', reason: '测试输出原样'},
    ])
    f.edit('retire', 'owner-retires', {memoryId: owner.id, version: 1, reason: '不再适用'})
    const copy = f.store.experienceMemories('alpha').find(memory => memory.text === '交付前核对引文出处。')!
    const output = f.store.experienceMemories('alpha').find(memory => memory.text.startsWith('64'))!
    const learning = f.open(input => {
      const entry = input.entries!.find(item => item.id === copy.id)!
      return {changes: [
        {action: 'revise', id: copy.id, version: 1, situation: '所有交付', basis: [entry.evidence[0]!.key], reason: '情境更宽'},
        {action: 'retire', id: output.id, version: 1, reason: '一次测试的计数，需要时可重读测试输出'},
      ]}
    })
    expect(await learning.flush('alpha')).toMatchObject({changes: 1, failed: 0, pending: 0})
    const after = f.store.experienceMemories('alpha')
    expect(after.find(memory => memory.id === copy.id)).toMatchObject({version: 1, status: 'active'})
    expect(after.find(memory => memory.id === copy.id)).not.toHaveProperty('situation')
    expect(after.find(memory => memory.id === output.id)).toMatchObject({version: 2, status: 'retired'})
  })

  it('同一工作区里共同条目与成员专属条目同文时，Dream 保留共同条目，被合并的专属副本可从历史恢复', async () => {
    const f = setup()
    const member = f.store.apply('alpha', {action: 'create', name: '雪松', brief: '测试', requestId: 'member'}).members[0]!
    const rule = '时间必须显式带 UTC 偏移，仅支持整分钟'
    f.system('copies', [{action: 'learn', audience: 'shared', text: rule, reason: '接口说明'},
      {action: 'learn', audience: 'staff', staffId: member.id, text: rule, reason: '接口说明'}])
    const shared = f.store.experienceMemories('alpha').find(memory => memory.audience === 'shared')!
    const own = f.store.experienceMemories('alpha').find(memory => memory.audience === 'staff')!
    const learning = f.open(input => {
      if (input.audience?.member === null) {
        expect(input.otherAudiences).toEqual([expect.objectContaining({id: own.id, audience: 'staff:雪松', text: rule})])
        return {changes: [{action: 'merge', id: shared.id, duplicateId: own.id, reason: '与本区共同经验相同，雪松也会收到共同条目'}]}
      }
      return {changes: []}
    })
    // G5: a member's copy never absorbs the shared entry; that would narrow the audience.
    expect(() => f.system('reverse', [{action: 'merge', audience: 'staff', staffId: member.id, memoryId: own.id, version: 1,
      duplicateId: shared.id, duplicateVersion: 1, reason: '反向合并'}])).toThrow('受众')
    expect(await learning.flush('alpha')).toMatchObject({processed: 2, changes: 1, failed: 0})
    expect(f.store.experienceMemories('alpha').map(memory => [memory.audience, memory.status])).toEqual([['shared', 'active'], ['staff', 'retired']])
    const retired = f.store.view('alpha').retiredMemories?.find(memory => memory.id === own.id)
    expect(retired).toMatchObject({maintenance: {action: 'retire', actor: 'system', reason: '与本区共同经验相同，雪松也会收到共同条目'},
      previousVersions: [1]})
    expect(f.store.selectExperience({workspaceId: 'alpha', staffId: member.id, task: '时间 UTC 偏移'}).entries.map(entry => entry.id))
      .toEqual([shared.id])
    // Nothing new after the merge: the next dream does not ask about the same entries again.
    expect(await learning.flush('alpha')).toMatchObject({processed: 0, changes: 0})
    // The member's batch had nothing left to review after the merge.
    expect(f.dreams()).toHaveLength(1)
    f.store.apply('alpha', {action: 'restore', staffId: member.id, memoryId: own.id, version: retired!.version, restoreVersion: 1, requestId: 'restore'})
    expect(f.store.experienceMemories('alpha').find(memory => memory.id === own.id)).toMatchObject({status: 'active', text: rule})
  })

  it('Dream 按受众分批、近期送达优先、不看旧候选，同一状态不再调用模型，旧版候选待办直接完成', async () => {
    const f = setup()
    f.system('many', Array.from({length: 31}, (_, index) => ({action: 'learn', audience: 'shared',
      text: '条目 ' + String(index).padStart(2, '0'), reason: '测试'})))
    f.edit('learn', 'legacy-candidate', {text: '条目 31', proposed: true})
    const delivered = f.store.experienceMemories('alpha').find(memory => memory.text === '条目 17')!
    f.system('marker', [{action: 'revise', audience: 'shared', memoryId: delivered.id, version: 1, text: '送达标记 marker', reason: '测试'}])
    const selection = f.store.selectExperience({workspaceId: 'alpha', task: '送达标记 marker'})
    f.store.recordExperienceDelivery(selection, {sessionId: 's', turnId: 't', executorId: 'e'})
    const learning = f.open(() => ({changes: []}))
    expect(await learning.flush('alpha')).toMatchObject({processed: 2, changes: 0, failed: 0})
    const [first, second] = f.dreams()
    expect(first!.entries).toHaveLength(30)
    expect(second!.entries).toHaveLength(1)
    expect(first!.entries![0]).toMatchObject({status: 'active', text: '送达标记 marker'})
    expect(f.dreams().flatMap(input => input.entries!).map(entry => entry.text)).not.toContain('条目 31')
    expect(f.dreams().flatMap(input => input.entries!).every(entry => entry.status === 'active')).toBe(true)
    expect(await learning.flush('alpha')).toMatchObject({processed: 0})
    expect(await learning.flush()).toMatchObject({processed: 0})
    expect(f.dreams()).toHaveLength(2)

    const queue = JSON.parse(readFileSync(queueFile(f.root), 'utf8'))
    const legacy = {kind: 'candidate', memory: {id: delivered.id, version: 2}, policy: 1}
    queue.pending.push({id: 'legacy-candidate', hash: workspaceFingerprint(legacy), workspaceId: 'alpha', material: legacy})
    writeFileSync(queueFile(f.root), JSON.stringify(queue))
    expect(await learning.flush('alpha')).toMatchObject({processed: 1, changes: 0, pending: 0})
    expect(JSON.parse(readFileSync(queueFile(f.root), 'utf8')).receipts['legacy-candidate']).toBe(workspaceFingerprint(legacy))
    expect(f.requests).toHaveLength(2)
  })

  it('Dream 交给模型宿主读出的原文，读不到或已删除的证据标为不可读且不能作为采纳依据', async () => {
    const f = setup()
    const where = {workspaceId: 'alpha', sessionId: 'group'}
    const gone: ExperienceEvidence = {...where, kind: 'group', id: 'gone', messageId: 'g-1', orderId: 'kept', quote: '存的引文'}
    const deleted: ExperienceEvidence = {...where, kind: 'delivery', id: 'deleted', orderId: 'deleted-order', messageId: 'g-2'}
    const readable: ExperienceEvidence = {...where, kind: 'delivery', id: 'present', orderId: 'kept', messageId: 'g-3'}
    f.system('entries', [
      {action: 'learn', audience: 'shared', text: '只有读不到的依据', reason: '回报', evidence: [gone, deleted]},
      {action: 'learn', audience: 'shared', text: '有可读原文的做法', reason: '回报', evidence: [readable]},
    ])
    const learning = f.open(input => {
      const unread = input.entries!.find(entry => entry.text === '只有读不到的依据')!
      const read = input.entries!.find(entry => entry.text === '有可读原文的做法')!
      expect(unread.evidence.map(({kind, readable, excerpt}) => [kind, readable, excerpt])).toEqual([
        ['group', false, undefined], ['delivery', false, undefined]])
      expect(read.evidence).toEqual([{key: expect.stringMatching(/^e\d$/), kind: 'delivery', readable: true, excerpt: '回报原文：present'}])
      const [key] = read.evidence.map(item => item.key)
      return {changes: [
        {action: 'revise', id: unread.id, situation: '所有交付', basis: [unread.evidence[0]!.key], reason: '看起来可以'},
        {action: 'revise', id: read.id, situation: '交付回报', basis: [key], reason: '回报原文写明了这样做的结果',
          citations: [{basis: key, quote: '回报原文'}]},
      ]}
    }, {verifyEvidence: item => item.orderId !== 'deleted-order',
      readEvidence: item => item.id === 'gone' ? undefined : {excerpt: '回报原文：' + item.id}})
    expect(await learning.flush('alpha')).toEqual({processed: 1, changes: 1, pending: 0, failed: 0})
    expect(f.store.experienceMemories('alpha').map(memory => [memory.text, memory.version, memory.situation, memory.maintenance?.reason])).toEqual([
      ['只有读不到的依据', 1, undefined, '回报'], ['有可读原文的做法', 2, '交付回报', '回报原文写明了这样做的结果']])
  })

  it('Dream 不再复查旧候选，也不写复核建议；淘汰一次性输出并写明理由', async () => {
    const f = setup()
    const where = {workspaceId: 'alpha', sessionId: 'group', orderId: 'order'}
    f.edit('learn', 'legacy-candidate', {text: '交付前先核对引文出处', proposed: true,
      evidence: [{...where, kind: 'delivery', id: 'report', messageId: 'g-1'}]})
    f.system('entries', [{action: 'learn', audience: 'shared', text: '64 静卦、4032 个组合通过对照', reason: '测试输出原样'}])
    const [candidate, output] = f.store.experienceMemories('alpha')
    const learning = f.open(input => {
      expect(input.entries!.map(entry => entry.id)).toEqual([output!.id])
      return {changes: [
        {action: 'keep', id: candidate!.id, version: 1, missing: '另一张工单里同样核对出处的结果', reason: '只有一份回报'},
        {action: 'accept', id: candidate!.id, version: 1, reason: '可以采纳'},
        {action: 'review', id: output!.id, version: 1, reason: '建议主人复核'},
        {action: 'retire', id: output!.id, version: 1, reason: '一次测试的计数，需要时可重读测试输出'},
      ]}
    })
    expect(await learning.flush('alpha')).toMatchObject({changes: 1})
    expect(f.store.experienceMemories('alpha')[0]).toEqual(candidate)
    expect(f.store.view('alpha', true).sharedExperiences).toEqual([
      expect.objectContaining({id: output!.id, version: 2, status: 'retired',
        maintenance: expect.objectContaining({actor: 'system', action: 'retire', reason: '一次测试的计数，需要时可重读测试输出'})}),
    ])
  })

  it('主人临时指令不落库，明确的长期要求按原话入库且重启后保持幂等', async () => {
    const f = setup()
    const answer: Answer = input => input.text === askToRemember.text
      ? {action: 'remember', quote: input.text} : {action: 'none'}
    const learning = f.open(answer)
    await learning.interpretOwner({...askToRemember, id: 'one-off', text: '这次用表格'})
    expect(f.store.experienceMemories('alpha')).toHaveLength(0)
    await learning.interpretOwner(askToRemember)
    learning.dispose()
    await f.open(answer).interpretOwner(askToRemember)
    expect(f.requests).toHaveLength(2)
    expect(f.store.experienceMemories('alpha')).toHaveLength(1)
  })

  it('升级前已解读但未提交的主人原话按原变更集提交，不让模型重新解读', async () => {
    const f = setup()
    const blocked = f.open(input => ({action: 'remember', quote: input.text}), {staff: {
      experienceMemories: f.store.experienceMemories.bind(f.store),
      experienceDeliveries: f.store.experienceDeliveries.bind(f.store),
      view: f.store.view.bind(f.store),
      applyExperienceBatch() { throw new Error('not committed') },
    }})
    await expect(blocked.interpretOwner(askToRemember)).rejects.toThrow('not committed')
    blocked.dispose()
    const queue = JSON.parse(readFileSync(queueFile(f.root), 'utf8'))
    queue.pending[0].batch.policy = 1
    writeFileSync(queueFile(f.root), JSON.stringify(queue))
    // Asked again, the model would now read the same words as a one-off.
    const recovered = f.open(input => input.entries ? {changes: []} : {action: 'none'})
    expect(await recovered.flush('alpha')).toMatchObject({failed: 0, pending: 0})
    expect(f.store.experienceMemories('alpha')).toEqual([expect.objectContaining({text: askToRemember.text, status: 'active',
      source: 'owner', maintenance: expect.objectContaining({actor: 'owner'})})])
    expect(f.requests.filter(input => input.text !== undefined)).toHaveLength(1)
  })

  it('只把经验存储能接收的依据交给整理模型，全部引用仍能落盘', async () => {
    const f = setup()
    const learning = f.open(input => ({
      changes:[{action:'learn',text:'使用真实缓存检查结果',basis:input.evidence.map(evidence=>evidence.id),verdict:'accept',reason:'多份测试结果'}],
    }))
    const signal = result()
    expect(await learning.settle({...signal,evidence:Array.from({length:EXPERIENCE_EVIDENCE_LIMIT + 2},(_,index)=>
      ({...signal.evidence[0]!,id:'proof-'+index}))})).toMatchObject({processed:1,changes:1,pending:0,failed:0})
    expect(f.store.experienceMemories('alpha')[0]?.evidence).toHaveLength(EXPERIENCE_EVIDENCE_LIMIT)
  })

  it('群聊点名的长期做法属于指定幕僚；Dream 把重复的系统条目合并到主人条目，旧候选原样保留，没有新变化时不再重读', async () => {
    const f = setup()
    const member = f.store.apply('alpha', {action: 'create', name: '雪松', brief: '测试', requestId: 'member'}).members[0]!
    const active = f.edit('learn', 'old-active', {text: resultText}).sharedExperiences![0]!
    f.system('old-copy', [{action: 'learn', audience: 'shared', text: resultText, reason: '回报'}])
    f.edit('learn', 'old-candidate', {text: resultText, proposed: true})
    const candidate = f.store.experienceMemories('alpha').find(memory => memory.status === 'proposed')!
    const quote = '雪松，以后修版本缓存要检查同类调用路径'
    const learning = f.open(input => {
      if (!input.entries) return {action: 'remember', quote, staffName: '雪松'}
      expect(input.entries.map(entry => entry.status)).not.toContain('proposed')
      const duplicate = input.entries.find(entry => !entry.readOnly && entry.text === resultText)
      return {changes: duplicate ? [{action: 'merge', id: active.id, duplicateId: duplicate.id, reason: '与已采纳的主人条目相同'}] : []}
    })
    await learning.interpretOwner({...askToRemember, text: quote})
    expect(f.store.experienceMemories('alpha').find(memory => memory.text === quote))
      .toMatchObject({staffId: member.id, audience: 'staff', status: 'active'})
    expect(await learning.flush('alpha')).toMatchObject({processed: 2, changes: 1, pending: 0, failed: 0})
    expect(f.store.experienceMemories('alpha').map(memory => [memory.text, memory.status, memory.maintenance?.reason])).toEqual([
      [resultText, 'active', undefined], [resultText, 'retired', '与已采纳的主人条目相同'], [resultText, 'proposed', undefined],
      [quote, 'active', undefined]])
    expect(f.store.experienceMemories('alpha').find(memory => memory.id === candidate.id)).toEqual(candidate)
    expect(await learning.flush('alpha')).toMatchObject({processed: 0, changes: 0})
    expect(f.requests).toHaveLength(3)
  })

  it('变更提交后、处理位置写入前中断时，重启以同一变更集回放，周时钟和手动走同一队列', async () => {
    const f = setup()
    const staff: Parameters<typeof createExperienceLearning>[0]['staff'] = {
      experienceMemories: f.store.experienceMemories.bind(f.store),
      experienceDeliveries: f.store.experienceDeliveries.bind(f.store),
      view: f.store.view.bind(f.store),
      applyExperienceBatch(...input) {
        f.store.applyExperienceBatch(...input)
        throw new Error('simulated crash after commit')
      },
    }
    const cutoff = '2026-11-25T08:00:00.000Z'
    const first = f.open(observe, {staff, now: () => new Date(cutoff)})
    expect(first.startedAt).toBe(cutoff)
    await expect(first.settle(result())).rejects.toThrow('simulated crash')
    first.dispose()
    const queue = JSON.parse(readFileSync(queueFile(f.root), 'utf8'))
    delete queue.pending[0].batch.policy
    writeFileSync(queueFile(f.root), JSON.stringify(queue))
    const recovered = f.open(input => {
      if (!input.entries) throw new Error('unexpected reanalysis')
      return {changes: []}
    })
    expect(recovered.startedAt).toBe(cutoff)
    const [weekly, manual] = await Promise.all([recovered.scheduled('clock:weekly-dream:2026-11-29'), recovered.flush('alpha')])
    expect(weekly).toMatchObject({processed: 2, changes: 0, pending: 0, failed: 0})
    expect(manual).toMatchObject({processed: 0, changes: 0, pending: 0, failed: 0})
    expect(f.store.experienceMemories('alpha')).toHaveLength(1)
    expect(f.requests).toHaveLength(2)
    recovered.dispose()
    expect(await f.open(observe).scheduled('clock:weekly-dream:2026-11-29')).toBeUndefined()
  })

  it('主人在模型整理期间停用经验，旧变更等待重新分析并且不会复活已停用内容', async () => {
    const f = setup()
    f.edit('learn', 'version-one', {text: resultText})
    const [original] = f.store.experienceMemories('alpha')
    const signal = result()
    const mock: Answer = input => {
      if (f.requests.length === 1) f.edit('retire', 'retire-while-organizing', {memoryId: original!.id, version: original!.version})
      if (input.entries) return {changes: []}
      return {changes: [{action: 'learn', text: resultText, basis: [input.evidence[0]!.id], verdict: 'accept', reason: '原样'},
        {action: 'learn', text: '新的同区做法', basis: [input.evidence[0]!.id], verdict: 'accept', reason: '回报写明了结果'}]}
    }
    const learning = f.open(mock)
    learning.observe(signal)
    expect(await learning.flush('alpha')).toMatchObject({pending: 1, failed: 1, changes: 0})
    expect(f.store.experienceMemories('alpha').map(memory => [memory.text, memory.status])).toEqual([[resultText, 'retired']])
    expect(await learning.flush('alpha')).toMatchObject({pending: 0, failed: 0, changes: 1})
    await learning.settle(signal)
    expect(f.requests.filter(input => !input.entries)).toHaveLength(2)
    expect(f.store.experienceMemories('alpha').map(memory => [memory.text, memory.status])).toEqual([
      [resultText, 'retired'], ['新的同区做法', 'active'],
    ])
  })

  it('借入经验或过期来源不能通过结果提炼被永久存进另一区', async () => {
    const f = setup()
    f.edit('learn', 'source', {text: '版本缓存甲区内部细节'})
    const [memory] = f.store.experienceMemories('alpha')
    f.edit('share', 'borrow-once', {memoryId: memory!.id, sourceVersion: memory!.version,
      targetAudience: 'shared', targetWorkspaceId: 'beta', text: '版本缓存乙区预览'})
    const selection = f.store.selectExperience({workspaceId: 'beta', task: '版本缓存'})
    expect(selection.entries[0]?.shareId).toBeDefined()
    f.store.recordExperienceDelivery(selection, {sessionId: 'test-session', turnId: 'test-turn', executorId: 'agent'})
    const signal = result()
    const learning = f.open(observe, {verifyEvidence: proof => proof.id !== 'removed'})
    expect(await learning.settle({...signal, workspaceId: 'beta',
      evidence: [{...signal.evidence[0]!, workspaceId: 'beta'}]})).toMatchObject({processed: 1, changes: 0})
    const {id, version} = selection.entries[0]!
    expect(await learning.settle({...signal, id: 'continuing-call', workspaceId: 'beta', sourceTurnIds: ['later-turn'],
      sourceExperienceRefs: [{id, version}], evidence: [{...signal.evidence[0]!, workspaceId: 'beta'}]}))
      .toMatchObject({processed: 1, changes: 0})
    expect(await learning.settle({...signal, id: 'removed', evidence: [{...signal.evidence[0]!, id: 'removed'}]}))
      .toMatchObject({processed: 1, changes: 0})
    expect(f.requests).toHaveLength(0)
    expect(f.store.experienceMemories('beta')).toHaveLength(0)
  })

  it('保存自动更正、证据冲突和自动过期的来源及历史，人工恢复后同一次整理不会重开冲突', async () => {
    const f = setup()
    const old = '按行号引用'
    const revised = '按段号引用'
    const opposing = '按页码引用'
    const verification: Parameters<typeof createExperienceLearning>[0]['verifyOriginal'] = item => ({
      origin: workspaceFingerprint(item.quote),
      source: item.id,
      ...(item.id === 'new' && {replacementOf: 'old'}),
      ...(item.id === 'withdrawal' && {replacementOf: 'new'}),
    })
    const first = artifact('old', 'order-1', '访谈引文规则。' + old)
    const next = artifact('new', 'order-1', '访谈引文规则。' + revised)
    const conflict = artifact('contradictory', 'order-2', '访谈引文规则。' + opposing)
    const withdrawal = artifact('withdrawal', 'order-1', '访谈引文规则废止')
    const model: Answer = input => {
      const item = input.evidence[0]!
      const incumbent = input.existing[0]
      if (item.quote === first.evidence[0]!.quote) {
        return {changes: [{action: 'learn', text: old, situation: '访谈引文规则', boundary: '只限这份模板', basis: [item.id],
          premise: item.id, verdict: 'accept', reason: '正式模板写明按行号引用'}]}
      }
      if (item.quote === next.evidence[0]!.quote) {
        expect(incumbent?.replacement).toBe(item.id)
        return {changes: [{action: 'revise', id: incumbent!.id, text: revised, basis: [item.id], reason: '新版模板改为段号'}]}
      }
      if (item.quote === conflict.evidence[0]!.quote) {
        return {changes: [{action: 'pause', id: incumbent!.id, basis: [item.id], reason: '另一张工单的同一模板写的是页码'}]}
      }
      return {changes: '没有可核实的新引用规则'}
    }
    const learning = f.open(model, {verifyOriginal: verification})
    await learning.settle({...first, summary: '访谈引文规则。' + old})
    const [before] = f.store.experienceMemories('alpha')
    expect(before).toMatchObject({status: 'active', text: old, premise: {id: 'old'},
      maintenance: {action: 'accept', actor: 'system', reason: '正式模板写明按行号引用'}})
    await learning.settle({...next, summary: '访谈引文规则。' + revised})
    const [corrected] = f.store.experienceMemories('alpha')
    expect(corrected).toMatchObject({id: before!.id, version: before!.version + 1, status: 'active', text: revised,
      maintenance: {action: 'revise', actor: 'system', reason: '新版模板改为段号'}, premise: {id: 'new'}})
    expect(f.store.experienceVersion('alpha', before!.id, before!.version)).toMatchObject({text: old})
    await learning.settle({...conflict, summary: '访谈引文规则。' + revised})
    const [paused] = f.store.experienceMemories('alpha')
    expect(paused).toMatchObject({status: 'retired', conflict: [{id: 'contradictory'}, {id: 'new'}],
      maintenance: {action: 'pause', actor: 'system', reason: '另一张工单的同一模板写的是页码'}})
    f.edit('restore', 'owner-adjudicates', {memoryId: paused!.id, version: paused!.version, restoreVersion: corrected!.version})
    await learning.settle({...conflict, summary: '访谈引文规则。' + revised})
    expect(f.store.experienceMemories('alpha')[0]).toMatchObject({status: 'active', text: revised,
      maintenance: {action: 'restore', actor: 'manual'}})
    // A verified replacement of the premise stops the entry even when the model gives no usable answer.
    await learning.settle(withdrawal)
    expect(f.store.experienceMemories('alpha')[0]).toMatchObject({status: 'retired',
      maintenance: {action: 'expire', actor: 'system'}, evidence: [{id: 'withdrawal'}]})
  })

  it('明确期限按工作区当日结束计算，不依赖每周整理', async () => {
    let now = new Date('2026-12-20T16:00:00Z')
    const f = setup(() => now)
    const learning = f.open(() => { throw new Error('unexpected model') }, {timeZone: 'Asia/Shanghai'})
    const source = {...askToRemember, text: '截至 2026-12-31，版本缓存按当前路径检查'}
    learning.correct({requestId: 'deadline', action: 'remember', source, quote: source.text, workspaceId: 'alpha'})
    const query = {workspaceId: 'alpha', task: '版本缓存路径检查'}
    const old = f.store.selectExperience(query)
    expect(old.entries).toHaveLength(1)
    expect(f.store.experienceMemories('alpha')[0]?.expiresAt).toBe('2026-12-31T16:00:00.000Z')
    now = new Date('2026-12-31T16:00:00Z')
    expect(() => f.store.assertExperienceCurrent(old)).toThrow('授权已经变化')
    expect(f.store.selectExperience(query).entries).toHaveLength(0)
    expect(f.store.experienceMemories('alpha')[0]).toMatchObject({maintenance: {action: 'expire', actor: 'system'}})
  })

  it('升级后不提交旧规则下缓存且未执行的改动；Dream 不再复核旧候选，旧候选原样保留', async () => {
    const f = setup()
    const signal = artifact('history', 'history-order', '可核实的时间戳示例')
    const oldDelivery: ExperienceEvidence = {...signal.evidence[0]!, kind: 'delivery', id: 'historical-receipt'}
    f.edit('learn', 'legacy-candidate', {text: signal.evidence[0]!.quote, proposed: true,
      situation: '访谈引文', boundary: '只适用于原文', evidence: [oldDelivery]})
    const path = join(f.root, 'ops', 'superhub-staff', workspaceFingerprint('brain') + '.json')
    const legacy = JSON.parse(readFileSync(path, 'utf8'))
    delete legacy.memories[0].maintenance
    writeFileSync(path, JSON.stringify(legacy))
    const [candidate] = f.store.experienceMemories('alpha')
    const blocked = f.open(observe, {staff: {
      experienceMemories: f.store.experienceMemories.bind(f.store),
      experienceDeliveries: f.store.experienceDeliveries.bind(f.store),
      view: f.store.view.bind(f.store),
      applyExperienceBatch() { throw new Error('not committed') },
    }})
    await expect(blocked.settle(result())).rejects.toThrow('not committed')
    blocked.dispose()
    const queue = JSON.parse(readFileSync(queueFile(f.root), 'utf8'))
    delete queue.pending[0].batch.policy
    writeFileSync(queueFile(f.root), JSON.stringify(queue))
    const recovered = f.open(input => {
      if (input.entries) throw new Error('a dream has nothing to review')
      return {changes: []}
    }, {resolveOriginals: item => item.id === oldDelivery.id ? signal.evidence : []})
    expect(await recovered.flush('alpha')).toMatchObject({processed: 1, changes: 0, failed: 0, pending: 0})
    expect(f.store.experienceMemories('alpha')).toEqual([candidate])
    expect(f.dreams()).toHaveLength(0)
  })

  it('重启后两次重放旧版已排队的整理批次：不新增候选、不激活旧候选、不写复核；同批有证据的直接采纳只生效一次', async () => {
    const f = setup()
    f.edit('learn', 'legacy-candidate', {text: '旧候选做法', proposed: true})
    f.system('active', [{action: 'learn', audience: 'shared', text: '已生效的做法', reason: '回报'}])
    const [candidate, active] = f.store.experienceMemories('alpha')
    const staff = (crash: boolean): Parameters<typeof createExperienceLearning>[0]['staff'] => ({
      experienceMemories: f.store.experienceMemories.bind(f.store),
      experienceDeliveries: f.store.experienceDeliveries.bind(f.store),
      hasExperienceBatch: f.store.hasExperienceBatch.bind(f.store),
      view: f.store.view.bind(f.store),
      applyExperienceBatch(...input) {
        if (!crash) throw new Error('not committed')
        f.store.applyExperienceBatch(...input)
        throw new Error('simulated crash after commit')
      },
    })
    const blocked = f.open(observe, {staff: staff(false)})
    await expect(blocked.settle(result())).rejects.toThrow('not committed')
    blocked.dispose()
    const queue = JSON.parse(readFileSync(queueFile(f.root), 'utf8'))
    const batch = queue.pending[0].batch
    expect(batch.changes).toEqual([expect.objectContaining({action: 'learn', text: resultText})])
    expect(batch.changes[0]).not.toHaveProperty('proposed')
    // What an older build planned and persisted before candidates ended, next to the direct adoption.
    batch.changes.unshift(
      {action: 'learn', audience: 'shared', text: '新的候选做法', proposed: true, pendingReason: '还缺', reason: '只有一次', evidence: batch.evidence},
      {action: 'support', audience: 'shared', memoryId: candidate!.id, version: 1, evidence: batch.evidence, reason: '印证', pendingReason: '还缺'},
      {action: 'keep', audience: 'shared', memoryId: candidate!.id, version: 1, pendingReason: '还缺另一张工单', reason: '不够'},
      {action: 'accept', audience: 'shared', memoryId: candidate!.id, version: 1, reason: '可以采纳'},
      {action: 'review', audience: 'shared', memoryId: active!.id, version: 1, reason: '建议主人复核'},
    )
    writeFileSync(queueFile(f.root), JSON.stringify(queue))
    const replan = (input: ModelInput) => {
      if (!input.entries) throw new Error('unexpected reanalysis')
      return {changes: []}
    }
    const first = f.open(replan, {staff: staff(true)})
    expect(await first.flush('alpha')).toMatchObject({failed: 1, pending: 1})
    first.dispose()
    const second = f.open(replan)
    expect(await second.flush('alpha')).toMatchObject({failed: 0, pending: 0, changes: 0})
    expect(await second.flush('alpha')).toMatchObject({processed: 0, changes: 0})
    const after = f.store.experienceMemories('alpha')
    expect(after.find(memory => memory.id === candidate!.id)).toEqual(candidate)
    expect(after.filter(memory => memory.status === 'proposed')).toHaveLength(1)
    expect(after.find(memory => memory.id === active!.id)).toEqual(active)
    expect(after.filter(memory => memory.text === resultText)).toEqual([expect.objectContaining({status: 'active', version: 1,
      maintenance: expect.objectContaining({action: 'accept', actor: 'system'})})])
    expect(after.map(memory => memory.text)).not.toContain('新的候选做法')
    expect(f.dreams().flatMap(input => input.entries!).map(entry => entry.id)).not.toContain(candidate!.id)
    // An owner correction cannot reach the hidden candidate either.
    expect(() => second.correct({requestId: 'revise-candidate', action: 'revise', source: askToRemember, workspaceId: 'alpha',
      quote: askToRemember.text, memory: {id: candidate!.id, version: 1}})).toThrow('经验版本或范围已变化')
    expect(f.store.experienceMemories('alpha').find(memory => memory.id === candidate!.id)).toEqual(candidate)
  })

  it('共同经验的整理计数与模型输入都不包含专属材料', async () => {
    const f = setup()
    const member = f.store.apply('alpha', {action: 'create', name: '雪松', brief: '测试', requestId: 'private-member'}).members[0]!
    const learning = f.open(observe)
    const privateResult = result('private')
    learning.observe({...privateResult, staffId: member.id,
      evidence: privateResult.evidence.map(item => ({...item, staffId: member.id}))})
    expect(await learning.flush('alpha', true)).toEqual({processed: 0, changes: 0, pending: 0, failed: 0})
    expect(f.requests).toHaveLength(0)
    expect(await learning.flush('alpha')).toMatchObject({processed: 2, changes: 1, pending: 0, failed: 0})
    expect(f.store.experienceMemories('alpha')).toEqual([expect.objectContaining({staffId: member.id, audience: 'staff'})])
    expect(f.dreams().map(input => input.audience)).toEqual([{workspaceId: 'alpha', member: '雪松'}])
  })

  it('交付后提炼用 model，每周整理（dream）用 dreamModel', async () => {
    const f = setup()
    const member = f.store.apply('alpha', {action: 'create', name: '雪松', brief: '测试', requestId: 'dream-model-member'}).members[0]!
    const learning = f.open(observe, {dreamModel: () => ({provider: 'fixture', model: 'consolidate'})})
    const privateResult = result('private')
    learning.observe({...privateResult, staffId: member.id,
      evidence: privateResult.evidence.map(item => ({...item, staffId: member.id}))})
    await learning.flush('alpha')
    expect(f.dreams()).toHaveLength(1)
    expect(f.requests.map((input, index) => [input.entries ? 'dream' : 'organize', f.models[index]]))
      .toEqual([['organize', 'fixture'], ['dream', 'consolidate']])
  })
})
