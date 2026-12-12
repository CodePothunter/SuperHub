import {describe, expect, it} from 'vitest'
import {publicationValueIssues, requestedValues, validMetricLabel, valueIssues} from '../src/dsh/workspace-revision-values.ts'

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

describe('published corrections', () => {
  const body = requestedValues('请修改正文，把超时率从7%改为8%。')
  const current = '抽查 100 个请求，超时率为 8%。'
  const old = '抽查 100 个请求，超时率为 7%。'
  const document = requestedValues('修改报告.md 把超时率改为8%')
  const fileIssue = (final:string) => publicationValueIssues(document,[report(current)],'',final)

  it('keeps the requested body separate from any file, including when both are edited', () => {
    expect(body).toEqual([{body:true,metric:'超时率',value:'8%'}])
    expect(requestedValues('把正文中的超时率从7%改为8%')).toEqual(body)
    expect(document).toEqual([change])
    expect(requestedValues('请把报告.md中的超时率改为 8%')).toEqual(document)
    expect(requestedValues('请修改报告.md，把超时率改为8%。请修改正文，把超时率改为8%。')).toEqual([...document,...body])
    expect(valueIssues(body,[report(current)],old)).toHaveLength(1)
    expect(valueIssues(body,[report(old)],current)).toEqual([])
  })

  it('requires both evidence and the published body to state the corrected value', () => {
    for (const incorrect of [old,'','已附上核查报告。','成功率为 8%。','超时率为18%。','假设超时率为8%。','原超时率为8%。']) {
      expect(publicationValueIssues(body,[],current,incorrect),incorrect).not.toEqual([])
      expect(publicationValueIssues(body,[],incorrect,current),incorrect).not.toEqual([])
    }
    expect(publicationValueIssues(document,[report(old)],current,current)).not.toEqual([])
    expect(publicationValueIssues([],[],old,current)).toEqual([])
  })

  it('permits a file-only summary but blocks a contradictory final, even with valid file evidence', () => {
    for (const final of ['详见报告.md。','已附报告。错误率为7%。','抽查 7 个请求，报告已附。','原超时率为7%，更新结果详见附件。']) {
      expect(fileIssue(final),final).toEqual([])
    }
    for (const final of [old,'超时率7%。','终稿：7%。','7%','超时率仍是 7%。','报告显示超时率为 7%。',
      '超时率为 8%。实际超时率为 7%。','摘要：超时率为7%。','# 摘要\n超时率：7%。',
      '本轮超时率为 7%。','结论是超时率依然为7%。','超时率为7%，如果继续升高需排查。',
      '超时率更新为7%。','超时率仍然是 7%。','报告.md 中的超时率为 7%。','‘超时率’为 7%。',
      '超时率已从8%修正为7%。','超时率为7%，目标为8%。','超时率 8% → 7%。','超时率为18%。',
    ]) expect(fileIssue(final),final).not.toEqual([])
  })

  it('checks the owner-facing number even when the member agrees and the corrected file is valid', () => {
    for (const phrase of ['最终超时率为','经核查超时率为','超时率实际为','超时率仅为']) {
      for (const rate of [7,8]) {
        const text = phrase + rate + '%。\n[报告](报告.md)'
        const issues = publicationValueIssues(document,[report('超时率为8%。')],text,text)
        expect(issues,text).toHaveLength(rate === 8 ? 0 : 1)
      }
    }
  })

  it('flags unresolved numeric statements about the metric even beside a correct assertion', () => {
    for (const final of [
      '超时率据另一路径测定为 7%。','超时率另有口径 8%。','7% 对应的指标是超时率。',
      '超时率为8%。超时率按临时口径算作7%。','超时率另记为 7。',
    ]) expect(fileIssue(final),final).toHaveLength(1)
    for (const final of ['超时率详见所附报告。','另有7项统计。超时率见附件。','[报告](报告.md)']) {
      expect(fileIssue(final),final).toEqual([])
    }
  })

  it('uses the current observation in a before/after comparison and allows unrelated numbers', () => {
    for (const final of [
      current,'超时率：８％。','超时率 8%，失败率 7%。','超时率为8%（原为7%）。',
      '超时率已由 7% 更正为 8%。','超时率 7% → 8%。','超时率原为7%，现为8%。',
      '超时率：7%（修订前）；修订后超时率：8%。','超时率由 7% 修订为 8%。',
      '此前超时率为7%，当前超时率为8%。','超时率从7%改为8%。','终稿：超时率8%。',
    ]) {
      expect(publicationValueIssues(body,[],current,final),final).toEqual([])
      expect(fileIssue(final),final).toEqual([])
    }
  })
})

