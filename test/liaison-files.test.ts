import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { installLiaisonFiles } from '../src/dsh/liaison-files.ts'
import type { Agent, HostContext, NativeFileTarget, NativeToolCall, PreToolDecision } from '../src/dsh/ports.ts'

const allowed = async (): Promise<PreToolDecision> => ({kind:'allow'})
const agent: Agent = {id:'hq', session:{snapshotEvents:() => []}}
const call = (name: string, args: object, who = agent): NativeToolCall => ({
  name, arguments:args, agent:who, token:Symbol(), callId:'call', signal:new AbortController().signal,
})
function fixture() {
  const parent = mkdtempSync(join(tmpdir(), 'liaison-documents-'))
  const root = join(parent,'brain')
  for (const dir of ['people','notes/.git','ops','.git']) mkdirSync(join(root,dir), {recursive:true})
  writeFileSync(join(root,'people','original.md'), 'facts')
  writeFileSync(join(root,'notes','outline.md'), 'outline')
  writeFileSync(join(root,'notes','.outline.md'), 'draft')
  writeFileSync(join(root,'ops','internal.json'), '{}')
  writeFileSync(join(root,'AGENTS.md'), 'owner guidance')
  symlinkSync(join(root,'ops'), join(root,'notes','redirect'), 'dir')
  let owner: {requestId: string; operation?: 'read'} | undefined = {requestId:'turn-1'}
  const target = (path: string): NativeFileTarget => {
    const displayPath = resolve(root,path)
    let targetKey: string
    try { targetKey = realpathSync(displayPath) }
    catch { targetKey = join(realpathSync(dirname(displayPath)), displayPath.slice(dirname(displayPath).length+1)) }
    return {displayPath,targetKey}
  }
  const changed = vi.fn()
  const patchUnavailable = vi.fn()
  const hooks = new Map<string,unknown>()
  const ctx = {
    tools: {get:() => undefined},
    get(name:string) {
      if (name === 'fs') return {resolve: async (path:string) => target(path)}
      if (name === 'workingDirectory') return {get:() => root}
      if (name === 'sandboxPolicy') return {resolve:() => ({mode:'workspace-write'})}
    },
    on: (name:string, listener:unknown, options?:{prepend?: boolean}) => {
      if (name.endsWith('-intent')) expect(options?.prepend).toBe(true)
      hooks.set(name,listener)
      return () => hooks.delete(name)
    },
  } as unknown as HostContext
  const files = installLiaisonFiles(ctx,{root, isLiaison:id => id.startsWith('hq'),
    owner: actor => actor.id === 'hq' ? owner : undefined, changed, patchUnavailable})!
  const before = hooks.get('tools/pre-execute') as (call:NativeToolCall,next:typeof allowed) => Promise<PreToolDecision>
  const execute = hooks.get('tools/execute') as (call:NativeToolCall,next:() => Promise<unknown>) => Promise<unknown>
  const access = hooks.get('working-directory/access') as (request:{agent:Agent;path:string|null;signal:AbortSignal},next:() => Promise<string>)=>Promise<string>
  const intent = (kind:string,path:string, actor:NativeToolCall, next:() => unknown = () => undefined) =>
    (hooks.get('fs/'+kind+'-intent') as (target:NativeFileTarget, actor:NativeToolCall, next:() => unknown) => unknown)(target(path),actor,next)
  const observe = (path:string,present:boolean,actor:NativeToolCall) =>
    (hooks.get('fs/observed') as (target:NativeFileTarget, observation:object, actor:NativeToolCall) => void)(target(path),{kind:present?'present':'absent'},actor)
  return {root, files, before:(c:NativeToolCall) => before(c,allowed), intent, observe, execute, access, changed, patchUnavailable,
    setOwner:(next: typeof owner) => { owner=next }, hooks}
}

