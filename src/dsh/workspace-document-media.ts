import {createHash, randomUUID} from 'node:crypto'
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import type {ServerResponse} from 'node:http'
import {basename, dirname, extname, isAbsolute, join, relative, resolve, sep} from 'node:path'
import {lexer, walkTokens, type Tokens} from 'marked'
import {redactSecrets} from '../core/redact.ts'
import {DOCUMENT_ASSET_ID, DOCUMENT_IMAGE_HREF_LIMIT, DOCUMENT_IMAGE_REFS, isV2DocumentMedia, type DocumentImageType, type V2DocumentAsset} from '../core/workspace-document-media.ts'
import type {V2Attachment} from '../core/workspace-v2.ts'
import {DOCUMENT_MEDIA_FOLDER} from './brain-private.ts'

export type DocumentContent = Pick<V2Attachment, 'format' | 'content' | 'media'>
export interface DocumentImage {type: DocumentImageType; bytes: Buffer}
export const DOCUMENT_IMAGE_MAX = 8 * 1024 * 1024
const DOCUMENT_IMAGES_MAX = 24 * 1024 * 1024
const MAX_PIXELS = 45_000_000
const MAX_DIMENSION = 12_000
const mimeByExt: Readonly<Record<string, DocumentImageType>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
}
const uploadRef = /^chief-attachment:([0-9a-f-]{36})$/
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/** The input path must be canonical and checked by its caller for working-directory or object-store scope. */
export function readVerifiedFile(path: string, limit: number): Buffer | undefined {
  let fd: number | undefined
  try {
    if (realpathSync(path) !== path) return
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) return
    if (process.platform === 'linux' && realpathSync('/proc/self/fd/' + fd) !== path) return
    const bytes = Buffer.alloc(stat.size)
    let used = 0
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, used)
      if (!count) break
      used += count
    }
    const after = fstatSync(fd)
    if (used !== bytes.length || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs || after.nlink !== 1) return
    return bytes
  } catch { return undefined }
  finally { if (fd !== undefined) closeSync(fd) }
}

function dimensions(width: number, height: number) {
  return width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION && width * height <= MAX_PIXELS
}

/** Bound decoding cost and check that the file can only be served as one of our bitmap types. */
function validImage(bytes: Buffer, type: DocumentImageType): boolean {
  const tag = (start: number, end: number) => bytes.toString('latin1', start, end)
  if (type === 'image/png') return bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    && bytes.readUInt32BE(8) === 13 && tag(12, 16) === 'IHDR' && tag(bytes.length - 8, bytes.length - 4) === 'IEND'
    && dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
  if (type === 'image/gif') return bytes.length >= 14 && (tag(0, 6) === 'GIF87a' || tag(0, 6) === 'GIF89a') && bytes.at(-1) === 0x3b
    && dimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8))
  if (type === 'image/webp') {
    if (bytes.length < 25 || tag(0, 4) !== 'RIFF' || tag(8, 12) !== 'WEBP' || bytes.readUInt32LE(4) !== bytes.length - 8) return false
    const chunk = tag(12, 16)
    if (chunk === 'VP8X' && bytes.length >= 30 && bytes.readUInt32LE(16) === 10) {
      return dimensions(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1)
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21)
      return dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1)
    }
    return chunk === 'VP8 ' && bytes.length >= 30 && tag(23, 26) === '\u009d\u0001\u002a'
      && dimensions(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff)
  }
  if (bytes.length < 10 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false
  let offset = 2
  while (offset + 4 < bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1]!
    if (marker === 0xff) { offset++; continue }
    if (marker === 0xda) break
    const length = bytes.readUInt16BE(offset + 2)
    if (length < 2 || offset + 2 + length > bytes.length) return false
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return length >= 8 && dimensions(bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5))
    }
    offset += 2 + length
  }
  return false
}

function objectDirectory(brain: string, create = false): string {
  let folder = realpathSync(brain)
  for (const name of ['ops', DOCUMENT_MEDIA_FOLDER]) {
    folder = join(folder, name)
    if (create && !lstatSync(folder, {throwIfNoEntry: false})) mkdirSync(folder, {mode: 0o700})
    if (!lstatSync(folder).isDirectory() || realpathSync(folder) !== folder) throw new Error('配图存储目录不可用')
  }
  return folder
}

