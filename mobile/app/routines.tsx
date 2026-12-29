// Mobile Routines / Automations Screen (`/routines` — full parity with web/src/routes/routines.tsx):
// - View all cloud-scheduled Routines, toggle enable/pause, 1-tap `立即试跑` (jumps straight to the spawned session)
// - Create a daily / weekday / hourly Routine right from mobile
// - Inspect recent Runs & jump directly into any run's session or share the Webhook trigger URL

import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { router, type Href } from 'expo-router';
import {
  buildCronFromPreset,
  describeCronSchedule,
  detectLocalTimeZone,
  type CronCadencePreset,
} from '@nopear/core';
import type { AgentRuntime, Routine, RoutineRun, RoutineSessionMode } from '@nopear/protocol';
import { engine, errorText, useEngine } from '../src/engine';
import { relativeTime, sessionHref } from '../src/format';
import { TopBar, TopBarButton } from '../src/components/TopBar';
import { Button, Empty, mono, Pill, radius, Section, usePalette } from '../src/theme';

const STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  queued_offline: '离线待补跑',
  failed: '失败',
};

function MobileRoutineCard({ routine }: { routine: Routine }) {
  const c = usePalette();
  const machines = useEngine((s) => s.machines);
  const machine = machines[routine.workerId];
  const [busy, setBusy] = useState(false);
  const [runsOpen, setRunsOpen] = useState(false);
  const [runs, setRuns] = useState<RoutineRun[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);

  const loadRuns = async () => {
    setRunsLoading(true);
    try {
      setRuns(await engine.listRoutineRuns(routine.id, 15));
    } catch (e) {
      Alert.alert('加载失败', errorText(e));
    } finally {
      setRunsLoading(false);
    }
  };

  const handleRunNow = async () => {
    setBusy(true);
    try {
      const { run } = await engine.runRoutine(routine.id);
      if (run.sessionId) {
        router.push(sessionHref(run.workerId, run.sessionId) as Href);
      } else {
        Alert.alert('已加入离线队列', '目标机器上线后会自动补跑。');
      }
    } catch (e) {
      Alert.alert('启动失败', errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = () => {
    Alert.alert('删除例行任务', `确定删除「${routine.name}」吗？（已生成的会话保留不删）`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          void engine.deleteRoutine(routine.id).catch((e) => Alert.alert('删除失败', errorText(e)));
        },
      },
    ]);
  };

  return (
    <Section>
      <View style={{ padding: 14, gap: 10 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <View style={{ flex: 1, gap: 3 }}>
            <Text style={{ color: c.text, fontSize: 15.5, fontWeight: '600' }}>{routine.name}</Text>
            <Text style={{ color: c.sub, fontSize: 12.5 }}>
              ⏰ {describeCronSchedule(routine.cronExpr, routine.timezone)} · {machine?.label || routine.workerId}
            </Text>
          </View>
          <Switch
            value={routine.enabled}
            onValueChange={(next) => {
              void engine.updateRoutine(routine.id, { enabled: next }).catch((e) =>
                Alert.alert('更新失败', errorText(e)),
              );
            }}
          />
        </View>

        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          <Pill
            text={
              routine.sessionMode === 'spawn_child'
                ? '⑂ 每日派生子卡'
                : routine.sessionMode === 'reuse_session'
                  ? '↻ 连续同会话'
                  : '✦ 独立新会话'
            }
          />
          <Pill text={routine.runtime.toUpperCase()} />
          {routine.lastRunStatus ? (
            <Pill text={STATUS_LABEL[routine.lastRunStatus] ?? routine.lastRunStatus} />
          ) : null}
        </View>

        <Text numberOfLines={3} style={{ color: c.sub, fontSize: 13, lineHeight: 18 }}>
          {routine.prompt}
        </Text>

        {routine.lastError ? (
          <Text style={{ color: c.danger, fontSize: 12.5 }}>上次异常：{routine.lastError}</Text>
        ) : null}

        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, paddingTop: 2 }}>
          <Button small title="立即试跑" busy={busy} onPress={() => void handleRunNow()} />
          {routine.anchorSessionId ? (
            <Button
              small
              kind="plain"
              title="打开主会话"
              onPress={() => router.push(sessionHref(routine.workerId, routine.anchorSessionId!) as Href)}
            />
          ) : routine.lastSessionId ? (
            <Button
              small
              kind="plain"
              title="最近会话"
              onPress={() => router.push(sessionHref(routine.workerId, routine.lastSessionId!) as Href)}
            />
          ) : null}
          <Button
            small
            kind="plain"
            title={runsOpen ? '收起记录' : '运行记录'}
            onPress={() => {
              const next = !runsOpen;
              setRunsOpen(next);
              if (next) void loadRuns();
            }}
          />
          <Button
            small
            kind="plain"
            title="Webhook"
            onPress={() => void Share.share({ message: routine.webhookUrl })}
          />
          <Pressable onPress={handleDelete} hitSlop={8} style={{ marginLeft: 'auto' }}>
            <Text style={{ color: c.danger, fontSize: 13 }}>删除</Text>
          </Pressable>
        </View>

        {runsOpen ? (
          <View
            style={{
              marginTop: 4,
              paddingTop: 10,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: c.sep,
              gap: 8,
            }}
          >
            {runsLoading && runs.length === 0 ? (
              <Text style={{ color: c.sub, fontSize: 12.5 }}>正在加载运行记录…</Text>
            ) : runs.length === 0 ? (
              <Text style={{ color: c.sub, fontSize: 12.5 }}>暂无运行记录</Text>
            ) : (
              runs.map((run) => (
                <Pressable
                  key={run.id}
                  disabled={!run.sessionId}
                  onPress={() => {
                    if (run.sessionId) {
                      router.push(sessionHref(run.workerId, run.sessionId) as Href);
                    }
                  }}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    paddingVertical: 4,
                  }}
                >
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text numberOfLines={1} style={{ color: c.text, fontSize: 13, fontWeight: '500' }}>
                      [{STATUS_LABEL[run.status] ?? run.status}] {run.sessionTitle || routine.name}
                    </Text>
                    <Text numberOfLines={1} style={{ color: c.sub, fontSize: 11.5 }}>
                      {relativeTime(run.triggeredAt)}
                      {run.summary ? ` · ${run.summary}` : run.error ? ` · ${run.error}` : ''}
                    </Text>
                  </View>
                  {run.sessionId ? (
                    <Text style={{ color: c.tint, fontSize: 12.5, fontWeight: '600' }}>查看 →</Text>
                  ) : null}
                </Pressable>
              ))
            )}
          </View>
        ) : null}
      </View>
    </Section>
  );
}

