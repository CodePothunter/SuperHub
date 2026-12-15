import { expect, it } from 'vitest'
import { registerTool } from '../src/dsh/agent-tools.ts'
import type { Agent, ToolDefinition, Tools } from '../src/dsh/ports.ts'

const tool = (name: string): ToolDefinition => ({
  name, description: name, parameters: { type: 'object' },
  output: { schema: { type: 'object' }, render: () => [] },
  execute: async () => ({}),
})

/** The two reads DSH 0.3 makes of an included registry: a lookup and a listing, each for the viewing scope. */
function fakeTools() {
  const registered: ToolDefinition[] = []
  const included: Parameters<Tools['include']>[0][] = []
  const tools = {
    register: (definition: ToolDefinition) => { registered.push(definition); return () => {} },
    include: (source: Parameters<Tools['include']>[0]) => {
      included.push(source)
      return () => { included.splice(included.indexOf(source), 1) }
    },
  } as unknown as Tools
  const names = (scope?: unknown) => [...registered, ...included.flatMap(source => source.getAll(scope))].map(t => t.name)
  const get = (name: string, scope?: unknown) => included.map(source => source.get(name, scope)).find(Boolean)
  return { tools, names, get, included }
}

const agent = (id: string) => ({ id }) as Agent

it('shows a gated tool only to the Agents its condition admits, at lookup time', () => {
  const f = fakeTools()
  let liaison = 'hq'
  registerTool(f.tools, tool('chief_private'), { when: ({ agent: viewer }) => viewer.id === liaison })

  expect(f.names(agent('hq'))).toEqual(['chief_private'])
  expect(f.get('chief_private', agent('hq'))?.name).toBe('chief_private')
  expect(f.names(agent('worker'))).toEqual([])
  expect(f.get('chief_private', agent('worker'))).toBeUndefined()

  // The condition changes mid-session; nothing needs to be re-registered.
  liaison = 'worker'
  expect(f.names(agent('hq'))).toEqual([])
  expect(f.names(agent('worker'))).toEqual(['chief_private'])
})

it('lists a gated tool in the unscoped view and hides it from scopes that are not Agents', () => {
  const f = fakeTools()
  registerTool(f.tools, tool('chief_private'), { when: () => true })

  expect(f.names()).toEqual(['chief_private'])
  expect(f.names({})).toEqual([])
  expect(f.get('chief_private', {})).toBeUndefined()
  expect(f.get('other', agent('hq'))).toBeUndefined()
})

it('registers an ungated tool directly and releases a gated one through its disposer', () => {
  const f = fakeTools()
  registerTool(f.tools, tool('chief_public'))
  const release = registerTool(f.tools, tool('chief_private'), { when: () => true })

  expect(f.names(agent('hq'))).toEqual(['chief_public', 'chief_private'])
  release()
  expect(f.names(agent('hq'))).toEqual(['chief_public'])
})
