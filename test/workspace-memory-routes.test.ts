/** 记忆页接口（子任务 ③）：只给主人；凭据只由路由签发；七种操作、幂等、版本、越界与原话核对。合成数据（虚构字帖）。 */
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryOwnerSource } from '../src/core/personal-memory.ts'
import { workspaceMemoryRoutes } from '../src/dsh/workspace-memory-routes.ts'
import { ARCHIVED, DEV, HEALTH, cleanup, memoryDirectory as directory, codexEngineer, daoyi, fakeModel, holdingFacts, liaison, openMemory, randomBook, retriever, tempRoot } from './personal-memory-fixtures.ts'

const dirs: string[] = []
afterEach(() => cleanup(dirs))
const SCOPE = 'brain-memory'

const said = (book: string, patch: Partial<MemoryOwnerSource> = {}): MemoryOwnerSource => ({sourceId: `liaison:${book}`, revision: 'r1',
  channel: 'liaison', workspaceId: HEALTH, text: `我有一本${book}字帖，最近搁置了。`, at: '2026-12-03T07:00:00Z', ...patch})

async function setup() {
  const [health, loose] = [randomBook(), randomBook()]
  const originals = new Map([[`liaison:${health}`, said(health).text], [`liaison:${loose}`, said(loose).text]])
  const {model} = fakeModel({extract: input => {
    const book = [health, loose].find(name => input.text.includes(name))
    return {noRecord: false, facts: book ? holdingFacts(input.text, book) : []}
  }})
  const memory = openMemory(tempRoot(dirs), model, {readOriginal: source => {
    const text = originals.get(source.sourceId)
    return text === undefined ? undefined : {current: true, text}
  }})
  memory.recordOwnerSource(said(health))
  memory.recordOwnerSource(said(loose, {workspaceId: undefined}))
  memory.resume(); await memory.drain(); memory.pause()
  const route = workspaceMemoryRoutes({scope: SCOPE, memory, directory})
  const replies: {status: number; body: Record<string, unknown>}[] = []
  const res = {writeHead: (status: number) => { replies.push({status, body: {}}) }, end: (text: string) => { replies.at(-1)!.body = JSON.parse(text) }} as never
  const call = async (method: string, path: string, body: Record<string, unknown> = {}, owner = true) => {
    const url = new URL('http://x/chief/api' + path)
    await route({method, path, url, seg: url.pathname.split('/').slice(3).filter(Boolean), via: 'dsh', body, owner}, res)
    return replies.at(-1)!.body as Record<string, any>
  }
  const list = (workspace = 'all') => call('GET', `/v2/memory?scope=${SCOPE}&workspace=${workspace}`)
  const post = (body: Record<string, unknown>) => call('POST', `/v2/memory?scope=${SCOPE}`, {scope: SCOPE, ...body})
  const find = async (book: string, kind = 'self') => ((await list()).items as any[]).find(item => item.text.includes(book) && item.kind === kind)
  return {memory, route, call, list, post, find, health, loose, originals}
}

