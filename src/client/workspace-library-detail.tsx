import { useState, type ReactNode } from 'react'
import { Markdown } from './markdown.tsx'
import type { Scoped } from './superhub-api.ts'
import { useV2Write } from './workspace-v2-api.ts'
import { Issue, V2Dialog, V2Icon } from './workspace-v2-elements.tsx'

const style = `
.wv2 article.v2-library-detail {
  width:100%; max-width:820px; min-width:0; margin:clamp(12px,3cqw,36px) auto 64px;
}
.wv2 .v2-library-detail-back { color:var(--v-muted); }
.wv2 .v2-library-detail-back:hover { color:var(--v-ink); }
.wv2 .v2-library-detail-header { margin:16px 0 24px; overflow-wrap:anywhere; }
.wv2 .v2-library-detail-header h1 {
  font:700 clamp(27px,4cqw,40px)/1.25 var(--v-font); letter-spacing:-.04em; text-wrap:pretty;
}
.wv2 .v2-library-detail-meta { display:grid; gap:3px; margin-top:13px; color:var(--v-muted); font-size:14px; line-height:1.55; }
.wv2 .v2-library-detail-meta time { font-variant-numeric:tabular-nums; }
.wv2 .v2-library-detail-header .v2-output-tags { margin:13px 0 0; }
.wv2 .v2-library-detail-actions { display:flex; align-items:center; flex-wrap:wrap; gap:4px 10px; margin-top:16px; }
.wv2 .v2-library-detail-actions .v2-link { min-height:40px; padding-inline:8px; border-radius:8px; }
.wv2 .v2-library-detail-actions .v2-link:hover { background:var(--v-tint); }
.wv2 .v2-library-detail-note { margin-bottom:14px; }
.wv2 .v2-library-detail .v2-history-link { justify-content:flex-start; }
.wv2 .v2-card.v2-library-copy {
  padding:clamp(18px,4cqw,42px); margin-bottom:24px; border-color:var(--v-soft); border-radius:15px;
}
.wv2 .v2-library-copy .v2-library-prose { margin:0; }
.wv2 .v2-library-copy .v2-library-prose>:first-child { margin-top:0; }
.wv2 .v2-library-copy .v2-library-prose > :last-child { margin-bottom:0; }
.wv2 .v2-library-copy .v2-library-prose blockquote { margin-inline:0; }
.wv2 .v2-library-copy .v2-library-prose .md-table :is(th,td) { min-width:6em; overflow-wrap:anywhere; }
.wv2 .v2-library-copy .v2-library-prose pre { white-space:pre; overflow-wrap:normal; }
.wv2 .v2-library-copy pre.v2-library-prose { white-space:pre-wrap; overflow-wrap:anywhere; }
.wv2 .v2-library-copy .v2-library-prose img { max-width:100%; height:auto; }
.wv2 button.v2-library-file {
  display:flex; align-items:center; gap:12px; width:100%; padding:14px;
  min-height:64px; border:1px solid var(--v-line); border-radius:12px;
  background:var(--v-surface); color:var(--v-ink); font-size:15px; font-weight:600; text-align:left;
}
.wv2 button.v2-library-file:hover { background:var(--v-tint); }
.wv2 .v2-library-file-glyph {
  display:grid; place-items:center; flex:none; width:36px; height:36px;
  border-radius:8px; background:var(--v-leaf); color:var(--v-green);
}
.wv2 .v2-library-file>.v2-icon:last-child { margin-inline-start:auto; color:var(--v-muted); }
.wv2 .v2-library-delete-summary { margin-bottom:16px; overflow-wrap:anywhere; }
.wv2 .v2-dialog .v2-library-confirm:enabled { background:var(--v-alert); border-color:var(--v-alert); color:var(--v-paper); }
@container (max-width:640px) {
  .wv2 article.v2-library-detail { margin-bottom:38px; }
  .wv2 .v2-library-detail-header { margin:12px 0 18px; }
  .wv2 .v2-library-detail-meta { margin-top:10px; font-size:13px; }
  .wv2 .v2-library-detail-actions { gap:2px 7px; margin-top:12px; }
  .wv2 .v2-library-detail :is(.v2-library-detail-back,.v2-library-detail-actions button),
  .wv2 .v2-dialog .v2-library-delete-actions button { min-height:44px; }
  .wv2 .v2-card.v2-library-copy { padding:16px; }
}
`

export function LibraryDetail({ title, metadata, tags, actions, back, children }: {
  title?: string; metadata?: ReactNode; tags?: ReactNode; actions?: ReactNode; back: () => void; children: ReactNode
}) {
  return <article className="v2-history v2-library-detail" aria-label="资料详情">
    <style>{style}</style>
    <button type="button" className="v2-link v2-library-detail-back" onClick={back}><V2Icon name="back"/>返回资料列表</button>
    <header className="v2-library-detail-header">
      <h1 data-page-title tabIndex={-1}>{title ?? '资料详情'}</h1>
      {metadata && <div className="v2-library-detail-meta">{metadata}</div>}
      {tags}
      {actions && <div className="v2-library-detail-actions" role="group" aria-label="资料操作">{actions}</div>}
    </header>
    {children}
  </article>
}

export function LibraryProse({ text }: { text: string }) {
  return <div className="v2-card v2-library-copy"><Markdown className="v2-markdown v2-library-prose" text={text}/></div>
}

const isDeleteReceipt = (value: Scoped): value is Scoped & {ok:true} => (value as Scoped & {ok?:unknown}).ok === true

export function DeleteLibraryItem({ path, title, description, done }: {
  path: string; title: string; description: string; done: () => void
}) {
  const [confirming,setConfirming] = useState(false)
  const write = useV2Write(isDeleteReceipt)
  const close = () => { if (!write.busy) setConfirming(false) }
  return <>
    <button type="button" className="v2-link v2-delete-target" onClick={() => setConfirming(true)}>删除资料</button>
    {confirming && <V2Dialog title="删除资料" close={close}>
      <p className="v2-library-delete-summary">删除「<strong>{title}</strong>」？{description}</p>
      <Issue text={write.error}/>
      <div className="v2-actions v2-library-delete-actions">
        <button type="button" className="v2-button" disabled={write.busy} onClick={close}>取消</button>
        <button type="button" className="v2-button primary v2-library-confirm" disabled={write.busy} onClick={async () => {
          if (await write.post(path + '/delete',{})) {
            setConfirming(false)
            done()
          }
        }}>{write.busy ? '正在删除…' : '确认删除'}</button>
      </div>
    </V2Dialog>}
  </>
}
