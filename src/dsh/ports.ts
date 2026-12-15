/**
 * 本插件用到的 DSH 服务的最小结构类型。
 *
 * 只声明实际调用的那一小部分，签名参照 DSH 0.3.0-rc.2。这样插件不在编译期
 * 绑定几十个 @deepseek-ai 包；DSH 升级时，需要检查的接口全在这一个文件里。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Readable, Writable } from 'node:stream'

export interface TextBlock { type: 'text'; text: string }
export type NativePromptPart = TextBlock | {type: 'file'; receiptId: string}
export type ContentBlock = TextBlock | { type: string; [key: string]: unknown }

/** 会话事件：只用到对话相关的两种。 */
export interface SessionEventLike { readonly type: string; readonly seq: number; readonly time: number; readonly data: unknown }
/** A DSH step can admit host-provided context alongside claimed inbox input. */
export interface StepInput {
  readonly content?: unknown
  readonly source?: { readonly kind?: string; readonly rpcId?: string; readonly senderSessionId?: string; readonly callId?: string }
}
export type StepDecision = {kind: 'reject'} | {kind: 'enter'; messages: StepInput[]; startsRequestSeries?: true}

/** 接口人收件箱里的一条待处理消息（只用到 id 和来源）。 */
export interface PendingInput { readonly id: string; readonly source?: { readonly kind?: string; readonly rpcId?: string } }

/** dsh-agent 的 Agent：用到 id、运行状态、会话事件快照、给这个 Agent 追加系统提示和限制工具，以及接口人用的模型、收件箱和取消。 */
export interface Agent {
  readonly id: string
  readonly status?: 'idle' | 'running'
  readonly session?: {
    snapshotEvents(): readonly SessionEventLike[]
    toolHistory?(): NonNullable<LlmToolRequest['toolHistory']>
    /** 追加一条会话日志事件（只用于 sandbox/mode 这种仅记日志的策略事件）。 */
    append?(type: string, data: unknown): unknown
  }
  readonly ctx?: {
    /** Mount an official tool plugin in this agent's Cordis scope only. */
    plugin?(plugin: object, config: object): { await(): Promise<unknown>; dispose(): Promise<void> }
    effect?(setup: () => () => void): void
    systemPrompt?: {
      section(section: { name: string; order: number; text: string | (() => string); interpolate?: boolean }): () => void
      context?(context: {name: string; order: number; text: () => string; interpolate?: boolean; required?: boolean}): () => void
    }
    tools?: {
      restrict(filter: { allow?: readonly string[]; deny?: readonly string[] }): () => void
      guard?: Tools['guard']
      register?: Tools['register']
    }
  }
  /** 这个会话往后每一步用的模型；select 只影响这个会话，不改 profile 默认。 */
  /** dsh-agent ModelSelection：reasoningEffort 缺省时由适配器用模型默认档位。 */
  readonly model?: { current(): ModelSelection | undefined; select(selection: ModelSelection): void }
  readonly inbox?: {
    readonly nextStep: readonly PendingInput[]
    readonly nextTurn: readonly PendingInput[]
    remove(id: string): boolean
    prepend(target: 'next-turn' | 'next-step', message: never): void
  }
  cancel?(cause: { kind: 'hook'; reason: string }, options?: { keepInbox?: boolean }): void
  send?(message: never, target: 'next-turn' | 'next-step', wakeup: boolean): void
}

export interface SubagentResult {
  readonly output: readonly ContentBlock[]
  readonly structured?: unknown
  readonly diagnostic?: string
  /** completed / aborted / error / max-tokens / refusal */
  readonly stopReason: string
}

export interface NativeSubagentRequest {
  parent: Agent
  prompt: ContentBlock[]
  cwd?: string
  outputSchema?: object
  agentOptions?: Partial<ModelSelection>
}
interface NativeSubagentStart { provider: string; childId?: string; label: string; name?: string; signal: AbortSignal; delivery: 'parent' | 'caller' }
interface NativeSubagentActivation { readonly childId: string; readonly result: Promise<SubagentResult>; dispose(): Promise<void> }
type NativeSubagentDescendant = { readonly id: string; readonly path?: string; readonly parentId: string } & (
  { readonly kind: 'child'; readonly mode: 'one-shot' | 'continuable' | 'external' } |
  { readonly kind: 'diagnostic'; readonly reason: 'corrupt' | 'unavailable' | 'unsupported' }
)

