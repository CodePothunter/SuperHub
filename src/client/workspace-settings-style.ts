export const SETTINGS_STYLE = `
.wv2 .v2-settings {
  display:grid; grid-template-columns:196px minmax(0,1fr); gap:24px;
  align-items:start; min-width:0; margin:20px 0 26px;
}
.wv2 .v2-settings-stage { min-width:0; }
.wv2 .v2-settings-rail {
  position:sticky; top:12px; min-width:0; padding:0 13px 12px 0;
  border-inline-end:1px solid var(--v-soft);
}
.wv2 .v2-settings-menu { display:none; }
.wv2 .v2-settings-nav { display:grid; gap:15px; min-width:0; }
.wv2 .v2-settings-nav p { padding:0 8px 5px; color:var(--v-muted); font-size:12px; font-weight:650; }
.wv2 .v2-settings-nav ul { display:grid; gap:3px; padding:0; list-style:none; }
.wv2 .v2-settings-nav button {
  display:grid; grid-template-columns:28px minmax(0,1fr) 12px; gap:8px; align-items:center;
  width:100%; min-height:44px; padding:5px 7px; border:1px solid transparent; border-radius:10px;
  text-align:start; color:var(--v-ink); font-size:14px; line-height:1.4;
}
.wv2 .v2-settings-nav button:hover { background:var(--v-tint); }
.wv2 .v2-settings-nav button[aria-current=page] {
  background:var(--v-leaf); color:var(--hub-brand-text); font-weight:680;
  border-color:color-mix(in srgb,var(--hub-brand) 23%,var(--v-line));
}
.wv2 .v2-settings-nav button>.v2-icon { width:12px; color:var(--v-muted); }
.wv2 .v2-settings-nav button[aria-current=page]>.v2-icon { color:inherit; }
.wv2 .v2-settings-icon {
  display:inline-grid; place-items:center; flex:none; width:35px; height:35px; border-radius:9px;
  background:var(--v-leaf); color:var(--hub-brand-text);
}
.wv2 .v2-settings-icon[data-mint] { background:var(--connector-mint-back); color:var(--connector-mint); }
.wv2 .v2-settings-nav .v2-settings-icon {
  width:28px; height:28px; border:1px solid var(--v-soft); border-radius:7px; background:var(--v-surface);
}
.wv2 .v2-settings-nav [aria-current] .v2-settings-icon { border-color:transparent; background:var(--v-surface); }
.wv2 .v2-settings-nav .v2-settings-icon>.v2-icon { width:15px; height:15px; }

.wv2 .v2-settings-heading { display:flex; align-items:flex-start; gap:10px; padding:0 0 13px; border-bottom:1px solid var(--v-soft); }
.wv2 .v2-settings-heading>div { min-width:0; }
.wv2 .v2-settings-heading .v2-settings-icon { width:30px; height:27px; margin-top:5px; border-radius:7px; }
.wv2 .v2-settings-heading h2 { font:720 clamp(24px,2.35cqw,33px)/1.3 var(--v-font); letter-spacing:-.045em; }
.wv2 .v2-settings-heading p { margin-top:3px; color:var(--v-muted); font-size:13px; }
.wv2 .v2-settings-stage>.v2-issue { margin-top:12px; }
.wv2 .v2-settings-panels {
  display:grid; grid-template-columns:minmax(0,1.4fr) minmax(225px,1fr); gap:16px;
  min-width:0; align-items:start; padding-top:15px;
}
.wv2 .v2-settings-stack,.wv2 .v2-schedules { display:grid; gap:12px; min-width:0; }
.wv2 .v2-settings-card {
  display:grid; justify-items:start; gap:12px; min-width:0; padding:17px 19px;
  border:1px solid var(--v-line); border-radius:14px; background:var(--v-surface); overflow-wrap:anywhere;
}
.wv2 .v2-settings-card.emphasis,.wv2 .v2-schedules>li:first-child {
  border-inline-start:3px solid color-mix(in srgb,var(--hub-brand) 76%,var(--v-line));
}
.wv2 .v2-settings-card-head { display:flex; align-items:center; gap:10px; min-width:0; }
.wv2 .v2-settings-card-head>div { min-width:0; }
.wv2 .v2-settings-card-head :is(h3,strong) { font:720 17px/1.4 var(--v-font); letter-spacing:-.025em; }
.wv2 .v2-settings :is(.v2-settings-card-head p,.v2-settings-hint,small,.wr-model-note) {
  color:var(--v-muted); font-size:13px; font-weight:400; line-height:1.55;
}
.wv2 .v2-settings .wr-model-note.warn { color:var(--v-amber); }
.wv2 .v2-settings .v2-button { min-height:39px; padding:7px 12px; border-radius:9px; text-decoration:none; }
.wv2 .v2-settings a.v2-button { color:var(--v-ink); }
.wv2 .v2-settings-card-row {
  display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px 10px; width:100%; min-width:0;
}
.wv2 .v2-settings-fields {
  display:grid; grid-template-columns:minmax(0,1.35fr) minmax(0,1fr); align-items:start; gap:10px; width:100%; min-width:0;
}
.wv2 .v2-settings :is(.v2-settings-field,.wr-model-cell) { display:grid; gap:5px; width:100%; min-width:0; }
.wv2 .v2-settings label { font-size:14px; font-weight:620; }
.wv2 .v2-settings :is(.v2-settings-field,.wr-model-cell,.v2-settings-counter) :is(input:not([type=checkbox]),select) {
  min-height:40px; border-radius:9px; padding:6px 10px;
}
.wv2 .v2-settings-rule { width:100%; margin:0; padding-top:12px; border-top:1px solid var(--v-soft); }
.wv2 .v2-settings-rule>summary { width:fit-content; padding:0 0 7px; font-size:14px; }
.wv2 .v2-settings-rule:not([open])>summary { padding-bottom:0; }
.wv2 .v2-settings-card-row small { display:block; }
.wv2 .v2-settings-background { display:grid; gap:14px; }
.wv2 .v2-settings-background strong { font-size:14px; font-weight:620; }
.wv2 .v2-settings-background small { display:block; }
.wv2 .v2-settings-role { display:grid; gap:7px; padding-left:12px; border-left:2px solid var(--v-soft); }
.wv2 .v2-settings-role strong { font-size:13px; }
.wv2 .v2-settings-role-head { display:flex; align-items:center; flex-wrap:wrap; gap:4px 8px; }
.wv2 .v2-settings-tier {
  padding:1px 8px; border-radius:999px; font-size:12px; line-height:1.6; color:var(--v-muted); background:var(--v-tint);
}
.wv2 .v2-settings-tier[data-tier=light] { color:var(--v-green); }
.wv2 .v2-settings-tier[data-tier=strong] { color:var(--v-amber); }
.wv2 .v2-settings-counter { display:flex; gap:5px; align-items:center; flex:none; }
.wv2 .v2-settings-counter .v2-button { width:36px; min-height:36px; padding:0; }
.wv2 .v2-settings .v2-settings-counter input { appearance:textfield; width:49px; padding-inline:4px; text-align:center; font-variant-numeric:tabular-nums; }
.wv2 .v2-settings-counter input::-webkit-inner-spin-button { appearance:none; margin:0; }
.wv2 .v2-settings-staff { display:grid; width:100%; padding:0; list-style:none; }
.wv2 .v2-settings-staff li {
  display:grid; grid-template-columns:30px minmax(0,1fr) minmax(0,max-content);
  align-items:center; gap:9px; padding:8px 0; border-top:1px solid var(--v-soft);
}
.wv2 .v2-settings-staff .v2-settings-icon { width:30px; height:30px; }
.wv2 .v2-settings-staff strong,.wv2 .v2-settings-staff small { display:block; }
.wv2 .v2-settings-staff li>small { max-width:10ch; text-align:end; }
.wv2 .v2-settings-well {
  display:grid; gap:2px; width:100%; min-width:0; padding:9px 11px; border:1px solid var(--v-soft);
  border-radius:9px; background:var(--v-tint); overflow-wrap:anywhere;
}
.wv2 .v2-settings-well p { color:var(--v-muted); font-size:13px; }
.wv2 .v2-settings-well strong { font-size:15px; font-variant-numeric:tabular-nums; }
.wv2 .v2-settings-well code { font-size:13px; }
.wv2 .v2-settings-switch { min-height:36px; cursor:pointer; }
.wv2 .v2-settings-switch input {
  appearance:none; position:relative; flex:none; box-sizing:border-box; width:43px; height:25px; margin:0;
  border:1px solid var(--v-line); border-radius:20px; background:var(--v-tint); cursor:pointer;
}
.wv2 .v2-settings-switch input::before {
  content:""; position:absolute; inset:3px auto auto 3px; width:17px; height:17px; border-radius:50%;
  background:var(--v-muted); transition:transform .16s;
}
.wv2 .v2-settings-switch input:checked { border-color:var(--hub-brand-text); background:var(--hub-brand-text); }
.wv2 .v2-settings-switch input:checked::before { background:var(--v-paper); transform:translateX(18px); }
.wv2 .v2-settings-switch input:disabled { opacity:.65; cursor:default; }
.wv2 .v2-settings-status {
  display:inline-flex; flex:none; align-items:center; gap:6px; padding:3px 8px; border-radius:20px;
  background:var(--v-tint); color:var(--v-muted); font-size:12px; line-height:1.5; font-weight:650;
}
.wv2 .v2-settings-status::before { content:""; width:6px; height:6px; flex:none; border-radius:50%; background:currentColor; }
.wv2 .v2-settings-status[data-tone=ok] { background:var(--connector-mint-back); color:var(--connector-mint); }
.wv2 .v2-settings-status[data-tone=warn] { background:var(--connector-amber-back); color:var(--v-amber); }
.wv2 .v2-device { display:grid; grid-template-columns:minmax(0,1fr); gap:11px; min-width:0; font-size:14px; }
.wv2 .v2-device>.v2-device { border-top:1px solid var(--v-line); padding-top:12px; overflow-wrap:anywhere; }
.wv2 .v2-device>.v2-link { justify-self:start; }
.wv2 .v2-node-facts { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:6px 14px;
  margin:0; padding:10px 12px; background:var(--v-tint); border-radius:9px; font-size:13px; }
.wv2 .v2-node-facts dt { color:var(--v-muted); }
.wv2 .v2-node-facts dd { margin:0; font-variant-numeric:tabular-nums; }
.wv2 .v2-node-members { display:grid; gap:4px; padding:0; list-style:none; }
.wv2 .v2-settings-addresses { display:grid; gap:4px; padding:0; list-style:none; }
.wv2 .v2-settings-addresses li { display:flex; justify-content:space-between; align-items:center; gap:8px; min-width:0; }
.wv2 .v2-settings-addresses li code { min-width:0; }
.wv2 .v2-settings-addresses button { flex:none; padding:0 5px; color:var(--hub-brand-text); }

.wv2 .v2-settings-savebar {
  display:flex; justify-content:space-between; align-items:center; gap:8px 12px; flex-wrap:wrap;
  min-height:50px; margin-top:16px; padding-top:8px; border-top:1px solid var(--v-line);
  color:var(--v-muted); font-size:13px;
}
.wv2 .v2-settings-savebar>.v2-actions { margin-inline-start:auto; gap:10px; }
.wv2 .v2-settings-panels>.v2-settings-savebar { grid-column:1/-1; order:1; margin:0; }
.wv2 .v2-settings-result { color:var(--connector-mint); font-size:13px; }
.wv2 .v2-settings-card .v2-issue { width:100%; }
.wv2 .v2-settings-drawer-form,.wv2 .v2-settings-diagnostics { display:grid; gap:12px; min-width:0; margin-top:16px; }
.wv2 .v2-settings-diagnostics .meta { color:var(--v-muted); font-size:13px; }
.wv2 .v2-settings-diagnostics details { min-width:0; padding:10px 12px; border:1px solid var(--v-line); border-radius:9px; }
.wv2 .v2-settings-diagnostics summary { cursor:pointer; font-weight:620; }
.wv2 .v2-settings-diagnostics details p { margin-top:8px; font-size:13px; }
.wv2 .v2-settings .connector-drawer .v2-settings-nav { margin-top:13px; }

.wv2 .v2-schedules { padding:0; list-style:none; }
.wv2 .v2-schedules .v2-settings-card-row { align-items:flex-start; }
.wv2 .v2-schedules .v2-settings-card-head { flex:1 1 13rem; }
.wv2 .v2-schedules dl {
  display:grid; grid-template-columns:max-content minmax(0,1fr); gap:3px 12px; width:100%; font-size:14px;
}
.wv2 .v2-schedules dt { color:var(--v-muted); font-size:13px; }
.wv2 .v2-schedules dd.failed { color:var(--v-alert); }
.wv2 .v2-schedules dd.missed { color:var(--v-amber); }

@container(max-width:940px) {
  .wv2 .v2-settings { grid-template-columns:164px minmax(0,1fr); gap:17px; }
  .wv2 .v2-settings-rail { padding-inline-end:9px; }
  .wv2 .v2-settings-nav button { grid-template-columns:26px minmax(0,1fr) 11px; gap:6px; }
  .wv2 .v2-settings-nav .v2-settings-icon { width:26px; height:26px; }
  .wv2 .v2-settings-panels { grid-template-columns:minmax(0,1fr) minmax(190px,.82fr); gap:11px; }
  .wv2 .v2-settings-card { padding-inline:13px; }
  .wv2 .v2-settings-fields { grid-template-columns:minmax(0,1fr); }
}
@container(max-width:740px) {
  .wv2 .v2-settings { display:block; margin-top:14px; }
  .wv2 .v2-settings-rail { display:none; }
  .wv2 .v2-settings .v2-settings-menu { display:flex; margin:0 0 14px auto; }
  .wv2 .v2-settings-panels { grid-template-columns:minmax(0,1fr); padding-top:12px; }
  .wv2 .v2-settings-fields { grid-template-columns:minmax(0,1fr) minmax(0,.8fr); }
  .wv2 .v2-settings :is(.v2-button,.v2-link,.v2-settings-switch) { min-height:44px; }
  .wv2 .v2-settings-counter .v2-button { width:44px; }
  .wv2 .v2-settings-rule>summary,.wv2 .v2-settings-diagnostics summary { min-height:44px; align-content:center; }
  .wv2 .v2-settings .connector-drawer { width:100%; border:0; }
  .wv2 .v2-settings .connector-drawer>header { padding:calc(8px + env(safe-area-inset-top)) 17px 8px; }
  .wv2 .v2-settings .connector-drawer>header .connector-icon { width:44px; height:44px; }
  .wv2 .v2-settings .connector-drawer-body { padding:23px 21px max(32px,env(safe-area-inset-bottom)); }
}
@container(max-width:360px) {
  .wv2 .v2-settings-fields { grid-template-columns:minmax(0,1fr); }
}
@media(prefers-reduced-motion:reduce) {
  .wv2 .v2-settings-switch input::before { transition:none; }
}
@media(forced-colors:active) {
  .wv2 .v2-settings-switch input { appearance:auto; }
  .wv2 .v2-settings-switch input::before { content:none; }
}
`
