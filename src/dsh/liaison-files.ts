/** Owner-controlled Second Brain documents, operated on by the native DSH filesystem tools. */
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Agent, HostContext, NativeFileTarget, NativeToolCall, PreToolDecision } from './ports.ts'
import { DSH_VERSION } from './dsh-version.ts'

const documents = new Set(['people', 'lines', 'ledger', 'meetings', 'notes', 'decisions', 'journal', 'projects'])
const guides = new Set(['AGENTS.md', 'README.md', 'me.md', 'goals.md'])
const versionControl = new Set(['.git', '.svn', '.hg', '.bzr', '.jj', '.sl', '.gitattributes', '.gitignore', '.gitmodules'])
const writes = new Set(['write', 'edit', 'apply_patch'])
const searches = new Set(['glob', 'grep'])
export const liaisonFileTool = (name: string) => writes.has(name) || searches.has(name) || name === 'read' || name === 'read_image' || name === 'working_directory'
const scopeReason = '请在当前第二大脑的资料目录操作。查找时用 path 指定 people、lines、ledger、meetings、notes、decisions、journal 或 projects 中的一个目录。'
const ownerReason = '请在当前接口人私聊的主人回合里操作资料。'
const readOnly = '主人本轮指定了只读，请按只读方式回答。'
const modeReason = '资料操作沿用当前 DSH 会话的文件权限。请省略 sandbox_permissions 并在本脑资料目录内操作。'
const cwdReason = '接口人的工作目录固定在当前第二大脑，请用资料的相对路径操作。'
export const fileAccessUnavailable = '宿主的资料范围校验未就绪，暂时无法使用接口人的文件工具。'

/** DSH resolves existing symlinks, and the nearest existing ancestor for new files. Check both identities. */
function documentPath(root: string, target: NativeFileTarget, accessing: 'file' | 'search' | 'cd', write: boolean) {
  const permitted = (absolute: string) => {
    if (!isAbsolute(absolute)) return false
    const path = relative(root, absolute)
    if (accessing === 'cd') return path === ''
    if (!write && accessing === 'file' && guides.has(path)) return true
    const parts = path.split(sep)
    if (!documents.has(parts[0]!) || write && parts.some(p => versionControl.has(p.toLowerCase()))) return false
    return accessing !== 'file' || parts.length > 1
  }
  if (!permitted(target.displayPath) || !permitted(target.targetKey)) return undefined
  return relative(root, target.targetKey)
}

interface FileOptions {
  root: string
  isLiaison(id: string): boolean
  owner(agent: Agent): {requestId: string; operation?: 'read' | 'write'} | undefined
  changed(path: string, present: boolean): void
  patchUnavailable(reason: string): void
}

/** Load the module shipped by the running host, with its matching filesystem and error identities. */
async function patchPlugin(ctx: HostContext) {
  const anchor = ctx.get('profileContext')?.installAnchor
  if (!anchor || !isAbsolute(anchor)) throw Error('无法定位 DSH 安装目录')
  const web = createRequire(createRequire(anchor).resolve('@deepseek-ai/dsh-web-app/package.json'))
  if (web('@deepseek-ai/dsh-tool-fs/package.json').version !== DSH_VERSION) throw Error(`需要 DSH ${DSH_VERSION} 的原生文件工具`)
  return import(pathToFileURL(web.resolve('@deepseek-ai/dsh-tool-fs')).href) as Promise<{apply: unknown}>
}

