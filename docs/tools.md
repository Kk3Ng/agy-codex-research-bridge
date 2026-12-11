# MCP 接口

`codex_desktop_status` 返回本条投递对应轮次的状态。独立 App Server 将尚未确认结束的桌面轮次读作 `interrupted` 时，桥接会补查连接状态并返回 `execution: "unconfirmed"`，同时保留匹配的 turnId 和回复。明确的结束时间、错误或当前连接的空闲状态用于确认中断。上下文压缩条目本身仅作为历史内容。队列等待另一轮但运行状态不明时，`anotherTurnRunning` 为 null，`wake: "auto"` 会继续等可确认的空闲状态。

Codex 桌面原轮可以调用 `agy_experiment.wait_for_experiment`。例如，单独启动实验，约定完成时创建本次运行专用的标记，然后等待：

```json
{"untilFile":"runs/experiment-42/finished.json","timeoutSeconds":1800}
```

等待工具每半秒在本机检查一次；它只检测标记是否存在。省略 `untilFile` 时等待引导或到期。单次等待默认 15 分钟，上限 1 小时。返回 `steer` 时按 `message` 处理本轮的新指令，AGY 查原 key 会看到 `waitClaimed`。若原生接口或并行 hook 已领取消息，等待可返回 `steerHandledElsewhere`。`fileReady` 表示标记已出现，进入下一阶段前应核对实验结果。`timeout` 表示等待时间已到。训练进程由调用方独立管理。普通 `wait` 和已经开始的工具调用继续沿用各自的行为。

全局服务 `agy-codex-global` 的每项工具额外接受一个目标。接续桌面对话传 `threadId`（UUID 或完整链接）；使用项目独立 Worker 传 `projectDir`（绝对路径）。查结果、调整设置、重试提交时都要沿用原目标。无参数的 `codex_health` 只检查全局服务发现。

所有调用通过本地 stdio，成功值为 MCP 文本内容中的 JSON。校验或原生错误返回 isError。默认模式在受检 Codex 上提供 10 个工具，旧对话模式提供其中 9 个，原生 Goal 由桌面操作者管理。Worker 名称为最多 64 位的字母、数字、点、下划线或连字符，首字符为字母或数字。

| 工具 | 参数 | 返回与语义 |
|---|---|---|
| codex_send_to_desktop | threadId, key, prompt, delivery?, expectedTurnId?, expectedProject?, wake?, replacePendingSteer? | AGY 根据时机选择 steer 或 queue。省略 delivery 时沿用队列。默认后台投递，显式 wake=auto 才允许打开桌面对话。 |
| codex_desktop_status | threadId, key, expectedProject? | 队列投递可查询排队和执行状态，轮次匹配后返回最近的文字回复与问题。当前轮引导返回原轮 ID 和接收状态。等待 hook 时还会返回 receiver 与 expiresAt。 |
| codex_health | expectedProject? | 传入当前 AGY 项目文件夹的绝对路径，匹配后才读取账号和模型。projectDir 是注册项目，defaultCwd 是 Worker 默认研究目录，resumeThread 是指定的旧 Thread ID。旧式隔离安装的 projectDir 为 null |
| codex_settings | expectedProject?, changes? | 省略 changes 查询项目运行参数。可修改 gpuEnabled、maxConcurrent、maxQueue、defaultTaskSeconds，更新在本项目状态库持久保存 |
| codex_create_worker | worker, cwd?, model, effort, speed?, mode?, approvalsReviewer?, waitForWriterSeconds? | 默认使用 defaultCwd。全局服务按已有授权选择项目写入和自动审批，项目服务默认只读和用户审批。省略 speed 沿用原生设置。旧对话只绑定一个 Worker 名称，相同名称和参数可重试 |
| codex_worker | action, worker?, model?, effort?, speed?, mode?, approvalsReviewer?, when?, waitForWriterSeconds? | get 返回配置、pendingSettings 和最近 20 项任务。configure 的 when 支持 idle 或 next-turn。resume 可等待旧对话的写入权 |
| codex_submit | assignments 数组 | 每项含 worker、key、prompt，可选 timeoutSeconds。整个批次原子入库，返回各任务 ID，允许异步派发；每个 Worker 内 FIFO |
| codex_wait | tasks, ms? | 等到任一任务终态、未知或需审批；返回全部请求任务的状态。默认 15000 ms，范围 0–30000。ms=0 立即查询。取消等待不会取消任务 |
| codex_result | task, view?, offset?, limit? | summary 默认，含状态、摘要、证据、问题、产物和官方用量。full 按 JS 字符串索引分页最终文本；events 用递增 seq 游标；artifacts 用行偏移。next=null 表示本页到底 |
| codex_control | task, action, instruction? | steer 需要 instruction、已绑定的运行中 Turn；interrupt 取消排队或请求原生中断。stopping 后仍需等待终态 |
| codex_goal | worker, action, objective?, tokenBudget? | get/set/clear 使用同名原生方法。set 需要 objective，只有用户指定预算时才传正整数 tokenBudget；禁用或协议拒绝时明确报错 |
| codex_usage | resumeQueue? | 返回官方主/次额度窗口、普通额度是否可用、暂停情况。resumeQueue 为 true 时要求官方恢复信号 |

