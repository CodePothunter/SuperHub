import type {Comparison} from '../core/workspace-comparison.ts'
import {comparisonIssues,type ComparisonArchive} from './workspace-comparison.ts'
import {basename} from 'node:path'
import {attachmentIdentity, type GroupAttachment, type GroupLine} from './workspace-group-ledger.ts'
import {readKeptGroupFile} from './workspace-group-files.ts'
import {readDocumentMedia} from './workspace-document-media.ts'
import type {V2Attachment} from '../core/workspace-v2.ts'

export interface DeliveryRequirements {
  comparison?:Comparison
  forbiddenNames?:string[]
  names: string[]
  minFiles: number
  images: number
}

const quantities = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
const quantity = /^(?:至少|不少于|最少|at least\b)?\s*([1-9]\d{0,2}(?![\d.])|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九]|one\b|two\b|three\b|four\b|five\b|six\b|seven\b|eight\b|nine\b|ten\b|an?\b(?!\.))\s*/i

function count(text: string) {
  const match = quantity.exec(text)
  if (!match || /^\.(?:md|txt|html?)\b/i.test(text.slice(match[0].length))) return {n:1, rest:text}
  const token = match[1]!.toLowerCase().replace('两', '二')
  const digit = (d: string) => '零一二三四五六七八九'.indexOf(d)
  const [tens = '', ones] = token.split('十')
  const n = ones !== undefined ? (digit(tens) || 1) * 10 + digit(ones)
    : Math.max(1, Number(token) || 0, quantities.indexOf(token), digit(token))
  return {n, rest:text.slice(match[0].length)}
}

