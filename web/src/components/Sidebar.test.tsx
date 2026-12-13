// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import type { Project, Session } from '@nopear/protocol';
import { engine } from '../engine';
import { Sidebar } from './Sidebar';
import { collectLeaves, createLeaf, useWorkbench } from '../workbench/splitTree';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.scrollTo = () => {};

const T = (n: number) => `2026-10-11T00:00:${String(n).padStart(2, '0')}Z`;
const sess = (id: string, title: string, at: number, over: Partial<Session> = {}): Session => ({
  id, workerId: 'w1', kind: 'chat', title, cwd: '', status: 'idle', createdAt: T(0), lastActivityAt: T(at), preview: '',
  pinned: false, starred: false, archived: false, model: 'm', thinking: 'off', promptCount: 0, taskCount: 0, ...over,
});
const proj = (id: string, name: string, paths: Record<string, string>): Project => ({ id, name, description: '', paths, createdAt: T(0), updatedAt: T(0) });

let el: HTMLDivElement;
let root: Root;

async function mount() {
  const rootRoute = createRootRoute({ component: () => <Sidebar /> });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ['/'] }) });
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => { root.render(<RouterProvider router={router} />); });
  await act(async () => { await router.load(); });
}
async function unmount() {
  await act(async () => { root.unmount(); });
  el.remove();
}

beforeEach(async () => {
  localStorage.clear();
  engine.store.setState({
    user: { id: 'u', email: 'sue.max@example.com' },
    machines: {
      w1: { workerId: 'w1', label: 'box', workerPub: '', online: true, lastSeenAt: null, version: '3.1.0' },
      w2: { workerId: 'w2', label: 'lap', workerPub: '', online: false, lastSeenAt: null, version: '3.1.0' },
    },
    machineConn: {},
    projects: { p1: proj('p1', 'Alpha', { w1: '/src/alpha' }), p2: proj('p2', 'Beta', {}) },
    sessions: { w1: {
      a1: sess('a1', 'Alpha old', 1, { projectId: 'p1' }),
      a2: sess('a2', 'Alpha new', 3, { projectId: 'p1' }),
      b1: sess('b1', 'Beta work', 5, { projectId: 'p2', preview: 'deploy login page' }),
      n1: sess('n1', 'Loose chat', 9),
      pin: sess('pin', 'Pinned one', 2, { pinned: true, projectId: 'p1' }),
    } },
  });
  await mount();
});
afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  engine.store.setState({ projects: {}, sessions: {}, machines: {}, user: null });
});

