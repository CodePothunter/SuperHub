import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROFILE_IMPORT_ROOT, type ProfileImportDetail, type ProfileImportItem } from '../src/core/profile-import.ts'
import type { Scoped } from '../src/client/superhub-api.ts'
import * as api from '../src/client/workspace-v2-api.ts'
import { WorkspaceProfileImports } from '../src/client/workspace-profile-import.tsx'

const id = 'profile-' + 'a'.repeat(64)
const original = '<img src="https://example.invalid/pixel"> 我可能偏好日报。 [推断]'
const inferred: ProfileImportItem = {
  id:'item-' + 'b'.repeat(32), version:1, category:'preferences', text:'我可能偏好日报。',
  quote:original, sourceType:'inference', confidential:false, status:'pending',
  targets:[{id:'new',label:'关于我 · 偏好 · 新增条目',version:0}],
}

function show(items: ProfileImportItem[], responseId = id, status: ProfileImportDetail['record']['status'] = 'review') {
  const response: ProfileImportDetail = {scope:'brain',record:{
    id:responseId, source:'Claude', at:'2026-11-23T08:00:00Z', status,
    pending:items.filter(item => item.status === 'pending').length, total:items.length, text:original, items,
  }}
  const list = {scope:'brain', imports:[]}
  const responses: Record<string, Scoped> = {[PROFILE_IMPORT_ROOT]:list,[PROFILE_IMPORT_ROOT + '/' + id]:response}
  vi.spyOn(api,'useV2Read').mockImplementation((path, valid) => {
    const value = path && responses[path]
    return {data:path && value && valid(value,path) ? value : undefined, error:undefined, refresh:async () => {}}
  })
  return renderToStaticMarkup(<WorkspaceProfileImports selected={id} open={vi.fn()}/>)
}

afterEach(() => vi.restoreAllMocks())

