# AGY–Codex Research Bridge

🌉 **Codex 不讲人话？Gemini 额度不够？你跟 Gemini 聊，活儿交给 Codex。**

在 Google Antigravity Desktop（AGY）里跟 Gemini 说一句「这段代码昨天还好好的，今天怎么就挂了？」Gemini 通过本地 MCP 桥把活儿派给 Codex。读代码、查报错、跑测试，这些费工夫的步骤走你自己的 Codex 额度。你把 Gemini 的额度留给聊需求、派任务和听解释。结果回到同一个聊天里，你还能接着问「所以我到底该改哪一行？」

**Does Codex speak fluent stack trace? Running low on Gemini quota?** Talk it through with Gemini in Antigravity and send the hands-on work to Codex. The local MCP bridge lets Codex read the code, track down the error and run the tests on your Codex quota. Gemini handles the conversation and explains the result in plain language, right where you asked.

## 为什么把 Gemini 和 Codex 接在一起？

自己开两个窗口也能配合，麻烦出在第二轮。你把报错贴给 Gemini，它建议检查一个函数。你切回 Codex，让它读文件、跑测试，再把一大段输出搬回来。等你想追问「修完之后，原来的用例还过吗？」又要解释刚才改的是哪个文件。桥接把这趟来回交给本地 MCP，你继续待在同一个 AGY 对话里。

- **想听明白，也想把活干完。** 让 Gemini 把目标聊清楚，让 Codex 在选定的项目目录读代码、跑命令、看测试结果。需要修改文件时，可以给这个项目开启写权限。最后让 Gemini 把结果和下一步讲给你听。
- **舍不得把 Gemini 额度花在长日志上。** 你可以让 Codex 在自己的 Thread 里排查失败原因，只把结论和关键输出交回。Gemini 的对话和调度仍用 Gemini 的额度，Codex 执行任务用已登录的 Codex 账号额度。适合两边都在用、想把各自额度花在擅长环节的人。
- **昨天已经聊了很久。** 可以指定已有的本机 Codex Thread 继续，保留那段排查思路。需要第二份独立结果时，也可以另开 Worker 复验，让 Gemini 把两份结果摆在一起解释。

**Why connect the two?** In a two-window workflow, you end up carrying the stack trace, the proposed fix and the next test result from one chat to the other. The bridge lets Gemini delegate work to Codex in the project directory and read back the result. A worker can keep troubleshooting in its own thread and return just the evidence you asked for. Gemini still uses its allowance to talk and coordinate. Codex uses its own account allowance for the delegated work. Resume an existing Codex thread when its history matters, or give an independent check to a fresh worker.

## 快速开始

**想让 Gemini 派活，自己留在 Codex 窗口看进度？** 在桥接仓库运行下面两行，重载一次 AGY 的全局 MCP，然后把原对话链接贴给 Gemini。消息会送进原聊天，桌面照常显示进度，你可以继续追问或处理审批。Codex 正忙时会在后续轮次处理消息，使用这条聊天当前的模型和权限。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run setup -- --global --allow-desktop-delivery
```

**训练还在跑，突然想让 Codex「先别进第二阶段」？** 给上面的安装命令加上 `--allow-background-steer --enable-experiment-wait`。让 Codex 单独启动实验并用 `wait_for_experiment` 等待。你在 AGY 说一声，原聊天就能提前醒来处理这条引导，后台训练继续跑。[可唤醒等待的用法](docs/tools.md)

> 把这项任务发到 codex://threads/<UUID>：跑一下刚才讨论的测试，把第一个失败的原因告诉我。我在 Codex 里看。

已有项目服务时，可以在上面的命令末尾加 `--migrate-project "<AGY 项目目录>"`，保留绑定过的 Worker、任务记录和授权。具体用法见[全局安装](docs/install.md#全局安装)。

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
| [接口手册](docs/tools.md) | 桌面投递、Worker 工具、状态和错误处理 |
| [合规与限制](docs/compliance.md) | 订阅、数据传递、审批及本地执行边界 |
| [科研 Skill](skills/research-orchestration/SKILL.md) · [任务示例](examples/aigc-iqa.md) | 查新、实验、独立复验和停止条件 |
| [变更记录](CHANGELOG.md) | 版本范围 |
| [源码](src) · [脚本](scripts) · [测试](tests) | Node 原生运行 TypeScript，SQLite 调度，官方 MCP SDK、Zod、Vitest |

```sh
npm run check
npm test
```

项目源码采用 [MIT 许可证](LICENSE)。使用 Antigravity 和 Codex 时，各自的账号、订阅及服务条款仍然适用。
