/** Owner wording may narrow an order but never grants additional authority.
 * Inspect only the current instruction, not history, a linked document or a model's reply. */
export function requestsReadOnly(text: string): boolean {
  return /只读|(?:撤销|撤回|收回|取消)(?:项目|写入|访问|操作|全部|所有|登录)?(?:权限|授权)|(?:仅|只)(?:使用|用)公开(?:材料|资料|信息)|禁止登录|不得登录|(?:只|仅)(?:做|进行)?(?:评审|审查|检查|分析|阅读|查看|核查)|(?:别|不要|不得|禁止|先不|暂不)(?:直接|实际)?(?:改|动|修改|写入|写文件|编辑|执行|操作)|(?:改动|修改|写入|实施|执行)(?:需|要|请|先)?等我(?:确认|批准|同意)|\bread[ -]only\b|\breview only\b|\bdo not (?:modify|edit|write)\b/i.test(text)
}

export const READ_ONLY_SCOPE = '本单只读，可查阅材料，报告以正文交回。禁止改动项目、运行写入命令和对外操作。'

/** A report is copied from the delivered answer by the host. The member never receives a file writer. */
export const REPORT_SCOPE = '可读取材料，报告正文由宿主另存到本单的成果目录。禁止修改项目和对外操作。'
export const restrictedTools = (tier?: string) => tier === 'read-only' || tier === 'report-only'
export const externalTool = (name: string) => name.startsWith('mcp__')

export const PROJECT_SCOPE = '仅本单本用途。DSH 可在项目沙箱内用文件工具编辑普通文件，禁止命令和对外操作。无法验证沙箱时只读。Codex 和 Claude Code 仅做只读分析。'
