import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { isMessageReply, type MessageReply } from '../core/message-reply.ts'
import { V2Icon } from './workspace-v2-elements.tsx'

interface Selection { key: string; destination: string; reply: MessageReply }

function readSelection(key: string): Selection | undefined {
  try {
    const row = JSON.parse(sessionStorage.getItem(key) ?? 'null') as Partial<Selection> | null
    if (row?.key === key && typeof row.destination === 'string' && isMessageReply(row.reply)) {
      return { key, destination: row.destination, reply: row.reply }
    }
  } catch { /* The reply draft also works without browser storage. */ }
}

function excerpt(text: string) {
  const plain = text.replace(/\s+/g, ' ').trim()
  return plain.length > 180 ? plain.slice(0, 180).replace(/[\uD800-\uDBFF]$/, '') + '…' : plain
}

/** A selected original belongs to this draft and the exact destination/version seen on selection. */
export function useMessageReplyDraft(draftKey: string, destination: string | undefined, field: RefObject<HTMLTextAreaElement | null>) {
  const key = draftKey + ':reply-source'
  const [selection, setSelection] = useState(() => readSelection(key))
  const current = useRef(selection)
  // A roster update can switch the composer between an order and general discussion.
  const activeKey = useRef(key)
  useLayoutEffect(() => {
    if (activeKey.current !== key) {
      activeKey.current = key
      update(readSelection(key))
    }
  }, [key])
  function update(next: Selection | undefined) {
    current.current = next
    setSelection(next)
  }
  const value = selection?.key === key && selection.destination === destination ? selection.reply : undefined
  const stale = !!selection && !!destination && !value
  function remove(restoreFocus = true) {
    const previous = current.current
    update(undefined)
    try {
      if (previous && JSON.stringify(readSelection(previous.key)) === JSON.stringify(previous)) sessionStorage.removeItem(previous.key)
    } catch { /* The draft remains usable in this window. */ }
    if (restoreFocus) field.current?.focus()
  }
  return {
    value, stale, unresolved: !!selection && !destination,
    choose(reply: MessageReply) {
      if (!destination) return
      const next = { key, destination, reply: { ...reply, text: excerpt(reply.text) } }
      update(next)
      try { sessionStorage.setItem(key, JSON.stringify(next)) } catch { /* The draft remains usable in this window. */ }
      field.current?.focus()
      field.current?.scrollIntoView({block:'nearest'})
    },
    cancel: () => remove(),
    sent(sent: MessageReply | undefined) {
      if (sent && current.current?.reply === sent) remove(false)
    },
  }
}

function ReplyCaption({ reply, caption }: { reply: MessageReply; caption?: string }) {
  return <><strong id={caption}>回复{reply.author ? ' ' + reply.author : ''}</strong>
    {reply.text && <span id={caption && caption + '-text'}>{excerpt(reply.text)}</span>}</>
}

export function ReplyDraft({ reply, stale, cancel, sending }: {
  reply?: MessageReply; stale?: boolean; cancel: () => void; sending?: boolean
}) {
  if (!reply && !stale) return null
  return <div className="v2-reply-draft" role="group" aria-label="待发送引用">
    <div className="v2-reply-caption" aria-live="polite">
      {stale ? <span className="v2-reply-draft-issue">会话或版本已切换。请重新选择原消息，或取消引用。</span> : reply && <ReplyCaption reply={reply}/>}
    </div>
    <button type="button" className="v2-reply-cancel" title="取消引用" aria-label="取消引用" onClick={cancel} disabled={sending}>
      <V2Icon name="close"/>
    </button>
  </div>
}

export function MessageReplyQuote({ reply, locate, unavailable, jumping }: {
  reply: MessageReply; locate: () => void; unavailable?: boolean; jumping?: boolean
}) {
  const caption = useId()
  if (reply.unavailable || unavailable) return <small className="v2-quote">原消息已不可查看</small>
  return <button type="button" className="v2-quote v2-reply-caption" aria-label="定位原消息" title="定位原消息"
    aria-describedby={caption + (reply.text ? ' ' + caption + '-text' : '')}
    data-reply-to={reply.source.id} data-reply-kind={reply.source.kind} onClick={locate} disabled={jumping}>
    <ReplyCaption reply={reply} caption={caption}/>
  </button>
}
