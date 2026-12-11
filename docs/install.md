# 安装、注册与回滚

需要在实验运行期间接收 AGY 的即时引导时，运行 `node scripts/setup.ts --global --allow-desktop-delivery --allow-background-steer --enable-experiment-wait`。安装器在 **Codex** 的用户配置中注册 `agy_experiment`，只提供一个等待工具。AGY 继续使用原来的全局桥接。适用于本地桌面聊天，Codex 需加载更新后的工具列表。可从 Codex 的 MCP 设置中单独移除该服务。

## 全局安装

要让 AGY 在桌面持有对话时后台引导当前轮，运行 `node scripts/setup.ts --global --allow-desktop-delivery --allow-background-steer`。安装器会在用户的 Codex hooks.json 中添加 PostToolUse 和 Stop。首次需要在 Codex CLI 输入 `/hooks`，核对两条命令指向本仓库的 scripts/desktop-steer-hook.ts 并信任。Codex 按定义记录信任。可在同一界面禁用。

Windows 商店版 CLI 若提示 `this CLI has no complete local package` 并退出，可用 `codex --no-daemon` 打开同一管理界面。升级后只需在 AGY 的插件页重启 `agy-codex-global`。工具说明中出现 `delivery` 的 `steer` 与 `queue` 两个选项表示这个连接已加载新版。

希望桌面一直开着原聊天时，可运行 `node scripts/setup.ts --global --allow-desktop-delivery`（PowerShell 安装脚本用 `-Global -AllowDesktopDelivery`）。在 AGY 重载全局服务后，新工具 `codex_send_to_desktop` 会把任务送入指定原对话。此选项授权沿用桌面当前的模型、权限和审批。Worker 的 allowWrite、GPU 与审批设置只约束桥接启动的 Worker。现有安装重跑会保留设置；撤销投递授权可在私有 global.json 将 allowDesktopDelivery 设为 false 后重载。

