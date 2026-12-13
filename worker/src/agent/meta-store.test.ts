import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MetaStore, type SessionMeta } from './meta-store';

function meta(id: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  const now = new Date().toISOString();
  return { id, kind: 'chat', title: 't-' + id, cwd: '/tmp', sessionFile: `/tmp/${id}.jsonl`, createdAt: now, lastActivityAt: now,
    preview: '', pinned: false, starred: false, archived: false, model: 'faux/echo', thinking: 'medium', ...extra };
}
const tmp = () => join(mkdtempSync(join(tmpdir(), 'meta-')), 'sub', 'sessions.json');

test('fresh store loads empty and creates parent dir', async () => {
  const s = new MetaStore(tmp());
  await s.load();
  assert.deepEqual(s.list(), []);
});

test('put/get/patch/delete persist across reload', async () => {
  const p = tmp();
  const s = new MetaStore(p);
  await s.load();
  await s.put(meta('a'));
  await s.put(meta('b', { leafId: null }));
  const patched = await s.patch('a', { title: 'renamed', pinned: true });
  assert.equal(patched?.title, 'renamed');
  assert.equal(await s.patch('missing', { title: 'x' }), undefined);
  await s.delete('b');
  const s2 = new MetaStore(p);
  await s2.load();
  assert.equal(s2.get('a')?.title, 'renamed');
  assert.equal(s2.get('a')?.pinned, true);
  assert.equal(s2.get('b'), undefined);
  assert.ok(JSON.parse(readFileSync(p, 'utf8')).sessions.a);
});

test('concurrent writes do not corrupt the file', async () => {
  const p = tmp();
  const s = new MetaStore(p);
  await s.load();
  await Promise.all(Array.from({ length: 30 }, (_, i) => s.put(meta('s' + i))));
  await Promise.all(Array.from({ length: 30 }, (_, i) => s.patch('s' + i, { preview: 'p' + i })));
  const s2 = new MetaStore(p);
  await s2.load();
  assert.equal(s2.list().length, 30);
  assert.equal(s2.get('s7')?.preview, 'p7');
});

test('load ignores kind≠chat entries', async () => {
  const p = tmp();
  mkdirSync(dirname(p), { recursive: true });
  const legacy = (id: string, kind: string) => ({ ...meta(id), kind });
  writeFileSync(p, JSON.stringify({ version: 1, sessions: { c: legacy('c', 'chat'), p: legacy('p', 'pm'), k: legacy('k', 'card') } }));
  const s = new MetaStore(p);
  await s.load();
  assert.deepEqual(s.list().map((m) => m.id), ['c']);
  assert.equal(s.get('p'), undefined);
  assert.equal(s.get('k'), undefined);
});

test('patch with unset removes keys', async () => {
  const p = tmp();
  const s = new MetaStore(p);
  await s.load();
  await s.put(meta('a', { projectId: 'p_1' }));
  const next = await s.patch('a', {}, ['projectId']);
  assert.equal(next?.projectId, undefined);
  assert.equal(s.get('a')?.projectId, undefined);
  assert.ok(!('projectId' in s.get('a')!));
  const s2 = new MetaStore(p);
  await s2.load();
  assert.equal(s2.get('a')?.projectId, undefined);
  assert.equal(s2.get('a')?.title, 't-a');
});

test('a moved home directory re-points missing session files under the new home', async () => {
  const oldHome = mkdtempSync(join(tmpdir(), 'meta-old-'));
  const newHome = mkdtempSync(join(tmpdir(), 'meta-new-'));
  const rel = join('sessions', '--Users-x-proj--', 'a.jsonl');
  mkdirSync(dirname(join(newHome, rel)), { recursive: true });
  writeFileSync(join(newHome, rel), '{}\n');
  const path = join(newHome, 'sessions.json');
  writeFileSync(path, JSON.stringify({ version: 1, sessions: {
    a: meta('a', { sessionFile: join(oldHome, rel) }),           // moved: exists under the new home
    b: meta('b', { sessionFile: join(oldHome, 'sessions', 'gone.jsonl') }), // really missing: left alone
  } }));
  const s = new MetaStore(path);
  await s.load();
  assert.equal(s.get('a')!.sessionFile, join(newHome, rel));
  assert.equal(s.get('b')!.sessionFile, join(oldHome, 'sessions', 'gone.jsonl'));
  // persisted, so the next start does not need to rebase again
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).sessions.a.sessionFile, join(newHome, rel));
});

test('one-time migration aligns lastActivityAt with last user message timestamp', async () => {
  const home = mkdtempSync(join(tmpdir(), 'meta-mig-'));
  const acpFile = join(home, 'sessions', 's_acp.cli.jsonl');
  const piFile = join(home, 'sessions', 's_pi.jsonl');
  const emptyFile = join(home, 'sessions', 's_empty.cli.jsonl');
  mkdirSync(dirname(acpFile), { recursive: true });
  writeFileSync(acpFile, [
    JSON.stringify({ id: 'u1', role: 'user', ts: '2026-12-01T10:00:00.000Z', blocks: [] }),
    JSON.stringify({ id: 'a1', role: 'assistant', ts: '2026-12-01T10:05:00.000Z', blocks: [] }),
    JSON.stringify({ id: 'u2', role: 'user', ts: '2026-12-01T11:00:00.000Z', blocks: [] }),
    JSON.stringify({ id: 't1', role: 'tool', ts: '2026-12-01T11:10:00.000Z', blocks: [] }),
    JSON.stringify({ id: 'a2', role: 'assistant', ts: '2026-12-01T11:20:00.000Z', blocks: [] }),
  ].join('\n') + '\n');
  writeFileSync(piFile, [
    JSON.stringify({ type: 'session', id: 's_pi', timestamp: '2026-12-01T09:00:00.000Z', cwd: '/tmp' }),
    JSON.stringify({ type: 'message', id: 'u1', timestamp: '2026-12-01T09:30:00.000Z', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ type: 'message', id: 'a1', timestamp: '2026-12-01T09:45:00.000Z', message: { role: 'assistant', content: 'yo' } }),
  ].join('\n') + '\n');
  writeFileSync(emptyFile, '');

  const path = join(home, 'sessions.json');
  writeFileSync(path, JSON.stringify({
    version: 1,
    sessions: {
      s_acp: meta('s_acp', { runtime: 'agy', sessionFile: acpFile, createdAt: '2026-12-01T09:59:00.000Z', lastActivityAt: '2026-12-01T11:20:00.000Z' }),
      s_pi: meta('s_pi', { sessionFile: piFile, createdAt: '2026-12-01T09:00:00.000Z', lastActivityAt: '2026-12-01T09:45:00.000Z' }),
      s_empty: meta('s_empty', { runtime: 'agy', sessionFile: emptyFile, createdAt: '2026-12-01T08:00:00.000Z', lastActivityAt: '2026-12-01T08:00:00.000Z' }),
    },
  }));

  const s = new MetaStore(path);
  await s.load();
  assert.equal(s.get('s_acp')!.lastActivityAt, '2026-12-01T11:00:00.000Z');
  assert.equal(s.get('s_pi')!.lastActivityAt, '2026-12-01T09:30:00.000Z');
  assert.equal(s.get('s_empty')!.lastActivityAt, '2026-12-01T08:00:00.000Z');

  // Persisted with migration marker; subsequent loads do not re-run the migration.
  await s.patch('s_acp', { lastActivityAt: '2026-12-02T00:00:00.000Z' });
  const s2 = new MetaStore(path);
  await s2.load();
  assert.equal(s2.get('s_acp')!.lastActivityAt, '2026-12-02T00:00:00.000Z');
});
