import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { isChatInputAttachment } from '../core/chat-attachments.ts'
import { WORKFORCE_LIMITS } from '../core/workforce-limits.ts'
import type { WorkforceFile, WorkforceInput } from './workforce-protocol.ts'

export const GROUP_FILE_TYPES = ['.md', '.txt', '.html', '.htm'] as const
export const MAX_WORKFORCE_FILES = WORKFORCE_LIMITS.count
export const MAX_WORKFORCE_BYTES = WORKFORCE_LIMITS.total
export const MAX_WORKFORCE_FILE_BYTES = WORKFORCE_LIMITS.bytes

export function isWorkforceName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && !!value.trim() && value !== '.' && value !== '..'
    && !/[\\/\x00-\x1f\x7f]/.test(value) && !/^[A-Za-z]:/.test(value)
}

/** Interpret only the wire format. Never resolve a node path against the center's filesystem. */
export function isWorkforcePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !/[:?#\\\x00-\x1f\x7f]|%(?:00|25|2e|2f|5c)/i.test(value)
    && !value.startsWith('~/') && value.split('/').every(part => !!part && !part.startsWith('.'))
    && (GROUP_FILE_TYPES as readonly string[]).includes(posix.extname(value).toLowerCase())
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('节点附件列表格式错误')
  if (value.length > MAX_WORKFORCE_FILES) throw new Error('每次最多传递 12 份节点附件')
  return value
}

/** Strict round-trip rejects padding tricks, ignored bytes and alternate base64 alphabets. */
function decode(data: unknown, sha256: unknown, total: number) {
  if (typeof data !== 'string' || typeof sha256 !== 'string') throw new Error('节点附件缺少内容或摘要')
  if (data.length > 4 * Math.ceil(MAX_WORKFORCE_FILE_BYTES / 3)) throw new Error('节点单份附件不能超过 512 KiB')
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > MAX_WORKFORCE_FILE_BYTES || total + bytes.length > MAX_WORKFORCE_BYTES)
    throw new Error('节点单份附件最多 512 KiB，每次合计最多 2 MiB')
  if (bytes.toString('base64') !== data || createHash('sha256').update(bytes).digest('hex') !== sha256)
    throw new Error('节点附件内容或摘要无效')
  return bytes
}

/** Pick only public handle fields. A storage path, staged receipt or access grant never crosses devices. */
export function validateInputs(value: unknown): WorkforceInput[] {
  let total = 0
  const seen = new Set<string>()
  return list(value).map(item => {
    if (!isChatInputAttachment(item)) throw new Error('节点输入附件格式错误')
    const {id, name, kind, bytes, mediaType, readOnly, data, sha256} = item as WorkforceInput
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || seen.has(id) || !isWorkforceName(name)
      || (mediaType !== undefined && (mediaType.length > 255 || !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mediaType)))
      || (kind === 'image' && !['image/png','image/jpeg','image/webp','image/gif'].includes(mediaType ?? ''))
      || (readOnly !== undefined && typeof readOnly !== 'boolean')) throw new Error('节点输入附件标识或类型无效')
    if (decode(data,sha256,total).length !== bytes) throw new Error('节点输入附件大小不符')
    seen.add(id)
    total += bytes
    return {id,name,kind,bytes,data,sha256,...mediaType && {mediaType},...readOnly !== undefined && {readOnly}}
  })
}

export function validateFiles(value: unknown): WorkforceFile[] {
  let total = 0
  const seen = new Set<string>()
  return list(value).map(item => {
    if (!item || typeof item !== 'object') throw new Error('节点交付附件格式错误')
    const {name, path, data, sha256} = item as WorkforceFile
    if (!isWorkforceName(name) || !isWorkforcePath(path) || seen.has(path)) throw new Error('节点交付附件名称或相对路径无效')
    const bytes = decode(data,sha256,total)
    if (!isUtf8(bytes) || bytes.includes(0)) throw new Error('节点交付附件需要是 UTF-8 文本')
    seen.add(path)
    total += bytes.length
    return {name,path,data,sha256}
  })
}
