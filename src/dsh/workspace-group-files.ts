import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { extname, join, sep } from 'node:path'
import type { V2Attachment } from '../core/workspace-v2.ts'
import { isV2DocumentMedia } from '../core/workspace-document-media.ts'
import { readVerifiedFile, type DocumentContent } from './workspace-document-media.ts'
import type { GroupAttachment } from './workspace-group-ledger.ts'
import { fileVersion } from './workspace-notices.ts'

export const GROUP_RESULTS_DIR = 'results'
export const GROUP_FILE_LIMIT = 512 * 1024
const formats: Record<string, V2Attachment['format']> = {'.md': 'markdown', '.txt': 'text', '.html': 'html', '.htm': 'html'}

/** Read within the working copy authorized for this member, without following a replaced final entry. */
export function readGroupFile(base: string, file: GroupAttachment): DocumentContent | undefined {
  if (!file.path.startsWith(base + sep) || !formats[extname(file.path).toLowerCase()]) return
  const bytes = readVerifiedFile(file.path, GROUP_FILE_LIMIT)
  return bytes && groupFileContent(file.path, bytes)
}

/** Decode local and node snapshots identically, without resolving node paths on the center. */
export function groupFileContent(path: string, bytes: Buffer): DocumentContent | undefined {
  const format = formats[extname(path).toLowerCase()]
  if (!format || bytes.length > GROUP_FILE_LIMIT) return
  const content = bytes.toString('utf8')
  if (content.includes('\0') || !bytes.equals(Buffer.from(content))) return
  return {format, content}
}

/** The content digest also names the version kept beside the original group ledger. */
export function keepGroupFile(dir: string, content: DocumentContent): string {
  const version = fileVersion(content)
  const archive = join(dir, GROUP_RESULTS_DIR), path = join(archive, version + '.json')
  mkdirSync(archive, {recursive: true, mode: 0o700})
  if (realpathSync(archive) !== archive || !lstatSync(archive).isDirectory()) throw new Error('群交付记录目录的归属已改变')
  if (existsSync(path)) {
    if (readKeptGroupFile(dir, version)) return version
    throw new Error('群交付版本已经损坏')
  }
  const temporary = path + '.' + randomUUID() + '.tmp'
  try { writeFileSync(temporary, JSON.stringify(content), {mode: 0o600, flag: 'wx'}); renameSync(temporary, path) }
  finally { rmSync(temporary, {force: true}) }
  return version
}

export function readKeptGroupFile(dir: string, version: string): DocumentContent | undefined {
  if (!/^[a-f0-9]{64}$/.test(version)) return
  const path = join(dir, GROUP_RESULTS_DIR, version + '.json')
  try {
    const bytes = readVerifiedFile(path, GROUP_FILE_LIMIT * 8)
    if (!bytes) return
    const file = JSON.parse(bytes.toString('utf8')) as Partial<DocumentContent>
    if (!file.format || !Object.values(formats).includes(file.format) || typeof file.content !== 'string') return
    if (file.media !== undefined && (file.format !== 'markdown' || !isV2DocumentMedia(file.media))) return
    const content = {format: file.format, content: file.content, ...(file.media && {media: file.media})}
    if (fileVersion(content) === version) return content
  } catch { /* the version may have preceded archived bytes */ }
}
