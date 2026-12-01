export const WORKSPACE_DOCUMENT_STYLE = `
.wv2 .v2-document-stage,.wv2 .v2-document-origin { display:flex; flex-direction:column; flex:1; min-width:0; min-height:0; }
.wv2 .v2-document-stage[data-compare=true] {
  display:grid; grid-template-columns:minmax(325px, .44fr) minmax(0, 1fr); grid-template-rows:minmax(0,1fr);
}
.wv2 .v2-document-stage[data-compare=true]>.v2-document-pane { grid-column:2; grid-row:1; }
.wv2 .v2-document-origin[data-comparing] {
  grid-column:1; grid-row:1; overflow:hidden; border-inline-end:1px solid var(--v-line); background:var(--v-surface);
}
.wv2 .v2-document-origin[data-comparing]>.v2-page>.v2-bound { width:100%; }
.wv2 .v2-document-origin[data-comparing] :is(.v2-hero,.v2-subnav,.v2-archived-banner,.v2-talk-board>.v2-directory,
  .v2-order-page>.v2-link,.v2-order-info,.v2-order-fold,.v2-result-alert,.v2-conversation-back) { display:none; }
.wv2 .v2-document-origin[data-comparing] :is(.v2-talk-board,.v2-order-layout) { display:block; margin:0; }
.wv2 .v2-document-origin[data-comparing] :is(.v2-order-page,.v2-page) { margin:0; }
.wv2 .v2-document-origin[data-comparing] .v2-reader { border:0; border-radius:0; }
.wv2 .v2-dialog[data-presentation=inline] {
  position:static; flex:1; min-height:0; width:100%; height:auto; margin:0; border:0; border-radius:0; box-shadow:none;
}
.wv2 .v2-document-pane {
  display:flex; flex-direction:column; min-height:0; min-width:0; flex:1; overflow:hidden;
  background:var(--v-paper); color:var(--v-ink); overscroll-behavior:contain;
}
.wv2 .v2-document-content { flex:1; min-height:0; overflow:auto; scrollbar-gutter:stable; overscroll-behavior:contain; }
.wv2 .v2-document-content:focus-visible { outline-offset:-3px; }
.wv2 .v2-document-toolbar {
  flex:none; background:var(--v-paper); border-bottom:1px solid var(--v-line);
}
.wv2 .v2-document-toolbar>div {
  margin-inline:24px; padding-block:8px;
  display:flex; align-items:center; justify-content:space-between; gap:10px;
}
.wv2 .v2-document-back { display:inline-flex; align-items:center; gap:7px; flex:none; min-height:44px; white-space:nowrap; }
.wv2 .v2-document-tools { display:flex; align-items:center; gap:10px 16px; flex-wrap:wrap; min-width:0; justify-content:flex-end; }
.wv2 .v2-document-tools label { display:flex; align-items:center; gap:7px; font-size:13px; min-width:0; }
.wv2 .v2-document-tools select { min-width:0; max-width:min(42cqw,280px); }
.wv2 .v2-document-tools [aria-pressed=true] { background:var(--v-leaf); color:var(--v-green); }
.wv2 .v2-document-article { width:min(calc(100% - 56px),1060px); margin-inline:auto; padding:38px 0 84px; overflow-wrap:anywhere; }
.wv2 .v2-document-article>:not(.v2-markdown,.v2-document-html),
.wv2 .v2-document-article>.v2-markdown>:not(.md-table):not(:has(.v2-document-image)) { max-width:720px; margin-inline:auto; }
.wv2 .v2-document-pane[data-wide=true] .v2-document-article { width:calc(100% - 48px); padding-block:24px; }
.wv2 .v2-document-pane[data-wide=true] .v2-document-article>*,
.wv2 .v2-document-pane[data-wide=true] .v2-document-article>.v2-markdown>* { max-width:none; }
.wv2 .v2-document-article [data-document-title] { margin-block:0 17px; font:680 clamp(28px,3cqw,40px)/1.3 var(--v-font); letter-spacing:-.04em; }
.wv2 .v2-document-article .v2-document-meta { margin-bottom:6px; color:var(--v-muted); font-size:14px; }
.wv2 .v2-document-article .v2-document-actions { margin-bottom:14px; }
.wv2 .v2-document-article>.v2-markdown { font-size:16px; line-height:1.82; }
.wv2 .v2-document-article>.v2-markdown>* { margin-block:0 1em; }
.wv2 .v2-document-article>.v2-markdown :is(h1,h2,h3,h4) { margin-block:1.3em .6em; line-height:1.35; letter-spacing:-.025em; }
.wv2 .v2-document-article>.v2-markdown h1 { font-size:1.75em; }
.wv2 .v2-document-article>.v2-markdown h2 { font-size:1.45em; }
.wv2 .v2-document-article>.v2-markdown h3 { font-size:1.2em; }
.wv2 .v2-document-article .md-table { border:1px solid var(--v-soft); border-radius:8px; }
.wv2 .v2-document-article .md-table table { width:100%; border-collapse:collapse; }
.wv2 .v2-document-article .md-table :is(th,td) { text-align:left; padding:8px 13px; border-bottom:1px solid var(--v-soft); overflow-wrap:normal; }
.wv2 .v2-document-article .md-table thead { background:var(--v-tint); }
.wv2 .v2-document-article .md-code { padding:12px 16px; border:1px solid var(--v-soft); border-radius:8px; background:var(--v-tint); }
.wv2 .v2-document-article blockquote { padding-inline-start:14px; border-inline-start:3px solid var(--v-line); color:var(--v-muted); }
.wv2 .v2-document-image { display:block; max-width:100%; margin:12px auto; border:1px solid var(--v-line); border-radius:8px; cursor:zoom-in; }
.wv2 .v2-document-image img { display:block; max-width:100%; max-height:70dvh; width:auto; height:auto; object-fit:contain; border-radius:7px; }
.wv2 .v2-document-missing-image { display:inline-block; color:var(--v-muted); font-size:14px; }
.wv2 .v2-document-pane .v2-document-article:has(>.v2-document-html) { display:flex; flex-direction:column; gap:8px; height:100%; padding-block:16px; }
.wv2 .v2-document-article:has(>.v2-document-html)>:not(iframe) { flex:none; width:100%; max-width:none; margin-block:0; }
.wv2 .v2-document-article:has(>.v2-document-html) [data-document-title] { font-size:22px; }
.wv2 .v2-document-html { display:block; flex:1; width:100%; min-height:240px; background:#fff; border:1px solid var(--v-line); border-radius:8px; }
.wv2 .v2-dialog.image { width:min(1280px,calc(100vw - 32px)); max-width:none; max-height:calc(100dvh - 24px); }
.wv2 .v2-document-zoom-content { max-height:calc(100dvh - 185px); overflow:auto; overscroll-behavior:contain; }
.wv2 .v2-document-zoom-content img { display:block; margin-inline:auto; max-width:100%; max-height:calc(100dvh - 205px); object-fit:contain; }
.wv2 .v2-document-zoom-content[data-actual=true] img { margin:0; max-width:none; max-height:none; }
.wv2 .v2-document-comparison { grid-column:1; grid-row:1; min-width:0; overflow:auto; padding:25px;
  border-inline-end:1px solid var(--v-line); background:var(--v-surface); }
.wv2 .v2-document-comparison>h2 { margin-bottom:20px; font-size:19px; }
.wv2 .v2-document-comparison>h3 { margin-bottom:4px; font-size:15px; }
.wv2 .v2-document-comparison>.v2-markdown { margin:12px 0; }
@container(max-width:740px) {
  .wv2 .v2-document-content { scrollbar-gutter:auto; }
  .wv2 .v2-document-toolbar { padding-top:env(safe-area-inset-top); }
  .wv2 .v2-document-toolbar>div { margin-inline:16px; align-items:flex-start; }
  .wv2 .v2-document-width { display:none; }
  .wv2 .v2-document-pane[data-wide] .v2-document-article { width:calc(100% - 32px); padding:16px 0 calc(24px + env(safe-area-inset-bottom)); }
  .wv2 .v2-document-toolbar .v2-link,.wv2 .v2-document-tools select { min-height:44px; }
  .wv2 .v2-document-pane .v2-document-article:has(>.v2-document-html) { width:calc(100% - 16px); padding:12px 0 calc(8px + env(safe-area-inset-bottom)); }
  .wv2 .v2-document-article>.v2-markdown { font-size:16px; line-height:1.7; }
}
@media(max-width:740px) {
  .wv2 .v2-document-stage[data-reading=true] { position:fixed; inset:0; z-index:20; background:var(--v-paper); }
}
`
