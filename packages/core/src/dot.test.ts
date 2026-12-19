import assert from 'node:assert/strict';
import test from 'node:test';
import type { Card, Session } from '@nopear/protocol';
import {
  acknowledgeAllDotItems,
  acknowledgeDotItem,
  acknowledgeSessionDotItems,
  attachDotLiveRadar,
  autoSnoozeExpiredBubbles,
  buildQuickVoiceDispatchPrompt,
  buildWhatsNextBriefingPrompt,
  childrenOfDot,
  DOT_COMPLETED_BUBBLE_TTL_MS,
  DOT_STARTED_BUBBLE_TTL_MS,
  DOT_URGENT_BUBBLE_TTL_MS,
  DOT_WAR_ROOM_SYSTEM_PROMPT,
  emptyDotInbox,
  enqueueDotNotice,
  formatDotTitle,
  isDotSession,
  listDotSessions,
  loadDotInbox,
  repopSnoozedDotBubbles,
  saveDotInbox,
  snoozeAllPoppedBubbles,
  snoozeDotBubble,
  stripDotLiveRadar,
  summarizeDotCompanionStatus,
} from './dot';

const mkSession = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  workerId: 'w1',
  kind: 'chat',
  title: `Session ${id}`,
  cwd: '/repo',
  status: 'idle',
  createdAt: '2026-12-15T00:00:00Z',
  lastActivityAt: '2026-12-15T00:01:00Z',
  preview: 'all tests passed',
  pinned: false,
  starred: false,
  archived: false,
  model: 'claude-sonnet',
  thinking: 'high',
  promptCount: 0,
  taskCount: 0,
  ...over,
});

test('isDotSession, formatDotTitle, listDotSessions, and childrenOfDot', () => {
  const d1 = mkSession('d1', { isDot: true, title: 'Verno 迭代', lastActivityAt: '2026-12-15T01:00:00Z' });
  const d2 = mkSession('d2', { title: '🎯 MakePlay 增长', pinned: true, lastActivityAt: '2026-12-15T00:30:00Z' });
  const c1 = mkSession('c1', { parentSessionId: 'd1', status: 'running' });
  const normal = mkSession('n1', { title: 'Fix typo' });

  assert.equal(isDotSession(d1), true);
  assert.equal(isDotSession(d2), true);
  assert.equal(isDotSession(normal), false);

  assert.equal(formatDotTitle('Verno 迭代', true), '🎯 Verno 迭代');
  assert.equal(formatDotTitle('🎯 Verno 迭代', false), 'Verno 迭代');

  const dots = listDotSessions([d1, d2, c1, normal]);
  assert.deepEqual(dots.map((s) => s.id), ['d2', 'd1'], 'pinned War Room comes first');
  assert.deepEqual(childrenOfDot(d1, [d1, d2, c1, normal]).map((s) => s.id), ['c1']);
});

