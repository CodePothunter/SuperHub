import {describe, expect, it} from 'vitest'
import {requestedValues, valueIssues} from '../src/dsh/workspace-revision-values.ts'

const change = {name:'报告.md', metric:'超时率', value:'8%'}
const report = (content:string) => ({name:'报告.md',content})
const check = (content:string) => valueIssues([change], [report(content)], '超时率为 8%。')

describe('requested numeric corrections', () => {
  it('retains just the document, metric and target, including when the previous value is explicit', () => {
    for (const request of [
      '请修改报告.md，把超时率改为 8%，其余附件沿用。',
      '请修改报告.md，把超时率从7%改为8%。',
      '请修改报告.md中的超时率，从7%改为8%。',
      '请修改报告.md，把超时率， 由 7 % 改为 8 %。',
      '@研究员 请修改 报告.md ，把 超时率 从 7 % 改为 8 % 。',
      '请将「报告.md」中的超时率由 7％ 调整为 8.00％。',
      '请更新 `报告.md`，将“超时率”改成“8%”。私人说明另附。',
      '请在报告.md中把超时率改为8%。', '请修改报告.md：把超时率改为8%，不要动其他附件。',
    ]) expect(requestedValues(request), request).toEqual([change])
  })

  it('requires the explicit shared correction in each of the two named files', () => {
    const expected = [change,{...change,name:'摘要.md'}]
    const changes = requestedValues('请修改报告.md 和 摘要.md，把两份简报的超时率都从7%改为8%。')
    expect(changes).toEqual(expected)
    expect(requestedValues('请修改报告.md和摘要.md，两份文件的超时率均改为 8%。')).toEqual(expected)
    const revised = report('报告。超时率为 8%。')
    const summary = {name:'摘要.md',content:'摘要。超时率为 8%。'}
    expect(valueIssues(changes,[revised,summary],'')).toEqual([])
    for (const files of [[revised],[revised,{...summary,content:'更换标题。超时率为 7%。'}]]) {
      expect(valueIssues(changes,files,'超时率为8%。')).toEqual([expect.stringContaining('摘要.md')])
    }
    expect(valueIssues(changes,[summary,report('超时率为 7%。')],'')).toEqual([expect.stringContaining('报告.md')])
  })

  it('keeps simultaneous metrics and separate document targets independent', () => {
    expect(requestedValues('修改报告.md，把超时率改为8%，将响应时间调整为 120 毫秒。修改附录.txt，把超时率改为9%。')).toEqual([
      change, {name:'报告.md',metric:'响应时间',value:'120ms'}, {...change,name:'附录.txt',value:'9%'},
    ])
    expect(requestedValues('把超时率改为8%，把超时率改为 9%。')).toEqual([{metric:'超时率',value:'9%'}])
  })

  it('ignores questions, examples, hypothetical, negated or ambiguous changes and attachment counts', () => {
    for (const request of [
      '如果测试通过，请修改报告.md，把超时率改为8%。', '不要把超时率改为8%。', '超时率改为8%了吗？',
      '请引用“请修改报告.md，把超时率改为8%。”', '> 把超时率改为8%', '示例：把超时率改为8%',
      '请把附件数量改为3份，配图改为2张。', '把年份改为2028年。', '请将超时率改为8%或9%。',
      '请修改报告.md中的超时率，保留截图，从7%改为8%。',
      '请修改报告.md或摘要.md，把两份简报的超时率都从7%改为8%。',
      '请修改报告.md和摘要.md，把其中一份的超时率从7%改为8%。',
      '请把手机号码改为13800000000。','修改甲.md和乙.md，把超时率改为8%。',
    ]) expect(requestedValues(request),request).toEqual([])
  })
})

describe('evidence for a numeric correction', () => {
  it('requires the requested document itself, never a summary, other file or ambiguous namesake', () => {
    const other = {name:'附录.md',content:'超时率为8%。'}
    for (const files of [[], [other], [other,report('更新了标题，超时率仍为7%。')], [report(other.content),report('超时率7%')]]) {
      const issues = valueIssues([change],files,'超时率为8%。')
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatch(/报告\.md.*超时率.*8%/)
      expect(issues[0]).not.toContain('更新了标题')
    }
  })

  it('checks the current metric in prose or a table, with exact numbers and units', () => {
    for (const content of [
      '超时率为 8%。', '# 报告\n本月超时率：８．００％，错误率为 7%。', '本期数据：**超时率** 为 **8%**。',
      '| 指标 | 结果 |\n| --- | --- |\n| 超时率 | 8 % |', '超时率从 7% 升至 8%。',
    ]) expect(check(content),content).toEqual([])
    const changes = requestedValues('请将响应时间改为120ms')
    expect(changes).toEqual([{metric:'响应时间',value:'120ms'}])
    expect(valueIssues(changes,[],'响应时间为 120 毫秒。')).toEqual([])
    expect(valueIssues(changes,[],'响应时间为 120 秒。')).toHaveLength(1)
  })

  it('checks each target independently on the same document and ignores example sections', () => {
    const changes = requestedValues('修改报告.md，把超时率改为8%，将响应时间调整为 120ms。')
    const content = '## 示例\n超时率 7%。\n## 实际结果\n超时率 8%，响应时间为 120 毫秒。'
    expect(valueIssues(changes,[report(content)],'')).toEqual([])
    expect(valueIssues(changes,[report(content.replace('120','150'))],'')).toEqual([expect.stringContaining('响应时间')])
  })

  it('does not accept stale or conflicting values, unrelated numbers, conditions, quotes, or edit claims', () => {
    for (const content of [
      '已修改标题。超时率为7%。', '超时率为7%，失败率为8%。', '超时率为 18%。', '超时率 8.5%。',
      '超时率 8‰。', '超时率为 7%。\n超时率为8%。','超时率为7%，目标值8%。',
      '2028年8月，超时率下降。', '超时率见下文。错误率为8%。', '连接超时率为8%。',
      '超时率 8% 至 9%。','假设超时率为8%。', '如果上线，超时率为8%。', '超时率为8%（假设）。',
      '超时率为8%吗？', '有人说“超时率为8%”。','> 超时率为8%', '```\n超时率为8%\n```',
      '# 假设情景\n超时率为8%。', '## 摘要\n超时率为8%。\n## 正文\n未提供。', '<blockquote>\n超时率为8%。\n</blockquote>',
      '已把超时率修改为8%。', '摘要：超时率为8%。', '<!-- 超时率为8%。 -->',
    ]) expect(check(content),content).toHaveLength(1)
  })
})
