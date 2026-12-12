import type {Comparison} from '../core/workspace-comparison.ts'
import {reviewInstructions,reviewUnits,type ReviewUnit} from './workspace-comparison-review.ts'
import {existsSync, renameSync, writeFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {join, resolve} from 'node:path'
import {redactSecrets} from '../core/redact.ts'
import type {V2Attachment, V2Delegation} from '../core/workspace-v2.ts'
import type {Agent, HostContext, SessionEventLike} from './ports.ts'
import {checkRequest, checkState, interruptPending, receiptId, reserveCheck, runChecks, type RoomCheck} from './room-checks.ts'
import {timedTask} from './workspace-deadline.ts'
import {counterexample, counterexamplePrompts, reviewPreference, visualReview} from './workspace-review-policy.ts'
import type {ReviewRun} from './workspace-verification.ts'
export {requestedReview} from './workspace-review-policy.ts'
import {readVerifiedFile} from './workspace-document-media.ts'
import type {GroupLine} from './workspace-group-ledger.ts'
import {INITIAL_WORKSPACE_TRACE} from './workspace-dialogue-trace.ts'

/** Coordinates only. File declarations never grant file access and change events never select files. */
export interface NativeTurn {
  sessionId: string
  turn: number
  end: number
  presented: {seq: number; callId: string; pathHash: string}[]
  executions?: import('./workspace-native-execution.ts').ExecutionProof[]
  changes?: number
}

export function reportMode(workspaceId: string) {
  const includes = (ids?: string) => ids?.split(',').some(id => id.trim() === workspaceId)
  if (includes(process.env.CHIEF_WORKSPACE_CHECKS)) return 'check'
  if (includes(process.env.CHIEF_WORKSPACE_OBSERVE)) return 'observe'
}

export function nativeTurn(sessionId: string, cwd: string, turn: number, end: number, events: readonly SessionEventLike[]): NativeTurn {
  const row: NativeTurn = {sessionId, turn, end, presented:[]}
  const seen = new Set<number>()
  for (const event of events) {
    if (event.seq >= end || seen.has(event.seq)) continue
    const data = event.data as {turn?:number; callId?:string; files?:{path?: string}[]} | undefined
    if (data?.turn !== turn) continue
    seen.add(event.seq)
    if (event.type === 'workspace/changes') row.changes = Math.max(row.changes ?? 0, event.seq)
    if (event.type !== 'deliverables/presented' || typeof data.callId !== 'string' || !Array.isArray(data.files)) continue
    for (const file of data.files) {
      if (typeof file?.path === 'string' && row.presented.length < 64) {
        row.presented.push({seq:event.seq, callId:data.callId, pathHash:receiptId(resolve(cwd, file.path))})
      }
    }
  }
  return row
}

interface ReportInput {
  dir: string
  traceId: string
  order: V2Delegation
  words: string
  refs: GroupLine[]
  files: (V2Attachment & {version:string})[]
  signal: AbortSignal
  current: () => boolean
  verify?: ReviewRun
  comparison?:Comparison
  critical?: boolean
}

interface VerifiedFile { subject?:string; id:string; version:string; reviewers:string[] }
interface ReportReceipt { record:string; blocked?:string; counterexample?:true; verified?:VerifiedFile[] }

/** A printable record alone can also mean a single review or missing evidence. */
export function verifiedReports(proof:ReportReceipt|undefined,files:ReportInput['files'],comparison?:Comparison) {
  const units=reviewUnits(files,comparison)
  const entries=proof?.verified
  const reviewers=new Set<string>()
  return !!proof && !proof.blocked && !proof.counterexample && typeof proof.record==='string' && !!proof.record.trim() &&
    Array.isArray(entries) && entries.length===units.length && !!files.length && units.every((unit,index)=>{
      const entry=entries[index], file=files[unit.index]!
      if (entry?.subject!==unit.subject?.id || entry?.id!==file.id || entry.version!==file.version ||
          !Array.isArray(entry.reviewers) || entry.reviewers.length!==2) return false
      for (const id of entry.reviewers) {
        if (typeof id!=='string' || !id.trim() || reviewers.has(id)) return false
        reviewers.add(id)
      }
      return true
    })
}
const prefix = 'chief-workspace-check-'
const plain = (text: string) => redactSecrets(text).replace(/[\r\n]+/g, ' ').replace(/[@<>\[\]`]/g, ' ').slice(0, 500)
type Attempt = RoomCheck & {until:number}

/** Called only on the existing delivery path, after the host has checked the archived versions and permissions. */
export class WorkspaceReportChecks {
  private readonly active = new Map<string, () => boolean>()
  private readonly shutdown = new AbortController()
  private readonly restricted = new WeakSet<Agent>()
  private readonly running = new Map<string, Promise<RoomCheck>>()
  private readonly release: (() => void)[] = []
  private readonly enabled: boolean

  constructor(private readonly ctx: HostContext) {
    const guard = ctx.tools?.guard?.(({agent}) => agent?.id.startsWith(prefix) ? '独立核查不能使用工具' : undefined)
    const attach = ctx.on?.('agent/created', ({agent}) => {
      if (agent.id.startsWith(prefix) && agent.ctx?.tools?.restrict) {
        agent.ctx.tools.restrict({allow:[]})
        this.restricted.add(agent)
      }
    })
    const step = ctx.on?.('agent/pre-step', async ({agent}, next) => {
      if (!agent.id.startsWith(prefix)) return next()
      if (!this.active.get(agent.id)?.() || !this.restricted.has(agent)) return {kind:'reject'}
      const decision = await next()
      return this.active.get(agent.id)?.() ? decision : {kind:'reject'}
    }, {prepend:true})
    this.enabled = !!guard && !!attach && !!step
    for (const off of [guard, attach, step]) if (off) this.release.push(off)
  }

  dispose() {
    this.shutdown.abort()
    this.active.clear()
    for (const off of this.release) off()
  }

  private async changes(turn: NativeTurn, path: string, {signal,verify}:ReportInput) {
    const missing = '改动证据缺失'
    try {
      const changes = this.ctx.get('workspaceChanges')
      if (!changes || turn.changes === undefined) return missing
      const summary = changes.summary(turn.sessionId, turn.changes)
      if (!summary || summary.turn !== turn.turn) return missing
      const index = summary.files.findIndex(file => resolve(summary.cwd, file.path) === path)
      if (index < 0) return missing
      const read=(stop:AbortSignal)=>changes.diff(turn.sessionId,turn.changes!,index,AbortSignal.any([signal,stop]))
      const diff = await (verify ? verify('diff',JSON.stringify([turn.sessionId,turn.changes,index]),3000,read) : timedTask(signal,3000,read))
      if (!diff || diff.kind !== 'text' || !Array.isArray(diff.hunks) || resolve(summary.cwd, diff.path) !== path) return missing
      // A diff can contain deleted material not granted to reviewers. Keep only its fingerprint.
      return '改动事件 #' + turn.changes + '，差异摘要 ' + receiptId(JSON.stringify(diff.hunks))
    } catch { return missing }
  }

  async collect(input: ReportInput): Promise<ReportReceipt | undefined> {
    if (reportMode(input.order.workspaceId)!=='check') return
    const parent=AbortSignal.any([input.signal,this.shutdown.signal])
    // Copy before the first await, including media versions and native coordinates.
    const frozen=structuredClone({order:input.order,refs:input.refs,files:input.files,comparison:input.comparison})
    return timedTask(parent,90_000,signal=>this.inspect({...input,...frozen,signal})).catch(()=>
      ({record:'',blocked:'本轮核查中断或到期，已保留原稿和收到的回执。请补充依据或重新安排。'}))
  }

  private async inspect(input:ReportInput):Promise<ReportReceipt|undefined> {
    const {order, refs, files, traceId, signal} = input
    const required = reviewPreference(input.words) ?? input.critical
    if (!files.length) return required ? {record:'',blocked:'缺少可核查的归档文件，请补交文件后再独立核实。'} : undefined
    const revoked = {record:'', blocked:'工单或材料授权已变化，请重新核对。'}
    if (!input.current() || signal.aborted) return revoked
    const records = ['**执行依据** · 工单 ' + order.id + ' · 第 ' + order.generation + ' 版 · 会话分支 ' + traceId]
    const units=reviewUnits(files,input.comparison)
    const batches:{request:ReturnType<typeof checkRequest>;unit:ReviewUnit}[]=[]
    if (required && visualReview.test(input.words)) return {record:'',blocked:'独立核查只能读取文字，无法判断图片内容。请人工查看图片或调整核查范围。'}
    for (const [index,file] of files.entries()) {
      if (!input.current() || signal.aborted) return revoked
      const ref = refs.find(line => line.workOrderId === order.id && line.engagement?.generation === order.generation &&
        (line.traceId ?? INITIAL_WORKSPACE_TRACE) === traceId && line.attachments?.some((f, i) => 'g-' + line.seq + '-' + i === file.id && f.version === file.version))
      const item = ref?.attachments?.find((_, i) => 'g-' + ref.seq + '-' + i === file.id)
      const turn = ref?.nativeTurn
      const coordinate = '· ' + file.id + ' · 内容摘要 ' + file.version
      if (!turn || !item || !ref?.memberCallId || !ref.memberCompleted || ref.engagement?.callId !== ref.memberCallId) {
        records.push(coordinate + ' · 原生回合证据缺失')
        continue
      }
      const declaration = turn.presented.find(row => row.pathHash === receiptId(item.path))
      const fact = declaration ? '声明 #' + declaration.seq + ' · ' + plain(declaration.callId) : '仅有成员链接，原生声明缺失'
      records.push(coordinate + ' · ' + turn.sessionId + ' · 回合 ' + turn.turn + ' · 结束 #' + turn.end +
        ' · 群调用 ' + ref.memberCallId + ' · ' + fact + ' · ' + await this.changes(turn, item.path, input))
      if (!required || ref.memoryRefs?.length || ref.experienceRefs?.length) continue
      for (const unit of units.filter(part=>part.index===index)) {
        const prompts=counterexamplePrompts(unit.content,unit.pictures).map(prompt=>unit.subject ?
          '仅核对本对象，不能据此推断其他对象或整体排名。quote 须引用第二行的完整实测结论。'+prompt : prompt)
        if (prompts.some(prompt=>prompt.length>4000)) return {record:'',blocked:'材料过长，无法完整独立核查。请拆分文件或安排人工复核。'}
        // A cross-generation key is only valid for a complete, independently
        // submitted section. The final gate still sees the entire new file.
        const source=unit.subject ?
          receiptId('comparison-v1',order.workspaceId,order.sessionId,order.id,traceId,ref.speakerId,
            item.path,unit.subject.key,reviewInstructions(input.words,input.comparison!),JSON.stringify(prompts),
            JSON.stringify([order.owner,order.staffId,order.boundary,order.permission,order.accessHistory])) :
          receiptId(order.workspaceId,order.sessionId,order.id,traceId,String(order.generation),
            ref.speakerId,receiptId(item.path),file.version,JSON.stringify(order.accessHistory ?? []))
        batches.push({unit,request:checkRequest(order.sessionId,turn.sessionId,source,'report',prompts)})
      }
    }
    const record = records.join('\n')
    if (!input.current() || signal.aborted) return revoked
    if (!required) return {record}
    if (batches.length!==units.length) return {record, blocked:'部分材料缺少本轮来源或涉及个人记忆和经验，请人工核查。'}
    records.push('两支分别核对文字，可能使用同一模型，存在共同误判风险。图片内容、外部执行和授权未核实。')
    const verified:VerifiedFile[]=[]
    if (units[0]?.subject) records.push('分对象核对各自的实测记录，沿用同一授权下内容和图片均未变化的核查结果。各支不判断跨对象结论。')
    for (const {request,unit} of batches) {
      const file=files[unit.index]!
      let check:RoomCheck
      try {
        const work = this.running.get(request.id) ?? this.check(input,request).finally(()=>this.running.delete(request.id))
        this.running.set(request.id,work)
        check=await work
      } catch {
        return {record,blocked:'独立核查不可用，已保留原始交付。请人工核对或重新安排。'}
      }
      if (!input.current() || signal.aborted) return revoked
      if (checkState(check)!=='ready' || check.digest!==request.digest) {
        return {record,blocked:'独立核查未完成，已保留各项结果。请人工核对或重新安排。'}
      }
      // Transport completion never grants approval. Both answers must be
      // grounded in the exact archived document; a single counterexample wins.
      const findings=check.branches.map(branch=>counterexample(branch,unit.content))
      if (findings.some(result=>result?.verdict==='gap')) {
        const gap=findings.find(result=>result?.verdict==='gap')!
        return {record,counterexample:true,blocked:'独立核查发现反证，请核对「'+plain(file.label)+'」第 '+
          (unit.start+gap.start+1)+' 至 '+(unit.start+gap.end)+' 字符附近的内容，补充依据或更正后再提交。'}
      }
      if (!findings.every(result=>result?.verdict==='pass' && (!unit.subject ||
          unit.content.slice(result.start,result.end).includes(unit.subject.statement)))) {
        return {record,blocked:'独立核查回执缺少可定位的完整依据，不能判定通过。请补充依据或人工复核。'}
      }
      verified.push({id:file.id,version:file.version,...unit.subject && {subject:unit.subject.id},reviewers:check.branches.map(branch=>branch.childId)})
      records.push('核查批次 '+check.id+' · '+file.id+(unit.subject?' · '+unit.subject.name:''))
      findings.forEach((result,i)=>records.push((i+1)+'. '+check.branches[i]!.childId+' · 证据 '+
        (unit.start+result!.start)+'–'+(unit.start+result!.end)+' · 反例条件 '+plain(result!.falsifier)+' · 观察 '+plain(result!.observation)))
    }
    return {record:records.join('\n'),verified}
  }

  private async check(input: ReportInput, request: ReturnType<typeof checkRequest>) {
    const path = join(input.dir, 'check-' + request.id + '.json')
    const attempts: Attempt[] = existsSync(path) ? JSON.parse(readVerifiedFile(path, 128 * 1024)!.toString('utf8')) : []
    const save = (check: Attempt) => {
      attempts[attempts.length - 1] = check
      const temp = path + '.' + randomUUID()
      writeFileSync(temp, JSON.stringify(attempts), {mode:0o600, flag:'wx'})
      renameSync(temp, path)
    }
    let prior = attempts.at(-1)
    if (!Array.isArray(attempts) || attempts.length > 2 || prior && (prior.source !== request.source ||
      prior.caller !== request.caller || prior.digest !== request.digest || prior.branches.length !== request.prompts.length ||
      new Set(prior.branches.map(b => b.childId)).size !== prior.branches.length ||
      prior.branches.some(b => !b.childId.startsWith(prefix) || b.status === 'completed' && !b.summary?.trim()))) throw Error('核查依据已变更')
    if (prior && !Number.isSafeInteger(prior.until)) throw Error('旧版核查缺少截止时间')
    if (prior && checkState(prior) === 'collecting') {
      prior = {...interruptPending(prior),until:prior.until}
      save(prior)
    }
    if (prior && (checkState(prior) === 'ready' || attempts.length >= 2)) return prior
    if (!this.enabled || this.ctx.subagents?.getProvider('spawn')?.inheritsParentContext !== false) throw Error('没有隔离核查能力')
    const until=prior?.until ?? Date.now()+90_000
    if (until<=Date.now()) throw Error('独立核查已到期')
    let parent = this.ctx.agents.get(request.caller) as Agent | undefined
    if (!parent) {
      const resolved = await timedTask(input.signal,Math.min(3000,until-Date.now()),()=>this.ctx.sessionController.resolveAgent(request.caller))
      if ('agent' in resolved) parent = resolved.agent
    }
    if (parent?.id !== request.caller) throw Error('原生会话不可用')
    const signal = AbortSignal.any([input.signal, this.shutdown.signal])
    do {
      signal.throwIfAborted()
      if (!input.current()) throw Error('材料授权已变化')
      const next = prior ? checkRequest(input.order.sessionId, request.caller, request.source, 'retry', request.prompts) : request
      let check:Attempt = {...reserveCheck(next, prior),until}
      for (const branch of check.branches) if (branch.status === 'pending') branch.childId = prefix + branch.childId
      attempts.push(check)
      save(check)
      for (const branch of check.branches) if (branch.status === 'pending') this.active.set(branch.childId,() => !signal.aborted && input.current())
      try {
        const execute=(stop:AbortSignal)=>runChecks(this.ctx,parent!,check,request.prompts,AbortSignal.any([signal,stop]),result=>{
          if (stop.aborted || Date.now()>=until) return
          if (signal.aborted || !this.active.delete(result.childId) || !input.current()) return
          check = {...check, branches:check.branches.map(b => b.childId === result.childId ? result : b)}
          save(check)
        })
        const ms=Math.min(40_000,until-Date.now())
        if (input.verify) {
          const prompts=request.prompts.filter((_,index)=>check.branches[index]?.status==='pending')
          await input.verify('independent',prompts.join(''),ms,execute,{basis:next.id,requests:prompts.length})
        }
        else await timedTask(signal,ms,execute)
      } finally {
        for (const branch of check.branches) this.active.delete(branch.childId)
        if (checkState(check) === 'collecting') {
          check = {...interruptPending(check),until}
          save(check)
        }
      }
      prior = check
    } while (checkState(prior) === 'partial' && attempts.length < 2 && !signal.aborted)
    return prior
  }
}
