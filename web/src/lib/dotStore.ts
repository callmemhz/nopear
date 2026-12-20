import { createStore } from 'zustand/vanilla';
import { useStore } from 'zustand';
import { sessionKey, type Session } from '@nopear/protocol';
import {
  acknowledgeAllDotItems,
  acknowledgeDotItem,
  acknowledgeSessionDotItems,
  attachDotLiveRadar,
  autoSnoozeExpiredBubbles,
  DOT_ACTIVE_KEY,
  DOT_INBOX_STORAGE_KEY,
  enqueueDotNotice,
  formatDotTitle,
  isDotSession,
  listDotSessions,
  loadDotInbox,
  noticeKindToDotKind,
  pickInheritedSessionDefaults,
  repopSnoozedDotBubbles,
  saveDotInbox,
  snoozeAllPoppedBubbles,
  snoozeDotBubble,
  type DotInboxState,
} from '@nopear/core';
import { engine } from '../engine';
import { getDesktopBridge } from './desktop';
import { isChromeExtension } from './extension';

export interface SessionRefKey {
  workerId: string;
  sessionId: string;
}

interface DotUiState {
  inbox: DotInboxState;
  activeDot: SessionRefKey | null;
  bubblesPaused: boolean;
  webFloatingEnabled: boolean;
}

const DOT_WEB_FLOATING_KEY = 'nopear.dot.webFloating';

function loadWebFloatingEnabled(): boolean {
  try {
    const raw = ls()?.getItem(DOT_WEB_FLOATING_KEY);
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
    // Default off inside compact Chrome Extension Side Panel, on for standalone Web tab
    return !isChromeExtension();
  } catch {
    return !isChromeExtension();
  }
}

const ls = (): Storage | undefined => (typeof localStorage === 'undefined' ? undefined : localStorage);

