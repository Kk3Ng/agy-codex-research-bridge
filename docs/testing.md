# 测试报告

## 后台投递与文字问答（2026-12-07）

Windows 商店版附带的 Codex CLI 0.174.0-alpha.17。在独立 Worker 目录创建短对话、结束持有进程后投递文字，原生队列返回 `queued`。验收用另一个 App Server 恢复原对话，代替系统链接打开桌面的步骤。Codex 在该轮提出 A/B 问题，桥接按消息标识读回原问题，用新的 key 投递选项 B，再按新轮次读回指定答案。该用例覆盖了返回 `list_turns is not supported yet` 的旧式历史。另用已安装的全局 MCP 查询两条桌面历史投递，分别匹配到已完成和已中断的轮次。

AGY 重载后显示 12 个已启用工具。57 项自动测试通过。桌面前台切换由系统处理，本次隔离验收没有在用户的真实项目对话中派发任务。

## 桌面投递验收（2026-12-02）

在 Windows 的两个真实 Codex App Server 进程间测试。原进程持有临时对话，另一进程直接 resume 收到 active writer 错误。通过全局 MCP 的 `codex_send_to_desktop` 投递后，原进程保持在线并完成指定的回声回复。完成后用原 key 再次调用得到相同回执，原生队列为空。AGY 单独重载全局服务后，已启用工具列表中可见该工具。

## AGY 桌面多项目与跨轮验收（2026-12-01）

Windows 上通过 AGY 桌面界面创建临时项目并发送合成任务。使用旧通用服务名时，健康检查返回另一个项目的目录和绑定对话。发现不匹配后停止了该次验收。以下结果来自独立测试目录。

| 场景 | 实测结果 |
|---|---|
| AGY 工具发现 | 安装器先生成项目专属服务名，再用 AGY 打开该项目。Gemini 首次报告缺少工具。明确允许其使用内置工具发现后，界面显示调用了专属服务的健康检查，校验了预期项目目录。 |
| AGY 两轮委派 | 同一个只读 Worker 使用 `gpt-6.2-sol`。第一轮以 low 记住测试口令并回复「收到」，随后使用 configure 切到 high。第二轮仅询问上一轮口令，实际返回 `ZEBRA-417`。桥接状态库中两项任务均已完成。 |
| 服务重连与模型切换 | 官方 MCP SDK 在另一个隔离项目执行第一轮后关闭连接，重新启动桥接，以原幂等键取回原 Task ID。将同一 Thread 从 `gpt-6.2-sol / low` 切至 `gpt-6.2-astra / xhigh`，第二轮准确返回第一轮随机生成的口令。 |
| 配置与进程退出 | 安装自检取得项目实际注册的 9 个工具，核对只读配置、GPU 默认屏蔽及无旧对话绑定。stdio 关闭后，受检的桥接及 Codex App Server 均已退出。 |
| 故障注入 | 4 项新增回归在修复前全部失败，修复后通过。覆盖预检取消时断线、额度暂停唤醒、中断回包丢失后解锁队列、过时历史覆盖完成通知。类型检查和全部 38 项自动化测试通过。 |

桌面测试经 AGY 界面发起。额度和通信故障使用模拟 App Server 注入。测试未运行 GPU 计算。

## 运行后切换 Worker 配置（2026-12-01）

Windows 类型检查与 34 项自动测试通过。真实 App Server 在临时历史目录中沿用同一 Thread ID，回读到 `gpt-6.2-astra / xhigh / workspaceWrite`，随后回读到 `gpt-6.2-sol / high / readOnly`。此次原生测试为登录和模型目录提供测试数据，聚焦原生会话与沙箱设置，没有发起模型推理。原生终端在 GPU 开关关闭时读到 CUDA/HIP 掩码 `-1/-1`，开启时读到测试宿主的 `2/1`。该项验证只读取环境，没有运行 GPU 计算。

## 项目目录与指定对话（2026-11-30）

Windows 类型检查与 29 项自动测试通过。安装回归覆盖直接使用 AGY 项目、改用其他目录、保留其他 MCP 服务、切换新旧会话及恢复先前的调度库。调度测试用模拟协议检查旧轮未结束时拒绝派发、重启后新 Turn 仍指向同一 ID，以及两个桥接实例不能同时占用同一旧对话。

在单独的临时历史目录里，真实官方 App Server 按原 ID 恢复了具名测试 Thread，保留原标题，并回读了新指定的工作目录。SDK 加载实际生成的 AGY 项目注册，独立模式返回 9 个工具，旧对话模式返回 8 个。此次原生测试未使用个人历史或发起模型推理；AGY 客户端中的实际多轮流程仍待验证。

### 桌面侧栏隔离回归（2026-11-30）

