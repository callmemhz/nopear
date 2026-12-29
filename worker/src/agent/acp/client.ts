// Lightweight ACP (Agent Client Protocol) JSON-RPC 2.0 stdio client.
// Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout with zero external telemetry.
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface AcpContentBlock {
  type: 'text' | 'image' | 'resource' | string;
  text?: string;
  data?: string;
  mimeType?: string;
  [k: string]: unknown;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface AcpPermissionRequest {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    status?: string;
    rawInput?: unknown;
    locations?: Array<{ path?: string; line?: number }>;
    content?: unknown;
  };
  options: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' };

export interface AcpSessionUpdate {
  sessionUpdate?: string;
  type?: string;
  content?: AcpContentBlock | AcpContentBlock[];
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  [k: string]: unknown;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string; description?: string }>;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    _meta?: Record<string, unknown>;
  };
  authMethods?: Array<{ id: string; name?: string; description?: string }>;
  _meta?: Record<string, unknown>;
}

export interface AcpSessionResponse {
  sessionId: string;
  configOptions?: AcpConfigOption[];
  models?: { currentModelId?: string; availableModels?: Array<{ modelId: string; name?: string; description?: string }> };
  modes?: { currentModeId?: string; availableModes?: Array<{ id: string; name?: string; description?: string }> };
}

export interface AcpMcpServerSpec {
  name: string;
  type?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
  url?: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface AcpClientCallbacks {
  onUpdate?: (update: AcpSessionUpdate) => void;
  onNotification?: (method: string, params: Record<string, unknown> | undefined) => void;
  onPermissionRequest?: (req: AcpPermissionRequest) => Promise<AcpPermissionOutcome>;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string[] }) => void;
}

export interface AcpSpawnOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  callbacks?: AcpClientCallbacks;
}

