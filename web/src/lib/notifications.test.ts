// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineNotice } from '@nopear/core';
import { engine } from '../engine';
import {
  clearActiveSession,
  clearAllUnread,
  notificationStore,
  setActiveSession,
  setBrowserNotifyEnabled,
  startWebNotifications,
} from './notifications';

describe('Web notifications and unread state', () => {
  let emit: ((n: EngineNotice) => void) | null = null;

  beforeEach(() => {
    localStorage.clear();
    document.title = 'NoPear';
    clearAllUnread();
    setBrowserNotifyEnabled(true);
    vi.spyOn(engine, 'onNotice').mockImplementation((listener) => {
      emit = listener;
      return () => { emit = null; };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearAllUnread();
    clearActiveSession('w1', 's1');
    clearActiveSession('w1', 's2');
  });

  it('marks background sessions unread, updates document.title, and clears on open', () => {
    const nav = vi.fn();
    const stop = startWebNotifications(nav);

    emit!({ kind: 'session.idle', workerId: 'w1', sessionId: 's1', title: '修完移动端' });
    expect(notificationStore.getState().unread['w1/s1']?.kind).toBe('session.idle');
    expect(document.title).toBe('(1) NoPear');
    expect(JSON.parse(localStorage.getItem('nopear.unread.v1')!)).toHaveProperty('w1/s1');

    emit!({ kind: 'session.error', workerId: 'w1', sessionId: 's2', title: '构建失败' });
    expect(document.title).toBe('(2) NoPear');

    setActiveSession('w1', 's1');
    expect(notificationStore.getState().unread['w1/s1']).toBeUndefined();
    expect(document.title).toBe('(1) NoPear');

    // Active foreground session should not be marked unread again
    emit!({ kind: 'session.idle', workerId: 'w1', sessionId: 's1', title: '修完移动端' });
    expect(notificationStore.getState().unread['w1/s1']).toBeUndefined();

    clearAllUnread();
    expect(document.title).toBe('NoPear');
    stop();
  });

  it('dispatches browser Notification when granted and navigates on click', () => {
    const created: Array<{ title: string; opts: NotificationOptions; onclick: (() => void) | null; close: ReturnType<typeof vi.fn> }> = [];
    class MockNotification {
      static permission: NotificationPermission = 'granted';
      static requestPermission = vi.fn(async () => 'granted' as NotificationPermission);
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, opts: NotificationOptions) {
        created.push({ title, opts, onclick: null, close: this.close });
        const ref = created[created.length - 1]!;
        Object.defineProperty(this, 'onclick', {
          get: () => ref.onclick,
          set: (fn) => { ref.onclick = fn; },
        });
      }
    }
    vi.stubGlobal('Notification', MockNotification);

    const nav = vi.fn();
    const stop = startWebNotifications(nav);

    emit!({ kind: 'session.idle', workerId: 'w1', sessionId: 's1', title: '部署完成' });
    expect(created).toHaveLength(1);
    expect(created[0]!.title).toBe('任务已完成');
    expect(created[0]!.opts.body).toBe('部署完成');

    created[0]!.onclick?.();
    expect(nav).toHaveBeenCalledWith('w1', 's1');
    expect(created[0]!.close).toHaveBeenCalled();

    stop();
  });
});
