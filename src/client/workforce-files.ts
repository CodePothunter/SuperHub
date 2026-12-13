import { WORKFORCE_LIMITS } from '../core/workforce-limits.ts'
import type { GroupMemberState } from '../dsh/workspace-v2.ts'

const {count,bytes,total} = WORKFORCE_LIMITS
const limits = `每次最多 ${count} 个附件，单个最多 ${bytes / 1024} KiB，合计最多 ${total / 1024 / 1024} MiB。`
export const WORKFORCE_FILE_NOTE = '工作节点可接收获准使用的群附件，回传最终回复中用项目相对路径链接的 Markdown、纯文本或 HTML 文件。每个方向' + limits

/** The center can still accept these files for local members. The host checks the final authorized set per receiver. */
export function workforceFileHint(members: readonly Pick<GroupMemberState,'location'|'deviceName'|'online'|'files'>[] | undefined, sizes: readonly number[]) {
  if (!sizes.length) return
  const remote = members?.find(member=>member.location)
  if (!remote) return
  const name = remote.deviceName ?? '工作节点'
  if (!remote.online) return name + ' 已离线，暂时无法接收附件。'
  if (!remote.files) return name + ' 仅支持文字。请更新节点插件后再发送附件。'
  const tooLarge = sizes.length > count || sizes.some(size=>size > bytes) || sizes.reduce((sum,size)=>sum+size,0) > total
  return (tooLarge ? '这些附件超出跨机传输限制。' : '') + '发往 ' + name + ' 时，' + limits
}
