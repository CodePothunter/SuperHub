/**
 * Markdown 渲染：用 marked 只做解析，再逐个元素渲染成 React。
 *
 * 不把 HTML 字符串塞进页面——文档由幕僚写，内容可能来自网页：
 *   - 原始 HTML 当普通文字显示；
 *   - 链接只放行 http(s) 和 mailto。图片默认显示为链接或文字，文档阅读器可以渲染版本清单中的图片。
 *
 * 可批注：传入 `annotate` 时，每个顶层段落、列表的每一项、表格、代码块、引用都包一层可批注的块，
 * 块的 key 是它在文档里的位置（例如 `4`、`7.2`），批注据此对应回原文。
 *
 * 可装饰：传入 `decorate` 时，正文里的普通文字交给它换成节点（群聊里的 `@名字` 高亮）；链接、代码与引用里的文字原样显示。
 */
import { lexer, type Token, type Tokens } from 'marked'
import { Fragment, type ReactNode } from 'react'

const safeHref = (href: string) => /^(https?:|mailto:)/i.test(href.trim()) ? href.trim() : undefined

/** Replaces a run of plain body text (already unescaped) with nodes. */
export type Decorate = (text: string, key: string) => ReactNode

type RenderImage = (href: string, alt: string) => ReactNode
interface Rendering { decorate?: Decorate; image?: RenderImage; linked?: boolean }

function hasImage(tokens: readonly Token[]): boolean {
  return tokens.some(token => token.type === 'image' || 'tokens' in token && Array.isArray(token.tokens) && hasImage(token.tokens))
}

