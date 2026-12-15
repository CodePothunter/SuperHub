import type { Agent, Tools } from './ports.ts'

type Definition = Parameters<Tools['register']>[0]
/** Decides, for the Agent viewing or calling the tool, whether it sees the tool at all. */
export type ToolCondition = (input: { readonly agent: Agent }) => boolean
export interface ToolOptions { when: ToolCondition }

/**
 * DSH 0.3 dropped the per-step `when` of `tools.register()`: a registration is visible to its whole scope.
 * An included registry, however, is queried with the viewing Agent as its scope on every lookup and dispatch,
 * so the condition keeps hiding the tool from both the model's list and the call. Like the host's
 * AgentToolRegistry, the unscoped view lists every tool; a call without an Agent fails the tool's own checks.
 */
export class ConditionalTools {
  private readonly entries = new Map<string, { definition: Definition; when: ToolCondition }>()

  get(name: string, scope?: object): Definition | undefined {
    const entry = this.entries.get(name)
    return entry && this.visible(entry.when, scope) ? entry.definition : undefined
  }

  getAll(scope?: object): readonly Definition[] {
    return [...this.entries.values()].filter(entry => this.visible(entry.when, scope)).map(entry => entry.definition)
  }

  add(definition: Definition, when: ToolCondition): () => void {
    if (this.entries.has(definition.name)) throw Error(`工具 ${definition.name} 已注册`)
    const entry = { definition, when }
    this.entries.set(definition.name, entry)
    return () => { if (this.entries.get(definition.name) === entry) this.entries.delete(definition.name) }
  }

  get size() { return this.entries.size }

  private visible(when: ToolCondition, scope: object | undefined) {
    if (scope === undefined) return true
    // A failing condition hides the tool rather than breaking the whole step's tool list.
    try { return when({ agent: scope as Agent }) } catch { return false }
  }
}

const included = new WeakMap<Tools, { registry: ConditionalTools; release: () => void }>()

/**
 * Register a tool, optionally only for the Agents its condition admits. The shared conditional registry is
 * included once per tools service while it holds a tool and released with its last one.
 */
export function registerTool(tools: Tools, definition: Definition, options?: ToolOptions): () => void {
  if (!options) return tools.register(definition)
  // Test doubles without `include` receive the condition directly.
  if (!tools.include) return (tools.register as (d: Definition, o?: ToolOptions) => () => void)(definition, options)
  let shared = included.get(tools)
  if (!shared) {
    const registry = new ConditionalTools()
    shared = { registry, release: tools.include(registry) }
    included.set(tools, shared)
  }
  const { registry } = shared
  let remove: (() => void) | undefined = registry.add(definition, options.when)
  return () => {
    if (!remove) return
    remove()
    remove = undefined
    if (registry.size === 0 && included.get(tools)?.registry === registry) {
      included.get(tools)!.release()
      included.delete(tools)
    }
  }
}
