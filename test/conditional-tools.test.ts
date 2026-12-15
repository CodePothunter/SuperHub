import { describe, expect, it, vi } from 'vitest'
import { ConditionalTools, registerTool, type ToolOptions } from '../src/dsh/conditional-tools.ts'
import type { Agent, Tools } from '../src/dsh/ports.ts'

type Definition = Parameters<Tools['register']>[0]
const tool = (name: string) => ({
  name, description: name, parameters: {type: 'object'},
  output: {schema: {type: 'object'}, render: () => []},
  execute: async () => ({}),
}) as Definition
const agent = (id: string) => ({id}) as Agent
const onlyFor = (id: string): ToolOptions => ({when: ({agent}) => agent.id === id})

function host() {
  const registered: Definition[] = []
  const included: ConditionalTools[] = []
  const release = vi.fn()
  const tools = {
    register: vi.fn((definition: Definition) => { registered.push(definition); return () => {} }),
    include: vi.fn((registry: ConditionalTools) => { included.push(registry); return release }),
  } as unknown as Tools
  return {tools, registered, included, release}
}

describe('按查看者显示的工具（DSH 0.3）', () => {
  it('只有条件允许的 Agent 能查到和调用，无作用域视图列出全部', () => {
    const {tools, included} = host()
    registerTool(tools, tool('chief_private'), onlyFor('liaison'))
    registerTool(tools, tool('chief_staff'), onlyFor('staff'))
    expect(included).toHaveLength(1)
    const registry = included[0]!
    expect(registry.get('chief_private', agent('liaison'))?.name).toBe('chief_private')
    expect(registry.get('chief_private', agent('staff'))).toBeUndefined()
    expect(registry.getAll(agent('staff')).map(t => t.name)).toEqual(['chief_staff'])
    expect(registry.getAll().map(t => t.name)).toEqual(['chief_private', 'chief_staff'])
  })

  it('条件按每次查询现算，抛错时隐藏而不是让整步失败', () => {
    const {tools, included} = host()
    let active = false
    registerTool(tools, tool('chief_dynamic'), {when: () => active})
    registerTool(tools, tool('chief_broken'), {when: () => { throw Error('boom') }})
    const registry = included[0]!
    expect(registry.getAll(agent('a'))).toEqual([])
    active = true
    expect(registry.getAll(agent('a')).map(t => t.name)).toEqual(['chief_dynamic'])
  })

  it('撤销最后一个条件工具时释放并入，之后重新并入；重名报错', () => {
    const {tools, included, release} = host()
    const first = registerTool(tools, tool('one'), onlyFor('x'))
    const second = registerTool(tools, tool('two'), onlyFor('x'))
    expect(() => registerTool(tools, tool('one'), onlyFor('y'))).toThrow('已注册')
    first()
    first()
    expect(release).not.toHaveBeenCalled()
    second()
    expect(release).toHaveBeenCalledTimes(1)
    registerTool(tools, tool('three'), onlyFor('x'))
    expect(included).toHaveLength(2)
  })

  it('不带条件的工具照常注册；没有 include 的宿主收到原条件', () => {
    const {tools, registered, included} = host()
    registerTool(tools, tool('chief_public'))
    expect(registered.map(t => t.name)).toEqual(['chief_public'])
    expect(included).toHaveLength(0)
    const register = vi.fn(() => () => {})
    const options = onlyFor('liaison')
    registerTool({register} as unknown as Tools, tool('legacy'), options)
    expect(register).toHaveBeenCalledWith(expect.objectContaining({name: 'legacy'}), options)
  })
})
