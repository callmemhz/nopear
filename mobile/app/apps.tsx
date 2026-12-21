// Mobile Hosted Apps Management Screen (`/apps` — full parity with web/src/routes/apps.tsx):
// Direct control-plane management against NoPear SaaS (works even when all user machines are asleep/offline!):
// - View & customize personal `<spaceSlug>` (`https://<app>-<space>.nopear.dev`)
// - Open app with 1-tap authenticated ticket in system browser, or native Share link
// - Switch 3-tier Google OAuth access (`owner` / `restricted` + allowedEmails / `public`) & pause/resume
// - Manage encrypted `env.secrets`, inspect `/api/*` logs, and 1-tap rollback releases without losing SQLite data

import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Linking,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  APP_VISIBILITIES,
  type AppVisibility,
  type HostedApp,
  type HostedAppLogEntry,
} from '@nopear/protocol';
import {
  APP_VISIBILITY_HINT,
  APP_VISIBILITY_LABEL,
  APP_VISIBILITY_SHORT,
  formatAllowedEmailsInput,
  formatModelBytes,
  formatSpaceDomainPattern,
  isValidSpaceSlug,
  parseAllowedEmailsInput,
  sortHostedApps,
} from '@nopear/core';
import { engine, errorText, useEngine } from '../src/engine';
import { relativeTime } from '../src/format';
import { Icon } from '../src/components/Icon';
import { TopBar, TopBarButton } from '../src/components/TopBar';
import { Button, Empty, mono, radius, Section, usePalette } from '../src/theme';

type PanelTab = 'auth' | 'secrets' | 'releases' | 'logs';

