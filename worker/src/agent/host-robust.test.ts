// Robustness & built-in tool/subagent regressions for native SessionHost + faux provider.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, SessionEvent } from '@nopear/protocol';
import { loadConfig, type WorkerConfig } from '../config';
import { OpError } from '../errors';
import { BlobStore } from './blobs';
import { MetaStore, type SessionMeta } from './meta-store';
import { createModelRuntime } from './models';
import { SessionHost } from './host';

process.env.NOPEAR_TEST_FAUX = '1';

class SlowMeta extends MetaStore {
  slowMs = 0;
  failRewindPatch = false;
  override async patch(id: string, p: Partial<SessionMeta>, unset?: Array<keyof SessionMeta>): Promise<SessionMeta | undefined> {
    if (this.failRewindPatch && unset?.includes('leafId')) throw new Error('disk full (meta)');
    if (this.slowMs && p.preview !== undefined) await new Promise((r) => setTimeout(r, this.slowMs));
    return super.patch(id, p, unset);
  }
}
class CountingBlobs extends BlobStore {
  puts = 0;
  override async put(b: Uint8Array, t: string) {
    this.puts++;
    return super.put(b, t);
  }
}

interface Env {
  cfg: WorkerConfig;
  meta: SlowMeta;
  blobs: CountingBlobs;
  host: SessionHost;
}
const hosts: SessionHost[] = [];
after(async () => {
  for (const h of hosts) await h.shutdown().catch(() => {});
});
const rtP = (async () => {
  const home = mkdtempSync(join(tmpdir(), 'hostr-rt-'));
  return createModelRuntime(
    loadConfig({
      NOPEAR_SAAS_URL: 'http://s',
      NOPEAR_HOME: home,
      NOPEAR_PI_AUTH: join(home, 'a.json'),
      NOPEAR_PI_MODELS: join(home, 'm.json'),
    }),
  );
})();

async function env(opts: { home?: string; idleMs?: number; autoTitle?: boolean; runsDir?: string } = {}): Promise<Env> {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'hostr-'));
  const cfg = loadConfig({
    NOPEAR_SAAS_URL: 'http://saas.test',
    NOPEAR_HOME: home,
    NOPEAR_DEFAULT_CWD: join(home, 'work'),
    NOPEAR_DEFAULT_MODEL: 'faux/echo',
    NOPEAR_PI_AUTH: join(home, 'auth.json'),
    NOPEAR_PI_MODELS: join(home, 'models.json'),
    NOPEAR_IDLE_DISPOSE_MS: String(opts.idleMs ?? 60000),
    NOPEAR_AUTO_TITLE: opts.autoTitle === false ? '0' : '1',
  });
  const meta = new SlowMeta(join(home, 'sessions.json'));
  await meta.load();
  const blobs = new CountingBlobs(cfg.blobsDir);
  const host = new SessionHost({
    config: cfg,
    meta,
    blobs,
    models: await rtP,
    workerId: 'w_test',
    ...(opts.runsDir ? { subagentRunsDir: opts.runsDir } : {}),
  });
  await host.init();
  hosts.push(host);
  return { cfg, meta, blobs, host };
}

