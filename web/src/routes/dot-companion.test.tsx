// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { emptyDotInbox, enqueueDotNotice } from '@nopear/core';
import { engine } from '../engine';
import { dotStore } from '../lib/dotStore';
import { DotCompanionCore } from './dot-companion';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('DotCompanionCore (Desktop Pet & Snoozable Bubble Queue)', () => {
  let el: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    dotStore.setState({ inbox: emptyDotInbox(), activeDot: null, bubblesPaused: false });
    engine.store.setState({
      token: 'tok_test',
      user: { id: 'u1', email: 'zhaohe@test.local' },
      sessions: {
        w1: {
          d1: {
            id: 'd1',
            workerId: 'w1',
            kind: 'chat',
            isDot: true,
            title: '🎯 Verno War Room',
            cwd: '/repo/listy',
            status: 'idle',
            createdAt: '2026-12-15T00:00:00Z',
            lastActivityAt: '2026-12-15T01:00:00Z',
            preview: 'ready',
            pinned: true,
            starred: false,
            archived: false,
            model: 'claude-sonnet',
            thinking: 'high',
            promptCount: 0,
            taskCount: 0,
          },
          s_done: {
            id: 's_done',
            workerId: 'w1',
            kind: 'chat',
            parentSessionId: 'd1',
            title: '修复多维表格空状态',
            cwd: '/repo/listy',
            status: 'idle',
            createdAt: '2026-12-15T00:10:00Z',
            lastActivityAt: '2026-12-15T01:05:00Z',
            preview: '单测 42/42 全过',
            pinned: false,
            starred: false,
            archived: false,
            model: 'claude-sonnet',
            thinking: 'high',
            promptCount: 0,
            taskCount: 0,
          },
        },
      },
      projects: {},
      cards: {},
      machineConn: { w1: 'online' },
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    el?.remove();
  });

  it('pops completed task bubble, allows snoozing without losing it, and restores in Mini War Room inbox', async () => {
    const seeded = enqueueDotNotice(emptyDotInbox(), {
      workerId: 'w1',
      sessionId: 's_done',
      kind: 'completed',
      title: '修复多维表格空状态',
      preview: '单测 42/42 全过',
      projectName: 'Verno',
      now: Date.now(),
    });
    dotStore.setState({ inbox: seeded });

    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => {
      root.render(<DotCompanionCore standalone />);
    });

    const findButton = (txt: string) =>
      Array.from(el.querySelectorAll('button')).find(
        (b) =>
          b.textContent?.includes(txt) ||
          b.getAttribute('aria-label')?.includes(txt) ||
          b.getAttribute('title')?.includes(txt),
      );

    // 1. Single-line slim speech bubble pill is popped above Dot (full preview/project kept in hover tooltip so bubble stays tiny!)
    const bubbleCard = el.querySelector('[data-testid="dot-speech-bubble-card"]');
    expect(bubbleCard).toBeTruthy();
    expect(el.textContent).toContain('已完成');
    expect(el.textContent).toContain('修复多维表格空状态');
    expect(findButton('查看结果')?.getAttribute('title')).toContain('[Verno]');
    expect(findButton('查看结果')?.getAttribute('title')).toContain('单测 42/42 全过');
    expect(findButton('该干嘛')).toBeTruthy();
    expect(el.textContent).not.toContain('待看');

    // 2. Click "×" (collapse bubble) -> tucks the speech bubble, showing "弹出 1 条状态"; clicking it re-pops the speech bubble!
    const collapseBtn = el.querySelector('button[title*="暂时收起气泡"]') as HTMLButtonElement | null;
    expect(collapseBtn).toBeTruthy();
    await act(async () => {
      collapseBtn?.click();
    });
    expect(el.querySelectorAll('[data-testid="dot-speech-bubble-card"]').length).toBe(0);
    expect(findButton('弹出 1 条状态')).toBeTruthy();

    await act(async () => {
      findButton('弹出 1 条状态')?.click();
    });
    expect(el.querySelectorAll('[data-testid="dot-speech-bubble-card"]').length).toBe(1);
    expect(findButton('查看结果')).toBeTruthy();

    // 3. Click "查看结果" right on the speech bubble -> opens Mini Drawer directly to that session and marks it read!
    const resizeCalls: Array<{ width: number; height: number; focus?: boolean; focusable?: boolean }> = [];
    window.nopearDesktop = {
      isDesktop: true,
      platform: 'darwin',
      openExternal: async () => {},
      updateTraySnapshot: () => {},
      showNativeNotification: () => {},
      windowZoom: () => {},
      localWorker: {
        getState: async () => ({
          status: 'running',
          shortLabel: 'local',
          pid: 1,
          launchdLabel: null,
          localWorkerId: 'w1',
          autoStartEnabled: true,
          preventSleepEnabled: false,
          recentLogs: [],
          errorMessage: null,
        }),
        ensureStarted: async () => ({} as never),
        start: async () => ({} as never),
        stop: async () => ({} as never),
        restart: async () => ({} as never),
        takeoverLaunchd: async () => ({} as never),
        setAutoStart: async () => ({} as never),
        setPreventSleep: async () => ({} as never),
        onStateChange: () => () => {},
      },
      dot: {
        resize: (opts) => resizeCalls.push(opts),
        openInWorkbench: () => {},
        getState: async () => ({ enabled: true, visible: true }),
        setEnabled: async () => ({ enabled: true, visible: true }),
        toggleDrawer: () => {},
        onTrigger: () => () => {},
      },
      onCommand: () => () => {},
    };

    await act(async () => {
      findButton('查看结果')?.click();
    });
    expect(findButton('← 返回总控')).toBeTruthy();
    expect(resizeCalls.at(-1)?.focus).toBe(true);

    // 4. Return to War Room ("← 返回总控"):
    //    - Top unread shortcut ("待看快捷入口") is already cleared
    //    - Milestone task event card STAYS permanently inside the War Room timeline!
    await act(async () => {
      findButton('← 返回总控')?.click();
    });
    expect(el.textContent).not.toContain('待看快捷入口');
    expect(el.querySelectorAll('[data-testid="war-room-task-event"]').length).toBe(1);
    expect(el.textContent).toContain('任务已完成');
    expect(el.textContent).toContain('修复多维表格空状态');

    // 5. While drawer stays open, a new background bubble arriving MUST NOT re-focus/steal focus!
    await act(async () => {
      dotStore.setState({
        inbox: enqueueDotNotice(dotStore.getState().inbox, {
          workerId: 'w1',
          sessionId: 's_other',
          kind: 'completed',
          title: '后台第二单完成',
          now: Date.now() + 2500,
        }),
      });
    });
    expect(resizeCalls.at(-1)?.focus).toBe(false);
    expect(resizeCalls.at(-1)?.focusable).toBe(true);
    expect(el.querySelectorAll('[data-testid="war-room-task-event"]').length).toBe(2);

    // 6. Close drawer while multiple unread bubbles exist -> renders a SINGLE stacked speech bubble deck (never flat-tiled!) with 1/2 pager
    await act(async () => {
      dotStore.setState({
        inbox: enqueueDotNotice(dotStore.getState().inbox, {
          workerId: 'w1',
          sessionId: 's_third',
          kind: 'prompt',
          title: '生产发布确认',
          preview: '是否合并 main 分支？',
          now: Date.now() + 5000,
        }),
      });
    });
    const closeDrawerBtn = el.querySelector('button[title="收起迷你窗"]') as HTMLButtonElement | null;
    await act(async () => {
      closeDrawerBtn?.click();
    });
    expect(el.querySelectorAll('[data-testid="dot-speech-bubble-card"]').length).toBe(1);
    expect(el.querySelector('[data-testid="dot-bubble-deck-layer-1"]')).toBeTruthy();
    expect(el.querySelector('[data-testid="dot-bubble-pager"]')?.textContent).toContain('1/2');
    expect(el.textContent).toContain('生产发布确认');

    const nextBubbleBtn = el.querySelector('button[aria-label="下一条气泡"]') as HTMLButtonElement | null;
    await act(async () => {
      nextBubbleBtn?.click();
    });
    expect(el.querySelector('[data-testid="dot-bubble-pager"]')?.textContent).toContain('2/2');
    expect(el.textContent).toContain('后台第二单完成');
    expect(el.querySelectorAll('[data-testid="dot-speech-bubble-card"]').length).toBe(1);
    delete window.nopearDesktop;
  });

  it('renders prominent Stop button in War Room bottom bar when running and interrupts on click or Escape', async () => {
    const interrupted: Array<{ workerId: string; sessionId: string }> = [];
    const origInterrupt = engine.interrupt.bind(engine);
    engine.interrupt = async (workerId: string, sessionId: string) => {
      interrupted.push({ workerId, sessionId });
    };

    try {
      const cur = engine.store.getState().sessions.w1!.d1!;
      engine.store.setState({
        sessions: {
          ...engine.store.getState().sessions,
          w1: {
            ...engine.store.getState().sessions.w1,
            d1: { ...cur, status: 'running' },
          },
        },
      });

      el = document.createElement('div');
      document.body.appendChild(el);
      root = createRoot(el);
      await act(async () => {
        root.render(<DotCompanionCore standalone={false} />);
      });

      const openBtn = el.querySelector('button[title="展开迷你 War Room"]') as HTMLButtonElement | null;
      await act(async () => {
        openBtn?.click();
      });

      const stopBtn = el.querySelector('[data-testid="war-room-stop-btn"]') as HTMLButtonElement | null;
      expect(stopBtn).toBeTruthy();
      expect(stopBtn?.textContent).toContain('停止');

      await act(async () => {
        stopBtn?.click();
      });
      expect(interrupted).toEqual([{ workerId: 'w1', sessionId: 'd1' }]);

      // Pressing Escape in empty War Room textarea while running also triggers interrupt
      const ta = el.querySelector('textarea') as HTMLTextAreaElement | null;
      expect(ta).toBeTruthy();
      await act(async () => {
        ta?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(interrupted.length).toBe(2);
    } finally {
      engine.interrupt = origInterrupt;
    }
  });
});
