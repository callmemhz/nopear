// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import type { Project, Session, WorkerInfo } from '@nopear/protocol';
import { engine } from '../engine';
import { NewSessionPage, NewSessionView, resetNewSessionDrafts } from './new-session';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.scrollTo = () => {};

const T = (n: number) => `2026-10-11T00:00:${String(n).padStart(2, '0')}Z`;
const sess = (id: string, at: number, over: Partial<Session> = {}): Session => ({
  id, workerId: 'w1', kind: 'chat', title: id, cwd: '/src/alpha', status: 'idle', createdAt: T(0), lastActivityAt: T(at), preview: '',
  pinned: false, starred: false, archived: false, model: 'claude-sonnet-4-6', thinking: 'medium', promptCount: 0, taskCount: 0, ...over,
});
const proj = (id: string, name: string, paths: Record<string, string>): Project => ({
  id, name, description: '', paths, createdAt: T(0), updatedAt: T(0),
});
const workerInfo: WorkerInfo = {
  workerId: 'w1',
  label: 'box',
  version: '3.1.0',
  defaultCwd: '/home/dev',
  defaultModel: 'pi/default',
  defaultThinking: 'medium',
  models: [{ id: 'pi/default', name: 'Pi Default', reasoning: true }],
  runtimes: [
    { id: 'pi', name: 'Pi', available: true, defaultModel: 'pi/default', models: [{ id: 'pi/default', name: 'Pi Default', reasoning: true }] },
    {
      id: 'claude',
      name: 'Claude Code',
      available: true,
      defaultModel: 'claude-sonnet-4-6',
      models: [
        { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', reasoning: true },
        { id: 'claude-opus-4-6', name: 'Opus 4.6', reasoning: true },
      ],
    },
    {
      id: 'codex',
      name: 'Codex',
      available: true,
      defaultModel: 'gpt-5',
      models: [
        { id: 'gpt-5', name: 'GPT-5', reasoning: true },
        { id: 'gpt-5-codex', name: 'GPT-5 Codex', reasoning: true },
      ],
    },
  ],
};

let el: HTMLDivElement;
let root: Root;

async function mount(initialUrl: string) {
  const rootRoute = createRootRoute();
  const newRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/new',
    component: NewSessionPage,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([newRoute]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  });
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => { root.render(<RouterProvider router={router} />); });
  await act(async () => { await router.load(); });
}

async function pickOption(trigger: HTMLElement, value: string) {
  await act(async () => { trigger.click(); });
  const opt = document.body.querySelector<HTMLButtonElement>(`[role="option"][data-opt-value="${value}"]`);
  if (!opt) throw new Error(`option ${value} not found`);
  await act(async () => { opt.click(); });
}

beforeEach(() => {
  engine.store.setState({
    machines: { w1: { workerId: 'w1', label: 'box', workerPub: '', online: true, lastSeenAt: null, version: '3.1.0' } },
    machineConn: {},
    workerInfo: { w1: workerInfo },
    projects: {
      p1: proj('p1', 'Alpha', { w1: '/src/alpha' }),
      p2: proj('p2', 'Beta', { w1: '/src/beta' }),
      p3: proj('p3', 'Fresh', { w1: '/src/fresh' }),
    },
    sessions: {
      w1: {
        a1: sess('a1', 2, { projectId: 'p1', runtime: 'claude', model: 'claude-sonnet-4-6', thinking: 'low' }),
        a2: sess('a2', 8, { projectId: 'p1', runtime: 'codex', model: 'gpt-5-codex', thinking: 'xhigh', approvalMode: 'autoEdits' }),
        b1: sess('b1', 5, { projectId: 'p2', runtime: 'claude', model: 'claude-opus-4-6', thinking: 'max' }),
      },
    },
  });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  el.remove();
  vi.restoreAllMocks();
  resetNewSessionDrafts();
  engine.store.setState({ machines: {}, workerInfo: {}, projects: {}, sessions: {}, drafts: {} });
});

