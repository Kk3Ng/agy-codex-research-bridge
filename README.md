# AGY–Codex Research Bridge

🌉 「昨天那组实验，再跑一次会怎样？」在 Google Antigravity Desktop（AGY）里问 Gemini，它可以通过本机的 MCP 桥，让做过实验的 Codex Worker 接着旧对话查记录，再请另一位独立复跑。等两份结果回来，你还能追问一句「咦，第三行怎么不一样？」

“What happens if we run yesterday’s experiment again?” Ask Gemini in Antigravity Desktop. Through a local MCP server, it can send one Codex worker back to its original thread and ask another to rerun the experiment independently. When the results come back, take the next question straight to the worker that did the run.

## 快速开始

准备好 Antigravity Desktop、Node.js 24.14 或更高版本（含 npm）及支持 App Server 的官方 Codex。在桥接仓库安装依赖，然后将桥接注册到你在 AGY 中打开的研究项目。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run setup -- --project "<AGY 项目绝对路径>"
```

1. 首次新建 Worker 时，用 `npm run login -- "<安装输出的 bridge.json 路径>"` 完成官方 ChatGPT 登录。直接从研究项目目录执行 `node <桥接仓库>/scripts/setup.ts` 时可省略 `--project`。
2. 记下安装输出的项目专属 MCP 名称，形如 `hybrid-research-<12位后缀>`。若在 AGY 打开项目后更新了注册，重新加载该项目的服务。
3. 在默认 Gemini 会话发送下面的指令。成功连接后，你会看到这台机器实际提供的模型和工作目录。

> 使用 /research-orchestration，通过 AGY 的内置工具发现机制找到本项目注册的服务。调用它的 codex_health，把当前 AGY 项目文件夹的绝对路径作为 expectedProject。告诉我项目和研究目录、登录状态及可用模型。这次只检查连接，服务不匹配时停止。

默认在 AGY 项目根目录工作，新 Worker 的聊天保存在独立历史目录。安装时可分别选择工作目录与会话。

| 需要的行为 | 在 setup 命令后添加 |
|---|---|
| 指定另一个已有研究目录 | `--workdir "<目录>"` |
| 让 AGY 继续某个本机 Codex 桌面对话 | `--resume-thread "codex://threads/<UUID>"` |
| 切回独立 Worker 模式 | `--new-thread` |
| 授权在研究目录写入实验文件 | `--allow-write` |
| 允许写入并可选择 Codex 的“帮我批准” | `--allow-write --allow-auto-review` |
| 允许 Worker 使用宿主可见的 CUDA/HIP 设备 | `--allow-gpu` |
| 允许以后直接在 AGY 聊天里开关 GPU；启动时沿用原设置 | `--allow-gpu-control` |

旧对话模式沿用桌面账号。后续任务追加在同一 Thread，原对话保留标题。两个选项可组合，切换前先结束在跑的任务，重启该 MCP 后检查 `codex_health.defaultCwd` 和 `resumeThread`。默认只读，写入实验文件需在该配置启用 `allowWrite` 并使用 `workspace-write`。详见[安装、注册与回滚](docs/install.md)和[跨生成器图像质量评估示例](examples/aigc-iqa.md)。

直接告诉 AGY「这轮照常跑，下一轮把思考强度调到 xhigh」或「打开项目 GPU，新任务默认限时 20 分钟」。忙碌时桥接会记住请求，沿用原 Thread。GPU 在本项目的活动执行结束后切换，此过程保持 MCP 连接。[工具参数](docs/tools.md)

也可以说「下一轮切 Fast，思考强度照旧」或「切回 Normal」。可用速度由当前账号的模型目录决定，Fast 会消耗更多订阅额度。[Codex 速度说明](https://learn.chatgpt.com/docs/agent-configuration/speed)

## 已验证的边界

Windows 已在 AGY Desktop 的 Gemini 会话中完成两轮真实委派，验证了项目专属服务、同一 Codex 对话切换 effort 及跨轮记忆。官方 MCP SDK 另行验证了服务重连后切模型和复用已有任务。macOS 尚待实机验收。[验收报告](docs/testing.md)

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