export function installLiaisonFiles(ctx: HostContext, options: FileOptions) {
  const fs = ctx.get('fs'), workingDirectory = ctx.get('workingDirectory')
  if (!ctx.on || !fs?.resolve || !workingDirectory?.get) return
  const root = realpathSync(options.root)
  const cleanups: (() => void)[] = []
  const running = new Set<Promise<unknown>>()
  const grants = new WeakMap<symbol, string>()
  let disposed = false
  const before = async (call: NativeToolCall, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
    const agent = call.agent
    if (!agent || !options.isLiaison(agent.id) || !liaisonFileTool(call.name)) return next()
    const owner = options.owner(agent)
    if (disposed || !owner || !agent.session || !call.token) return {kind:'deny', reason:ownerReason}
    const args = (call.arguments ?? {}) as Record<string, unknown>
    const write = writes.has(call.name)
    if (write && owner.operation === 'read') return {kind:'deny', reason:readOnly}
    if (args.sandbox_permissions !== undefined && args.sandbox_permissions !== ctx.get('sandboxPolicy')?.resolve({session:agent.session}).mode)
      return {kind:'deny', reason:modeReason}
    if (call.name !== 'apply_patch') {
      const search = searches.has(call.name)
      const cd = call.name === 'working_directory'
      const path = cd ? args.cd ?? '.' : search ? args.path ?? '.' : args.file_path
      if (typeof path !== 'string') return {kind:'deny', reason:scopeReason}
      try {
        const target = await fs.resolve(path, {cwd:root, signal:call.signal})
        if (documentPath(root, target, cd ? 'cd' : search ? 'search' : 'file', write) === undefined) return {kind:'deny', reason:cd ? cwdReason : scopeReason}
      } catch { return {kind:'deny', reason:scopeReason} }
    }
    grants.set(call.token, owner.requestId)
    return next()
  }
  const guard = (call: Pick<NativeToolCall,'agent'|'name'|'token'>) => {
    const owner = call.agent && options.owner(call.agent)
    if (disposed || !owner || !call.token || grants.get(call.token) !== owner.requestId) return ownerReason
    if (writes.has(call.name) && owner.operation === 'read') return readOnly
  }
  // rc.5 calls these waterfalls for every source/destination in patch preflight and again at commit.
  // Delegate to its observation policy, preserving native read-before-edit and stale-version checks.
  const intent = (target: NativeFileTarget, actor: NativeToolCall | undefined, next: () => unknown) => {
    const agent = actor?.agent
    if (!agent || !options.isLiaison(agent.id)) return next()
    const reason = actor && writes.has(actor.name) ? guard(actor) : ownerReason
    if (reason) throw Error(reason)
    if (documentPath(root, target, 'file', true) === undefined) throw Error(scopeReason)
    return next()
  }
  const observe = (target: NativeFileTarget, observation: {kind:'present'|'absent'}, actor?: NativeToolCall) => {
    if (!actor?.token || !grants.has(actor.token) || !writes.has(actor.name)) return
    const path = documentPath(root, target, 'file', true)
    if (path) options.changed(path, observation.kind === 'present')
  }
  try {
    // Native fs and ripgrep both ask this serialized service for cwd again at execution time.
    // Anchor all their relative targets to the same brain, including a restored session's old cwd.
    cleanups.push(ctx.on('working-directory/access', async ({agent,path,signal}, next) => {
      if (!options.isLiaison(agent.id)) return next()
      if (path === null) return root
      if (!agent.session) throw Error(cwdReason)
      const target = await fs.resolve(path,{cwd:workingDirectory.get(agent.session),signal})
      if (documentPath(root,target,'cd',false) === undefined) throw Error(cwdReason)
      return next()
    }, {prepend:true}))
    cleanups.push(ctx.on('tools/pre-execute', before, {prepend:true}))
    cleanups.push(ctx.on('tools/execute', async (call, next) => {
      if (!call.agent || !options.isLiaison(call.agent.id) || !writes.has(call.name)) return next()
      const reason = guard(call)
      if (reason) throw Error(reason)
      const operation = next()
      running.add(operation)
      try { return await operation } finally { running.delete(operation) }
    }))
    for (const event of ['fs/write-intent','fs/edit-intent','fs/delete-intent'] as const)
      cleanups.push(ctx.on(event, intent, {prepend:true}))
    cleanups.push(ctx.on('fs/observed', observe))
    if (cleanups.some(off => typeof off !== 'function')) throw Error(fileAccessUnavailable)
  } catch (error) {
    for (const off of cleanups.reverse()) off?.()
    throw error
  }

  // The web standard preset disables applyPatch. Mount only that native capability, in the liaison's own scope.
  const mounting = new WeakMap<Agent, Promise<void>>()
  const fibers = new Set<{dispose(): Promise<void>}>()
  let reported = false
  async function mount(agent: Agent) {
    if (agent.session && workingDirectory!.get(agent.session) !== root) await workingDirectory!.set?.(agent,root)
    if (ctx.tools.get?.('apply_patch', agent)) return
    if (!agent.ctx?.plugin) throw Error('接口人会话缺少原生工具作用域')
    const plugin = await patchPlugin(ctx)
    if (disposed) throw Error(fileAccessUnavailable)
    const fiber = agent.ctx.plugin(plugin, {read:false, readImage:false, write:false, edit:false, applyPatch:true})
    fibers.add(fiber)
    agent.ctx.effect?.(() => () => { fibers.delete(fiber) })
    try {
      await fiber.await()
      if (!ctx.tools.get?.('apply_patch', agent)) throw Error('DSH 原生批量编辑未挂入接口人会话')
    } catch (error) {
      fibers.delete(fiber)
      await fiber.dispose()
      throw error
    }
  }
  return {
    guard,
    attach(agent: Agent) {
      let ready = mounting.get(agent)
      if (!ready) {
        const mountingNow = mount(agent).catch(error => {
          if (!disposed && !reported) { reported = true; options.patchUnavailable(String(error)) }
        })
        ready = mountingNow
        mounting.set(agent, mountingNow)
        running.add(mountingNow)
        void mountingNow.finally(() => { running.delete(mountingNow) })
      }
      return ready
    },
    async dispose() {
      disposed = true
      await Promise.allSettled([...running])
      await Promise.allSettled([...fibers].map(fiber => fiber.dispose()))
      for (const off of cleanups.reverse()) off()
    },
  }
}
