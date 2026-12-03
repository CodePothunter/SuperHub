/**
 * ④：回合写出的文件登记它可能带着的个人私事——这一回合用过的记忆版本，以及它上下文里主人亲口说的原话（来源 ID，抽取出
 * 私事后按来源回查版本）。之后任何群成员回合的工具参数触及这些文件（路径、文件名，或在其所在目录里递归读取）时，把这些
 * 版本并进该回合的印章。不是沙箱：只决定这一回合写出的群行带不带标记（带了就按读者过滤），不拦工具。
 *
 * 登记只有路径、版本号和来源 ID（不含正文），放在个人记忆目录里（成员的工具碰不到 `superhub-memory`）。做不到精确时宁可多并。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { mergeMemoryRefs, type MemoryRef } from '../core/personal-memory.ts'

const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '.cache', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.next'])
const SCAN_LIMIT = 20_000
const SCAN_DEPTH = 8
const MARK_LIMIT = 5_000
/** 会递归读目录或展开通配符的写法：命中所在目录的标记文件也算触及。 */
const RECURSIVE = /(?:^|[\s;|&(`'"])(?:grep|egrep|rg|ag|ack|find|fd|tree|du|tar|zip|7z|rsync|scp|cp|git\s+grep|ls\s+-[A-Za-z]*R)(?=[\s;|&)`'"]|$)|[*?]|\*\*/
const RECURSIVE_TOOLS = /^(?:grep|glob|find|search|ripgrep|list_files|search_files|codebase_search|ls)$/i
/** 写文件的工具：用过记忆的回合一调用就登记它写的路径（回合结束时还会再扫一遍目录）。 */
const WRITE_TOOLS = /^(?:write|edit|multi_edit|multiedit|apply_patch|create_file|str_replace|str_replace_editor|notebook_edit)$/i

interface Mark { refs: MemoryRef[]; sources?: string[] }
type Marks = Record<string, Mark>
const SOURCE_LIMIT = 200

export interface MemoryFileMarks {
  /** 登记：这些文件写出时带着这些版本，以及（抽取后才知道是不是私事的）主人原话来源。 */
  mark(paths: readonly string[], refs: readonly MemoryRef[], sources?: readonly string[]): void
  /** 工具参数（原文或 JSON）在 `cwd` 下会触及的标记文件所带的版本。 */
  reached(text: string, cwd: string, tool?: string): MemoryRef[]
}

/** 目录里在 `since`（毫秒）之后新写或改过的文件（有上限，跳过依赖与构建目录）。 */
export function changedFiles(dir: string, since: number): string[] {
  const found: string[] = []
  let seen = 0
  const walk = (current: string, depth: number) => {
    if (depth > SCAN_DEPTH || seen > SCAN_LIMIT) return
    let entries
    try { entries = readdirSync(current, {withFileTypes: true}) } catch { return }
    for (const entry of entries) {
      if (++seen > SCAN_LIMIT) return
      const full = join(current, entry.name)
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(full, depth + 1); continue }
      if (!entry.isFile()) continue
      try { if (statSync(full).mtimeMs >= since) found.push(full) } catch { /* gone meanwhile */ }
    }
  }
  walk(dir, 0)
  return found
}

/** 工具参数在 `cwd` 下会不会读到 `path`：写出完整路径、相对路径或文件名；或者递归读到它所在的目录。 */
export function reachesFile(text: string, cwd: string, path: string, tool?: string): boolean {
  if (!text && !tool) return false
  const name = basename(path)
  const rel = relative(cwd, path)
  const inside = !!rel && !rel.startsWith('..') && !isAbsolute(rel)
  if (text.includes(path) || inside && text.includes(rel) || name.length >= 3 && text.includes(name)) return true
  if (!(RECURSIVE.test(text) || tool !== undefined && RECURSIVE_TOOLS.test(tool))) return false
  // 递归读取：参数里写了它的某一级上层目录（绝对或相对），或者没写目录、在它所在的工作目录里跑。
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    const relDir = relative(cwd, dir)
    if (text.includes(dir + sep) || text.includes(dir + ' ') || text.endsWith(dir) || text.includes(dir + '"')) return true
    if (relDir && !relDir.startsWith('..') && !isAbsolute(relDir) && text.includes(relDir)) return true
  }
  return inside
}

export const writesFile = (tool: string) => WRITE_TOOLS.test(tool)

/** `sourceRefs`：从主人原话来源抽出的私事版本（个人记忆服务提供）。 */
export function memoryFileMarks(file: string, sourceRefs: (sourceIds: readonly string[]) => MemoryRef[] = () => []): MemoryFileMarks {
  let cache: Marks | undefined
  const read = (): Marks => {
    if (cache) return cache
    try { cache = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Marks : {} } catch { cache = {} }
    return cache!
  }
  const write = (marks: Marks) => {
    cache = marks
    mkdirSync(dirname(file), {recursive: true, mode: 0o700})
    const temp = file + '.' + process.pid + '.tmp'
    writeFileSync(temp, JSON.stringify(marks), {mode: 0o600})
    renameSync(temp, file)
  }
  return {
    mark(paths, refs, sources = []) {
      if (!paths.length || !refs.length && !sources.length) return
      const marks = {...read()}
      let changed = false
      for (const raw of paths) {
        const path = resolve(raw)
        const before = marks[path]
        const allSources = [...new Set([...before?.sources ?? [], ...sources])].slice(-SOURCE_LIMIT)
        const next: Mark = {refs: mergeMemoryRefs(before?.refs, refs), ...allSources.length && {sources: allSources}}
        if (JSON.stringify(next) === JSON.stringify(before)) continue
        delete marks[path]
        marks[path] = next
        changed = true
      }
      if (!changed) return
      const keys = Object.keys(marks)
      // 只留最近的一批（按登记顺序）：太旧的标记丢掉，代价是更早写出的文件之后读到时不再并章。
      for (const key of keys.slice(0, Math.max(0, keys.length - MARK_LIMIT))) delete marks[key]
      write(marks)
    },
    reached(text, cwd, tool) {
      const marks = read()
      const found: MemoryRef[][] = []
      const sources = new Set<string>()
      for (const [path, mark] of Object.entries(marks)) {
        if (!reachesFile(text, cwd, path, tool)) continue
        found.push(mark.refs)
        for (const source of mark.sources ?? []) sources.add(source)
      }
      if (sources.size) found.push(sourceRefs([...sources]))
      return mergeMemoryRefs(...found)
    },
  }
}
