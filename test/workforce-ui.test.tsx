import {renderToStaticMarkup} from 'react-dom/server'
import {expect,it} from 'vitest'
import {workforceFileHint} from '../src/client/workforce-files.ts'
import {Setup} from '../src/client/setup.tsx'
import {isWorkforceStatus, NodeSetup} from '../src/client/workforce.tsx'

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
