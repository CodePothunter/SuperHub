# 打包插件验收

`Check` 在 Node 24、pnpm 11.25.0 上先做类型检查、全量测试、构建、权限测试和两个 Node 回归。全量测试包含工单路由、消息重放和未读计数的回归。安装的 DSH 版本来自 `package.json` 的 `engines.dsh`。每次构建只打一个包，同一任务的各项检查都使用这个包。

打包场景覆盖缺件终稿、无下一步的恢复、修订重放、DSH 双分支独立核查与图文归档、401 条提醒与跨端已读。旧验收路径使用全量测试中的群聊和单人 API 夹具，验证旧消息无法收掉新要求。当前 DSH 默认启用持续协调，打包脚本不模拟旧版运行时开关。

## 跨流程回归

运行 `pnpm test test/workspace-group-routes.test.ts -t '总览 #58'`。同一条委托分别用默认 JSON 和离线切换的 SQLite 办理。测试先问答，再点名和收窄材料。初稿缺图时补做，改稿中重启并重放请求，核对新旧图片字节、未读数和过期收单。这里使用真实存储和路由，成员与重启由夹具模拟。

打包检查另在临时 DSH 中验证两个无工具核查分支、唯一终稿、重启后源文件变化与读取归档。首页跨设备答复和版本对照见[注意力回归](attention.md)，经验与撤权由独立测试覆盖。所有场景均使用合成数据。

## 本地运行

在仓库根目录执行。需要先把对应版本的 `dsh` 放到 PATH。所有自动化用合成资料和固定模型输出。在隔离的 HOME 中启动独立 DSH 实例，无需个人配置或商业模型凭据。

```sh
set -eu
pnpm install --frozen-lockfile
pnpm check
(umask 077 && pnpm test test/acceptance-traces.test.ts)
(umask 022 && pnpm test test/acceptance-traces.test.ts)
node --experimental-transform-types --test scripts/regression.mjs scripts/workflow-regression.mjs
dir=$(mktemp -d)
pkg=$(npm pack --ignore-scripts --silent --pack-destination "$dir")
export CHIEF_ACCEPTANCE_PACKAGE="$dir/$pkg"
node scripts/packaged-check.mjs pr
```

## 单独复核交付语义

在以上隔离环境中，用同一个包复跑[仓库已收录的 86 项输入](../scripts/workspace-semantic-acceptance.mjs)。[#82](https://github.com/CodePothunter/SuperHub/issues/82) 另有 12 项补交对照，复跑方法见该议题的折叠附录。这组对照未计入 0.8.24 的 289 项安装包验收。

```sh
node scripts/workspace-semantic-acceptance.mjs --tarball "$CHIEF_ACCEPTANCE_PACKAGE" --route both --sample all --seed 82
node scripts/workspace-semantic-acceptance.mjs --tarball "$CHIEF_ACCEPTANCE_PACKAGE" --route group --sample semantic --propose --seed 82
node scripts/workspace-semantic-acceptance.mjs --tarball "$CHIEF_ACCEPTANCE_PACKAGE" --route both --sample context --seed 88
node scripts/workspace-semantic-acceptance.mjs --tarball "$CHIEF_ACCEPTANCE_PACKAGE" --route group --sample context --propose --seed 88
```

`all` 覆盖三轮 86 个独立标注样本。`legacy` 选择原始 18 项，`semantic` 保留第二轮 38 项，`context` 选择 0.8.23 复核新增的 30 项。也可写 `--sample A06,B04,C,D03,E04` 组合指定样本和整组更正对照。种子用于稳定复现顺序。指定 `--trace` 和新文件名可仅保存脱敏的失败信息。每条路径单独统计误放和误拦。脚本强制重启并覆盖工作文件，核对归档、正文和版本关系。超时或缺失运行证据均不能算作成功拦截。

`SUMMARY` 中的 `byFamily` 分列各组。新增组有 18 个应拦截样本和 12 个应放行样本。`clarifications` 统计关联待办，并不表示误拦。E04、M04、M05 还必须首次交回即成功且没有待办。结构化提案模式检查探针确实应答，并通过最终正文与归档核对处理结果。它不证明每个字段都被采用。宿主如何处理提议的指标名与来源关系另由路由和纯函数测试独立注入验证。

## 发布前

在待发布提交所在分支手动运行 GitHub Actions 的 Check。它会在 PR 检查后安装 Chromium 并执行扩展验收。也可以在本地继续下面的步骤。自备 Chromium 时可以额外设置 CHIEF_CHROMIUM_PATH。

```sh
npm install --prefix "$dir/ui" --no-fund --no-audit playwright@1.62.1
export CHIEF_PLAYWRIGHT_PATH="$dir/ui/node_modules/playwright/index.mjs"
export PLAYWRIGHT_BROWSERS_PATH="$dir/browsers"
"$dir/ui/node_modules/.bin/playwright" install chromium
node scripts/packaged-check.mjs rooms
node scripts/packaged-check.mjs memory
node scripts/packaged-check.mjs connectors
```

交付演示单独用 `node scripts/site-delivery-ui.mjs` 检查，复用上面的 Playwright 和 Chromium 配置。默认读取本地 `site/`，以五种视口验证场景切换、补交、原句回退、图解跳转和报告阅读。加 `--capture` 会更新 README 的 `screenshots/superhub/delivery.png`。GitHub Pages 发布后用 `--published` 复查线上演示。这些页面检查不计入安装包验收。

| 套件 | 检查 |
| --- | --- |
| pr | 安装包冒烟、工单持续协调与重启、缺件误报、接口人文件操作 |
| rooms | [冻结基线和原生讨论](room-verification.md)、桌面和手机浏览器 |
| memory | 记忆访问、派生内容、工具拒绝与记忆页双端验证 |
| connectors | 隔离 TLS 服务、连接器工作流、重启及去重 |

普通 PR 跳过扩展套件。退出码 0 表示该组必跑项成功，1 表示断言失败或数量不足，2 表示环境未完成。冻结脚本单列原始退出码和失败序号，只有比较脚本确认原始断言和预期差异后才允许继续。缺宿主、浏览器或必要结果均无法通过发布验收。CI 只显示计数、场景序号和脚本位置，不上传原始会话、临时目录、凭据或截图。请在本地单独运行失败脚本排查详细输出。

如需评估自然语言决策，请单独使用[真实模型选测](room-verification.md#真实模型选测)。只使用合成或已获批准的脱敏资料，给出任务和约束，避免在题目中提示工具。记录样本量、模型、首稿采纳、重复开单与人工催办次数。工具指定型测试单独统计。
