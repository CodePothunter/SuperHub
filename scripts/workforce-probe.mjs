export const inject = ['agents']
export function apply(ctx) {
  let count = 0
  const requested = new Set()
  ctx.on('llm/stream', request => (async function* () {
    const text = JSON.stringify(request.messages)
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
    const output = order ? '节点工单回话 '+order : count > 3 ? '重连后的唯一回话' : ['file-token','command-token','steer-token'].map(x => text.includes(x) ? 'yes' : 'no').join('-')
    yield {type:'block-start',index:0,blockType:'text'}
    yield {type:'text-delta',index:0,text:output}
    yield {type:'block-end',index:0,block:{type:'text',text:output}}
    yield {type:'finish',reason:{kind:'stop'}}
  })())
}
