// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { engine } from '../engine';
import { RoutinesPage } from './routines';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let el: HTMLDivElement;
let root: Root;

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = Object.getPrototypeOf(input) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('RoutinesPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    engine.store.setState({
      machines: {
        w_fb: {
          workerId: 'w_fb',
          label: 'FiberState Dev',
          workerPub: '',
          online: true,
          lastSeenAt: null,
          version: '3.2.0',
        },
      },
      machineConn: { w_fb: 'online' },
      projects: {},
      routines: {},
      settings: {
        e2e: false,
        autoCompact: { enabled: true, thresholdTokens: 300000, keepRecentTokens: 20000 },
      },
    });
    vi.spyOn(engine, 'refreshRoutines').mockResolvedValue([]);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    if (el) el.remove();
  });

  it('starts from the daily recommendation template, creates a routine, and triggers Run Now', async () => {
    const createdRoutine = {
      id: 'rtn_1',
      name: '搜推每日实验评估与配方迭代',
      prompt: '今天是 {{date}}。拉取过去 24 小时指标…',
      enabled: true,
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      workerId: 'w_fb',
      projectId: null,
      cwd: '/home/zhaohe/makeplay',
      runtime: 'claude' as const,
      model: '',
      thinking: 'medium' as const,
      approvalMode: 'yolo' as const,
      sessionMode: 'spawn_child' as const,
      anchorSessionId: null,
      lastSessionId: null,
      useWorktree: false,
      catchUpOffline: true,
      webhookUrl: 'https://nopear.dev/api/routines/webhook/wh_test',
      nextRunAt: '2026-12-30T01:00:00.000Z',
      lastRunAt: null,
      lastRunStatus: null,
      lastError: null,
      createdAt: '2026-12-29T02:00:00.000Z',
      updatedAt: '2026-12-29T02:00:00.000Z',
    };

    const createSpy = vi.spyOn(engine, 'createRoutine').mockImplementation(async () => {
      engine.store.setState({ routines: { rtn_1: createdRoutine } });
      return createdRoutine;
    });
    const runSpy = vi.spyOn(engine, 'runRoutine').mockResolvedValue({
      routine: { ...createdRoutine, lastRunStatus: 'running', lastSessionId: 'cli_run_1' },
      run: {
        id: 'rrun_1',
        routineId: 'rtn_1',
        trigger: 'manual',
        status: 'running',
        workerId: 'w_fb',
        sessionId: 'cli_run_1',
        sessionTitle: '搜推每日实验评估与配方迭代',
        summary: null,
        error: null,
        triggeredAt: '2026-12-29T02:01:00.000Z',
        startedAt: '2026-12-29T02:01:00.000Z',
        finishedAt: null,
      },
    });

    const rootRoute = createRootRoute({ component: RoutinesPage });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => {
      root.render(<RouterProvider router={router} />);
    });
    await act(async () => {
      await router.load();
    });

    // Click the recommendation daily template card
    const tplBtn = el.querySelector<HTMLButtonElement>('[data-testid="routine-template-rec-daily"]')!;
    expect(tplBtn).not.toBeNull();
    await act(async () => {
      tplBtn.click();
    });

    const nameInput = el.querySelector<HTMLInputElement>('[data-testid="routine-name-input"]')!;
    expect(nameInput.value).toContain('搜推每日实验评估');
    await act(async () => {
      setInputValue(nameInput, '搜推每日实验评估与配方迭代');
    });

    const submitBtn = el.querySelector<HTMLButtonElement>('[data-testid="routine-submit-btn"]')!;
    await act(async () => {
      submitBtn.click();
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy.mock.calls[0]?.[0]?.sessionMode).toBe('spawn_child');
    expect(el.textContent).toContain('每天 09:00');
    expect(el.textContent).toContain('每日派生子卡');

    // Trigger Run Now
    const runBtn = el.querySelector<HTMLButtonElement>('[data-testid="routine-run-now-rtn_1"]')!;
    await act(async () => {
      runBtn.click();
    });
    expect(runSpy).toHaveBeenCalledWith('rtn_1');
  });
});