class Watcher {
  events: SessionEvent[] = [];
  private ac = new AbortController();
  done: Promise<void>;
  error: unknown;
  constructor(host: SessionHost, id: string, cursor?: string) {
    this.done = host
      .watch(id, cursor, (e) => this.events.push(e), this.ac.signal)
      .catch((e) => {
        this.error = e;
      });
  }
  async until(pred: (evs: SessionEvent[]) => boolean, ms = 10000): Promise<void> {
    const t0 = Date.now();
    while (!pred(this.events)) {
      if (Date.now() - t0 > ms) throw new Error('timeout; got ' + this.events.map((e) => e.type).join(','));
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  stop(): Promise<void> {
    this.ac.abort();
    return this.done;
  }
}

const textOf = (m: Message) => m.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const idleTransitions = (evs: SessionEvent[]) => {
  let n = 0;
  let running = false;
  for (const e of evs) {
    if (e.type !== 'session.updated' && e.type !== 'snapshot') continue;
    if (e.session.status === 'running') running = true;
    else if (running && e.session.status === 'idle') {
      n++;
      running = false;
    }
  }
  return n;
};

async function idleSession(h: SessionHost, text = 'hi'): Promise<string> {
  const s = await h.create({ text, clientMsgId: `c-${Math.random()}` });
  await h.waitIdle(s.id);
  return s.id;
}

test('F1: concurrent sends on an idle session are serialized into one coherent run', async () => {
  const { host } = await env();
  const sid = await idleSession(host);
  const w = new Watcher(host, sid);
  await w.until((e) => e.length > 0);
  const [a, b] = await Promise.all([
    host.send({ sessionId: sid, text: 'slow: a', clientMsgId: 'a' }),
    host.send({ sessionId: sid, text: 'slow: b', clientMsgId: 'b' }),
  ]);
  assert.equal(a.queued, false);
  assert.equal(b.queued, true);
  await host.waitIdle(sid);
  await sleep(100);
  const msgs = (await host.page({ sessionId: sid })).messages;
  assert.deepEqual(
    msgs.filter((m) => m.role === 'user').map(textOf),
    ['hi', 'slow: a', 'slow: b'],
  );
  const echoes = msgs.filter((m) => m.role === 'assistant').map(textOf);
  assert.ok(echoes.includes('echo: slow: a') && echoes.includes('echo: slow: b'), echoes.join('|'));
  assert.equal(idleTransitions(w.events), 1, 'exactly one running→idle');
  const liveIds = new Set(
    w.events.flatMap((e) => (e.type === 'message.upsert' && e.message.id.startsWith('live:') ? [e.message.id] : [])),
  );
  const replaced = new Set(w.events.flatMap((e) => (e.type === 'message.upsert' && e.replaces ? [e.replaces] : [])));
  for (const id of liveIds) assert.ok(replaced.has(id), `orphaned ${id}`);
  await w.stop();
});

test('F2: snapshot taken while the publish chain lags does not duplicate streamed text', async () => {
  const { host, meta } = await env();
  const sid = await idleSession(host);
  const long = 'z'.repeat(1600);
  meta.slowMs = 400;
  await host.send({ sessionId: sid, text: long, clientMsgId: 'L' });
  await sleep(200);
  const w = new Watcher(host, sid);
  await w.until((evs) =>
    evs.some(
      (e) =>
        e.type === 'message.upsert' &&
        e.message.role === 'assistant' &&
        e.message.status === 'complete' &&
        textOf(e.message).startsWith('echo: z'),
    ),
  );
  meta.slowMs = 0;
  const snap = w.events[0] as Extract<SessionEvent, { type: 'snapshot' }>;
  assert.equal(snap.type, 'snapshot');
  const live = snap.messages.find((m) => m.id.startsWith('live:'));
  assert.ok(live, 'snapshot carried the in-flight message');
  const blocks = structuredClone(live!.blocks) as Array<{ type: string; text: string }>;
  for (const e of w.events) {
    if (e.type === 'message.delta' && e.messageId === live!.id) {
      const cur = blocks[e.index];
      if (cur && cur.type === e.kind) cur.text += e.text;
      else blocks[e.index] = { type: e.kind, text: e.text };
    }
    if (e.type === 'message.upsert' && e.message.id === live!.id) {
      blocks.splice(0, blocks.length, ...(structuredClone(e.message.blocks) as typeof blocks));
    }
  }
  assert.equal(
    blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join(''),
    `echo: ${long}`,
  );
  assert.ok(!snap.messages.some((m) => m.blocks.some((b) => b == null)), 'no holes');
  await w.stop();
});

test('F4: re-sending the same clientMsgId is idempotent; duplicate text with distinct clientMsgIds preserves each ID', async () => {
  const { host } = await env();
  const sid = await idleSession(host);
  await host.send({ sessionId: sid, text: 'once', clientMsgId: 'dup' });
  await host.send({ sessionId: sid, text: 'once', clientMsgId: 'dup' });
  await host.waitIdle(sid);
  await host.send({ sessionId: sid, text: 'once', clientMsgId: 'dup' });
  await host.waitIdle(sid);

  await host.send({ sessionId: sid, text: 'slow: a', clientMsgId: 'A' });
  const r1 = await host.send({ sessionId: sid, text: 'same text', clientMsgId: 'D1' });
  const r2 = await host.send({ sessionId: sid, text: 'same text', clientMsgId: 'D2' });
  assert.equal(r1.queued, true);
  assert.equal(r2.queued, true);
  await host.waitIdle(sid);

  const page = (await host.page({ sessionId: sid })).messages;
  const onceUsers = page.filter((m) => m.role === 'user' && textOf(m) === 'once');
  assert.equal(onceUsers.length, 1);
  const sameUsers = page.filter((m) => m.role === 'user' && textOf(m) === 'same text');
  assert.deepEqual(sameUsers.map((m) => m.clientMsgId), ['D1', 'D2']);
});

test('queueUpdate & queueRemove: edit queued text/delivery and remove queued item while running', async () => {
  const { host } = await env();
  const sid = await idleSession(host);
  await host.send({ sessionId: sid, text: 'slow: first', clientMsgId: 'q-run' });
  await host.send({ sessionId: sid, text: 'draft 1', clientMsgId: 'q-edit' });
  await host.send({ sessionId: sid, text: 'drop me', clientMsgId: 'q-drop' });

  await host.queueUpdate({ sessionId: sid, id: 'q-edit', text: 'edited prompt', delivery: 'steer' });
  await host.queueRemove({ sessionId: sid, id: 'q-drop' });
  await host.waitIdle(sid);

  const users = (await host.page({ sessionId: sid })).messages.filter((m) => m.role === 'user').map(textOf);
  assert.ok(users.includes('edited prompt'));
  assert.ok(!users.includes('drop me'));
});

test('F6+F8: idle dispose frees the sync log, and a watch arriving while dispose is pending still works', async () => {
  const { host, meta } = await env({ idleMs: 50 });
  const sid = await idleSession(host);
  const w0 = new Watcher(host, sid);
  await w0.until((e) => e.length > 0);
  await w0.stop();
  const oldCursor = w0.events[w0.events.length - 1]!.cursor;
  meta.slowMs = 300;
  await host.send({ sessionId: sid, text: 'go', clientMsgId: 'g' });
  await host.waitIdle(sid).catch(() => {});
  await sleep(100);
  const w = new Watcher(host, sid, oldCursor);
  await w.until((e) => e.length > 0);
  meta.slowMs = 0;
  await host.send({ sessionId: sid, text: 'after dispose', clientMsgId: 'g2' });
  await w.until((evs) =>
    evs.some(
      (e) => e.type === 'message.upsert' && e.message.status === 'complete' && textOf(e.message) === 'echo: after dispose',
    ),
  );
  await w.stop();
  await sleep(200);
  const w2 = new Watcher(host, sid, w.events[w.events.length - 1]!.cursor);
  await w2.until((e) => e.length > 0);
  assert.equal(w2.events[0]!.type, 'snapshot');
  await w2.stop();
});

test('F7: a session restarted before its first reply keeps its identity and history', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hostr-f7-'));
  let e = await env({ home });
  const s = await e.host.create({ text: 'later', clientMsgId: 'x' }, { autoStart: false });
  await e.host.shutdown();
  e = await env({ home });
  await e.host.send({ sessionId: s.id, text: 'first', clientMsgId: 'f' });
  await e.host.waitIdle(s.id);
  await sleep(100);
  const m = e.meta.get(s.id)!;
  assert.ok(existsSync(m.sessionFile), 'meta.sessionFile points at the written file');
  await e.host.shutdown();
  e = await env({ home });
  const page = await e.host.page({ sessionId: s.id });
  assert.deepEqual(page.messages.map(textOf), ['first', 'echo: first']);
  assert.equal(e.host.get(s.id).id, s.id);
});

test('F10: repeated snapshots/pages do not re-hash images', async () => {
  const { host, blobs } = await env();
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const s = await host.create({
    text: 'look',
    clientMsgId: 'i',
    attachments: [{ kind: 'image', name: 'p.png', mediaType: 'image/png', dataBase64: png }],
  });
  await host.waitIdle(s.id);
  await sleep(100);
  const p1 = await host.page({ sessionId: s.id });
  assert.ok(p1.messages[0]!.blocks.some((b) => b.type === 'image'));
  const before = blobs.puts;
  await host.page({ sessionId: s.id });
  const w = new Watcher(host, s.id);
  await w.until((e) => e.length > 0);
  await w.stop();
  assert.equal(blobs.puts, before);
});

test('F14: deleting a session ends its watchers with not_found', async () => {
  const { host } = await env();
  const sid = await idleSession(host);
  const w = new Watcher(host, sid);
  await w.until((e) => e.length > 0);
  await host.delete(sid);
  await Promise.race([
    w.done,
    sleep(2000).then(() => {
      throw new Error('watch did not end');
    }),
  ]);
  assert.ok(w.error instanceof OpError && w.error.code === 'not_found');
});

test('T12-F1: a send after idle dispose persists preview and the turn survives a restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hostr-t12-'));
  const e = await env({ home, idleMs: 50 });
  const sid = await idleSession(e.host, 'first');
  await e.host.send({ sessionId: sid, text: 'second', clientMsgId: 's2' });
  await e.host.waitIdle(sid);
  const second = (await e.host.page({ sessionId: sid })).messages.find((m) => m.role === 'user' && textOf(m) === 'second')!;
  await e.host.rewind(sid, second.id);
  await e.host.send({ sessionId: sid, text: 'branch', clientMsgId: 'b' });
  await e.host.waitIdle(sid);
  await sleep(300);
  assert.equal(e.host.get(sid).status, 'idle');
  await e.host.send({ sessionId: sid, text: 'after idle', clientMsgId: 'ai' });
  await e.host.waitIdle(sid);
  await sleep(300);
  assert.equal(e.meta.get(sid)!.preview, 'echo: after idle', 'preview reflects the post-dispose turn');
  const e2 = await env({ home });
  const msgs = (await e2.host.page({ sessionId: sid })).messages;
  assert.deepEqual(msgs.map(textOf), ['first', 'echo: first', 'branch', 'echo: branch', 'after idle', 'echo: after idle']);
  assert.equal(e2.host.get(sid).preview, 'echo: after idle');
});

