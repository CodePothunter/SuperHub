/* Scripted examples only. Keep the original delivery distinct from the candidate. */
(() => {
 const root = document.querySelector('#delivery-demo')
 const get = id => root.querySelector('#delivery-' + id)
 const choices = root.querySelectorAll('[data-case]')
 const repair = get('repair')
 const compare = get('compare')
 const trace = get('trace')
 const ready = {
  name:'接入复测简报',
  request:'把超时率从 7% 改为 8%，保留两位小数，再补一句建议。',
  original:'超时率为 7%。',
  headline:'本期超时率为 8.00%。',
  next:'建议先排查网络，再核对服务端耗时。',
  source:'本期超时率为 8.00%。建议先排查网络，再核对服务端耗时。',
  check:'目标值、两位小数和建议分别满足要求。是否采纳建议，由你决定。'
 }
 const examples = {
  ready,
  history:{
   name:'接入复测报告.md',
   request:'请修改接入复测报告.md，把超时率从 7% 改为 8%。',
   original:'本期超时率为 7%。',
   headline:'还缺本期的实测值。',
   next:'报告里的 8% 写在「上期」下面。研究员需补上本期结果，原报告仍可读。',
   source:'上期 · 超时率为 8%。',
   check:'只在上期数据中找到了 8%，无法用它确认本期结果。',
   repair:'模拟补交本期数据',
   revised:{
    headline:'本期超时率为 8%。',
    next:'本期复测也得到 8%。两期数值相同，报告中保留了各自的时期。',
    source:'上期 · 超时率为 8%。本期 · 超时率为 8.0%。',
    check:'新报告保留上期数据并补入本期实测。没有指定小数位数，8.0% 与 8% 等价。'
   }
  },
  scope:{
   name:'测试环境验收简报',
   request:'请修改正文，重新提交本次最终结论。',
   original:'第一轮已完成三项接入测试。',
   headline:'还缺“仅限测试环境”。',
   next:'拟交回的正文只写了“验收通过”。需要把这句话适用的环境一起写出来。',
   source:'验收通过。仅限测试环境。',
   check:'成员给出了适用条件，拟交付的正文却省掉了它，可能让人误以为生产环境也通过了验收。',
   repair:'模拟补回适用条件',
   revised:{
    headline:'验收通过。仅限测试环境。',
    next:'这份结论不能用来判断生产环境是否可用。',
    check:'正式正文保留了成员说明的适用条件。原文和限制可以一起读到。'
   }
  },
  timeout:{
   name:'接入复测简报',
   request:'请把正文里的超时率从 7% 改为 8%。',
   original:'超时率为 7%。',
   headline:'经复查，超时率为 8%。',
   next:'已采用核实过的原句。你可以直接阅读，无需等待改写结果。',
   source:'成员原句为“经复查，超时率为 8%。”接口人提议简写为“超时率为 8%。”',
   check:'只对这一句的措辞最多等 4 秒。未及时确认等价时，重新核对原句。本例中原句可独立交付，迟到的回复不会改写它。'
  }
 }

 let current = ready
 function showTrace(open) {
  trace.hidden = !open
  compare.setAttribute('aria-expanded', String(open))
  compare.textContent = open ? '收起核对过程' : '查看核对过程'
 }

 function render(repaired = false) {
  const state = repaired ? {...current, ...current.revised} : current
  const pending = Boolean(current.repair) && !repaired
  for (const choice of choices) {
   choice.setAttribute('aria-pressed', String(examples[choice.dataset.case] === current))
  }
  get('name').textContent = state.name
  get('request').textContent = state.request
  get('result').classList.toggle('is-pending', pending)
  get('status').textContent = pending ? '待补交 · 保留第 1 版' : repaired ? '补交完成 · 第 2 版待你收单' : '第 2 版 · 待你收单'
  get('headline').textContent = state.headline
  get('next').textContent = state.next
  repair.hidden = !pending
  repair.textContent = pending ? state.repair : ''
  trace.replaceChildren()
  const rows = [['第 1 版',state.original]]
  if (repaired) rows.push(['首次退回',current.check])
  rows.push(['本轮材料',state.source],['核对结果',state.check])
  for (const [label,value] of rows) {
   const term = document.createElement('dt')
   const detail = document.createElement('dd')
   term.textContent = label
   detail.textContent = value
   trace.append(term,detail)
  }
 }

 for (const choice of choices) {
  choice.disabled = false
  choice.addEventListener('click', () => {
   if (current === examples[choice.dataset.case]) return
   current = examples[choice.dataset.case]
   showTrace(false)
   render()
  })
 }
 compare.disabled = false
 compare.addEventListener('click', () => showTrace(trace.hidden))
 repair.addEventListener('click', () => {
  render(true)
  compare.focus({preventScroll:true})
 })
 const mark = document.getElementById('notice-mark')
 const readState = document.getElementById('notice-state')
 mark.hidden = false
 mark.addEventListener('click', () => {
  mark.hidden = true
  readState.textContent = '✓ 已读'
  document.querySelector('#notice-demo a').focus({preventScroll:true})
 })
 document.querySelector('#notice-demo a').addEventListener('click', () => {
  current = ready
  showTrace(false)
  render()
 })
 get('reset').disabled = false
 get('reset').addEventListener('click', () => {
  mark.hidden = false
  readState.textContent = ''
  current = ready
  showTrace(false)
  render()
 })
 render()
})()
