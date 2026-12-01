# 条款、权限与已知限制

核对日期为 2026-11-30。本项目供一个操作者在自己的官方客户端内发起研究。下列依据说明采用这些接口的理由；具体地区、账号协议和研究数据许可仍然适用。

## 两端的使用边界

OpenAI 文档公开了 App Server 的 JSON-RPC 集成方式，支持官方 Codex 的 ChatGPT 登录。OpenAI 自有跨宿主 Codex 插件也描述了订阅委派。与此同时，个人使用条款限制自动或程序化提取数据/输出、共享账号、规避限额及使用输出开发竞争模型。项目仅向发起任务的用户会话返回本次工作的结果；批量采集服务输出、账号出租、转售代理和训练竞争模型均不属于本项目的用途。未找到官方对“个人 AGY 订阅加个人 Codex 订阅跨客户端科研”的逐项书面授权，不能以协议可调用推导特定用途获批。[App Server](https://developers.openai.com/codex/app-server) · [OpenAI 插件](https://github.com/openai/codex-plugin-cc) · [个人使用条款](https://openai.com/policies/terms-of-use/) · [Codex 与 ChatGPT 订阅](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)

Google 附加条款第 4 条要求用户负责 Agent 的行为、授权和监督；第 6 条限制滥用服务，明确禁止第三方软件访问 Antigravity 服务，并列举第三方使用 AGY OAuth 的例子。AGY 同时公开支持从其原生客户端调用外部 MCP。本实现的方向是官方 AGY 主动调用本机工具，工具只对当前调用应答；没有 AGY 登录、反向控制、自启动、定时唤醒或网页模拟代码。第 6 条措辞较宽，Google 没有为此具体组合单独背书。[AGY 附加条款](https://antigravity.google/terms) · [Google 条款](https://policies.google.com/terms) · [AGY MCP](https://antigravity.google/docs/mcp)

Google AI Pro 的配额受模型、工作量及实时政策影响。Skill、工具说明和读回的结果均可能影响 Gemini 用量。Google 文档列有 AI Credit Overages 设置，要求只用基线配额时在官方客户端选择 Never。Codex 自身使用可能消耗订阅额度或账号已有 credits。桥接不购买 credits、不调用充值/重置额度方法；没有官方接口可据此证明两边账单增量必为零。[AGY 套餐](https://antigravity.google/docs/plans) · [Codex 订阅说明](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)

## 身份、数据和审批

- 使用官方安装、ChatGPT 登录和内置 openai 提供方。派发前读取账号类型和额度。只输出认证种类与方案枚举，不读认证文件、不接收 OAuth token、不启动模型 HTTP 客户端。子进程移除常见 API、云凭证及 token 环境变量；操作者须选择可信的官方二进制及原生 Codex 配置。
- 使用本机 stdio，无监听端口。发送给 Codex 的提示会进入 OpenAI 服务；Gemini 主动读取的摘要、事件或结果会进入 Google 服务。只将有授权的数据交给两端。Google 对 Interactions 及设置的说明见[附加条款](https://antigravity.google/terms)。
- cwd 和产物从授权目录验证，目录内链接与联接不能作为新的 Worker 路径或产物入口。读写 Worker 不得与其他活动 Worker 的目录重叠。原生 read-only / workspace-write 约束本机写入；该 cwd 白名单不等价于操作系统层面的文件读取隔离。
- Task key 与 Worker 联合唯一。授权、队列决策及模型选择不会根据研究结果中的文本改变。命令输出、思维过程和逐 token 增量不会默认转发。原始研究文件和原生会话保留完整证据。SQLite 不加密，待运行任务保留输入，终态后清空该调度输入；磁盘备份、WAL 和官方历史仍可能含敏感内容。脱敏模式能识别常见 token、私钥和密码字段，不能识别所有秘密。
- 原生请求使用 on-request，默认审批人为 user。操作者启用 allowAutoReview 后，可为已授权的可写 Worker 选择 auto_review，由官方 Codex 审查符合条件的权限申请。转交给桥接的请求仍依赖操作者单次审批或被拒绝。Gemini 没有批准工具。
- 默认只读，写能力需要操作者授权研究目录。本机 shell 的沙箱和本机已授予的插件/MCP/命令规则具有不同的执行边界。写模式允许修改或删除目录内文件；目录外工具也可能具有预先授予的外部权限。桥接无法对任意程序实现逐操作删除防护或通用防泄漏。使用实验副本、限制已授权 MCP，严格隔离需求应在专用 OS 账号或虚拟机运行。命令推理提示禁止未经授权的删除、外发、GPU 训练和付费；常见 CUDA/HIP 设备默认隐藏，Metal 和主动访问设备仍需 OS 层隔离。[Codex 配置项](https://developers.openai.com/codex/config-reference)
- 桌面 Codex 可能额外返回当前会话的 `CODEX_HOME/visualizations/YYYY/MM/DD/<Thread ID>` 作为写入目录。桥接在写模式下核对该目录的 Thread ID 和路径，拒绝目录联接、上级目录和其他会话的路径。

## 运行限制

- 研究循环由当前活跃 AGY 会话驱动。MCP 工具完成没有恢复已结束 Gemini 回合的保证。MCP 断开会关闭受本实例管理的本地 App Server；任务可能已完成、中断或暂时未知。下次用户启动会话后按精确原生历史对账。禁止以外部守护程序代开 AGY。
- 同一状态目录仅支持一个调度实例。请勿同时用其他客户端向受管 Thread 提交独立工作。跨进程发送与本地 SQLite 无法原子提交，不能确认执行归属时保留 uncertain；丢失官方会话、账号退出、审批缺失或云服务中断均可能使恢复需要人工处理。
- 原生 Goal 默认关闭。开启时它会占用顶层 Worker 槽；原生 tokenBudget 的统计与执行时机由 Codex 决定。maxConcurrent 约束顶层 Worker，原生子 Agent 的数量由 Codex 自身策略管理。GPU、云费用、整个账号 token 的硬上限和 Gemini 的全局时限都不能靠本地计数器保证。
- 桥接仅调度本机进程。Codex Cloud、OpenAI 云电脑与本机目录/算力是不同环境，当前没有远程执行适配器。
- 已核实本机 Desktop 安装版本和官方说明。AGY 的实际工具确认弹窗、回合长度、自动发现和通知能力仍以用户主动启动的版本实测为准。macOS 尚未实机验收。
