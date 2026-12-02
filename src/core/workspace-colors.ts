export const WORKSPACE_COLOR_LABELS = {
  indigo: '靛蓝',
  teal: '青绿',
  blue: '海蓝',
  violet: '紫罗兰',
  rose: '玫红',
  amber: '琥珀',
  terracotta: '陶棕',
  olive: '橄榄绿',
} as const

export type WorkspaceColor = keyof typeof WORKSPACE_COLOR_LABELS
export const WORKSPACE_COLORS = Object.keys(WORKSPACE_COLOR_LABELS) as readonly WorkspaceColor[]
export const isWorkspaceColor = (value: unknown): value is WorkspaceColor =>
  typeof value === 'string' && Object.hasOwn(WORKSPACE_COLOR_LABELS, value)