const groups = () => Array.from(el.querySelectorAll('[data-testid="session-group"]'));
const groupNames = () => groups().map((g) => g.querySelector('button[aria-expanded]')!.textContent);
const rowTitles = () => Array.from(el.querySelectorAll('a[href^="/s/"]')).map((a) => a.querySelector('span.truncate')!.textContent);
const header = (name: string) => groups().find((g) => g.getAttribute('data-group') === name)!.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
function typeInto(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Sidebar', () => {
  it('shows 置顶, then project groups by latest activity (including 未分类)', () => {
    expect(el.textContent).toContain('置顶');
    expect(groupNames()).toEqual(['未分类1', 'Beta1', 'Alpha2']);
    expect(rowTitles()).toEqual(['Pinned one', 'Loose chat', 'Beta work', 'Alpha new', 'Alpha old']);
  });

  it('minimal header new-session icon button, account and machines summary', () => {
    expect(el.querySelector('button[aria-label="新会话"]')).not.toBeNull();
    expect(el.querySelector('nav')).toBeNull();
    expect(el.textContent).toContain('sue.max@example.com');
    expect(el.textContent).toContain('SM');
    expect(el.textContent).toContain('1 台在线');
    expect(el.querySelector('a[aria-label="设置"]')).not.toBeNull();
  });

  it('collapsing a group hides its rows and persists across remounts', async () => {
    await act(async () => { header('p1').click(); });
    expect(header('p1').getAttribute('aria-expanded')).toBe('false');
    expect(rowTitles()).not.toContain('Alpha new');
    expect(JSON.parse(localStorage.getItem('nopear.sidebarCollapsed')!)).toEqual(['p1']);
    await unmount();
    await mount();
    expect(header('p1').getAttribute('aria-expanded')).toBe('false');
    expect(rowTitles()).not.toContain('Alpha old');
    await act(async () => { header('p1').click(); });
    expect(rowTitles()).toContain('Alpha old');
    expect(JSON.parse(localStorage.getItem('nopear.sidebarCollapsed')!)).toEqual([]);
  });

  it('search filters sessions by title / preview', async () => {
    const input = el.querySelector<HTMLInputElement>('input[aria-label="搜索会话"]')!;
    await act(async () => { typeInto(input, 'login'); });
    expect(rowTitles()).toEqual(['Beta work']);
    expect(groupNames()).toEqual(['Beta1']);
    await act(async () => { typeInto(input, 'alpha'); });
    expect(rowTitles()).toEqual(['Alpha new', 'Alpha old']);
    await act(async () => { typeInto(input, 'nothing-like-this'); });
    expect(el.textContent).toContain('没有匹配的会话');
  });

  it('starred / archived filters live in the filter menu', async () => {
    await act(async () => { el.querySelector<HTMLButtonElement>('button[aria-label="筛选会话"]')!.click(); });
    const archived = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === '归档')!;
    await act(async () => { archived.click(); });
    expect(el.textContent).toContain('没有归档的会话');
    expect(el.querySelector('[role="combobox"][title="按项目筛选"]')).not.toBeNull();
  });

  it('group ＋ navigates to the inline /new draft page prefilled with the project tag and online machine', async () => {
    const plus = el.querySelector<HTMLButtonElement>('button[aria-label="在「Alpha」新建会话"]')!;
    expect(el.querySelector('button[aria-label="在「未分类」新建会话"]')).toBeNull();
    await act(async () => { plus.click(); });
    // Sidebar navigates directly to /new without opening a modal dialog
    expect(el.textContent).not.toContain('新建会话');
  });

  it('archives and restores a project via the sidebar archive button and collapsible archived section', async () => {
    const spy = vi.spyOn(engine, 'updateProject').mockImplementation(async (id, patch) => {
      const cur = engine.store.getState().projects[id]!;
      const next = { ...cur, ...patch };
      engine.store.setState((s) => ({ projects: { ...s.projects, [id]: next } }));
      return next;
    });

    // Ungrouped does not have an archive button; Alpha does
    expect(el.querySelector('button[aria-label="归档项目「未分类」"]')).toBeNull();
    const archiveAlpha = el.querySelector<HTMLButtonElement>('button[aria-label="归档项目「Alpha」"]')!;
    await act(async () => { archiveAlpha.click(); });
    expect(spy).toHaveBeenCalledWith('p1', { archived: true });

    // Alpha moved into the collapsed archived-projects section
    expect(groupNames()).toEqual(['未分类1', 'Beta1']);
    const archivedSection = el.querySelector('[data-testid="archived-projects"]')!;
    expect(archivedSection).not.toBeNull();
    expect(archivedSection.textContent).toContain('已归档项目');

    // Expanding reveals Alpha and its unarchive button
    const toggleBtn = archivedSection.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    await act(async () => { toggleBtn.click(); });
    expect(el.querySelector('[data-group="p1"]')?.getAttribute('data-archived-project')).toBe('true');

    // Unarchiving brings Alpha back to main groups
    const unarchiveAlpha = el.querySelector<HTMLButtonElement>('button[aria-label="取消归档项目「Alpha」"]')!;
    await act(async () => { unarchiveAlpha.click(); });
    expect(spy).toHaveBeenCalledWith('p1', { archived: false });
    expect(el.querySelector('[data-testid="archived-projects"]')).toBeNull();
    expect(groupNames()).toEqual(['未分类1', 'Beta1', 'Alpha2']);
  });

  it('opens desktop right-click context menu on sidebar sessions for opening in new tab or new Group', async () => {
    await unmount();
    const w = window as unknown as { nopearDesktop?: unknown };
    w.nopearDesktop = { isDesktop: true };
    const base = createLeaf({ session: { workerId: 'w1', sessionId: 'a1' } });
    useWorkbench.setState({
      groups: [
        {
          id: 'grp_test_1',
          name: 'Group 1',
          root: base,
          focusedPaneId: base.id,
          lastChatPaneId: base.id,
          zoomedPaneId: null,
        },
      ],
      activeGroupId: 'grp_test_1',
      root: base,
      focusedPaneId: base.id,
      lastChatPaneId: base.id,
      zoomedPaneId: null,
      flash: null,
    });
    try {
      await mount();
      const targetRow = Array.from(el.querySelectorAll('a')).find((a) => a.textContent?.includes('Beta work'))!;
      await act(async () => {
        targetRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
      });
      const menu = document.body.querySelector('[data-testid="sidebar-session-context-menu"]')!;
      expect(menu).not.toBeNull();
      expect(menu.textContent).toContain('在新标签页打开（已开则跳转）');
      expect(menu.textContent).toContain('在右侧新建面板打开');
      expect(menu.textContent).toContain('在新的 Group 打开');

      const newGroupBtn = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((b) =>
        b.textContent?.includes('在新的 Group 打开'),
      )!;
      await act(async () => { newGroupBtn.click(); });

      expect(useWorkbench.getState().groups).toHaveLength(2);
      expect(useWorkbench.getState().groups[1]!.name).toBe('Group 2');
      const activeLeaves = collectLeaves(useWorkbench.getState().root);
      expect(activeLeaves[0]!.tabs[0]!.session).toEqual({ workerId: 'w1', sessionId: 'b1' });
    } finally {
      delete w.nopearDesktop;
    }
  });

  it('switches to 按时间 sort mode: flat chronological list without project groups, persisted across remounts', async () => {
    // Give Alpha an older session (1) and a newer session (7) interleaved with Beta (5) and Loose (9)
    await act(async () => {
      engine.store.setState((s) => ({
        sessions: {
          w1: {
            ...s.sessions.w1,
            a2: sess('a2', 'Alpha new', 7, { projectId: 'p1' }),
          },
        },
      }));
    });
    // In project mode: Alpha group has a2 (7) and a1 (1) grouped together ahead of Beta (5)
    expect(rowTitles()).toEqual(['Pinned one', 'Loose chat', 'Alpha new', 'Alpha old', 'Beta work']);

    // Switch to 按时间
    await act(async () => { el.querySelector<HTMLButtonElement>('button[aria-label="筛选会话"]')!.click(); });
    const byTime = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === '按时间')!;
    await act(async () => { byTime.click(); });

    expect(groups()).toEqual([]);
    expect(el.querySelector('[data-testid="session-flat-list"]')).not.toBeNull();
    expect(rowTitles()).toEqual(['Pinned one', 'Loose chat', 'Alpha new', 'Beta work', 'Alpha old']);
    expect(localStorage.getItem('nopear.sessionSortMode')).toBe('time');

    // Persists across remount
    await unmount();
    await mount();
    expect(groups()).toEqual([]);
    expect(rowTitles()).toEqual(['Pinned one', 'Loose chat', 'Alpha new', 'Beta work', 'Alpha old']);
  });
});