原生 App Server 在桥接专用目录保存测试 Thread，重启后用原 ID 成功恢复。另一个独立 App Server 无法按该 ID 恢复，Codex Desktop 侧栏也未出现该会话。类型检查与 26 项自动测试通过。该项验证只覆盖会话隔离和恢复。

以下为 2026-11-30 的 Windows 验收记录。环境为官方 Codex CLI 0.171.0-alpha.13.2、Node 24.14.0、Vitest 4.1.12。带模型推理的对照与 Harness 测试在引入独立历史目录前使用 ChatGPT 登录完成。

## 已执行

| 项目 | 证据与结果 |
|---|---|
| 类型与自动测试 | npm run check 通过。普通 Windows 用户环境 Vitest 25/25 通过，覆盖同名配置校验、拒绝 API key、独立 Thread、同一线程串行、消息隔离、批量回滚、幂等冲突、早到事件、分页、限时等待、审批、超时、预算、模型改道、限额、网络退避、发送后断线、重启、目录联接、独立进程环境及官方 SDK 调用。受限开发沙箱禁止创建目录联接，该项在普通用户环境实测 |
| 实际安装配置 | node scripts/check-install.ts .swarm 通过。SDK 加载实际生成的 AGY 工作区条目，获得 9 个工具、10 个可见模型、chatgpt 登录和 3 个白名单工作目录。关闭 MCP 后按 PID 检查，本次桥接和 App Server 均已退出 |
| 真实模型与会话 | gpt-6.2-astra / low 成功创建并回读设置；实际产生最终消息与官方 token 事件。MCP 服务重启后，用同一 Worker 恢复原 Thread |
| 两个同时执行的 Worker | 两个不同的 Thread 及 Turn 同时 running。向第一个 Turn 发送 steer 后得到 21；另一个收到 interrupt 后终态为 interrupted |
| 原生子 Agent | 真实父任务要求用一个原生子 Agent 计算 7×8。返回 56，同时捕获 2 个 subAgentActivity 和 1 个 collabAgentToolCall 完成事件。父 Thread 的官方累计 token 快照为 69373；不能据此分解子 Agent 的独立账单 |
| 原生 Goal | 在测试线程设 1000 token 预算，get 返回 active 与相同预算，随后 clear 返回 cleared=true。未运行至触发预算停止 |
| 空 Thread 和异常退出 | 最初实测未命名空 Thread 退订后报 no rollout found。改为创建时调用公开 thread/name/set；不提交推理即可退订并恢复。强制终止本次自检专用 App Server 后，新 PID 恢复原 Thread ID |
| Windows 终端与真实产物 | 首次失败，原生错误为 registered Core process has no package identity，模型报告未写入。改用官方 MCP SDK 默认子进程环境及必要系统变量后，原生 command/exec 在同一沙箱返回 5。重跑独立写入测试，Worker 修正首次计算写出的 null，桥接索引到新 JSON；验收脚本独立读盘核对 median=5。保留了两次任务记录 |
| Skills、说明和原生工具 | skills/list 在不同验收工作目录分别返回 52 和 15 个 Skill；mcpServerStatus/list 返回 4 项。放置测试 AGENTS.md 后，原生 instructionSources 报告了两个 AGENTS.md 条目 |
| 额度、故障、超时 | 故障注入验证额度耗尽后拒绝新任务、未收到官方恢复信号时拒绝解锁；未知发送结果只对账，证据不足会冻结。等待可提前完成及取消；执行超时通过 turn/interrupt。没有故意耗尽真实订阅或人为制造公网故障 |
| 安全与费用路径 | 模型经官方 App Server，源码未直接调用模型 API；对照与子 Agent 使用了真实订阅推理。安装自检、查状态与结果没有提交 turn/start。未读取账单，未测精确费用 |

## 与直接调用官方 App Server 对照

同一台机器、相同只读工作目录、模型、effort 和任务文本，两条独立新 Thread，顺序运行。桥接组使用官方 MCP SDK；直接组通过原生 App Server JSON-RPC 提交。使用“中位数=4”的固定输出要求测试交付正确性。任务提示本身包含预期答案，因此这项结果不能评价推理质量。不包含 Gemini 规划或真实 AGY 渲染时间。

| 观测 | MCP 桥接 | 直接 App Server |
|---|---:|---:|
| 从发起提交至取得结果，毫秒 | 15988 | 10245 |
| 官方 totalTokens | 21594 | 23022 |
| inputTokens | 21563 | 22991 |
| cachedInputTokens（已包含于输入） | 8704 | 15488 |
| outputTokens | 31 | 31 |
| 返回结果 | 中位数=4 | 中位数=4 |

