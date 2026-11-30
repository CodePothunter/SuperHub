import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatAttachmentTarget } from '../src/core/chat-attachments.ts'
import type { MaterialDetail, MaterialItem, MaterialList, MaterialMarkers, MaterialSource } from '../src/core/workspace-materials.ts'
import type { V2Attachment, V2DialogueSource, V2Message, V2Session, V2Workspace } from '../src/core/workspace-v2.ts'
import { privateBrainData, WORKSPACE_LIBRARY_FOLDER } from '../src/dsh/brain-private.ts'
import type { MaterialAttachmentSource } from '../src/dsh/chat-attachments.ts'
import { serveApi } from '../src/dsh/http.ts'
import { workspaceError } from '../src/dsh/superhub-goals.ts'
import { readDocumentMedia, snapshotDocumentMedia } from '../src/dsh/workspace-document-media.ts'
import { llmMaterialProposals, WorkspaceMaterials } from '../src/dsh/workspace-materials.ts'
import { fileVersion } from '../src/dsh/workspace-notices.ts'
import type { Llm } from '../src/dsh/ports.ts'
import { workspaceV2Routes } from '../src/dsh/workspace-v2.ts'
import { WorkspaceV2Store } from '../src/dsh/workspace-v2-store.ts'

const scope = 'materials-brain'
const at = '2026-11-30T08:00:00.000Z'
const original = '客户确认导出报表按自然周计算，周一开始，时区按项目设置。下次访谈要继续验证这一做法是否满足跨区团队。'
const cleanup: (() => void)[] = []
afterEach(() => {for (const run of cleanup.splice(0).reverse()) run()})

function fixture() {
  const root = mkdtempSync(join(tmpdir(),'chief-materials-test-'))
  cleanup.push(() => rmSync(root,{recursive:true,force:true}))
  const store = new WorkspaceV2Store(root,scope)
  const messages = new Map<string,V2Message[]>()
  const documents = new Map<string,V2Attachment>()
  const ownerOnly = new Set<string>()
  const source: V2DialogueSource = {
    read:async session => ({messages:messages.get(session.id) ?? []}),
    send:async () => {},
    attachment:async (_session,id) => documents.get(id),
    materialOwnerOnly:(_session,id) => !!id && ownerOnly.has(id),
  }
  const workspaces = workspaceV2Routes({store,source})
  const attach = vi.fn(async (_:ChatAttachmentTarget,file:MaterialAttachmentSource) => ({attachments:[{
    id:'65888868-8adc-44e0-95a2-3c02c93f1f90', kind:'file' as const,name:file.name,bytes:Buffer.byteLength(file.text),
  }],omittedImages:0}))
  const propose = vi.fn(async (rows: readonly {id:string;text:string}[]) =>
    rows.map(row => ({id:row.id,title:'报表按周计算的口径',excerpt:row.text.slice(0,27),reason:'以后出报表仍会用这条口径。'})))
  const mount = () => new WorkspaceMaterials({
    root,scope,now:() => new Date(at),state:ref => ref.kind === 'liaison' ? 'available' : workspaces.materialSourceState(ref),
    async resolve(ref) {
      if (ref.kind !== 'liaison') return workspaces.materialOriginal(ref)
      if (ref.sessionId !== 'liaison-current' || ref.traceId !== 'initial' || ref.messageId !== '33') return workspaceError(404,'没有这条私聊')
      return {source:ref,body:original,title:'对接口人的结论',author:'接口人',at,sourceLabel:'私人接口人对话'}
    },
    readMedia:(document,id) => readDocumentMedia(root,document,id),
    attach,propose,
  })
  let materials = mount()
  cleanup.push(() => {materials.dispose();workspaces.dispose();store.dispose()})
  async function call<T>(path:string,body?:Record<string,unknown>,options:{owner?:boolean;brain?:string;marker?:boolean}={}) {
    const url = new URL('/chief/api/v2' + path,'http://local')
    url.searchParams.set('scope',options.brain ?? scope)
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []),{
      method:body ? 'POST' : 'GET', url:url.pathname + url.search,headers:options.marker === false ? {} : {'x-chief-request':'1'},
    }) as unknown as IncomingMessage
    let status = 200, bytes:Buffer = Buffer.alloc(0)
    const headers:Record<string,string> = {}
    const res = {writeHead(code:number,fields:Record<string,string>) {status=code;Object.assign(headers,fields)},
      end(value:Buffer|string) {bytes=Buffer.from(value)}} as unknown as ServerResponse
    await serveApi(req,res,'dsh',[materials.route,workspaces],options.owner ?? true)
    return {status,bytes,headers,json:() => JSON.parse(bytes.toString()) as T}
  }
  let counter = 0
  async function workspace(name='访谈') {
    const work = (await call<{workspace:V2Workspace}>('/workspaces',{requestId:'workspace-'+ ++counter,name,goal:'核对事实'})).json().workspace
    const session = (await call<{session:V2Session}>('/workspaces/'+work.id+'/sessions',{
      requestId:'session-'+ ++counter,title:'访谈记录',kind:'group',executor:'dsh',
    })).json().session
    const ref = {kind:'message' as const,workspaceId:work.id,sessionId:session.id,traceId:'initial',messageId:'msg-01'}
    messages.set(session.id,[{id:ref.messageId,role:'agent',author:'研究员',at,text:original}])
    return {work,session,ref}
  }
  const list = async (filter = '') => (await call<MaterialList>('/library'+filter)).json()
  const save = (source:MaterialSource,requestId='save-'+ ++counter) => call<{item:MaterialItem}>('/library/save',{source,requestId})
  return {root,messages,documents,ownerOnly,call,workspace,list,save,attach,propose,read:() => materials,
    restart() {materials.dispose();materials=mount()}}
}