运行 `node scripts/setup.ts --global`，在 AGY 的 MCP Servers 中重载服务，或重启一次 AGY。同一用户的各个聊天都可以发现 `agy-codex-global`。安装器合并 `~/.gemini/config/mcp_config.json`，同时安装全局 Skill。可传 `--codex` 指定原生可执行文件。Windows 安装脚本对应 `-Global`。运行 `node scripts/check-install.ts --global` 可检查工具发现，在末尾加对话链接可核对对应目录与权限。[AGY 官方配置位置](https://antigravity.google/docs/customization-discovery/)

聊天里贴一个 Codex 链接即可接续桌面会话。每次工具调用带同一个 `threadId`，支持完整 UUID 或 `codex://threads/<UUID>`。工作目录从该 Thread 的本机记录读取；已迁移目标沿用原配置。需要独立新对话时改用 `projectDir` 传项目绝对路径，并给 Worker 起一个新名称；独立模式沿用专用 Codex 目录及其登录。不同目标有独立任务记录，原生 Thread 忙时请等正在执行的一轮结束。并行修改同一份代码时请使用不同 worktree。

首次全局安装默认只读。加 `--allow-write --allow-auto-review` 后，新目标默认使用项目内写入和 Codex 自动审查；可在聊天中显式要求只读。私有设置在 `~/.hybrid-research-swarm/global/global.json`，可将授权改为 false 后重载。已迁移目标优先执行自身原有的授权和上限。全局新目标默认关闭 GPU。

已有项目可在同一命令加 `--migrate-project "<已注册的项目目录>"`。迁移前先结束待办任务和活动 Goal。安装器备份注册文件，保留私有配置和 SQLite 状态，移除该项目原来的桥接入口。遇到同名冲突或自定义 Skill 会报错。回滚时先停用全局服务，将备份中的项目条目合并回原注册文件；全局服务可在 AGY 设置中禁用。

## Windows

确认当前 PowerShell 中 `codex --version` 和 `node --version` 可用。Node 需 24.14 或更高。从 AGY 研究项目的目录运行安装脚本，以下路径换为你的桥接仓库路径。

```powershell
& "D:\tools\agy-codex-research-bridge\scripts\install.ps1"
```

也可在桥接仓库先运行 `npm.cmd ci --ignore-scripts --no-audit --no-fund`，再运行 `node scripts/setup.ts --project "<实际 AGY 项目目录>"`。Windows 商店版可显式传 `--codex windows-store`。每次启动原生 Codex 进程时，桥接查询 Windows 为当前用户登记的安装位置。旧配置里的官方 WindowsApps 版本路径也会自动识别。独立安装的 CLI 可通过 `--codex` 指定自己的可执行文件。

同一 AGY 项目可能同时列出全局 `agy-codex-global` 和旧的项目服务 `hybrid-research-…`。桌面消息投递选全局服务；项目服务沿用它绑定的 Worker 和状态库。希望合并两项注册时，可在项目空闲后按全局安装章节迁移。

## macOS

安装 Node 和官方 Codex，在终端切换到 AGY 研究项目目录。

```sh
sh /path/to/agy-codex-research-bridge/scripts/install.sh --codex "$(command -v codex)"
```

在 AGY 打开原项目。注册使用绝对路径，适用于桌面应用的精简 PATH。macOS 尚待实机验收。

## 项目、工作目录与会话

首次安装时，`--project` 指向 AGY 项目中实际添加的文件夹。省略时使用调用目录。默认 Worker 就在该项目根目录工作，`--workdir` 可指向另一个已有目录，相对路径按项目目录解析。多个只读 Worker 可以共享目录，写入 Worker 需要独占其目录。项目内只写 AGY 注册和 Skill，私有配置与调度库存放在用户目录的 `.hybrid-research-swarm/projects/` 下。需要自定义存放位置可传 `--install-dir`，后续切换时沿用同一值。

在原 Codex 桌面对话结束当前轮后，复制本地会话链接，将 `--resume-thread "codex://threads/<UUID>"` 加到项目安装命令。也可直接提供完整 UUID。配置会将原桌面账号和该 ID 配对，每次委派都在选定目录里接着同一 Thread 运行。原来引用的文件仍位于原路径。接管期间只从一端派发任务，项目内发起的同一 Thread 各轮串行。认证、工作目录或线程无法验证时，调用会返回错误。已归档会话需先在 Codex 中取消归档。

首次不填会话参数使用独立新 Worker 模式。已有项目再次运行安装命令会保留上次选择；显式传 `--new-thread` 可切回独立历史目录。在这个模式下使用新的 Worker 名称可以开始全新对话，已注册的名称仍指向原 Thread。切换目录或模式前结束待办任务并停用旧服务，设置后在 AGY 的 MCP Servers 中启用或重启。每组选择保留自己的状态库，切回可继续之前的 Worker。

独立模式首次登录，在桥接仓库执行 `npm run login -- "<安装输出的 bridge.json 路径>"`。续用桌面对话时沿用桌面登录。在 AGY 中调用 `codex_health` 核对 `defaultCwd` 和 `resumeThread`。也可在 AGY 尚未启动该服务时运行 `node scripts/check-install.ts "<AGY 项目目录>"`。

## Worker 的独立历史目录

在 Windows 上，独立 Worker 请求写入时会先读取该项目的有效 `windows.sandbox`。如果尚未设置，桥接从桌面用户 `config.toml` 读取已明确选择的沙箱实现，仅在本次 thread 请求中使用。项目的写入范围、网络限制和审批人仍逐项核对。若两边都没有选定后端且原生回读为只读，错误会列出申请与实际沙箱模式。[Codex Windows 沙箱设置](https://developers.openai.com/codex/windows/)

新建 Worker 的 MCP、验收脚本和直接对照组均从专用 `CODEX_HOME` 启动。默认路径为用户主目录下的 `.hybrid-research-swarm/codex-home`，可用 bridge.json 的 `codexHome` 指定其他专用位置。目录内的登录状态和用户级配置独立，项目内的 AGENTS.md 仍由原生 Codex 发现。显式续用桌面对话的项目使用桌面 Codex 配置及其已授权工具。[Codex 本地目录](https://developers.openai.com/codex/config-advanced) · [Codex 登录](https://developers.openai.com/codex/auth)

从共享桌面历史的旧版升级时，若原调度库已有 Worker，请保留库和原生会话，为独立部署设置新的空 stateDir。旧 Thread ID 仍属于旧目录。空的调度库可以直接绑定专用目录。要从桌面侧栏整理旧线程可使用归档，本机受检版本要求取消归档后才能继续运行该线程。配置完成后重启 AGY 中的这一个 MCP 服务。

## 注册方式

项目安装会将注册项合并到项目下的 `.agents/mcp_config.json` 并安装 `.agents/skills/research-orchestration/SKILL.md`。保留其他服务，遇到不同来源的同名服务或自定义 Skill 会报告冲突。打开 Customizations → Installed 查看连接，使用 `/research-orchestration` 可显式选择 Skill。

旧式命令 `node scripts/setup.ts <隔离安装目录> [Codex路径]` 仍可生成独立的 agy-workspace 及 worker-a/b/c，适合运行仓库内的隔离验收脚本。已有这种部署的项目继续使用原配置与调度库。迁移到项目注册时，先结束任务、停用旧服务并从该 AGY 项目移除旧 agy-workspace，再执行项目安装。

每个项目的服务名由项目真实路径生成，形如 `hybrid-research-<12位后缀>`。重跑同一项目的安装命令会迁移由本安装器生成的旧项目注册，沿用原配置、Worker 和状态库。手动导入时请使用生成的 mcp-entry.json 中的完整服务名。旧式隔离安装仍使用 `hybrid-research`。相同状态目录同一时间由一个 MCP 实例持有。

在 Gemini 会话中先按项目专属服务名使用内置工具发现，再调用它的 `codex_health`，传入当前 AGY 项目文件夹作为 `expectedProject`。核对返回的 `projectDir`、研究目录 `defaultCwd` 和 `resumeThread`。AGY 可以延迟加载工具定义；若服务仍未出现，重新加载该项目的注册。若只找到另一个项目的服务，停止委派。[AGY 自定义配置发现](https://antigravity.google/docs/customization-discovery) · [AGY MCP 工具发现](https://antigravity.google/docs/mcp)

启动脚本为 `npm start -- <bridge.json绝对路径>`，协议使用进程标准输入输出。AGY 模板直接运行 node 规避 npm 的启动提示污染 stdout。命令行诊断请使用 `node scripts/check-install.ts <安装目录>` 或 `npm run probe`。Codex 的登录和原生状态库需要本机用户权限；受限开发沙箱的测试结果可能不同。

## 权限、目录与额度

bridge.json 由本机操作者维护。roots 指向研究目录，stateDir 指向私有状态目录。`allowWrite` 和 `allowGpu` 默认均为 false。项目安装命令可加 `--allow-write` 和 `--allow-gpu` 单独或同时启用，对已有配置重跑时保留其他字段和状态库。PowerShell 安装脚本对应 `-AllowWrite` 和 `-AllowGpu`。旧式安装可运行 `node scripts/setup.ts .swarm --allow-write --allow-gpu`。修改已有项目时沿用原安装目录；权限变化后重启该 MCP，并通过 `codex_health` 确认两个开关。要撤销权限，将相应字段改为 false 后重启。

开启项目写授权后，创建 Worker 或对已有 Worker 执行 configure 时指定 `mode: "workspace-write"`。只读和写入模式均由原生沙箱执行；若 Windows 回读仍为只读，检查该 Codex 用户目录的 Windows 沙箱设置和项目授权。GPU 开关控制 App Server 子进程的设备环境。默认将 CUDA/HIP 可见设备设为 -1，开启后沿用宿主传入的设备范围，宿主未设置时由本地运行时发现设备。驱动、硬件以及任务本身的授权仍决定能否执行 GPU 实验。详见[合规与限制](compliance.md)。

需要修改同一代码库的两个分支时，可在原 Git 仓库为两个不同 Worker 预先创建独立 worktree：

```sh
git worktree add --detach "/absolute/research/worker-a" HEAD
git worktree add --detach "/absolute/research/worker-b" HEAD
```

目标须是新的或空目录，并属于显式 roots。并行写 Worker 的真实路径不能重合或相互包含。保留 worktree 便于审阅差异，实验结束后按正常 Git 流程归档。

maxConcurrent 是同时工作的顶层 Worker 数；maxQueue 是额外等待的任务数，0 表示不接收超出即刻容量的任务。可选 maxTasks 是该状态库累计接收的任务数上限，maxTaskSeconds 限制每个任务，单次提交的 timeoutSeconds 只能缩短它。普通任务的 token 是事后官方观测值。原生 Goal 自动续轮占用一个 Worker 槽；如需启用，请设置 allowGoals。配置任务数或单任务时间硬上限的部署禁用 Goal，因为原生续轮由 Harness 启动。

想使用 Codex 的“帮我批准”，在同一项目重跑 setup，加上 `--allow-write --allow-auto-review`（PowerShell 安装脚本使用 `-AllowWrite -AllowAutoReview`），并重载一次 MCP。此后原 Worker 可在两轮任务之间通过 `configure` 选择 `workspace-write` 和 `approvalsReviewer: "auto_review"`。默认审批人和旧 Worker 均为 `user`。自动审查由官方 Codex 在 `on-request` 下处理符合条件的申请，可以批准或拒绝。[Codex 配置参考](https://developers.openai.com/codex/config-reference)

转交给桥接的人工审批请求默认拒绝。启用 `humanApprovalSeconds`（5–600 秒）后，具有完整可展示命令的请求可以在本机终端逐个批准。wait 会返回 approval.id。在桥接目录执行：

```sh
node scripts/approval.ts /absolute/path/to/bridge.json
node scripts/approval.ts /absolute/path/to/bridge.json APPROVAL_ID
```

核对完整命令、cwd、权限与 task 后键入完整 ID 仅批准这一次。回车、超时或断连均拒绝；其他审批类型未接入人机界面。默认 Gemini 没有审批工具。状态目录须只对操作者可写。

如需在 AGY 对话里按需开关本机 GPU，在原项目的 setup 命令加 `--allow-gpu-control`（PowerShell 为 `-AllowGpuControl`）并重载一次项目桥接。这个参数沿用现有 GPU 初始状态。之后直接在 AGY 调整即可，项目运行参数和预约的 Worker 设置都会跨重启保存。

## 桌面执行状态

`codex_desktop_status` 将投递回执与执行状态分开。`running` 表示该轮仍在执行，`compacting` 表示正在压缩上下文，`completed`、`failed`、`interrupted` 表示该轮结束。`currentTurn` 始终描述聊天最新轮次；旧投递已完成或中断时，最新轮次仍可能继续执行。`receiver: unconfirmed` 仅表示尚未观察到引导接收 hook，不代表 Codex 已停止。

独立 App Server 可能把桌面仍在执行的轮次投影成 `interrupted`。新版只读桌面的原始轮次记录，并观察该聊天实际持有的 OS 写入锁来校验运行状态；不获取锁、不改写 Codex 历史。返回的 `statusSource`、`observedAt` 和 `lastActivityAt` 便于核对来源与进展时间。长时间等待工具时，没有新输出不等于中断。真实中断的具体原因仍需另外核对，不能直接归因于用户点击停止。

压缩阶段使用官方 `PreCompact` / `PostCompact` hooks。升级后运行 `node scripts/setup.ts --global --allow-background-steer`，在 Codex CLI `/hooks` 中核对并信任新增的两项命令。已加载的旧聊天需在空闲时重新加载后才能观察新 hooks；无需改聊天 ID。hooks 只写桥接自己的阶段记录，不输出提示、不阻断压缩。已有的 `PostToolUse` / `Stop` 引导功能保持原样。[官方 hooks 说明](https://learn.chatgpt.com/docs/hooks)

Windows 使用只读锁探测；macOS/Linux 尝试用本机 `lsof` 查询明确的写锁，未提供锁信息时不会猜测运行状态。历史库缺失、版本不兼容、权限不足或执行端失联时仍可能返回 `unconfirmed`。压缩 hook 尚未加载时可确认轮次仍在运行，但不能进一步区分压缩阶段。

## 卸载与回滚

独立安装可先在 AGY 禁用 MCP，再从项目移除 agy-workspace 文件夹。手动注册可删除本项目的单个 MCP 条目及其 Skill 目录，或在确认无后续变更时还原安装前的备份。停止 MCP 后备份 bridge.json、整个 stateDir 及研究文件；数据库活跃时不能只复制主 sqlite 文件而遗漏 WAL。升级回滚时一并还原匹配版本源码、锁文件和停服状态库，运行 npm ci 后重新自检。原生会话继续由 Codex 管理；关闭 Worker 只退订，清理实验目录和 Codex 会话由操作者另行决定。
