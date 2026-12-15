#!/usr/bin/env node
/** Installed only in a disposable host's PATH. Exercise the package's own PreToolUse hook. */
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs'
import {basename, dirname, join} from 'node:path'
import {createInterface} from 'node:readline'

/**
 * What `codex app-server` answers to `model/list` on this fake device (hidden models are never offered). The
 * workforce acceptance scripts expect exactly these ids in the device's run options.
 */
const FIXTURE_CODEX_MODELS = [
  {id:'fixture-codex-max',displayName:'Fixture Max',hidden:false,defaultReasoningEffort:'medium',
    supportedReasoningEfforts:['low','medium','xhigh'].map(reasoningEffort=>({reasoningEffort,description:reasoningEffort}))},
  {id:'fixture-codex-mini',displayName:'Fixture Mini',hidden:false,defaultReasoningEffort:'low',
    supportedReasoningEfforts:[{reasoningEffort:'low',description:'low'}]},
  {id:'fixture-codex-internal',displayName:'Internal',hidden:true,supportedReasoningEfforts:[]},
]
const binary = process.argv[1]
const codex = basename(binary) === 'codex'
const tool = codex ? 'codex' : 'claude-code'
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n')
const lines = createInterface({input:process.stdin, crlfDelay:Infinity})

const option = name => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at+1] : undefined }
/** The model and effort this turn was actually started with (absent: the tool's own configuration). */
let launched = codex ? {} : {model:option('--model'),effort:option('--effort')}

function answer(prompt, session) {
  const mode = prompt.includes('WF-ORDER') ? 'order' : 'chat'
  appendFileSync(join(dirname(binary),'calls'), JSON.stringify({tool,mode,cwd:process.cwd(),...launched})+'\n')
  const nonce = readFileSync('project-id','utf8')
  if (mode === 'chat') {
    assert.ok(prompt.includes('WF-CHAT'))
    return tool+' 核对结果 '+nonce
  }
  const settings = process.argv.indexOf('--settings')
  const hook = codex
    ? JSON.parse(/command=("(?:[^"\\]|\\.)*")/.exec(process.argv.find(arg=>arg.startsWith('hooks.PreToolUse=')))[1])
    : JSON.parse(process.argv[settings+1]).hooks.PreToolUse[0].hooks[0].command
  const command = 'rm wf-'+tool+'.tmp'
  const run = spawnSync('sh',['-c',hook],{input:JSON.stringify({hook_event_name:'PreToolUse',tool_name:'Bash',
    tool_input:{command},cwd:process.cwd(),session_id:session}),encoding:'utf8',timeout:35_000})
  assert.equal(run.status,0)
  const denied = run.stdout.trim() && JSON.parse(run.stdout).hookSpecificOutput.permissionDecision === 'deny'
  // The requested shell command is never run. Record the hook's actual decision instead.
  const result = denied ? '拒绝' : '批准'
  writeFileSync('decision',result,{flag:'wx'})
  return tool+' 审批结果 '+result+' '+nonce
}

if (codex) {
  assert.ok(process.argv.includes('app-server'))
  let threadId
  for await (const line of lines) {
    const {method,id,params} = JSON.parse(line)
    if (method === 'initialize') emit({id,result:{userAgent:'fixture'}})
    else if (method === 'model/list') emit({id,result:{data:FIXTURE_CODEX_MODELS,nextCursor:null}})
    else if (method === 'thread/start' || method === 'thread/resume') {
      threadId = params.threadId ?? 'fixture-thread-'+process.pid
      launched = {model:params.model}
      emit({id,result:{thread:{id:threadId},model:'fixture-model'}})
      if (params.config?.bypass_hook_trust) emit({method:'warning',params:{threadId,message:'`--dangerously-bypass-hook-trust` is enabled for this thread.'}})
    } else if (method === 'turn/start') {
      launched = {...launched,effort:params.effort}
      const turnId = 'fixture-turn-'+process.pid
      const turn = {id:turnId,status:'inProgress',items:[],error:null}
      emit({id,result:{turn}})
      emit({method:'turn/started',params:{threadId,turn}})
      const text = answer(params.input.map(part=>part.text).join('\n'),threadId)
      emit({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',id:turnId+'-final',text,phase:'final_answer'}}})
      emit({method:'turn/completed',params:{threadId,turn:{...turn,status:'completed'}}})
    } else if (id !== undefined) emit({id,result:{}})
  }
} else {
  assert.ok(process.argv.includes('stream-json') && process.argv.includes('--replay-user-messages'))
  const session_id = 'fixture-claude-'+process.pid
  for await (const line of lines) {
    const {message} = JSON.parse(line)
    emit({type:'user',isReplay:true,message})
    emit({type:'system',subtype:'init',session_id,model:'fixture-model'})
    const result = answer(message.content.map(part=>part.text).join('\n'),session_id)
    emit({type:'result',subtype:'success',is_error:false,num_turns:1,session_id,result})
  }
}
