import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { sessionKey, type Session } from '@nopear/protocol';
import { formatPeerSessionMessage, type ViewItem } from '@nopear/core';
import { engine } from '../engine';
import { LinkedSessionView } from './LinkedSessionCard';
import { MessageItem } from './MessageItem';

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => '/',
}));

function makeSession(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    workerId: 'w_mac',
    kind: 'chat',
    title: 'Studio 子卡',
    cwd: '/repo-wt',
    status: 'running',
    createdAt: '2026-12-28T00:00:00Z',
    lastActivityAt: '2026-12-28T00:01:00Z',
    preview: '旧预览',
    pinned: false,
    starred: false,
    archived: false,
    model: 'claude-sonnet-4-6',
    thinking: 'medium',
    promptCount: 0,
    taskCount: 0,
    ...over,
  };
}

describe('LinkedSessionView & PeerMessageCard', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('renders live status, #linkName, gitBranch, and recap on spawned linked session card', async () => {
    const child = makeSession('cli_child1', {
      runtime: 'claude',
      linkName: 'studio',
      gitBranch: 'card/studio',
      recap: '已完成 PBR 纹理压缩并合并 KTX2 管线',
    });
    engine.store.setState((s) => ({
      ...s,
      sessions: { ...s.sessions, w_mac: { cli_child1: child } },
    }));

    const div = document.createElement('div');
    const root = createRoot(div);
    await act(async () => {
      root.render(
        <LinkedSessionView
          segKey="seg-1"
          parentWorkerId="w_mac"
          parentSessionId="cli_top"
          card={{
            mode: 'spawned',
            initiation: 'user_asked',
            title: 'Studio 子卡',
            linkName: 'studio',
            prompt: '实现 PBR',
            workerId: 'w_mac',
            sessionId: 'cli_child1',
          }}
        />,
      );
    });

    const cardEl = div.querySelector('[data-testid="linked-session-card"]');
    expect(cardEl).not.toBeNull();
    expect(cardEl?.textContent).toContain('#studio');
    expect(cardEl?.textContent).toContain('⎇ card/studio');
    expect(cardEl?.textContent).toContain('运行中');
    expect(cardEl?.textContent).toContain('已完成 PBR 纹理压缩并合并 KTX2 管线');
    await act(async () => root.unmount());
  });

  it('spawns a child session from an offer proposal card and transforms into a live card', async () => {
    const createSpy = vi.spyOn(engine, 'createSession').mockResolvedValue(
      makeSession('cli_spawned_from_offer', {
        title: '重构渲染管线',
        linkName: 'render-v2',
        gitBranch: 'card/render-v2',
        status: 'idle',
      }),
    );
    engine.store.setState((s) => ({
      ...s,
      machines: {
        w_mac: {
          workerId: 'w_mac',
          workerPub: 'pub_mac',
          version: '3.2.0',
          label: 'MacBook Pro',
          online: true,
          lastSeenAt: '2026-12-28T00:00:00Z',
          createdAt: '2026-12-28T00:00:00Z',
        },
      },
      machineConn: { w_mac: 'online' },
      sessions: {
        w_mac: {
          cli_top: makeSession('cli_top', { title: '顶层总控', cwd: '/Users/zhaohe/makeplay', runtime: 'claude' }),
        },
      },
    }));

    const div = document.createElement('div');
    const root = createRoot(div);
    await act(async () => {
      root.render(
        <LinkedSessionView
          segKey="seg-offer"
          parentWorkerId="w_mac"
          parentSessionId="cli_top"
          card={{
            mode: 'offer',
            initiation: 'offer',
            proposalId: 'prop_123',
            title: '重构渲染管线',
            linkName: 'render-v2',
            prompt: '把 WebGPU 管线独立出来',
            background: '顶层正在修 UI',
            useWorktree: true,
          }}
        />,
      );
    });

    const launchBtn = div.querySelector('[data-testid="offer-launch-tab-btn"]') as HTMLButtonElement | null;
    expect(launchBtn).not.toBeNull();
    await act(async () => {
      launchBtn?.click();
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    const [calledWid, calledArgs] = createSpy.mock.calls[0]!;
    expect(calledWid).toBe('w_mac');
    expect(calledArgs.parentSessionId).toBe('cli_top');
    expect(calledArgs.linkName).toBe('render-v2');
    expect(calledArgs.useWorktree).toBe(true);
    expect(div.querySelector('[data-testid="linked-session-card"]')).not.toBeNull();
    createSpy.mockRestore();
    await act(async () => root.unmount());
  });

  it('strips <linked-sessions-reminder> from user bubbles and renders <peer-session-message> as PeerMessageCard', async () => {
    const peerWire = formatPeerSessionMessage({
      fromWorkerId: 'w_fb',
      fromSessionId: 'cli_fb1',
      fromName: 'studio',
      summary: 'KTX2 导出已就绪',
      message: '请拉取 `card/studio` 分支验证。',
    });
    const peerItem: ViewItem = {
      message: {
        id: 'u_peer',
        sessionId: 'cli_top',
        role: 'user',
        ts: '2026-12-28T00:02:00Z',
        status: 'complete',
        blocks: [
          {
            type: 'text',
            text: `<linked-sessions-reminder>\n- top [cli_top]\n</linked-sessions-reminder>\n\n${peerWire}`,
          },
        ],
      },
      results: {},
      progress: {},
      resultImages: {},
      resultFiles: {},
    };

    const div = document.createElement('div');
    const root = createRoot(div);
    await act(async () => {
      root.render(<MessageItem item={peerItem} workerId="w_mac" actions={{}} />);
    });

    const peerCard = div.querySelector('[data-testid="peer-session-message-card"]');
    expect(peerCard).not.toBeNull();
    expect(peerCard?.textContent).toContain('#studio');
    expect(peerCard?.textContent).toContain('KTX2 导出已就绪');
    expect(peerCard?.textContent).not.toContain('linked-sessions-reminder');
    expect(sessionKey('w_fb', 'cli_fb1')).toBe('w_fb/cli_fb1');
    await act(async () => root.unmount());
  });
});
