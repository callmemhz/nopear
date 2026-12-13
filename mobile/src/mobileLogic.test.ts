import { describe, expect, it, vi } from 'vitest';
import { Lru } from './lru';
import { budgetInputSize, extFor, needsConversion, webpName } from './imagePolicy';
import { compressToBudget, IMAGE_BUDGET_BYTES, IMAGE_STEPS } from '@nopear/core';
import { sameViewItem } from './viewItemEq';

describe('Lru', () => {
  it('evicts least recently used beyond max', () => {
    const l = new Lru<string>(2);
    l.set('a', '1'); l.set('b', '2'); l.get('a'); l.set('c', '3');
    expect(l.get('b')).toBeUndefined();
    expect(l.get('a')).toBe('1');
    expect(l.get('c')).toBe('3');
    expect(l.size).toBe(2);
  });
});

describe('imagePolicy', () => {
  it('re-encodes non-vision image types (as WebP)', () => {
    expect(needsConversion('image/heic')).toBe(true);
    expect(needsConversion('image/bmp')).toBe(true);
    expect(needsConversion('image/png')).toBe(false);
    expect(needsConversion('image/jpeg')).toBe(false);
    expect(webpName('IMG_1.HEIC')).toBe('IMG_1.webp');
  });
  it('small non-vision images still go through the budgeted compression steps (never full-res)', async () => {
    const steps: { maxSide: number; quality: number }[] = [];
    const encode = async (st: { maxSide: number; quality: number }) => { steps.push(st); return { bytes: 1000, dataBase64: 'x' }; };
    const heic = await compressToBudget(budgetInputSize('image/heic', 500_000), encode);
    expect(heic?.mediaType).toBe('image/webp');
    expect(steps).toEqual([IMAGE_STEPS[0]]);
    // a vision type under budget is passed through untouched
    expect(budgetInputSize('image/png', 500_000)).toBe(500_000);
    expect(await compressToBudget(budgetInputSize('image/png', 500_000), encode)).toBeNull();
    // over budget sizes are preserved
    expect(budgetInputSize('image/heic', IMAGE_BUDGET_BYTES * 2)).toBe(IMAGE_BUDGET_BYTES * 2);
  });
  it('derives safe cache extensions', () => {
    expect(extFor('image/jpeg')).toBe('jpg');
    expect(extFor('image/png')).toBe('png');
    expect(extFor('image/svg+xml')).toBe('svg');
    expect(extFor('weird')).toBe('bin');
  });
});

describe('sameViewItem', () => {
  const msg = { id: 'm', sessionId: 's', role: 'assistant', blocks: [], ts: '', status: 'complete' } as const;
  const base = { message: msg, results: {}, resultImages: {}, resultFiles: {}, progress: {} };
  const im = { type: 'image', mediaType: 'image/png', blob: 'h' };
  it('treats freshly rebuilt but equal maps as equal (selectMessages rebuilds them each time)', () => {
    expect(sameViewItem(base as never, { ...base, results: {}, progress: {} } as never)).toBe(true);
    expect(sameViewItem({ ...base, resultImages: { t: [im] } } as never, { ...base, resultImages: { t: [im] } } as never)).toBe(true);
  });
  it('detects changed result files', () => {
    const f = { type: 'file', name: 'a.pdf', mediaType: 'application/pdf', size: 1, blob: 'h' };
    expect(sameViewItem(base as never, { ...base, resultFiles: { t: [f] } } as never)).toBe(false);
    expect(sameViewItem({ ...base, resultFiles: { t: [f] } } as never, { ...base, resultFiles: { t: [f] } } as never)).toBe(true);
  });
  it('detects changed result images', () => {
    expect(sameViewItem(base as never, { ...base, resultImages: { t: [im] } } as never)).toBe(false);
    expect(sameViewItem({ ...base, resultImages: { t: [im] } } as never, { ...base, resultImages: { t: [im, { ...im, blob: 'h2' }] } } as never)).toBe(false);
  });
  it('detects changed message, progress, results or pending', () => {
    const r = { type: 'tool_result', toolCallId: 't', toolName: 'bash', text: 'x', isError: false };
    expect(sameViewItem(base as never, { ...base, message: { ...msg } } as never)).toBe(false);
    expect(sameViewItem(base as never, { ...base, progress: { t: 'out' } } as never)).toBe(false);
    expect(sameViewItem({ ...base, results: { t: r } } as never, { ...base, results: { t: { ...r } } } as never)).toBe(false);
    expect(sameViewItem(base as never, { ...base, pending: { clientMsgId: 'c', text: '', status: 'failed' } } as never)).toBe(false);
  });
});

