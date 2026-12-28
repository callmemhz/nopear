import { describe, expect, it } from 'vitest';
import type { Session, SessionIndexEntry } from '@nopear/protocol';
import {
  buildSessionForest,
  formatChildSessionPrompt,
  formatLinkedSessionsReminder,
  formatPeerSessionMessage,
  parseLinkedSessionToolCall,
  parsePeerSessionMessage,
  resolveLinkedSessionFamily,
  resolveLinkedTarget,
  sanitizeLinkName,
  stripLinkedSessionsReminder,
} from './linkedSessions';
import { buildTurns } from './toolGroups';

const T0 = '2026-12-28T00:00:00Z';

function makeIndex(over: Partial<SessionIndexEntry> & { sessionId: string }): SessionIndexEntry {
  return {
    workerId: 'w_mac',
    title: over.sessionId,
    preview: '',
    status: 'idle',
    projectId: 'p1',
    cwd: '/repo',
    createdAt: T0,
    lastActivityAt: T0,
    ...over,
  };
}

function makeSess(over: Partial<Session> & { id: string }): Session {
  return {
    workerId: 'w_mac',
    kind: 'chat',
    title: over.id,
    cwd: '/repo',
    status: 'idle',
    createdAt: T0,
    lastActivityAt: T0,
    preview: '',
    pinned: false,
    starred: false,
    archived: false,
    model: 'default',
    thinking: 'high',
    promptCount: 0,
    taskCount: 0,
    ...over,
  };
}

