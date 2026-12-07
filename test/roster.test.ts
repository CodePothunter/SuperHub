import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { dueState, validId } from '../src/core/poc.ts'
import { parseDoc, Roster } from '../src/dsh/roster.ts'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'roster-'))
  const commits: { message: string; paths: string[] }[] = []
  const roster = new Roster(root, { commit: (message, options) => { commits.push({ message, paths: options?.paths ?? [] }) } }, () => '2026-11-15')
  return { root, roster, commits }
}

describe('花名册', () => {
  it('名称同时是文件名：拒绝路径和控制字符', () => {
    for (const bad of ['', '../x', 'a/b', 'a\\b', '.hidden', 'x\ny', ' 张三', 'a'.repeat(41), 'a:b']) expect(validId(bad)).toBe(false)
    for (const good of ['张三', 'Li Lei', '数据平台-二期']) expect(validId(good)).toBe(true)
    const { roster, root } = setup()
    expect(() => roster.logInteraction('../../etc/x', { text: '越权' })).toThrow()
    expect(() => roster.recordPersonFacts('a/b', { role: 'x' })).toThrow()
    expect(existsSync(join(root, 'etc'))).toBe(false)
  })

  it('组：可以属于多个组，增删替换，写进文件再读回来', () => {
    const { roster, root } = setup()
    roster.recordPersonFacts('杨强', { addGroups: ['本组', '老板线'] })
    roster.recordPersonFacts('杨强', { addGroups: ['本组', '上游、前同事'] }) // 重复的不加，顿号也能分开
    expect(roster.person('杨强')!.groups).toEqual(['本组', '老板线', '上游', '前同事'])
    roster.recordPersonFacts('杨强', { removeGroups: ['老板线'], role: '平台负责人' })
    expect(roster.person('杨强')!.groups).toEqual(['本组', '上游', '前同事'])
    expect(readFileSync(join(root, 'people', '杨强.md'), 'utf8')).toContain('groups: 本组、上游、前同事')
    roster.recordPersonFacts('杨强', { groups: [] })
    expect(roster.person('杨强')!.groups).toBeUndefined()
    expect(roster.person('杨强')!.role).toBe('平台负责人')
    roster.recordPersonFacts('周岚', { groups: ['  下游 ', 'x'.repeat(30)] })
    expect(roster.person('周岚')!.groups).toEqual(['下游', 'x'.repeat(20)])
  })

  it('记互动会建卡、排序并更新最近接触日期', () => {
    const { roster, commits } = setup()
    roster.logInteraction('张三', { text: '聊了排期', channel: '1:1', date: '2026-11-10' })
    roster.logInteraction('张三', { text: '周会上同步了风险' })
    roster.logInteraction('张三', { text: '更早的一次', date: '2026-11-01' })
    const p = roster.person('张三')!
    expect(p.lastContact).toBe('2026-11-15')
    expect(p.log.map(l => l.slice(0, 10))).toEqual(['2026-11-15', '2026-11-10', '2026-11-01'])
    expect(p.log[1]).toContain('[1:1] 聊了排期')
    expect(commits.every(c => c.paths[0] === 'people/张三.md')).toBe(true)
  })

  it('事实接口改不了判断字段；判断接口保留事实与记录', () => {
    const { roster, root } = setup()
    roster.recordPersonFacts('李四', { role: '研发负责人', team: '数据平台', fact: '负责调度系统' , ...{ warmth: 'warm', influence: 'high' } as object })
    expect(roster.person('李四')).toMatchObject({ role: '研发负责人', team: '数据平台' })
    expect(roster.person('李四')?.warmth).toBeUndefined()
    roster.setPersonJudgement('李四', { warmth: 'warm', influence: 'high', stance: '支持', profile: '看重数据，先给结论' })
    roster.logInteraction('李四', { text: '对齐了接口' })
    const p = roster.person('李四')!
    expect(p).toMatchObject({ warmth: 'warm', influence: 'high', stance: '支持', profile: '看重数据，先给结论', role: '研发负责人' })
    expect(p.facts[0]).toContain('负责调度系统')
    expect(() => roster.setPersonJudgement('不存在', { warmth: 'warm' })).toThrow()
    // 元数据值不能借换行注入别的字段
    roster.recordPersonFacts('李四', { role: '架构师\nwarmth: cold' })
    expect(roster.person('李四')?.warmth).toBe('warm')
    expect(parseDoc(readFileSync(join(root, 'people/李四.md'), 'utf8')).meta.role).toBe('架构师 warmth: cold')
  })

  it('原地更名只改头部姓名，保留有 BOM 和 CRLF 的原卡字节与档案 ID', () => {
    const { roster, root, commits } = setup()
    const id = '现任负责人（姓名待确认）'
    const path = join(root, 'people', id + '.md')
    const legacy = ['\uFEFF---', `name: ${id}`, 'organization: 试点企业', 'role: 负责人', 'groups: 老板线',
      'influence: high', '# 注释', 'custom: 原值', '---', '', '# 源资料', '', '## 画像', '重视交接', '',
      '## 事实', '- 已核实姓名', '', '## 互动', '- 对齐时间', ''].join('\r\n')
    writeFileSync(path, legacy)
    const previous = roster.person(id)
    expect(previous?.name).toBe(id)
    expect(roster.renamePerson(id, '周岚', id)).toEqual({ id, name:'周岚' })
    expect(roster.person(id)).toEqual({ ...previous, name:'周岚' })
    const updated = legacy.replace(`name: ${id}`, 'name: 周岚')
    expect(readFileSync(path, 'utf8')).toBe(updated)
    expect(roster.renamePerson(id, '周岚', id)).toEqual({ id, name:'周岚' })
    expect(() => roster.renamePerson(id, '周宁', id)).toThrow(/重新核对/)
    expect(() => roster.renamePerson(id, '另一人\nrole: 填入', '周岚')).toThrow(/一行/)
    expect(() => roster.renamePerson('无此档案', '周宁', '无此档案')).toThrow(/没有这个人物档案/)
    expect(commits.map(row => row.paths)).toEqual([['people/' + id + '.md']])
    expect(readFileSync(path, 'utf8')).toBe(updated)
    roster.recordPersonFacts('周岚', {fact:'补充交接信息'})
    roster.logInteraction('周岚', {text:'继续沟通'})
    expect(readFileSync(path,'utf8')).toContain('\r\n# 源资料\r\n\r\n')
    expect(roster.person(id)).toMatchObject({name:'周岚',organization:'试点企业',profile:'重视交接',groups:['老板线']})
    expect(roster.people().map(person => person.id)).toEqual([id])
  })

  it('为缺少姓名或整个元数据头的旧档案补姓名', () => {
    const { roster, root } = setup()
    const body = '# 旧记录\n\n## 事实\n- 提请复核\n'
    const withHeader = join(root, 'people', '保留旧头部.md')
    const withoutHeader = join(root, 'people', '只有正文.md')
    writeFileSync(withHeader, '---\norganization: 示例团队\n---\n\n' + body)
    writeFileSync(withoutHeader, '\uFEFF' + body)
    roster.renamePerson('保留旧头部', '林澄', '保留旧头部')
    roster.renamePerson('只有正文', '许宁', '只有正文')
    expect(readFileSync(withHeader, 'utf8')).toBe('---\norganization: 示例团队\nname: 林澄\n---\n\n' + body)
    expect(readFileSync(withoutHeader, 'utf8')).toBe('\uFEFF---\nname: 许宁\n---\n\n' + body)
    expect(roster.person('只有正文')).toMatchObject({ name:'许宁', facts:['提请复核'] })
  })

  it('空头部后有正文分隔线的旧档案仍在原头部更名', () => {
    const { roster, root } = setup()
    const id = '待确认'
    const file = join(root, 'people', id + '.md')
    const body = '\r\n# 原始卡片\r\n\r\n## 事实\r\n- 已联系\r\n\r\n---\r\n\r\n原文结尾\r\n'
    writeFileSync(file, '\uFEFF---\r\n---\r\n' + body)
    const previous = roster.person(id)
    expect(previous?.facts).toContain('已联系')
    expect(roster.renamePerson(id, '许宁', id)).toEqual({ id, name:'许宁' })
    expect(readFileSync(file, 'utf8')).toBe('\uFEFF---\r\nname: 许宁\r\n---\r\n' + body)
    expect(roster.person(id)).toEqual({ ...previous, name:'许宁' })
  })

  it('以更名后的姓名续写原卡，两个同名档案需要用 ID 区分', () => {
    const { roster } = setup()
    const id = roster.recordPersonFacts('p-1', {organization:'示例甲组',fact:'参与试点'})
    roster.renamePerson(id, '林澄', id)
    expect(roster.recordPersonFacts('林澄', {fact:'确认日期'})).toBe(id)
    expect(roster.logInteraction('林澄', {text:'对齐安排'})).toBe(id)
    expect(roster.person(id)).toMatchObject({name:'林澄',organization:'示例甲组',facts:[expect.stringContaining('确认日期'),expect.stringContaining('参与试点')],log:[expect.stringContaining('对齐安排')]})
    const otherId = roster.recordPersonFacts('p-2', {organization:'示例乙组'})
    roster.renamePerson(otherId, '林澄', otherId)
    expect(() => roster.recordPersonFacts('林澄', {fact:'有歧义'})).toThrow(/多张档案/)
    expect(() => roster.logInteraction('林澄', {text:'有歧义'})).toThrow(/多张档案/)
    expect(roster.logInteraction('person:' + otherId, {text:'明确目标'})).toBe(otherId)
    expect(roster.person(id)?.log).toEqual([expect.stringContaining('对齐安排')])
    expect(roster.person(otherId)?.log).toEqual([expect.stringContaining('明确目标')])
    expect(roster.people().map(person => person.id)).toEqual([id,otherId])
  })

  it('按姓名查找档案时跳过以 .md 结尾的目录', () => {
    const { roster, root } = setup()
    const id = roster.recordPersonFacts('p-1', { fact: '参与试点' })
    roster.renamePerson(id, '林澄', id)
    mkdirSync(join(root, 'people', '历史资料.md'))

    expect(roster.recordPersonFacts('林澄', { fact: '确认日期' })).toBe(id)
    expect(roster.logInteraction('林澄', { text: '对齐安排' })).toBe(id)
    expect(roster.people().map(person => person.id)).toEqual([id])
    expect(() => roster.renamePerson('历史资料', '林澄', '历史资料')).toThrow(/没有这个人物档案/)
  })

  it('正式姓名和已登记称呼定位原卡，两个现有人物可同称但仍须选卡', () => {
    const {roster, root} = setup()
    const id = roster.recordPersonFacts('card-a', {role:'组员',aliases:['Cloud, Jr.', '竹青']})
    roster.renamePerson('person:' + id, '覃疏', id)
    expect(roster.recordPersonFacts('cloud, jr.', {aliases:['竹青', '小竹'],addGroups:['学友']})).toBe(id)
    expect(roster.findPerson('小竹')).toMatchObject({id, name:'覃疏', aliases:['Cloud, Jr.', '竹青', '小竹'], groups:['学友']})
    expect(() => roster.recordPersonFacts('完全不同的名字', {aliases:['竹青']})).toThrow(/沿用原档案/)
    expect(existsSync(join(root, 'people', '完全不同的名字.md'))).toBe(false)
    roster.recordPersonFacts('card-b', {organization:'海棠研究社'})
    roster.recordPersonFacts('person:card-b', {aliases:['小竹']})
    expect(() => roster.findPerson('小竹')).toThrow(/person:card-a.*person:card-b/)
    expect(roster.findPerson('person:card-b')).toMatchObject({id:'card-b',organization:'海棠研究社'})
    const student = roster.recordPersonFacts('实习成员', {reportsTo:'竹青'})
    expect(roster.person(student)?.reportsTo).toBe(id)
    expect(roster.addCommitment({direction:'theirs',who:'竹青',what:'提供纸样'}).who).toBe(id)
    expect(roster.addMeeting({at:'2026-12-11T10:00',title:'纸样研讨',with:['person:'+id,'竹青']}).with).toEqual([id])
    expect(roster.line(roster.upsertLine('样品整理',{partners:['竹青']}))?.partners).toEqual([id])
    expect(() => roster.addCommitment({direction:'mine',who:'小竹',what:'审核纸样'})).toThrow(/多张档案/)
  })

  it('显示名与另一档案的文件 ID 冲突时要求明确选择', () => {
    const { roster } = setup()
    roster.recordPersonFacts('林澄', {team:'甲公司'})
    roster.recordPersonFacts('p-1', {team:'乙公司'})
    roster.renamePerson('林澄', '郑霖', '林澄')
    roster.renamePerson('p-1', '林澄', 'p-1')
    expect(() => roster.logInteraction('林澄', {text:'归属不明确'})).toThrow(/多张档案/)
    expect(roster.recordPersonFacts('person:p-1', {role:'负责人'})).toBe('p-1')
    expect(roster.logInteraction('林澄', {text:'按原文件 ID 记录'}, 'id')).toBe('林澄')
    expect(roster.person('p-1')).toMatchObject({name:'林澄',role:'负责人',log:[]})
    expect(roster.person('林澄')).toMatchObject({name:'郑霖',log:[expect.stringContaining('按原文件 ID 记录')]})
  })

  it('横向线：主人创建，幕僚只能给已有的线记进展', () => {
    const { roster } = setup()
    expect(() => roster.logLine('数据平台', { text: '进展' })).toThrow(/主人创建/)
    roster.upsertLine('数据平台', { goal: '接入新调度', partners: ['李四', '张三'], health: 'yellow' })
    roster.logLine('数据平台', { text: '评审通过', blocker: '等安全评审排期', nextSync: '2026-11-20' })
    expect(roster.line('数据平台')).toMatchObject({ health: 'yellow', partners: ['李四', '张三'], blocker: '等安全评审排期', nextSync: '2026-11-20' })
    roster.logLine('数据平台', { blocker: '' })
    expect(roster.line('数据平台')?.blocker).toBeUndefined()
    expect(roster.line('数据平台')?.log).toHaveLength(1)
  })

  it('承诺与会议', () => {
    const { roster } = setup()
    expect(() => roster.addCommitment({ direction: 'x', who: '张三', what: '文档' })).toThrow()
    const a = roster.addCommitment({ direction: 'mine', who: '张三', what: '给接口文档', due: '2026-11-15' })
    const b = roster.addCommitment({ direction: 'theirs', who: '王五', what: '评审意见', due: 'not-a-date' })
    expect([a.id, b.id]).toEqual(['C-0001', 'C-0002'])
    expect(b.due).toBeUndefined()
    expect(roster.updateCommitment('C-0001', { status: 'done' }).closedAt).toBeDefined()
    expect(() => roster.updateCommitment('../x', { status: 'done' })).toThrow()
    expect(() => roster.addMeeting({ title: '周会', at: '明天' })).toThrow()
    const m = roster.addMeeting({ title: '和李四 1:1', at: '2026-11-16T15:00', with: ['李四', '../x'] })
    expect(m.with).toEqual(['李四'])
    expect(roster.setMeetingNotes(m.id, '聊了排期').notes).toBe('聊了排期')
  })

  it('目录被删掉时当作空，写入时自动重建', () => {
    const { roster, root } = setup()
    rmSync(join(root, 'people'), { recursive: true }); rmSync(join(root, 'ledger'), { recursive: true })
    expect(roster.people()).toEqual([])
    expect(roster.ledger()).toEqual([])
    roster.logInteraction('张三', { text: '重建' })
    expect(roster.person('张三')?.log).toHaveLength(1)
  })

  it('到期状态', () => {
    expect([dueState('2026-11-14', '2026-11-15'), dueState('2026-11-15', '2026-11-15'), dueState('2026-11-18', '2026-11-15'), dueState('2026-12-01', '2026-11-15'), dueState(undefined, '2026-11-15')])
      .toEqual(['overdue', 'today', 'soon', 'later', 'none'])
  })
})
