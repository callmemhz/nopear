// Loopback Streamable HTTP MCP bridge exposing nopear's TOOL_CATALOG (session_list, session_history,
// memory_get, memory_update, project_*, card_*, machine_list) to ACP child processes.
// Binds strictly to 127.0.0.1 on an ephemeral port with a per-process random Bearer token.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { TOOL_CATALOG, validateToolArgs, type ToolName, type ToolOutcome } from '@nopear/protocol';
import type { ToolDefinition } from '../tools/types';
import type { AcpMcpServerSpec } from './client';

export type CallToolFn = (name: ToolName, args: Record<string, unknown>, sessionId?: string) => Promise<ToolOutcome>;

export interface RemoteMcpProxyConfig {
  name: string;
  url: string;
  headers: Record<string, string>;
  includeTools?: string[];
  excludeTools?: string[];
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_PROXY_BODY_BYTES = 64 * 1024 * 1024;

/**
 * Extracts the URL pathname from both origin-form (`/mcp/cli_1`) and RFC 9112
 * absolute-form (`http://127.0.0.1:61520/mcp/cli_1`) HTTP request targets
 * (sent when a CLI runtime routes loopback requests through `HTTP_PROXY`/`HTTPS_PROXY`).
 */
export function extractRequestPathname(rawUrl: string | undefined): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return '/';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).pathname || '/';
    } catch {
      // Fall back to manual strip below
    }
  }
  const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? '/';
  return pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

export function matchesToolFilter(
  toolName: string,
  filter: { includeTools?: readonly string[]; excludeTools?: readonly string[] },
): boolean {
  const inc = filter.includeTools?.filter((p) => p.length > 0) ?? [];
  if (inc.length > 0 && !inc.some((p) => globToRegExp(p).test(toolName))) return false;
  const exc = filter.excludeTools?.filter((p) => p.length > 0) ?? [];
  if (exc.length > 0 && exc.some((p) => globToRegExp(p).test(toolName))) return false;
  return true;
}

function filterToolsInRpcMessage(
  msg: unknown,
  filter: { includeTools?: readonly string[]; excludeTools?: readonly string[] },
): unknown {
  if (!msg || typeof msg !== 'object') return msg;
  if (Array.isArray(msg)) return msg.map((m) => filterToolsInRpcMessage(m, filter));
  const rec = msg as Record<string, unknown>;
  const result = rec.result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const resRec = result as Record<string, unknown>;
    if (Array.isArray(resRec.tools)) {
      const filtered = resRec.tools.filter((t) => {
        const name = t && typeof t === 'object' ? (t as { name?: unknown }).name : undefined;
        return typeof name === 'string' ? matchesToolFilter(name, filter) : true;
      });
      return { ...rec, result: { ...resRec, tools: filtered } };
    }
  }
  return msg;
}

