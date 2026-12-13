import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import type { AgentRuntime, ApprovalMode, Attachment, ThinkingLevel } from '@nopear/protocol';
import { clampThinkingForRuntime, pickProjectSessionDefaults } from '@nopear/core';
import { engine, useEngine } from '../engine';
import { ModelPicker } from '../components/ModelPicker';
import { AttachmentChips, AttachmentPicker } from '../components/Composer';
import { DirPicker } from '../components/DirPicker';
import { Icon, Spinner } from '../components/Icons';
import { PageHeader } from '../components/PageHeader';
import { SelectMenu, type SelectOption } from '../components/SelectMenu';
import { usePasteAttachments } from '../lib/usePasteAttachments';

/** Temporary draft chat view for starting a new session without a modal dialog. */
export function NewSessionPage() {
  const search = useSearch({ strict: false }) as { workerId?: string; projectId?: string };
  return <NewSessionView initialWorkerId={search.workerId} initialProjectId={search.projectId} />;
}

export function NewSessionView({
  initialWorkerId,
  initialProjectId,
  embedded = false,
  onCreated,
}: {
  initialWorkerId?: string;
  initialProjectId?: string;
  embedded?: boolean;
  onCreated?: (workerId: string, sessionId: string) => void;
}) {
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const infos = useEngine((s) => s.workerInfo);
  const projects = useEngine((s) => s.projects);
  const sessions = useEngine((s) => s.sessions);

  const online = useMemo(
    () => Object.values(machines).filter((m) => m.online && conn[m.workerId] !== 'offline'),
    [machines, conn],
  );
  const allSessions = useMemo(
    () => Object.values(sessions).flatMap((m) => Object.values(m)),
    [sessions],
  );
  const { activeProjects, archivedProjects } = useMemo(() => {
    const sorted = Object.values(projects).sort((a, b) => a.name.localeCompare(b.name));
    return {
      activeProjects: sorted.filter((p) => !p.archived),
      archivedProjects: sorted.filter((p) => p.archived),
    };
  }, [projects]);

  const [projectId, setProjectId] = useState(initialProjectId ?? '');
  const projectPath = (w: string, pid = projectId) => (pid && projects[pid]?.paths[w]) || '';

  const [workerId, setWorkerId] = useState(() =>
    (initialWorkerId && online.some((m) => m.workerId === initialWorkerId) ? initialWorkerId : online[0]?.workerId) ?? '');
  const info = infos[workerId];
  const runtimes = info?.runtimes;

  const [runtime, setRuntime] = useState<AgentRuntime>('pi');
  const [cwd, setCwd] = useState(() => projectPath(workerId));
  const [model, setModel] = useState('');
  const [thinking, setThinking] = useState<ThinkingLevel>('high');
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('yolo');
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [browsingDir, setBrowsingDir] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const navigate = useNavigate();

  const attach = usePasteAttachments({
    current: attachments,
    onAdd: (a) => setAttachments((prev) => [...prev, ...a]),
    onError: setErr,
  });

  // Sync URL search params / prefill when user clicks "+" on a different project in sidebar while already on /new
  useEffect(() => {
    if (initialProjectId !== undefined) {
      setProjectId(initialProjectId);
      const targetWorker = (initialWorkerId && online.some((m) => m.workerId === initialWorkerId)) ? initialWorkerId : workerId;
      if (initialWorkerId && online.some((m) => m.workerId === initialWorkerId)) setWorkerId(initialWorkerId);
      const p = targetWorker ? projects[initialProjectId]?.paths[targetWorker] : '';
      if (p) setCwd(p);
    }
  }, [initialProjectId, initialWorkerId]);

  const selectedOnline = online.some((m) => m.workerId === workerId);
  useEffect(() => {
    if (!selectedOnline && online[0]) setWorkerId(online[0].workerId);
  }, [online, selectedOnline]);

  const appliedScope = useRef<string | null>(null);
  const appliedProjectDefaults = useRef(false);
  const userTouchedModel = useRef(false);

  useEffect(() => {
    if (!info) return;
    const scope = `${workerId}::${projectId}`;
    const scopeChanged = appliedScope.current !== scope;
    if (!scopeChanged && (appliedProjectDefaults.current || userTouchedModel.current || !projectId)) return;

    const projectDefaults = projectId
      ? pickProjectSessionDefaults(allSessions, projectId, {
          workerId,
          runtimes: info.runtimes,
          defaultModel: info.defaultModel,
          defaultThinking: info.defaultThinking,
        })
      : null;

    if (!scopeChanged && !projectDefaults) return;

    if (scopeChanged) {
      appliedScope.current = scope;
      userTouchedModel.current = false;
      setCwd(projectPath(workerId, projectId) || info.defaultCwd);
    }

    if (projectDefaults) {
      appliedProjectDefaults.current = true;
      setRuntime(projectDefaults.runtime);
      setModel(projectDefaults.model);
      setThinking(projectDefaults.thinking);
      if (projectDefaults.approvalMode) setApprovalMode(projectDefaults.approvalMode);
    } else {
      appliedProjectDefaults.current = false;
      const firstAvail = info.runtimes?.find((r) => r.available && r.id !== 'pi') ?? info.runtimes?.find((r) => r.available);
      const nextRt = firstAvail?.id ?? 'pi';
      setRuntime(nextRt);
      setModel(firstAvail ? firstAvail.defaultModel : info.defaultModel);
      setThinking(clampThinkingForRuntime(nextRt, info.defaultThinking));
    }
  }, [info, workerId, projectId, allSessions]);

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    const max = Math.max(160, Math.round(window.innerHeight * 0.4));
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [text]);

  const switchRuntime = (next: AgentRuntime) => {
    userTouchedModel.current = true;
    setRuntime(next);
    const rt = runtimes?.find((r) => r.id === next);
    if (rt) setModel(rt.defaultModel);
    setThinking((prev) => clampThinkingForRuntime(next, prev));
  };

  const canSend = !busy && selectedOnline && (text.trim() !== '' || attachments.length > 0);

  const submit = async () => {
    if (!canSend) return;
    setBusy(true);
    setErr(null);
    try {
      const args: Parameters<typeof engine.createSession>[1] = { text, thinking };
      if (runtime !== 'pi') {
        args.runtime = runtime;
        args.approvalMode = approvalMode;
      }
      if (cwd.trim()) args.cwd = cwd.trim();
      if (projectId) args.projectId = projectId;
      if (model) args.model = model;
      if (attachments.length) args.attachments = attachments;
      const s = await engine.createSession(workerId, args);
      if (onCreated) {
        onCreated(workerId, s.id);
      } else {
        void navigate({ to: '/s/$workerId/$sessionId', params: { workerId, sessionId: s.id }, replace: true });
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col">
      {!embedded && <PageHeader title="新会话" />}

      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
        {online.length === 0 ? (
          <div className="max-w-sm space-y-2">
            <div className="text-sm font-medium">没有在线的机器</div>
            <p className="muted text-xs">先在「机器」页认领一台并让它的 worker 在线。</p>
            <Link to="/machines" className="btn-primary mt-2 inline-flex">去认领机器</Link>
          </div>
        ) : (
          <div className="max-w-md space-y-1.5">
            <div className="text-[16px] font-medium text-ink/90">开始一段新对话</div>
            <p className="muted text-xs">在下方选好执行机器、目录和 Agent 引擎，直接发送即可开始。</p>
          </div>
        )}
      </div>

      {online.length > 0 && (
        <div className="px-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] pt-1 md:px-4 md:pb-4">
          <div
            data-testid="attach-drop"
            data-dragging={attach.dragging}
            {...attach.dropProps}
            className={`mx-auto max-w-[720px] rounded-2xl border border-line bg-elev shadow-[0_2px_12px_rgba(31,30,29,0.05)] transition-colors focus-within:border-line-strong ${attach.dragging ? 'ring-2 ring-accent/40' : ''}`}
          >
            {/* Top metadata bar: pick machine, project, and working directory */}
            <div className="flex flex-wrap items-center gap-1.5 rounded-t-2xl border-b border-line/60 bg-hover/40 px-3 py-1.5 text-[12px] text-subtle">
              <SelectMenu
                variant="ghost"
                className="h-6 text-[12px] text-ink/85"
                leadingDot="online"
                aria-label="机器"
                title="选择执行机器"
                value={workerId}
                options={online.map((m): SelectOption => ({
                  value: m.workerId,
                  label: m.label || m.workerId,
                  dot: 'online',
                }))}
                onChange={(nextW) => {
                  setWorkerId(nextW);
                  const p = projectPath(nextW);
                  if (p) setCwd(p);
                }}
              />

              <span className="text-faint">·</span>

              <SelectMenu
                variant="ghost"
                className="h-6 text-[12px] text-ink/80"
                aria-label="项目"
                title="项目分组"
                value={projectId}
                options={[
                  { value: '', label: '未分类' },
                  ...(projectId && !projects[projectId] ? [{ value: projectId, label: projectId }] : []),
                  ...activeProjects.map((p): SelectOption => ({ value: p.id, label: p.name })),
                  ...archivedProjects.map((p): SelectOption => ({ value: p.id, label: p.name, group: '已归档' })),
                ]}
                onChange={(pid) => {
                  setProjectId(pid);
                  const p = projectPath(workerId, pid);
                  if (p) setCwd(p);
                }}
              />

              <span className="hidden text-faint sm:inline">·</span>

              <div className="flex min-w-0 basis-full items-center gap-1 sm:basis-auto sm:flex-1">
                <input
                  className="min-w-0 flex-1 bg-transparent font-mono text-[12px] md:text-[11.5px] text-subtle outline-none placeholder:text-faint hover:text-ink focus:text-ink"
                  aria-label="工作目录"
                  title="工作目录（可手输或点击右侧浏览）"
                  value={cwd}
                  placeholder={info?.defaultCwd || '/'}
                  onChange={(e) => setCwd(e.target.value)}
                />
                <button
                  type="button"
                  className="grid h-7 w-7 md:h-6 md:w-6 shrink-0 place-items-center rounded-md text-faint hover:bg-hover hover:text-ink"
                  title="浏览目录"
                  aria-label="浏览目录"
                  onClick={() => setBrowsingDir(true)}
                >
                  <Icon name="folder" size={13} />
                </button>
              </div>
            </div>

            {attachments.length > 0 && (
              <div className="px-3 pt-3">
                <AttachmentChips items={attachments} onRemove={(i) => setAttachments((prev) => prev.filter((_, j) => j !== i))} />
              </div>
            )}

            <textarea
              ref={ta}
              rows={1}
              autoFocus
              disabled={busy}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onPaste={attach.onPaste}
              placeholder="发一条消息开始…（Enter 发送，Shift+Enter 换行；可直接粘贴或拖入图片/文件）"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submit();
                }
              }}
              className="block max-h-[36dvh] md:max-h-[40vh] w-full resize-none bg-transparent px-3.5 pt-3 md:px-4 md:pt-3.5 text-[16px] md:text-[15px] leading-relaxed outline-none placeholder:text-faint disabled:opacity-50"
            />

            {err && <p className="px-4 pt-1 text-xs text-red-600">{err}</p>}

            <div className="flex items-end justify-between gap-2 px-2 pb-2 pt-2 md:px-2.5 md:pb-2.5">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                <AttachmentPicker compact busy={attach.busy} onFiles={attach.addFiles} />
                {runtimes && runtimes.length > 0 && (
                  <SelectMenu
                    variant="ghost"
                    aria-label="引擎"
                    title="Agent 引擎"
                    searchable={false}
                    value={runtime}
                    options={runtimes.map((r): SelectOption => ({
                      value: r.id,
                      label: `${r.name}${r.available ? '' : '（未安装）'}`,
                      disabled: !r.available,
                    }))}
                    onChange={(next) => switchRuntime(next as AgentRuntime)}
                  />
                )}
                <ModelPicker
                  compact
                  workerId={workerId}
                  runtime={runtime}
                  model={model}
                  thinking={thinking}
                  approvalMode={approvalMode}
                  onApprovalChange={(m) => { userTouchedModel.current = true; setApprovalMode(m); }}
                  onChange={(v) => { userTouchedModel.current = true; setModel(v.model); setThinking(v.thinking); }}
                />
              </div>

              <button
                type="button"
                className="grid h-9 w-9 md:h-8 md:w-8 shrink-0 place-items-center rounded-full bg-accent text-white transition-opacity hover:opacity-90 disabled:opacity-30"
                disabled={!canSend}
                title="发送"
                aria-label="发送"
                onClick={() => void submit()}
              >
                {busy ? <Spinner className="text-white" /> : <Icon name="arrowRight" size={16} />}
              </button>
            </div>
          </div>
        </div>
      )}

      {browsingDir && workerId && (
        <DirPicker
          workerId={workerId}
          initialPath={cwd || info?.defaultCwd || ''}
          onSelect={(p) => { setCwd(p); setBrowsingDir(false); }}
          onClose={() => setBrowsingDir(false)}
        />
      )}
    </div>
  );
}
