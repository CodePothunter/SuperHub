export const inject = ['agents']
export function apply(ctx) {
  let count = 0
  ctx.on('llm/stream', request => (async function* () {
    const text = JSON.stringify(request.messages)
    count++
    if (count <= 2) {
      if (count === 1) await new Promise(resolve => setTimeout(resolve, 2200))
      const block = {type:'tool-call', id:'fixture-'+count, name:count===1?'read':'bash',arguments:JSON.stringify(count===1?{file_path:'sample.md'}:{command:'printf command-token'})}
      yield {type:'block-start', index:0, blockType:'tool-call'}
      yield {type:'tool-call-delta', index:0, id:block.id, name:block.name, argumentsDelta:block.arguments}
      yield {type:'block-end', index:0, block}
      yield {type:'finish', reason:{kind:'tool-calls'}}
      return
    }
    if (count > 3) await new Promise(resolve => setTimeout(resolve, 4500))
    const output = count > 3 ? '重连后的唯一回话' : ['file-token','command-token','steer-token'].map(x => text.includes(x) ? 'yes' : 'no').join('-')
    yield {type:'block-start',index:0,blockType:'text'}
    yield {type:'text-delta',index:0,text:output}
    yield {type:'block-end',index:0,block:{type:'text',text:output}}
    yield {type:'finish',reason:{kind:'stop'}}
  })())
}
