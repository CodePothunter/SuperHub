import type {Offer} from './workspace-quote-proof.ts'
import {ProofGraph,type Fact} from './workspace-proof-graph.ts'

/** A source number refers to a currently readable message. File ordinals
 * address the pinned attachment list, never the mutable working directory. */
interface Witness {offer?:Offer;seq?:number;file?:number;author?:string;limits:readonly string[]}
export interface ClaimSource {statement:number;seq:number;file?:number}

/** Only index claims actually requested for publication. Indexing a whole
 * corpus of unchanged, irrelevant paragraphs would couple unrelated claims
 * and duplicate private text in the durable record. */
export class PublicationSources {
  private readonly known=new Map<string,Witness[]>()
  private readonly graph=new ProofGraph()
  private readonly origins=new Map<number,Fact>()
  private readonly relevant:Set<string>

  constructor(output:readonly string[]) {this.relevant=new Set(output)}
  add(id:string,witness:Witness) {
    if (!this.relevant.has(id)) return
    if (!this.known.has(id)) this.known.set(id,[])
    this.known.get(id)!.push(witness)
  }
  resolve(id:string,author:string|undefined,attached:ReadonlySet<string>) {
    const available=this.known.get(id)
    if (!available) return
    const choices=available.filter(row=>!author || author===row.author)
    const proof:Fact[]=[]
    const required=new Set<string>()
    for (const row of choices) {
      // A second quote of the same source is not an independent witness.
      const key=row.seq ?? -1
      if (!this.origins.has(key)) this.origins.set(key,this.graph.observe('verified'))
      proof.push(this.origins.get(key)!)
      for (const condition of row.limits) required.add(condition)
    }
    // Alternative witnesses establish the statement. All qualifications
    // from the selected speaker(s) still have to accompany it.
    const conditions=[...required].map(limit=>[this.graph.observe(attached.has(limit)?'verified':'missing')])
    const conclusion=this.graph.conclude(proof,...conditions)
    return {choices,verified:this.graph.verdict(conclusion)==='verified'}
  }
}

export function sourceRecord(proof:readonly ClaimSource[]) {
  const refs=new Map<number,Set<string>>()
  for (const {statement,seq,file} of proof) {
    if (!refs.has(statement)) refs.set(statement,new Set())
    refs.get(statement)!.add(file===undefined ? '群消息 #'+seq : '附件 '+file+'（群消息 #'+seq+'）')
  }
  if (!refs.size) return []
  // The full list of selected messages is already in the receipt.
  return [...refs].slice(0,24).map(([statement,entries])=>
    '- 正文第 '+statement+' 句依据'+[...entries].slice(0,4).join('、'))
}
