// Native iOS Settings & Workspace Hub (mirrors AGENTS.md §2.4 & web/src/routes/settings.tsx — 100% interactive on iOS):
// 1. Agent 额度 (Antigravity `agy usage` & Claude Code `/usage` per online machine)
// 2. 工作区枢纽 (QuickAdd + 2x2 grid: 看板 / 项目 / 记忆 / 机器)
// 3. NoPear API 渠道与密钥（跟随账号）(list, local machine key import, native Sheet editor + `/v1/models` probe)
// 4. 跨机器派生会话 / 端到端加密（E2E） / 自动压缩上下文
// 5. 个人 API Token（MCP）
// 6. 账号信息、SaaS 地址、客户端公钥 & 退出登录
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { router, type Href } from 'expo-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AccountApiProviderView,
  ApiProviderProtocol,
  QuotaItem,
  RuntimeQuota,
  WorkerUsageResult,
} from '@nopear/protocol';
import {
  formatModelBytes,
  SENSEVOICE_SMALL_TOTAL_APPROX_BYTES,
} from '@nopear/core';
import {
  CHANNEL_TEMPLATES,
  mcpConfigJson,
  parseModelsInput,
  PROTOCOL_BADGE,
  PROTOCOL_OPTIONS,
  serializeModelsInput,
  slugifyChannelId,
  type ChannelTemplate,
} from '../src/apiChannelForm';
import { engine, errorText, useEngine } from '../src/engine';
import { mobileSenseVoice, useMobileAsrStatus } from '../src/asr/sensevoice';
import { relativeTime } from '../src/format';
import { QuickAdd } from '../src/QuickAdd';
import { Icon, type IconName } from '../src/components/Icon';
import { TopBar } from '../src/components/TopBar';
import { Button, Dot, Field, mono, Pill, radius, Row, Section, Sheet, usePalette } from '../src/theme';

const fail = (title: string) => (e: unknown) => Alert.alert(title, errorText(e));

