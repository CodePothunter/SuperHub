import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { CreateWorkOrder } from '../src/client/workspace-v2.tsx'
import { staffPath } from '../src/client/workspace-staff-response.ts'
import * as api from '../src/client/workspace-v2-api.ts'
import type { StaffView } from '../src/core/workspace-staff.ts'
import type { V2Session, V2WorkspaceView } from '../src/core/workspace-v2.ts'

// 静态渲染不能点选：按调用顺序给表单前几个 useState 预设初值，模拟“已展开选择器、已选幕僚、已选会话”。
const preset = vi.hoisted(() => ({ values: [] as unknown[] }))
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  const useState = ((initial?: unknown) => react.useState(preset.values.length ? preset.values.shift() : initial)) as typeof react.useState
  return { ...react, default: { ...react, useState }, useState }
})

const space = {id:'customer',name:'客户访谈',owner:'本人',goal:'准备访谈',createdAt:'2026-11-20'}
const session = (id:string,title:string,extra:Partial<V2Session> = {}):V2Session =>
  ({id,workspaceId:space.id,title,kind:'group',executor:'dsh',delegationIds:[],closed:false,createdAt:space.createdAt,...extra})
const view:V2WorkspaceView = {scope:'b',workspace:space,delegations:[],orders:[],decisions:[],
  sessions:[session('codex','编程会话',{executor:'codex'}),session('group','群聊',{engine:'roster'})]}
const analyst = {id:'analyst',name:'研究员',brief:'研究使用体验',memberships:[{workspaceId:space.id,duty:'整理访谈'}]}
const roster = (members:StaffView['members']):StaffView => ({scope:'b',workspaceId:space.id,members,available:[],memories:[],received:[],shares:[]})

function render(staff:StaffView, state:{picking?:boolean; picked?:string; session?:string} = {}) {
  const reads:{path?:string; interval?:number}[] = []
  vi.spyOn(api,'useV2Write').mockReturnValue({busy:false,error:'',post:async()=>undefined} as unknown as ReturnType<typeof api.useV2Write>)
  vi.spyOn(api,'useV2Read').mockImplementation((path,valid,interval)=>{
    reads.push({path,interval})
    return {data:path && valid(staff,path) ? staff : undefined,refresh:async()=>{},error:undefined}
  })
  preset.values = [state.picking ?? false, state.picked ?? '', state.session ?? '']
  const html = renderToStaticMarkup(<CreateWorkOrder view={view} close={()=>{}} done={async()=>{}}/>)
  preset.values = []
  return {html,reads}
}
afterEach(()=>vi.restoreAllMocks())

it('reads the roster once when no member is on a node and refreshes it while one is',()=>{
  const closed = render(roster([analyst]))
  expect(closed.reads.every(read=>read.path === undefined)).toBe(true)
  const plain = render(roster([analyst]),{picking:true})
  expect(plain.reads.at(-1)).toEqual({path:staffPath(space.id),interval:undefined})
  expect(plain.reads.some(read=>read.interval !== undefined)).toBe(false)
  const node = {...analyst,id:'engineer',name:'工程师',homeWorkspaceId:space.id,deviceName:'项目电脑',
    location:{deviceId:'n',directory:'/work/demo'},online:true,orders:true}
  const located = render(roster([analyst,node]),{picking:true})
  expect(located.reads.at(-1)).toEqual({path:staffPath(space.id),interval:5000})
})

it('falls back to a new conversation when the picked member cannot join the chosen one',()=>{
  const {html} = render(roster([analyst]),{picking:true,picked:analyst.id,session:'codex'})
  expect(html).not.toContain('编程会话')
  expect(html).toMatch(/<option value="" selected="">新建会话<\/option>/)
  expect(html).not.toContain('disabled="">交给团队')
  expect(html).toContain('value="研究员"')
  const kept = render(roster([analyst]),{picking:true,picked:analyst.id,session:'group'})
  expect(kept.html).toMatch(/<option value="group" selected="">群聊<\/option>/)
  expect(kept.html).not.toContain('disabled="">交给团队')
})
