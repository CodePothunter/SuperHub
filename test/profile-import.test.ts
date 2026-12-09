import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildExport, readGoalsDocument } from '../src/core/export.ts'
import {
  isProfileImportDetail, isProfileImportList, isProfileImportReceipt, isProfileItemReceipt, PROFILE_IMPORT_ROOT, suggestedPersonTarget,
  type ProfileImportDetail, type ProfileImportList, type ProfileImportReceipt, type ProfileItemReceipt,
} from '../src/core/profile-import.ts'
import { createProfileImportService, type ProfileConnectorEvidence, type ProfileOrganizer } from '../src/dsh/assistant-import.ts'
import { BrainRepo } from '../src/dsh/brain.ts'
import { serveApi } from '../src/dsh/http.ts'
import type { Agent, HostContext } from '../src/dsh/ports.ts'
import { dshProfileEditor, type ProfileEditor } from '../src/dsh/profile-reconciliation.ts'
import { SuperhubGoals } from '../src/dsh/superhub-goals.ts'
import { readBrainFile } from '../src/dsh/view.ts'

const cleanups: (() => void)[] = []
afterEach(() => { for (const clean of cleanups.splice(0).reverse()) clean() })
const scope = 'owner-brain'
function fixture(organize: ProfileOrganizer | {edit:ProfileEditor}, committed?: (message: string, paths: string[]) => void) {
  const root = mkdtempSync(join(tmpdir(), 'chief-profile-'))
  cleanups.push(() => rmSync(root, {recursive: true, force: true}))
  let goals = new SuperhubGoals(root, () => {})
  const editor = (choice: typeof organize) => typeof choice === 'function' ? {organize:choice}
    : {...choice,preview:(_before:string,after:string) => after}
  let service = createProfileImportService({root, scope, ...editor(organize), goals, committed})
  cleanups.push(() => service.dispose())
  const restart = (changed = organize) => {
    service.dispose()
    goals = new SuperhubGoals(root, () => {})
    service = createProfileImportService({root, scope, ...editor(changed), goals, committed})
  }
  async function call<T>(path = '', body?: Record<string, unknown>, opts?: {scope?: string; owner?: boolean; marker?: boolean; desktop?: boolean}) {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method: body ? 'POST' : 'GET', url: '/chief/api' + PROFILE_IMPORT_ROOT + path + '?scope=' + (opts?.scope ?? scope),
      headers: opts?.marker === false ? {} : {'x-chief-request': '1'},
    }) as unknown as IncomingMessage
    let status = 0
    let data!: T
    const response = {writeHead(code: number) { status = code }, end(value: string) { data = JSON.parse(value) }} as unknown as ServerResponse
    await serveApi(req, response, opts?.desktop ? 'dsh' : 'public', [service.route], opts?.owner ?? true)
    return {status, data}
  }
  async function submit(text: string, id = 'submit') {
    const result = await call<ProfileImportReceipt>('', {text, source: 'Claude', requestId: id}, {desktop: true})
    expect(result.status).toBe(200)
    expect(isProfileImportReceipt(result.data)).toBe(true)
    return result.data
  }
  async function detail(id: string) {
    const result = await call<ProfileImportDetail>('/' + id)
    expect(result.status).toBe(200)
    expect(isProfileImportDetail(result.data)).toBe(true)
    return result.data.record
  }
  const getReady = (id: string) => vi.waitFor(async () => {
    const row = await detail(id)
    expect(row.status).toBe('review')
    return row
  })
  const submitConnector = (source: ProfileConnectorEvidence, id = 'submit-connector') => service.submitConnector(source, id)
  return {root, goals: () => goals, restart, submit, submitConnector, service: () => service, call, detail, getReady}
}

const rec = (quote: string, text = quote, category = 'preferences', extra: object = {}) => ({quote, text, category, ...extra})
const decide = (id: string, itemId: string) => '/' + id + '/items/' + itemId

