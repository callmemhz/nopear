// Canonical Minimal Sidebar Drawer (mirrors web/src/components/Sidebar.tsx & AGENTS.md §2.1):
// - Top header: ONLY `NoPear` brand (tap → /new) and `+` new session icon button (no stacked nav menu)
// - Search + Filter sheet (view density: compact / detailed, status: all / starred / archived, project filter)
// - Unread summary bar + session tree: Pinned → Active Projects → Ungrouped → Archived Projects (with parent-child `↳` indentation)
// - Bottom account bar: Avatar + Email + `🟢 X 台在线` (tap → /machines) + `⚙️` gear (tap → /settings)
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Animated, Easing, Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { router, usePathname, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { sessionKey, type Project, type Session } from '@nopear/protocol';
import {
  buildSessionForest, groupSessions, isDotSession, parseCollapsed, pickProjectTarget, serializeCollapsed, sessionActivity, SESSION_ACTIVITY_LABEL, toggleCollapsed, UNGROUPED,
  type SessionFilter, type SessionGroup, type SessionTreeNode,
} from '@nopear/core';
import { engine, errorText, useEngine } from '../engine';
import { platform } from '../platform';
import { initials, relativeTime, sessionHref, sessionTitle } from '../format';
import { parseSessionPath } from '../drawerMath';
import { actionMenu } from '../QuickAdd';
import { clearAllUnread, useUnreadMap } from '../notifications';
import { sessionRowMenu } from '../sessionActions';
import { Icon } from '../components/Icon';
import { Row, Section, Sheet, mono, usePalette } from '../theme';
import { useDrawer } from './Drawer';

const COLLAPSED_KEY = 'nopear.drawerCollapsed';
const PARENT_COLLAPSED_KEY = 'nopear.drawerCollapsedParents.v1';
const DENSITY_KEY = 'nopear.sessionDensity';
const SHOW_AGENT_KEY = 'nopear.showAgentBadge';
const ARCHIVED_SECTION_ID = '__archived_projects__';
export type SessionDensity = 'compact' | 'detailed';
const FILTER_LABEL: Record<SessionFilter, string> = { all: '全部', starred: '星标', archived: '归档' };

function useCollapsedGroups() {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set([ARCHIVED_SECTION_ID]));
  const ref = useRef(collapsed);
  useEffect(() => {
    let alive = true;
    platform.storage.get(COLLAPSED_KEY).then((v) => {
      if (!alive || !v) return;
      ref.current = parseCollapsed(v);
      setCollapsed(ref.current);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const toggle = useCallback((id: string) => {
    ref.current = toggleCollapsed(ref.current, id);
    setCollapsed(ref.current);
    void platform.storage.set(COLLAPSED_KEY, serializeCollapsed(ref.current)).catch(() => {});
  }, []);
  return { collapsed, toggle };
}

function useSessionDensity() {
  const [density, setDensityState] = useState<SessionDensity>('compact');
  useEffect(() => {
    let alive = true;
    platform.storage.get(DENSITY_KEY).then((v) => {
      if (alive && (v === 'compact' || v === 'detailed')) setDensityState(v);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const setDensity = useCallback((next: SessionDensity) => {
    setDensityState(next);
    void platform.storage.set(DENSITY_KEY, next).catch(() => {});
  }, []);
  return { density, setDensity };
}

function useShowAgentBadge() {
  const [showAgentBadge, setShowState] = useState<boolean>(false);
  useEffect(() => {
    let alive = true;
    platform.storage.get(SHOW_AGENT_KEY).then((v) => {
      if (alive && v === '1') setShowState(true);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const setShowAgentBadge = useCallback((next: boolean) => {
    setShowState(next);
    void platform.storage.set(SHOW_AGENT_KEY, next ? '1' : '0').catch(() => {});
  }, []);
  return { showAgentBadge, setShowAgentBadge };
}

/** Left-edge slim vertical status bar: working (green pulse) > background tasks (blue pulse) > error (red) > active selection (tint) > idle (hidden). */
function StatusEdgeBar({ status, taskCount, active }: { status: Session['status']; taskCount: number; active: boolean }) {
  const c = usePalette();
  const a = sessionActivity({ status, taskCount });
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (a !== 'running' && a !== 'background') { opacity.setValue(1); return; }
    const half = a === 'running' ? 1000 : 1500;
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(opacity, { toValue: 0.35, duration: half, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
      Animated.timing(opacity, { toValue: 1, duration: half, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [a, opacity]);
  const color =
    a === 'running'
      ? c.ok
      : a === 'background'
        ? c.info
        : a === 'error'
          ? c.danger
          : active
            ? c.tint
            : null;
  if (!color) return null;
  return (
    <Animated.View
      accessibilityLabel={SESSION_ACTIVITY_LABEL[a]}
      style={{
        position: 'absolute',
        left: 2,
        top: 7,
        bottom: 7,
        width: 2.5,
        borderRadius: 2,
        backgroundColor: color,
        opacity,
      }}
    />
  );
}

/** Flatten multi-level `buildSessionForest` respecting collapsed parent sessions. */
function flattenSessionForest(
  sessions: readonly Session[],
  collapsedParents: ReadonlySet<string>,
  searching: boolean,
): Array<{
  session: Session;
  depth: number;
  descendantCount: number;
  hasActiveDescendant: boolean;
  childrenCollapsed: boolean;
}> {
  const forest = buildSessionForest(sessions);
  const out: Array<{
    session: Session;
    depth: number;
    descendantCount: number;
    hasActiveDescendant: boolean;
    childrenCollapsed: boolean;
  }> = [];
  const walk = (nodes: readonly SessionTreeNode[]) => {
    for (const n of nodes) {
      const childrenCollapsed = !searching && n.children.length > 0 && collapsedParents.has(n.key);
      out.push({
        session: n.session,
        depth: n.depth,
        descendantCount: n.descendantCount,
        hasActiveDescendant: n.hasActiveDescendant,
        childrenCollapsed,
      });
      if (n.children.length > 0 && !childrenCollapsed) {
        walk(n.children);
      }
    }
  };
  walk(forest);
  return out;
}

const SessionRow = memo(function SessionRow({
  s, active, unread, depth = 0, descendantCount = 0, hasActiveDescendant = false, childrenCollapsed = false, onToggleChildren, density, showAgentBadge, machineLabel, now, onOpen,
}: {
  s: Session;
  active: boolean;
  unread: boolean;
  depth?: number;
  descendantCount?: number;
  hasActiveDescendant?: boolean;
  childrenCollapsed?: boolean;
  onToggleChildren?: () => void;
  density: SessionDensity;
  showAgentBadge: boolean;
  machineLabel: string | null;
  now: number;
  onOpen: (s: Session) => void;
}) {
  const isChild = depth > 0;
  const c = usePalette();
  const projects = useEngine((st) => st.projects);
  const agentTag =
    showAgentBadge && s.runtime && s.runtime !== 'pi'
      ? s.runtime === 'claude'
        ? 'CC'
        : s.runtime === 'codex'
          ? 'CX'
          : s.runtime === 'agy'
            ? 'AGY'
            : 'GK'
      : null;
  return (
    <Pressable
      onPress={() => onOpen(s)}
      onLongPress={() => sessionRowMenu(s, projects)}
      delayLongPress={350}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      style={({ pressed }) => ({
        minHeight: density === 'detailed' ? 54 : 38,
        paddingVertical: density === 'detailed' ? 7 : 5,
        paddingLeft: 10 + Math.min(depth, 4) * 12,
        paddingRight: 8,
        borderRadius: 10,
        backgroundColor: active ? c.active : pressed ? c.hover : 'transparent',
      })}
    >
      <StatusEdgeBar
        status={s.status === 'idle' && childrenCollapsed && hasActiveDescendant ? 'running' : s.status}
        taskCount={s.taskCount}
        active={active}
      />
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        {descendantCount > 0 && onToggleChildren ? (
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              onToggleChildren();
            }}
            hitSlop={8}
            style={{ transform: [{ rotate: childrenCollapsed ? '0deg' : '90deg' }] }}
          >
            <Icon name="chevronRight" size={12} color={c.sub} />
          </Pressable>
        ) : isChild ? (
          <Text style={{ color: c.faint, fontSize: 12 }}>↳</Text>
        ) : null}
        {isChild && s.linkName ? (
          <View style={{ backgroundColor: c.accentSoft, borderRadius: 4, paddingHorizontal: 4, paddingVertical: 1 }}>
            <Text numberOfLines={1} style={[{ color: c.tint, fontSize: 10, fontWeight: '600', maxWidth: 68 }, mono]}>#{s.linkName}</Text>
          </View>
        ) : null}
        {isDotSession(s) ? <Icon name="target" size={13} color={c.tint} /> : null}
        {agentTag ? (
          <View style={{ backgroundColor: c.hover, borderRadius: 4, paddingHorizontal: 4, paddingVertical: 1 }}>
            <Text style={{ color: c.sub, fontSize: 10, fontWeight: '600' }}>{agentTag}</Text>
          </View>
        ) : null}
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: c.text,
            fontSize: 14.5,
            fontWeight: active || unread ? '600' : '400',
          }}
        >
          {sessionTitle(s)}
        </Text>
        {childrenCollapsed && descendantCount > 0 ? (
          <View style={{ backgroundColor: c.hover, borderRadius: 999, paddingHorizontal: 6, paddingVertical: 1 }}>
            <Text style={{ color: hasActiveDescendant ? c.ok : c.sub, fontSize: 10.5, fontWeight: '600' }}>+{descendantCount}</Text>
          </View>
        ) : null}
        {unread && !active ? (
          <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: c.tint }} />
        ) : null}
        {s.promptCount > 0 ? (
          <View style={{ backgroundColor: c.warnSoft, borderRadius: 999, paddingHorizontal: 6, paddingVertical: 1 }}>
            <Text style={{ color: c.warn, fontSize: 11, fontWeight: '600' }}>待答 {s.promptCount}</Text>
          </View>
        ) : null}
        {s.starred ? <Icon name="star" size={12} color={c.warn} fill={c.warn} /> : null}
        {density === 'compact' && machineLabel ? (
          <Text numberOfLines={1} style={{ maxWidth: 64, color: c.faint, fontSize: 11 }}>{machineLabel}</Text>
        ) : null}
        <Text style={{ color: c.faint, fontSize: 11.5 }}>{relativeTime(s.lastActivityAt, now)}</Text>
      </View>
      {density === 'detailed' ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: isChild ? 16 : 0, marginTop: 2 }}>
          {machineLabel ? (
            <Text numberOfLines={1} style={{ color: c.sub, fontSize: 11.5, maxWidth: 96 }}>{machineLabel}</Text>
          ) : null}
          {s.recap || s.preview ? (
            <Text numberOfLines={1} style={{ flex: 1, color: c.faint, fontSize: 12 }}>{s.recap || s.preview}</Text>
          ) : (
            <Text numberOfLines={1} style={{ flex: 1, color: c.faint, fontSize: 12 }}>{s.cwd || '暂无摘要'}</Text>
          )}
        </View>
      ) : null}
    </Pressable>
  );
});

function GroupHeader({
  name, count, collapsed, onToggle, onNew, onLongPress,
}: {
  name: string;
  count?: number;
  collapsed?: boolean;
  onToggle?: () => void;
  onNew?: () => void;
  onLongPress?: () => void;
}) {
  const c = usePalette();
  const label = (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flex: 1 }}>
      {onToggle ? (
        <View style={{ transform: [{ rotate: collapsed ? '0deg' : '90deg' }] }}>
          <Icon name="chevronRight" size={13} color={c.sub} />
        </View>
      ) : null}
      <Text numberOfLines={1} style={{ color: c.sub, fontSize: 12.5, fontWeight: '600', flexShrink: 1 }}>{name}</Text>
      {count !== undefined ? <Text style={{ color: c.faint, fontSize: 12 }}>{count}</Text> : null}
    </View>
  );
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', height: 32, marginTop: 8, paddingLeft: 10, paddingRight: 2 }}>
      {onToggle ? (
        <Pressable
          onPress={onToggle}
          onLongPress={onLongPress}
          delayLongPress={350}
          hitSlop={6}
          style={{ flex: 1 }}
          accessibilityRole="button"
          accessibilityState={{ expanded: !collapsed }}
          accessibilityLabel={`${name}，${collapsed ? '展开' : '折叠'}`}
        >
          {label}
        </Pressable>
      ) : (
        label
      )}
      {onNew ? (
        <Pressable
          onPress={onNew}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={`在「${name}」新建会话`}
          style={({ pressed }) => ({
            width: 30,
            height: 30,
            borderRadius: 8,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: pressed ? c.hover : 'transparent',
          })}
        >
          <Icon name="plus" size={16} color={c.sub} />
        </Pressable>
      ) : null}
    </View>
  );
}

function Account({ go }: { go: (href: Href) => void }) {
  const c = usePalette();
  const insets = useSafeAreaInsets();
  const user = useEngine((s) => s.user);
  const machines = useEngine((s) => s.machines);
  const conn = useEngine((s) => s.machineConn);
  const syncing = useEngine((s) => s.syncing);
  const online = Object.values(machines).filter((m) => m.online && conn[m.workerId] !== 'offline').length;
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 14,
        paddingTop: 10,
        paddingBottom: Math.max(insets.bottom, 10),
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: c.sep,
      }}
    >
      <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: c.text, alignItems: 'center', justifyContent: 'center' }}>
        <Text style={{ color: c.grouped, fontSize: 12, fontWeight: '700' }}>{initials(user?.email)}</Text>
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ color: c.text, fontSize: 14 }}>{user?.email ?? '…'}</Text>
        <Pressable onPress={() => go('/machines')} hitSlop={6} style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 2 }}>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: online > 0 ? c.ok : c.lineStrong }} />
          <Text style={{ color: c.sub, fontSize: 12 }}>{syncing ? '同步中…' : `${online} 台在线`}</Text>
        </Pressable>
      </View>
      <Pressable
        onPress={() => go('/settings')}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel="设置与工作区"
        style={({ pressed }) => ({
          width: 36,
          height: 36,
          borderRadius: 18,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: pressed ? c.hover : 'transparent',
        })}
      >
        <Icon name="settings" size={20} color={c.sub} />
      </Pressable>
    </View>
  );
}

