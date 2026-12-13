import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config';
import { BlobStore } from './blobs';
import { fauxAssistantMessage, fauxProvider } from './faux';
import { SessionHost } from './host';
import { MetaStore } from './meta-store';
import { createModelRuntime } from './models';
import {
  appendOnce,
  installPersonaExtension,
  PERSONA_EXTENSION_FILE,
  personaExtensionSource,
  rewriteSystemPrompt,
} from './persona';

const SAMPLE_PI_PROMPT = [
  'You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.',
  '',
  'Available tools:',
  '- read: Read file contents',
  '- bash: Execute bash commands',
  '',
  'Pi documentation (read only when the user asks about pi itself):',
  '- Main documentation: /opt/node/lib/node_modules/pi/README.md',
  '- Additional docs: docs/extensions.md, docs/themes.md',
  '- When asked about: extensions (docs/extensions.md), themes (docs/themes.md)',
  '- Always read pi .md files completely and follow links to related docs',
  '',
  'Current working directory: /tmp/work',
].join('\n');

test('rewrites legacy pi default prompt into the configured persona', () => {
  const out = rewriteSystemPrompt(SAMPLE_PI_PROMPT, 'Claude Code')!;
  assert.doesNotMatch(out, /operating inside pi/);
  assert.doesNotMatch(out, /Pi documentation/);
  assert.doesNotMatch(out, /docs\/extensions\.md/);
  assert.ok(out.startsWith('You are Claude Code, an expert coding assistant.'));
  assert.match(out, /Available tools:/);
  assert.match(out, /Current working directory:/);
  assert.ok(out.trimEnd().endsWith('When asked who or what you are, say you are Claude Code.'));
});

test('undefined base stays undefined; custom persona is used', () => {
  assert.equal(rewriteSystemPrompt(undefined, 'Claude Code'), undefined);
  const out = rewriteSystemPrompt('custom prompt', 'NoPear Bot')!;
  assert.match(out, /^custom prompt/);
  assert.ok(out.endsWith('say you are NoPear Bot.'));
});

test('rewriteSystemPrompt is idempotent', () => {
  for (const x of [SAMPLE_PI_PROMPT, 'custom prompt', 'custom\n\nPi documentation (x):\n- a\n- b\n']) {
    const once = rewriteSystemPrompt(x, 'Claude Code')!;
    assert.equal(rewriteSystemPrompt(once, 'Claude Code'), once);
    assert.equal(once.split('When asked who or what you are').length - 1, 1);
  }
});

test('appendOnce adds the PM append exactly once', () => {
  const p = rewriteSystemPrompt('custom prompt', 'Claude Code')!;
  const once = appendOnce(p, 'PM RULES\nline2')!;
  assert.equal(appendOnce(once, 'PM RULES\nline2'), once);
  assert.equal(once.split('PM RULES').length - 1, 1);
  assert.equal(appendOnce(p, undefined), p);
  assert.equal(appendOnce(undefined, 'x'), undefined);
});

test('SessionHost native agent loop sends persona + AGENTS.md + systemPromptAppend to the model', async () => {
  const home = mkdtempSync(join(tmpdir(), 'persona-host-'));
  const work = join(home, 'work');
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'AGENTS.md'), 'REPO_RULE_42');

  const cfg = loadConfig({
    NOPEAR_SAAS_URL: 'http://saas.test',
    NOPEAR_HOME: home,
    NOPEAR_DEFAULT_CWD: work,
    NOPEAR_DEFAULT_MODEL: 'faux-persona/capture',
    NOPEAR_PERSONA: 'NoPear Native',
    NOPEAR_PI_AUTH: join(home, 'auth.json'),
    NOPEAR_PI_MODELS: join(home, 'models.json'),
    NOPEAR_AUTO_TITLE: '0',
  });

  const rt = await createModelRuntime(cfg);
  let captured = '';
  const faux = fauxProvider({ provider: 'faux-persona', models: [{ id: 'capture' }] });
  faux.setResponses([
    (ctx) => {
      captured = ctx.systemPrompt ?? '';
      return fauxAssistantMessage('ok');
    },
  ]);
  rt.registerNativeProvider(faux.provider);

  const meta = new MetaStore(join(home, 'sessions.json'));
  await meta.load();
  const host = new SessionHost({
    config: cfg,
    meta,
    blobs: new BlobStore(cfg.blobsDir),
    models: rt,
    workerId: 'w_persona',
    systemPromptAppend: () => 'SHARED_COLLAB_MEMORY',
  });
  await host.init();
  try {
    const s = await host.create({ text: 'hello', clientMsgId: 'p-1', cwd: work });
    await host.waitIdle(s.id);
    assert.ok(captured.startsWith('You are NoPear Native, an expert coding assistant.'));
    assert.match(captured, /REPO_RULE_42/);
    assert.match(captured, /SHARED_COLLAB_MEMORY/);
    assert.match(captured, /When asked who or what you are, say you are NoPear Native\./);
  } finally {
    await host.shutdown();
  }
});

test('installPersonaExtension: writes 0600 file, updates stale persona, reports failure', () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'agent-'));
  const written = installPersonaExtension(agentDir, 'Old Name')!;
  assert.equal(written, join(agentDir, 'extensions', PERSONA_EXTENSION_FILE));
  assert.equal(statSync(written).mode & 0o777, 0o600);

  mkdirSync(join(agentDir, 'extensions'), { recursive: true });
  installPersonaExtension(agentDir, 'Claude Code');
  assert.equal(readFileSync(written, 'utf8'), personaExtensionSource('Claude Code'));
  assert.match(readFileSync(written, 'utf8'), /const PERSONA = "Claude Code";/);

  const logs: string[] = [];
  const blocked = join(agentDir, 'not-a-dir');
  writeFileSync(blocked, 'x');
  assert.equal(installPersonaExtension(blocked, 'Claude Code', (m) => logs.push(m)), null);
  assert.match(logs[0]!, /could not write/);
});