/** dsh-subagent：SubagentRuntime */
export interface Subagents {
  prompt?(request: { requestId: string; childSessionId: string; delivery: 'queue' | 'steer'; content: readonly TextBlock[];
    parentSessionId?: string; mode?: 'continuable' }, signal: AbortSignal): Promise<{ messageId: string }>
  resolveName?(caller: Agent, name: string, signal: AbortSignal): Promise<string>
  rootOf?(agent: Agent): Agent
  namesOf?(agent: Agent): { readonly self: string; readonly parent?: string }
  listDescendants?(rootSessionId: string, signal?: AbortSignal): Promise<readonly NativeSubagentDescendant[]>
  interrupt?(childSessionId: string, authority: { kind: 'ancestor'; agent: Agent }): void

  list(): string[]
  getProvider(name: string): { readonly inheritsParentContext?: boolean; readonly capabilities: { readonly outputSchema: boolean; readonly agentOptions: boolean } } | undefined
  registerProvider?(provider: SubagentProvider): () => void
  startActivation(spec: NativeSubagentStart & NativeSubagentRequest): Promise<NativeSubagentActivation>
  startActivation(spec: NativeSubagentStart & { request: NativeSubagentRequest }): Promise<NativeSubagentActivation>
}

export interface SubagentProvider {
  readonly name: string
  readonly capabilities: { readonly outputSchema: boolean; readonly agentOptions: boolean }
  readonly inheritsParentContext: boolean
  start(request: { cwd: string; signal: AbortSignal }): Promise<unknown>
}

export interface Subprocess {
  spawn(spec: { argv: string[]; cwd: string; stdio: Record<string, string>; graceMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal }): {
    readonly stdin?: Writable
    readonly stdout?: Readable
    readonly stderr?: Readable
    readonly done: Promise<unknown>
  }
}

/** dsh-api-session-controller */
export interface SessionController {
  resolveAgent(sessionId: string): Promise<{ agent: Agent } | { error: { code: string; message?: string } }>
  /** DSH creates a new native session from a source prefix that includes atSeq. */
  fork?(request: { sessionId: string; atSeq: number }): Promise<{ sessionId: string }>
  /** `workspaceId` or `cwd`, not both (a group member's session is created on its group's directory). */
  create(request: { sessionId?: string; agentPreset?: string; title?: string } & ({ workspaceId: string; cwd?: never } | { cwd: string; workspaceId?: never })): Promise<unknown>
  rename(request: { sessionId: string; title: string }): Promise<unknown>
  /** 以用户消息的身份进入目标会话的收件箱（服务自己标注来源为用户；第二个参数是取消信号）。 */
  prompt(request: { requestId: string; sessionId: string; mode: 'queue' | 'steer'; content: readonly NativePromptPart[] }, signal: AbortSignal): Promise<unknown>
  /** 取消这个会话正在跑的回合（`agent.cancel({kind:'user'},{keepInbox:true})`）；会话不在线时抛错。 */
  cancel?(request: { sessionId: string }): unknown
}

/** dsh-workspace */
export interface WorkspaceRegistry {
  create(path: string, title?: string): Promise<{ readonly id: string }>
}

/** dsh-host-webserver：路由默认 `auth: 'required'`，DSH 在处理函数之前完成 Host/Origin 围栏和登录校验。 */
export type WebAuthPolicy = 'anonymous' | 'required' | 'deny'
/** 准入后的身份；`auth: 'anonymous'` 放行的请求没有它。 */
export interface WebPeer { readonly principal: { readonly kind: string }; readonly interactions: 'answer' | 'none' }
export interface WebServer {
  readonly host: string
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    auth?: WebAuthPolicy | ((request: { readonly method?: string | undefined; readonly url: URL }) => WebAuthPolicy)
    handler: (req: IncomingMessage, res: ServerResponse, peer?: WebPeer) => void | Promise<void>
  }): () => void
}

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'unavailable' | 'cancelled'
export interface ApprovalRequest {
  readonly agent: Agent
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly signal?: AbortSignal
}
/** dsh-tools PreToolDecision（只用到 allow / deny / cancel）。 */
export type PreToolDecision = { kind: 'allow' } | { kind: 'deny'; reason: string } | { kind: 'cancel' } | { kind: 'ask'; reason: string; displayReason?: string }
export interface NativeToolCall {
  readonly name: string
  readonly callId: string
  readonly token?: symbol
  readonly agent?: Agent
  readonly arguments: unknown
  readonly signal: AbortSignal
}