export function DrawerContent() {
  const c = usePalette();
  const insets = useSafeAreaInsets();
  const drawer = useDrawer();
  const pathname = usePathname();
  const active = parseSessionPath(pathname);
  const sessions = useEngine((s) => s.sessions);
  const projects = useEngine((s) => s.projects);
  const machines = useEngine((s) => s.machines);
  const unreadMap = useUnreadMap();

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<SessionFilter>('all');
  const [projectFilter, setProjectFilter] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const { collapsed, toggle } = useCollapsedGroups();
  const [collapsedParents, setCollapsedParents] = useState<Set<string>>(() => new Set());
  const collapsedParentsRef = useRef(collapsedParents);
  useEffect(() => {
    let alive = true;
    platform.storage.get(PARENT_COLLAPSED_KEY).then((v) => {
      if (!alive || !v) return;
      collapsedParentsRef.current = parseCollapsed(v);
      setCollapsedParents(collapsedParentsRef.current);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const toggleParent = useCallback((key: string) => {
    const next = toggleCollapsed(collapsedParentsRef.current, key);
    collapsedParentsRef.current = next;
    setCollapsedParents(next);
    void platform.storage.set(PARENT_COLLAPSED_KEY, serializeCollapsed(next)).catch(() => {});
  }, []);
  const { density, setDensity } = useSessionDensity();
  const { showAgentBadge, setShowAgentBadge } = useShowAgentBadge();
  const multi = Object.keys(machines).length > 1;

  useEffect(() => { if (drawer.isOpen) setNow(Date.now()); }, [drawer.isOpen]);

  const { pinned, groups, archivedGroups } = useMemo(
    () => groupSessions(Object.values(sessions).flatMap((m) => Object.values(m)), projects, { filter, project: projectFilter, query }),
    [sessions, projects, filter, projectFilter, query],
  );
  const searching = query.trim() !== '';
  const hasActiveFilter = filter !== 'all' || projectFilter !== '';
  const unreadCount = Object.keys(unreadMap).length;

  const go = useCallback((href: Href, mode: 'push' | 'replace' = 'push') => {
    drawer.close();
    if (mode === 'replace') router.replace(href); else router.push(href);
  }, [drawer]);

  const openSession = useCallback((s: Session) => {
    if (active && active.workerId === s.workerId && active.sessionId === s.id) { drawer.close(); return; }
    go(sessionHref(s.workerId, s.id) as Href, 'replace');
  }, [active, drawer, go]);

  const newInProject = (g: SessionGroup) => {
    const st = engine.store.getState();
    const p = st.projects[g.id];
    const online = new Set(Object.values(st.machines).filter((m) => m.online && st.machineConn[m.workerId] !== 'offline').map((m) => m.workerId));
    const target = p ? pickProjectTarget(p, { current: active?.workerId, recent: [...new Set(g.sessions.map((s) => s.workerId))], online }) : {};
    go({ pathname: '/new', params: { projectId: g.id, ...(target.workerId ? { workerId: target.workerId } : {}) } }, 'replace');
  };

  const projectGroupMenu = (p: Project | undefined) => {
    if (!p) return;
    actionMenu(p.name, [
      {
        label: p.archived ? '取消归档项目' : '归档项目',
        run: () => void engine.updateProject(p.id, { archived: !p.archived }).catch((e) => Alert.alert('操作失败', errorText(e))),
      },
      {
        label: '项目设置…',
        run: () => go(`/project/${encodeURIComponent(p.id)}` as Href),
      },
    ]);
  };

  const renderSessionList = (list: Session[]) =>
    flattenSessionForest(list, collapsedParents, searching).map(({ session: s, depth, descendantCount, hasActiveDescendant, childrenCollapsed }) => {
      const k = sessionKey(s.workerId, s.id);
      return (
        <SessionRow
          key={k}
          s={s}
          depth={depth}
          descendantCount={descendantCount}
          hasActiveDescendant={hasActiveDescendant}
          childrenCollapsed={childrenCollapsed}
          onToggleChildren={descendantCount > 0 ? () => toggleParent(k) : undefined}
          density={density}
          showAgentBadge={showAgentBadge}
          unread={Boolean(unreadMap[k])}
          now={now}
          onOpen={openSession}
          machineLabel={multi ? machines[s.workerId]?.label ?? s.workerId : null}
          active={!!active && active.workerId === s.workerId && active.sessionId === s.id}
        />
      );
    });

  const sortedProjects = useMemo(
    () => Object.values(projects).sort((a, b) => a.name.localeCompare(b.name)),
    [projects],
  );
  const check = <Text style={{ color: c.tint, fontSize: 17 }}>✓</Text>;

  return (
    <View style={{ flex: 1, paddingTop: insets.top, backgroundColor: c.grouped }}>
      {/* Canonical Minimal Header: ONLY NoPear brand + `+` New Session button */}
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingTop: 6, paddingBottom: 6 }}>
        <Pressable
          onPress={() => go('/new', 'replace')}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 9 }}
          accessibilityRole="button"
          accessibilityLabel="NoPear 主工作区"
        >
          <Image source={require('../../assets/splash-icon.png')} style={{ width: 26, height: 26, borderRadius: 6 }} accessibilityIgnoresInvertColors />
          <Text style={{ color: c.text, fontSize: 17, fontWeight: '700' }}>NoPear</Text>
        </Pressable>
        <Pressable
          onPress={() => go('/new', 'replace')}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="新会话"
          style={({ pressed }) => ({
            width: 34,
            height: 34,
            borderRadius: 10,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: pathname === '/new' ? c.active : pressed ? c.hover : 'transparent',
          })}
        >
          <Icon name="plus" size={19} color={c.text} />
        </Pressable>
      </View>

      {/* Search + Filter / View Density Trigger */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingTop: 4, paddingBottom: 4 }}>
        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: c.hover, borderRadius: 10, paddingHorizontal: 10, height: 36 }}>
          <Icon name="search" size={15} color={c.faint} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="搜索会话"
            placeholderTextColor={c.faint}
            returnKeyType="search"
            autoCorrect={false}
            autoCapitalize="none"
            clearButtonMode="while-editing"
            accessibilityLabel="搜索会话"
            style={{ flex: 1, color: c.text, fontSize: 15, paddingVertical: 0 }}
          />
        </View>
        <Pressable
          onPress={() => setFilterOpen(true)}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel="视图与筛选"
          style={({ pressed }) => ({
            width: 36,
            height: 36,
            borderRadius: 10,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: hasActiveFilter ? c.active : pressed ? c.hover : 'transparent',
          })}
        >
          <Icon name="filter" size={17} color={hasActiveFilter ? c.tint : c.sub} />
        </Pressable>
      </View>

      {/* Active filter chip bar */}
      {hasActiveFilter ? (
        <Pressable
          onPress={() => { setFilter('all'); setProjectFilter(''); }}
          style={{ paddingHorizontal: 16, paddingVertical: 3 }}
        >
          <Text style={{ color: c.sub, fontSize: 12 }}>
            筛选：{FILTER_LABEL[filter]}
            {projectFilter ? ` · ${projectFilter === UNGROUPED ? '未分类' : (projects[projectFilter]?.name ?? projectFilter)}` : ''}
            {' · '}
            <Text style={{ color: c.tint }}>重置</Text>
          </Text>
        </Pressable>
      ) : null}

      {/* Unread summary banner */}
      {unreadCount > 0 ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginHorizontal: 12, marginTop: 4, marginBottom: 2, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10, backgroundColor: c.accentSoft }}>
          <Text style={{ color: c.tint, fontSize: 12.5, fontWeight: '600' }}>{unreadCount} 个未读更新</Text>
          <Pressable onPress={clearAllUnread} hitSlop={6}>
            <Text style={{ color: c.tint, fontSize: 12 }}>全部已读</Text>
          </Pressable>
        </View>
      ) : null}

      {/* Session Tree */}
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: 8, paddingBottom: 16 }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        {pinned.length + groups.length + archivedGroups.length === 0 ? (
          <View style={{ alignItems: 'center', paddingVertical: 28, gap: 8 }}>
            <Text style={{ color: c.sub, fontSize: 13 }}>
              {Object.keys(machines).length === 0
                ? '还没有机器'
                : searching
                  ? '没有匹配的会话'
                  : filter === 'archived'
                    ? '没有归档的会话'
                    : filter === 'starred'
                      ? '没有星标会话'
                      : '还没有会话'}
            </Text>
            {Object.keys(machines).length === 0 ? (
              <Pressable onPress={() => go('/machines')}>
                <Text style={{ color: c.tint, fontSize: 14 }}>去认领一台机器</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {pinned.length > 0 ? (
          <View>
            <GroupHeader name="置顶" count={pinned.length} />
            {renderSessionList(pinned)}
          </View>
        ) : null}

        {groups.map((g) => {
          const shut = !searching && collapsed.has(g.id);
          return (
            <View key={g.id}>
              <GroupHeader
                name={g.name}
                count={g.sessions.length}
                collapsed={shut}
                onToggle={() => toggle(g.id)}
                onLongPress={g.id !== UNGROUPED ? () => projectGroupMenu(projects[g.id]) : undefined}
                onNew={g.id !== UNGROUPED ? () => newInProject(g) : undefined}
              />
              {shut ? null : renderSessionList(g.sessions)}
            </View>
          );
        })}

        {archivedGroups.length > 0 ? (
          <View style={{ marginTop: 6 }}>
            <GroupHeader
              name="已归档项目"
              count={archivedGroups.length}
              collapsed={!searching && collapsed.has(ARCHIVED_SECTION_ID)}
              onToggle={() => toggle(ARCHIVED_SECTION_ID)}
            />
            {!searching && collapsed.has(ARCHIVED_SECTION_ID)
              ? null
              : archivedGroups.map((g) => {
                  const shut = !searching && collapsed.has(g.id);
                  return (
                    <View key={g.id} style={{ paddingLeft: 8 }}>
                      <GroupHeader
                        name={g.name}
                        count={g.sessions.length}
                        collapsed={shut}
                        onToggle={() => toggle(g.id)}
                        onLongPress={() => projectGroupMenu(projects[g.id])}
                      />
                      {shut ? null : renderSessionList(g.sessions)}
                    </View>
                  );
                })}
          </View>
        ) : null}
      </ScrollView>

      <Account go={(h) => go(h)} />

      {/* View Density + Status + Project Filter Sheet */}
      <Sheet visible={filterOpen} title="视图与筛选" onClose={() => setFilterOpen(false)}>
        <Section title="视图密度">
          <Row
            title="精简视图"
            subtitle="单行紧凑展示会话标题与时间"
            right={density === 'compact' ? check : undefined}
            onPress={() => setDensity('compact')}
          />
          <Row
            title="详细视图"
            subtitle="双行展示执行机器与最近消息摘要"
            last
            right={density === 'detailed' ? check : undefined}
            onPress={() => setDensity('detailed')}
          />
        </Section>

        <Section title="Agent 类型标签">
          <Row
            title="隐藏标签"
            subtitle="不显示 CC / AGY / CX 标签，为会话标题留出更多宽度"
            right={!showAgentBadge ? check : undefined}
            onPress={() => setShowAgentBadge(false)}
          />
          <Row
            title="显示标签"
            subtitle="在标题左侧显示当前会话使用的 Agent 缩写"
            last
            right={showAgentBadge ? check : undefined}
            onPress={() => setShowAgentBadge(true)}
          />
        </Section>

        <Section title="会话状态">
          {(['all', 'starred', 'archived'] as SessionFilter[]).map((f, idx, arr) => (
            <Row
              key={f}
              title={FILTER_LABEL[f]}
              last={idx === arr.length - 1}
              right={filter === f ? check : undefined}
              onPress={() => setFilter(f)}
            />
          ))}
        </Section>

        <Section title="按项目筛选">
          <Row
            title="全部项目"
            right={projectFilter === '' ? check : undefined}
            onPress={() => setProjectFilter('')}
          />
          <Row
            title="未分类"
            last={sortedProjects.length === 0}
            right={projectFilter === UNGROUPED ? check : undefined}
            onPress={() => setProjectFilter(UNGROUPED)}
          />
          {sortedProjects.map((p, idx) => (
            <Row
              key={p.id}
              title={p.name}
              subtitle={p.archived ? '已归档' : undefined}
              last={idx === sortedProjects.length - 1}
              right={projectFilter === p.id ? check : undefined}
              onPress={() => setProjectFilter(p.id)}
            />
          ))}
        </Section>
      </Sheet>
    </View>
  );
}
