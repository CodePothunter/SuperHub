import type {Comparison} from '../core/workspace-comparison.ts'
import type {V2Attachment} from '../core/workspace-v2.ts'
import {isV2DocumentMedia} from '../core/workspace-document-media.ts'
import {receiptId} from './room-checks.ts'

export interface ReviewUnit {
  index:number
  start:number
  content:string
  pictures:number
  subject?:{id:string; name:string; key:string; statement:string}
}

// Closed grammar for independent observations. Every non-blank line has to
// belong to one subject. No arbitrary prose, shared context, links, global
// rankings or code can be silently dropped by splitting on a heading.
function separate(file:V2Attachment,c:Comparison):ReviewUnit[]|undefined {
  if (file.format!=='markdown' || c.subjects.length<2 || c.subjects.length>8 ||
    c.perSubject!==1 || Object.keys(c.pending).length || !isV2DocumentMedia(file.media) ||
    file.media.length!==c.subjects.length || c.subjects.some(s=>s.exempt || s.placeholder)) return
  const media=new Map(file.media.map(asset=>[asset.href,asset.id]))
  const available=new Map(c.subjects.map(subject=>[subject.name,subject]))
  const digests=new Set<string>()
  const units:ReviewUnit[]=[]
  const {subjects:_,sources:{subjects:_names,...sources},...conditions}=c
  const lines=file.content.split('\n')
  let offset=0
  for (let i=0;i<lines.length;) {
    if (!lines[i]!.trim()) {offset+=lines[i++]!.length+1;continue}
    const section=lines.slice(i,i+3)
    const heading=/^## ([\p{L}\p{N}_-]{1,32})\r?$/u.exec(section[0]!)
    const subject=heading && available.get(heading[1]!)
    if (!subject || section.length!==3) return
    const statement=section[1]!.trimEnd()
    const value=statement.replace(/^(?:产品|平台|方案|供应商|服务)\s*/,'')
    if (!value.startsWith(subject.name) || !/^(?:的)?(?:实测(?:结果)?(?:已通过|通过|未通过|失败|成功)|(?:实测)?(?:报价|定价|价格|耗时|延迟|超时率|成功率)\s*(?:为|[：:])?\s*\d+(?:\.\d+)?\s*(?:元|秒|毫秒|ms|%))。?$/.test(value.slice(subject.name.length).trim())) return
    const image=/^!\[(?:实测截图|截图|实测图|实测|配图)\]\(([\p{L}\p{N}_.-]+)\)\r?$/u.exec(section[2]!)
    const digest=image && media.get(image[1]!)
    if (!digest || digests.has(digest)) return
    digests.add(digest)
    const content=section.join('\n')
    const key=receiptId(JSON.stringify([subject,sources,conditions]),digest,content)
    units.push({index:0,start:offset,content,pictures:1,subject:{id:subject.id,name:subject.name,key,statement}})
    available.delete(subject.name)
    offset+=content.length+1
    i+=3
  }
  if (!available.size && units.length===c.subjects.length) return units
}

export function reviewUnits(files:readonly V2Attachment[],comparison?:Comparison):ReviewUnit[] {
  const units=files.length===1 && comparison ? separate(files[0]!,comparison) : undefined
  return units ?? files.map((file,index)=>({index,start:0,content:file.content,pictures:file.media?.length??0}))
}

// Existing statements are independent of a pure roster substitution. Keep
// every other instruction, including a request to repeat verification.
export function reviewInstructions(words:string,c:Comparison) {
  const names=new Set(c.subjects.map(s=>s.name))
  return words.split('\n').filter(line=>{
    const command=line.trim().replace(/^@\S+\s+/,'').replace(/[。.]$/,'')
    const swap=/^(?:请)?(?:把|将)?\s*([\p{L}\p{N}_、-]{1,64})\s*(?:换成|替换成|替换为)\s*([\p{L}\p{N}_、-]{1,64})$/u.exec(command)
    if (swap) {
      const prior=swap[1]!.split('、'),next=swap[2]!.split('、')
      // A label like "A" can also be an environment or a benchmark.
      // Only discard a standalone full-list substitution with survivors.
      if (names.size>1 && next.length===names.size && prior.length===names.size &&
          new Set(next).size===names.size && new Set(prior).size===names.size &&
          next.every(name=>names.has(name)) && prior.some(name=>names.has(name)) &&
          prior.some(name=>!names.has(name))) return false
    }
    const retry=/^(?:请)?(?:按(?:照)?最新范围|补上\s*([\p{L}\p{N}_-]{1,32})\s*的实测截图[，,])?重新提交[\p{L}\p{N}_.-]+\.md$/u.exec(command)
    return !retry || !!retry[1] && !names.has(retry[1])
  }).join('\n')
}