describe('个人资料核对页', () => {
  it('renders exact source text without embedding markup and asks the owner to clarify inferences', () => {
    const html = show([inferred])
    expect(html).toContain('待核实')
    expect(html).toContain('核实并编辑')
    expect(html).not.toContain('>采纳</button>')
    expect(html).toContain('&lt;img')
    expect(html).not.toContain('<img')
  })

  it('requires a destination choice and distinguishes multiple replacement targets by their current text', () => {
    const label = '关于我 · 偏好 · 替换条目'
    const html = show([{...inferred,sourceType:'memory',targets:[
      {id:'one', label, version:'1'.repeat(64), current:'上午安静工作'},
      {id:'two', label, version:'1'.repeat(64), current:inferred.text, match:true},
    ]}])
    expect(html).toContain('选择目标资料')
    expect(html).toContain(label + ' · 上午安静工作')
    expect(html).toContain(label + ' · 我可能偏好日报。 · 已记录')
    expect(html).toMatch(/<button[^>]+disabled=""[^>]*>采纳<\/button>/)
  })

  it('does not render private details returned for a different import', () => {
    expect(show([inferred], 'profile-' + 'c'.repeat(64))).not.toContain(inferred.text)
  })

  const oldParagraph = '我跑步时会记录当天的感受。'
  const newParagraph = '我跑步时会记录当天的感受。这周训练后腿部偶有酸痛。'
  const revised: ProfileImportItem = {...inferred, sourceType:'connector', text:newParagraph, quote:'慢跑后腿有些酸。',
    targets:[{id:'running', label:'关于我 · 身体健康', version:'1'.repeat(64), current:oldParagraph}],
    proposal:{kind:'revise', targetId:'running', label:'关于我 · 身体健康', before:oldParagraph,
      evidence:['慢跑后腿有些酸。','周末的训练后也是这样。']}}

  it('previews the complete rewrite at its bound location and keeps the source sentences separate', () => {
    const html = show([revised])
    expect(html).toContain('<h3 class="v2-profile-heading">关于我 · 身体健康</h3>')
    expect(html).toContain('改写段落')
    const comparison = html.match(/<dl class="v2-profile-compare">([\s\S]+?)<\/dl>/)?.[1]
    expect(comparison).toContain(oldParagraph)
    expect(comparison).toContain(newParagraph)
    expect(comparison).not.toContain(revised.quote)
    for (const quote of revised.proposal!.evidence!) {
      expect(html.split('<blockquote class="v2-profile-quote">' + quote + '</blockquote>')).toHaveLength(2)
    }
    expect(html).toMatch(/<button type="button" class="v2-button primary">采纳<\/button>/)
  })

  it('keeps equivalent facts out of the review queue and provides no action to add the same fact again', () => {
    const covered: ProfileImportItem = {...revised, id:'item-' + 'c'.repeat(32), status:'covered',
      proposal:{kind:'covered', targetId:'paid', label:'人物 · 阿禾', before:'12 月 2 日已结清借款。'},
      quote:'那天我把借款还给她了。', text:'本月二号偿还借款。', targets:[]}
    const html = show([revised,covered])
    const queue = html.match(/<section aria-label="核对条目">([\s\S]+?)<\/section>/)?.[1]
    const history = html.match(/<section aria-label="资料中已有">([\s\S]+?)<\/section>/)?.[1]
    expect(html).toContain('1 条待核对')
    expect(queue).toContain(newParagraph)
    expect(queue).not.toContain(covered.quote)
    expect(history).toContain(covered.proposal!.before)
    expect(history).toContain(covered.quote)
    expect(history).not.toContain('<button')
  })

  it('offers a new theme without presenting other material in that section as a replacement', () => {
    const text = '周六走完了溪边步道。'
    const html = show([{...revised, text,
      proposal:{kind:'add', targetId:'outing', label:'关于我 · 出行经历'},
      targets:[{id:'outing',label:'关于我 · 出行经历',version:'1'.repeat(64),current:'上月乘渡轮去了小镇。'}]}])
    expect(html).toContain('关于我 · 出行经历')
    expect(html).toContain('拟新增')
    expect(html).toContain(text)
    expect(html).not.toContain('上月乘渡轮去了小镇。')
  })

  it('names both sections when the revision moves a paragraph', () => {
    const html = show([{...revised,proposal:{...revised.proposal!,sourceLabel:'关于我 · 当前阶段',sourceHeading:'当前阶段'}}])
    expect(html).toContain('现有资料 · 关于我 · 当前阶段')
    expect(html).toContain('<h3 class="v2-profile-heading">关于我 · 身体健康</h3>')
    expect(html).toContain('改写后')
  })

  it('requires a fresh proposal after the target changes and can replan undecided legacy imports', () => {
    const html = show([{...revised,proposal:{...revised.proposal!,stale:true},
      targets:[{...revised.targets[0]!,current:'我改成每周散步。'}]}])
    expect(html).toContain('我改成每周散步。')
    expect(html).toContain('目标资料已经更新')
    expect(html).toMatch(/<button[^>]+disabled=""[^>]*>采纳<\/button>/)
    expect(html).toContain('重新整理待核对项')
    expect(show([inferred])).toContain('重新整理待核对项')
  })

  it('opens an editor for ambiguous sources and keeps earlier decisions available without replaying them', () => {
    const reviewed: ProfileImportItem = {...revised, id:'item-' + 'd'.repeat(32), status:'saved',
      saved:{targetId:'running', label:'关于我 · 身体健康', text:'上周定稿的段落。'}}
    const clarification: ProfileImportItem = {...revised, proposal:{kind:'clarify'}, targets:[]}
    const html = show([clarification,reviewed])
    expect(html).toContain('待核实')
    expect(html).toContain('目标位置待核实')
    expect(html).not.toContain('>采纳</button>')
    expect(html).toContain('已处理的条目（1）')
    expect(html).toContain(reviewed.saved!.text)
    expect(show([reviewed], id, 'processed')).not.toContain('重新整理待核对项')
  })
})
