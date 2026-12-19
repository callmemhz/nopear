import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeFrame,
  deriveKey,
  encodeFrame,
  fromB64url,
  generateClientKey,
  generateSigningKey,
  open,
  randomId,
  seal,
  signAuthz,
} from '@nopear/core/crypto';
import { PLAINTEXT_DISABLED_MESSAGE, type MachineEvent, type ResponseHeader } from '@nopear/protocol';
import { Gateway, type OpHandlers, type WatchHandlers } from './gateway';
import type { Identity } from './identity';
import {
  HEADER_LOCAL_TOKEN,
  loadCachedAuthz,
  saveCachedAuthz,
  startLocalWorkerSocket,
} from './local-socket';

function postUnix(
  socketPath: string,
  path: string,
  body: Uint8Array,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Record<string, string>; bytes: Uint8Array }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath,
      path,
      method: 'POST',
      headers: {
        ...headers,
        'content-length': String(body.byteLength),
      },
    });
    req.on('error', reject);
    req.on('response', (res) => {
      const outHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (typeof v === 'string') outHeaders[k] = v;
      }
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 500,
          headers: outHeaders,
          bytes: new Uint8Array(Buffer.concat(chunks)),
        });
      });
    });
    req.write(Buffer.from(body));
    req.end();
  });
}