/** dsh-tools */
export interface ToolExecution { readonly signal: AbortSignal; readonly agent?: Agent; readonly callId?: string }
/** The local rc.5 filesystem provider resolves targetKey to the canonical host path. */
export interface NativeFileTarget { readonly targetKey: string; readonly displayPath: string }
export interface Tools {
  /** 某个视角（不传是全局，传 Agent 是它限制之后的视角）下能看到的工具定义。 */
  get?(name: string, scope?: unknown): object | undefined
  /** 这个作用域选中的根注册表列出的工具（DSH 0.3 起取代 `schemas()`）。PTC 根下只有 `run_code`。 */
  getAll?(scope?: unknown): readonly { readonly name: string; readonly parameters?: unknown }[]
  /** Host service invocation through the normal tool execution pipeline, outside an agent turn. */
  execute?(input: {signal: AbortSignal; calls: {type: 'tool-call'; id: string; name: string; arguments: string}[]}): Promise<{results: readonly {result: {isError: boolean; value?: unknown}}[]}>
  /** 执行前拦截：返回字符串表示拒绝这次调用（模型会看到这句话）。不管工具注册在哪个作用域都生效。 */
  guard?(guard: (execution: { readonly name: string; readonly callId?: string; readonly token?: symbol; readonly agent?: Agent; readonly arguments?: unknown }) => string | undefined): () => void
  register(definition: ToolDefinition): () => void
  /** 并入另一个注册表；DSH 每次按正在查看的作用域（通常是 Agent）读取它。按成员显示的工具见 agent-tools.ts。 */
  include(registry: {
    get(name: string, scope?: unknown): ToolDefinition | undefined
    getAll(scope?: unknown): readonly ToolDefinition[]
  }): () => void
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: object
  output: {
    schema: object
    render: (args: unknown, value: unknown) => ContentBlock[]
    presentationMeta?: (args: unknown, value: unknown) => Record<string, unknown>
  }
  execute: (args: Record<string, unknown>, execution: ToolExecution) => Promise<unknown>
}

/** 只给部分成员看的工具：查询时按正在查看的 Agent 求值（DSH 0.3 删掉了 `register` 的 `when`，见 agent-tools.ts）。 */
export interface ToolGate { when: (input: { readonly agent: Agent }) => boolean }

/** 最后一个公开模型请求瀑布入口，只读取工具名，不接触对话内容。适配器的历史投影在它之后。 */
export interface LlmToolRequest {
  readonly sessionId?: string
  readonly system?: string
  readonly messages?: readonly {readonly role: string; readonly source?: {readonly kind: string};
    readonly content: readonly {readonly type: string; readonly text?: string}[]}[]
  readonly tools?: readonly { readonly name: string }[]
  readonly toolHistory?: {
    readonly tools: readonly { readonly name: string }[]
    readonly updates: readonly { readonly additions: readonly { readonly name: string }[] }[]
  }
}

export interface Logger {
  info(format: string, ...args: unknown[]): void
  warn(format: string, ...args: unknown[]): void
  error(format: string, ...args: unknown[]): void
}

/** 新建 Agent 的作用域（创建时的 setup 回调里）：只用 agent-preset-registry 把它接到父会话的工具组合上。 */
export interface AgentScope {
  get(name: 'agentPresets'): { composeFrom(ctx: AgentScope, parent: unknown): string | undefined } | undefined
}

export interface StudioAgentPresets {
  register(definition: { id: string; name: string; plugins: readonly { name: string; config: object }[] }): Promise<() => Promise<void>>
}

export interface StudioUserQuestions {
  answer(agent: Agent, callId: string, payload: { answers: {id: string; selected: string[]; custom?: string}[] }): boolean
}

export interface StudioMcpManager {
  list(): readonly {name: string; configured: boolean; status: {state: string; connectedAt?: number}}[]
  readonly config?: {servers: {get(): Readonly<Record<string,{transport:string; url?:string; headers?:Record<string,string>}>>}}
}

/** Structural subset of the DSH rc.5 Skill registry. */
export interface StudioSkillSummary {
  readonly name: string
  readonly description: string
  readonly provider: string
  readonly source: string
  readonly path?: string
  readonly resourceBase?: {kind: 'directory'; path: string} | {kind: 'url'; url: string} | {kind: 'opaque'; description: string}
  readonly invocation: {readonly modelInvocable: boolean; readonly userInvocable: boolean}
}

interface StudioSkillLookup { readonly cwd: string; readonly signal: AbortSignal }
export interface StudioSkillRegistry {
  snapshot(options: StudioSkillLookup): Promise<{readonly complete: boolean; readonly skills: readonly StudioSkillSummary[]}>
  get(name: string, options: StudioSkillLookup): Promise<(StudioSkillSummary & {readonly content: string}) | undefined>
}