test('T12-F1b: a stored leafId missing from the session file falls back to the file leaf (with a warning)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hostr-t12b-'));
  let e = await env({ home });
  const sid = await idleSession(e.host, 'one');
  await e.host.send({ sessionId: sid, text: 'two', clientMsgId: 't' });
  await e.host.waitIdle(sid);
  await e.host.shutdown();
  await e.meta.patch(sid, { leafId: 'nope-gone' });
  e = await env({ home });
  const warns: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => {
    warns.push(a.map(String).join(' '));
  };
  let msgs: Message[];
  try {
    msgs = (await e.host.page({ sessionId: sid })).messages;
  } finally {
    console.warn = orig;
  }
  assert.deepEqual(msgs.map(textOf), ['one', 'echo: one', 'two', 'echo: two'], 'no entries hidden');
  assert.ok(warns.some((w) => w.includes('nope-gone')), `warned: ${warns.join(' | ')}`);
});

test('T12-F5: rewind while the publish chain still holds the last run upserts keeps the rewound preview', async () => {
  const { host, meta } = await env();
  const sid = await idleSession(host, 'one');
  meta.slowMs = 250;
  await host.send({ sessionId: sid, text: 'two', clientMsgId: 't' });
  const t0 = Date.now();
  while (host.get(sid).status !== 'idle' || (await host.page({ sessionId: sid })).messages.length < 4) {
    if (Date.now() - t0 > 5000) throw new Error('run did not finish');
    await sleep(5);
  }
  const two = (await host.page({ sessionId: sid })).messages.find((m) => m.role === 'user' && textOf(m) === 'two')!;
  await host.rewind(sid, two.id);
  await host.waitIdle(sid);
  meta.slowMs = 0;
  assert.equal(meta.get(sid)!.preview, 'echo: one');
  assert.equal(host.get(sid).preview, 'echo: one');
});

