import { personNameKey, type Person } from '../core/poc.ts'
import { memoryRecordWrite } from '../core/personal-memory.ts'
import type { Roster } from './roster.ts'
import type { SessionEventLike } from './ports.ts'
import { workspaceQuoted, type WorkspaceOwnerSource } from './liaison-workspace-target.ts'
import { nativeOwnerMessages, type SuperhubIntake } from './superhub.ts'

type Origin = SuperhubIntake['ownerTurnOrigin']
const words = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const identityNames = (person: Person) => [person.id, person.name, ...person.aliases ?? []].map(personNameKey)
const mentions = (text: string, person: Person) => identityNames(person).some(name => text.includes(name))

/** Bind the data being written to a human statement, independent of what tools were open in this chat. */
export function ownerPersonCorrection(roster: Roster, args: Record<string, unknown>, current: WorkspaceOwnerSource,
  events: readonly SessionEventLike[], originOf: Origin) {
  const refuse = () => new Error('人物更正可用 owner_quote 引用主人的具体原句，档案 ID 从花名册查取。外部资料请用 chief_import 的 connector 操作和原运行回执。')
  const currentOrigin = originOf(current)
  if (!currentOrigin) throw refuse()
  if (currentOrigin.operation === 'read') throw new Error('主人本轮指定了只读，请按只读方式回答。')
  const quote = words(args.owner_quote)
  const owners = events.flatMap(nativeOwnerMessages)
  let source = current
  if (args.owner_quote !== undefined) {
    if (!quote) throw new Error('owner_quote 需要主人说明这项更正的原句。')
    if (!workspaceQuoted(current, quote)) {
      const earlier = owners.findLast(row => row && workspaceQuoted(row, quote) && originOf(row))
      if (!earlier) throw new Error('在这段对话的主人原话中找不到这句更正，请核对 owner_quote。')
      source = earlier
    }
  }
  const statement = personNameKey(source.text)
  const quoted = personNameKey(quote || source.text)
  const supplied = (value: string) => !!value && quoted.includes(personNameKey(value))
  const person = words(args.person)
  const existing = args.kind === 'person_rename' ? roster.person(person.replace(/^person:/, '')) : roster.findPerson(person)
  if (!person || !existing && !supplied(person)) throw refuse()
  const managerKey = words(args.reports_to)
  const manager = managerKey ? roster.findPerson(managerKey) : undefined
  if (managerKey && !(supplied(managerKey) || manager && mentions(quoted, manager))) throw refuse()
  if (existing) {
    const others = roster.people().filter(row => row.id !== existing.id)
    const selected = originOf(source)?.context
    const onCard = selected?.surface === 'people' && selected.selectedId === 'person:' + existing.id
    const names = identityNames(existing).filter(name => quoted.includes(name))
    if (!names.length) {
      // Pronouns can refer to the selected card or the previous human statement's unambiguous subject.
      const index = owners.findLastIndex(row => row?.requestId === source.requestId)
      const previous = owners[index - 1]
      const otherSubjects = others.filter(row => row.id !== manager?.id)
      const priorSubject = previous && originOf(previous) && mentions(personNameKey(previous.text), existing)
        && !otherSubjects.some(row => mentions(personNameKey(previous.text), row))
      const inContext = !otherSubjects.some(row => mentions(statement, row)) && (onCard || priorSubject)
      if (otherSubjects.some(row => mentions(quoted, row)) || !mentions(statement, existing) && !inContext) {
        throw new Error('所选档案与这条主人更正中的人物不一致，请按原话中的姓名或已有称呼核对档案。')
      }
    } else if (!onCard && names.every(name => others.some(row => identityNames(row).includes(name)))) {
      const alternatives = others.filter(row => identityNames(row).some(name => names.includes(name)))
      const distinct = (['organization','team','role'] as const).some(key => {
        const value = existing[key]
        return value && statement.includes(personNameKey(value)) && alternatives.every(row => !row[key] || personNameKey(row[key]) !== personNameKey(value))
      })
      if (!distinct) throw new Error('这个称呼匹配多张档案，请核对：' + [existing, ...alternatives].map(row => row.name + '（person:' + row.id + '）').join('、'))
    }
  }
  const fields = memoryRecordWrite('chief_record', {...args, text: undefined, reports_to: undefined}) ?? []
  if (!fields.every(supplied)) throw refuse()
  const text = words(args.text)
  if (text && !supplied(text)) {
    if (!quote) throw refuse()
    // A free-form note can always store the verified original, even when the model paraphrased it.
    return {...args, text: quote, owner_quote: source.text}
  }
  return {...args, owner_quote: source.text}
}

/** Enum choices and normalized dates are model decisions. Shared prose and person/line targets need owner evidence. */
export function verifyOwnerRecord(roster: Roster, args: Record<string, unknown>, source: WorkspaceOwnerSource) {
  const statement = personNameKey(source.text)
  const supplied = (value: string) => !!value && statement.includes(personNameKey(value))
  const personNamed = (value: unknown) => {
    const key = words(value)
    const person = key ? roster.findPerson(key) : undefined
    return supplied(key) || !!person && mentions(statement, person)
  }
  const fields = memoryRecordWrite('chief_record', {...args, line: undefined, with: undefined}) ?? []
  if (words(args.channel)) fields.push(words(args.channel))
  const line = words(args.line)
  const id = words(args.id)
  const commitment = id && roster.ledger().find(row => row.id === id)
  if (fields.some(field => !supplied(field)) || args.person !== undefined && !personNamed(args.person)
    || Array.isArray(args.with) && !args.with.every(personNamed)
    || line && !supplied(line) && !supplied(roster.line(line)?.name ?? '')
    || id && !(supplied(id) || commitment && supplied(commitment.what))) {
    throw new Error('外部资料请用 chief_import 的 connector 操作和原运行回执。写入花名册的内容需要来自主人。')
  }
}
