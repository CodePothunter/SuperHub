import type { Agent, ToolDefinition, ToolGate, Tools } from './ports.ts'

/**
 * Registers a tool that only some Agents see.
 *
 * DSH 0.3 removed `tools.register(tool, { when })`. An included registry is read for each viewing scope, so the
 * condition still runs at lookup time with the Agent that is looking, the same as `when` did. The unscoped view
 * lists the tool so restrictions and catalogs can name it; a call without an Agent reaches the tool, which is why
 * every gated tool's `execute` checks `execution.agent` itself.
 */
export function registerTool(tools: Tools, definition: ToolDefinition, gate?: ToolGate): () => void {
  if (!gate) return tools.register(definition)
  const visible = (scope: unknown) => scope === undefined || isAgent(scope) && gate.when({ agent: scope })
  return tools.include({
    get: (name, scope) => name === definition.name && visible(scope) ? definition : undefined,
    getAll: scope => visible(scope) ? [definition] : [],
  })
}

/** A scope other than an Agent (a preset, a Peer) never sees a gated tool. */
function isAgent(scope: unknown): scope is Agent {
  return typeof scope === 'object' && scope !== null && typeof (scope as { id?: unknown }).id === 'string'
}