// Only consume lists directly following an output verb. Later references in the same sentence
// (e.g. “提交报告.md 并参考输入.md”) are not additional deliverables.
const filename = /^(?:[「“《"'`](.{1,100}?\.(?:md|txt|html?))[」”》"'`]|([^\s「」“”《》"'`<>、:：/\\,，]{1,100}?\.(?:md|txt|html?))(?![a-z0-9]))/i
function fileList(text: string) {
  const names: string[] = []
  while (text) {
    const name = filename.exec(text)
    if (!name || /[/\\]/.test(name[0])) break
    names.push(name[1] ?? name[2]!)
    text = text.slice(name[0].length).trimStart()
    if (/^(?:或|任一|二选一|or\b)/i.test(text)) return {names:[], alternative:true}
    const separator = /^(?:、|和|以及|及|与|&|\+|and\b)\s*/i.exec(text)
    if (!separator) break
    text = text.slice(separator[0].length)
  }
  return {names, alternative:false}
}

const output = /(?:另存为|保存为|导出|输出|交付[件物]?|提交|需要(?=\s*(?:至少)?[一二两三四五六七八九十1-9])|生成|附上|写入|提供|交回|创建|整理成|写成|撰写|编写|制作|写(?=一|带)|给我|命名为|名为|文件名[为：:]|\b(?:write|create|deliver|submit|provide|produce|generate|export|attach|save as)\b)(?!的)\s*/gi
const fileDescription = /^(?:(?:不同|可阅读|可下载|独立|单独|完整|验收|报告|成果|交付|文本|Markdown|HTML|md|\.md|separate|readable|text)的?\s*)*(?:文件|附件|文档|files?\b|attachments?\b|documents?\b)/i
const mediaAction = /(?:附上|带上|请带|必须带|包含|包括|提供(?!的)|加入|提交|交付|配上|补上|附带|放上|嵌入|插入|贴上|加上|要有|必须有|必须|务必|需要|请|需|附|\b(?:include|attach|provide|embed|add|insert)\b)\s*/gi
// A bare 补 or 加 can also modify UI features (图标、图片缓存). Only treat it as an
// image request when followed by a quantity with an image classifier or the object alone.
const addImage = /(?:补充|补入|补齐|补|加)\s*(?=(?:(?:至少|最少|不少于)?\s*[一二两三四五六七八九十0-9]{1,3}\s*[张幅]|(?:截图|配图|插图|图片|图)$))/g
const quotedText = /‘[^’\n]*’|\x27[^\x27\n]*\x27|“[^”\n]*”|「[^」\n]*」|"[^"\n]*"/g
const optional = /可选|非必需|不是必须|例如|比如|举例|e\.g\.|如果|可以不|必要时|有条件|视情况|^(?:我)?(?:建议|最好)|\b(?:optional(?:ly)?|if possible|if needed|for example|may|could)\b/i
const negative = /无需|无须|不必|不用|不要|不要求|不需|不强制|不再|请勿|取消|撤销|撤回|移除|删除|去掉|免去|省去|\b(?:no|not|don't|drop|omit|remove|revoke|withdraw|cancel)\b/i
const input = /阅读|参考|查看|核对|检查|分析|根据|输入|示例|我提供|已有|上传的|\b(?:read|review|analyze|inspect|input|example|provided)\b/i

function ownerInput(prefix: string) {
  return /^(?:这次|现在|接下来)?(?:我(?:们)?|本人)(?:会|将|来|已经?|准备|可以|自己)?\s*$/.test(prefix)
}

function imageCount(text: string) {
  const {n, rest} = count(text)
  return /^(?:张|幅|个)?\s*(?:(?:实测|本地|页面|界面|必要|清晰|实际|操作|不同|local|distinct)的?\s*)*(?:屏幕截图|截图|截屏|配图|插图|图片|图(?!表|书|片|标|层|示|形|像)|screenshots?\b|images?\b|illustrations?\b)/i.test(rest) ? n : 0
}

/** Conservative offline lower bound. Repeated promises and supplements reinforce the same minimum. */
function parseTerms(words: string) {
  const names = new Set<string>()
  let file = false, minFiles = 0, images = 0
  // Carry only a file list over a comma or a bulleted newline. A fresh instruction,
  // optional item or input reference ends it, even if that clause also ends in ".md".
  const lists = words.replace(/^[ \t]*>.*$/gm, '')
    .replace(quotedText, quote => /[，,。；;！!]/.test(quote) ? '…' : quote)
    .replace(/([：:])\s*\n\s*(?:[-*]|\d+[.)、])?\s*/g, '$1')
    .replace(/\n\s*(?:[-*]|\d+[.)、])\s*/g, '，')
    .replace(/[（(][^）)\n]*[）)]/g, note => optional.test(note) ? '' : note)
  let continuation = false
  for (const part of lists.split(/[。；;！!\n]|\.(?=\s)|但是?|\bbut\b|并(?=改为|改成|必须|务必)|(?<=[，,])/i)) {
    // The old obligation is a reference in a replacement, not another output to add.
    const clause = part.replace(/[，,]$/, '').trim()
      .replace(/^(?:请)?(?:把|将).{1,160}?(?:改为|改成|换成|替换为|替换成)\s*/, '')
    const continued = continuation
    continuation = false
    // Ignore quoted instructions while retaining offsets into the actual text for quoted names.
    const instruction = clause.replace(quotedText, quoted => '…'.repeat(quoted.length))
    if (optional.test(instruction) || negative.test(instruction)) continue
    if (/[?？]$/.test(instruction) && !/能否|可否|能不能|可不可以|可以请你|\b(?:can|would) you\b/i.test(instruction)) continue
    const isInput = input.test(instruction)
    const comma = /[，,]$/.test(part)
    // A standalone “带图报告” is also a deliverable, unlike “阅读带图报告”.
    if (!isInput && /^带(?:有)?(?:图|截图|图片)的?.{0,6}报告/.test(clause)) {
      minFiles = Math.max(minFiles, 1)
      images = Math.max(images, 1)
    }
    const actions = [...instruction.matchAll(output)]
    if (continued && !isInput && !actions.length) {
      const list = fileList(clause.replace(/^(?:分别为|分别是|and\b)\s*/i, ''))
      for (const name of list.names) names.add(name)
      continuation = comma && list.names.length > 0
    }
    for (const action of actions) {
      const verb = action[0].trim()
      if (ownerInput(clause.slice(0, action.index))) continue
      if (isInput && /名为|文件名|提供/.test(verb) && input.test(clause.slice(0, action.index))) continue
      const target = clause.slice(action.index + action[0].length).replace(/^(?:以下|如下|下列|the following\b|the\b)?\s*[:：]?\s*/i, '')
      const {n, rest} = count(target)
      const body = (rest === target ? rest : rest.replace(/^[份个篇]\s*/, '')).replace(/^(?:文件名为|命名为|名为)\s*/, '')
      const doc = filename.test(body) ? null : fileDescription.exec(body)
      const after = doc ? body.slice(doc[0].length).trimStart() : body
      const list = fileList(after.replace(/^(?:分别)?(?:命名为|名为|文件名为|named\b|called\b)?\s*[:：]?\s*/i, ''))
      for (const name of list.names) names.add(name)
      if (doc || list.alternative || list.names.length) {
        continuation = comma
        file ||= !!doc || list.alternative
        minFiles = Math.max(minFiles, n)
      }
      const withImages = /^(?:附带|带有?|附有?|配有?|配上|含有?|包含|(?:[\w -]{0,40}\b(?:report|document|analysis|file))\s+with\b)\s*/i.exec(body)
      if (withImages) {
        const needed = imageCount(body.slice(withImages[0].length))
        images = Math.max(images, needed)
        if (needed) minFiles = Math.max(minFiles, n)
      }
    }
    for (const action of [...instruction.matchAll(mediaAction), ...instruction.matchAll(addImage)]) {
      if (ownerInput(clause.slice(0, action.index))) continue
      if (isInput && /包含|包括|提供|附带/.test(action[0])) continue
      images = Math.max(images, imageCount(clause.slice(action.index + action[0].length)))
    }
  }
  return {names, file, images, minFiles:Math.max(minFiles, names.size)}
}

export function deliveryTerms(words: string) {
  const {names, file, images} = parseTerms(words)
  return {names, file, images}
}

export function extractRequirements(words: string): DeliveryRequirements {
  const {names, minFiles, images} = parseTerms(words)
  return {names:[...names], minFiles, images}
}

export function deliveryPreview(content: string, limit: number) {
  if (content.length <= limit) return content
  const tail = Math.floor(limit / 3)
  return content.slice(0, limit - tail - 32) + '\n〔中段省略，内容核查不完整〕\n' + content.slice(-tail)
}

/** Never substitute the working copy or the link label for the version the member actually submitted. */
export function checkDelivery(root: string, dir: string, terms: string | DeliveryRequirements, lines: readonly GroupLine[], include?: ReadonlySet<string>, ownerChecks: readonly string[] = [], comparisonHistory?:Iterable<ComparisonArchive>) {
  const issues = new Set<string>()
  const files: (V2Attachment & {version: string})[] = []
  const names = new Set<string>()
  const required = typeof terms === 'string' ? extractRequirements(terms) : terms
  const owner = extractRequirements(ownerChecks.join('\n'))
  const requiredNames = new Set([...required.names, ...owner.names])
  const minFiles = Math.max(required.minFiles, owner.minFiles, requiredNames.size)
  const minImages = Math.max(required.images, owner.images)
  // Count distinct source files (a node's path within its device and directory), retaining only their latest selected versions and images.
  const selected = new Map<string, {seq:number; id:string; file:GroupAttachment}>()
  for (const line of lines) {
    for (const issue of line.deliveryIssues ?? []) issues.add(issue)
    for (const [index, file] of (line.attachments ?? []).entries()) {
      const id = 'g-' + line.seq + '-' + index
      if (include && !include.has(id)) continue
      const identity = attachmentIdentity(file)
      if ((selected.get(identity)?.seq ?? -1) <= line.seq) selected.set(identity, {seq:line.seq, id, file})
    }
  }
  for (const {id, file} of selected.values()) {
    const version = file.version
    const saved = version && readKeptGroupFile(dir, version)
    if (!version || !saved || !saved.content.trim()) {
      issues.add('「' + file.name + '」归档版本不可读或为空，请重新提交。')
      continue
    }
    if (saved.media?.some(asset => !readDocumentMedia(root, saved, asset.id))) {
      issues.add('「' + file.name + '」归档配图不可读，请补齐后重新提交。')
      continue
    }
    names.add(basename(file.path))
    files.push({id, label:file.name, version, ...saved})
  }
  for (const name of required.forbiddenNames??[]) if (names.has(name)) issues.add('请移除主人已要求删除的「'+name+'」。')
  for (const name of requiredNames) if (!names.has(name)) issues.add('缺少约定文件「' + name + '」，请提交可读文件并链接。')
  if (minFiles > files.length && minFiles > requiredNames.size) {
    issues.add(minFiles === 1 ? '缺少约定的可读文件，请提交文件并链接。'
      : '缺少约定的可读文件，请再提交 ' + (minFiles - files.length) + ' 份不同文件并链接。')
  }
  const images = new Set(files.flatMap(file => file.media?.map(asset => asset.id) ?? []))
  if (minImages > images.size) issues.add('缺少约定的配图，请再嵌入 ' + (minImages - images.size) + ' 张可读的本地图片。')
  if (required.comparison) for (const issue of comparisonIssues(required.comparison,files,comparisonHistory)) issues.add(issue)
  if (ownerChecks.some(check => /(?:附上|提供|包含|带上|提交)可复现实验/.test(check))) {
    // This checks the presence of materials only. Never run a command from a document.
    const sources = files.length ? files.map(file => file.content) : lines.map(line => line.text)
    if (!sources.some(text => /(?:复现步骤|实验步骤|复现命令|实验命令)[：:\s]+\S+/u.test(text)
      && /(?:预期结果|观察结果|实验结果|预期输出)[：:\s]+\S+/u.test(text))) {
      issues.add('缺少可复现实验材料，请附上实验步骤或命令，以及预期结果或实际结果。')
    }
  }
  return {files, issues:[...issues]}
}
