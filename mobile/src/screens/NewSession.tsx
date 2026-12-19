// 「新会话」 (inline draft view): greeting, composer top strip (`🟢 执行机器 · 项目标签 · 工作目录`) and
// horizontally scrollable bottom toolbar (`引擎 · 模型 · 思考 · 权限`) + send button.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import {
  THINKING_LEVELS,
  type AgentRuntime,
  type ApprovalMode,
  type Attachment,
  type ThinkingLevel,
  type WorkerInfo,
} from '@nopear/protocol';
import {
  clampThinkingForRuntime,
  pickInheritedSessionDefaults,
  pickProjectSessionDefaults,
  recentCwds,
  RUNTIME_APPROVAL_OPTIONS,
  RUNTIME_THINKING_LEVELS,
  THINKING_LABEL,
} from '@nopear/core';
import { engine, useEngine } from '../engine';
import { modelLabel, sessionHref, shortPath } from '../format';
import { cwdChip, pickerStart } from '../dirPicker';
import { actionMenu } from '../QuickAdd';
import { Composer, ComposerHeaderStrip } from '../components/Composer';
import {
  approvalLabel,
  ModelPicker,
  modelsForRuntime,
  pickNextRuntimeState,
  RUNTIME_LABELS,
  RUNTIME_SHORT_LABELS,
} from '../components/ModelPicker';
import { DirPickerSheet } from '../components/DirPickerSheet';
import { Icon } from '../components/Icon';
import { TopBar } from '../components/TopBar';
import { Button, Field, Row, Section, Sheet, usePalette } from '../theme';