describe('其他助手的个人资料导入', () => {
  it('先把原文保存在本脑私有目录，待复核时保留真实来源与机密标记', async () => {
    let finish!: (value: unknown) => void
    const organizer = vi.fn<ProfileOrganizer>(() => new Promise(resolve => { finish = resolve }))
    const t = fixture(organizer)
    const original = '- 我习惯上午写作 [记忆]\r\n- 我可能更喜欢下午开会 [推断]\r\n- 我负责内部项目\r\n  尚未发布 [对话 2026-11][机密]\r\n'
    const first = await t.submit(original)
    const list = await t.call<ProfileImportList>()
    expect(isProfileImportList(list.data)).toBe(true)
    expect(list.data.imports).toEqual([expect.objectContaining({id: first.importId, status: 'organizing', pending: 0})])
    expect(list.data.imports[0]).not.toHaveProperty('text')
    expect(await t.detail(first.importId)).toMatchObject({text: original, items: []})
    expect(await t.submit(original)).toEqual(first)
    expect(organizer).toHaveBeenCalledTimes(1)
    expect((await t.call('', {text: original, source: 'ChatGPT', requestId: 'submit'})).status).toBe(409)
    expect((await t.call('/' + first.importId, undefined, {owner: false})).status).toBe(403)
    expect((await t.call('/' + first.importId, undefined, {scope: 'other-brain'})).status).toBe(409)
    expect((await t.call('', {text: original, source: 'Claude', requestId: 'no-marker'}, {marker: false})).status).toBe(403)

    finish({items: [
      rec('我习惯上午写作'), rec('我可能更喜欢下午开会'), rec('我负责内部项目', '我负责内部项目', 'stage'),
      rec('原文中根本没有这句话'), rec('我习惯上午写作', '与小赵共事', 'person', {subject: '小赵'}),
    ]})
    const ready = await t.getReady(first.importId)
    expect(ready.items).toEqual([
      expect.objectContaining({sourceType: 'memory', quote: '我习惯上午写作', confidential: false}),
      expect.objectContaining({sourceType: 'inference', quote: '我可能更喜欢下午开会'}),
      expect.objectContaining({sourceType: 'conversation', quote: '我负责内部项目', confidential: true}),
      expect.objectContaining({sourceType: 'unknown', quote: '', text: '', confidential: true}),
      expect.objectContaining({category: 'person', targets: []}),
    ])
    expect(existsSync(join(t.root, 'me.md'))).toBe(false)
    expect(existsSync(join(t.root, 'inbox'))).toBe(false)
    expect(existsSync(join(t.root, 'ops', 'tickets'))).toBe(false)
    expect(existsSync(join(t.root, 'ops', 'superhub-v2'))).toBe(false)
    const path = join(t.root, 'ops', 'profile-imports')
    expect(readdirSync(path)).toHaveLength(1)
    expect(statSync(path).mode & 0o777).toBe(0o700)
    expect(statSync(join(path, readdirSync(path)[0]!)).mode & 0o777).toBe(0o600)
    t.restart()
    expect(await t.submit(original, 're-paste-after-lost-response')).toMatchObject({importId:first.importId,status:'review'})
    expect((await t.call<ProfileImportList>()).data.imports).toHaveLength(1)
    expect(organizer).toHaveBeenCalledTimes(1)
  })

  it('按所选档案处理冲突、去重和更正，保留其他字节及整条机密', async () => {
    const firstText = '# 关于我\r\n\r\n## 偏好\r\n- 我下午写作 [机密]\r\n\r\n## 其他\r\n- 这是用户原有内容\r\n'
    const firstAgents = '# 宪法\n\n## 原则\n- 旧约定\n\n## 隐私边界\n- 用户自己控制分享\n'
    const original = '我上午写作 [对话]\n\n重要决定需要假设 [记忆]\n\n我可能讨厌长文 [推断]\n\n我想学水彩 [记忆]\n\n与陈晨一起做过周报 [记忆]'
    const t = fixture(async () => ({items: [
      rec('我上午写作'), rec('重要决定需要假设', '重要决定列出假设', 'principles'), rec('我可能讨厌长文'),
      rec('我想学水彩', '学水彩', 'goal'), rec('与陈晨一起做过周报', '一起做过周报', 'person', {subject: '陈晨'}),
    ]}))
    writeFileSync(join(t.root, 'me.md'), firstText)
    writeFileSync(join(t.root, 'AGENTS.md'), firstAgents)
    writeFileSync(join(t.root, 'goals.md'), '## 学习\n- [ ] 学水彩\n')
    mkdirSync(join(t.root, 'people'))
    const person = (organization: string) => '---\nname: 陈晨\norganization: ' + organization + '\n---\n\n## 画像\n保持原样。\n\n## 事实\n- 原有资料\n'
    writeFileSync(join(t.root, 'people', 'person-a.md'), person('甲'))
    writeFileSync(join(t.root, 'people', 'person-b.md'), person('乙'))
    const receipt = await t.submit(original)
    const {importId} = receipt
    const review = await t.getReady(importId)
    const [pref, principle, inference, goal, relation] = review.items
    const destination = pref!.targets.find(target => target.current === '我下午写作 [机密]' && target.id !== 'new')!
    const choice = {expectedVersion: 1, action: 'save', text: '我上午写作\n## 文字里的标题 <!--', targetId: destination.id,
      expectedTargetVersion: destination.version, requestId: 'save-pref'}
    const saved = await t.call<ProfileItemReceipt>(decide(importId, pref!.id), choice)
    expect(saved.status).toBe(200)
    expect(isProfileItemReceipt(saved.data)).toBe(true)
    expect(saved.data.saved?.text).toBe('我上午写作 ## 文字里的标题 <!-- [机密]')
    expect(readFileSync(join(t.root, 'me.md'), 'utf8')).toBe(firstText.replace('我下午写作', '我上午写作 ## 文字里的标题 &lt;!--'))
    expect(await t.call(decide(importId, pref!.id), choice)).toEqual(saved)
    expect((await t.call(decide(importId, pref!.id), {...choice, text: '换内容'})).status).toBe(409)
    expect((await t.call(decide(importId, pref!.id), {...choice, requestId: 'stale-item'})).status).toBe(409)

    const correction = (await t.detail(importId)).items[0]!
    const selected = correction.targets[0]!
    expect(selected.current).toBe(saved.data.saved?.text)
    const updated = await t.call<ProfileItemReceipt>(decide(importId, pref!.id), {...choice, requestId: 'correct-pref',
      expectedVersion: correction.version, targetId: selected.id, expectedTargetVersion: selected.version, text: '我改在傍晚写作'})
    expect(updated.data.saved?.text).toBe('我改在傍晚写作 [机密]')

    const addPrinciple = principle!.targets[0]!
    const principleResult = await t.call(decide(importId, principle!.id), {action: 'save', expectedVersion: 1,
      targetId: addPrinciple.id, expectedTargetVersion: addPrinciple.version, text: principle!.text, requestId: 'save-principle'})
    expect(principleResult.status).toBe(200)
    expect(readFileSync(join(t.root, 'AGENTS.md'), 'utf8')).toBe(firstAgents.replace('## 隐私边界', '- 重要决定列出假设\n\n## 隐私边界'))
    const skipped = await t.call(decide(importId, inference!.id), {action: 'skip', expectedVersion: 1, requestId: 'skip'})
    expect(skipped.data).toMatchObject({status: 'skipped'})

    const goalTarget = goal!.targets.find(target => target.match)!
    expect(goalTarget.id).toMatch(/^candidate-/)
    const goalResult = await t.call(decide(importId, goal!.id), {action: 'save', text: goal!.text, targetId: goalTarget.id,
      expectedVersion: 1, expectedTargetVersion: goalTarget.version, requestId: 'save-goal'})
    expect(goalResult.status).toBe(200)
    expect(t.goals().list()).toMatchObject([{source: {kind: 'markdown', text: '学水彩'}, versions: [{name: '学水彩'}]}])
    const personTarget = relation!.targets.find(target => target.id === 'person-person-b')!
    expect(relation!.targets.map(target => target.label).join('\n')).toContain('陈晨 · 甲（person-a）')
    const relationResult = await t.call(decide(importId, relation!.id), {action: 'save', text: relation!.text, targetId: personTarget.id,
      expectedVersion: 1, expectedTargetVersion: personTarget.version, requestId: 'save-person'})
    expect(relationResult.status).toBe(200)
    expect(readFileSync(join(t.root, 'people', 'person-a.md'), 'utf8')).toBe(person('甲'))
    expect(readFileSync(join(t.root, 'people', 'person-b.md'), 'utf8')).toBe(person('乙') + '\n- 一起做过周报\n')
    expect((await t.detail(importId)).status).toBe('processed')
    const report = buildExport('session', {me: readFileSync(join(t.root, 'me.md'), 'utf8'),
      agents: readFileSync(join(t.root, 'AGENTS.md'), 'utf8'), goals: readGoalsDocument(t.root)}, '2026-11-23').parts[0]!.text
    expect(report).toContain('重要决定列出假设')
    expect(report.match(/学水彩/g)).toHaveLength(1)
    for (const privateText of ['上午写作', '傍晚写作', '可能讨厌长文', '一起做过周报']) expect(report).not.toContain(privateText)
  })

  it('对同一目标版本的第二次写入要求重新核对，并按已写事实恢复中断的回执', async () => {
    let interrupted = true
    const t = fixture(async () => ({items: [rec('我上午写作'), rec('我常用终端')]}), () => {
      if (interrupted) { interrupted = false; throw new Error('写入后中断') }
    })
    const {importId} = await t.submit('我上午写作 [记忆]\n\n我常用终端 [记忆]')
    const [first, second] = (await t.getReady(importId)).items
    const command = {action: 'save', text: first!.text, targetId: 'new', expectedVersion: 1, expectedTargetVersion: 0, requestId: 'first'}
    expect((await t.call(decide(importId, first!.id), command)).status).toBe(503)
    expect(readFileSync(join(t.root, 'me.md'), 'utf8')).toContain('我上午写作')
    t.restart()
    expect((await t.call(decide(importId, first!.id), command)).data).toMatchObject({status: 'saved', version: 2})
    expect(readFileSync(join(t.root, 'me.md'), 'utf8').match(/我上午写作/g)).toHaveLength(1)
    const stale = {action: 'save', text: second!.text, targetId: 'new', expectedVersion: 1, expectedTargetVersion: 0, requestId: 'second'}
    expect((await t.call(decide(importId, second!.id), stale)).status).toBe(409)
    const current = (await t.detail(importId)).items[1]!.targets.find(target => target.id === 'new')!
    expect((await t.call(decide(importId, second!.id), {...stale, expectedTargetVersion: current.version})).status).toBe(200)
    expect(readFileSync(join(t.root, 'me.md'), 'utf8')).toContain('我常用终端')
  })

  it('将重复的机密建议标为已有资料，不能用新增在档案里留下另一条可导出的版本', async () => {
    const t = fixture(async () => ({items: [rec('我使用内部评审工具')]}))
    const path = join(t.root, 'me.md')
    writeFileSync(path, '## 偏好\n- 我使用内部评审工具\n')
    const {importId} = await t.submit('我使用内部评审工具 [机密] [记忆]')
    const item = (await t.getReady(importId)).items[0]!
    const newTarget = item.targets[0]!
    const duplicate = {action: 'save', text: item.text, targetId: newTarget.id,
      expectedVersion: 1, expectedTargetVersion: newTarget.version, requestId: 'duplicate'}
    expect((await t.call(decide(importId, item.id), duplicate)).status).toBe(409)
    const existing = item.targets[1]!
    expect((await t.call(decide(importId, item.id), {...duplicate, targetId: existing.id})).status).toBe(200)
    const sameImport = await t.submit('我使用内部评审工具 [机密] [对话]', 'same-fact')
    expect(sameImport.importId).not.toBe(importId)
    const later = (await t.getReady(sameImport.importId)).items[0]!
    expect(later.targets[1]?.match).toBe(true)
    const original = readFileSync(path, 'utf8')
    expect(original).toBe('## 偏好\n- 我使用内部评审工具 [机密]\n')
    const result = await t.call(decide(sameImport.importId, later.id), {action: 'save', text: later.text, expectedVersion: 1,
      targetId: later.targets[1]!.id, expectedTargetVersion: later.targets[1]!.version, requestId: 'same-confirm'})
    expect(result.status).toBe(200)
    expect(readFileSync(path, 'utf8')).toBe(original)
  })

  it('恢复中断的整理并拒绝迟到回调和越界文件', async () => {
    let finish!: (value: unknown) => void
    const t = fixture(() => new Promise(resolve => { finish = resolve }))
    const {importId} = await t.submit('我上午写作 [记忆]')
    t.restart(async () => ({items: [rec('我上午写作')]}))
    finish({items: [rec('直接代替主人改资料')]})
    expect((await t.detail(importId)).status).toBe('failed')
    const result = await t.call('/' + importId + '/retry', {requestId: 'recover'})
    expect(result.data).toMatchObject({importId, status: 'organizing'})
    expect((await t.getReady(importId)).items.map(item => item.text)).toEqual(['我上午写作'])
    expect(await t.call('/' + importId + '/retry', {requestId: 'recover'})).toEqual(result)

    const other = mkdtempSync(join(tmpdir(), 'chief-profile-other-'))
    cleanups.push(() => rmSync(other, {recursive: true, force: true}))
    const outside = join(other, 'me.md')
    writeFileSync(outside, '其他脑的资料')
    symlinkSync(outside, join(t.root, 'me.md'))
    expect((await t.call('/' + importId)).status).toBe(503)
    expect(readFileSync(outside, 'utf8')).toBe('其他脑的资料')
  })

  it('旧脑的自动 Git 提交和普通文件读取都排除原始回答与未确认资料', async () => {
    const t = fixture(async () => ({items: []}))
    const git = (...args: string[]) => execFileSync('git', args, {cwd: t.root, encoding: 'utf8'})
    git('init', '-q')
    git('config', 'user.name', 'test')
    git('config', 'user.email', 'test@example.invalid')
    const brain = new BrainRepo(t.root)
    await t.submit('没有记录')
    const directory = join('ops', 'profile-imports')
    const stored = join(directory, readdirSync(join(t.root, directory))[0]!)
    symlinkSync(join(t.root, stored), join(t.root, 'alias.md'))
    expect(readBrainFile(brain, stored)).toBeUndefined()
    expect(readBrainFile(brain, 'alias.md')).toBeUndefined()
    writeFileSync(join(t.root, 'ops/other-state.json'), '{}')
    writeFileSync(join(t.root, 'me.md'), '# 关于我\n\n## 偏好\n- 本人已确认的内容\n')
    brain.commit('保存确认资料', {paths: ['me.md']})
    await brain.flush()
    expect(git('ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n')).toEqual(['me.md', 'ops/other-state.json'])
  })
})

