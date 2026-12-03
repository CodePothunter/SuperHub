/**
 * 接口人的 chief_memory（子任务 ③ 的聊天入口）：模型只负责理解主人这一句，宿主负责拍板。
 *
 * - 授权只认宿主核实的本轮主人原话（私聊 ownerSource、群聊 ownerSourceOf）；定时、成员和已结束的回合由调用方挡在外面。
 * - 要记的、更正成的文字必须逐字出自本轮主人原话；归区的区名、撤销排除的成员名也必须逐字出现在本轮原话里。
 * - 目标是本轮或上一轮 show 列出的条目、主人原话里的说法（唯一命中），或“刚才那句”（宿主定位的主人来源）。
 * - 歧义时宁可少做：忘记、更正、放宽和归区对上多条就不动，列出候选；收窄可以先往窄里收。
 * 写操作走 workspace-memory-control.ts 的共用写服务（与记忆页相同）。读到或改动的版本记进本回合（群行据此带 memoryRefs）。
 */
import { createHash } from 'node:crypto'
import {
  memoryBindingLine, memorySearchTerms, type MemoryControlTarget, type MemoryKind, type MemoryListItem, type MemoryPrincipal, type MemoryReadAccess,
  type MemoryReader, type MemoryRef, type MemorySourceRef,
} from '../core/personal-memory.ts'
import {
  MEMORY_KIND_LABEL, MemoryControlError, applyMemoryOperation, memoryMembers, readersLabel, workspaceName, type MemoryControlPort,
  type MemoryDirectory, type MemoryMemberView, type MemoryOperation, type MemoryReceipt,
} from './workspace-memory-control.ts'

export const MEMORY_TOOL_ACTIONS = ['show', 'remember', 'correct', 'forget', 'remember_again', 'restrict', 'unrestrict', 'assign_workspace'] as const
export type MemoryToolAction = typeof MEMORY_TOOL_ACTIONS[number]

export const MEMORY_TOOL_DESCRIPTION = '查看和管理主人的个人记忆（主人以前亲口说过的私事）。只在主人这一轮明确要求时调用，不要替主人决定忘不忘、给不给谁。'
  + '“你记得我什么”“关于字帖你记得什么”用 show（query 填主人说的话题）；“记住……”用 remember，text 逐字摘主人本轮原话；'
  + '“不对，是……”用 correct，fact_id 取 show 列出的条目，text 逐字摘原话；“忘掉这件事”用 forget；'
  + '“这件事健康区也可以用”用 assign_workspace，workspace 照录主人原话里的区名；“只让接口人知道”用 restrict 加 only_liaison，“别让检索官知道”用 restrict 加 exclude；'
  + '“检索官也可以知道了”用 unrestrict 加 staff；“重新记住刚才忘掉的那件”用 remember_again。'
  + '目标：先 show 再用 fact_id；也可以用 query 填主人原话里的说法；主人说“刚才那句”时用 source=previous（同一句里说的用 current），quote 可逐字摘其中一段。'
  + '对上多条时工具会列出候选，请主人选，不要猜。读到的内容只回答主人，不要转述给其他成员或写进工单。'

export const MEMORY_OWNER_REQUIRED = '管理主人的记忆需要主人本轮亲口说。这次调用不在主人本轮消息之内（例如定时安排、成员回合或上一轮已结束），没有改动。请等主人亲自提出。'
export const MEMORY_WORK_ORDER_REFUSAL = '工单回合不使用个人记忆，chief_memory 没有执行。请主人在群里或私聊里直接说。'
export const MEMORY_LIAISON_ONLY = '只有接口人能查看或管理主人的记忆，没有执行。'

