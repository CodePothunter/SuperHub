import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { SECRET } from '../core/export.ts'
import { personNameKey, validId } from '../core/poc.ts'
import { PROFILE_PARAGRAPH_MAX, type ProfileImportCategory, type ProfileImportItem, type ProfileImportTarget, type ProfileSavedItem, type ProfileTargetVersion } from '../core/profile-import.ts'
import { currentGoal, SUPERHUB_GOALS_FILE, type GoalCandidate, type GoalVersion } from '../core/superhub-goals.ts'
import { profileDirectory, readProfileFile, writeProfileFile } from './profile-import-files.ts'
import { formatDoc, parseDoc, personAliases } from './roster.ts'
import { workspaceError, workspaceFingerprint, type SuperhubGoals } from './superhub-goals.ts'

const SECTIONS = {
  identity: ['me.md', '身份与背景', '关于我'],
  stage: ['me.md', '当前阶段', '关于我'],
  preferences: ['me.md', '偏好', '关于我'],
  collaboration: ['AGENTS.md', '我希望幕僚团怎样帮我', '协作约定'],
  principles: ['AGENTS.md', '原则', '协作约定'],
} as const

const SECRET_MARKER = /\[机密\]|【机密】|［机密］/
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
const BLANK_OR_TEMPLATE = /^(?:\s*$|（(?:例[：:]|待定|每周))/
const CONFIDENTIAL = ' [机密]'
const PROSE_START = /^(?:[\p{L}\p{N}\p{Extended_Pictographic}「『“"'(（]|&#\d{1,7};|&lt;)/u
const ORDERED_START = /^\d{1,9}[.)][ \t]+/
const isProse = (text: string) => PROSE_START.test(text) && !ORDERED_START.test(text)
function markdownText(text: string) {
  // Preserve the paragraph's block shape even when the confirmed literal text starts with Markdown syntax.
  const literal = isProse(text) ? text : text.replace(/^./u, first => '&#' + first.codePointAt(0) + ';')
  return literal.replace(/<(?=[!/?A-Za-z])/g, '&lt;')
}
const readableText = (text: string) => text.replace(/^&#(\d{1,7});/, (original,value:string) => {
  const code = Number(value)
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : original
}).replaceAll('&lt;', '<')

export type ProfileFact = Pick<ProfileImportItem, 'id' | 'category' | 'text' | 'quote' | 'sourceType' | 'subject' | 'confidential'>
export type ProfileCandidate = Omit<ProfileImportItem, 'targets'> & {
  /** Snapshot of the bound paragraph or insertion point, independent of unrelated edits. */
  basis?: string
  facts?: ProfileFact[]
}
export interface ProfileLocation {
  view: ProfileImportTarget
  kind: 'entry' | 'append'
  category: ProfileImportCategory
  subject?: string
  heading?: string
  basis: string
  path?: string
  observedVersion: ProfileTargetVersion
}
export type ProfilePatch = (before: string, replacement: string) => string
export const personalTopic = (item: ProfileFact) => item.category === 'stage' || item.category === 'preferences' || item.category === 'identity'
export function validTopic(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ·、（）()＆&—-]*$/u.test(value) && value === value.trim()
}
type Doc = ReturnType<typeof readProfileFile>
interface Entry { id: string; text: string; start: number; end: number; prefix: string }
interface Section { entry: Entry[]; at: number; current?: string; append: boolean; found: boolean; revision?: string }
interface FileTarget {
  kind: 'file'
  view: ProfileImportTarget
  label: string
  path?: string
  doc: Doc
  section: Section
  heading: string
  entry?: Entry
  subject?: string
}
interface GoalTarget {
  kind: 'goal'
  view: ProfileImportTarget
  id?: string
  current?: GoalVersion
  candidate?: GoalCandidate
}
type Target = FileTarget | GoalTarget
export type ProfileWrite =
  | {kind: 'recorded'; saved: ProfileSavedItem}
  | {kind: 'goal'; id?: string; args: Record<string, unknown>; text: string}
  | {kind: 'file'; path: string; before: ProfileTargetVersion; after: string; remove?: {start: number; end: number};
      start: number; end: number; insert: string; saved: ProfileSavedItem}