test('local-socket: E2E RPC, binary RPC, SSE watch + disconnect teardown, plaintext refusal, and cached authz boot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nopear-local-worker-socket-long-path-test-'));
  const wk = generateClientKey();
  const platform = generateSigningKey();
  const identity: Identity = {
    workerId: 'w_localmac0001',
    priv: wk.priv,
    pub: wk.pub,
    secret: 'sec',
    platformPub: platform.pub,
  };
  const client = generateClientKey();
  const outsider = generateClientKey();

  let watchCancelled = false;
  const ops = {
    'sessions.get': async (args: { sessionId: string }) => ({
      session: { id: args.sessionId, title: 'Local Direct Session' },
    }),
    'blobs.get': async () => ({
      bytes: new Uint8Array([1, 3, 3, 7]),
      mediaType: 'image/png',
      name: 'shot.png',
    }),
  } as unknown as OpHandlers;

  const watches = {
    'machine.watch': async (_a: unknown, emit: (e: unknown) => void, signal: AbortSignal) => {
      emit({ type: 'session.removed', sessionId: 's_a' });
      emit({ type: 'session.removed', sessionId: 's_b' });
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            watchCancelled = true;
            resolve();
          },
          { once: true },
        );
      });
    },
  } as unknown as WatchHandlers;

  // Persist signed authz to disk and verify offline boot into a brand-new Gateway instance
  saveCachedAuthz(dir, {
    claimed: true,
    userId: 'u_owner',
    e2e: true,
    clients: [{ clientPub: client.pub, label: 'mac', sig: signAuthz(platform.seed, 'u_owner', client.pub) }],
  });

  const gateway = new Gateway({ identity, ops, watches });
  const loaded = loadCachedAuthz(dir);
  assert.ok(loaded);
  gateway.setAuthz(loaded);

  const srv = await startLocalWorkerSocket({
    home: dir,
    workerId: identity.workerId,
    saasUrl: 'https://nopear.dev/',
    gateway,
    pingMs: 80,
  });
  assert.ok(srv);

  const sharedKey = deriveKey(client.priv, identity.pub, identity.workerId, client.pub);
  const sealFrame = (op: string, args: unknown) =>
    seal(sharedKey, encodeFrame({ v: 3, rid: randomId(16), ts: Date.now(), op, args }));

  try {
    // 1) Wrong local token -> 403 forbidden
    const badTokenRes = await postUnix(srv.socketPath, `/api/w/${identity.workerId}/rpc`, new Uint8Array([1, 2, 3]), {
      'x-nopear-client': client.pub,
      [HEADER_LOCAL_TOKEN]: 'wrong-token',
    });
    assert.equal(badTokenRes.status, 403);

    // 2) Unauthorized clientPub -> 401 unauthorized
    const outsiderKey = deriveKey(outsider.priv, identity.pub, identity.workerId, outsider.pub);
    const outsiderRes = await postUnix(
      srv.socketPath,
      `/api/w/${identity.workerId}/rpc`,
      seal(outsiderKey, encodeFrame({ v: 3, rid: randomId(16), ts: Date.now(), op: 'sessions.get', args: { sessionId: 's1' } })),
      {
        'x-nopear-client': outsider.pub,
        [HEADER_LOCAL_TOKEN]: srv.token,
      },
    );
    assert.equal(outsiderRes.status, 401);

    // 3) Plaintext when e2e=true -> 400 PLAINTEXT_DISABLED_MESSAGE (exact SaaS/WorkerChannel contract)
    const plainRes = await postUnix(
      srv.socketPath,
      `/api/w/${identity.workerId}/rpc`,
      encodeFrame({ v: 3, rid: randomId(16), ts: Date.now(), op: 'sessions.get', args: { sessionId: 's_fast' } }),
      {
        'x-nopear-client': client.pub,
        'x-nopear-plain': '1',
        [HEADER_LOCAL_TOKEN]: srv.token,
      },
    );
    assert.equal(plainRes.status, 400);
    const plainErr = JSON.parse(Buffer.from(plainRes.bytes).toString('utf8')) as { error: { message: string } };
    assert.equal(plainErr.error.message, PLAINTEXT_DISABLED_MESSAGE);

    // 4) E2E sealed JSON RPC
    const rpcRes = await postUnix(
      srv.socketPath,
      `/api/w/${identity.workerId}/rpc`,
      sealFrame('sessions.get', { sessionId: 's_fast' }),
      {
        'x-nopear-client': client.pub,
        [HEADER_LOCAL_TOKEN]: srv.token,
      },
    );
    assert.equal(rpcRes.status, 200);
    assert.equal(rpcRes.headers['x-nopear-transport'], 'local-socket');
    const rpcDecoded = decodeFrame(open(sharedKey, rpcRes.bytes)).header as ResponseHeader;
    assert.ok(rpcDecoded.ok);
    assert.equal((rpcDecoded.result as { session: { id: string } }).session.id, 's_fast');

    // 5) Binary RPC (`blobs.get`) round-trips directly over Unix socket
    const blobRes = await postUnix(
      srv.socketPath,
      `/api/w/${identity.workerId}/rpc`,
      sealFrame('blobs.get', { hash: 'b1' }),
      {
        'x-nopear-client': client.pub,
        [HEADER_LOCAL_TOKEN]: srv.token,
      },
    );
    assert.equal(blobRes.status, 200);
    const blobFrame = decodeFrame(open(sharedKey, blobRes.bytes));
    const blobHeader = blobFrame.header as ResponseHeader;
    assert.ok(blobHeader.ok);
    assert.equal(blobHeader.mediaType, 'image/png');
    assert.equal(blobHeader.name, 'shot.png');
    assert.deepEqual(Array.from(blobFrame.body), [1, 3, 3, 7]);

    // 6) SSE `machine.watch` streams encrypted frames and cancels cleanly on client socket destroy
    const seen: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const watchBody = Buffer.from(sealFrame('machine.watch', {}));
      const req = httpRequest({
        socketPath: srv.socketPath,
        path: `/api/w/${identity.workerId}/watch`,
        method: 'POST',
        headers: {
          'x-nopear-client': client.pub,
          [HEADER_LOCAL_TOKEN]: srv.token,
          accept: 'text/event-stream',
          'content-length': String(watchBody.byteLength),
        },
      });
      req.on('error', (err) => {
        if (seen.length === 2) resolve();
        else reject(err);
      });
      req.on('response', (res) => {
        assert.equal(res.statusCode, 200);
        let buf = '';
        res.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const parts = buf.split('\n\n');
          buf = parts.pop() ?? '';
          for (const block of parts) {
            const line = block.split('\n').find((l) => l.startsWith('data: '));
            if (!line) continue;
            const payload = line.slice('data: '.length).trim();
            if (!payload) continue;
            const ev = decodeFrame(open(sharedKey, fromB64url(payload))).header as MachineEvent;
            if (ev.type === 'session.removed') {
              seen.push(ev.sessionId);
              if (seen.length === 2) {
                res.destroy();
                req.destroy();
                resolve();
              }
            }
          }
        });
      });
      req.write(watchBody);
      req.end();
    });

    assert.deepEqual(seen, ['s_a', 's_b']);

    const deadline = Date.now() + 1000;
    while (!watchCancelled && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(watchCancelled, true, 'aborting Unix socket SSE stream must cancel Gateway watch');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
