# nopear 接入四个商用 Agent CLI：交接说明

> 2026-12-06 从 listy 的一个会话整理过来。状态：方向已定，实现方案还没选，代码一行没写。

## 1. 要做什么、为什么

Owner 平时同时用 Claude Code、Codex、Antigravity、Grok 四个 Agent，机器有本地 Mac 和 remote 开发机两台，现在全靠自己记「这件事该去哪台机器、开哪个工具」。

目标：一个入口按 **项目 → 会话** 组织，界面和平时用这些工具一样（流式输出、中途插话、中断、审批）。每个会话额外记两样东西：**在哪台机器执行**、**用哪个 Agent 和模型**。

- **硬性要求**：四家都用 Owner 自己的**订阅账号登录**，不用 API key；关闭遥测。
- **机器分工**：长任务、不吃性能的放开发机（一直在线）；需要 GPU、iOS 模拟器的放 Mac（会睡眠）。
- **共享上下文**：这一期只做项目上下文和聊天上下文（项目记忆注入，会话之间能互相读）。云文档等上下文等集成 verno 时再做。
- **落地顺序**：先在 nopear 上做稳，再集成进 verno（listy）。这一期不用管 verno。
- **参照 T3 Code 的做法，但不用 T3 本身**。Owner 的理由：它最近口碑差，被指偷偷遥测用户。我们自己的实现必须零遥测，包括引入的适配器也要检查。

## 2. nopear 已经有的

- 每台机器跑一个 worker，只往外连，所有机器的会话汇成一个列表。
- 已有 `project` 概念，会话可以打项目标签。
- 有看板、共享记忆、E2E 加密、MCP 接口。
- `worker/src/agent/cli-runtime.ts` 已经接了 **claude** 和 **gemini**：每轮起一个进程（`-p --output-format stream-json`），下一轮用 `--resume` 续接，对话记录写成 `<id>.cli.jsonl`。
- `packages/protocol`：`AgentRuntime = 'pi' | 'claude' | 'gemini'`。`SessionEvent` 里已有 `prompt.opened` / `prompt.closed`，**可以直接用来承载 CLI 的工具审批请求**，不必新造协议。

## 3. 四个 CLI 的本机实测（2026-12-06，Mac）

| CLI | 版本 | 订阅登录 | 无界面两轮续接 | 关遥测 |
|---|---|---|---|---|
| Claude Code | 2.1.337 | Max（`claude auth status` 显示 `authMethod: claude.ai`） | ✅ `-p --output-format json` 取 `session_id`，再用 `--resume` 续接 | 环境变量 `DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DISABLE_FEEDBACK_COMMAND=1 CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`；状态里能看到 `analyticsDisabled: true` |
| Codex | 0.174.0 | ChatGPT 账号（`codex login status`） | ✅ `exec --json` 的 `thread.started` 事件给出 `thread_id`，再 `exec resume <id>` | 只能用参数：`-c analytics.enabled=false -c feedback.enabled=false` |
| Antigravity `agy` | 1.5.25 | Google AI Ultra（`agy usage` 可查额度） | ✅ `-p --output-format json` 取 `conversation_id`，再 `--conversation <id>`；stream-json 的事件是 `init` / `step_update` / `result` | 只能在 TUI 的 `/config` 里关，设置跟账号走（**Owner 是否已经关掉还没确认**） |
| Grok Build | 2.0.13 | **没登录**（Owner 暂缓） | 没测 | `DISABLE_TELEMETRY=1 GROK_TELEMETRY_ENABLED=false GROK_TELEMETRY_TRACE_UPLOAD=false GROK_TELEMETRY_MIXPANEL_ENABLED=false` |