export const profileText = (value: string) => value.trim().replace(/[ \t]*(?:\r\n|[\r\n\u0085\u2028\u2029])[ \t]*/g, ' ')
const compare = (value: string) => profileText(readableText(value)).normalize('NFKC').replace(/\s+/g, ' ')
export const isPrivateProfileText = (value: string) => SECRET_MARKER.test(value)
const withoutSecret = (value: string) => compare(value.replace(/\[机密\]|【机密】|［机密］/g, ''))
const sameText = (a: string, b: string) => !!withoutSecret(a) && withoutSecret(a) === withoutSecret(b)
const matching = (a: string, b: string, confidential: boolean) => sameText(a, b) && (!(confidential || isPrivateProfileText(a)) || SECRET.test(b))
const entryId = (path: string, value: string, copy: number) => 'entry-' + workspaceFingerprint([path, value, copy]).slice(0, 32)
const eolOf = (text: string) => /\r\n|\n|\r/.exec(text)?.[0] ?? '\n'

function outline(body: string) {
  const visible = body.replace(/<!--[\s\S]*?(?:-->|$)/g, comment => comment.replace(/[^\r\n]/g, ' '))
  const headings: {depth: number; title: string; start: number; end: number}[] = []
  let fence: string | undefined
  for (const row of visible.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(row[0].trimEnd())
    if (marker) {
      const delim = marker[1]!
      if (!fence) fence = delim
      else if (fence[0] === delim[0] && fence.length <= delim.length && !marker[2]) fence = undefined
      continue
    }
    if (fence) continue
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*#*\s*$/.exec(row[0].trimEnd())
    if (heading) headings.push({depth: heading[1]!.length, title: heading[2]!, start: row.index, end: row.index + row[0].length})
  }
  return {headings, visible, fence}
}

/** Only independent prose paragraphs and list entries are editable. Other Markdown remains byte-for-byte intact. */
function readSection(path: string, body: string, title: string, parsed = outline(body)): Section {
  const {headings, visible, fence} = parsed
  const matches = headings.filter(row => row.depth >= 2 && row.title === title)
  const selected = matches[0]
  const next = selected && headings.find(row => row.start > selected.start)
  const at = next?.start ?? body.length
  const openComment = body.lastIndexOf('<!--') > body.lastIndexOf('-->')
  const section: Section = {entry: [], at, append: matches.length < 2 && (!!next || (!fence && !openComment)), found: !!selected}
  if (!selected || matches.length !== 1) return section
  const region = body.slice(selected.end, at)
  section.revision = workspaceFingerprint(region.trim())
  const rows = [...visible.slice(selected.end, at).matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)]
  const copies = new Map<string, number>()
  let inFence: string | undefined
  const lineText = (index: number) => rows[index]?.[0].replace(/(?:\r\n|[\r\n])$/, '') ?? ''
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    const line = lineText(index)
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line.trimEnd())
    if (marker) {
      const delim = marker[1]!
      if (!inFence) inFence = delim
      else if (inFence[0] === delim[0] && inFence.length <= delim.length && !marker[2]) inFence = undefined
      continue
    }
    if (inFence) continue
    const bullet = /^([-*+][ \t]+)(\S.*)$/.exec(line)
    if ((!bullet && (!isProse(line) || lineText(index - 1).trim())) || BLANK_OR_TEMPLATE.test(bullet?.[2] ?? line)) continue
    // Plain text may soft-wrap across lines. Never split off a nested block, table, quote, comment or list continuation.
    const start = selected.end + row.index
    while (isProse(lineText(index + 1))) index++
    const final = rows[index]!
    const end = selected.end + final.index + lineText(index).length
    if (lineText(index + 1).trim() && !/^[-*+][ \t]+/.test(lineText(index + 1))
      || !lineText(index + 1).trim() && /^ {2,}\S/.test(lineText(index + 2))) continue
    const original = body.slice(start, end)
    if (original !== visible.slice(start, end)) continue
    const text = original.slice(bullet?.[1]?.length ?? 0).trim()
    if (text.length > PROFILE_PARAGRAPH_MAX) continue
    const copy = copies.get(text) ?? 0
    copies.set(text, copy + 1)
    section.entry.push({id: entryId(path, text, copy), text, start, end, prefix: bullet?.[1] ?? ''})
  }
  section.current = section.entry.map(entry => readableText(entry.text)).join('\n')

  return section
}

