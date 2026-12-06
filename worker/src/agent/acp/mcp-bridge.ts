// Loopback Streamable HTTP MCP bridge exposing nopear's TOOL_CATALOG (session_list, session_history,
// memory_get, memory_update, project_*, card_*, machine_list) to ACP child processes.
// Binds strictly to 127.0.0.1 on an ephemeral port with a per-process random Bearer token.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { TOOL_CATALOG, validateToolArgs, type ToolName, type ToolOutcome } from '@nopear/protocol';
import type { AcpMcpServerSpec } from './client';

export type CallToolFn = (name: ToolName, args: Record<string, unknown>, sessionId?: string) => Promise<ToolOutcome>;

const MAX_BODY_BYTES = 1024 * 1024;

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : null);
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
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

  constructor(private readonly callTool: CallToolFn) {}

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

  async close(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.port = 0;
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

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }
    const url = req.url ?? '';
    const match = /^\/mcp(?:\/([^/?#]+))?\/?$/.exec(url);
    if (!match) {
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
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: TOOL_CATALOG.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.parameters,
          })),
        },
      });
      return;
    }

    if (method === 'tools/call') {
      const name = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
      const args = (rpc.params?.arguments && typeof rpc.params.arguments === 'object' && !Array.isArray(rpc.params.arguments))
        ? (rpc.params.arguments as Record<string, unknown>)
        : {};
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
