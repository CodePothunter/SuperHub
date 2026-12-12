import {ReviseDelivery} from './workspace-notices.tsx'
import type { V2Delegation, V2Session } from '../core/workspace-v2.ts'
import { segment, useV2Read } from './workspace-v2-api.ts'
import { Issue, readableTime, V2Icon } from './workspace-v2-elements.tsx'
import { isOrderOutputs } from './workspace-v2-response.ts'
import { outputSourceKey } from './workspace-output-source.ts'
import { noticeDocument, useOpenDocument, workspaceDocument } from './workspace-document.tsx'

/** The files an order's conversations delivered (its 「交付成果」). */
export function OrderOutputs({ base, job, sessions }: {
  base: string; job: V2Delegation; sessions: V2Session[]
}) {
  const openDocument = useOpenDocument()
  const path = base + '/orders/' + segment(job.id)
  const active = job.status === 'active' && !job.paused && !job.sessionDeletedAt
  const query = useV2Read(path + '/outputs', isOrderOutputs, active ? 4000 : undefined, JSON.stringify([job.remainingTurns, job.sessionDeletedAt]))
  const latest = query.data?.latest
  const outputs = (query.data?.outputs ?? []).filter(row => sessions.some(session => session.id === row.sessionId)
    || row.sessionDeletedAt && (row.sessionId === job.sessionId || job.historySessionIds?.includes(row.sessionId))).toReversed()
  return <>
    <Issue text={query.error} retry={query.refresh}/>
    {(latest || outputs.length > 0) && <section aria-label="交付成果" className="v2-order-outputs">
      <div className="v2-section-head"><h2><V2Icon name="box"/>交付成果</h2></div>
      {latest && <div className="v2-actions">
        <button type="button" className="v2-link" onClick={event => openDocument(noticeDocument(latest), event.currentTarget)}>
          {latest.delivery ? '查看第 ' + latest.delivery + ' 版' : '查看最新交付'}
        </button>
        <ReviseDelivery key={latest.id} record={latest} changed={query.refresh}/>
      </div>}
      <details open={!latest}><summary>全部文件记录（{outputs.length}）</summary>
      <div className="v2-card">{outputs.map(row => <button type="button" className="v2-row" key={outputSourceKey(row)}
        onClick={event => openDocument(workspaceDocument(job.workspaceId, {...row, orderId:job.id},
          sessions.find(s => s.id === row.sessionId)?.title ?? job.title), event.currentTarget)}>
        <span className="v2-row-title"><strong>{row.attachment.label}</strong><V2Icon name="next"/></span>
        {row.at && <small>{readableTime(row.at)}</small>}</button>)}</div>
      </details>
    </section>}
  </>
}
