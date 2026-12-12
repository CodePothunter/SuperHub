import {describe, expect, it} from 'vitest'
import {todayItems, compareDelivery} from '../src/core/workspace-today.ts'
import type {OrderResultNotice} from '../src/core/workspace-notices.ts'

const place = {workspaceId:'w',sessionId:'s',workspaceName:'项目',orderId:'a',orderTitle:'技术博客'}
const notice:OrderResultNotice = {...place,id:'v2',delivery:2,version:'2',previous:'v1',title:'终稿',at:'2026-12-01',read:false,kind:'report',attachments:[]}
const question = {...place,id:'q',at:'2026-12-02',question:'采用哪一版？',messageId:'g-2',sessionTitle:'群'}
const approval = {...place,sessionTitle:'群', workOrderId:'a',id:'p',turnId:'t',tool:'codex' as const,command:'创建文件',cwd:'/',reason:'需要授权',requestedAt:'2026-12-02',expiresAt:'2026-12-03'}

describe('今天按工单聚合', () => {
  it('同单每项审批和不同卡片按最早到期时间排列，同刻按审批标识排序，刷新不受接口顺序影响', () => {
    const urgent = {...approval,id:'2',expiresAt:'2026-12-02T10:02:00+08:00'}
    const earlier = {...approval,id:'3',workOrderId:'b',expiresAt:'2026-12-02T02:01:00Z'}
    const tied = {...urgent,id:'1',expiresAt:'2026-12-02T02:02:00Z'}
    const rows = [approval,urgent,{...tied,id:'4',workOrderId:'c'},earlier,tied]
    const questions = [{...question,id:'q2',orderId:'d'},question]
    for (const list of [rows,rows.toReversed()]) {
      const items = todayItems({scope:'brain',orders:[],items:[notice]},questions,list,[])
      expect(items.map(item=>[item.orderId,item.approvals.map(row=>row.id)])).toEqual([
        ['b',['3']],['a',['1','2','p']],['c',['4']],['d',[]],
      ])
      expect(items[1]).toMatchObject({questions:[question],latest:notice})
    }
  })

  it('在下一次轮询前，过期或无效期限的审批不能排在有效审批之前', () => {
    const now = Date.parse('2026-12-02T02:00:00Z')
    const rows = [approval,{...approval,id:'expired',expiresAt:new Date(now).toISOString()},
      {...approval,id:'old',workOrderId:'b',expiresAt:'2026-12-01'}, {...approval,id:'invalid',workOrderId:'c',expiresAt:'?'}]
    const items = todayItems({scope:'brain',orders:[],items:[]},[],rows,[],now)
    expect(items.map(item=>item.approvals.map(row=>row.id))).toEqual([['p','expired'],['old'],['invalid']])
  })

  it('更紧急的旧分支或其他会话审批不抢占当前工单', () => {
    const items = todayItems({scope:'brain',orders:[{...place,traceId:'current',status:'active'}],items:[]},
      [question],[{...approval,id:'old',traceId:'old'}, {...approval,id:'other',sessionId:'other'},
        {...approval,traceId:'current',expiresAt:'2026-12-04'}],[])
    expect(items).toMatchObject([{orderId:'a',approvals:[{id:'p'}]}])
  })

  it('十条过程、两个版本和三项独立决定仍只有一个主入口，另一工单单列', () => {
    const results = Array.from({length:10}, (_,i) => ({...notice,id:String(i),delivery:undefined,kind:'partial' as const}))
    const rows = todayItems({scope:'brain',orders:[],items:[...results,notice,{...notice,id:'v1',supersededBy:'v2'}]},
      [question,{...question,id:'q2',orderId:'b'}],[approval,{...approval,id:'p2'}],[])
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({category:'decide',latest:{id:'v2'},questions:[{id:'q'}],approvals:[{id:'p'},{id:'p2'}]})
    expect(rows[0]?.results).toHaveLength(11)
  })
  it('已读不销项，旧分支退回历史，普通对话和定时报告单列', () => {
    const rows = todayItems({scope:'brain',orders:[{...place,traceId:'active',status:'waiting'}],
      items:[{...notice,traceId:'active',read:true},{...notice,id:'old',traceId:'earlier'},{...notice,id:'weekly',kind:'weekly'}]},
      [question,{...question,id:'free',orderId:undefined}],[],[])
    expect(rows).toHaveLength(3)
    expect(rows.find(row=>row.orderId === 'a' && row.questions.length)).toMatchObject({latest:{id:'v2'},category:'decide'})
  })
})

describe('归档版本对照', () => {
  it('按 Markdown 段落及图片摘要展示变化，前插段落不把未改内容计为变化', () => {
    const before = {id:'a',label:'稿件',format:'markdown' as const,content:'甲\n\n乙\n\n丙',
      media:[{href:'a.png',id:'1',type:'image/png' as const},{href:'b.png',id:'2',type:'image/png' as const}]}
    const after = {...before,content:'前言\n\n甲\n\n乙改\n\n丙',media:[{...before.media[0]!,id:'3'},{...before.media[1]!,href:'c.png',id:'4'}]}
    const result = compareDelivery([before],[after])
    expect(result.changes.map(change=>[change.type,change.before,change.after])).toEqual([
      ['段落',undefined,'前言'],['段落','乙','乙改'],['图片','a.png','a.png'],['图片','b.png',undefined],['图片',undefined,'c.png']])
  })
  it('删除项定位上版文件与原段号，替换图片定位本版序号', () => {
    const draft = {label:'标签由成员填写',format:'markdown',content:'甲\n\n乙\n\n丙',media:[{href:'图.png',id:'1'}]}
    const summary = {label:'交付摘要',format:'markdown',content:'摘要'}
    const next = {...draft,content:'前言\n\n甲\n\n丙',media:[{href:'图.png',id:'2'}]}
    const result = compareDelivery([summary,draft],[summary,next])
    expect(result.changes).toMatchObject([
      {documentIndex:1,paragraph:1,after:'前言'},
      {documentIndex:1,paragraph:2,before:'乙'},
      {documentIndex:1,image:1,type:'图片'}])
  })
  it('内容过长时明确说明比较不完整', () => {
    const before = {id:'a',label:'文章',format:'markdown' as const,content:'a\n\n'.repeat(2000)}
    expect(compareDelivery([before],[{...before,content:'b\n\n'.repeat(2000)}]).incomplete).toBe(true)
  })
})

it('到达检查时间时提醒核对，不能再承诺无需处理，也不能覆盖审批',()=>{
  const checkAt='2026-12-01T16:00:00Z',at=Date.parse(checkAt)
  const view={scope:'brain',orders:[{...place,traceId:'current',status:'waiting' as const,checkAt}],items:[]}
  expect(todayItems(view,[],[],[],at-1)[0]!.category).toBe('active')
  expect(todayItems(view,[],[],[],at)[0]!.category).toBe('attention')
  expect(todayItems(view,[],[],[],at+1)[0]!.explanation).not.toContain('无需答复')
  expect(todayItems(view,[],[approval],[],at+1)[0]!.category).toBe('decide')
})