function SectionHeader({
  title,
  subtitle,
  right,
}: {
  title: string;
  subtitle?: string;
  right?: React.ReactNode;
}) {
  const c = usePalette();
  return (
    <View style={{ marginHorizontal: 18, marginTop: 22, marginBottom: 8 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <Text style={{ color: c.text, fontSize: 15, fontWeight: '600', flex: 1 }}>{title}</Text>
        {right}
      </View>
      {subtitle ? (
        <Text style={{ color: c.sub, fontSize: 12.5, marginTop: 3, lineHeight: 17 }}>{subtitle}</Text>
      ) : null}
    </View>
  );
}

// ---------- 1. Agent 额度 ----------
function QuotaBarRow({ item }: { item: QuotaItem }) {
  const c = usePalette();
  const pct = Math.max(0, Math.min(100, item.remainingPct));
  const barColor = pct <= 15 ? c.danger : pct <= 35 ? c.warn : c.ok;
  return (
    <View style={{ gap: 5 }}>
      <View style={{ flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 13 }}>
          <Text style={{ color: c.text, fontWeight: '600' }}>{item.group}</Text>
          <Text style={{ color: c.sub }}> · {item.label}</Text>
        </Text>
        <Text style={{ color: c.text, fontSize: 12.5, fontWeight: '600', ...mono }}>剩余 {pct}%</Text>
      </View>
      <View style={{ height: 6, borderRadius: 3, backgroundColor: c.elevated, overflow: 'hidden' }}>
        <View style={{ width: `${pct}%`, height: '100%', borderRadius: 3, backgroundColor: barColor }} />
      </View>
      {item.resetsAt ? (
        <Text style={{ color: c.faint, fontSize: 11.5 }}>重置：{item.resetsAt}</Text>
      ) : null}
    </View>
  );
}

function RuntimeQuotaBlock({ rt, isLast }: { rt: RuntimeQuota; isLast: boolean }) {
  const c = usePalette();
  const badge =
    rt.status === 'unavailable'
      ? '未安装'
      : rt.status === 'error'
        ? '查询失败'
        : rt.billingMode === 'api'
          ? 'API 计费'
          : '订阅额度';
  return (
    <View
      style={{
        padding: 14,
        gap: 10,
        borderBottomWidth: isLast ? 0 : StyleSheet.hairlineWidth,
        borderBottomColor: c.sep,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <Text style={{ color: c.text, fontSize: 14.5, fontWeight: '600' }}>{rt.name}</Text>
        <Pill text={badge} />
      </View>
      {rt.items.length > 0 ? (
        <View style={{ gap: 10 }}>
          {rt.items.map((item, idx) => (
            <QuotaBarRow key={`${item.group}-${item.label}-${idx}`} item={item} />
          ))}
        </View>
      ) : (
        <Text style={{ color: c.sub, fontSize: 12.5 }}>{rt.note || '暂无配额信息'}</Text>
      )}
    </View>
  );
}

function UsageSection() {
  const c = usePalette();
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const online = useMemo(
    () =>
      Object.values(machines)
        .filter((m) => m.online && conn[m.workerId] !== 'offline')
        .sort((a, b) => (a.label || a.workerId).localeCompare(b.label || b.workerId)),
    [machines, conn],
  );

  const [byWorker, setByWorker] = useState<
    Record<string, { data?: WorkerUsageResult; error?: string; loading?: boolean }>
  >({});
  const [refreshingAll, setRefreshingAll] = useState(false);

  const loadForWorkers = useCallback(async (workerIds: string[], refresh: boolean) => {
    if (workerIds.length === 0) return;
    if (refresh) setRefreshingAll(true);
    setByWorker((prev) => {
      const next = { ...prev };
      for (const wid of workerIds) {
        next[wid] = { ...next[wid], loading: true, error: undefined };
      }
      return next;
    });
    await Promise.all(
      workerIds.map(async (wid) => {
        try {
          const data = await engine.getWorkerUsage(wid, refresh);
          setByWorker((prev) => ({ ...prev, [wid]: { data, loading: false } }));
        } catch (e) {
          setByWorker((prev) => ({
            ...prev,
            [wid]: { data: prev[wid]?.data, error: errorText(e), loading: false },
          }));
        }
      }),
    );
    if (refresh) setRefreshingAll(false);
  }, []);

  const onlineIdsKey = online.map((m) => m.workerId).join(',');
  useEffect(() => {
    const ids = onlineIdsKey ? onlineIdsKey.split(',') : [];
    if (ids.length === 0) return;
    void loadForWorkers(ids, false);
  }, [onlineIdsKey, loadForWorkers]);

  return (
    <View>
      <SectionHeader
        title="Agent 额度"
        subtitle="实时查询在线机器上的 Antigravity、Claude Code 与 Codex 账号剩余配额，并同步最新可用模型。"
        right={
          online.length > 0 ? (
            <Button
              kind="tinted"
              small
              title={refreshingAll ? '同步中…' : '刷新额度与模型'}
              busy={refreshingAll}
              disabled={refreshingAll}
              onPress={() => void loadForWorkers(online.map((m) => m.workerId), true)}
            />
          ) : null
        }
      />

      {online.length === 0 ? (
        <Section style={{ marginTop: 0 }}>
          <View style={{ padding: 14 }}>
            <Text style={{ color: c.sub, fontSize: 13 }}>当前没有在线机器，无法查询额度。</Text>
          </View>
        </Section>
      ) : (
        <View style={{ gap: 12 }}>
          {online.map((m) => {
            const entry = byWorker[m.workerId];
            return (
              <Section
                key={m.workerId}
                style={{ marginTop: 0 }}
                title={online.length > 1 ? `🟢 ${m.label || m.workerId}` : undefined}
                footer={entry?.data ? `更新于 ${relativeTime(entry.data.checkedAt)}` : undefined}
              >
                {entry?.error && !entry.data ? (
                  <View style={{ padding: 14 }}>
                    <Text style={{ color: c.danger, fontSize: 13 }}>查询失败：{entry.error}</Text>
                  </View>
                ) : !entry?.data ? (
                  <View style={{ padding: 16, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <ActivityIndicator size="small" color={c.tint} />
                    <Text style={{ color: c.sub, fontSize: 13 }}>
                      正在查询 {m.label || m.workerId} 的额度（约需 5–8 秒）…
                    </Text>
                  </View>
                ) : (
                  entry.data.runtimes.map((rt, idx, arr) => (
                    <RuntimeQuotaBlock key={rt.runtime} rt={rt} isLast={idx === arr.length - 1} />
                  ))
                )}
              </Section>
            );
          })}
        </View>
      )}
    </View>
  );
}

// ---------- 2. 工作区枢纽 ----------
function WorkspaceTile({
  href,
  icon,
  label,
  hint,
}: {
  href: Href;
  icon: IconName;
  label: string;
  hint: string;
}) {
  const c = usePalette();
  return (
    <Pressable
      onPress={() => router.push(href)}
      accessibilityRole="button"
      style={({ pressed }) => ({
        width: '48.5%',
        backgroundColor: pressed ? c.hover : c.card,
        borderRadius: radius.lg,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: c.sep,
        padding: 13,
        gap: 8,
      })}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <View
          style={{
            width: 34,
            height: 34,
            borderRadius: 10,
            backgroundColor: c.elevated,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Icon name={icon} size={18} color={c.tint} />
        </View>
        <Icon name="chevronRight" size={16} color={c.faint} />
      </View>
      <View style={{ gap: 2 }}>
        <Text style={{ color: c.text, fontSize: 15, fontWeight: '600' }}>{label}</Text>
        <Text numberOfLines={1} style={{ color: c.sub, fontSize: 12 }}>
          {hint}
        </Text>
      </View>
    </Pressable>
  );
}

function WorkspaceSection() {
  const c = usePalette();
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const projects = useEngine((s) => s.projects);
  const cards = useEngine((s) => s.cards);
  const apps = useEngine((s) => s.apps);
  const routines = useEngine((s) => s.routines);
  const [quickOpen, setQuickOpen] = useState(false);

  const allMachines = Object.values(machines);
  const onlineCount = allMachines.filter((m) => m.online && conn[m.workerId] !== 'offline').length;
  const projectCount = Object.keys(projects).length;
  const cardCount = Object.keys(cards).length;
  const appCount = Object.keys(apps).length;
  const allRoutines = Object.values(routines);
  const activeRoutineCount = allRoutines.filter((r) => r.enabled).length;

  return (
    <View>
      <SectionHeader
        title="工作区"
        right={
          <Pressable
            onPress={() => setQuickOpen((v) => !v)}
            hitSlop={8}
            accessibilityRole="button"
            style={({ pressed }) => ({
              flexDirection: 'row',
              alignItems: 'center',
              gap: 5,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 10,
              backgroundColor: pressed ? c.hover : c.accentSoft,
            })}
          >
            <Icon name="inbox" size={14} color={c.tint} />
            <Text style={{ color: c.tint, fontSize: 13, fontWeight: '600' }}>
              {quickOpen ? '收起记一条' : '快速记一条'}
            </Text>
          </Pressable>
        }
      />

      {quickOpen ? (
        <View
          style={{
            marginHorizontal: 16,
            marginBottom: 10,
            padding: 10,
            borderRadius: radius.lg,
            backgroundColor: c.card,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: c.sep,
          }}
        >
          <QuickAdd compact autoFocus onAdded={() => setQuickOpen(false)} />
        </View>
      ) : null}

      <View
        style={{
          marginHorizontal: 16,
          flexDirection: 'row',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          rowGap: 10,
        }}
      >
        <WorkspaceTile
          href="/board"
          icon="board"
          label="看板"
          hint={cardCount > 0 ? `${cardCount} 张待办与任务卡` : '管理待办并派发给机器'}
        />
        <WorkspaceTile
          href={'/routines' as Href}
          icon="clock"
          label="例行任务"
          hint={
            allRoutines.length > 0
              ? `${activeRoutineCount} / ${allRoutines.length} 个启用中`
              : '每日实验迭代与定时巡检'
          }
        />
        <WorkspaceTile
          href="/projects"
          icon="folder"
          label="项目"
          hint={projectCount > 0 ? `共 ${projectCount} 个项目` : '跨机器项目与路径配置'}
        />
        <WorkspaceTile
          href={'/apps' as Href}
          icon="globe"
          label="应用"
          hint={appCount > 0 ? `已托管 ${appCount} 个小程序` : '免运维托管小程序与鉴权'}
        />
        <WorkspaceTile href="/collab-memory" icon="book" label="记忆" hint="全局记忆与项目记忆" />
        <WorkspaceTile
          href="/machines"
          icon="server"
          label="机器"
          hint={`${onlineCount} / ${allMachines.length} 台在线`}
        />
      </View>
    </View>
  );
}

// ---------- 3. NoPear API 渠道与密钥（跟随账号） ----------
interface ChannelEditorState {
  isNew: boolean;
  id: string;
  name: string;
  api: ApiProviderProtocol;
  baseUrl: string;
  apiKey: string;
  modelsText: string;
  probedModels: string[];
  probing: boolean;
}

function ApiProvidersSection() {
  const c = usePalette();
  const settings = useEngine((s) => s.settings);
  const machines = useEngine((s) => s.machines);
  const machineConn = useEngine((s) => s.machineConn);

  const [localCandidates, setLocalCandidates] = useState<AccountApiProviderView[]>([]);
  const [candidateWorkerId, setCandidateWorkerId] = useState<string | null>(null);
  const [editor, setEditor] = useState<ChannelEditorState | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [syncingOr, setSyncingOr] = useState(false);

  const onlineWorkerId = useMemo(() => {
    const found = Object.values(machines).find(
      (m) => m.online && machineConn[m.workerId] !== 'offline',
    );
    return found?.workerId ?? null;
  }, [machines, machineConn]);

  useEffect(() => {
    if (!onlineWorkerId) return;
    let cancelled = false;
    void engine
      .inspectMachineProviders(onlineWorkerId)
      .then((res) => {
        if (cancelled) return;
        setCandidateWorkerId(res.workerId);
        setLocalCandidates(res.localCandidates);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [onlineWorkerId, settings?.apiProviders]);

  const channels = useMemo(() => settings?.apiProviders ?? [], [settings?.apiProviders]);

  const openNewChannel = (tpl: ChannelTemplate = CHANNEL_TEMPLATES[0]!) => {
    setEditor({
      isNew: true,
      id: tpl.idPrefix,
      name: tpl.name,
      api: tpl.api,
      baseUrl: tpl.baseUrl,
      apiKey: '',
      modelsText: serializeModelsInput(tpl.defaultModels),
      probedModels: [],
      probing: false,
    });
  };

  const openEditChannel = (ch: AccountApiProviderView) => {
    setEditor({
      isNew: false,
      id: ch.id,
      name: ch.name,
      api: ch.api,
      baseUrl: ch.baseUrl,
      apiKey: '',
      modelsText: serializeModelsInput(ch.models),
      probedModels: [],
      probing: false,
    });
  };

  const applyTemplateToNew = (tpl: ChannelTemplate) => {
    if (!editor) return;
    setEditor({
      ...editor,
      id: tpl.idPrefix,
      name: tpl.name,
      api: tpl.api,
      baseUrl: tpl.baseUrl,
      modelsText:
        tpl.defaultModels.length > 0 ? serializeModelsInput(tpl.defaultModels) : editor.modelsText,
      probedModels: [],
    });
  };

  const probeModels = async () => {
    if (!editor) return;
    if (!/^https?:\/\/.+/i.test(editor.baseUrl.trim())) {
      Alert.alert('提示', '请先填写有效的渠道 Base URL（如 https://api-token.xmax.com）');
      return;
    }
    setEditor({ ...editor, probing: true });
    try {
      const ids = await engine.probeChannelModels({
        baseUrl: editor.baseUrl.trim(),
        apiKey: editor.apiKey.trim() || undefined,
        providerId: !editor.isNew ? editor.id : undefined,
        workerId: onlineWorkerId ?? undefined,
      });
      setEditor((cur) => {
        if (!cur) return null;
        const nextText = !cur.modelsText.trim() && ids.length <= 5 ? ids.join('\n') : cur.modelsText;
        return { ...cur, probing: false, probedModels: ids, modelsText: nextText };
      });
      if (ids.length === 0) {
        Alert.alert('未发现模型', '该渠道 /v1/models 未返回模型列表，请在下方手动输入模型 ID。');
      }
    } catch (e) {
      setEditor((cur) => (cur ? { ...cur, probing: false } : null));
      fail('拉取模型失败')(e);
    }
  };

  const toggleProbedModel = (modelId: string) => {
    if (!editor) return;
    const current = parseModelsInput(editor.modelsText);
    const exists = current.some((m) => m.id === modelId);
    const next = exists
      ? current.filter((m) => m.id !== modelId)
      : [...current, { id: modelId }];
    setEditor({ ...editor, modelsText: serializeModelsInput(next) });
  };

  const saveEditor = async () => {
    if (!editor) return;
    const cleanId = slugifyChannelId(editor.id || editor.name);
    if (!cleanId) {
      Alert.alert('信息不完整', '请填写渠道标识或名称（如 xmax-claude）');
      return;
    }
    if (!/^https?:\/\/.+/i.test(editor.baseUrl.trim())) {
      Alert.alert('信息不完整', '请填写有效的渠道 Base URL（以 http:// 或 https:// 开头）');
      return;
    }
    const existing = channels.find((ch) => ch.id === cleanId);
    const trimmedKey = editor.apiKey.trim();
    if (!trimmedKey && !existing?.hasKey) {
      Alert.alert('信息不完整', '请粘贴该渠道的 API Key');
      return;
    }
    const models = parseModelsInput(editor.modelsText);
    if (cleanId !== 'openrouter' && models.length === 0) {
      Alert.alert('信息不完整', '请填写或点击「从渠道拉取模型」选择至少一个模型 ID');
      return;
    }

    setBusyId(cleanId);
    try {
      await engine.saveApiProviders([
        {
          id: cleanId,
          name: editor.name.trim() || cleanId,
          api: editor.api,
          baseUrl: editor.baseUrl.trim().replace(/\/+$/, ''),
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          enabled: true,
          models,
        },
      ]);
      setEditor(null);
    } catch (e) {
      fail('保存渠道失败')(e);
    } finally {
      setBusyId(null);
    }
  };

  const removeChannel = (id: string, label: string) => {
    Alert.alert('移除 API 渠道', `确定移除渠道「${label}」及其账号级密钥？`, [
      { text: '取消', style: 'cancel' },
      {
        text: '移除',
        style: 'destructive',
        onPress: () => {
          setBusyId(id);
          engine
            .saveApiProviders([{ id, remove: true }])
            .then(() => {
              setEditor((cur) => (cur?.id === id ? null : cur));
            })
            .catch(fail('移除渠道失败'))
            .finally(() => setBusyId(null));
        },
      },
    ]);
  };

  const importLocal = async () => {
    if (!candidateWorkerId || localCandidates.length === 0) return;
    setBusyId('__import__');
    try {
      await engine.importLocalProvidersToAccount(
        candidateWorkerId,
        localCandidates.map((x) => x.id),
      );
      setLocalCandidates([]);
    } catch (e) {
      fail('同步本机密钥失败')(e);
    } finally {
      setBusyId(null);
    }
  };

  const syncOpenRouterFree = async () => {
    if (!onlineWorkerId) return;
    setSyncingOr(true);
    try {
      await engine.syncOpenRouterModels(onlineWorkerId);
    } catch (e) {
      fail('刷新免费模型失败')(e);
    } finally {
      setSyncingOr(false);
    }
  };

  const existingEditing = editor && !editor.isNew ? channels.find((ch) => ch.id === editor.id) : undefined;
  const selectedModelIds = useMemo(
    () => new Set(editor ? parseModelsInput(editor.modelsText).map((m) => m.id) : []),
    [editor],
  );

  return (
    <View>
      <SectionHeader
        title="NoPear API 渠道与密钥（跟随账号）"
        subtitle="管理反代网关（如 X-Max / NewAPI / OneAPI）与官方直连 API，保存后自动同步到账号下所有机器。"
        right={<Button kind="primary" small title="+ 添加渠道" onPress={() => openNewChannel()} />}
      />

      {localCandidates.length > 0 ? (
        <View
          style={{
            marginHorizontal: 16,
            marginBottom: 10,
            padding: 13,
            borderRadius: radius.lg,
            backgroundColor: c.warnSoft,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: c.warn,
            gap: 10,
          }}
        >
          <View style={{ gap: 3 }}>
            <Text style={{ color: c.text, fontSize: 13.5, fontWeight: '600' }}>
              检测到在线机器已有 {localCandidates.length} 项本地密钥（{localCandidates.map((x) => x.name).join('、')}）
            </Text>
            <Text style={{ color: c.sub, fontSize: 12 }}>
              一键导入后即绑定到你的账号，换机器或重启客户端都能直接使用。
            </Text>
          </View>
          <Button
            kind="primary"
            small
            title={busyId === '__import__' ? '同步中…' : '一键同步本机密钥到账号'}
            busy={busyId === '__import__'}
            disabled={busyId === '__import__'}
            onPress={() => void importLocal()}
          />
        </View>
      ) : null}

      {channels.length === 0 ? (
        <Section style={{ marginTop: 0 }}>
          <View style={{ padding: 14, gap: 12 }}>
            <Text style={{ color: c.sub, fontSize: 13, lineHeight: 19 }}>
              尚未配置账号级 API 渠道。添加反代网关或官方密钥后，即可在所有机器的 NoPear (API) 引擎中按渠道分组选择模型。
            </Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              <Button
                kind="tinted"
                small
                title="+ X-Max 反代"
                onPress={() => openNewChannel(CHANNEL_TEMPLATES[1]!)}
              />
              <Button
                kind="tinted"
                small
                title="+ OpenRouter"
                onPress={() => openNewChannel(CHANNEL_TEMPLATES[2]!)}
              />
              <Button
                kind="tinted"
                small
                title="+ 自定义反代"
                onPress={() => openNewChannel(CHANNEL_TEMPLATES[0]!)}
              />
            </View>
          </View>
        </Section>
      ) : (
        <Section style={{ marginTop: 0 }}>
          {channels.map((ch, idx) => (
            <View
              key={ch.id}
              style={{
                padding: 14,
                gap: 8,
                borderBottomWidth: idx === channels.length - 1 ? 0 : StyleSheet.hairlineWidth,
                borderBottomColor: c.sep,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                <Text style={{ color: c.text, fontSize: 15, fontWeight: '600' }}>{ch.name}</Text>
                <Pill text={ch.id} />
                <Pill text={PROTOCOL_BADGE[ch.api] ?? ch.api} color={c.tint} bg={c.accentSoft} />
                {ch.hasKey ? (
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 5,
                      backgroundColor: c.elevated,
                      borderRadius: 999,
                      paddingHorizontal: 8,
                      paddingVertical: 2,
                    }}
                  >
                    <Dot color={c.ok} size={6} />
                    <Text style={{ color: c.ok, fontSize: 11.5, fontWeight: '600', ...mono }}>
                      {ch.keyHint}
                    </Text>
                  </View>
                ) : (
                  <Pill text="未配置密钥" color={c.faint} />
                )}
              </View>

              <Text numberOfLines={1} style={{ color: c.sub, fontSize: 12, ...mono }}>
                {ch.baseUrl}
              </Text>

              {ch.models.length > 0 ? (
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 5, paddingTop: 2 }}>
                  {ch.models.map((m) => (
                    <View
                      key={m.id}
                      style={{
                        paddingHorizontal: 7,
                        paddingVertical: 2.5,
                        borderRadius: 6,
                        backgroundColor: c.elevated,
                      }}
                    >
                      <Text style={{ color: c.text, fontSize: 11.5, ...mono }}>{m.id}</Text>
                    </View>
                  ))}
                </View>
              ) : null}

              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
                {ch.id === 'openrouter' && onlineWorkerId ? (
                  <Button
                    kind="tinted"
                    small
                    title={syncingOr ? '同步中…' : '刷新免费模型'}
                    busy={syncingOr}
                    disabled={syncingOr}
                    onPress={() => void syncOpenRouterFree()}
                  />
                ) : null}
                <Button kind="tinted" small title="编辑" onPress={() => openEditChannel(ch)} />
                <Button
                  kind="danger"
                  small
                  title="移除"
                  disabled={busyId === ch.id}
                  onPress={() => removeChannel(ch.id, ch.name)}
                />
              </View>
            </View>
          ))}
        </Section>
      )}

      {/* Native iOS Sheet for Add / Edit API Channel */}
      <Sheet
        visible={!!editor}
        title={editor?.isNew ? '添加 API 渠道' : `编辑 · ${editor?.name || editor?.id || ''}`}
        onClose={() => setEditor(null)}
        right={
          editor ? (
            <Pressable
              disabled={busyId !== null}
              onPress={() => void saveEditor()}
              hitSlop={8}
            >
              <Text style={{ color: c.tint, fontSize: 16, fontWeight: '600', opacity: busyId ? 0.5 : 1 }}>
                {busyId ? '保存中…' : '保存'}
              </Text>
            </Pressable>
          ) : null
        }
      >
        {editor ? (
          <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
            {editor.isNew ? (
              <View style={{ marginHorizontal: 16, marginTop: 10, gap: 8 }}>
                <Text style={{ color: c.sub, fontSize: 13, fontWeight: '500' }}>快捷模板</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="always"
                  contentContainerStyle={{ gap: 8 }}
                >
                  {CHANNEL_TEMPLATES.map((tpl) => (
                    <Pressable
                      key={tpl.key}
                      onPress={() => applyTemplateToNew(tpl)}
                      style={({ pressed }) => ({
                        paddingHorizontal: 12,
                        paddingVertical: 7,
                        borderRadius: 999,
                        backgroundColor: pressed ? c.hover : c.card,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: c.lineStrong,
                      })}
                    >
                      <Text style={{ color: c.text, fontSize: 13, fontWeight: '500' }}>{tpl.label}</Text>
                    </Pressable>
                  ))}
                </ScrollView>
              </View>
            ) : null}

            <View style={{ marginHorizontal: 16, marginTop: 16, gap: 14 }}>
              <Field
                label="渠道显示名称（在模型列表中分组展示）"
                placeholder="如 X-Max · Claude"
                value={editor.name}
                onChangeText={(nextName) => {
                  const autoId =
                    editor.isNew && (!editor.id || editor.id === slugifyChannelId(editor.name))
                      ? slugifyChannelId(nextName)
                      : editor.id;
                  setEditor({ ...editor, name: nextName, id: autoId });
                }}
              />
              <Field
                label="渠道标识 ID（唯一英文标识）"
                placeholder="如 xmax-claude"
                editable={editor.isNew}
                value={editor.id}
                onChangeText={(id) => setEditor({ ...editor, id })}
                style={[mono, !editor.isNew ? { opacity: 0.6 } : null]}
              />
            </View>

            <Section title="反代 / 接口协议">
              {PROTOCOL_OPTIONS.map((opt, i) => (
                <Row
                  key={opt.value}
                  title={opt.badge}
                  subtitle={opt.label}
                  last={i === PROTOCOL_OPTIONS.length - 1}
                  right={
                    editor.api === opt.value ? (
                      <Text style={{ color: c.tint, fontSize: 17, fontWeight: '600' }}>✓</Text>
                    ) : undefined
                  }
                  onPress={() => setEditor({ ...editor, api: opt.value })}
                />
              ))}
            </Section>

            <View style={{ marginHorizontal: 16, marginTop: 16, gap: 14 }}>
              <Field
                label="渠道 Base URL（反代网关或官方地址）"
                placeholder="https://api-token.xmax.com"
                keyboardType="url"
                value={editor.baseUrl}
                onChangeText={(baseUrl) => setEditor({ ...editor, baseUrl })}
                style={mono}
              />
              <Field
                label={
                  existingEditing?.hasKey
                    ? `API Key（当前已保存 ${existingEditing.keyHint}，留空保持不变）`
                    : 'API Key'
                }
                placeholder={
                  existingEditing?.hasKey ? `${existingEditing.keyHint}（输入新密钥覆盖）` : 'sk-...'
                }
                secureTextEntry
                value={editor.apiKey}
                onChangeText={(apiKey) => setEditor({ ...editor, apiKey })}
                style={mono}
              />

              <View style={{ gap: 8 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <Text style={{ color: c.sub, fontSize: 13, flex: 1 }}>
                    启用模型（每行一个 模型ID 或 模型ID | 显示名）
                  </Text>
                  <Button
                    kind="tinted"
                    small
                    title={editor.probing ? '拉取中…' : '从渠道拉取模型 (/v1/models)'}
                    busy={editor.probing}
                    disabled={editor.probing}
                    onPress={() => void probeModels()}
                  />
                </View>

                {editor.probedModels.length > 0 ? (
                  <View
                    style={{
                      flexDirection: 'row',
                      flexWrap: 'wrap',
                      gap: 6,
                      padding: 10,
                      borderRadius: 12,
                      backgroundColor: c.card,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: c.sep,
                    }}
                  >
                    {editor.probedModels.map((mid) => {
                      const active = selectedModelIds.has(mid);
                      return (
                        <Pressable
                          key={mid}
                          onPress={() => toggleProbedModel(mid)}
                          style={{
                            paddingHorizontal: 9,
                            paddingVertical: 5,
                            borderRadius: 8,
                            backgroundColor: active ? c.tint : c.elevated,
                          }}
                        >
                          <Text
                            style={{
                              color: active ? '#fff' : c.text,
                              fontSize: 12,
                              fontWeight: active ? '600' : '400',
                              ...mono,
                            }}
                          >
                            {active ? '✓ ' : '+ '}
                            {mid}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}

                <Field
                  multiline
                  placeholder={'claude-opus-4-6 | Claude Opus 4.6\nclaude-sonnet-4-6 | Claude Sonnet 4.6'}
                  value={editor.modelsText}
                  onChangeText={(modelsText) => setEditor({ ...editor, modelsText })}
                  style={[mono, { minHeight: 96, textAlignVertical: 'top', fontSize: 13.5 }]}
                />
              </View>

              <Button
                kind="primary"
                title={busyId ? '正在保存并同步到账号…' : '保存渠道到账号'}
                busy={busyId !== null}
                disabled={busyId !== null}
                onPress={() => void saveEditor()}
              />

              {!editor.isNew ? (
                <Button
                  kind="danger"
                  title="移除此渠道"
                  disabled={busyId !== null}
                  onPress={() => removeChannel(editor.id, editor.name || editor.id)}
                />
              ) : null}
            </View>
          </KeyboardAvoidingView>
        ) : null}
      </Sheet>
    </View>
  );
}

// ---------- 4. 跨机器派生会话 / E2E / 自动压缩上下文 ----------
function AccountSwitchesSection() {
  const c = usePalette();
  const settings = useEngine((s) => s.settings);
  const [busySpawn, setBusySpawn] = useState(false);
  const [busyE2e, setBusyE2e] = useState(false);
  const [busyCompact, setBusyCompact] = useState(false);

  const ac = settings?.autoCompact;
  const [thresholdInput, setThresholdInput] = useState('');
  const [keepInput, setKeepInput] = useState('');

  const kStr = (n: number) => String(Math.round(n / 1000));
  const shownThreshold = thresholdInput !== '' ? thresholdInput : ac ? kStr(ac.thresholdTokens) : '';
  const shownKeep = keepInput !== '' ? keepInput : ac ? kStr(ac.keepRecentTokens) : '';

  const toggleSpawn = async (next: boolean) => {
    if (!settings || busySpawn) return;
    setBusySpawn(true);
    try {
      await engine.setCrossMachineSpawn(next);
    } catch (e) {
      fail('切换失败')(e);
    } finally {
      setBusySpawn(false);
    }
  };

  const toggleE2e = (next: boolean) => {
    if (!settings || busyE2e) return;
    const run = async () => {
      setBusyE2e(true);
      try {
        await engine.setE2e(next);
      } catch (e) {
        fail('切换 E2E 失败')(e);
      } finally {
        setBusyE2e(false);
      }
    };
    if (next) {
      Alert.alert(
        '开启端到端加密（E2E）',
        '开启后客户端与机器之间的数据帧全部加密，SaaS 无法读写会话内容；跨机器会话类工具（session_history / session_start / session_tag）将不可用。继续？',
        [
          { text: '取消', style: 'cancel' },
          { text: '开启 E2E', onPress: () => void run() },
        ],
      );
    } else {
      void run();
    }
  };

  const saveCompact = async (patch: Parameters<typeof engine.setAutoCompact>[0]) => {
    setBusyCompact(true);
    try {
      await engine.setAutoCompact(patch);
      setThresholdInput('');
      setKeepInput('');
    } catch (e) {
      fail('保存失败')(e);
    } finally {
      setBusyCompact(false);
    }
  };

  const dirtyCompact =
    Boolean(ac) &&
    ((thresholdInput !== '' && thresholdInput !== kStr(ac!.thresholdTokens)) ||
      (keepInput !== '' && keepInput !== kStr(ac!.keepRecentTokens)));

  return (
    <View>
      <SectionHeader title="安全与会话策略" />
      <Section style={{ marginTop: 0 }}>
        <Row
          title="跨机器派生会话"
          subtitle="开启后，Agent 可通过 session_start 将子任务派发到账号下的其他在线机器"
          right={
            <Switch
              value={settings?.crossMachineSpawn ?? false}
              disabled={!settings || busySpawn}
              onValueChange={(v) => void toggleSpawn(v)}
            />
          }
        />
        <Row
          title="端到端加密（E2E）"
          subtitle="开启后客户端与机器之间的数据帧全程加密，SaaS 仅转发密文"
          last
          right={
            <Switch
              value={settings?.e2e ?? false}
              disabled={!settings || busyE2e}
              onValueChange={toggleE2e}
            />
          }
        />
      </Section>

      <Section
        title="自动压缩上下文"
        footer="当会话上下文达到阈值（20–900 千 tokens）时自动把较早内容压缩成摘要，保留最近内容（1–200 千 tokens）不压缩。"
      >
        <Row
          title="自动压缩上下文"
          subtitle={ac ? (ac.enabled ? '已开启' : '已关闭') : '加载中…'}
          right={
            <Switch
              value={ac?.enabled ?? true}
              disabled={!ac || busyCompact}
              onValueChange={(v) => void saveCompact({ enabled: v })}
            />
          }
        />
        <View style={{ padding: 14, gap: 12 }}>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <View style={{ flex: 1 }}>
              <Field
                label="压缩阈值（千 tokens）"
                keyboardType="number-pad"
                value={shownThreshold}
                editable={!!ac && !busyCompact}
                onChangeText={setThresholdInput}
                placeholder="300"
              />
            </View>
            <View style={{ flex: 1 }}>
              <Field
                label="保留最近（千 tokens）"
                keyboardType="number-pad"
                value={shownKeep}
                editable={!!ac && !busyCompact}
                onChangeText={setKeepInput}
                placeholder="20"
              />
            </View>
          </View>
          {dirtyCompact ? (
            <Button
              kind="primary"
              small
              title="保存压缩阈值"
              busy={busyCompact}
              disabled={busyCompact}
              onPress={() =>
                void saveCompact({
                  thresholdTokens: Number(shownThreshold) * 1000,
                  keepRecentTokens: Number(shownKeep) * 1000,
                })
              }
            />
          ) : null}
        </View>
      </Section>
    </View>
  );
}

// ---------- 5. 个人 API Token（MCP） ----------
function ApiTokensSection() {
  const c = usePalette();
  const saasUrl = useEngine((s) => s.saasUrl);
  const qc = useQueryClient();
  const tokens = useQuery({ queryKey: ['apiTokens'], queryFn: () => engine.listApiTokens() });
  const [label, setLabel] = useState('');
  const [fresh, setFresh] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true);
    try {
      const token = await engine.createApiToken(label.trim() || 'MCP');
      setFresh(token);
      setLabel('');
      await qc.invalidateQueries({ queryKey: ['apiTokens'] });
    } catch (e) {
      fail('生成 Token 失败')(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = (id: string, tokenLabel: string) => {
    Alert.alert('删除 API Token', `删除「${tokenLabel}」后，使用它的 MCP 客户端将无法再访问。`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          engine
            .deleteApiToken(id)
            .then(() => qc.invalidateQueries({ queryKey: ['apiTokens'] }))
            .catch(fail('删除失败'));
        },
      },
    ]);
  };

  const config = fresh ? mcpConfigJson(saasUrl, fresh) : '';

  return (
    <View>
      <SectionHeader
        title="个人 API Token（MCP）"
        subtitle="供 Claude Code / Cursor 等 MCP 客户端访问项目、卡片、记忆、机器与会话。"
      />

      <Section style={{ marginTop: 0 }}>
        <View style={{ padding: 14, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <View style={{ flex: 1 }}>
            <Field
              placeholder="名称（如 MacBook Claude Code）"
              value={label}
              onChangeText={setLabel}
            />
          </View>
          <Button
            kind="primary"
            small
            title="生成"
            busy={busy}
            disabled={busy}
            onPress={() => void create()}
          />
        </View>

        {fresh ? (
          <View
            style={{
              marginHorizontal: 14,
              marginBottom: 14,
              padding: 12,
              borderRadius: 12,
              backgroundColor: c.warnSoft,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: c.warn,
              gap: 8,
            }}
          >
            <Text style={{ color: c.text, fontSize: 13, fontWeight: '600' }}>
              Token 只显示这一次，请立即分享或复制保存：
            </Text>
            <Text selectable style={{ color: c.text, fontSize: 12.5, ...mono }}>
              {fresh}
            </Text>
            <View
              style={{
                padding: 10,
                borderRadius: 8,
                backgroundColor: c.code,
              }}
            >
              <Text selectable style={{ color: c.text, fontSize: 11.5, ...mono }}>
                {config}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 }}>
              <Button
                kind="tinted"
                small
                title="分享 Token"
                onPress={() => void Share.share({ message: fresh })}
              />
              <Button
                kind="primary"
                small
                title="分享 MCP JSON"
                onPress={() => void Share.share({ message: config })}
              />
              <Button kind="plain" small title="我已保存" onPress={() => setFresh(null)} />
            </View>
          </View>
        ) : null}

        {tokens.isLoading ? (
          <View style={{ padding: 14 }}>
            <ActivityIndicator size="small" color={c.sub} />
          </View>
        ) : tokens.isError ? (
          <View style={{ padding: 14 }}>
            <Text style={{ color: c.danger, fontSize: 12.5 }}>{errorText(tokens.error)}</Text>
          </View>
        ) : (tokens.data?.length ?? 0) === 0 ? (
          <Row title="暂无个人 API Token" last />
        ) : (
          tokens.data?.map((t, idx, arr) => (
            <Row
              key={t.id}
              title={t.label}
              subtitle={`创建于 ${relativeTime(t.createdAt)} · ${
                t.lastUsedAt ? `最近使用 ${relativeTime(t.lastUsedAt)}` : '从未使用'
              }`}
              last={idx === arr.length - 1}
              right={
                <Button
                  kind="danger"
                  small
                  title="删除"
                  onPress={() => remove(t.id, t.label)}
                />
              }
            />
          ))
        )}
      </Section>
    </View>
  );
}

// ---------- Main Settings Screen ----------
// ---------- 3.5 本地离线语音识别（SenseVoice Small） ----------
function LocalAsrSection() {
  const c = usePalette();
  const status = useMobileAsrStatus();
  const [busy, setBusy] = useState(false);

  const approxSize = formatModelBytes(status.sizeBytes ?? SENSEVOICE_SMALL_TOTAL_APPROX_BYTES);
  const isDownloading = status.downloading || (busy && !status.ready);

  const handleDownload = async () => {
    setBusy(true);
    try {
      await mobileSenseVoice.prepare();
    } catch (err) {
      Alert.alert('下载模型失败', errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const handleClear = () => {
    Alert.alert(
      '清理本地语音模型',
      '删除已下载的 SenseVoice Small 离线模型（约 228 MB）？下次点击麦克风时将自动重新下载。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '清理缓存',
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            mobileSenseVoice
              .clear()
              .catch(fail('清理失败'))
              .finally(() => setBusy(false));
          },
        },
      ],
    );
  };

  return (
    <View>
      <SectionHeader
        title="本地语音输入（SenseVoice Small）"
        subtitle="在 iPhone 本机端侧离线运行量化版 SenseVoice Small（int8），支持中/英/粤/日/韩语音转文字，音频不上传云端。"
      />
      <Section style={{ marginTop: 0 }}>
        <View style={{ padding: 14, gap: 10 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: c.text, fontSize: 15, fontWeight: '600' }}>
                {status.ready
                  ? '离线模型已就绪'
                  : isDownloading
                    ? `正在下载模型 ${status.progressPct}%`
                    : '尚未下载离线模型'}
              </Text>
              <Text style={{ color: c.sub, fontSize: 12.5 }}>
                {status.ready
                  ? `占用空间 ${approxSize} · 完全离线推理`
                  : isDownloading && status.downloadedBytes !== undefined && status.totalBytes
                    ? `${formatModelBytes(status.downloadedBytes)} / ${formatModelBytes(status.totalBytes)}`
                    : `首次点击输入框麦克风或在此预下载（约 ${approxSize}）`}
              </Text>
            </View>

            {status.ready ? (
              <Button
                kind="danger"
                small
                title="清理缓存"
                disabled={busy}
                onPress={handleClear}
              />
            ) : (
              <Button
                kind="tinted"
                small
                title={isDownloading ? `${status.progressPct}%` : '下载模型'}
                busy={isDownloading}
                disabled={isDownloading}
                onPress={() => void handleDownload()}
              />
            )}
          </View>

          {isDownloading ? (
            <View
              style={{
                height: 6,
                borderRadius: 3,
                backgroundColor: c.elevated,
                overflow: 'hidden',
              }}
            >
              <View
                style={{
                  height: '100%',
                  width: `${Math.max(3, Math.min(100, status.progressPct))}%`,
                  borderRadius: 3,
                  backgroundColor: c.tint,
                }}
              />
            </View>
          ) : null}

          {status.error ? (
            <Text style={{ color: c.danger, fontSize: 12.5 }}>{status.error}</Text>
          ) : null}
        </View>
      </Section>
    </View>
  );
}

export default function Settings() {
  const c = usePalette();
  const user = useEngine((s) => s.user);
  const saasUrl = useEngine((s) => s.saasUrl);
  const clientPub = useEngine((s) => s.clientPub);
  const error = useEngine((s) => s.error);

  const logout = () =>
    Alert.alert('退出登录', '本机的客户端密钥会保留，重新登录后可直接使用。', [
      { text: '取消', style: 'cancel' },
      { text: '退出', style: 'destructive', onPress: () => void engine.logout() },
    ]);

  return (
    <View style={{ flex: 1, backgroundColor: c.grouped }}>
      <TopBar title="设置与工作区" />
      <ScrollView
        style={{ backgroundColor: c.grouped }}
        contentContainerStyle={{ paddingBottom: 44 }}
        keyboardShouldPersistTaps="handled"
      >
        <UsageSection />
        <WorkspaceSection />
        <ApiProvidersSection />
        <LocalAsrSection />
        <AccountSwitchesSection />
        <ApiTokensSection />

        <SectionHeader title="账号与连接信息" />
        <Section
          style={{ marginTop: 0 }}
          footer="修改 SaaS 服务器地址需先退出登录，在登录页切换。"
        >
          <Row title={user?.email ?? '—'} subtitle="当前登录账号" />
          <Row title={saasUrl} subtitle="SaaS 服务地址" last />
        </Section>

        <Section
          title="客户端公钥"
          footer="E2E 开启时，SaaS 只转发密文，只有已授权的客户端公钥能与你的机器通信。"
        >
          <View style={{ padding: 14, gap: 10 }}>
            <Text selectable style={{ color: c.text, fontSize: 12, ...mono }}>
              {clientPub ?? '—'}
            </Text>
            {clientPub ? (
              <View style={{ alignItems: 'flex-start' }}>
                <Button
                  kind="tinted"
                  small
                  title="分享公钥"
                  onPress={() => void Share.share({ message: clientPub })}
                />
              </View>
            ) : null}
          </View>
        </Section>

        {error ? (
          <Section title="最近错误">
            <View style={{ padding: 14 }}>
              <Text selectable style={{ color: c.danger, fontSize: 13 }}>
                {error}
              </Text>
            </View>
          </Section>
        ) : null}

        <Section>
          <Row title="退出登录" destructive onPress={logout} last />
        </Section>
      </ScrollView>
    </View>
  );
}
