import { describe, expect, it } from 'vitest';
import type { Project, RuntimeInfo, Session, WorkerInfo } from '@nopear/protocol';
import {
  buildSessionUrl, clampThinkingForRuntime, groupSessions, latestSession, loadCollapsed, matchesSearch, parseCollapsed,
  pickInheritedSessionDefaults, pickProjectSessionDefaults, pickProjectTarget, saveCollapsed, serializeCollapsed, toggleCollapsed, UNGROUPED,
} from './sessionGroups';

const T = (n: number) => `2026-10-11T00:00:${String(n).padStart(2, '0')}Z`;
const sess = (id: string, at: number, over: Partial<Session> = {}): Session => ({
  id, workerId: 'w1', kind: 'chat', title: id, cwd: '', status: 'idle', createdAt: T(0), lastActivityAt: T(at), preview: '',
  pinned: false, starred: false, archived: false, model: 'm', thinking: 'off', promptCount: 0, taskCount: 0, ...over,
});
const proj = (id: string, name: string, paths: Record<string, string> = {}): Project =>
  ({ id, name, description: '', paths, createdAt: T(0), updatedAt: T(0) });
const projects = { p1: proj('p1', 'Alpha'), p2: proj('p2', 'Beta') };
const ids = (l: Session[]) => l.map((s) => s.id);

describe('groupSessions', () => {
  const list = [
    sess('a1', 1, { projectId: 'p1' }),
    sess('b1', 5, { projectId: 'p2' }),
    sess('a2', 3, { projectId: 'p1' }),
    sess('n1', 9),
    sess('stale', 2, { projectId: 'gone' }),
    sess('pin', 4, { projectId: 'p1', pinned: true }),
    sess('arch', 8, { projectId: 'p1', archived: true }),
  ];
  it('groups by project, most recently active first (including 未分类), sessions newest first; pinned apart', () => {
    const r = groupSessions(list, projects, { filter: 'all', project: '', query: '' });
    expect(ids(r.pinned)).toEqual(['pin']);
    expect(r.groups.map((g) => [g.id, g.name, ids(g.sessions)])).toEqual([
      [UNGROUPED, '未分类', ['n1', 'stale']],
      ['p2', 'Beta', ['b1']],
      ['p1', 'Alpha', ['a2', 'a1']],
    ]);
  });
  it('starred / archived filters (archived: no pinned section)', () => {
    const starred = groupSessions([...list, sess('s', 1, { starred: true })], projects, { filter: 'starred', project: '', query: '' });
    expect(starred.groups.flatMap((g) => ids(g.sessions))).toEqual(['s']);
    const archived = groupSessions([...list, sess('ap', 1, { archived: true, pinned: true })], projects, { filter: 'archived', project: '', query: '' });
    expect(archived.pinned).toEqual([]);
    expect(archived.groups.map((g) => [g.id, ids(g.sessions)])).toEqual([['p1', ['arch']], [UNGROUPED, ['ap']]]);
  });
  it('project filter', () => {
    expect(groupSessions(list, projects, { filter: 'all', project: 'p1', query: '' }).groups.map((g) => g.id)).toEqual(['p1']);
    expect(groupSessions(list, projects, { filter: 'all', project: UNGROUPED, query: '' }).groups.flatMap((g) => ids(g.sessions))).toEqual(['n1']);
  });
  it('search filters by title / preview, case-insensitive, also inside pinned', () => {
    const l = [sess('x', 1, { title: 'Fix Login bug' }), sess('y', 2, { preview: 'deploy the login page', pinned: true }), sess('z', 3, { title: 'other' })];
    const r = groupSessions(l, projects, { filter: 'all', project: '', query: '  LOGIN ' });
    expect(ids(r.pinned)).toEqual(['y']);
    expect(r.groups.flatMap((g) => ids(g.sessions))).toEqual(['x']);
  });
  it('matchesSearch', () => {
    expect(matchesSearch(sess('q', 1, { title: '', preview: '' }), '')).toBe(true);
    expect(matchesSearch(sess('q', 1, { title: '迁移数据' }), '迁移')).toBe(true);
    expect(matchesSearch(sess('q', 1, { title: 'abc' }), 'zzz')).toBe(false);
  });
});

describe('collapsed persistence', () => {
  it('round-trips through storage and tolerates garbage', () => {
    const m = new Map<string, string>();
    const st = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
    expect(loadCollapsed(st, 'k')).toEqual(new Set());
    saveCollapsed(st, 'k', new Set(['p1', UNGROUPED]));
    expect(loadCollapsed(st, 'k')).toEqual(new Set(['p1', UNGROUPED]));
    m.set('k', '{not json');
    expect(loadCollapsed(st, 'k')).toEqual(new Set());
    m.set('k', '{"a":1}');
    expect(loadCollapsed(st, 'k')).toEqual(new Set());
  });
});

