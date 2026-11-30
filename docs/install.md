# 安装、注册与回滚

## Windows

确认当前 PowerShell 中 `codex --version` 和 `node --version` 可用。Node 需 24.14 或更高，使用其内置 TypeScript 与 SQLite。在项目目录安装并用现有 ChatGPT 账号为 Worker 登录：

```powershell
.\scripts\install.ps1 -InstallDir (Join-Path $PWD '.swarm')
npm run login -- .swarm/bridge.json
node scripts/check-install.ts .swarm
```

若 PowerShell 环境不运行脚本，依次执行 `npm.cmd ci --ignore-scripts --no-audit --no-fund` 和 `node scripts/setup.ts .swarm` 即可。若 AGY 的 PATH 仅能找到 cmd/ps1 包装器，给安装脚本传 `-CodexPath` 加官方原生 codex.exe 的绝对路径。桌面商店应用升级后，若原路径失效，只需在 bridge.json 更新 codex 并重启 MCP。

## macOS

安装 Node、官方 Codex 并在本机完成 ChatGPT 登录。在终端切换到项目目录：

```sh
sh scripts/install.sh "$HOME/.hybrid-research-swarm" "$(command -v codex)"
npm run login -- "$HOME/.hybrid-research-swarm/bridge.json"
node scripts/check-install.ts "$HOME/.hybrid-research-swarm"
```

在 AGY 打开安装目录下的 agy-workspace。脚本把 node、服务入口、配置和找到的 Codex 路径写为绝对路径，适用于桌面应用的精简 PATH。在本次 Windows 验收中，macOS 的二进制执行、文件权限及 GUI 注册尚未实机测试。

## Worker 的独立历史目录

生产 MCP、验收 Worker 和直接对照组都从专用 `CODEX_HOME` 启动。默认路径为用户主目录下的 `.hybrid-research-swarm/codex-home`，可用 bridge.json 的 `codexHome` 指定其他专用位置。原生会话及 SQLite 索引保存在这个目录。目录内的登录状态和用户级配置也独立，项目内的 AGENTS.md 仍由原生 Codex 发现。依赖个人 Codex 目录的 MCP 或 Skills 需要在专用配置中单独启用。官方登录工具直接处理认证。[Codex 本地目录](https://developers.openai.com/codex/config-advanced) · [Codex 登录](https://developers.openai.com/codex/auth)

从共享桌面历史的旧版升级时，若原调度库已有 Worker，请保留库和原生会话，为独立部署设置新的空 stateDir。旧 Thread ID 仍属于旧目录。空的调度库可以直接绑定专用目录。要从桌面侧栏整理旧线程可使用归档，本机受检版本要求取消归档后才能继续运行该线程。配置完成后重启 AGY 中的这一个 MCP 服务。

## 注册方式

默认安装目录含 agy-workspace/.agents/mcp_config.json 和 skills/research-orchestration/SKILL.md（在同一个 .agents 目录下）。直接在 AGY 项目中添加 agy-workspace 文件夹。打开 Customizations → Installed，查看 MCP 连接和 Skill，必要时使用该服务的 Restart。可以用 `/research-orchestration` 显式选择 Skill。安装脚本遇到不同的既有配置或 Skill 会保留文件并报告冲突。

在自己的 AGY 研究工作区注册时，可备份已有的 .agents/mcp_config.json，将 mcp-entry.json 的 mcpServers 中单个 hybrid-research 条目合并进去，再把交付的 Skill 目录复制到 .agents/skills。若使用 AGY App 的全局配置，先在 MCP Servers 标题处使用 Copy Config File Path 确定实际位置。相同状态目录同一时间由一个 MCP 实例持有；请只启用一处注册。

启动脚本为 `npm start -- <bridge.json绝对路径>`，协议使用进程标准输入输出。AGY 模板直接运行 node 规避 npm 的启动提示污染 stdout。命令行诊断请使用 `node scripts/check-install.ts <安装目录>` 或 `npm run probe`。Codex 的登录和原生状态库需要本机用户权限；受限开发沙箱的测试结果可能不同。

## 权限、目录与额度

bridge.json 由本机操作者维护。roots 指向已存在的研究目录；stateDir 指向私有状态目录。allowWrite 默认 false，打开后仍需在创建 Worker 时指定 workspace-write。仅将已授权创建、修改并可能清理临时文件的实验副本加入写目录，原始数据保存在只读来源。Worker 自身的 tools/skills 和本机已信任的 MCP 可能具有独立权限，详见[合规与限制](compliance.md)。

需要修改同一代码库的两个分支时，可在原 Git 仓库为两个不同 Worker 预先创建独立 worktree：

```sh
git worktree add --detach "/absolute/research/worker-a" HEAD
git worktree add --detach "/absolute/research/worker-b" HEAD
```

目标须是新的或空目录，并属于显式 roots。并行写 Worker 的真实路径不能重合或相互包含。保留 worktree 便于审阅差异，实验结束后按正常 Git 流程归档。

maxConcurrent 是同时工作的顶层 Worker 数；maxQueue 是额外等待的任务数，0 表示不接收超出即刻容量的任务。可选 maxTasks 是该状态库累计接收的任务数上限，maxTaskSeconds 限制每个任务，单次提交的 timeoutSeconds 只能缩短它。普通任务的 token 是事后官方观测值。原生 Goal 自动续轮占用一个 Worker 槽；如需启用，请设置 allowGoals。配置任务数或单任务时间硬上限的部署禁用 Goal，因为原生续轮由 Harness 启动。

默认原生审批请求明确拒绝。启用 `humanApprovalSeconds`（5–600 秒）后，具有完整可展示命令的请求可以在本机终端逐个批准。wait 会返回 approval.id。在桥接目录执行：

```sh
node scripts/approval.ts /absolute/path/to/bridge.json
node scripts/approval.ts /absolute/path/to/bridge.json APPROVAL_ID
```

核对完整命令、cwd、权限与 task 后键入完整 ID 仅批准这一次。回车、超时或断连均拒绝；其他审批类型未接入人机界面。默认 Gemini 没有审批工具。状态目录须只对操作者可写。

## 卸载与回滚

独立安装可先在 AGY 禁用 MCP，再从项目移除 agy-workspace 文件夹。手动注册可删除本项目的单个 MCP 条目及其 Skill 目录，或在确认无后续变更时还原安装前的备份。停止 MCP 后备份 bridge.json、整个 stateDir 及研究文件；数据库活跃时不能只复制主 sqlite 文件而遗漏 WAL。升级回滚时一并还原匹配版本源码、锁文件和停服状态库，运行 npm ci 后重新自检。原生会话继续由 Codex 管理；关闭 Worker 只退订，清理实验目录和 Codex 会话由操作者另行决定。
