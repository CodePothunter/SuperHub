export const planStyle = `
.wv2 .v2-plan { container-type:inline-size; min-width:0; overflow-wrap:anywhere; }
.wv2 .v2-plan :is(.v2-card,details,.v2-plan-steps,.v2-actions) { margin:8px 0 14px; }
.wv2 .v2-plan .v2-card { padding:14px; }
.wv2 .v2-plan h3 { font-size:16px; }
.wv2 .v2-plan p+p { margin-top:5px; }
.wv2 .v2-plan .v2-plan-result { margin-top:8px; }
.wv2 .v2-plan .v2-plan-meta { color:var(--v-muted); font-size:13px; }
.wv2 .v2-plan .v2-plan-warn { color:var(--v-amber); }
.wv2 .v2-plan .v2-plan-edit { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(148px,100%),1fr)); gap:0 12px; }
.wv2 .v2-plan :is(input:not([type=checkbox]),select,textarea) { width:100%; min-width:0; max-width:100%; }
.wv2 .v2-plan :is(button,input,select):not([type=checkbox]) { min-height:44px; }
.wv2 .v2-plan :is(form,ol,li,div,label,button) { min-width:0; }
.wv2 .v2-plan .v2-plan-fields { display:grid; gap:10px; }
.wv2 .v2-plan .v2-plan-steps { list-style:none; padding:0; }
.wv2 .v2-plan-steps li { padding:10px 0; border-bottom:1px solid var(--v-soft); }
.wv2 .v2-plan-steps li>div:first-child { display:flex; align-items:center; flex-wrap:wrap; gap:4px 14px; }
.wv2 .v2-plan-steps li>div:first-child>strong { flex:1 1 140px; }
.wv2 .v2-plan-steps li>div:first-child>span { font-size:14px; }
.wv2 .v2-plan summary { cursor:pointer; padding:10px 0; font-weight:550; }
.wv2 .v2-plan .v2-plan-confirm { background:var(--v-leaf); }
.wv2 .v2-plan .v2-card .v2-actions { margin-bottom:0; }
.wv2 .v2-plan details table { width:100%; table-layout:fixed; border-collapse:collapse; font-size:14px; font-variant-numeric:tabular-nums; }
.wv2 .v2-plan details :is(td,th) { text-align:right; padding:6px 2px; border-bottom:1px solid var(--v-soft); }
.wv2 .v2-plan details th:first-child { width:34%; text-align:left; }
@container (min-width:481px) {
  .wv2 .v2-plan-steps li[data-plan-step] { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:0 24px; }
  .wv2 .v2-plan-steps li[data-plan-step]>.v2-link { grid-column:2; grid-row:1; }
  .wv2 .v2-plan-steps li[data-plan-step]>:is(p,.v2-card) { grid-column:1/-1; }
}
@container (max-width:480px) {
  .wv2 .v2-plan :is(input,select,textarea) { font-size:16px; }
  .wv2 .v2-plan .v2-card { padding:10px; }
  .wv2 .v2-plan .v2-actions { gap:4px 10px; }
}
`