describe('记忆页接口：身份、范围和读取', () => {
  it('非主人 403，scope 不一致 409；列表按区和“私聊”筛选，带谁能用、名册和来源，不含原话正文', async () => {
    const h = await setup()
    try {
      await expect(h.call('GET', `/v2/memory?scope=${SCOPE}`, {}, false)).rejects.toMatchObject({status: 403})
      await expect(h.call('GET', '/v2/memory?scope=other')).rejects.toMatchObject({status: 409})
      await expect(h.call('POST', `/v2/memory?scope=${SCOPE}`, {scope: 'other', requestId: 'x', action: 'forget'})).rejects.toMatchObject({status: 409})
      const all = await h.list()
      expect(all.scope).toBe(SCOPE)
      expect(all.items).toHaveLength(4)
      expect(all.members.map((member: {name: string}) => member.name)).toEqual(['道医', '检索官', '工程师', '写手', '规划师'])
      const health = (await h.list(HEALTH)).items as any[]
      expect(health.every(item => item.workspaceId === HEALTH && item.readersLabel === '接口人和「健康区」的 DSH 成员能用')).toBe(true)
      const privateItems = (await h.list('private')).items as any[]
      expect(privateItems).toHaveLength(2)
      expect(privateItems[0]).toMatchObject({workspaceName: '私聊', readersLabel: '接口人能用'})
      expect(JSON.stringify(all.items)).not.toContain('最近搁置了。')
      expect(all.items[0].sources[0]).toMatchObject({channel: 'liaison'})
    } finally { h.memory.close() }
  })

  it('原话：核对还在才返回引文；改稿或删除后 404“原话已不在”；越界 ID 404', async () => {
    const h = await setup()
    try {
      const fact = await h.find(h.health)
      const source = await h.call('GET', `/v2/memory/${fact.factId}/source?scope=${SCOPE}`)
      expect(source.originals[0]).toMatchObject({quote: `我有一本${h.health}字帖`, text: said(h.health).text})
      await expect(h.call('GET', `/v2/memory/mem_nobody/source?scope=${SCOPE}`)).rejects.toMatchObject({status: 404})
      h.memory.supersedeOwnerSource(`liaison:${h.health}`)
      await expect(h.call('GET', `/v2/memory/${fact.factId}/source?scope=${SCOPE}`)).rejects.toMatchObject({status: 404, message: '原话已不在'})
    } finally { h.memory.close() }
  })

  it('记忆库打不开时 503，并说明已保存的不受影响', async () => {
    const h = await setup()
    try {
      const down = workspaceMemoryRoutes({scope: SCOPE, directory, memory: {...h.memory, diagnostics: () => ({...h.memory.diagnostics(), available: false})}})
      const url = new URL(`http://x/chief/api/v2/memory?scope=${SCOPE}`)
      await expect(down({method: 'GET', path: url.pathname, url, seg: ['v2', 'memory'], via: 'dsh', body: {}, owner: true}, {} as never))
        .rejects.toMatchObject({status: 503, message: expect.stringContaining('已保存的不受影响')})
    } finally { h.memory.close() }
  })
})

describe('记忆页接口：七种操作', () => {
  it('记住、更正、忘记、重新记住、收窄、撤销、归区各成功一次；下一轮读者立即按新状态', async () => {
    const h = await setup()
    try {
      const remembered = await h.post({requestId: 'r1', action: 'remember', text: `主人周末练${h.health}`, workspaceId: HEALTH})
      expect(remembered.receipt).toMatchObject({action: 'remember', revision: 1})
      expect(remembered.item).toMatchObject({workspaceId: HEALTH})
      const factId = remembered.receipt.factId

      const corrected = await h.post({requestId: 'r2', action: 'correct', factId, expectedRevision: 1, text: `主人只在周日练${h.health}`})
      expect(corrected.receipt).toMatchObject({factId, revision: 2})
      expect(corrected.item.text).toContain('周日')

      const listed = await h.list()
      const restricted = await h.post({requestId: 'r3', action: 'restrict', factId, expectedRevision: 2, expectedEpoch: listed.epoch, exclude: ['staff:retriever']})
      expect(restricted.item.readersLabel).toBe('接口人和「健康区」的 DSH 成员能用（不含检索官）')
      const ref = [{factId, revision: 2}]
      expect(h.memory.usable(ref, retriever)).toBe(false)
      expect(h.memory.usable(ref, daoyi)).toBe(true)
      expect(h.memory.usable(ref, liaison)).toBe(true)

      const widened = await h.post({requestId: 'r4', action: 'unrestrict', factId, expectedRevision: 2, expectedEpoch: restricted.epoch, exclude: ['staff:retriever']})
      expect(widened.item.limit).toBeUndefined()
      expect(h.memory.usable(ref, retriever)).toBe(true)

      const loose = await h.find(h.loose)
      expect(h.memory.usable([{factId: loose.factId, revision: loose.revision}], daoyi)).toBe(false)
      const assigned = await h.post({requestId: 'r5', action: 'assign_workspace', factId: loose.factId, expectedRevision: loose.revision,
        expectedEpoch: (await h.list()).epoch, workspaceId: HEALTH})
      expect(assigned.item).toMatchObject({workspaceId: HEALTH, workspaceName: '健康区'})
      expect(h.memory.usable([{factId: loose.factId, revision: loose.revision}], daoyi)).toBe(true)

      const forgot = await h.post({requestId: 'r6', action: 'forget', factId, expectedRevision: 2})
      expect(forgot.receipt.fingerprintId).toBeTruthy()
      expect(forgot.item).toBeUndefined()
      expect(h.memory.usable(ref, liaison)).toBe(false)
      const afterForget = await h.list()
      expect(afterForget.forgotten).toHaveLength(1)
      expect(JSON.stringify(afterForget.forgotten)).not.toContain(h.health)

      const again = await h.post({requestId: 'r7', action: 'remember_again', fingerprintId: forgot.receipt.fingerprintId})
      expect(again.receipt).toMatchObject({action: 'remember_again'})
      expect((await h.list()).forgotten).toHaveLength(0)
    } finally { h.memory.close() }
  })
})

