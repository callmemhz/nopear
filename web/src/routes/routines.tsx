import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import {
  buildCronFromPreset,
  describeCronSchedule,
  detectLocalTimeZone,
  nextCronRunAt,
  parsePresetFromCron,
  ROUTINE_SESSION_MODE_LABELS,
  validateCronExpression,
  type CronCadencePreset,
} from '@nopear/core';
import {
  ROUTINE_SESSION_MODES,
  sessionKey,
  type AgentRuntime,
  type ApprovalMode,
  type Routine,
  type RoutineCreateInput,
  type RoutineRun,
  type RoutineRunStatus,
  type RoutineSessionMode,
  type ThinkingLevel,
} from '@nopear/protocol';
import { engine, useEngine } from '../engine';
import { writeClipboard } from '../components/CopyButton';
import { Icon } from '../components/Icons';
import { PageContainer, PageHeader } from '../components/PageHeader';
import { isDesktopApp } from '../lib/desktop';
import { relativeTime } from '../lib/format';
import { useWorkbench } from '../workbench/splitTree';
import { reportError } from './root';

const CADENCE_OPTIONS: Array<{ value: CronCadencePreset; label: string }> = [
  { value: 'daily', label: '每天' },
  { value: 'weekdays', label: '工作日' },
  { value: 'weekly', label: '每周' },
  { value: 'hourly', label: '每小时' },
  { value: 'custom', label: '自定义 Cron' },
  { value: 'manual', label: '仅手动 / Webhook' },
];

const WEEKDAY_OPTIONS = [
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' },
  { value: 6, label: '周六' },
  { value: 0, label: '周日' },
];

const RUNTIME_NAMES: Record<AgentRuntime, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  pi: 'NoPear API',
  grok: 'Grok CLI',
};

const RUN_STATUS_META: Record<RoutineRunStatus, { label: string; cls: string }> = {
  running: {
    label: '运行中',
    cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  },
  completed: {
    label: '已完成',
    cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  },
  queued_offline: {
    label: '离线待补跑',
    cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  },
  failed: {
    label: '失败',
    cls: 'bg-red-500/15 text-red-700 dark:text-red-300',
  },
};

interface StarterTemplate {
  id: string;
  title: string;
  badge: string;
  name: string;
  preset: CronCadencePreset;
  hour: number;
  minute: number;
  sessionMode: RoutineSessionMode;
  prompt: string;
}

const STARTER_TEMPLATES: StarterTemplate[] = [
  {
    id: 'rec-daily',
    title: '搜推 / 实验每日闭环迭代',
    badge: '推荐',
    name: '搜推每日实验评估与配方迭代',
    preset: 'daily',
    hour: 9,
    minute: 0,
    sessionMode: 'spawn_child',
    prompt:
      '今天是 {{date}}。请拉取过去 24 小时的曝光、点击、有效游玩时长与实验分桶指标，运行离线评测对比前一日基准，总结胜出或退化信号并给出今日新配方建议；最后调用 session_recap 写一句话结论并附上 ["采用新配方", "保持现状"] 快捷操作等我拍板。',
  },
  {
    id: 'ops-health',
    title: '每日服务健康与数据自检',
    badge: '巡检',
    name: '每日核心守护进程与埋点巡检',
    preset: 'daily',
    hour: 8,
    minute: 30,
    sessionMode: 'new_session',
    prompt:
      '执行 {{date}} 每日线上自检：核对核心后台守护任务心跳、最近 24 小时埋点入库量波动、错误日志尖峰与磁盘水位，正常则一句话报平安，异常则列出根因与修复命令。',
  },
  {
    id: 'webhook-eval',
    title: 'Webhook 数据归档触发任务',
    badge: '事件驱动',
    name: '数仓归档完成后自动跑离线跑分',
    preset: 'manual',
    hour: 9,
    minute: 0,
    sessionMode: 'reuse_session',
    prompt:
      '收到外部归档完成通知（{{datetime}}），请读取触发载荷中的分片路径运行离线评估脚本，并对比上一轮指标输出差异报告。',
  },
];

const pad2 = (n: number) => String(n).padStart(2, '0');

