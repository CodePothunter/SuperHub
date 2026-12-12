import {mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {afterEach, describe, expect, it, vi} from 'vitest'
import type {V2Delegation} from '../src/core/workspace-v2.ts'
import type {HostContext, SubagentResult} from '../src/dsh/ports.ts'
import type {GroupLine} from '../src/dsh/workspace-group-ledger.ts'
import {nativeTurn, WorkspaceReportChecks, requestedReview} from '../src/dsh/workspace-native-report.ts'

const roots: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, {recursive:true, force:true})
})

function fixture() {
  vi.stubEnv('CHIEF_WORKSPACE_CHECKS','ws')
  const dir = mkdtempSync(join(tmpdir(),'chief-check-'))
  roots.push(dir)
  const calls: {childId:string; text:string; delivery:string}[] = []
  const results = Array.from({length:4}, () => Promise.withResolvers<SubagentResult>())
  const start = async ({childId,prompt,delivery}: {childId:string;prompt:{text:string}[];delivery:string}) => {
    const result = results[calls.length]!.promise
    calls.push({childId, text:prompt[0]!.text, delivery})
    return {childId, result, dispose:async () => {}}
  }
  const event = (seq:number, turn:number, type:string) => ({seq, time:1, type, data:{turn,callId:'declared-' + seq,files:[{path:'报告.md'}]}})
  const native = nativeTurn('author',dir,2,9,[event(1,1,'deliverables/presented'),event(4,2,'deliverables/presented'),
    event(4,2,'deliverables/presented'),event(7,2,'workspace/changes'),event(8,2,'workspace/changes')])
  const diff = vi.fn(async () => ({kind:'text', path:'报告.md', hunks:[{lines:['-REMOVED_SECRET']}]}))
  const summary = vi.fn(() => ({cwd:dir,turn:2,files:[{path:'OTHER_ORDER'}, {path:'报告.md'}]}))
  const ctx = {
    on:() => () => {}, tools:{guard:() => () => {}},
    get:() => ({summary,diff}), agents:{get:() => ({id:'author'})},
    subagents:{getProvider:() => ({inheritsParentContext:false}), startActivation:start},
  } as unknown as HostContext
  const open = () => new WorkspaceReportChecks(ctx)
  const controller = new AbortController()
  const input = {
    dir,traceId:'initial', words:'另两位成员独立核实', order:{workspaceId:'ws', id:'order', sessionId:'s1', generation:2} as V2Delegation,
    refs:[{seq:3, memberCallId:'c3', memberCompleted:true, workOrderId:'order', engagement:{generation:2,callId:'c3'}, nativeTurn:native,
      attachments:[{path:join(dir,'报告.md'),version:'v1'}]} as GroupLine],
    files:[{format:'markdown' as const,id:'g-3-0', label:'文稿', version:'v1', content:'授权正文'}],
    signal:controller.signal, current:() => true,
  }
  const finish = (i:number,text:string) => results[i]!.resolve({stopReason:'completed',output:[{type:'text',text}]})
  return {dir,calls,summary,diff,native,open,input,controller,finish,results,ctx}
}

