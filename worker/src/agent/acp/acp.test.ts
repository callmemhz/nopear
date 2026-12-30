import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Message, SessionEvent } from '@nopear/protocol';
import type { WorkerConfig } from '../../config';
import { BlobStore } from '../blobs';
import { MetaStore } from '../meta-store';
import { AcpClient, mergeLoopbackNoProxy } from './client';
import { buildAcpLaunchSpec, formatHandoffContext } from './flavors';
import { AcpSessionHost } from './host';
import { createAcpToolTracker, handleAcpUpdate, mapPermissionToPrompt, shouldAutoApprovePermission } from './mapping';
import { extractRequestPathname, LocalMcpBridge, matchesToolFilter } from './mcp-bridge';

function makeFakeAcpScript(dir: string, name: string, tag: string): string {
  const path = join(dir, name);
  const code = `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let sessionSeq = 0;
let reqSeq = 100;
const sessions = new Map();
const pendingPerms = new Map();

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = pendingPerms.get(msg.id);
    if (fn) { pendingPerms.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: 1,
      agentInfo: { name: '${tag}', version: '1.0.0' },
      agentCapabilities: { loadSession: true },
      _meta: { steering: { supported: true } },
    }});
    return;
  }
  if (msg.method === 'session/new') {
    const sid = '${tag}_sess_' + (++sessionSeq);
    sessions.set(sid, []);
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } });
    return;
  }
  if (msg.method === 'session/load') {
    if (!sessions.has(msg.params.sessionId)) sessions.set(msg.params.sessionId, []);
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } });
    return;
  }
  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map((b) => b.text || '').join('\\n');
    const hist = sessions.get(sid) || [];
    hist.push(text);
    sessions.set(sid, hist);

    if (text.trim().endsWith('NEED_PERM')) {
      const pid = ++reqSeq;
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
        sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'echo hi', kind: 'execute', rawInput: { cmd: 'echo hi' }, status: 'pending',
      }}});
      pendingPerms.set(pid, (res) => {
        const chosen = res?.outcome?.optionId || 'cancelled';
        send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
          sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', title: 'echo hi', status: 'completed', rawOutput: 'perm=' + chosen,
        }}});
        send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '${tag}:done:' + chosen },
        }}});
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
      send({ jsonrpc: '2.0', id: pid, method: 'session/request_permission', params: {
        sessionId: sid,
        toolCall: { toolCallId: 'tc_1', title: 'echo hi', kind: 'execute', rawInput: { cmd: 'echo hi' } },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      }});
      return;
    }

    const hasHistory = text.includes('<conversation-history>');
    const hasDelta = text.includes('<conversation-updates-since-last-turn>');
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
      sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' },
    }}});
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '${tag}:hist=' + hasHistory + ':delta=' + hasDelta + ':len=' + hist.length },
    }}});
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  writeFileSync(path, code, 'utf8');
  chmodSync(path, 0o755);
  return path;
}

describe('ACP mapping & handoff helpers', () => {
  it('translates streaming text, thinking, tool call, progress, and tool result', () => {
    const events: string[] = [];
    const tracker = createAcpToolTracker();
    const cb = {
      onDelta: (kind: 'text' | 'thinking', text: string) => events.push(`delta:${kind}:${text}`),
      onToolCall: (id: string, name: string) => events.push(`call:${id}:${name}`),
      onToolProgress: (id: string, text: string) => events.push(`prog:${id}:${text}`),
      onToolResult: (id: string, name: string, text: string, err: boolean) => events.push(`res:${id}:${name}:${text}:${err}`),
    };
    handleAcpUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } }, cb, tracker);
    handleAcpUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } }, cb, tracker);
    handleAcpUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash', rawInput: { cmd: 'ls' }, status: 'pending' }, cb, tracker);
    handleAcpUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress', content: { type: 'text', text: 'running' } }, cb, tracker);
    handleAcpUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: 'ok' }, cb, tracker);

    assert.deepEqual(events, [
      'delta:thinking:hmm',
      'delta:text:hello',
      'call:t1:Bash',
      'prog:t1:running',
      'res:t1:Bash:ok:false',
    ]);
  });

  it('extracts Codex view_image (resource_link) and MCP inline image results cleanly without dumping raw JSON', () => {
    const tracker = createAcpToolTracker();
    const calls: Array<{ id: string; name: string; input: unknown }> = [];
    const results: Array<{ id: string; name: string; text: string; images: unknown }> = [];
    const cb = {
      onDelta: () => {},
      onToolCall: (id: string, name: string, input: unknown) => calls.push({ id, name, input }),
      onToolProgress: () => {},
      onToolResult: (id: string, name: string, text: string, _err: boolean, images?: unknown) =>
        results.push({ id, name, text, images }),
    };

    // 1. Exact payload emitted by @agentclientprotocol/codex-acp ImageViewReporter.viewed(item)
    handleAcpUpdate(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'img_1',
        name: 'view_image',
        kind: 'read',
        title: 'View Image /repo/dist/Bridge.png',
        status: 'completed',
        content: [
          {
            type: 'content',
            content: { type: 'resource_link', name: '/repo/dist/Bridge.png', uri: '/repo/dist/Bridge.png' },
          },
        ] as unknown as never,
        locations: [{ path: '/repo/dist/Bridge.png' }],
        rawInput: { path: '/repo/dist/Bridge.png' },
      },
      cb,
      tracker,
    );

    assert.equal(calls[0]?.name, 'view_image');
    assert.deepEqual(calls[0]?.input, { path: '/repo/dist/Bridge.png' });
    assert.equal(results[0]?.name, 'view_image');
    assert.equal(results[0]?.text, '/repo/dist/Bridge.png');
    assert.deepEqual(results[0]?.images, [{ kind: 'path', path: '/repo/dist/Bridge.png' }]);

    // 2. Exact payload emitted by @agentclientprotocol/codex-acp McpToolReporter.completed(item) with image content
    handleAcpUpdate(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'mcp_1',
        kind: 'execute',
        title: 'nopear: browser',
        status: 'in_progress',
        rawInput: { server: 'nopear', tool: 'browser', arguments: { action: 'screenshot' } },
      },
      cb,
      tracker,
    );
    handleAcpUpdate(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'mcp_1',
        title: 'nopear: browser',
        status: 'completed',
        rawOutput: {
          result: {
            content: [
              { type: 'text', text: 'Captured BrowserPane screenshot' },
              { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
            ],
          },
          error: null,
        },
      },
      cb,
      tracker,
    );

    assert.equal(results[1]?.text, 'Captured BrowserPane screenshot');
    assert.deepEqual(results[1]?.images, [{ kind: 'inline', data: 'iVBORw0KGgo=', mimeType: 'image/png' }]);

    // 3. Codex `Image generation` with huge inline base64 `result` must NOT dump megabytes of base64 into `tool_result.text`
    const fakePngB64 = `iVBORw0KGgo${'A'.repeat(20_000)}`;
    handleAcpUpdate(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'imggen_1',
        kind: 'other',
        title: 'Image generation',
        status: 'completed',
        rawOutput: {
          status: 'completed',
          revisedPrompt: 'Anime MOBA river arena',
          savedPath: '/tmp/generated.png',
          result: fakePngB64,
        },
      },
      cb,
      tracker,
    );
    assert.equal(results[2]?.text, '已保存：/tmp/generated.png\nPrompt: Anime MOBA river arena');
    assert.deepEqual(results[2]?.images, [{ kind: 'inline', data: fakePngB64, mimeType: 'image/png' }]);
  });

  it('maps ACP permission request into nopear Prompt with option lookup and synthetic session-allow', () => {
    const mapped = mapPermissionToPrompt('s1', {
      toolCall: { title: 'rm -rf /tmp/foo', kind: 'execute', rawInput: { command: 'rm -rf /tmp/foo' } },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    assert.equal(mapped.prompt.sessionId, 's1');
    assert.equal(mapped.prompt.questions.length, 1);
    assert.equal(mapped.prompt.questions[0]!.options.length, 3);
    assert.equal(mapped.optionByLabel.get('Allow'), 'allow');
    assert.equal(mapped.optionByLabel.get('Deny'), 'deny');
    assert.equal(mapped.sessionAllowLabel, '始终允许 execute');
    assert.equal(mapped.sessionAllowKind, 'execute');
    assert.equal(mapped.optionByLabel.get('始终允许 execute'), 'allow');
  });

  it('auto-approves read/search/execute in plan mode, read-only in autoEdits, and respects sessionAllowedKinds', () => {
    const opts = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ];
    // plan mode: read/search/fetch/think/execute auto-approved; edit/delete/switch_mode still prompt
    assert.equal(shouldAutoApprovePermission('plan', { toolCall: { kind: 'read' }, options: opts })?.optionId, 'allow');
    assert.equal(shouldAutoApprovePermission('plan', { toolCall: { kind: 'search' }, options: opts })?.optionId, 'allow');
    assert.equal(shouldAutoApprovePermission('plan', { toolCall: { kind: 'execute' }, options: opts })?.optionId, 'allow');
    assert.equal(shouldAutoApprovePermission('plan', { toolCall: { kind: 'edit' }, options: opts }), undefined);
    assert.equal(shouldAutoApprovePermission('plan', { toolCall: { kind: 'delete' }, options: opts }), undefined);
    assert.equal(shouldAutoApprovePermission('plan', { toolCall: { kind: 'switch_mode' }, options: opts }), undefined);

    // autoEdits mode: read-only auto-approved; execute still prompts
    assert.equal(shouldAutoApprovePermission('autoEdits', { toolCall: { kind: 'read' }, options: opts })?.optionId, 'allow');
    assert.equal(shouldAutoApprovePermission('autoEdits', { toolCall: { kind: 'execute' }, options: opts }), undefined);

    // ask mode: prompts by default, auto-approves once kind is in sessionAllowedKinds
    assert.equal(shouldAutoApprovePermission('ask', { toolCall: { kind: 'execute' }, options: opts }), undefined);
    assert.equal(
      shouldAutoApprovePermission('ask', { toolCall: { kind: 'execute' }, options: opts }, new Set(['execute']))?.optionId,
      'allow',
    );
  });

  it('formats full history and delta handoff contexts', () => {
    const msgs: Message[] = [
      { id: 'm1', sessionId: 's', role: 'user', blocks: [{ type: 'text', text: 'first' }], ts: '', status: 'complete' },
      { id: 'm2', sessionId: 's', role: 'assistant', runtime: 'claude', model: 'opus', blocks: [{ type: 'text', text: 'reply1' }], ts: '', status: 'complete' },
      { id: 'm3', sessionId: 's', role: 'user', blocks: [{ type: 'text', text: 'second' }], ts: '', status: 'complete' },
      { id: 'm4', sessionId: 's', role: 'assistant', runtime: 'codex', model: 'gpt-6-luna', blocks: [{ type: 'text', text: 'reply2' }], ts: '', status: 'complete' },
    ];
    const full = formatHandoffContext(msgs);
    assert.match(full, /<conversation-history>/);
    assert.match(full, /\[User\]: first/);
    assert.match(full, /\[Assistant \(claude\/opus\)\]: reply1/);

    const delta = formatHandoffContext(msgs, { sinceMsgId: 'm2' });
    assert.match(delta, /<conversation-updates-since-last-turn>/);
    assert.doesNotMatch(delta, /first/);
    assert.match(delta, /\[User\]: second/);
    assert.match(delta, /\[Assistant \(codex\/gpt-6-luna\)\]: reply2/);
  });
});

describe('AcpSessionHost end-to-end with fake ACP servers', () => {
  it('handles streaming, tool permission approval, and mid-session agent switching with handoff + delta', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nopear-acp-test-'));
    try {
      const fakeAgy = makeFakeAcpScript(dir, 'fake-agy', 'AGY');
      const fakeGrok = makeFakeAcpScript(dir, 'fake-grok', 'GROK');
      const meta = new MetaStore(join(dir, 'sessions.json'));
      await meta.load();
      const blobs = new BlobStore(join(dir, 'blobs'));
      const cfg = {
        saasUrl: 'http://localhost',
        bootstrapToken: null,
        label: 'test',
        home: dir,
        agentDir: join(dir, 'agent'),
        sessionsDir: join(dir, 'sessions'),
        blobsDir: join(dir, 'blobs'),
        defaultCwd: dir,
        defaultModel: '',
        defaultThinking: 'medium',
        piAuthPath: '',
        piModelsPath: '',
        persona: 'test',
        askTimeoutMs: 0,
        idleDisposeMs: 0,
        version: '3.2.0',
        e2e: 'auto',
        cardWip: 1,
        installCode: null,
        envFile: '',
        dnsOrder: 'ipv4first',
        autoTitle: false,
        autoUpdate: false,
        agyBin: fakeAgy,
        grokBin: fakeGrok,
      } as WorkerConfig;

      const host = new AcpSessionHost({
        config: cfg,
        meta,
        blobs,
        workerId: 'w1',
        notify: () => {},
      });

      // 1. Create session on agy (explicit ask mode so we verify interactive tool approval)
      const created = await host.create({
        runtime: 'agy',
        approvalMode: 'ask',
        text: 'hello agy',
        clientMsgId: 'c1',
      });
      await host.waitIdle(created.id);
      let page = await host.page({ sessionId: created.id });
      const firstAssistant = page.messages.find((m) => m.role === 'assistant');
      assert.ok(firstAssistant);
      assert.equal(firstAssistant.runtime, 'agy');
      assert.match(JSON.stringify(firstAssistant.blocks), /AGY:hist=false:delta=false:len=1/);

      // 2. Test permission approval flow via watch + answerPrompt
      const ac = new AbortController();
      const events: SessionEvent[] = [];
      const watchPromise = host.watch(
        created.id,
        undefined,
        (ev) => {
          events.push(ev);
          if (ev.type === 'prompt.opened') {
            const q = ev.prompt.questions[0]!;
            void host.answerPrompt({
              sessionId: created.id,
              promptId: ev.prompt.id,
              answers: { [q.question]: 'Allow' },
            });
          } else if (ev.type === 'snapshot') {
            for (const p of ev.prompts) {
              const q = p.questions[0]!;
              void host.answerPrompt({
                sessionId: created.id,
                promptId: p.id,
                answers: { [q.question]: 'Allow' },
              });
            }
          }
        },
        ac.signal,
        (m) => host.toSession(m),
      );

      await host.send({ sessionId: created.id, text: 'NEED_PERM', clientMsgId: 'c2' });
      await host.waitIdle(created.id);
      ac.abort();
      await watchPromise;

      assert.ok(events.some((e) => e.type === 'prompt.opened'));
      assert.ok(events.some((e) => e.type === 'prompt.closed' && e.reason === 'answered'));
      page = await host.page({ sessionId: created.id });
      assert.ok(page.messages.some((m) => m.role === 'tool' && JSON.stringify(m.blocks).includes('perm=allow')));
      assert.ok(page.messages.some((m) => m.role === 'assistant' && JSON.stringify(m.blocks).includes('AGY:done:allow')));

      // 3. Switch mid-session from agy -> grok (should receive full <conversation-history>)
      await host.update({ sessionId: created.id, runtime: 'grok' });
      await host.send({ sessionId: created.id, text: 'take over grok', clientMsgId: 'c3' });
      await host.waitIdle(created.id);
      page = await host.page({ sessionId: created.id });
      const grokReply = page.messages[page.messages.length - 1]!;
      assert.equal(grokReply.runtime, 'grok');
      assert.match(JSON.stringify(grokReply.blocks), /GROK:hist=true:delta=false:len=1/);

      // 4. Switch back grok -> agy (should resume saved agy session + receive <conversation-updates-since-last-turn> delta!)
      await host.update({ sessionId: created.id, runtime: 'agy' });
      await host.send({ sessionId: created.id, text: 'welcome back agy', clientMsgId: 'c4' });
      await host.waitIdle(created.id);
      page = await host.page({ sessionId: created.id });
      const agyBack = page.messages[page.messages.length - 1]!;
      assert.equal(agyBack.runtime, 'agy');
      assert.match(JSON.stringify(agyBack.blocks), /AGY:hist=false:delta=true/);

      // 5. lastActivityAt tracks the last user message timestamp (not assistant/tool replies), and rewinds back with it
      const users = page.messages.filter((m) => m.role === 'user');
      assert.equal(users.length, 4);
      const lastUserBeforeRewind = users[users.length - 1]!;
      assert.equal(meta.get(created.id)!.lastActivityAt, lastUserBeforeRewind.ts);
      await host.rewind(created.id, lastUserBeforeRewind.id);
      assert.equal(meta.get(created.id)!.lastActivityAt, users[users.length - 2]!.ts);

      await host.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('completes the full Claude Code background task notification & autonomous follow-up wakeup loop (including deferredSettle subagents)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nopear-acp-bg-loop-'));
    try {
      const fakeClaudePath = join(dir, 'fake-claude-bg.cjs');
      const fakeClaudeCode = `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: 1,
      agentInfo: { name: 'claude-code-acp', version: '1.0.0' },
      agentCapabilities: { loadSession: true },
      _meta: { steering: { supported: true } },
    }});
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/load') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId || 'cc_sess_bg_1' } });
    return;
  }
  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map((b) => b.text || '').join('\\n');

    // Scenario A: Background Bash task -> Turn 1 resolves immediately, then 70ms later task_notification + autonomous turn
    if (text.includes('RUN_BG_BASH')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_bg_bash_1',
        title: 'Bash',
        kind: 'execute',
        rawInput: { command: 'npm test', description: 'Run full unit test suite', run_in_background: true },
      }}});
      send({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: {
        sessionId: sid,
        message: {
          type: 'system',
          subtype: 'task_started',
          task_id: 'b_test_99',
          task_type: 'local_bash',
          description: 'Run full unit test suite',
          is_backgrounded: true,
          tool_use_id: 'tc_bg_bash_1',
        },
      }});
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_bg_bash_1',
        title: 'Bash',
        status: 'completed',
        rawOutput: 'Command running in background with ID: b_test_99. Output is being written to: /tmp/b_test_99.output',
      }}});
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '已在后台启动全量单测，完成后我会立刻汇报。' },
      }}});
      send({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: {
        sessionId: sid,
        message: { type: 'result', num_turns: 1, is_error: false },
      }});
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });

      // 70ms after Turn 1 already ended: background task finishes and Claude wakes up autonomously!
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: {
          sessionId: sid,
          message: {
            type: 'system',
            subtype: 'task_notification',
            task_id: 'b_test_99',
            status: 'completed',
            summary: '179 passed, 0 failed in 4.2s',
            output_file: '/tmp/b_test_99.output',
            tool_use_id: 'tc_bg_bash_1',
          },
        }});
        send({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: {
          sessionId: sid,
          message: { type: 'system', subtype: 'status', status: 'requesting' },
        }});
        // Placeholder num_turns: 0 result must NOT prematurely close the autonomous turn
        send({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: {
          sessionId: sid,
          message: { type: 'result', num_turns: 0, is_error: false, origin: { kind: 'task-notification' } },
        }});
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '后台全量单测已全部通过（179/179），无任何回归失败。' },
          }}});
          send({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: {
            sessionId: sid,
            message: { type: 'result', num_turns: 1, is_error: false, origin: { kind: 'task-notification' } },
          }});
        }, 25);
      }, 70);
      return;
    }

    // Scenario B: Background Subagent -> claude-agent-acp holds session/prompt open (deferredSettle) until subagent finishes
    if (text.includes('RUN_BG_SUBAGENT')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_bg_sub_1',
        title: 'Agent',
        kind: 'other',
        rawInput: { description: 'Audit auth token rotation', subagent_type: 'Explore', run_in_background: true },
      }}});
      send({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: {
        sessionId: sid,
        message: {
          type: 'system',
          subtype: 'task_started',
          task_id: 'sub_auth_1',
          task_type: 'local_agent',
          subagent_type: 'Explore',
          description: 'Audit auth token rotation',
          is_backgrounded: true,
          tool_use_id: 'tc_bg_sub_1',
        },
      }});
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_bg_sub_1',
        title: 'Agent',
        status: 'completed',
        rawOutput: 'Async agent launched successfully. agentId: sub_auth_1',
      }}});
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '后台子 Agent 已开始审计鉴权模块，你可以随时继续提问。' },
      }}});
      // Turn 1 result arrives, while session/prompt RPC response is held open!
      send({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: {
        sessionId: sid,
        message: { type: 'result', num_turns: 1, is_error: false },
      }});

      setTimeout(() => {
        send({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: {
          sessionId: sid,
          message: {
            type: 'system',
            subtype: 'task_notification',
            task_id: 'sub_auth_1',
            status: 'completed',
            summary: 'Refresh token rotation is atomic and replay-safe',
            tool_use_id: 'tc_bg_sub_1',
          },
        }});
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'session/update', params: { update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '鉴权子 Agent 审计完成：Refresh Token 轮换具备原子性与防重放保护。' },
          }}});
          send({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: {
            sessionId: sid,
            message: { type: 'result', num_turns: 1, is_error: false, origin: { kind: 'task-notification' } },
          }});
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }, 25);
      }, 80);
      return;
    }
  }
});
`;
      writeFileSync(fakeClaudePath, fakeClaudeCode, 'utf8');
      chmodSync(fakeClaudePath, 0o755);

      const meta = new MetaStore(join(dir, 'sessions.json'));
      await meta.load();
      const blobs = new BlobStore(join(dir, 'blobs'));
      const cfg: WorkerConfig = {
        saasUrl: 'http://127.0.0.1:9999',
        bootstrapToken: null,
        label: 'test-worker',
        home: dir,
        agentDir: join(dir, 'agent'),
        sessionsDir: join(dir, 'sessions'),
        blobsDir: join(dir, 'blobs'),
        defaultCwd: dir,
        defaultModel: '',
        defaultThinking: 'medium',
        piAuthPath: '',
        piModelsPath: '',
        persona: 'test',
        askTimeoutMs: 0,
        idleDisposeMs: 60_000,
        version: '3.2.0',
        e2e: 'auto',
        cardWip: 1,
        installCode: null,
        envFile: '',
        dnsOrder: 'ipv4first',
        autoTitle: false,
        autoUpdate: false,
        claudeBin: fakeClaudePath,
        agyBin: fakeClaudePath,
      } as WorkerConfig;

      // Verify Claude launch spec enables emitRawSDKMessages for task & result boundaries
      const claudeSpec = buildAcpLaunchSpec('claude', cfg, { systemPromptAppend: 'global memory' });
      const claudeMeta = claudeSpec.sessionMeta?.({ protocolVersion: 1 }) as {
        claudeCode?: { emitRawSDKMessages?: Array<{ type: string; subtype?: string }> };
      };
      assert.ok(Array.isArray(claudeMeta?.claudeCode?.emitRawSDKMessages));
      assert.ok(claudeMeta!.claudeCode!.emitRawSDKMessages!.some((f) => f.subtype === 'task_notification'));
      assert.ok(claudeMeta!.claudeCode!.emitRawSDKMessages!.some((f) => f.type === 'result'));

      const machineTransitions: Array<{ status: string; taskCount: number; preview: string }> = [];
      let host!: AcpSessionHost;
      let trackedId = '';
      host = new AcpSessionHost({
        config: cfg,
        meta,
        blobs,
        workerId: 'w1',
        notify: (id) => {
          if (trackedId && id === trackedId) {
            const m = meta.get(id);
            if (m) {
              const s = host.toSession(m);
              machineTransitions.push({ status: s.status, taskCount: s.taskCount, preview: s.preview });
            }
          }
        },
      });

      const created = await host.create(
        {
          runtime: 'agy',
          text: '',
          clientMsgId: 'c_bg_init',
        },
        { autoStart: false },
      );
      trackedId = created.id;

      try {
        // --- Scenario A: Background Bash + Between-Turn Autonomous Follow-up ---
      await host.send({ sessionId: created.id, text: 'RUN_BG_BASH', clientMsgId: 'c_bg_1' });
      await host.waitIdle(created.id);

      // Right after Turn 1 completes: status is idle, but taskCount === 1!
      const afterTurn1 = host.toSession(meta.get(created.id)!);
      assert.equal(afterTurn1.status, 'idle');
      assert.equal(afterTurn1.taskCount, 1);
      assert.match(afterTurn1.preview, /已在后台启动全量单测/);

      // Wait for background task completion + autonomous wakeup turn to finish
      const t0 = Date.now();
      while (true) {
        const s = host.toSession(meta.get(created.id)!);
        if (s.taskCount === 0 && s.status === 'idle' && /179\/179/.test(s.preview)) break;
        if (Date.now() - t0 > 4000) {
          throw new Error(`timed out waiting for autonomous background followup; transitions=${JSON.stringify(machineTransitions)}`);
        }
        await new Promise((r) => setTimeout(r, 20));
      }

      const pageA = await host.page({ sessionId: created.id });
      // Chat transcript must NOT be spammed with `role: 'system'` cards when background tasks finish!
      const sysNoticesA = pageA.messages.filter((m) => m.role === 'system' && m.notice?.kind === 'subagent');
      assert.equal(sysNoticesA.length, 0);

      const assistantsA = pageA.messages.filter((m) => m.role === 'assistant');
      assert.equal(assistantsA.length, 3);
      assert.match(JSON.stringify(assistantsA[2]!.blocks), /后台全量单测已全部通过（179\/179）/);

      // Verify machine.watch saw a real running -> idle transition for the autonomous wakeup (which triggers engine.onNotice)
      const autoIdleIdx = machineTransitions.findIndex((t) => /179\/179/.test(t.preview) && t.status === 'idle');
      assert.ok(autoIdleIdx > 0, `expected autonomous idle transition in ${JSON.stringify(machineTransitions)}`);
      assert.ok(
        machineTransitions.slice(0, autoIdleIdx).some((t) => t.taskCount === 0 && t.status === 'running'),
        `expected autonomous running transition before idle in ${JSON.stringify(machineTransitions)}`,
      );

      // --- Scenario B: Background Subagent with held session/prompt (deferredSettle) ---
      await host.send({ sessionId: created.id, text: 'RUN_BG_SUBAGENT', clientMsgId: 'c_bg_2' });

      // Within ~40ms Turn 1's result arrives while subagent is still running: session becomes idle with taskCount === 1!
      const tSub0 = Date.now();
      while (true) {
        const s = host.toSession(meta.get(created.id)!);
        if (s.status === 'idle' && s.taskCount === 1 && /后台子 Agent 已开始审计/.test(s.preview)) break;
        if (Date.now() - tSub0 > 2000) {
          throw new Error(`timed out waiting for deferredSettle idle release; cur=${JSON.stringify(host.toSession(meta.get(created.id)!))}`);
        }
        await new Promise((r) => setTimeout(r, 10));
      }

      // Then subagent finishes and follow-up reply lands cleanly
      const tSub1 = Date.now();
      while (true) {
        const s = host.toSession(meta.get(created.id)!);
        if (s.status === 'idle' && s.taskCount === 0 && /防重放保护/.test(s.preview)) break;
        if (Date.now() - tSub1 > 4000) {
          throw new Error(`timed out waiting for background subagent followup; cur=${JSON.stringify(host.toSession(meta.get(created.id)!))}`);
        }
        await new Promise((r) => setTimeout(r, 20));
      }

      const pageB = await host.page({ sessionId: created.id });
      const sysNoticesB = pageB.messages.filter((m) => m.role === 'system' && m.notice?.kind === 'subagent');
      assert.equal(sysNoticesB.length, 0);
      } finally {
        await host.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('LocalMcpBridge', () => {
  it('serves TOOL_CATALOG over loopback HTTP with Bearer auth and forwards sessionId', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown>; sessionId?: string }> = [];
    const bridge = new LocalMcpBridge(async (name, args, sessionId) => {
      calls.push({ name, args, sessionId });
      return { ok: true, result: { sessions: [{ sessionId: 's_other', title: 'other' }] } };
    });
    await bridge.start();
    try {
      const spec = bridge.specForSession('cli_test_123');
      assert.ok(spec.url?.startsWith('http://127.0.0.1:'));
      const authHeader = spec.headers?.[0]?.value ?? '';

      // Unauthorized request rejected
      const unauth = await fetch(spec.url!, { method: 'POST', body: '{}' });
      assert.equal(unauth.status, 401);

      // tools/list returns full TOOL_CATALOG
      const listRes = await fetch(spec.url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      const listJson = await listRes.json() as { result: { tools: Array<{ name: string }> } };
      assert.ok(listJson.result.tools.some((t) => t.name === 'session_history'));
      assert.ok(listJson.result.tools.some((t) => t.name === 'memory_get'));

      // tools/call forwards to callTool with sessionId
      const callRes = await fetch(spec.url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'session_list', arguments: { limit: 5 } } }),
      });
      const callJson = await callRes.json() as { result: { content: Array<{ text: string }> } };
      assert.match(callJson.result.content[0]!.text, /s_other/);
      assert.deepEqual(calls, [{ name: 'session_list', args: { limit: 5 }, sessionId: 'cli_test_123' }]);
    } finally {
      await bridge.close();
    }
  });

  it('proxies remote HTTP MCP servers with includeTools/excludeTools filtering (JSON and SSE)', async () => {
    assert.equal(matchesToolFilter('verno_write_doc_markdown', { excludeTools: ['*agent*', '*bot*'] }), true);
    assert.equal(matchesToolFilter('verno_create_agent', { excludeTools: ['*agent*', '*bot*'] }), false);
    assert.equal(matchesToolFilter('verno_create_doc', { includeTools: ['verno_*_doc*'], excludeTools: ['verno_delete_*'] }), true);
    assert.equal(matchesToolFilter('verno_delete_doc', { includeTools: ['verno_*_doc*'], excludeTools: ['verno_delete_*'] }), false);

    let sseMode = false;
    let lastAuth = '';
    let lastSessionId = '';
    const upstream = createServer((req, res) => {
      lastAuth = String(req.headers.authorization ?? '');
      lastSessionId = String(req.headers['mcp-session-id'] ?? '');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: { name?: string } };
        if (rpc.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'up-sid-42' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
          return;
        }
        if (rpc.method === 'tools/list') {
          const payload = {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                { name: 'verno_create_doc', description: 'create doc' },
                { name: 'verno_create_agent', description: 'create agent' },
                { name: 'verno_list_bots', description: 'list bots' },
                { name: 'verno_write_doc_markdown', description: 'write markdown' },
              ],
            },
          };
          if (sseMode) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'up-sid-42' });
            res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          } else {
            res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'up-sid-42' });
            res.end(JSON.stringify(payload));
          }
          return;
        }
        if (rpc.method === 'tools/call') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: `called:${rpc.params?.name}` }] } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const upAddr = upstream.address() as { port: number };
    const bridge = new LocalMcpBridge();
    await bridge.start();
    try {
      const spec = bridge.registerProxy({
        name: 'listy',
        url: `http://127.0.0.1:${upAddr.port}/api/mcp`,
        headers: { Authorization: 'Bearer upstream-secret' },
        excludeTools: ['*agent*', '*bot*'],
      });
      const authHeader = spec.headers?.[0]?.value ?? '';

      // Initialize preserves mcp-session-id and injects upstream Authorization
      const initRes = await fetch(spec.url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      assert.equal(initRes.status, 200);
      assert.equal(initRes.headers.get('mcp-session-id'), 'up-sid-42');
      assert.equal(lastAuth, 'Bearer upstream-secret');

      // JSON tools/list filters excluded tools and forwards mcp-session-id
      const listJsonRes = await fetch(spec.url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader, 'mcp-session-id': 'up-sid-42' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(lastSessionId, 'up-sid-42');
      const listJson = (await listJsonRes.json()) as { result: { tools: Array<{ name: string }> } };
      assert.deepEqual(
        listJson.result.tools.map((t) => t.name),
        ['verno_create_doc', 'verno_write_doc_markdown'],
      );

      // SSE tools/list also filters excluded tools
      sseMode = true;
      const listSseRes = await fetch(spec.url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader, 'mcp-session-id': 'up-sid-42' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      });
      const sseText = await listSseRes.text();
      const dataLine = sseText.split('\n').find((l) => l.startsWith('data:'));
      assert.ok(dataLine);
      const sseJson = JSON.parse(dataLine!.slice(5).trim()) as { result: { tools: Array<{ name: string }> } };
      assert.deepEqual(
        sseJson.result.tools.map((t) => t.name),
        ['verno_create_doc', 'verno_write_doc_markdown'],
      );

      // Allowed tools/call passes through
      const okCall = await fetch(spec.url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'verno_write_doc_markdown', arguments: {} } }),
      });
      const okJson = (await okCall.json()) as { result: { content: Array<{ text: string }> } };
      assert.equal(okJson.result.content[0]!.text, 'called:verno_write_doc_markdown');

      // Excluded tools/call is blocked locally
      const blockedCall = await fetch(spec.url!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'verno_create_agent', arguments: {} } }),
      });
      const blockedJson = (await blockedCall.json()) as { error: { code: number; message: string } };
      assert.equal(blockedJson.error.code, -32602);
    } finally {
      await bridge.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('AcpSessionHost auto-titles CLI sessions after first reply and exposes session_rename via LocalMcpBridge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nopear-acp-title-'));
    try {
      const fakeAgy = makeFakeAcpScript(dir, 'fake-agy.mjs', 'AGY');

      const meta = new MetaStore(join(dir, 'sessions.json'));
      await meta.load();
      const blobs = new BlobStore(join(dir, 'blobs'));
      const cfg: WorkerConfig = {
        saasUrl: 'http://127.0.0.1:9999',
        bootstrapToken: null,
        label: 'test-worker',
        home: dir,
        agentDir: join(dir, 'agent'),
        sessionsDir: join(dir, 'sessions'),
        blobsDir: join(dir, 'blobs'),
        defaultCwd: dir,
        defaultModel: '',
        defaultThinking: 'medium',
        piAuthPath: '',
        piModelsPath: '',
        persona: 'test',
        askTimeoutMs: 0,
        idleDisposeMs: 0,
        version: '3.2.0',
        e2e: 'auto',
        cardWip: 1,
        installCode: null,
        envFile: '',
        dnsOrder: 'ipv4first',
        autoTitle: true,
        autoUpdate: false,
        agyBin: fakeAgy,
      } as WorkerConfig;

      const fakeModels = {
        getAvailableSnapshot: () => [
          {
            provider: 'xmax-deepseek',
            id: 'deepseek-v4-1-flash',
            name: 'deepseek-v4-1-flash',
            api: 'openai-completions',
            baseUrl: 'https://example.test/v1',
            apiKey: 'sk-test',
            hasAuth: true,
            reasoning: true,
            input: ['text'],
            contextWindow: 128_000,
            maxTokens: 8192,
          },
        ],
        completeSimple: async () => ({
          role: 'assistant',
          content: [{ type: 'text', text: '「Game Jam 投放复盘」' }],
          stopReason: 'stop',
          provider: 'xmax-deepseek',
          model: 'deepseek-v4-1-flash',
        }),
      };

      const host = new AcpSessionHost({
        config: cfg,
        meta,
        blobs,
        models: fakeModels as never,
        workerId: 'w1',
        notify: () => {},
      });

      const created = await host.create({
        runtime: 'agy',
        text: '帮我打开浏览器拉取前两天 Game Jam 的投放数据并整理复盘报告',
        clientMsgId: 'c_title_1',
      });
      await host.waitIdle(created.id);

      const t0 = Date.now();
      while (meta.get(created.id)?.titleSource !== 'auto') {
        if (Date.now() - t0 > 3000) throw new Error('timed out waiting for ACP auto title');
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(meta.get(created.id)?.title, 'Game Jam 投放复盘');

      await host.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('interrupts unresponsive ACP turns within cancelGraceMs and ignores late post-cancel updates without zombie revival', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nopear-acp-stop-'));
    try {
      const fakeStuck = join(dir, 'fake-stuck.cjs');
      writeFileSync(
        fakeStuck,
        [
          `#!/usr/bin/env node`,
          `const readline = require('node:readline');`,
          `const rl = readline.createInterface({ input: process.stdin });`,
          `function out(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }`,
          `rl.on('close', () => process.exit(0));`,
          `rl.on('line', (line) => {`,
          `  if (!line.trim()) return;`,
          `  const m = JSON.parse(line);`,
          `  if (m.method === 'initialize') {`,
          `    out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });`,
          `    return;`,
          `  }`,
          `  if (m.method === 'session/new') {`,
          `    out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'sess_stuck_1' } });`,
          `    return;`,
          `  }`,
          `  if (m.method === 'session/set_model' || m.method === 'session/set_mode' || m.method === 'session/set_config_option') {`,
          `    out({ jsonrpc: '2.0', id: m.id, result: {} });`,
          `    return;`,
          `  }`,
          `  if (m.method === 'session/prompt') {`,
          `    const text = (m.params.prompt || []).map((b) => b.text || '').join('\\n');`,
          `    if (text.includes('LATE_CHUNK_AFTER_CANCEL')) {`,
          `      out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } } });`,
          `      global.__promptId = m.id;`,
          `      return;`,
          `    }`,
          `    // Otherwise: completely ignore session/cancel to simulate a hung shell/MCP tool!`,
          `    out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Stuck tool...' } } } });`,
          `    return;`,
          `  }`,
          `  if (m.method === 'session/cancel' && global.__promptId) {`,
          `    const pid = global.__promptId;`,
          `    global.__promptId = null;`,
          `    out({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });`,
          `    // Emit a late trailing tool_call_update 40ms AFTER prompt already resolved cancelled!`,
          `    setTimeout(() => {`,
          `      out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'late_exec_1', status: 'completed', rawOutput: 'late output' } } });`,
          `    }, 40);`,
          `    return;`,
          `  }`,
          `});`,
        ].join('\n'),
        { mode: 0o755 },
      );

      const meta = new MetaStore(join(dir, 'sessions.json'));
      await meta.load();
      const blobs = new BlobStore(join(dir, 'blobs'));
      const cfg = {
        home: dir,
        sessionsDir: join(dir, 'sessions'),
        blobsDir: join(dir, 'blobs'),
        saasUrl: 'http://127.0.0.1:0',
        bootstrapToken: null,
        label: 'test',
        defaultModel: 'm',
        defaultThinking: 'medium',
        defaultCwd: dir,
        idleDisposeMs: 0,
        askTimeoutMs: 5000,
        e2e: 'auto',
        openrouterFreeSync: false,
        openrouterFreeIntervalMs: null,
        cardWip: 1,
        installCode: null,
        envFile: '',
        dnsOrder: 'ipv4first',
        autoTitle: false,
        autoUpdate: false,
        agyBin: fakeStuck,
      } as unknown as WorkerConfig;

      const host = new AcpSessionHost({
        config: cfg,
        meta,
        blobs,
        workerId: 'w1',
        notify: () => {},
        cancelGraceMs: 120,
      });

      const created = await host.create({ runtime: 'agy', text: '', clientMsgId: 'c_stop_init' }, { autoStart: false });
      try {
        // 1) Late trailing `tool_call_update` after `session/cancel` MUST NOT resurrect a zombie running turn
        await host.send({ sessionId: created.id, text: 'LATE_CHUNK_AFTER_CANCEL', clientMsgId: 'c_stop_1' });
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(host.statusOf(created.id), 'running');
        await host.interrupt(created.id);
        await host.waitIdle(created.id);
        assert.equal(host.statusOf(created.id), 'idle');

        // Wait past the 40ms late trailing `tool_call_update` and assert session stays idle (zero zombie revival!)
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(host.statusOf(created.id), 'idle');

        // 2) Hung adapter ignoring `session/cancel` is terminated automatically within `cancelGraceMs`
        await host.send({ sessionId: created.id, text: 'TOTALLY_STUCK', clientMsgId: 'c_stop_2' });
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(host.statusOf(created.id), 'running');
        const tStop = Date.now();
        await host.interrupt(created.id);
        await host.waitIdle(created.id);
        assert.ok(Date.now() - tStop < 1500, 'hung ACP child must be force-terminated promptly');
        assert.equal(host.statusOf(created.id), 'idle');
      } finally {
        await host.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('LocalMcpBridge handles HTTP proxy absolute-form request-targets and streams GET SSE proxy responses; AcpClient sets loopback NO_PROXY', async () => {
    assert.equal(extractRequestPathname('/mcp/cli_abc?x=1'), '/mcp/cli_abc');
    assert.equal(extractRequestPathname('http://127.0.0.1:61520/mcp/cli_abc?x=1'), '/mcp/cli_abc');
    assert.equal(extractRequestPathname('http://127.0.0.1:61520/proxy/listy'), '/proxy/listy');
    assert.equal(
      mergeLoopbackNoProxy('*.corp.local, localhost'),
      '*.corp.local,localhost,127.0.0.1,::1,[::1]',
    );

    let sseAbortObserved = false;
    const upstream = createServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': connected\n\n');
        req.on('close', () => {
          sseAbortObserved = true;
        });
        return; // intentionally keep SSE stream open
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const upAddr = upstream.address() as { port: number };

    const bridge = new LocalMcpBridge(async (name, _args, sessionId) => ({
      ok: true,
      result: { tool: name, sessionId },
    }));
    await bridge.start();
    try {
      const mcpSpec = bridge.specForSession('cli_proxy_test');
      const proxySpec = bridge.registerProxy({
        name: 'listy',
        url: `http://127.0.0.1:${upAddr.port}/api/mcp`,
        headers: { Authorization: 'Bearer up' },
      });
      const parsedUrl = new URL(mcpSpec.url!);
      const authHeader = mcpSpec.headers?.[0]?.value ?? '';

      const sendAbsoluteFormPost = (fullUrl: string, payload: unknown): Promise<{ status: number; body: string }> =>
        new Promise((resolve, reject) => {
          const raw = JSON.stringify(payload);
          const req = httpRequest(
            {
              host: '127.0.0.1',
              port: Number(parsedUrl.port),
              method: 'POST',
              // Simulate an HTTP proxy forwarding RFC 9112 absolute-form request-target!
              path: fullUrl,
              headers: {
                Host: `127.0.0.1:${parsedUrl.port}`,
                Authorization: authHeader,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(raw),
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
            },
          );
          req.on('error', reject);
          req.end(raw);
        });

      const initMcp = await sendAbsoluteFormPost(mcpSpec.url!, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {},
      });
      assert.equal(initMcp.status, 200);
      assert.match(initMcp.body, /"name":"nopear"/);

      const initProxy = await sendAbsoluteFormPost(proxySpec.url!, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {},
      });
      assert.equal(initProxy.status, 200);
      assert.match(initProxy.body, /"ok":true/);

      // Verify long-lived GET SSE proxy stream delivers initial chunk immediately without hanging on arrayBuffer()
      const firstChunk = await new Promise<string>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: Number(parsedUrl.port),
            method: 'GET',
            path: proxySpec.url!,
            headers: {
              Host: `127.0.0.1:${parsedUrl.port}`,
              Authorization: authHeader,
              Accept: 'text/event-stream',
            },
          },
          (res) => {
            assert.equal(res.statusCode, 200);
            res.once('data', (chunk: Buffer) => {
              const text = chunk.toString('utf8');
              req.destroy();
              resolve(text);
            });
          },
        );
        req.on('error', (err) => {
          if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') return;
          reject(err);
        });
        req.end();
      });
      assert.match(firstChunk, /: connected/);
      const t0 = Date.now();
      while (!sseAbortObserved && Date.now() - t0 < 1000) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(sseAbortObserved, true);

      // Verify AcpClient injects loopback NO_PROXY / no_proxy into spawned child environment
      const dir = mkdtempSync(join(tmpdir(), 'nopear-acp-noproxy-'));
      try {
        const dumpScript = join(dir, 'dump-env.cjs');
        writeFileSync(
          dumpScript,
          [
            '#!/usr/bin/env node',
            `const readline = require('node:readline');`,
            `const rl = readline.createInterface({ input: process.stdin });`,
            `rl.on('line', (l) => {`,
            `  const m = JSON.parse(l);`,
            `  if (m.method === 'initialize') {`,
            `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, _meta: { noProxy: process.env.NO_PROXY, noProxyLower: process.env.no_proxy } } }) + '\\n');`,
            `  }`,
            `});`,
          ].join('\n'),
          { mode: 0o755 },
        );
        const client = new AcpClient({
          command: dumpScript,
          args: [],
          env: { NO_PROXY: 'corp.internal' },
        });
        try {
          const init = await client.initialize();
          const meta = init._meta as { noProxy?: string; noProxyLower?: string };
          assert.equal(meta.noProxy, 'corp.internal,127.0.0.1,localhost,::1,[::1]');
          assert.equal(meta.noProxyLower, 'corp.internal,127.0.0.1,localhost,::1,[::1]');
        } finally {
          await client.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      await bridge.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('supports boundary-accurate steer (including queueUpdate promote to steer, AGY prompt-mode redirect, and non-destructive foreground Stop with active background tasks)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nopear-acp-steer-bg-'));
    try {
      // 1) Fake AGY (`steerMode: 'prompt'`, no `_session/steering`) + Fake Claude (`steerMode: 'extension'`)
      const fakeAgy = join(dir, 'fake-agy-steer.cjs');
      writeFileSync(
        fakeAgy,
        [
          `#!/usr/bin/env node`,
          `const readline = require('node:readline');`,
          `const rl = readline.createInterface({ input: process.stdin });`,
          `function out(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }`,
          `let activePromptId = null;`,
          `let bgStarted = false;`,
          `rl.on('close', () => process.exit(0));`,
          `rl.on('line', (line) => {`,
          `  if (!line.trim()) return;`,
          `  const m = JSON.parse(line);`,
          `  if (m.method === 'initialize') {`,
          `    out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });`,
          `    return;`,
          `  }`,
          `  if (m.method === 'session/new') {`,
          `    out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'sess_agy_steer_1' } });`,
          `    return;`,
          `  }`,
          `  if (m.method === 'session/set_model' || m.method === 'session/set_mode' || m.method === 'session/set_config_option') {`,
          `    out({ jsonrpc: '2.0', id: m.id, result: {} });`,
          `    return;`,
          `  }`,
          `  if (m.method === 'session/prompt') {`,
          `    const text = (m.params.prompt || []).map((b) => b.text || '').join('\\n');`,
          `    activePromptId = m.id;`,
          `    if (text.includes('LONG_AGY_TURN')) {`,
          `      out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Step 1 before redirect' } } } });`,
          `      out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc_long_1', title: 'bash', rawInput: { command: 'sleep 1' } } } });`,
          `      setTimeout(() => {`,
          `        out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_long_1', status: 'completed', rawOutput: 'step1_ok' } } });`,
          `      }, 140);`,
          `      return;`,
          `    }`,
          `    if (text.includes('REDIRECT_NOW')) {`,
          `      out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Redirected AGY answer!' } } } });`,
          `      const pid = activePromptId; activePromptId = null;`,
          `      out({ jsonrpc: '2.0', id: pid, result: { stopReason: 'end_turn' } });`,
          `      return;`,
          `    }`,
          `    if (text.includes('START_BG_RENDER')) {`,
          `      bgStarted = true;`,
          `      out({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { message: { type: 'system', subtype: 'task_started', task_id: 'bg_render_1', task_type: 'local_bash', description: 'node rec.cjs', is_backgrounded: true } } });`,
          `      out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Render running in background' } } } });`,
          `      const pid = activePromptId; activePromptId = null;`,
          `      out({ jsonrpc: '2.0', id: pid, result: { stopReason: 'end_turn' } });`,
          `      return;`,
          `    }`,
          `    if (text.includes('SLOW_CANCEL_FOREGROUND')) {`,
          `      out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Foreground thinking...' } } } });`,
          `      return;`,
          `    }`,
          `  }`,
          `  if (m.method === 'session/cancel' && activePromptId) {`,
          `    const pid = activePromptId;`,
          `    activePromptId = null;`,
          `    if (!bgStarted) {`,
          `      out({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });`,
          `      return;`,
          `    }`,
          `    // Simulate foreground cancel taking 220ms (> cancelGraceMs=80ms) while bg_render_1 is running!`,
          `    setTimeout(() => {`,
          `      out({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });`,
          `      // 60ms after foreground cancelled, background render finishes and wakes up!`,
          `      setTimeout(() => {`,
          `        out({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { message: { type: 'system', subtype: 'task_notification', task_id: 'bg_render_1', status: 'completed', summary: 'Rendered 40s 1080p MP4' } } });`,
          `        out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '宣传片后台录制已完成！' } } } });`,
          `        out({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { message: { type: 'result', num_turns: 1, is_error: false, origin: { kind: 'task-notification' } } } });`,
          `      }, 60);`,
          `    }, 220);`,
          `  }`,
          `});`,
        ].join('\n'),
        { mode: 0o755 },
      );

      const meta = new MetaStore(join(dir, 'sessions.json'));
      await meta.load();
      const blobs = new BlobStore(join(dir, 'blobs'));
      const cfg = {
        home: dir,
        sessionsDir: join(dir, 'sessions'),
        blobsDir: join(dir, 'blobs'),
        saasUrl: 'http://127.0.0.1:0',
        bootstrapToken: null,
        label: 'test',
        defaultModel: 'm',
        defaultThinking: 'medium',
        defaultCwd: dir,
        idleDisposeMs: 0,
        askTimeoutMs: 5000,
        e2e: 'auto',
        openrouterFreeSync: false,
        openrouterFreeIntervalMs: null,
        cardWip: 1,
        installCode: null,
        envFile: '',
        dnsOrder: 'ipv4first',
        autoTitle: false,
        autoUpdate: false,
        agyBin: fakeAgy,
      } as unknown as WorkerConfig;

      const host = new AcpSessionHost({
        config: cfg,
        meta,
        blobs,
        workerId: 'w1',
        notify: () => {},
        cancelGraceMs: 80,
      });

      const created = await host.create({ runtime: 'agy', text: '', clientMsgId: 'c_s_init' }, { autoStart: false });
      try {
        // Part 1: Send LONG_AGY_TURN (starts an in-flight tool call `tc_long_1`), wait deterministically until `tc_long_1` is observed,
        // queue a followUp, then click "插队" (queueUpdate -> steer)!
        let sawToolCall = false;
        const watchAbort = new AbortController();
        void host.watch(
          created.id,
          undefined,
          (ev) => {
            if (
              ev.type === 'message.upsert' &&
              ev.message.blocks.some((b) => b.type === 'tool_call' && b.id === 'tc_long_1')
            ) {
              sawToolCall = true;
            }
          },
          watchAbort.signal,
          (m) => host.toSession(m),
        );

        await host.send({ sessionId: created.id, text: 'LONG_AGY_TURN', clientMsgId: 'c_s_1' });
        const tWaitTool = Date.now();
        while (!sawToolCall) {
          if (Date.now() - tWaitTool > 2000) throw new Error('timed out waiting for tc_long_1 tool_call');
          await new Promise((r) => setTimeout(r, 10));
        }
        watchAbort.abort();

        const qRes = await host.send({ sessionId: created.id, text: 'REDIRECT_NOW', clientMsgId: 'c_s_2', delivery: 'followUp' });
        assert.equal(qRes.queued, true);

        // Promote to `steer` while `tc_long_1` is still running: must wait for `tc_long_1` tool_result, then redirect cleanly without error!
        await host.queueUpdate({ sessionId: created.id, id: 'c_s_2', delivery: 'steer' });
        await host.waitIdle(created.id);

        const page1 = await host.page({ sessionId: created.id });
        // Timeline order MUST be: [user(LONG_AGY_TURN), assistant(Step 1 + tool_call), tool(step1_ok), user(REDIRECT_NOW), assistant(Redirected AGY answer!)]
        assert.deepEqual(
          page1.messages.map((m) => `${m.role}:${m.status}`),
          ['user:complete', 'assistant:complete', 'tool:complete', 'user:complete', 'assistant:complete'],
        );
        assert.match(JSON.stringify(page1.messages[4]!.blocks), /Redirected AGY answer!/);

        // Part 2: Start background render (`taskCount === 1`), then run a slow-cancelling foreground turn (`220ms > cancelGraceMs=80ms`) and click Stop.
        // Foreground turn cancels, ACP process MUST NOT be killed, and background render finishes + wakes up cleanly!
        await host.send({ sessionId: created.id, text: 'START_BG_RENDER', clientMsgId: 'c_bg_start' });
        await host.waitIdle(created.id);
        assert.equal(host.toSession(meta.get(created.id)!).taskCount, 1);

        await host.send({ sessionId: created.id, text: 'SLOW_CANCEL_FOREGROUND', clientMsgId: 'c_fg_slow' });
        await new Promise((r) => setTimeout(r, 30));
        await host.interrupt(created.id);
        await host.waitIdle(created.id);

        // Background task is STILL alive (`taskCount === 1`) after foreground cancel!
        assert.equal(host.toSession(meta.get(created.id)!).taskCount, 1);

        // Wait for background render to complete and deliver its autonomous wakeup reply!
        const tBg = Date.now();
        while (true) {
          const s = host.toSession(meta.get(created.id)!);
          if (s.taskCount === 0 && s.status === 'idle' && /宣传片后台录制已完成/.test(s.preview)) break;
          if (Date.now() - tBg > 3000) {
            throw new Error(`background task was killed or failed to wake up; cur=${JSON.stringify(s)}`);
          }
          await new Promise((r) => setTimeout(r, 20));
        }
      } finally {
        await host.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