describe('pickProjectTarget', () => {
  const p = proj('p1', 'Alpha', { w1: '/src/a', w2: '/home/b' });
  const online = new Set(['w1', 'w2']);
  it('prefers the current session machine, then the group\'s latest machine, then any online machine with a path', () => {
    expect(pickProjectTarget(p, { current: 'w2', recent: ['w1'], online })).toEqual({ workerId: 'w2', cwd: '/home/b' });
    expect(pickProjectTarget(p, { current: 'w9', recent: ['w1'], online })).toEqual({ workerId: 'w1', cwd: '/src/a' });
    expect(pickProjectTarget(p, { recent: [], online: new Set(['w2']) })).toEqual({ workerId: 'w2', cwd: '/home/b' });
    expect(pickProjectTarget(p, { current: 'w1', recent: [], online: new Set(['w2']) })).toEqual({ workerId: 'w2', cwd: '/home/b' });
  });
  it('no online machine with a path → no target', () => {
    expect(pickProjectTarget(p, { recent: [], online: new Set(['w3']) })).toEqual({});
  });
});

describe('parse / serialize / toggle collapsed', () => {
  it('round-trips and tolerates null / garbage', () => {
    expect(parseCollapsed(null)).toEqual(new Set());
    expect(parseCollapsed(undefined)).toEqual(new Set());
    expect(parseCollapsed('nope')).toEqual(new Set());
    expect(parseCollapsed('[1,"a",null,"b"]')).toEqual(new Set(['a', 'b']));
    expect(parseCollapsed(serializeCollapsed(new Set(['p1', UNGROUPED])))).toEqual(new Set(['p1', UNGROUPED]));
  });
  it('toggle returns a new set and leaves the input untouched', () => {
    const a = new Set(['p1']);
    const b = toggleCollapsed(a, 'p2');
    expect(b).toEqual(new Set(['p1', 'p2']));
    expect(a).toEqual(new Set(['p1']));
    expect(toggleCollapsed(b, 'p1')).toEqual(new Set(['p2']));
  });
});

describe('latestSession', () => {
  it('picks the newest non-archived session', () => {
    expect(latestSession([])).toBeNull();
    const l = [sess('a', 3), sess('b', 7, { archived: true }), sess('c', 5), sess('d', 1)];
    expect(latestSession(l)?.id).toBe('c');
    expect(latestSession([sess('x', 1, { archived: true })])).toBeNull();
  });
});

describe('groupSessions archived projects', () => {
  it('splits archived projects into archivedGroups (including empty ones on default view) and keeps them visible on direct project filter', () => {
    const projs: Record<string, Project> = {
      p1: proj('p1', 'Active'),
      p2: { ...proj('p2', 'Old'), archived: true },
      p3: { ...proj('p3', 'EmptyOld'), archived: true, updatedAt: T(9) },
    };
    const list = [
      sess('s1', 5, { projectId: 'p1' }),
      sess('s2', 6, { projectId: 'p2', title: 'legacy fix' }),
    ];
    const r = groupSessions(list, projs, { filter: 'all', project: '', query: '' });
    expect(r.groups.map((g) => g.id)).toEqual(['p1']);
    expect(r.archivedGroups.map((g) => [g.id, g.sessions.length])).toEqual([['p3', 0], ['p2', 1]]);

    // Searching only includes archived projects with matching sessions
    const rs = groupSessions(list, projs, { filter: 'all', project: '', query: 'legacy' });
    expect(rs.groups).toEqual([]);
    expect(rs.archivedGroups.map((g) => g.id)).toEqual(['p2']);

    // Explicitly filtering by an archived project shows it in main groups
    const rp = groupSessions(list, projs, { filter: 'all', project: 'p2', query: '' });
    expect(rp.groups.map((g) => g.id)).toEqual(['p2']);
    expect(rp.archivedGroups).toEqual([]);
  });
});

