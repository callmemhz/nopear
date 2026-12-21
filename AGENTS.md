# NoPear 项目架构与多端同步开发规范

> 本文件会被 Pi、Claude Code (`CLAUDE.md`)、Codex、Antigravity 等 Agent 自动加载。**任何涉及协议、核心状态、功能开关或 UI 布局的改动，都必须遵守以下多端同步规范，严禁只改单端导致客户端脱节。**

---

## 1. 仓库客户端组成与共享边界

NoPear 包含 **1 套协议 + 1 套共享核心 + 3 个客户端**（以及 `saas/` 中转服务端与 `worker/` 机器端）：

| 模块 | 路径 | 技术栈与职责 |
| :--- | :--- | :--- |
| **协议真源** | `packages/protocol/` | 唯一的数据结构、RPC / Watch 目录与常量定义 |
| **共享核心** | `packages/core/` | 同步引擎 (`createNoPearEngine`)、E2EE 加密、SSE 续传、时间线回合聚合 (`buildTurns` / `summarizeTools`)、会话分组、看板分列 |
| **网页端** | `web/` | React 19 + Vite + Tailwind v4（同时承载浏览器单会话视图与桌面端多标签分屏工作台 `workbench/`） |
| **macOS 客户端** | `macos/` | Electron 桌面宿主 + 直接复用 `@nopear/web` 界面（支持无标题栏紧凑窗口、递归 **Split-Pane 多分屏 + Group 标签页**、菜单栏常驻 `Tray`、Dock 角标、内置本机 Worker 托管 `LocalWorkerSupervisor`） |
| **Chrome 插件** | `extension/` | Manifest V3 浏览器插件宿主 + 直接复用 `@nopear/web` 界面（承载 Chrome 右侧 `sidePanel` 快捷会话、一键引用/截图当前网页与右键联动总控，并通过 `ChromeBrowserActor` 无调试黄条驱动真实 Chrome 标签页） |
| **移动端** | `mobile/` | Expo / React Native（iOS & Android，Hermes 运行 `@nopear/core`） |

### 核心铁律：逻辑必须下沉到 `@nopear/core`
- **禁止在单一客户端手写通用业务派生逻辑**。凡是涉及：消息流聚合、工具折叠摘要、会话列表过滤/项目分组、项目默认模型/引擎推导、看板拖拽状态流转、后台任务状态文案、机器升级判断，一律写在 `packages/core/src/` 并补单元测试。
- `macos/` 直接加载 `@nopear/web` 构建产物并通过 `preload` (`window.nopearDesktop`) 注入桌面原生能力（分屏/菜单栏/内置 Worker/OAuth 深链），因此修改 `web/` 的任何业务组件会自动同步到 macOS 客户端，只需在改了 `packages/protocol`、`packages/core`、`web/` 或 `macos/` 后执行 `npm run mac:install` 同步本机 `/Applications/NoPear.app`。

---

## 2. 统一视觉与信息架构基线（Canonical UI & IA Spec）

修改任何一端的界面布局前，必须保持三端信息架构一致（除非属于下述明确的平台专属增强）：

1. **极简侧栏（Minimal Sidebar）**
   - **顶部**：仅展示品牌标识 `NoPear`（点击回到主会话工作区）与 `+` 新会话按钮。**严禁在侧栏左上角堆叠「看板 / 机器 / 项目 / 设置」等多行导航菜单。**
   - **检索与视图**：搜索框 + 筛选弹层（必须包含 **视图密度：精简 `compact` / 详细 `detailed`**、**状态：全部 / 星标 / 归档**、**按项目筛选**）。
   - **会话树**：未读汇总横条 + 按「置顶 → 活跃项目分组 → 未分类 → 已归档项目」排列的会话树；支持父子子任务会话缩进（`↳`）、悬停项目标题一键归档/新建、悬停会话行置顶/星标/归档。
   - **底部账号栏**：头像 + 邮箱 + `🟢 X 台在线`（点击进入「机器」页） + `⚙️` 齿轮（点击进入「设置」页） + 退出登录。
2. **内联新会话页（Inline `/new` Draft View）**
   - **不使用阻塞式弹窗新建会话**，统一在主工作区（或 macOS 对应的分屏面板内）直接渲染内联新会话草稿框。
   - 输入框**顶部条**选 `🟢 执行机器 · 项目分组 · 工作目录（含远端目录浏览）`；**底部条**选 `附件 · Agent 引擎 · 模型 · 思考强度 · 权限模式` + 发送按钮。
3. **精简会话面板（Clean Session Header & Composer）**
   - **会话顶栏**只保留：状态灯、会话标题（点击原地改名）、文件浏览、后台任务、更多菜单（以及 macOS 端的紧凑分屏按钮）。
   - `执行机器 · 项目标签 · 工作目录` 统一放在**底部输入框顶条**，避免挤压顶栏标题。