export default function RoutinesScreen() {
  const c = usePalette();
  const routinesMap = useEngine((s) => s.routines);
  const machines = useEngine((s) => s.machines);
  const routines = useMemo(
    () =>
      Object.values(routinesMap).sort(
        (a, b) => Number(b.enabled) - Number(a.enabled) || b.createdAt.localeCompare(a.createdAt),
      ),
    [routinesMap],
  );
  const machineList = useMemo(() => Object.values(machines), [machines]);

  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('搜推每日实验评估与配方迭代');
  const [prompt, setPrompt] = useState(
    '今天是 {{date}}。请拉取过去 24 小时核心实验与推荐指标，对比昨日基准输出新配方建议，并用 session_recap 给出一键拍板选项。',
  );
  const [preset, setPreset] = useState<CronCadencePreset>('daily');
  const [hourStr, setHourStr] = useState('9');
  const [workerId, setWorkerId] = useState('');
  const [sessionMode, setSessionMode] = useState<RoutineSessionMode>('spawn_child');
  const [runtime] = useState<AgentRuntime>('claude');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void engine.refreshRoutines().catch(() => {});
  }, []);

  useEffect(() => {
    if (!workerId && machineList[0]) setWorkerId(machineList[0].workerId);
  }, [workerId, machineList]);

  const handleCreate = async () => {
    if (!name.trim() || !prompt.trim() || !workerId) return;
    setSaving(true);
    try {
      const h = Math.max(0, Math.min(23, Number(hourStr) || 9));
      await engine.createRoutine({
        name: name.trim(),
        prompt: prompt.trim(),
        workerId,
        cronExpr: buildCronFromPreset({ preset, hour: h, minute: 0 }),
        timezone: detectLocalTimeZone('Asia/Shanghai'),
        runtime,
        sessionMode,
        approvalMode: 'yolo',
      });
      setCreating(false);
    } catch (e) {
      Alert.alert('创建失败', errorText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: c.grouped }}>
      <TopBar
        title="例行任务"
        right={
          <TopBarButton
            icon={creating ? 'x' : 'plus'}
            label={creating ? '取消' : '新建'}
            onPress={() => setCreating((v) => !v)}
          />
        }
      />
      <ScrollView contentContainerStyle={{ paddingBottom: 44 }}>
        {creating ? (
          <Section
            title="新建例行任务"
            footer="也可以在任意聊天会话中直接对 Agent 说：「帮我把这个任务设成每天早上 9 点自动跑的例行任务」。"
          >
            <View style={{ padding: 14, gap: 10 }}>
              <TextInput
                value={name}
                onChangeText={setName}
                placeholder="任务名称"
                placeholderTextColor={c.faint}
                style={{
                  color: c.text,
                  backgroundColor: c.field,
                  borderRadius: radius.sm,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  fontSize: 14,
                }}
              />
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {(
                  [
                    ['daily', '每天'],
                    ['weekdays', '工作日'],
                    ['hourly', '每小时'],
                    ['manual', '仅手动/Webhook'],
                  ] as Array<[CronCadencePreset, string]>
                ).map(([val, label]) => (
                  <Pressable
                    key={val}
                    onPress={() => setPreset(val)}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: 8,
                      backgroundColor: preset === val ? c.tint : c.field,
                    }}
                  >
                    <Text style={{ color: preset === val ? c.tintText : c.text, fontSize: 12.5, fontWeight: '600' }}>
                      {label}
                    </Text>
                  </Pressable>
                ))}
              </View>

              {(preset === 'daily' || preset === 'weekdays') ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Text style={{ color: c.sub, fontSize: 13 }}>每天执行小时（0–23）：</Text>
                  <TextInput
                    value={hourStr}
                    onChangeText={setHourStr}
                    keyboardType="number-pad"
                    maxLength={2}
                    style={[
                      mono,
                      {
                        width: 56,
                        color: c.text,
                        backgroundColor: c.field,
                        borderRadius: radius.sm,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        fontSize: 13.5,
                      },
                    ]}
                  />
                </View>
              ) : null}

              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {(
                  [
                    ['spawn_child', '⑂ 每日派生子卡'],
                    ['new_session', '✦ 独立新会话'],
                    ['reuse_session', '↻ 连续同会话'],
                  ] as Array<[RoutineSessionMode, string]>
                ).map(([val, label]) => (
                  <Pressable
                    key={val}
                    onPress={() => setSessionMode(val)}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: 8,
                      backgroundColor: sessionMode === val ? c.accentSoft : c.field,
                    }}
                  >
                    <Text style={{ color: sessionMode === val ? c.tint : c.text, fontSize: 12.5, fontWeight: '600' }}>
                      {label}
                    </Text>
                  </Pressable>
                ))}
              </View>

              {machineList.length > 1 ? (
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  {machineList.map((m) => (
                    <Pressable
                      key={m.workerId}
                      onPress={() => setWorkerId(m.workerId)}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 8,
                        backgroundColor: workerId === m.workerId ? c.accentSoft : c.field,
                      }}
                    >
                      <Text
                        style={{
                          color: workerId === m.workerId ? c.tint : c.text,
                          fontSize: 12.5,
                          fontWeight: '600',
                        }}
                      >
                        {m.label || m.workerId}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}

              <TextInput
                value={prompt}
                onChangeText={setPrompt}
                multiline
                placeholder="每次执行的任务指令（支持 {{date}}）"
                placeholderTextColor={c.faint}
                style={{
                  minHeight: 88,
                  color: c.text,
                  backgroundColor: c.field,
                  borderRadius: radius.sm,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  fontSize: 13.5,
                  textAlignVertical: 'top',
                }}
              />

              <Button title="保存例行任务" busy={saving} onPress={() => void handleCreate()} />
            </View>
          </Section>
        ) : null}

        {routines.length === 0 && !creating ? (
          <Section>
            <Empty
              title="还没有配置例行任务"
              hint="点击右上角 + 新建，或在任意会话里直接让 Agent 调用 routine_create 把日常推荐实验评估、线上巡检设为每日定时运行"
            />
          </Section>
        ) : (
          <View style={{ marginTop: 10 }}>
            {routines.map((r) => (
              <MobileRoutineCard key={r.id} routine={r} />
            ))}
          </View>
        )}
      </ScrollView>
    </View>
  );
}
