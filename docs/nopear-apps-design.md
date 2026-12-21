# NoPear Apps：小程序一键托管与内置鉴权架构方案

> 状态：已全量实现并上线（协议 + SaaS 泛域名鉴权网关与 `/api/*` 隔离沙箱 + Worker 自动打包 + Web/macOS/插件/Mobile 多端管理）  
> 目标：让 AI Agent 随手编写的内部工具 / 小程序无需单独开 PVE LXC、无需配 Caddy/DNS、无需手写 Google OAuth 与建库运维，直接由 NoPear SaaS 原生闭环托管，达到类似 Vercel + Cloudflare Workers/D1 的零闲置成本体验。

---

## 1. 核心架构概览

整套架构收敛为 **「泛域名鉴权网关 + 静态资源托管 + 按需 `/api/*` 轻量隔离沙箱 + 每应用单文件 SQLite」** 四层，不向浏览器暴露复杂的类 Firebase 前端直连数据库规则，所有读写校验与第三方密钥调用统一收口在 Agent 编写的 `/api/*` 沙箱函数中：

```
Browser ──► https://<app>-<space>.nopear.dev
              │
              ▼
   [NoPear SaaS App Gateway]
     1. Host 解析 (<app>-<space>.nopear.dev)
     2. 三档访问鉴权 (Owner / 指定邮箱或白名单成员 / Public)
        └─ 未登录自动跳转 nopear.dev Google OAuth → 回跳种下应用专属 HttpOnly 签名 Cookie
     3. 路由分发：
        ├─ GET /__nopear/me         ──► 返回当前已登录 Google 用户身份 JSON（只读）
        ├─ /api/* (或自定义路由)     ──► 按需唤醒轻量隔离沙箱执行 fetch(req, env)，跑完即释放（平时 0 内存）
        │                                └─ 注入 env: { user, db (SQLite), kv, secrets, fetch (防 SSRF) }
        └─ /* 静态文件 & SPA 回退    ──► 直接从应用版本静态目录流式返回（0 计算开销）
```

---

## 2. 域名与个人空间规范

- **单层独立子域名**：`https://<app>-<space>.nopear.dev`
  - **原因**：完美兼容 Cloudflare Universal SSL 的单层泛域名证书（`*.nopear.dev`，避免两层 `*.*.nopear.dev` 触发 TLS 证书报错），同时保证每个应用拥有独立浏览器 Origin（`Cookie`、`localStorage`、`IndexedDB` 天然隔离，互不污染）。
- **个人空间标识 (`<space>`)**：
  - 每个 NoPear 账号拥有唯一短标识 `spaceSlug`（默认取邮箱前缀清洗后的短名，支持在设置中自定义一次，全局唯一，格式 `[a-z0-9]{2,20}`）。
  - 应用标识 `<app>` 在个人空间内唯一（格式 `[a-z0-9][a-z0-9-]{0,30}`），组合后确保不与保留前缀 `p-<id>.nopear.dev`（本地端口临时预览）及不含连字符的官方一级子域名（如 `git.nopear.dev`、`docs.nopear.dev`、`api.nopear.dev`）冲突。
- **后续对外多租户域名演进备忘**：
  - 全球 CA 规范禁止签发双层通配符证书（如 `*.*.app.nopear.dev`），因此五级域名 `<project>.<userid>.app.nopear.dev` 无法直接走泛域名证书；同时 Cloudflare 免费 Universal SSL 默认仅覆盖三级 `*.nopear.dev`。
  - 未来对外开放、需要把官方三级子域名与应用域名彻底物理隔离时，可通过环境变量 `SAAS_PREVIEW_DOMAIN` 或网关前缀平滑切换到以下任一方案：
    1. **独立应用主域名（类 Vercel）**：启用专用后缀 `https://<app>-<space>.nopear.app`，主站 `*.nopear.dev` 完全留给官方服务；
    2. **四级泛域名 `*.app.nopear.dev`**：`https://<app>-<space>.app.nopear.dev`（在 Cloudflare DNS 将 `*.app` 设为灰云由源站 Caddy 自动签发 Let's Encrypt 免费四级泛证书，或开启 Cloudflare Advanced Certificate Manager）；
    3. **固定前缀三级域名**：`https://app-<space>-<app>.nopear.dev`（零证书成本，锁死在 `app-` 前缀下）；
    4. **单三级域名 + 路径隔离**：`https://app.nopear.dev/<space>/<app>/`（网关已内置路径前缀与 Cookie `Path` 隔离支持）。

---

## 3. 三档内置 Google OAuth 鉴权

复用 NoPear SaaS 现有的 Google OAuth 与签名票据机制（参考 `saas/src/preview.ts`），每个应用可随时切换访问级别：