### 最小调用序列

若当前步骤需要改用 B 目录，可传 `{"threadId":"<UUID>","key":"fix-path","delivery":"steer","prompt":"这一步改用 B 目录。"}`。桥接对该轮调用 `turn/steer`。桌面独占且启用后台引导时，由同一 thread、同一 turn 的 PostToolUse 或 Stop hook 接收。前者在工具结束后补充上下文，后者可请求 Codex 继续。长时间运行的工具可能延迟接收。原生结果不明时只按原 key 查询。[Codex hooks](https://developers.openai.com/codex/hooks)

“这轮结束后再跑测试”使用 `delivery: "queue"`。默认保持当前窗口，未加载的桌面对话可能继续排队。显式传 `wake: "auto"` 时，桥接等待 4 秒，空闲且仍排队才通过系统链接打开聊天，同一对话一分钟内最多一次。[Codex 队列](https://learn.chatgpt.com/docs/cli/reference#codex-queue) · [桌面对话链接](https://learn.chatgpt.com/docs/app/commands#deep-links)

当 `pendingHook` 带有 `receiver: "unconfirmed"` 时，桥接尚未在该轮见到接收端。新消息在原轮等待首个可用回调，最长 24 小时；长工具运行超过两分钟时仍能领取。旧版回执沿用原截止时间。要将仍待领取的任务改为排队，沿用原 key 和原正文，传 `delivery: "queue", replacePendingSteer: true`，省略 expectedTurnId。桥接先取得投递权再入队。如果 hook 已领取或原生引导结果未确认，改投会被拒绝。稳定的 key 可用于重试和核对最后采用的投递方式。

`accepted` 表示收到队列回执。`wake: "openRequested"` 表示系统已接收打开请求。AGY 可用原 threadId 和 key 调用 `codex_desktop_status`，按本条消息的标识在最近八轮核对执行状态。原生历史暂未记录或对应轮次已超出窗口时返回 `unconfirmed`。同一任务重试要沿用原 key 和正文。Codex 在文字里提问时，AGY 可以用新 key 将答案发回原对话。原生阻塞式表单和权限审批仍需通过持有对话的客户端处理。

接管旧桌面对话时，可给 `codex_create_worker` 或 `codex_worker(action="resume")` 传 `waitForWriterSeconds`（0–120 秒，默认 0）。例如 `{"action":"resume","worker":"main","threadId":"<原 UUID>","waitForWriterSeconds":75}`。等待针对原生写入方占用；当前轮仍在执行时会返回忙碌。接管成功后全局服务为后续提交预留 30 秒，空闲时可用 `close` 提前交还。超时可使用原 ID 再试。

原客户端释放订阅且原生会话卸载后，桥接才能取得同一 ID 的写入权。可以在桌面切到其他聊天；桌面可能缓存最近的聊天，切走后实际释放时间取决于客户端。原生默认的 60 秒卸载延时从最后一个订阅者离开时算起。[Codex App Server 会话生命周期](https://developers.openai.com/codex/app-server/)

同一条 Codex 对话完成一轮后，可以直接调用 `codex_worker` 调整下一轮。例如，只把已有 Worker 的思考强度改为 xhigh：

```json
{"action":"configure","worker":"projectk-main","effort":"xhigh"}
```

切换生成速度可单独传 `speed: "fast"` 或 `speed: "normal"`。可选值见 `codex_health.models[].speeds`。未指定过的 Worker 返回 `speed: null`，桥接会沿用原生会话设置。

可同时指定多个字段，省略的字段沿用已有或预约的设置。模型组合来自 `codex_health.models`，写模式要求项目已启用 `allowWrite` 并满足目录隔离。默认 `when: "idle"` 要求 Worker 空闲。用 `when: "next-turn"` 可在忙碌时保存请求，下一次派发会先回读原生设置。当前原生 Turn 继续执行。已关闭的 Worker 在下次 resume 时核对设置。活动原生 Goal 需先结束。

项目级参数请调用 `codex_settings`。例如 `{"changes":{"gpuEnabled":true,"defaultTaskSeconds":1200}}`。GPU 开关需要操作者事先启用 `--allow-gpu-control`。返回的 `gpuEnabled` 是当前值，`requestedGpu` 是目标值，`gpuPending` 表示正在等待活动任务或 Goal 完成。切换时只重建桥接的 Codex 子进程，原 MCP 连接和 Thread 保留。并发和队列限制对后续调度立即生效，已有任务保留。默认时限作用于新提交，单项可指定 timeoutSeconds；传 null 清除自定义默认值。所有调整遵守返回的 limits。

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
