import {renderToStaticMarkup} from 'react-dom/server'
import {expect,it} from 'vitest'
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