describe('sessionTitle', () => {
  it('is the session title (no PM prefix any more)', async () => {
    const { sessionTitle } = await import('./format');
    expect(sessionTitle({ title: 'hello' })).toBe('hello');
    expect(sessionTitle({ title: 'PM · x' })).toBe('PM · x');
    expect(sessionTitle({ title: '' })).toBe('未命名会话');
  });
});

describe('noticeTarget', () => {
  it('only routes session notices (to the session screen)', async () => {
    vi.doMock('expo-notifications', () => ({}));
    vi.doMock('expo-router', () => ({ router: { push: () => {} } }));
    vi.doMock('./engine', () => ({ engine: { onNotice: () => () => {} } }));
    vi.doMock('./platform', () => ({ platform: { storage: { get: async () => null, set: async () => {} } } }));
    const { noticeTarget } = await import('./notifications');
    expect(noticeTarget({ kind: 'session.idle', workerId: 'w/1', sessionId: 's 1', title: 't' })).toBe('/s/w%2F1/s%201');
    expect(noticeTarget({ kind: 'prompt', workerId: 'w', title: 't' })).toBeNull();
    expect(noticeTarget({ kind: 'session.error', workerId: 'w', projectId: 'p_1', title: 't' } as never)).toBeNull();
  });
});

describe('initials', () => {
  it('takes two letters from the email name', async () => {
    const { initials } = await import('./format');
    expect(initials('john.doe@example.com')).toBe('JD');
    expect(initials('alice@example.com')).toBe('AL');
    expect(initials('a_b-c@x')).toBe('AB');
    expect(initials('')).toBe('?');
    expect(initials(undefined)).toBe('?');
  });
});

describe('projectHref', () => {
  it('encodes the id', async () => {
    const { projectHref } = await import('./format');
    expect(projectHref('p 1')).toBe('/project/p%201');
  });
});

describe('modelLabel', () => {
  it('prefers the worker display name, else strips the provider', async () => {
    const { modelLabel } = await import('./format');
    expect(modelLabel('p/claude-x', [{ id: 'p/claude-x', name: 'Claude X' }])).toBe('Claude X');
    expect(modelLabel('provider/claude-opus', [])).toBe('claude-opus');
    expect(modelLabel('plain')).toBe('plain');
    expect(modelLabel('')).toBe('默认模型');
  });
});

describe('fileLink (file:// markdown URLs & preview classification)', () => {
  it('parses file:// URLs with optional #L line ranges and URL-encoded paths', async () => {
    const { parseFileUrl } = await import('./fileLink');
    expect(parseFileUrl('file:///Users/zhaohe/src/nopear/host.ts#L10-L20')).toEqual({
      path: '/Users/zhaohe/src/nopear/host.ts',
      name: 'host.ts',
      startLine: 10,
      endLine: 20,
    });
    expect(parseFileUrl('file:///Users/zhaohe/my%20dir/app.tsx#L42')).toEqual({
      path: '/Users/zhaohe/my dir/app.tsx',
      name: 'app.tsx',
      startLine: 42,
      endLine: 42,
    });
    expect(parseFileUrl('file://localhost/etc/hosts')).toEqual({
      path: '/etc/hosts',
      name: 'hosts',
    });
    expect(parseFileUrl('https://nopear.dev/settings')).toBeNull();
    expect(parseFileUrl('http://localhost:3000/test')).toBeNull();
  });

  it('infers previewable file kinds for code, markdown, images, and text samples', async () => {
    const { inferWorkspaceFileKind } = await import('./fileLink');
    expect(inferWorkspaceFileKind('application/octet-stream', '/src/host.ts')).toBe('text');
    expect(inferWorkspaceFileKind('application/octet-stream', '/src/AGENTS.md')).toBe('markdown');
    expect(inferWorkspaceFileKind('application/octet-stream', '/assets/logo.png')).toBe('image');
    expect(inferWorkspaceFileKind(undefined, '/unknown/custom', new Uint8Array([104, 101, 108, 108, 111]))).toBe('text');
    expect(inferWorkspaceFileKind(undefined, '/unknown/bin', new Uint8Array([0, 255, 10]))).toBe('other');
  });
});