两组均未计入创建 Thread 的时间。桥接时间包含入队、认证/额度预检与 MCP 返回。初次对照时，两端继承的进程环境未完全统一，原生上下文和缓存命中也不同。单样本无法分离负载、缓存和桥接开销，更不能据此估算长期速度、科研质量或节费率。后续已统一子进程环境，并独立实测终端和产物链路；没有再次运行双组计时。

## 复现

```sh
npm run check
npm test
npm run setup -- .swarm
node scripts/check-install.ts .swarm
npm run probe
```

用独立测试安装目录运行需要原生状态库的验收。先 `node scripts/setup.ts <测试目录>`；从 probe 结果选择模型/effort，再运行：

```sh
node scripts/harness.ts <测试bridge.json> <模型> <effort>
node scripts/harness.ts <测试bridge.json> <模型> <effort> --subagent
node scripts/harness.ts <测试bridge.json> <模型> <effort> --controls
node scripts/harness.ts <测试bridge.json> <模型> <effort> --artifact
npm run compare -- <测试bridge.json> <模型> <effort>
```

第一条创建独立 Thread、读能力并对自己的子进程做故障恢复，不提交模型任务。带选项的 Harness 验收和 compare 使用订阅推理。--controls 在 allowGoals=true 时附测 Goal；--artifact 需要在空测试目录启用 allowWrite。脚本会创建具名测试 Thread，保留在原生历史中。已打开的 AGY 服务与验收脚本使用不同状态目录。

## 桌面当前轮引导

2026-12-11 补充桌面状态验收：注册的全局 MCP 对真实运行聊天返回 `running`（`desktopHistory+writerLock`），旧任务仍为 `completed`，并另报 `currentTurn`。通过官方 CLI `/hooks` 信任压缩事件后，在临时验收聊天运行 `/compact`，桥接观察到 `PreCompact` 并返回 `compacting`；约 56 秒后收到 `PostCompact`，轮次变为 `completed`。再次开始压缩并只中断该验收轮次后，原始记录和桥接均返回 `interrupted`，带有真实结束时间。未中断研究聊天。

类型检查与 80 项自动测试覆盖真实终态、孤立的运行记录、正在压缩与历史压缩、不同轮次、压缩 hook 不消费引导、旧投递与新轮次并存、队列不误唤醒、未知数据库版本和锁检测不可用。Windows 实机完成上述验收；Unix 的 `lsof` 分支尚无实机验收。桌面历史库属于随 Codex 版本变化的本地格式，读取失败或版本不兼容时回退原生查询，不修改其数据库。

2026-12-11 在原桌面聊天复现状态误报。同一轮的桌面状态为 active / inProgress，独立 App Server 返回 notLoaded / interrupted，completedAt 和 error 均为空。补充队列与引导回归测试，覆盖当前及旧轮次、压缩条目、查询失败、真实中断和自动唤醒。

Windows 桌面验收中，临时聊天进入 180 秒的 `wait_for_experiment` 后，通过注册的全局桥接向同一轮投递随机校验词。发送端在约 2.2 秒内查到 `waitClaimed`，桌面在等待到期前返回 `steer` 并在原轮复述校验词。此用例没有打开目标聊天窗口或点击引导。

Windows 实机验收使用独立的原生 App Server 连接验证了两种情况。持有轮次的连接接受 `turn/steer`，另一个连接访问同一活动轮次时返回 `thread not found`。跨进程的只读快照还可能把仍在执行的轮次显示为 `interrupted`，因此后台引导始终核对原始 turn ID。

在 Codex CLI 信任两条命令后，分别用临时只读对话测试了 `PostToolUse` 和 `Stop`。初始提示不含验收词。工具完成或原轮即将结束时，后台 hook 返回随机生成的验收词，Codex 在同一轮回复中复述了它。投递回执 `hookReturned` 仅表示 Codex 收到了 hook 输出。需要确认模型是否采纳时应核对实际回复。

## 仍需在 AGY Desktop 完成的验收

1. 用户主动打开安装生成的 agy-workspace，在默认 Gemini 会话发送 README 中的只读检查。确认工具名、真实 Astra 目录及工作目录与独立自检一致。
2. 用一个轻量研究任务要求同一 Worker 连续执行两轮，第一轮给出只在该 Thread 出现的实验代号，第二轮要求回忆代号。核对 Thread 相同、Turn 不同；另一 Worker 不应拥有这段上下文。
3. 实际任务运行超过一次 30 秒 wait 时，验证 Gemini 能在同一个活跃会话再次 wait 并取得结果。若客户端停在该回合，记录其版本、提示和任务 ID，手动恢复会话后可查询同一任务。
4. 使用示例验证文献查新、最小实验、负结果和独立复验的完整决策过程。核对真实数据、Baseline 与实验日志。没有在本次工程验收中运行 AIGC-IQA 科研实验，也没有验证整轮科研质量。

AGY Desktop 的手动验收和 macOS 实机验收当前均未执行。
