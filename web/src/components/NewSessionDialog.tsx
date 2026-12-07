import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import type { AgentRuntime, ApprovalMode, Attachment, ThinkingLevel } from '@nopear/protocol';
import { clampThinkingForRuntime, pickProjectSessionDefaults } from '@nopear/core';
import { engine, useEngine } from '../engine';
import { ModelPicker } from './ModelPicker';
import { AttachmentPicker, AttachmentChips } from './Composer';
import { CwdField } from './DirPicker';
import { ResponsiveModal } from './ResponsiveModal';
import { usePasteAttachments } from '../lib/usePasteAttachments';

/** `initial`: prefill from a sidebar project group (its project tag, and a machine that has a path for it). */
export function NewSessionDialog({ onClose, initial }: { onClose: () => void; initial?: { workerId?: string; projectId?: string } }) {
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const infos = useEngine((s) => s.workerInfo);
  const online = useMemo(() => Object.values(machines).filter((m) => m.online && conn[m.workerId] !== 'offline'), [machines, conn]);
  const projects = useEngine((s) => s.projects);
  const sessions = useEngine((s) => s.sessions);
  const allSessions = useMemo(() => Object.values(sessions).flatMap((m) => Object.values(m)), [sessions]);
  const { activeProjects, archivedProjects } = useMemo(() => {
    const sorted = Object.values(projects).sort((a, b) => a.name.localeCompare(b.name));
    return {
      activeProjects: sorted.filter((p) => !p.archived),
      archivedProjects: sorted.filter((p) => p.archived),
    };
  }, [projects]);
  const [projectId, setProjectId] = useState(initial?.projectId ?? '');
  const projectPath = (w: string, pid = projectId) => (pid && projects[pid]?.paths[w]) || '';
  const [workerId, setWorkerId] = useState(() =>
    (initial?.workerId && online.some((m) => m.workerId === initial.workerId) ? initial.workerId : online[0]?.workerId) ?? '');
  const info = infos[workerId];
  const runtimes = info?.runtimes;
  const [runtime, setRuntime] = useState<AgentRuntime>('pi');
  const [cwd, setCwd] = useState(() => projectPath(workerId));
  const [title, setTitle] = useState('');
  const [model, setModel] = useState('');
  const [thinking, setThinking] = useState<ThinkingLevel>('medium');
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('yolo');
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const navigate = useNavigate();
  const attach = usePasteAttachments({ current: attachments, onAdd: (a) => setAttachments((prev) => [...prev, ...a]), onError: setErr });

  const selectedOnline = online.some((m) => m.workerId === workerId);
  // keep a usable selection: if the chosen machine goes offline (or none chosen), switch to another online one
  useEffect(() => {
    if (!selectedOnline && online[0]) setWorkerId(online[0].workerId);
  }, [online, selectedOnline]);
  // apply project's recent runtime/model/thinking (or worker defaults) when machine or project changes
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
      const firstAvail = info.runtimes?.find((r) => r.available);
      const nextRt = firstAvail?.id ?? 'pi';
      setRuntime(nextRt);
      setModel(firstAvail ? firstAvail.defaultModel : info.defaultModel);
      setThinking(clampThinkingForRuntime(nextRt, info.defaultThinking));
    }
  }, [info, workerId, projectId, allSessions]);

  const switchRuntime = (next: AgentRuntime) => {
    userTouchedModel.current = true;
    setRuntime(next);
    const rt = runtimes?.find((r) => r.id === next);
    if (rt) setModel(rt.defaultModel);
    setThinking((prev) => clampThinkingForRuntime(next, prev));
  };

  const submit = async () => {
    if (!workerId || !selectedOnline || (!text.trim() && attachments.length === 0)) return;
    setBusy(true); setErr(null);
    try {
      const args: Parameters<typeof engine.createSession>[1] = { text, thinking };
      if (runtime !== 'pi') {
        args.runtime = runtime;
        args.approvalMode = approvalMode;
      }
      if (cwd.trim()) args.cwd = cwd.trim();
      if (title.trim()) args.title = title.trim();
      if (projectId) args.projectId = projectId;
      if (model) args.model = model;
      if (attachments.length) args.attachments = attachments;
      const s = await engine.createSession(workerId, args);
      onClose();
      void navigate({ to: '/s/$workerId/$sessionId', params: { workerId, sessionId: s.id } });
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };

  return (
    <ResponsiveModal
      onClose={onClose}
      title="新建会话"
      maxWidth="max-w-xl"
      zIndex="z-[60]"
      testId="attach-drop"
      containerProps={{ 'data-dragging': attach.dragging, ...(online.length ? attach.dropProps : {}) } as React.HTMLAttributes<HTMLDivElement>}
      containerClassName={attach.dragging ? 'ring-2 ring-sky-400/60' : ''}
    >
      <div className="space-y-3">
        {online.length === 0 ? (
          <p className="muted text-sm">没有在线的机器。先在「机器」页认领一台并让它的 worker 在线。</p>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="space-y-1 text-xs"><span className="muted">机器</span>
                <select className="input" value={workerId} onChange={(e) => setWorkerId(e.target.value)}>
                  {online.map((m) => <option key={m.workerId} value={m.workerId}>{m.label || m.workerId}</option>)}
                </select>
              </label>
              <label className="space-y-1 text-xs"><span className="muted">项目</span>
                <select className="input" title="项目标签" value={projectId}
                  onChange={(e) => { setProjectId(e.target.value); const p = projectPath(workerId, e.target.value); if (p) setCwd(p); }}>
                  <option value="">无项目</option>
                  {projectId && !projects[projectId] && <option value={projectId}>{projectId}</option>}
                  {activeProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  {archivedProjects.length > 0 && (
                    <optgroup label="已归档">
                      {archivedProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </optgroup>
                  )}
                </select>
              </label>
              <label className="space-y-1 text-xs"><span className="muted">标题（可选）</span>
                <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="自动生成" />
              </label>
            </div>
            <CwdField workerId={workerId} value={cwd} onChange={setCwd} placeholder={info?.defaultCwd} />
            <div className="flex flex-wrap items-center gap-2">
              {runtimes && runtimes.length > 0 && (
                <select className="input w-auto" aria-label="引擎" title="CLI 引擎" value={runtime} onChange={(e) => switchRuntime(e.target.value as AgentRuntime)}>
                  {runtimes.map((r) => (
                    <option key={r.id} value={r.id} disabled={!r.available}>
                      {r.name}{r.available ? '' : '（未安装）'}
                    </option>
                  ))}
                </select>
              )}
              <div className="min-w-0 flex-1">
                <ModelPicker
                  workerId={workerId}
                  runtime={runtime}
                  model={model}
                  thinking={thinking}
                  approvalMode={approvalMode}
                  onApprovalChange={(m) => { userTouchedModel.current = true; setApprovalMode(m); }}
                  onChange={(v) => { userTouchedModel.current = true; setModel(v.model); setThinking(v.thinking); }}
                />
              </div>
            </div>
            <textarea
              className="input min-h-28 resize-y" autoFocus value={text} onChange={(e) => setText(e.target.value)}
              placeholder="要它做什么？（⌘/Ctrl + Enter 发送；可直接粘贴或拖入图片/文件）"
              onPaste={attach.onPaste}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); } }}
            />
            <AttachmentChips items={attachments} onRemove={(i) => setAttachments((prev) => prev.filter((_, j) => j !== i))} />
            {err && <p className="text-sm text-red-600">{err}</p>}
            <div className="flex items-center justify-between pt-1">
              <AttachmentPicker busy={attach.busy} onFiles={attach.addFiles} />
              <div className="flex gap-2">
                <button className="btn-ghost" onClick={onClose}>取消</button>
                <button className="btn-primary" disabled={busy || !selectedOnline || (!text.trim() && !attachments.length)} onClick={() => void submit()}>{busy ? '创建中…' : '开始'}</button>
              </div>
            </div>
          </>
        )}
      </div>
    </ResponsiveModal>
  );
}
