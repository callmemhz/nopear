import { describe, expect, it } from 'vitest';
import type { ProjectActivityEvent, SessionIndexEntry } from '@nopear/protocol';
import { stripLinkedSessionsReminder } from './linkedSessions';
import {
  PROJECT_ACTIVITY_REMINDER_CLOSE,
  PROJECT_ACTIVITY_REMINDER_OPEN,
  buildProjectActivityDigest,
  extractTurnConclusionFallback,
  formatGitCommitActivitySummary,
  pathsOverlap,
  summarizeMemoryDelta,
  summarizeTouchedPaths,
} from './projectActivity';

const NOW = Date.parse('2026-12-31T02:00:00Z');

function makeSession(id: string, patch: Partial<SessionIndexEntry> = {}): SessionIndexEntry {
  return {
    workerId: 'w_fb',
    sessionId: id,
    title: `Session ${id}`,
    preview: '',
    status: 'idle',
    projectId: 'proj_makeplay',
    cwd: '/home/zhaohe/makeplay',
    createdAt: '2026-12-31T01:00:00Z',
    lastActivityAt: '2026-12-31T01:50:00Z',
    ...patch,
  };
}

describe('projectActivity helpers', () => {
  it('summarizes touched file paths into monorepo & top-level module buckets', () => {
    expect(
      summarizeTouchedPaths([
        'packages/protocol/src/index.ts',
        'packages/protocol/src/index.test.ts',
        'apps/studio/src/editor.tsx',
        'web/src/components/Chat.tsx',
        'CLAUDE.md',
        '"services/online-server/main.go"',
        'old/name.ts -> apps/studio/src/new.ts',
      ]),
    ).toEqual(['packages/protocol', 'apps/studio', 'web', 'CLAUDE.md', 'services/online-server']);
  });

  it('computes deterministic memory delta summaries and skips no-op writes', () => {
    expect(summarizeMemoryDelta('hello\n', '  hello  ', 'replace', 'project', 'makeplay')).toBe('');
    expect(summarizeMemoryDelta('', '- 统一使用 X-Makeplay-Auth 鉴权头', 'replace', 'project', 'makeplay')).toContain(
      '项目记忆(makeplay)初始化: - 统一使用 X-Makeplay-Auth 鉴权头',
    );
    expect(
      summarizeMemoryDelta(
        '- 旧规则 A',
        '- 旧规则 A\n- 新增沙盒端口 8790 路由约定',
        'append',
        'project',
        'makeplay',
      ),
    ).toBe('项目记忆(makeplay)新增: - 新增沙盒端口 8790 路由约定');
    expect(
      summarizeMemoryDelta(
        '- 旧规则 A\n- 旧规则 B',
        '- 旧规则 A\n- 新规则 C',
        'replace',
        'global',
      ),
    ).toBe('全局记忆更新 (+1/-1 行): - 新规则 C');
  });

  it('extracts 1-sentence turn conclusion without code blocks', () => {
    const md = [
      '```ts',
      'const secret = 123;',
      '```',
      '## 改动说明',
      '已完成 `online-server` v2 的鉴权头切换并通过单测。接下来你可以决定是否发预发环境。',
    ].join('\n');
    expect(extractTurnConclusionFallback(md)).toBe('已完成 online-server v2 的鉴权头切换并通过单测。');
  });

  it('formats git commit summaries concisely', () => {
    expect(
      formatGitCommitActivitySummary({
        commits: [{ sha: 'a1b2c3d', subject: 'feat(auth): switch to X-Makeplay-Token' }],
        gitBranch: 'feat/auth-v2',
        touchedPaths: ['packages/protocol', 'services/auth'],
      }),
    ).toBe('提交 a1b2c3d (feat/auth-v2) [packages/protocol, services/auth]: feat(auth): switch to X-Makeplay-Token');
  });

  it('detects overlapping cwds while treating separate worktrees as isolated', () => {
    expect(pathsOverlap('/home/zhaohe/makeplay', '/home/zhaohe/makeplay')).toBe(true);
    expect(pathsOverlap('/home/zhaohe/makeplay', '/home/zhaohe/makeplay/apps/studio')).toBe(true);
    expect(pathsOverlap('/home/zhaohe/makeplay', '/home/zhaohe/makeplay-wt-studio')).toBe(false);
  });

  it('strips both <project-activity-reminder> and <linked-sessions-reminder> via stripLinkedSessionsReminder', () => {
    const raw = `${PROJECT_ACTIVITY_REMINDER_OPEN}\nsome delta\n${PROJECT_ACTIVITY_REMINDER_CLOSE}\n\n<linked-sessions-reminder>\ntree\n</linked-sessions-reminder>\n\n继续做推荐系统`;
    expect(stripLinkedSessionsReminder(raw)).toBe('继续做推荐系统');
  });
});

