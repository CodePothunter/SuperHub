import {afterEach,describe,expect,it} from 'vitest'
import {mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {bindExecutions,observeExecution,type ExecutionProof} from '../src/dsh/workspace-native-execution.ts'
import {executionProof} from '../src/dsh/workspace-execution-proof.ts'
import type {GroupLine} from '../src/dsh/workspace-group-ledger.ts'

const roots:string[]=[]
afterEach(()=>{ for (const dir of roots.splice(0)) rmSync(dir,{recursive:true,force:true}) })
function harness() {
  const cwd=mkdtempSync(join(tmpdir(),'superhub-proof-'))
  roots.push(cwd)
  const write=(target:string,content:string)=>writeFileSync(join(cwd,target),content)
  for (const target of ['A.tgz','B.tgz','verify.js','tsconfig.json']) write(target,'identical bytes')
  const ctl=new AbortController()
  const observe=(command='npm install ./B.tgz')=>observeExecution({name:'bash',callId:'tc1',
    arguments:{command},signal:ctl.signal},cwd,4)
  const complete=(override:Record<string,unknown>={})=>({isError:false,value:{
    kind:'foreground',exitCode:0,signal:null,timedOut:false,aborted:false,cwd,...override}})
  const events=[{time:1,seq:32,type:'tool/call',data:{turn:4,name:'bash',callId:'tc1'}},
    {time:2,seq:33,type:'tool/result',data:{turn:4,message:{toolCallId:'tc1',content:'[exit code: 0]'}}}]
  const capture=(cmd?:string,exitCode=0)=>bindExecutions([observe(cmd)!(complete({exitCode}))!],events,4,34)
  const scope={order:'order',trace:'trace',generation:2,cwd:()=>cwd}
  const line=(executions:ExecutionProof[],diff:Partial<GroupLine>={})=>({seq:30,speakerId:'worker',workOrderId:'order',
    kind:'message',traceId:'trace',engagement:{generation:2,callId:'member',triggerSeq:12},
    nativeTurn:{turn:4,sessionId:'chief-v2-member-ab',end:34,presented:[],executions},...diff}) as GroupLine
  const check=(rows:GroupLine[],report='安装成功。',words='请验收 B.tgz')=>executionProof(scope,rows,words,[report])
  return {cwd,ctl,write,observe,complete,events,capture,check,line}
}

describe('发布前对照 DSH 规范结果、执行对象和当前版本',()=>{
  it('保留工具坐标和摘要，原始输出与参数不入回执',()=>{
    const {capture,line,check}=harness()
    const proof=capture()
    expect(proof).toMatchObject([{seq:32,result:33,operation:'install',exit:0}])
    expect(JSON.stringify(proof)).not.toMatch(/npm|B\.tgz|identical|exit code|superhub-proof/)
    const result=check([line(proof)])
    expect(result.inputs).toHaveLength(1)
    expect(result.issues.size).toBe(0)
    expect([...result.records][0]).toContain('群消息 #30')
    expect(check([line(proof)],'  安装成功。\n')).toEqual(result)
  })
  it('旧包日志、同内容不同名、已变更文件、撤权及重启时版本漂移均不算凭证',()=>{
    const {write,check,capture,line}=harness()
    const proof=capture()
    const rows=[line(proof)]
    expect(check([line(capture('npm install ./A.tgz'))]).issues.size).toBe(1)
    expect(check([]).issues.size).toBe(1)
    write('B.tgz','another version')
    expect(check(JSON.parse(JSON.stringify(rows))).issues.size).toBe(1)
    expect(check([line(capture())]).inputs).not.toEqual(check(rows).inputs)
  })
  it('失败和迟到结果不能被成功票数、伪造输出或正文盖过',()=>{
    const {check,capture,line,observe,complete,events}=harness()
    const success=line(capture())
    const bad=line(capture(undefined,1))
    expect([...check([success,success,bad]).issues][0]).toContain('失败')
    expect(check([bad],'B.tgz 安装成功。退出码 0。').issues.size).toBe(1)
    const proof=observe()!(complete())!
    expect(bindExecutions([proof],events,5,34)).toEqual([])
    expect(bindExecutions([proof],events,4,33)).toEqual([])
    expect(bindExecutions([proof],[...events,...events],4,34)).toEqual([])
    expect(bindExecutions([proof],events.slice(0,1),4,34)).toEqual([])
    expect(bindExecutions([proof],[events[0]!,{...events[1]!,data:{turn:4,message:{isError:true,toolCallId:'tc1'}}}],4,34)).toEqual([])
    for (const diff of [{traceId:'other'},{workOrderId:'other'},{engagement:undefined},{ref:'note'},{speakerId:'owner'}]) {
      expect(check([line(capture(),diff)]).issues.size).toBe(1)
    }
  })
  it('执行时换包、超时、沙箱失败和异步任务没有最终成功凭据',()=>{
    const {write,cwd,observe,complete,ctl}=harness()
    const finish=observe()!
    for (const invalid of [{aborted:true},{timedOut:true},{kind:'background'},{sandbox:{runnerFailed:true}},
      {signal:'SIGTERM'},{exitCode:'0'},{cwd:'/different'}]) expect(finish(complete(invalid))).toBeUndefined()
    expect(finish({content:'exit code: 0'})).toBeUndefined()
    const path=join(cwd,'link.tgz')
    symlinkSync(join(cwd,'B.tgz'),path)
    for (const cmd of ['npm install ./B.tgz || true','npm install ./link.tgz','npm install ../B.tgz','echo "npm install ./B.tgz"']) {
      expect(observe(cmd)).toBeUndefined()
    }
    write('B.tgz','changed')
    expect(finish(complete())).toBeUndefined()
    const late=observe()!
    ctl.abort()
    expect(late(complete())).toBeUndefined()
  })
  it('构建和测试各需独立输入，建议和未核实结论不误认成功',()=>{
    const {capture,line,check}=harness()
    const one=line(capture('node --test verify.js'))
    const two=line(capture('tsc --build tsconfig.json'))
    const words='请执行 verify.js 测试及 tsconfig.json 构建'
    const body='测试通过。构建成功。'
    expect(check([one,two],body,words).issues.size).toBe(0)
    expect(check([one],body,words).issues.size).toBe(1)
    expect(check([two],body,words).issues.size).toBe(1)
    expect(check([],'建议先确认安装成功。测试未通过。',words).issues.size).toBe(0)
  })
})

it.each(['B.tgz 安装成功，尚未上线。','B.tgz 安装成功，如果需要我再补测试。','B.tgz 安装成功，请问还要升级吗？'])('后置条件不抵销前一句的执行要求 %s',text=>{
  expect(harness().check([],text).issues.size).toBe(1)
})
it('不同目录重名不能张冠李戴，点斜线表述不改变归属',()=>{
  const {line,capture,check}=harness()
  const root=line(capture('tsc --build tsconfig.json'))
  expect(check([root],'dist/tsconfig.json 构建成功。').issues.size).toBe(1)
  expect(check([root],'./tsconfig.json 构建成功。').issues.size).toBe(0)
})

it('换包后重测原包，无论封面写旧包还是省略名称，都不能证明新包',async()=>{
  const {executionTargets}=await import('../src/dsh/workspace-execution-targets.ts')
  const old=executionTargets([],'请安装 A.tgz 并运行 verify.js')
  expect(old).toEqual(['A.tgz','verify.js'])
  for (const message of ['把 A.tgz 换成 B.tgz。','请改用 B.tgz 安装。']) {
    const targets=executionTargets(old,message)
    expect(targets).toEqual(['verify.js','B.tgz'])
    expect(executionTargets(targets,'如果换成 A.tgz 呢？')).toEqual(targets)
    expect(executionTargets(targets,'上次说“改成 A.tgz”。')).toEqual(targets)
    const {capture,line,check}=harness()
    const stale=line(capture('npm install ./A.tgz'))
    const report='A.tgz 安装已顺利完成。'
    expect(check([stale],report,'请安装 B.tgz').issues.size).toBe(1)
    expect(check([stale],'安装成功。','请安装 B.tgz').issues.size).toBe(1)
    expect(check([],'新包.tgz 安装已顺利完成。','请安装 新包.tgz').issues.size).toBe(1)
  }
})

describe('执行约定与结果核验分离',()=>{
  it.each(['请将 A.tgz 换成 B.tgz，然后确认是否安装成功。','把 A.tgz 换成 B.tgz，是否可以？',
    '请改用 B.tgz，确认是否装好。','Replace A.tgz with B.tgz and report whether it succeeds.'])('问句不会改变前一条独立指令 %s',async instruction=>{
    const {executionTargets}=await import('../src/dsh/workspace-execution-targets.ts')
    expect(executionTargets(['A.tgz'],instruction)).toEqual(['B.tgz'])
  })
  it.each(['是否把 A.tgz 换成 B.tgz？','如果改用 B.tgz，会怎样？','有人说“改用 B.tgz”。','不要换成 B.tgz。'])('保留查询和引用边界 %s',async text=>{
    const {executionTargets}=await import('../src/dsh/workspace-execution-targets.ts')
    expect(executionTargets(['A.tgz'],text)).toEqual(['A.tgz'])
  })
  it.each(['B.tgz 能正常安装。','B.tgz 已安装。','Installation of B.tgz succeeded.','B.tgz is installed.',
    'B.tgz 安装已顺利完成。','安装一切正常。'])('不同表述不得凭空宣布执行成功 %s',text=>{
    const {capture,check,line}=harness()
    expect(check([],text).issues.size).toBe(1)
    expect(check([line(capture())],text).issues.size).toBe(0)
  })
  it.each(['B.tgz 还没安装。','B.tgz 尚未安装。','是否已安装 B.tgz？','无法确认 B.tgz 能否安装。','B.tgz 安装失败。','B.tgz 未经验证。','Installation of B.tgz failed.',
    'B.tgz was not installed.','安装包 B.tgz 供参考。'])('保留未完成和未验证的说明 %s',text=>{
    expect(harness().check([],text).issues.size).toBe(0)
  })
})

describe('动作和否定只影响各自的对象',()=>{
  it.each(['B.tgz 安装成功但尚未上线。','B.tgz 安装成功且没有任何问题。','B.tgz 已经成功安装且未能启动。','B.tgz 尚未上线但已成功安装。',
    'B.tgz 安装没有问题。','B.tgz 安装成功尚未启用。','B.tgz was installed but not deployed.'])('相邻动作失败不能免除已执行动作的回执 %s',text=>{
    const {check,capture,line}=harness()
    expect(check([],text).issues.size).toBe(1)
    expect(check([line(capture())],text).issues.size).toBe(0)
  })
  it.each(['，','。','；','但','而且','且'])('其他尚未执行的文件无需提供成功回执 %s',separator=>{
    const {check,capture,line}=harness()
    const verified=line(capture('tsc --build tsconfig.json'))
    expect(check([verified],'tsconfig.json 构建成功'+separator+'A.json 尚未构建。','请构建 tsconfig.json').issues.size).toBe(0)
  })
  it.each(['B.tgz 没有安装成功。','B.tgz 安装未能完成。','B.tgz 没有安装，而且尚未上线。','B.tgz 安装不成功。','B.tgz 安装尚未成功。',
    'B.tgz is not installed.','B.tgz installation did not succeed.'])('明确未完成保留原意 %s',text=>{
    expect(harness().check([],text).issues.size).toBe(0)
  })
})

it.each(['A.json and tsconfig.json were both built successfully.','A.json，tsconfig.json 均已构建成功。','A.json、tsconfig.json 构建通过。','A.json, B.json and tsconfig.json were built.'])('共用谓词需要每个对象的依据 %s',text=>{
  const {check,capture,line}=harness()
  expect(check([line(capture('tsc --build tsconfig.json'))],text,'请构建 tsconfig.json').issues.size).toBe(1)
})
it('同一句有两个独立动作时，各自受自己的否定与回执约束',()=>{
  const {check,capture,line}=harness()
  const ok=line(capture('tsc --build tsconfig.json'))
  expect(check([ok],'A.json 尚未构建，tsconfig.json 构建通过。','请构建 tsconfig.json').issues.size).toBe(0)
})

it('动词前置时也要核对后面的所有具名对象',()=>{
  const {check,capture,line}=harness()
  expect(check([line(capture('tsc --build tsconfig.json'))],'Built tsconfig.json and A.json.','请构建 tsconfig.json').issues.size).toBe(1)
})
