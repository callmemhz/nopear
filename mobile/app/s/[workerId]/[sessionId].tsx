// Session chat: clean top bar (title + files + … menu), streaming timeline of turns, composer card with
// `🟢 执行机器 · 项目标签 · 工作目录` top strip and `引擎 · 模型 · 思考 · 权限` horizontally scrollable bottom toolbar.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, KeyboardAvoidingView, Linking, Platform, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import {
  sessionKey,
  THINKING_LEVELS,
  type AgentRuntime,
  type ApprovalMode,
  type Attachment,
} from '@nopear/protocol';
import {
  activeTaskCount,
  buildSessionUrl,
  RUNTIME_APPROVAL_OPTIONS,
  RUNTIME_THINKING_LEVELS,
  summarizeInlineTasks,
  THINKING_LABEL,
  type ViewItem,
} from '@nopear/core';
import { engine, errorText, saasClient, useEngine } from '../../../src/engine';
import { modelLabel, sessionHref, sessionTitle, shortPath } from '../../../src/format';
import { clearActiveSession, setActiveSession } from '../../../src/notifications';
import { MessageList } from '../../../src/components/MessageList';
import { Composer, ComposerHeaderStrip } from '../../../src/components/Composer';
import { QueueCards } from '../../../src/components/QueueCards';
import { AskSheet } from '../../../src/components/AskSheet';
import { TasksSheet } from '../../../src/components/TasksSheet';
import { BtwCards } from '../../../src/components/BtwCards';
import { FilesSheet } from '../../../src/components/FilesSheet';
import {
  approvalLabel,
  ModelPicker,
  modelsForRuntime,
  pickNextRuntimeState,
  RUNTIME_LABELS,
  RUNTIME_SHORT_LABELS,
  type ModelPickerValue,
} from '../../../src/components/ModelPicker';
import { OfflineBanner } from '../../../src/components/OfflineBanner';
import { TopBar, TopBarButton } from '../../../src/components/TopBar';
import { flagOptions, pickProjectTag, renameSession } from '../../../src/sessionActions';
import { usePalette } from '../../../src/theme';
import { actionMenu } from '../../../src/QuickAdd';

const fail = (title: string) => (e: unknown) => Alert.alert(title, errorText(e));

export default function SessionRoute() {
  const params = useLocalSearchParams<{ workerId: string; sessionId: string }>();
  const workerId = String(params.workerId);
  const sessionId = String(params.sessionId);
  return <SessionScreen key={sessionKey(workerId, sessionId)} workerId={workerId} sessionId={sessionId} />;
}

