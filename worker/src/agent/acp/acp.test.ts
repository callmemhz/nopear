import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Message, SessionEvent } from '@nopear/protocol';
import type { WorkerConfig } from '../../config';
import { BlobStore } from '../blobs';
import { MetaStore } from '../meta-store';
import { formatHandoffContext } from './flavors';
import { AcpSessionHost } from './host';
import { createAcpToolTracker, handleAcpUpdate, mapPermissionToPrompt } from './mapping';
import { LocalMcpBridge } from './mcp-bridge';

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

  it('maps ACP permission request into nopear Prompt with option lookup', () => {
    const mapped = mapPermissionToPrompt('s1', {
      toolCall: { title: 'rm -rf /tmp/foo', kind: 'execute', rawInput: { command: 'rm -rf /tmp/foo' } },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    assert.equal(mapped.prompt.sessionId, 's1');
    assert.equal(mapped.prompt.questions.length, 1);
    assert.equal(mapped.prompt.questions[0]!.options.length, 2);
    assert.equal(mapped.optionByLabel.get('Allow'), 'allow');
    assert.equal(mapped.optionByLabel.get('Deny'), 'deny');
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
});
