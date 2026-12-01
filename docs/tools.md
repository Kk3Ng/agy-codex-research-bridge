# MCP 接口

所有调用通过本地 stdio，成功值为 MCP 文本内容中的 JSON。校验或原生错误返回 isError。默认模式在受检 Codex 上暴露 9 个工具，旧对话模式提供其中 8 个，原生 Goal 由桌面操作者管理。Worker 名称为最多 64 位的字母、数字、点、下划线或连字符，首字符为字母或数字。

| 工具 | 参数 | 返回与语义 |
|---|---|---|
| codex_health | expectedProject? | 传入当前 AGY 项目文件夹的绝对路径，匹配后才读取账号和模型。projectDir 是注册项目，defaultCwd 是 Worker 默认研究目录，resumeThread 是指定的旧 Thread ID。旧式隔离安装的 projectDir 为 null |
| codex_create_worker | worker, cwd?, model, effort, mode?, approvalsReviewer? | 默认使用 defaultCwd、read-only 和 user。旧对话模式绑定指定 ID，只允许一个 Worker 名称。相同名称和参数可重试 |
| codex_worker | action, worker?, model?, effort?, mode?, approvalsReviewer? | list 列 Worker，get 返回配置和最近 20 项任务，resume 恢复并对账，close 退订。configure 修改设置并返回原 Thread ID |
| codex_submit | assignments 数组 | 每项含 worker、key、prompt，可选 timeoutSeconds。整个批次原子入库，返回各任务 ID，允许异步派发；每个 Worker 内 FIFO |
| codex_wait | tasks, ms? | 等到任一任务终态、未知或需审批；返回全部请求任务的状态。默认 15000 ms，范围 0–30000。ms=0 立即查询。取消等待不会取消任务 |
| codex_result | task, view?, offset?, limit? | summary 默认，含状态、摘要、证据、问题、产物和官方用量。full 按 JS 字符串索引分页最终文本；events 用递增 seq 游标；artifacts 用行偏移。next=null 表示本页到底 |
| codex_control | task, action, instruction? | steer 需要 instruction、已绑定的运行中 Turn；interrupt 取消排队或请求原生中断。stopping 后仍需等待终态 |
| codex_goal | worker, action, objective?, tokenBudget? | get/set/clear 使用同名原生方法。set 需要 objective，只有用户指定预算时才传正整数 tokenBudget；禁用或协议拒绝时明确报错 |
| codex_usage | resumeQueue? | 返回官方主/次额度窗口、普通额度是否可用、暂停情况。resumeQueue 为 true 时要求官方恢复信号 |

### 最小调用序列

同一条 Codex 对话完成一轮后，可以直接调用 `codex_worker` 调整下一轮。例如，只把已有 Worker 的思考强度改为 xhigh：

```json
{"action":"configure","worker":"projectk-main","effort":"xhigh"}
```

可在同一次调用中指定 `model` 和 `mode`。省略的字段沿用已有值。模型与 effort 组合须出现在 `codex_health.models`；写模式要求项目已启用 `allowWrite`，并满足工作目录隔离要求。该 Worker 的排队、执行、待对账任务和活动 Goal 须先结束。空闲 Worker 会按原 ID 恢复并核对原生配置，已关闭 Worker 保存设置且保持关闭，下一次 resume 时核对。改配本身不提交模型任务，无需重启 MCP。

“帮我批准”需要 health 中的 `allowWrite`、`allowAutoReview` 均为 true。写模式下可单独将 `approvalsReviewer` 改为 `user`。切回 `read-only` 时会一起恢复 `user`。

```json
{"action":"configure","worker":"projectk-main","mode":"workspace-write","approvalsReviewer":"auto_review"}
```

先调用 codex_health；将下面 MODEL、EFFORT 和 ABSOLUTE_DIR 替换为该账号实际返回的值。工具名与参数分别交给 MCP 调用。

```json
{"worker":"novelty-a","cwd":"ABSOLUTE_DIR","model":"MODEL","effort":"EFFORT","mode":"read-only"}
```

将上述参数用于 codex_create_worker。随后向 codex_submit 提交：

```json
{"assignments":[{"worker":"novelty-a","key":"crossgen-h1-r1","prompt":"查找三个最接近的已发表方案，给出原文证据及划分差异。","timeoutSeconds":600}]}
```

用返回的 id 调用 codex_wait，例如 `{"tasks":["TASK_ID"],"ms":20000}`。在当前活跃会话继续等待未完成项。终态后用 `{"task":"TASK_ID"}` 读取摘要，并按需用 `{"task":"TASK_ID","view":"events","offset":0,"limit":20}` 翻页。需要追加新一轮用不同 key；网络重试必须复用原 key **及完全相同的请求**。同名 key 改内容会报错。

### 状态与资源

queued → starting → running → completed / failed / interrupted。stopping 表示已请求中断；uncertain 表示发送或执行的结果未知。原生历史无法匹配时，保留 Task / Thread 绑定并占用同一 Worker 的槽位。恢复无确据时不会自动重发。usage 是官方线程用量快照，total 可能包含先前轮次，last 对应最近一次原生请求。

完整结果按需读，每页 full 最多 16000 个 UTF-16 单元，事件/路径最多 100 条。默认摘要最多 1200 个单元并附少量证据。SQLite 保存脱敏最终文本与事件索引。原始证据保留在研究文件和原生会话里。产物来自成功的 fileChange 及最终 JSON 中 artifacts 的有效文件路径；Shell 创建且未由 Worker 报告的文件可能不会出现在索引中。

单个批次最多 32 项；达到队列、任务数或配额上限时返回错误或暂停。等待时间属于单次 MCP 调用，任务超时独立计算。额度错误不会触发购买、更换账号或模型降级。推理中断可能已消耗额度。
