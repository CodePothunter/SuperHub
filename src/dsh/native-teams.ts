import type { Agent, HostContext, NativeTeamMember, NativeTeamMembership } from './ports.ts'

export interface TeamMessageSource {
  kind?: string
  rpcId?: string
  senderSessionId?: string
  teamId?: string
  senderId?: string
}

export function teamMessageSender(source: TeamMessageSource | undefined, root: string | undefined) {
  if (source?.kind === 'agent-message') return source.senderSessionId
  if (source?.kind === 'team-message' && root && source.teamId === root) return source.senderId
}

/** Unwrap a relay using the sender from native metadata before rendering the owner's transcript. */
export function teamMessageText(text: string, name: string, id: string) {
  for (const author of new Set([name, id])) {
    for (const prefix of [`Agent ${author} sent a message: \n`, `Team message from ${author}:\n`]) {
      if (text.startsWith(prefix)) return text.slice(prefix.length)
    }
  }
  return text
}

/** Old catalogs omit names. The lead's original roster supplies labels for those same session IDs. */
function legacyRoster(lead: Agent) {
  const members = new Map<string, { name: string; phase: string }>()
  for (const event of lead.session?.snapshotEvents() ?? []) {
    if (event.type !== 'team/member') continue
    const data = event.data as { version?: number; teamId?: string; member?: { id?: string; name?: string; phase?: string } }
    const member = data?.member
    if (data?.version !== 2 || data.teamId !== lead.id || typeof member?.id !== 'string' || typeof member.name !== 'string' || typeof member.phase !== 'string') continue
    members.set(member.id, { name: member.name, phase: member.phase })
  }
  return members
}

/** All membership, message delivery, and task state remain owned by DSH. */
export class NativeTeam {
  constructor(private readonly ctx: HostContext) {}

  get usesSubagents() { return typeof this.ctx.subagents?.rootOf === 'function' }

  available() {
    const service = this.ctx.get('agentTeams')
    return !!service && (!this.usesSubagents || !!(service.setEnabled && service.isEnabled && this.ctx.subagents.listDescendants))
  }

  membership(agent: Agent): NativeTeamMembership | undefined {
    const subagents = this.ctx.subagents
    if (!subagents?.rootOf) return this.ctx.get('agentTeams')?.tryMembership?.(agent)
    try {
      const root = subagents.rootOf(agent)
      if (root === agent) return { root, id: agent.id, role: 'lead', name: 'lead' }
      const name = subagents.namesOf?.(agent).self ?? agent.id
      return { root, id: agent.id, role: 'teammate', name: name === agent.id ? legacyRoster(root).get(agent.id)?.name ?? name : name }
    } catch { /* Provisioning and unowned children have no established runtime membership. */ }
  }

  keepsLegacyName(lead: Agent, name: string) {
    if (!this.usesSubagents) return false
    const roster = legacyRoster(lead)
    return lead.session?.snapshotEvents().some(event => {
      if (event.type !== 'subagent/catalog') return false
      const data = event.data as { childId?: string; mode?: string }
      const member = data.childId && roster.get(data.childId)
      return data.mode === 'continuable' && !!member && member.name === name && member.phase === 'active'
    }) === true
  }

  uniquelyNamed(agent: Agent, lead: Agent, name: string) {
    if (this.usesSubagents) {
      const membership = this.membership(agent)
      return membership?.root === lead && membership.name === name
    }
    const matching = this.ctx.get('agentTeams')?.listMembers?.(lead).filter(member => member.name === name && member.status !== 'failed')
    return matching?.length === 1 && matching[0]?.id === agent.id
  }

  permits(agentId: string, lead: Agent) {
    return this.usesSubagents || this.ctx.get('agentTeams')?.listMembers?.(lead).some(row => row.id === agentId && row.status !== 'failed') === true
  }

  async enable(lead: Agent, signal: AbortSignal, creating = false) {
    const service = this.ctx.get('agentTeams')
    if (service?.setEnabled && (creating || !service.isEnabled?.(lead))) await service.setEnabled(lead, true, signal)
  }

  async members(lead: Agent, signal: AbortSignal): Promise<NativeTeamMember[]> {
    const subagents = this.ctx.subagents
    if (!this.usesSubagents || !subagents.listDescendants) {
      const roster = this.ctx.get('agentTeams')?.listMembers?.(lead)
      if (!roster) throw new Error('DSH 原生讨论名册不可用')
      return roster
    }
    const entries = await subagents.listDescendants(lead.id, signal)
    const legacy = legacyRoster(lead)
    const activity = (id: string) => (this.ctx.agents?.get(id) as Agent | undefined)?.status === 'running' ? 'running' : 'inactive'
    const members: NativeTeamMember[] = [{ id: lead.id, name: 'lead', role: 'lead', status: lead.status === 'running' ? 'running' : 'inactive', diagnostics: [] }]
    for (const entry of entries) {
      if (entry.kind === 'child' && entry.mode !== 'continuable') continue
      const name = entry.path ?? legacy.get(entry.id)?.name ?? entry.id
      const diagnostics = entry.kind === 'diagnostic' ? [entry.reason] : []
      members.push({ id: entry.id, name, role: 'teammate', status: diagnostics.length ? 'failed' : activity(entry.id), diagnostics })
      legacy.delete(entry.id)
    }
    for (const [id, entry] of legacy) {
      members.push({ id, name: entry.name, role: 'teammate', status: 'failed', diagnostics: ['历史成员缺少可继续的原生会话'] })
    }
    return members
  }

  tasks(lead: Agent) { return this.ctx.get('agentTeams')?.listTasks?.(lead) ?? [] }

  interrupt(lead: Agent, member: NativeTeamMember) {
    if (this.ctx.subagents?.interrupt) this.ctx.subagents.interrupt(member.id, { kind: 'ancestor', agent: lead })
    else this.ctx.get('agentTeams')?.interrupt?.(lead, member.name)
  }
}