/** dsh-agent 的 Agent 注册表：查会话的父会话（工具调用方的祖先链），以及建工单桌（只读工单执行者的父会话）。 */
export interface Agents {
  list?(): Agent[]
  get(sessionId: string): { readonly session: { readonly header: { readonly parentSession?: string; readonly origin?: 'subagent'; readonly agentPreset?: string } } } | undefined
  /** AgentRegistry.create：返回的 dispose 停下这个 Agent 并移出在线会话。meta.cwd 是会话的工作区边界（文件沙箱的根）。 */
  create?(options: { sessionId: string; meta?: { cwd?: string; parentSession?: string; origin?: 'subagent'; delegationDepth?: number; agentPreset?: string }; agentOptions?: Partial<ModelSelection>; setup?(agentCtx: AgentScope): void | Promise<void> }): Promise<{ readonly agent: Agent; dispose(): Promise<void> }>
}

/** dsh-agent 的 ModelSelection：会话下一步用的 provider/model 和可选的思考深度。 */
export interface ModelSelection { provider: string; model: string; reasoningEffort?: string }

/** dsh-llm 的 LlmModelReasoningInfo：efforts 从浅到深；defaultEffort 是适配器在请求不带档位时用的。 */
export interface ModelReasoning { efforts: readonly { id: string; name: string; description?: string }[]; defaultEffort?: string }

/** dsh-llm：只读模型目录。 */
export interface Llm {
  listProviders(): { id: string; name: string }[]
  listModels(provider: string): Promise<{ id: string; name: string }[]>
  resolveModelInfo(provider: string, model: string): Promise<{ context?: { contextWindow: number }; reasoning?: ModelReasoning; inputModalities?: readonly string[] }>
  /** One-shot request to the selected provider (staff runs, command review). No agent, session replay, tools or workspace access. */
  stream?(options: ModelSelection & {system:string; tools:never[]; messages:{role:'user';content:TextBlock[]}[];signal:AbortSignal}): AsyncIterable<{type:string;text?:string;reason?:{kind:string;failure?:{message?:string}}}>
}

