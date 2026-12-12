import {basename} from 'node:path'
import type {GroupLine} from './workspace-group-ledger.ts'
import {readKeptGroupFile} from './workspace-group-files.ts'
import {readDocumentMedia} from './workspace-document-media.ts'
import type {V2Attachment} from '../core/workspace-v2.ts'

/** Derive only explicit deliverables from the saved wording. Input documents and optional examples are not outputs. */
export function deliveryTerms(words: string) {
  const names = new Set<string>()
  let file = false, images = 0
  for (const clause of words.split(/[。；;，,\n]/)) {
    if (/无需|不必|不用|不要|不要求|可选|例如|比如|如果|可以不/.test(clause)) continue
    // “请分析截图” describes input, whereas “请附上两张截图” is an output requirement.
    const media = /(?:附上|带上|包含|包括|提供|加入|提交|交付|配上|补上|附带|要有|必须有|必须|务必|需要|请|需|附)\s*(?:至少)?([一二两三四五六七八九十]|[1-9]\d?)?张?(?:实测|本地|页面|界面|必要的|清晰的)?(?:截图|配图|插图)/.exec(clause)
    if (media || /带图.{0,6}报告|(?:写|撰写|提交|交付|提供|生成|制作|整理|输出)(?:一份|一篇)?带图(?:的)?(?:技术)?分析/.test(clause)) {
      const count = media?.[1] ?? '1'
      images = Math.max(images, Number(count) || '零一二三四五六七八九十'.indexOf(count.replace('两', '二')))
    }
    const output = /(?:命名为|名为|文件名[为：:]?|保存为|另存为|输出|交付|提交|生成|附上|写入|提供|交回|导出|创建|写成|写一份)\s*(?:一份|一个)?\s*(?:名为|文件名为)?\s*[「“《"`]?/g
    for (const match of clause.matchAll(output)) {
      const rest = clause.slice(match.index + match[0].length)
      const name = /^([^\s「」“”《》"`<>、:：/]{1,100}?\.(?:md|txt|html?))(?![a-z0-9])/i.exec(rest)?.[1]
      if (name) {
        names.add(name)
        let restNames = rest.slice(name.length)
        while (restNames) {
          const extra = /^[」”》"`]?\s*(?:、|和|及)\s*[「“《"`]?([^\s「」“”《》"`<>、:：/]{1,100}?\.(?:md|txt|html?))(?![a-z0-9])/i.exec(restNames)
          if (!extra) break
          names.add(extra[1]!)
          restNames = restNames.slice(extra[0].length)
        }
      }
      if (/^(?:可阅读的|可下载的|独立的|完整的|一份|一个|验收|报告|成果|交付|Markdown|HTML|文本|md|\.md|\s)*(?:文件|附件)/i.test(rest)) file = true
    }
  }
  return {names, file, images}
}

export function deliveryPreview(content: string, limit: number) {
  if (content.length <= limit) return content
  const tail = Math.floor(limit / 3)
  return content.slice(0, limit - tail - 32) + '\n〔中段省略，内容核查不完整〕\n' + content.slice(-tail)
}

/** Never substitute the working copy or the link label for the version the member actually submitted. */
export function checkDelivery(root: string, dir: string, terms: string, lines: readonly GroupLine[], include?: ReadonlySet<string>, ownerChecks: readonly string[] = []) {
  const issues = new Set<string>()
  const files: (V2Attachment & {version: string})[] = []
  const names = new Set<string>()
  const required = deliveryTerms([terms,...ownerChecks].join('\n'))
  for (const line of lines) {
    for (const issue of line.deliveryIssues ?? []) issues.add(issue)
    for (const [index, file] of (line.attachments ?? []).entries()) {
      const id = 'g-' + line.seq + '-' + index
      if (include && !include.has(id)) continue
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
  }
  for (const name of required.names) if (!names.has(name)) issues.add('缺少约定文件「' + name + '」，请提交可读文件并链接。')
  if (required.file && !files.length && !required.names.size) issues.add('缺少约定的可读文件，请提交文件并链接。')
  const images = new Set(files.flatMap(file => file.media?.map(asset => asset.id) ?? []))
  if (required.images > images.size) issues.add('缺少约定的配图，请再嵌入 ' + (required.images - images.size) + ' 张可读的本地图片。')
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