1. **`owner`（仅自己可见，默认）**：仅部署该应用的账号本人登录后可访问。
2. **`restricted`（指定成员 / 白名单可见）**：
   - 支持勾选「允许所有 NoPear 团队白名单成员」和/或配置显式 Google 邮箱列表（如 `["alice@gmail.com", "bob@company.com"]`）。
   - 访问者未登录时自动跳转 `nopear.dev` 完成 Google 登录，校验邮箱命中后回跳种下该子域名专属签名 Cookie（`__nopear_app_sess`）。
3. **`public`（公开访问）**：任何人打开链接直接访问（若用户选择登录，仍可通过 `/__nopear/me` 识别身份）。

**身份透传**：
- 前端可直接请求同源 `GET /__nopear/me` 获取 `{ authenticated: boolean, user: { id, email, isOwner } | null }`。
- `/api/*` 沙箱函数从 `env.user`（或已清洗防伪造的 `x-nopear-user-*` 请求头）直接读取网关验签后的真实用户身份，小程序无需引入任何 OAuth SDK。

---

## 4. 按需 `/api/*` 轻量沙箱与单文件 SQLite 持久化

### 4.1 计算沙箱（Stateless Isolate / WASM Sandbox）
- **零常驻开销**：不启动常驻容器或常驻 Node 进程；仅当请求命中 `/api/*` 时按需执行入口模块的 `fetch(request, env)`（Web Standard `Request` / `Response` 签名），返回响应后立即销毁上下文。
- **硬资源配额与安全边界（Capability-based Security）**：
  - 单次执行内存上限（如 `32MB`）与墙钟超时（如 `10s`）。
  - 无宿主机文件系统访问权限、无宿主机 `process.env` 读取权限、禁止创建子进程。
  - 注入受控外网 `fetch`：**强制拦截私有/保留网段与元数据地址**（`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、IPv6 本地链路等），彻底杜绝 SSRF 打穿宿主机或 PVE 内网 `10.10.0.0/24`。

### 4.2 数据持久化（每应用独立 SQLite）
- **物理文件隔离**：每个应用在 SaaS 数据目录下拥有独立的嵌入式数据库文件：
  ```
  <SAAS_DATA_DIR>/apps/<userId>/<appSlug>/
    ├── releases/<versionId>/   # 静态产物 (public/) 与编译后函数包 (api/)
    ├── current -> releases/... # 当前生效版本指针（支持一键秒级回滚）
    └── data.sqlite             # 应用专属 SQLite 数据库（WAL 模式，独立于发版目录，发版不丢数据）
  ```
- **沙箱注入能力 (`env`)**：
  - `env.db`: `{ query(sql, params?), get(sql, params?), run(sql, params?), exec(sql) }` —— 同步/异步轻量化 SQLite 操作，Agent 写标准 SQL 即可建表与事务读写。
  - `env.kv`: `{ get(key), set(key, value), delete(key), list(prefix?) }` —— 基于同一颗 `data.sqlite` 内置 `_kv` 表的零建表键值存储。
  - `env.secrets`: 应用级加密环境变量字典（如第三方大模型 `API_KEY`、飞书/Forgejo Token，仅对沙箱可见，绝不下发前端）。
  - `env.user`: `{ id, email, isOwner } | null`。
- **存储配额**：单应用 `data.sqlite` + 静态产物设置默认上限（如静态包 `25MB`、数据库 `100MB`），防止异常写满宿主机磁盘。

---

## 5. Agent 一句话闭环部署与三端管理

### 5.1 内置 MCP 工具（`TOOL_CATALOG`）
在任意会话或总控室（War Room）中，Agent 可直接调用：
- `app_deploy`：将本地工作区构建好的静态目录（如 `dist/`）与可选 `api/` 函数打包上传发布，同时可指定 `slug`、`title`、`visibility`（`owner` / `restricted` / `public`）、`allowedEmails`，直接返回上线后的 `https://<app>-<space>.nopear.dev` 地址。
- `app_list`：列出账号下已部署的所有小程序、访问地址、权限模式与最近发版时间。
- `app_update`：修改小程序访问权限、白名单邮箱、加密环境变量 `secrets` 或回滚历史版本。
- `app_logs`：拉取最近 `/api/*` 沙箱调用日志与报错堆栈，方便 Agent 自主排障修复。
- `app_delete`：下线并清理小程序（支持选择是否保留/导出 `data.sqlite`）。

### 5.2 多端工作区「应用 (Apps)」管理面板（遵循 `AGENTS.md`）
- 在设置页「工作区」枢纽新增 **「应用」** 磁贴入口（`@nopear/core` 统一状态与接口，`web/`、`macos/`、`mobile/` 同步支持）：
  - 查看所有已上线小程序卡片、一键打开（macOS 支持直接在右侧内置 `BrowserPane` 打开预览调试）；
  - 可视化切换鉴权模式（仅自己 / 指定邮箱 / 公开）、配置 `Secrets` 环境变量、查看最近请求报错日志、停用或删除应用。
