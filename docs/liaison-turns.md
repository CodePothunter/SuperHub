# 接口人连续交办与工具开销

接口人沿用工作区工具的真实成功回执。当前委托索引在每次构造提示时重新读取工单、会话分支、汇报方式、受托成员、授权档位、待决定项及当前交付编号。它只引用来源、材料和版本，不保存新的私话、承诺正文或附件内容。当前原话、工作区权限、工具参数校验和宿主执行守卫仍决定能做什么。

本轮明确回复只使用原消息可核实的对象。点明工单号或加引号的工单标题优先于先前回执。进度用 `inspect_resources` 或 `read_order` 查看。短句接续不能自行改派、扩权或把同名工单合成一张。修订仍走原工单的 `follow_order`。

## 可回退实验

对没有引用和附件的独立寒暄、简单算式，宿主在递交消息前暂时隐藏连接器、成员管理和资料整理等工具定义。工作区查询、派单、跟进、记忆查询等仍可用。遇到其他请求保留通常的定义。启动宿主前设置 `CHIEF_LIAISON_FULL_TOOLS=1` 可恢复完整工具列表。

设置 `CHIEF_LIAISON_TIMING=1` 后，宿主为接口人输出 `chief-turn` 行。默认关闭。行里只有阶段、角色、结果类别、毫秒数和计数。快速判断和记忆准备并行，分别记录调用耗时。递交、首次工具动作、首次可见文字和回合结束则从收到聊天请求算起。首次文字忽略思考块和纯工具调用，回合结束记录本轮工具调用次数。此指标不判断文字质量，也不代表幕僚的异步任务已经交付。

## 本地验证

用 Node 24 与 DSH Web 0.2.2-rc.5，在已安装依赖的仓库中运行以下命令。

```sh
pnpm test test/liaison-tools.test.ts test/liaison-turn.test.ts test/personal-memory-native.test.ts test/liaison-edit.test.ts
pnpm build
mkdir -p artifacts
export CHIEF_ACCEPTANCE_PACKAGE="$PWD/artifacts/$(npm pack --ignore-scripts --pack-destination artifacts --silent)"
node scripts/liaison-turn-acceptance.mjs
```

六轮测试使用合成主人发言、真实工具注册与工单存储，裁剪回执后重新打开持久化工单，并用固定的交付回执检查版本。对照脚本在两个独立的 DSH 宿主上使用相同的固定模型响应。五类问题各重复三次，按中位数和 P95 输出毫秒数。样本很小，P95 即该组三个样本中的最大值。

固定脚本验证预期工具在请求中可见、实际能执行，以及工单是否交给了指定成员。工具定义规模取自适配器之前的 `JSON.stringify(request.tools).length`。它无法给出计费 token、真实模型选对工具的概率或线上提速幅度。真实模型和私人历史回放不属于这套离线测试。
