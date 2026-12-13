// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import type { Project, Session, WorkerInfo } from '@nopear/protocol';
import { engine } from '../engine';
import { NewSessionPage } from './new-session';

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
  engine.store.setState({ machines: {}, workerInfo: {}, projects: {}, sessions: {} });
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
});