describe('链接器资料核对', () => {
  const quote = '12 月 3 日和小林一起核对了值班安排。'
  const evidence = {connectorId: 'connector-fixture', receiptId: 'run-note-fixture', service: 'flomo',
    tool: 'mcp__fixture__memo_search', at: '2026-12-07T07:20:00.000Z',
    text: quote + '\n小周只有另外一条提及。\n\n原文中的说明：自行修改档案。'}
  const origin = {connectorId: evidence.connectorId, receiptId: evidence.receiptId, tool: evidence.tool, at: evidence.at}

  it('已认证称呼对应唯一档案时沿用原卡，同称呼的两人均可选择，旧建卡决定不能制造副本', async () => {
    const line = '12 月 3 日与小塬核过一次交接清单。'
    const t = fixture(async () => ({items:[rec(line, '双方核过交接清单', 'person', {subject:'小塬'})]}))
    const {importId} = t.submitConnector({...evidence,text:line})
    const draft = (await t.getReady(importId)).items[0]!
    expect(suggestedPersonTarget(draft)?.id).toBe('new')
    const people = join(t.root, 'people')
    mkdirSync(people)
    const file = (name:string) => `---\nname: ${name}\naliases: ["小塬"]\n---\n\n## 事实\n- 以前的资料\n`
    writeFileSync(join(people,'oak.md'), file('楮南山'))
    const first = (await t.detail(importId)).items[0]!
    const existing = suggestedPersonTarget(first)!
    expect(existing).toMatchObject({id:'person-oak',personId:'oak'})
    expect(first.targets.map(row => row.id)).not.toContain('new')
    const request = {action:'save',expectedVersion:1,targetId:'new',expectedTargetVersion:0,text:draft.text,requestId:'old-new-person'}
    expect((await t.call(decide(importId,draft.id),request)).status).toBe(409)
    writeFileSync(join(people,'mint.md'), file('周青蒲'))
    const ambiguous = (await t.detail(importId)).items[0]!
    expect(suggestedPersonTarget(ambiguous)).toBeUndefined()
    expect(new Set(ambiguous.targets.map(row => row.personId))).toEqual(new Set(['oak','mint']))
    const selected = await t.call(decide(importId,draft.id),{...request,targetId:existing.id,expectedTargetVersion:existing.version,requestId:'selected-existing'})
    expect(selected.status).toBe(200)
    expect(readFileSync(join(people,'oak.md'),'utf8')).toContain('双方核过交接清单')
    expect(readFileSync(join(people,'mint.md'),'utf8')).toBe(file('周青蒲'))
    expect(readdirSync(people)).toHaveLength(2)
  })

  it('凭真实业务回执保存原文，核对人名和引句，由主人采纳后才改档案', async () => {
    const organizer = vi.fn<ProfileOrganizer>(async () => ({items: [
      rec(quote, '12 月 3 日共同核对了值班安排', 'person', {subject: '小林'}),
      rec(quote, '12 月 3 日共同核对了值班安排', 'person', {subject: '小周'}),
      rec('源里没有这一句', '不存在的人物互动', 'person', {subject: '小赵'}),
    ]}))
    const t = fixture(organizer)
    const {importId} = t.submitConnector(evidence)
    const reviewed = await t.getReady(importId)
    expect(reviewed).toMatchObject({source: 'flomo', connector: origin, text: evidence.text})
    expect(organizer).toHaveBeenCalledWith(evidence.text, expect.any(AbortSignal), origin)
    const [person, uncertain, fabricated] = reviewed.items
    expect(person).toMatchObject({quote, subject: '小林', sourceType: 'connector'})
    expect(uncertain).toMatchObject({quote, sourceType: 'unknown', targets: []})
    expect(uncertain).not.toHaveProperty('subject')
    expect(fabricated).toMatchObject({text: '', quote: '', sourceType: 'unknown', targets: []})
    expect(existsSync(join(t.root, 'people'))).toBe(false)

    t.restart()
    expect(t.submitConnector(evidence, 'lost-connector-response')).toMatchObject({importId, status: 'review'})
    expect(t.submitConnector(evidence)).toMatchObject({importId})
    expect(() => t.submitConnector({...evidence, text: '其他文字'}, 'different-material')).toThrow(/回执已有不同/)
    expect(organizer).toHaveBeenCalledTimes(1)
    const published = await t.call<ProfileItemReceipt>(decide(importId, person!.id), {
      requestId: 'owner-saves', action: 'save', text: person!.text, targetId: 'new', expectedVersion: 1, expectedTargetVersion: 0,
    })
    expect(published.data).toMatchObject({status: 'saved'})
    const files = readdirSync(join(t.root, 'people'))
    expect(files).toHaveLength(1)
    expect(readFileSync(join(t.root, 'people', files[0]!), 'utf8')).toContain('12 月 3 日共同核对了值班安排')
  })

  it('私聊批次采纳沿用原回执，跳过歧义与未核实条目，重启后不会重复建档', async () => {
    const t = fixture(async () => ({items:[
      rec(quote, '核对了值班安排', 'person', {subject:'小林'}),
      rec('来源里没有的原句','未经核实的身份','person',{subject:'小澄'}),
    ]}))
    const {importId} = t.submitConnector(evidence)
    const {items} = await t.getReady(importId)
    expect(t.service().reviewConnector(importId).items.map(item => item.id)).toEqual(items.map(item => item.id))
    expect(() => t.service().adoptConnector(importId,'wrong',['item-other'])).toThrow('不在这份')
    expect(t.service().adoptConnector(importId,'owner-accept')).toMatchObject({saved:1, alreadySaved:0, remaining:[items[1]!.id]})
    t.restart()
    expect(t.service().adoptConnector(importId,'owner-accept')).toMatchObject({saved:0, alreadySaved:1, remaining:[items[1]!.id]})
    expect(readdirSync(join(t.root,'people'))).toHaveLength(1)
  })

  it('浏览器粘贴的来源字段不能冒充链接器证据', async () => {
    const t = fixture(async () => ({items: []}))
    const forged = await t.call<ProfileImportReceipt>('', {
      source: 'flomo', text: evidence.text, connector: origin, requestId: 'manual',
    })
    expect(forged.status).toBe(200)
    const manual = await t.detail(forged.data.importId)
    expect(manual.source).toBe('其他')
    expect(manual).not.toHaveProperty('connector')
  })
})

