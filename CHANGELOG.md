# 变更记录

## 未发布

- 项目公开名称改为 AGY–Codex Research Bridge，采用 MIT 许可证。已有安装继续使用 `hybrid-research` MCP 注册名和原 Worker 历史目录。
- 桥接和真实验收脚本使用专用 Codex 原生历史目录。新增一次性官方登录入口，并在启动时校验原生目录和调度库绑定。

## 0.1.0 · 2026-11-30

- 新增本地 stdio MCP 服务器、按本机公开 Schema 检查的官方 Codex App Server 客户端和 SQLite 调度器。
- 新增具名持久 Worker、幂等批量派发、并发队列、超时、精准 Steering / Interrupt、原生 Goal、分页证据和订阅额度查询。
- 新增显式模型/effort 回读校验、目录隔离、脱敏日志、可选本机单次命令审批及保守的故障恢复。
- 新增 Windows / macOS 安装入口、独立 AGY 工作区生成器、科研 Skill、AIGC-IQA 示例、可复现验收脚本与报告。
- 修正当前 Codex 版本空 Thread 首次退订后的恢复问题；通过官方命名接口在首次模型调用前完成持久化。
- 修正 Windows 桌面宿主环境泄漏导致独立 App Server 无法启动沙箱终端的问题，实测 CPU 运算、JSON 产物索引与独立读盘校验通过。
- 新项目直接使用 AGY 项目目录，支持单独指定研究目录、切回独立 Worker，或按 UUID 或本地对话链接续用一条现有 Codex 桌面对话。已有隔离安装可继续使用。
- 支持对空闲或已关闭的 Worker 原地调整模型、effort 和读写模式，沿用原 Thread 与状态库。新增项目安装参数 `--allow-write`、`--allow-gpu`，并在遇到旧 .swarm 注册项时给出迁移步骤。
