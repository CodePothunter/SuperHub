/**
 * 「一句话交办」的未读：主人上次看过接口人对话之后，接口人新说的话和新到的提醒。
 * 服务端计数与弹窗显示共用同一套口径（纯函数，网页和手机的客户端也直接引用）。
 */

/** 接口人对话里一条看得见的发言：有正文，或带讨论、工作区、资料导入回执。 */
export interface LiaisonSpeechLike {
  text?: string
  discussions?: readonly unknown[]
  workspaces?: readonly unknown[]
  profileImports?: readonly unknown[]
  inputAttachments?: readonly unknown[]
}
export const hasPublicReply = (reply: LiaisonSpeechLike) =>
  !!(reply.text || reply.inputAttachments?.length || reply.discussions?.length || reply.workspaces?.length || reply.profileImports?.length)

/** 显示在接口人对话里的提醒：旧版工单的提醒（带 ticketId）不在这里。 */
export const liaisonNotice = (notice: { ticketId?: string }) => !notice.ticketId

export interface UnreadSource {
  messages: readonly (LiaisonSpeechLike & { role: 'you' | 'liaison'; time: number; lastTime?: number })[]
  notices: readonly { at: string; ticketId?: string; done?: boolean; readAt?: string | null; legacySeen?: boolean }[]
  discussionResults?: readonly { at: string }[]
}

/** 新提醒以逐条回执为准。旧数据沿用升级前的时间水位。 */
export function unreadNotice(notice: UnreadSource['notices'][number], seenAt: number) {
  if (!liaisonNotice(notice) || notice.done) return false
  return notice.legacySeen || notice.readAt === undefined ? Date.parse(notice.at) > seenAt : notice.readAt === null
}

/**
 * 未读数 = seenAt 之后接口人落定的公开回复（进行中的一轮不算，落定后按最后一次更新的时间算）
 * + 讨论回报 + 仍待处理的提醒。
 */
export function liaisonUnread(view: UnreadSource, seenAt: number): { unread: number; latestAt?: string } {
  let unread = 0, latest: number | undefined
  function count(at: number) {
    if (!Number.isFinite(at)) return
    unread++
    if (latest === undefined || at > latest) latest = at
  }
  for (const message of view.messages) {
    if (message.role !== 'liaison' || !hasPublicReply(message)) continue
    const at = Math.max(message.time, message.lastTime ?? message.time)
    if (at > seenAt) count(at)
  }
  for (const result of view.discussionResults ?? []) {
    const at = Date.parse(result.at)
    if (at > seenAt) count(at)
  }
  for (const notice of view.notices) {
    if (unreadNotice(notice, seenAt)) count(Date.parse(notice.at))
  }
  return { unread, ...latest !== undefined && { latestAt: new Date(latest).toISOString() } }
}

/** 徽标上的数字：超过 99 显示 99+，0 不显示。 */
export const unreadBadge = (count: number): string | undefined => count > 0 ? count > 99 ? '99+' : String(count) : undefined