describe('buildProjectActivityDigest cursor & token discipline', () => {
  it('bootstraps active non-family peers, conflict warning, and recent commits on turn 1, then emits 0 tokens when idle', () => {
    const self = makeSession('s_web', { title: 'Web 新首页', cwd: '/home/zhaohe/makeplay/apps/web' });
    const runningOverlap = makeSession('s_proto', {
      title: '协议层重构',
      status: 'running',
      cwd: '/home/zhaohe/makeplay',
      gitBranch: 'feat/proto-v3',
      recap: '正在修改房间握手字段',
    });
    const familyChild = makeSession('s_web_child', {
      title: 'Web 子卡',
      status: 'running',
      cwd: '/home/zhaohe/makeplay-wt-child',
    });

    const events: ProjectActivityEvent[] = [
      {
        seq: 1,
        projectId: 'proj_makeplay',
        kind: 'memory_updated',
        workerId: 'w_fb',
        sessionId: 's_other',
        sessionTitle: '架构整理',
        summary: '项目记忆新增: - Turn 1 不应重复注入记忆事件',
        createdAt: '2026-12-31T01:40:00Z',
      },
      {
        seq: 2,
        projectId: 'proj_makeplay',
        kind: 'git_commit',
        workerId: 'w_fb',
        sessionId: 's_gpu',
        sessionTitle: 'GPU 沙盒',
        gitBranch: 'feat/sandbox',
        touchedPaths: ['services/sandbox'],
        summary: '提交 9f8e7d6 (feat/sandbox) [services/sandbox]: 启用新版沙盒端口鉴权',
        createdAt: '2026-12-31T01:45:00Z',
      },
    ];

    // Turn 1 (bootstrap: lastSeenSeq is undefined)
    const turn1 = buildProjectActivityDigest({
      self: {
        workerId: self.workerId,
        sessionId: self.sessionId,
        projectId: self.projectId,
        cwd: self.cwd,
      },
      projectName: 'makeplay',
      sessions: [self, runningOverlap, familyChild],
      linkedFamilyKeys: new Set(['w_fb/s_web', 'w_fb/s_web_child']),
      events,
      latestSeq: 2,
      nowMs: NOW,
    });

    expect(turn1.nextCursorSeq).toBe(2);
    expect(turn1.reminder).toContain('⚠️ 并行同目录提醒');
    expect(turn1.reminder).toContain('协议层重构');
    expect(turn1.reminder).toContain('GPU 沙盒');
    // Family child already in <linked-sessions-reminder> must NOT be duplicated in peer list
    expect(turn1.reminder).not.toContain('Web 子卡');
    // Turn 1 already gets full Project Memory in systemPromptAppend, so memory_updated event is skipped
    expect(turn1.reminder).not.toContain('Turn 1 不应重复注入');

    // Turn 2 with NO new changes -> strictly 0 tokens ("")!
    const turn2 = buildProjectActivityDigest({
      self: {
        workerId: self.workerId,
        sessionId: self.sessionId,
        projectId: self.projectId,
        cwd: self.cwd,
      },
      projectName: 'makeplay',
      sessions: [self, runningOverlap, familyChild],
      linkedFamilyKeys: new Set(['w_fb/s_web', 'w_fb/s_web_child']),
      events,
      latestSeq: 2,
      lastSeenSeq: turn1.nextCursorSeq,
      lastPeerFingerprints: turn1.nextPeerFingerprints,
      nowMs: NOW + 60_000,
    });

    expect(turn2.reminder).toBe('');
    expect(turn2.nextCursorSeq).toBe(2);

    // Turn 3 after another session updates Project Memory (seq 3) and self commits (seq 4) ->
    // pushes seq 3 memory delta, ignores self's own seq 4, advances cursor to 4!
    const nextEvents: ProjectActivityEvent[] = [
      ...events,
      {
        seq: 3,
        projectId: 'proj_makeplay',
        kind: 'memory_updated',
        workerId: 'w_mac',
        sessionId: 's_arch',
        sessionTitle: '线上发布规范',
        summary: '项目记忆(makeplay)新增: - 所有内部 RPC 必须带 X-Trace-Id',
        createdAt: '2026-12-31T02:02:00Z',
      },
      {
        seq: 4,
        projectId: 'proj_makeplay',
        kind: 'git_commit',
        workerId: self.workerId,
        sessionId: self.sessionId,
        sessionTitle: self.title,
        summary: '提交 1112223: 自己的提交不回显给自己',
        createdAt: '2026-12-31T02:03:00Z',
      },
    ];

    const turn3 = buildProjectActivityDigest({
      self: {
        workerId: self.workerId,
        sessionId: self.sessionId,
        projectId: self.projectId,
        cwd: self.cwd,
      },
      projectName: 'makeplay',
      sessions: [self, runningOverlap, familyChild],
      linkedFamilyKeys: new Set(['w_fb/s_web', 'w_fb/s_web_child']),
      events: nextEvents,
      latestSeq: 4,
      lastSeenSeq: turn2.nextCursorSeq,
      lastPeerFingerprints: turn2.nextPeerFingerprints,
      machineLabels: { w_mac: 'MacBook Pro' },
      nowMs: NOW + 240_000,
    });

    expect(turn3.nextCursorSeq).toBe(4);
    expect(turn3.reminder).toContain('[记忆同步]');
    expect(turn3.reminder).toContain('@MacBook Pro');
    expect(turn3.reminder).toContain('X-Trace-Id');
    expect(turn3.reminder).not.toContain('自己的提交不回显给自己');
  });
});
