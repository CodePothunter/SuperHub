/** Choose local storage once before opening the business workspace. */
import { useState } from 'react'
import { api, type SetupState } from './api.ts'
import { NodeSetup, takeNodeJoin } from './workforce.tsx'
import { CSS } from './style.ts'
import { RETURN_TO_DSH } from './workspace-brand.tsx'

/** native：回到 DSH 自己的界面。启用页和节点页占着整个 DSH 网页，必须留这个出口。 */
export function Setup({ state, refresh, native }: { state: SetupState; refresh: () => Promise<void>; native?: () => void }) {
  const [joining, setJoining] = useState(takeNodeJoin)
  const [dir, setDir] = useState(state.setup.suggested)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const submit = async () => {
    setBusy(true); setError(undefined)
    try { await api('/setup', { dir }); await refresh() } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  return (
    <div className="wr wr-setup">
      <style>{CSS}</style>
      <div className="wr-setup-in">
        {state.setup.node || joining ? <NodeSetup node={state.setup.node} refresh={refresh} back={()=>setJoining(false)}/> : <>
        <h1>启用 SuperHub</h1>
        <div className="wr-msg liaison">
          <p>选择这台电脑上存放工作资料的文件夹。工作区、会话、工单和交付物会保存在这里。</p>
        </div>
        {state.setup.problem && <div className="wr-alert">{state.setup.problem}</div>}
        <form className="wr-setup-form" onSubmit={e => { e.preventDefault(); void submit() }}>
          <input value={dir} onChange={e => setDir(e.target.value)} aria-label="第二大脑的文件夹" spellCheck={false} autoCapitalize="off" />
          <button className="go" disabled={busy || !dir.trim()}>{busy ? '正在准备' : '打开 SuperHub'}</button>
        </form>
        {error && <div className="wr-err">{error}</div>}
        <div className="hint">{state.setup.former ? '已填入改作工作节点前使用的第二大脑，打开它即可改回中心，原有资料都在。' : '可以选择新文件夹，也可以使用已有的第二大脑。'}{state.setup.git ? '' : '安装 Git 后可为资料保留版本历史。'}</div>
        <button type="button" className="quiet" disabled={busy} onClick={()=>setJoining(true)}>作为工作节点加入</button>
        </>}
        {native && <button type="button" className="quiet" onClick={native}><span aria-hidden="true">←</span> {RETURN_TO_DSH}</button>}
      </div>
    </div>
  )
}
