import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MaterialItem, MaterialList, MaterialSource, MaterialSourceState } from '../src/core/workspace-materials.ts'
import { serveApi } from '../src/dsh/http.ts'
import type { Llm } from '../src/dsh/ports.ts'
import { llmMaterialProposals, llmMaterialTags, WorkspaceMaterials } from '../src/dsh/workspace-materials.ts'

const scope = 'label-test-brain'
const at = '2026-12-01T08:00:00.000Z'
const original = '复盘时回看当时的判断依据和后来发生的变化，找出下次还能复用的方法，并和团队一起核对。'
const defaultTags = ['ＡＰＩ','发布']
const cleanup: (() => void)[] = []

beforeEach(() => {vi.useFakeTimers();vi.setSystemTime(at)})
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run()
  vi.useRealTimers()
})

type ModelInput = {
  sources: {id:string; title:string; text:string}[]
  tagCorrections: {before:string[]; after:string[]}[]
}

function fixture(onTag?: () => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(),'chief-label-test-'))
  const states = new Map<string,MaterialSourceState>()
  const restricted = new Set<string>()
  const inputs: (ModelInput & {operation:'recommend' | 'tag'})[] = []
  const llm: Llm = {listProviders:() => [],listModels:async () => [],resolveModelInfo:async () => ({}),async *stream(request) {
    const operation = request.system.includes('为资料整理主题标签') ? 'tag' : 'recommend'
    const data = JSON.parse(request.messages[0]!.content[0]!.text) as ModelInput
    inputs.push({operation,...data})
    if (operation === 'tag') await onTag?.()
    const tags = data.tagCorrections[0]?.after ?? ['ＡＰＩ','api','发布','回归测试','上线审批']
    const result = data.sources.slice(0,operation === 'recommend' ? 2 : data.sources.length).map(source => ({
      id:source.id,tags,
      ...(operation === 'recommend' && {title:source.title,excerpt:source.text.slice(0,15),reason:'下次复盘可重新核对这一方法。'}),
    }))
    yield {type:'text-delta',text:JSON.stringify(result)}
  }}
  const model = () => ({provider:'test',model:'test-label-style'})
  const mount = () => new WorkspaceMaterials({
    root,scope,
    state:source => states.get(messageName(source)) ?? 'available',
    async resolve(source) {
      const title = messageName(source)
      return {source,title,body:original,at,author:'研究员',sourceLabel:'测试资料',
        ...restricted.has(title) && {ownerOnly:true}}
    },
    propose:llmMaterialProposals(() => llm,model),
    tag:llmMaterialTags(() => llm,model),
  })
  let materials = mount(), counter = 0
  cleanup.push(() => rmSync(root,{recursive:true,force:true}),() => materials.dispose())

  async function call<T>(path: string, body?: Record<string,unknown>) {
    const payload = body && {...body,requestId:'test-' + ++counter}
    const req = Object.assign(Readable.from(payload ? [Buffer.from(JSON.stringify(payload))] : []),{
      method:payload ? 'POST' : 'GET',url:'/chief/api/v2/library' + path + '?scope=' + scope,headers:{'x-chief-request':'1'},
    }) as unknown as IncomingMessage
    let status = 0, raw = ''
    const res = {writeHead(code:number) {status = code},end(value:string) {raw = value}} as unknown as ServerResponse
    await serveApi(req,res,'dsh',[materials.route],true)
    expect(status,raw).toBe(200)
    return JSON.parse(raw) as T
  }

  const pathOf = (item:MaterialItem) => '/' + encodeURIComponent(item.id)
  const save = async (source:MaterialSource) => (await call<{item:MaterialItem}>('/save',{source})).item
  const edit = async (item:MaterialItem,tags:string[],title = item.title) =>
    (await call<{item:MaterialItem}>(pathOf(item) + '/metadata',{title,tags})).item
  const accept = (item:MaterialItem) => call(pathOf(item) + '/accept',{})
  const remove = (item:MaterialItem) => call(pathOf(item) + '/delete',{})
  const list = async () => (await call<MaterialList>('')).items
  const observe = (...sources:MaterialSource[]) => materials.observe(sources)
  const restart = () => {materials.dispose();materials = mount()}
  return {states,restricted,inputs,save,edit,accept,remove,list,observe,restart}
}

function messageName(source: MaterialSource) {
  return 'messageId' in source ? source.messageId ?? '' : ''
}