function MobileAppCard({ app }: { app: HostedApp }) {
  const c = usePalette();
  const [tab, setTab] = useState<PanelTab | null>(null);
  const [busy, setBusy] = useState(false);

  const [visDraft, setVisDraft] = useState<AppVisibility>(app.visibility);
  const [allowMembersDraft, setAllowMembersDraft] = useState(app.allowWorkspaceMembers);
  const [emailsDraft, setEmailsDraft] = useState(() => formatAllowedEmailsInput(app.allowedEmails));

  const [secretKeyDraft, setSecretKeyDraft] = useState('');
  const [secretValDraft, setSecretValDraft] = useState('');

  const [logs, setLogs] = useState<HostedAppLogEntry[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);

  useEffect(() => {
    setVisDraft(app.visibility);
    setAllowMembersDraft(app.allowWorkspaceMembers);
    setEmailsDraft(formatAllowedEmailsInput(app.allowedEmails));
  }, [app.visibility, app.allowWorkspaceMembers, app.allowedEmails]);

  const loadLogs = async () => {
    setLogsLoading(true);
    try {
      setLogs(await engine.getAppLogs(app.id, { limit: 40 }));
    } catch (e) {
      Alert.alert('拉取日志失败', errorText(e));
    } finally {
      setLogsLoading(false);
    }
  };

  const toggleTab = (next: PanelTab) => {
    if (tab === next) {
      setTab(null);
      return;
    }
    setTab(next);
    if (next === 'logs') void loadLogs();
  };

  const handleOpen = async () => {
    setBusy(true);
    try {
      const targetUrl = app.visibility === 'public' ? app.url : await engine.openAppUrl(app.id);
      await Linking.openURL(targetUrl);
    } catch (e) {
      Alert.alert('打开失败', errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const handleShare = () => {
    void Share.share({
      title: app.title,
      message: `${app.title}\n${app.url}`,
      url: app.url,
    });
  };

  const handleSaveAuth = async () => {
    setBusy(true);
    try {
      await engine.updateApp(app.id, {
        visibility: visDraft,
        allowWorkspaceMembers: allowMembersDraft,
        allowedEmails: parseAllowedEmailsInput(emailsDraft),
      });
      Alert.alert('已保存', '访问权限已更新');
    } catch (e) {
      Alert.alert('保存失败', errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEnabled = async () => {
    setBusy(true);
    try {
      await engine.updateApp(app.id, { enabled: !app.enabled });
    } catch (e) {
      Alert.alert('操作失败', errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSecret = async () => {
    const k = secretKeyDraft.trim();
    const v = secretValDraft;
    if (!k || !v) return;
    setBusy(true);
    try {
      await engine.updateApp(app.id, { secrets: { [k]: v } });
      setSecretKeyDraft('');
      setSecretValDraft('');
    } catch (e) {
      Alert.alert('保存密钥失败', errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSecret = (k: string) => {
    Alert.alert('删除环境变量', `确定删除「${k}」？`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          void engine.updateApp(app.id, { secrets: { [k]: null } }).catch((e) => Alert.alert('失败', errorText(e)));
        },
      },
    ]);
  };

  const handleRollback = (versionId: string) => {
    Alert.alert('回滚版本', `确定回滚到 ${versionId}？（应用专属 SQLite 数据不会丢失）`, [
      { text: '取消', style: 'cancel' },
      {
        text: '回滚',
        onPress: () => {
          void engine.updateApp(app.id, { rollbackToVersion: versionId }).catch((e) => Alert.alert('回滚失败', errorText(e)));
        },
      },
    ]);
  };

  const handleDeleteApp = () => {
    Alert.alert('删除应用', `确定永久下线并删除「${app.title} (${app.slug})」及全部 SQLite 数据？`, [
      { text: '取消', style: 'cancel' },
      {
        text: '永久删除',
        style: 'destructive',
        onPress: () => {
          void engine.deleteApp(app.id).catch((e) => Alert.alert('删除失败', errorText(e)));
        },
      },
    ]);
  };

  return (
    <View
      style={{
        marginHorizontal: 16,
        marginBottom: 12,
        borderRadius: radius.lg,
        backgroundColor: c.card,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: c.sep,
        padding: 14,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
        <View style={{ flex: 1, gap: 3 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <View
              style={{
                width: 8,
                height: 8,
                borderRadius: 4,
                backgroundColor: app.enabled ? c.ok : c.faint,
              }}
            />
            <Text style={{ color: c.text, fontSize: 16, fontWeight: '600' }}>{app.title}</Text>
            <Text style={[mono, { color: c.sub, fontSize: 11, backgroundColor: c.elevated, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 }]}>
              {app.slug}
            </Text>
            <Text
              style={{
                color: app.visibility === 'public' ? c.ok : app.visibility === 'restricted' ? c.warn : c.sub,
                fontSize: 11,
                fontWeight: '600',
              }}
            >
              · {APP_VISIBILITY_SHORT[app.visibility]}
            </Text>
          </View>
          {app.description ? <Text style={{ color: c.sub, fontSize: 13 }}>{app.description}</Text> : null}
          <Text style={{ color: c.faint, fontSize: 11 }}>
            {app.activeVersionId ?? '未发布'} · 静态 {formatModelBytes(app.storageBytes)}
            {app.hasApi ? ` · /api + SQLite ${formatModelBytes(app.dbBytes)}` : ''} · {relativeTime(app.updatedAt)}
          </Text>
        </View>

        <View style={{ flexDirection: 'row', gap: 6 }}>
          <Button small kind="tinted" title="分享" onPress={handleShare} />
          <Button small title="打开" disabled={!app.enabled || busy} onPress={() => void handleOpen()} />
        </View>
      </View>

      <Pressable
        onPress={handleShare}
        style={{
          backgroundColor: c.field,
          borderRadius: radius.sm,
          paddingHorizontal: 10,
          paddingVertical: 7,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
        }}
      >
        <Icon name="globe" size={14} color={c.sub} />
        <Text numberOfLines={1} style={[mono, { flex: 1, color: c.sub, fontSize: 12 }]}>
          {app.url}
        </Text>
      </Pressable>

      {/* Tabs */}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingTop: 2 }}>
        {(
          [
            ['auth', '鉴权'],
            ['secrets', `密钥(${app.secretKeys.length})`],
            ['releases', `版本(${app.releases.length})`],
            ['logs', '日志'],
          ] as const
        ).map(([id, label]) => {
          const active = tab === id;
          return (
            <Pressable
              key={id}
              onPress={() => toggleTab(id)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 8,
                backgroundColor: active ? c.tint : c.elevated,
              }}
            >
              <Text style={{ color: active ? c.tintText : c.text, fontSize: 12, fontWeight: '600' }}>{label}</Text>
            </Pressable>
          );
        })}
        <View style={{ flex: 1 }} />
        <Pressable
          onPress={() => void handleToggleEnabled()}
          style={{ paddingHorizontal: 8, paddingVertical: 5 }}
        >
          <Text style={{ color: c.sub, fontSize: 12 }}>{app.enabled ? '暂停' : '恢复'}</Text>
        </Pressable>
        <Pressable onPress={handleDeleteApp} style={{ paddingHorizontal: 8, paddingVertical: 5 }}>
          <Text style={{ color: c.danger, fontSize: 12 }}>删除</Text>
        </Pressable>
      </View>

      {tab === 'auth' ? (
        <View style={{ gap: 10, paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.sep }}>
          {APP_VISIBILITIES.map((v) => {
            const selected = visDraft === v;
            return (
              <Pressable
                key={v}
                onPress={() => setVisDraft(v)}
                style={{
                  padding: 10,
                  borderRadius: radius.md,
                  borderWidth: 1,
                  borderColor: selected ? c.tint : c.sep,
                  backgroundColor: selected ? c.accentSoft : c.field,
                  gap: 2,
                }}
              >
                <Text style={{ color: c.text, fontSize: 13, fontWeight: '600' }}>{APP_VISIBILITY_LABEL[v]}</Text>
                <Text style={{ color: c.sub, fontSize: 11 }}>{APP_VISIBILITY_HINT[v]}</Text>
              </Pressable>
            );
          })}

          {visDraft === 'restricted' ? (
            <View style={{ gap: 8 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <Text style={{ color: c.text, fontSize: 13, flex: 1 }}>允许工作区白名单成员访问</Text>
                <Switch value={allowMembersDraft} onValueChange={setAllowMembersDraft} />
              </View>
              <Text style={{ color: c.sub, fontSize: 12 }}>额外授权 Google 邮箱（逗号或换行分隔）：</Text>
              <TextInput
                multiline
                value={emailsDraft}
                onChangeText={setEmailsDraft}
                placeholder="friend@gmail.com, teammate@company.com"
                placeholderTextColor={c.faint}
                autoCapitalize="none"
                style={[
                  mono,
                  {
                    color: c.text,
                    backgroundColor: c.field,
                    borderRadius: radius.sm,
                    padding: 9,
                    minHeight: 56,
                    fontSize: 12,
                  },
                ]}
              />
            </View>
          ) : null}

          <Button small title="保存访问权限" busy={busy} onPress={() => void handleSaveAuth()} />
        </View>
      ) : null}

      {tab === 'secrets' ? (
        <View style={{ gap: 8, paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.sep }}>
          <Text style={{ color: c.sub, fontSize: 12 }}>加密存储，仅注入后端 env.secrets：</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
            {app.secretKeys.length === 0 ? (
              <Text style={{ color: c.faint, fontSize: 12 }}>暂无密钥</Text>
            ) : (
              app.secretKeys.map((k) => (
                <Pressable
                  key={k}
                  onPress={() => handleDeleteSecret(k)}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 4,
                    backgroundColor: c.elevated,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: 6,
                  }}
                >
                  <Text style={[mono, { color: c.text, fontSize: 12 }]}>{k}</Text>
                  <Text style={{ color: c.danger, fontSize: 12 }}>×</Text>
                </Pressable>
              ))
            )}
          </View>
          <TextInput
            value={secretKeyDraft}
            onChangeText={(t) => setSecretKeyDraft(t.toUpperCase().replace(/[^A-Z0-9_]/g, ''))}
            placeholder="变量名 (如 API_KEY)"
            placeholderTextColor={c.faint}
            autoCapitalize="characters"
            style={[mono, { color: c.text, backgroundColor: c.field, borderRadius: radius.sm, padding: 9, fontSize: 12 }]}
          />
          <TextInput
            value={secretValDraft}
            onChangeText={setSecretValDraft}
            placeholder="变量值"
            placeholderTextColor={c.faint}
            secureTextEntry
            autoCapitalize="none"
            style={[mono, { color: c.text, backgroundColor: c.field, borderRadius: radius.sm, padding: 9, fontSize: 12 }]}
          />
          <Button
            small
            title="保存密钥"
            disabled={!secretKeyDraft.trim() || !secretValDraft}
            busy={busy}
            onPress={() => void handleSaveSecret()}
          />
        </View>
      ) : null}

      {tab === 'releases' ? (
        <View style={{ gap: 6, paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.sep }}>
          {app.releases.map((rel) => {
            const current = rel.versionId === app.activeVersionId;
            return (
              <View
                key={rel.versionId}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  backgroundColor: c.field,
                  borderRadius: radius.sm,
                  padding: 9,
                }}
              >
                <View style={{ flex: 1 }}>
                  <Text style={[mono, { color: c.text, fontSize: 12, fontWeight: '600' }]}>
                    {rel.versionId} {current ? '· 当前生效' : ''}
                  </Text>
                  <Text style={{ color: c.sub, fontSize: 11 }}>
                    {rel.fileCount} 文件 · {formatModelBytes(rel.sizeBytes)} · {relativeTime(rel.createdAt)}
                  </Text>
                </View>
                {!current ? (
                  <Button small kind="tinted" title="回滚" onPress={() => handleRollback(rel.versionId)} />
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {tab === 'logs' ? (
        <View style={{ gap: 6, paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.sep }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <Text style={{ color: c.sub, fontSize: 12 }}>最近 /api 请求与输出</Text>
            <Pressable onPress={() => void loadLogs()}>
              <Text style={{ color: c.tint, fontSize: 12, fontWeight: '600' }}>{logsLoading ? '刷新中…' : '刷新'}</Text>
            </Pressable>
          </View>
          {logs.length === 0 ? (
            <Text style={{ color: c.faint, fontSize: 12 }}>{logsLoading ? '加载中…' : '暂无日志记录'}</Text>
          ) : (
            <View style={{ backgroundColor: c.code, borderRadius: radius.sm, padding: 8, gap: 4 }}>
              {logs.slice(0, 20).map((l) => (
                <Text
                  key={l.id}
                  style={[
                    mono,
                    {
                      fontSize: 11,
                      color: l.level === 'error' ? c.danger : l.level === 'warn' ? c.warn : c.text,
                    },
                  ]}
                >
                  [{new Date(l.ts).toLocaleTimeString()}] {l.message}
                </Text>
              ))}
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}

export default function AppsScreen() {
  const c = usePalette();
  const saasUrl = useEngine((s) => s.saasUrl);
  const spaceSlug = useEngine((s) => s.settings?.spaceSlug);
  const appsMap = useEngine((s) => s.apps);
  const apps = useMemo(() => sortHostedApps(appsMap), [appsMap]);

  const [editingSlug, setEditingSlug] = useState(false);
  const [slugDraft, setSlugDraft] = useState('');
  const [savingSlug, setSavingSlug] = useState(false);

  useEffect(() => {
    void engine.refreshApps().catch(() => {});
  }, []);

  const saveSlug = async () => {
    const clean = slugDraft.trim().toLowerCase();
    if (!isValidSpaceSlug(clean)) {
      Alert.alert('格式无效', '空间标识需为 2–20 位小写字母或数字（不含连字符 -）');
      return;
    }
    setSavingSlug(true);
    try {
      await engine.setSpaceSlug(clean);
      setEditingSlug(false);
    } catch (e) {
      Alert.alert('修改失败', errorText(e));
    } finally {
      setSavingSlug(false);
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: c.grouped }}>
      <TopBar
        title="托管应用"
        right={<TopBarButton icon="refresh" label="刷新" onPress={() => void engine.refreshApps().catch(() => {})} />}
      />
      <ScrollView contentContainerStyle={{ paddingBottom: 44 }}>
        <Section
          title="个人托管空间"
          footer="在手机聊天框让任意在线机器上的 Agent 调用 app_deploy 即可一键发布小程序；上线后 24 小时托管在 NoPear 云端，电脑休眠也不掉线。"
        >
          <View style={{ padding: 14, gap: 10 }}>
            <Text style={[mono, { color: c.text, fontSize: 13 }]}>
              {formatSpaceDomainPattern(saasUrl, spaceSlug)}
            </Text>
            {!editingSlug ? (
              <Pressable
                onPress={() => {
                  setSlugDraft(spaceSlug ?? '');
                  setEditingSlug(true);
                }}
              >
                <Text style={{ color: c.tint, fontSize: 13, fontWeight: '600' }}>修改空间标识</Text>
              </Pressable>
            ) : (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <TextInput
                  value={slugDraft}
                  onChangeText={(t) => setSlugDraft(t.toLowerCase().replace(/[^a-z0-9]/g, ''))}
                  placeholder="如 zhaohe"
                  placeholderTextColor={c.faint}
                  autoCapitalize="none"
                  maxLength={20}
                  style={[
                    mono,
                    {
                      flex: 1,
                      color: c.text,
                      backgroundColor: c.field,
                      borderRadius: radius.sm,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      fontSize: 13,
                    },
                  ]}
                />
                <Button small title="保存" busy={savingSlug} onPress={() => void saveSlug()} />
                <Button small kind="plain" title="取消" onPress={() => setEditingSlug(false)} />
              </View>
            )}
          </View>
        </Section>

        {apps.length === 0 ? (
          <Section>
            <Empty
              title="还没有部署任何应用"
              hint="在会话中对 Agent 说：「帮我写一个聚餐报名小程序，部署到 NoPear 并设为公开访问」即可自动上线"
            />
          </Section>
        ) : (
          <View style={{ marginTop: 14 }}>
            {apps.map((app) => (
              <MobileAppCard key={app.id} app={app} />
            ))}
          </View>
        )}
      </ScrollView>
    </View>
  );
}