function choices(path: string, doc: Doc, heading: string, label: string, item: ProfileCandidate, add = 'new', parsed?: ReturnType<typeof outline>): FileTarget[] {
  const section = readSection(path, doc.text, heading, parsed)
  const base = {kind: 'file' as const, path, label, doc, heading, section}
  const options = section.entry.map(entry => ({...base, entry, view: {
    id: entry.id, label: label + ' · 替换条目', version: doc.version, current: readableText(entry.text),
    match: matching(item.text, entry.text, item.confidential),
  }}))
  return section.append ? [{...base, view: {id: add, label: label + ' · 新增条目', version: doc.version, current: section.current}}, ...options] : options
}

function withSecret(value: string, confidential: boolean): string {
  const text = profileText(value).replace(/［机密］/g, '[机密]')
  return confidential && !SECRET.test(text) ? text + CONFIDENTIAL : text
}

function appendEntry(target: FileTarget, text: string, previous = target.doc.text): string {
  const {section, doc, heading} = target
  const eol = eolOf(doc.text)
  const before = doc.text.slice(0, section.at)
  const gap = !before || before.endsWith(eol + eol) ? '' : before.endsWith(eol) ? eol : eol + eol
  const header = section.found ? '' : '## ' + heading + eol + eol
  const ending = section.at < doc.text.length ? eol + eol : !previous || /[\r\n]$/.test(previous) ? eol : ''
  return gap + header + (section.entry.at(-1)?.prefix ?? '- ') + text + ending
}

export class ProfileImportTargets {
  constructor(private readonly root: string, private readonly goals: SuperhubGoals,
    private readonly committed?: (message: string, paths: string[]) => void, private readonly preview?: ProfilePatch) {}

  private choices(item: ProfileCandidate): Target[] {
    if (item.category === 'goal') return this.goalChoices(item)
    if (item.category === 'person') return this.personChoices(item)
    const [path, heading, label] = SECTIONS[item.category]
    return choices(path, readProfileFile(join(this.root, path)), heading, label + ' · ' + heading, item)
  }

  private checkGoalFiles() {
    readProfileFile(join(this.root, 'goals.md'))
    readProfileFile(join(this.root, SUPERHUB_GOALS_FILE))
  }

  private goalChoices(item: ProfileCandidate): GoalTarget[] {
    this.checkGoalFiles()
    const existing: GoalTarget[] = this.goals.list().map(goal => {
      const current = currentGoal(goal)
      return {kind: 'goal', id: goal.id, current, view: {
        id: goal.id, version: workspaceFingerprint(current), label: '目标 · ' + current.name,
        current: [current.name, current.description].filter(Boolean).join('\n'),
        match: matching(item.text, current.name, item.confidential),
      }}
    })
    const previous: GoalTarget[] = this.goals.candidates().map(candidate => ({
      kind: 'goal', candidate, view: {
        id: 'candidate-' + candidate.id, version: workspaceFingerprint(candidate), label: '目标 · ' + candidate.section,
        current: candidate.text, match: matching(item.text, candidate.text, item.confidential),
      },
    }))
    return [{kind: 'goal', view: {id: 'new', version: 0, label: '新增目标'}}, ...existing, ...previous]
  }

  private peopleDocs() {
    const path = join(this.root, 'people')
    const rows = profileDirectory(path) ? readdirSync(path, {withFileTypes: true}) : []
    return rows.flatMap(row => {
      const id = row.name.slice(0, -3)
      if (!row.isFile() || !row.name.endsWith('.md') || !validId(id)) return []
      const rel = 'people/' + row.name
      const doc = readProfileFile(join(this.root, rel))
      const {meta} = parseDoc(doc.text)
      return [{id, rel, doc, meta, names: [meta.name || id, ...personAliases(meta.aliases)]}]
    })
  }

  mentionedSubjects(source: string): string[] {
    return [...new Set(this.peopleDocs().flatMap(row => row.names.filter(name => name && source.includes(name))))]
      .sort((a,b) => source.indexOf(a) - source.indexOf(b) || b.length - a.length)
  }

