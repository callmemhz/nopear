import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { sessionKey, type AgentRuntime } from '@nopear/protocol';
import {
  formatChildSessionPrompt,
  sameLinkedSessionCard,
  sameWrapUpBox,
  sanitizeLinkName,
  type LinkedSessionCardModel,
  type WrapUpBoxModel,
} from '@nopear/core';
import { engine, useEngine } from '../engine';
import { isDesktopApp } from '../lib/desktop';
import { clearUnreadFor } from '../lib/notifications';
import { reportError } from '../routes/root';
import { useWorkbench } from '../workbench/splitTree';
import { Icon, Spinner } from './Icons';
import { SelectMenu, type SelectOption } from './SelectMenu';
import { StatusDot } from './SessionList';

const ACCEPTED_OFFERS_KEY = 'nopear.acceptedOffers.v1';

interface AcceptedOfferRecord {
  workerId: string;
  sessionId: string;
  title?: string;
  linkName?: string;
  gitBranch?: string;
}

function loadAcceptedOffers(): Record<string, AcceptedOfferRecord> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(ACCEPTED_OFFERS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, AcceptedOfferRecord>) : {};
  } catch {
    return {};
  }
}

function saveAcceptedOffer(key: string, rec: AcceptedOfferRecord): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const all = loadAcceptedOffers();
    all[key] = rec;
    const entries = Object.entries(all);
    const trimmed = entries.length > 200 ? Object.fromEntries(entries.slice(entries.length - 200)) : all;
    localStorage.setItem(ACCEPTED_OFFERS_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota errors
  }
}

const RUNTIME_LABELS: Record<AgentRuntime, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  grok: 'Grok',
  pi: 'NoPear API',
};

const RUNTIME_SHORT: Record<AgentRuntime, string> = {
  claude: 'CC',
  codex: 'CX',
  agy: 'AGY',
  grok: 'GK',
  pi: 'API',
};

export function useOpenLinkedSession() {
  const desktop = isDesktopApp();
  const navigate = useNavigate();

  return useCallback(
    (ref: { workerId: string; sessionId: string }, opts?: { split?: 'horizontal' }) => {
      clearUnreadFor(ref.workerId, ref.sessionId);
      if (desktop) {
        useWorkbench.getState().openSession(ref, opts?.split ? { split: opts.split } : undefined);
        const curPath = typeof window !== 'undefined' ? window.location.pathname : '/';
        if (curPath !== '/') void navigate({ to: '/' });
      } else {
        void navigate({
          to: '/s/$workerId/$sessionId',
          params: { workerId: ref.workerId, sessionId: ref.sessionId },
        });
      }
    },
    [desktop, navigate],
  );
}

