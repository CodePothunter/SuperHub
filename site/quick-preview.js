// Each choice replays the same starting point with a different decision.
(() => {
  const examples = [
    {
      name: '分工', title: '三路调研，五个回合够吗？',
      context: '评估一个开源项目。技术、产品、生态各查一次，再请两人独立核查，最后汇总。',
      flow: ['调研 × 3', '独立核查 × 2', '汇总 × 1'],
      hint: '每步按一回合试算。选一种安排，看看能否派工。',
      choices: [
        ['5 回合串行', '还差 1 回合。串行只改变先后顺序，三项调研都保留。'],
        ['增至 6 回合', '刚好够。确认分工并通过权限检查后，先调研，再双审，最后汇总。'],
      ],
    },
    {
      name: '报价', title: '两家都报 300 元，能交吗？',
      context: '你要甲的本月已核实报价和运费说明。甲的价格还在核实。乙已确认自己的报价，运费另计。',
      flow: ['甲 · 待核实', '乙 · 已确认', '等甲补件'],
      hint: '哪份补件能让研究员交付这份报价？',
      choices: [
        ['乙再确认一次', '仍缺甲的依据。金额相同，乙的确认也只能用于乙。'],
        ['甲确认价和运费', '甲补交原文「本月报价 300 元已核实，运费另计」。可按此交付，含运费总价仍未知。'],
      ],
    },
    {
      name: '幕僚', title: '换个模型，会影响谁？',
      context: '「谋士」同时参加研发和访谈。「访谈员」是访谈项目的专属成员。你准备在群里调整执行设置。',
      flow: ['选择成员', '看作用范围', '调整模型'],
      hint: '试着选一位成员，看看哪些工作区会跟着变。',
      choices: [
        ['改全局谋士', '研发和访谈都会使用新设置。谋士在两个项目里各自的职责保留。'],
        ['改专属访谈员', '只有访谈项目受影响。群里只能调整已加入本区的成员。'],
      ],
    },
    {
      name: '回执', title: '写入超时，要再发一次吗？',
      context: '每天 9 点运行的链接器在周一暂停，写入结果不明。现在是周三上午 10 点，你已查过目标服务。',
      flow: ['周一 · 存疑', '周二 · 待办', '周三 · 待办'],
      hint: '打开回执不会补跑。根据目标服务的实际记录选择。',
      choices: [
        ['周一已写入', '跳过周一，从周二开始逐时段补跑，避免重复写入周一的日报。'],
        ['周一未写入', '从周一开始逐时段补跑。若仍无法核实，请保留暂停状态。'],
      ],
    },
    {
      name: '经验', title: '手册里的规则，谁来记？',
      context: '你请群接口人从已授权的采购手册提炼给研究员的经验。原文「询价须注明日期」，仅用于本项目询价。',
      flow: ['核对原件', '未验证候选', '你来决定'],
      hint: '核对成员、原句、提炼内容和适用范围后，再决定是否采用。',
      choices: [
        ['先暂缓', '候选未生效，接口人不再追问。若同时暂缓了工单，需明确要求恢复。'],
        ['另发完整确认指令', '研究员采用这条经验，效果仍待验证。可在幕僚卡更正或停用。'],
      ],
    },
  ]
  const root = document.getElementById('quick-demo')
  const find = selector => root.querySelector(selector)
  function button(label, onClick) {
    const element = document.createElement('button')
    element.type = 'button'
    element.textContent = label
    element.addEventListener('click', onClick)
    return element
  }
  function select(group, active) {
    for (const item of group.children) item.setAttribute('aria-pressed', String(item === active))
  }
  function show(example, tab) {
    select(find('.quick-tabs'), tab)
    find('h2').textContent = example.title
    find('.quick-context').textContent = example.context
    find('.quick-flow').replaceChildren(...example.flow.map(label => {
      const item = document.createElement('span')
      item.textContent = label
      return item
    }))
    const result = find('.quick-result')
    result.textContent = example.hint
    const actions = find('.quick-actions')
    actions.replaceChildren(...example.choices.map(([label, answer]) => {
      const choice = button(label, () => {
        select(actions, choice)
        result.textContent = answer
      })
      choice.setAttribute('aria-pressed', 'false')
      return choice
    }))
  }
  for (const example of examples) {
    const tab = button(example.name, () => show(example, tab))
    find('.quick-tabs').append(tab)
  }
  show(examples[0], find('.quick-tabs button'))
})()
