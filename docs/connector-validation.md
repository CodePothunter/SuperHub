# 链接器验收

验收从登录后的网页接口人开始。一次读取成功，只能证明当前对话能访问服务。还要在同一条原生会话里追加更正、确认保存、建立定时安排，再从资料页、人物卡、工单和会话核对实际结果。脚本创建独立的 DSH rc.5 宿主、第二大脑、HTTPS MCP 服务和虚构人物。

## 需要验证的结果

| 场景 | 如何判断通过 |
| --- | --- |
| 建立连接 | 网页从零接入服务，使用密钥区别名。原生注册表能发现服务自己的工具定义，确认连接和加载 Skill 均不触发业务调用。 |
| 私聊读取 | 原制作对话和当前脑的接口人都能获得结果。查询覆盖要求的本地日期，重复提交同一条请求只有一份回执。 |
| 连续更正 | 先读外部笔记，再连续说出别名、笔误、亲属分类和现机构。刷新后原人物卡的 ID 相同，旧事实和无关分类保留，每个别名能找到原卡。 |
| 确认资料 | 用户明确采纳后，用核对页相同的写入路径保存。真实来源和引句可查，目标重名保留待核对，已写入的条目在重试时不重复。 |
| 跨次读取与段落改写 | 两个 MCP 回执带回同一付款和另一笔不同金额的付款。核对两笔分别只出现一次，心理感受和身体状况进入各自旧段，出行经历进入相应主题。比较修改前后的实际文件、无关段落、证据及重启后的待办数量。 |
| 接口人自主办理 | 普通私聊先只读查一张单及负责会话，再让接口人收单、关闭对话。分别从网页读回已完成及已关闭。重启重放后再恢复会话，核对工单状态、另一工作区及原回执。 |
| 回复到点通知 | 回复某次定时通知可采纳其中一份资料或部分条目。多份时先返回可选择的回执，其他通知、已撤下的通知和其他第二大脑无法代为授权。 |
| 定时创建 | 网页私聊发出自然语言要求，设置里出现可启停的真实任务。回执给出下一次运行时间，重复提交不创建第二条。 |
| 定时执行 | 用测试宿主拨钟触发正常时钟和 MCP。取该时区前一天的数据，检查日志标记。有人物事实和待办时产生资料与工单，只需讨论时首问到达正确会话，无匹配时均不产生。 |
| 中断与失效 | 重启后重放同一时段，业务效果不增加。部分成功后重试沿用已登记的去向。停用、撤销密钥、更换服务或工具定义后，旧授权不能再次执行。 |
| 恢复读取 | 启动时等待原生 MCP 管理器完成发现。已发出的只读查询遇临时错误可以重试。缺少只读声明且结果不明的操作保留回执，等待核对。 |
| 通知可见范围 | 对照主人的私聊、公开索引和外部推送。私聊可打开真实来源与去向，推送仅出现运行状态和数量。 |
| 边界 | 其他第二大脑、群聊、非主人背景回合、工具返回内的伪造指令无法取得主人权限。传输凭据留在宿主。错误须有实际回执。 |
| 私聊整理资料 | 给接口人两张已有档案和一条引用，先看再说「合并」。核对两份原文、当前人物页、旧快照和引用。随后交代跨笔记移动一段文字，核对原文、位置以及重启重试后的内容。两次整理都由 DSH 原生文件工具完成。 |
| 主页续接与派单 | 普通主页先查资料，再让一位已加入当前范围的具名幕僚据此交付。核对快速判断实际使用的模型、上下文、负责人、原委托、成果版本和重试次数。未授权的旧记忆留在原范围。 |

## 复现

使用 Node.js 24、DSH `0.2.2-rc.5`、项目锁定的依赖和一个已打包的 SuperHub 候选。确定性模型校验每一个预期副作用。真实模型评测让模型自行选择工具，两者使用同一个生产入口。

```sh
pnpm check
node --experimental-transform-types --test scripts/regression.mjs scripts/workflow-regression.mjs
export CHIEF_ACCEPTANCE_PACKAGE=/absolute/path/to/SuperHub-0.8.3.tgz
node --experimental-transform-types scripts/connector-studio-acceptance.mjs --workflow
CHIEF_STUDIO_LIVE_LIAISON_MODEL=openai-codex/gpt-6.2-sol \
  node --experimental-transform-types scripts/connector-studio-acceptance.mjs --workflow
node --experimental-transform-types scripts/liaison-core-regression.mjs
node scripts/liaison-file-acceptance.mjs
node scripts/liaison-file-acceptance.mjs --legacy-brain --model openai-codex/gpt-6.2-sol
CHIEF_STUDIO_RECONCILIATION_MODEL=openai-codex/gpt-6.2-sol \
  node --experimental-transform-types scripts/connector-studio-acceptance.mjs
node scripts/liaison-lifecycle-acceptance.mjs --model openai-codex/gpt-6.2-sol
node --experimental-transform-types scripts/liaison-routing-eval.mjs \
  --model openai-codex/gpt-6.2-sol --case models,self-report,everyone,profile-submit --runs 3
```

设置 `CHIEF_PLAYWRIGHT_PATH` 和 `CHIEF_CHROMIUM_PATH` 可运行真实桌面与手机网页，检查设置、密钥、资料核对与键盘操作。`scripts/workspace-connectors-ui.mjs` 检查四档宽度，`scripts/schedules-ui-regression.mjs` 检查原有提醒、设置和停用入口。真实模型运行使用本机已配置的模型账号，隔离宿主的订阅刷新已关闭。