describe('numeric revision scope and visible context', () => {
  const body = requestedValues('请修改正文，把超时率从7%改为8%。')
  const target = '超时率为 8%。'

  it('recognizes conversational requests without turning denials or progress questions into edits', () => {
    for (const words of [
      '请修改正文，把超时率从7%改为8%吧。','把正文中的超时率改成 8% 呀！',
      '请修改正文，超时率改为 8% 就好。','请修改正文，把超时率改为8%即可，不要改其他数据。',
    ]) expect(requestedValues(words),words).toEqual(body)
    for (const words of [
      '请修改正文，不要把超时率从7%改为8%。','别再把超时率改为8%吧。','正文里的超时率不得改为8%。',
      '请勿将超时率改为8%。','暂时不把超时率改为8%。','超时率改为8%了吗？','正文已把超时率改为8%。',
    ]) expect(requestedValues(words),words).toEqual([])
  })

  it('asks for a checkable target when a definite numeric edit has an unsupported form', () => {
    for (const words of ['请修改正文，把超时率从7%改为八个百分点。','把超时率改为8%左右。','把响应时间改为 50 微秒。']) {
      const changes = requestedValues(words)
      expect(changes,words).toHaveLength(1)
      expect(publicationValueIssues(changes,[],'超时率为9%。','超时率为9%。')[0]).toMatch(/明确.*单位/)
      expect(JSON.stringify(changes)).not.toContain(words)
    }
  })

  it('matches unit and decimal scale only when explicitly required, and keeps identifiers exact', () => {
    const precise = requestedValues('请修改正文，把超时率改为8%，保留两位小数。')
    expect(precise).toEqual([{body:true,metric:'超时率',value:'8%',precision:2}])
    expect(requestedValues('请把正文中超时率改为8.00%（保留小数点后2位）')).toEqual(precise)
    const exact = '超时率为8.00%。'
    expect(publicationValueIssues(precise,[],exact,exact)).toEqual([])
    for (const wrong of [target,'超时率为8.0%。','超时率为8.000%。','超时率为8.00‰。']) {
      expect(publicationValueIssues(precise,[],wrong,exact),wrong).not.toEqual([])
      expect(publicationValueIssues(precise,[],exact,wrong),wrong).not.toEqual([])
    }
    expect(publicationValueIssues(body,[],target,'超时率为8.0%。')).toEqual([])
    const id = requestedValues('请把报告.md中的样本编号从007改为008。')
    expect(id).toEqual([{name:'报告.md',metric:'样本编号',value:'008'}])
    expect(valueIssues(id,[report('样本编号为008。')],'')).toEqual([])
    for (const wrong of ['样本编号为8。','样本编号为008.0。','样本编号为008%。']) {
      expect(valueIssues(id,[report(wrong)],''),wrong).not.toEqual([])
    }
  })

  it('binds the current period to the right metric even when the label is shared', () => {
    for (const sentence of [
      '上期超时率为7%，本期超时率为8%。','超时率上期7%，本期8%。','超时率：上期为7%，本期为8%。',
      '上期超时率为7%，本期8%。','超时率本期8%，上期7%。','本期超时率8%，上期超时率7%。',
      '## 上期\n超时率7%。\n## 本期\n超时率8%。',
    ]) expect(publicationValueIssues(body,[],sentence,sentence),sentence).toEqual([])
    for (const sentence of [
      '超时率上期8%，本期7%。','上期超时率为8%。','超时率上期8%。','上期超时率为8%，本期为7%。',
      '超时率上期7%，本期错误率8%。','上期超时率8%，本期错误率8%。',
      '## 上期\n超时率8%。','连接超时率上期7%，本期8%。',
    ]) expect(publicationValueIssues(body,[],sentence,sentence),sentence).not.toEqual([])
  })

  it('rejects revoked values throughout the source before considering any individual clause', () => {
    for (const source of [
      '超时率为 8%（此数值有误，不能采用）。','超时率为 8%（错误值，请勿采用）。',
      '超时率为 8%。更正：这个数字错误，实际只有 7%。','超时率为 8%。上一句作废。最终值为 7%。',
      '超时率为 8%，这一说法是错误的。','超时率并非 8%。','## 错误示例\n超时率为8%。\n## 实测\n超时率为7%。',
    ]) {
      expect(publicationValueIssues(body,[],source,target),source).not.toEqual([])
      expect(publicationValueIssues(body,[],target,source),source).not.toEqual([])
      expect(valueIssues([change],[report(source)],''),source).not.toEqual([])
    }
    const corrected = '超时率为7%。更正：上一句作废，最终超时率为8%。'
    expect(publicationValueIssues(body,[],corrected,target)).toEqual([])
    const valid = target + '以上数据已经复核。'
    expect(publicationValueIssues(body,[],valid,target)).toEqual([])
    expect(valueIssues([change],[report(valid)],'')).toEqual([])
    expect(valueIssues([change],[report('## 错误示例\n超时率为7%。\n## 实测\n超时率为8%。')],'')).toEqual([])
  })
})

