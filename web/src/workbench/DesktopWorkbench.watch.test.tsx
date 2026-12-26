// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { emptyTimeline } from '@nopear/core';
import type { Session } from '@nopear/protocol';
import { engine, saasClient } from '../engine';
import { sendToActiveOrNewDot } from '../lib/dotStore';
import { DesktopWorkbench } from './DesktopWorkbench';
import { createLeaf, useWorkbench } from './splitTree';

function resetWorkbenchState(): void {
  const leaf = createLeaf();
  useWorkbench.setState({
    groups: [
      {
        id: 'g_main',
        name: 'Group 1',
        root: leaf,
        focusedPaneId: leaf.id,
        lastChatPaneId: leaf.id,
        zoomedPaneId: null,
      },
    ],
    activeGroupId: 'g_main',
    root: leaf,
    focusedPaneId: leaf.id,
    lastChatPaneId: leaf.id,
    zoomedPaneId: null,
    flash: null,
    sessionBrowsers: {},
  });
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.scrollTo = () => {};

const T = '2026-12-26T00:00:00Z';
const makeSession = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  workerId: 'w1',
  kind: 'chat',
  title: `Session ${id}`,
  cwd: '/src/app',
  status: 'idle',
  createdAt: T,
  lastActivityAt: T,
  preview: '',
  pinned: false,
  starred: false,
  archived: false,
  model: 'm1',
  thinking: 'medium',
  promptCount: 0,
  taskCount: 0,
  ...over,
});

describe('DesktopWorkbench SSE session.watch lifecycle', () => {
  let el: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    localStorage.clear();
    resetWorkbenchState();
    vi.spyOn(saasClient(), 'listPreviews').mockResolvedValue({ previews: [], listening: [] });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    if (el) {
      el.remove();
      el = null;
    }
    vi.restoreAllMocks();
    resetWorkbenchState();
    engine.store.setState({ machines: {}, machineConn: {}, sessions: {}, timelines: {}, projects: {} });
  });

  it('watches only visible active pane sessions and never opens SSE streams for background tabs or inactive groups', async () => {
    const activeWatches = new Set<string>();
    const openSpy = vi.spyOn(engine, 'openSession').mockImplementation((w, s) => {
      activeWatches.add(`${w}/${s}`);
    });
    const closeSpy = vi.spyOn(engine, 'closeSession').mockImplementation((w, s) => {
      activeWatches.delete(`${w}/${s}`);
    });

    const sessions: Record<string, Session> = {};
    const timelines: Record<string, ReturnType<typeof emptyTimeline>> = {};
    for (const id of ['s1', 's2', 's3', 's4', 's5']) {
      const s = makeSession(id);
      sessions[id] = s;
      timelines[`w1/${id}`] = { ...emptyTimeline(), session: s, cursor: `c_${id}` };
    }
    engine.store.setState({
      machines: { w1: { workerId: 'w1', label: 'fb', workerPub: '', online: true, lastSeenAt: null, version: '3.2.0' } },
      machineConn: { w1: 'online' },
      sessions: { w1: sessions },
      timelines,
    });

    // Group 1: s1, s2 (background), s3 (active); Group 2: s4, s5 (inactive group)
    const wb = useWorkbench.getState();
    wb.openSession({ workerId: 'w1', sessionId: 's1' }, { newTab: false });
    wb.openSession({ workerId: 'w1', sessionId: 's2' }, { newTab: true });
    wb.openSession({ workerId: 'w1', sessionId: 's3' }, { newTab: true });
    const g1Id = useWorkbench.getState().activeGroupId;
    wb.openSessionInNewGroup({ workerId: 'w1', sessionId: 's4' }, { name: 'Group 2' });
    useWorkbench.getState().openSession({ workerId: 'w1', sessionId: 's5' }, { newTab: true });
    useWorkbench.getState().selectGroup(g1Id);

    const rootRoute = createRootRoute({ component: DesktopWorkbench });
    const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ['/'] }) });
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await router.load();
    });

    // Only Group 1's visible active tab (s3) holds an open session.watch!
    expect([...activeWatches]).toEqual(['w1/s3']);
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Switching to Group 2 closes s3's watch and opens only Group 2's active tab (s5)
    const g2Id = useWorkbench.getState().groups.find((g) => g.id !== g1Id)!.id;
    await act(async () => {
      useWorkbench.getState().selectGroup(g2Id);
    });
    expect(closeSpy).toHaveBeenCalledWith('w1', 's3');
    expect([...activeWatches]).toEqual(['w1/s5']);
  });

  it('sendToActiveOrNewDot dispatches via engine.send without leaking an unclosed openSession ref', async () => {
    const openSpy = vi.spyOn(engine, 'openSession').mockImplementation(() => {});
    const sendSpy = vi.spyOn(engine, 'send').mockResolvedValue(undefined);
    const dot = makeSession('dot_1', { title: '◎ 总控 War Room', isDot: true });
    engine.store.setState({
      machines: { w1: { workerId: 'w1', label: 'fb', workerPub: '', online: true, lastSeenAt: null, version: '3.2.0' } },
      machineConn: { w1: 'online' },
      sessions: { w1: { dot_1: dot } },
    });

    const target = await sendToActiveOrNewDot({ text: '汇报进度' });
    expect(target.id).toBe('dot_1');
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).not.toHaveBeenCalled();
  });
});
