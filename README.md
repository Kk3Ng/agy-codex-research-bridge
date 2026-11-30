# AGY–Codex Research Bridge

让 Google Antigravity Desktop（AGY）里的 Gemini 通过本地 MCP，把文献查新、实验和独立复验交给多个原生 Codex Worker。每个 Worker 都保留自己的研究目录和会话。你可以让 Gemini 读回结果，再把后续问题交给做过该实验的同一个 Worker。

## 快速开始

准备好 Antigravity Desktop、Node.js 24.14 或更高版本（含 npm）及支持 App Server 的官方 Codex。在桥接仓库安装依赖，然后将桥接注册到你在 AGY 中打开的研究项目。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run setup -- --project "<AGY 项目绝对路径>"
```

1. 首次新建 Worker 时，用 `npm run login -- "<安装输出的 bridge.json 路径>"` 完成官方 ChatGPT 登录。直接从研究项目目录执行 `node <桥接仓库>/scripts/setup.ts` 时可省略 `--project`。
2. 在 **Customizations → Installed → MCP Servers** 中找到 `hybrid-research`。如果之前已连接该服务，可在它的菜单中选择 **Restart**。
3. 在默认 Gemini 会话发送下面的指令。成功连接后，你会看到这台机器实际提供的模型和工作目录。

> 使用 /research-orchestration，实际调用 codex_health。告诉我 Codex 的登录类型、可用模型、最大并发数和工作目录。这次只检查连接。

默认在 AGY 项目根目录工作，新 Worker 的聊天保存在独立历史目录。安装时可分别选择工作目录与会话。

| 需要的行为 | 在 setup 命令后添加 |
|---|---|
| 指定另一个已有研究目录 | `--workdir "<目录>"` |
| 让 AGY 继续某个本机 Codex 桌面对话 | `--resume-thread "codex://threads/<UUID>"` |
| 切回独立 Worker 模式 | `--new-thread` |
| 授权在研究目录写入实验文件 | `--allow-write` |
| 允许 Worker 使用宿主可见的 CUDA/HIP 设备 | `--allow-gpu` |

旧对话模式沿用桌面账号。后续任务追加在同一 Thread，原对话保留标题。两个选项可组合，切换前先结束在跑的任务，重启该 MCP 后检查 `codex_health.defaultCwd` 和 `resumeThread`。默认只读，写入实验文件需在该配置启用 `allowWrite` 并使用 `workspace-write`。详见[安装、注册与回滚](docs/install.md)和[跨生成器图像质量评估示例](examples/aigc-iqa.md)。

同一 Worker 跑完一轮后，可直接告诉 AGY「调用 codex_worker configure，把这个 Worker 的 effort 改为 xhigh」。同一接口也可更换模型和读写模式；原 Thread ID 与工作目录继续使用。[工具参数](docs/tools.md)

## 已验证的边界

Windows 已实测通过官方 MCP SDK 调用 Codex、按原 Thread ID 重启恢复、运行原生子 Agent、并行派发、引导和中断任务。AGY Desktop 默认 Gemini 的完整多轮流程，以及 macOS 实机运行，仍待验证。运行环境、对照数据和复现步骤见[验收报告](docs/testing.md)。

## 工程入口

| 入口 | 用途 |
|---|---|
| [架构设计](docs/architecture.md) · [能力矩阵](docs/capabilities.md) | 调度、恢复、信任边界和依据 |
| [接口手册](docs/tools.md) | 9 个 MCP 工具、状态和错误处理 |
| [合规与限制](docs/compliance.md) | 订阅、数据传递、审批及本地执行边界 |
| [科研 Skill](skills/research-orchestration/SKILL.md) · [任务示例](examples/aigc-iqa.md) | 查新、实验、独立复验和停止条件 |
| [变更记录](CHANGELOG.md) | 版本范围 |
| [源码](src) · [脚本](scripts) · [测试](tests) | Node 原生运行 TypeScript，SQLite 调度，官方 MCP SDK、Zod、Vitest |

```sh
npm run check
npm test
```

项目源码采用 [MIT 许可证](LICENSE)。使用 Antigravity 和 Codex 时，各自的账号、订阅及服务条款仍然适用。
