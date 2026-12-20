import { createStore } from 'zustand/vanilla';
import { useStore } from 'zustand';
import { sessionKey } from '@nopear/protocol';
import type { EngineNotice } from '@nopear/core';
import { engine } from '../engine';

const UNREAD_KEY = 'nopear.unread.v1';
const NOTIFY_ENABLED_KEY = 'nopear.browserNotify';
const BASE_TITLE = 'NoPear';

export interface UnreadEntry {
  kind: EngineNotice['kind'];
  at: number;
}

export type BrowserNotifyPermission = 'default' | 'granted' | 'denied' | 'unsupported';

interface NotificationState {
  unread: Record<string, UnreadEntry>;
  notifyEnabled: boolean;
  permission: BrowserNotifyPermission;
}

function readPermission(): BrowserNotifyPermission {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

function loadUnread(): Record<string, UnreadEntry> {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(UNREAD_KEY) : null;
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, UnreadEntry>;
  } catch {
    return {};
  }
}

function saveUnread(unread: Record<string, UnreadEntry>) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(UNREAD_KEY, JSON.stringify(unread));
  } catch { /* ignore storage quota errors */ }
}

function loadNotifyEnabled(): boolean {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(NOTIFY_ENABLED_KEY) : null;
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

export const notificationStore = createStore<NotificationState>(() => ({
  unread: loadUnread(),
  notifyEnabled: loadNotifyEnabled(),
  permission: readPermission(),
}));

const NOTICE_TITLE: Record<EngineNotice['kind'], string> = {
  'session.idle': '任务已完成',
  'session.error': '任务出错',
  prompt: '需要你的确认',
};

let activeKey: string | null = null;

function syncDocumentTitle(unread: Record<string, UnreadEntry>) {
  if (typeof document === 'undefined') return;
  const n = Object.keys(unread).length;
  document.title = n > 0 ? `(${n}) ${BASE_TITLE}` : BASE_TITLE;
}

export function markSessionUnread(workerId: string, sessionId: string, kind: EngineNotice['kind']) {
  const key = sessionKey(workerId, sessionId);
  const next = { ...notificationStore.getState().unread, [key]: { kind, at: Date.now() } };
  notificationStore.setState({ unread: next });
  saveUnread(next);
  syncDocumentTitle(next);
}

export function markSessionRead(workerId: string, sessionId: string) {
  const key = sessionKey(workerId, sessionId);
  const cur = notificationStore.getState().unread;
  if (!cur[key]) return;
  const next = { ...cur };
  delete next[key];
  notificationStore.setState({ unread: next });
  saveUnread(next);
  syncDocumentTitle(next);
}

export const clearUnreadFor = markSessionRead;

export function clearAllUnread() {
  if (Object.keys(notificationStore.getState().unread).length === 0) return;
  notificationStore.setState({ unread: {} });
  saveUnread({});
  syncDocumentTitle({});
}

export function setActiveSession(workerId: string, sessionId: string) {
  activeKey = sessionKey(workerId, sessionId);
  if (typeof document === 'undefined' || !document.hidden) {
    markSessionRead(workerId, sessionId);
  }
}

export function clearActiveSession(workerId: string, sessionId: string) {
  if (activeKey === sessionKey(workerId, sessionId)) activeKey = null;
}

export function setBrowserNotifyEnabled(enabled: boolean) {
  notificationStore.setState({ notifyEnabled: enabled });
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(NOTIFY_ENABLED_KEY, enabled ? '1' : '0');
  } catch { /* ignore */ }
}

export async function requestNotificationPermission(): Promise<BrowserNotifyPermission> {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    notificationStore.setState({ permission: 'unsupported' });
    return 'unsupported';
  }
  const perm = await Notification.requestPermission();
  notificationStore.setState({ permission: perm });
  if (perm === 'granted') setBrowserNotifyEnabled(true);
  return perm;
}

export function useUnreadMap(): Record<string, UnreadEntry> {
  return useStore(notificationStore, (s) => s.unread);
}

export function useUnreadCount(): number {
  return useStore(notificationStore, (s) => Object.keys(s.unread).length);
}

export function useNotificationSettings() {
  const notifyEnabled = useStore(notificationStore, (s) => s.notifyEnabled);
  const permission = useStore(notificationStore, (s) => s.permission);
  return { notifyEnabled, permission };
}

/**
 * Subscribe to engine notices for unread badges, document title count, and Web Notifications.
 * Call once from AppLayout; returns a cleanup function.
 */
export function startWebNotifications(onNavigate: (workerId: string, sessionId: string) => void): () => void {
  syncDocumentTitle(notificationStore.getState().unread);
  notificationStore.setState({ permission: readPermission() });

  const offNotice = engine.onNotice((n) => {
    if (!n.sessionId) return;
    const key = sessionKey(n.workerId, n.sessionId);
    const hidden = typeof document !== 'undefined' && document.hidden;
    const viewingInForeground = activeKey === key && !hidden;
    if (viewingInForeground) return;

    markSessionUnread(n.workerId, n.sessionId, n.kind);

    const { notifyEnabled, permission } = notificationStore.getState();
    if (!notifyEnabled || permission !== 'granted' || typeof Notification === 'undefined') return;
    try {
      const notif = new Notification(NOTICE_TITLE[n.kind], {
        body: n.title || '未命名会话',
        tag: `nopear:${key}`,
        icon: `${import.meta.env.BASE_URL}favicon-32.png`,
      });
      notif.onclick = () => {
        try { window.focus(); } catch { /* ignore */ }
        onNavigate(n.workerId, n.sessionId!);
        notif.close();
      };
    } catch { /* Notification constructor may fail in restricted contexts */ }
  });

  const onVisible = () => {
    if (typeof document !== 'undefined' && !document.hidden && activeKey) {
      const idx = activeKey.indexOf('/');
      if (idx > 0) markSessionRead(activeKey.slice(0, idx), activeKey.slice(idx + 1));
    }
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);

  return () => {
    offNotice();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
  };
}
