(() => {
  const demo = document.getElementById('library-demo')
  const control = name => demo.querySelector('#library-demo-' + name)
  const records = [
    {id:'plan', title:'接入排查与验证方案', source:'交付文档 · 接入修复工单 · 工程师', tags:['接口排查'],
      body:'先复核新接入点是否可用，再比对新旧入口的响应。验收前确认可以恢复到原配置，并在工单里记录实际结果。', state:'saved'},
    {id:'review', title:'项目复盘的两个问题', source:'群聊原话 · 研发复盘 · 研究员', tags:['成长','思考'],
      body:'对照当时掌握的材料，回看哪一步最影响判断。下一次遇到相似选择时，要多收集哪一条依据？', state:'saved'},
  ]
  const suggestion = {id:'check', title:'上线前的回归检查', source:'群聊原话 · 发布复核 · 验收顾问', tags:['回归检查'],
    body:'先跑一遍旧入口的通路，再核对新入口的通过条件。检查结果和原验收口径放在一起，便于交接。', state:'saved'}
  const tabs = [...demo.querySelectorAll('[data-material-tab]')]
  const search = control('search')
  const list = control('list'), rows = control('items')
  const detail = control('record'), title = control('record-title')
  const editor = control('editor'), input = control('tags')
  const picker = control('picker'), attach = control('attach')
  const confirm = control('confirm'), status = control('status')
  let tab = 'saved', current, correction

  const normalize = text => text.normalize('NFKC').trim().toLowerCase()
  function tagsInto(list, tags) {
    list.replaceChildren(...tags.map(label => {
      const chip = document.createElement('li')
      chip.textContent = label
      return chip
    }))
    list.hidden = !tags.length
  }

  function choice(record, pick, compact = false) {
    const row = document.createElement('li'), button = document.createElement('button')
    const name = document.createElement('strong')
    button.type = 'button'
    button.setAttribute('aria-label', record.title)
    name.textContent = record.title
    button.append(name)
    button.addEventListener('click', () => pick(record))
    row.append(button)
    if (!compact) {
      const source = document.createElement('small'), tags = document.createElement('ul')
      source.textContent = record.source
      tags.className = 'library-demo-tags'
      button.append(source)
      tagsInto(tags,record.tags)
      row.append(tags)
    }
    return row
  }

  function renderList() {
    const query = normalize(search.value).split(/\s+/).filter(Boolean)
    const matches = records.filter(record => record.state === tab &&
      query.every(term => normalize([record.title,record.body,...record.tags].join(' ')).includes(term)))
    rows.replaceChildren(...matches.map(record => choice(record,open)))
    if (!matches.length) {
      const empty = document.createElement('li')
      empty.textContent = query.length ? '没有符合搜索条件的资料。'
        : '还没有已保存的资料。'
      rows.append(empty)
    }
  }

  function showList(focus = true) {
    current = undefined
    detail.hidden = true
    list.hidden = false
    tabs.forEach(button => button.setAttribute('aria-pressed',String(button.dataset.materialTab === tab)))
    renderList()
    if (focus) tabs.find(button => button.dataset.materialTab === tab).focus()
  }

  function open(record) {
    current = record
    list.hidden = true
    detail.hidden = false
    title.textContent = record.title
    control('record-source').textContent = record.source
    control('record-body').textContent = record.body
    tagsInto(control('record-tags'),record.tags)
    editor.hidden = true
    control('record-actions').hidden = false
    control('save').hidden = record.state !== 'candidate'
    control('delete').hidden = record.state !== 'saved'
    status.textContent = ''
    title.focus()
  }

  function changePicker(open) {
    picker.hidden = !open
    attach.setAttribute('aria-expanded',String(open))
    if (!open) return
    picker.replaceChildren(...records.filter(record => record.state === 'saved').map(record => choice(record, selected => {
      const cite = control('citation')
      cite.textContent = '待发送 · ' + selected.title
      cite.hidden = false
      changePicker(false)
      attach.focus()
      status.textContent = '已加入这条消息的草稿。'
    },true)))
  }

  search.addEventListener('input',renderList)
  tabs.forEach(button => button.addEventListener('click', () => { tab = button.dataset.materialTab; showList() }))
  control('back').addEventListener('click', () => showList())
  control('edit').addEventListener('click', () => {
    input.value = current.tags.join('，')
    control('record-actions').hidden = true
    editor.hidden = false
    input.focus()
  })
  control('edit-cancel').addEventListener('click', () => { open(current); control('edit').focus() })
  editor.addEventListener('submit', event => {
    event.preventDefault()
    const tags = [...new Set(input.value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean))].slice(0,8)
    const changed = JSON.stringify(tags) !== JSON.stringify(current.tags)
    current.tags = tags
    if (changed && current.id === 'plan') correction = tags.slice(0,2)
    open(current)
    status.textContent = changed ? '标签已保存。' : '标签已核对。'
  })

  control('suggest').addEventListener('click', () => {
    const previous = records.find(record => record.id === suggestion.id)
    const tags = correction ?? suggestion.tags
    if (previous) previous.tags = [...tags]
    else records.push({...suggestion,tags:[...tags]})
    control('suggest').disabled = true
    tab = 'saved'
    search.value = ''
    showList()
    changePicker(!picker.hidden)
    status.textContent = correction === undefined ? '已从原话存为资料，后台补上了标签。' : '已从原话存为资料，标签沿用了你刚才的修正。'
  })
  control('save').addEventListener('click', () => {
    current.state = 'saved'
    if (current.id === suggestion.id) control('suggest').disabled = true
    tab = 'saved'
    search.value = ''
    showList()
    changePicker(!picker.hidden)
    status.textContent = '已存为资料。'
  })

  control('delete').addEventListener('click', () => {
    control('confirm-copy').textContent = '从资料库删除《' + current.title + '》。原始记录仍可从出处查看。'
    confirm.returnValue = ''
    confirm.showModal()
  })
  confirm.addEventListener('close', () => {
    if (confirm.returnValue !== 'delete') return
    records.splice(records.indexOf(current),1)
    if (current.id === 'plan') correction = undefined
    showList()
    changePicker(!picker.hidden)
    status.textContent = '资料已删除。'
  })
  attach.addEventListener('click', () => changePicker(picker.hidden))
  picker.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return
    changePicker(false)
    attach.focus()
  })
  renderList()
  control('frame').hidden = false
})()