test('W6-F2: rewind still publishes messages.removed when the meta patch fails', async () => {
  const { host, meta } = await env();
  const sid = await idleSession(host, 'one');
  await host.send({ sessionId: sid, text: 'two', clientMsgId: 't' });
  await host.waitIdle(sid);
  const two = (await host.page({ sessionId: sid })).messages.find((m) => m.role === 'user' && textOf(m) === 'two')!;
  const w = new Watcher(host, sid);
  await w.until((e) => e.length > 0);
  meta.failRewindPatch = true;
  const orig = console.warn;
  const warns: string[] = [];
  console.warn = (...a: unknown[]) => {
    warns.push(a.map(String).join(' '));
  };
  try {
    await host.rewind(sid, two.id);
    await w.until((evs) => evs.some((e) => e.type === 'messages.removed'), 3000);
  } finally {
    console.warn = orig;
    meta.failRewindPatch = false;
    await w.stop();
  }
  const removed = w.events.find(
    (e): e is Extract<SessionEvent, { type: 'messages.removed' }> => e.type === 'messages.removed',
  )!;
  assert.ok(removed.ids.length >= 2, `removed ${removed.ids.join(',')}`);
  assert.ok(warns.some((x) => x.includes('disk full (meta)')), `warned: ${warns.join(' | ')}`);
});

