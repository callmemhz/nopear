import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { sessionKey, type Block, type Session } from '@nopear/protocol';
import {
  attachDotLiveRadar,
  buildQuickVoiceDispatchPrompt,
  buildWhatsNextBriefingPrompt,
  childrenOfDot,
  DOT_NOTICE_LABEL,
  emptyTimeline,
  formatRecordingDuration,
  isDotSession,
  listDotSessions,
  selectMessages,
  stripDotLiveRadar,
  summarizeDotCompanionStatus,
  type DotInboxItem,
  type ViewItem,
} from '@nopear/core';
import { AskCard } from '../components/AskCard';
import { Icon } from '../components/Icons';
import { Markdown } from '../components/Markdown';
import { engine, useEngine } from '../engine';
import { getDesktopBridge, isDesktopApp } from '../lib/desktop';
import {
  ackAllDotItems,
  ackDotItemById,
  ackDotSession,
  ensureDotInboxSyncStarted,
  repopDotBubbles,
  selectActiveDot,
  sendToActiveOrNewDot,
  setDotBubblesPaused,
  snoozeAllBubbles,
  snoozeBubbleById,
  useActiveDotRef,
  useDotInbox,
  useWebFloatingDotEnabled,
  type SessionRefKey,
} from '../lib/dotStore';
import { relativeTime } from '../lib/format';
import {
  getAsrStatus,
  prepareAsrModel,
  startVoiceRecording,
  transcribeVoiceWav,
  type ActiveVoiceRecording,
} from '../lib/voiceInput';
import { reportError } from './root';

function extractTextFromBlocks(blocks: Block[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === 'text' && b.text.trim()) parts.push(b.text.trim());
    else if (b.type === 'file') parts.push(`📎 ${b.title || b.name}`);
  }
  return parts.join('\n\n');
}

function summarizeLatestRunningTool(blocks: Block[]): string | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b?.type === 'tool_call') return b.name;
  }
  return null;
}

