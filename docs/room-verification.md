# 原生讨论实施与验收

沿用 DSH Web 0.2.2-rc.5 的会话、成员、原生工具调用和收件箱。插件只持久化业务状态。详见 [主人待办](room-p0.md) 和 [成员协作](room-p1.md)。

## 可靠投递

外推沿用现有的单宿主发件箱。发送前向 ops/outbox.json.delivery 原子写入最多六个条目摘要和 accepted 标志。摘要取自稳定业务键、创建时间和公开投递文本。文件不保存推送地址或正文。重启优先恢复本批次，按原顺序移除已回答或撤回项，新提醒进入下一批。HTTP 成功后先持久化 accepted，再分别更新发件箱和房间文件，最后删除记录。若只写完第一个文件，下次调度会在本地补写另一个。主记录提交后，旧房间索引写入失败只报警，下次索引更新或启动时重建。

HTTP 正文格式保持不变。接收端应在同一事务中登记 Idempotency-Key 和业务效果，重复请求返回成功。批次成员变化会生成新键。接收端能按条目处理时，按 X-SuperHub-Items 中逗号分隔的摘要顺序逐项去重，每项对应一条通知，正文可能跨多行。哈希不提供鉴权。接收端忽略这些头时，远端提交与本地 accepted 之间仍可能重复。未提供跨进程互斥或断电持久化保证。记录损坏时先停外推，核对远端再恢复备份，避免盲目删除未知批次。

设置 CHIEF_PAUSE_PUSH=1 后启动可暂停全部外推并保留待发状态。CHIEF_DISABLE_ROOM_CHECKS=1 禁止新建核查和补跑，允许读取既有结果。升级、降级前停写并同时备份 ops/rooms、room-index.json、outbox.json 及其 .delivery 文件。旧版本不能安全处理已撤权会话。

## 单批次恢复示例

原批次 trial 的第二项在重启后中断时，由原调用者发起以下工具调用。使用原始任务和顺序，source 替换成原话标识。第一次成功的分支保持原样，重试相同调用可取回相同结果。每批 2 至 4 项、90 秒、禁止工具，避免独立任务造成额外的外部操作。

```json
{"action":"parallel_check","source":"原话标识","batch":"retry-1","retry_of":"trial","tasks":["核对总数 3+5","核对总数 4+7"]}
```

## 复现

按 P0 说明准备 Node 24、DSH、pnpm 和候选包，导出 CHIEF_ACCEPTANCE_PACKAGE。准备 Playwright 与 Chromium，必要时通过 CHIEF_PLAYWRIGHT_PATH 和 CHIEF_CHROMIUM_PATH 指定模块入口和可执行文件。以下流程使用独立临时目录、真实本机 DSH 和确定性模型。保留原脚本的非零退出状态与输出，单独比较失败原因。

```sh
set -eu
dir=$(mktemp -d)
run() { node --experimental-transform-types "scripts/$1.mjs"; }
baseline=0
CHIEF_ROOM_CASE_EVIDENCE="$dir/current.json" run room-cases-acceptance || baseline=$?
echo "原始脚本退出码 $baseline"
CHIEF_P0_EVIDENCE="$dir/p0.json" run room-p0-acceptance
CHIEF_P1_EVIDENCE="$dir/p1.json" run room-p1-acceptance
CHIEF_BROWSER_DIR="$dir" run room-browser-acceptance
node scripts/room-compare.mjs "$dir/current.json" "$dir/p0.json" "$dir/p1.json" "$dir/browser.json"
```

比较脚本核对原脚本哈希、全部八个检查名、原失败原因和新证据。原脚本仍直接调用两次原生发送、无业务键重发、普通停止和纯文本提问。对应的四条新路径分别为 parallel_check、return_evidence、停止并撤权和 ask_owner。新验收单列，不能算作原始断言通过。真实浏览器验收使用同一台 Chromium 的桌面与移动视口和独立登录上下文。

## 真实模型选测

脚本沿用 acceptance-host.mjs 的模型配置读取方式，需要测试账户的 ~/workspace/dsh/home/profiles/web/cordis.patch.yml 中包含既有 llm-pi-ai 至 agent-default-model 提供商配置段和 zhipu 路由，并提供相应可用凭据。指定模型后会产生真实用量。脚本只使用合成问题，关闭外推，不安装模型探针。缺少配置退出 2，不计为通过。该测试检验明确指定工具时的调用和结果，不能衡量自然对话下的漏登率。

```sh
CHIEF_ROOM_LIVE_MODEL=zhipu/glm-5.3 CHIEF_LIVE_EVIDENCE="$dir/live.json" node --experimental-transform-types scripts/room-live-acceptance.mjs
```