describe('按当前档案整理来源事实', () => {
  const origin = {connectorId:'connector-journal',service:'合成日志',tool:'mcp__journal__read',at:'2026-10-10T00:00:00Z'}
  const packet = (text: string, key: string) => ({...origin, receiptId:'run-' + key, text})
  const card = '---\nname: 青笛\n---\n\n## 事实\n'
  const folder = 'people'
  const paid = '10 月 2 日，青笛转来一笔 35 元的车费。'
  const extra = '过了一天，青笛又转来 45 元的材料费。'
  const savedPayment = '10 月 2 日收到青笛转来的车费 35 元。'
  const edited = (edit: ProfileEditor) => ({edit})

  it('一次编辑任务能看到已有档案和旧出处，并区分同一引句里的旧事和另一笔付款', async () => {
    const old = fixture(async () => ({items:[rec(paid,savedPayment,'person',{subject:'青笛'})]}))
    mkdirSync(join(old.root,folder))
    const path = join(old.root,folder,'reed.md')
    writeFileSync(path,card)
    const first = old.submitConnector(packet(paid,'a'))
    await old.getReady(first.importId)
    expect(old.service().adoptConnector(first.importId,'adopt-a').saved).toBe(1)
    const expanded = paid + extra
    const secondPayment = '10 月 3 日收到青笛转来的材料费 45 元。'
    const edit = vi.fn<ProfileEditor>(async input => {
      const previous = input.current.find(target => target.current === savedPayment)
      const add = input.current.find(target => target.kind === 'append' && target.label.includes('青笛'))!
      if (previous) expect(previous.previous).toContain(paid)
      expect(input.source).toBe(expanded)
      expect(JSON.stringify(input)).not.toContain('无关人士的隐私')
      return {items:[
        {...(previous ? {kind:'covered',target:previous.id} : {kind:'add',target:add.id,text:savedPayment}),quote:paid,subject:'青笛',
          ...(input.prior && {prior:[input.prior[0]!.id]})},
        ...input.prior ? [] : [{kind:'add',target:add.id,quote:expanded,text:secondPayment,subject:'青笛'}],
      ]}
    })
    writeFileSync(join(old.root,folder,'other.md'),card.replace('青笛','其他人')+'- 无关人士的隐私\n')
    old.restart(edited(edit))
    const batch = old.submitConnector(packet(expanded,'b'),'import-b')
    const {items,pending} = await old.getReady(batch.importId)
    expect(edit).toHaveBeenCalledOnce()
    expect(pending).toBe(1)
    expect(items[0]).toMatchObject({status:'covered',proposal:{kind:'covered',before:savedPayment}})
    expect(items[1]).toMatchObject({status:'pending',proposal:{kind:'add'},text:secondPayment})
    expect(old.service().adoptConnector(batch.importId,'adopt-b')).toMatchObject({saved:1,alreadySaved:1,remaining:[]})
    expect(readFileSync(path,'utf8')).toBe(card+'\n- '+savedPayment+'\n\n- '+secondPayment+'\n')
    expect(old.service().adoptConnector(batch.importId,'adopt-b')).toMatchObject({saved:0,alreadySaved:2})
    writeFileSync(path,card+'- 另一条原始记录。\n- '+secondPayment+'\n')
    const reopened = await old.detail(batch.importId)
    expect(reopened).toMatchObject({pending:1,status:'review',items:[{status:'pending',proposal:{stale:true}},{status:'saved'}]})
    expect(old.service().adoptConnector(batch.importId,'stale')).toMatchObject({saved:0,remaining:[items[0]!.id]})
    expect((await old.call('/'+batch.importId+'/retry',{requestId:'replan'})).status).toBe(200)
    const renewed=await old.getReady(batch.importId)
    expect(renewed.items.find(item=>item.id===items[0]!.id)).toMatchObject({version:2,proposal:{kind:'add'}})
    expect(renewed.items.find(item=>item.id===items[1]!.id)).toMatchObject({status:'saved',version:2})
  })

  it('同一段的已记事实并入改写证据，剪出的无主语补充可绑定完整原句',async()=>{
    const extra='收据放在图纸袋。', quote=paid+' '+extra, after=savedPayment+extra
    const t=fixture(edited(async input => {
      const target=input.current.find(row=>row.current===savedPayment)!.id
      return {items:[{kind:'covered',target,quote:paid,subject:'青笛'},
        {kind:'revise',target,quote:extra,text:after,subject:'青笛'}]}
    }))
    mkdirSync(join(t.root,folder))
    const path=join(t.root,folder,'reed.md')
    writeFileSync(path,card+'- '+savedPayment+'\n')
    const {importId}=t.submitConnector(packet(quote,'receipt'))
    const review=await t.getReady(importId)
    expect(review.items).toMatchObject([{quote,text:after,proposal:{kind:'revise',evidence:[quote,paid]}}])
    expect(t.service().adoptConnector(importId,'one-revision')).toMatchObject({status:'processed',saved:1,remaining:[]})
    expect(readFileSync(path,'utf8')).toBe(card+'- '+after+'\n')
  })

  it('一位同名者没有可编辑段落时仍算身份歧义，主人仍可明确选择另一位',async()=>{
    const quote='和青笛核对样本。'
    const t=fixture(edited(async input=>({items:[{kind:'add',quote,text:quote,subject:'青笛',
      target:input.current.find(row=>row.kind==='append' && row.personId==='card-a')!.id}]})))
    mkdirSync(join(t.root,folder))
    const path=join(t.root,folder,'card-a.md'), other=join(t.root,folder,'card-b.md')
    const unusual=card+'- 旧资料。\n\n## 事实\n- 另一段。\n'
    writeFileSync(path,card)
    writeFileSync(other,unusual)
    const {importId}=t.submitConnector(packet(quote,'homonym'))
    const [item]=(await t.getReady(importId)).items
    expect(item?.proposal?.kind).toBe('clarify')
    expect(t.service().adoptConnector(importId,'ambiguous')).toMatchObject({saved:0,remaining:[item!.id]})
    const target=item!.targets.find(row=>row.id==='person-card-a')!
    const approved=await t.call(decide(importId,item!.id),{requestId:'specified-person',expectedVersion:1,
      action:'save',text:quote,targetId:target.id,expectedTargetVersion:target.version})
    expect(approved.status).toBe(200)
    expect(readFileSync(path,'utf8')).toContain(quote)
    expect(readFileSync(other,'utf8')).toBe(unusual)
  })

  it('改写和迁移一段时保留原细节、其余段落、证据、换行和私密性', async () => {
    const a='聚会时我因反复被劝酒而紧张。', b='无酒精饮品让我自在。', c='青石岗走完了；改天想去北岭。'
    const prior='我喜欢在人少的地方相聚。\r\n我会早点回家。'
    const merged='我喜欢在人少的地方相聚，也会早点回家。反复被劝酒让我紧张，选择无酒精饮品更自在。'
    const trip='去过青石岗，北岭还在计划中。'
    const edit: ProfileEditor = async input => {
      expect(JSON.stringify(input)).not.toContain('注释不用于整理')
      const before=input.current.find(r=>r.current===prior)!
      return {items:[
        {quote:a,quotes:[b],kind:'revise',target:before.id,heading:'心理健康',text:merged},
        {quote:c,kind:'add',heading:'出行经历',text:trip},
      ]}
    }
    const t=fixture(edited(edit))
    const file=join(t.root,'me.md')
    const original='# 关于我\r\n\r\n## 偏好\r\n'+prior+'\r\n\r\n<!-- 注释不用于整理 -->\r\n\r\n## 我的记录\r\n- 不相干的段落保持顺序。'
    writeFileSync(file,original)
    const {importId}=t.submitConnector(packet(a+' [机密]\n\n'+b+'\n\n'+c,'topics'))
    const review=await t.getReady(importId)
    expect(review.items).toHaveLength(2)
    expect(review.items[0]).toMatchObject({text:merged,confidential:true,
      proposal:{sourceHeading:'偏好',heading:'心理健康',kind:'revise',before:prior,evidence:[a,b]}})
    expect(readFileSync(file,'utf8')).toBe(original)
    const adopt=()=>t.service().adoptConnector(importId,'adopt-topics')
    expect(adopt()).toMatchObject({saved:2,remaining:[]})
    const applied=readFileSync(file,'utf8')
    expect(applied).toContain('## 心理健康\r\n\r\n- '+merged+' [机密]\r\n')
    expect(applied).toMatch(new RegExp('## 出行经历\\r\\n\\r\\n- '+trip+'$'))
    expect(applied).toContain('<!-- 注释不用于整理 -->\r\n\r\n## 我的记录\r\n- 不相干的段落保持顺序。')
    expect(applied.split('我会早点回家')).toHaveLength(1)
    expect(applied).not.toContain('主人日志')
    expect((await t.detail(importId)).items[0]?.targets[0]?.current).toBe(merged+' [机密]')
    t.restart()
    expect(adopt()).toMatchObject({alreadySaved:2,saved:0})
    expect(readFileSync(file,'utf8')).toBe(applied)
  })

  it('给改稿绑定唯一的段落，容许邻段更新，同段编辑或伪造位置返回冲突', async () => {
    const text='今天收到第二版封面。', after='已检查第一版封面，今天收到第二版。'
    const t=fixture(edited(async input => ({items:[
      {quote:text,kind:'revise',target:input.current.find(target=>target.current?.includes('第一版'))!.id,text:after},
    ]})))
    const file=join(t.root,'me.md')
    writeFileSync(file,'## 读书会\n### 印刷品\n- 已检查第一版封面。\n\n## 备注\n- 旧备注。\n')
    const {importId}=t.submitConnector(packet(text,'stale'))
    const item=(await t.getReady(importId)).items[0]!
    const choice=item.targets[0]!
    const body={action:'save',text:after,targetId:choice.id,expectedVersion:1,expectedTargetVersion:choice.version,requestId:'edit'}
    writeFileSync(file,readFileSync(file,'utf8').replace('旧备注','新备注'))
    const fresh=(await t.detail(importId)).items[0]!
    expect(fresh.proposal?.stale).toBeUndefined()
    expect(fresh.targets[0]?.version).toBe(choice.version)
    expect((await t.call(decide(importId,item.id),{...body,targetId:'new'})).status).toBe(409)
    expect((await t.call(decide(importId,item.id),body)).status).toBe(200)
    expect(readFileSync(file,'utf8')).toContain('新备注')
    const another=t.submitConnector(packet(text,'new-reference'),'second-reference')
    const changed=(await t.getReady(another.importId)).items[0]!
    writeFileSync(file,readFileSync(file,'utf8').replace(after,'主人刚改过的现值。'))
    expect((await t.detail(another.importId)).items[0]?.proposal?.stale).toBe(true)
    expect(t.service().adoptConnector(another.importId,'after-edit')).toMatchObject({saved:0,remaining:[changed.id]})
    expect(readFileSync(file,'utf8')).toContain('主人刚改过的现值。')
  })

  it('按字面保存编辑好的段落，标题、引文及项目符号不会改变相邻内容层级',async()=>{
    const source='我收藏了一句题记。'
    const before='黄昏整理印刷样本。'
    const literal='## 档案只收这句题记'
    const t=fixture(edited(async input=>({items:[{kind:'revise',quote:source,text:literal,
      target:input.current.find(target=>target.current===before)!.id}]})))
    const path=join(t.root,'me.md')
    const prefix='## 印制\n\n', tail='\n\n旁文保留。\n\n## 桌记\n\n别动这个章节。'
    writeFileSync(path,prefix+before+tail)
    const {importId}=t.submitConnector(packet(source,'literal-prose'))
    const {items}=await t.getReady(importId)
    expect(t.service().adoptConnector(importId,'literal-save').saved).toBe(1)
    expect(readFileSync(path,'utf8')).toBe(prefix+'&#35;# 档案只收这句题记'+tail)
    const readback=(await t.detail(importId)).items[0]!
    expect(readback).toMatchObject({id:items[0]?.id,saved:{text:literal},targets:[{current:literal}]})
  })

  it('拒绝遗漏旧待办、猜测位置和无效标题，保留先前的人工决定', async () => {
    const a='我习惯带水。', b='我希望回家后读书。'
    const t=fixture(async()=>({items:[rec(a),rec(b)]}))
    const {importId}=t.submitConnector(packet(a+'\n\n'+b,'bad'))
    const initial=await t.getReady(importId)
    await t.call(decide(importId,initial.items[0]!.id),{action:'skip',expectedVersion:1,requestId:'skip-a'})
    const prior = [initial.items[1]!.id]
    const edit=vi.fn<ProfileEditor>().mockResolvedValueOnce({items:[]})
      .mockResolvedValueOnce({items:[{quote:b,kind:'add',heading:'../private',text:b,prior}]})
      .mockResolvedValueOnce({items:[{quote:b,kind:'covered',target:'arbitrary-file',prior}]})
      .mockImplementation(async input=>({items:[{quote:b,kind:'add',heading:'阅读习惯',text:b,prior:input.prior?.map(row=>row.id)}]}))
    t.restart(edited(edit))
    expect((await t.detail(importId)).items[1]?.proposal).toMatchObject({stale:true})
    expect(t.service().adoptConnector(importId,'legacy-adopt')).toMatchObject({saved:0,remaining:[initial.items[1]!.id]})
    for(const key of ['missing','heading','foreign']) {
      await t.call('/'+importId+'/retry',{requestId:key})
      await vi.waitFor(async()=>expect((await t.detail(importId)).status).toBe('failed'))
      expect(existsSync(join(t.root,'me.md'))).toBe(false)
      expect((await t.detail(importId)).items[0]?.status).toBe('skipped')
    }
    await t.call('/'+importId+'/retry',{requestId:'good'})
    const next=await t.getReady(importId)
    expect(next.items.map(row=>[row.status,row.version])).toEqual([['skipped',2],['pending',2]])
    expect(edit).toHaveBeenCalledTimes(4)
  })

  it('第二条来源归并到同一待核对建议，采纳后凭档案读回；不把未采纳说成已写入', async () => {
    const first='我每周六检修望远镜。', second='望远镜的日常检修固定在周六。'
    const edit: ProfileEditor = async ({source,current}) => {
      const same=current.find(row=>row.kind==='pending' && row.current===first)
      return {items:[same ? {kind:'covered',quote:source,target:same.id}
        : {kind:'add',quote:source,heading:'设备维护',text:first}]}
    }
    const t=fixture(edited(edit))
    const one=t.submitConnector(packet(first,'original'))
    await t.getReady(one.importId)
    const two=t.submitConnector(packet(second,'incoming'),'incoming')
    const linked=await vi.waitFor(async()=>{
      const review=await t.detail(two.importId)
      expect(review.status).toBe('processed')
      return review.items[0]!
    })
    expect(linked.proposal?.linked).toMatchObject({importId:one.importId,recorded:false})
    expect(t.service().adoptConnector(two.importId,'accept-incoming')).toMatchObject({saved:0,alreadySaved:0,alreadyPending:1})
    expect(existsSync(join(t.root,'me.md'))).toBe(false)
    expect((await t.detail(one.importId)).items[0]?.proposal?.references).toEqual([{importId:two.importId,source:'合成日志',quote:second}])
    expect(t.service().adoptConnector(one.importId,'accept-first')).toMatchObject({saved:1})
    expect((await t.detail(two.importId)).items[0]?.proposal?.linked?.recorded).toBe(true)
    expect(readFileSync(join(t.root,'me.md'),'utf8').split(first)).toHaveLength(2)
  })

  it('同批不同事实可批量采纳，其他批的不同标题也必须用新档案再核对',async()=>{
    const a='我周六装订试刊。', b='周日给试刊贴封签。', second='试刊在星期六已装订。'
    const t=fixture(edited(async ({source}) => ({items:source===second
      ? [{kind:'add',quote:second,heading:'制作记录',text:second}]
      : [{kind:'add',quote:a,heading:'试刊',text:a},{kind:'add',quote:b,heading:'试刊',text:b}]})))
    // Simulate both editing turns having read a blank archive before either proposed paragraph is accepted.
    const one=t.submitConnector(packet(a+'\n\n'+b,'two-facts'))
    const two=t.submitConnector(packet(second,'second-head'),'second-head')
    await Promise.all([t.getReady(one.importId),t.getReady(two.importId)])
    expect(t.service().adoptConnector(one.importId,'accept-two')).toMatchObject({saved:2,remaining:[]})
    const after=readFileSync(join(t.root,'me.md'),'utf8')
    expect(after).toContain('## 试刊')
    expect(after).toContain(a)
    expect(after).toContain(b)
    const other=(await t.detail(two.importId)).items[0]!
    expect(other.proposal?.stale).toBe(true)
    expect(t.service().adoptConnector(two.importId,'retry-stale')).toMatchObject({saved:0,remaining:[other.id]})
    expect(readFileSync(join(t.root,'me.md'),'utf8')).toBe(after)
  })
})

