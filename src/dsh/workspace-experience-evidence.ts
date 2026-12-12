import type { ExperienceEvidence } from '../core/workspace-experience.ts'
import type { V2CommandRecord } from '../core/workspace-v2.ts'
import { workspaceFingerprint } from './superhub-goals.ts'

const isTest = /^\s*(?:(?:pnpm|npm|yarn|bun|cargo|go)\s+test\b|(?:pnpm\s+exec\s+)?(?:vitest|pytest)\b|node\s+--test\b)/

type CommandResult = { command: string; exitCode: number; outputTail?: string }

export function commandExperienceEvidence(where: {
  workspaceId: string; sessionId: string; traceId?: string; orderId?: string; turnId: string; staffId?: string
}, id: string, {command, exitCode, outputTail}: CommandResult): ExperienceEvidence {
  return {
    ...where, id, kind: isTest.test(command) ? 'test' : 'tool',
    quote: `${command.slice(0, 300)}（退出码 ${exitCode}）${outputTail ? '\n' + outputTail.slice(-500) : ''}`.trim(),
  }
}

export function verifyCommandExperience(evidence: ExperienceEvidence, commands: readonly V2CommandRecord[], staffId?: string) {
  const command = commands.find(row => row.id === evidence.id && (row.turnId === evidence.turnId || !evidence.turnId)
    && row.workOrderId === (evidence.orderId ?? null) && row.endedAt && !row.unfinished && !row.unmatched
    && row.memberId === staffId)
  if (!command || typeof command.exitCode !== 'number' || evidence.staffId !== staffId || !evidence.quote
    || !evidence.workspaceId || !evidence.sessionId) return
  const verified = commandExperienceEvidence({
    workspaceId: evidence.workspaceId, sessionId: evidence.sessionId,
    orderId: evidence.orderId, turnId: command.turnId, staffId,
  }, command.id, {...command, exitCode: command.exitCode})
  if (verified.kind !== evidence.kind || verified.quote !== evidence.quote.trim()) return
  return {origin: workspaceFingerprint(['command', evidence.workspaceId, evidence.sessionId, command.turnId, command.id]), authoritative:command.exitCode === 0 && !command.failed}
}

/** Where the host keeps the original behind each kind of reference. Each reader returns undefined when it is gone. */
export interface ExperienceOriginalSources {
  /** The same archive, deletion and integrity checks the organizer applies before it cites a reference. */
  verify(evidence: ExperienceEvidence): boolean
  groupLine?(evidence: ExperienceEvidence): string | undefined
  delivery?(evidence: ExperienceEvidence): string | undefined
  ownerSource?(evidence: ExperienceEvidence): string | undefined
}

/**
 * The original text behind a reference, for a dream to compare an entry with. Attachments, tool output and tests are
 * stored as verified quotations; group lines, deliveries and owner words are read from where the host keeps them.
 */
export function readExperienceEvidence(evidence: ExperienceEvidence, audience: {staffId?: string},
  sources: ExperienceOriginalSources): {excerpt?: string} | undefined {
  if (evidence.staffId && evidence.staffId !== audience.staffId) return
  if (!sources.verify(evidence)) return
  const read = (): string | undefined => {
    switch (evidence.kind) {
      case 'group': return sources.groupLine?.(evidence)
      case 'owner': return evidence.id.startsWith('group:') ? sources.groupLine?.(evidence) : sources.ownerSource?.(evidence)
      case 'delivery': return sources.delivery?.(evidence)
      default: return evidence.quote
    }
  }
  const excerpt = read()?.trim()
  return excerpt ? {excerpt} : undefined
}
