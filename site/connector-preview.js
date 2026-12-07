(() => {
  const demo = document.getElementById('connector-demo')
  const control = name => demo.querySelector('#connector-demo-' + name)
  const goal = control('goal')
  const create = control('create')
  const messages = control('messages')
  const runButton = control('run')
  const status = control('status')
  const vault = control('vault')
  const steps = [...demo.querySelectorAll('.connector-demo-steps li')]
  const samples = {
    work: {
      name: '工作清单',
      tasks: [['项目复盘', '12 月 3 日'], ['整理下周议程', '12 月 4 日']],
    },
    personal: {
      name: '个人清单',
      tasks: [['归还图书', '12 月 5 日'], ['准备周末采购', '12 月 6 日']],
    },
  }
  let started = false
  let selected
  let keyState = 'unbound'
  let runs = 0
  let scheduled = false
  let processed = false
  let returnFocus

  function addMessage(author, copy, own = false) {
    const message = document.createElement('div')
    const avatar = document.createElement('img')
    const body = document.createElement('div')
    const name = document.createElement('b')
    const content = document.createElement('p')
    message.className = own ? 'connector-demo-message own' : 'connector-demo-message'
    avatar.src = own ? 'assets/plane.svg' : 'assets/hub-small.svg'
    avatar.alt = ''
    name.textContent = author
    content.textContent = copy
    body.append(name, content)
    message.append(avatar, body)
    messages.append(message)
  }

  function render() {
    const bound = keyState === 'bound'
    const step = bound ? 3 : selected ? 2 : started ? 1 : 0
    steps.forEach((item, index) => {
      if (index === step) item.setAttribute('aria-current', 'step')
      else item.removeAttribute('aria-current')
      item.toggleAttribute('data-complete', index < step)
    })
    control('welcome').hidden = started
    control('thread').hidden = !started
    control('choices').hidden = Boolean(selected)
    control('authorization').hidden = !selected
    control('scope').textContent = selected?.name ?? ''
    control('binding').textContent = {
      bound: '示例清单账号', unbound: '待绑定', revoked: '已解除绑定',
    }[keyState]
    control('choose').hidden = bound
    control('choose').textContent = keyState === 'revoked' ? '重新授权' : '选择示例密钥'
    control('manage').hidden = !bound
    runButton.hidden = keyState === 'unbound'
    runButton.textContent = runs ? '再次试运行' : '开始试运行'
    runButton.classList.toggle('primary', bound)
    control('schedule').hidden = scheduled
    control('due').hidden = !scheduled
    control('pause').hidden = !scheduled
  }

  control('fill').addEventListener('click', () => {
    goal.value = '把示例清单里的任务读出来，只看标题和日期。'
    goal.setCustomValidity('')
    goal.focus()
  })
  goal.addEventListener('input', () => goal.setCustomValidity(''))
  goal.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    create.requestSubmit()
  })
  create.addEventListener('submit', event => {
    event.preventDefault()
    const request = goal.value.trim()
    if (!request) {
      goal.setCustomValidity('请描述接入目标，或填入示例。')
      goal.reportValidity()
      return
    }
    started = true
    addMessage('你', request, true)
    addMessage('DSH · 示例', '你想读取哪份清单？我会只取任务标题和日期。')
    render()
    control('choices').querySelector('button').focus()
  })

  demo.querySelectorAll('[data-connector-scope]').forEach(button => {
    button.addEventListener('click', () => {
      selected = samples[button.dataset.connectorScope]
      addMessage('你', button.textContent, true)
      addMessage('DSH · 示例', '我准备了只读操作。先核对范围，再选择这次要用的密钥。')
      render()
      control('choose').focus()
    })
  })

  function openVault(event) {
    returnFocus = event.currentTarget
    const bound = keyState === 'bound'
    control('vault-grant').hidden = !selected
    control('vault-scope').textContent = selected?.name ?? ''
    control('key-status').textContent = bound ? '已绑定到 ' + selected.name : '尚未绑定'
    control('bind').hidden = !selected || bound
    control('unbind').hidden = !bound
    vault.returnValue = ''
    vault.showModal()
    control('close').focus()
  }

  ['keys', 'choose', 'manage'].forEach(name => control(name).addEventListener('click', openVault))
  control('close').addEventListener('click', () => vault.close())
  vault.addEventListener('close', () => {
    switch (vault.returnValue) {
      case 'bind':
        keyState = 'bound'
        status.textContent = '已绑定示例密钥，可以试运行。'
        break
      case 'unbind':
        keyState = 'revoked'
        scheduled = false
        processed = false
        control('liaison').hidden = true
        control('job').textContent = ''
        control('receipt').hidden = true
        status.textContent = '已解除绑定。下次读取需要重新授权。'
        break
      default:
        returnFocus?.focus()
        return
    }
    render()
    runButton.focus()
  })

  runButton.addEventListener('click', () => {
    if (keyState !== 'bound') {
      status.textContent = '本次试运行未执行。请重新授权后再试。'
      return
    }
    runs += 1
    const rows = selected.tasks.map(([title, date]) => {
      const task = document.createElement('li')
      const name = document.createElement('strong')
      const due = document.createElement('span')
      name.textContent = title
      due.textContent = date
      task.append(name, due)
      return task
    })
    control('result').replaceChildren(...rows)
    control('run-summary').textContent = `示例回执 ${runs} · ${selected.name} · 读取到 ${rows.length} 项`
    control('receipt').hidden = false
    status.textContent = ''
    render()
    control('receipt-title').focus()
  })

  control('use').addEventListener('click', () => {
    control('liaison').hidden = false
    control('service').textContent = '已连接「'+selected.name+'」。接口人可以使用同一条授权。'
    control('liaison-title').focus()
  })
  control('schedule').addEventListener('click', () => {
    scheduled = true
    processed = false
    control('job').textContent = '示例安排已启用，每天 10:00 在接口人对话中回报。'
    render()
    control('due').focus()
  })
  control('due').addEventListener('click', () => {
    control('job').textContent = processed ? '这个时段已完成，沿用同一份回执。'
      : '10:00 已读取昨日清单，共 '+selected.tasks.length+' 项。首项为「'+selected.tasks[0][0]+'」。'
    processed = true
  })
  control('pause').addEventListener('click', () => {
    scheduled = false
    control('job').textContent = '定时安排已停用。'
    render()
    control('schedule').focus()
  })

  control('reset').addEventListener('click', () => {
    started = false
    selected = undefined
    keyState = 'unbound'
    runs = 0
    scheduled = false
    processed = false
    control('liaison').hidden = true
    control('job').textContent = ''
    goal.setCustomValidity('')
    create.reset()
    messages.replaceChildren()
    control('result').replaceChildren()
    control('receipt').hidden = true
    status.textContent = ''
    render()
    goal.focus()
  })

  render()
  control('frame').hidden = false
})()
