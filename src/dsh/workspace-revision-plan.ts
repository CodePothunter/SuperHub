import {workspaceFingerprint} from './superhub-goals.ts'
import {excludedFiles, type Agreement, type RevisionOperation} from './workspace-agreement.ts'
import {requestedValues, type ValueChange} from './workspace-revision-values.ts'
import {revisionEffects, type RevisionEffect} from './workspace-revision-effect.ts'
import {revisionIntent} from './workspace-revision.ts'
import type {StoredResult} from './workspace-notices.ts'

/** Obligations still outstanding against ONE immutable published baseline. A
 * later owner instruction can refine the same draft without erasing the first. */
export interface RevisionPlan {
  previous: string
  previousVersion?: string
  generation: number
  requestId: string
  inherit: boolean
  shorten?: boolean
  effects?: RevisionEffect[]
  exclude?: string[]
  operations?: RevisionOperation[]
  values?: ValueChange[]
}

function combine(pending:RevisionOperation[], incoming:RevisionOperation[]) {
  // The latest explicit total replaces a pending increment. A withdrawal
  // supersedes obligations only on the object it actually names.
  for (const op of incoming) {
    const named = op.names ?? []
    pending = pending.flatMap(old => {
      if (op.target !== old.target) return [old]
      if (op.kind === 'set' && (old.kind === 'set' || old.kind === 'append' && !old.names?.length)) return []
      if (op.kind === 'append' && old.kind === 'set') return [{...old, count:(old.count ?? 0) + (op.count ?? op.names?.length ?? 1)}]
      if (op.kind === 'remove' && !named.length && !op.index && !op.count) return []
      if (!named.length || !old.names?.length || !(op.kind === 'remove' || old.kind === 'remove' ||
        op.kind === 'replace' && (old.kind === 'keep' || old.kind === 'replace') ||
        op.kind === 'keep' && old.kind === 'replace')) return [old]
      const names = old.names.filter(name => !named.includes(name))
      return names.length ? [{...old,names}] : []
    })
  }
  return [...pending,...incoming]
}

export function planRevision(prior:StoredResult, agreement:Agreement, text:string, previous?:RevisionPlan):RevisionPlan {
  const pending = previous?.previous === prior.id && previous.operations ? previous : undefined
  const operations = combine(pending?.operations ?? [],agreement.operations ?? [])
  const keep = agreement.operations?.flatMap(op => op.target === 'files' && op.kind === 'keep' ? op.names ?? [] : []) ?? []
  const values = [...pending?.values ?? []].filter(change => !change.name || !agreement.change.removed.includes(change.name) && !keep.includes(change.name))
  const targets = agreement.targets && agreement.instructionHash === workspaceFingerprint(text)
    ? agreement.targets : requestedValues(text,undefined,agreement.criteria.names)
  for (const change of targets) {
    const matching = values.filter(item => item.metric === change.metric && (change.body ? !item.name : !change.name || item.name === change.name))
    if (matching.length === 1) values.splice(values.indexOf(matching[0]!),1,{...matching[0],...change})
    else values.push(change)
  }
  const carried = pending?.effects ?? (pending?.shorten ? [{direction:'shorten' as const}] : [])
  const effects = revisionEffects(text,carried).filter(effect => !effect.name ||
    !agreement.change.removed.includes(effect.name) && !keep.includes(effect.name))
  const exclude = new Set([...(pending?.exclude ?? []), ...excludedFiles(agreement,text)])
  for (const target of values) if (target.name) exclude.add(target.name)
  for (const effect of effects) if (effect.name) exclude.add(effect.name)
  for (const op of agreement.operations ?? []) {
    if (op.kind === 'keep') for (const name of op.names ?? []) exclude.delete(name)
  }
  return {
    previous:prior.id, previousVersion:prior.version, generation:agreement.generation, requestId:agreement.requestId,
    inherit:!!pending?.inherit || revisionIntent(text).inherit || operations.some(op => op.kind === 'keep'),
    ...effects.some(effect=>!effect.name && effect.direction === 'shorten') && {shorten:true},
    effects,
    operations, values, exclude:[...exclude],
  }
}