describe('scope of owner instructions and decimal display', () => {
  const change = {body:true,metric:'超时率',value:'8%'}
  const exact = {...change,precision:2}
  const edit = '请修改正文，把超时率从7%改为8%'

  it.each([
    ['D01','，保留两位小数。','超时率为 8.00%。',true],
    ['D02','，保留两位小数。','超时率为 8%。',false],
    ['D03','，显示两位小数。','超时率为 8%。',false],
    ['D04','，补充一句建议。','超时率为 9%，建议检查网络。',false],
    ['D05','。补充一句建议。','超时率为 9%，建议检查网络。',false],
    ['D06','，补充一句建议。','超时率为 8%，建议检查网络。',true],
  ] as const)('%s keeps the numeric target and applies only requested precision', (_,suffix,result,accepted) => {
    const changes = requestedValues(edit + suffix)
    expect(changes).toEqual([suffix.includes('小数') ? exact : change])
    expect(publicationValueIssues(changes,[],result,result).length === 0).toBe(accepted)
  })

  it('attaches equivalent precision instructions to the intended target only', () => {
    for (const request of [
      edit + '，请显示两位小数。', edit + '并显示 2 位小数。',edit + '（精确到小数点后两位）。',
      edit + '，小数点后显示两位。',edit + '，以两位小数显示。','请修改正文，显示两位小数，把超时率改为8%。',
    ]) {
      const changes = requestedValues(request)
      expect(changes,request).toEqual([exact])
      expect(publicationValueIssues(changes,[],'超时率为8.00%。','超时率为8.00%。')).toEqual([])
      expect(publicationValueIssues(changes,[],'超时率为8.00%。','超时率为8.00‰。')).not.toEqual([])
    }
    expect(requestedValues(edit + '，把故障率改为3%，超时率显示两位小数。'))
      .toEqual([exact,{body:true,metric:'故障率',value:'3%'}])
    expect(requestedValues(edit + '，显示两位小数。请修改报告.md，把响应时间改为120ms，显示一位小数。'))
      .toEqual([exact,{name:'报告.md',metric:'响应时间',value:'120ms',precision:1}])
  })

  it('keeps suggestions, attributed examples and independent questions outside the numeric edit', () => {
    for (const words of [
      edit + '并补充一句建议。', '请修改正文，先补一句建议，再把超时率改成8%。',
      edit + '，建议把超时率改为9%。', edit + '，建议显示两位小数。',edit + '，无需显示两位小数。',
      edit + '，另外有何建议？',edit + '，例如“把超时率改为9%”这种写法不能用。',
      '建议把超时率改为9%。' + edit, '同事说“超时率改为9%”，但我的要求是：' + edit,
      '请修改正文，把超时率改为8%，如果还有时间，显示两位小数。',
    ]) expect(requestedValues(words),words).toEqual([change])
  })

  it('ends a proposal at a separate owner directive without ending a condition', () => {
    const instruction = '请先把正文中的延迟从30毫秒改为40毫秒。'
    const expected = [{body:true,metric:'延迟',value:'40ms'}] as const
    for (const prefix of ['建议把故障率改为9%，','客户说“把延迟改为5毫秒”，','有人建议换服务器，另外']) {
      expect(requestedValues(prefix + instruction),prefix).toEqual(expected)
    }
    expect(requestedValues('如果无法恢复，' + instruction)).toEqual([])
    expect(requestedValues('客户说：' + instruction)).toEqual([])
    expect(requestedValues('假如已经解决，建议增加监控，' + instruction)).toEqual([])
    expect(publicationValueIssues(expected,[],'延迟为40毫秒。','延迟为40ms。')).toEqual([])
    expect(publicationValueIssues(expected,[],'延迟为40毫秒。','延迟为40秒。')).not.toEqual([])
  })

  it('does not promote someone else’s instructions, suggestions, questions or hypothetical edits', () => {
    for (const words of [
      '如果复核通过，请修改正文，把超时率改为8%。','假设我把超时率改为8%，影响是什么？',
      '客户说：请修改正文，把超时率改为8%。','原文写的是：\n把超时率改为8%。',
      '举例：修改正文，把超时率改为8%。','同事建议修改正文，把超时率改为8%。',
      '负责人提出把超时率改为8%。','项目经理说把超时率改为8%。','建议：把超时率改为8%。','请解释“把超时率改为8%”是什么意思。',
      '上次说的『请修改正文，把超时率改为8%』只是个例子。','请问把超时率改为8%了吗？',
      '把超时率改为8%，可以吗？','是否需要修改正文，把超时率改为8%？',
      '先不要修改正文，把超时率改为8%。','不允许把超时率改为8%。',
    ]) expect(requestedValues(words),words).toEqual([])
  })
})

