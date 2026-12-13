# 链你所需 · 链接器的工作机制与安全边界

链接器从一个具体需求开始。比如把一份工作清单的任务标题和到期日期读出来。DSH 和你确认读取哪份清单、要哪些字段，再准备一个可以重复运行的操作。本文以 DSH `0.2.2-rc.5` 的 Web 宿主为准。[DSH rc.5 官方发布](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)

## 从一句需求到一次试运行

1. 打开「设置 → 链接器 → 打开链接器」。告诉 DSH「从我的工作清单读取任务标题和到期日期，只在链接器里显示」，并附上服务的公开 API 文档。DSH 可以在同一场对话问你要读哪份清单，以及需要哪些返回字段。[DSH 原生提问](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/interaction/user-questions/README.md)
2. 准备好草稿后，核对要访问的服务、资源、请求地址、读写方向和输入。需要 API 密钥时，到「密钥区」添加命名密钥或选用已有密钥。公开读取可跳过密钥步骤，在窗口里确认本次操作。手机使用普通局域网 HTTP 时，新增或替换密钥需回到本机 DSH 或通过直接使用 HTTPS 的入口操作。[主人接口和密钥提交](../src/dsh/connector-studio-routes.ts)
3. 开始试运行。回执关联本次操作、方案版本和执行结果。读取成功时可以看到获准字段，例如任务标题和日期。修改输入或目标后，把候选方案试通再更新可用版本。解除绑定后，从原对话重新授权即可继续。[链接器与运行回执](../src/core/connector-studio.ts)

如果需要把结果接进日历，可从「日历 → 管理日历来源 → 使用链接器」打开同一窗口，在对话里指定日历用途和显示范围。授权并试通 HTTPS GET 接口后，日历读取符合范围的日程，可只显示忙闲，也可显示允许的详情。试运行写入操作会向目标服务发送请求。如果回执显示「结果待核对」，应先在目标服务查证是否已写入，再记录核对结果。[日历来源](../src/dsh/workspace-calendar.ts) · [运行回执界面](../src/client/workspace-connectors.tsx)

