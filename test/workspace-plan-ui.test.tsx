import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { PlanEditor } from '../src/client/workspace-plan.tsx'

it('只读试算显示当前输入、总额缺口、成员依据、项目边界与四档选项，不提供派发操作', () => {
  const html = renderToStaticMarkup(<PlanEditor title="公开资料评估" resource="/v2/workspaces/w/orders/o/plan" ctx={{
    order:'o',turns:1,project:false,input:'current-input',
    members:[{id:'member',name:'研究员',executor:'dsh',available:true,capabilities:['分析'],history:{total:3,passed:0}}],
  }}/>)
  for (const label of ['节约','均衡','高质量','深度研究','回合差 1 次','同类验收通过 0/3',
    '尚无项目授权','current-input','实际用量未知','只停止加测','让宿主核对这份计划']) expect(html).toContain(label)
  expect(html).not.toMatch(/开始执行|确认派发|应用计划/)
})