describe('从已发布的对话和文件保存资料', () => {
  it('从宿主核验原文和范围，保存后的原文可以在原范围的下一场会话引用', async () => {
    const f = fixture(), a = await f.workspace(), b = await f.workspace()
    expect((await f.call('/library/save',{source:a.ref,requestId:'denied'},{owner:false})).status).toBe(403)
    expect((await f.call('/library/save',{source:a.ref,requestId:'switched'},{brain:'other-brain'})).status).toBe(409)
    expect((await f.call('/library/save',{source:a.ref,requestId:'missing-header'},{marker:false})).status).toBe(403)
    expect((await f.save({...a.ref,workspaceId:b.work.id})).status).toBe(410)
    const first = await f.call<{item:MaterialItem}>('/library/save',{requestId:'ready',
      source:{...a.ref,body:'伪造正文',author:'伪造作者'},body:'伪造正文'})
    expect(first.status).toBe(200)
    const saved = first.json().item
    expect(saved).toMatchObject({state:'saved',source:a.ref,author:'研究员',sourceLabel:'访谈 · 访谈记录',at})
    expect((await f.save({...a.ref,traceId:undefined})).json().item.id).toBe(saved.id)
    expect((await f.save(b.ref,'ready')).status).toBe(409)
    expect((await f.save(b.ref)).json().item.id).not.toBe(saved.id)
    const home = f.read().historyItems()
    expect(home.map(item => item.id)).toContain(saved.id)

    const next = (await f.call<{session:V2Session}>('/workspaces/'+a.work.id+'/sessions',{
      requestId:'another-session',title:'下次访谈',kind:'group',executor:'dsh',
    })).json().session
    const attachPath = '/library/'+encodeURIComponent(saved.id)+'/attach'
    expect((await f.call(attachPath,{target:{workspaceId:b.work.id,sessionId:b.session.id},version:saved.version})).status).toBe(404)
    expect((await f.call(attachPath,{target:{workspaceId:a.work.id,sessionId:next.id},version:'0'.repeat(64)})).status).toBe(409)
    expect((await f.call(attachPath,{target:{workspaceId:a.work.id,sessionId:next.id},version:saved.version})).status).toBe(200)
    expect(f.attach.mock.lastCall?.[1].text).toContain(original)
    expect(f.attach.mock.lastCall?.[1].text).toContain(saved.version)
    expect(f.attach.mock.lastCall?.[1].text).toContain(a.ref.messageId)
    expect((await f.list('?workspaceId='+a.work.id)).saved).toBe(1)
    expect((await f.list('?workspaceId='+b.work.id)).saved).toBe(1)
  })

  it('重启仍读到保存时的图文版本，原会话删除或配图工作副本移走后图片仍可核对', async () => {
    const f = fixture(), a = await f.workspace()
    const dir = join(f.root,'work'); mkdirSync(dir)
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XOVkAAAAASUVORK5CYII=','base64')
    writeFileSync(join(dir,'chart.png'),png)
    const body = '# 访谈资料\n\n本周一确认新口径。\n\n![趋势图](chart.png)\n\n图 1 来自本周数据。'
    const file = snapshotDocumentMedia(f.root,dir,join(dir,'report.md'),{format:'markdown',content:body})
    const document = {id:'report-md',label:'访谈报告.md',...file}
    const version = fileVersion(document)
    f.documents.set(document.id,document)
    f.messages.get(a.session.id)![0]!.attachments = [{id:document.id,label:document.label,version}]
    const ref = {...a.ref,kind:'document' as const,attachmentId:document.id,version}
    expect((await f.save({...ref,version:'0'.repeat(64)})).status).toBe(404)
    const item = (await f.save(ref)).json().item
    const detailPath = '/library/'+encodeURIComponent(item.id)
    const assetId = file.media![0]!.id
    expect(item.version).toBe(version)
    expect(privateBrainData(['ops',WORKSPACE_LIBRARY_FOLDER,'index.json'])).toBe(true)
    expect(readFileSync(join(f.root,'ops',WORKSPACE_LIBRARY_FOLDER,'index.json'),'utf8')).not.toContain(body)
    expect((await f.call('/workspaces/'+a.work.id+'/sessions/'+a.session.id+'/delete',{requestId:'delete-origin'})).status).toBe(200)
    rmSync(dir,{recursive:true})
    f.messages.clear(); f.documents.clear(); f.restart()
    const detail = (await f.call<{item:MaterialDetail}>(detailPath)).json().item
    expect(detail).toMatchObject({body,sourceState:'deleted',document:{id:document.id,version}})
    const docPath = detailPath+'/document?version='+version
    expect((await f.call<{attachment:V2Attachment}>(docPath)).json().attachment).toMatchObject({content:body,media:file.media,version})
    expect((await f.call(docPath+'&asset='+assetId)).bytes).toEqual(png)
    expect((await f.call(docPath+'&asset='+'a'.repeat(64))).status).toBe(404)
    expect((await f.call(docPath+'&asset='+assetId,undefined,{brain:'other-brain'})).status).toBe(409)
    const target = {workspaceId:a.work.id,sessionId:'future-visit'}
    const attachPath = detailPath+'/attach'
    expect((await f.call(attachPath,{target,version})).status).toBe(200)
    expect(f.attach.mock.lastCall?.[1].images).toEqual([{name:expect.stringMatching(/\.png$/),hrefs:['chart.png'],
      image:{type:'image/png',bytes:png}}])
    expect((await f.call(attachPath,{target,version,includeImages:false})).status).toBe(200)
    expect(f.attach.mock.lastCall?.[1].images).toBeUndefined()
    expect(f.attach.mock.lastCall?.[1].text).toContain('只引用正文')
  })

  it('使用受限经验的旧版回复和文档只能由主人阅读', async () => {
    const f = fixture(), {work,session,ref} = await f.workspace()
    f.ownerOnly.add(ref.messageId)
    const document: V2Attachment = {id:'bound-report',label:'受限范围报告.md',format:'markdown',content:'# 核对结果'}
    const version = fileVersion(document)
    f.documents.set(document.id,document)
    f.messages.get(session.id)![0]!.attachments = [{id:document.id,label:document.label,version}]
    const saved = await Promise.all([
      f.save(ref), f.save({...ref,kind:'document',attachmentId:document.id,version}),
    ])
    for (const result of saved) {
      expect(result.status).toBe(200)
      const {item} = result.json()
      expect(item.ownerOnly).toBe(true)
      const path = '/library/'+encodeURIComponent(item.id)
      expect((await f.call<{item:MaterialDetail}>(path)).json().item.body).toBeTruthy()
      expect((await f.call(path+'/attach',{target:{workspaceId:work.id,sessionId:session.id},version:item.version})).status).toBe(404)
    }
    expect(f.attach).not.toHaveBeenCalled()
  })

  it('工作区归档期间不生成新推荐，恢复后重新核对同一来源', async () => {
    const f = fixture(), {work,ref} = await f.workspace()
    const path = '/workspaces/'+work.id
    expect((await f.call(path+'/archive',{requestId:'park-workspace'})).status).toBe(200)
    vi.useFakeTimers()
    try {
      f.read().observe([{source:ref}])
      await vi.advanceTimersByTimeAsync(500)
      expect(f.propose).not.toHaveBeenCalled()
      expect((await f.list()).candidates).toBe(0)
      expect((await f.call(path+'/restore',{requestId:'restore-workspace'})).status).toBe(200)
      f.read().observe([{source:ref}])
      await vi.advanceTimersByTimeAsync(500)
      expect(f.propose).toHaveBeenCalledOnce()
      expect((await f.list()).candidates).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('系统推荐须主人确认，手动保存和接受并发去重，忽略后同版不再出现', async () => {
    const f = fixture(), a = await f.workspace()
    f.read().observe([{source:a.ref}])
    await vi.waitFor(async () => expect((await f.list()).candidates).toBe(1),{timeout:2200})
    const candidate = (await f.list('?state=candidate')).items[0]!
    expect(candidate).toMatchObject({source:a.ref,title:'报表按周计算的口径',reason:'以后出报表仍会用这条口径。'})
    expect(original).toContain(candidate.excerpt)
    expect(f.read().historyItems()).toEqual([])
    const [manual,approval] = await Promise.all([
      f.save(a.ref),f.call<{item:MaterialItem}>('/library/'+encodeURIComponent(candidate.id)+'/accept',{requestId:'confirmed'}),
    ])
    expect(manual.json().item.id).toBe(candidate.id)
    expect(approval.json().item.id).toBe(candidate.id)
    expect(await f.list()).toMatchObject({saved:1,candidates:0})

    const b = await f.workspace('第二个访谈')
    f.read().observe([{source:b.ref,reason:'来自正式交付'}])
    await vi.waitFor(async () => expect((await f.list()).candidates).toBe(1),{timeout:2200})
    const ignored = (await f.list('?state=candidate')).items[0]!
    expect((await f.call('/library/'+encodeURIComponent(ignored.id)+'/dismiss',{requestId:'dismiss'})).status).toBe(200)
    f.restart()
    f.read().observe([{source:b.ref,reason:'重复到达的同一回执'}])
    const privateRef:MaterialSource = {kind:'liaison',sessionId:'liaison-current',traceId:'initial',messageId:'33'}
    f.read().observe([{source:privateRef,reason:'来自私人对话'}])
    await vi.waitFor(async () => expect((await f.list('?workspaceId=')).candidates).toBe(1),{timeout:2600})
    expect(await f.list('?workspaceId='+b.work.id)).toMatchObject({saved:0,candidates:0,items:[]})
    expect((await f.save(b.ref)).json().item.id).toBe(ignored.id)
    const privateItem = (await f.save(privateRef)).json().item
    const path = '/library/'+encodeURIComponent(privateItem.id)+'/attach'
    expect((await f.call(path,{target:{workspaceId:a.work.id,sessionId:a.session.id},version:privateItem.version})).status).toBe(404)
    expect((await f.call(path,{target:{sessionId:'liaison-current'},version:privateItem.version})).status).toBe(200)
    expect((await f.list('?workspaceId=')).saved).toBe(1)
  })

  it('资料推荐只采纳当前批次中确实出现的原句', async () => {
    const runtime: Llm = {listProviders:() => [],listModels:async () => [],resolveModelInfo:async () => ({}),async *stream() {
      yield {type:'text-delta',text:JSON.stringify([
        {id:'a',title:'可留存',excerpt:'原句',reason:'可供重查'},
        {id:'b',title:'伪造',excerpt:'没有出现',reason:'这不应该通过'},
      ])}
    }}
    const propose = llmMaterialProposals(() => runtime, () => ({provider:'fixture',model:'proposer'}))
    expect(await propose([{id:'a',author:'甲',text:'这是原句中的一部分。'},{id:'b',author:'甲',text:'另一个句子。'}],new AbortController().signal))
      .toEqual([{id:'a',title:'可留存',excerpt:'原句',reason:'可供重查'}])
  })

  it('最近一页装不下的资料仍能在原消息上显示保存状态', async () => {
    const f = fixture(), a = await f.workspace()
    const base = f.messages.get(a.session.id)![0]!
    const rows = Array.from({length:101},(_,i) => ({...base,id:'message-'+i,text:original+i}))
    f.messages.set(a.session.id,rows)
    const saves = await Promise.all(rows.map(row => f.save({...a.ref,messageId:row.id})))
    expect(saves.every(row => row.status === 200)).toBe(true)
    f.restart()
    expect((await f.list('?limit=100')).items).toHaveLength(100)
    const markers = (await f.call<MaterialMarkers>('/library/markers')).json()
    expect(markers.items).toHaveLength(101)
    expect(markers.items.map(item=>item.id)).toEqual(expect.arrayContaining(saves.map(save => save.json().item.id)))
    expect(markers.items.every(item => !('body' in item) && !('title' in item))).toBe(true)
  })
})
