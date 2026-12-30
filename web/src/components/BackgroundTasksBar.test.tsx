// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { emptyTimeline } from '@nopear/core';
import type { BackgroundTask } from '@nopear/protocol';
import { engine } from '../engine';
import { BackgroundTasksBar } from './BackgroundTasksBar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let el: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  el?.remove();
  el = null;
  vi.restoreAllMocks();
  engine.store.setState({ timelines: {} });
});

describe('BackgroundTasksBar', () => {
  it('renders nothing when no active background tasks exist, and renders inline summary + live log tail + isolated stop when active', async () => {
    const stopSpy = vi.spyOn(engine, 'stopTask').mockResolvedValue();
    const transcriptSpy = vi.spyOn(engine, 'taskTranscript').mockResolvedValue({
      messages: [
        {
          id: 'bg1:0:out',
          sessionId: 's1',
          role: 'assistant',
          ts: '2026-12-31T00:00:00.000Z',
          status: 'complete',
          blocks: [{ type: 'text', text: '```\nframe 120/600\nframe 240/600\n```' }],
        },
      ],
      hasMore: false,
      state: 'running',
    });

    const activeTask: BackgroundTask = {
      id: 'bg1',
      agent: 'bash',
      goal: 'node rec.cjs ../game shots.js',
      state: 'running',
      startedAt: new Date(Date.now() - 12_000).toISOString(),
      activity: { output: 'frame 240/600' },
      transcript: { runId: 'bg1', step: 0 },
    };

    engine.store.setState({
      timelines: { 'w1/s1': { ...emptyTimeline(), tasks: [] } },
    });

    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);

    await act(async () => {
      root!.render(<BackgroundTasksBar workerId="w1" sessionId="s1" />);
    });
    expect(el.querySelector('[data-testid="background-tasks-bar"]')).toBeNull();

    await act(async () => {
      engine.store.setState({
        timelines: { 'w1/s1': { ...emptyTimeline(), tasks: [activeTask] } },
      });
    });

    const bar = el.querySelector('[data-testid="background-tasks-bar"]')!;
    expect(bar).not.toBeNull();
    expect(bar.textContent).toContain('1 个后台任务运行中');
    expect(bar.textContent).toContain('node rec.cjs ../game shots.js');

    // Quick stop on collapsed bar stops ONLY that task without toggling expand
    const quickStop = bar.querySelector('button[aria-label="停止后台任务"]') as HTMLButtonElement;
    expect(quickStop).not.toBeNull();
    await act(async () => {
      quickStop.click();
    });
    expect(stopSpy).toHaveBeenCalledWith('w1', 's1', 'bg1');

    // Click header to expand inline task list and open live log tail
    const headerBtn = bar.querySelector('[role="button"]') as HTMLElement;
    await act(async () => {
      headerBtn.click();
    });
    const row = bar.querySelector('[data-testid="inline-task-row"]')!;
    expect(row).not.toBeNull();
    const logBtn = Array.from(row.querySelectorAll('button')).find((b) => b.textContent === '实时日志')!;
    await act(async () => {
      logBtn.click();
    });
    expect(transcriptSpy).toHaveBeenCalledWith('w1', 's1', { runId: 'bg1', step: 0 });
    const pre = bar.querySelector('[data-testid="inline-task-log"]')!;
    expect(pre.textContent).toContain('frame 240/600');
  });
});
