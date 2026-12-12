import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { RoomActivity } from '../src/client/room-activity.tsx'
import * as v2 from '../src/client/workspace-v2-api.ts'

it('shows early evidence, owner questions and separate stop and revoke actions on the room panel', () => {
  const data = {scope:'s', session:'room',
    members:[{id:'a',role:'teammate',name:'researcher'},{id:'b',role:'teammate',name:'engineer'}], revoked:['b'],
    checks:[{id:'batch',caller:'a',batch:'review',branches:[
      {childId:'first',status:'completed',summary:'<first>'},{childId:'last',status:'pending'}]}],
    ownerActions:[{id:'q',kind:'question',text:'确认时间？'},{id:'q2',kind:'question',text:'已处理的问题',answered:true}],
    evidence:[{id:'r',sender:'a',recipient:'lead',replyTo:'owner:1',text:'新证据'}],
  }
  const read = vi.spyOn(v2,'useV2Read').mockReturnValue({data,refresh:vi.fn(),error:undefined})
  try {
    const html = renderToStaticMarkup(<RoomActivity id="test"/>)
    expect(read.mock.calls[0]?.[0]).toBe('/rooms/test/activity')
    expect(html).toContain('&lt;first&gt;')
    expect(html).toContain('核查中')
    expect(html).toContain('确认时间？')
    expect(html).not.toContain('已处理的问题')
    expect(html).toContain('新证据')
    expect(html).toContain('停止本轮</button>')
    expect(html.match(/停止并撤权<\/button>/g)).toHaveLength(1)
    expect(html).toContain('engineer · 已撤权')
  } finally { read.mockRestore() }
})