describe('工单独立核查', () => {
  it('复用并发结果，只补失败项，摘要只覆盖被选文件，重启不再派发', async () => {
    const f = fixture(), checks = f.open()
    const pending = Promise.all([checks.collect(f.input), checks.collect(f.input)])
    await vi.waitFor(() => expect(f.calls).toHaveLength(2))
    expect(f.native.presented).toHaveLength(1)
    expect(f.summary).toHaveBeenCalledWith('author',8)
    expect(f.diff.mock.calls.every(args => (args as unknown[])[2] === 1)).toBe(true)
    f.finish(0,'技术核查')
    f.results[1]!.reject(Error('连接异常'))
    await vi.waitFor(() => expect(f.calls).toHaveLength(3))
    expect(f.calls[1]!.text).toBe(f.calls[2]!.text)
    expect(f.calls.every(row => row.delivery === 'caller' && row.text.includes('授权正文'))).toBe(true)
    f.finish(2,'数据核查')
    const [first, duplicate] = await pending
    expect(first).toEqual(duplicate)
    expect(first?.record).toMatch(/声明 #4.*改动事件 #8.*差异摘要.*技术核查.*数据核查/s)
    expect(await f.open().collect(f.input)).toEqual(first)
    expect(f.calls).toHaveLength(3)
    const snapshot = readFileSync(join(f.dir,readdirSync(f.dir)[0]!),'utf8')
    expect(snapshot + JSON.stringify([f.calls, first])).not.toMatch(/OTHER_ORDER|REMOVED_SECRET/)
  })

  it('没有隔离提供方时明确降级，已撤权材料不读取改动', async () => {
    const f = fixture()
    vi.spyOn(f.ctx.subagents,'getProvider').mockReturnValue(undefined)
    const checks = f.open()
    expect((await checks.collect({...f.input,current:() => false}))?.blocked).toMatch(/授权/)
    expect(f.summary).not.toHaveBeenCalled()
    expect((await checks.collect(f.input))?.blocked).toMatch(/不可用.*人工核对/)
    expect(f.calls).toEqual([])
  })

  it('中断后保留已确认分支，迟到回复不覆盖重启补跑的分支', async () => {
    const f = fixture()
    const pending = f.open().collect(f.input)
    await vi.waitFor(() => expect(f.calls).toHaveLength(2))
    f.finish(0,'已记录')
    await vi.waitFor(() => expect(readFileSync(join(f.dir,readdirSync(f.dir)[0]!),'utf8')).toContain('已记录'))
    f.controller.abort()
    expect((await pending)?.blocked).toBeTruthy()
    const resumed = f.open().collect({...f.input,signal:new AbortController().signal})
    await vi.waitFor(() => expect(f.calls).toHaveLength(3))
    f.finish(1,'迟到')
    f.finish(2,'补跑')
    const receipt = await resumed
    expect(receipt?.record).toMatch(/已记录.*补跑/s)
    expect(receipt?.record).not.toContain('迟到')
  })

  it('限定工单、分支、代次和可读资料，单人任务和仅记录模式不开子代理', async () => {
    const f = fixture(), checks = f.open(), input = f.input
    for (const invalid of [{workOrderId:'other'},{traceId:'old'},{engagement:{generation:1}},{memoryRefs:[{factId:'private',revision:1}]}]) {
      const refs = [{...input.refs[0]!, ...invalid}] as GroupLine[]
      expect((await checks.collect({...input,refs}))?.blocked).toBeTruthy()
    }
    expect((await checks.collect({...input, current:() => false}))?.blocked).toBeTruthy()
    expect((await checks.collect({...input, words:'请独自完成'}))?.record).toContain('内容摘要')
    f.diff.mockRejectedValueOnce(Error('released'))
    expect((await checks.collect({...input, words:'不需要两位成员独立核实'}))?.record).toContain('改动证据缺失')
    vi.stubEnv('CHIEF_WORKSPACE_CHECKS','other')
    expect(await checks.collect(input)).toBeUndefined()
    vi.stubEnv('CHIEF_WORKSPACE_OBSERVE','ws')
    expect(await checks.collect(input)).toBeUndefined()
    expect(f.calls).toEqual([])
  })
})

it('独立核实明确交办后，不能把空交付当成已验收', async () => {
  const f = fixture()
  expect((await f.open().collect({...f.input,files:[]}))?.blocked).toContain('文件')
  expect(f.calls).toHaveLength(0)
})

it('按顺序解释主人核查要求，不让另一句否定、引用或示例扩大权限', () => {
  expect(requestedReview('请另两位成员独立核查，不要重复发布。')).toBe(true)
  expect(requestedReview('请两名同事独立复核。取消独立核查。')).toBe(false)
  expect(requestedReview('要求：请两人独立核实。')).toBe(true)
  expect(requestedReview('示例：请两人独立核实。')).toBe(false)
  expect(requestedReview('是否请两人独立核实？')).toBe(false)
})

it('核查中撤回授权后不再允许模型进入下一步，迟到结果不写入', async () => {
  const f = fixture()
  const hooks = new Map<string,Function>()
  const ctx = {...f.ctx,on:(key:string,callback:Function) => {hooks.set(key,callback); return () => hooks.delete(key)}} as HostContext
  const service = new WorkspaceReportChecks(ctx)
  let allowed = true
  const pending = service.collect({...f.input,current:()=>allowed})
  await vi.waitFor(()=>expect(f.calls).toHaveLength(2))
  const agent = {id:f.calls[0]!.childId,ctx:{tools:{restrict:vi.fn()}}}
  hooks.get('agent/created')!({agent})
  const next = vi.fn(async () => {allowed = false; return {kind:'continue'}})
  expect(await hooks.get('agent/pre-step')!({agent},next)).toEqual({kind:'reject'})
  expect(await hooks.get('agent/pre-step')!({agent},next)).toEqual({kind:'reject'})
  expect(next).toHaveBeenCalledOnce()
  f.finish(0,'撤权后返回的材料')
  f.finish(1,'撤权后返回的材料')
  expect((await pending)?.blocked).toBeTruthy()
  expect(readFileSync(join(f.dir,readdirSync(f.dir)[0]!),'utf8')).not.toContain('撤权后返回的材料')
  service.dispose()
})