test('built-in coding tools: write, edit, grep, find, ls, bash streaming progress', async () => {
  const { host } = await env({ autoTitle: false });
  const work = mkdtempSync(join(tmpdir(), 'tools-cwd-'));
  mkdirSync(join(work, 'sub'), { recursive: true });
  const s = await host.create({
    text: 'tool:write {"path":"sub/hello.ts","content":"export const x = 1;\\nexport const y = 2;\\n"}',
    clientMsgId: 'tw-1',
    cwd: work,
  });
  await host.waitIdle(s.id);
  assert.equal(readFileSync(join(work, 'sub/hello.ts'), 'utf8'), 'export const x = 1;\nexport const y = 2;\n');

  await host.send({
    sessionId: s.id,
    text: 'tool:edit {"path":"sub/hello.ts","oldText":"export const x = 1;","newText":"export const x = 42;"}',
    clientMsgId: 'te-1',
  });
  await host.waitIdle(s.id);
  assert.match(readFileSync(join(work, 'sub/hello.ts'), 'utf8'), /x = 42/);

  await host.send({
    sessionId: s.id,
    text: 'tool:grep {"pattern":"x = 42","path":"sub"}',
    clientMsgId: 'tg-1',
  });
  await host.waitIdle(s.id);
  const lastText = async () => textOf((await host.page({ sessionId: s.id })).messages.filter((m) => m.role === 'assistant').at(-1)!);
  assert.match(await lastText(), /hello\.ts/);

  await host.send({
    sessionId: s.id,
    text: 'tool:find {"pattern":"hello"}',
    clientMsgId: 'tf-1',
  });
  await host.waitIdle(s.id);
  assert.match(await lastText(), /sub\/hello\.ts/);

  const w = new Watcher(host, s.id);
  await w.until((e) => e.length > 0);
  await host.send({
    sessionId: s.id,
    text: 'tool:bash {"command":"echo step-alpha && echo step-beta"}',
    clientMsgId: 'tb-1',
  });
  await host.waitIdle(s.id);
  assert.match(await lastText(), /step-alpha/);
  assert.match(await lastText(), /step-beta/);
  await w.stop();
});

