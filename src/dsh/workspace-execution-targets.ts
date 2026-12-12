import {independentInstructions,progressOnly} from './workspace-revision.ts'

export type Action='install'|'test'|'build'
export const inputType=(name:string):Action=>name.endsWith('.tgz') ? 'install' : name.endsWith('.json') ? 'build' : 'test'

// A path component is significant. Do not strip directories, resolve
// symlinks or match on basename. Only a leading "./" is insignificant.
export function executionNames(text:string) {
  const names=new Set<string>()
  for (const m of text.matchAll(/(?:^|[^\p{L}\d_./\\-])(?:\.\/)?([\p{L}\d_./\\-]{1,195}\.(?:tgz|[cm]?js|json))(?![a-zA-Z\d_/\\-]|\.[a-zA-Z\d])/gu)) {
    // Chinese imperatives can touch an ASCII filename without a space.
    const path=m[1]!.replace(/^(?:请|先|再|把|将|重新|验证|验收|试用|改为|换成|替换为|改成|替换|测试|构建|安装|运行|执行|使用|检查|核对|对)+(?=[a-zA-Z\d_])/u,'')
    names.add(path.replace(/^\.\//,''))
  }
  return [...names]
}

/** Fold only authoritative owner operations. A quote, query, change of
 * permissions or a coordinator's cover cannot redirect a proof obligation. */
export function executionTargets(prior:readonly string[],words:string) {
  const current=new Set(prior)
  for (const clause of independentInstructions(words).replace(/^\s*>.*$|“[^”]*”|「[^」]*」|‘[^’]*’/gm,'').split(/[，,。；;！!\n]/)) {
    if (progressOnly(clause) || /如果|例如|举例|是否|[?？]|假如|不用改|不要换/.test(clause)) continue
    const names=executionNames(clause)
    if (!names.length) continue
    // Separate old and new operands before collecting names. An appended
    // question is a new clause and cannot undo an already explicit swap.
    const swap=/\b(?:replace|switch)\b(.+?)\b(?:with|to)\b(.+)/i.exec(clause)
    const change=/(?:改为|改用|换成|改成|替换为|换为|切换到|\binstead\s+of\b)/i.exec(clause)
    if (change || swap) {
      const sides=swap ? [swap[1]!,swap[2]!] : [clause.slice(0,change!.index),clause.slice(change!.index+change![0].length)]
      if (change && /instead\s+of/i.test(change[0])) sides.reverse()
      const [removed,incoming]=[executionNames(sides[0]!),executionNames(sides[1]!)]
      if (!incoming.length) continue
      for (const name of current) if (removed.length ? removed.includes(name) :
          incoming.some(n=>inputType(n)===inputType(name))) current.delete(name)
      for (const name of incoming) current.add(name)
    } else if (/取消|无需|不再|不必/.test(clause)) {
      for (const name of names) current.delete(name)
    } else {
      for (const name of names) current.add(name)
    }
  }
  return [...current]
}
