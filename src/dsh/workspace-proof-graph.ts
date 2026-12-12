/** Evidence is compiled by the host in a single authorization scope. A
 * caller cannot attach an arbitrary claim to an unknown or future node. */
export type Verdict = 'verified' | 'missing' | 'conflict'
type Slot = {value:Verdict; require?:number[][]; users:Set<number>}
export interface Fact {readonly id:number}
export interface Observation {fact:Fact; value:Verdict}

/** Each clause is required. One independent witness per clause suffices,
 * unless one of the still-valid observations contradicts the conclusion.
 * Revocation withdraws a witness, it does not assert the opposite. */
export class ProofGraph {
  private readonly slots:Slot[]=[]
  private readonly owned = new WeakSet<Fact>()
  private index(fact:Fact) {
    if (!this.owned.has(fact)) throw new Error('证据与当前核验范围不符')
    return fact.id
  }
  private append(slot:Slot) {
    const fact=Object.freeze({id:this.slots.push(slot)-1})
    this.owned.add(fact)
    return fact
  }
  observe(value:Verdict) {
    return this.append({value,users:new Set()})
  }
  private combine(require:number[][]):Verdict {
    let complete=true
    for (const choices of require) {
      let proven=false
      for (const id of choices) {
        const v=this.slots[id]!.value
        if (v==='conflict') return 'conflict'
        if (v==='verified') proven=true
      }
      if (!proven) complete=false
    }
    return complete ? 'verified' : 'missing'
  }
  // Append-only edges give a topological order without recursive traversal.
  conclude(...clauses:ReadonlyArray<ReadonlyArray<Fact>>) {
    if (!clauses.length) throw new Error('结论缺少核验条件')
    const require=clauses.map(choices=>[...new Set(choices.map(f=>this.index(f)))])
    const fact=this.append({require,value:this.combine(require),users:new Set()})
    for (const clause of require) for (const id of clause) this.slots[id]!.users.add(fact.id)
    return fact
  }
  verdict(fact:Fact) { return this.slots[this.index(fact)]!.value }

  /** Apply a complete snapshot atomically. Queue only the descendants of
   * observations that changed. Propagation stops at a sufficient alternative. */
  update(changes:readonly Observation[]) {
    const batch=new Map<number,Verdict>()
    for (const {fact,value} of changes) {
      const id=this.index(fact)
      if (this.slots[id]!.require || batch.has(id)) throw new Error('不能改写结论或重复提交同一依据')
      batch.set(id,value)
    }
    const affected=new Set<number>()
    let touched=0
    const assign=(id:number,value:Verdict)=>{
      const node=this.slots[id]!
      if (value===node.value) return
      node.value=value
      for (const user of node.users) affected.add(user)
    }
    for (const [id,value] of batch) { ++touched;assign(id,value) }
    // No repeated sort of the entire graph. A work list may visit a join
    // again if paths have different depths. Only the fixed point is exposed.
    while (affected.size) {
      const id=affected.values().next().value!
      affected.delete(id)
      ++touched
      assign(id,this.combine(this.slots[id]!.require!))
    }
    return touched
  }
}
