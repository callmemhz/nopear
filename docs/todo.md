# NoPear TODO & Roadmap

## Cross-Machine Shared Resources (Global MCP & Secrets)

- [ ] **Global MCP Server Registry (User-level)**
  - Store user-scoped remote MCP servers (`url`, `headers`, optional `enabled` flag) in SaaS DB with encrypted credentials (never injected into Global Memory / LLM system prompts).
  - Settings UI: manage global MCP servers (add / edit / test connection / remove).
  - Worker ACP injection: automatically pass enabled user-level HTTP MCP servers in `session/new` `mcpServers` (or proxy via `LocalMcpBridge` with auth header injection) across `claude`, `codex`, and `agy` so every newly provisioned machine inherits all shared MCPs (e.g., `listy` / Verno) with zero per-machine CLI config.
- [ ] **Global Secrets / Worker Env Sync**
  - Store user-scoped worker secrets (e.g., `OPENROUTER_API_KEY`) encrypted in SaaS DB and sync them to connected workers over the authenticated tunnel on connect/update, without exposing values in prompts or session transcripts.
- [ ] **Global Memory Convention**
  - Keep Global Memory strictly for behavioral rules/preferences (e.g., "use `listy` MCP for project docs"), never credentials.
