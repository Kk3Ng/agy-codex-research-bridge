# 能力矩阵

2026-11-30 核对。运行环境为 Windows、Node 24.14.0、Codex CLI 0.171.0-alpha.13.2、Antigravity Desktop 2.36.0.0。启动时从选定的官方二进制生成非 experimental 的 JSON Schema；运行时注册 Goal 取决于本机公开方法。App Server 子命令本身仍标为 experimental。服务不依赖网站示例中的固定模型名。

| 能力 | 当前依据及实测程度 |
|---|---|
| Agent loop、推理、原生工具及消息 | 真实 turn/start、item/completed、turn/completed；工具选择与循环由官方进程执行 |
| 模型和 effort | account/read 为 chatgpt。model/list 返回 10 个可见模型。gpt-6.2-astra 公布 low / medium / high / xhigh / max / ultra；本次实际运行 low，thread/start、resume 回读模型与 effort，Turn 显式传两者。模型内部计算不可独立测量 |
| 原生子 Agent | 真实父任务出现两次 subAgentActivity、一次 collabAgentToolCall，得到子任务结果 56。全局特性目录同时显示 multi_agent 已启用、multi_agent_v2 未启用；执行能力还取决于模型和项目策略 |
| 原生上下文管理及压缩 | 原生 Thread 全程在同一 Harness。公开 thread/compact/start、thread/compacted、contextCompaction 类型已查验；未为了测试耗尽上下文窗口。async_compaction 全局开关为 false |
| Skills、项目说明 | skills/list 在两个测试目录分别返回 52、15 个 Skill。加入测试 AGENTS.md 后，原生 instructionSources 列出两个 AGENTS.md 条目。特定 Skill 的自主触发依任务而定 |
| Codex 自身 MCP | mcpServerStatus/list 实测返回 4 个条目；外部工具的实际权限依本机配置 |
| 终端、文件修改及沙箱 | 在独立目录分别创建且回读 readOnly、workspaceWrite；真实 Worker 在 Windows 终端执行 CPU 计算、写 JSON 并回读，独立脚本通过产物索引找到文件，确认 median=5。未逐项执行所有插件 |
| 会话持久化 | 明确 Thread ID；实测关闭服务并在新进程恢复；空线程在此版本用 thread/name/set 后可恢复 |
| Steering、Interrupt、并发 | 两个原生 Turn 同时处于运行中；turn/steer 命中预期 ID，turn/interrupt 收到 interrupted 终态 |
| 原生 Goal | goals 全局目录 enabled；真实 thread/goal/set/get/clear，1000 token 预算回读成功。默认部署关闭 Goal 写入口，可由操作者启用。未实际消耗至预算上限 |
| 原生用量、额度 | thread/tokenUsage/updated 和 account/rateLimits/read 实测；服务端缺少数据时返回 null。无法从 token 推导订阅货币成本 |
| AGY 原生 MCP | 官方支持本地 stdio、自定义工作区配置。用 SDK 按生成配置做过握手和工具调用；仍需默认 Gemini 会话端到端验证 |
| AGY 超时、异步通知 | 官方现行默认连接/列工具 5 分钟，调用 3 分钟；timeoutSeconds 可覆盖二者。未找到所用 Desktop 版本保证 MCP Tasks 或通知能唤醒已结束 Gemini 回合的公开承诺。桥接使用任务 ID 与最长 30 秒 wait |
| AGY Skill | 官方支持工作区 .agents/skills/<name>/SKILL.md 配置及默认 Agent 自主发现；提供名称、描述和正文。安装脚本仅在独立工作区注册 |
| Codex Cloud / 云电脑 | 本次只启动本机 Codex 可执行文件。现有云电脑的受托调度、其环境和本地数据同步均未验证，没有云端执行适配器 |

调查以[官方 App Server 文档](https://developers.openai.com/codex/app-server)、[协议源码](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/common.rs)和本机生成的 ClientRequest、ServerRequest、ServerNotification、v2 参数与响应为依据。可运行 `codex app-server generate-json-schema --out <空目录>`、`codex features list`、`npm run probe`复查。

设计参考了官方跨宿主委派插件的作业 ID、状态与结果分离，以及第三方 AGY 插件的 Skill 发现方式。本项目使用独立编写的 App Server 客户端与 SQLite 调度器。[官方 Codex 插件](https://github.com/openai/codex-plugin-cc) · [AGY 参考实现](https://github.com/vacuityv/codex-plugin-antigravity)

AGY 侧依据来自 [MCP 与调用超时](https://antigravity.google/docs/mcp)、[Skill 位置与发现](https://antigravity.google/docs/skills)和[工作区自定义发现](https://antigravity.google/docs/customization-discovery)。