describe('接口人的原生资料工具', () => {
  it('对不同资料使用相同的查找、编辑、移动和删除权限，保留 DSH 的版本检查', async () => {
    const f = fixture()
    for (const c of [call('read',{file_path:'AGENTS.md'}),call('read',{file_path:'notes/outline.md'}),
      call('grep',{path:'people',pattern:'a'}),call('glob',{path:'notes',pattern:'**/*.md'}),
      call('write',{file_path:'notes/new.md',sandbox_permissions:'workspace-write'}),
      call('edit',{file_path:'notes/.outline.md'}),call('edit',{file_path:'people/original.md'})]) {
      expect(await f.before(c)).toEqual({kind:'allow'})
      expect(f.files.guard(c)).toBeUndefined()
    }
    const patch = call('apply_patch',{})
    await f.before(patch)
    const version = {version:'original-version'}
    const native = vi.fn(() => version)
    expect(f.intent('edit','people/original.md',patch,native)).toBe(version)
    expect(f.intent('write','notes/updated.md',patch,native)).toBe(version)
    expect(f.intent('delete','notes/outline.md',patch,native)).toBe(version)
    expect(native).toHaveBeenCalledTimes(3)
    expect(f.changed).not.toHaveBeenCalled()
    f.observe('people/original.md',true,patch)
    f.observe('notes/outline.md',false,patch)
    const read = call('read',{file_path:'notes/outline.md'})
    await f.before(read)
    f.observe('notes/outline.md',true,read)
    expect(f.changed.mock.calls).toEqual([['people/original.md',true],['notes/outline.md',false]])
    await f.files.dispose()
    expect(f.hooks.size).toBe(0)
  })

  it('按 DSH 解析出的实际目标校验读写与两个移动端点，宿主控制文件和其他目录都不属于资料', async () => {
    const f = fixture()
    for (const c of [call('read',{file_path:'ops/internal.json'}),call('read',{file_path:'notes/redirect/internal.json'}),
      call('write',{file_path:'AGENTS.md'}),call('grep',{path:'notes/redirect',pattern:'a'}),
      call('glob',{pattern:'**/*.md'}),call('working_directory',{cd:'..'}),
      call('grep',{pattern:'a',path:'.git',include:'**/*'}),call('write',{file_path:'notes/.git/config'}),
      call('write',{file_path:'notes/.gitattributes'})])
      expect((await f.before(c)).kind).toBe('deny')
    const patch = call('apply_patch',{})
    await f.before(patch)
    expect(f.intent('edit','people/original.md',patch)).toBeUndefined()
    for (const kind of ['write','edit','delete'])
      expect(() => f.intent(kind,'notes/redirect/internal.json',patch)).toThrow('资料目录')
    expect(f.changed).not.toHaveBeenCalled()
    expect((await f.before(call('apply_patch',{sandbox_permissions:'danger-full-access'}))).kind).toBe('deny')
  })

  it('原生调用只属于当前主人回合。新一句和显式只读立即生效，文件列表不能代替授权', async () => {
    const f = fixture()
    const patch = call('apply_patch',{})
    expect(f.files.guard(patch)).toContain('主人回合')
    await f.before(patch)
    f.setOwner({requestId:'turn-2'})
    expect(() => f.intent('delete','people/original.md',patch)).toThrow('主人回合')
    expect(f.files.guard(patch)).toContain('主人回合')
    const prior = call('edit',{file_path:'notes/outline.md'}, {...agent,id:'hq-old'})
    expect((await f.before(prior)).kind).toBe('deny')
    f.setOwner({requestId:'turn-2',operation:'read'})
    expect(await f.before(call('write',{file_path:'notes/log.md'}))).toMatchObject({kind:'deny',reason:expect.stringContaining('只读')})
    expect((await f.before(call('read',{file_path:'notes/outline.md'}))).kind).toBe('allow')
    f.setOwner(undefined)
    expect((await f.before(call('apply_patch',{}))).kind).toBe('deny')
    const worker = call('edit',{file_path:'elsewhere'},{...agent,id:'staff'})
    expect((await f.before(worker)).kind).toBe('allow')
    expect(f.intent('edit','ops/internal.json',worker,()=>'native')).toBe('native')
  })

  it('本会话缺批量工具时可继续使用原生编辑，重复打开只报告一次', async () => {
    const f = fixture()
    await Promise.all([f.files.attach(agent), f.files.attach(agent)])
    await f.files.attach({...agent})
    expect(f.patchUnavailable).toHaveBeenCalledTimes(1)
    const edit = call('edit',{file_path:'notes/outline.md'})
    expect((await f.before(edit)).kind).toBe('allow')
    expect(f.files.guard(edit)).toBeUndefined()
  })

  it('原生工具执行时重新获取的工作目录始终与校验一致，其他会话可以切换目录', async () => {
    const f = fixture(), signal = new AbortController().signal
    const native = vi.fn(async () => '/somewhere-else')
    await expect(f.access({agent,path:'notes',signal},native)).rejects.toThrow('工作目录固定')
    expect(await f.access({agent,path:null,signal},native)).toBe(f.root)
    expect(native).not.toHaveBeenCalled()
    expect(await f.access({agent:{id:'staff'},path:'notes',signal},native)).toBe('/somewhere-else')
  })

  it('关闭时先停止新的操作，等待已经交给宿主的写入产生真实落盘通知，再移除守卫', async () => {
    const f = fixture(), edit = call('edit',{file_path:'notes/outline.md'})
    await f.before(edit)
    let finish!: () => void
    const writing = f.execute(edit, () => new Promise<void>(done => { finish=done }))
    const closing = f.files.dispose()
    expect(f.files.guard(edit)).toBeTruthy()
    expect(f.hooks.has('fs/observed')).toBe(true)
    f.observe('notes/outline.md',true,edit)
    finish()
    await Promise.all([writing,closing])
    expect(f.changed).toHaveBeenCalledExactlyOnceWith('notes/outline.md',true)
    expect(f.hooks.size).toBe(0)
  })
})