describe('记忆页接口：冲突、越界与授权', () => {
  it('同号重放只给回执和当前可见字段，同号不同内容 409；版本过时 409；越界 404', async () => {
    const h = await setup()
    try {
      const fact = await h.find(h.health)
      const first = await h.post({requestId: 'same', action: 'correct', factId: fact.factId, expectedRevision: fact.revision, text: `主人有一本${h.health}行书字帖`})
      const replay = await h.post({requestId: 'same', action: 'correct', factId: fact.factId, expectedRevision: fact.revision, text: `主人有一本${h.health}行书字帖`})
      expect(replay.receipt).toMatchObject({replayed: true, factId: first.receipt.factId, revision: first.receipt.revision})
      await expect(h.post({requestId: 'same', action: 'correct', factId: fact.factId, expectedRevision: fact.revision, text: '别的内容'}))
        .rejects.toMatchObject({status: 409})
      // 两次并发更正：只有一次成功。
      const results = await Promise.allSettled([
        h.post({requestId: 'race-a', action: 'correct', factId: fact.factId, expectedRevision: 2, text: `甲${h.health}`}),
        h.post({requestId: 'race-b', action: 'correct', factId: fact.factId, expectedRevision: 2, text: `乙${h.health}`}),
      ])
      expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1)
      expect(results.find(row => row.status === 'rejected')).toMatchObject({reason: {status: 409}})
      await expect(h.post({requestId: 'stale', action: 'forget', factId: fact.factId, expectedRevision: 1})).rejects.toMatchObject({status: 409})
      await expect(h.post({requestId: 'nobody', action: 'forget', factId: 'mem_nobody', expectedRevision: 1})).rejects.toMatchObject({status: 404})

      // 忘记以后再重放最早的更正：只有回执，不返回正文。
      const latest = await h.find(h.health)
      await h.post({requestId: 'gone', action: 'forget', factId: latest.factId, expectedRevision: latest.revision})
      const ghost = await h.post({requestId: 'same', action: 'correct', factId: fact.factId, expectedRevision: fact.revision, text: `主人有一本${h.health}行书字帖`})
      expect(ghost.receipt.replayed).toBe(true)
      expect(ghost.item).toBeUndefined()
      expect(JSON.stringify(ghost)).not.toContain(h.health)
    } finally { h.memory.close() }
  })

  it('收窄实际在放宽 400；已有区再归区 409；归到已归档的区 409；给 Codex / Claude Code 撤销排除 400；不在名册的成员 400', async () => {
    const h = await setup()
    try {
      const fact = await h.find(h.health)
      let epoch = (await h.list()).epoch
      const narrowed = await h.post({requestId: 'n1', action: 'restrict', factId: fact.factId, expectedRevision: fact.revision, expectedEpoch: epoch, only: ['liaison']})
      expect(narrowed.item.readersLabel).toBe('只有接口人能用')
      expect(h.memory.usable([{factId: fact.factId, revision: fact.revision}], daoyi)).toBe(false)
      epoch = narrowed.epoch
      await expect(h.post({requestId: 'n2', action: 'restrict', factId: fact.factId, expectedRevision: fact.revision, expectedEpoch: epoch,
        only: ['liaison', 'staff:daoyi']})).rejects.toMatchObject({status: 400})
      await expect(h.post({requestId: 'n3', action: 'assign_workspace', factId: fact.factId, expectedRevision: fact.revision, expectedEpoch: epoch,
        workspaceId: DEV})).rejects.toMatchObject({status: 409})
      const loose = await h.find(h.loose)
      await expect(h.post({requestId: 'n4', action: 'assign_workspace', factId: loose.factId, expectedRevision: loose.revision, expectedEpoch: epoch,
        workspaceId: ARCHIVED})).rejects.toMatchObject({status: 409})
      await expect(h.post({requestId: 'n5', action: 'assign_workspace', factId: loose.factId, expectedRevision: loose.revision, expectedEpoch: epoch,
        workspaceId: 'ws-nowhere'})).rejects.toMatchObject({status: 404})
      await expect(h.post({requestId: 'n6', action: 'unrestrict', factId: fact.factId, expectedRevision: fact.revision, expectedEpoch: epoch,
        exclude: ['staff:engineer']})).rejects.toMatchObject({status: 400, message: expect.stringContaining('不使用个人私事')})
      await expect(h.post({requestId: 'n7', action: 'unrestrict', factId: fact.factId, expectedRevision: fact.revision, expectedEpoch: epoch,
        exclude: ['staff:claude-writer']})).rejects.toMatchObject({status: 400})
      await expect(h.post({requestId: 'n8', action: 'restrict', factId: fact.factId, expectedRevision: fact.revision, expectedEpoch: epoch,
        exclude: ['staff:stranger']})).rejects.toMatchObject({status: 400})
      // 过期代次：409。
      await expect(h.post({requestId: 'n9', action: 'unrestrict', factId: fact.factId, expectedRevision: fact.revision, expectedEpoch: epoch - 1,
        clearOnly: true})).rejects.toMatchObject({status: 409})
      const cleared = await h.post({requestId: 'n10', action: 'unrestrict', factId: fact.factId, expectedRevision: fact.revision, expectedEpoch: epoch, clearOnly: true})
      expect(cleared.item.limit).toBeUndefined()
      expect(h.memory.usable([{factId: fact.factId, revision: fact.revision}], daoyi)).toBe(true)
      expect(h.memory.usable([{factId: fact.factId, revision: fact.revision}], codexEngineer)).toBe(false)
    } finally { h.memory.close() }
  })

  it('请求体里的授权一律不认；字段缺失或超长 400；无效请求号 400', async () => {
    const h = await setup()
    try {
      const fact = await h.find(h.health)
      await expect(h.post({requestId: 'a1', action: 'forget', factId: fact.factId, expectedRevision: fact.revision,
        authority: {kind: 'owner-page', proof: h.memory.pageProof('forget', 'page:a1')}})).rejects.toMatchObject({status: 400})
      await expect(h.post({requestId: 'a2', action: 'remember', text: '字'.repeat(501)})).rejects.toMatchObject({status: 400})
      await expect(h.post({requestId: 'a3', action: 'remember', text: ''})).rejects.toMatchObject({status: 400})
      await expect(h.post({requestId: 'a4', action: 'restrict', factId: fact.factId, expectedRevision: fact.revision})).rejects.toMatchObject({status: 400})
      await expect(h.post({requestId: 'bad id!', action: 'remember', text: '主人喜欢喝茶'})).rejects.toMatchObject({status: 400})
      await expect(h.post({requestId: 'a5', action: 'launch'})).rejects.toMatchObject({status: 400})
      // 伪造的页面凭据（模型或客户端自造）在服务层同样不认。
      const forged = h.memory.forget({requestId: 'forged', factId: fact.factId, expectedRevision: fact.revision, authority: {kind: 'owner-page', proof: 'forged.proof'}})
      expect(forged).toMatchObject({ok: false, status: 409})
    } finally { h.memory.close() }
  })
})