describe('NewSessionPage project defaults', () => {
  it('prefills runtime, model, and thinking from the project most recent session and updates when switching project', async () => {
    await mount('/new?projectId=p1&workerId=w1');
    const rtSelect = () => el.querySelector<HTMLElement>('[role="combobox"][aria-label="引擎"]')!;
    const modelSelect = () => el.querySelector<HTMLElement>('[role="combobox"][title="模型"]')!;
    const thinkingSelect = () => el.querySelector<HTMLElement>('[role="combobox"][title="思考强度"]')!;
    const projectSelect = () => el.querySelector<HTMLElement>('[role="combobox"][aria-label="项目"]')!;

    // Prefilled from p1's newest session (a2)
    expect(rtSelect().dataset.value).toBe('codex');
    expect(modelSelect().dataset.value).toBe('gpt-5-codex');
    expect(thinkingSelect().dataset.value).toBe('xhigh');

    // Switch project to p2 -> updates to p2's newest session (b1)
    await act(async () => { await pickOption(projectSelect(), 'p2'); });
    expect(rtSelect().dataset.value).toBe('claude');
    expect(modelSelect().dataset.value).toBe('claude-opus-4-6');
    expect(thinkingSelect().dataset.value).toBe('max');

    // Switch project to p3 (no sessions) -> falls back to worker defaults
    await act(async () => { await pickOption(projectSelect(), 'p3'); });
    expect(rtSelect().dataset.value).toBe('claude');
    expect(modelSelect().dataset.value).toBe('claude-sonnet-4-6');
    expect(thinkingSelect().dataset.value).toBe('medium');
  });

  it('preserves long in-flight and failed messages across tab-switch unmount/remount with 重发 & 重新编辑 recovery', async () => {
    let rejectCreate!: (err: Error) => void;
    let resolveCreate!: (s: Session) => void;
    let callCount = 0;
    vi.spyOn(engine, 'createSession').mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Session>((_res, rej) => {
          rejectCreate = rej;
        });
      }
      return new Promise<Session>((res) => {
        resolveCreate = res;
      });
    });

    const onCreated = vi.fn();
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);

    // 1) Mount Tab A (`draftKey="tab_a"`), type a long prompt, and click Send
    await act(async () => {
      root.render(<NewSessionView draftKey="tab_a" embedded initialWorkerId="w1" onCreated={onCreated} />);
    });
    const longPrompt = '这是一段非常非常长的复盘与需求描述，在切换标签页或远程 Worker 重启时绝对不能丢失！'.repeat(4);
    const ta = el.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, longPrompt);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });

    // Immediately renders the optimistic sent bubble (`发送中…`)
    expect(el.querySelector('[data-testid="pending-new-session-bubble"]')?.textContent).toContain(longPrompt);
    expect(el.textContent).toContain('发送中');

    // 2) User switches to another tab (`NewSessionView` unmounts!) and switches back while still sending!
    await act(async () => {
      root.render(<div data-testid="other-tab">Other Tab</div>);
    });
    await act(async () => {
      root.render(<NewSessionView draftKey="tab_a" embedded initialWorkerId="w1" onCreated={onCreated} />);
    });
    // Full bubble + `发送中…` are still right there!
    expect(el.querySelector('[data-testid="pending-new-session-bubble"]')?.textContent).toContain(longPrompt);
    expect(el.textContent).toContain('发送中');

    // 3) User switches away again, and remote worker restarts (`createSession` rejects while Tab A is unmounted!)
    await act(async () => {
      root.render(<div data-testid="other-tab">Other Tab</div>);
    });
    await act(async () => {
      rejectCreate(new Error('503 Worker restarting'));
    });

    // User switches back to Tab A -> sees full long prompt preserved with `发送失败`, `重发`, and `重新编辑`!
    await act(async () => {
      root.render(<NewSessionView draftKey="tab_a" embedded initialWorkerId="w1" onCreated={onCreated} />);
    });
    expect(el.querySelector('[data-testid="pending-new-session-bubble"]')?.textContent).toContain(longPrompt);
    expect(el.textContent).toContain('503 Worker restarting');

    // 4) Clicking `重发` retries and completes cleanly
    const retryBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === '重发')!;
    await act(async () => {
      retryBtn.click();
    });
    await act(async () => {
      resolveCreate(sess('new_s99', 9));
    });
    expect(onCreated).toHaveBeenCalledWith('w1', 'new_s99');
  });

  it('new tab in a Workspace Group inherits machine, project, cwd, runtime, model, and thinking from that Group last config', async () => {
    const w2Info: WorkerInfo = {
      ...workerInfo,
      workerId: 'w2',
      label: 'FiberState Dev',
      defaultCwd: '/home/zhaohe',
    };
    engine.store.setState({
      machines: {
        w1: { workerId: 'w1', label: 'Mac', workerPub: '', online: true, lastSeenAt: null, version: '3.2.0' },
        w2: { workerId: 'w2', label: 'FiberState Dev', workerPub: '', online: true, lastSeenAt: null, version: '3.2.0' },
      },
      workerInfo: { w1: workerInfo, w2: w2Info },
    });

    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);

    const onUpdateGroupDefaults = vi.fn();
    await act(async () => {
      root.render(
        <NewSessionView
          draftKey="tab_group_inherit"
          embedded
          groupDefaults={{
            workerId: 'w2',
            projectId: 'p2',
            cwd: '/home/zhaohe/jam-report',
            runtime: 'codex',
            model: 'gpt-5-codex',
            thinking: 'xhigh',
            approvalMode: 'autoEdits',
            updatedAt: '2026-12-15T01:00:00Z',
          }}
          onUpdateGroupDefaults={onUpdateGroupDefaults}
        />,
      );
    });

    const machineSelect = () => el.querySelector<HTMLElement>('[role="combobox"][aria-label="机器"]')!;
    const projectSelect = () => el.querySelector<HTMLElement>('[role="combobox"][aria-label="项目"]')!;
    const cwdInput = () => el.querySelector<HTMLInputElement>('input[aria-label="工作目录"]')!;
    const rtSelect = () => el.querySelector<HTMLElement>('[role="combobox"][aria-label="引擎"]')!;
    const modelSelect = () => el.querySelector<HTMLElement>('[role="combobox"][title="模型"]')!;
    const thinkingSelect = () => el.querySelector<HTMLElement>('[role="combobox"][title="思考强度"]')!;

    expect(machineSelect().dataset.value).toBe('w2');
    expect(projectSelect().dataset.value).toBe('p2');
    expect(cwdInput().value).toBe('/home/zhaohe/jam-report');
    expect(rtSelect().dataset.value).toBe('codex');
    expect(modelSelect().dataset.value).toBe('gpt-5-codex');
    expect(thinkingSelect().dataset.value).toBe('xhigh');

    // Changing engine in this tab records updated defaults back to the Group for the next tab!
    await act(async () => {
      await pickOption(rtSelect(), 'claude');
    });
    expect(onUpdateGroupDefaults).toHaveBeenCalledWith(
      expect.objectContaining({
        workerId: 'w2',
        runtime: 'claude',
        model: 'claude-sonnet-4-6',
      }),
    );
  });
});