describe('pickProjectSessionDefaults', () => {
  const runtimes: RuntimeInfo[] = [
    { id: 'pi', name: 'Pi', available: true, defaultModel: 'pi/default', models: [{ id: 'pi/default', name: 'Pi Default', reasoning: true }] },
    {
      id: 'claude', name: 'Claude Code', available: true, defaultModel: 'claude-sonnet-4-6',
      models: [
        { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', reasoning: true },
        { id: 'claude-opus-4-6', name: 'Opus 4.6', reasoning: true },
      ],
    },
    {
      id: 'codex', name: 'Codex', available: false, defaultModel: 'gpt-5',
      models: [{ id: 'gpt-5', name: 'GPT-5', reasoning: true }],
    },
  ];

  it('returns the most recent non-archived session defaults for the project', () => {
    const list = [
      sess('a1', 2, { projectId: 'p1', runtime: 'claude', model: 'claude-sonnet-4-6', thinking: 'medium' }),
      sess('a2', 5, { projectId: 'p1', runtime: 'claude', model: 'claude-opus-4-6', thinking: 'max', approvalMode: 'autoEdits' }),
      sess('a3', 9, { projectId: 'p1', runtime: 'pi', model: 'pi/default', thinking: 'off', archived: true }),
      sess('b1', 8, { projectId: 'p2', runtime: 'pi', model: 'pi/default', thinking: 'low' }),
    ];
    expect(pickProjectSessionDefaults(list, 'p1', { workerId: 'w1', runtimes })).toEqual({
      runtime: 'claude',
      model: 'claude-opus-4-6',
      thinking: 'max',
      approvalMode: 'autoEdits',
    });
  });

  it('prefers sessions on the target workerId, and skips unavailable runtimes', () => {
    const list = [
      sess('w2-new', 10, { workerId: 'w2', projectId: 'p1', runtime: 'claude', model: 'claude-opus-4-6', thinking: 'max' }),
      sess('w1-unavail', 9, { workerId: 'w1', projectId: 'p1', runtime: 'codex', model: 'gpt-5', thinking: 'high' }),
      sess('w1-ok', 4, { workerId: 'w1', projectId: 'p1', runtime: 'claude', model: 'claude-sonnet-4-6', thinking: 'low' }),
    ];
    expect(pickProjectSessionDefaults(list, 'p1', { workerId: 'w1', runtimes })).toEqual({
      runtime: 'claude',
      model: 'claude-sonnet-4-6',
      thinking: 'low',
    });
  });

  it('falls back to runtime defaultModel if previous model is missing and clamps unsupported thinking', () => {
    const list = [
      sess('a1', 5, { projectId: 'p1', runtime: 'claude', model: 'claude-removed-model', thinking: 'off' }),
    ];
    expect(pickProjectSessionDefaults(list, 'p1', { workerId: 'w1', runtimes })).toEqual({
      runtime: 'claude',
      model: 'claude-sonnet-4-6',
      thinking: 'high',
    });
    expect(clampThinkingForRuntime('claude', 'off')).toBe('high');
    expect(clampThinkingForRuntime('pi', 'off')).toBe('off');
  });

  it('returns null when project has no sessions or no available runtime', () => {
    expect(pickProjectSessionDefaults([], 'p1', { workerId: 'w1', runtimes })).toBeNull();
    expect(pickProjectSessionDefaults([sess('a1', 5, { projectId: 'p1', runtime: 'codex', model: 'gpt-5' })], 'p1', { workerId: 'w1', runtimes })).toBeNull();
  });
});

describe('buildSessionUrl', () => {
  it('uses explicit saasUrl in desktop (nopear-app://) and mobile environments', () => {
    expect(
      buildSessionUrl({
        saasUrl: 'https://nopear.dev/',
        windowOrigin: 'nopear-app://app',
        workerId: 'w_abc',
        sessionId: '38e89948-e836',
      }),
    ).toBe('https://nopear.dev/s/w_abc/38e89948-e836');
  });

  it('falls back to windowOrigin when web uses relative same-origin saasUrl', () => {
    expect(
      buildSessionUrl({
        saasUrl: '',
        windowOrigin: 'https://chat.example.com',
        workerId: 'w_1',
        sessionId: 's/2',
      }),
    ).toBe('https://chat.example.com/s/w_1/s%2F2');
  });
});

describe('pickInheritedSessionDefaults', () => {
  const mkWorkerInfo = (workerId: string, defaultCwd: string): WorkerInfo => ({
    workerId,
    label: workerId,
    version: '3.2.0',
    defaultCwd,
    defaultModel: 'pi/default',
    defaultThinking: 'medium',
    models: [{ id: 'pi/default', name: 'Pi Default', reasoning: true }],
    runtimes: [
      { id: 'pi', name: 'NoPear', available: true, defaultModel: 'pi/default', models: [{ id: 'pi/default', name: 'Pi Default', reasoning: true }] },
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
        id: 'agy',
        name: 'Antigravity',
        available: true,
        defaultModel: 'gemini-4-flash',
        models: [
          { id: 'gemini-4-flash', name: 'Gemini 4 Flash', reasoning: true },
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoning: true },
        ],
      },
    ],
  });

  const workerInfos = {
    w_mac: mkWorkerInfo('w_mac', '/Users/dev'),
    w_remote: mkWorkerInfo('w_remote', '/home/dev'),
  };

  it('inherits machine, project, cwd, runtime, model, thinking, and approvalMode from the current Group last config', () => {
    const group1Sessions = [
      sess('g1_s1', 10, {
        workerId: 'w_remote',
        projectId: 'p1',
        cwd: '/home/dev/jam',
        runtime: 'agy',
        model: 'gemini-4-neon',
        thinking: 'high',
        approvalMode: 'autoEdits',
      }),
    ];
    const allSessions = [
      ...group1Sessions,
      // Even though another Group has a newer session on w_mac, Group 1 inherits Group 1's own config!
      sess('g2_s1', 25, {
        workerId: 'w_mac',
        projectId: 'p2',
        cwd: '/Users/dev/nopear',
        runtime: 'claude',
        model: 'claude-opus-4-6',
        thinking: 'max',
      }),
    ];

    const res = pickInheritedSessionDefaults({
      groupSessions: group1Sessions,
      allSessions,
      onlineWorkerIds: ['w_mac', 'w_remote'],
      workerInfos,
      projects: { p1: proj('p1', 'Jam', { w_remote: '/home/dev/jam' }), p2: proj('p2', 'NoPear', { w_mac: '/Users/dev/nopear' }) },
    });

    expect(res).toEqual({
      workerId: 'w_remote',
      projectId: 'p1',
      cwd: '/home/dev/jam',
      runtime: 'agy',
      model: 'gemini-4-neon',
      thinking: 'high',
      approvalMode: 'autoEdits',
      hasSeed: true,
    });
  });

  it('prefers newer explicit groupSeed (e.g. picker tweaked in an unsubmitted draft in this Group) over older groupSessions', () => {
    const group1Sessions = [
      sess('g1_old', 5, {
        workerId: 'w_mac',
        cwd: '/Users/dev/old',
        runtime: 'pi',
        model: 'pi/default',
        thinking: 'low',
      }),
    ];
    const res = pickInheritedSessionDefaults({
      groupSeed: {
        workerId: 'w_remote',
        projectId: '',
        cwd: '/home/dev/custom-dir',
        runtime: 'claude',
        model: 'claude-opus-4-6',
        thinking: 'max',
        approvalMode: 'plan',
        updatedAt: T(20),
      },
      groupSessions: group1Sessions,
      allSessions: group1Sessions,
      onlineWorkerIds: ['w_mac', 'w_remote'],
      workerInfos,
      projects: {},
    });

    expect(res).toEqual({
      workerId: 'w_remote',
      projectId: '',
      cwd: '/home/dev/custom-dir',
      runtime: 'claude',
      model: 'claude-opus-4-6',
      thinking: 'max',
      approvalMode: 'plan',
      hasSeed: true,
    });
  });
});

