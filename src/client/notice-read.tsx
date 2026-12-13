import { V2Icon } from './workspace-v2-elements.tsx'
import { useState } from 'react'
import { api, type ChatView } from './api.ts'

/** Reading is an owner action. Opening a background tab or fetching chat history does not acknowledge it. */
export function NoticeRead({ scope, notice, onRead }: { scope: string; onRead?: () => void; notice: ChatView['notices'][number] }) {
  const [state, setState] = useState<'sending' | 'error' | 'read'>()
  if (notice.readAt || state === 'read') return <small className="notice-read" role="status"><V2Icon name="check"/>已读</small>
  const mark = async () => {
    setState('sending')
    try {
      const result = await api<{scope: string; receipts: {key: string}[]}>('/notices/read', { scope, keys: [notice.key] })
      if (result.scope !== scope || !result.receipts.some(r => r.key === notice.key)) return setState('error')
      setState('read')
      onRead?.()
    } catch { setState('error') }
  }
  return <button type="button" className="v2-link notice-mark" data-error={state === 'error' || undefined} disabled={state === 'sending'} onClick={mark}>
    <V2Icon name="check"/>{state === 'sending' ? '标记中…' : state === 'error' ? '标记失败，重试' : '标为已读'}
  </button>
}