test('built-in subagent tool: foreground, async background auto-wakeup, workflowScript runs.all, and control actions', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'sub-runs-'));
  const { host } = await env({ autoTitle: false, runsDir });
  const s = await host.create({
    text: 'tool:subagent {"task":"say foreground hello","agent":"scout"}',
    clientMsgId: 'sub-fg',
  });
  await host.waitIdle(s.id);
  const fgReply = textOf((await host.page({ sessionId: s.id })).messages.filter((m) => m.role === 'assistant').at(-1)!);
  assert.match(fgReply, /echo: say foreground hello/);

  // Control actions: list & validate workflowScript
  await host.send({
    sessionId: s.id,
    text: 'tool:subagent {"action":"list"}',
    clientMsgId: 'sub-list',
  });
  await host.waitIdle(s.id);
  const listReply = textOf((await host.page({ sessionId: s.id })).messages.filter((m) => m.role === 'assistant').at(-1)!);
  assert.match(listReply, /Subagent Capabilities/);

  await host.send({
    sessionId: s.id,
    text: 'tool:subagent {"action":"validate","workflowScript":"const r = await runs.all([]); return r;"}',
    clientMsgId: 'sub-val',
  });
  await host.waitIdle(s.id);
  const valReply = textOf((await host.page({ sessionId: s.id })).messages.filter((m) => m.role === 'assistant').at(-1)!);
  assert.match(valReply, /"valid":true/);

  // Parallel JS workflowScript (`runs.all`)
  await host.send({
    sessionId: s.id,
    text: 'tool:subagent {"workflowScript":"const r = await runs.all([{ key: \\"laneA\\", agent: \\"worker\\", task: \\"lane alpha\\" }, { key: \\"laneB\\", agent: \\"worker\\", task: \\"lane beta\\" }]); return r.map(x => x.key + \\"=\\" + x.output).join(\\" | \\");"}',
    clientMsgId: 'sub-wf',
  });
  await host.waitIdle(s.id);
  const wfReply = textOf((await host.page({ sessionId: s.id })).messages.filter((m) => m.role === 'assistant').at(-1)!);
  assert.match(wfReply, /laneA=echo: lane alpha/);
  assert.match(wfReply, /laneB=echo: lane beta/);

  // Async (`async: true`) background subagent + automatic parent wakeup turn (`triggerTurn`)
  const w = new Watcher(host, s.id);
  await w.until((e) => e.length > 0);
  await host.send({
    sessionId: s.id,
    text: 'tool:subagent {"task":"slow: background work","agent":"worker-bot","async":true}',
    clientMsgId: 'sub-bg',
  });
  await host.waitIdle(s.id);

  // Wait for BOTH the background subagent completion system notice AND the auto-triggered parent assistant follow-up reply!
  await w.until(
    (evs) =>
      evs.some(
        (e) => e.type === 'message.upsert' && e.message.role === 'system' && e.message.notice?.status === 'completed',
      ) &&
      evs.some(
        (e) =>
          e.type === 'message.upsert' &&
          e.message.role === 'assistant' &&
          e.message.status === 'complete' &&
          textOf(e.message).includes('subagent-notification'),
      ),
    10000,
  );
  await host.waitIdle(s.id);

  const noticeEv = w.events.find(
    (e): e is Extract<SessionEvent, { type: 'message.upsert' }> =>
      e.type === 'message.upsert' && e.message.role === 'system' && e.message.notice?.status === 'completed',
  )!;
  assert.equal(noticeEv.message.notice?.agent, 'worker-bot');
  assert.match(textOf(noticeEv.message), /echo: slow: background work/);

  // And taskTranscript can inspect the background subagent's own native transcript
  const taskEvs = w.events.filter((e): e is Extract<SessionEvent, { type: 'tasks' }> => e.type === 'tasks');
  const bgTask = taskEvs.flatMap((e) => e.tasks).find((t) => t.agent === 'worker-bot' && t.transcript?.runId);
  assert.ok(bgTask?.transcript?.runId, 'background task exposed transcript ref');
  const childPage = await host.taskTranscript({
    sessionId: s.id,
    runId: bgTask!.transcript!.runId,
    step: 0,
  });
  assert.ok(childPage.messages.some((m) => textOf(m).includes('echo: slow: background work')));
  await w.stop();
});

