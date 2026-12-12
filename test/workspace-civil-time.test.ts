import {expect,it} from 'vitest'
import {civilTime,localClock} from '../src/dsh/workspace-civil-time.ts'

it('resolves calendar dates using the recorded zone rather than the process locale',()=>{
  expect(civilTime('2026-12-11',15,0,'Asia/Shanghai')).toBe('2026-12-11T07:00:00.000Z')
  expect(civilTime('2026-12-11',0,15,'Asia/Kathmandu')).toBe('2026-12-10T18:30:00.000Z')
  expect(civilTime('2026-02-29',15,0,'UTC')).toBeUndefined()
  for (const zone of ['','nonexistent/unknown']) expect(civilTime('2026-12-11',15,0,zone)).toBeUndefined()
})

it('rejects nonexistent or repeated wall time, including half-hour DST',()=>{
  expect(civilTime('2026-03-08',2,30,'America/New_York')).toBeUndefined()
  expect(civilTime('2026-11-01',1,30,'America/New_York')).toBeUndefined()
  expect(civilTime('2026-04-05',1,45,'Australia/Lord_Howe')).toBeUndefined()
  expect(civilTime('2026-11-01',2,30,'America/New_York')).toBe('2026-11-01T07:30:00.000Z')
})

it('reads one explicit clock in the promised date sentence',()=>{
  expect(localClock('周五下午三点前')).toEqual({hour:15,minute:0})
  expect(localClock('周五下午五点半')).toEqual({hour:17,minute:30})
  expect(localClock('预计上午十点二十五分')).toEqual({hour:10,minute:25})
  expect(localClock('明天 15:45')).toEqual({hour:15,minute:45})
  for (const text of ['周五','今天25:30','三点或五点','周五 15:66']) expect(localClock(text)).toBeUndefined()
})