**坑：**
- **`codex exec` 会读标准输入，不给就一直挂着**，必须加 `</dev/null`。
- **Codex 默认不走订阅**：Owner 的 `~/.codex/config.toml` 默认是 `model_provider=llmhub`、`model=gpt-6-astra`（API 路线）。走 ChatGPT 订阅必须显式加 `-c model_provider=openai -m gpt-6-luna`。
- **Gemini CLI 的个人订阅据称 2026-06-18 已停用**（第三方指南的说法，没去 Google 原文核实），Google 让个人用户迁到 `agy`。所以 nopear 的 `gemini` 运行时应该换成 `agy`。
- **一个很简单的提示也要吃 2 到 4 万 token**：全局的 CLAUDE.md、skills、Codex 的 memories 都会被加载。worker 可能要给每个 CLI 隔离一套配置目录。
- **Claude 返回的 `total_cost_usd` 是按标价估算的**，订阅不会真扣这笔钱。
- **Grok 的登录要经过 cursor.com 授权**。它的安装器会在 `~/.local/bin` 放 `agent`、`agent-host`、`cursor-agent` 三个链接，而且默认会读 Claude、Cursor 的 skills、hooks、MCP，以及 Claude 和 Codex 的会话记录。
- **无界面会话在官方图形客户端里基本看不到**：Claude 桌面端搜不到；Codex 的 `resume` 选单要加 `--include-non-interactive`；Antigravity 桌面端用的是另一个目录 `~/.gemini/antigravity/`，CLI 用的是 `~/.gemini/antigravity-cli/`。

**合规**（Antigravity 官方 FAQ）：允许用第三方界面包装 `agy`（比如走 ACP），允许被别的工具当子 agent 调用。不允许把 OAuth 令牌拿出来给第三方软件用，不允许当裸模型代理接到外部 agent 循环，不允许共享订阅。底线是：**在登录过的那台机器上启动原版二进制、只给 Owner 一个人用**；并发要低，否则会 429。

## 4. 参照对象：T3 Code 的做法

来源：调研，加上对 [pingdotgg/t3code](https://github.com/pingdotgg/t3code)（MIT）的初步阅读。参考用的克隆在 listy 会话的 scratchpad 里，会被清掉，需要时重新 `git clone --depth 1`。

- **Claude**：走官方 Claude Agent SDK。
- **Codex**：走 `codex app-server`（JSON-RPC），见 `packages/effect-codex-app-server`。
- **Antigravity**：走官方 ACP（`agy acp`），见 `packages/effect-acp`、`provider-acp`、`provider-acp-registry`。
- **Grok**：T3 走内置的 Cursor SDK，**不用** `grok` CLI 的登录。我们不要学这一点，改用原生的 `grok agent stdio`（ACP）。
- **多机器**：每台机器跑 `t3 up` 守护进程，通过中转往外连；也支持局域网、Tailscale、SSH。线程可以在机器之间迁移。
- **ACP 现状**：`agy acp` 和 `grok agent stdio` 已在本机确认存在。Claude 有 [agentclientprotocol/claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp)，Codex 有 [agentclientprotocol/codex-acp](https://github.com/agentclientprotocol/codex-acp)（基于 app-server），这两个都没实测。
- **还没读完**（调研被中途停掉）：provider-core 的统一接口、事件模型、审批怎么映射、数据怎么持久化，以及**它的遥测具体在哪些文件**。下一步应该补读这些，好确认我们不把同样的东西带进来。

其他开源方案的结论：Happy（slopus/happy）次选，但它默认 Grok 路线是拿 CLI 令牌直接调 xAI 接口，有合规隐患。Vibe Kanban 已停止维护，Omnara 已转型。

## 5. 待决定：worker 怎么驱动 CLI

Owner 要求**完整交互**（中途审批、插话、中断），这是选型的前提。候选做法：

- **A. 统一走 ACP**：四家各起一个常驻的 ACP 进程（`agy acp`、`grok agent stdio`、claude-agent-acp、codex-acp），worker 只写一个通用 ACP 客户端，审批映射到 `prompt.opened`。代码最少；但 Claude 和 Codex 要依赖第三方适配器，引入前要审查它们有没有遥测。
- **B. 照 T3 混合走官方接口**：Claude 用 Agent SDK，Codex 用 app-server，agy 和 grok 用 ACP。最贴近官方，要写三种 driver。
- **C. 保留现在的「每轮起进程 + resume」**，只补 codex、agy、grok。最快，但拿不到中途审批，不满足完整交互的要求。

倾向：**B 或 A**，选 A 还是 B 取决于对 claude-agent-acp、codex-acp 两个适配器的审查结果。

## 6. 建议的下一步

1. 补读 T3 的 provider-core、事件模型和遥测位置（第 4 节列的那些）。
2. 审查 claude-agent-acp、codex-acp 的依赖和遥测，然后在 A 和 B 之间定下来。
3. 写设计文档，经 Owner 批准后再动代码。
4. 实现时把 protocol 里的 `AgentRuntime` 扩成 `pi | claude | codex | agy | grok`，`gemini` 迁移到 `agy`。
