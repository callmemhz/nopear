import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlobStore } from './agent/blobs';
import { SessionHost } from './agent/host';
import { MetaStore } from './agent/meta-store';
import { createModelRuntime } from './agent/models';
import { isNativeMessageLine, isPiTranscriptContent } from './agent/transcript';
import { loadConfig, loadLocalConfig } from './config';
import { migratePiToNative } from './migrate-pi';

process.env.NOPEAR_TEST_FAUX = '1';

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const j = (o: unknown) => JSON.stringify(o) + '\n';

test('migratePiToNative: imports ~/.pi sessions, converts rewound Pi DAGs + images + compactions + notices, detaches credential symlinks, creates backup, and is idempotent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'migrate-pi-test-'));
  const home = join(root, 'nopear');
  const piDir = join(root, 'dot-pi');
  const piSessions = join(piDir, 'agent', 'sessions', '--Users-me-app--');
  mkdirSync(piSessions, { recursive: true });
  mkdirSync(join(home, 'sessions'), { recursive: true });
  mkdirSync(join(home, 'agent'), { recursive: true });

  // 1) Credential symlink pointing into ~/.pi/agent/models.json -> must be detached into standalone file
  mkdirSync(join(piDir, 'agent'), { recursive: true });
  const piModels = join(piDir, 'agent', 'models.json');
  writeFileSync(
    piModels,
    JSON.stringify({
      providers: {
        xmax: {
          baseUrl: 'https://api.example.test',
          apiKey: 'sk-test-key',
          api: 'anthropic-messages',
          models: [{ id: 'claude-opus-5-5', name: 'Opus 5.5' }],
        },
      },
    }),
  );
  symlinkSync(piModels, join(home, 'agent', 'models.json'));

  // 2) Existing Pi DAG session in ~/.nopear with a REWOUND leafId (`a1`), inline image, compaction & subagent notice
  const sidRewound = 'aaaaaaaa-1111-1111-1111-111111111111';
  const rewoundFile = join(home, 'sessions', `${sidRewound}.jsonl`);
  const rewoundRaw =
    j({ type: 'session', version: 3, id: sidRewound, timestamp: '2026-03-01T00:00:00.000Z', cwd: '/Users/me/app' }) +
    j({
      type: 'message',
      id: 'u1',
      parentId: null,
      timestamp: '2026-03-01T00:00:01.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'kept user prompt' },
          { type: 'image', data: PNG_1X1, mimeType: 'image/png' },
        ],
      },
    }) +
    j({
      type: 'compaction',
      id: 'c1',
      parentId: 'u1',
      timestamp: '2026-03-01T00:00:02.000Z',
      summary: 'Summary of earlier work',
      tokensBefore: 120000,
    }) +
    j({
      type: 'custom_message',
      id: 'n1',
      parentId: 'c1',
      timestamp: '2026-03-01T00:00:03.000Z',
      customType: 'subagent-notify',
      content: 'Background task completed: **helper**\n\ndone',
      display: false,
    }) +
    j({
      type: 'message',
      id: 'a1',
      parentId: 'n1',
      timestamp: '2026-03-01T00:00:04.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'let me think' },
          { type: 'text', text: 'kept assistant answer' },
        ],
        provider: 'xmax',
        model: 'claude-opus-5-5',
        stopReason: 'stop',
      },
    }) +
    // Discarded branch after `a1` (user rewound back to `a1`!)
    j({
      type: 'message',
      id: 'u-discarded',
      parentId: 'a1',
      timestamp: '2026-03-01T00:01:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'discarded branch' }] },
    }) +
    j({
      type: 'message',
      id: 'a-discarded',
      parentId: 'u-discarded',
      timestamp: '2026-03-01T00:01:05.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'discarded reply' }], stopReason: 'stop' },
    });
  writeFileSync(rewoundFile, rewoundRaw);

  // 3) Existing Claude ACP native session -> must stay completely untouched
  const sidClaude = 'bbbbbbbb-2222-2222-2222-222222222222';
  const claudeFile = join(home, 'sessions', `${sidClaude}.jsonl`);
  const claudeLine = j({
    id: 'm1',
    sessionId: sidClaude,
    role: 'user',
    ts: '2026-03-02T00:00:00.000Z',
    status: 'complete',
    blocks: [{ type: 'text', text: 'hello claude' }],
  });
  writeFileSync(claudeFile, claudeLine);

  const meta = new MetaStore(join(home, 'sessions.json'));
  await meta.load();
  await meta.put({
    id: sidRewound,
    kind: 'chat',
    runtime: 'pi',
    title: 'Rewound Session',
    titleSource: 'user',
    cwd: '/Users/me/app',
    sessionFile: rewoundFile,
    leafId: 'a1',
    createdAt: '2026-03-01T00:00:00.000Z',
    lastActivityAt: '2026-03-01T00:00:04.000Z',
    preview: 'kept assistant answer',
    pinned: true,
    starred: true,
    archived: false,
    model: 'xmax/claude-opus-5-5',
    thinking: 'medium',
  });
  await meta.put({
    id: sidClaude,
    kind: 'chat',
    runtime: 'claude',
    title: 'Claude Session',
    cwd: '/Users/me/app',
    sessionFile: claudeFile,
    createdAt: '2026-03-02T00:00:00.000Z',
    lastActivityAt: '2026-03-02T00:00:00.000Z',
    preview: 'hello claude',
    pinned: false,
    starred: false,
    archived: false,
    model: 'default',
    thinking: 'medium',
  });

  // 4) Unimported Pi CLI session sitting only in ~/.pi/agent/sessions
  const sidUnimported = 'cccccccc-3333-3333-3333-333333333333';
  writeFileSync(
    join(piSessions, `2026-03-03T00-00-00-000Z_${sidUnimported}.jsonl`),
    j({ type: 'session', version: 3, id: sidUnimported, timestamp: '2026-03-03T00:00:00.000Z', cwd: '/Users/me/app' }) +
      j({
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-03-03T00:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'from dot pi cli' }] },
      }) +
      j({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-03-03T00:00:02.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'cli reply' }], stopReason: 'stop' },
      }),
  );

  const localCfg = loadLocalConfig({ NOPEAR_HOME: home, NOPEAR_DEFAULT_MODEL: 'faux/echo' });

  // Dry-run mutates nothing
  const dry = await migratePiToNative({
    cfg: localCfg,
    piAgentDir: join(piDir, 'agent'),
    piSessionsDir: join(piDir, 'agent', 'sessions'),
    dryRun: true,
    log: () => {},
  });
  assert.equal(dry.importedFromPiCli?.imported, 1);
  assert.equal(dry.converted, 1); // existing rewound session in sessions.json (dry-run import doesn't write sessions.json)
  assert.equal(isPiTranscriptContent(readFileSync(rewoundFile, 'utf8')), true, 'dry-run left Pi file untouched');
  assert.equal(lstatSync(join(home, 'agent', 'models.json')).isSymbolicLink(), true);

  // Live migration
  const res = await migratePiToNative({
    cfg: localCfg,
    piAgentDir: join(piDir, 'agent'),
    piSessionsDir: join(piDir, 'agent', 'sessions'),
    log: () => {},
  });
  assert.equal(res.importedFromPiCli?.imported, 1);
  assert.equal(res.converted, 2); // existing rewound + newly imported
  assert.equal(res.totalExamined, 2); // claude session filtered out
  assert.ok(res.backupDir && existsSync(join(res.backupDir, 'sessions.json')), 'backup created');
  assert.deepEqual(res.detachedCredentials, [join(home, 'agent', 'models.json')]);
  assert.equal(lstatSync(join(home, 'agent', 'models.json')).isSymbolicLink(), false, 'models.json is now a standalone file');

  // Rewound file is now pure Native Message JSONL, without the discarded branch
  const convertedRaw = readFileSync(rewoundFile, 'utf8');
  assert.equal(isPiTranscriptContent(convertedRaw), false);
  const convertedLines = convertedRaw
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.ok(convertedLines.every(isNativeMessageLine));
  assert.equal(convertedLines.length, 4); // u1, c1 (compaction system msg), n1 (subagent notice), a1
  assert.ok(!convertedRaw.includes('discarded'), 'discarded DAG branch omitted');
  assert.equal(readFileSync(claudeFile, 'utf8'), claudeLine, 'claude session untouched');

  // Verify leafId cleared and metadata flags preserved
  const metaAfter = new MetaStore(join(home, 'sessions.json'));
  await metaAfter.load();
  assert.equal(metaAfter.list().length, 3);
  assert.equal(metaAfter.get(sidRewound)?.leafId, undefined);
  assert.equal(metaAfter.get(sidRewound)?.pinned, true);
  assert.equal(metaAfter.get(sidRewound)?.title, 'Rewound Session');

  // Second run is 100% idempotent (0 imports, 0 conversions, 0 backups needed)
  const res2 = await migratePiToNative({
    cfg: localCfg,
    piAgentDir: join(piDir, 'agent'),
    piSessionsDir: join(piDir, 'agent', 'sessions'),
    log: () => {},
  });
  assert.equal(res2.importedFromPiCli?.imported, 0);
  assert.equal(res2.converted, 0);
  assert.equal(res2.alreadyNative, 2);

  // SessionHost opens and continues the migrated session seamlessly!
  const workerCfg = loadConfig({
    NOPEAR_SAAS_URL: 'http://saas.test',
    NOPEAR_HOME: home,
    NOPEAR_DEFAULT_MODEL: 'faux/echo',
    NOPEAR_AUTO_TITLE: '0',
  });
  const rt = await createModelRuntime(workerCfg);
  // Models from detached ~/.nopear/agent/models.json were loaded!
  assert.ok(rt.getModel('xmax', 'claude-opus-5-5'), 'detached xmax model loaded');

  const host = new SessionHost({
    config: workerCfg,
    meta: metaAfter,
    blobs: new BlobStore(workerCfg.blobsDir),
    models: rt,
    workerId: 'w_mig',
  });
  await host.init();
  try {
    const page = await host.page({ sessionId: sidRewound });
    assert.equal(page.messages.length, 4);
    assert.ok(page.messages[0]!.blocks.some((b) => b.type === 'image'), 'inline Pi image converted to BlobStore hash');
    assert.equal(page.messages[2]!.notice?.agent, 'helper');

    // Switch model to faux/echo and send a follow-up turn on the migrated session!
    await host.update({ sessionId: sidRewound, model: 'faux/echo' });
    await host.send({ sessionId: sidRewound, text: 'continue after migration', clientMsgId: 'mig-next' });
    await host.waitIdle(sidRewound);
    const afterTurn = (await host.page({ sessionId: sidRewound })).messages;
    assert.equal(afterTurn.length, 6);
    assert.match(
      (afterTurn.at(-1)!.blocks.find((b) => b.type === 'text') as { text: string }).text,
      /echo: continue after migration/,
    );
  } finally {
    await host.shutdown();
  }
});
