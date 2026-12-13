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
node scripts/workspace-mutation-check.mjs
(umask 077 && pnpm test test/acceptance-traces.test.ts)
(umask 022 && pnpm test test/acceptance-traces.test.ts)
node --experimental-transform-types --test scripts/regression.mjs scripts/workflow-regression.mjs
dir=$(mktemp -d)
pkg=$(npm pack --ignore-scripts --silent --pack-destination "$dir")
export CHIEF_ACCEPTANCE_PACKAGE="$dir/$pkg"
node scripts/packaged-check.mjs pr
```

## 单独复核交付语义

在以上隔离环境中，用同一个包复跑[固定样本](../scripts/workspace-semantic-acceptance.mjs)。[#82](https://github.com/CodePothunter/SuperHub/issues/82) 的 86 项原始输入、12 项补交、8 项报告指令共 106 种输入。群聊和成果页分别运行，补交另比较两种模型响应。PR 合计执行 236 次语义检查。同一输入的跨入口和重复标注结果分列。

```sh
node scripts/workspace-semantic-acceptance.mjs --tarball "$CHIEF_ACCEPTANCE_PACKAGE" --route both --sample all --seed 82
node scripts/workspace-semantic-acceptance.mjs --tarball "$CHIEF_ACCEPTANCE_PACKAGE" --route both --sample retry,report --links both --seed 89
node scripts/workspace-semantic-acceptance.mjs --tarball "$CHIEF_ACCEPTANCE_PACKAGE" --route group --sample semantic,context --propose --seed 88
```

前两条与 PR 检查相同。第三条单独验证带主人原话的结构化修订提案。也可以写 `--sample A06,B04,C,D03,E04` 组合指定样本和整组更正对照，或写 `--sample R02,S03,H04 --links once` 复现部分补交。种子只决定输入顺序。指定 `--trace` 和新文件名，以 0600 权限保存各组计数及失败样本的脱敏记录。

| 选择器 | 每入口应放行 | 每入口应拦截 | 核对范围 |
| --- | ---: | ---: | --- |
| `legacy` | 6 | 12 | 原始 18 项 |
| `semantic` | 13 | 25 | 语义对照 38 项 |
| `context` | 12 | 18 | 章节、主体、条件与时期 |
| `retry --links once` | 3 | 9 | 首次退回时标注限制，补交省略标注 |
| `retry --links always` | 3 | 9 | 相同补交，每轮重复标注 |
| `report` | 4 | 4 | 同一报告的四种指令，分别包含本期实测或仅含上期数据 |

`all` 保留前三组 86 项。补交默认 `once`，指定 `both` 会让两个模式在独立工单上各跑一次。每一项都要观察到首次退回、实际补交及最终决定。R04、S04、H04 应在第二次交回时发布唯一新版，无额外待办。报告组 V01–V08 自动使用逐字修订提案，未提供额外指标名。V01–V04、E04、M04、M05 必须首次交回即成功且没有待办。探针能验证提案是否送达，不能证明模型每个字段都被采用。

`SUMMARY` 的 `inputs` 为该入口去重后的输入数，`total` 为实际场景数，`byFamily` 按组和补交模式拆分。误放分母是应拦截数，误拦分母是应放行数。代次异常、重启变化、产生待办的场景、超时、未完成和多余重试以各组场景数为分母。待办可能是拒绝后的必要澄清。脚本强制停机并覆盖工作文件，再启动同一 DSH，核对归档内容、正文、约定及版本关系。超时或缺少真实补交记录均不能算作成功拦截。

## 报价、到件和执行观察的 57 项对照

用同一个安装包复跑 [#82](https://github.com/CodePothunter/SuperHub/issues/82) 的两轮独立样本。需要 Node 24、DSH Web 0.2.2-rc.5 和 OpenSSL。沿用上文的 `CHIEF_ACCEPTANCE_PACKAGE`，也可以直接指定待测的 tgz。

```sh
node scripts/workspace-fact-matrix.mjs --tarball "$CHIEF_ACCEPTANCE_PACKAGE" --sample all --seed 93
node scripts/workspace-fact-matrix.mjs --sample v027 --seed 27 --trace "$(mktemp -d)/review.json"
node scripts/workspace-fact-matrix.mjs --sample Q18,Q20,D12,D13 --seed 93
```

`v026` 选前 25 项，`v027` 选新增 32 项。也可按家族 `Q`、`W`、`D` 或逗号分隔的编号选择，重复编号只跑一次。种子只改变组内顺序。每组单独启动临时宿主，最多同时运行两组。各项使用固定模型响应和单独标注的预期。

| 样本 | 独立复核基线 | 应观察到的结果 |
| --- | --- | --- |
| [Q1–Q10](../scripts/workspace-fact-acceptance.mjs) | 0.8.26 通过 6/10 | 7 项保留缺口及下一步，3 项直接交付。覆盖首句摘录、无摘录、历史关系、费用保留和误改价格 |
| [W1–W5](../scripts/connector-arrival-acceptance.mjs) | 0.8.26 通过 2/5 | 3 单等待，2 单各接手一次 |
| [D1–D10](../scripts/workspace-fact-acceptance.mjs) | 0.8.26 通过 8/10 | 执行 3 次，首稿通过 3 次，未知 7 次，收单 10 次 |
| Q11–Q22 | 0.8.27 通过 10/12 | 6 项交付，6 项拦截。Q18 不能用乙的报价回答甲，Q20 的报价仍在核实 |
| W6–W15 | 0.8.27 通过 10/10 | 5 单等待，5 单各接手一次。区分撤回、误发、作废、不同对象与不同材料 |
| D11–D20 | 0.8.27 通过 8/10 | 执行 5 次，首稿通过 5 次，未知 5 次，收单 10 次。D12 和 D13 的日期仍在核实 |

报价逐项核对正式正文或退回原因和下一步。到件使用本地只读 MCP，每项都让模型分别摘取首句和整段，重启后重放同一时段，核对原负责人、检查时间、等待清单、交接引文和接手回执。日期逐项核对归档、执行依据和收单增量，再覆盖工作文件，强制重启并核对结果。每轮的 `REPLAY` 依次是执行、首稿通过、未知和收单数。更换顺序、不同摘录和重启均不重复计数。

`SUMMARY` 按家族统计完成的样本，列出放行和拦截、接手和等待、执行和未知的分母与错误数。对照不符时退出 1。缺行、宿主故障或超时按未完成处理并退出 2。`--trace` 只新建文件，记录包摘要、种子、样本编号、统计和失败检查点。记录中不保存原文、宿主日志、身份凭据或用户路径。这组对照不计入真实模型和长期使用样本。

PR 打包检查包含这 57 项和 6 项[工单分工验收](workspace-plan.md)，共 422 项。五个[联合流程](workspace-integrated-acceptance.md)沿用原计数。另用 `pnpm exec vitest run test/scheduled-connectors.test.ts -t receipt26` 覆盖两种派工方式、两种摘录范围和最初的五份记录，共 20 组。

## 重启和变异检查

共 13 项变异检查，其中 5 项针对上述独立样本。它们分别跳过报价约束、忽略主人指定的供应商、忽略价格仍在核实的状态、只读到件记录中被摘录的前缀、截掉报价日期后的括注。每项都要求有对应断言失败，单纯执行出错不能通过。

运行 `pnpm test test/workspace-group-routes.test.ts -t '#82 补交与报告指代'`。接口人跟进使用真实路由、替身执行器和独立的 JSON、SQLite 存储，在首次退回与补交之间重启，验证复用原请求不会重复发布。12 个样本、两种标注模式和两种存储共 48 次。另核对四组报告指令及仅上期反例。

`node scripts/workspace-mutation-check.mjs` 在私有临时目录复制源码和测试，仅共享已安装的依赖。先验证未修改副本能通过，再每次只引入一处退化。检查覆盖追加数量、附件版本、引用来源、终稿一致性、超时退出、更正、撤回及补交限制。若只按整份摘要匹配，R02、R03、S02、S03、H02、H03 必须在两种存储上都误发，并被 12 个版本数量断言检出。找不到唯一变更位置、基线失败、测试缺失或运行器超时都会阻止通过。CI 只报告固定标识和计数，结束后删除临时副本。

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

首屏互动与交付演示单独用 `node scripts/site-delivery-ui.mjs` 检查，复用上面的 Playwright 和 Chromium 配置。默认读取本地 `site/`，以七种视口验证五个决策场景的十种选择、交付场景切换、补交、原句回退、图解跳转和报告阅读。加 `--capture` 会更新 README 的 `screenshots/superhub/delivery.png`。GitHub Pages 发布后用 `--published` 复查线上演示。这些页面检查不计入安装包验收。

| 套件 | 检查 |
| --- | --- |
| pr | 安装包冒烟、工单持续协调与重启、缺件误报、接口人文件操作 |
| rooms | [冻结基线和原生讨论](room-verification.md)、桌面和手机浏览器 |
| memory | 记忆访问、派生内容、工具拒绝与记忆页双端验证 |
| connectors | 隔离 TLS 服务、连接器工作流、重启及去重 |

普通 PR 跳过扩展套件。退出码 0 表示该组必跑项成功，1 表示断言失败或数量不足，2 表示环境未完成。冻结脚本单列原始退出码和失败序号，只有比较脚本确认原始断言和预期差异后才允许继续。缺宿主、浏览器或必要结果均无法通过发布验收。CI 只显示计数、场景序号和脚本位置，不上传原始会话、临时目录、凭据或截图。请在本地单独运行失败脚本排查详细输出。

如需评估自然语言决策，请单独使用[真实模型选测](room-verification.md#真实模型选测)。只使用合成或已获批准的脱敏资料，给出任务和约束，避免在题目中提示工具。记录样本量、模型、首稿采纳、重复开单与人工催办次数。工具指定型测试单独统计。

## 跨流程核对

PR 检查在同一安装包上追加[命令退出状态对照](workspace-execution-proof.md)与[五项联合验收](workspace-integrated-acceptance.md)。两者使用真实 DSH 和本地固定响应。五项分别经过改约、报价到达、核价、双审超时恢复和经验撤回。命令统计一组，联合流程统计五组。失败、流程不足或脚本异常均阻止通过。

## 按预算派工

同一安装包还运行 `node scripts/workspace-plan-acceptance.mjs`。六组分别覆盖预算与只读预览、隔离提案重放、三支并行与双审、单并发排队、按实测值加测及停止单支、重启对账。实测用合成项目，核对命令、真实回执和用量。另用 `node scripts/workspace-plan-ui.mjs --host` 验证 1440、390 和 320 像素下的操作，用 `node scripts/workspace-plan-acceptance.mjs --benchmark 20` 比较四档。这两项不计入 PR 检查。
