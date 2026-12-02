import { WORKSPACE_COLORS, WORKSPACE_COLOR_LABELS, type WorkspaceColor } from '../core/workspace-colors.ts'

const palette: Record<WorkspaceColor | 'neutral', {light: string; dark: string}> = {
  indigo: {light:'#5F5DBF', dark:'#A3A0F5'},
  teal: {light:'#238174', dark:'#65C6B4'},
  blue: {light:'#326FA8', dark:'#71B4EE'},
  violet: {light:'#7A54AD', dark:'#BD98E6'},
  rose: {light:'#A44870', dark:'#E58AAE'},
  amber: {light:'#8B681E', dark:'#D8AB62'},
  terracotta: {light:'#A75537', dark:'#E89574'},
  olive: {light:'#687538', dark:'#A9B774'},
  neutral: {light:'#858B99', dark:'#9197A8'},
}
const colors = Object.entries(palette)
const variables = (theme: 'light' | 'dark') => colors.map(([key, value]) => `--v-workspace-color-${key}:${value[theme]};`).join(' ')

export const WORKSPACE_COLOR_STYLE = `
.wv2 { ${variables('light')} }
body[data-ds-dark-theme]:not([data-chief-standalone]) .wv2 { ${variables('dark')} }
@media(prefers-color-scheme:dark) { body[data-chief-standalone] .wv2 { ${variables('dark')} } }
.wv2 .v2-workspace-color {
  display:inline-block; flex:none; width:8px; height:8px; border-radius:50%;
  background:var(--v-workspace-color-neutral);
}
.wv2 .v2-workspace-color[data-shape="line"] { width:4px; height:1.2em; border-radius:2px; }
${colors.map(([key]) => `.wv2 .v2-workspace-color[data-workspace-color="${key}"] { background:var(--v-workspace-color-${key}); }`).join('\n')}
.wv2 :is(h1,h2,strong).v2-workspace-marked-title { display:flex; align-items:flex-start; gap:clamp(7px,.5em,12px); min-width:0; overflow-wrap:anywhere; }
.wv2 .v2-workspace-marked-title > span { min-width:0; }
.wv2 .v2-workspace-marked-title > .v2-workspace-color[data-shape="dot"] { margin-block-start:calc(.5lh - 4px); }
.wv2 .v2-workspace-marked-title > .v2-workspace-color[data-shape="line"] { margin-block-start:calc(.5lh - .6em); }
.wv2 .v2-work-hero .v2-eyebrow,.wv2 .v2-reader>header .v2-chat-meta { overflow-wrap:anywhere; }
.wv2 .v2-workspace-color-options { display:grid; grid-template-columns:repeat(auto-fit,minmax(106px,1fr)); gap:6px; padding:2px 0; }
.wv2 .v2-workspace-color-options label {
  display:flex; align-items:center; gap:6px; margin:0; min-height:44px; padding:5px 8px;
  border:1px solid var(--v-line); border-radius:8px; font-size:13px; cursor:pointer;
}
.wv2 .v2-workspace-color-options input[type="radio"] { flex:none; width:16px; height:16px; margin:0; padding:0; accent-color:var(--hub-brand); }
.wv2 .v2-workspace-color-options label:has(input:checked) { border-color:var(--hub-brand); background:var(--v-leaf); }
.wv2 .v2-workspace-color-picker:disabled label { color:var(--v-muted); cursor:default; }
`

export function WorkspaceColorMark({color, shape = 'dot', title}: {
  color?: WorkspaceColor; shape?: 'line' | 'dot'; title?: string
}) {
  return <span className="v2-workspace-color" data-workspace-color={color ?? 'neutral'} data-shape={shape} title={title} aria-hidden="true"/>
}

export function WorkspaceColorPicker({value, choose, disabled}: {
  value: WorkspaceColor; choose: (color: WorkspaceColor) => void; disabled: boolean
}) {
  return <fieldset className="v2-workspace-color-picker" disabled={disabled}>
    <legend>工作区颜色</legend>
    <div className="v2-workspace-color-options">
      {WORKSPACE_COLORS.map(color => <label key={color}>
        <input type="radio" name="workspace-color" value={color} checked={color === value} onChange={() => choose(color)}/>
        <WorkspaceColorMark color={color}/><span>{WORKSPACE_COLOR_LABELS[color]}</span>
      </label>)}
    </div>
  </fieldset>
}