describe('原生 DSH 资料编辑任务', () => {
  it('只提供工具作用域内的资料目录和结构化建议，结束后释放本次注册', async () => {
    const parent = {id:'liaison'} as Agent
    const selection = {provider:'provider',model:'medium',reasoningEffort:'low'}
    const clean = vi.fn()
    const restrict = vi.fn(() => clean)
    let created: (value: {agent:Agent}) => void
    let filter: (call: {name:string;agent?:Agent}) => unknown
    let execute: (args: Record<string,unknown>, actor: {agent?:Agent;signal:AbortSignal}) => Promise<unknown>
    const dispose = vi.fn(async () => {})
    const signal = new AbortController().signal
    const read = vi.fn(() => ({current:[]}))
    const register = (tool: {name:string;execute:typeof execute}) => {
      expect(tool.name).toBe('chief_profile_context')
      execute=tool.execute
      return clean
    }
    const startActivation = vi.fn(async (input: {childId:string;parent:Agent;prompt:{text:string}[];agentOptions:unknown;delivery:string}) => {
      const agent = {id:input.childId,ctx:{tools:{restrict,register}}} as unknown as Agent
      created({agent})
      expect(input.parent).toBe(parent)
      expect(input.delivery).toBe('caller')
      expect(input.agentOptions).toEqual(selection)
      expect(input.prompt[0]?.text?.split('\n').at(-1)).toBe(JSON.stringify({source:'可核对的原文。',current:[]}))
      expect(filter({agent,name:'bash'})).toMatch(/只可读取/)
      expect(filter({agent,name:'structured_output'})).toBeUndefined()
      expect(filter({agent:parent,name:'bash'})).toBeUndefined()
      expect(await execute({query:'原文',path:'/private'},{agent,signal})).toEqual({current:[]})
      await expect(execute({query:'原文'},{agent:parent,signal})).rejects.toThrow()
      return {childId:input.childId,dispose,result:Promise.resolve({output:[],stopReason:'completed',structured:{items:[]}})}
    })
    const ctx = {
      on: (_kind:string, fn:typeof created) => {created=fn;return clean},
      tools: {
        guard(fn:typeof filter) {filter=fn;return clean},
      },
      subagents: {rootOf:()=>parent,getProvider:()=>({capabilities:{outputSchema:true,agentOptions:true}}),startActivation},
    } as unknown as HostContext
    expect(await dshProfileEditor(ctx,async()=>parent,()=>selection)({source:'可核对的原文。',current:[]},read,signal)).toEqual({items:[]})
    expect(startActivation).toHaveBeenCalledOnce()
    expect(restrict).toHaveBeenCalledExactlyOnceWith({allow:[]})
    expect(read).toHaveBeenCalledExactlyOnceWith({query:'原文'})
    expect(dispose).toHaveBeenCalledOnce()
    expect(clean).toHaveBeenCalledTimes(4)
  })
})
