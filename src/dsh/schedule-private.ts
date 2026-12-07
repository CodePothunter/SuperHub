import { createHash } from 'node:crypto'
import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { CONNECTOR_STUDIO_FOLDER } from './brain-private.ts'
import { profileDirectory, readProfileFile, writeProfileFile } from './profile-import-files.ts'

type Section = 'schedule-grants' | 'schedule-notices'
const digest = (id: string, body: string) => createHash('sha256').update(JSON.stringify([id,body])).digest('hex')

/** Write the immutable private payload first. An atomic public index update then makes that version active. */
export class SchedulePrivateFiles {
  private readonly studio: string
  private readonly directory: string
  private published = new Set<string>()

  constructor(private readonly ops: string, section: Section) {
    this.studio = join(ops, CONNECTOR_STUDIO_FOLDER)
    this.directory = join(this.studio, section)
  }

  put(id: string, payload: object): string {
    profileDirectory(this.ops, true)
    profileDirectory(this.studio, true)
    if (!existsSync(join(this.studio,'.gitignore'))) writeProfileFile(join(this.studio,'.gitignore'), '*\n')
    profileDirectory(this.directory, true)
    const body = JSON.stringify(payload), ref = digest(id,body), path = join(this.directory,ref+'.json')
    if (readProfileFile(path).text !== body) writeProfileFile(path,body)
    return ref
  }

  get<T>(id: string, ref: string): T | undefined {
    if (!/^[0-9a-f]{64}$/.test(ref)) return
    try {
      const { text } = readProfileFile(join(this.directory,ref+'.json'))
      if (text && digest(id,text) === ref) return JSON.parse(text) as T
    } catch { /* An unavailable private record must not hide unrelated notices or schedules. */ }
  }

  /** Call after the public rename succeeds. A reader can recover the previous reference if an edit failed before that point. */
  retain(refs: (string | undefined)[]) {
    const next = new Set(refs.filter((ref): ref is string => !!ref && /^[0-9a-f]{64}$/.test(ref)))
    for (const ref of this.published) {
      if (next.has(ref)) continue
      try { if (profileDirectory(this.directory)) unlinkSync(join(this.directory,ref+'.json')) } catch { /* already removed or unavailable */ }
    }
    this.published = next
  }
}
