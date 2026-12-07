import { CONNECTOR_TIMEOUT_MS, connectorAbortable } from './connector-studio-execution.ts'
import type { HostContext, StudioSkillRegistry, StudioSkillSummary } from './ports.ts'
import { workspaceError, workspaceFingerprint } from './superhub-goals.ts'

export interface ConnectorSkillChoice { name: string; selection: string }
export interface ConnectorSkillPin { name: string; source: string; revision: string }

type CatalogEntry = ConnectorSkillChoice & { description: string; source: string }

export interface ConnectorSkills {
  readonly available: boolean
  list(cwd: string, signal?: AbortSignal): Promise<{ available: boolean; complete: boolean; skills: CatalogEntry[] }>
  confirm(cwd: string, choice: ConnectorSkillChoice, signal?: AbortSignal): Promise<ConnectorSkillPin>
  load(cwd: string, pin: ConnectorSkillPin, signal?: AbortSignal): Promise<{ name: string; source: string; content: string }>
}

const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const digest = /^[a-f0-9]{64}$/
const providerName = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9][a-z0-9_.-]{0,119}$/i

function sourceLabel(skill: StudioSkillSummary) {
  if (providerName.test(skill.provider)) return skill.provider
  return providerName.test(skill.source) ? skill.source : 'DSH'
}

function eligible(skill: StudioSkillSummary) {
  return skill.invocation?.userInvocable === true && skill.invocation?.modelInvocable === true
}

/** Includes private identity data only in the digest so a different winner can't inherit the confirmed binding. */
function selectionOf(skill: StudioSkillSummary) {
  return workspaceFingerprint([skill.name, skill.provider, skill.source, skill.path, skill.resourceBase, skill.description, skill.invocation])
}

function pinOf(skill: StudioSkillSummary & { content: string }): ConnectorSkillPin {
  return { name: skill.name, source: sourceLabel(skill), revision: workspaceFingerprint([selectionOf(skill), skill.content]) }
}

/** Discover and load through native DSH providers, using the connector's trusted working directory. */
export function createConnectorSkills(ctx: Pick<HostContext, 'get'>): ConnectorSkills {
  const registry = () => ctx.get('skills')
  const requireRegistry = () => registry() ?? workspaceError(503, '当前 DSH 宿主未启用 Skill 目录。')

  async function lookup<T>(cwd: string, signal: AbortSignal | undefined, request: (options: Parameters<StudioSkillRegistry['snapshot']>[0]) => Promise<T>) {
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(CONNECTOR_TIMEOUT_MS)
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      return await connectorAbortable(request({ cwd, signal: deadline }), deadline)
    } catch {
      signal?.throwIfAborted()
      return workspaceError(503, '暂时无法读取 DSH Skill，请稍后重试。')
    }
  }

  async function definition(cwd: string, name: string, signal?: AbortSignal) {
    const native = requireRegistry()
    const skill = await lookup(cwd, signal, options => native.get(name, options))
    if (!skill || skill.name !== name || !eligible(skill)) return workspaceError(409, '这个 Skill 已不可用，请重新打开 DSH Skill 列表。')
    return skill
  }

  return {
    get available() { return !!registry() },
    async list(cwd, signal) {
      const native = registry()
      if (!native) return { available: false, complete: false, skills: [] }
      const { complete, skills } = await lookup(cwd, signal, options => native.snapshot(options))
      return { available: true, complete, skills: skills.filter(eligible).map(skill => ({
        name: skill.name, source: sourceLabel(skill), selection: selectionOf(skill),
        description: skill.description.replace(/\s+/gu, ' ').trim().slice(0, 300).toWellFormed(),
      })) }
    },
    async confirm(cwd, choice, signal) {
      if (!skillName.test(choice.name) || !digest.test(choice.selection)) return workspaceError(400, '请选择目录中的 DSH Skill。')
      const skill = await definition(cwd, choice.name, signal)
      if (choice.selection !== selectionOf(skill)) return workspaceError(409, 'Skill 来源或说明已变化，请重新选择。')
      return pinOf(skill)
    },
    async load(cwd, pin, signal) {
      const skill = await definition(cwd, pin.name, signal)
      const current = pinOf(skill)
      if (pin.source !== current.source || pin.revision !== current.revision) {
        return workspaceError(409, 'Skill 来源或内容已变化，请重新确认当前版本。')
      }
      return { name: current.name, source: current.source, content: skill.content }
    },
  }
}