function SessionScreen({ workerId, sessionId }: { workerId: string; sessionId: string }) {
  const c = usePalette();
  const key = sessionKey(workerId, sessionId);

  const timeline = useEngine((s) => s.timelines[key]);
  const listed = useEngine((s) => s.sessions[workerId]?.[sessionId]);
  const info = useEngine((s) => s.workerInfo[workerId]);
  const savedDraft = useEngine((s) => s.drafts[key]);
  const projects = useEngine((s) => s.projects);
  const machineLabel = useEngine((s) => s.machines[workerId]?.label ?? workerId);
  const offline = useEngine((s) => !s.machines[workerId]?.online || s.machineConn[workerId] === 'offline');
  const session = timeline?.session ?? listed;
  const running = session?.status === 'running';

  const [text, setText] = useState(savedDraft ?? '');
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [askOpen, setAskOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);

  useEffect(() => {
    engine.openSession(workerId, sessionId);
    return () => {
      engine.closeSession(workerId, sessionId);
    };
  }, [workerId, sessionId]);

  useFocusEffect(
    useCallback(() => {
      setActiveSession(workerId, sessionId);
      return () => clearActiveSession(workerId, sessionId);
    }, [workerId, sessionId]),
  );

  const onText = useCallback(
    (t: string) => {
      setText(t);
      engine.setDraft(workerId, sessionId, t);
    },
    [workerId, sessionId],
  );

  const prompt = timeline?.prompts[0] ?? null;
  const tasks = timeline?.tasks ?? [];
  const runningTasks = activeTaskCount(tasks);
  const inlineTaskSummary = useMemo(() => summarizeInlineTasks(tasks), [tasks]);

  useEffect(() => {
    if (prompt) setAskOpen(true);
  }, [prompt?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const forkAt = useCallback(
    async (messageId?: string) => {
      try {
        const s = await engine.fork(workerId, sessionId, messageId);
        router.push(sessionHref(workerId, s.id) as never);
      } catch (e) {
        fail('分叉失败')(e);
      }
    },
    [workerId, sessionId],
  );

  const openPorts = useCallback(async () => {
    try {
      const [res, browser] = await Promise.all([
        saasClient().listPreviews(workerId),
        saasClient().browserStatus(workerId).catch(() => null),
      ]);
      const procByPort = new Map(res.listening.map((l) => [l.port, l.process]));
      const activeSet = new Set(res.previews.map((p) => p.port));
      const items = [
        {
          label: browser?.running ? '打开内置浏览器（运行中）' : '启动并打开内置浏览器',
          run: () => void saasClient().openBrowser(workerId).then((r) => Linking.openURL(r.url)).catch(fail('打开浏览器失败')),
        },
        ...(browser?.targets ?? []).map((t) => ({
          label: `接管标签页：${(t.title || t.url).slice(0, 32)}`,
          run: () => void saasClient().openBrowser(workerId, { cdpPort: t.cdpPort, targetId: t.targetId }).then((r) => Linking.openURL(r.url)).catch(fail('接管失败')),
        })),
        ...res.previews.map((p) => ({
          label: `打开 :${p.port}${procByPort.get(p.port) ? ` (${procByPort.get(p.port)})` : ''} · 已代理`,
          run: () => void saasClient().createPreview(workerId, p.port, '/').then((r) => Linking.openURL(r.url)).catch(fail('打开预览失败')),
        })),
        ...res.listening.filter((l) => !activeSet.has(l.port) && l.port !== browser?.uiPort).map((l) => ({
          label: `打开 :${l.port}${l.process ? ` (${l.process})` : ''}`,
          run: () => void saasClient().createPreview(workerId, l.port, '/').then((r) => Linking.openURL(r.url)).catch(fail('打开预览失败')),
        })),
      ];
      actionMenu('浏览器与端口预览', items);
    } catch (e) {
      fail('获取端口列表失败')(e);
    }
  }, [workerId]);

  const openMenu = useCallback(() => {
    if (!session) return;
    const tag = session.projectId ? (projects[session.projectId]?.name ?? session.projectId) : null;
    const link = buildSessionUrl({ saasUrl: engine.store.getState().saasUrl, workerId, sessionId });
    actionMenu(sessionTitle(session), [
      { label: '复制 / 分享对话链接', run: () => void Share.share({ message: link }) },
      { label: '文件浏览', run: () => setFilesOpen(true) },
      { label: `后台任务${runningTasks ? `（${runningTasks}）` : ''}`, run: () => setTasksOpen(true) },
      { label: '端口预览', run: () => void openPorts() },
      ...flagOptions(session).slice(0, 2),
      { label: tag ? `项目标签：${tag}…` : '设置项目标签…', run: () => pickProjectTag(session, projects) },
      { label: '重命名', run: () => renameSession(session) },
      { label: '分叉一份继续', run: () => void forkAt() },
      { label: '机器记忆（AGENTS.md）', run: () => router.push(`/memory/${encodeURIComponent(workerId)}` as never) },
      { label: '引擎、模型与思考…', run: () => setModelOpen(true) },
      ...flagOptions(session).slice(2),
    ]);
  }, [session, projects, runningTasks, workerId, sessionId, forkAt, openPorts]);

  const actions = useMemo(
    () => ({
      onUserLongPress: (item: ViewItem) => {
        const m = item.message;
        if (m.id.startsWith('local:')) return;
        actionMenu('这条消息', [
          {
            label: '撤回到这条之前（回填输入框）',
            destructive: true,
            run: () => {
              engine
                .rewind(workerId, sessionId, m.id)
                .then((t) => onText(t))
                .catch(fail('撤回失败'));
            },
          },
          { label: '从这里分叉', run: () => void forkAt(m.id) },
        ]);
      },
      onRetry: (cid: string) => void engine.retrySend(workerId, sessionId, cid),
      onEdit: (cid: string) => onText(engine.discardSend(workerId, sessionId, cid)),
    }),
    [workerId, sessionId, onText, forkAt],
  );

  const send = async (t: string, atts: Attachment[], delivery: 'followUp' | 'steer') => {
    engine.setDraft(workerId, sessionId, '');
    await engine.send(workerId, sessionId, t, {
      ...(atts.length ? { attachments: atts } : {}),
      ...(running ? { delivery } : {}),
    });
  };

  const activeRuntime: AgentRuntime = session?.runtime ?? 'pi';
  const activeApproval: ApprovalMode = session?.approvalMode ?? 'yolo';
  const activeModels = useMemo(
    () => modelsForRuntime(activeRuntime, info?.models ?? [], info?.runtimes),
    [activeRuntime, info?.models, info?.runtimes],
  );
  const activeApprovalText = approvalLabel(activeRuntime, activeApproval);

  const applyPickerUpdate = useCallback(
    (v: ModelPickerValue) => {
      if (!session) return;
      const patch: Parameters<typeof engine.updateSession>[2] = {};
      if (v.runtime !== (session.runtime ?? 'pi')) patch.runtime = v.runtime;
      if (v.model !== session.model) patch.model = v.model;
      if (v.thinking !== session.thinking) patch.thinking = v.thinking;
      if (v.approvalMode !== (session.approvalMode ?? 'yolo')) patch.approvalMode = v.approvalMode;
      if (Object.keys(patch).length > 0) {
        void engine.updateSession(workerId, sessionId, patch).catch(fail('修改失败'));
      }
    },
    [session, workerId, sessionId],
  );

  const pickRuntime = () => {
    if (!session) return;
    const available = (info?.runtimes ?? []).filter((r) => r.available);
    if (available.length <= 1) {
      setModelOpen(true);
      return;
    }
    actionMenu(
      'Agent 引擎（下一轮生效）',
      available.map((r) => ({
        label:
          r.id === activeRuntime
            ? `✓ ${RUNTIME_LABELS[r.id] || r.name}`
            : (RUNTIME_LABELS[r.id] || r.name),
        run: () =>
          applyPickerUpdate(
            pickNextRuntimeState({
              nextRuntime: r.id,
              currentModel: session.model,
              currentThinking: session.thinking,
              currentApproval: activeApproval,
              fallbackModels: info?.models ?? [],
              runtimes: info?.runtimes,
              defaultModel: info?.defaultModel,
            }),
          ),
      })),
    );
  };

  const pickThinking = () => {
    if (!session) return;
    const levels = RUNTIME_THINKING_LEVELS[activeRuntime] ?? THINKING_LEVELS;
    actionMenu(
      '思考强度（下一轮生效）',
      levels.map((t) => ({
        label:
          t === session.thinking
            ? `✓ ${THINKING_LABEL[t]} (${t})`
            : `${THINKING_LABEL[t]} (${t})`,
        run: () =>
          void engine.updateSession(workerId, sessionId, { thinking: t }).catch(fail('修改失败')),
      })),
    );
  };

  const pickApproval = () => {
    if (!session) return;
    const options = RUNTIME_APPROVAL_OPTIONS[activeRuntime];
    if (!options?.length) return;
    actionMenu(
      '权限模式（下一轮生效）',
      options.map((opt) => ({
        label: opt.id === activeApproval ? `✓ ${opt.label}` : opt.label,
        run: () =>
          void engine
            .updateSession(workerId, sessionId, { approvalMode: opt.id })
            .catch(fail('修改失败')),
      })),
    );
  };

  const projectName = session?.projectId ? (projects[session.projectId]?.name ?? null) : null;

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <TopBar
        title={session ? sessionTitle(session) : '会话'}
        onTitlePress={session ? () => renameSession(session) : undefined}
        right={
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <TopBarButton icon="folder" label="文件浏览" onPress={() => setFilesOpen(true)} disabled={!session} />
            <TopBarButton icon="more" label="更多操作" onPress={openMenu} disabled={!session} />
          </View>
        }
      />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <OfflineBanner workerId={workerId} />
        {prompt && !askOpen ? (
          <Pressable onPress={() => setAskOpen(true)} style={{ backgroundColor: c.warnSoft, padding: 10 }}>
            <Text style={{ color: c.warn, textAlign: 'center', fontWeight: '600' }}>
              AI 在等你回答问题 · 点此作答
            </Text>
          </Pressable>
        ) : null}
        <View style={{ flex: 1 }}>
          <MessageList
            timeline={timeline}
            workerId={workerId}
            sessionId={sessionId}
            actions={actions}
            running={running}
            loadingEarlier={loadingEarlier}
            onLoadEarlier={() => {
              setLoadingEarlier(true);
              engine
                .loadEarlier(workerId, sessionId)
                .catch(() => {})
                .finally(() => setLoadingEarlier(false));
            }}
          />
        </View>
        {inlineTaskSummary ? (
          <View style={{ paddingHorizontal: 10, paddingTop: 4 }}>
            <Pressable
              onPress={() => setTasksOpen(true)}
              accessibilityRole="button"
              accessibilityLabel={`${inlineTaskSummary.headline}：${inlineTaskSummary.detail}`}
              style={({ pressed }) => ({
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
                backgroundColor: pressed ? c.hover : c.card,
                borderRadius: 14,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: c.lineStrong,
                paddingHorizontal: 11,
                paddingVertical: 7,
              })}
            >
              <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: c.ok }} />
              <Text style={{ color: c.text, fontSize: 13, fontWeight: '600' }}>
                {inlineTaskSummary.headline}
              </Text>
              <Text numberOfLines={1} style={{ flex: 1, color: c.sub, fontSize: 12.5 }}>
                {inlineTaskSummary.preview
                  ? `${inlineTaskSummary.detail} — ${inlineTaskSummary.preview}`
                  : inlineTaskSummary.detail}
              </Text>
              <Text style={{ color: c.tint, fontSize: 12.5, fontWeight: '500' }}>查看 ›</Text>
            </Pressable>
          </View>
        ) : null}
        <QueueCards workerId={workerId} sessionId={sessionId} draft={text} onEdit={onText} />
        <BtwCards workerId={workerId} sessionId={sessionId} items={timeline?.btw ?? []} />
        <Composer
          value={text}
          onChange={onText}
          running={running}
          disabled={offline}
          onSend={send}
          onBtw={(q) => {
            engine.setDraft(workerId, sessionId, '');
            void engine.btw(workerId, sessionId, q);
          }}
          placeholder={running ? '排队发送；/btw 顺便问一句不打断' : '给 AI 发消息；/btw 顺便问一句'}
          onInterrupt={() => void engine.interrupt(workerId, sessionId).catch(fail('中断失败'))}
          header={
            session ? (
              <ComposerHeaderStrip
                items={[
                  {
                    dotColor: offline ? c.danger : running ? c.tint : c.ok,
                    label: machineLabel,
                  },
                  {
                    icon: 'folder',
                    label: projectName ?? '无项目',
                    muted: !projectName,
                    onPress: () => pickProjectTag(session, projects),
                  },
                  ...(session.cwd
                    ? [
                        {
                          label: shortPath(session.cwd, 26),
                          onPress: () => setFilesOpen(true),
                        },
                      ]
                    : []),
                ]}
              />
            ) : undefined
          }
          runtime={
            session
              ? {
                  label: RUNTIME_SHORT_LABELS[activeRuntime],
                  icon: 'sparkle',
                  onPress: pickRuntime,
                }
              : null
          }
          model={
            session
              ? {
                  label: modelLabel(session.model, activeModels),
                  onPress: () => setModelOpen(true),
                }
              : null
          }
          thinking={
            session
              ? {
                  label: `思考 · ${THINKING_LABEL[session.thinking] ?? session.thinking}`,
                  icon: 'bulb',
                  onPress: pickThinking,
                }
              : null
          }
          approval={
            session && activeApprovalText
              ? {
                  label: activeApprovalText,
                  icon: 'shield',
                  onPress: pickApproval,
                }
              : null
          }
        />
      </KeyboardAvoidingView>
      <AskSheet
        prompt={askOpen ? prompt : null}
        onClose={() => setAskOpen(false)}
        onSubmit={(answers, note) => engine.answerPrompt(workerId, sessionId, prompt!.id, answers, note)}
      />
      <TasksSheet
        visible={tasksOpen}
        workerId={workerId}
        sessionId={sessionId}
        tasks={tasks}
        onClose={() => setTasksOpen(false)}
        onStop={(id) => engine.stopTask(workerId, sessionId, id)}
      />
      <FilesSheet visible={filesOpen} workerId={workerId} sessionId={sessionId} onClose={() => setFilesOpen(false)} />
      {session ? (
        <ModelPicker
          visible={modelOpen}
          models={info?.models ?? []}
          runtimes={info?.runtimes}
          runtime={activeRuntime}
          model={session.model}
          thinking={session.thinking}
          approvalMode={activeApproval}
          defaultModel={info?.defaultModel}
          onClose={() => setModelOpen(false)}
          onChange={applyPickerUpdate}
        />
      ) : null}
    </View>
  );
}