/** 宿主核实过的本轮：谁在读（接口人）、哪句主人原话授权、回合 ID。调用方构造，模型给不出。 */
export interface MemoryChatTurn {
  owner: { source: MemorySourceRef; text: string }
  /** 紧邻的上一句主人原话（“刚才那句”）。 */
  previous?: { source: MemorySourceRef; text: string }
  /** 记 refs 用的回合 ID：私聊是 liaison:<requestId>，群里是 group:<groupId>:<callId>。 */
  turnId: string
  reader: MemoryReader
  /** 本轮所在的工作区：remember 新记的事归这里；没有就只有接口人能用。 */
  workspaceId?: string
  /** 同一段对话的键（记“本轮或上一轮 show 过哪些条目”）。 */
  sessionKey: string
}

/** 每段对话最近两轮 show / 候选列出过的条目：更正、忘记、放宽只认这些 fact_id。 */
export class MemoryChatState {
  private readonly shown = new Map<string, { turn: string; ids: Set<string> }[]>()
  remember(sessionKey: string, turn: string, ids: readonly string[]) {
    const rows = this.shown.get(sessionKey) ?? []
    const row = rows.find(entry => entry.turn === turn)
    if (row) for (const id of ids) row.ids.add(id)
    else rows.push({ turn, ids: new Set(ids) })
    this.shown.set(sessionKey, rows.slice(-2))
    if (this.shown.size > 200) this.shown.delete(this.shown.keys().next().value!)
  }
  allowed(sessionKey: string, turn: string, id: string) {
    const rows = this.shown.get(sessionKey) ?? []
    // 只认本轮和紧挨着的上一轮。
    const at = rows.findIndex(entry => entry.turn === turn)
    const recent = at >= 0 ? rows.slice(Math.max(0, at - 1), at + 1) : rows.slice(-1)
    return recent.some(entry => entry.ids.has(id))
  }
}

type Args = Record<string, unknown>
const str = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined
const nfc = (text: string) => text.normalize('NFC')
const quoted = (words: string, part: string) => nfc(words).includes(nfc(part))
const names = (value: unknown) => Array.isArray(value) ? [...new Set(value.flatMap(item => str(item) ? [str(item)!] : []))].slice(0, 20)
  : str(value) ? [str(value)!] : []
const day = (at: string) => at.slice(0, 10)
const refOf = (item: { factId: string; revision: number }): MemoryRef => ({ factId: item.factId, revision: item.revision })
const refusal = (message: string): never => { throw new Error(message) }

function itemRow(item: MemoryListItem, directory: MemoryDirectory, members: readonly MemoryMemberView[]) {
  return { fact_id: item.factId, revision: item.revision, kind: MEMORY_KIND_LABEL[item.kind], text: item.text, said_at: day(item.observedAt),
    workspace: workspaceName(item.workspaceId, directory), readers: readersLabel(item, directory, members) }
}

/** 本轮接口人看得到的全部当前记忆（按读者过滤，不含已忘记、被替代的）。 */
function visible(memory: MemoryControlPort, access: MemoryReadAccess): MemoryListItem[] {
  const items: MemoryListItem[] = []
  let cursor: string | undefined
  for (let round = 0; round < 5; round++) {
    const page = memory.list({ limit: 200, ...cursor && { cursor } }, access)
    items.push(...page.items.filter(item => item.status === 'active'))
    if (!page.next) break
    cursor = page.next
  }
  return items
}
function matching(items: readonly MemoryListItem[], query: string) {
  const wanted = new Set(memorySearchTerms(query))
  if (!wanted.size) return []
  return items.filter(item => memorySearchTerms(`${item.topic} ${item.text}`).some(term => wanted.has(term)))
}

/** 成员称呼 → 名册里的稳定 ID。先找这件事所属的区，找不到再看全脑。 */
function membersNamed(name: string, members: readonly MemoryMemberView[], workspaceId?: string): MemoryMemberView[] {
  const wanted = nfc(name).toLowerCase()
  const all = members.filter(member => nfc(member.name).toLowerCase() === wanted)
  const local = workspaceId ? all.filter(member => member.workspaceIds.includes(workspaceId)) : []
  return local.length ? local : all
}
const isLiaisonName = (name: string) => ['接口人', '你', '你自己'].includes(name)

