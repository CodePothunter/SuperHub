import {describe, expect, it} from 'vitest'
import {progressOnly, revisionIntent} from '../src/dsh/workspace-revision.ts'

describe('已交付工单的修订边界', () => {
  it.each([
    '@研究员 修订好了吗？', '写得怎么样了？', '请问修订到哪一步了', '重新提交了没有', '改完了吗', '是否需要修订',
    '修改后有什么变化？', '报告重交了吗', '修订得怎样了', '能否告诉我什么时候重交？', '能不能查一下修订进度',
    '必须配图吗？', '必须提交报告.md 吗', '这版还用重写吗', '怎么改成这种格式', '需要重交？', '再发一版？',
    '不要再改了', '先别重交', '暂时不用改成新版', '不需要重新提交', '不是让你重写，只想看进度', '请勿修改，保持现状',
    '如果要重写，先告诉我', '刚才说的是“请重新修订”，只是举例。', '已经修订完成。', '已按要求重交。', '修订已经完成', '修订完成了吗？',
    '重交这件事怎么样了', '请问修订还有多久能好', '什么时候能把修订稿交给我', '请检查是否已重新提交',
    '只想知道修订进展，不要再发一版。', '我说的是“请重写”，不是让你重写。', '已经重新提交了文件。', '重交过了。', '改成新标题了吗？', '要不要改成两版？',
    'Is the revision ready?', 'Did you resubmit', 'Have you revised it yet?', 'When can you send a revised version?',
    'Could you tell me if the rewrite is done?', 'Any update on the revised draft?', 'How is the revision going',
    'Please update me.', 'Can you give me an update on the revised report?', 'Is it ready?',
    'Please do not revise it.', "Don't rewrite the report", 'No need to resend it.', 'If we rewrite it, how long will it take?',
  ])('查询、否定或转述不会直接重交 (%s)', text => {
    expect(revisionIntent(text)).toMatchObject({request:false,progress:true,ambiguous:false})
  })

  it.each([
    '@研究员 请重新修订并再次交给我', '按新数据修订', '这版还有点长，请精简后再发给我一版。',
    '请扩写正文。', '请把报告.md扩写到100字以上', '请控制在100字以内', '请写短一点', '请展开论述', '请撤销字数限制', '不再要求精简',
    '请压缩到 300 字再发', '改成三天计划', '换成修订后的实测图', '补上实验再发', '补上图片后重交',
    '必须配图', '必须提交报告.md', '请重新出一版', '请补个附件', '请把报告精简到两页然后发给我', '请根据意见重新整理', '请补一张图', '请追加一个数据文件', '再附上对应的图', '补入新数据', '请收窄材料范围',
    '撤销必须配图的要求', '取消提交附件的要求，重新交付', '请去掉配图要求',
    '能不能帮我精简后再发一版？', '麻烦把标题改为「月报」', '可以帮我重写一下吗？', '能否重新提交？',
    'Please shorten it and send me a revised version.', 'Revise this using the new data.', 'Add an image to the report.',
    'Could you please rewrite it?', 'Can you send me a shorter version?', 'Please attach report.md.',
    'Drop the requirement for a chart.', 'Please resubmit the report.', 'The report must include a chart.', 'You must submit report.md.',
    'Would you mind rewriting the introduction?', 'Can you please add the missing file?',
  ])('明确要求生成新版本 (%s)', text => {
    expect(revisionIntent(text)).toMatchObject({request:true,progress:false,ambiguous:false})
  })

  it.each(['这版还有点长。', '感觉缺了点什么', '标题中出现“重新提交”几个字', '附件在这里', '这份修订稿很棒', '修改得不错', '修订稿写得不错。', '重写的部分很好。', '这版配图不太合适', 'The new draft is a bit long.', 'Looks good!'])(
    '反馈本身没有授权重交 (%s)', text => {
      expect(revisionIntent(text)).toMatchObject({request:false,progress:false,ambiguous:true})
    })

  it.each(['只换图，其余不变', '只改第二张图，其他附件沿用', '只替换结果图，其余附件沿用', '只修改这份文件，其他保持不变', '请重交，保留其余附件',
    'Replace only the chart, keep the rest unchanged.', 'Please only update the image.'])('只改局部时保留其余附件 (%s)', text => {
    expect(revisionIntent(text)).toMatchObject({request:true,inherit:true})
  })
  it('普通重交不继承旧附件', () => {
    expect(revisionIntent('请重新修订')).toMatchObject({request:true,inherit:false})
  })
})