export function NewSession({
  initial,
  onDirty,
}: {
  initial?: { projectId?: string; workerId?: string };
  onDirty?: () => void;
}) {
  const c = usePalette();
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const infos = useEngine((s) => s.workerInfo);
  const projects = useEngine((s) => s.projects);
  const sessions = useEngine((s) => s.sessions);
  const sessionIndex = useEngine((s) => s.sessionIndex);

  const online = useMemo(
    () =>
      Object.values(machines)
        .filter((m) => m.online && conn[m.workerId] !== 'offline')
        .sort((a, b) => a.label.localeCompare(b.label)),
    [machines, conn],
  );

  const allSessions = useMemo(
    () => Object.values(sessions).flatMap((m) => Object.values(m)),
    [sessions],
  );

  const initialInherited = useMemo(
    () =>
      pickInheritedSessionDefaults({
        prefill:
          initial?.workerId !== undefined || initial?.projectId !== undefined
            ? {
                ...(initial?.workerId !== undefined ? { workerId: initial.workerId } : {}),
                ...(initial?.projectId !== undefined ? { projectId: initial.projectId } : {}),
              }
            : undefined,
        allSessions,
        onlineWorkerIds: online.map((m) => m.workerId),
        workerInfos: infos,
        projects,
      }),
    [initial?.workerId, initial?.projectId, allSessions, online, infos, projects],
  );

  const [projectId, setProjectId] = useState(() => initial?.projectId ?? initialInherited.projectId);
  const projectPath = useCallback(
    (w: string, pid: string) => (pid && projects[pid]?.paths[w]) || '',
    [projects],
  );

  const [workerId, setWorkerId] = useState(() => initialInherited.workerId);
  const info = workerId ? infos[workerId] : undefined;

  const [cwd, setCwd] = useState(() => projectPath(workerId, initial?.projectId ?? ''));
  const [title, setTitle] = useState('');
  const [runtime, setRuntime] = useState<AgentRuntime>('pi');
  const [model, setModel] = useState('');
  const [thinking, setThinking] = useState<ThinkingLevel>('medium');
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>('yolo');
  const [isDot, setIsDot] = useState(false);
  const savedNewDraft = useEngine((s) => s.drafts['__new__/mobile'] ?? '');
  const [text, setText] = useState(() => savedNewDraft);
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [browsing, setBrowsing] = useState(false);

  const recent = useMemo(
    () => (workerId ? recentCwds({ projects, sessions, sessionIndex }, workerId) : []),
    [projects, sessions, sessionIndex, workerId],
  );

  const selectedOnline = online.some((m) => m.workerId === workerId);
  useEffect(() => {
    if (!selectedOnline && online[0]) setWorkerId(online[0].workerId);
  }, [online, selectedOnline]);

  const applyDefaults = useCallback(
    (targetWorker: string, targetProject: string, targetInfo: WorkerInfo | undefined) => {
      const pCwd = projectPath(targetWorker, targetProject);
      if (pCwd) setCwd(pCwd);
      else if (targetInfo?.defaultCwd) setCwd(targetInfo.defaultCwd);

      if (targetProject) {
        const projDefaults = pickProjectSessionDefaults(allSessions, targetProject, {
          workerId: targetWorker || undefined,
          runtimes: targetInfo?.runtimes,
          defaultModel: targetInfo?.defaultModel,
          defaultThinking: targetInfo?.defaultThinking,
        });
        if (projDefaults) {
          setRuntime(projDefaults.runtime);
          setModel(projDefaults.model);
          setThinking(clampThinkingForRuntime(projDefaults.runtime, projDefaults.thinking));
          setApprovalMode(projDefaults.approvalMode ?? 'yolo');
          return;
        }
      }

      if (!targetInfo) return;
      if (!targetProject) {
        const inherited = pickInheritedSessionDefaults({
          prefill: targetWorker ? { workerId: targetWorker } : undefined,
          allSessions,
          onlineWorkerIds: online.map((m) => m.workerId),
          workerInfos: infos,
          projects,
        });
        if (inherited.hasSeed) {
          if (inherited.cwd) setCwd(inherited.cwd);
          setRuntime(inherited.runtime);
          setModel(inherited.model);
          setThinking(inherited.thinking);
          setApprovalMode(inherited.approvalMode);
          return;
        }
      }
      const runtimes = targetInfo.runtimes;
      if (runtimes && runtimes.length > 0) {
        const preferred =
          runtimes.find((r) => r.id === 'pi' && r.available) ??
          runtimes.find((r) => r.available);
        const rt: AgentRuntime = preferred?.id ?? 'pi';
        const m =
          (rt === 'pi'
            ? targetInfo.defaultModel || preferred?.defaultModel
            : preferred?.defaultModel) ||
          preferred?.models[0]?.id ||
          '';
        setRuntime(rt);
        setModel(m);
        setThinking(clampThinkingForRuntime(rt, targetInfo.defaultThinking || 'medium'));
        setApprovalMode('yolo');
      } else {
        setRuntime('pi');
        setModel(targetInfo.defaultModel);
        setThinking(clampThinkingForRuntime('pi', targetInfo.defaultThinking));
        setApprovalMode('yolo');
      }
    },
    [allSessions, projectPath, online, infos, projects],
  );

  // Apply defaults when workerInfo first arrives for the active (workerId, projectId) pair.
  const appliedKey = useRef<string | null>(null);
  useEffect(() => {
    if (!workerId) return;
    const key = `${workerId}|${projectId}|${info ? 'info' : 'pending'}`;
    if (appliedKey.current === key) return;
    if (!info && appliedKey.current?.startsWith(`${workerId}|${projectId}|`)) return;
    appliedKey.current = key;
    applyDefaults(workerId, projectId, info);
  }, [workerId, projectId, info, applyDefaults]);

  const pickMachine = (w: string) => {
    const nextInfo = infos[w];
    appliedKey.current = `${w}|${projectId}|${nextInfo ? 'info' : 'pending'}`;
    setWorkerId(w);
    applyDefaults(w, projectId, nextInfo);
  };

  const pickProject = (pid: string) => {
    appliedKey.current = `${workerId}|${pid}|${info ? 'info' : 'pending'}`;
    setProjectId(pid);
    applyDefaults(workerId, pid, info);
  };

  const machineMenu = () => {
    if (online.length <= 1) {
      setSettings(true);
      return;
    }
    actionMenu('执行机器', [
      ...online.map((m) => ({
        label: m.workerId === workerId ? `✓ ${m.label}` : m.label,
        run: () => pickMachine(m.workerId),
      })),
      { label: '目录与标题设置…', run: () => setSettings(true) },
    ]);
  };

  const projectMenu = () =>
    actionMenu('项目分组', [
      { label: projectId ? '无项目' : '✓ 无项目', run: () => pickProject('') },
      ...Object.values(projects)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((p) => ({
          label: p.id === projectId ? `✓ ${p.name}` : p.name,
          run: () => pickProject(p.id),
        })),
    ]);

  const runtimeMenu = () => {
    const available = (info?.runtimes ?? []).filter((r) => r.available);
    if (available.length <= 1) {
      setModelOpen(true);
      return;
    }
    actionMenu(
      'Agent 引擎',
      available.map((r) => ({
        label: r.id === runtime ? `✓ ${RUNTIME_LABELS[r.id] || r.name}` : (RUNTIME_LABELS[r.id] || r.name),
        run: () => {
          const next = pickNextRuntimeState({
            nextRuntime: r.id,
            currentModel: model,
            currentThinking: thinking,
            currentApproval: approvalMode,
            fallbackModels: info?.models ?? [],
            runtimes: info?.runtimes,
            defaultModel: info?.defaultModel,
          });
          setRuntime(next.runtime);
          setModel(next.model);
          setThinking(next.thinking);
          setApprovalMode(next.approvalMode);
        },
      })),
    );
  };

  const thinkingLevels = RUNTIME_THINKING_LEVELS[runtime] ?? THINKING_LEVELS;
  const thinkingMenu = () =>
    actionMenu(
      '思考强度',
      thinkingLevels.map((t) => ({
        label: t === thinking ? `✓ ${THINKING_LABEL[t]} (${t})` : `${THINKING_LABEL[t]} (${t})`,
        run: () => setThinking(t),
      })),
    );

  const approvalOptions = RUNTIME_APPROVAL_OPTIONS[runtime];
  const approvalMenu = () => {
    if (!approvalOptions?.length) return;
    actionMenu(
      '权限模式',
      approvalOptions.map((opt) => ({
        label: opt.id === approvalMode ? `✓ ${opt.label}` : opt.label,
        run: () => setApprovalMode(opt.id),
      })),
    );
  };

  const onText = (t: string) => {
    setText(t);
    engine.setDraft('__new__', 'mobile', t);
    if (t) onDirty?.();
  };

  const create = async (t: string, attachments: Attachment[]) => {
    if (!workerId || !selectedOnline) throw new Error('没有选中在线机器');
    onDirty?.();
    setBusy(true);
    engine.setDraft('__new__', 'mobile', t);
    try {
      const clampedThinking = clampThinkingForRuntime(runtime, thinking);
      const args: Parameters<typeof engine.createSession>[1] = {
        text: t,
        runtime,
        thinking: clampedThinking,
        approvalMode,
      };
      if (cwd.trim()) args.cwd = cwd.trim();
      if (title.trim()) args.title = title.trim();
      else if (isDot) args.title = `🎯 ${projectId && projects[projectId]?.name ? `${projects[projectId]!.name} War Room` : 'War Room'}`;
      if (isDot) args.isDot = true;
      if (projectId) args.projectId = projectId;
      if (model) args.model = model;
      if (attachments.length) args.attachments = attachments;
      const s = await engine.createSession(workerId, args);
      if (isDot) void engine.updateSession(workerId, s.id, { isDot: true, pinned: true }).catch(() => {});
      engine.setDraft('__new__', 'mobile', '');
      router.replace(sessionHref(workerId, s.id) as never);
    } finally {
      setBusy(false);
    }
  };

  const machineLabel = workerId ? (machines[workerId]?.label ?? workerId) : '选择机器';
  const projectName = projectId ? (projects[projectId]?.name ?? projectId) : null;
  const activeModels = useMemo(
    () => modelsForRuntime(runtime, info?.models ?? [], info?.runtimes),
    [runtime, info?.models, info?.runtimes],
  );
  const activeApprovalText = approvalLabel(runtime, approvalMode);

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <TopBar title="新会话" />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: 'center',
            alignItems: 'center',
            padding: 24,
            gap: 14,
          }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
        >
          <View style={{ alignItems: 'center', gap: 10 }}>
            <Icon name="sparkle" size={32} color={c.tint} strokeWidth={2} />
            <Text style={{ color: c.text, fontSize: 23, fontWeight: '600', textAlign: 'center' }}>
              今天想让 AI 做什么？
            </Text>
          </View>
          {online.length === 0 ? (
            <View style={{ alignItems: 'center', gap: 10 }}>
              <Text style={{ color: c.sub, fontSize: 14, textAlign: 'center' }}>
                没有在线的机器。先认领一台并让它的 worker 在线。
              </Text>
              <Button kind="tinted" small title="去机器页" onPress={() => router.push('/machines')} />
            </View>
          ) : null}
        </ScrollView>

        <Composer
          value={text}
          onChange={onText}
          running={false}
          disabled={!selectedOnline}
          busy={busy}
          restoreOnError
          errorTitle="创建失败"
          placeholder="要 AI 做什么？"
          onSend={(t, atts) => create(t, atts)}
          onInterrupt={() => {}}
          header={
            selectedOnline ? (
              <ComposerHeaderStrip
                items={[
                  {
                    dotColor: c.ok,
                    label: machineLabel,
                    onPress: machineMenu,
                  },
                  {
                    icon: 'folder',
                    label: projectName ?? '无项目',
                    muted: !projectName,
                    onPress: projectMenu,
                  },
                  {
                    label: cwd ? shortPath(cwd, 26) : (info?.defaultCwd ? shortPath(info.defaultCwd, 26) : '默认目录'),
                    muted: !cwd,
                    onPress: () => setSettings(true),
                  },
                  ...(title.trim()
                    ? [{ icon: 'chat' as const, label: title.trim(), onPress: () => setSettings(true) }]
                    : []),
                ]}
              />
            ) : undefined
          }
          runtime={
            selectedOnline
              ? {
                  label: RUNTIME_SHORT_LABELS[runtime],
                  icon: 'sparkle',
                  onPress: runtimeMenu,
                }
              : null
          }
          model={
            selectedOnline
              ? {
                  label: modelLabel(model, activeModels),
                  onPress: () => setModelOpen(true),
                }
              : null
          }
          thinking={
            selectedOnline
              ? {
                  label: `思考 · ${THINKING_LABEL[thinking] ?? thinking}`,
                  icon: 'bulb',
                  onPress: thinkingMenu,
                }
              : null
          }
          approval={
            selectedOnline && activeApprovalText
              ? {
                  label: activeApprovalText,
                  icon: 'shield',
                  onPress: approvalMenu,
                }
              : null
          }
        />
      </KeyboardAvoidingView>

      <Sheet visible={settings} title="会话环境与目录" onClose={() => setSettings(false)}>
        <Section title="执行机器">
          {online.length === 0 ? <Row title="没有在线机器" last /> : null}
          {online.map((m, i) => (
            <Row
              key={m.workerId}
              title={m.label}
              last={i === online.length - 1}
              onPress={() => pickMachine(m.workerId)}
              right={m.workerId === workerId ? <Text style={{ color: c.tint, fontSize: 17 }}>✓</Text> : undefined}
            />
          ))}
        </Section>
        <View style={{ margin: 16, gap: 10 }}>
          <Field
            label="工作目录"
            value={cwd}
            onChangeText={setCwd}
            placeholder={info?.defaultCwd ?? '/path/to/project'}
          />
          <Button kind="tinted" small title="浏览远端目录…" disabled={!workerId} onPress={() => setBrowsing(true)} />
        </View>
        {recent.length ? (
          <Section title="最近目录" style={{ marginTop: 0 }}>
            {recent.map((r, i) => {
              const chip = cwdChip(r);
              return (
                <Row
                  key={r.path}
                  title={chip.title}
                  subtitle={chip.subtitle}
                  last={i === recent.length - 1}
                  onPress={() => setCwd(r.path)}
                  right={r.path === cwd.trim() ? <Text style={{ color: c.tint, fontSize: 17 }}>✓</Text> : undefined}
                />
              );
            })}
          </Section>
        ) : null}
        <Section title="项目标签">
          <Row title={projectName ?? '无项目'} chevron onPress={projectMenu} />
          <Row
            title="设为 War Room (Dot 常驻参谋)"
            last
            onPress={() => setIsDot((v) => !v)}
            right={isDot ? <Text style={{ color: c.tint, fontSize: 17 }}>✓</Text> : undefined}
          />
        </Section>
        <View style={{ margin: 16, gap: 14 }}>
          <Field label="标题（可选）" value={title} onChangeText={setTitle} placeholder="自动生成" />
          <Button title="完成" onPress={() => setSettings(false)} />
        </View>
        {workerId ? (
          <DirPickerSheet
            visible={browsing}
            workerId={workerId}
            initialPath={pickerStart(cwd || info?.defaultCwd || '')}
            onClose={() => setBrowsing(false)}
            onSelect={(p) => {
              setCwd(p);
              setBrowsing(false);
            }}
          />
        ) : null}
      </Sheet>

      <ModelPicker
        visible={modelOpen}
        models={info?.models ?? []}
        runtimes={info?.runtimes}
        runtime={runtime}
        model={model}
        thinking={thinking}
        approvalMode={approvalMode}
        defaultModel={info?.defaultModel}
        onClose={() => setModelOpen(false)}
        onChange={(v) => {
          setRuntime(v.runtime);
          setModel(v.model);
          setThinking(v.thinking);
          setApprovalMode(v.approvalMode);
        }}
      />
    </View>
  );
}
