// End-to-end encrypted Worker → Desktop Client `BrowserPane` automation relay.
// Desktop clients (`NoPear.app`) subscribe to `machine.watch` with `{ clientBrowser: true }`.
// When any Agent on this worker (including remote Linux servers) invokes `browser`, actions are dispatched
// to the most recently attached live desktop client and settled via `browser.clientResult` RPC.
import { randomId } from '@nopear/core/crypto';
import type { MachineEvent } from '@nopear/protocol';

interface AttachedBrowserClient {
  id: string;
  emit: (e: MachineEvent) => void;
}

interface PendingBrowserRequest {
  reqId: string;
  clientId: string;
  resolve: (res: Record<string, any>) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

export class ClientBrowserRelay {
  private readonly clients: AttachedBrowserClient[] = [];
  private readonly pending = new Map<string, PendingBrowserRequest>();

  attachClient(emit: (e: MachineEvent) => void, signal: AbortSignal): () => void {
    if (signal.aborted) return () => {};
    const clientId = randomId();
    const entry: AttachedBrowserClient = { id: clientId, emit };
    this.clients.push(entry);

    const detach = () => {
      const idx = this.clients.findIndex((c) => c.id === clientId);
      if (idx >= 0) this.clients.splice(idx, 1);
      // Fail fast any in-flight request bound to this disconnected client if no other client took over
      for (const [reqId, p] of this.pending) {
        if (p.clientId === clientId) {
          this.settle(reqId, {
            ok: false,
            error: 'NoPear 桌面客户端连接已断开，浏览器操作已中止',
          });
        }
      }
    };

    signal.addEventListener('abort', detach, { once: true });
    return () => {
      signal.removeEventListener('abort', detach);
      detach();
    };
  }

  hasOnlineClient(): boolean {
    return this.clients.length > 0;
  }

  resolveResult(reqId: string, result: Record<string, unknown>): boolean {
    return this.settle(reqId, result);
  }

  private settle(reqId: string, result: Record<string, any>): boolean {
    const p = this.pending.get(reqId);
    if (!p) return false;
    this.pending.delete(reqId);
    clearTimeout(p.timer);
    p.cleanupAbort?.();
    p.resolve(result);
    return true;
  }

  act(
    action: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 25_000,
  ): Promise<Record<string, any>> {
    const client = this.clients[this.clients.length - 1];
    if (!client) {
      return Promise.resolve({
        ok: false,
        error: '当前没有在线的 NoPear 桌面客户端浏览器面板',
      });
    }
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, error: '浏览器操作已取消' });
    }

    const reqId = randomId();
    return new Promise<Record<string, any>>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(reqId, {
          ok: false,
          error: '等待客户端 BrowserPane 响应超时（请确认 NoPear.app 处于打开状态）',
        });
      }, timeoutMs);

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          this.settle(reqId, { ok: false, error: '浏览器操作已取消' });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(reqId, {
        reqId,
        clientId: client.id,
        resolve,
        timer,
        cleanupAbort,
      });

      try {
        client.emit({ type: 'browser.request', reqId, action });
      } catch (err) {
        this.settle(reqId, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }
}