function inline(tokens: readonly Token[] | undefined, key = '', render?: Rendering): ReactNode[] {
  const decorate = render?.decorate
  const plain = (text: string, k: string) => <Fragment key={k}>{decorate ? decorate(text, k) : text}</Fragment>
  return (tokens ?? []).map((t, i) => {
    const k = `${key}${i}`
    switch (t.type) {
      case 'strong': return <strong key={k}>{inline((t as Tokens.Strong).tokens, `${k}.`, render)}</strong>
      case 'em': return <em key={k}>{inline((t as Tokens.Em).tokens, `${k}.`, render)}</em>
      case 'del': return <del key={k}>{inline((t as Tokens.Del).tokens, `${k}.`, render)}</del>
      case 'codespan': return <code key={k}>{(t as Tokens.Codespan).text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")}</code>
      case 'br': return <br key={k} />
      case 'link': {
        const link = t as Tokens.Link
        const href = render?.image && hasImage(link.tokens) ? undefined : safeHref(link.href)
        const children = inline(link.tokens, `${k}.`, {image:render?.image, linked:!!href})
        return href ? <a key={k} href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span key={k}>{children}</span>
      }
      case 'image': {
        const image = t as Tokens.Image
        const alt = unescape(image.text)
        const embedded = render?.image?.(image.href, alt)
        if (embedded != null) return <Fragment key={k}>{embedded}</Fragment>
        const href = !render?.linked && safeHref(image.href)
        const label = `［图：${alt || '无说明'}］`
        return href ? <a key={k} href={href} target="_blank" rel="noopener noreferrer">{label}</a> : <span key={k}>{label}</span>
      }
      case 'text': {
        const tt = t as Tokens.Text
        return tt.tokens?.length ? <Fragment key={k}>{inline(tt.tokens, `${k}.`, render)}</Fragment> : plain(unescape(tt.text), k)
      }
      case 'escape': return <Fragment key={k}>{(t as Tokens.Escape).text}</Fragment>
      case 'checkbox': return null
      default: return <Fragment key={k}>{unescape((t as { raw?: string }).raw ?? '')}</Fragment>
    }
  })
}

/** marked 会把 & < > 转义成实体，我们以文本方式渲染，需要还原。 */
const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')

/** 一个块或单元格中实际可读的文本。 */
export function plainOf(token: Token | Tokens.TableCell): string {
  type Node = { type?: string; tokens?: Node[]; items?: Node[]; header?: Node[]; rows?: Node[][]; text?: unknown; raw?: unknown }
  const walk = (t: Node): string => {
    if (Array.isArray(t.tokens) && t.tokens.length) return t.tokens.map(walk).join('')
    if (t.type === 'list') return (t.items ?? []).map(walk).join(' ')
    if (t.type === 'table') return [t.header ?? [], ...(t.rows ?? [])].map(r => r.map(walk).join(' | ')).join(' / ')
    if (t.type === 'space' || t.type === 'hr' || t.type === 'checkbox') return ''
    return unescape(String(t.text ?? t.raw ?? ''))
  }
  return walk(token as unknown as Node).replace(/\s+/g, ' ').trim()
}

export interface Annotate {
  /** 包住一个可批注的块。 */
  wrap(key: string, quote: string, node: ReactNode, inline?: boolean, raw?: string): ReactNode
}

function block(t: Token, key: string, a?: Annotate, render?: Rendering): ReactNode {
  const wrap = (node: ReactNode, quote = plainOf(t)) => a ? a.wrap(key, quote, node, false, t.raw) : <Fragment key={key}>{node}</Fragment>
  switch (t.type) {
    case 'space': return null
    case 'checkbox': return null // 任务列表的勾选框由列表项自己画（marked 18 把它作为单独的块）
    case 'heading': {
      const h = t as Tokens.Heading
      const Tag = (`h${Math.min(6, Math.max(1, h.depth))}`) as 'h1'
      return wrap(<Tag>{inline(h.tokens, '', render)}</Tag>)
    }
    case 'paragraph': return wrap(<p>{inline((t as Tokens.Paragraph).tokens, '', render)}</p>)
    case 'text': {
      const tt = t as Tokens.Text
      return wrap(<p>{tt.tokens?.length ? inline(tt.tokens, '', render) : render?.decorate ? render.decorate(unescape(tt.text), key) : unescape(tt.text)}</p>)
    }
    case 'hr': return <hr key={key} />
    case 'code': return wrap(<pre className="md-code"><code>{(t as Tokens.Code).text}</code></pre>)
    case 'html': return wrap(<p className="md-raw">{(t as Tokens.HTML).text}</p>)
    case 'blockquote': return wrap(<blockquote>{blocks((t as Tokens.Blockquote).tokens, undefined, '', render?.image ? {image:render.image} : undefined)}</blockquote>)
    case 'table': {
      const tb = t as Tokens.Table
      const align = (i: number) => tb.align[i] ?? undefined
      const comparison = tb.header.length === 3 && [1, 2].every(column => tb.rows.some(row => {
        const cell = row[column]
        return cell !== undefined && plainOf(cell).length >= 24
      }))
      return wrap(<div className="md-table" data-comparison={comparison || undefined}><table>
        <thead><tr>{tb.header.map((c, i) => <th key={i} style={align(i) ? { textAlign: align(i)! } : undefined}>{inline(c.tokens, '', render)}</th>)}</tr></thead>
        <tbody>{tb.rows.map((r, j) => <tr key={j}>{r.map((c, i) => <td key={i} style={align(i) ? { textAlign: align(i)! } : undefined}>{inline(c.tokens, '', render)}</td>)}</tr>)}</tbody>
      </table></div>)
    }
    case 'list': {
      const l = t as Tokens.List
      const items = l.items.map((item, i) => {
        const body = <>
          {item.task && <span className={`md-check ${item.checked ? 'on' : ''}`} aria-label={item.checked ? '已完成' : '未完成'} />}
          {item.tokens.map((x, j) => x.type === 'text' ? <Fragment key={j}>{inline((x as Tokens.Text).tokens ?? [], `${j}.`, render)}</Fragment> : block(x, `${key}.${i}.${j}`, undefined, render))}
        </>
        const li = <li key={i} className={item.task ? 'task' : undefined}>{a ? a.wrap(`${key}.${i}`, plainOf(item as unknown as Token), body, true, item.raw) : body}</li>
        return li
      })
      return l.ordered ? <ol key={key} start={typeof l.start === 'number' ? l.start : undefined}>{items}</ol> : <ul key={key}>{items}</ul>
    }
    default: return wrap(<p>{unescape((t as { raw?: string }).raw ?? '')}</p>)
  }
}

function blocks(tokens: readonly Token[], a?: Annotate, prefix = '', render?: Rendering): ReactNode[] {
  return tokens.map((t, i) => block(t, `${prefix}${i}`, a, render))
}

export function Markdown({ text, annotate, decorate, image, className }: {
  text: string; annotate?: Annotate; decorate?: Decorate; image?: RenderImage; className?: string
}) {
  let tokens: Token[]
  try { tokens = lexer(text) } catch { return <pre className={`md ${className ?? ''}`}>{text}</pre> }
  return <div className={`md ${className ?? ''}`}>{blocks(tokens, annotate, '', {decorate, image})}</div>
}