从「填入示例」开始，可以选「工作清单」或「个人清单」，绑定示例账号并查看回执。解绑后再试，窗口会提示重新授权。示例账号、对话与结果由页面本地生成，刷新即回到空白。[在线互动演示](https://codepothunter.github.io/SuperHub/#connector-demo)

### 在网页添加远程 MCP

把服务的 HTTPS MCP 地址和用途发给 DSH，或在原对话中打开「添加 MCP 服务」。核对服务名称、地址和认证方式。需要 Bearer 认证时，从密钥区选择已保存的别名。登录主人的网页版可以完成这一步。

点「连接并授权」确认这条链接器的使用范围。状态显示在标题旁，工具清单可在「MCP 服务详情」展开。此后可以在链接器对话或当前第二大脑的接口人私聊交代要做的事。DSH 使用服务发现的工具执行请求并返回结果。服务可能具备写入权限，会在确认连接时提示。较早的连接可打开「确认使用范围」启用直接调用。

如果希望把外部笔记里的人物事实纳入「对我的了解」，可以在接口人私聊直接说明来源、时间范围和用途。接口人读取获准的服务后，会在最新回复附上「核对资料」。打开即可查看来源、引用和建议的档案。采纳条目后写入对应档案。也可以在后续私聊让接口人把这一份核对资料采纳。遇到同名人物或缺少可核对的引句，相应条目留在核对页。你在对话里亲口更正的别名、关系、分类和归属，可直接写到原先的人物卡。

接口人也可以用 DSH 的原生文件工具处理当前第二大脑里的工作资料。比如你确认两份档案指向同一个人，接口人可以读两份原件、整理内容、更新关联记录。笔记、项目文档与会议资料也能这样跨文件整理。已连接服务的调用范围由该链接器的授权决定，本地资料的改动由当前私聊交代。

文件授权按资料目录生效，覆盖 `people`、`lines`、`ledger`、`meetings`、`notes`、`decisions`、`journal` 和 `projects`，包括你在这些目录下存放的隐藏资料。显式选定只读时，文件工具只能查阅。链接器密钥由宿主凭据服务保管。

### 从接口人交代定时工作

例如「每天 10 点读昨天的日志，只看以当天日志标签开头的笔记。把人物资料交我核对，有明确待办时在图样工作区建单」。创建回执给出下一次运行时间。打开「设置 → 定时安排」可以查看、停用、恢复或删除。执行发生在运行 DSH 的主机上，并按工作区时区计算前一日。

SuperHub 的同一个定时时钟叫醒这项安排。DSH 模型根据你保存的要求和服务自己的工具定义组织查询、判断哪些记录符合条件，再选择获准的去向。读取外部服务与在 SuperHub 内部建立资料、工单、会话属于不同操作。宿主核对连接、读取工具和目标，每个时段保留自己的执行回执。服务或工具发生变化时，安排会报告实际原因。[定时执行](../src/dsh/scheduled-connectors.ts) · [时段与回执](../src/dsh/schedules.ts)

收到「核对资料」回执后，可以查看整理模型如何用这段日志更新已有档案。重读到同一事件时，核对页会列出对应的已有记录。有新细节时，先展示原段落和修改后的全文，包括原有事实与新增条件。原始引句和服务回执可单独查看。在网页采纳，或明确让接口人采纳，都按同一份建议核对目标并保存。[资料核对](../src/dsh/assistant-import.ts)

### 从哪一个时段恢复

外部操作的结果不明确时，定时安排会暂停。点异常提醒或「设置 → 定时安排 → 核对回执」，先对照原时段、目标服务和操作记录。打开回执本身不会重试。

假设周一的结果存疑，周二和周三的时段也已到期。在「核对写入结果」里按你查到的事实处理。

| 目标服务里的记录 | 选择 | 接下来会怎样 |
| --- | --- | --- |
| 周一已写入 | 确认已写入 | 跳过周一，从周二开始逐时段补跑 |
| 确定周一未写入 | 确认未写入 | 从周一开始逐时段补跑 |
| 暂时查不清 | 保持暂停 | 等拿到依据再确认，避免重复操作 |

普通连接故障先点「查看链接器」检查连接和授权。若旧记录无法唯一对应原回执，先核对操作历史，避免猜测结果。[试试两种恢复路径](https://codepothunter.github.io/SuperHub/#quick-demo)

### 在对话使用 Skill

用「使用 Skill」从 DSH 已注册且允许调用的选项中选择。Skill 提供工作步骤、工具选择和结果整理方式。定时读取使用同一链接器下已启用的 MCP 读取工具，也会参考挂在该链接器上的 Skill。Skill 来源或正文版本发生变化时需要重新选择。Skill 的安装和脚本运行由 DSH 原生环境管理。[DSH rc.5 Skill 注册表](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/skill/skill/README.md)

## Token 给了谁

```mermaid
flowchart LR
    Chat["链接器对话"] -->|目标与公开文档| Model["DSH 模型"]
    Model -->|操作草稿由你确认| Host["SuperHub 受托执行端"]
    Form["独立密钥区"] -->|专用提交| Store["DSH 凭据服务"]
    Store -->|授权检查通过后取用| Host
    Host -->|固定目标与操作| Service["获准的服务"]
    Service -->|业务响应| Host
    Host -->|筛选后的业务字段与回执| Window["链接器窗口"]
    Host -->|可供本会话核对的回执| Model
```

密钥区经单独的主人接口把原文写入 `ctx.credentials` 的结构化凭据记录。SuperHub 的登记只保存密钥别名、使用关系和内部引用。浏览器读回别名、状态与绑定。普通对话会检查可识别的密钥格式。没有标记的密钥有可能看上去和普通文字一样。请把 Token 填入密钥区，把服务说明和需求发在对话里。[密钥接口](../src/dsh/connector-studio-routes.ts) · [文字检查](../src/core/connector-studio.ts) · [DSH 凭据记录接口](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/credentials/credentials/src/index.ts#L212)

DSH 本地凭据服务默认把值保存在宿主主目录的 `.credentials.yaml` 中。未设置 `DSH_HOME` 时，默认主目录为 `~/.dsh`。POSIX 下默认使用仅所有者可读写的文件权限。同一系统用户下有文件访问权的进程仍能读这个文件。链接器依靠制作会话的工具范围、宿主执行检查及受托凭据路径建立应用内边界。[DSH 本地凭据与文件权限](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/credentials/credentials-local/README.md#who-can-read-the-file) · [SuperHub 制作会话的工具和请求检查](../src/dsh/connector-studio-native.ts) · [数据流图解](https://codepothunter.github.io/SuperHub/superhub-design.html#connector-security)

替换密钥会更新这个命名项。已授权的 HTTPS 操作会读取新值。使用该别名的远程 MCP 需要重新连接并确认工具授权。解绑撤回链接器的本地使用权，停用会关闭后续调用，删除命名密钥会撤销它的所有本地绑定。在服务商侧撤销 Token 需走服务商自己的入口。已经完成的外部操作仍由服务商记录。[SuperHub 链接器存储与授权](../src/dsh/connector-studio-store.ts) · [DSH 授权流程责任](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/credentials/authorization/README.md)

## 模型能看见什么

模型会接收你在链接器对话中发送的文字和用于完成请求的业务结果。直接调用保留服务返回的文本及结构化数据，宿主管理的真实凭据及连接令牌留在宿主。固定方案可按保存的结果字段返回数据。[原生会话与回执入口](../src/dsh/connector-studio-native.ts) · [业务结果与宿主凭据处理](../src/dsh/connector-studio-execution.ts)

制作会话用 DSH 原生工具澄清需求、读取主人提供的公开文档、列出已有 MCP 工具、生成声明式方案和查看回执。SuperHub 限定该会话的工具与模型请求。试运行由主人在窗口触发。HTTP 执行端独立检查当前第二大脑、已授权的方案版本和请求目标，再把需要的密钥送给已确认的公开 HTTPS 接口。它拒绝跳转，并限制响应数据大小。模型拟定的是操作、固定输入与结果字段映射，宿主按这份配置执行。[DSH 工具范围与守卫](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/core/tools/README.md#restrict-tools-per-agent) · [制作会话](../src/dsh/connector-studio-native.ts) · [HTTPS 执行端](../src/dsh/connector-studio-http.ts)

## 已有账号与其他认证方式

新服务由 DSH rc.5 原生 MCP 管理器在 SuperHub 的私有作用域内连接。SuperHub 在宿主读取已选别名，将认证请求固定到主人确认的公开 HTTPS 地址。服务注册、工具和授权随当前第二大脑管理。接口人私聊经当前主人的请求调用同一份授权和运行记录。业务结果送回发起请求的对话。[原生 MCP 管理器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/mcp/mcp-manager/README.md) · [SuperHub 的宿主接入](../src/dsh/connector-studio-managed-mcp.ts) · [接口人调用桥](../src/dsh/liaison-connectors.ts)

已有的宿主 MCP 连接继续使用原账号配置。绑定时核对具体工具，调用前后检查连接身份。连接重建或工具定义变化后，需要重新授权。当前版本为可确认无凭据的公开 HTTP MCP 筛选并回传业务字段。带认证的已有连接、插件连接和命令行进程提供运行状态回执。[已有 MCP 桥接](../src/dsh/connector-studio-mcp.ts)

SuperHub 在授权前会把缺少只读保证的 MCP 操作标为「可能写入」。如果调用已经交给 DSH 而未能确认结果，回执会标记「结果待核对」，在主人确认实际结果前暂停再次调用。[运行回执](../src/dsh/connector-studio-store.ts)

DSH 的授权服务可以运行已注册插件提供的登录流程，换码、续期和撤销由对应集成负责。远程 MCP 添加表单覆盖无需认证和已有 Bearer 别名。服务需要 OAuth 或厂商 CLI 时，访问由对应的 DSH 集成提供。[DSH 授权服务](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/credentials/authorization/README.md) · [rc.5 MCP 管理器限制](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/mcp/mcp-manager/README.md#known-limitations-and-deferred-work)

回复某次到点通知，可以让接口人采纳这次的一份资料或部分条目。主人的私聊可查看执行摘要和实际去向。外部推送仅显示运行结果和数量。遇到临时错误，明确标为只读的查询会按该时段重试。

## 怎样复核

**公开演示。** 在仓库根目录运行 `python3 -m http.server 3000 --bind 127.0.0.1 --directory site`，打开 `http://127.0.0.1:3000/#connector-demo`。在浏览器「网络」面板保留请求记录，从「填入示例」试到「解除绑定」，再试一次并重新授权。Chromium 已在 1440、850、741、390 和 320 像素宽度用键盘走通流程，检查了模拟输入法组合期间的回车、关闭密钥区后的焦点、深色及减少动态效果。演示交互发出的 API 请求和跨站请求均为 0。[演示脚本](../site/connector-preview.js)

**打包宿主。** 用 `dsh --version` 核对 `0.2.2-rc.5`。给 `CHIEF_ACCEPTANCE_PACKAGE` 指定已打包的候选插件，给 `CHIEF_PLAYWRIGHT_PATH` 指定本地 Playwright 模块，再运行 `node --experimental-transform-types scripts/connector-studio-acceptance.mjs`。在隔离宿主上用一次性测试值验收了两种 HTTP 服务、复用已有 MCP、重启和撤权。测试服务确认只有授权调用收到了密钥和轮换后的值。一次成功响应故意在任务标题里回显密钥，浏览器回执和存储、模型请求、原生会话及资料导出均未出现原文。另用真实 DeepSeek 模型根据现场接口文档创建公开服务链接器，取得一条业务回执。这些测试使用合成服务和数据。[链接器宿主验收](../scripts/connector-studio-acceptance.mjs)

用连续的接口人对话、定时拨钟和真实工作区结果复测，可对照完整的验收矩阵。[链接器验收与评测命令](connector-validation.md)