4. **设置页与工作区枢纽（Settings & Workspace Hub）**
   - 设置页顶部展示 **Agent 额度**（`UsagePanel`：`agy usage` 与 Claude Code `/usage` 实时配额进度条）。
   - 第二块为 **工作区**（`WorkspaceSection`）：支持「快速记一条」卡片到收件箱，以及 **看板 / 项目 / 应用 / 记忆 / 机器**（管理员含管理后台）磁贴入口。
   - 随后依次为：**NoPear API 模型密钥（跟随账号）**（`ApiProvidersSection`）、桌面通知、跨机器派生会话、端到端加密（E2E）、上下文自动压缩、白名单成员、个人 API Token（MCP 配置一键复制）。
5. **允许的平台专属增强（不反向污染其他端）**
   - **macOS (`macos/`)**：无顶部系统标题栏留白（红绿灯与 33pt 紧凑标签栏平齐）、递归左右/上下 Split-Pane 多分屏 + 每分屏 Group 多标签页（`⌘T` 新建标签、`⌘W` 关标签、拖拽标签排序/跨组合并/拆出分屏、拖拽分屏组换位与重新停靠）、**内置分屏浏览器（`BrowserPane` + `DesktopBrowserBridge`，支持 `http://localhost:<port>` 自动右侧预览、Console 报错与网页截图一键回灌会话、跨 `NoPear API` 与 `Claude Code / Codex / Antigravity / Grok` 全 Agent 实时驱动，无桌面时自动回退无头 Chromium CDP）**、菜单栏常驻 (`NSStatusItem`)、Dock 角标、内置本机 Worker 自动上线与防休眠 (`LocalWorkerSupervisor`)。
   - **Chrome 插件 (`extension/`)**：在 `isChromeExtension()` 下于顶部展示紧凑的当前活跃标签页联动条（`ExtensionTabBar`：`+ 引用`、`截图`、`接管` 开关、展开完整工作台），支持网页右键菜单与无调试黄条的真实 Chrome 标签页自动化（`npm run ext:build` 构建到 `extension/dist/`）。
   - **Mobile (`mobile/`)**：侧滑抽屉手势、扫码认领机器、移动端安全区与触控交互。

---

## 3. 多端同步修改对照表（改功能必查）

每当修改左侧任一模块时，**必须在同一次任务中检查并同步右侧对应文件**（若某端确实不适用，需在提交说明或回复中明确指出原因）：

| 功能域 | Web & macOS UI (`web/src/`) | macOS 桌面宿主 (`macos/src/`) | Mobile (`mobile/`) |
| :--- | :--- | :--- | :--- |
| **引擎桥接与状态模型** | `engine.ts`, `platform.ts`, `lib/desktop.ts` | `main.ts`, `preload.ts`, `deeplink.ts` | `src/engine.ts`, `src/platform.ts` |
| **登录与 OAuth 回调** | `routes/login.tsx`, `routes/auth-callback.tsx` | `deeplink.ts`, `main.ts` (`nopear://auth`) | `app/login.tsx` |
| **极简侧栏与会话列表** | `components/Sidebar.tsx`, `components/SessionList.tsx` | `main.ts` (窗口红绿灯与快捷键 `⌘B`) | `src/drawer/`, `app/index.tsx` |
| **内联新建会话** | `routes/new-session.tsx`, `components/DirPicker.tsx` | `main.ts` (`⌘N` / `⌘T`) | `app/new.tsx`, `src/dirPicker.ts` |
| **会话时间线与分屏工作台** | `routes/session.tsx`, `workbench/{DesktopWorkbench,BrowserPane,splitTree}.tsx`, `components/{MessageList,AssistantTurn,ToolCard,Composer,VoiceInputButton,ModelPicker,AskCard,BtwPanel,FilePreviewModal}.tsx`, `lib/voiceInput.ts` | `main.ts` (分屏与标签菜单快捷键、本地 SenseVoice IPC), `browser-bridge.ts` (内置浏览器与 `worker/src/agent/tools/browser.ts` 联动) | `app/s/`, `src/components/{Composer,VoiceInputButton}.tsx`, `src/asr/sensevoice.ts` |
| **设置、额度与工作区** | `routes/settings.tsx`, `components/{UsagePanel,ApiProvidersSection,LocalAsrSection}.tsx` | —（直接复用 `web/src/routes/settings.tsx`） | `app/settings.tsx` |
| **看板 / 应用 / 机器 / 项目 / 记忆** | `routes/{board,apps,machines,projects,project,global-memory,memory}.tsx` | `local-worker.ts` (内置本机 Worker 托管) | `app/{board,apps,machines,projects,project,collab-memory,memory}.tsx` |

---

## 4. 提交前强制校验清单（Definition of Done）

完成功能或 UI 改动后，必须按顺序通过以下检查：

1. **全仓类型检查**：
   ```bash
   npm run typecheck
   ```
2. **核心与各端单元测试**：
   ```bash
   npm test
   npm run mac:test
   ```
3. **本机 macOS 客户端同步安装**（凡改动了 `packages/protocol`、`packages/core`、`web/` 或 `macos/`）：
   ```bash
   npm run mac:install
   ```
   确保 `/Applications/NoPear.app` 与最新仓库代码保持一致。