function loadActiveDot(): SessionRefKey | null {
  try {
    const raw = ls()?.getItem(DOT_ACTIVE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as { workerId?: unknown; sessionId?: unknown };
    if (typeof p?.workerId === 'string' && typeof p?.sessionId === 'string' && p.workerId && p.sessionId) {
      return { workerId: p.workerId, sessionId: p.sessionId };
    }
    return null;
  } catch {
    return null;
  }
}

function saveActiveDot(ref: SessionRefKey | null): void {
  try {
    if (!ref) ls()?.removeItem(DOT_ACTIVE_KEY);
    else ls()?.setItem(DOT_ACTIVE_KEY, JSON.stringify(ref));
  } catch {
    /* ignore */
  }
}

export const dotStore = createStore<DotUiState>(() => ({
  inbox: loadDotInbox(ls()),
  activeDot: loadActiveDot(),
  bubblesPaused: false,
  webFloatingEnabled: loadWebFloatingEnabled(),
}));

function latestSharedInbox(): DotInboxState {
  const storage = ls();
  if (!storage) return dotStore.getState().inbox;
  const raw = storage.getItem(DOT_INBOX_STORAGE_KEY);
  return raw ? loadDotInbox(storage) : dotStore.getState().inbox;
}

function commitInbox(next: DotInboxState): void {
  if (next === dotStore.getState().inbox) return;
  dotStore.setState({ inbox: next });
  saveDotInbox(ls(), next);
}

export function setDotBubblesPaused(paused: boolean): void {
  dotStore.setState({ bubblesPaused: paused });
}

export function snoozeBubbleById(id: string): void {
  commitInbox(snoozeDotBubble(latestSharedInbox(), id));
}

export function snoozeAllBubbles(): void {
  commitInbox(snoozeAllPoppedBubbles(latestSharedInbox()));
}

export function repopDotBubbles(): void {
  commitInbox(repopSnoozedDotBubbles(latestSharedInbox()));
}

export function ackDotItemById(id: string): void {
  commitInbox(acknowledgeDotItem(latestSharedInbox(), id));
}

export function ackDotSession(workerId: string, sessionId: string): void {
  commitInbox(acknowledgeSessionDotItems(latestSharedInbox(), workerId, sessionId));
}

export function ackAllDotItems(): void {
  commitInbox(acknowledgeAllDotItems(latestSharedInbox()));
}

export function selectActiveDot(ref: SessionRefKey | null): void {
  dotStore.setState({ activeDot: ref });
  saveActiveDot(ref);
}

export function useDotInbox(): DotInboxState {
  return useStore(dotStore, (s) => s.inbox);
}

export function useActiveDotRef(): SessionRefKey | null {
  return useStore(dotStore, (s) => s.activeDot);
}

export function setWebFloatingDotEnabled(enabled: boolean): void {
  const next = Boolean(enabled);
  dotStore.setState({ webFloatingEnabled: next });
  try {
    ls()?.setItem(DOT_WEB_FLOATING_KEY, next ? '1' : '0');
  } catch {
    /* ignore */
  }
}

export function useWebFloatingDotEnabled(): boolean {
  return useStore(dotStore, (s) => s.webFloatingEnabled);
}

let syncStarted = false;

/**
 * Starts global Dot notice ingestion, auto-snooze countdown (never deleting items!),
 * and cross-window `localStorage` synchronization between main Workbench and floating Desktop Pet.
 */
export function ensureDotInboxSyncStarted(): void {
  if (syncStarted) return;
  syncStarted = true;

  engine.onNotice((n) => {
    if (!n.sessionId) return;
    const st = engine.store.getState();
    const sess = st.sessions[n.workerId]?.[n.sessionId];
    const resolvedTitle = sess?.title || n.title || '未命名会话';
    if ((sess && isDotSession(sess)) || isDotSession({ title: resolvedTitle })) {
      return;
    }
    const projName = sess?.projectId ? st.projects[sess.projectId]?.name : undefined;
    const machineLabel = st.machines[n.workerId]?.label;
    let preview = sess?.preview || '';
    if (n.kind === 'prompt') {
      const tl = st.timelines[sessionKey(n.workerId, n.sessionId)];
      const firstPrompt = tl ? Object.values(tl.prompts)[0] : undefined;
      const question = firstPrompt?.questions[0]?.question;
      if (question) preview = question;
    }
    const next = enqueueDotNotice(latestSharedInbox(), {
      workerId: n.workerId,
      sessionId: n.sessionId,
      kind: noticeKindToDotKind(n.kind),
      title: resolvedTitle,
      isDot: sess?.isDot,
      preview,
      projectName: projName,
      machineLabel,
    });
    commitInbox(next);
  });

  // Track live session transitions ("开始执行" when a session starts running, and auto-clear prompt bubble once answered)
  engine.store.subscribe((state, prevState) => {
    if (state.syncing || state.sessions === prevState.sessions) return;
    let currentInbox = dotStore.getState().inbox;
    let loadedShared = false;
    const getWorkingInbox = () => {
      if (!loadedShared) {
        currentInbox = latestSharedInbox();
        loadedShared = true;
      }
      return currentInbox;
    };

    for (const [workerId, nextById] of Object.entries(state.sessions)) {
      const prevById = prevState.sessions[workerId];
      if (nextById === prevById) continue;
      // Only emit live transitions when `workerInfo[workerId]` was ALREADY loaded before this update
      // (ignores initial `machine.watch` snapshot hydration which sets `workerInfo[workerId]` simultaneously).
      const isLiveMachineUpdate =
        Boolean(state.workerInfo[workerId]) &&
        state.workerInfo[workerId] === prevState.workerInfo[workerId] &&
        state.machineConn[workerId] === 'online';
      if (!isLiveMachineUpdate) continue;

      for (const [sessionId, nextSess] of Object.entries(nextById)) {
        const prevSess = prevById?.[sessionId];
        if (nextSess === prevSess || nextSess.archived || isDotSession(nextSess)) continue;

        // Auto-clear pending 'prompt' speech bubble once the user answers the prompt
        if (prevSess && (prevSess.promptCount || 0) > 0 && (nextSess.promptCount || 0) === 0) {
          currentInbox = acknowledgeSessionDotItems(getWorkingInbox(), workerId, sessionId, 'prompt');
        }

        // Pop a transient "开始执行" speech bubble when a task newly kicks off
        const startedRunning =
          nextSess.status === 'running' && (!prevSess || prevSess.status !== 'running');
        if (startedRunning) {
          const projName = nextSess.projectId ? state.projects[nextSess.projectId]?.name : undefined;
          const machineLabel = state.machines[workerId]?.label;
          currentInbox = enqueueDotNotice(getWorkingInbox(), {
            workerId,
            sessionId,
            kind: 'started',
            title: nextSess.title || '未命名会话',
            isDot: nextSess.isDot,
            preview: nextSess.preview || '',
            projectName: projName,
            machineLabel,
          });
        }
      }
    }

    if (loadedShared) {
      commitInbox(currentInbox);
    }
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (ev) => {
      if (ev.key === DOT_INBOX_STORAGE_KEY) {
        dotStore.setState({ inbox: loadDotInbox(ls()) });
      } else if (ev.key === DOT_ACTIVE_KEY) {
        dotStore.setState({ activeDot: loadActiveDot() });
      } else if (ev.key === DOT_WEB_FLOATING_KEY) {
        dotStore.setState({ webFloatingEnabled: loadWebFloatingEnabled() });
      }
    });

    window.setInterval(() => {
      const { inbox, bubblesPaused } = dotStore.getState();
      if (bubblesPaused) return;
      if (!inbox.items.some((i) => i.bubbleState === 'popped' && i.kind === 'started')) return;
      const next = autoSnoozeExpiredBubbles(inbox, Date.now());
      if (next !== inbox) {
        commitInbox(next);
      }
    }, 1000);
  }
}

/**
 * Resolves the currently selected War Room (Dot) session, or creates a new persistent War Room
 * on the preferred online machine when sending the first prompt/voice memo.
 */
export async function sendToActiveOrNewDot(opts: {
  text: string;
  preferredProjectId?: string;
  preferredWorkerId?: string;
  warRoomTitle?: string;
}): Promise<Session> {
  const st = engine.store.getState();
  const allSessions = Object.values(st.sessions).flatMap((m) => Object.values(m));
  const dots = listDotSessions(allSessions);
  const curRef = dotStore.getState().activeDot;

  let targetDot: Session | undefined;
  if (!opts.preferredProjectId && !opts.preferredWorkerId && !opts.warRoomTitle) {
    if (curRef) {
      const found = st.sessions[curRef.workerId]?.[curRef.sessionId];
      if (found && !found.archived) targetDot = found;
    }
    if (!targetDot && dots.length > 0) {
      targetDot = dots[0];
    }
  }

  if (targetDot) {
    selectActiveDot({ workerId: targetDot.workerId, sessionId: targetDot.id });
    engine.openSession(targetDot.workerId, targetDot.id);
    const enriched = attachDotLiveRadar(opts.text, {
      dotSessionId: targetDot.id,
      dotWorkerId: targetDot.workerId,
      allSessions,
      machines: st.machines,
      projects: st.projects,
      inbox: dotStore.getState().inbox,
    });
    await engine.send(targetDot.workerId, targetDot.id, enriched);
    return targetDot;
  }

  const onlineWorkerIds = Object.entries(st.machineConn)
    .filter(([, c]) => c === 'online')
    .map(([id]) => id);
  const localWorkerId = getDesktopBridge()?.bootstrapSeed?.localWorker?.localWorkerId ?? undefined;
  const chosenWorkerId =
    (opts.preferredWorkerId && onlineWorkerIds.includes(opts.preferredWorkerId) ? opts.preferredWorkerId : undefined) ??
    (localWorkerId && onlineWorkerIds.includes(localWorkerId) ? localWorkerId : undefined) ??
    onlineWorkerIds[0];

  // Pass explicit projectId ('' for global War Room) so global War Room never hijacks a random project's directory!
  const explicitProjectId = opts.preferredProjectId ?? '';
  const defaults = pickInheritedSessionDefaults({
    prefill: {
      ...(chosenWorkerId ? { workerId: chosenWorkerId } : {}),
      projectId: explicitProjectId,
    },
    allSessions,
    onlineWorkerIds,
    workerInfos: st.workerInfo,
    projects: st.projects,
  });

  if (!defaults.workerId) {
    throw new Error('当前没有在线机器可创建 War Room，请先检查机器在线状态');
  }

  const projLabel = explicitProjectId ? st.projects[explicitProjectId]?.name : undefined;
  const title = formatDotTitle(opts.warRoomTitle || (projLabel ? `${projLabel} War Room` : '总控 War Room'), true);
  const targetCwd = explicitProjectId
    ? defaults.cwd
    : (st.workerInfo[defaults.workerId]?.defaultCwd || defaults.cwd);

  const enrichedFirstPrompt = attachDotLiveRadar(opts.text, {
    dotWorkerId: defaults.workerId,
    allSessions,
    machines: st.machines,
    projects: st.projects,
    inbox: dotStore.getState().inbox,
  });

  const created = await engine.createSession(defaults.workerId, {
    text: enrichedFirstPrompt,
    title,
    isDot: true,
    ...(targetCwd ? { cwd: targetCwd } : {}),
    ...(explicitProjectId ? { projectId: explicitProjectId } : {}),
    runtime: defaults.runtime,
    ...(defaults.model ? { model: defaults.model } : {}),
    thinking: defaults.thinking,
    approvalMode: defaults.approvalMode,
  });
  await engine.updateSession(created.workerId, created.id, { isDot: true, pinned: true }).catch(() => {});
  selectActiveDot({ workerId: created.workerId, sessionId: created.id });
  return created;
}