/** cordis Context 中本插件用到的部分。 */
export interface HostContext {
  readonly agents: Agents
  readonly subagents: Subagents
  readonly sessionController: SessionController
  readonly workspaceRegistry: WorkspaceRegistry
  readonly webServer: WebServer
  readonly tools: Tools
  readonly logger: Logger
  get(name: 'workspaceChanges'): {
    summary(sessionId: string, seq: number): {turn:number; cwd:string; files:{path:string}[]} | undefined
    diff(sessionId: string, seq: number, index: number, signal: AbortSignal): Promise<{kind:string; path:string; hunks?:unknown} | undefined>
  } | undefined
  get(name: 'attachments'): NativeAttachmentStore | undefined
  get(name: 'fileUploads'): NativeFileUploads | undefined
  get(name: 'agentPresets'): StudioAgentPresets | undefined
  get(name: 'credentials'): import('./connector-studio-store.ts').ConnectorCredentials | undefined
  get(name: 'userQuestions'): StudioUserQuestions | undefined
  get(name: 'mcpManager'): StudioMcpManager | undefined
  get(name: 'skills'): StudioSkillRegistry | undefined
  get(name: 'sessionQuery'): { observeSession(id: string, options?: { signal?: AbortSignal; projectionMode?: 'none' }): Promise<{
    events: readonly SessionEventLike[]
    header?: { readonly id: string; readonly origin?: 'subagent' }
    inheritedEventCount?: number
    [Symbol.dispose](): void
  }> } | undefined
  get(name: 'agentTeams'): NativeTeams | undefined
  get(name: 'approval'): { config: { policy?: 'ask' | 'never' }; overrideOf(session: NonNullable<Agent['session']>): 'ask' | 'never' | undefined; setPolicy(agent: Agent, policy: 'ask' | 'never'): void } | undefined
  get(name: 'workingDirectory'): { get(session: NonNullable<Agent['session']>): string; set?(agent:Agent,path:string):Promise<string> } | undefined
  get(name: 'fs'): { resolve(path: string, options: {cwd: string; signal?: AbortSignal}): Promise<NativeFileTarget> } | undefined
  get(name: 'profileContext'): { installAnchor: string } | undefined
  /** dsh-sandbox-policy：按会话解析文件沙箱模式（会话覆盖 > 部署默认）。 */
  get(name: 'sandboxPolicy'): { resolve(request?: { session?: NonNullable<Agent['session']> }): { mode: 'read-only' | 'workspace-write' | 'danger-full-access'; workspaceRoot?:string } } | undefined
  get(name: 'subprocess'): Subprocess | undefined
  get(name: 'llm'): Llm | undefined
  /** dsh-agent-default-model：profile 的默认模型（接口人不再指定模型时回到它）。 */
  get(name: 'agentDefaultModel'): { currentSelection(): ModelSelection } | undefined
  /** 会话事件（dsh-session 的 session/event）；返回取消订阅。 */
  on?(name: 'session/event', listener: (session: { readonly id: string }, event: SessionEventLike) => void): () => void
  on?(name: 'tools/change', listener: () => void): () => void
  on?(name: 'agent/created', listener: (event: { readonly agent: Agent }) => void): () => void
  on?(name: 'subagent/start', listener: (event: { readonly id: string; readonly local: boolean }) => void): () => void
  on?(name: 'agent/pre-step', listener: (event: {readonly agent: Agent; readonly messages: StepInput[]}, next: () => Promise<StepDecision>) => Promise<StepDecision>, options?: {prepend?: boolean}): () => void
  on?(name: 'llm/stream', listener: (options: LlmToolRequest, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>, options?: {prepend?: boolean}): () => void
  on?(name: 'tools/execute', listener: (call: NativeToolCall, next: () => Promise<unknown>) => Promise<unknown>): () => void
  /** 工具执行前的策略瀑布（dsh-tools pipeline）：可等待；`deny` 的理由给模型看，之后不再执行 guard 与工具体。 */
  on?(name: 'tools/pre-execute', listener: (call: NativeToolCall, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>, options?: {prepend?: boolean}): () => void
  on?(name: 'fs/write-intent' | 'fs/edit-intent' | 'fs/delete-intent', listener: (target: NativeFileTarget, actor: NativeToolCall | undefined, next: () => unknown) => unknown, options?: {prepend?: boolean}): () => void
  on?(name: 'fs/observed', listener: (target: NativeFileTarget, observation: {kind:'present'|'absent'}, actor: NativeToolCall | undefined) => void): () => void
  on?(name: 'working-directory/access', listener: (request:{agent:Agent; path:string|null; signal:AbortSignal}, next:() => Promise<string>) => Promise<string>, options?:{prepend?:boolean}): () => void
  on?(name: 'approval/request', listener: (request: ApprovalRequest, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>, options?: { prepend?: boolean }): () => void
  effect(fn: () => (() => void | Promise<void>) | void): void
}

/** Structural subset of the DSH attachment and file-upload services. */
export type NativeImageType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
export interface NativeFileRef { attachmentId: string; bytes: number; name: string }
export interface NativeImageRef {
  attachmentId: string; mediaType: NativeImageType; bytes: number; name?: string; width: number; height: number
  originalDimensions?: {width: number; height: number}
}
type FileStreamInput = {data: AsyncIterable<Uint8Array>; name?: string; signal?: AbortSignal}
export interface NativeAttachmentStore {
  readonly imageLimits: {
    maxImageBytes: number; maxImagesPerMessage: number; maxMessageImageBytes: number
    mediaTypes: readonly NativeImageType[]
  }
  saveFileStream(input: FileStreamInput): Promise<NativeFileRef>
  saveImage(input: {name?: string; data: Uint8Array; mediaType: NativeImageType}): Promise<NativeImageRef>
  readFileStream(ref: NativeFileRef, signal?: AbortSignal): AsyncIterable<Uint8Array>
  readImage(ref: NativeImageRef, signal?: AbortSignal): Promise<{data: Uint8Array; ref: NativeImageRef}>
  fileHostPath(ref: NativeFileRef): string | undefined
  imageHostPath(ref: NativeImageRef): string | undefined
}
export interface NativeFileUploads {
  resolve(agent: Agent, receiptId: string): unknown
  uploadStream(input: FileStreamInput & {sessionId: string}): Promise<{receiptId: string; file: NativeFileRef}>
  uploadImageStream(input: FileStreamInput & {sessionId: string; mediaType: NativeImageType}): Promise<{receiptId: string; image: NativeImageRef}>
}

/** SuperHub's discussion projection of the native roster and task board. */
export interface NativeTeamMember { id: string; name: string; role: 'lead' | 'teammate'; status: 'running' | 'inactive' | 'provisioning' | 'failed'; diagnostics: string[] }
export interface NativeTeamMembership { root: Agent; id: string; role: string; name: string }
export interface NativeTeams {
  listTasks(agent: Agent): { id: string; subject: string; status: string; revision: number; ownerId?: string; ownerName?: string }[]
  isEnabled?(agent: Agent): boolean
  setEnabled?(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void>
  listMembers?(agent: Agent): NativeTeamMember[]
  tryMembership?(agent: Agent): NativeTeamMembership | undefined
  interrupt?(agent: Agent, name: string): { previousStatus: string }
}
