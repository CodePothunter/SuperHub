import {describe, expect, it} from 'vitest'
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {snapshotDocumentMedia} from '../src/dsh/workspace-document-media.ts'
import {keepGroupFile} from '../src/dsh/workspace-group-files.ts'
import type {GroupLine} from '../src/dsh/workspace-group-ledger.ts'
import {checkDelivery, deliveryPreview, deliveryTerms, extractRequirements} from '../src/dsh/workspace-delivery-check.ts'
import {workforceOrigin} from '../src/dsh/workforce-delivery.ts'

describe('交付硬条件', () => {
  it('仅从明确的交付要求识别文件、附件和配图', () => {
    expect(deliveryTerms('阅读输入.md，回答问题，无需提交文件，配图可选')).toEqual({file:false, images:0, names:new Set()})
    expect(deliveryTerms('请提交一份名为报告.md的验收文件，另存为「摘要.txt」，必须包含截图')).toEqual({
      file:false, images:1, names:new Set(['报告.md', '摘要.txt']),
    })
    expect(deliveryTerms('请分析截图并直接回复').images).toBe(0)
    expect(deliveryTerms('写一份带图的技术分析，请另两位成员独立核实，最后只交一版').images).toBe(1)
    expect(deliveryTerms('阅读带图的技术分析并回答问题').images).toBe(0)
    expect(deliveryTerms('请附上两张截图').images).toBe(2)
    expect([...deliveryTerms('提交甲.md、乙.txt').names]).toEqual(['甲.md', '乙.txt'])
    expect(deliveryTerms('请交付一份可阅读的文件').file).toBe(true)
  })
  it.each([
    ['必须交付两份文件：报告.md 和 摘要.md', ['报告.md','摘要.md'], 2, 0],
    ['交付两份文件，分别为报告.md、摘要.md', ['报告.md','摘要.md'], 2, 0],
    ['请交付两个不同的附件', [], 2, 0],
    ['请交付一份附件（例如报告.md）', [], 1, 0],
    ['请提交报告.md，参考输入.md', ['报告.md'], 1, 0],
    ['请提交报告.md，摘要.md 可选', ['报告.md'], 1, 0],
    ['请提交报告.md，另存为摘要.md', ['报告.md','摘要.md'], 2, 0],
    ['请提交报告.md 和 摘要.md', ['报告.md','摘要.md'], 2, 0],
    ['必须提交一份名为报告.md的验收文件', ['报告.md'], 1, 0],
    ['请提交一.md 与 二.md', ['一.md','二.md'], 2, 0],
    ['带图报告', [], 1, 1],
    ['请交付一份带截图的验收报告', [], 1, 1],
    ['请补一张图', [], 0, 1],
    ['请帮我补一张图', [], 0, 1],
    ['能否请你补一张图？', [], 0, 1],
    ['请提交"报告.md"并加一张图', ['报告.md'], 1, 1],
    ['请为我提交报告.md', ['报告.md'], 1, 0],
    ['请补一张图并提交报告.md', ['报告.md'], 1, 1],
    ['加一张图', [], 0, 1],
    ['请补充两幅插图', [], 0, 2],
    ['再加 3 张实测截图', [], 0, 3],
    ['请只读检查，不要修改项目，必须提交报告.md。', ['报告.md'], 1, 0],
    ['不要配图，必须提交报告.md', ['报告.md'], 1, 0],
    ['取消必须配图的要求并改为提交说明.md', ['说明.md'], 1, 0],
    ['把必须提交初稿.md改为提交终稿.md', ['终稿.md'], 1, 0],
    ['请提交报告.md（配图可选）', ['报告.md'], 1, 0],
    ['请提交建议.md', ['建议.md'], 1, 0],
    ['不要截图！必须提交报告.md', ['报告.md'], 1, 0],
    ['提供简报正文\n必须配图', [], 0, 1],
    ['提供简报正文\n必须提交报告.md', ['报告.md'], 1, 0],
    ['输出至少 3 份独立的 Markdown 文件，附上两张实测截图', [], 3, 2],
    ['请生成以下文件：\n1. 「报告.md」\n2. 摘要.txt\n3. 结果.html', ['报告.md','摘要.txt','结果.html'], 3, 0],
    ['Submit three files named report.md, notes.txt, and index.html. Include two screenshots.', ['report.md','notes.txt','index.html'], 3, 2],
    ['Please deliver a report with at least 2 screenshots.', [], 1, 2],
  ] as const)('离线提取并阻止零附件交付：%s', (words, names, minFiles, images) => {
    expect(checkDelivery('', '', words, []).issues.length).toBeGreaterThan(0)
    expect(extractRequirements(words)).toEqual({names, minFiles, images})
  })

  it.each([
    '请阅读我提供的两份文件：输入.md 和 资料.md，直接回复文字。',
    '阅读我提交的输入.md，回答问题',
    '分析带截图的验收报告，截图可选，不用提交文件。',
    '请参考输入.md 和示例.txt，配图不是必须的。',
    '取消提交报告.md，不再附上配图',
    '撤销必须配图的要求',
    '撤回之前要求附上截图的约定',
    '取消“请补一张图”这一要求',
    '请增加图片缓存并添加图标',
    '我会补一张图，你只需分析',
    '我会加一张图，你只需分析',
    '请解释"加一张图"的含义',
    '请解释“补一张图”的含义',
    '请解释“请提交报告.md，补一张图”的含义',
    '> 请补一张图',
    '请举例说明如何提交报告.md',
    '请参考“请补一张图”这句话的语气',
    '我提供两张截图供参考',
    '请检查图层并增加图表说明',
    '请勿加一张图',
    '还需要补一张图吗？',
    'Remove the requirement to submit report.md.',
    '可选：提交参考.md，必要时附上截图',
    'Read the provided report.md with screenshots. No files are required.',
    'Review two screenshots and reply directly. Optionally attach a file.',
  ])('输入或建议不作为硬条件：%s', words => {
    expect(extractRequirements(words)).toEqual({names:[], minFiles:0, images:0})
  })

  it('保留同句中独立的硬条件，忽略可选项及输入', () => {
    expect(extractRequirements('阅读输入.md 后请提交结果.md，截图可选')).toEqual({names:['结果.md'], minFiles:1, images:0})
    expect(extractRequirements('请提交报告.md 或 摘要.md')).toEqual({names:[], minFiles:1, images:0})
  })

  it('快照与主人要求取严格值，同路径只认所选的最新归档，同图跨文件只计一次', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'deliveries-')))
    try {
      writeFileSync(join(dir, 'chart.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XOVkAAAAASUVORK5CYII=', 'base64'))
      const pictured = keepGroupFile(dir, snapshotDocumentMedia(dir, dir, join(dir, '报告.md'), {format:'markdown', content:'![图](chart.png)'}))
      const plain = keepGroupFile(dir, {format:'markdown', content:'正文'})
      const line = (seq: number, name: string, version: string): GroupLine => ({
        seq, at:'', kind:'message', author:'A', speakerId:'A', text:'', mentions:[],
        attachments:[{name:'摘要.md', path:join(dir, name), version}],
      })
      const old = line(1, '报告.md', pictured), replaced = line(2, '报告.md', plain), extra = line(3, '摘要.md', pictured)
      const snapshot = {names:['报告.md'], minFiles:2, images:1}
      const latest = checkDelivery(dir, dir, snapshot, [replaced, old])
      expect(latest.files.map(file => file.id)).toEqual(['g-2-0'])
      expect(latest.issues).toHaveLength(2)
      expect(checkDelivery(dir, dir, snapshot, [old, extra]).issues).toEqual([])
      expect(checkDelivery(dir, dir, snapshot, [old, extra], undefined, ['请附上两张截图']).issues.join()).toContain('再嵌入 1 张')
      expect(checkDelivery(dir, dir, snapshot, [old, extra], undefined, ['请交付三份文件']).issues.join()).toContain('文件')
      expect(checkDelivery(dir, dir, snapshot, [old, extra], new Set(['g-1-0']), ['请提交摘要.md']).issues.join()).toContain('缺少约定文件「摘要.md」')
      expect(snapshot).toEqual({names:['报告.md'], minFiles:2, images:1})
    } finally { rmSync(dir, {recursive:true, force:true}) }
  })

  it('节点交付按来源区分同名文件：不同设备或目录各算一份，同来源同路径只认最新版本', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'deliveries-')))
    try {
      const first = keepGroupFile(dir, {format:'markdown', content:'甲设备的报告'})
      const second = keepGroupFile(dir, {format:'markdown', content:'乙设备的报告'})
      const deviceA = workforceOrigin({deviceId:'dev-a', directory:'/srv/app'})
      const deviceB = workforceOrigin({deviceId:'dev-b', directory:'/srv/app'})
      const otherDir = workforceOrigin({deviceId:'dev-a', directory:'/srv/other'})
      expect(new Set([deviceA, deviceB, otherDir]).size).toBe(3)
      expect(deviceA).toMatch(/^[a-f0-9]{64}$/)
      expect(deviceA).not.toContain('srv')
      const line = (seq: number, speakerId: string, version: string, origin?: string): GroupLine => ({
        seq, at:'', kind:'message', author:speakerId, speakerId, text:'[报告](report.md)', mentions:[],
        attachments:[{name:'报告', path:'report.md', version, ...origin && {origin}}],
      })
      const both = checkDelivery(dir, dir, {names:[], minFiles:2, images:0}, [line(1, 'a', first, deviceA), line(2, 'b', second, deviceB)])
      expect(both.files.map(file => file.id)).toEqual(['g-1-0', 'g-2-0'])
      expect(both.issues).toEqual([])
      expect(checkDelivery(dir, dir, {names:[], minFiles:2, images:0}, [line(1, 'a', first, deviceA), line(2, 'a', second, otherDir)]).files).toHaveLength(2)
      const replaced = checkDelivery(dir, dir, {names:[], minFiles:2, images:0}, [line(1, 'a', first, deviceA), line(2, 'a', second, deviceA)])
      expect(replaced.files.map(file => file.id)).toEqual(['g-2-0'])
      expect(replaced.issues.join()).toContain('再提交 1 份')
      // Records written before origins existed keep the path as their identity.
      expect(checkDelivery(dir, dir, {names:[], minFiles:2, images:0}, [line(1, 'a', first), line(2, 'b', second)]).files.map(file => file.id)).toEqual(['g-2-0'])
    } finally { rmSync(dir, {recursive:true, force:true}) }
  })

  it('长正文保留末尾，并标明核查范围', () => {
    const preview = deliveryPreview('开始' + '内容'.repeat(5000) + '尾注：未通过', 6000)
    expect(preview).toContain('开始')
    expect(preview).toContain('核查不完整')
    expect(preview).toContain('尾注：未通过')
    expect(preview.length).toBeLessThanOrEqual(6000)
  })
})
