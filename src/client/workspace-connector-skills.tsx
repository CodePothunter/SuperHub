import { useId, useState, type FormEvent } from 'react'
import { isConnectorSkills, type ConnectorSkillChoice } from './workspace-connectors-api.ts'
import { useV2Read } from './workspace-v2-api.ts'
import { Issue } from './workspace-v2-elements.tsx'

export function ConnectorSkillPicker({ path, revision, writable, busy, error, useSkill, disconnect }: {
  path: string; revision: number; writable: boolean; busy: boolean; error?: string
  useSkill: (choice: ConnectorSkillChoice, revision: number) => void; disconnect: (revision: number) => void
}) {
  const catalog = useV2Read(path + '/skills',isConnectorSkills,5_000)
  const [selection, setSelection] = useState('')
  const [reviewedRevision] = useState(revision)
  const selectionField = useId()
  const { active, available, complete, skills = [] } = catalog.data ?? {}
  const stale = revision !== reviewedRevision
  const selected = skills.find(skill => skill.selection === selection)
  const canChange = !busy && writable && !stale && !catalog.error

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (canChange && available && selected) useSkill(selected,reviewedRevision)
  }

  return <div className="connector-skill-picker">
    {active && <div className="connector-skill-current">
      <div><strong>{active.name}</strong><p className="connector-muted">{active.source}</p></div>
      <button type="button" className="v2-button" disabled={!canChange}
        onClick={() => disconnect(reviewedRevision)}>移除 Skill</button>
    </div>}
    <Issue text={catalog.error} retry={catalog.refresh}/><Issue text={error}/>
    {stale && !busy && <Issue text="使用范围已更新，请关闭后重新打开核对。"/>}
    {!catalog.data && !catalog.error && <p className="connector-muted" role="status">正在读取宿主 Skill…</p>}
    {catalog.data && !catalog.error && (!available ? <p className="connector-muted">当前 DSH 宿主无法提供 Skill 目录。</p>
      : <>
        {!complete && <p className="connector-muted">部分 Skill 暂时无法读取。</p>}
        {skills.length === 0 ? <p className="connector-muted">当前没有可选的 Skill。</p> : <form onSubmit={submit}>
          <div className="connector-mcp-field"><label htmlFor={selectionField}>选择 Skill</label>
            <select id={selectionField} value={selected?.selection ?? ''} disabled={!canChange}
              onChange={event => setSelection(event.currentTarget.value)}>
              <option value="" disabled>请选择</option>
              {skills.map(skill => <option key={skill.selection} value={skill.selection}>
                {skill.name}{skill.source && ` · ${skill.source}`}
              </option>)}
            </select>
          </div>
          {selected && <>
            <p className="connector-skill-description">{selected.description}</p>
            <p className="connector-mcp-consent">确认后，DSH 可在此对话及当前第二大脑的接口人私聊中按你的要求使用此 Skill。</p>
          </>}
          <button type="submit" className="v2-button primary" disabled={!canChange || !selected}>{busy ? '正在保存…' : '授权并使用 Skill'}</button>
        </form>}
      </>)}
  </div>
}
