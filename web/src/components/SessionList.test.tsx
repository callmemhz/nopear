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

async function mount(density: SessionDensity, sortMode: SessionSortMode = 'project') {
  const rootRoute = createRootRoute({ component: () => <SessionList filter="all" density={density} sortMode={sortMode} /> });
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
        b: sess('b', 'Untagged', { runtime: 'agy', preview: '正在排查构建问题' }),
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

describe('SessionList compact vs detailed views', () => {
  it('compact view shows only agent badge, title and time without machine label or second line', async () => {
    await mount('compact');
    const r = row('Tagged');
    expect(r.textContent).toContain('CC');
    expect(r.textContent).toContain('Tagged');
    expect(r.textContent).not.toContain('Mac Studio');
    expect(r.querySelector('[data-testid="session-detail-line"]')).toBeNull();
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
});
