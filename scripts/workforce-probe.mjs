import { createHash } from 'node:crypto'
export const inject = ['agents', 'attachments']

// Inspect the admitted native blocks, not the owner's prompt or the transfer envelope.
async function checkMaterials(ctx, messages) {
  const store = ctx.get('attachments')
  const results = []
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      const hash = createHash('sha256')
      if (block.type === 'file') {
        for await (const chunk of store.readFileStream(block.attachment)) hash.update(chunk)
      } else if (block.type === 'image') hash.update((await store.readImage(block.attachment)).data)
      else continue
      results.push(block.type + '=' + hash.digest('hex'))
    }
  }
  return '节点材料核对 ' + results.join(' ') + ' [核对结果](result.md)'
}

function* respond(output) {
  yield {type:'block-start',index:0,blockType:'text'}
  yield {type:'text-delta',index:0,text:output}
  yield {type:'block-end',index:0,block:{type:'text',text:output}}
  yield {type:'finish',reason:{kind:'stop'}}
}

export function apply(ctx) {
  let count = 0
  const requested = new Set()
  ctx.on('llm/stream', request => (async function* () {
    const text = JSON.stringify(request.messages)
    if (process.env.WORKFORCE_FIXTURE_NODE && text.includes('WF-ROUTE')) {
      yield* respond('节点回报 '+process.env.WORKFORCE_FIXTURE_NODE)
      return
    }
    if (!process.env.WORKFORCE_FIXTURE_NODE && text.includes('WF-SEED')) {
      yield* respond('已记下。')
      return
    }
    if (process.env.WORKFORCE_FIXTURE_NODE && text.includes('WF-CONTEXT')) {
      const id = 'lookup-history'
      const result = request.messages.find(message => message.role === 'tool' && message.toolCallId === id)
      if (result) {
        // Read only the native tool response. No code or expected value appears in the tool arguments.
        const matches = JSON.stringify(result.content).match(/LOT-[0-9a-f]{8}-[0-9a-f]{8}/g) ?? []
        yield* respond('背景核对 '+(matches.join(' ') || '无结果'))
      } else if (/LOT-[0-9a-f]{8}-[0-9a-f]{8}/.test(text)) {
        yield* respond('背景核对 编号已在初始提示中')
      } else {
        const block = {type:'tool-call', id, name:'chief_workforce_context', arguments:JSON.stringify({query:'远山批次',limit:8})}
        yield {type:'block-start',index:0,blockType:'tool-call'}
        yield {type:'tool-call-delta',index:0,id,name:block.name,argumentsDelta:block.arguments}
        yield {type:'block-end',index:0,block}
        yield {type:'finish',reason:{kind:'tool-calls'}}
      }
      return
    }
    const order = /WF-(allow|deny|withdraw)/.exec(text)?.[1]
    if (order && process.env.WORKFORCE_FIXTURE_NODE && !requested.has(order)) {
      requested.add(order)
      const block = {type:'tool-call', id:'order-'+order, name:'bash',
        arguments:JSON.stringify({description:'删除本轮验收的临时文件',command:'rm wf-'+order+'.tmp'})}
      yield {type:'block-start',index:0,blockType:'tool-call'}
      yield {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments}
      yield {type:'block-end',index:0,block}
      yield {type:'finish',reason:{kind:'tool-calls'}}
      return
    }
    count++
    if (process.env.WORKFORCE_FIXTURE_NODE && count <= 2) {
      if (count === 1) await new Promise(resolve => setTimeout(resolve, 2200))
      const block = {type:'tool-call', id:'fixture-'+count, name:count===1?'read':'bash',arguments:JSON.stringify(count===1?{file_path:'sample.md'}:{description:'核对节点 shell 输出',command:'cat shell-token.txt | tee shell-result.txt'})}
      yield {type:'block-start', index:0, blockType:'tool-call'}
      yield {type:'tool-call-delta', index:0, id:block.id, name:block.name, argumentsDelta:block.arguments}
      yield {type:'block-end', index:0, block}
      yield {type:'finish', reason:{kind:'tool-calls'}}
      return
    }
    if (count > 3 && !order) await new Promise(resolve => setTimeout(resolve, 4500))
    const output = process.env.WORKFORCE_FIXTURE_NODE && text.includes('WF-FILES')
      ? await checkMaterials(ctx, request.messages)
      : order ? '节点工单回话 '+order : count > 3 ? '重连后的唯一回话 [离线交付](offline.txt)' : ['file-token','command-token','steer-token'].map(x => text.includes(x) ? 'yes' : 'no').join('-')
    yield* respond(output)
  })())
}
