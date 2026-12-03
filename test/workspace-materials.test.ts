import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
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
import { workspaceError, workspaceFingerprint } from '../src/dsh/superhub-goals.ts'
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

function fixture(autoTags = false) {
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
  const propose = vi.fn(async (rows: readonly {id:string;text:string;kind:MaterialSource['kind']}[]) =>
    rows.slice(0,2).map(row => ({id:row.id,title:'报表按周计算的口径',excerpt:row.text.slice(0,27),reason:'以后出报表仍会用这条口径。',tags:['报表','自然周']})))
  const tag = vi.fn(async (rows: readonly {id:string}[]) => rows.map(row => ({id:row.id,tags:['报表']})))
  const mount = () => new WorkspaceMaterials({
    root,scope,now:() => new Date(at),workspaces:() => store.list(),
    state:ref => ref.kind === 'liaison' ? 'available' : workspaces.materialSourceState(ref),
    async resolve(ref) {
      if (ref.kind !== 'liaison') return workspaces.materialOriginal(ref)
      if (ref.sessionId !== 'liaison-current' || ref.traceId !== 'initial' || ref.messageId !== '33') return workspaceError(404,'没有这条私聊')
      return {source:ref,body:original,title:'对接口人的结论',author:'接口人',at,sourceLabel:'私人接口人对话'}
    },
    readMedia:(document,id) => readDocumentMedia(root,document,id),
    attach,propose,tag:autoTags ? tag : undefined,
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
  const restart = () => {materials.dispose();materials=mount()}
  const indexFile = join(root,'ops',WORKSPACE_LIBRARY_FOLDER,'index.json')
  /** A recommendation stored by an earlier build and never confirmed. */
  async function legacyCandidate(source:MaterialSource) {
    const {id} = (await save(source,'legacy-'+ ++counter)).json().item
    const data = JSON.parse(readFileSync(indexFile,'utf8'))
    const {savedAt:_savedAt,...row} = data.rows[id]
    data.rows[id] = {...row,state:'candidate',title:'报表按周计算的口径',tags:['报表','自然周'],
      reason:'以后出报表仍会用这条口径。',excerpt:original.slice(0,27)}
    writeFileSync(indexFile,JSON.stringify(data))
    restart()
    return id as string
  }
  return {root,messages,documents,ownerOnly,call,workspace,list,save,attach,propose,tag,read:() => materials,restart,
    indexFile,legacyCandidate}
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

  it('删除所选资料后更新标记和引用，同版不会被后台重新推荐，原处可重新保存', async () => {
    const f = fixture(), a = await f.workspace(), b = await f.workspace('同文的其他工作区')
    const saved = (await f.save(a.ref,'save-first')).json().item
    const shared = (await f.save(b.ref)).json().item
    const path = '/library/' + encodeURIComponent(saved.id)
    const sharedPath = '/library/' + encodeURIComponent(shared.id)
    const snapshot = join(f.root,'ops',WORKSPACE_LIBRARY_FOLDER,'objects',workspaceFingerprint({body:original}) + '.json')
    const target = {workspaceId:a.work.id,sessionId:a.session.id}
    const reference = {target,version:saved.version}
    expect((await f.call(path+'/attach',reference)).status).toBe(200)
    const request = {requestId:'delete-first'}
    expect((await f.call(path+'/delete',request,{owner:false})).status).toBe(403)
    expect((await f.call(path+'/delete',request,{marker:false})).status).toBe(403)
    expect((await f.call(path+'/delete',request,{brain:'other'})).status).toBe(409)
    expect((await f.call(path+'/delete',{requestId:'../escape'})).status).toBe(400)
    expect((await f.call(path+'/delete',{requestId:'save-first'})).status).toBe(409)
    const removals = await Promise.all([f.call(path+'/delete',request),f.call(path+'/delete',request)])
    for (const removal of removals) {
      expect(removal.status).toBe(200)
      expect(removal.json()).toEqual({scope,ok:true})
    }
    expect((await f.call(path)).status).toBe(404)
    expect((await f.call(path+'/attach',reference)).status).toBe(404)
    expect(f.attach).toHaveBeenCalledTimes(1)
    expect((await f.call(sharedPath+'/delete',request)).status).toBe(409)
    expect((await f.call<{item:MaterialDetail}>(sharedPath)).json().item.body).toBe(original)
    expect((await f.call<MaterialMarkers>('/library/markers')).json().items.map(item => item.id)).toEqual([shared.id])
    expect(f.read().historyItems().map(item => item.id)).toEqual([shared.id])
    expect(await f.list('?state=saved&workspaceId='+a.work.id)).toMatchObject({saved:0,items:[]})
    expect(f.messages.get(a.session.id)?.[0]?.text).toBe(original)
    expect((await f.save(a.ref,'save-first')).status).toBe(404)
    expect(existsSync(snapshot)).toBe(true)
    expect((await f.call(sharedPath+'/delete',{requestId:'delete-shared'})).status).toBe(200)
    expect(existsSync(snapshot)).toBe(false)

    f.restart()
    const other = await f.workspace('可推荐的新来源')
    vi.useFakeTimers()
    try {
      // Even when a proposer answers, nothing is written as a recommendation.
      f.read().observe([a.ref,other.ref])
      await vi.advanceTimersByTimeAsync(1000)
      expect(f.propose).toHaveBeenCalledOnce()
      expect(await f.list('?state=candidate')).toMatchObject({items:[],candidates:0})
      expect((await f.call<MaterialMarkers>('/library/markers')).json()).toMatchObject({items:[],candidates:0})
    } finally { vi.useRealTimers() }

    const restored = await f.save(a.ref)
    expect(restored.status).toBe(200)
    expect(restored.json().item.id).toBe(saved.id)
    expect((await f.call(path+'/delete',request)).status).toBe(200)
    expect((await f.call(path)).status).toBe(200)
    expect((await f.call(path+'/attach',reference)).status).toBe(200)
  })

  it('发布删除后回收失败，重启后可用原请求续跑', async () => {
    const f = fixture(), a = await f.workspace()
    const saved = (await f.save(a.ref)).json().item
    const path = '/library/' + encodeURIComponent(saved.id)
    const snapshot = join(f.root,'ops',WORKSPACE_LIBRARY_FOLDER,'objects',workspaceFingerprint({body:original}) + '.json')
    const backup = snapshot + '.bak'
    renameSync(snapshot,backup)
    mkdirSync(snapshot)
    const request = {requestId:'delete-retry'}
    expect((await f.call(path+'/delete',request)).status).toBe(503)
    expect((await f.call(path)).status).toBe(404)
    expect(existsSync(snapshot)).toBe(true)
    rmdirSync(snapshot)
    renameSync(backup,snapshot)
    f.restart()
    expect((await f.call(path+'/delete',request)).status).toBe(200)
    expect(existsSync(snapshot)).toBe(false)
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
    const f = fixture(true), {work,session,ref} = await f.workspace()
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
    vi.useFakeTimers()
    try {
      f.read().observe([ref,{...ref,kind:'document',attachmentId:document.id,version}])
      await vi.advanceTimersByTimeAsync(500)
      expect(f.propose).not.toHaveBeenCalled()
      expect(f.tag).not.toHaveBeenCalled()
    } finally {vi.useRealTimers()}
  })

  it('工作区归档期间不送模型；恢复后模型即使给出推荐也不写入待确认', async () => {
    const f = fixture(), {work,ref} = await f.workspace()
    const path = '/workspaces/'+work.id
    expect((await f.call(path+'/archive',{requestId:'park-workspace'})).status).toBe(200)
    vi.useFakeTimers()
    try {
      f.read().observe([ref])
      await vi.advanceTimersByTimeAsync(500)
      expect(f.propose).not.toHaveBeenCalled()
      expect((await f.list()).candidates).toBe(0)
      expect((await f.call(path+'/restore',{requestId:'restore-workspace'})).status).toBe(200)
      f.read().observe([ref])
      await vi.advanceTimersByTimeAsync(500)
      expect(f.propose).toHaveBeenCalledOnce()
      expect(await f.list()).toMatchObject({candidates:0,saved:0,items:[]})
      expect(JSON.parse(readFileSync(f.indexFile,'utf8')).rows).toEqual({})
    } finally {
      vi.useRealTimers()
    }
  })

  it('旧推荐不再展示、计数或打开；旧客户端确认得到 410、忽略无副作用，原处手动保存照常', async () => {
    const f = fixture(), a = await f.workspace()
    const id = await f.legacyCandidate(a.ref)
    const stored = () => JSON.parse(readFileSync(f.indexFile,'utf8'))
    const before = stored()
    expect(before.rows[id]).toMatchObject({state:'candidate'})
    expect(await f.list()).toMatchObject({saved:0,candidates:0,items:[],filters:{tags:[],workspaces:[]}})
    expect(await f.list('?state=candidate')).toMatchObject({saved:0,candidates:0,items:[]})
    expect((await f.call<MaterialMarkers>('/library/markers')).json()).toEqual({scope,items:[],candidates:0})
    expect(f.read().historyItems()).toEqual([])
    const path = '/library/'+encodeURIComponent(id)
    for (const read of [path, path+'/document?version='+a.ref.messageId]) expect((await f.call(read)).status).toBe(404)
    expect((await f.call(path+'/metadata',{requestId:'candidate-metadata',title:'周报口径',tags:['项目约定']})).status).toBe(404)
    expect((await f.call(path+'/attach',{target:{workspaceId:a.work.id,sessionId:a.session.id},version:'0'.repeat(64)})).status).toBe(404)
    expect((await f.call(path+'/delete',{requestId:'delete-candidate'})).status).toBe(404)
    const accepted = await f.call<{error:string}>(path+'/accept',{requestId:'confirmed'})
    expect(accepted.status).toBe(410)
    expect(accepted.json().error).toBe('资料推荐已停用，可从原消息直接保存')
    expect((await f.call(path+'/accept',{requestId:'confirmed'})).status).toBe(410)
    for (const requestId of ['dismiss','dismiss']) {
      const dismissed = await f.call(path+'/dismiss',{requestId})
      expect(dismissed.status).toBe(200)
      expect(dismissed.json()).toEqual({scope,ok:true})
    }
    expect(stored()).toEqual(before)

    // The owner saves the same version from the original message, also while an older client tries to confirm it.
    const [manual,approval] = await Promise.all([f.save(a.ref),f.call(path+'/accept',{requestId:'confirmed-again'})])
    expect(approval.status).toBe(410)
    expect(manual.status).toBe(200)
    expect(manual.json().item).toMatchObject({id,state:'saved',source:a.ref})
    expect(manual.json().item).not.toHaveProperty('reason')
    expect(await f.list()).toMatchObject({saved:1,candidates:0,items:[{id,state:'saved'}]})
    expect((await f.call<{item:MaterialDetail}>(path)).json().item.body).toBe(original)
    expect(f.read().historyItems().map(item => item.id)).toEqual([id])
    expect((await f.call(path+'/attach',{target:{workspaceId:a.work.id,sessionId:a.session.id},version:manual.json().item.version})).status).toBe(200)

    const privateRef:MaterialSource = {kind:'liaison',sessionId:'liaison-current',traceId:'initial',messageId:'33'}
    const privateItem = (await f.save(privateRef)).json().item
    const attach = '/library/'+encodeURIComponent(privateItem.id)+'/attach'
    expect((await f.call(attach,{target:{workspaceId:a.work.id,sessionId:a.session.id},version:privateItem.version})).status).toBe(404)
    expect((await f.call(attach,{target:{sessionId:'liaison-current'},version:privateItem.version})).status).toBe(200)
    expect((await f.list('?workspaceId=')).saved).toBe(1)
    expect((await f.call(path+'/delete',{requestId:'delete-saved'})).status).toBe(200)
    expect(await f.list('?workspaceId='+a.work.id)).toMatchObject({saved:0,items:[]})
  })

  it('资料推荐只采纳当前批次中确实出现的原句', async () => {
    const runtime: Llm = {listProviders:() => [],listModels:async () => [],resolveModelInfo:async () => ({}),async *stream() {
      yield {type:'text-delta',text:JSON.stringify([
        {id:'a',title:'可留存',excerpt:'原句',reason:'可供重查',tags:['API','ＡＰＩ','复盘']},
        {id:'b',title:'伪造',excerpt:'没有出现',reason:'这不应该通过',tags:['伪造']},
      ])}
    }}
    const propose = llmMaterialProposals(() => runtime, () => ({provider:'fixture',model:'proposer'}))
    expect(await propose([
      {id:'a',kind:'message',title:'甲的结论',author:'甲',text:'这是原句中的一部分。'},
      {id:'b',kind:'document',title:'乙的文件',author:'乙',text:'另一个句子。'},
    ],new AbortController().signal)).toEqual([{id:'a',title:'可留存',excerpt:'原句',reason:'可供重查',tags:['API','复盘']}])
  })

  it('短交付文档也由模型筛选，空结果与模型故障都不会生成推荐', async () => {
    const f = fixture(), a = await f.workspace()
    const document: V2Attachment = {id:'one-off',label:'临时核对.md',format:'markdown',content:'# 临时检查\n\n值为 3。'}
    const version = fileVersion(document)
    f.documents.set(document.id,document)
    f.messages.get(a.session.id)![0]!.attachments = [{id:document.id,label:document.label,version}]
    const ref = {...a.ref,kind:'document' as const,attachmentId:document.id,version}
    f.propose.mockRejectedValueOnce(Error('模型暂不可用')).mockResolvedValueOnce([])
    vi.useFakeTimers()
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        f.read().observe([ref])
        await vi.advanceTimersByTimeAsync(500)
        expect(f.propose).toHaveBeenCalledTimes(attempt)
        expect(f.propose.mock.lastCall?.[0]).toMatchObject([{kind:'document',text:document.content}])
        expect((await f.list()).candidates).toBe(0)
      }
      f.restart()
      f.read().observe([ref])
      await vi.advanceTimersByTimeAsync(500)
      expect(f.propose).toHaveBeenCalledTimes(2)
    } finally {vi.useRealTimers()}
  })

  it('升级后旧规则推荐撤出索引，交回模型复筛的结果也不再写成推荐', async () => {
    const f = fixture(), a = await f.workspace(), b = await f.workspace()
    const saved = (await f.save(b.ref)).json().item
    const id = await f.legacyCandidate(a.ref)
    const data = JSON.parse(readFileSync(f.indexFile,'utf8'))
    delete data.rows[id].tags
    data.rows[id].reason = '这份文档在对话中正式交付，可以按原版继续使用。'
    writeFileSync(f.indexFile,JSON.stringify(data))
    f.restart()
    expect(await f.list()).toMatchObject({candidates:0,saved:1,items:[{id:saved.id}]})
    await vi.waitFor(() => expect(f.propose).toHaveBeenCalledOnce(),{timeout:2200})
    await vi.waitFor(() => expect(JSON.parse(readFileSync(f.indexFile,'utf8')).seen[id]).toBe('reviewed'),{timeout:2200})
    expect(Object.values(JSON.parse(readFileSync(f.indexFile,'utf8')).rows).map(row => (row as MaterialItem).state)).toEqual(['saved'])
    expect((await f.list()).candidates).toBe(0)
  })

  it('手动保存立即完成，后台补标签，迟到的模型结果尊重手动清空', async () => {
    const f = fixture(true), a = await f.workspace(), b = await f.workspace('另一个访谈')
    const delayed = Promise.withResolvers<{id:string;tags:string[]}[]>()
    f.tag.mockImplementationOnce(() => delayed.promise)
    const saved = (await f.save(a.ref)).json().item
    expect(saved.tags).toBeUndefined()
    await vi.waitFor(() => expect(f.tag).toHaveBeenCalledOnce())
    const path = '/library/' + encodeURIComponent(saved.id)
    const edit = await f.call<{item:MaterialItem}>(path+'/metadata',{requestId:'keep-empty',title:'我的报表口径',tags:[]})
    expect(edit.json().item).toMatchObject({title:'我的报表口径',tags:[],version:saved.version})
    delayed.resolve([{id:saved.id,tags:['迟到标签']}])
    const second = (await f.save(b.ref)).json().item
    await vi.waitFor(async () => expect((await f.list()).items.find(row => row.id === second.id)?.tags).toEqual(['报表']),{timeout:2500})
    f.restart()
    const detail = (await f.call<{item:MaterialDetail}>(path)).json().item
    expect(detail).toMatchObject({title:'我的报表口径',tags:[],body:original,version:saved.version,source:saved.source})
  })

  it('重启后已有的无标签资料会补齐标签', async () => {
    const f = fixture(true), {ref} = await f.workspace()
    const saved = (await f.save(ref)).json().item
    f.restart()
    expect(f.tag).not.toHaveBeenCalled()
    await vi.waitFor(async () => expect((await f.list()).items[0]).toMatchObject({id:saved.id,tags:['报表']}),{timeout:2200})
  })

  it('按标题、标签和正文搜索，与工作区和来源交叉筛选后再分页', async () => {
    const f = fixture(), a = await f.workspace(), b = await f.workspace('另一工作区')
    const first = f.messages.get(a.session.id)![0]!
    first.text += '\n' + '正文填充'.repeat(100) + '\n核对标记 ALPHA-064'
    const [saved, other] = (await Promise.all([f.save(a.ref),f.save(b.ref)])).map(result => result.json().item)
    const path = '/library/' + encodeURIComponent(saved!.id) + '/metadata'
    const metadata = {requestId:'rename-a',title:'周报验收规范',tags:['规范','API','ａｐｉ']}
    expect((await f.call(path,metadata,{owner:false})).status).toBe(403)
    expect((await f.call(path,metadata,{brain:'other-brain'})).status).toBe(409)
    expect((await f.call(path,{...metadata,title:'  '})).status).toBe(400)
    expect((await f.call<{item:MaterialItem}>(path,metadata)).json().item)
      .toMatchObject({id:saved!.id,version:saved!.version,title:'周报验收规范',tags:['规范','API']})
    expect((await f.call(path,metadata)).status).toBe(200)
    expect((await f.call(path,{...metadata,title:'不同修改'})).status).toBe(409)
    expect((await f.call('/library/'+encodeURIComponent(other!.id)+'/metadata',{requestId:'rename-b',title:'另一份规范',tags:['规范']})).status).toBe(200)
    const filtered = (query: Record<string,string>) => f.list('?'+new URLSearchParams({state:'saved',...query}))
    expect(await filtered({tag:'规范',limit:'1'})).toMatchObject({saved:2,nextOffset:1})
    expect(await filtered({workspaceId:a.work.id,sourceKind:'message',q:'周报 alpha-064 api',tag:'api'}))
      .toMatchObject({saved:1,items:[{id:saved!.id}],filters:{workspaces:expect.arrayContaining([{id:a.work.id,name:a.work.name,color:a.work.color}]),tags:expect.arrayContaining(['API'])}})
    expect(await filtered({q:'ALPHA-064',sourceKind:'document'})).toMatchObject({saved:0,items:[]})
    expect(await filtered({q:'ALPHA-064',workspaceId:b.work.id})).toMatchObject({saved:0,items:[]})
  })

  it('在资料筛选显示当前归属颜色，改色后原资料和私聊选项保持原样', async () => {
    const f = fixture(), scoped = await f.workspace()
    await f.workspace('没有资料的工作区')
    const privateRef:MaterialSource = {kind:'liaison',sessionId:'liaison-current',traceId:'initial',messageId:'33'}
    expect((await f.save(scoped.ref)).status).toBe(200)
    expect((await f.save(privateRef)).status).toBe(200)
    const privateFacet = {id:'',name:'接口人私聊'}
    const previous = await f.list('?state=saved')
    expect(previous.filters?.workspaces).toEqual([privateFacet,{id:scoped.work.id,name:scoped.work.name,color:'indigo'}])

    const edit = {requestId:'edit-library-workspace',name:'访谈新名称',color:'olive',expected:{name:scoped.work.name,color:scoped.work.color}}
    expect((await f.call('/workspaces/' + scoped.work.id + '/edit',edit)).status).toBe(200)
    const current = await f.list('?state=saved')
    expect(current.filters?.workspaces).toEqual([privateFacet,{id:scoped.work.id,name:edit.name,color:edit.color}])
    expect(current.items).toEqual(previous.items)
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
