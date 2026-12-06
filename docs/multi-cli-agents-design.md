# nopear 接入四个商用 Agent CLI：技术设计方案

> 状态：**待 Owner 审阅批准**（按交接说明第 6 节：设计文档经批准后再动代码）。
> 前置文档：[multi-cli-agents-handoff.md](file:///Users/zhaohe/src/nopear/docs/multi-cli-agents-handoff.md)

---

## 1. 调研补全与适配器审查结论

### 1.1 T3 Code 补读结论（架构参考 + 遥测排查）

对 `pingdotgg/t3code`（MIT）补读了 `provider-core`、事件模型、持久化与全部遥测点：

1. **统一接口（`packages/provider-core/src/server/ProviderAdapter.ts`）**
   - 顶层 `ProviderAdapterV2` 声明能力矩阵（`getCapabilities()`）和模型切换策略（`planSelectionTransition`）。
   - 会话运行时 `ProviderAdapterV2SessionRuntime` 统一抽象：`ensureThread` / `resumeThread` / `forkThread` / `startTurn` / `interruptTurn` / `steerTurn` / `respondToRuntimeRequest` / `applyModelSelection` + `events` 流。
2. **事件模型与审批映射（`packages/contracts/src/orchestrationV2.ts`）**
   - 统一把各家输出归一为幂等的状态快照（`assistant_message`、`reasoning`、`command_execution`、`file_change`、`dynamic_tool`、`approval_request`、`user_input_request`）。
   - 审批机制：provider 侧回调（Claude `canUseTool` / Codex JSON-RPC approval / ACP `session/request_permission`）挂起在一个 `Deferred` 上，向前端推送请求事件；用户回答后 resolve 该 `Deferred`，将原生 option ID 透传回 provider（不伪造自动审批）。
3. **持久化**
   - 本地 SQLite（`node:sqlite` WAL），事件日志 + 物化投影表；外部会话 ID 存在 `nativeThreadRef` 里用于跨重启恢复。
   - nopear 已有 `MetaStore`（`sessions.json` 存 `runtime` + `cliSessionId`）和 `<id>.cli.jsonl` 对话记录，**不需要引入 SQLite**，沿用现有持久化即可。
4. **T3 Code 遥测清单（我们全部不引入）**
   - **产品分析（PostHog 格式）**：`apps/server/src/telemetry/AnalyticsService.ts` 等，默认上报 `https://ingest.t3.codes/batch/`。
   - **Relay 连接追踪（OTLP → Axiom）**：`apps/server/src/cloud/relayTracing.ts`、`apps/web/src/observability/clientTracing.ts`、`infra/relay/src/observability.ts`。
   - **移动端崩溃与遥测（`expo-observe` → Axiom）**：`apps/mobile/src/features/observability/observe.ts`、`infra/relay/src/mobileTelemetry/`。
   - **用户可选 OTLP 导出 & 匿名反馈**：`apps/server/src/observability/`、`apps/server/src/feedback/FeedbackService.ts`。
   - 另外 T3 **没有**主动给子进程注入 `DISABLE_TELEMETRY=1` 等关遥测环境变量；nopear 必须主动注入。

### 1.2 `claude-agent-acp` 与 `codex-acp` 安全与能力审查

| 审查项 | `@agentclientprotocol/claude-agent-acp` (v0.115.0) | `@agentclientprotocol/codex-acp` (v2.13.0) |
|---|---|---|
| **实现方式** | TypeScript (ESM)，包装 `@anthropic-ai/claude-agent-sdk` | TypeScript (ESM)，包装 `codex app-server`（JSON-RPC，非 Rust 内嵌） |
| **使用本机官方二进制** | ✅ 设置 `CLAUDE_CODE_EXECUTABLE` 指向本机 `claude` | ✅ 设置 `CODEX_PATH` 指向本机 `codex` |
| **适配器自身遥测** | **零遥测**（无 Sentry/PostHog/OTel；唯一 `fetch()` 仅用于自定义 gateway 拉模型列表） | **零遥测**（无 Sentry/PostHog/OTel；唯一 `fetch()` 仅用于自定义 gateway 拉模型列表） |
| **关遥测变量透传** | ✅ 完整透传 `process.env`（`DISABLE_TELEMETRY=1` 等直达 `claude`） | ✅ 完整透传 `process.env`；但注意 `CODEX_CONFIG` 仅把 `model_provider`/`hooks` 转为 app-server 启动 `-c` 参数（见 3.2 节处理） |
| **订阅登录** | ✅ 默认支持 Claude Max（`claude.ai` OAuth），无需 `ANTHROPIC_API_KEY` | ✅ 支持 ChatGPT 订阅登录；设 `MODEL_PROVIDER=openai` 即可绕开 `~/.codex/config.toml` 的 `llmhub` 默认值 |
| **流式文本 / 思考** | ✅ `agent_message_chunk` / `agent_thought_chunk` | ✅ `agent_message_chunk` / `agent_thought_chunk` |
| **工具审批** | ✅ `requestPermission`（`allow_once`/`allow_always`/`reject_once`/`reject_always`）+ `AskUserQuestion` 表单 | ✅ `requestPermission`（命令、文件变更、沙箱、MCP 审批） |
| **中断 & 中途插话** | ✅ `session/cancel` + `_session/steering` | ✅ `session/cancel` + `_session/steering`（底层 `turn/steer`） |
| **续接 & 切模型** | ✅ `session/load`、`session/resume`、`session/set_config_option`（`model`/`effort`/`mode`） | ✅ `session/load`（底层 `thread/resume`）、`session/set_config_option` & `session/set_model` |
| **配置隔离** | ✅ `CLAUDE_CONFIG_DIR` + `_meta.claudeCode.options` | ✅ `CODEX_HOME` + `CODEX_CONFIG` |

### 1.3 本机 CLI 额外确认项

- **`agy acp`**：自带 `--disable-telemetry` 启动参数，可直接从命令行关闭遥测，不再只依赖 TUI `/config`。1.5.0+ 版本原生支持运行中直接发下一条 prompt 触发 steer（本机版本为 1.5.25）。
- **`grok agent stdio`**：原生支持 ACP stdio，支持 `--no-leader`、`--model`、`--reasoning-effort`，环境变量关遥测可直传。

---

## 2. 方案选型：推荐方案 A（统一走 ACP）

| 对比维度 | **方案 A：统一走 ACP（推荐）** | 方案 B：混合官方接口（Claude SDK + Codex app-server + ACP） |
|---|---|---|
| Driver 数量与复杂度 | **1 套通用 ACP 客户端** + 4 个薄 Flavor 配置（预计 ~600-900 行） | 3 套独立 Driver + 3 套事件/审批/中断/steer 翻译（T3 同等逻辑超 2.5 万行） |
| 零遥测要求 | ✅ 两家适配器已审计零遥测；全部走本机官方二进制 + 显式关遥测参数/env | ✅ 完全自控 |
| 完整交互（流式/审批/插话/中断） | ✅ 四家全部覆盖，审批与中断走同一套逻辑 | ✅ 四家全部覆盖 |
| 协议维护成本 | 协议演进由官方 `@agentclientprotocol/*` 吸收（尤其 `codex app-server` 尚标 `[experimental]`） | 需自行跟进三套上游协议变化 |

**结论**：`claude-agent-acp` 和 `codex-acp` 均已通过零遥测与订阅认证审计，且完整实现了审批、中断、steer 和续接，**选择方案 A（统一走 ACP）** 是性价比和长期可维护性最优的方案。

---

## 3. 架构设计

### 3.1 协议层变更（`packages/protocol`）

1. **扩展 `AgentRuntime`**：
   ```ts
   export type AgentRuntime = 'pi' | 'claude' | 'codex' | 'agy' | 'grok';
   export const AGENT_RUNTIMES: readonly AgentRuntime[] = ['pi', 'claude', 'codex', 'agy', 'grok'];
   ```
   - **向后兼容**：`MetaStore` 加载历史 `sessions.json` 时，若遇到旧的 `runtime: 'gemini'`，自动映射为 `'agy'`（历史只读记录仍可展示，续接时按新会话或提示处理）。
2. **复用现有 `Prompt` 协议承载工具审批（零协议破坏）**：
   - `SessionEvent` 已有 `prompt.opened` / `prompt.closed`，RPC 已有 `prompts.answer`。
   - ACP `session/request_permission` 映射到 `Prompt`：
     - `prompt.id` = 唯一审批 ID（如 `perm_<random>`）
     - `questions[0].header` = 工具名或操作类型（如 `Bash`、`Edit`、`MCP`）
     - `questions[0].question` = 工具调用摘要（命令内容 / 修改文件路径 / diff 预览）
     - `questions[0].multiSelect = false`
     - `questions[0].options` = 直接映射 ACP 提供的 `options`（`label` 为选项文案，`description` 可带 kind 说明如 `允许本次 / 本会话允许 / 拒绝`）；worker 侧维护 `Map<promptId, { optionByLabel, resolve, reject }>`，收到 `prompts.answer` 后按用户所选 `label` 反查原生 ACP `optionId` 返回。
   - **优势**：Web 端和 Mobile 端现有的审批/问答 UI **开箱即用**，无需新造 RPC 或事件类型。
3. **跨机器索引增强（可选小改动）**：
   - `SessionIndexEntry` 增加可选字段 `runtime?: AgentRuntime`、`model?: string`，方便跨机器会话列表直接显示每条会话的引擎和模型。

### 3.2 Worker 侧设计（`worker/src/agent/acp/`）

重构现有 `worker/src/agent/cli-runtime.ts`，拆分为：

```
worker/src/agent/acp/
  ├── client.ts       # 通用 ACP stdio JSON-RPC 客户端（基于 @agentclientprotocol/sdk）
  ├── flavors.ts      # 4 家 runtime 的启动配置、遥测屏蔽、模型列表、steer/resume 适配
  ├── host.ts         # AcpSessionHost（管理常驻进程、空闲回收、审批挂起、SyncLog、transcript 持久化）
  └── mapping.ts      # ACP session/update → nopear Message / Block / SessionEvent 翻译
```

#### 四家 Runtime Flavor 配置

| Runtime | 启动命令 | 订阅认证 | 零遥测保障 | 模型与默认 | Mid-turn Steer |
|---|---|---|---|---|---|
| `claude` | `claude-agent-acp`（`CLAUDE_CODE_EXECUTABLE=<本机 claude>`） | 本机 `claude.ai` Max 登录（不传 `ANTHROPIC_API_KEY`） | 注入 `DISABLE_TELEMETRY=1`、`DISABLE_ERROR_REPORTING=1`、`DISABLE_FEEDBACK_COMMAND=1`、`CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`；清理 `CLAUDECODE` 等宿主会话变量 | `session/set_config_option(model)`；支持从初始化返回的 configOptions 动态更新模型列表 | `_session/steering` |
| `codex` | `codex-acp`（`CODEX_PATH=<wrapper 或本机 codex>`） | ChatGPT 订阅；设 `MODEL_PROVIDER=openai` | 两层保障：① `CODEX_CONFIG` 传入 `{"model_provider":"openai","analytics":{"enabled":false},"feedback":{"enabled":false}}`；② 通过极薄的 `codex` 启动参数包装（`CODEX_PATH` 指向 worker 生成的 3 行可执行 wrapper，在 `app-server` 启动时强制附加 `-c analytics.enabled=false -c feedback.enabled=false -c model_provider=openai`），确保进程级零遥测且不改用户 `~/.codex/config.toml` | `session/set_config_option(model)` 或 `session/set_model`；默认 `gpt-6-luna`（可配置） | `_session/steering` |
| `agy` | `agy acp --stdio --disable-telemetry` | 本机 Google AI Ultra 登录；清除环境变量里的 `GEMINI_API_KEY` | `--disable-telemetry` 命令行开关 + 提醒 Owner 在 `/config` 确认账号级设置 | `session/set_config_option(model)`；动态读取 `agy acp` 暴露的模型列表 | 1.5.0+ 直接发下一条 prompt 触发 steer |
| `grok` | `grok agent stdio --no-leader` | 本机 Grok 订阅登录（Owner 暂缓登录，框架先就绪） | 注入 `DISABLE_TELEMETRY=1`、`GROK_TELEMETRY_ENABLED=false`、`GROK_TELEMETRY_TRACE_UPLOAD=false`、`GROK_TELEMETRY_MIXPANEL_ENABLED=false` | `session/set_config_option(model)` 或启动 `--model` | 登录后实测，默认降级为 `followUp` 队列 |

#### 进程生命周期与空闲回收

- **按会话独立进程**：每个活跃会话起一个独立的 ACP 子进程，避免多会话状态串台（也符合低并发合规要求）。
- **空闲自动回收（复用 `cfg.idleDisposeMs`，默认 10 分钟）**：
  - 会话无活跃 turn 且无未决审批超过 `idleDisposeMs` 后，优雅关闭 ACP 子进程释放内存。
  - 下次收到 `messages.send` 时，自动重新拉起进程并调用 `session/load`（传入持久化的 `meta.cliSessionId`）恢复上下文；若某家 CLI 的 `session/load` 不可用或失败，则明确报错并提示新建会话，不静默丢上下文。
- **持久化**：继续沿用 `<sessionsDir>/<id>.cli.jsonl` 存储 nopear 标准 `Message` 列表，并在 `MetaStore` 记录 `runtime` 和 `cliSessionId`（ACP `sessionId`）。

#### 完整交互流

1. **流式输出**：
   - `agent_message_chunk` → `message.delta (kind: 'text')`
   - `agent_thought_chunk` → `message.delta (kind: 'thinking')`
   - `tool_call` / `tool_call_update` → 更新 `liveMsg` 中的 `tool_call` / 推送 `tool.progress` / 生成 `role: 'tool'` 的 `tool_result` 消息
   - 保持与现有 `cli-runtime.ts` 一致的 `liveMsg` 节流发布机制，前端 timeline 无需改动。
2. **工具审批**：
   - 收到 ACP `session/request_permission` → 构造 `Prompt` → 注册到 `pendingPrompts` → 推送 `prompt.opened`。
   - 收到 `prompts.answer` → 查表拿到原生 `optionId` → 响应 ACP → 推送 `prompt.closed (reason: 'answered')`。
   - 收到 `sessions.interrupt` 或进程退出 → 自动以 `cancelled` 响应所有挂起审批并推送 `prompt.closed (reason: 'cancelled')`。
   - 支持按需配置默认权限模式（如默认需审批 `default` / 仅自动放行文件编辑 / `bypass`），绝不在 worker 里偷偷替用户点同意。
3. **中断（`sessions.interrupt`）**：
   - 发送 ACP `session/cancel` 通知；若 10 秒内 turn 未结束，则强制关闭子进程（`SIGTERM` → `SIGKILL`），保留 `cliSessionId` 供下一轮 `session/load` 恢复。
4. **中途插话（`messages.send` with `delivery: 'steer' | 'followUp'`）**：
   - `steer`：若该 runtime 声明支持 `_session/steering`（Claude / Codex），立即发送 `_session/steering`；`agy` 1.5.0+ 直接发送 `session/prompt`；否则自动落入 `queue` 在本轮结束后立即发送（与现有行为一致）。
   - `followUp`：进入 `queue`，支持 `messages.queue.remove` / `messages.queue.update`。

### 3.3 共享上下文（一期范围）

按交接文档要求，一期只做**项目记忆注入**和**跨会话互读**：

1. **项目记忆注入**：
   - 当会话关联了 `projectId`（显式指定或通过 `cwd` 自动匹配）时，worker 在 `session/new` 前拉取该项目的协作记忆（复用现有 `onTagged` / `memory.get` 机制，内容截断在合理上限内）。
   - 注入方式：
     - `claude`：通过 `_meta.claudeCode.options.systemPrompt` 追加项目记忆。
     - `agy`：若 `initialize` 返回支持 `antigravity.systemPrompt.append`，通过 `_meta.antigravity.systemPrompt.append` 注入。
     - `codex` / `grok`（及不支持 systemPrompt append 的情况）：作为会话第一条消息的 `<project-memory>` 上下文块前缀注入（不污染前端展示的用户原文）。
2. **会话之间互相读**：
   - nopear SaaS 已经内置了 MCP 工具集（`session_list`、`session_history`、`memory_get`、`memory_update`、`project_get` 等）。
   - 在 `session/new` 的 `mcpServers` 参数中（ACP 原生支持按会话传入 `mcpServers`），自动挂载 nopear 的 MCP 入口（带当前账号/worker 凭证），让四个 CLI 会话都可以直接调 `session_list` / `session_history` 读其他机器、其他 Agent 的会话记录，以及读写项目记忆。

### 3.4 配置目录与 Token 消耗控制

交接文档第 3 节提到「一个简单提示吃 2~4 万 token，因为全局 CLAUDE.md、skills、Codex memories 都会被加载」。

- **设计原则**：不能破坏本机订阅登录态（尤其是 macOS Keychain / OAuth token）。
- **实现策略（可配置开关 `NOPEAR_CLI_ISOLATE_CONFIG`，默认关闭，按需开启）**：
  - `claude`：可通过 `_meta.claudeCode.options.settingSources` 设为 `['project', 'local']`（跳过全局 `~/.claude` 里的重型 skills/CLAUDE.md，同时**完全保留** Keychain 登录态，无需改 `CLAUDE_CONFIG_DIR`！）。
  - `agy`：可通过 `--include-default-customizations=false` 关闭全局默认自定义项，同时保留登录态。
  - `codex`：可通过独立 `CODEX_HOME`（仅软链 `auth.json`）隔离全局 memories/instructions。
  - 这样既不破坏登录，又能把空载 token 消耗压回几千以内。

### 3.5 Web / Mobile 前端适配

前端已有 `runtime` 选择器和 `Prompt` 审批组件，改动很小：
- `web/src/components/NewSessionDialog.tsx`、`ModelPicker.tsx`：从 `worker.info.runtimes` 动态渲染全部可用引擎（`pi` / `claude` / `codex` / `agy` / `grok`）及其模型列表；把 `gemini` 标签替换为 `agy`（Antigravity）。
- 会话列表项：展示引擎小徽标（如 `Claude` / `Codex` / `AGY` / `Grok`）与所在机器标签。
- 审批卡片：验证现有 `Prompt` 渲染对工具审批（单题、2-4 选项、带代码/命令预览）的排版是否清晰，必要时做轻度样式优化（如代码块高亮）。

---

## 4. 分阶段实施计划

1. **Phase 1：协议与通用 ACP 引擎（核心闭环）**
   - `packages/protocol` 扩展 `AgentRuntime`，`MetaStore` 兼容旧 `gemini` → `agy`。
   - 引入 `@agentclientprotocol/sdk`、`@agentclientprotocol/claude-agent-acp`、`@agentclientprotocol/codex-acp` 到 `worker` 依赖。
   - 实现 `worker/src/agent/acp/`（`client.ts`、`flavors.ts`、`mapping.ts`、`host.ts`），替换旧 `cli-runtime.ts`。
   - 本机实测 `claude`、`codex`、`agy` 三家的：流式输出、思考块、工具审批、中途插话、中断、空闲回收后 `session/load` 续接、零遥测参数校验。
2. **Phase 2：共享上下文与前端体验**
   - 接入项目记忆自动注入 + 会话级 nopear MCP 挂载（实现跨机器、跨 Agent 会话互读）。
   - Web 前端补全引擎标签、模型列表动态刷新、审批卡片可读性优化。
   - 补齐单元测试与集成测试。
3. **Phase 3：Grok 接入与隔离调优**
   - 待 Owner 完成 `grok` 订阅登录后，实测 `grok agent stdio` 的审批、中断、steer 和续接并补齐 flavor 细节。
   - 按实际 token 消耗决定是否默认开启精简上下文开关（`settingSources` / `--include-default-customizations=false`）。

---

## 5. 待 Owner 确认的问题

1. **方案选择**：是否确认采用**方案 A（统一走 ACP）**？
2. **默认审批策略**：新建 CLI 会话时，默认权限模式希望是「**需要审批**（每次危险操作弹审批卡片，最安全）」还是「**自动接受文件编辑，仅命令执行需审批**」？（现有代码默认是 `bypassPermissions` / `yolo` 全放行，接完审批卡片后建议改回需审批，并允许按会话切换。）
3. **空载 Token 精简**：是否希望默认跳过全局重型 skills/CLAUDE.md（例如 Claude 默认 `settingSources: ['project', 'local']`，仅加载项目级配置），还是先保持与本机终端一致、作为环境变量开关？
4. **Antigravity 账号级遥测**：虽然 `agy acp` 支持 `--disable-telemetry` 参数，但仍建议确认一下账号 `/config` 里的遥测开关是否已关。
