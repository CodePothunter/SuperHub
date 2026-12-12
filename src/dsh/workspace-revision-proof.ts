import {lexer, walkTokens} from 'marked'
import type {RevisionOperation} from './workspace-agreement.ts'

export interface ProofFile {
  name: string
  version: string
  content: string
  /** Content digests in archived reference order. Distinct references can have identical bytes. */
  images: string[]
}

// Strip non-rendered markup, without evaluating the document. Markdown code tokens
// bypass this step because literal HTML examples are part of their displayed text.
function htmlText(text: string) {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g,'')
    .replace(/<(script|style|head|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,'')
    .replace(/<\/?[a-z!][^>]*>/gi,'')
    .replace(/&nbsp;|&#160;/gi,' ')
}

// Compare text independently of image paths, alt text and link destinations. In particular
// adding an unrelated picture changes the archive version without revising the report.
export function body(file: ProofFile) {
  let text = file.content
  if (/\.md$/i.test(file.name)) {
    const content: string[] = []
    walkTokens(lexer(text), token => {
      if (token.type === 'image') token.tokens = []
      else if (token.type === 'html') content.push(htmlText(token.text))
      else if (token.type === 'text' && !token.tokens?.length || token.type === 'code' || token.type === 'codespan'
        || token.type === 'escape') content.push(token.text)
    })
    text = content.join('')
  } else if (/\.html?$/i.test(file.name)) text = htmlText(text)
  return text.replace(/[\u00ad\u200b\u2060\ufeff]/gu,'').replace(/\s+/gu,' ').trim()
}

function images(files: readonly ProofFile[]) {
  return files.flatMap(file => file.images.map((id,index) => ({name:file.name, index, id})))
}

const imageKey = ({name,id}: {name:string; id:string}) => name + '\0' + id

function counts(ids: string[]) {
  const result = new Map<string,number>()
  for (const id of ids) result.set(id,(result.get(id) ?? 0) + 1)
  return result
}

/** An authorized reduction is a real revision even if all remaining bytes are
 * identical. A withdrawal is not a blanket exemption for any missing file. */
export function reducedFiles(operations:readonly RevisionOperation[], previous:readonly ProofFile[], current:readonly ProofFile[]) {
  if (!current.length || current.length >= previous.length) return false
  const kept = new Set(current.map(file => file.name))
  const missing = previous.filter(file => !kept.has(file.name))
  if (missing.length !== previous.length - current.length) return false
  return missing.every(file => operations.some(op => op.target === 'files' && (
    op.kind === 'set' ? op.count === current.length :
    op.kind === 'remove' && (op.names?.length ? op.names.includes(file.name) :
      op.index ? previous[op.index-1]?.name === file.name : !op.count || missing.length === op.count)
  )))
}

/** Compare only the two authorized archives. A withdrawn requirement isn't a ban on the material. */
export function revisionIssues(operations: readonly RevisionOperation[], previous: readonly ProofFile[], current: readonly ProofFile[]): string[] {
  const issues = new Set<string>()
  if (!operations.length) return []
  const before = new Map(previous.map(file => [file.name,file]))
  const after = new Map(current.map(file => [file.name,file]))
  const priorImages = images(previous)
  const oldIds = new Set(priorImages.map(slot => slot.id))
  // An occurrence removed from one file cannot prove a replacement in another.
  // Consume each loss only once, even across several indexed operations.
  const losses = counts(priorImages.map(imageKey))
  for (const row of images(current)) {
    const key = imageKey(row)
    losses.set(key,(losses.get(key) ?? 0) - 1)
  }
  const fileTargets = (op: RevisionOperation) => op.index ? [previous[op.index-1]?.name ?? ''] : op.names ?? []
  const removed = new Set(operations.flatMap(op => op.kind === 'remove' && op.target === 'files' ? fileTargets(op) : []))
  const appendedFiles = [...after.keys()].filter(name => !before.has(name))
  const replacements = new Set<string>()
  const replaced = new Set<string>()
  const slotKey = (name:string,index:number) => name + '\0' + index
  const addedPictures = new Set<string>()
  let extraFiles = 0, extraPictures = 0
  const edited = new Set<string>(), illustrated = new Set<string>()
  const unchanged = (name: string) => before.get(name)?.version === after.get(name)?.version
  const changed = (name: string) => {
    const old = before.get(name), next = after.get(name)
    if (!old || !next || unchanged(name)) return false
    const text = body(next)
    return !!text && text !== body(old)
  }

  // Reserve the proof for replacements before testing additions, regardless of clause order.
  const ordered = [...operations.filter(op => op.kind === 'replace'), ...operations.filter(op => op.kind !== 'replace')]
  for (const op of ordered) {
    const names = op.target === 'files' ? fileTargets(op) : op.names ?? []
    const count = op.count ?? 1
    if (op.target === 'files') {
      if (op.kind === 'replace') {
        const targets = names.length ? names : [...before.keys()]
        for (const name of targets) {
          if (changed(name)) edited.add(name)
          else if (names.length || op.all) issues.add('请修改「' + name + '」的正文并提交新版，换链接或只改配图不能代替正文修订。')
        }
        if (!names.length && targets.filter(name => edited.has(name)).length < count) issues.add('请提交至少 ' + count + ' 份原文件的修订正文。')
      }
      if (op.kind === 'append') {
        extraFiles += count
        for (const name of names) if (!appendedFiles.includes(name)) issues.add('请新增约定文件「' + name + '」。')
        for (const name of before.keys()) if (!after.has(name) && !removed.has(name)) issues.add('新增文件时请保留原文件「' + name + '」。')
      }
      if (op.kind === 'set' && after.size !== count) issues.add('请将交付文件总数调整为 ' + count + ' 份。')
      if (op.kind === 'remove' && op.forbidden) {
        for (const name of names) if (!name || after.has(name)) issues.add('请移除指定文件' + (name ? '「' + name + '」' : '') + '。')
        if (!names.length && (op.count ? before.size - after.size < count : after.size > 0)) issues.add('请按要求移除上版文件。')
      }
      continue
    }

    const scope = (file: ProofFile) => !names.length || names.includes(file.name)
    const prior = images(previous.filter(scope)), submitted = images(current.filter(scope))
    const slots = op.index === undefined ? prior : prior.slice(op.index-1, op.index)
    const ids = new Set(submitted.map(row => row.id))
    const originals = new Set(prior.map(row => row.id))
    const fresh = new Set([...ids].filter(id => !oldIds.has(id) && !replacements.has(id)))
    const retained = prior.every(row => (losses.get(imageKey(row)) ?? 0) <= 0)
    const location = names.length ? '「' + names.join('、') + '」内的' : ''
    const target = location + (op.index ? '第 ' + op.index + ' 张图' : '配图')
    if (op.kind === 'replace') {
      // Require new bytes in an original slot AND a lost occurrence of its old digest.
      // Inserting a picture before the old one is not a replacement.
      const used = new Set<string>(), touched = new Set<string>()
      for (const {name,id,index} of slots) {
        if (!op.all && used.size >= count && names.every(name => touched.has(name))) break
        const next = after.get(name)?.images[index]
        if (!next || !fresh.has(next) || used.has(next) || unchanged(name)) continue
        const key = imageKey({name,id})
        const available = losses.get(key) ?? 0
        if (available <= 0) continue
        losses.set(key,available-1)
        used.add(next)
        touched.add(name)
        replacements.add(next)
        replaced.add(slotKey(name,index))
        illustrated.add(name)
      }
      if (used.size < count || op.all && used.size !== slots.length || names.some(name=>!touched.has(name))) {
        issues.add('请在原文档中替换' + target + '，使用与上版不同的图片内容。')
      }
    }
    if (op.kind === 'append') {
      extraPictures += count
      for (const id of fresh) addedPictures.add(id)
      if (!retained) issues.add('新增图片时请保留上版配图。')
      if (names.length && fresh.size < count) issues.add('请为「' + names.join('、') + '」新增 ' + count + ' 张不同的图片。')
      for (const row of submitted) if (fresh.has(row.id)) illustrated.add(row.name)
    }
    if (op.kind === 'keep' && (op.index && !slots.length || slots.some(s =>
      (op.index || !replaced.has(slotKey(s.name,s.index))) && after.get(s.name)?.images[s.index] !== s.id))) {
      issues.add('请保留上版的' + target + '。')
    }
    if (op.kind === 'set' && ids.size !== count) issues.add('请将' + location + '配图总数调整为 ' + count + ' 张。')
    if (op.kind === 'remove' && op.forbidden) {
      const incomplete = op.index ? !slots.length || slots.some(s =>
        (losses.get(imageKey(s)) ?? 0) <= 0 || after.get(s.name)?.images[s.index] === s.id)
        : op.count ? originals.size - ids.size < count : ids.size > 0
      if (incomplete) issues.add('请按要求移除' + target + '。')
    }
    if (op.kind === 'set' || op.kind === 'remove' && op.forbidden) {
      for (const row of prior) if (!ids.has(row.id)) illustrated.add(row.name)
      for (const row of submitted) if (fresh.has(row.id)) illustrated.add(row.name)
    }
  }

  if (appendedFiles.length < extraFiles) issues.add('请在上版基础上新增 ' + extraFiles + ' 份不同名称的文件。')
  if (addedPictures.size < extraPictures) issues.add('请在上版基础上新增 ' + extraPictures + ' 张不同的图片。')

  // “Keep the rest” excludes documents edited above, including those embedding the changed
  // images. An explicit keep by name still pins that exact archived version.
  const resized = operations.filter(op => op.target === 'images' && (op.kind === 'set' || op.kind === 'remove' && op.forbidden))
  for (const op of operations) if (op.target === 'files' && op.kind === 'keep') {
    const names = fileTargets(op), named = !!names.length
    for (const name of named ? names : before.keys()) {
      if (!named && removed.has(name)) continue
      const old = before.get(name), next = after.get(name)
      if (!named && old && next && (edited.has(name) || illustrated.has(name) && body(old) === body(next))) {
        const preserve = !resized.some(op => !op.names?.length || op.names.includes(name))
        if (preserve && old.images.some((id,i) => !replaced.has(slotKey(name,i)) && next.images[i] !== id)) {
          issues.add('请保留「' + name + '」未指定修改的配图。')
        }
        continue
      }
      if (!old || !next || !unchanged(name)) issues.add('请保留上版文件「' + name + '」的原有版本。')
    }
  }
  return [...issues]
}