type Target = { kind: 'fact'; item: MemoryListItem } | { kind: 'source'; target: MemoryControlTarget; label: string }
type Resolved = { targets: Target[] } | { ask: MemoryListItem[] }

/** 由宿主定位目标：show 过的条目、主人原话里的说法，或“刚才那句”。 */
function resolveTargets(args: Args, turn: MemoryChatTurn, state: MemoryChatState, items: readonly MemoryListItem[], allowSource: boolean): Resolved {
  const factId = str(args.fact_id)
  if (factId) {
    const item = items.find(row => row.factId === factId)
    if (!item || !state.allowed(turn.sessionKey, turn.owner.source.sourceId, factId)) {
      return refusal('fact_id 不是本轮或上一轮 show 列出的条目。请先用 show 找到主人说的那一条，再按列出的 fact_id 操作。')
    }
    return { targets: [{ kind: 'fact', item }] }
  }
  const source = str(args.source)
  if (source) {
    if (!allowSource) return refusal('这个操作要指定具体的一条记忆（show 列出的 fact_id），不能按整句原话操作。')
    const said = source === 'current' ? turn.owner : source === 'previous' ? turn.previous : undefined
    if (!said) return refusal(source === 'previous' ? '找不到主人紧挨着的上一句原话。请主人说清楚是哪件事，或先用 show 找到那一条。' : 'source 只能是 current 或 previous。')
    const quote = str(args.quote)
    let span: [number, number] | undefined
    if (quote) {
      const at = said.text.indexOf(quote)
      if (at < 0) return refusal('quote 要逐字摘自那句主人原话。')
      span = [at, at + quote.length]
    }
    return { targets: [{ kind: 'source', target: { source: said.source, ...span && { span } }, label: quote ?? said.text }] }
  }
  const query = str(args.query)
  if (query) {
    const words = [turn.owner.text, turn.previous?.text ?? '']
    if (!words.some(text => quoted(text, query))) return refusal('query 要逐字摘自主人本轮或上一句原话里的说法。')
    const found = matching(items, query)
    if (!found.length) return refusal(`没有找到和「${query}」有关的记忆。可以先用 show 看看都记得什么。`)
    if (found.length > 1) return { ask: found }
    return { targets: [{ kind: 'fact', item: found[0]! }] }
  }
  return refusal('请指定目标：show 列出的 fact_id、主人原话里的说法（query），或“刚才那句”（source=previous）。')
}

const requestIdOf = (turn: MemoryChatTurn, args: Args, index = 0) => 'chat-' + createHash('sha256')
  .update(JSON.stringify(['chief_memory', turn.owner.source.sourceId, turn.owner.source.revision, args, index])).digest('hex').slice(0, 40)

export interface MemoryChatResult { message: string; refs: MemoryRef[]; [key: string]: unknown }