interface PendingRpc {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const STDERR_RING_LIMIT = 40;
const LOOPBACK_NO_PROXY_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'] as const;

/**
 * Ensures loopback hosts (`127.0.0.1`, `localhost`, `::1`, `[::1]`) are always present in
 * `NO_PROXY` / `no_proxy` so ACP CLI runtimes connect directly to `LocalMcpBridge` even when
 * `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` is set in the host environment.
 */
export function mergeLoopbackNoProxy(existing: string | undefined): string {
  const parts = (existing ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(parts.map((p) => p.toLowerCase()));
  for (const host of LOOPBACK_NO_PROXY_HOSTS) {
    if (!seen.has(host)) {
      parts.push(host);
      seen.add(host);
    }
  }
  return parts.join(',');
}

export class AcpClient {
  private child: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stderrLines: string[] = [];
  private closed = false;
  private exited = false;
  private callbacks: AcpClientCallbacks;

  constructor(opts: AcpSpawnOptions) {
    this.callbacks = opts.callbacks ?? {};
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (opts.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
    }
    const mergedNoProxy = mergeLoopbackNoProxy(env.NO_PROXY || env.no_proxy);
    env.NO_PROXY = mergedNoProxy;
    env.no_proxy = mergedNoProxy;

    this.child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      detached: process.platform !== 'win32',
    });

    this.child.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.stderrLines.push(trimmed);
        if (this.stderrLines.length > STDERR_RING_LIMIT) this.stderrLines.shift();
      }
    });

    const rl = createInterface({ input: this.child.stdout! });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleMessage(msg);
    });

    this.child.on('error', (err) => {
      this.failAllPending(new Error(`ACP process error: ${err.message}`));
    });

    this.child.on('exit', (code, signal) => {
      this.exited = true;
      const tail = [...this.stderrLines];
      this.failAllPending(new Error(`ACP process exited (code=${code}, signal=${signal})${tail.length ? `: ${tail.slice(-3).join(' | ')}` : ''}`));
      this.callbacks.onExit?.({ code, signal, stderr: tail });
    });
  }

  get isAlive(): boolean {
    return !this.closed && !this.exited;
  }

  stderrTail(n = 10): string[] {
    return this.stderrLines.slice(-n);
  }

  setCallbacks(cb: AcpClientCallbacks): void {
    this.callbacks = cb;
  }

  private failAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private writeJson(payload: unknown): void {
    if (!this.isAlive || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('ACP client is closed');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === 'string' ? msg.method : undefined;

    // 1. Response to our outgoing request
    if (hasId && !method) {
      const id = Number(msg.id);
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error && typeof msg.error === 'object') {
        const e = msg.error as { code?: number; message?: string; data?: unknown };
        const detail = e.data !== undefined ? ` (${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)})` : '';
        p.reject(new Error(`ACP ${p.method} failed [${e.code ?? -1}]: ${e.message ?? 'unknown error'}${detail}`));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    // 2. Incoming request from agent (e.g. session/request_permission)
    if (hasId && method) {
      void this.handleAgentRequest(msg.id, method, msg.params as Record<string, unknown> | undefined);
      return;
    }

    // 3. Incoming notification (e.g. session/update or adapter extensions like _claude/sdkMessage)
    if (!hasId && method) {
      if (method === 'session/update') {
        const params = msg.params as { update?: AcpSessionUpdate } | undefined;
        const update = params?.update ?? (params as AcpSessionUpdate | undefined);
        if (update && typeof update === 'object') {
          try {
            this.callbacks.onUpdate?.(update);
          } catch {
            // isolate callback errors
          }
        }
        return;
      }
      try {
        this.callbacks.onNotification?.(method, msg.params as Record<string, unknown> | undefined);
      } catch {
        // isolate callback errors
      }
    }
  }

  private async handleAgentRequest(id: unknown, method: string, params: Record<string, unknown> | undefined): Promise<void> {
    try {
      if (method === 'session/request_permission') {
        const req = (params ?? { options: [] }) as unknown as AcpPermissionRequest;
        let outcome: AcpPermissionOutcome;
        if (this.callbacks.onPermissionRequest) {
          outcome = await this.callbacks.onPermissionRequest(req);
        } else {
          outcome = { outcome: 'cancelled' };
        }
        if (this.isAlive) {
          this.writeJson({ jsonrpc: '2.0', id, result: { outcome } });
        }
        return;
      }
      if (this.isAlive) {
        this.writeJson({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not implemented: ${method}` },
        });
      }
    } catch (err) {
      if (this.isAlive) {
        this.writeJson({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs: number | null = DEFAULT_RPC_TIMEOUT_MS): Promise<T> {
    if (!this.isAlive) return Promise.reject(new Error(`ACP client is not alive (calling ${method})`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: PendingRpc = {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      if (timeoutMs !== null && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      try {
        this.writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.isAlive) return;
    this.writeJson({ jsonrpc: '2.0', method, params });
  }

  initialize(): Promise<AcpInitializeResult> {
    return this.request<AcpInitializeResult>('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'nopear', version: '3.2.0' },
    });
  }

  newSession(params: { cwd: string; mcpServers?: AcpMcpServerSpec[]; _meta?: Record<string, unknown> }): Promise<AcpSessionResponse> {
    return this.request<AcpSessionResponse>('session/new', {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      ...(params._meta ? { _meta: params._meta } : {}),
    });
  }

  loadSession(params: {
    sessionId: string;
    cwd: string;
    mcpServers?: AcpMcpServerSpec[];
    _meta?: Record<string, unknown>;
  }): Promise<AcpSessionResponse | null> {
    return this.request<AcpSessionResponse | null>('session/load', {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      ...(params._meta ? { _meta: params._meta } : {}),
    });
  }

  /** Fast resume without replaying multi-hundred-MB historical JSONL transcripts over stdio (`claude-agent-acp`). */
  resumeSession(params: {
    sessionId: string;
    cwd: string;
    mcpServers?: AcpMcpServerSpec[];
    _meta?: Record<string, unknown>;
  }): Promise<AcpSessionResponse | null> {
    return this.request<AcpSessionResponse | null>('session/resume', {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      ...(params._meta ? { _meta: params._meta } : {}),
    });
  }

  /** Prompts can run for minutes (multi-step tool use), so no fixed RPC timeout. */
  prompt(params: { sessionId: string; prompt: AcpContentBlock[] }): Promise<{ stopReason?: string }> {
    return this.request<{ stopReason?: string }>('session/prompt', params, null);
  }

  /** ACP extension `_session/steering` supported by claude-agent-acp and codex-acp. */
  steer(params: { sessionId: string; prompt: AcpContentBlock[] }): Promise<{ outcome?: string }> {
    return this.request<{ outcome?: string }>('_session/steering', params, 15_000);
  }

  /** ACP extension `_session/async_task/stop` supported by claude-agent-acp. */
  stopAsyncTask(params: { sessionId: string; asyncTaskId: string }): Promise<{ stopped?: boolean }> {
    return this.request<{ stopped?: boolean }>('_session/async_task/stop', params, 15_000);
  }

  setConfigOption(params: { sessionId: string; configId: string; value: string }): Promise<unknown> {
    return this.request('session/set_config_option', params, 15_000);
  }

  setModel(params: { sessionId: string; modelId: string }): Promise<unknown> {
    return this.request('session/set_model', params, 15_000);
  }

  setMode(params: { sessionId: string; modeId: string }): Promise<unknown> {
    return this.request('session/set_mode', params, 15_000);
  }

  cancel(sessionId: string): void {
    this.notify('session/cancel', { sessionId });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAllPending(new Error('ACP client closed'));
    try { this.child.stdin?.end(); } catch { /* ignore */ }
    if (!this.exited) {
      const signalChildTree = (sig: NodeJS.Signals) => {
        const pid = this.child.pid;
        if (process.platform !== 'win32' && pid && pid > 1) {
          try {
            process.kill(-pid, sig);
            return;
          } catch {
            // Fall back to direct child signal
          }
        }
        try {
          this.child.kill(sig);
        } catch {
          /* ignore */
        }
      };
      signalChildTree('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (!this.exited) {
            signalChildTree('SIGKILL');
          }
          resolve();
        }, 1000);
        this.child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
  }
}