describe('linkedSessions core helpers', () => {
  it('resolves multi-level cross-machine family trees, assigns unique handles, and formats live radar', () => {
    const entries: SessionIndexEntry[] = [
      makeIndex({ sessionId: 's_top', title: 'MakePlay 主线', createdAt: '2026-12-28T01:00:00Z' }),
      makeIndex({
        sessionId: 's_studio',
        title: 'Studio 单品客户端',
        linkName: 'studio',
        parentSessionId: 's_top',
        parentWorkerId: 'w_mac',
        status: 'running',
        gitBranch: 'feat/studio',
        recap: '第一版做好了，已推 d1eba43',
        createdAt: '2026-12-28T02:00:00Z',
      }),
      makeIndex({
        sessionId: 's_v2',
        workerId: 'w_fb',
        runtime: 'codex',
        title: '联机服务端 v2',
        linkName: 'v2',
        parentSessionId: 's_studio',
        parentWorkerId: 'w_mac',
        status: 'idle',
        createdAt: '2026-12-28T03:00:00Z',
      }),
      makeIndex({ sessionId: 's_unrelated', title: '无关会话' }),
    ];

    // Standalone session gets empty reminder (zero token overhead)
    expect(formatLinkedSessionsReminder(entries, { workerId: 'w_mac', sessionId: 's_unrelated' })).toBe('');

    // From grandchild on w_fb, walks up across machines to s_top and discovers whole 3-level tree
    const family = resolveLinkedSessionFamily(entries, { workerId: 'w_fb', sessionId: 's_v2' });
    expect(family.map((n) => [n.handle, n.depth, n.parentHandle])).toEqual([
      ['top', 0, undefined],
      ['studio', 1, 'top'],
      ['v2', 2, 'studio'],
    ]);

    const reminder = formatLinkedSessionsReminder(
      entries,
      { workerId: 'w_fb', sessionId: 's_v2' },
      { w_mac: 'MacBook', w_fb: 'FiberState Dev' },
    );
    expect(reminder).toContain('<linked-sessions-reminder>');
    expect(reminder).toContain('studio [s_studio]: "Studio 单品客户端" (working, started by top, machine: MacBook, branch: feat/studio) — recap: 第一版做好了');
    expect(reminder).toContain('v2 [s_v2] (this session)');
    expect(stripLinkedSessionsReminder(`${reminder}\n\n你好`)).toBe('你好');

    // Target resolution by handle ("top", "studio") and by sessionId
    expect(resolveLinkedTarget(entries, { workerId: 'w_fb', sessionId: 's_v2' }, 'top')?.sessionId).toBe('s_top');
    expect(resolveLinkedTarget(entries, { workerId: 'w_fb', sessionId: 's_v2' }, 'STUDIO')?.sessionId).toBe('s_studio');
  });

  it('encodes and parses peer-session-message envelopes cleanly', () => {
    const wire = formatPeerSessionMessage({
      fromName: 'top',
      fromSessionId: 'cli_1',
      fromWorkerId: 'w_mac',
      summary: '新建 3D 游戏改用 WebGPU 自动降级',
      message: '请把模板换成 three/webgpu，渲染前等 renderer.init()。',
    });
    const parsed = parsePeerSessionMessage(`<linked-sessions-reminder>\nfoo\n</linked-sessions-reminder>\n\n${wire}`);
    expect(parsed).toEqual({
      fromName: 'top',
      fromSessionId: 'cli_1',
      fromWorkerId: 'w_mac',
      summary: '新建 3D 游戏改用 WebGPU 自动降级',
      message: '请把模板换成 three/webgpu，渲染前等 renderer.init()。',
    });
    expect(parsePeerSessionMessage('普通用户消息')).toBeNull();
  });

  it('builds arbitrary-depth cycle-safe SessionTreeNode forests with active descendant rollup', () => {
    const s1 = makeSess({ id: 's1', parentSessionId: 's2' }); // cycle s1 <-> s2 guard
    const s2 = makeSess({ id: 's2', parentSessionId: 's1' });
    expect(buildSessionForest([s1, s2]).length).toBe(2);

    const root = makeSess({ id: 'root' });
    const c1 = makeSess({ id: 'c1', parentSessionId: 'root' });
    const c2 = makeSess({ id: 'c2', workerId: 'w_fb', parentSessionId: 'c1', parentWorkerId: 'w_mac', status: 'running' });
    const c3 = makeSess({ id: 'c3', workerId: 'w_fb', parentSessionId: 'c2', parentWorkerId: 'w_fb' });

    const forest = buildSessionForest([root, c1, c2, c3]);
    expect(forest).toHaveLength(1);
    expect(forest[0]!.descendantCount).toBe(3);
    expect(forest[0]!.hasActiveDescendant).toBe(true);
    expect(forest[0]!.children[0]!.children[0]!.crossMachine).toBe(true);
    expect(forest[0]!.children[0]!.children[0]!.children[0]!.depth).toBe(3);
  });

  it('parses session_start tool calls across pi, claude, and agy MCP wrappers and emits standalone Turn segments', () => {
    expect(sanitizeLinkName('Feed Hot Video!', undefined)).toBe('feed-hot-video');
    expect(
      formatChildSessionPrompt({
        prompt: '实现接口',
        background: '用户定了 v2 方案',
        parentLinkName: 'top',
        parentTitle: '主线',
      }),
    ).toContain('背景（来自父会话 `top` 「主线」）：');

    const spawned = parseLinkedSessionToolCall(
      'MCP Tool session_start',
      {
        Arguments: {
          title: '榜单带横版视频',
          name: 'feed-video',
          prompt: '补齐 wallVideoWide',
          useWorktree: true,
        },
      },
      JSON.stringify({ sessionId: 'cli_child1', workerId: 'w_fb', gitBranch: 'feed-video' }),
      false,
    );
    expect(spawned?.mode).toBe('spawned');
    expect(spawned?.sessionId).toBe('cli_child1');
    expect(spawned?.workerId).toBe('w_fb');
    expect(spawned?.gitBranch).toBe('feed-video');

    const offer = parseLinkedSessionToolCall(
      'mcp__nopear__session_start',
      { initiation: 'offer', title: '联机服务端 v2', name: 'room-v2', prompt: '出架构方案' },
      JSON.stringify({ offered: true, proposalId: 'prop_1' }),
      false,
    );
    expect(offer?.mode).toBe('offer');
    expect(offer?.proposalId).toBe('prop_1');

    // Verify buildTurns lifts session_start out of folded tool groups as a standalone linked_session segment
    const turns = buildTurns([
      {
        message: {
          id: 'a1',
          sessionId: 's_top',
          role: 'assistant',
          ts: T0,
          status: 'complete',
          blocks: [
            {
              type: 'tool_call',
              id: 'tc_start',
              name: 'mcp__nopear__session_start',
              input: { title: '子卡', name: 'sub', prompt: 'do work' },
            },
          ],
        },
        results: {
          tc_start: {
            type: 'tool_result',
            toolCallId: 'tc_start',
            toolName: 'mcp__nopear__session_start',
            text: JSON.stringify({ sessionId: 'cli_sub', workerId: 'w_mac' }),
            isError: false,
          },
        },
        progress: {},
        resultImages: {},
        resultFiles: {},
      },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.kind).toBe('assistant');
    if (turns[0]!.kind === 'assistant') {
      expect(turns[0]!.segments[0]!.kind).toBe('linked_session');
    }
  });
});