function SpawnedSessionCard({
  workerId,
  sessionId,
  fallbackTitle,
  fallbackLinkName,
  fallbackGitBranch,
  fallbackRuntime,
  parentWorkerId,
}: {
  workerId: string;
  sessionId: string;
  fallbackTitle: string;
  fallbackLinkName?: string;
  fallbackGitBranch?: string;
  fallbackRuntime?: AgentRuntime;
  parentWorkerId: string;
}) {
  const desktop = isDesktopApp();
  const openLinked = useOpenLinkedSession();
  const liveSession = useEngine((s) => s.sessions[workerId]?.[sessionId]);
  const indexed = useEngine((s) => s.sessionIndex[sessionKey(workerId, sessionId)]);
  const machineLabel = useEngine((s) => s.machines[workerId]?.label ?? workerId);

  const status = liveSession?.status ?? indexed?.status ?? 'idle';
  const taskCount = liveSession?.taskCount ?? 0;
  const promptCount = liveSession?.promptCount ?? 0;
  const title = liveSession?.title || indexed?.title || fallbackTitle || '关联子会话';
  const linkName = liveSession?.linkName || indexed?.linkName || fallbackLinkName;
  const gitBranch = liveSession?.gitBranch || indexed?.gitBranch || fallbackGitBranch;
  const runtime = liveSession?.runtime || indexed?.runtime || fallbackRuntime;
  const recap = (liveSession?.recap || indexed?.recap || '').trim();
  const preview = (liveSession?.preview || indexed?.preview || '').replace(/\s+/g, ' ').trim();
  const summaryText = recap || preview;
  const crossMachine = workerId !== parentWorkerId;

  const statusLabel =
    promptCount > 0
      ? `待答 ${promptCount}`
      : status === 'running'
        ? '运行中'
        : taskCount > 0
          ? '后台运行'
          : status === 'error'
            ? '出错'
            : '空闲';

  return (
    <div
      data-testid="linked-session-card"
      data-session-id={sessionId}
      role="button"
      tabIndex={0}
      onClick={() => openLinked({ workerId, sessionId })}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openLinked({ workerId, sessionId });
        }
      }}
      className="group/lcard my-1.5 flex flex-col gap-1.5 rounded-xl border border-line bg-elev/70 px-3.5 py-2.5 text-left transition-colors hover:border-accent/45 hover:bg-hover cursor-pointer"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <StatusDot status={status} taskCount={taskCount} />
        <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-subtle">
          <Icon name="fork" size={12} className="text-accent" />
          <span>子会话</span>
        </span>
        {linkName && (
          <span className="rounded bg-accent/12 px-1.5 py-0.5 font-mono text-[11px] font-medium text-accent">
            #{linkName}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink">{title}</span>
        {runtime && runtime !== 'pi' && (
          <span className="shrink-0 rounded bg-active px-1.5 py-0.5 text-[10px] font-semibold uppercase text-subtle">
            {RUNTIME_SHORT[runtime]}
          </span>
        )}
        {crossMachine && (
          <span className="shrink-0 rounded bg-active px-1.5 py-0.5 text-[10.5px] text-subtle" title={`跨机器子会话：${machineLabel}`}>
            {machineLabel}
          </span>
        )}
        {gitBranch && (
          <span
            className="max-w-[160px] shrink-0 truncate rounded bg-active px-1.5 py-0.5 font-mono text-[10.5px] text-subtle"
            title={`Git Worktree 分支：${gitBranch}`}
          >
            ⎇ {gitBranch}
          </span>
        )}
        <span
          className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10.5px] font-medium ${
            promptCount > 0
              ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'
              : status === 'running'
                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                : status === 'error'
                  ? 'bg-red-500/15 text-red-600 dark:text-red-400'
                  : 'bg-active text-subtle'
          }`}
        >
          {statusLabel}
        </span>
        {desktop && (
          <button
            type="button"
            data-testid="linked-session-split-btn"
            onClick={(e) => {
              e.stopPropagation();
              openLinked({ workerId, sessionId }, { split: 'horizontal' });
            }}
            title="在右侧新建分屏面板打开"
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-line bg-app/80 px-2 text-[11px] font-medium text-subtle transition-colors hover:border-accent/40 hover:text-ink"
          >
            <span>右侧分屏</span>
          </button>
        )}
        <Icon name="chevronRight" size={14} className="shrink-0 text-faint transition-transform group-hover/lcard:translate-x-0.5 group-hover/lcard:text-ink" />
      </div>
      {summaryText && (
        <div
          data-testid="linked-session-summary"
          className={`line-clamp-2 text-[12.5px] leading-relaxed ${recap ? 'text-ink/85' : 'text-subtle'}`}
        >
          {summaryText}
        </div>
      )}
    </div>
  );
}

function OfferSessionCard({
  card,
  offerKey,
  parentWorkerId,
  parentSessionId,
  onAccepted,
}: {
  card: LinkedSessionCardModel;
  offerKey: string;
  parentWorkerId: string;
  parentSessionId?: string;
  onAccepted: (rec: AcceptedOfferRecord) => void;
}) {
  const desktop = isDesktopApp();
  const openLinked = useOpenLinkedSession();
  const machines = useEngine((s) => s.machines);
  const machineConn = useEngine((s) => s.machineConn);
  const workerInfos = useEngine((s) => s.workerInfo);
  const projects = useEngine((s) => s.projects);
  const parentSession = useEngine((s) =>
    parentSessionId ? s.sessions[parentWorkerId]?.[parentSessionId] : undefined,
  );

  const [targetWorkerId, setTargetWorkerId] = useState<string>(() => card.workerId || parentWorkerId);
  const [selectedRuntime, setSelectedRuntime] = useState<AgentRuntime>(
    () => card.runtime || parentSession?.runtime || 'claude',
  );
  const [useWorktree, setUseWorktree] = useState<boolean>(() => Boolean(card.useWorktree));
  const defaultBranch = useMemo(() => {
    if (card.branchName) return card.branchName;
    const slug = sanitizeLinkName(card.linkName, card.title) || 'subtask';
    return `card/${slug}`;
  }, [card.branchName, card.linkName, card.title]);
  const [branchName, setBranchName] = useState<string>(defaultBranch);
  const [showPrompt, setShowPrompt] = useState(false);
  const [launching, setLaunching] = useState<'tab' | 'split' | null>(null);

  useEffect(() => {
    if (!card.runtime && parentSession?.runtime) {
      setSelectedRuntime(parentSession.runtime);
    }
  }, [card.runtime, parentSession?.runtime]);

  const machineOptions = useMemo<SelectOption[]>(() => {
    const list = Object.values(machines);
    if (list.length === 0) {
      return [{ value: parentWorkerId, label: parentWorkerId, dot: 'online' }];
    }
    return list.map((m) => {
      const online = m.online && machineConn[m.workerId] !== 'offline';
      return {
        value: m.workerId,
        label: m.label || m.workerId,
        dot: online ? 'online' : 'offline',
        disabled: !online && m.workerId !== targetWorkerId,
      };
    });
  }, [machines, machineConn, parentWorkerId, targetWorkerId]);

  const runtimeOptions = useMemo<SelectOption[]>(() => {
    const info = workerInfos[targetWorkerId];
    if (info?.runtimes?.length) {
      return info.runtimes
        .filter((r) => r.available || r.id === selectedRuntime)
        .map((r) => ({ value: r.id, label: RUNTIME_LABELS[r.id] || r.name }));
    }
    return (['claude', 'codex', 'agy', 'grok', 'pi'] as AgentRuntime[]).map((id) => ({
      value: id,
      label: RUNTIME_LABELS[id],
    }));
  }, [workerInfos, targetWorkerId, selectedRuntime]);

  const launch = async (mode: 'tab' | 'split') => {
    if (launching) return;
    setLaunching(mode);
    try {
      const effectiveProjectId = card.projectId ?? parentSession?.projectId;
      const projectPath = effectiveProjectId ? projects[effectiveProjectId]?.paths?.[targetWorkerId] : undefined;
      const effectiveCwd =
        card.cwd ??
        (targetWorkerId === parentWorkerId ? parentSession?.cwd : projectPath) ??
        workerInfos[targetWorkerId]?.defaultCwd;

      const info = workerInfos[targetWorkerId];
      const rtInfo = info?.runtimes?.find((r) => r.id === selectedRuntime);
      const effectiveModel =
        card.model ??
        (selectedRuntime === (parentSession?.runtime ?? 'pi') ? parentSession?.model : rtInfo?.defaultModel);

      const formattedText = formatChildSessionPrompt({
        prompt: card.prompt || card.title,
        background: card.background,
        parentTitle: parentSession?.title,
        parentLinkName: parentSession?.linkName,
        parentSessionId,
        parentWorkerId,
      });

      const cleanLink = sanitizeLinkName(card.linkName, card.title);
      const created = await engine.createSession(targetWorkerId, {
        title: card.title,
        text: formattedText,
        runtime: selectedRuntime,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(card.approvalMode || parentSession?.approvalMode
          ? { approvalMode: card.approvalMode ?? parentSession?.approvalMode }
          : {}),
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(parentSessionId ? { parentSessionId, parentWorkerId } : {}),
        ...(cleanLink ? { linkName: cleanLink } : {}),
        ...(useWorktree
          ? {
              useWorktree: true,
              ...(branchName.trim() ? { branchName: branchName.trim() } : {}),
              ...(card.sourceBranch ? { sourceBranch: card.sourceBranch } : {}),
            }
          : {}),
      });

      const rec: AcceptedOfferRecord = {
        workerId: targetWorkerId,
        sessionId: created.id,
        title: created.title,
        linkName: created.linkName ?? cleanLink,
        gitBranch: created.gitBranch,
      };
      saveAcceptedOffer(offerKey, rec);
      onAccepted(rec);
      openLinked(
        { workerId: targetWorkerId, sessionId: created.id },
        mode === 'split' ? { split: 'horizontal' } : undefined,
      );
    } catch (err) {
      reportError(err);
    } finally {
      setLaunching(null);
    }
  };

  return (
    <div
      data-testid="linked-session-offer-card"
      className="my-2 rounded-xl border border-accent/30 bg-elev/80 p-3.5 text-[13px] shadow-xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1 rounded-md bg-accent/12 px-1.5 py-0.5 text-[11px] font-semibold text-accent">
          <Icon name="fork" size={12} />
          <span>建议开卡</span>
        </span>
        {card.linkName && (
          <span className="rounded bg-active px-1.5 py-0.5 font-mono text-[11px] text-subtle">
            #{card.linkName}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-ink">{card.title}</span>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[12px]">
        <SelectMenu
          variant="chip"
          aria-label="子会话执行机器"
          title="选择执行机器"
          value={targetWorkerId}
          options={machineOptions}
          onChange={setTargetWorkerId}
        />
        <SelectMenu
          variant="chip"
          aria-label="子会话引擎"
          title="选择 Agent 引擎"
          value={selectedRuntime}
          options={runtimeOptions}
          onChange={(v) => setSelectedRuntime(v as AgentRuntime)}
        />
        <label className="inline-flex cursor-pointer select-none items-center gap-1.5 rounded-lg border border-line bg-app/60 px-2 py-1 text-[11.5px] text-subtle hover:text-ink">
          <input
            type="checkbox"
            checked={useWorktree}
            onChange={(e) => setUseWorktree(e.target.checked)}
            className="accent-accent"
          />
          <span>独立 Git Worktree</span>
        </label>
        {useWorktree && (
          <input
            type="text"
            aria-label="Git 分支名"
            value={branchName}
            onChange={(e) => setBranchName(e.target.value)}
            placeholder="card/subtask"
            className="h-7 w-40 rounded-lg border border-line bg-app/80 px-2 font-mono text-[11.5px] text-ink outline-none focus:border-accent"
          />
        )}
      </div>

      {(card.prompt || card.background) && (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setShowPrompt((v) => !v)}
            className="inline-flex items-center gap-1 text-[11.5px] text-subtle hover:text-ink"
          >
            <Icon name="chevronRight" size={12} className={`transition-transform ${showPrompt ? 'rotate-90' : ''}`} />
            <span>{showPrompt ? '收起任务指令' : '查看子卡上下文与任务指令'}</span>
          </button>
          {showPrompt && (
            <div className="mt-1.5 max-h-44 overflow-y-auto whitespace-pre-wrap rounded-lg border border-line/70 bg-app/60 px-2.5 py-2 text-[12px] leading-relaxed text-subtle">
              {card.background ? `【背景】${card.background}\n\n` : ''}
              {card.prompt}
            </div>
          )}
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="offer-launch-tab-btn"
          disabled={launching !== null}
          onClick={() => void launch('tab')}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3 text-[12.5px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {launching === 'tab' ? <Spinner className="text-white" /> : <Icon name="plus" size={13} />}
          <span>新开子会话</span>
        </button>
        {desktop && (
          <button
            type="button"
            data-testid="offer-launch-split-btn"
            disabled={launching !== null}
            onClick={() => void launch('split')}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-app/80 px-3 text-[12.5px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
          >
            {launching === 'split' && <Spinner className="text-accent" />}
            <span>右侧分屏打开</span>
          </button>
        )}
      </div>
    </div>
  );
}

export const LinkedSessionView = memo(
  function LinkedSessionView({
    card,
    segKey,
    parentWorkerId,
    parentSessionId,
  }: {
    card: LinkedSessionCardModel;
    segKey: string;
    parentWorkerId: string;
    parentSessionId?: string;
  }) {
    const offerKey = card.proposalId || `${parentWorkerId}:${parentSessionId ?? ''}:${segKey}`;
    const [accepted, setAccepted] = useState<AcceptedOfferRecord | null>(() => {
      if (card.mode !== 'offer') return null;
      return loadAcceptedOffers()[offerKey] ?? null;
    });

    if (card.mode === 'spawned' && card.sessionId) {
      return (
        <SpawnedSessionCard
          workerId={card.workerId || parentWorkerId}
          sessionId={card.sessionId}
          fallbackTitle={card.title}
          fallbackLinkName={card.linkName}
          fallbackGitBranch={card.gitBranch}
          fallbackRuntime={card.runtime}
          parentWorkerId={parentWorkerId}
        />
      );
    }

    if (card.mode === 'offer') {
      if (accepted) {
        return (
          <SpawnedSessionCard
            workerId={accepted.workerId}
            sessionId={accepted.sessionId}
            fallbackTitle={accepted.title || card.title}
            fallbackLinkName={accepted.linkName || card.linkName}
            fallbackGitBranch={accepted.gitBranch || card.gitBranch}
            fallbackRuntime={card.runtime}
            parentWorkerId={parentWorkerId}
          />
        );
      }
      return (
        <OfferSessionCard
          card={card}
          offerKey={offerKey}
          parentWorkerId={parentWorkerId}
          parentSessionId={parentSessionId}
          onAccepted={setAccepted}
        />
      );
    }

    if (card.mode === 'error') {
      return (
        <div
          data-testid="linked-session-error-card"
          className="my-1.5 flex items-center gap-2 rounded-xl border border-red-400/40 bg-red-50/70 px-3.5 py-2.5 text-[13px] text-red-700 dark:bg-red-950/30 dark:text-red-300"
        >
          <Icon name="fork" size={13} className="shrink-0" />
          <span className="font-medium">{card.title}</span>
          <span className="text-red-600/90 dark:text-red-400">· 创建失败：{card.errorMessage || '未知错误'}</span>
        </div>
      );
    }

    // card.mode === 'spawning'
    return (
      <div
        data-testid="linked-session-spawning-card"
        className="my-1.5 flex items-center gap-2 rounded-xl border border-line bg-elev/60 px-3.5 py-2.5 text-[13px] text-subtle"
      >
        <Spinner className="text-accent" />
        <span>正在开启子会话</span>
        {card.linkName && (
          <span className="rounded bg-accent/12 px-1.5 py-0.5 font-mono text-[11px] text-accent">#{card.linkName}</span>
        )}
        <span className="min-w-0 flex-1 truncate font-medium text-ink">{card.title}</span>
        {card.branchName && (
          <span className="shrink-0 rounded bg-active px-1.5 py-0.5 font-mono text-[10.5px] text-subtle">
            ⎇ {card.branchName}
          </span>
        )}
      </div>
    );
  },
  (p, n) =>
    p.parentWorkerId === n.parentWorkerId &&
    p.parentSessionId === n.parentSessionId &&
    p.segKey === n.segKey &&
    sameLinkedSessionCard(p.card, n.card),
);

export const WrapUpView = memo(
  function WrapUpView({
    box,
    workerId,
    sessionId,
    canAct,
  }: {
    box: WrapUpBoxModel;
    workerId: string;
    sessionId?: string;
    canAct: boolean;
  }) {
    const [sendingIdx, setSendingIdx] = useState<number | null>(null);

    const triggerAction = async (idx: number, text: string) => {
      if (!sessionId || sendingIdx !== null) return;
      setSendingIdx(idx);
      try {
        await engine.send(workerId, sessionId, text);
      } catch (err) {
        reportError(err);
      } finally {
        setSendingIdx(null);
      }
    };

    return (
      <div
        data-testid="wrap-up-card"
        className="my-2.5 rounded-xl border border-line bg-elev/70 px-4 py-3 text-[13.5px] leading-relaxed"
      >
        {box.recap && <div className="text-subtle">{box.recap}</div>}
        {box.ask && !box.recap && <div className="font-medium text-ink">{box.ask}</div>}
        {box.actions.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {box.actions.map((act, idx) => {
              const primary = idx === 0;
              const disabled = !sessionId || !canAct || sendingIdx !== null;
              return (
                <button
                  key={`${idx}:${act.label}`}
                  type="button"
                  data-testid={`wrap-up-action-${idx}`}
                  disabled={disabled}
                  onClick={() => void triggerAction(idx, act.prompt || act.label)}
                  className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-medium transition-colors disabled:opacity-55 ${
                    primary
                      ? 'bg-ink text-app hover:opacity-90'
                      : 'border border-line bg-app/80 text-ink hover:bg-hover'
                  }`}
                >
                  {sendingIdx === idx && <Spinner className={primary ? 'text-app' : 'text-accent'} />}
                  <span>{act.label}</span>
                  {primary && canAct && (
                    <span className="ml-0.5 rounded bg-app/20 px-1 py-0.2 text-[10.5px] opacity-80">⌘↩</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  },
  (p, n) =>
    p.workerId === n.workerId &&
    p.sessionId === n.sessionId &&
    p.canAct === n.canAct &&
    sameWrapUpBox(p.box, n.box),
);