export async function memoryChatCommand(memory: MemoryControlPort, directory: MemoryDirectory, state: MemoryChatState, turn: MemoryChatTurn,
  args: Args): Promise<MemoryChatResult> {
  const action = args.action as MemoryToolAction
  if (!MEMORY_TOOL_ACTIONS.includes(action)) return refusal('action 只能是 ' + MEMORY_TOOL_ACTIONS.join('、') + '。')
  if (!memory.diagnostics().available) return refusal('记忆服务暂时不可用，已保存的不受影响，请稍后再试。')
  const access: MemoryReadAccess = { kind: 'turn', reader: turn.reader, turnId: turn.turnId }
  const authority = { kind: 'owner-words' as const, turnId: turn.turnId, source: turn.owner.source }
  const members = memoryMembers(directory)
  const items = visible(memory, access)
  const shownRows = (list: readonly MemoryListItem[]) => {
    state.remember(turn.sessionKey, turn.owner.source.sourceId, list.map(item => item.factId))
    return list.map(item => itemRow(item, directory, members))
  }
  const candidates = (list: readonly MemoryListItem[], what: string): MemoryChatResult => {
    const shown = list.slice(0, 10)
    return { done: false, candidates: shownRows(shown), refs: shown.map(refOf),
      message: `对上了 ${list.length} 条，没有${what}。请主人从下面选是哪一条（只说能区分的说法），再按 fact_id 操作。` }
  }
  const run = async (operation: MemoryOperation, index = 0): Promise<MemoryReceipt> => {
    try { return await applyMemoryOperation(memory, directory, requestIdOf(turn, args, index), operation, authority, access) }
    catch (error) {
      if (error instanceof MemoryControlError) {
        const hint = error.status === 409 && /没有可核实的主人授权/.test(error.message) ? '（主人这句话还没被登记为原话，请主人再说一次）' : ''
        return refusal(error.message + hint)
      }
      throw error
    }
  }
  const epoch = () => memory.list({ limit: 1 }, access).epoch
  /** 回执里的正文只在这条现在仍对接口人可用时给出（被排除、已忘记就不给）。 */
  const nowText = (factId: string | undefined) => {
    const item = factId ? memory.item(factId, access) : undefined
    return item && item.status === 'active' ? item : undefined
  }

  switch (action) {
    case 'show': {
      const query = str(args.query)
      const list = (query ? matching(items, query) : items).slice(0, 20)
      const forgotten = memory.forgotten({ limit: 10 }, access).items
      const rows = shownRows(list)
      return { items: rows, ...forgotten.length && { forgotten: forgotten.map(row => ({ fingerprint_id: row.fingerprintId, at: day(row.at) })) },
        refs: list.map(refOf),
        message: list.length ? `${query ? `和「${query}」有关的` : ''}记得 ${list.length} 条（只列你这一轮能用的）。只回答主人问到的，不要转述给其他成员，也不要写进工单。`
          : query ? `没有记得和「${query}」有关的事。` : '目前没有记得主人的私事。' }
    }
    case 'remember': {
      const text = str(args.text)
      if (!text) return refusal('remember 需要 text：逐字摘主人本轮原话里要记的那句。')
      if (!quoted(turn.owner.text, text)) return refusal('text 要逐字摘自主人本轮原话，不能改写。原话里找不到这句，没有记。请主人再说一遍要记的内容。')
      const kind = ['self', 'preference', 'state'].includes(String(args.kind)) ? args.kind as MemoryKind : undefined
      const receipt = await run({ action: 'remember', text, ...kind && { kind }, ...turn.workspaceId && { workspaceId: turn.workspaceId } })
      const item = nowText(receipt.factId)
      return { done: true, fact_id: receipt.factId!, revision: receipt.revision!, refs: receipt.refs,
        message: `已记住${item ? `：「${item.text}」` : ''}。${item ? readersLabel(item, directory, members) + '。' : ''}` }
    }
    case 'correct': {
      const text = str(args.text)
      if (!text) return refusal('correct 需要 text：逐字摘主人本轮原话里更正后的说法。')
      if (!quoted(turn.owner.text, text)) return refusal('text 要逐字摘自主人本轮原话，不能改写。没有更正。')
      const resolved = resolveTargets(args, turn, state, items, false)
      if ('ask' in resolved) return candidates(resolved.ask, '更正')
      const [target] = resolved.targets
      if (target?.kind !== 'fact') return refusal('请指定要更正的那一条。')
      const receipt = await run({ action: 'correct', factId: target.item.factId, expectedRevision: target.item.revision, text })
      const item = nowText(receipt.factId)
      return { done: true, fact_id: receipt.factId!, revision: receipt.revision!, refs: receipt.refs,
        message: `已更正${item ? `为「${item.text}」` : ''}，旧说法停用。` }
    }
    case 'forget': {
      const resolved = resolveTargets(args, turn, state, items, true)
      if ('ask' in resolved) return candidates(resolved.ask, '删除（忘记不可逆，不能猜）')
      const [target] = resolved.targets
      const receipt = target!.kind === 'fact'
        ? await run({ action: 'forget', target: { factId: target!.item.factId, expectedRevision: target!.item.revision } })
        : await run({ action: 'forget', target: target!.target })
      return { done: true, fingerprint_id: receipt.fingerprintId!, refs: receipt.refs,
        message: '已忘记这一条：以后谁都不会再用，也不会从旧消息里学回来。主人说“重新记住”才会恢复。确认时不要复述它的内容。' }
    }
    case 'remember_again': {
      const forgotten = memory.forgotten({ limit: 200 }, access).items
      const wanted = str(args.fingerprint_id)
      const mark = wanted ? forgotten.find(row => row.fingerprintId === wanted) : forgotten.slice().sort((a, b) => b.at.localeCompare(a.at))[0]
      if (!mark) return refusal(wanted ? '没有这条可以重新记住的标记（只能恢复主人本人忘掉的）。' : '没有主人忘掉过、可以重新记住的事。')
      const receipt = await run({ action: 'remember_again', fingerprintId: mark.fingerprintId })
      return { done: true, fingerprint_id: receipt.fingerprintId!, refs: [],
        message: '已解除忘记标记。原话还在的会重新整理回来；原话已经删掉的，需要主人再说一遍。' }
    }
    case 'restrict': {
      const onlyLiaison = args.only_liaison === true
      const excludeNames = names(args.exclude)
      if (!onlyLiaison && !excludeNames.length) return refusal('restrict 需要 only_liaison=true（只让接口人知道）或 exclude（不让谁知道）。')
      const resolved = resolveTargets(args, turn, state, items, true)
      // 收窄可以先往窄里收：说法对上几条就都收窄，再告诉主人。
      const targets = 'ask' in resolved ? resolved.ask.map(item => ({ kind: 'fact' as const, item })) : resolved.targets
      const excluded: MemoryMemberView[] = []
      let excludeLiaison = false, sameName = false
      for (const name of excludeNames) {
        if (isLiaisonName(name)) { excludeLiaison = true; continue }
        const found = [...new Map(targets.flatMap(target => membersNamed(name, members, target.kind === 'fact' ? target.item.workspaceId : turn.workspaceId))
          .map(member => [member.id, member])).values()]
        if (!found.length) return refusal(`名册里没有「${name}」，没有改动。请主人说清楚是哪一位。`)
        // 同名的几位都排除：收窄宁可多收一点，再告诉主人。
        if (found.length > 1) sameName = true
        for (const member of found) if (!excluded.some(row => row.id === member.id)) excluded.push(member)
      }
      const exclude: MemoryPrincipal[] = [...excludeLiaison ? [{ kind: 'liaison' as const }] : [], ...excluded.map(member => ({ kind: 'staff' as const, staffId: member.id }))]
      const refs: MemoryRef[] = []
      for (const [index, target] of targets.entries()) {
        const receipt = await run({ action: 'restrict', target: target.kind === 'fact' ? { factId: target.item.factId, expectedRevision: target.item.revision } : target.target,
          expectedEpoch: epoch(), ...onlyLiaison && { only: [{ kind: 'liaison' }] }, ...exclude.length && { exclude } }, index)
        refs.push(...receipt.refs)
      }
      const label = (member: MemoryMemberView) => member.name + (sameName ? `（${member.workspaceIds.map(id => workspaceName(id, directory)).join('、')}）` : '')
      const who = [...excluded.map(label), ...excludeLiaison ? ['接口人'] : []].join('、')
      return { done: true, changed: targets.length, refs,
        message: `已收窄${targets.length > 1 ? ` ${targets.length} 条` : ''}：${onlyLiaison ? '现在只有接口人能用' : `已不让${who}使用`}。`
          + `${sameName ? '名册里同名的几位都排除了，如有不对请主人指出。' : ''}其他人照旧。` }
    }
    case 'unrestrict': {
      const staffNames = names(args.staff)
      const clearOnly = args.clear_only === true
      if (!staffNames.length && !clearOnly) return refusal('unrestrict 需要 staff（主人原话里点名的成员）或 clear_only=true。')
      for (const name of staffNames) if (!quoted(turn.owner.text, name)) return refusal(`放宽范围只认主人本轮亲口点名：原话里没有「${name}」，没有放宽。请主人说清楚是哪一位。`)
      const resolved = resolveTargets(args, turn, state, items, false)
      if ('ask' in resolved) return candidates(resolved.ask, '放宽')
      const [target] = resolved.targets
      if (target?.kind !== 'fact') return refusal('请指定要放宽的那一条。')
      const exclude: MemoryPrincipal[] = []
      for (const name of staffNames) {
        if (isLiaisonName(name)) { exclude.push({ kind: 'liaison' }); continue }
        const found = membersNamed(name, members, target.item.workspaceId)
        if (found.length !== 1) return refusal(found.length ? `名册里有 ${found.length} 位「${name}」，没有放宽。请主人指定是哪个区的哪一位。` : `名册里没有「${name}」，没有放宽。`)
        exclude.push({ kind: 'staff', staffId: found[0]!.id })
      }
      const receipt = await run({ action: 'unrestrict', target: { factId: target.item.factId, expectedRevision: target.item.revision }, expectedEpoch: epoch(),
        ...exclude.length && { exclude }, ...clearOnly && { clearOnly: true } })
      const item = nowText(receipt.factId)
      return { done: true, refs: receipt.refs, message: `已撤销限制。${item ? readersLabel(item, directory, members) + '。' : ''}` }
    }
    case 'assign_workspace': {
      const named = str(args.workspace)
      if (!named) return refusal('assign_workspace 需要 workspace：照录主人本轮原话里的区名。')
      if (!quoted(turn.owner.text, named)) return refusal(`归区只认主人本轮亲口说的区名：原话里没有「${named}」，没有归区。请主人说清楚给哪个区用。`)
      const spaces = directory.workspaces().filter(space => !space.archived && nfc(space.name) === nfc(named))
      if (spaces.length !== 1) return refusal(spaces.length ? `有 ${spaces.length} 个叫「${named}」的工作区，没有归区。请主人指定。` : `没有叫「${named}」的工作区（或已归档），没有归区。`)
      const space = spaces[0]!
      const resolved = resolveTargets(args, turn, state, items, true)
      if ('ask' in resolved) return candidates(resolved.ask, '归区')
      const [target] = resolved.targets
      const receipt = await run({ action: 'assign_workspace', target: target!.kind === 'fact'
        ? { factId: target!.item.factId, expectedRevision: target!.item.revision } : target!.target, expectedEpoch: epoch(), workspaceId: space.id })
      return { done: true, workspace: space.name, refs: receipt.refs,
        message: `已归到「${space.name}」：该区的 DSH 成员都能用，Codex、Claude Code 成员不会拿到。` }
    }
  }
}

/**
 * chief_memory 交给模型的文字：第一行是本次读到或改过的记忆版本标记（与召回注入的标记同一格式），其后是 JSON 结果。
 * 标记留在接口人的原生历史里，宿主据此把这段对话当作“用过记忆”：之后的转交照样挡住，忘记或撤权后换段。
 */
export function memoryToolText(value: unknown): string {
  const { memory_versions: versions, ...rest } = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const refs: MemoryRef[] = Array.isArray(versions) ? versions.flatMap(row => Array.isArray(row) && typeof row[0] === 'string' && Number.isSafeInteger(row[1])
    ? [{ factId: row[0], revision: row[1] as number }] : []) : []
  return [memoryBindingLine(refs), JSON.stringify(rest)].filter(Boolean).join('\n')
}
