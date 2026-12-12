/** A structural prefix consumes source characters, never characters in a
 * normalized copy. In particular a period inside a version is not a marker. */
const ordinal = /^(?:[0-9０-９]{1,3}[.．][ \t]+|(?:[0-9０-９]{1,3}|[一二三四五六七八九十百]{1,4})[、)）][ \t]*|[(（](?:[0-9０-９]{1,3}|[一二三四五六七八九十百]{1,4})[)）][ \t]*)/
const bullet = /^[-+*•][ \t]+/
const heading = /^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/
const label = /^(?:\*\*([^*\n。！？！；;]+)\*\*|([^:：。]{1,60})[:：])$/

export const historicalHeading = /^(?:上(?:一)?(?:期|周|月|次|轮|季度|年度)|历史(?:数据|记录|结果|指标|统计|时期)|修订前|旧稿|原值|旧值|previous\b|prior period\b|last (?:period|month|week|quarter|year)\b|historical (?:data|results?|records?)\b)/i
const period = /^(?:(?:上(?:一)?|本)(?:期|周|月|次|轮|季度|年度)|当前|现期|历史|旧值|原值|修订前)(?:数据|结果|指标|记录|统计)?$|^(?:previous|prior|current|historical|last) (?:period|month|week|quarter|year|results?|data)$/i

export function historicalLabel(text:string) {
  const colon=/^([^:：]{1,60})[:：]/.exec(text)
  if (!colon) return false
  const label=name(colon[1]!)
  return period.test(label) && historicalHeading.test(label)
}

function name(text:string) {
  return text.normalize('NFKC').replace(/\*\*|__|[\u200b\u2060\ufeff]/g,'').trim()
    .replace(ordinal,'').replace(/:$/,'').trim()
}

function indentation(line:string) {
  const spaces = /^[ \t]*/.exec(line)![0]
  return {length:spaces.length,columns:spaces.replace(/\t/g,'    ').length}
}

// Levels 1–6 are headings and 7 is an unnumbered label. List ancestry
// depends on indentation, independently of bullet choice or ordinal value.
const listLevel=8
export interface Heading {depth:number;name:string}

export function layout(line:string,following:string) {
  const indent=indentation(line)
  const raw=line.slice(indent.length).trimEnd()
  const marker=(bullet.exec(raw) ?? ordinal.exec(raw))?.[0] ?? ''
  const content=raw.slice(marker.length)
  const level=listLevel+indent.columns
  const underline=/^\n {0,3}(=+|-+)[ \t]*\r?(?:\n|$)/.exec(following)
  const atx=heading.exec(content)
  const bold=label.exec(content)
  const title=name(atx?.[2] ?? bold?.[1] ?? bold?.[2] ?? content)
  let depth:number|undefined
  if (marker) {
    const next=/^(?:\n[ \t]*\r?)*\n([ \t]*)\S/.exec(following)
    const parent=next && indentation(next[1]!).columns > indent.columns
    // A complete assertion can have a nested qualification. It must remain
    // a claim, even if the next line happens to be more deeply indented.
    if (atx || bold || !/[。！？!?；;.]$/.test(content) &&
      (parent || period.test(title))) depth=level
  } else if (underline && content) depth=underline[1]!.startsWith('=') ? 1 : 2
  else if (atx) depth=atx[1]!.length
  else if (bold || period.test(title)) depth=indent.columns ? level : 7
  const headingRow=depth && title ? {depth,name:title} : undefined
  return {heading:headingRow,underline:underline?.[0].length ?? 0,
    // A nested item ends at the next item at that level or a dedent.
    closeAt:depth ?? (marker ? level : level+1),
    start:indent.length+marker.length,content}
}