test('bubble queue: completed tasks always pop, can be temporarily snoozed without being lost, and persist across restarts', () => {
  let inbox = emptyDotInbox();

  // 0. War Room (Dot) sessions NEVER create notification cards for themselves!
  inbox = enqueueDotNotice(inbox, {
    workerId: 'w1',
    sessionId: 'd_root',
    kind: 'completed',
    title: '🎯 总控 War Room',
    isDot: true,
    now: 500,
  });
  inbox = enqueueDotNotice(inbox, {
    workerId: 'w1',
    sessionId: 'd_title_only',
    kind: 'completed',
    title: '🎯 另一个总控',
    now: 600,
  });
  assert.equal(inbox.items.length, 0, 'War Room self-completions must never create notification cards');

  // 0b. Transient 'started' ("开始执行") bubble pops immediately, auto-fades after 8s without leaving unread debt,
  //     and gets cleanly replaced when the task finishes!
  inbox = enqueueDotNotice(inbox, {
    workerId: 'w1',
    sessionId: 's_transient',
    kind: 'started',
    title: '编译 iOS 模拟器',
    preview: 'Running xcodebuild...',
    now: 700,
  });
  assert.equal(summarizeDotCompanionStatus([], inbox).poppedBubbles.length, 1);
  assert.equal(summarizeDotCompanionStatus([], inbox).inboxCount, 0, 'transient started bubble does not count as unread debt');
  inbox = autoSnoozeExpiredBubbles(inbox, 700 + DOT_STARTED_BUBBLE_TTL_MS + 50);
  assert.equal(summarizeDotCompanionStatus([], inbox).poppedBubbles.length, 0);
  assert.equal(summarizeDotCompanionStatus([], inbox).inboxCount, 0);

  // Reset clean inbox for milestone tests
  inbox = emptyDotInbox();

  // 1. Task starts -> then finishes -> completion bubble pops and removes superseded 'started' card
  inbox = enqueueDotNotice(inbox, {
    workerId: 'w1',
    sessionId: 's1',
    kind: 'started',
    title: '多维表格空状态修复',
    now: 900,
  });
  inbox = enqueueDotNotice(inbox, {
    workerId: 'w1',
    sessionId: 's1',
    kind: 'completed',
    title: '多维表格空状态修复',
    preview: '42 tests passed',
    projectName: 'Verno',
    now: 1000,
  });
  assert.equal(inbox.items.length, 1, 'superseded started card is replaced by completion card');
  assert.equal(inbox.items[0]!.bubbleState, 'popped');

  // 2. Second task hits an approval prompt -> pops on top
  inbox = enqueueDotNotice(inbox, {
    workerId: 'w1',
    sessionId: 's2',
    kind: 'prompt',
    title: '合入 main 确认',
    now: 2000,
  });
  assert.equal(inbox.items.length, 2);

  // 3. By default, completed & urgent status speech bubbles STAY visibly popped (no 10s silent disappearance into "xx 待看"!)
  inbox = autoSnoozeExpiredBubbles(inbox, 1000 + DOT_COMPLETED_BUBBLE_TTL_MS + 60_000);
  assert.equal(summarizeDotCompanionStatus([], inbox).poppedBubbles.length, 2, 'status speech bubbles stay visible until handled or collapsed');

  // 3b. Cross-window localStorage sync (`saveDotInbox` -> `loadDotInbox`) MUST preserve `bubbleState: 'popped'`!
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); },
  };
  saveDotInbox(storage, inbox);
  const syncedAcrossWindow = loadDotInbox(storage);
  assert.equal(
    summarizeDotCompanionStatus([], syncedAcrossWindow).poppedBubbles.length,
    2,
    'cross-window localStorage load must NOT clobber popped speech bubbles into snoozed',
  );

  // 4. User explicitly clicks "收起 (×)" on both speech bubbles -> tucks bubbles with `userSnoozed: true`
  const s1Item = inbox.items.find((x) => x.sessionId === 's1')!;
  const s2Item = inbox.items.find((x) => x.sessionId === 's2')!;
  inbox = snoozeDotBubble(inbox, s1Item.id);
  inbox = snoozeDotBubble(inbox, s2Item.id);
  assert.equal(inbox.items.every((x) => x.bubbleState === 'snoozed' && x.userSnoozed === true), true);

  const summary = summarizeDotCompanionStatus([mkSession('s3', { status: 'running' })], inbox);
  assert.equal(summary.inboxCount, 2);
  assert.equal(summary.snoozedCount, 2);
  assert.equal(summary.urgentInboxCount, 1);
  assert.equal(summary.poppedBubbles.length, 0);
  assert.equal(summary.tone, 'urgent');

  // 5. Persistence round-trip keeps `userSnoozed: true` tucked, and `repopSnoozedDotBubbles` pops them right back out!
  saveDotInbox(storage, inbox);
  const reloaded = loadDotInbox(storage);
  assert.equal(reloaded.items.length, 2);
  assert.equal(summarizeDotCompanionStatus([], reloaded).poppedBubbles.length, 0);
  const repopped = repopSnoozedDotBubbles(reloaded, 9000);
  assert.equal(summarizeDotCompanionStatus([], repopped).poppedBubbles.length, 2);

  // 6. Opening/replying to session s1 marks s1 read while KEEPING s1 in timeline history!
  const afterOpenS1 = acknowledgeSessionDotItems(repopped, 'w1', 's1');
  assert.equal(afterOpenS1.items.length, 2, 'read task event must stay in chronological timeline history');
  assert.equal(afterOpenS1.items.find((x) => x.sessionId === 's1')!.read, true);
  assert.equal(afterOpenS1.items.find((x) => x.sessionId === 's2')!.read, false);
  assert.equal(summarizeDotCompanionStatus([], afterOpenS1).inboxCount, 1);

  const afterAckS2 = acknowledgeDotItem(afterOpenS1, s2Item.id);
  assert.equal(afterAckS2.items.length, 2, 'all task events remain in War Room chronological timeline');
  assert.equal(summarizeDotCompanionStatus([], afterAckS2).inboxCount, 0);

  // Explicit TTL override in autoSnoozeExpiredBubbles + snoozeAllPoppedBubbles + acknowledgeAllDotItems
  let multi = enqueueDotNotice(emptyDotInbox(), { workerId: 'w1', sessionId: 'a', kind: 'error', title: 'Err', now: 5000 });
  multi = autoSnoozeExpiredBubbles(multi, 5000 + DOT_URGENT_BUBBLE_TTL_MS + 10, { urgentTtlMs: DOT_URGENT_BUBBLE_TTL_MS });
  assert.equal(multi.items[0]!.bubbleState, 'snoozed');
  multi = enqueueDotNotice(multi, { workerId: 'w1', sessionId: 'b', kind: 'completed', title: 'Done', now: 6000 });
  multi = snoozeAllPoppedBubbles(multi);
  assert.equal(multi.items.every((i) => i.bubbleState === 'snoozed'), true);
  const allRead = acknowledgeAllDotItems(multi);
  assert.equal(allRead.items.length, 2);
  assert.equal(summarizeDotCompanionStatus([], allRead).inboxCount, 0);
});

