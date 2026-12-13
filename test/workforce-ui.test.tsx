import {renderToStaticMarkup} from 'react-dom/server'
import {expect,it} from 'vitest'
import {workforceFileHint} from '../src/client/workforce-files.ts'
import {Setup} from '../src/client/setup.tsx'
import {isWorkforceStatus, NodeSetup, PairedDevice, reconcileInvitation} from '../src/client/workforce.tsx'

it('offers node enrollment without changing the existing brain setup',()=>{
  const setup = {suggested:'/data',git:true}
  const refresh = async()=>{}
  const html = renderToStaticMarkup(<Setup state={{setup}} refresh={refresh}/>)
  expect(html).toContain('作为工作节点加入')
  expect(html).toContain('打开 SuperHub')
  expect(renderToStaticMarkup(<NodeSetup refresh={refresh} back={()=>{}}/>)).toContain('一次性邀请码')
  const node = {name:'工作电脑',active:1,connected:false,confirmed:true}
  expect(isWorkforceStatus({node})).toBe(true)
  const joined = renderToStaticMarkup(<Setup state={{setup:{...setup,node}}} refresh={refresh}/>)
  expect(joined).toContain('停止本机任务')
  expect(joined).toContain('断开并退出节点')
  expect(joined).toContain('中心连接中断')
  expect(joined).not.toContain('第二大脑的文件夹')
})
it('rejects malformed device, pending and local node projections',()=>{
  expect(isWorkforceStatus({pending:{name:'X'}})).toBe(false)
  expect(isWorkforceStatus({device:{deviceId:'n',name:'X',online:'false'}})).toBe(false)
  expect(isWorkforceStatus({node:{name:'X',active:-1,connected:false,confirmed:true}})).toBe(false)
  expect(isWorkforceStatus({pending:{deviceId:'n',name:'X'}})).toBe(true)
})

it('only warns for a distributed attachment draft, including unchanged clients and both size limits',()=>{
  const location = {deviceId:'node',directory:'/project'}
  const remote = {location,deviceName:'工作电脑',online:true,files:true}
  const max = 512 * 1024
  expect(workforceFileHint([{}],[max+1])).toBeUndefined()
  expect(workforceFileHint([remote],[])).toBeUndefined()
  expect(workforceFileHint([remote],[max,max,max,max])).toContain('发往 工作电脑')
  expect(workforceFileHint([remote],[max,max,max,max])).not.toContain('超出')
  expect(workforceFileHint([remote],Array(12).fill(1))).not.toContain('超出')
  for (const sizes of [[max+1],[max,max,max,max,1],Array(13).fill(1)]) {
    const hint = workforceFileHint([remote],sizes)
    expect(hint).toContain('超出')
    expect(hint).toMatch(/12 个附件.*512 KiB.*2 MiB/)
  }
  expect(workforceFileHint([{location,online:true}],[1])).toContain('仅支持文字')
  expect(workforceFileHint([{...remote,online:false}],[1])).toContain('离线')
  expect(isWorkforceStatus({device:{deviceId:'node',name:'工作电脑',online:true,files:'true'}})).toBe(false)
})

it('retains a displayed code only while the same unexpired invitation is current',()=>{
  const invitation = {id:'issued-A', expiresAt:15000}
  const issued = {invitation, invite:'one-time-code'}
  expect(isWorkforceStatus(issued)).toBe(true)
  expect(reconcileInvitation(issued,{invitation},14999)).toEqual(issued)
  for (const next of [{},{invitation:{...invitation,id:'issued-B'}},{pending:{deviceId:'a',name:'n'}}]) {
    expect(reconcileInvitation(issued,next,14999)).not.toHaveProperty('invite')
  }
  expect(reconcileInvitation(issued,{invitation},15000)).not.toHaveProperty('invite')
  expect(reconcileInvitation(undefined,{invitation},14999)).not.toHaveProperty('invite')
  expect(isWorkforceStatus({...issued,pending:{deviceId:'a',name:'n'}})).toBe(false)
  expect(isWorkforceStatus({invitation:{...invitation,expiresAt:-1}})).toBe(false)
})

it('distinguishes absent roster data, an empty roster and assigned staff on an offline device',()=>{
  const device = {deviceId:'owner-device',name:'书房电脑',online:false}
  const details = {pairedAt:1000,lastSeenAt:2000,pending:3,stopping:1,context:true}
  const assignments = [{workspace:'北区试点',member:'校对员'}]
  expect(isWorkforceStatus({device,details,assignments})).toBe(true)
  for (const change of [{pending:-1},{stopping:1.5},{lastSeenAt:Infinity},{pairedAt:'now'},{context:'yes'}]) {
    expect(isWorkforceStatus({device,details:{...details,...change}})).toBe(false)
  }
  expect(isWorkforceStatus({details})).toBe(false)
  expect(isWorkforceStatus({device,assignments:[{member:'缺少工作区'}]})).toBe(false)
  expect(isWorkforceStatus({assignments})).toBe(false)
  const render = (rows?:typeof assignments) => renderToStaticMarkup(<PairedDevice device={device}
    assignments={rows} details={details} send={async()=>true} busy={false}/>)
  const html = render(assignments)
  for (const text of ['离线','最近联系','3 次投递','1 次停止','请勿重复派工','尚未确认停止','中心显示名称',
    '已分配幕僚（1）','校对员','北区试点','移除设备并撤销凭据']) expect(html).toContain(text)
  expect(html).not.toContain('确认移除')
  expect(html).not.toContain('owner-device')
  expect(render([])).toContain('尚未分配幕僚')
  expect(render()).not.toContain('尚未分配幕僚')
})

it('shows node backoff and pending receipts without accepting a path or credentials as a center host',()=>{
  const node = {name:'书房电脑',active:0,connected:false,confirmed:true,lastSeenAt:1000,pendingEvents:2,retryAt:5000,centerHost:'[::1]:3000'}
  expect(isWorkforceStatus({node})).toBe(true)
  for (const change of [{centerHost:'user:secret@host'}, {centerHost:'host/secret'}, {centerHost:'host?k=secret'},
    {pendingEvents:-1}, {retryAt:NaN}, {lastSeenAt:1.5}]) {
    expect(isWorkforceStatus({node:{...node,...change}})).toBe(false)
  }
  const html = renderToStaticMarkup(<NodeSetup node={node} refresh={async()=>{}} back={()=>{}}/>)
  for (const text of ['[::1]:3000','2 条回执','下次自动重试','立即重试','请勿重复派工','断开并退出节点']) expect(html).toContain(text)
  expect(html).not.toContain('确认退出')
})