function localImage(base: string, documentPath: string, href: string): DocumentImage | undefined {
  let decoded: string
  try { decoded = decodeURIComponent(href) } catch { return }
  if (isAbsolute(decoded) || /[:?#\\\x00-\x1f\x7f]/.test(decoded) || decoded.split('/').includes('..')) return
  const type = mimeByExt[extname(decoded).toLowerCase()]
  if (!type) return
  const path = resolve(dirname(documentPath), decoded), rel = relative(base, path)
  if (!rel || isAbsolute(rel) || rel.split(sep).some(part => part.startsWith('.'))) return
  const bytes = readVerifiedFile(path, DOCUMENT_IMAGE_MAX)
  return bytes && {type, bytes}
}

function keepImage(folder: string, id: string, bytes: Buffer): void {
  const path = join(folder, id)
  if (lstatSync(path, {throwIfNoEntry: false})) {
    if (readVerifiedFile(path, DOCUMENT_IMAGE_MAX)?.equals(bytes)) return
    throw new Error('已保存的配图校验失败')
  }
  const temporary = path + '.' + randomUUID() + '.tmp'
  try { writeFileSync(temporary, bytes, {mode: 0o600, flag: 'wx'}); renameSync(temporary, path) }
  finally { rmSync(temporary, {force: true}) }
}

function figureLabel(href: string, alt: string): string {
  const name = href.startsWith('chief-attachment:') || isAbsolute(href) ? alt : basename(href)
  return redactSecrets((name || alt || '未命名图片').replace(/[\p{C}\n\r]/gu, ' ').slice(0, 140))
}

/** Snapshot explicit Markdown images only. Historically archived documents never re-read their working copy. */
export function snapshotDocumentMedia(brain: string, base: string, path: string, file: DocumentContent,
  uploadedImage?: (id: string) => DocumentImage | undefined): DocumentContent {
  if (file.format !== 'markdown') return file
  const refs = new Map<string, string>()
  walkTokens(lexer(file.content), token => {
    if (token.type !== 'image') return
    const {href, text} = token as Tokens.Image
    if (href && (href.startsWith('chief-attachment:') || !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(href))) refs.set(href, text)
    if (refs.size > DOCUMENT_IMAGE_REFS) throw new Error(`一份文档最多可嵌入 ${DOCUMENT_IMAGE_REFS} 张配图`)
  })
  if (!refs.size) return file
  const media: V2DocumentAsset[] = []
  const stored = new Set<string>()
  const folder = objectDirectory(brain, true)
  let total = 0
  for (const [href, alt] of refs) {
    const mediaRef = uploadRef.exec(href)?.[1]
    const image = href.length > DOCUMENT_IMAGE_HREF_LIMIT ? undefined : mediaRef ? uploadedImage?.(mediaRef) : localImage(base, path, href)
    if (!image || image.bytes.length > DOCUMENT_IMAGE_MAX || !validImage(image.bytes, image.type)) {
      throw new Error(`配图「${figureLabel(href, alt)}」不可读。请核对工作目录中的图片、已授权材料、格式和大小后重新交付。`)
    }
    const id = digest(image.bytes)
    if (!stored.has(id)) {
      total += image.bytes.length
      if (total > DOCUMENT_IMAGES_MAX) throw new Error('配图总大小超过 24 MiB，请压缩后重新交付')
      keepImage(folder, id, image.bytes)
      stored.add(id)
    }
    media.push({href, id, type: image.type})
  }
  return {...file, media}
}

/** A digest by itself grants nothing; the caller must first prove access to this exact document. */
export function readDocumentMedia(root: string, attachment: DocumentContent, assetId: string): DocumentImage | undefined {
  if (attachment.format !== 'markdown' || !DOCUMENT_ASSET_ID.test(assetId) || !isV2DocumentMedia(attachment.media)) return
  const asset = attachment.media.find(entry => entry.id === assetId)
  if (!asset) return
  try {
    const bytes = readVerifiedFile(join(objectDirectory(root), asset.id), DOCUMENT_IMAGE_MAX)
    if (bytes && digest(bytes) === asset.id && validImage(bytes, asset.type)) return {type: asset.type, bytes}
  } catch { /* A missing or damaged image stays unavailable. */ }
}

export function sendDocumentImage(res: ServerResponse, image: DocumentImage): true {
  res.writeHead(200, {'content-type': image.type, 'content-length': image.bytes.length, 'content-disposition': 'inline',
    'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin'})
  res.end(image.bytes)
  return true
}