const message = (messageId:string, workspaceId = 'workspace-a'): MaterialSource =>
  ({kind:'message',workspaceId,sessionId:'room',messageId})
const liaison = (messageId:string): MaterialSource =>
  ({kind:'liaison',sessionId:'liaison',traceId:'trace',messageId})

describe('资料标签从主人的实际修正学习', () => {
  it('确认候选与重启后，两条自动路径都使用修正，且只保留去重后的前两个自动标签', async () => {
    const f = fixture()
    f.observe(message('first'),message('title-only'))
    await vi.advanceTimersByTimeAsync(500)
    const candidates = await f.list()
    const first = candidates.find(item => item.title === 'first')!
    const titleOnly = candidates.find(item => item.title === 'title-only')!
    expect(first).toMatchObject({state:'candidate',tags:defaultTags})
    expect(titleOnly).toMatchObject({state:'candidate',tags:defaultTags})
    const corrected = await f.edit(first,['成长','思考'])
    expect(corrected).not.toHaveProperty('tagCorrection')
    await f.edit(corrected,['成长','思考'],'改过的复盘标题')
    await f.edit(titleOnly,defaultTags,'只改标题')
    await f.accept(first)
    f.restart()

    f.observe(message('recommend-next'))
    await f.save(message('tag-next'))
    await vi.advanceTimersByTimeAsync(1000)

    const expected = [{before:defaultTags,after:['成长','思考']}]
    expect(f.inputs.slice(1)).toMatchObject([
      {operation:'recommend',sources:[{title:'recommend-next'}],tagCorrections:expected},
      {operation:'tag',sources:[{title:'tag-next'}],tagCorrections:expected},
    ])
    expect(await f.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({title:'recommend-next',state:'candidate',tags:['成长','思考']}),
      expect.objectContaining({title:'tag-next',state:'saved',tags:['成长','思考']}),
    ]))
  })

  it('保留清空样例，忽略已删除、受限、暂不可用和含凭据的样例，各范围独立', async () => {
    const f = fixture()
    const clear = await f.save(message('clear'))
    await vi.advanceTimersByTimeAsync(500)
    expect((await f.list()).find(item => item.id === clear.id)?.tags).toEqual(defaultTags)
    await f.edit(clear,[])

    f.restricted.add('restricted')
    await f.edit(await f.save(message('restricted')),['受限标签'])
    await f.edit(await f.save(message('archive')),['归档标签'])
    f.states.set('archive','archived')
    await f.edit(await f.save(message('credentials')),['token=sample-secret'])
    const removed = await f.edit(await f.save(message('removed')),['已删除标签'])
    await f.remove(removed)
    await f.edit(await f.save(message('other','workspace-b')),['团队学习'])
    await f.edit(await f.save(liaison('private')),['私聊笔记'])
    f.restart()

    f.observe(message('next-a'),message('next-b','workspace-b'),liaison('next-private'))
    await vi.advanceTimersByTimeAsync(1500)

    expect(f.inputs.slice(1)).toMatchObject([
      {operation:'recommend',sources:[{title:'next-a'}],tagCorrections:[{before:defaultTags,after:[]}]},
      {operation:'recommend',sources:[{title:'next-b'}],tagCorrections:[{before:[],after:['团队学习']}]},
      {operation:'recommend',sources:[{title:'next-private'}],tagCorrections:[{before:[],after:['私聊笔记']}]},
    ])
    expect((await f.list()).find(item => item.title === 'next-a')?.tags).toEqual([])
  })

  it('删除并重新保存同一原话后，先前在途的标签结果不会写入新条目', async () => {
    const oldRequest = Promise.withResolvers<void>()
    const onTag = vi.fn<() => Promise<void>>().mockResolvedValue(undefined).mockReturnValueOnce(oldRequest.promise)
    const f = fixture(onTag)
    const source = message('same-source')
    const saved = await f.save(source)
    await vi.advanceTimersByTimeAsync(500)
    expect(onTag).toHaveBeenCalledOnce()

    await f.remove(saved)
    const restored = await f.save(source)
    expect(restored.id).toBe(saved.id)
    await f.edit(await f.save(message('teaching')),['成长'])
    oldRequest.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect((await f.list()).find(item => item.id === restored.id)?.tags).toBeUndefined()

    await vi.advanceTimersByTimeAsync(500)
    expect(onTag).toHaveBeenCalledTimes(2)
    expect((await f.list()).find(item => item.id === restored.id)?.tags).toEqual(['成长'])
  })
})