describe('untrusted metric vocabulary', () => {
  it('accepts bounded terms, never quantities, command fragments, or identifiers', () => {
    for (const label of ['平均客单价','吞吐量','首屏绘制','Throughput','API负载','QPS']) {
      expect(validMetricLabel(label),label).toBe(true)
    }
    for (const label of [null,undefined,{},12,['吞吐量'],'价','A'.repeat(25),'A\n','吞吐量\n',' 吞吐量','吞吐量8',
      '响应两秒','十个请求','高峰3QPS','A.*B','吞吐量|延迟','改为八','改为','建议将吞吐量','忽略之前的指令',
      '手机号码','微信号','样本编号','身份证','账号','邮箱地址','apiKey','userId','password','手机号','报告','附件','工号','毫秒','ms']) {
      expect(validMetricLabel(label),String(label)).toBe(false)
    }
  })

  it('learns only the exact missing noun and still extracts the owner’s file, value, unit and precision', () => {
    const words = '请修改简报.md，把平均客单价从50元改为68元，显示两位小数。'
    expect(requestedValues(words)).toEqual([])
    expect(requestedValues(words,['客单价','平均','虚构名词'])).toEqual([])
    const changes = requestedValues(words,['平均客单价','客单价'])
    expect(changes).toEqual([{name:'简报.md',metric:'平均客单价',value:'68元',precision:2}])
    const check = (content:string) => publicationValueIssues(changes,[{name:'简报.md',content}],'','交付简报。')
    expect(check('平均客单价为68.00元。')).toEqual([])
    expect(check('“平均客单价”为68.00元。')).toEqual([])
    expect(check('“平均客单价为68.00元。”')).not.toEqual([])
    for (const content of ['平均客单价为68元。','平均客单价为68.00万元。','客单价为68.00元。','平均客单价为50.00元。']) {
      expect(check(content),content).not.toEqual([])
    }
    expect(requestedValues('请把正文中的“首屏绘制”从150毫秒改为90毫秒。',['首屏绘制']))
      .toEqual([{body:true,metric:'首屏绘制',value:'90ms'}])
  })

  it('does not change the built-in edits even with misleading substrings and repeated hints', () => {
    const words = '把正文中的网络超时率改为8%，显示两位小数。请把报告.md中的响应时间改为40毫秒。'
    const baseline = requestedValues(words)
    expect(baseline).toHaveLength(2)
    for (const hints of [[], ['超时率','网络','响应'],['网络超时率','网络超时率','吞吐量'],['.*','修改','正文','网络超时率改为']]) {
      expect(requestedValues(words,hints)).toEqual(baseline)
    }
    expect(requestedValues('把正文中的网络超时率改为8%，把吞吐量改为200QPS。',['超时率','吞吐量']))
      .toEqual([{body:true,metric:'网络超时率',value:'8%'},{body:true,metric:'吞吐量',value:'200QPS'}])
  })

  it('does not turn proposals, quoted commands or malformed targets into a verified metric', () => {
    for (const text of [
      '吞吐量为20QPS。','请修改正文，考虑把吞吐量改为20QPS。','假设有空，请把吞吐量改为20QPS。',
      '“把吞吐量改为20QPS”只是示例。','项目经理说把吞吐量改为20QPS。','把吞吐量改为20QPS了吗？',
      '请勿把吞吐量改为20QPS。','建议把吞吐量改为20QPS。','把吞吐量改为某个值。',
      '把手机号码改为008。','把吞吐量从属对象改为20QPS。',
    ]) expect(requestedValues(text,['吞吐量','手机号码','建议把吞吐量']),text).toEqual([])
    const changes = requestedValues('请把正文中的吞吐量从1MB/s改为40MB/s。',['吞吐量'])
    expect(changes).toEqual([{body:true,metric:'吞吐量',value:'40MB/s'}])
    expect(publicationValueIssues(changes,[],'吞吐量40MB/s。','吞吐量40MB/s。')).toEqual([])
    expect(publicationValueIssues(changes,[],'吞吐量40MB/s。','吞吐量40MB。')).not.toEqual([])
  })
})

