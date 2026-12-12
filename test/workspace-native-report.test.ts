import {mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {afterEach, describe, expect, it, vi} from 'vitest'
import type {V2Delegation} from '../src/core/workspace-v2.ts'
import type {HostContext, SubagentResult} from '../src/dsh/ports.ts'
import type {GroupLine} from '../src/dsh/workspace-group-ledger.ts'
import {planComparison} from '../src/dsh/workspace-comparison.ts'
import {nativeTurn, WorkspaceReportChecks, requestedReview, verifiedReports} from '../src/dsh/workspace-native-report.ts'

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
  const results = Array.from({length:24}, () => Promise.withResolvers<SubagentResult>())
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
  const finish = (i:number,observation:string,verdict='pass',quote='授权正文') => results[i]!.resolve({
    stopReason:'completed',output:[{type:'text',text:JSON.stringify({falsifier:'来源与正文不符',observation,verdict,quote})}]})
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
    expect(verifiedReports(first,f.input.files)).toBe(true)
    expect(verifiedReports(first,[{...f.input.files[0]!,version:'v2'}])).toBe(false)
    expect(verifiedReports({...first!,verified:[{...first!.verified![0]!,reviewers:['same','same']}]},f.input.files)).toBe(false)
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

describe('独立审查回执和有效判定分开',()=>{
  it.each([0,1])('返回顺序不改变反证判定，另一支答通过也不能交付（%i 先返回）',async first=>{
    const f=fixture(), service=f.open()
    const pending=service.collect(f.input)
    await vi.waitFor(()=>expect(f.calls).toHaveLength(2))
    for (const i of [first,1-first]) f.finish(i,i?'数字与结论冲突':'技术成立',i?'gap':'pass')
    expect((await pending)?.blocked).toContain('反证')
    expect((await f.open().collect(f.input))?.blocked).toContain('反证')
    expect(f.calls).toHaveLength(2)
    expect(JSON.stringify(f.calls)).not.toMatch(/数字与结论冲突|技术成立/)
  })

  it.each(['旧报告','来源不明','回答截断','无结构'])('子会话已完成但缺少完整证据时拒绝 %s',async kind=>{
    const f=fixture(), pending=f.open().collect(f.input)
    await vi.waitFor(()=>expect(f.calls).toHaveLength(2))
    f.finish(0,'本版技术核对')
    if (kind==='无结构') f.results[1]!.resolve({stopReason:'completed',output:[{type:'text',text:'通过'}]})
    else if (kind==='来源不明') f.finish(1,'内容无法核实','unknown')
    else if (kind==='回答截断') f.finish(1,'a'.repeat(2200))
    else f.finish(1,'旧版可用','pass','只有旧版有这句话')
    expect((await pending)?.blocked).toMatch(/完整依据/)
  })

  it('可读文字与图片内容是不同承诺，过长材料不能略去中段争议',async()=>{
    const f=fixture(), service=f.open()
    const content='甲'.repeat(3000)+'反例在这里。'+'乙'.repeat(3000)
    const large={...f.input,files:[{...f.input.files[0]!,content}]}
    expect((await service.collect(large))?.blocked).toMatch(/过长/)
    expect((await service.collect({...f.input,words:'请双审，核实截图是否真实'}))?.blocked).toContain('图片内容')
    expect(f.calls).toHaveLength(0)
  })

  it('同人改消息号不重派，换一个文件只重验改变的对象',async()=>{
    const f=fixture(), service=f.open(), first=f.input.files[0]!
    const second={...first,id:'g-3-1',version:'v2',content:'第二份正文'}
    const ref=f.input.refs[0]!
    const last={...ref,attachments:[...ref.attachments!,{name:'附件',path:join(f.dir,'二.md'),version:'v2'}]}
    const pending=service.collect({...f.input,refs:[last],files:[first,second]})
    await vi.waitFor(()=>expect(f.calls).toHaveLength(2))
    f.finish(0,'技术已核实')
    f.finish(1,'数字已核实')
    await vi.waitFor(()=>expect(f.calls).toHaveLength(4))
    expect(f.calls[2]!.text).not.toMatch(/技术已核实|数字已核实|授权正文/)
    f.finish(2,'另一文档','pass',second.content)
    f.finish(3,'另一文档','pass',second.content)
    expect((await pending)?.blocked).toBeUndefined()
    const again=await f.open().collect({...f.input,refs:[{...last,seq:15}],files:[{...first,id:'g-15-0'},{...second,id:'g-15-1'}]})
    expect(again?.blocked).toBeUndefined()
    expect(again?.record).toContain('共同误判风险')
    expect(f.calls).toHaveLength(4)
    const updated={...second,content:'更正后正文',version:'v3'}
    const changed={...last,attachments:[last.attachments[0]!,{...last.attachments[1]!,version:'v3'}]}
    const rerun=f.open().collect({...f.input,refs:[changed],files:[first,updated]})
    await vi.waitFor(()=>expect(f.calls).toHaveLength(6))
    expect(f.calls.slice(4).every(row=>row.text.includes('更正后正文') && !row.text.includes('授权正文'))).toBe(true)
    f.finish(5,'复核数字','pass',updated.content)
    f.finish(4,'复核来源','pass',updated.content)
    expect((await rerun)?.blocked).toBeUndefined()
  })

  it('不理取消的差异读取、子会话和迟到终稿都不能占住核查，重启不重置到期时间',async()=>{
    vi.useFakeTimers()
    try {
      const f=fixture(), checks=f.open()
      f.diff.mockImplementation(()=>new Promise(()=>{}))
      const pending=checks.collect(f.input)
      await vi.advanceTimersByTimeAsync(3001)
      expect(f.calls).toHaveLength(2)
      f.finish(0,'保留此结果')
      await vi.advanceTimersByTimeAsync(40_001)
      expect((await pending)?.blocked).toBeTruthy()
      f.finish(1,'迟到结果')
      await vi.advanceTimersByTimeAsync(60_000)
      const next=f.open().collect(f.input)
      await vi.advanceTimersByTimeAsync(3001)
      expect((await next)?.blocked).toBeTruthy()
      expect(f.calls).toHaveLength(2)
      const saved=readFileSync(join(f.dir,readdirSync(f.dir)[0]!),'utf8')
      expect(saved).toContain('保留此结果')
      expect(saved).not.toContain('迟到结果')
    } finally { vi.useRealTimers() }
  })
})


describe('单份比较报告按独立对象核对',()=>{
  function comparisonFixture() {
    const f=fixture()
    const initial='比较 A、B，每家一张实测截图。请提交报告.md。'
    const words=initial+'\n追加 C，请另两位成员独立核实。'
    const comparison=planComparison('追加 C。',planComparison(initial,undefined,1),2)!
    const later='A、B、C 换成 A、B、D。'
    const section=(s:string)=>'## '+s+'\n产品 '+s+' 实测已通过。\n![实测截图]('+s+'.png)'
    const submit=(ids:string,generation:number)=>{
      const version='v'+generation
      const line=f.input.refs[0]!
      return {...f.input,words:ids==='ABC'?words:words+'\n@研究员 '+later,
        comparison:ids==='ABC'?comparison:planComparison(later,comparison,3)!,
        order:{...f.input.order,generation},
        refs:[{...line,speakerId:'researcher',engagement:{...line.engagement!,generation},attachments:[{...line.attachments![0]!,version}]}],
        files:[{...f.input.files[0]!,version,content:[...ids].map(section).join('\n'),
          media:[...ids].map(s=>({href:s+'.png',type:'image/png' as const,id:s.toLowerCase().repeat(64)}))}]}
    }
    const answer=async (index:number,s:string,quote='产品 '+s+' 实测已通过。')=>{
      await vi.waitFor(()=>expect(f.calls).toHaveLength(index+2))
      for (const i of [index+1,index]) {
        const input=f.calls[i]!.text
        for (const id of 'ABCD') expect(input.includes('产品 '+id+' 实测')).toBe(id===s)
        f.finish(i,'核对 '+s,'pass',quote)
      }
    }
    return {...f,submit,answer}
  }

  it('ABC 双审后改口重启，只把 D 送审，回执位置归属当前版本',async()=>{
    const f=comparisonFixture()
    const first=f.submit('ABC',2)
    const pending=f.open().collect(first)
    for (const [i,s] of [...'ABC'].entries()) await f.answer(i*2,s)
    expect(verifiedReports(await pending,first.files,first.comparison)).toBe(true)
    const next=f.submit('ABD',3)
    const revised=f.open().collect(next)
    await f.answer(6,'D')
    const done=await revised
    expect(done?.record).not.toContain('核对 C')
    expect(done?.record).toContain('核对 D')
    expect(verifiedReports(done,next.files,next.comparison)).toBe(true)
    expect(verifiedReports({...done!,verified:done!.verified!.slice(0,2)},next.files,next.comparison)).toBe(false)
    expect(f.calls).toHaveLength(8)
    const changed=f.submit('ABD',4)
    changed.files[0]!.media[0]!.id='e'.repeat(64)
    const updated=f.open().collect(changed)
    await f.answer(8,'A')
    expect((await updated)?.blocked).toBeUndefined()
    expect(f.calls).toHaveLength(10)
  })

  it('D 的引文不得借用 A 的原句，撤权后同一条目须重新核对',async()=>{
    const f=comparisonFixture(), next=f.submit('ABD',3)
    const pending=f.open().collect(next)
    await f.answer(0,'A')
    await f.answer(2,'B')
    await f.answer(4,'D','产品 A 实测已通过。')
    expect((await pending)?.blocked).toMatch(/完整依据/)
    const narrowed=f.submit('ABD',4)
    narrowed.order.boundary='仅公开资料'
    const renewed=f.open().collect(narrowed)
    for (const [i,s] of [...'ABD'].entries()) await f.answer(6+i*2,s)
    expect((await renewed)?.blocked).toBeUndefined()
    expect(f.calls).toHaveLength(12)
  })

  it.each(['\n以上均属首次试验，不能公开。','\nA 比 B 更快。','\n## 结论\n已暂停。'])('跨对象、额外条件和未分配段落必须整体核查 %s',async suffix=>{
    const f=comparisonFixture(), input=f.submit('ABC',2)
    input.files[0]!.content+=suffix
    const pending=f.open().collect(input)
    await vi.waitFor(()=>expect(f.calls).toHaveLength(2))
    expect(f.calls[0]!.text).toContain('产品 B 实测')
    expect(f.calls[1]!.text).toContain('产品 C 实测')
    for (const i of [0,1]) f.finish(i,'整份核实','pass','产品 A 实测已通过。')
    expect((await pending)?.blocked).toBeUndefined()
  })
})

it('只有完整同规模名单的纯替换才允许忽略该句，换环境或基准必须重审',async()=>{
  const {reviewInstructions}=await import('../src/dsh/workspace-comparison-review.ts')
  const before=planComparison('比较 A、B、C，每家一张实测截图。',undefined,1)!
  const agreement=planComparison('A、B、C 换成 A、B、D。',before,2)!
  const retained='请分别双审。'
  expect(reviewInstructions(retained+'\nA、B、C 换成 A、B、D。',agreement)).toEqual(retained)
  for (const change of ['把测试环境换成 A。','请把基准换成 B。','把不同的测试环境换成 A、B、D。','A、B、C 换成 A、B、B。']) {
    expect(reviewInstructions(change,agreement)).toEqual(change)
  }
})
