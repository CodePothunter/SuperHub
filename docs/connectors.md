# 链你所需 · 链接器的工作机制与安全边界

链接器从一个具体需求开始。比如把一份工作清单的任务标题和到期日期读出来。DSH 和你确认读取哪份清单、要哪些字段，再准备一个可以重复运行的操作。本文以 DSH `0.2.2-rc.5` 的 Web 宿主为准。[DSH rc.5 官方发布](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)

## 从一句需求到一次试运行

1. 打开「设置 → 链接器 → 打开链接器」。告诉 DSH「从我的工作清单读取任务标题和到期日期，只在链接器里显示」，并附上服务的公开 API 文档。DSH 可以在同一场对话问你要读哪份清单，以及需要哪些返回字段。[DSH 原生提问](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/interaction/user-questions/README.md)
2. 准备好草稿后，核对要访问的服务、资源、请求地址、读写方向和输入。需要 API 密钥时，到「密钥区」添加命名密钥或选用已有密钥。公开读取可跳过密钥步骤，在窗口里确认本次操作。手机使用普通局域网 HTTP 时，新增或替换密钥需回到本机 DSH 或通过直接使用 HTTPS 的入口操作。[主人接口和密钥提交](../src/dsh/connector-studio-routes.ts)
3. 开始试运行。回执关联本次操作、方案版本和执行结果。读取成功时可以看到获准字段，例如任务标题和日期。修改输入或目标后，把候选方案试通再更新可用版本。解除绑定后，从原对话重新授权即可继续。[链接器与运行回执](../src/core/connector-studio.ts)

如果需要把结果接进日历，可从「日历 → 管理日历来源 → 使用链接器」打开同一窗口，在对话里指定日历用途和显示范围。授权并试通 HTTPS GET 接口后，日历读取符合范围的日程，可只显示忙闲，也可显示允许的详情。试运行写入操作会向目标服务发送请求。如果回执显示「结果待核对」，应先在目标服务查证是否已写入，再记录核对结果。[日历来源](../src/dsh/workspace-calendar.ts) · [运行回执界面](../src/client/workspace-connectors.tsx)

从「填入示例」开始，可以选「工作清单」或「个人清单」，绑定示例账号并查看回执。解绑后再试，窗口会提示重新授权。示例账号、对话与结果由页面本地生成，刷新即回到空白。[在线互动演示](https://codepothunter.github.io/SuperHub/#connector-demo)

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

替换密钥会更新这个命名项，仍获准的绑定会使用新值。解绑撤回这个链接器的本地使用权，停用会关闭后续调用，删除命名密钥会撤销它的所有本地绑定。在服务商侧撤销 Token 需走服务商自己的入口。已经完成的外部操作仍由服务商记录。[SuperHub 链接器存储与授权](../src/dsh/connector-studio-store.ts) · [DSH 授权流程责任](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/credentials/authorization/README.md)

## 模型能看见什么

模型会接收你在制作会话中发送的文字、它为本次方案读取的公开文档，以及它获准读取的操作回执。回执可以含业务数据。例如你选择显示标题和日期，两项都可能出现在结果样例和供模型核对的回执里。任务名本身也可能敏感。SuperHub 会按方案筛选字段并检查已知密钥和可识别的回显格式。服务返回的任意文本仍可能包含敏感业务内容。[原生会话与回执入口](../src/dsh/connector-studio-native.ts) · [结果投影与凭据过滤](../src/dsh/connector-studio-execution.ts)

制作会话用 DSH 原生工具澄清需求、读取主人提供的公开文档、列出已有 MCP 工具、生成声明式方案和查看回执。SuperHub 限定该会话的工具与模型请求。试运行由主人在窗口触发。HTTP 执行端独立检查当前第二大脑、已授权的方案版本和请求目标，再把需要的密钥送给已确认的公开 HTTPS 接口。它拒绝跳转，并限制响应数据大小。模型拟定的是操作、固定输入与结果字段映射，宿主按这份配置执行。[DSH 工具范围与守卫](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/core/tools/README.md#restrict-tools-per-agent) · [制作会话](../src/dsh/connector-studio-native.ts) · [HTTPS 执行端](../src/dsh/connector-studio-http.ts)

## 已有账号与其他认证方式

DSH rc.5 提供宿主级 MCP 管理器。SuperHub 的 MCP 路径使用宿主已经配置并连接的工具，绑定时核对具体工具，调用前后检查连接身份。连接重建或工具定义变化后，需要重新确认授权。该连接的账号继续由原配置管理。原始成功响应也可能回显凭据。当前版本只为可确认未配置凭据的 HTTP MCP 筛选并回传业务字段。属于插件、命令行进程或带有认证配置的连接只提供运行状态回执。[MCP 桥接](../src/dsh/connector-studio-mcp.ts) · [DSH 凭据引用与轮换](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/mcp/mcp-client/README.md#runtime-templates-and-credentials)

SuperHub 在授权前会把缺少只读保证的 MCP 操作标为「可能写入」。如果调用已经交给 DSH 而未能确认结果，回执会标记「结果待核对」，在主人确认实际结果前暂停再次调用。[运行回执](../src/dsh/connector-studio-store.ts)

DSH 的授权服务可以运行已注册插件提供的登录流程，换码、续期和撤销由对应集成负责。普通 MCP 服务如果只返回 OAuth 授权挑战，rc.5 的管理器会将它显示为连接失败。本窗口的授权入口覆盖命名密钥、公开接口确认及已连通的宿主 MCP 操作。需要厂商 CLI 或浏览器登录的服务，能否接入取决于已有的兼容集成，仍需按服务核对。[DSH 授权服务](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/credentials/authorization/README.md) · [rc.5 MCP 管理器限制](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/mcp/mcp-manager/README.md#known-limitations-and-deferred-work)

## 怎样复核

**公开演示。** 在仓库根目录运行 `python3 -m http.server 8080 --bind 127.0.0.1 --directory site`，打开 `http://127.0.0.1:8080/#connector-demo`。在浏览器「网络」面板保留请求记录，从「填入示例」试到「解除绑定」，再试一次并重新授权。Chromium 已在 1440、850、741、390 和 320 像素宽度用键盘走通流程，检查了模拟输入法组合期间的回车、关闭密钥区后的焦点、深色及减少动态效果。演示交互发出的 API 请求和跨站请求均为 0。[演示脚本](../site/connector-preview.js)

**打包宿主。** 用 `dsh --version` 核对 `0.2.2-rc.5`。给 `CHIEF_ACCEPTANCE_PACKAGE` 指定已打包的候选插件，给 `CHIEF_PLAYWRIGHT_PATH` 指定本地 Playwright 模块，再运行 `node --experimental-transform-types scripts/connector-studio-acceptance.mjs`。在隔离宿主上用一次性测试值验收了两种 HTTP 服务、复用已有 MCP、重启和撤权。测试服务确认只有授权调用收到了密钥和轮换后的值。一次成功响应故意在任务标题里回显密钥，浏览器回执和存储、模型请求、原生会话及资料导出均未出现原文。另用真实 DeepSeek 模型根据现场接口文档创建公开服务链接器，取得一条业务回执。这些测试使用合成服务和数据。[链接器宿主验收](../scripts/connector-studio-acceptance.mjs)