  private matchedPeople(subject: string) {
    const wanted = personNameKey(compare(subject))
    return this.peopleDocs().flatMap(person => {
      const at = person.names.findIndex(name=>personNameKey(compare(name))===wanted)
      return at < 0 ? [] : [{...person,alias:at > 0}]
    })
  }

  private personChoices(item: ProfileCandidate, semantic = false): FileTarget[] {
    if (!item.subject) return []
    let knownAlias = false
    let knownName = false
    const existing = this.matchedPeople(item.subject).flatMap(({id,rel,doc,meta,alias}) => {
      if (alias) knownAlias = true
      else knownName = true
      const label = [meta.name || id, meta.organization, meta.team].filter(Boolean).join(' · ') + '（' + id + '）'
      const facts = choices(rel, doc, '事实', label, item, 'person-' + id)
      const interactions = semantic ? choices(rel, doc, '互动', label, item).filter(choice => choice.entry) : []
      return [...facts, ...interactions].map(target => ({ ...target, view: { ...target.view, personId: id } }))
    })
    if (knownAlias || knownName && (semantic || !existing.length)) return existing
    return [{
      kind: 'file', subject: item.subject, label: '人物 · ' + item.subject, doc: {text: '', version: 0}, heading: '事实',
      section: {entry: [], at: 0, append: true, found: false},
      view: {id: 'new', label: '新增人物 · ' + item.subject, version: 0},
    }, ...existing]
  }

  private semanticChoices(item: ProfileCandidate, heading?: string): Target[] {
    if (item.category === 'person') return this.personChoices(item, true).filter(target => !heading || target.heading === heading)
    if (!personalTopic(item)) return this.choices(item)
    const doc = readProfileFile(join(this.root, 'me.md'))
    const parsed = outline(doc.text)
    const current = parsed.headings.filter(row => row.depth >= 2).map(row => row.title)
    const preferred = SECTIONS[item.category as 'stage' | 'preferences' | 'identity'][1]
    const titles = heading ? [heading] : [...new Set(current.length ? current : [preferred])]
    return titles.flatMap(title => choices('me.md', doc, title, '关于我 · ' + title, item,
      'section-' + workspaceFingerprint(title).slice(0, 32), parsed))
  }

  locations(item: ProfileCandidate, heading?: string): ProfileLocation[] {
    const targets = this.semanticChoices(item, heading)
    return targets.flatMap<ProfileLocation>(target => {
      if (target.kind === 'goal') {
        const entry = !!(target.id || target.candidate)
        const base = entry ? target.view.version : targets.map(row => [row.view.id, row.view.version])
        const basis = workspaceFingerprint(base)
        return [{view:{...target.view,version:basis},category:item.category,kind:entry ? 'entry' : 'append',basis,observedVersion:basis}]
      }
      if (target.entry && target.section.entry.filter(row => row.text === target.entry?.text).length > 1) return []
      const base = target.entry ? [target.path, target.heading, target.entry.text]
        : [target.path ?? target.subject, target.heading, target.section.found, target.section.revision ?? '']
      const label = target.view.personId ? target.label + ' · ' + target.heading : target.label
      const basis = workspaceFingerprint(base)
      return [{view: {...target.view,label,version:basis,current:target.entry ? readableText(target.entry.text) : undefined},
        category:item.category,subject:item.subject,kind:target.entry ? 'entry' : 'append',heading:target.heading,basis,
        path:target.path,observedVersion:target.view.personId
          ? workspaceFingerprint([...parseDoc(target.doc.text).sections].filter(([,body]) => body.trim())) : target.doc.version}]
    })
  }

  private inventory(category: ProfileImportCategory, subject?: string): ProfileCandidate {
    return {id:'catalogue',version:1,text:'',quote:'',category,subject,confidential:false,sourceType:'unknown',status:'pending'}
  }

  editorLocations(): ProfileLocation[] {
    return (['preferences','collaboration','principles','goal'] as const).flatMap(category => this.locations(this.inventory(category)))
  }

  subjectLocations(subject: string): ProfileLocation[] {
    return this.locations(this.inventory('person',subject))
  }

  unambiguous(item: ProfileCandidate): boolean {
    return !!item.subject && this.matchedPeople(item.subject).length < 2
  }

