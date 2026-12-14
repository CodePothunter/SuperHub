import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { posix, resolve, sep } from 'node:path'
import { lexer, walkTokens } from 'marked'
import { redactSecrets } from '../core/redact.ts'
import { readVerifiedFile } from './workspace-document-media.ts'
import { groupFileContent, keepGroupFile } from './workspace-group-files.ts'
import type { GroupAttachment, GroupLineInput } from './workspace-group-ledger.ts'
import { isWorkforceName, isWorkforcePath, MAX_WORKFORCE_BYTES, MAX_WORKFORCE_FILES, MAX_WORKFORCE_FILE_BYTES, validateFiles } from './workforce-files.ts'
import type { WorkforceFile, WorkforceLocation } from './workforce-protocol.ts'

const unsupported = '节点交付链接不可用，请使用项目内的相对路径。'
const unavailable = '节点交付文件不可读、格式不符或超过大小限制，请核对后重新交付。'
const sensitive = /(?:^|[_.-])(?:credentials?|passwords?|secrets?|tokens?|api[-_]?keys?|private[-_]?keys?|id_rsa|id_ed25519)(?:$|[_.-])/i

/** Only explicit inline links. Code examples, references and embedded images never authorize reads. */
function deliveryLinks(text: string, issues: Set<string>) {
  const links = new Map<string, string>()
  walkTokens(lexer(text), token => {
    if (token.type !== 'link' || !/^\[[^\]\n]{1,160}\]\(/.test(token.raw)) return
    if (/^(?:https?:|mailto:|#)/i.test(token.href)) return
    let path: string
    try { path = decodeURIComponent(token.href).replace(/^(?:\.\/)+/, '') }
    catch { issues.add(unsupported); return }
    if (!isWorkforcePath(path) || path.split('/').some(part => sensitive.test(part)) || redactSecrets(path) !== path) {
      issues.add(unsupported)
      return
    }
    if (links.has(path)) return
    if (links.size >= MAX_WORKFORCE_FILES) { issues.add('一次最多交付 12 个文件，请分批提交。'); return }
    const label = token.text.trim() || posix.basename(path)
    if (!isWorkforceName(label) || redactSecrets(label) !== label) { issues.add(unsupported); return }
    links.set(path, label)
  })
  return links
}

export function collectWorkforceFiles(text: string, workDir: string): {files?: WorkforceFile[]; deliveryIssues?: string[]} {
  const files: WorkforceFile[] = []
  const issues = new Set<string>()
  try {
    const links = deliveryLinks(text, issues)
    if (links.size) {
      const base = realpathSync(workDir)
      let remaining = MAX_WORKFORCE_BYTES
      for (const [path, name] of links) {
        const full = resolve(base, path)
        const bytes = full.startsWith(base + sep) && readVerifiedFile(full, Math.min(MAX_WORKFORCE_FILE_BYTES, remaining))
        if (!bytes || !groupFileContent(path, bytes)) { issues.add(unavailable); continue }
        remaining -= bytes.length
        files.push({name, path, data:bytes.toString('base64'), sha256:createHash('sha256').update(bytes).digest('hex')})
      }
    }
  } catch { issues.add(unavailable) }
  return {...files.length && {files}, ...issues.size && {deliveryIssues:[...issues]}}
}

/**
 * The source of a node's delivered files: the same relative path on another device or project directory is another file.
 * A digest, so attachment records never carry the node's directory.
 */
export function workforceOrigin(location: WorkforceLocation) {
  return createHash('sha256').update(JSON.stringify(['workforce-origin', location.deviceId, location.directory])).digest('hex')
}

/** Node paths are identifiers only. Never resolve them, embedded images or uploads on the center. */
export function archiveWorkforceFiles(dir: string, files: WorkforceFile[], source: GroupLineInput): Pick<GroupLineInput,'attachments'|'deliveryIssues'> {
  const attachments: GroupAttachment[] = []
  const issues = new Set<string>()
  try {
    const links = deliveryLinks(source.text, issues)
    for (const file of validateFiles(files)) {
      if (links.get(file.path) !== file.name) { issues.add(unsupported); continue }
      const bytes = Buffer.from(file.data, 'base64')
      const content = groupFileContent(file.path, bytes)
      if (!content) { issues.add(unavailable); continue }
      const version = keepGroupFile(dir, content)
      attachments.push({name:file.name,path:file.path,size:bytes.length,version})
    }
  } catch { issues.add('工作节点交付校验或保存失败，请重新交付。') }
  return {attachments, ...issues.size && {deliveryIssues:[...issues]}}
}