export function RoutinesPage() {
  const navigate = useNavigate();
  const desktop = isDesktopApp();
  const search = useSearch({ strict: false }) as { fromWorker?: string; fromSession?: string };

  const routinesMap = useEngine((s) => s.routines);
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const workerInfo = useEngine((s) => s.workerInfo);
  const projects = useEngine((s) => s.projects);
  const sessions = useEngine((s) => s.sessions);
  const sessionIndex = useEngine((s) => s.sessionIndex);
  const settings = useEngine((s) => s.settings);

  const routines = useMemo(
    () =>
      Object.values(routinesMap).sort(
        (a, b) => Number(b.enabled) - Number(a.enabled) || b.createdAt.localeCompare(a.createdAt),
      ),
    [routinesMap],
  );

  const machineList = useMemo(
    () =>
      Object.values(machines).sort(
        (a, b) =>
          Number(b.online && conn[b.workerId] !== 'offline') -
            Number(a.online && conn[a.workerId] !== 'offline') ||
          (a.label || a.workerId).localeCompare(b.label || b.workerId),
      ),
    [machines, conn],
  );
  const projectList = useMemo(
    () => Object.values(projects).filter((p) => !p.archived).sort((a, b) => a.name.localeCompare(b.name)),
    [projects],
  );

  useEffect(() => {
    void engine.refreshRoutines().catch(() => {});
  }, []);

  const defaultTz = useMemo(() => detectLocalTimeZone('Asia/Shanghai'), []);
  const defaultWorkerId = machineList[0]?.workerId ?? '';

  // Form state (used for creating or editing a Routine)
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [preset, setPreset] = useState<CronCadencePreset>('daily');
  const [hour, setHour] = useState(9);
  const [minute, setMinute] = useState(0);
  const [weekday, setWeekday] = useState(1);
  const [customCron, setCustomCron] = useState('0 9 * * *');
  const [timezone, setTimezone] = useState(defaultTz);
  const [workerId, setWorkerId] = useState(defaultWorkerId);
  const [projectId, setProjectId] = useState('');
  const [cwd, setCwd] = useState('');
  const [runtime, setRuntime] = useState<AgentRuntime>('claude');
  const [model, setModel] = useState('');
  const [thinking, setThinking] = useState<ThinkingLevel>('medium');
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('yolo');
  const [sessionMode, setSessionMode] = useState<RoutineSessionMode>('spawn_child');
  const [anchorSessionId, setAnchorSessionId] = useState('');
  const [useWorktree, setUseWorktree] = useState(false);
  const [catchUpOffline, setCatchUpOffline] = useState(true);
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);

  // Per-routine UI state (runs drawer, webhook drawer, running indicator, copy state)
  const [expandedRunsId, setExpandedRunsId] = useState<string | null>(null);
  const [runsByRoutine, setRunsByRoutine] = useState<Record<string, RoutineRun[]>>({});
  const [loadingRunsId, setLoadingRunsId] = useState<string | null>(null);
  const [webhookOpenId, setWebhookOpenId] = useState<string | null>(null);
  const [runningNowId, setRunningNowId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!workerId && defaultWorkerId) setWorkerId(defaultWorkerId);
  }, [workerId, defaultWorkerId]);

  const openSessionTarget = useCallback(
    (wId: string, sId: string) => {
      if (desktop) {
        useWorkbench.getState().openSession({ workerId: wId, sessionId: sId });
        void navigate({ to: '/' });
      } else {
        void navigate({ to: '/s/$workerId/$sessionId', params: { workerId: wId, sessionId: sId } });
      }
    },
    [desktop, navigate],
  );

  // Pre-fill when jumping from SessionMoreMenu ("设为例行任务…")
  const [appliedSeed, setAppliedSeed] = useState('');
  useEffect(() => {
    if (!search.fromWorker || !search.fromSession) return;
    const seedKey = `${search.fromWorker}/${search.fromSession}`;
    if (appliedSeed === seedKey) return;
    setAppliedSeed(seedKey);

    const liveSess = sessions[search.fromWorker]?.[search.fromSession];
    const idxSess = sessionIndex[sessionKey(search.fromWorker, search.fromSession)];
    const baseTitle = (liveSess?.title || idxSess?.title || '每日迭代').trim();

    setEditingId(null);
    setName(`${baseTitle} · 每日迭代`);
    setWorkerId(search.fromWorker);
    setProjectId(liveSess?.projectId ?? idxSess?.projectId ?? '');
    setCwd(liveSess?.cwd ?? idxSess?.cwd ?? '');
    setRuntime((liveSess?.runtime ?? idxSess?.runtime ?? 'claude') as AgentRuntime);
    setModel(liveSess?.model ?? idxSess?.model ?? '');
    setThinking(liveSess?.thinking ?? 'medium');
    setApprovalMode(liveSess?.approvalMode ?? 'yolo');
    setSessionMode('spawn_child');
    setAnchorSessionId(search.fromSession);
    setPreset('daily');
    setHour(9);
    setMinute(0);
    setPrompt(
      '今天是 {{date}}。请延续主线进展，检查最新线上数据/实验指标并推进今日一轮迭代，完成后调用 session_recap 汇总今日结论与待拍板选项。',
    );
    setFormOpen(true);
  }, [search.fromWorker, search.fromSession, appliedSeed, sessions, sessionIndex]);

  const startCreate = (tpl?: StarterTemplate) => {
    setEditingId(null);
    setName(tpl?.name ?? '');
    setPrompt(tpl?.prompt ?? '');
    setPreset(tpl?.preset ?? 'daily');
    setHour(tpl?.hour ?? 9);
    setMinute(tpl?.minute ?? 0);
    setWeekday(1);
    setCustomCron('0 9 * * *');
    setTimezone(defaultTz);
    const w = workerId || defaultWorkerId;
    setWorkerId(w);
    setRuntime('claude');
    setModel('');
    setThinking('medium');
    setApprovalMode('yolo');
    setSessionMode(tpl?.sessionMode ?? 'spawn_child');
    setAnchorSessionId('');
    setUseWorktree(false);
    setCatchUpOffline(true);
    setEnabled(true);
    setFormOpen(true);
  };

  const startEdit = (r: Routine) => {
    const parsed = parsePresetFromCron(r.cronExpr);
    setEditingId(r.id);
    setName(r.name);
    setPrompt(r.prompt);
    setPreset(parsed.preset);
    setHour(parsed.hour);
    setMinute(parsed.minute);
    setWeekday(parsed.weekday);
    setCustomCron(r.cronExpr ?? '0 9 * * *');
    setTimezone(r.timezone || defaultTz);
    setWorkerId(r.workerId);
    setProjectId(r.projectId ?? '');
    setCwd(r.cwd);
    setRuntime(r.runtime);
    setModel(r.model);
    setThinking(r.thinking);
    setApprovalMode(r.approvalMode);
    setSessionMode(r.sessionMode);
    setAnchorSessionId(r.anchorSessionId ?? '');
    setUseWorktree(r.useWorktree);
    setCatchUpOffline(r.catchUpOffline);
    setEnabled(r.enabled);
    setFormOpen(true);
  };

  const effectiveCron = useMemo(
    () => buildCronFromPreset({ preset, hour, minute, weekday, customCron }),
    [preset, hour, minute, weekday, customCron],
  );
  const cronError = useMemo(() => validateCronExpression(effectiveCron), [effectiveCron]);
  const previewNextRun = useMemo(
    () => (!cronError && effectiveCron ? nextCronRunAt(effectiveCron, timezone) : null),
    [cronError, effectiveCron, timezone],
  );

  // Candidate parent sessions on the selected worker for `spawn_child`
  const workerSessions = useMemo(() => {
    if (!workerId) return [];
    const out: Array<{ id: string; title: string }> = [];
    const seen = new Set<string>();
    for (const s of Object.values(sessions[workerId] ?? {})) {
      if (s.archived || s.parentSessionId) continue;
      seen.add(s.id);
      out.push({ id: s.id, title: s.title || s.id });
    }
    for (const s of Object.values(sessionIndex)) {
      if (s.workerId !== workerId || s.parentSessionId || seen.has(s.sessionId)) continue;
      seen.add(s.sessionId);
      out.push({ id: s.sessionId, title: s.title || s.sessionId });
    }
    return out.slice(0, 60);
  }, [workerId, sessions, sessionIndex]);

  const availableRuntimes = useMemo(() => {
    const info = workerId ? workerInfo[workerId] : undefined;
    if (info?.runtimes && info.runtimes.length > 0) {
      return info.runtimes;
    }
    return (['claude', 'codex', 'agy', 'pi', 'grok'] as AgentRuntime[]).map((id) => ({
      id,
      name: RUNTIME_NAMES[id],
      available: true,
      defaultModel: '',
      models: [],
    }));
  }, [workerId, workerInfo]);

  const handleProjectChange = (nextPid: string) => {
    setProjectId(nextPid);
    if (nextPid && workerId) {
      const p = projects[nextPid];
      if (p?.paths[workerId] && !cwd.trim()) {
        setCwd(p.paths[workerId]!);
      }
    }
  };

  const handleSubmit = async () => {
    if (!name.trim() || !prompt.trim() || !workerId || cronError) return;
    setSaving(true);
    try {
      const payload: RoutineCreateInput = {
        name: name.trim(),
        prompt: prompt.trim(),
        workerId,
        enabled,
        cronExpr: effectiveCron,
        timezone: timezone.trim() || defaultTz,
        projectId: projectId || null,
        cwd: cwd.trim(),
        runtime,
        model: model.trim(),
        thinking,
        approvalMode,
        sessionMode,
        anchorSessionId: sessionMode === 'spawn_child' ? anchorSessionId.trim() || null : null,
        useWorktree,
        catchUpOffline,
      };
      if (editingId) {
        await engine.updateRoutine(editingId, payload);
      } else {
        await engine.createRoutine(payload);
      }
      setFormOpen(false);
      setEditingId(null);
    } catch (err) {
      reportError(err);
    } finally {
      setSaving(false);
    }
  };

  const loadRuns = useCallback(async (routineId: string) => {
    setLoadingRunsId(routineId);
    try {
      const list = await engine.listRoutineRuns(routineId, 20);
      setRunsByRoutine((prev) => ({ ...prev, [routineId]: list }));
    } catch (err) {
      reportError(err);
    } finally {
      setLoadingRunsId((cur) => (cur === routineId ? null : cur));
    }
  }, []);

  const toggleRunsDrawer = (routineId: string) => {
    if (expandedRunsId === routineId) {
      setExpandedRunsId(null);
      return;
    }
    setExpandedRunsId(routineId);
    void loadRuns(routineId);
  };

  const handleRunNow = async (r: Routine) => {
    if (runningNowId) return;
    setRunningNowId(r.id);
    try {
      const { run } = await engine.runRoutine(r.id);
      setRunsByRoutine((prev) => ({
        ...prev,
        [r.id]: [run, ...(prev[r.id] ?? []).filter((x) => x.id !== run.id)],
      }));
      setExpandedRunsId(r.id);
      if (run.sessionId) {
        openSessionTarget(run.workerId, run.sessionId);
      }
    } catch (err) {
      reportError(err);
    } finally {
      setRunningNowId(null);
    }
  };

  const copyWithFeedback = (key: string, text: string) => {
    void writeClipboard(text).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400);
    });
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="例行任务"
        actions={
          !formOpen ? (
            <button
              type="button"
              data-testid="new-routine-btn"
              className="btn-primary text-xs"
              onClick={() => startCreate()}
            >
              <Icon name="plus" size={14} />
              新建例行任务
            </button>
          ) : undefined
        }
      />

      <PageContainer className="space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="hidden text-xl font-semibold tracking-tight md:block">
              例行任务（Routines & Automations）
            </h1>
            <p className="muted mt-1 text-xs">
              云端 24/7 按时调度或由外部 Webhook 事件触发。推荐日常策略/推荐系统迭代使用「挂在主会话下每日开子卡」，跨天自动感知前序结论且侧边栏整洁不乱。
            </p>
          </div>
          {!formOpen && (
            <button
              type="button"
              className="btn-primary hidden text-xs md:inline-flex"
              onClick={() => startCreate()}
            >
              <Icon name="plus" size={14} />
              新建例行任务
            </button>
          )}
        </div>

        {settings?.e2e && (
          <div className="card border-amber-300 bg-amber-50/60 p-3.5 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
            当前账号开启了端到端加密（E2E），云端无法在后台无人值守代发会话消息；如需使用云端定时例行任务，请先在设置中关闭 E2E。
          </div>
        )}

        {/* Quick Starter Templates when empty and form closed */}
        {!formOpen && routines.length === 0 && (
          <div className="space-y-3">
            <div className="text-xs font-medium text-subtle">从常用模板一键开始：</div>
            <div className="grid gap-3 sm:grid-cols-3">
              {STARTER_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  data-testid={`routine-template-${tpl.id}`}
                  onClick={() => startCreate(tpl)}
                  className="card flex flex-col items-start gap-2 p-4 text-left transition-colors hover:border-accent/50 hover:bg-hover"
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-ink">{tpl.title}</span>
                    <span className="rounded-full bg-accent/12 px-2 py-0.5 text-[10.5px] font-medium text-accent">
                      {tpl.badge}
                    </span>
                  </div>
                  <p className="muted line-clamp-3 text-xs leading-relaxed">{tpl.prompt}</p>
                  <span className="mt-auto pt-1 text-[11.5px] font-medium text-accent">
                    使用此模板 →
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Create / Edit Routine Composer Card */}
        {formOpen && (
          <section data-testid="routine-form" className="card space-y-4 p-4 md:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
              <div className="text-sm font-semibold">
                {editingId ? '编辑例行任务' : '新建例行任务'}
              </div>
              {!editingId && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                  <span className="muted">套用模板：</span>
                  {STARTER_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => {
                        setName(tpl.name);
                        setPrompt(tpl.prompt);
                        setPreset(tpl.preset);
                        setHour(tpl.hour);
                        setMinute(tpl.minute);
                        setSessionMode(tpl.sessionMode);
                      }}
                      className="rounded-full border border-line bg-app px-2.5 py-0.5 text-subtle hover:bg-hover hover:text-ink"
                    >
                      {tpl.title}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 1. Name & Enabled */}
            <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-ink">任务名称</span>
                <input
                  data-testid="routine-name-input"
                  className="input text-sm"
                  placeholder="如：搜推每日实验评估与配方迭代"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label className="flex h-9 items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
                启用自动调度
              </label>
            </div>

            {/* 2. Cadence & Schedule */}
            <div className="space-y-2.5 rounded-xl border border-line bg-app/60 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-ink">触发时间与频率</span>
                <span className="font-mono text-[11.5px] text-subtle">
                  {cronError ? (
                    <span className="text-red-500">{cronError}</span>
                  ) : effectiveCron ? (
                    <>
                      {describeCronSchedule(effectiveCron, timezone)}
                      {previewNextRun && ` · 下次运行 ${new Date(previewNextRun).toLocaleString()}`}
                    </>
                  ) : (
                    '仅手动点「立即试跑」或通过 Webhook URL 触发'
                  )}
                </span>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {CADENCE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setPreset(opt.value)}
                    className={`rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                      preset === opt.value
                        ? 'border-accent bg-accent/12 font-medium text-accent'
                        : 'border-line bg-panel text-subtle hover:bg-hover hover:text-ink'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {preset !== 'manual' && (
                <div className="flex flex-wrap items-end gap-3 pt-1 text-xs">
                  {preset === 'weekly' && (
                    <label className="flex flex-col gap-1">
                      <span className="muted">星期</span>
                      <select
                        className="input h-8 py-0 text-xs"
                        value={weekday}
                        onChange={(e) => setWeekday(Number(e.target.value))}
                      >
                        {WEEKDAY_OPTIONS.map((w) => (
                          <option key={w.value} value={w.value}>
                            {w.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  {(preset === 'daily' || preset === 'weekdays' || preset === 'weekly') && (
                    <label className="flex flex-col gap-1">
                      <span className="muted">执行时刻</span>
                      <input
                        type="time"
                        className="input h-8 py-0 font-mono text-xs"
                        value={`${pad2(hour)}:${pad2(minute)}`}
                        onChange={(e) => {
                          const [h, m] = e.target.value.split(':').map(Number);
                          if (Number.isFinite(h)) setHour(h!);
                          if (Number.isFinite(m)) setMinute(m!);
                        }}
                      />
                    </label>
                  )}

                  {preset === 'hourly' && (
                    <label className="flex flex-col gap-1">
                      <span className="muted">每小时第几分钟（0–59）</span>
                      <input
                        type="number"
                        min={0}
                        max={59}
                        className="input h-8 w-24 py-0 font-mono text-xs"
                        value={minute}
                        onChange={(e) => setMinute(Math.max(0, Math.min(59, Number(e.target.value) || 0)))}
                      />
                    </label>
                  )}

                  {preset === 'custom' && (
                    <label className="flex min-w-[220px] flex-1 flex-col gap-1">
                      <span className="muted">5 段 Cron 表达式（分 时 日 月 周）</span>
                      <input
                        className="input h-8 py-0 font-mono text-xs"
                        placeholder="0 9 * * 1-5"
                        value={customCron}
                        onChange={(e) => setCustomCron(e.target.value)}
                      />
                    </label>
                  )}

                  <label className="flex flex-col gap-1">
                    <span className="muted">时区（IANA）</span>
                    <input
                      className="input h-8 w-40 py-0 font-mono text-xs"
                      value={timezone}
                      onChange={(e) => setTimezone(e.target.value)}
                    />
                  </label>
                </div>
              )}
            </div>

            {/* 3. Target Machine, Project, CWD, Runtime */}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-ink">执行机器</span>
                <select
                  className="input h-9 py-0 text-xs"
                  value={workerId}
                  onChange={(e) => setWorkerId(e.target.value)}
                >
                  {machineList.length === 0 && <option value="">暂无已绑定机器</option>}
                  {machineList.map((m) => {
                    const isOn = m.online && conn[m.workerId] !== 'offline';
                    return (
                      <option key={m.workerId} value={m.workerId}>
                        {isOn ? '🟢 ' : '⚪ '}
                        {m.label || m.workerId}
                      </option>
                    );
                  })}
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-ink">归属项目</span>
                <select
                  className="input h-9 py-0 text-xs"
                  value={projectId}
                  onChange={(e) => handleProjectChange(e.target.value)}
                >
                  <option value="">无项目</option>
                  {projectList.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs sm:col-span-2">
                <span className="font-medium text-ink">工作目录（cwd）</span>
                <input
                  className="input h-9 font-mono text-xs"
                  placeholder="留空则使用项目路径或机器默认目录"
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                />
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-ink">Agent 引擎</span>
                <select
                  className="input h-9 py-0 text-xs"
                  value={runtime}
                  onChange={(e) => setRuntime(e.target.value as AgentRuntime)}
                >
                  {availableRuntimes.map((rt) => (
                    <option key={rt.id} value={rt.id}>
                      {rt.name || RUNTIME_NAMES[rt.id]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-ink">模型（可选）</span>
                <input
                  className="input h-9 font-mono text-xs"
                  placeholder="留空用该引擎默认模型"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                />
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-ink">思考强度</span>
                <select
                  className="input h-9 py-0 text-xs"
                  value={thinking}
                  onChange={(e) => setThinking(e.target.value as ThinkingLevel)}
                >
                  <option value="off">关闭</option>
                  <option value="low">低</option>
                  <option value="medium">中</option>
                  <option value="high">高</option>
                  <option value="xhigh">极高</option>
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-ink">无人值守权限</span>
                <select
                  className="input h-9 py-0 text-xs"
                  value={approvalMode}
                  onChange={(e) => setApprovalMode(e.target.value as ApprovalMode)}
                >
                  <option value="yolo">全自动执行（YOLO，推荐）</option>
                  <option value="autoEdits">自动改文件（命令需确认）</option>
                  <option value="plan">只读分析与规划（Plan）</option>
                </select>
              </label>
            </div>

            {/* 4. Session Organization Mode */}
            <div className="space-y-2">
              <div className="text-xs font-medium text-ink">每次运行如何组织会话？</div>
              <div className="grid gap-2 sm:grid-cols-3">
                {ROUTINE_SESSION_MODES.map((m) => {
                  const meta = ROUTINE_SESSION_MODE_LABELS[m];
                  const active = sessionMode === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setSessionMode(m)}
                      className={`flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition-colors ${
                        active
                          ? 'border-accent bg-accent/10'
                          : 'border-line bg-app/50 hover:bg-hover'
                      }`}
                    >
                      <span className="text-xs font-semibold text-ink">{meta.title}</span>
                      <span className="muted text-[11px] leading-relaxed">{meta.hint}</span>
                    </button>
                  );
                })}
              </div>

              {sessionMode === 'spawn_child' && (
                <label className="mt-2 flex flex-col gap-1 text-xs">
                  <span className="muted">
                    绑定主线母会话（可选：留空则第 1 次运行时自动创建主线会话，后续每日运行自动挂在它下面）
                  </span>
                  <select
                    className="input h-9 py-0 text-xs"
                    value={anchorSessionId}
                    onChange={(e) => setAnchorSessionId(e.target.value)}
                  >
                    <option value="">✨ 首次运行时自动新建主线母会话</option>
                    {anchorSessionId && !workerSessions.some((s) => s.id === anchorSessionId) && (
                      <option value={anchorSessionId}>{anchorSessionId}</option>
                    )}
                    {workerSessions.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.title} ({s.id.slice(0, 12)})
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>

            {/* 5. Prompt Template */}
            <label className="flex flex-col gap-1.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-medium text-ink">每次执行的指令（Prompt）</span>
                <span className="font-mono text-[11px] text-subtle">
                  可用变量：{'{{date}}'} · {'{{datetime}}'} · {'{{trigger}}'} · {'{{payload}}'}
                </span>
              </div>
              <textarea
                data-testid="routine-prompt-input"
                rows={5}
                className="input resize-y py-2 text-[13px] leading-relaxed"
                placeholder="写清每次运行要查的数据源、评估动作与汇报格式…"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </label>

            {/* 6. Extra Toggles & Save Actions */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
              <div className="flex flex-wrap items-center gap-4 text-xs text-subtle">
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={catchUpOffline}
                    onChange={(e) => setCatchUpOffline(e.target.checked)}
                  />
                  机器离线错过定时点时，上线后自动补跑一次
                </label>
                {sessionMode !== 'reuse_session' && (
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={useWorktree}
                      onChange={(e) => setUseWorktree(e.target.checked)}
                    />
                    在独立 Git Worktree 分支中运行
                  </label>
                )}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="btn-ghost text-xs"
                  onClick={() => {
                    setFormOpen(false);
                    setEditingId(null);
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="routine-submit-btn"
                  className="btn-primary text-xs"
                  disabled={saving || !name.trim() || !prompt.trim() || !workerId || Boolean(cronError)}
                  onClick={() => void handleSubmit()}
                >
                  {saving ? '保存中…' : editingId ? '保存修改' : '创建例行任务'}
                </button>
              </div>
            </div>
          </section>
        )}

        {/* Routine Cards List */}
        <div className="space-y-3">
          {routines.map((r) => {
            const machine = machines[r.workerId];
            const isOnline = Boolean(machine?.online && conn[r.workerId] !== 'offline');
            const proj = r.projectId ? projects[r.projectId] : undefined;
            const statusMeta = r.lastRunStatus ? RUN_STATUS_META[r.lastRunStatus] : null;
            const runsOpen = expandedRunsId === r.id;
            const webhookOpen = webhookOpenId === r.id;
            const runs = runsByRoutine[r.id] ?? [];
            const curlCmd = `curl -X POST '${r.webhookUrl}' -H 'Content-Type: application/json' -d '{"note":"manual trigger"}'`;

            return (
              <article key={r.id} data-testid={`routine-card-${r.id}`} className="card overflow-hidden">
                <div className="flex flex-col gap-3 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2.5">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[15px] font-semibold text-ink">{r.name}</span>
                        <span className="rounded-md bg-active px-2 py-0.5 font-mono text-[11px] font-medium text-ink">
                          ⏰ {describeCronSchedule(r.cronExpr, r.timezone)}
                        </span>
                        <span className="rounded-md bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent">
                          {r.sessionMode === 'spawn_child'
                            ? '⑂ 每日派生子卡'
                            : r.sessionMode === 'reuse_session'
                              ? '↻ 连续同会话'
                              : '✦ 独立新会话'}
                        </span>
                        {statusMeta && (
                          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusMeta.cls}`}>
                            {statusMeta.label}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-subtle">
                        <span className="inline-flex items-center gap-1">
                          <span className={`h-1.5 w-1.5 rounded-full ${isOnline ? 'bg-emerald-500' : 'bg-zinc-400'}`} />
                          {machine?.label || r.workerId}
                        </span>
                        <span>· {RUNTIME_NAMES[r.runtime] || r.runtime}</span>
                        {proj && <span>· 📁 {proj.name}</span>}
                        {r.cwd && <span className="truncate font-mono text-[11px] text-faint">· {r.cwd}</span>}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <label className="flex cursor-pointer items-center gap-1.5 text-xs text-subtle">
                        <input
                          type="checkbox"
                          checked={r.enabled}
                          onChange={() =>
                            void engine.updateRoutine(r.id, { enabled: !r.enabled }).catch(reportError)
                          }
                        />
                        <span>{r.enabled ? '启用中' : '已暂停'}</span>
                      </label>
                      <button
                        type="button"
                        data-testid={`routine-run-now-${r.id}`}
                        disabled={runningNowId === r.id}
                        onClick={() => void handleRunNow(r)}
                        className="btn-primary px-2.5 py-1 text-xs"
                      >
                        <Icon name="play" size={12} />
                        {runningNowId === r.id ? '启动中…' : '立即试跑'}
                      </button>
                    </div>
                  </div>

                  <p className="line-clamp-2 rounded-lg bg-app/70 px-3 py-2 text-xs leading-relaxed text-subtle">
                    {r.prompt}
                  </p>

                  {r.lastError && (
                    <div className="rounded-lg bg-red-500/10 px-3 py-1.5 text-xs text-red-600 dark:text-red-400">
                      上次异常：{r.lastError}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-subtle">
                    <div className="flex flex-wrap items-center gap-3">
                      {r.enabled && r.nextRunAt ? (
                        <span>下次触发：{new Date(r.nextRunAt).toLocaleString()}</span>
                      ) : (
                        <span>{r.enabled ? '等待手动或 Webhook 触发' : '定时已暂停'}</span>
                      )}
                      {r.lastRunAt && <span>· 上次运行 {relativeTime(r.lastRunAt)}</span>}
                      {r.anchorSessionId && (
                        <button
                          type="button"
                          onClick={() => openSessionTarget(r.workerId, r.anchorSessionId!)}
                          className="font-medium text-accent hover:underline"
                        >
                          打开主线母会话 →
                        </button>
                      )}
                      {!r.anchorSessionId && r.lastSessionId && (
                        <button
                          type="button"
                          onClick={() => openSessionTarget(r.workerId, r.lastSessionId!)}
                          className="font-medium text-accent hover:underline"
                        >
                          进入最近会话 →
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => toggleRunsDrawer(r.id)}
                        className={`btn-ghost px-2 py-1 text-xs ${runsOpen ? 'bg-active text-ink' : ''}`}
                      >
                        运行记录
                      </button>
                      <button
                        type="button"
                        onClick={() => setWebhookOpenId(webhookOpen ? null : r.id)}
                        className={`btn-ghost px-2 py-1 text-xs ${webhookOpen ? 'bg-active text-ink' : ''}`}
                      >
                        Webhook
                      </button>
                      <button
                        type="button"
                        onClick={() => startEdit(r)}
                        className="btn-ghost px-2 py-1 text-xs"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (!confirm(`删除例行任务「${r.name}」？（已生成的历史会话不会被删除）`)) return;
                          void engine.deleteRoutine(r.id).catch(reportError);
                        }}
                        className="btn-ghost px-2 py-1 text-xs text-red-500 hover:text-red-600"
                      >
                        删除
                      </button>
                    </div>
                  </div>
                </div>

                {/* Webhook Trigger Drawer */}
                {webhookOpen && (
                  <div className="space-y-2 border-t border-line bg-app/50 px-4 py-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-ink">
                        外部事件 Webhook 触发地址（POST JSON 自动注入 {'{{payload}}'}）
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          className="btn-ghost px-2 py-0.5 text-xs"
                          onClick={() => copyWithFeedback(`url:${r.id}`, r.webhookUrl)}
                        >
                          {copiedKey === `url:${r.id}` ? '已复制 URL' : '复制 URL'}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost px-2 py-0.5 text-xs"
                          onClick={() => copyWithFeedback(`curl:${r.id}`, curlCmd)}
                        >
                          {copiedKey === `curl:${r.id}` ? '已复制 curl' : '复制 curl'}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost px-2 py-0.5 text-xs text-amber-600 dark:text-amber-400"
                          onClick={() => {
                            if (!confirm('重置 Webhook 密钥后旧地址将失效，确认重置？')) return;
                            void engine.rotateRoutineWebhook(r.id).catch(reportError);
                          }}
                        >
                          重置密钥
                        </button>
                      </div>
                    </div>
                    <pre className="overflow-x-auto rounded-lg bg-code p-2.5 font-mono text-[11px]">{curlCmd}</pre>
                  </div>
                )}

                {/* Run History Drawer */}
                {runsOpen && (
                  <div className="space-y-2 border-t border-line bg-app/40 px-4 py-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-ink">最近运行记录（Runs）</span>
                      <button
                        type="button"
                        className="btn-ghost px-2 py-0.5 text-xs"
                        onClick={() => void loadRuns(r.id)}
                      >
                        <Icon name="refresh" size={12} />
                        刷新
                      </button>
                    </div>
                    {loadingRunsId === r.id && runs.length === 0 ? (
                      <p className="muted py-2">加载中…</p>
                    ) : runs.length === 0 ? (
                      <p className="muted py-2">还没有运行记录，可点击右上角「立即试跑」验证一次。</p>
                    ) : (
                      <div className="divide-y divide-line rounded-lg border border-line bg-panel">
                        {runs.map((run) => {
                          const sm = RUN_STATUS_META[run.status];
                          return (
                            <div
                              key={run.id}
                              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                            >
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className={`rounded-full px-2 py-0.2 text-[10.5px] font-medium ${sm.cls}`}>
                                    {sm.label}
                                  </span>
                                  <span className="font-medium text-ink">
                                    {run.sessionTitle || r.name}
                                  </span>
                                  <span className="muted text-[11px]">
                                    {run.trigger === 'schedule'
                                      ? '定时触发'
                                      : run.trigger === 'webhook'
                                        ? 'Webhook'
                                        : '手动试跑'}{' '}
                                    · {relativeTime(run.triggeredAt)}
                                  </span>
                                </div>
                                {(run.summary || run.error) && (
                                  <div
                                    className={`truncate text-[11.5px] ${
                                      run.error ? 'text-red-500' : 'text-subtle'
                                    }`}
                                  >
                                    {run.error || run.summary}
                                  </div>
                                )}
                              </div>
                              {run.sessionId && (
                                <button
                                  type="button"
                                  onClick={() => openSessionTarget(run.workerId, run.sessionId!)}
                                  className="shrink-0 rounded-md border border-line px-2.5 py-1 text-[11.5px] font-medium text-accent hover:bg-hover"
                                >
                                  进入会话 →
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </PageContainer>
    </div>
  );
}
