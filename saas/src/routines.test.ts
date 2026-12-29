import assert from 'node:assert/strict';
import test from 'node:test';
import type { RpcOp, SaasEvent, Session, ToolOutcome } from '@nopear/protocol';
import type { CollabEvents, CollabHub } from './collab';
import { RoutinesManager } from './routines';
import { openStore } from './store';

test('RoutinesManager: daily spawn_child tree, offline catch-up deduplication, and webhook reuse_session', async () => {
  const store = await openStore('sqlite::memory:');
  const user = await store.users.upsertDev('zhaohe@example.com');
  await store.workers.register('w_fb01', 'a'.repeat(43), '0'.repeat(64));
  await store.workers.claimDirect('w_fb01', user.id, 'FiberState Dev');
  await store.workers.update('w_fb01', { version: '3.2.0' });

  let online = true;
  let seq = 0;
  const rpcCalls: Array<{ op: RpcOp; args: Record<string, unknown> }> = [];
  const emitted: SaasEvent[] = [];

  const hub: CollabHub = {
    isOnline: () => online,
    sendToWorker: () => true,
    pushAuthz: async () => {},
    plainRpc: async (_wid, op, rawArgs): Promise<ToolOutcome> => {
      const args = rawArgs as Record<string, unknown>;
      rpcCalls.push({ op, args });
      if (op === 'sessions.create') {
        seq += 1;
        const sid = `cli_rtn_${seq}`;
        const session: Session = {
          id: sid,
          workerId: 'w_fb01',
          kind: 'chat',
          title: String(args.title || 'Routine'),
          cwd: String(args.cwd || '/home/zhaohe/makeplay'),
          status: 'running',
          createdAt: new Date().toISOString(),
          lastActivityAt: new Date().toISOString(),
          preview: '',
          pinned: false,
          starred: false,
          archived: false,
          model: String(args.model || ''),
          thinking: 'medium',
          promptCount: 0,
          taskCount: 0,
          ...(typeof args.parentSessionId === 'string' ? { parentSessionId: args.parentSessionId } : {}),
          ...(typeof args.linkName === 'string' ? { linkName: args.linkName } : {}),
        };
        return { ok: true, result: { session } };
      }
      if (op === 'messages.send') {
        return { ok: true, result: { queued: false } };
      }
      return { ok: true, result: {} };
    },
  };

  const events: CollabEvents = {
    emit: (_uid, e) => {
      emitted.push(e);
    },
  };

  const mgr = new RoutinesManager({
    store,
    hub,
    events,
    publicUrl: 'https://nopear.dev',
  });

  // 1) Create a daily 09:00 Asia/Shanghai routine in `spawn_child` mode (no pre-existing anchorSessionId)
  const baseMs = Date.parse('2026-12-29T00:30:00.000Z'); // 08:30 CST
  const r1 = await mgr.create(
    user.id,
    {
      name: '搜推每日实验评估',
      prompt: '对比 {{date}} 昨日实验指标并给出新配方建议',
      workerId: 'w_fb01',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      cwd: '/home/zhaohe/makeplay',
      runtime: 'claude',
      sessionMode: 'spawn_child',
    },
    baseMs,
  );
  assert.equal(r1.nextRunAt, '2026-12-29T01:00:00.000Z');

  // Tick at 09:01 CST -> Day 1 creates the root anchor session `cli_rtn_1`
  const day1Ms = Date.parse('2026-12-29T01:01:00.000Z');
  const fired1 = await mgr.tick(day1Ms);
  assert.equal(fired1, 1);
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0]?.op, 'sessions.create');
  assert.equal(rpcCalls[0]?.args.parentSessionId, undefined);

  const afterDay1 = await mgr.get(user.id, r1.id);
  assert.equal(afterDay1.anchorSessionId, 'cli_rtn_1');
  assert.equal(afterDay1.lastRunStatus, 'running');
  assert.equal(afterDay1.nextRunAt, '2026-12-30T01:00:00.000Z');

  // Simulate worker reporting session idle + recap via sessionIndex -> settles run to `completed`
  await mgr.onSessionIndexUpdated(user.id, 'w_fb01', [
    {
      workerId: 'w_fb01',
      sessionId: 'cli_rtn_1',
      title: '搜推每日实验评估',
      preview: '配方 B 胜出 +4.2%',
      recap: '离线评测完成，建议切 10% 流量到配方 B',
      status: 'idle',
      projectId: null,
      cwd: '/home/zhaohe/makeplay',
      createdAt: '2026-12-29T01:01:00.000Z',
      lastActivityAt: '2026-12-29T01:05:00.000Z',
    },
  ]);
  const settled1 = await mgr.get(user.id, r1.id);
  assert.equal(settled1.lastRunStatus, 'completed');
  const runs1 = await mgr.listRuns(user.id, r1.id);
  assert.equal(runs1[0]?.status, 'completed');
  assert.equal(runs1[0]?.summary, '离线评测完成，建议切 10% 流量到配方 B');

  // 2) Day 2 & Day 3 while worker is offline -> deduplicates to ONE `queued_offline` catch-up run
  online = false;
  await mgr.tick(Date.parse('2026-12-30T01:01:00.000Z'));
  await mgr.tick(Date.parse('2026-12-31T01:01:00.000Z'));
  const runsWhileOffline = await mgr.listRuns(user.id, r1.id);
  assert.equal(runsWhileOffline.filter((r) => r.status === 'queued_offline').length, 1);

  // Worker comes back online -> immediately dispatches Day 2/3 catch-up as a linked child card of `cli_rtn_1`!
  online = true;
  await mgr.onWorkerOnline('w_fb01');
  assert.equal(rpcCalls.length, 2);
  assert.equal(rpcCalls[1]?.op, 'sessions.create');
  assert.equal(rpcCalls[1]?.args.parentSessionId, 'cli_rtn_1');
  assert.ok(String(rpcCalls[1]?.args.linkName).startsWith('run-'));

  // 3) Webhook trigger on a `reuse_session` routine appends via `messages.send` with `{{payload}}`
  const r2 = await mgr.create(user.id, {
    name: 'TinyHog 归档后触发评测',
    prompt: '收到新归档分片，开始跑 shadow-eval',
    workerId: 'w_fb01',
    cronExpr: null,
    sessionMode: 'reuse_session',
  });
  const token = r2.webhookUrl.split('/').pop()!;
  const wh1 = await mgr.triggerByWebhook(token, '{"shard":"2026-12-29"}');
  assert.equal(wh1.run.sessionId, 'cli_rtn_3');

  const wh2 = await mgr.triggerByWebhook(token, '{"shard":"2026-12-30"}');
  assert.equal(wh2.run.sessionId, 'cli_rtn_3');
  const lastRpc = rpcCalls.at(-1)!;
  assert.equal(lastRpc.op, 'messages.send');
  assert.equal(lastRpc.args.sessionId, 'cli_rtn_3');
  assert.ok(String(lastRpc.args.text).includes('2026-12-30'));
  assert.ok(emitted.some((e) => e.type === 'routine.updated'));

  await store.close();
});