test('auto title after the first reply; a client rename wins and is never overwritten', async () => {
  const { host, meta } = await env();
  const sid = await idleSession(host, 'please name me');
  const until = async (pred: () => boolean) => {
    const t0 = Date.now();
    while (!pred()) {
      if (Date.now() - t0 > 5000) throw new Error('timeout');
      await sleep(20);
    }
  };
  await until(() => meta.get(sid)?.titleSource === 'auto');
  const auto = meta.get(sid)!.title;
  assert.notEqual(auto, 'please name me', 'the faux model answered, so the title came from the model');
  assert.ok(auto.length > 0 && [...auto].length <= 40);
  await host.update({ sessionId: sid, title: '我的标题' });
  assert.equal(meta.get(sid)!.titleSource, 'user');
  await host.send({ sessionId: sid, text: 'again', clientMsgId: 'again' });
  await host.waitIdle(sid);
  await sleep(100);
  assert.equal(meta.get(sid)!.title, '我的标题');
  const s2 = await host.create({ text: 'x', title: '手动', clientMsgId: 'c2' });
  await host.waitIdle(s2.id);
  await sleep(100);
  assert.deepEqual([meta.get(s2.id)!.title, meta.get(s2.id)!.titleSource], ['手动', 'user']);
});

test('auto title: a reply with no title (thinking used the budget, provider error) is retried after later runs, up to 3 tries', async () => {
  const { host, meta } = await env();
  const rt = await rtP;
  const real = rt.completeSimple.bind(rt);
  const calls: Array<Record<string, unknown>> = [];
  const replies: Array<'thinking' | 'error' | 'ok'> = ['thinking', 'error', 'ok'];
  const warn = console.warn;
  const warns: string[] = [];
  console.warn = (...a: unknown[]) => {
    warns.push(a.join(' '));
  };
  (rt as { completeSimple: unknown }).completeSimple = async (_model: never, _ctx: never, opts: Record<string, unknown>) => {
    calls.push(opts);
    const r = {
      role: 'assistant',
      api: 'faux',
      provider: 'faux',
      model: 'echo',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: Date.now(),
      content: [],
    };
    const kind = replies.shift() ?? 'ok';
    if (kind === 'thinking') return { ...r, stopReason: 'length', content: [{ type: 'thinking', thinking: 'hmm…' }] };
    if (kind === 'error') return { ...r, stopReason: 'error', errorMessage: '400 quota', content: [] };
    return { ...r, content: [{ type: 'text', text: '「整理发布流程」' }] };
  };
  try {
    const sid = await idleSession(host, 'tidy the publish flow');
    const until = async (n: number) => {
      const t0 = Date.now();
      while (calls.length < n) {
        if (Date.now() - t0 > 5000) throw new Error(`timeout at ${calls.length}`);
        await sleep(20);
      }
      await sleep(50);
    };
    await until(1);
    assert.equal(meta.get(sid)!.titleSource, 'prompt');
    assert.ok(warns.some((w) => /no title .*try 1\/3.*length/.test(w)), warns.join('\n'));
    assert.ok((calls[0]!.maxTokens as number) >= 512, 'room for thinking');
    for (const n of [2, 3]) {
      await host.send({ sessionId: sid, text: `run ${n}`, clientMsgId: `r${n}` });
      await host.waitIdle(sid);
      await until(n);
    }
    assert.ok(warns.some((w) => /try 2\/3\): error 400 quota/.test(w)), warns.join('\n'));
    assert.deepEqual([meta.get(sid)!.title, meta.get(sid)!.titleSource], ['整理发布流程', 'auto']);
    await host.send({ sessionId: sid, text: 'run 4', clientMsgId: 'r4' });
    await host.waitIdle(sid);
    await sleep(100);
    assert.equal(calls.length, 3, 'titled: no more attempts');
  } finally {
    (rt as { completeSimple: unknown }).completeSimple = real;
    console.warn = warn;
  }
});