describe('runtimePicker (multi-runtime model, thinking, and approval switching)', () => {
  it('switches runtime, picks runtime default model, clamps thinking, and validates approval mode', async () => {
    const { approvalLabel, modelsForRuntime, pickNextRuntimeState } = await import('./runtimePicker');
    const runtimes = [
      {
        id: 'pi' as const,
        name: 'NoPear (API)',
        available: true,
        defaultModel: 'xmax-claude/claude-sonnet-4-6',
        models: [{ id: 'xmax-claude/claude-sonnet-4-6', name: 'Claude Sonnet 4.6', reasoning: true, group: 'X-Max · Claude' }],
      },
      {
        id: 'agy' as const,
        name: 'Antigravity',
        available: true,
        defaultModel: 'gemini-2.5-pro',
        models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: true }],
      },
      {
        id: 'grok' as const,
        name: 'Grok',
        available: true,
        defaultModel: 'grok-4',
        models: [],
      },
    ];

    expect(modelsForRuntime('agy', [], runtimes)).toHaveLength(1);
    expect(approvalLabel('pi', 'yolo')).toBeNull();
    expect(approvalLabel('agy', 'yolo')).toBe('Turbo');
    expect(approvalLabel('claude', 'autoEdits')).toBe('Auto Edits');

    const toAgy = pickNextRuntimeState({
      nextRuntime: 'agy',
      currentModel: 'xmax-claude/claude-sonnet-4-6',
      currentThinking: 'off',
      currentApproval: 'yolo',
      fallbackModels: [],
      runtimes,
    });
    expect(toAgy).toEqual({
      runtime: 'agy',
      model: 'gemini-2.5-pro',
      thinking: 'high',
      approvalMode: 'yolo',
    });

    const toGrok = pickNextRuntimeState({
      nextRuntime: 'grok',
      currentModel: 'gemini-2.5-pro',
      currentThinking: 'max',
      currentApproval: 'plan',
      fallbackModels: [],
      runtimes,
    });
    expect(toGrok.approvalMode).toBe('yolo');
    expect(toGrok.thinking).toBe('high');
  });
});

describe('apiChannelForm (native iOS API channel & MCP helpers)', () => {
  it('slugifies channel ids, parses/serializes model specs, and builds MCP JSON config', async () => {
    const { mcpConfigJson, parseModelsInput, serializeModelsInput, slugifyChannelId } = await import('./apiChannelForm');
    expect(slugifyChannelId('X-Max · Claude ')).toBe('x-max-claude');
    const parsed = parseModelsInput('claude-opus-4-6 | Claude Opus 4.6\ndeepseek-r1');
    expect(parsed).toEqual([
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', reasoning: true, input: ['text', 'image'] },
      { id: 'deepseek-r1', reasoning: true, input: ['text'] },
    ]);
    expect(serializeModelsInput(parsed)).toBe('claude-opus-4-6 | Claude Opus 4.6\ndeepseek-r1');
    const mcp = JSON.parse(mcpConfigJson('https://nopear.dev/', 'tok_123'));
    expect(mcp.mcpServers.nopear.url).toBe('https://nopear.dev/mcp');
    expect(mcp.mcpServers.nopear.headers.Authorization).toBe('Bearer tok_123');
  });
});