  /** A new title is interpreted only inside me.md. Existing or ambiguous headings must use an offered location. */
  newTopic(item: ProfileCandidate, heading: string): ProfileLocation | undefined {
    if (!personalTopic(item) || !validTopic(heading)) return
    const target = this.semanticChoices(item, heading)[0]
    if (target?.kind !== 'file' || target.section.found || !target.section.append) return
    return this.locations(item, heading)[0]
  }

  relocate(source: ProfileLocation, destination: ProfileLocation): ProfileLocation {
    const basis = workspaceFingerprint([source.basis,destination.basis])
    return {...source,heading:destination.heading,view:{...source.view,label:destination.view.label,version:basis},basis}
  }

  /** A new fact was compared against the file, including other chapters where it might already be recorded. */
  addition(location: ProfileLocation): ProfileLocation {
    const basis = workspaceFingerprint([location.basis,location.observedVersion])
    return {...location,basis,view:{...location.view,version:basis}}
  }

  bound(item: ProfileCandidate): ProfileLocation | undefined {
    const proposal = item.proposal
    if (!proposal?.targetId) return
    if (item.category === 'person' && !this.unambiguous(item)) return
    const locations = this.locations(item, proposal.sourceHeading ?? proposal.heading)
    const source = locations.find(location => location.view.id === proposal.targetId)
    if (source && proposal.kind === 'add') return this.addition(source)
    if (!source || !proposal.sourceHeading) return source
    const destination = this.locations(item, proposal.heading).find(row => row.kind === 'append')
    return destination && this.relocate(source, destination)
  }

  list(item: ProfileCandidate): ProfileImportTarget[] {
    if (item.proposal && item.proposal.kind !== 'clarify') {
      if (item.saved) return this.locations(item, item.proposal.heading)
        .filter(location => location.view.id === item.saved!.targetId).map(location => location.view)
      const target = this.bound(item)
      return target ? [target.view] : []
    }
    return this.choices(item).map(target => target.view)
  }

