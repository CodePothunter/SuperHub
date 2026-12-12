# 讨论提醒 P0 验收

基线为 710571347c86c9ca46d3dba1d1f34d8355712289，Node 24、DSH Web 0.2.2-rc.5。原脚本 scripts/room-cases-acceptance.mjs 的 SHA-256 为 260038ddd4452d3ae29476edb65611e59c3763247907a44e53af1de22d048fc3。test/fixtures/room-cases-0.8.2.json 保留改动前的完整结果。

## 运行

在安装好上述 DSH 与 pnpm 的隔离环境中，从仓库根目录运行。默认验收使用模拟模型、本机 HTTP 接收端、临时第二大脑及 DSH 原生会话。请勿开启真实模型选项。两个脚本的结果文件应分开保存。

```sh
pnpm install --frozen-lockfile
pnpm check
dir=$(mktemp -d)
npm pack --ignore-scripts --pack-destination "$dir"
export CHIEF_ACCEPTANCE_PACKAGE="$dir/dsh-chief-0.8.3.tgz"
CHIEF_P0_EVIDENCE="$dir/p0.json" node --experimental-transform-types scripts/room-p0-acceptance.mjs
CHIEF_ROOM_CASE_EVIDENCE="$dir/after.json" node --experimental-transform-types scripts/room-cases-acceptance.mjs
```

P0 脚本应退出 0。原脚本仍会退出 1，保留所有原断言。按检查名称比较，不能只看重复的 T03/T06/T09 编号。原有三项通过的检查应继续通过，正式工单读取回执应从失败转为通过。另外三项属于并行归齐、无键重放与停止后撤权。旧 T09 纯文本问题仍不会触发通知。只有 P0 脚本在探针中开启 CHIEF_P0_DECISION，模拟模型调用原生工具，单独验证真实决策路径。

## 约定

- 讨论负责人通过 chief_room_note 的 ask_owner 登记。沿用 room-action:<id>，问题、首次阅读时间和外推状态共同落在 ops/rooms/<id>.json，旧问题没有 notification 字段，升级不补发。回答沿用 answer-<id>，按原生主人 RPC 和内容验证重试。
- 站内和外推各自独立。外推复用 Outbox 的周期、安静时段和失败上限，只发送通用讨论提示。批内最多六项，同进程共享一次在途发送。接收端已成功、本地尚未记录就强杀时，普通 webhook 仍可能重复收到请求。没有引入跨进程锁。
- 有效主人连接向 /chief/api/notices/read 发送带 x-chief-request 标记的 POST，请求体为当前 scope 和 keys 数组，至多 100 项。服务端返回 scope 和 receipts，每项包含 key 与首次 readAt。重复写入不改时间，无权限或不存在的键不返回。跨房间及发件箱文件分开写入，部分失败时可重复提交。
- GET /chat 输出 readAt，未显式读取时为 null。点击“标为已读”才写入。推送成功、业务处理完成和聊天时间水位均不会替新提醒打已读标记。旧数据继续沿用时间水位计数。v2 对话延续既有旧工单过滤规则。
- 发生推送失败时先检查房间主记录里的 notification 或 ops/outbox.json 中的 push 与 attempts。若发件箱无法解析，暂停外推并保留原文件，恢复备份后重启。降级前停写并备份上述文件。旧版本不会处理新讨论推送状态。
