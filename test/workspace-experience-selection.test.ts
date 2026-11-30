import { describe, expect, it } from 'vitest'
import { relevantExperience, type ExperienceEntry } from '../src/core/workspace-experience.ts'

const entry = (id: string, text: string, tags: Partial<Pick<ExperienceEntry, 'domains' | 'taskTypes' | 'situation'>> = {}): ExperienceEntry =>
  ({id, version: 1, text, ...tags})

// 取自线上：六爻引擎入口的时间参数约束，边界写明不推广至其他排盘引擎。
const liuyao = entry('liuyao', '时间必须显式带 UTC 偏移，仅支持整分钟；夏令时等由调用方提供该时刻实际偏移。', {
  situation: '使用项目六爻排盘入口提供起卦时间时', domains: ['六爻排盘'], taskTypes: ['接口调用'],
})
const bazi = entry('bazi', '把自然月报告和八字节气流月分开标注，月表先列节气交界和盘面依据。', {domains: ['八字', '合参']})
const minutes = entry('minutes', '把对测记录中的可观察结果、判断和产品构想分别标注。', {situation: '整理内部产品对测或沟通纪要', domains: ['产品对测']})
const untagged = entry('owner', '格式长得像 1994 年 11 月 7 日 11:48 的默认为公历；几月初几这种才是农历。', {situation: '确定时间的时候'})

const pick = (task: string, entries = [liuyao, bazi, minutes, untagged]) => relevantExperience(entries, {task}).map(item => item.id)

describe('经验召回遵守条目声明的适用范围', () => {
  it('声明了领域的条目不再凭一个词重合送进别的领域', () => {
    expect(pick('2026年12月入职命理合参，紫微部分：核对出生时间与真太阳时')).not.toContain('liuyao')
    expect(pick('排盘并交付陈钧桐自2026年12月至2027年12月的逐月运势解析')).not.toContain('liuyao')
  })

  it('任务提到标签或标签中的大部分词时送达', () => {
    expect(pick('用项目六爻排盘入口按指定时间起卦')).toContain('liuyao')
    expect(pick('六爻占问：调用引擎排盘，起卦时间取当前时刻')).toContain('liuyao')
    expect(pick('Vicky 三盘合参逐月运势，八字部分按节气分月')).toContain('bazi')
  })

  it('没提到标签但内容明显相关时仍送达', () => {
    expect(pick('整理少晨沟通与方舟评测纪要')).toContain('minutes')
  })

  it('查询自带标签时只按标签匹配', () => {
    expect(relevantExperience([liuyao], {task: '核对时间', taskTypes: ['接口调用']}).map(item => item.id)).toEqual(['liuyao'])
    expect(relevantExperience([liuyao], {task: '核对时间', domains: ['紫微排盘']})).toEqual([])
    expect(relevantExperience([liuyao], {task: '六爻排盘入口的起卦时间参数', domains: ['软件工程']})).toEqual([liuyao])
  })

  it('没有标签的条目仍按内容重合选取', () => {
    expect(pick('确定出生时间，用户写的是 1994 年 11 月 7 日')).toContain('owner')
    expect(pick('编排行政日历')).toEqual([])
  })
})
