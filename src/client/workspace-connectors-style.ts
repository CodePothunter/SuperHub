export const CONNECTOR_STYLE = `
.wv2 :is(.connector-shell,.connector-drawer,.v2-settings) {
  --connector-mint:light-dark(#216955,#a5e1c8); --connector-mint-back:light-dark(#e6f5ed,#203b33);
  --connector-amber-back:light-dark(#fff4e5,#3d3023); --connector-red-back:light-dark(#fff0ee,#442c2c);
  --connector-rail:light-dark(#f4f6f9,#17191e);
}
.wv2 .connector-shell {
  display:flex; flex:1; min-width:0; min-height:0; background:var(--v-paper);
}
.wv2 .connector-frame { display:flex; flex:1; flex-direction:column; min-width:0; min-height:0; overflow:hidden; }
.wv2 .connector-top { border-bottom:1px solid var(--v-soft); }
.wv2 .connector-top>.v2-bound { justify-content:space-between; gap:8px; }
.wv2 .connector-top-left,.wv2 .connector-breadcrumb { display:flex; align-items:center; min-width:0; gap:14px; }
.wv2 .connector-top-left { gap:23px; }
.wv2 .connector-breadcrumb { padding-inline-start:20px; border-inline-start:1px solid var(--v-line); font-size:13px; font-weight:630; }
.wv2 .connector-breadcrumb .v2-link { color:var(--v-muted); font-size:13px; font-weight:450; }
.wv2 .connector-breadcrumb>.v2-icon { width:10px; color:var(--v-muted); }
.wv2 .connector-breadcrumb button>.v2-icon { width:14px; }
.wv2 .connector-vault-button { padding-inline:12px; min-height:38px; border-radius:10px; white-space:nowrap; }
.wv2 .connector-vault-button .v2-icon,.wv2 .connector-example .v2-icon { color:var(--hub-brand-text); }
.wv2 .connector-icon { display:inline-grid; place-items:center; width:38px; height:38px; flex:none; border-radius:10px; color:var(--v-muted); }
.wv2 .connector-icon:hover { background:var(--v-tint); color:var(--v-ink); }
.wv2 .connector-mobile { display:none; }
.wv2 .connector-body { display:grid; grid-template-columns:196px minmax(0,1fr); flex:1; min-height:0; }
.wv2 .connector-stage,.wv2 .connector-rail { min-height:0; min-width:0; overflow:auto; overscroll-behavior:contain; }
.wv2 .connector-stage { scrollbar-gutter:stable; }
.wv2 .connector-rail { display:flex; flex-direction:column; padding:24px 13px 19px 0; border-inline-end:1px solid var(--v-soft); }
.wv2 .connector-new,.wv2 .connector-record { display:flex; align-items:center; gap:9px; width:100%; min-height:44px;
  padding:8px 12px; border:1px solid transparent; border-radius:10px; text-align:start; }
.wv2 .connector-new { border-color:var(--v-line); background:var(--v-paper); font-size:14px; font-weight:660; }
.wv2 .connector-new[aria-current] { border-color:color-mix(in srgb,var(--hub-brand) 23%,var(--v-line)); background:var(--v-leaf); color:var(--hub-brand-text); }
.wv2 .connector-records-label { display:flex; align-items:center; justify-content:space-between; margin:28px 9px 9px;
  color:var(--v-muted); font-size:12px; font-weight:650; }
.wv2 .connector-records,.wv2 .connector-key-list,.wv2 .connector-key-bindings,.wv2 .connector-samples { display:grid; gap:6px; padding:0; list-style:none; }
.wv2 .connector-record { padding:8px; font-size:13px; }
.wv2 .connector-record:hover,.wv2 .connector-new:hover { background:var(--v-tint); }
.wv2 .connector-record[aria-current] { background:var(--v-leaf); border-color:color-mix(in srgb,var(--hub-brand) 23%,var(--v-line)); }
.wv2 .connector-record span:last-child,.wv2 .connector-key-name>div { min-width:0; }
.wv2 .connector-record strong { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.wv2 .connector-record small,.wv2 .connector-key-name small { display:block; color:var(--v-muted); font-size:12px; }
.wv2 .connector-record small { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.wv2 .connector-rail-empty { display:flex; align-items:flex-start; gap:9px; padding:13px 7px;
  border-top:1px solid var(--v-soft); color:var(--v-muted); font-size:12px; }
.wv2 .connector-rail-empty .v2-icon { width:15px; height:15px; margin-top:3px; }
.wv2 .connector-symbol { display:inline-grid; place-items:center; flex:none; width:32px; height:32px; border-radius:9px; background:var(--v-leaf); color:var(--hub-brand-text); }
.wv2 :is(.connector-symbol,.connector-node).mint { background:var(--connector-mint-back); color:var(--connector-mint); }

.wv2 .connector-welcome { display:grid; grid-template-columns:minmax(0,1fr) 39%; min-height:235px; overflow:hidden;
  background:linear-gradient(100deg,var(--v-paper) 16%,var(--v-leaf)); border-bottom:1px solid var(--v-soft); }
.wv2 .connector-intro { z-index:1; align-self:center; padding:29px 0 30px clamp(24px,4cqw,62px); }
.wv2 .connector-kicker { display:flex; align-items:center; gap:9px; color:var(--hub-brand-text); font-size:12px; font-weight:660; letter-spacing:.08em; }
.wv2 .connector-kicker>span { width:23px; height:2px; background:var(--hub-brand); }
.wv2 .connector-intro h1 { width:fit-content; max-width:100%; margin:12px 0 9px; font:750 clamp(44px,4.55cqw,70px)/1.22 var(--v-font); letter-spacing:-.075em; }
.wv2 .connector-intro h1 span { color:var(--hub-brand); }
.wv2 .connector-intro p:not(.connector-kicker) { font-size:15px; color:var(--v-muted); }
.wv2 .connector-art { position:relative; min-width:0; isolation:isolate; pointer-events:none; --wire:color-mix(in srgb,var(--hub-brand) 56%,var(--v-line)); }
.wv2 .connector-art>div { position:absolute; inset:0; background:radial-gradient(circle,var(--wire) .75px,transparent 1px) 0 0/15px 15px;
  opacity:.64; mask-image:linear-gradient(90deg,transparent,#000 32%,#000); }
.wv2 .connector-art img { position:absolute; z-index:1; width:62%; max-width:200px; height:auto; top:50%; left:47%; transform:translate(-50%,-50%) rotate(-6deg);
  filter:drop-shadow(0 11px 7px #34498828); }
.wv2 .connector-node { position:absolute; z-index:1; display:grid; place-items:center; width:36px; height:36px; border-radius:10px;
  top:26%; left:5%; transform:rotate(-6deg); color:var(--hub-brand-text); border:1px solid var(--v-line); background:var(--v-paper); box-shadow:0 8px 16px -10px #20284d88; }
.wv2 .connector-node.mint { inset: auto 8% 17% auto; transform:rotate(7deg); background:var(--v-paper); }
.wv2 .connector-art i { position:absolute; top:34%; left:10%; width:31%; height:25%; border:1px dashed var(--wire); border-width:0 0 1px 1px;
  border-radius:0 0 0 13px; }
.wv2 .connector-art i:nth-of-type(2) { inset:43% 12% auto auto; width:31%; height:34%; border-width:1px 1px 0 0; border-radius:0 13px 0 0; }
.wv2 .connector-entry { max-width:858px; margin-inline:auto; padding:38px clamp(24px,4cqw,62px) 43px; }
.wv2 .connector-prompt { display:block; margin-bottom:12px; font:680 clamp(22px,1.85cqw,28px)/1.4 var(--v-font); letter-spacing:-.045em; }
.wv2 .connector-compose,.wv2 .connector-reply { padding:16px 16px 12px; border:1px solid color-mix(in srgb,var(--hub-brand) 29%,var(--v-line));
  border-radius:17px; background:var(--v-paper); box-shadow:0 7px 20px -17px #3954a099; }
.wv2 :is(.connector-compose,.connector-reply):focus-within { border-color:var(--hub-brand); box-shadow:0 0 0 3px color-mix(in srgb,var(--hub-brand) 16%,transparent); }
.wv2 :is(.connector-compose,.connector-reply) textarea { display:block; width:100%; min-width:0; border:0; padding:0; resize:vertical;
  background:transparent; color:var(--v-ink); font-size:16px; line-height:1.6; outline:none; }
.wv2 :is(.connector-compose,.connector-reply) textarea::placeholder { color:var(--v-muted); opacity:1; }
.wv2 .connector-compose-actions,.wv2 .connector-key-tools,.wv2 .connector-key-row,.wv2 .connector-key-name,.wv2 .connector-card-title { display:flex; align-items:center; gap:10px; }
.wv2 .connector-compose-actions { justify-content:space-between; margin-top:7px; }
.wv2 :is(.connector-shell,.connector-drawer) .v2-button { min-height:39px; padding-inline:12px; border-radius:9px; text-align:center; }
.wv2 .connector-example { border-color:transparent; background:var(--v-leaf); color:var(--hub-brand-text); font-size:13px; }
.wv2 .connector-entry .v2-issue { margin:12px 0; }
.wv2 .connector-entry>p { margin-block:0 14px; }
.wv2 .connector-privacy { margin-top:18px; }
.wv2 :is(.connector-privacy,.connector-manage)>summary { display:flex; align-items:center; gap:9px; width:fit-content; min-height:34px;
  cursor:pointer; color:var(--v-muted); font-size:13px; font-weight:550; list-style:none; }
.wv2 :is(.connector-privacy,.connector-manage)>summary::-webkit-details-marker { display:none; }
.wv2 .connector-privacy .connector-symbol { width:24px; height:24px; border-radius:7px; }
.wv2 .connector-privacy .v2-icon { width:14px; }
.wv2 :is(.connector-manage,.connector-privacy)[open]>summary>.v2-icon { transform:rotate(180deg); }
.wv2 .connector-privacy p { max-width:59ch; padding:3px 0 0 33px; color:var(--v-muted); font-size:13px; }
.wv2 .connector-privacy a { color:var(--hub-brand-text); }

.wv2 .connector-thread { max-width:855px; margin-inline:auto; padding:27px clamp(21px,4cqw,55px) 36px; overflow-wrap:anywhere; }
.wv2 .connector-thread-head { display:grid; grid-template-columns:auto minmax(0,1fr) auto; gap:11px; align-items:center;
  margin-bottom:20px; padding-bottom:19px; border-bottom:1px solid var(--v-soft); }
.wv2 .connector-thread-head h1 { font:680 clamp(22px,2.2cqw,32px)/1.35 var(--v-font); letter-spacing:-.04em; }
.wv2 .connector-thread-actions { display:flex; justify-content:flex-end; align-items:center; flex-wrap:wrap; gap:6px 8px; min-width:0; max-width:min(37cqw,385px); }
.wv2 .connector-thread-mark { width:44px; height:44px; border:1px solid color-mix(in srgb,var(--hub-brand) 18%,var(--v-line)); }
.wv2 .connector-thread-mark .v2-icon { width:21px; height:21px; }
.wv2 .connector-status { display:inline-flex; align-items:center; gap:5px; padding:4px 9px; border-radius:24px; font-size:12px; font-weight:640;
  background:var(--v-leaf); color:var(--hub-brand-text); white-space:nowrap; }
.wv2 .connector-status::before { content:''; width:6px; height:6px; border-radius:50%; background:currentColor; }
.wv2 .connector-status[data-tone=amber] { background:var(--connector-amber-back); color:var(--v-amber); }
.wv2 .connector-status[data-tone=mint] { background:var(--connector-mint-back); color:var(--connector-mint); }
.wv2 .connector-status[data-tone=neutral] { background:var(--v-tint); color:var(--v-muted); }
.wv2 .connector-messages,.wv2 .connector-panels { display:grid; gap:16px; }
.wv2 .connector-message { display:flex; align-items:flex-start; gap:9px; min-width:0; }
.wv2 .connector-message>div { max-width:min(calc(100% - 43px),59ch); min-width:0; }
.wv2 .connector-avatar { display:grid; place-items:center; flex:none; width:32px; height:32px; border-radius:9px; border:1px solid var(--v-line); background:var(--v-paper); }
.wv2 .connector-avatar .v2-chat-avatar { width:24px; height:24px; }
.wv2 .connector-message small { display:block; margin:0 2px 3px; color:var(--v-muted); font-size:12px; line-height:1.5; }
.wv2 .connector-message-text { margin:0; font-size:14px; line-height:1.75; }
.wv2 .connector-message-text.md p+p { margin-top:8px; }
.wv2 .connector-message-text.md :is(ul,ol) { padding-inline-start:1.3em; }
.wv2 .connector-message-text :is(a,code) { overflow-wrap:anywhere; }
.wv2 .connector-message-text a { color:var(--hub-brand-text); }
.wv2 .connector-message-text :is(.md-code,.md-table),.wv2 .connector-manage pre { overflow:auto; max-width:100%; border-radius:8px; }
.wv2 .connector-message-text .md-code,.wv2 .connector-manage pre { padding:8px; background:var(--v-tint); }
.wv2 .connector-message-text .md-table table { border-collapse:collapse; white-space:normal; }
.wv2 .connector-message-text .md-table :is(th,td) { padding:4px 8px; border:1px solid var(--v-line); vertical-align:top; }
.wv2 .connector-message[data-mine] { flex-direction:row-reverse; }
.wv2 .connector-message[data-mine] small { text-align:end; }
.wv2 .connector-message[data-mine] .connector-message-text { padding:8px 12px; border-radius:12px 3px 12px 12px; background:var(--chat-own); white-space:pre-wrap; }
.wv2 .connector-options,.wv2 .connector-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.wv2 .connector-options { margin-top:8px; }
.wv2 .connector-options .v2-button { background:var(--v-leaf); color:var(--hub-brand-text); }
.wv2 .connector-working { display:flex; align-items:center; gap:7px; margin:10px 0 5px 41px; color:var(--v-muted); font-size:13px; }
.wv2 .connector-working span { width:6px; height:6px; border-radius:50%; background:var(--hub-brand); }
.wv2 .connector-operation,.wv2 .connector-receipt,.wv2 .connector-claim,.wv2 .connector-key-card,.wv2 .connector-empty-keys,.wv2 .connector-key-form { padding:16px 18px;
  border:1px solid var(--v-line); border-radius:14px; }
.wv2 .connector-panels:not(:empty) { margin:17px 0 0 41px; }
.wv2 .connector-operation { border-inline-start:3px solid var(--hub-brand); }
.wv2 .connector-card-title { align-items:flex-start; }
.wv2 .connector-card-title h2,.wv2 .connector-key-card strong,.wv2 .connector-key-form h3 { margin:0; font:670 16px/1.5 var(--v-font); }
.wv2 .connector-card-title p,.wv2 .connector-muted { color:var(--v-muted); font-size:13px; }
.wv2 .connector-facts { display:grid; grid-template-columns:auto minmax(0,1fr); gap:5px 13px; margin-block-start:10px; font-size:13px; }
.wv2 .connector-facts dt { color:var(--v-muted); }
.wv2 .connector-facts dd { min-width:0; overflow-wrap:anywhere; }
.wv2 :is(.connector-operation,.connector-receipt,.connector-callout,.connector-key-form)>.connector-actions { margin-top:13px; }
.wv2 .connector-mcp-control { max-width:100%; white-space:nowrap; font-size:13px; }
.wv2 .connector-skill-control { max-width:100%; white-space:nowrap; font-size:13px; }
.wv2 .connector-skill-control>span { max-width:min(23cqw,145px); overflow:hidden; text-overflow:ellipsis; }
.wv2 .connector-mcp-control>.v2-icon { width:14px; height:14px; }
.wv2 .connector-mcp-name { max-width:min(22cqw,150px); overflow:hidden; text-overflow:ellipsis; font-weight:620; }
.wv2 .connector-mcp-state { display:inline-flex; gap:5px; align-items:center; color:var(--v-muted); font-size:12px; }
.wv2 .connector-mcp-state::before { content:''; flex:none; width:6px; height:6px; border-radius:50%; background:currentColor; }
.wv2 .connector-mcp-state[data-tone=mint] { color:var(--connector-mint); }
.wv2 .connector-mcp-state[data-tone=amber] { color:var(--v-amber); }
.wv2 .connector-mcp-announcement { position:absolute; width:1px; height:1px; clip-path:inset(50%); overflow:hidden; white-space:nowrap; }
.wv2 .connector-mcp-step { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:9px 14px;
  padding:10px 0; border-block-start:1px solid var(--v-soft); }
.wv2 .connector-mcp-step h2 { font-size:14px; font-weight:650; }
.wv2 .connector-mcp-step p { color:var(--v-muted); font-size:13px; }
.wv2 .connector-mcp-details>.connector-actions { margin-top:14px; }
.wv2 .connector-mcp-tools ul { display:grid; gap:4px; margin-top:5px; padding-inline-start:18px; font-size:13px; }
.wv2 .connector-operation-note,.wv2 .connector-result-note { margin-top:10px; }
.wv2 .connector-receipt[data-status=succeeded] { background:var(--connector-mint-back); border-color:color-mix(in srgb,var(--connector-mint) 25%,var(--v-line)); }
.wv2 .connector-receipt[data-status=uncertain] { background:var(--connector-amber-back); }
.wv2 .connector-receipt[data-status=failed] { background:var(--connector-red-back); }
.wv2 .connector-samples { margin-top:12px; }
.wv2 .connector-samples li { border:1px solid var(--v-soft); border-radius:8px; padding:8px 11px; background:var(--v-paper); }
.wv2 .connector-samples .connector-facts { margin:0; }
.wv2 .connector-samples .connector-facts>div { display:grid; grid-column:1/-1; grid-template-columns:subgrid; }
.wv2 .connector-readable-result li p { white-space:pre-wrap; overflow-wrap:anywhere; font-size:14px; }
.wv2 .connector-controls { gap:15px; }
.wv2 .connector-controls>.v2-link { color:var(--v-muted); }
.wv2 .connector-reply { display:flex; align-items:flex-end; gap:8px; margin-top:19px; border-color:var(--v-line); padding:7px 8px 7px 12px; }
.wv2 .connector-reply textarea { padding-block:6px; min-height:37px; }
.wv2 .connector-reply .connector-send { flex:none; width:39px; padding:0; }
.wv2 .connector-callout { margin-top:10px; padding:9px 11px; border-radius:9px; background:var(--connector-amber-back); font-size:13px; }
.wv2 .connector-callout>.v2-link { min-height:34px; }
.wv2 .connector-notice { color:var(--connector-mint); font-size:13px; }

.wv2 .connector-drawer { position:fixed; inset:0 0 0 auto; width:min(440px,100%); max-width:100%; height:100dvh; max-height:100dvh;
  margin:0; border:0; border-inline-start:1px solid var(--v-line); padding:0; background:var(--v-paper); color:var(--v-ink);
  box-shadow:-16px 0 55px #151c3025; overflow:auto; overscroll-behavior:contain; }
.wv2 .connector-drawer::backdrop { background:#13192c51; }
.wv2 .connector-drawer[open] { animation:superhub-connector-drawer 155ms ease-out; }
@keyframes superhub-connector-drawer { from { opacity:.45; translate:10px 0; } }
.wv2 .connector-drawer[data-side=left] { inset:0 auto 0 0; border-inline-start:0; border-inline-end:1px solid var(--v-line); }
.wv2 .connector-drawer>header { display:flex; position:sticky; z-index:2; top:0; align-items:center; justify-content:space-between;
  min-height:65px; padding:10px 22px; border-bottom:1px solid var(--v-soft); background:var(--v-paper); }
.wv2 .connector-drawer>header .connector-icon { margin-inline-start:auto; }
.wv2 .connector-drawer-body { padding:24px 25px 36px; overflow-wrap:anywhere; }
.wv2 .connector-drawer-body>h2 { width:fit-content; max-width:100%; margin:0 0 9px; font:730 31px/1.25 var(--v-font); letter-spacing:-.05em; }
.wv2 .connector-drawer[data-side=left] .connector-new { margin-top:22px; }
.wv2 .connector-drawer[data-side=left] .connector-records-label { display:none; }
.wv2 .connector-drawer[data-side=left] .connector-records { margin-top:12px; }
.wv2 .connector-drawer-intro { margin-bottom:20px; color:var(--v-muted); font-size:14px; }
.wv2 .connector-claim { margin-bottom:18px; background:var(--v-leaf); border-color:color-mix(in srgb,var(--hub-brand) 28%,var(--v-line)); }
.wv2 .connector-claim h3 { color:var(--hub-brand-text); font-size:15px; }
.wv2 .connector-key-tools { justify-content:space-between; margin:16px 0 12px; }
.wv2 .connector-key-tools h3,.wv2 .connector-empty-keys h3 { font-size:15px; }
.wv2 .connector-empty-keys { text-align:center; border-style:dashed; background:var(--connector-rail); }
.wv2 .connector-empty-keys .connector-symbol { margin-bottom:7px; }
.wv2 .connector-empty-keys p { margin-top:5px; }
.wv2 .connector-key-list { gap:10px; }
.wv2 .connector-key-row { justify-content:space-between; flex-wrap:wrap; }
.wv2 .connector-key-row .v2-button { flex:none; }
.wv2 .connector-manage { border-top:1px solid var(--v-soft); margin-top:11px; padding-top:6px; font-size:13px; }
.wv2 .connector-manage>summary { justify-content:space-between; width:100%; }
.wv2 .connector-manage>summary .v2-icon { width:14px; }
.wv2 .connector-manage>.connector-actions,.wv2 .connector-manage>p { margin:6px 0; }
.wv2 .connector-key-bindings li { display:flex; justify-content:space-between; align-items:center; gap:10px; padding-inline:6px; background:var(--v-tint); border-radius:8px; }
.wv2 .connector-key-bindings li button { flex:none; }
.wv2 .connector-danger { color:var(--v-alert); }
.wv2 :is(.connector-key-form,.connector-mcp-form) { display:grid; gap:12px; margin-top:13px; }
.wv2 :is(.connector-key-form>label,.connector-mcp-form>label,.connector-mcp-field) { display:grid; grid-template-columns:minmax(0,1fr); gap:6px; font-size:14px; font-weight:620; }
.wv2 :is(.connector-key-form,.connector-mcp-form,.connector-skill-picker) :is(input,select) { width:100%; min-width:0; padding:9px 11px; min-height:44px; border:1px solid var(--v-line); border-radius:9px;
  background:var(--v-paper); color:var(--v-ink); font-size:16px; }
.wv2 .connector-mcp-form>.connector-actions { margin-top:2px; }
.wv2 .connector-mcp-consent { padding:10px 12px; border-radius:9px; background:var(--connector-amber-back); font-size:13px; }
.wv2 .connector-skill-current { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px 10px;
  padding:10px 0; margin-bottom:12px; border-bottom:1px solid var(--v-soft); }
.wv2 .connector-skill-picker>form { display:grid; gap:10px; }
.wv2 .connector-skill-picker>form>.v2-button { justify-self:start; }
.wv2 .connector-skill-description { white-space:pre-wrap; overflow-wrap:anywhere; font-size:14px; }
.wv2 .connector-drawer :is(.connector-callout,.v2-issue,.connector-notice) { margin-block:9px; }
.wv2 .connector-vault-foot { margin-top:10px; }

@container (max-width:940px) {
  .wv2 .connector-body { grid-template-columns:175px minmax(0,1fr); }
  .wv2 .connector-welcome { min-height:209px; }
  .wv2 .connector-entry { padding:29px 28px 33px; }
}
@container (max-width:720px) {
  .wv2 .connector-top>.v2-bound { width:calc(100% - 28px); min-height:61px; }
  .wv2 .connector-top-left { gap:8px; }
  .wv2 .connector-top .v2-brand { gap:5px; font-size:19px; }
  .wv2 .connector-top .v2-brand img { width:24px; height:26px; }
  .wv2 .connector-breadcrumb { border:0; padding:0; }
  .wv2 .connector-breadcrumb>span,.wv2 .connector-breadcrumb>.v2-icon,.wv2 .connector-breadcrumb button span { position:absolute; width:1px;
    height:1px; clip-path:inset(50%); overflow:hidden; white-space:nowrap; }
  .wv2 .connector-breadcrumb button,.wv2 .connector-icon { width:44px; height:44px; border-radius:9px; }
  .wv2 .connector-breadcrumb button>.v2-icon { width:18px; height:18px; }
  .wv2 .connector-body { width:100%; grid-template-columns:minmax(0,1fr); }
  .wv2 .connector-rail { display:none; }
  .wv2 .connector-mobile { display:inline-grid; }
  .wv2 .connector-stage { scrollbar-gutter:auto; }
  .wv2 .connector-welcome { min-height:195px; grid-template-columns:minmax(0,1fr) 35%; }
  .wv2 .connector-intro { padding:24px 0 24px 22px; }
  .wv2 .connector-intro h1 { font-size:clamp(37px,8cqw,52px); }
  .wv2 .connector-intro p:not(.connector-kicker) { max-width:29ch; font-size:13px; }
  .wv2 .connector-art img { width:83%; }
  .wv2 .connector-node { width:25px; height:25px; top:18%; left:1%; border-radius:7px; }
  .wv2 .connector-node .v2-icon { width:14px; }
  .wv2 .connector-entry { padding:24px 20px; }
  .wv2 .connector-compose { padding:12px 11px 10px; }
  .wv2 .connector-thread { padding:21px 18px 30px; }
  .wv2 .connector-thread-head { gap:9px 7px; grid-template-columns:auto minmax(0,1fr); }
  .wv2 .connector-thread-actions { grid-column:2; justify-content:flex-start; max-width:none; }
  .wv2 .connector-thread-actions:empty { display:none; }
  .wv2 .connector-mcp-name { max-width:min(32cqw,150px); }
  .wv2 .connector-thread-mark { width:36px; height:36px; }
  .wv2 .connector-panels:not(:empty) { margin-inline-start:0; }
  .wv2 :is(.connector-shell,.connector-drawer) :is(.v2-button,.v2-link),.wv2 :is(.connector-manage,.connector-privacy)>summary { min-height:44px; }
  .wv2 .connector-reply .connector-send { width:44px; }
  .wv2 .connector-drawer { width:100%; border:0; }
  .wv2 .connector-drawer>header { padding:calc(8px + env(safe-area-inset-top)) 17px 8px; }
  .wv2 .connector-drawer-body { padding:23px 21px max(32px,env(safe-area-inset-bottom)); }
}
@container (max-width:365px) {
  .wv2 .connector-top>.v2-bound { width:calc(100% - 16px); }
  .wv2 .connector-top-left { gap:3px; }
  .wv2 .connector-intro { padding-inline-start:16px; }
  .wv2 .connector-entry,.wv2 .connector-thread { padding-inline:14px; }
  .wv2 .connector-welcome { grid-template-columns:minmax(0,1fr) 31%; }
}
@media (prefers-reduced-motion:reduce) { .wv2 .connector-drawer[open] { animation:none; } }
`