test('buildWhatsNextBriefingPrompt and buildQuickVoiceDispatchPrompt include actionable live state', () => {
  const sPrompt = mkSession('sp', { title: '发布确认', promptCount: 1, projectId: 'p1' });
  const sRun = mkSession('sr', { title: '重构多维表格', status: 'running', projectId: 'p1' });
  const inbox = enqueueDotNotice(emptyDotInbox(), {
    workerId: 'w1',
    sessionId: 'sd',
    kind: 'completed',
    title: '语音按钮回归测试',
    projectName: 'NoPear',
    now: 1000,
  });
  const card: Card = {
    id: 'c1',
    title: '优化移动端列表虚拟滚动',
    body: '',
    state: 'inbox',
    projectId: 'p1',
    workerId: null,
    sessionId: null,
    order: 1,
    createdAt: '2026-12-15T00:00:00Z',
    updatedAt: '2026-12-15T00:00:00Z',
  };
  const prompt = buildWhatsNextBriefingPrompt({
    allSessions: [sPrompt, sRun],
    inbox,
    cards: [card],
    projects: { p1: { id: 'p1', name: 'Verno', description: '', paths: {}, createdAt: '', updatedAt: '' } },
  });
  assert.match(prompt, /发布确认/);
  assert.match(prompt, /语音按钮回归测试/);
  assert.match(prompt, /优化移动端列表虚拟滚动/);

  const voice = buildQuickVoiceDispatchPrompt('记一下明天把图片限额调到20兆');
  assert.match(voice, /快捷语音闪念/);
  assert.match(voice, /card_create/);

  const sIdleReusable = mkSession('s_forgejo', {
    title: '部署自建 Forgejo Git',
    status: 'idle',
    lastActivityAt: '2026-12-18T12:00:00Z',
  });
  const withRadar = attachDotLiveRadar('你在忙啥？', {
    dotSessionId: 'd1',
    dotWorkerId: 'w1',
    allSessions: [mkSession('d1', { isDot: true }), sPrompt, sRun, sIdleReusable],
    machines: { w1: { label: 'FiberState Dev', online: true } },
    projects: { p1: { id: 'p1', name: 'Verno', description: '', paths: {}, createdAt: '', updatedAt: '' } },
    inbox,
  });
  assert.match(withRadar, /重构多维表格/);
  assert.match(withRadar, /FiberState Dev/);
  assert.match(withRadar, /当前总控所在机器：FiberState Dev \(worker=w1\)/);
  assert.match(withRadar, /最近空闲可复用会话.*部署自建 Forgejo Git/);
  assert.match(withRadar, /session_send/);
  assert.match(withRadar, /session_start/);
  assert.match(DOT_WAR_ROOM_SYSTEM_PROMPT, /session_send/);
  assert.match(DOT_WAR_ROOM_SYSTEM_PROMPT, /session_start/);
  assert.equal(stripDotLiveRadar(withRadar), '你在忙啥？');
});