function formatClockTime(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

type WarRoomStreamEntry =
  | { kind: 'message'; key: string; tsMs: number; seq: number; item: ViewItem }
  | { kind: 'task_event'; key: string; tsMs: number; seq: number; event: DotInboxItem };

type GroupedStreamItem =
  | { kind: 'message'; entry: Extract<WarRoomStreamEntry, { kind: 'message' }> }
  | {
      kind: 'task_group';
      key: string;
      events: Array<Extract<WarRoomStreamEntry, { kind: 'task_event' }>>;
    };

const KIND_ACCENT: Record<DotInboxItem['kind'], { border: string; badge: string; dot: string; cta: string }> = {
  started: {
    border: 'border-l-sky-500',
    badge: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
    dot: 'bg-sky-500 animate-pulse',
    cta: '查看进度',
  },
  completed: {
    border: 'border-l-emerald-500',
    badge: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    dot: 'bg-emerald-500',
    cta: '查看结果',
  },
  prompt: {
    border: 'border-l-amber-500',
    badge: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
    dot: 'bg-amber-500 animate-pulse',
    cta: '去确认',
  },
  error: {
    border: 'border-l-red-500',
    badge: 'bg-red-500/15 text-red-700 dark:text-red-300',
    dot: 'bg-red-500',
    cta: '去排查',
  },
};

export function DotCompanionCore({ standalone }: { standalone: boolean }) {
  const token = useEngine((s) => s.token);
  const sessionsMap = useEngine((s) => s.sessions);
  const timelines = useEngine((s) => s.timelines);
  const projects = useEngine((s) => s.projects);
  const cards = useEngine((s) => s.cards);
  const machines = useEngine((s) => s.machines);
  const machineConn = useEngine((s) => s.machineConn);
  const inbox = useDotInbox();
  const activeDotRef = useActiveDotRef();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [runningBubbleOpen, setRunningBubbleOpen] = useState(false);
  const [bubbleIndex, setBubbleIndex] = useState(0);
  const [inboxExpanded, setInboxExpanded] = useState(false);
  const [expandedEventGroups, setExpandedEventGroups] = useState<Record<string, boolean>>({});
  const [inspectingRef, setInspectingRef] = useState<SessionRefKey | null>(null);
  const [newDotPickerOpen, setNewDotPickerOpen] = useState(false);
  const [newDotWorkerId, setNewDotWorkerId] = useState<string>('');
  const [draftText, setDraftText] = useState('');
  const [sending, setSending] = useState(false);
  const [stoppingKeys, setStoppingKeys] = useState<Record<string, boolean>>({});

  // Voice quick-capture state ("🎙️ 一键闪念录音")
  const [recordingState, setRecordingState] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const [recordMs, setRecordMs] = useState(0);
  const [recordLevel, setRecordLevel] = useState(0);
  const [voiceToast, setVoiceToast] = useState<string | null>(null);
  const activeRecorderRef = useRef<ActiveVoiceRecording | null>(null);
  const recordTimerRef = useRef<number | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const bubbleStackRef = useRef<HTMLDivElement | null>(null);
  const capsuleRef = useRef<HTMLDivElement | null>(null);
  const prevDrawerOpenRef = useRef(false);

  useEffect(() => {
    ensureDotInboxSyncStarted();
  }, []);

  useEffect(() => {
    if (!standalone) return;
    document.documentElement.classList.add('dot-transparent');
    return () => {
      document.documentElement.classList.remove('dot-transparent');
    };
  }, [standalone]);

  const allSessions = useMemo(
    () => Object.values(sessionsMap).flatMap((byId) => Object.values(byId)),
    [sessionsMap],
  );
  const dotSessions = useMemo(() => listDotSessions(allSessions), [allSessions]);
  const summary = useMemo(() => summarizeDotCompanionStatus(allSessions, inbox), [allSessions, inbox]);

  const primaryOnlineWorkerId = useMemo(
    () => Object.entries(machineConn).find(([, c]) => c === 'online')?.[0],
    [machineConn],
  );

  // Keep an active War Room selected when available
  const activeDotSession: Session | null = useMemo(() => {
    if (activeDotRef) {
      const s = sessionsMap[activeDotRef.workerId]?.[activeDotRef.sessionId];
      if (s && !s.archived) return s;
    }
    return dotSessions[0] ?? null;
  }, [activeDotRef, sessionsMap, dotSessions]);

  // Currently displayed session inside the Mini Drawer (either an inspected notification target or the active War Room)
  const viewedSession: Session | null = useMemo(() => {
    if (inspectingRef) {
      const s = sessionsMap[inspectingRef.workerId]?.[inspectingRef.sessionId];
      if (s) return s;
    }
    return activeDotSession;
  }, [inspectingRef, sessionsMap, activeDotSession]);

  // Subscribe to session.watch for whichever session is open in the Mini Drawer
  useEffect(() => {
    if (!drawerOpen || !viewedSession) return;
    engine.openSession(viewedSession.workerId, viewedSession.id);
    return () => {
      engine.closeSession(viewedSession.workerId, viewedSession.id);
    };
  }, [drawerOpen, viewedSession?.workerId, viewedSession?.id]);

  const viewedTimeline = viewedSession
    ? (timelines[sessionKey(viewedSession.workerId, viewedSession.id)] ?? emptyTimeline())
    : emptyTimeline();
  const viewedItems = useMemo(() => selectMessages(viewedTimeline), [viewedTimeline]);
  const pendingPrompts = useMemo(() => Object.values(viewedTimeline.prompts), [viewedTimeline.prompts]);
  const timelineEvents = useMemo(() => {
    const raw = inbox.items.filter((i) => i.kind !== 'started' && !isDotSession({ title: i.title }));
    // Deduplicate back-to-back duplicate notices (e.g. legacy multi-window duplicates for the same session/preview)
    const out: DotInboxItem[] = [];
    for (const item of raw) {
      const prev = out[out.length - 1];
      if (
        prev &&
        prev.workerId === item.workerId &&
        prev.sessionId === item.sessionId &&
        prev.kind === item.kind &&
        (Math.abs(prev.createdAt - item.createdAt) < 10_000 ||
          (Boolean(prev.preview) && prev.preview === item.preview && Math.abs(prev.createdAt - item.createdAt) < 120_000))
      ) {
        continue;
      }
      out.push(item);
    }
    return out;
  }, [inbox.items]);
  const unreadItems = useMemo(() => timelineEvents.filter((i) => !i.read), [timelineEvents]);

  useEffect(() => {
    if (unreadItems.length === 0 || inspectingRef) {
      setInboxExpanded(false);
    }
  }, [unreadItems.length, inspectingRef]);

  const streamEntries: WarRoomStreamEntry[] = useMemo(() => {
    if (inspectingRef) {
      return viewedItems.slice(-30).map((item, idx) => ({
        kind: 'message' as const,
        key: `msg:${item.message.id}`,
        tsMs: 0,
        seq: idx,
        item,
      }));
    }
    const merged: WarRoomStreamEntry[] = [];
    let seq = 0;
    for (const item of viewedItems) {
      const parsed = Date.parse(item.message.ts);
      merged.push({
        kind: 'message',
        key: `msg:${item.message.id}`,
        tsMs: Number.isFinite(parsed) ? parsed : 0,
        seq: seq++,
        item,
      });
    }
    // `inbox.items` is newest-first; iterate oldest-first so equal-ms tie-breakers stay chronological
    for (let i = timelineEvents.length - 1; i >= 0; i--) {
      const ev = timelineEvents[i]!;
      merged.push({
        kind: 'task_event',
        key: `ev:${ev.id}`,
        tsMs: ev.createdAt,
        seq: seq++,
        event: ev,
      });
    }
    merged.sort((a, b) => a.tsMs - b.tsMs || a.seq - b.seq);
    return merged.slice(-40);
  }, [inspectingRef, viewedItems, timelineEvents]);

  const groupedStream: GroupedStreamItem[] = useMemo(() => {
    const out: GroupedStreamItem[] = [];
    for (const entry of streamEntries) {
      if (entry.kind === 'message') {
        out.push({ kind: 'message', entry });
      } else {
        const last = out[out.length - 1];
        if (last && last.kind === 'task_group') {
          last.events.push(entry);
        } else {
          out.push({ kind: 'task_group', key: `grp:${entry.key}`, events: [entry] });
        }
      }
    }
    return out;
  }, [streamEntries]);

  const childSessions = useMemo(
    () => (activeDotSession ? childrenOfDot(activeDotSession, allSessions) : []),
    [activeDotSession, allSessions],
  );
  const globalRunningSessions = useMemo(
    () =>
      allSessions
        .filter(
          (s) =>
            !s.archived &&
            s.id !== activeDotSession?.id &&
            (s.status === 'running' || (s.taskCount ?? 0) > 0),
        )
        .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)),
    [allSessions, activeDotSession?.id],
  );
  const onlineMachines = useMemo(
    () =>
      Object.values(machines).filter((m) => m.online && machineConn[m.workerId] !== 'offline'),
    [machines, machineConn],
  );

  // Auto-scroll mini chat when new messages or task events arrive
  useEffect(() => {
    if (!drawerOpen) return;
    const el = chatScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [drawerOpen, streamEntries.length, pendingPrompts.length, viewedSession?.id]);

  const topPoppedId = summary.poppedBubbles[0]?.id;
  useEffect(() => {
    // Jump to front of deck whenever a fresh status bubble pops on top
    setBubbleIndex(0);
  }, [topPoppedId]);

  useEffect(() => {
    if (bubbleIndex > 0 && bubbleIndex >= summary.poppedBubbles.length) {
      setBubbleIndex(Math.max(0, summary.poppedBubbles.length - 1));
    }
  }, [bubbleIndex, summary.poppedBubbles.length]);

  useEffect(() => {
    if (globalRunningSessions.length === 0 || drawerOpen) {
      setRunningBubbleOpen(false);
    }
  }, [globalRunningSessions.length, drawerOpen]);

  // Dynamic non-focus-stealing window geometry for standalone macOS floating window:
  // ONLY focus on the exact user-initiated transition `false -> true`, NEVER on background bubble updates!
  useEffect(() => {
    const justOpened = drawerOpen && !prevDrawerOpenRef.current;
    prevDrawerOpenRef.current = drawerOpen;

    if (!standalone) {
      if (justOpened) setTimeout(() => inputRef.current?.focus(), 40);
      return;
    }
    const dotBridge = getDesktopBridge()?.dot;
    if (!dotBridge) return;
    if (drawerOpen) {
      dotBridge.resize({ width: 428, height: 636, focusable: true, focus: justOpened });
      if (justOpened) {
        setTimeout(() => inputRef.current?.focus(), 60);
      }
      return;
    }

    const syncCollapsedGeometry = () => {
      const toastExtra = voiceToast ? 28 : 0;
      const hasSpeechBubble =
        summary.poppedBubbles.length > 0 || (runningBubbleOpen && globalRunningSessions.length > 0);
      const measuredCapsuleH = capsuleRef.current?.offsetHeight || 30;
      const measuredCapsuleW = capsuleRef.current?.offsetWidth || 124;

      if (hasSpeechBubble) {
        const deckExtra = summary.poppedBubbles.length >= 3 ? 6 : summary.poppedBubbles.length === 2 ? 3 : 0;
        const fallbackStackH = runningBubbleOpen ? 72 : 32 + deckExtra;
        const measuredStackH = bubbleStackRef.current?.offsetHeight || fallbackStackH;
        const measuredStackW = bubbleStackRef.current?.offsetWidth || 208;
        const w = Math.min(244, Math.max(180, Math.max(measuredStackW, measuredCapsuleW) + 10));
        const h = Math.min(196, Math.max(68, measuredStackH + measuredCapsuleH + 14 + toastExtra));
        dotBridge.resize({ width: w, height: h, focusable: false, focus: false });
      } else {
        const w = Math.min(244, Math.max(112, measuredCapsuleW + 10));
        const h = Math.max(36, measuredCapsuleH + 8 + toastExtra);
        dotBridge.resize({ width: w, height: h, focusable: false, focus: false });
      }
    };

    syncCollapsedGeometry();

    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => syncCollapsedGeometry());
    if (bubbleStackRef.current) ro.observe(bubbleStackRef.current);
    if (capsuleRef.current) ro.observe(capsuleRef.current);
    return () => ro.disconnect();
  }, [
    standalone,
    drawerOpen,
    summary.poppedBubbles.length,
    bubbleIndex,
    runningBubbleOpen,
    globalRunningSessions.length,
    voiceToast,
  ]);

  const showTransientVoiceToast = useCallback((msg: string) => {
    setVoiceToast(msg);
    window.setTimeout(() => {
      setVoiceToast((cur) => (cur === msg ? null : cur));
    }, 4500);
  }, []);

  const stopRecordingTimer = () => {
    if (recordTimerRef.current !== null) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
  };

  const cancelQuickVoice = useCallback(() => {
    stopRecordingTimer();
    activeRecorderRef.current?.cancel();
    activeRecorderRef.current = null;
    setRecordingState('idle');
    setRecordMs(0);
    setRecordLevel(0);
  }, []);

  const toggleQuickVoice = useCallback(async () => {
    if (recordingState === 'transcribing') return;
    if (recordingState === 'recording' && activeRecorderRef.current) {
      const rec = activeRecorderRef.current;
      activeRecorderRef.current = null;
      stopRecordingTimer();
      setRecordingState('transcribing');
      try {
        const { wavBase64 } = await rec.stop();
        const st = await getAsrStatus(primaryOnlineWorkerId);
        if (!st.ready) {
          showTransientVoiceToast('首次准备本地 SenseVoice 模型中…');
          await prepareAsrModel(primaryOnlineWorkerId);
        }
        const res = await transcribeVoiceWav(wavBase64, primaryOnlineWorkerId);
        const text = res.text.trim();
        if (!text) {
          showTransientVoiceToast('没听清语音内容，请再试一次');
          return;
        }
        if (drawerOpen && viewedSession && !isDotSession(viewedSession)) {
          // Speaking directly inside an inspected child session replies straight to it
          await engine.send(viewedSession.workerId, viewedSession.id, text);
          showTransientVoiceToast(`🎙️ 已发送：${text.slice(0, 22)}`);
        } else {
          const targetDot = await sendToActiveOrNewDot({
            text: drawerOpen ? text : buildQuickVoiceDispatchPrompt(text),
          });
          setInspectingRef(null);
          showTransientVoiceToast(`🎙️ 已交由 ${targetDot.title} 处理`);
        }
      } catch (err) {
        reportError(err);
        showTransientVoiceToast(err instanceof Error ? err.message : String(err));
      } finally {
        setRecordingState('idle');
        setRecordMs(0);
        setRecordLevel(0);
      }
      return;
    }

    try {
      const startedAt = Date.now();
      const rec = await startVoiceRecording({
        onLevel: (lvl) => setRecordLevel(lvl),
      });
      activeRecorderRef.current = rec;
      setRecordMs(0);
      setRecordingState('recording');
      recordTimerRef.current = window.setInterval(() => {
        setRecordMs(Date.now() - startedAt);
      }, 200);
    } catch (err) {
      reportError(err);
      showTransientVoiceToast(err instanceof Error ? err.message : String(err));
    }
  }, [recordingState, primaryOnlineWorkerId, drawerOpen, viewedSession, showTransientVoiceToast]);

  const handleWhatsNext = useCallback(async () => {
    setDrawerOpen(true);
    setInspectingRef(null);
    setSending(true);
    try {
      const prompt = buildWhatsNextBriefingPrompt({
        allSessions,
        inbox,
        cards: Object.values(cards),
        projects,
      });
      await sendToActiveOrNewDot({ text: prompt });
    } catch (err) {
      reportError(err);
    } finally {
      setSending(false);
    }
  }, [allSessions, inbox, cards, projects]);

  // Listen for global macOS shortcuts / Menu Bar Tray triggers
  useEffect(() => {
    const dotBridge = getDesktopBridge()?.dot;
    if (!dotBridge) return;
    return dotBridge.onTrigger((action) => {
      if (action === 'toggle-drawer') setDrawerOpen((v) => !v);
      else if (action === 'toggle-voice') void toggleQuickVoice();
      else if (action === 'whats-next') void handleWhatsNext();
    });
  }, [toggleQuickVoice, handleWhatsNext]);

  const openInMainWorkbench = useCallback((workerId: string, sessionId: string) => {
    ackDotSession(workerId, sessionId);
    const dotBridge = getDesktopBridge()?.dot;
    if (dotBridge) {
      dotBridge.openInWorkbench(workerId, sessionId);
      return;
    }
    window.location.href = `/s/${encodeURIComponent(workerId)}/${encodeURIComponent(sessionId)}`;
  }, []);

  const inspectBubbleSession = useCallback((item: DotInboxItem) => {
    ackDotItemById(item.id);
    const target = sessionsMap[item.workerId]?.[item.sessionId];
    // Never switch activeDot silently or trap the user in another War Room without a back button
    if ((target && isDotSession(target)) || isDotSession({ title: item.title })) {
      setInspectingRef(null);
      setDrawerOpen(true);
      return;
    }
    setInspectingRef({ workerId: item.workerId, sessionId: item.sessionId });
    setDrawerOpen(true);
  }, [sessionsMap]);

  const viewedKey = viewedSession ? sessionKey(viewedSession.workerId, viewedSession.id) : null;
  const isViewedRunning = Boolean(
    viewedSession && (viewedSession.status === 'running' || (viewedSession.taskCount ?? 0) > 0),
  );
  const isViewedStopping = Boolean(viewedKey && stoppingKeys[viewedKey]);

  useEffect(() => {
    setStoppingKeys((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (!v) continue;
        const slash = k.indexOf('/');
        const wid = slash >= 0 ? k.slice(0, slash) : '';
        const sid = slash >= 0 ? k.slice(slash + 1) : '';
        const s = sessionsMap[wid]?.[sid];
        if (s && (s.status === 'running' || (s.taskCount ?? 0) > 0)) {
          next[k] = true;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [sessionsMap]);

  const handleStopSession = useCallback(async (workerId: string, sessionId: string) => {
    const key = sessionKey(workerId, sessionId);
    setStoppingKeys((prev) => ({ ...prev, [key]: true }));
    try {
      await engine.interrupt(workerId, sessionId);
    } catch (err) {
      setStoppingKeys((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      reportError(err);
    }
  }, []);

  const handleSendText = async (overrideText?: string) => {
    const text = (overrideText ?? draftText).trim();
    if (!text || sending) return;
    if (!overrideText) setDraftText('');
    setSending(true);
    try {
      if (viewedSession) {
        ackDotSession(viewedSession.workerId, viewedSession.id);
        const payload = isDotSession(viewedSession)
          ? attachDotLiveRadar(text, {
              dotSessionId: viewedSession.id,
              dotWorkerId: viewedSession.workerId,
              allSessions,
              machines,
              projects,
              inbox,
            })
          : text;
        await engine.send(viewedSession.workerId, viewedSession.id, payload);
      } else {
        await sendToActiveOrNewDot({ text });
      }
    } catch (err) {
      reportError(err);
    } finally {
      setSending(false);
    }
  };

  const handleCreateProjectWarRoom = async (projectId?: string) => {
    setNewDotPickerOpen(false);
    setSending(true);
    try {
      const projName = projectId ? projects[projectId]?.name : undefined;
      await sendToActiveOrNewDot({
        text: projName
          ? `初始化 ${projName} 战情室（War Room）。先简要确认当前项目工作目录与正在运行的任务状态（3行以内）。`
          : '初始化总控战情室（War Room）。简要汇报一下当前各台机器上正在运行的任务情况（3行以内）。',
        preferredProjectId: projectId,
        ...(newDotWorkerId ? { preferredWorkerId: newDotWorkerId } : {}),
        warRoomTitle: projName ? `${projName} War Room` : '总控 War Room',
      });
      setInspectingRef(null);
    } catch (err) {
      reportError(err);
    } finally {
      setSending(false);
    }
  };

  if (!token) {
    if (!standalone) return null;
    return (
      <div className="flex h-full items-end justify-end p-2">
        <div className="app-drag flex items-center gap-2 rounded-full border border-line-strong bg-elev/95 px-3.5 py-2 text-xs text-subtle shadow-lg">
          <span className="h-2 w-2 rounded-full bg-zinc-400" />
          <span>NoPear 未登录</span>
        </div>
      </div>
    );
  }

  const orbClass =
    summary.tone === 'urgent'
      ? 'bg-amber-500 shadow-[0_0_10px_rgba(245,158,11,0.65)] animate-pulse'
      : summary.tone === 'working'
        ? 'bg-emerald-500 shadow-[0_0_10px_rgba(16,185,129,0.55)] animate-pulse'
        : summary.tone === 'unread'
          ? 'bg-sky-500 shadow-[0_0_8px_rgba(14,165,233,0.45)]'
          : 'bg-accent';

  return (
    <div
      className={
        standalone
          ? 'flex h-full w-full flex-col justify-end items-end p-1 select-none'
          : 'fixed bottom-3 right-3 z-[65] flex flex-col items-end gap-1.5 select-none'
      }
    >
      {/* 1. Expanded Mini War Room Drawer */}
      {drawerOpen && (
        <div className="app-no-drag mb-2 flex h-[556px] max-h-[calc(100vh-4.5rem)] w-[412px] max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-2xl border border-line-strong bg-elev text-ink shadow-2xl">
          {/* Header + War Room Switcher (strictly `shrink-0`) */}
          <div className="app-drag flex h-[38px] shrink-0 items-center justify-between gap-1.5 border-b border-line bg-side px-2.5">
            <div className="app-no-drag flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar">
              {dotSessions.map((d) => {
                const selected = !inspectingRef && activeDotSession?.id === d.id && activeDotSession?.workerId === d.workerId;
                const label = d.title.replace(/^🎯\s*/, '') || 'War Room';
                const machineName = machines[d.workerId]?.label ?? d.workerId;
                return (
                  <button
                    key={sessionKey(d.workerId, d.id)}
                    type="button"
                    title={`${label} · ${machineName}${d.runtime && d.runtime !== 'pi' ? ` (${d.runtime.toUpperCase()})` : ''} · ${d.cwd}`}
                    onClick={() => {
                      selectActiveDot({ workerId: d.workerId, sessionId: d.id });
                      setInspectingRef(null);
                    }}
                    className={`inline-flex h-[26px] shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium transition-colors ${
                      selected ? 'bg-ink text-app shadow-xs' : 'bg-elev/80 text-subtle hover:bg-hover hover:text-ink'
                    }`}
                  >
                    <Icon name="target" size={12} />
                    <span className="max-w-[116px] truncate">{label}</span>
                    {d.status === 'running' && <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />}
                  </button>
                );
              })}
              <button
                type="button"
                title="新建项目 War Room (Dot)"
                onClick={() => setNewDotPickerOpen((v) => !v)}
                className="grid h-6 w-6 shrink-0 place-items-center rounded-lg text-subtle hover:bg-hover hover:text-ink"
              >
                <Icon name="plus" size={13} />
              </button>
            </div>

            <div className="app-no-drag flex shrink-0 items-center gap-0.5">
              {viewedSession && (
                <button
                  type="button"
                  title="在主工作台分屏打开"
                  onClick={() => openInMainWorkbench(viewedSession.workerId, viewedSession.id)}
                  className="grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
                >
                  <Icon name="externalLink" size={13} />
                </button>
              )}
              <button
                type="button"
                title="收起迷你窗"
                onClick={() => setDrawerOpen(false)}
                className="grid h-6 w-6 place-items-center rounded-md text-subtle hover:bg-hover hover:text-ink"
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          </div>

          {/* Quick Project & Machine Picker for New War Room (`shrink-0`) */}
          {newDotPickerOpen && (
            <div className="shrink-0 border-b border-line bg-side/85 px-3 py-2 text-xs">
              <div className="mb-1.5 flex items-center justify-between text-[11px] text-subtle">
                <span>新建常驻 War Room (Dot)</span>
                <button type="button" onClick={() => setNewDotPickerOpen(false)} className="hover:text-ink">取消</button>
              </div>
              {onlineMachines.length > 1 && (
                <div className="mb-1.5 flex items-center gap-1 overflow-x-auto text-[11px] no-scrollbar">
                  <span className="shrink-0 text-faint">运行机器:</span>
                  {onlineMachines.map((m) => {
                    const activeM = (newDotWorkerId || onlineMachines[0]?.workerId) === m.workerId;
                    return (
                      <button
                        key={m.workerId}
                        type="button"
                        onClick={() => setNewDotWorkerId(m.workerId)}
                        className={`shrink-0 rounded px-1.5 py-0.5 ${
                          activeM ? 'bg-ink text-app' : 'bg-elev text-subtle hover:text-ink'
                        }`}
                      >
                        {m.label}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="flex flex-wrap gap-1">
                <button
                  type="button"
                  onClick={() => void handleCreateProjectWarRoom(undefined)}
                  className="inline-flex items-center gap-1 rounded-md border border-line bg-elev px-2 py-1 hover:bg-hover"
                >
                  <Icon name="target" size={12} />
                  <span>全局总控</span>
                </button>
                {Object.values(projects)
                  .filter((p) => !p.archived)
                  .slice(0, 8)
                  .map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => void handleCreateProjectWarRoom(p.id)}
                      className="rounded-md border border-line bg-elev px-2 py-1 hover:bg-hover"
                    >
                      {p.name}
                    </button>
                  ))}
              </div>
            </div>
          )}

          {/* Single Slim 28px Radar / Return / Unread Strip (`shrink-0`, replaces 3 stacked top bars!) */}
          {inspectingRef ? (
            <div className="flex h-[30px] shrink-0 items-center justify-between gap-2 border-b border-line bg-accent/10 px-2.5 text-xs">
              <button
                type="button"
                onClick={() => setInspectingRef(null)}
                className="inline-flex shrink-0 items-center gap-1 rounded-md bg-elev px-2 py-0.5 text-[11px] font-medium text-ink shadow-xs hover:bg-hover"
              >
                <span>← 返回总控</span>
              </button>
              <span className="min-w-0 flex-1 truncate text-right text-[11px] text-subtle">
                {viewedSession?.title ?? inspectingRef.sessionId}
              </span>
              {viewedSession && isViewedRunning && (
                <button
                  type="button"
                  onClick={() => void handleStopSession(viewedSession.workerId, viewedSession.id)}
                  title={isViewedStopping ? '再次点击立即强制终止' : '停止该会话'}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-red-700 hover:bg-red-500/25 dark:text-red-300"
                >
                  <Icon name="stop" size={10} className="fill-current" />
                  <span>{isViewedStopping ? '停止中…' : '停止'}</span>
                </button>
              )}
            </div>
          ) : (globalRunningSessions.length > 0 || childSessions.length > 0 || unreadItems.length > 0) ? (
            <div className="flex h-[28px] shrink-0 items-center justify-between gap-1.5 border-b border-line bg-side/45 px-2.5 text-[11px]">
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar">
                {(globalRunningSessions.length > 0 || childSessions.length > 0) ? (
                  <>
                    <span className="shrink-0 text-[10.5px] text-subtle">
                      {globalRunningSessions.length > 0 ? `正在跑 (${globalRunningSessions.length}):` : '子任务:'}
                    </span>
                    {(globalRunningSessions.length > 0 ? globalRunningSessions : childSessions).slice(0, 6).map((c) => (
                      <button
                        key={sessionKey(c.workerId, c.id)}
                        type="button"
                        title={`${machines[c.workerId]?.label ?? c.workerId} · ${c.title}`}
                        onClick={() => setInspectingRef({ workerId: c.workerId, sessionId: c.id })}
                        className="inline-flex h-[20px] shrink-0 items-center gap-1 rounded border border-line bg-elev px-1.5 text-[10.5px] hover:bg-hover"
                      >
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            c.status === 'running' || (c.taskCount ?? 0) > 0
                              ? 'bg-emerald-500 animate-pulse'
                              : c.status === 'error'
                                ? 'bg-red-500'
                                : 'bg-zinc-400'
                          }`}
                        />
                        <span className="max-w-[96px] truncate">{c.title}</span>
                      </button>
                    ))}
                  </>
                ) : (
                  <span className="truncate text-[10.5px] text-subtle">
                    有 {unreadItems.length} 条未读后台结果
                  </span>
                )}
              </div>

              {unreadItems.length > 0 && (
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setInboxExpanded((v) => !v)}
                    className={`inline-flex h-[20px] items-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium transition-colors ${
                      inboxExpanded
                        ? 'bg-ink text-app'
                        : 'bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:text-amber-300'
                    }`}
                  >
                    <Icon name="inbox" size={11} />
                    <span>待看快捷入口 ({unreadItems.length})</span>
                    <Icon name={inboxExpanded ? 'chevronDown' : 'chevronRight'} size={10} />
                  </button>
                  <button
                    type="button"
                    onClick={() => ackAllDotItems()}
                    title="将所有未读动态标记为已读"
                    className="rounded px-1 text-[10.5px] text-subtle hover:bg-hover hover:text-ink"
                  >
                    全部已读
                  </button>
                </div>
              )}
            </div>
          ) : null}

          {/* Relative Body Container: Floating Unread Popover + Spacious Chat Message Stream */}
          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Floating Unread Overlay Popover (never participates in flex flow -> ZERO clipping or squishing!) */}
            {!inspectingRef && inboxExpanded && unreadItems.length > 0 && (
              <>
                <div
                  className="absolute inset-0 z-20 bg-black/15"
                  onClick={() => setInboxExpanded(false)}
                />
                <div className="absolute inset-x-2 top-1.5 z-30 flex max-h-[240px] flex-col overflow-hidden rounded-xl border border-line-strong bg-elev shadow-xl">
                  <div className="flex shrink-0 items-center justify-between border-b border-line bg-side/70 px-2.5 py-1.5 text-[11px]">
                    <span className="font-medium text-ink">待看动态 ({unreadItems.length})</span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          ackAllDotItems();
                          setInboxExpanded(false);
                        }}
                        className="text-subtle hover:text-ink"
                      >
                        全部已读
                      </button>
                      <button
                        type="button"
                        onClick={() => setInboxExpanded(false)}
                        className="text-subtle hover:text-ink"
                      >
                        收起
                      </button>
                    </div>
                  </div>
                  <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-1.5">
                    {unreadItems.map((item) => {
                      const st = KIND_ACCENT[item.kind];
                      return (
                        <div
                          key={item.id}
                          className={`flex items-center justify-between gap-1.5 rounded-lg border border-line border-l-3 ${st.border} bg-side/40 px-2 py-1 text-xs hover:bg-hover/60`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setInboxExpanded(false);
                              inspectBubbleSession(item);
                            }}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="flex items-center gap-1">
                              <span className={`shrink-0 rounded px-1 py-0.2 text-[10px] font-medium ${st.badge}`}>
                                {DOT_NOTICE_LABEL[item.kind]}
                              </span>
                              {item.projectName && (
                                <span className="shrink-0 text-[10px] text-subtle">[{item.projectName}]</span>
                              )}
                              <span className="truncate font-medium text-ink">{item.title}</span>
                            </div>
                            {item.preview && (
                              <div className="truncate text-[10.5px] text-subtle">{item.preview}</div>
                            )}
                          </button>
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              title="在工作台打开"
                              onClick={() => {
                                setInboxExpanded(false);
                                openInMainWorkbench(item.workerId, item.sessionId);
                              }}
                              className="grid h-6 w-6 place-items-center rounded text-subtle hover:bg-hover hover:text-ink"
                            >
                              <Icon name="externalLink" size={11} />
                            </button>
                            <button
                              type="button"
                              title="标为已读"
                              onClick={() => ackDotItemById(item.id)}
                              className="grid h-6 w-6 place-items-center rounded text-subtle hover:bg-hover hover:text-ink"
                            >
                              <Icon name="check" size={11} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {/* Mini Chat Message Stream */}
            <div ref={chatScrollRef} className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2.5 py-2.5 select-text">
              {!viewedSession && groupedStream.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-xs text-subtle">
                  <Icon name="target" size={20} className="text-subtle" />
                  <div>还没有常驻 War Room，直接下方发话、点麦克风录音或点「该干嘛」即可自动创建。</div>
                </div>
              ) : groupedStream.length === 0 ? (
                <div className="py-10 text-center text-xs text-subtle">War Room 已就绪，随时派活或语音记待办。</div>
              ) : (
                groupedStream.map((groupItem) => {
                  if (groupItem.kind === 'task_group') {
                    const allEvents = groupItem.events;
                    const isExpanded = Boolean(expandedEventGroups[groupItem.key]);
                    const hiddenCount = !isExpanded && allEvents.length > 2 ? allEvents.length - 2 : 0;
                    const visibleEvents = hiddenCount > 0 ? allEvents.slice(-2) : allEvents;

                    return (
                      <div key={groupItem.key} className="space-y-1">
                        {hiddenCount > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedEventGroups((prev) => ({ ...prev, [groupItem.key]: true }))
                            }
                            className="mx-auto block rounded-full border border-line bg-side/60 px-2.5 py-0.5 text-[10.5px] text-subtle hover:bg-hover hover:text-ink"
                          >
                            展开更早 {hiddenCount} 条后台任务动态
                          </button>
                        )}
                        {visibleEvents.map((entry) => {
                          const ev = entry.event;
                          const st = KIND_ACCENT[ev.kind];
                          return (
                            <div
                              key={entry.key}
                              data-testid="war-room-task-event"
                              className={`rounded-lg border border-line border-l-3 ${st.border} bg-side/45 px-2.5 py-1.5 text-xs`}
                            >
                              <div className="flex items-center justify-between gap-1.5">
                                <div className="flex min-w-0 flex-1 items-center gap-1">
                                  {!ev.read && <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${st.dot}`} />}
                                  <span className={`shrink-0 rounded px-1 py-0.2 text-[10px] font-medium ${st.badge}`}>
                                    任务{DOT_NOTICE_LABEL[ev.kind]}
                                  </span>
                                  {ev.projectName && (
                                    <span className="shrink-0 text-[10px] text-subtle">[{ev.projectName}]</span>
                                  )}
                                  <span className="truncate text-[11.5px] font-medium text-ink">{ev.title}</span>
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                  <span
                                    className="font-mono text-[10px] text-faint"
                                    title={relativeTime(new Date(ev.createdAt).toISOString())}
                                  >
                                    {formatClockTime(ev.createdAt)}
                                  </span>
                                  <button
                                    type="button"
                                    title="在主工作台分屏打开"
                                    onClick={() => openInMainWorkbench(ev.workerId, ev.sessionId)}
                                    className="inline-flex h-5 items-center gap-0.5 rounded px-1 text-[10.5px] text-subtle hover:bg-hover hover:text-ink"
                                  >
                                    <Icon name="externalLink" size={10} />
                                    <span>工作台</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => inspectBubbleSession(ev)}
                                    className="h-5 rounded border border-line bg-elev px-1.5 text-[10.5px] font-medium text-ink hover:bg-hover"
                                  >
                                    进入会话
                                  </button>
                                </div>
                              </div>
                              {ev.preview && (
                                <div className="mt-0.5 truncate text-[10.5px] text-subtle">{ev.preview}</div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  }

                  const entry = groupItem.entry;
                  const item = entry.item;
                  const m = item.message;
                  if (m.role === 'tool') return null;
                  if (m.role === 'user') {
                    const txt = stripDotLiveRadar(extractTextFromBlocks(m.blocks));
                    const display = txt.startsWith('[快捷语音闪念]')
                      ? (txt.split('\n')[0] ?? txt)
                      : txt.startsWith('帮我快速盘点一下现在最该干什么')
                        ? '盘点一下现在最该干什么'
                        : txt;
                    return (
                      <div
                        key={entry.key}
                        className={`ml-8 rounded-xl bg-bubble px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words ${
                          item.pending ? 'opacity-75' : ''
                        }`}
                      >
                        {display}
                      </div>
                    );
                  }
                  const text = extractTextFromBlocks(m.blocks);
                  const latestTool = m.status === 'streaming' ? summarizeLatestRunningTool(m.blocks) : null;
                  if (!text && !latestTool && !m.errorText) return null;
                  return (
                    <div key={entry.key} className="prose-mini mr-2 rounded-xl border border-line bg-side/45 px-3 py-2 text-xs">
                      {text && viewedSession && <Markdown text={text} workerId={viewedSession.workerId} />}
                      {latestTool && (
                        <div className="mt-1 flex items-center gap-1.5 text-[11px] text-subtle">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                          <span>正在调用 {latestTool}…</span>
                        </div>
                      )}
                      {m.errorText && <div className="mt-1 text-red-600 dark:text-red-400">{m.errorText}</div>}
                    </div>
                  );
                })
              )}

              {/* Inline AskCard approvals directly inside Mini Drawer */}
              {viewedSession &&
                pendingPrompts.map((p) => <AskCard key={p.id} workerId={viewedSession.workerId} prompt={p} />)}

              {viewedSession && isViewedRunning && (
                <div className="flex items-center justify-between rounded-lg bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                  <span className="flex items-center gap-1.5">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    {isViewedStopping ? '正在停止（再次点击强制终止）…' : '思考与执行中…'}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleStopSession(viewedSession.workerId, viewedSession.id)}
                    className="inline-flex items-center gap-1 rounded bg-red-500/15 px-2 py-0.5 font-medium text-red-700 hover:bg-red-500/25 dark:text-red-300"
                  >
                    <Icon name="stop" size={10} className="fill-current" />
                    <span>{isViewedStopping ? '强制停止' : '停止'}</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Quick Chips + Mini Input Composer (`shrink-0`) */}
          <div className="shrink-0 border-t border-line bg-side/70 p-2">
            <div className="mb-1.5 flex items-center justify-between gap-1 text-[11px]">
              <div className="flex min-w-0 items-center gap-1 overflow-x-auto no-scrollbar">
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => void handleWhatsNext()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-elev px-2 py-0.5 text-subtle hover:bg-hover hover:text-ink"
                >
                  <Icon name="compass" size={12} />
                  <span>该干嘛</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDraftText('记一条待办：');
                    inputRef.current?.focus();
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-elev px-2 py-0.5 text-subtle hover:bg-hover hover:text-ink"
                >
                  <Icon name="plus" size={12} />
                  <span>记 Todo</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDraftText('记一条长期规矩：');
                    inputRef.current?.focus();
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-elev px-2 py-0.5 text-subtle hover:bg-hover hover:text-ink"
                >
                  <Icon name="pin" size={12} />
                  <span>立规矩</span>
                </button>
              </div>
              {viewedSession && (
                <span
                  className="max-w-[135px] shrink-0 truncate font-mono text-[10px] text-faint"
                  title={`${machines[viewedSession.workerId]?.label ?? viewedSession.workerId}${viewedSession.runtime && viewedSession.runtime !== 'pi' ? ` · ${viewedSession.runtime.toUpperCase()}` : ''} · ${viewedSession.cwd}`}
                >
                  {machines[viewedSession.workerId]?.label ?? viewedSession.workerId}
                  {viewedSession.runtime && viewedSession.runtime !== 'pi'
                    ? ` · ${viewedSession.runtime.toUpperCase()}`
                    : ''}
                </span>
              )}
            </div>
            <div className="flex items-end gap-1.5">
              <textarea
                ref={inputRef}
                rows={1}
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    if (viewedSession && isViewedRunning && !draftText.trim()) {
                      e.preventDefault();
                      void handleStopSession(viewedSession.workerId, viewedSession.id);
                      return;
                    }
                    if (inspectingRef) {
                      e.preventDefault();
                      setInspectingRef(null);
                      return;
                    }
                  }
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSendText();
                  }
                }}
                placeholder={
                  viewedSession
                    ? isViewedRunning
                      ? `${viewedSession.title.replace(/^🎯\s*/, '')} 执行中（Esc 停止，输入排队发送）…`
                      : `给 ${viewedSession.title.replace(/^🎯\s*/, '')} 发指令…`
                    : '发话即创建总控 War Room…'
                }
                className="input max-h-24 min-h-[34px] resize-none py-1.5 text-xs"
              />
              <button
                type="button"
                title={recordingState === 'recording' ? '点击停止并发送' : '本地语音输入'}
                onClick={() => void toggleQuickVoice()}
                className={`grid h-[34px] w-[34px] shrink-0 place-items-center rounded-lg border transition-colors ${
                  recordingState === 'recording'
                    ? 'border-red-500 bg-red-500 text-white animate-pulse'
                    : 'border-line bg-elev text-subtle hover:bg-hover hover:text-ink'
                }`}
              >
                <Icon name="mic" size={15} />
              </button>
              {viewedSession && isViewedRunning && (
                <button
                  type="button"
                  data-testid="war-room-stop-btn"
                  aria-label="停止"
                  title={isViewedStopping ? '再次点击立即强制终止进程' : '停止当前执行（Esc）'}
                  onClick={() => void handleStopSession(viewedSession.workerId, viewedSession.id)}
                  className={`inline-flex h-[34px] shrink-0 items-center justify-center gap-1 rounded-lg bg-red-600 text-xs font-medium text-white shadow-xs transition-colors hover:bg-red-700 ${
                    draftText.trim() ? 'w-[34px]' : 'px-3'
                  }`}
                >
                  <Icon name="stop" size={12} className="fill-current" />
                  {!draftText.trim() && <span>{isViewedStopping ? '停止中' : '停止'}</span>}
                </button>
              )}
              {(!isViewedRunning || Boolean(draftText.trim())) && (
                <button
                  type="button"
                  disabled={!draftText.trim() || sending}
                  onClick={() => void handleSendText()}
                  title={isViewedRunning ? '排队发送：当前回合结束后送达' : '发送'}
                  className="btn-primary h-[34px] shrink-0 px-3 text-xs"
                >
                  {isViewedRunning ? '排队' : '发送'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 2. Single Stacked-Deck Speech Bubble Above Dot (NEVER vertically flat-tiled!) */}
      {!drawerOpen && (summary.poppedBubbles.length > 0 || (runningBubbleOpen && globalRunningSessions.length > 0)) && (() => {
        const showRunningDeck = runningBubbleOpen && globalRunningSessions.length > 0;
        const totalPopped = summary.poppedBubbles.length;
        const safeIdx = totalPopped > 0 ? Math.min(bubbleIndex, totalPopped - 1) : 0;
        const activeItem = !showRunningDeck && totalPopped > 0 ? summary.poppedBubbles[safeIdx]! : null;
        const deckDepth = showRunningDeck ? 1 : totalPopped;

        return (
          <div
            ref={bubbleStackRef}
            data-testid="dot-speech-bubbles"
            className={`app-no-drag relative mb-1 max-w-[212px] ${
              deckDepth >= 3 ? 'pb-1.5' : deckDepth === 2 ? 'pb-1' : ''
            }`}
            onMouseEnter={() => setDotBubblesPaused(true)}
            onMouseLeave={() => setDotBubblesPaused(false)}
          >
            {/* Subtle 3D stacked pill layers peeking behind the single foreground speech pill */}
            {deckDepth >= 3 && (
              <div
                aria-hidden="true"
                data-testid="dot-bubble-deck-layer-2"
                className="pointer-events-none absolute inset-x-3 bottom-0 top-1.5 rounded-full border border-line-strong bg-elev/70 shadow-xs"
              />
            )}
            {deckDepth >= 2 && (
              <div
                aria-hidden="true"
                data-testid="dot-bubble-deck-layer-1"
                className="pointer-events-none absolute inset-x-1.5 bottom-0.5 top-1 rounded-full border border-line-strong bg-elev/88 shadow-sm"
              />
            )}

            {showRunningDeck ? (
              <div className="relative z-10 w-[208px] rounded-xl border border-line-strong border-l-[3px] border-l-emerald-500 bg-elev/96 px-2 py-1.5 text-[11px] text-ink shadow-lg">
                <div className="mb-1 flex items-center justify-between gap-1">
                  <div className="flex items-center gap-1 text-[10.5px] font-semibold">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    <span>运行中 ({globalRunningSessions.length})</span>
                  </div>
                  <button
                    type="button"
                    title="收起运行状态气泡"
                    onClick={() => setRunningBubbleOpen(false)}
                    className="grid h-4 w-4 place-items-center rounded text-subtle hover:bg-hover hover:text-ink"
                  >
                    <Icon name="x" size={10} />
                  </button>
                </div>
                <div className="max-h-[88px] space-y-1 overflow-y-auto no-scrollbar">
                  {globalRunningSessions.map((rs) => {
                    const pName = rs.projectId ? projects[rs.projectId]?.name : undefined;
                    return (
                      <div
                        key={sessionKey(rs.workerId, rs.id)}
                        className="flex items-center justify-between gap-1 rounded-md border border-line bg-side/50 px-1.5 py-1 text-[10.5px]"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setRunningBubbleOpen(false);
                            setInspectingRef({ workerId: rs.workerId, sessionId: rs.id });
                            setDrawerOpen(true);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-1 text-left hover:opacity-85"
                        >
                          {pName && <span className="shrink-0 text-[9.5px] text-subtle">[{pName}]</span>}
                          <span className="truncate font-medium text-ink">{rs.title}</span>
                        </button>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            title="直接停止该任务"
                            onClick={() => void handleStopSession(rs.workerId, rs.id)}
                            className="grid h-4 w-4 place-items-center rounded bg-red-500/15 text-red-600 hover:bg-red-500/25 dark:text-red-400"
                          >
                            <Icon name="stop" size={8} className="fill-current" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRunningBubbleOpen(false);
                              setInspectingRef({ workerId: rs.workerId, sessionId: rs.id });
                              setDrawerOpen(true);
                            }}
                            className="shrink-0 rounded bg-ink px-1.5 py-0.2 text-[9.5px] font-medium text-app hover:opacity-90"
                          >
                            查看
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : activeItem ? (() => {
              const st = KIND_ACCENT[activeItem.kind];
              const machineLabel = activeItem.machineLabel || machines[activeItem.workerId]?.label;
              const fullTooltip = [
                `${DOT_NOTICE_LABEL[activeItem.kind]} · ${activeItem.projectName ? `[${activeItem.projectName}] ` : ''}${activeItem.title}`,
                activeItem.preview || '',
                machineLabel ? `机器: ${machineLabel}` : '',
              ]
                .filter(Boolean)
                .join('\n');
              return (
                <div
                  key={activeItem.id}
                  data-testid="dot-speech-bubble-card"
                  className="relative z-10 flex h-[30px] max-w-[212px] items-center gap-1 rounded-full border border-line-strong bg-elev/96 pl-2 pr-1 text-[11px] text-ink shadow-lg"
                >
                  <button
                    type="button"
                    aria-label={st.cta}
                    onClick={() => inspectBubbleSession(activeItem)}
                    title={fullTooltip}
                    className="flex min-w-0 flex-1 items-center gap-1 text-left hover:opacity-85"
                  >
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${st.dot}`} />
                    <span className={`shrink-0 rounded px-1 py-0 text-[9.5px] font-semibold leading-4 ${st.badge}`}>
                      {DOT_NOTICE_LABEL[activeItem.kind]}
                    </span>
                    <span className="truncate text-[10.5px] font-medium text-ink">{activeItem.title}</span>
                  </button>

                  <div className="flex shrink-0 items-center gap-0.5">
                    {totalPopped > 1 && (
                      <div
                        data-testid="dot-bubble-pager"
                        className="inline-flex items-center rounded-full border border-line bg-side/70 px-0.5 text-[9px] font-medium text-subtle"
                      >
                        <button
                          type="button"
                          aria-label="上一条气泡"
                          onClick={() => setBubbleIndex((idx) => (idx - 1 + totalPopped) % totalPopped)}
                          className="grid h-3.5 w-3 place-items-center rounded-full hover:bg-hover hover:text-ink"
                        >
                          ‹
                        </button>
                        <span className="tabular-nums">
                          {safeIdx + 1}/{totalPopped}
                        </span>
                        <button
                          type="button"
                          aria-label="下一条气泡"
                          onClick={() => setBubbleIndex((idx) => (idx + 1) % totalPopped)}
                          className="grid h-3.5 w-3 place-items-center rounded-full hover:bg-hover hover:text-ink"
                        >
                          ›
                        </button>
                      </div>
                    )}
                    {activeItem.kind !== 'started' && (
                      <button
                        type="button"
                        aria-label="知道了"
                        onClick={() => ackDotItemById(activeItem.id)}
                        title="知道了（标为已读并关闭气泡）"
                        className="grid h-4 w-4 place-items-center rounded-full text-subtle hover:bg-hover hover:text-ink"
                      >
                        <Icon name="check" size={10} />
                      </button>
                    )}
                    <button
                      type="button"
                      title={
                        totalPopped > 1
                          ? '暂时收起全部气泡'
                          : activeItem.kind === 'started'
                            ? '关闭提示'
                            : '暂时收起气泡（可点击下方气泡图标随时唤回）'
                      }
                      onClick={() => (totalPopped > 1 ? snoozeAllBubbles() : snoozeBubbleById(activeItem.id))}
                      className="grid h-4 w-4 place-items-center rounded-full text-subtle hover:bg-hover hover:text-ink"
                    >
                      <Icon name="x" size={10} />
                    </button>
                  </div>
                </div>
              );
            })() : null}

            {/* Tiny Speech-Bubble Pointer Tail pointing down to Dot */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -bottom-0.5 right-6 z-20 h-1.5 w-1.5 rotate-45 border-r border-b border-line-strong bg-elev"
            />
          </div>
        );
      })()}

      {/* Transient voice confirmation pill */}
      {!drawerOpen && voiceToast && (
        <div className="app-no-drag mb-1 max-w-[210px] truncate rounded-full border border-line-strong bg-elev/95 px-2.5 py-0.5 text-[10.5px] text-ink shadow-md">
          {voiceToast}
        </div>
      )}

      {/* 3. Compact Bottom-Right Desktop Pet Micro-Capsule */}
      <div
        ref={capsuleRef}
        className="flex h-[30px] items-center gap-0.5 rounded-full border border-line-strong bg-elev/96 px-1.5 pl-2.5 text-[11px] text-ink shadow-lg"
      >
        {/* Draggable Pet Avatar */}
        <div
          onClick={() => setDrawerOpen((v) => !v)}
          title="拖动位置 · 点击展开/收起迷你 War Room"
          className={`${standalone ? 'app-drag' : ''} flex cursor-pointer items-center gap-1 pr-0.5`}
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${orbClass}`} />
          {summary.runningCount === 0 && <span className="text-[11px] font-semibold tracking-tight">Dot</span>}
        </div>

        {/* Live Running Task Pill — compact width */}
        {summary.runningCount > 0 && (
          <button
            type="button"
            onClick={() => {
              if (drawerOpen) return;
              if (globalRunningSessions.length > 0) {
                setRunningBubbleOpen((v) => !v);
              } else {
                setDrawerOpen(true);
              }
            }}
            title={
              globalRunningSessions.length > 0
                ? `点击弹出正在运行的任务详情：${globalRunningSessions.map((s) => s.title).join('、')}`
                : '总控 War Room 正在思考执行中'
            }
            className="app-no-drag inline-flex h-5 max-w-[92px] items-center gap-1 rounded-full bg-emerald-500/12 px-1.5 text-[10px] font-medium text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
          >
            <span className="truncate">
              {globalRunningSessions.length === 1
                ? globalRunningSessions[0]!.title
                : `${summary.runningCount} 运行中`}
            </span>
          </button>
        )}

        {/* Re-pop Collapsed Speech Bubbles Button (compact numeric badge!) */}
        {!drawerOpen && summary.snoozedCount > 0 && (
          <button
            type="button"
            aria-label={`弹出 ${summary.snoozedCount} 条状态`}
            onClick={() => repopDotBubbles()}
            title={`点击弹出 ${summary.snoozedCount} 条已收起的任务状态气泡`}
            className={`app-no-drag inline-flex h-5 items-center gap-0.5 rounded-full px-1.5 text-[10px] font-semibold tabular-nums transition-colors ${
              summary.urgentInboxCount > 0
                ? 'bg-amber-500 text-white hover:bg-amber-600'
                : 'bg-sky-500/15 text-sky-700 hover:bg-sky-500/25 dark:text-sky-300'
            }`}
          >
            <Icon name="chat" size={10} />
            <span>{summary.snoozedCount}</span>
          </button>
        )}

        {/* Quick Button 1: Instant SenseVoice Record */}
        {recordingState === 'recording' ? (
          <div className="app-no-drag flex h-[22px] items-center gap-0.5 rounded-full bg-red-500 px-2 text-[10px] font-medium text-white">
            <button type="button" onClick={() => void toggleQuickVoice()} className="flex items-center gap-1">
              <span
                className="inline-block h-1.5 w-1.5 rounded-full bg-white"
                style={{ transform: `scale(${1 + Math.min(0.5, recordLevel * 2)})` }}
              />
              <span className="tabular-nums">{formatRecordingDuration(recordMs)}</span>
            </button>
            <button
              type="button"
              title="取消录音"
              onClick={cancelQuickVoice}
              className="ml-0.5 rounded-full px-0.5 hover:bg-white/20"
            >
              ×
            </button>
          </div>
        ) : (
          <button
            type="button"
            aria-label="一键录音"
            disabled={recordingState === 'transcribing'}
            onClick={() => void toggleQuickVoice()}
            title="一键录音（记 Todo / 规划 / 直接派活）"
            className="app-no-drag grid h-[22px] w-[22px] place-items-center rounded-full text-subtle transition-colors hover:bg-hover hover:text-ink"
          >
            {recordingState === 'transcribing' ? (
              <span className="h-2.5 w-2.5 animate-spin rounded-full border-2 border-subtle border-t-transparent" />
            ) : (
              <Icon name="mic" size={12} />
            )}
          </button>
        )}

        {/* Quick Button 2: What's Next (icon-only on micro-pill to keep capsule ultra-small) */}
        <button
          type="button"
          aria-label="该干嘛"
          onClick={() => void handleWhatsNext()}
          title="该干嘛：一键盘点待拍板、刚跑完的任务与下一条优先 Todo"
          className="app-no-drag grid h-[22px] w-[22px] place-items-center rounded-full text-subtle transition-colors hover:bg-hover hover:text-ink"
        >
          <Icon name="compass" size={12} />
        </button>

        {/* Quick Button 3: Toggle Mini War Room Drawer */}
        <button
          type="button"
          onClick={() => setDrawerOpen((v) => !v)}
          title={drawerOpen ? '收起迷你聊天' : '展开迷你 War Room'}
          className={`app-no-drag grid h-[22px] w-[22px] place-items-center rounded-full transition-colors ${
            drawerOpen ? 'bg-ink text-app' : 'text-subtle hover:bg-hover hover:text-ink'
          }`}
        >
          <Icon name={drawerOpen ? 'chevronDown' : 'chat'} size={12} />
        </button>
      </div>
    </div>
  );
}

/** Standalone route (`/dot`) loaded inside Electron's top-level floating Desktop Pet window. */
export function DotCompanionPage() {
  return <DotCompanionCore standalone />;
}

/** Embedded bottom-right Desktop Pet overlay for pure Web browser tabs (disabled in Electron mainWindow where standalone floating window runs). */
export function WebFloatingDotWidget() {
  const desktop = isDesktopApp();
  const enabled = useWebFloatingDotEnabled();
  const navigate = useNavigate();
  void navigate;
  if (desktop || !enabled) return null;
  return <DotCompanionCore standalone={false} />;
}
