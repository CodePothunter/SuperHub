import {slotKey} from './clock.ts'

/** Only external interruptions are rate-limited. The live decision list is independent. */
export interface ReminderPolicy {
  quietFrom:string
  quietUntil:string
  digestMinutes:number
  dailyLimit:number | null
  urgentDuringQuiet:boolean
}
export const defaultReminders:ReminderPolicy={
  quietFrom:'22:30',quietUntil:'08:00',digestMinutes:0,dailyLimit:null,urgentDuringQuiet:false,
}
export const digestChoices=[0,30,120,360] as const
export function validReminders(value:unknown):value is ReminderPolicy {
  if (!value || typeof value!=='object' || Array.isArray(value)) return false
  const policy=value as Partial<ReminderPolicy>
  return Object.keys(value).every(key=>Object.hasOwn(defaultReminders,key)) &&
    [policy.quietFrom,policy.quietUntil].every(time=>typeof time==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) &&
    digestChoices.some(minutes=>minutes===policy.digestMinutes) &&
    (policy.dailyLimit===null || typeof policy.dailyLimit==='number' && Number.isSafeInteger(policy.dailyLimit) &&
      policy.dailyLimit>=0 && policy.dailyLimit<=100) && typeof policy.urgentDuringQuiet==='boolean'
}

export type ReminderClock = {now:Date;timeZone:string;policy:ReminderPolicy}

/** Count successful non-urgent pushes in today's civil day. Recompute from instants
 * when the owner travels. Quiet hours may cross midnight, or be switched off. */
export function reminderWindow({now,timeZone,policy}:ReminderClock, history:readonly number[]) {
  const local=slotKey(now,timeZone)
  const time=local.slice(11)
  const {quietFrom:start,quietUntil:end,dailyLimit}=policy
  const quiet=start<end ? start<=time && time<end : start>end && (time>=start || time<end)
  const elapsed=policy.digestMinutes*60_000
  const today=local.slice(0,10)
  const count=dailyLimit===null ? 0 : history.filter(at=>slotKey(new Date(at),timeZone).slice(0,10)===today).length
  const latest=history.reduce((last,at)=>Math.max(last,at),0)
  return {
    urgent:!quiet || policy.urgentDuringQuiet,
    ordinary:!quiet && (dailyLimit===null || count<dailyLimit) && (!elapsed || +now-latest>=elapsed),
    // The oldest queued item starts a digest interval. Later items may join it.
    ready:(first:string)=>!elapsed || +now-Date.parse(first)>=elapsed,
  }
}

/** Approval details are for the live owner card only. Persist and retry a
 * deterministic reminder built entirely from the request type and expiry. */
export function approvalReminder(key:string,expiresAt?:string) {
  if (!/^(?:workspace-)?approval:/.test(key)) return
  const instant = Date.parse(expiresAt ?? '')
  const until = Number.isFinite(instant) ? new Date(instant).toISOString().slice(0,16).replace('T',' ')+' UTC 前' : ''
  return '命令待审批。'+until+'未批准将失效，命令不会执行。'+
    (key.startsWith('workspace-') ? '请在 SuperHub 首页核对操作。' : '请在电脑上的 DSH 核对操作。')
}
