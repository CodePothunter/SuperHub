import {createHash} from 'node:crypto'
import {resolve} from 'node:path'
import {readVerifiedFile} from './workspace-document-media.ts'
import type {NativeToolCall,SessionEventLike} from './ports.ts'
import {workspaceFingerprint as digest} from './superhub-goals.ts'

type Operation='test'|'build'|'install'
export interface ExecutionProof {
  operation:Operation
  target:string
  version:string
  command:string
  environment:string
  seq:number
  result:number
  exit:number
}
interface PendingObservation extends Omit<ExecutionProof,'seq'|'result'> {
  turn:number
  callId:string
}

const hash=/^[0-9a-f]{64}$/
export function validExecution(row:ExecutionProof,end:number) {
  return !!row && ['test','build','install'].includes(row.operation) &&
    [row.target,row.version,row.command,row.environment].every(field=>typeof field==='string' && hash.test(field)) &&
    [row.seq,row.result,row.exit].every(Number.isSafeInteger) && row.exit>=0 && row.exit<=255 &&
    row.seq>=0 && row.result>row.seq && row.result<end
}

// Observe a very small, auditable command grammar. Never interpret a shell,
// infer an input from a report, or run/retry a command during verification.
// Deliberately no flags, redirects, expansions, shell chains or background jobs.
const targets=[
  ['test',/^node --test (?:\.\/)?([\p{L}\d_][\p{L}\d_./-]*\.[cm]?js)$/u],
  ['build',/^tsc --build (?:\.\/)?([\p{L}\d_][\p{L}\d_./-]*\.json)$/u],
  ['install',/^npm install \.\/([\p{L}\d_][\p{L}\d_./-]*\.tgz)$/u],
] as const
const object=(value:unknown)=>value && typeof value==='object' ? value as Record<string,unknown> : {}
export function inputVersion(cwd:string,name:string) {
  if (name.length>200 || !name.split('/').every(part=>/^[\p{L}\d_][\p{L}\d_.-]*$/u.test(part))) return
  const bytes=readVerifiedFile(resolve(cwd,name),16*1024*1024)
  if (bytes?.length) return createHash('sha256').update(bytes).digest('hex')
}
export const targetId=(cwd:string,name:string)=>digest([cwd,name])

/** At this point tools/pre-execute has already checked the actual arguments.
 * Only the in-process canonical DSH result contains a trusted status. Never
 * parse stdout, the assistant message or a durable tool/result rendering. */
export function observeExecution(call:NativeToolCall,cwd:string,turn:number) {
  const {command,workdir,run_in_background}=object(call.arguments)
  if (call.name!=='bash' || call.signal.aborted || run_in_background ||
      workdir!==undefined && workdir!==cwd || typeof command!=='string' || command.length>250) return
  for (const [operation,pattern] of targets) {
    const name=pattern.exec(command)?.[1]
    if (!name) continue
    const version=inputVersion(cwd,name)
    if (!version) return
    const callId=call.callId
    return (result:unknown):PendingObservation|undefined=>{
      const {isError,value}=object(result)
      const v=object(value)
      const {kind,exitCode,signal,stopped,timedOut,aborted,sandbox}=v
      if (call.signal.aborted || isError!==false || kind!=='foreground' || v.cwd!==cwd ||
          typeof exitCode!=='number' || !Number.isSafeInteger(exitCode) || exitCode<0 || exitCode>255 ||
          signal!==null || stopped || timedOut!==false || aborted!==false || object(sandbox).denied ||
          object(sandbox).runnerFailed || inputVersion(cwd,name)!==version) return
      return {operation,target:targetId(cwd,name),version,command:digest(command),callId,turn,exit:exitCode,
        environment:digest([cwd,process.platform,process.arch,object(sandbox).mode])}
    }
  }
}

export type Executions=PendingObservation[]
/** A runner can finish before the DSH tool pipeline rejects an operation.
 * Require the matching committed pair inside the same completed turn. */
export function bindExecutions(pending:Executions,events:readonly SessionEventLike[],turn:number,end:number) {
  const executions:ExecutionProof[]=[]
  const pairs=new Map<string,{item:PendingObservation;calls:number[];results:number[];repeated?:true}>()
  for (const item of pending) {
    if (item.turn!==turn) continue
    const seen=pairs.get(item.callId)
    if (seen) seen.repeated=true
    else pairs.set(item.callId,{item,calls:[],results:[]})
  }
  for (const e of events) {
    if (e.seq>=end || e.type!=='tool/call' && e.type!=='tool/result') continue
    const data=object(e.data)
    if (data.turn!==turn) continue
    if (e.type==='tool/call' && data.name==='bash' && typeof data.callId==='string') {
      pairs.get(data.callId)?.calls.push(e.seq)
    } else if (e.type==='tool/result') {
      const msg=object(data.message)
      const id=msg.toolCallId ?? object(msg.source).callId
      if (typeof id==='string') pairs.get(id)?.results.push(msg.isError || data.error ? -1 : e.seq)
    }
  }
  for (const {item,calls,results,repeated} of pairs.values()) {
    if (repeated || calls.length!==1 || results.length!==1) continue
    const {callId:_,turn:__,...proof}=item
    const event={...proof,seq:calls[0]!,result:results[0]!}
    if (validExecution(event,end)) executions.push(event)
  }
  return executions
}