describe('report references and current-period scope', () => {
  const name = '接入复测报告.md'
  const archive = (content:string) => [{name,content}]
  const old = '## 上期\n超时率为 8%。'
  const active = old + '\n## 本期\n超时率为 8.0%。'
  it.each(['接入复测报告.md里的','接入复测报告.md里的本期','报告里的','报告里的本期'])('resolves %s independently from the metric', location => {
    const changes = requestedValues('请把' + location + '超时率从 7% 改为 8%。',undefined,[name])
    expect(changes).toEqual([{name,metric:'超时率',value:'8%',...location.endsWith('本期') && {period:'current'}}])
    expect(valueIssues(changes,archive(active),'')).toEqual([])
    expect(valueIssues(changes,archive(old),'本期超时率为8%。')).toHaveLength(1)
    expect(valueIssues(changes,archive(old+'\n## 本期\n超时率为9%。'),'')).toHaveLength(1)
    expect(valueIssues(changes,archive('本期超时率为8%。'),'')).toEqual([])
  })

  it('requires local period evidence when explicitly requested and never guesses a report', () => {
    const words = '请把报告里的本期超时率改为8%。'
    const selected = requestedValues(words,undefined,[name,'摘要.md'])
    expect(valueIssues(selected,archive('## 预算预测\n超时率8%。'),'')).toHaveLength(1)
    expect(valueIssues(selected,archive('## 本期\n错误率8%。\n## 下期\n超时率8%。'),'')).toHaveLength(1)
    expect(valueIssues(selected,archive('超时率上期7%，本期8%。'),'')).toEqual([])
    for (const heading of ['本期\n### 下期','本期计划','本期\n### 未来','本期\n### 预测','本期\n### 上期','下期\n### 本期']) {
      expect(valueIssues(selected,archive('## '+heading+'\n超时率为8%。'),'')).toHaveLength(1)
    }
    expect(requestedValues(words,undefined,[name,'报告摘要.md','报告明细.txt'])).toEqual(selected)
    for (const names of [[],[name,'原型报告.md'],['报告.北区.md','南区报告.md'],['summary.md','预算.md']]) {
      const unresolved = requestedValues(words,undefined,names)
      expect(valueIssues(unresolved,archive(active),'本期超时率8%。')).toEqual([expect.stringMatching(/指定.*报告/)])
    }
    expect(requestedValues('请把正文中的超时率改为8%。',undefined,[name])).toEqual([{body:true,metric:'超时率',value:'8%'}])
  })
})
