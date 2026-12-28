// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import type { Session } from '@nopear/protocol';
import { engine } from '../engine';
import { SessionList, type SessionDensity, type SessionSortMode } from './SessionList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.scrollTo = () => {};

const T = '2026-10-11T00:00:00Z';
const sess = (id: string, title: string, over: Partial<Session>): Session => ({
  id, workerId: 'w1', kind: 'chat', title, cwd: '', status: 'idle', createdAt: T, lastActivityAt: T, preview: '',
  pinned: false, starred: false, archived: false, model: 'm', thinking: 'off', promptCount: 0, taskCount: 0, ...over,
});

let el: HTMLDivElement;
let root: Root;

async function mount(density: SessionDensity, sortMode: SessionSortMode = 'project', showAgentBadge = false) {
  const rootRoute = createRootRoute({
    component: () => <SessionList filter="all" density={density} sortMode={sortMode} showAgentBadge={showAgentBadge} />,
  });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ['/'] }) });
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => { root.render(<RouterProvider router={router} />); });
  await act(async () => { await router.load(); });
}

beforeEach(() => {
  engine.store.setState({
    machines: {
      w1: { workerId: 'w1', label: 'Mac Studio', workerPub: '', online: true, lastSeenAt: null, version: '3.2.0' },
      w2: { workerId: 'w2', label: 'FiberState Dev', workerPub: '', online: true, lastSeenAt: null, version: '3.2.0' },
    },
    projects: { p_1: { id: 'p_1', name: 'Proj One', description: '', paths: {}, createdAt: T, updatedAt: T } },
    sessions: {
      w1: {
        a: sess('a', 'Tagged', { projectId: 'p_1', runtime: 'claude', preview: '已完成移动端优化和单元测试' }),
        b: sess('b', 'Untagged', { runtime: 'agy', status: 'running', preview: '正在排查构建问题' }),
      },
    },
  });
});

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  if (el) el.remove();
  engine.store.setState({ projects: {}, sessions: {}, machines: {} });
});

const row = (title: string) => Array.from(el.querySelectorAll('a')).find((a) => a.textContent?.includes(title))!;

describe('SessionList compact vs detailed views & slim status bar', () => {
  it('hides CC/AGY agent badges by default and uses slim left vertical bar only when active/running', async () => {
    await mount('compact');
    const idleRow = row('Tagged');
    expect(idleRow.textContent).not.toContain('CC');
    expect(idleRow.textContent).toContain('Tagged');
    expect(idleRow.textContent).not.toContain('Mac Studio');
    expect(idleRow.querySelector('[data-testid="session-detail-line"]')).toBeNull();
    expect(idleRow.querySelector('[data-testid="session-status-bar"]')).toBeNull();

    const runningRow = row('Untagged');
    expect(runningRow.textContent).not.toContain('AGY');
    const bar = runningRow.querySelector<HTMLElement>('[data-testid="session-status-bar"]');
    expect(bar).not.toBeNull();
    expect(bar!.dataset.activity).toBe('running');
    expect(bar!.className).toContain('bg-emerald-500');
  });

  it('shows CC/AGY agent badges when showAgentBadge is enabled', async () => {
    await mount('compact', 'project', true);
    expect(row('Tagged').textContent).toContain('CC');
    expect(row('Untagged').textContent).toContain('AGY');
  });

  it('detailed view renders machine label and truncated preview on the second line', async () => {
    await mount('detailed');
    const r = row('Tagged');
    const detail = r.querySelector('[data-testid="session-detail-line"]')!;
    expect(detail).not.toBeNull();
    expect(detail.textContent).toContain('Mac Studio');
    expect(detail.textContent).toContain('已完成移动端优化和单元测试');
  });

  it('time sort mode renders flat list without project groups and shows project name in detailed line', async () => {
    await mount('detailed', 'time');
    expect(el.querySelectorAll('[data-testid="session-group"]')).toHaveLength(0);
    expect(el.querySelector('[data-testid="session-flat-list"]')).not.toBeNull();
    const detail = row('Tagged').querySelector('[data-testid="session-detail-line"]')!;
    expect(detail.textContent).toContain('Proj One');
    expect(detail.textContent).toContain('Mac Studio');
  });

  it('group sort mode aggregates open tabs by desktop Workbench Groups and puts closed sessions in 未打开', async () => {
    const prevDesktop = window.nopearDesktop;
    window.nopearDesktop = { isDesktop: true, platform: 'darwin' } as unknown as typeof window.nopearDesktop;
    const { createLeaf, useWorkbench } = await import('../workbench/splitTree');
    const techLeaf = createLeaf({ session: { workerId: 'w1', sessionId: 'a' } });
    const opsLeaf = createLeaf();
    useWorkbench.setState({
      groups: [
        { id: 'g_tech', name: '技术', root: techLeaf, focusedPaneId: techLeaf.id, lastChatPaneId: techLeaf.id, zoomedPaneId: null },
        { id: 'g_ops', name: '运营', root: opsLeaf, focusedPaneId: opsLeaf.id, lastChatPaneId: opsLeaf.id, zoomedPaneId: null },
      ],
      activeGroupId: 'g_tech',
      root: techLeaf,
      focusedPaneId: techLeaf.id,
      lastChatPaneId: techLeaf.id,
      zoomedPaneId: null,
    });

    try {
      await mount('detailed', 'group');
      const wbSections = Array.from(el.querySelectorAll('[data-testid="workbench-session-group"]'));
      expect(wbSections).toHaveLength(2);
      expect(wbSections[0]!.textContent).toContain('技术');
      expect(wbSections[0]!.textContent).toContain('Tagged');
      expect(wbSections[1]!.textContent).toContain('运营');

      const unopened = el.querySelector('[data-testid="workbench-unopened-group"]')!;
      expect(unopened).not.toBeNull();
      expect(unopened.textContent).toContain('未打开');
      expect(unopened.textContent).toContain('Untagged');
    } finally {
      window.nopearDesktop = prevDesktop;
    }
  });
});