import { groupSessionsByWorkbenchGroups } from './sessionGroups';
import { sessionKey } from '@nopear/protocol';

describe('groupSessionsByWorkbenchGroups', () => {
  it('groups open sessions by Workbench Group tab order, nests child linked sessions, and puts closed sessions in unopened/pinned', () => {
    const sTech1 = sess('s_tech_1', 10);
    const sTech2 = sess('s_tech_2', 30);
    const sTechChild = sess('s_tech_child', 35, { parentSessionId: 's_tech_1', parentWorkerId: sTech1.workerId });
    const sOps1 = sess('s_ops_1', 20, { pinned: true });
    const sPinnedClosed = sess('s_pin_closed', 40, { pinned: true });
    const sClosed1 = sess('s_closed_1', 15);
    const sClosed2 = sess('s_closed_2', 25);

    const wbGroups = [
      { id: 'grp_tech', name: '技术', sessionKeys: [sessionKey(sTech1.workerId, sTech1.id), sessionKey(sTech2.workerId, sTech2.id)] },
      { id: 'grp_ops', name: '运营', sessionKeys: [sessionKey(sOps1.workerId, sOps1.id)] },
      { id: 'grp_empty', name: '游戏', sessionKeys: [] },
    ];

    const res = groupSessionsByWorkbenchGroups(
      [sTech1, sTech2, sTechChild, sOps1, sPinnedClosed, sClosed1, sClosed2],
      wbGroups,
      { filter: 'all', project: '', query: '' },
    );

    expect(res.groups.map((g) => [g.name, g.sessions.map((s) => s.id)])).toEqual([
      ['技术', ['s_tech_1', 's_tech_2', 's_tech_child']],
      ['运营', ['s_ops_1']],
      ['游戏', []],
    ]);
    expect(res.pinned.map((s) => s.id)).toEqual(['s_pin_closed']);
    expect(res.unopened.map((s) => s.id)).toEqual(['s_closed_2', 's_closed_1']);

    // When searching, empty Groups are omitted
    const filtered = groupSessionsByWorkbenchGroups(
      [sTech1, sTech2, sOps1, sClosed1],
      wbGroups,
      { filter: 'all', project: '', query: 's_ops_1' },
    );
    expect(filtered.groups.map((g) => g.name)).toEqual(['运营']);
    expect(filtered.unopened).toHaveLength(0);
  });
});
