import assert from 'node:assert/strict'
import {performance} from 'node:perf_hooks'
import {ProofGraph} from '../src/dsh/workspace-proof-graph.ts'

function run(invalidated) {
  const graph=new ProofGraph()
  const evidence=Array.from({length:10000},(_,i)=>graph.observe(i===invalidated?'missing':'verified'))
  const results=evidence.map(fact=>graph.conclude([fact]))
  for (let i=0;i<10000;i+=4) results.push(graph.conclude([results[i],results[i+1]],[results[i+2]],[results[i+3]]))
  return {graph,evidence,results,snapshot:()=>results.map(r=>graph.verdict(r))}
}
const {graph,evidence,snapshot}=run()
const start=performance.now()
const touched=graph.update([{fact:evidence[502],value:'missing'}])
const point=performance.now()
const rebuilt=run(502)
const end=performance.now()
assert.deepEqual(snapshot(),rebuilt.snapshot())
assert.equal(touched,3)
console.log(JSON.stringify({observations:evidence.length,conclusions:rebuilt.results.length,identical:true,
  incremental:{nodes:touched,ms:point-start},full:{nodes:evidence.length+rebuilt.results.length,ms:end-point}}))
