/**
 * 后台模型槽位：接口人之外的模型调用按时效和判断难度分成四类，每类可以单独选模型和思考深度，
 * 不设时沿用接口人当前的模型（含思考深度）。服务端和设置页共用这份定义。说明见 docs/models.md。
 */
export const BACKGROUND_ROLES = ['quick', 'extract', 'consolidate', 'review'] as const
export type BackgroundRole = typeof BACKGROUND_ROLES[number]

/** 一个槽位的设置：model 写法 provider/model；effort 是该模型的思考深度 id，不设时用模型默认。 */
export interface RoleModel { model: string; effort?: string }
export type BackgroundModels = Partial<Record<BackgroundRole, RoleModel>>

/** 建议的模型档次：light 轻量快速，medium 中等，strong 强。只作提示，不影响默认（默认一律沿用接口人模型）。 */
export type ModelTier = 'light' | 'medium' | 'strong'
export const MODEL_TIER_LABEL: Record<ModelTier, string> = { light: '轻量快速模型', medium: '中等性能模型', strong: '强模型' }

export const BACKGROUND_ROLE_INFO: Record<BackgroundRole, { name: string; uses: string; tier: ModelTier; hint: string }> = {
  quick: { name: '快速判断', uses: '记忆召回的判断与挑选、工单命令判定', tier: 'light', hint: '在接口人回复前同步调用，限时 8 秒，慢了会拖慢每一轮回复' },
  extract: { name: '提取与摘要', uses: '记忆抽取、交付后的经验提炼、资料标签、早报晚报、助手资料导入', tier: 'medium', hint: '后台异步运行、调用量大，用不着最强的模型' },
  consolidate: { name: '整合', uses: '每周经验整理（合并、更正、淘汰经验）', tier: 'strong', hint: '后台定时运行，要通盘比较几十条经验再取舍' },
  review: { name: '审查', uses: '接口人验收审核、编程工具的高危命令审核', tier: 'strong', hint: '判断出错代价大' },
}

export const isBackgroundRole = (value: unknown): value is BackgroundRole => BACKGROUND_ROLES.includes(value as BackgroundRole)

/** 读配置或接口里的槽位表：只留认识的槽位和写全了 provider/model 的项；档位只在模型存在时保留。 */
export function backgroundModelsOf(raw: unknown): BackgroundModels {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const out: BackgroundModels = {}
  for (const role of BACKGROUND_ROLES) {
    const entry = source[role] as { model?: unknown; effort?: unknown } | undefined
    if (!entry || typeof entry !== 'object' || typeof entry.model !== 'string' || !entry.model.includes('/')) continue
    out[role] = { model: entry.model, ...typeof entry.effort === 'string' && entry.effort ? { effort: entry.effort } : {} }
  }
  return out
}

/** 在已存的槽位表上应用改动：model 为空串表示该槽位改回沿用接口人模型。 */
export function mergeBackgroundModels(saved: BackgroundModels | undefined, patch: Partial<Record<BackgroundRole, { model: string; effort?: string }>>): BackgroundModels {
  const next: BackgroundModels = { ...saved }
  for (const role of BACKGROUND_ROLES) {
    const change = patch[role]
    if (!change) continue
    if (!change.model) delete next[role]
    else next[role] = { model: change.model, ...change.effort ? { effort: change.effort } : {} }
  }
  return next
}
