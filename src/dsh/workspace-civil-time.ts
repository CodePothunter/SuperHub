/** An owner's deadline is a civil time in a specific zone. A gap or fold has
 * no unique UTC equivalent and must not silently acquire the host's offset. */
export function civilTime(date:string,hour:number,minute:number,timeZone:string):string|undefined {
  if (!timeZone || !/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isInteger(hour) || !Number.isInteger(minute)
      || hour < 0 || hour > 23 || minute < 0 || minute > 59) return
  const midnight = Date.parse(date + 'T00:00:00Z')
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0,10) !== date) return
  const wall = midnight + (hour*60 + minute)*60_000
  let clock:Intl.DateTimeFormat
  try {
    clock = new Intl.DateTimeFormat('en-CA',{timeZone,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',
      hour:'2-digit',minute:'2-digit',second:'2-digit'})
  } catch { return }
  const local = (instant:number) => {
    const p = Object.fromEntries(clock.formatToParts(instant).map(({type,value})=>[type,value]))
    return Date.parse(p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute+':'+p.second+'Z')
  }
  const candidates = new Set<number>()
  // Probe offsets on both sides of a possible clock change. Round-trip
  // the candidates rather than assuming transitions are one hour long.
  for (const hours of [-36,-12,0,12,36]) {
    const probe = wall + hours*3600_000
    const instant = wall - (local(probe)-probe)
    if (local(instant) === wall) candidates.add(instant)
  }
  if (candidates.size === 1) return new Date([...candidates][0]!).toISOString()
}

function numeral(value:string) {
  const digit = (part:string)=>'零一二三四五六七八九'.indexOf(part)
  const [tens,ones] = value.replace(/两/g,'二').replace(/〇/g,'零').split('十')
  return /^\d+$/.test(value) ? Number(value) : ones === undefined ? digit(tens!) : (digit(tens!) || 1)*10 + digit(ones)
}

/** One explicit clock reading. Do not guess a timezone, date or repeated hour. */
export function localClock(text:string):{hour:number;minute:number}|undefined {
  const input = text.normalize('NFKC')
  const matches = [...input.matchAll(/(凌晨|早上|上午|中午|下午|傍晚|晚上)?\s*(?<!\d)([01]?\d|2[0-3]|[一二两]?十[一二三四五六七八九]?|[零一二两三四五六七八九])(?:点(?!\d*\s*%)(半|[0-5]?\d分?|[一二三四五]?十[一二三四五六七八九]?分|[零一二两三四五六七八九]分)?|:([0-5]\d))(?![\d:])/g)]
  if (matches.length !== 1) return
  const [,half,number,zh,en] = matches[0]!
  let hour = numeral(number!)
  const minute = zh === '半' ? 30 : numeral((zh ?? en ?? '0').replace(/分$/,''))
  if (hour > 23 || minute > 59 || half && (hour > 12 || hour === 0)) return
  if (half === '下午' || half === '傍晚' || half === '晚上' || half === '中午' && hour < 11) hour = hour % 12 + 12
  else if (half && half !== '中午' && hour === 12) hour = 0
  return {hour,minute}
}