test('auto title: a first run that fails (provider error, no reply) still names the session from the request', async () => {
  const { host, meta } = await env();
  const rt = await rtP;
  const realStream = rt.streamSimple.bind(rt);
  const realComplete = rt.completeSimple.bind(rt);
  const prompts: string[] = [];
  let failed = false;
  (rt as { streamSimple: unknown }).streamSimple = (m: never, c: never, o: never) => {
    if (failed) return realStream(m, c, o);
    failed = true;
    const error = {
      role: 'assistant',
      api: 'faux',
      provider: 'faux',
      model: 'echo',
      content: [],
      stopReason: 'error',
      errorMessage: '400 Third-party apps now draw from extra usage',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now(),
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'error', reason: 'error', error };
      },
      result: async () => error,
    };
  };
  (rt as { completeSimple: unknown }).completeSimple = async (m: never, ctx: { messages: Array<{ content: string }> }, o: never) => {
    prompts.push(String(ctx.messages[0]!.content));
    return realComplete(m, ctx as never, o);
  };
  try {
    const sid = await idleSession(host, '修复登录页的验证码');
    const t0 = Date.now();
    while (meta.get(sid)?.titleSource !== 'auto') {
      if (Date.now() - t0 > 5000) throw new Error(`no title; prompts=${JSON.stringify(prompts)}`);
      await sleep(20);
    }
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0]!.startsWith('User:\n修复登录页的验证码') && !prompts[0]!.includes('Assistant:'), prompts[0]);
  } finally {
    (rt as { streamSimple: unknown }).streamSimple = realStream;
    (rt as { completeSimple: unknown }).completeSimple = realComplete;
  }
});

test('NOPEAR_AUTO_TITLE=0 keeps the first-prompt title', async () => {
  const { host, meta } = await env({ autoTitle: false });
  const sid = await idleSession(host, 'keep me');
  await sleep(150);
  assert.deepEqual([meta.get(sid)!.title, meta.get(sid)!.titleSource], ['keep me', 'prompt']);
});

test('session_rename: the agent can rename its session, but never over a user-set title', async () => {
  const { host, meta } = await env({ autoTitle: false });
  const sid = await idleSession(host, 'hello');
  await host.send({ sessionId: sid, text: 'tool:session_rename {"title":"「爬山游戏改画风」。"}', clientMsgId: 'r1' });
  await host.waitIdle(sid);
  assert.deepEqual([meta.get(sid)!.title, meta.get(sid)!.titleSource], ['爬山游戏改画风', 'agent']);
  await host.update({ sessionId: sid, title: '我定的' });
  await host.send({ sessionId: sid, text: 'tool:session_rename {"title":"agent 想改"}', clientMsgId: 'r2' });
  await host.waitIdle(sid);
  assert.deepEqual([meta.get(sid)!.title, meta.get(sid)!.titleSource], ['我定的', 'user']);
  const page = await host.page({ sessionId: sid });
  const results = page.messages
    .flatMap((m) => m.blocks)
    .filter((b) => b.type === 'tool_result')
    .map((b) => (b as { text?: string }).text);
  assert.ok(results.some((t) => t?.includes('会话标题已改为')), JSON.stringify(results));
  assert.ok(results.some((t) => t?.includes('用户手动设置过标题')), JSON.stringify(results));
});