export function filterToolsListPayload(
  bodyText: string,
  contentType: string,
  filter: { includeTools?: readonly string[]; excludeTools?: readonly string[] },
): string {
  if (contentType.toLowerCase().includes('text/event-stream')) {
    return bodyText
      .split('\n')
      .map((line) => {
        if (!line.startsWith('data:')) return line;
        const raw = line.slice(5).trim();
        if (!raw) return line;
        try {
          const parsed = JSON.parse(raw);
          return `data: ${JSON.stringify(filterToolsInRpcMessage(parsed, filter))}`;
        } catch {
          return line;
        }
      })
      .join('\n');
  }
  try {
    const parsed = JSON.parse(bodyText);
    return JSON.stringify(filterToolsInRpcMessage(parsed, filter));
  } catch {
    return bodyText;
  }
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const buf = await readRawBody(req, MAX_BODY_BYTES);
  const raw = buf.toString('utf8').trim();
  return raw ? JSON.parse(raw) : null;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export class LocalMcpBridge {
  private server: Server | null = null;
  private port = 0;
  private readonly token = randomBytes(24).toString('hex');
  private readonly tokenBuf = Buffer.from(`Bearer ${this.token}`, 'utf8');
  private readonly proxies = new Map<string, RemoteMcpProxyConfig>();

  constructor(
    private readonly callTool?: CallToolFn,
    private readonly extraTools: readonly ToolDefinition[] = [],
    private readonly sessionTools?: (sessionId: string | undefined) => readonly ToolDefinition[],
  ) {}

  async start(): Promise<void> {
    if (this.server) return;
    const srv = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', reject);
        const addr = srv.address();
        if (addr && typeof addr === 'object') this.port = addr.port;
        resolve();
      });
    });
    this.server = srv;
  }

  specForSession(sessionId: string): AcpMcpServerSpec {
    if (!this.server || !this.port) throw new Error('LocalMcpBridge not started');
    return {
      name: 'nopear',
      type: 'http',
      url: `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(sessionId)}`,
      headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }],
    };
  }

  registerProxy(config: RemoteMcpProxyConfig): AcpMcpServerSpec {
    if (!this.server || !this.port) throw new Error('LocalMcpBridge not started');
    this.proxies.set(config.name, config);
    return {
      name: config.name,
      type: 'http',
      url: `http://127.0.0.1:${this.port}/proxy/${encodeURIComponent(config.name)}`,
      headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }],
    };
  }

  async close(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.port = 0;
    this.proxies.clear();
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private authorized(req: IncomingMessage): boolean {
    const hdr = req.headers.authorization;
    if (typeof hdr !== 'string') return false;
    const got = Buffer.from(hdr, 'utf8');
    if (got.length !== this.tokenBuf.length) return false;
    return timingSafeEqual(got, this.tokenBuf);
  }

  private async handleProxyRequest(req: IncomingMessage, res: ServerResponse, proxyName: string): Promise<void> {
    const upstream = this.proxies.get(proxyName);
    if (!upstream) {
      sendJson(res, 404, { error: 'unknown proxy' });
      return;
    }

    const method = (req.method ?? 'POST').toUpperCase();
    const fwdHeaders: Record<string, string> = {};
    for (const h of ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) {
      const val = req.headers[h];
      if (typeof val === 'string' && val) fwdHeaders[h] = val;
    }
    if (!fwdHeaders.accept) fwdHeaders.accept = 'application/json, text/event-stream';
    // Upstream auth/custom headers take precedence over loopback client headers
    for (const [k, v] of Object.entries(upstream.headers)) {
      fwdHeaders[k.toLowerCase()] = v;
    }

    let rawBody: Buffer | undefined;
    let isToolsList = false;
    if (method === 'POST') {
      try {
        rawBody = await readRawBody(req, MAX_PROXY_BODY_BYTES);
      } catch {
        sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } });
        return;
      }
      if (!fwdHeaders['content-type']) fwdHeaders['content-type'] = 'application/json';

      const text = rawBody.toString('utf8').trim();
      if (text) {
        try {
          const parsed = JSON.parse(text) as unknown;
          const items = Array.isArray(parsed) ? parsed : [parsed];
          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const rpc = item as { id?: unknown; method?: string; params?: Record<string, unknown> };
            if (rpc.method === 'tools/list') {
              isToolsList = true;
            } else if (rpc.method === 'tools/call' && !Array.isArray(parsed)) {
              const toolName = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
              if (toolName && !matchesToolFilter(toolName, upstream)) {
                sendJson(res, 200, {
                  jsonrpc: '2.0',
                  id: rpc.id ?? null,
                  error: { code: -32602, message: `Tool "${toolName}" is disabled by MCP filter` },
                });
                return;
              }
            }
          }
        } catch {
          // Forward non-JSON body as-is and let upstream handle parse error
        }
      }
    }

    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.on('close', onClose);

    let upRes: Response;
    try {
      upRes = await fetch(upstream.url, {
        method,
        headers: fwdHeaders,
        body: method === 'POST' && rawBody ? new Uint8Array(rawBody) : undefined,
        signal: ac.signal,
      });
    } catch (err) {
      res.off('close', onClose);
      if (ac.signal.aborted || res.destroyed) return;
      sendJson(res, 502, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: `Upstream MCP error: ${err instanceof Error ? err.message : String(err)}` },
      });
      return;
    }

    const respHeaders: Record<string, string> = {};
    const ct = upRes.headers.get('content-type');
    if (ct) respHeaders['content-type'] = ct;
    const sid = upRes.headers.get('mcp-session-id');
    if (sid) respHeaders['mcp-session-id'] = sid;

    try {
      if (upRes.status === 202 || upRes.status === 204) {
        res.writeHead(upRes.status, respHeaders);
        res.end();
        return;
      }

      if (isToolsList && upRes.ok) {
        const text = await upRes.text();
        const filtered = filterToolsListPayload(text, ct ?? '', upstream);
        const buf = Buffer.from(filtered, 'utf8');
        respHeaders['content-length'] = String(buf.length);
        res.writeHead(upRes.status, respHeaders);
        res.end(buf);
        return;
      }

      // Stream SSE responses chunk-by-chunk so long-lived GET notification streams never hang waiting for EOF
      if ((ct ?? '').toLowerCase().includes('text/event-stream') && upRes.body) {
        res.writeHead(upRes.status, respHeaders);
        const reader = upRes.body.getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done || res.destroyed) break;
            if (value && value.byteLength > 0) {
              res.write(Buffer.from(value));
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        if (!res.destroyed && !res.writableEnded) res.end();
        return;
      }

      const buf = Buffer.from(await upRes.arrayBuffer());
      respHeaders['content-length'] = String(buf.length);
      res.writeHead(upRes.status, respHeaders);
      res.end(buf);
    } catch {
      if (!res.destroyed && !res.writableEnded) res.destroy();
    } finally {
      res.off('close', onClose);
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }
    const pathname = extractRequestPathname(req.url);
    const proxyMatch = /^\/proxy\/([^/?#]+)\/?$/.exec(pathname);
    if (proxyMatch) {
      await this.handleProxyRequest(req, res, decodeURIComponent(proxyMatch[1]!));
      return;
    }
    const match = /^\/mcp(?:\/([^/?#]+))?\/?$/.exec(pathname);
    if (!match || (!this.callTool && this.extraTools.length === 0 && !this.sessionTools)) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const sessionId = match[1] ? decodeURIComponent(match[1]) : undefined;

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    const rpc = body as { id?: unknown; method?: string; params?: Record<string, unknown> };
    const hasId = rpc.id !== undefined && rpc.id !== null;
    const method = rpc.method;

    // Notifications (e.g. notifications/initialized) require no JSON-RPC response body
    if (!hasId) {
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === 'initialize') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'nopear', version: '3.2.0' },
        },
      });
      return;
    }

    if (method === 'ping') {
      sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      const catalogTools = this.callTool
        ? TOOL_CATALOG.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.parameters,
          }))
        : [];
      const dynamicSessionTools = this.sessionTools?.(sessionId) ?? [];
      const localTools = [...this.extraTools, ...dynamicSessionTools].map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.parameters,
      }));
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: [...catalogTools, ...localTools],
        },
      });
      return;
    }

    if (method === 'tools/call') {
      const name = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
      const args = (rpc.params?.arguments && typeof rpc.params.arguments === 'object' && !Array.isArray(rpc.params.arguments))
        ? (rpc.params.arguments as Record<string, unknown>)
        : {};
      const dynamicSessionTools = this.sessionTools?.(sessionId) ?? [];
      const localTool = [...this.extraTools, ...dynamicSessionTools].find((t) => t.name === name);
      if (localTool) {
        try {
          const out = await localTool.execute(`mcp_${String(rpc.id ?? '0')}`, args);
          const content = out.content.map((c) =>
            c.type === 'image'
              ? { type: 'image', data: c.data, mimeType: c.mimeType }
              : { type: 'text', text: c.text },
          );
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { ...(out.isError ? { isError: true } : {}), content },
          });
        } catch (err) {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] },
          });
        }
        return;
      }
      if (!this.callTool) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpc.id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        });
        return;
      }
      const invalid = validateToolArgs(name, args);
      if (invalid) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpc.id,
          error: { code: -32602, message: invalid },
        });
        return;
      }
      try {
        const out = await this.callTool(name as ToolName, args, sessionId);
        if (out.ok) {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify(out.result) }] },
          });
        } else {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: out.error }) }] },
          });
        }
      } catch (err) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpc.id,
          result: { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] },
        });
      }
      return;
    }

    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: rpc.id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  }
}