  plan(item: ProfileCandidate, targetId: string, version: ProfileTargetVersion, text: string, requestKey: string): ProfileWrite {
    const proposal = item.proposal
    const semantic = proposal && proposal.kind !== 'clarify'
    const current = semantic && (item.saved
      ? this.locations(item,proposal.heading).find(row => row.view.id === targetId) : this.bound(item))
    if (proposal && proposal.kind !== 'clarify' && !item.saved) {
      if (proposal.kind === 'covered' || !current || current.basis !== item.basis || targetId !== proposal.targetId) {
        return workspaceError(409, '档案或整理建议已有变化，请重新整理后再采纳')
      }
    }
    const moveTo = !item.saved && proposal?.sourceHeading && proposal.heading
    const targets = proposal && proposal.kind !== 'clarify' ? this.semanticChoices(item, moveTo ? proposal.sourceHeading : proposal.heading) : this.choices(item)
    const target = targets.find(candidate => candidate.view.id === targetId)
    if (!target || (semantic ? current && current.view.version : target.view.version) !== version) {
      return workspaceError(409, '资料档案已更新，请重新核对后再保存')
    }
    const before = target.kind === 'file' ? target.entry?.text : target.current?.name ?? target.candidate?.text
    const value = withSecret(text, item.confidential || isPrivateProfileText(before ?? ''))
    const max = target.kind === 'goal' ? 200 : proposal ? PROFILE_PARAGRAPH_MAX : 1200
    if (!withoutSecret(value) || value.length > max || CONTROLS.test(value)) return workspaceError(400, '请填写有效的资料内容，最多 ' + max + ' 字')
    if (target.kind === 'goal') {
      const duplicate = targetId === 'new' && targets.find(other => other.kind === 'goal' && (other.current || other.candidate)
        && sameText(value, other.current?.name ?? other.candidate!.text))
      if (duplicate) return workspaceError(409, '已有相同目标，请核对并选择已有目标')
      if (target.id && value === target.current?.name) return {kind: 'recorded', saved: {targetId, label: '目标 · ' + value, text: value}}
      const args = {requestId: 'profile-import-' + requestKey, expectedVersion: target.current?.version ?? 0,
        name: value, reason: '主人核对并保存外部助手资料', ...(target.candidate && {candidateId: target.candidate.id})}
      return {kind: 'goal', id: target.id, args, text: value}
    }

    const path = target.path ?? ('people/p-' + randomUUID() + '.md')
    const duplicate = target.section.entry.find(entry => entry !== target.entry && sameText(value, entry.text))
    if (duplicate && !target.entry && matching(value, duplicate.text, item.confidential)) {
      return {kind: 'recorded', saved: {targetId: duplicate.id, label: target.label, text: readableText(duplicate.text)}}
    }
    if (duplicate) return workspaceError(409, '目标档案已有相同内容，请核对已有条目')
    if (!moveTo && target.entry && matching(value, target.entry.text, item.confidential)) {
      return {kind: 'recorded', saved: {targetId: target.entry.id, label: target.label, text: readableText(target.entry.text)}}
    }
    const start = target.entry?.start ?? target.section.at
    const end = target.entry?.end ?? start
    const entry = markdownText(value)
    const preview = this.preview ?? ((_before, after) => after)
    if (moveTo) {
      if (!target.entry || path !== 'me.md' || !validTopic(moveTo)) return workspaceError(409, '资料位置已变更，请重新整理')
      const remove = {start, end: end + (/^(?:\r\n|\r|\n)/.exec(target.doc.text.slice(end))?.[0].length ?? 0)}
      const remainder = target.doc.text.slice(0,start) + preview(target.doc.text.slice(start,remove.end),'') + target.doc.text.slice(remove.end)
      const section = readSection(path, remainder, moveTo)
      if (!section.append || section.entry.some(row => sameText(value, row.text))) return workspaceError(409, '目标主题已变更，请重新整理')
      const moved = {...target, doc: {...target.doc, text: remainder}, entry: undefined, heading: moveTo, section}
      const insert = preview('',appendEntry(moved,entry,target.doc.text))
      const next = remainder.slice(0, section.at) + insert + remainder.slice(section.at)
      // Persist one compare-and-swap for both paragraph locations. Recovery never sees a half-moved paragraph.
      return {kind: 'file', path, before:target.doc.version, after: workspaceFingerprint(next), remove, start: section.at, end: section.at,
        insert, saved: {targetId: entryId(path, entry, 0), label: proposal!.label!, text: value}}
    }
    const replacement = target.subject
      ? formatDoc({meta: {name: target.subject}, sections: new Map([['事实', '- ' + entry]])}, ['画像', '事实', '互动'])
      : target.entry ? target.entry.prefix + entry : appendEntry(target, entry)
    const insert = preview(target.doc.text.slice(start,end),replacement)
    const updated = target.doc.text.slice(0, start) + insert + target.doc.text.slice(end)
    return {kind: 'file', path, before:target.doc.version, after: workspaceFingerprint(updated), start, end, insert,
      saved: {targetId: entryId(path, entry, 0), label: target.label, text: value}}
  }

  apply(change: ProfileWrite): ProfileSavedItem {
    if (change.kind === 'recorded') return change.saved
    if (change.kind === 'goal') {
      this.checkGoalFiles()
      const result = this.goals.change(change.id, change.args, () => false)
      return {targetId: result.goal.id, label: '目标 · ' + result.current.name, text: change.text}
    }
    const person = /^people\/(.+)\.md$/.exec(change.path)?.[1]
    if (change.path !== 'me.md' && change.path !== 'AGENTS.md' && !validId(person)) return workspaceError(503, '个人资料写入记录不可用')
    const path = join(this.root, change.path)
    const {text, version} = readProfileFile(path)
    if (version !== change.after) {
      if (version !== change.before) return workspaceError(409, '资料档案已更新，请重新核对后再保存')
      const base = change.remove ? text.slice(0, change.remove.start) + text.slice(change.remove.end) : text
      const next = base.slice(0, change.start) + change.insert + base.slice(change.end)
      if (workspaceFingerprint(next) !== change.after) return workspaceError(503, '个人资料写入记录不可用')
      profileDirectory(dirname(path), true)
      writeProfileFile(path, next)
    }
    this.committed?.('保存主人确认的个人资料', [change.path])
    return change.saved
  }

  appliedVersion(change: ProfileWrite) {
    return change.kind === 'file' && readProfileFile(join(this.root,change.path)).version === change.after
  }
}
