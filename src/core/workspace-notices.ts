import type { V2Attachment, V2AttachmentRef, V2Message } from './workspace-v2.ts'

export interface OrderResultNotice {
  id: string
  workspaceId: string
  orderId: string
  sessionId: string
  traceId?: string
  workspaceName: string
  orderTitle: string
  title: string
  at: string
  read: boolean
  kind: 'report' | 'partial' | 'weekly'
  version: string
  /** Monotone within one order and dialogue branch. Older reports remain immutable. */
  delivery?: number
  /** Effective owner requirements when this delivery was published. Unknown for older deliveries. */
  agreement?: import('./workspace-v2.ts').DeliveryAgreementView
  previous?: string
  supersededBy?: string
  canRevise?: true
  messageId?: string
  reportId?: string
  /** The order has been completed since (shown with the result). */
  orderDone?: true
  /** View only: the original links were removed after this report was saved. */
  orderDeletedAt?: string
  sessionDeletedAt?: string
  attachments: (V2AttachmentRef & {version: string})[]
}
export interface ResultNoticeList {
  scope: string
  unread: number
  items: OrderResultNotice[]
  total: number
  nextOffset?: number
}
export interface SavedOrderResults { messages: V2Message[]; attachments: V2Attachment[] }
