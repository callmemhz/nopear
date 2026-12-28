// User and system messages (assistant output is rendered per turn by AssistantTurn).
// User: warm-grey bubble on the right, long text collapsed with 展开/收起; long-press → 撤回 / 分叉.
import { memo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { router, type Href } from 'expo-router';
import {
  isLongText,
  noticeView,
  parsePeerSessionMessage,
  stripDotLiveRadar,
  stripLinkedSessionsReminder,
  type PeerSessionMessageView,
  type ViewItem,
} from '@nopear/core';
import { BlobImage } from './BlobImage';
import { Icon } from './Icon';
import { Markdown } from './Markdown';
import { NoticeCard } from './NoticeCard';
import { sessionHref } from '../format';
import { mono, usePalette } from '../theme';
import { sameViewItem } from '../viewItemEq';

function cleanUserText(raw: string): string {
  return stripLinkedSessionsReminder(stripDotLiveRadar(raw));
}

export interface MessageActions {
  onUserLongPress?: (item: ViewItem) => void;
  onRetry?: (clientMsgId: string) => void;
  onEdit?: (clientMsgId: string) => void;
}

const COLLAPSED_LINES = 12;

function UserMessage({ item, workerId, actions }: { item: ViewItem; workerId: string; actions: MessageActions }) {
  const c = usePalette();
  const m = item.message;
  const pending = item.pending;
  const text = cleanUserText(m.blocks.map((b) => (b.type === 'text' ? b.text : '')).join(''));
  const long = isLongText(text);
  const [expanded, setExpanded] = useState(false);
  const collapsed = long && !expanded;
  const images = m.blocks.filter((b) => b.type === 'image');
  return (
    <View style={{ alignItems: 'flex-end', paddingTop: 14, paddingBottom: 4 }}>
      {images.length ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6, marginBottom: 4, maxWidth: '86%' }}>
          {images.map((b, i) => b.type === 'image' ? (
            <BlobImage key={i} workerId={workerId} mediaType={b.mediaType} size={120}
              {...(b.blob.startsWith('data:') ? { uri: b.blob } : { hash: b.blob || undefined })} />
          ) : null)}
        </View>
      ) : null}
      {text ? (
        <Pressable onLongPress={() => actions.onUserLongPress?.(item)} delayLongPress={350}
          style={{ maxWidth: '86%', backgroundColor: c.bubble, borderRadius: 20, paddingHorizontal: 15, paddingVertical: 10,
            borderWidth: pending?.status === 'failed' ? 1 : 0, borderColor: c.danger, opacity: pending?.status === 'sending' ? 0.7 : 1 }}>
          <Text selectable={!collapsed} numberOfLines={collapsed ? COLLAPSED_LINES : undefined}
            style={{ color: c.bubbleText, fontSize: 16, lineHeight: 23 }}>{text}</Text>
          {long ? (
            <Pressable onPress={() => setExpanded((v) => !v)} hitSlop={8} accessibilityRole="button" accessibilityState={{ expanded }}>
              <Text style={{ color: c.sub, fontSize: 13, fontWeight: '600', marginTop: 4 }}>{expanded ? '收起' : '展开'}</Text>
            </Pressable>
          ) : null}
        </Pressable>
      ) : null}
      {pending?.status === 'sending' ? <Text style={{ color: c.faint, fontSize: 12, marginTop: 4 }}>发送中…</Text> : null}
      {pending?.status === 'sent' ? <Text style={{ color: c.faint, fontSize: 12, marginTop: 4 }}>已送达，等待回显</Text> : null}
      {pending?.status === 'failed' ? (
        <View style={{ flexDirection: 'row', gap: 14, marginTop: 5, alignItems: 'center' }}>
          <Text style={{ color: c.danger, fontSize: 12, flexShrink: 1 }} numberOfLines={1}>发送失败{pending.error ? `：${pending.error}` : ''}</Text>
          <Pressable onPress={() => actions.onRetry?.(pending.clientMsgId)} hitSlop={6}><Text style={{ color: c.tint, fontSize: 13 }}>重新发送</Text></Pressable>
          <Pressable onPress={() => actions.onEdit?.(pending.clientMsgId)} hitSlop={6}><Text style={{ color: c.tint, fontSize: 13 }}>重新编辑</Text></Pressable>
        </View>
      ) : null}
    </View>
  );
}

function PeerMessageCard({ peer, workerId }: { peer: PeerSessionMessageView; workerId: string }) {
  const c = usePalette();
  const [open, setOpen] = useState(true);
  const senderLabel = peer.fromName ? `#${peer.fromName}` : peer.fromSessionId || '关联会话';
  const targetRef = peer.fromSessionId
    ? { workerId: peer.fromWorkerId || workerId, sessionId: peer.fromSessionId }
    : null;
  return (
    <View style={{ marginVertical: 6, borderRadius: 12, borderWidth: 1, borderColor: c.tint, backgroundColor: c.card, overflow: 'hidden' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 9 }}>
        <Pressable onPress={() => setOpen((v) => !v)} style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Icon name="fork" size={13} color={c.tint} />
          <View style={{ backgroundColor: c.accentSoft, borderRadius: 5, paddingHorizontal: 5, paddingVertical: 1 }}>
            <Text style={[{ color: c.tint, fontSize: 11, fontWeight: '700' }, mono]}>{senderLabel}</Text>
          </View>
          {peer.summary ? (
            <Text numberOfLines={1} style={{ flex: 1, color: c.text, fontSize: 13.5, fontWeight: '600' }}>
              {peer.summary}
            </Text>
          ) : null}
        </Pressable>
        {targetRef ? (
          <Pressable
            onPress={() => router.push(sessionHref(targetRef.workerId, targetRef.sessionId) as Href)}
            hitSlop={6}
          >
            <Text style={{ color: c.tint, fontSize: 12, fontWeight: '600' }}>跳转</Text>
          </Pressable>
        ) : null}
      </View>
      {open && peer.message ? (
        <View style={{ borderTopWidth: 1, borderTopColor: c.sep, paddingHorizontal: 12, paddingVertical: 8 }}>
          <Markdown text={peer.message} workerId={workerId} />
        </View>
      ) : null}
    </View>
  );
}

function MessageItemImpl({ item, workerId, actions }: { item: ViewItem; workerId: string; actions: MessageActions }) {
  const c = usePalette();
  const m = item.message;
  if (m.role === 'user') {
    const rawJoined = cleanUserText(m.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
    const peer = parsePeerSessionMessage(rawJoined);
    if (peer) return <PeerMessageCard peer={peer} workerId={workerId} />;
    return <UserMessage item={item} workerId={workerId} actions={actions} />;
  }
  const nv = noticeView(m);
  if (nv) return <NoticeCard v={nv} />;
  const text = m.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  return <Text style={{ color: c.sub, fontSize: 13, textAlign: 'center', marginVertical: 10, paddingHorizontal: 16 }}>{text}</Text>;
}

export const MessageItem = memo(MessageItemImpl, (a, b) =>
  a.workerId === b.workerId && a.actions === b.actions && sameViewItem(a.item, b.item));