describe('仅进度或完成声明不能替代交付内容', () => {
  it.each([
    '', '  \n', '收到。', '还在处理中，稍后交稿。','已收到，正在处理。','请耐心等待。','请稍等片刻。','报告已附上。', '正在处理，稍后提交。', '目前仍在整理中，请稍等。', '正在修订，稍后重新提交。',
    '我还在写，明天交稿。', '已经完成了。', '已按要求修订并重新提交，请查收。', '已交付。', '完成，见附件。', '报告已完成。', '已完成修订。', '已按要求完成，稍后会提交。', '修订中，请稍后。', '正在修改，完成后发给你。',
    '正在整理，预计明天会提交报告。', '已经重新提交了文件。', '已完成任务。', '已经处理完毕。',
    '**工单回报**\n\n已完成。', 'Done.', 'Completed as requested.', 'Still working on it. I’ll send it shortly.',
    'I am revising the report.', 'The report is ready.', 'Completed and submitted.', 'Working on it. I will deliver it soon.', 'Submitted. Please check the attachment.',
  ])('拒绝空白或只有状态的回报 (%s)', text => {
    expect(progressOnly(text)).toBe(true)
  })
  it.each(['第一稿', '第二版：统一使用指定材料。', '报告', '红色', '42', '3.14', '北京', '通过', '未发现异常。',
    '已完成。结论：差异为 2%。', '已核对，三项数据一致。', '正在处理的是 3 号样本。', '[报告](报告.md)', '![配图](结果.png)',
    'Blue.', 'No changes found.', 'The result is 42.', 'Done. Two entries disagree.'])('保留简短实质内容 (%s)', text => {
    expect(progressOnly(text)).toBe(false)
  })
})

describe('混合指令按分句核对，不把否定和问题当成删除授权', () => {
  it.each([
    '只读检查，不要修改项目，必须提交报告.md。', '不要配图，必须提交报告.md', '无需配图', '取消配图',
    '撤销必须配图的要求', '删除报告.md，其余要求不变', '请去掉截图', '不再需要附件',
    '当前进度如何？请精简后重交。', '先汇报进度，必须配图。', '必须提交报告.md，另外说一下现在的进展。',
    'Do not edit the project. Please attach report.md.', 'Any updates? Please include a diagram.',
  ])('识别独立明确的交付调整 (%s)', text => {
    expect(revisionIntent(text)).toMatchObject({request:true,progress:false,ambiguous:false})
  })
  it.each([
    '不需要重新提交', '不要取消配图要求', '如果取消文件，取消配图要求', '取消配图了吗？', '不取消配图要求',
    '请问，取消配图了吗？', '能否取消配图要求？', '不要删除报告.md', '不要修改项目，先告诉我进展。',
    '假设进度延误，删除报告.md。', 'If the draft is ready, drop the chart requirement.',
  ])('没有明确授权时保持当前版本和约定 (%s)', text => {
    expect(revisionIntent(text)).toMatchObject({request:false,progress:true,ambiguous:false})
  })
  it.each(['还在处理中，稍后提交终稿。','正在撰写，预计下午交稿。','已接单，稍后交稿。'])(
    '含有预计提交时间的状态并非成稿 (%s)', text => {
      expect(progressOnly(text)).toBe(true)
    })
})
