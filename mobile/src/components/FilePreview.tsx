// In-app file preview (mirrors web's FileCard / FilePreviewModal): images, video, audio, html, pdf, text/code/markdown, svg —
// rendered inside the app with OS share sheet (`Sharing.shareAsync`) as an explicit "分享" action.
// Supports both agent-delivered blobs (`blobs.get`) and workspace `file://` links (`files.read` with `#L10-L20` anchors).
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { WebView } from 'react-native-webview';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { Block } from '@nopear/protocol';
import { FILE_ICONS, fileKind, type FileKind } from '@nopear/core';
import { engine, errorText } from '../engine';
import { inferWorkspaceFileKind, type FileUrlTarget } from '../fileLink';
import { bytes as fmtBytes, shortPath } from '../format';
import { extFor } from '../imagePolicy';
import { mono, usePalette } from '../theme';
import { Icon } from './Icon';

type FileBlock = Extract<Block, { type: 'file' }>;

/** Text/markdown previews decode at most this much (web parity); the download keeps the whole file. */
export const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

const safe = (s: string) => s.replace(/[^A-Za-z0-9._\u4e00-\u9fff-]/g, '_') || 'file';

/** Write the blob to the cache dir once and reuse it for the life of the process (per worker+hash). */
const fileCache = new Map<string, string>();
async function blobFile(workerId: string, hash: string, _name: string, mediaType: string): Promise<File> {
  const key = `${workerId}/${hash}`;
  const hit = fileCache.get(key);
  if (hit) {
    const f = new File(hit);
    if (f.exists) return f;
    fileCache.delete(key);
  }
  const r = await engine.rpc(workerId, 'blobs.get', { hash });
  const f = new File(Paths.cache, `preview-${safe(workerId)}-${hash}.${extFor(r.mediaType || mediaType)}`);
  if (!f.exists) {
    f.create({ overwrite: true });
    f.write(r.bytes);
  }
  fileCache.set(key, f.uri);
  return f;
}

function VideoPlayer({ uri, height }: { uri: string; height: number }) {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = false;
  });
  return (
    <VideoView
      player={player}
      style={{ width: '100%', height, backgroundColor: '#000' }}
      contentFit="contain"
      nativeControls
    />
  );
}

function CodeLinesView({
  text,
  startLine,
  endLine,
  truncated,
}: {
  text: string;
  startLine?: number;
  endLine?: number;
  truncated?: boolean;
}) {
  const c = usePalette();
  const lines = useMemo(() => text.split('\n'), [text]);
  const hasRange = startLine !== undefined;
  const rangeEnd = endLine ?? startLine;

  // When a `#L10-L20` anchor is specified on a large file, focus around the anchored window (±40 context lines)
  // with a button to toggle the full file so rendering stays instant even on multi-thousand-line files.
  const [showAll, setShowAll] = useState(!hasRange);
  useEffect(() => {
    setShowAll(!hasRange);
  }, [hasRange, startLine, endLine, text]);

  const windowStart = !showAll && startLine ? Math.max(1, startLine - 25) : 1;
  const windowEnd = !showAll && rangeEnd ? Math.min(lines.length, rangeEnd + 35) : lines.length;
  const visibleLines = lines.slice(windowStart - 1, windowEnd);
  const gutterChars = String(windowEnd).length;

  return (
    <ScrollView contentContainerStyle={{ paddingVertical: 12 }}>
      {truncated ? (
        <Text style={{ color: c.sub, fontSize: 12, paddingHorizontal: 16, marginBottom: 8 }}>
          文件较大，仅显示前 {fmtBytes(TEXT_PREVIEW_MAX_BYTES)}，完整内容请点右上角「分享」。
        </Text>
      ) : null}
      {hasRange && (windowStart > 1 || windowEnd < lines.length) ? (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingHorizontal: 16,
            paddingBottom: 8,
          }}
        >
          <Text style={{ color: c.sub, fontSize: 12 }}>
            已定位到第 {startLine}
            {rangeEnd && rangeEnd !== startLine ? `–${rangeEnd}` : ''} 行（共 {lines.length} 行）
          </Text>
          <Pressable onPress={() => setShowAll(true)} hitSlop={6}>
            <Text style={{ color: c.tint, fontSize: 12.5, fontWeight: '600' }}>显示全文</Text>
          </Pressable>
        </View>
      ) : null}
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View style={{ minWidth: '100%', paddingBottom: 16 }}>
          {visibleLines.map((line, idx) => {
            const lineNo = windowStart + idx;
            const highlighted =
              startLine !== undefined && lineNo >= startLine && lineNo <= (rangeEnd ?? startLine);
            return (
              <View
                key={lineNo}
                style={{
                  flexDirection: 'row',
                  paddingHorizontal: 12,
                  paddingVertical: 1.5,
                  backgroundColor: highlighted ? c.accentSoft : 'transparent',
                }}
              >
                <Text
                  style={{
                    width: Math.max(30, gutterChars * 8 + 10),
                    color: highlighted ? c.tint : c.faint,
                    fontSize: 11.5,
                    lineHeight: 18,
                    textAlign: 'right',
                    paddingRight: 10,
                    fontWeight: highlighted ? '600' : '400',
                    ...mono,
                  }}
                >
                  {lineNo}
                </Text>
                <Text
                  selectable
                  style={{
                    color: c.text,
                    fontSize: 12.5,
                    lineHeight: 18,
                    ...mono,
                  }}
                >
                  {line || ' '}
                </Text>
              </View>
            );
          })}
        </View>
      </ScrollView>
    </ScrollView>
  );
}

function Body({
  kind,
  title,
  uri,
  text,
  truncated,
  startLine,
  endLine,
}: {
  kind: FileKind;
  title: string;
  uri: string;
  text?: string;
  truncated?: boolean;
  startLine?: number;
  endLine?: number;
}) {
  const c = usePalette();
  const { width, height } = useWindowDimensions();
  const h = Math.round(height * 0.66);
  const mention = truncated ? (
    <Text style={{ color: c.sub, fontSize: 12, marginBottom: 6 }}>
      文件较大，仅显示前 {fmtBytes(TEXT_PREVIEW_MAX_BYTES)}，完整内容请分享/保存。
    </Text>
  ) : null;

  switch (kind) {
    case 'image':
    case 'svg':
      return (
        <ScrollView
          maximumZoomScale={4}
          centerContent
          contentContainerStyle={{ alignItems: 'center', justifyContent: 'center' }}
        >
          <Image source={{ uri }} style={{ width, height: h }} resizeMode="contain" accessibilityLabel={title} />
        </ScrollView>
      );
    case 'video':
      return <VideoPlayer uri={uri} height={h} />;
    case 'audio':
      return (
        <View style={{ height: 96 }}>
          <VideoPlayer uri={uri} height={96} />
        </View>
      );
    case 'html':
      return (
        <WebView
          originWhitelist={['*']}
          allowFileAccess
          allowingReadAccessToURL={uri}
          javaScriptEnabled
          source={{ uri }}
          style={{ flex: 1, backgroundColor: '#fff' }}
        />
      );
    case 'pdf':
      return (
        <WebView
          originWhitelist={['*']}
          allowFileAccess
          allowingReadAccessToURL={uri}
          source={{ uri }}
          style={{ flex: 1, backgroundColor: '#fff' }}
        />
      );
    case 'markdown':
      if (startLine !== undefined) {
        return <CodeLinesView text={text ?? ''} startLine={startLine} endLine={endLine} truncated={truncated} />;
      }
      return (
        <ScrollView contentContainerStyle={{ padding: 16 }}>
          {mention}
          <Text selectable style={{ color: c.text, fontSize: 14, lineHeight: 21 }}>
            {text ?? ''}
          </Text>
        </ScrollView>
      );
    case 'text':
      if (startLine !== undefined) {
        return <CodeLinesView text={text ?? ''} startLine={startLine} endLine={endLine} truncated={truncated} />;
      }
      return (
        <ScrollView contentContainerStyle={{ padding: 16 }}>
          {mention}
          <Text selectable style={{ color: c.text, fontFamily: 'Menlo', fontSize: 12, lineHeight: 18 }}>
            {text ?? ''}
          </Text>
        </ScrollView>
      );
    default:
      return (
        <View style={{ padding: 40, alignItems: 'center' }}>
          <Text style={{ color: c.sub, fontSize: 14, textAlign: 'center' }}>
            该类型不支持直接预览，点右上角「分享」保存或用其他应用打开。
          </Text>
        </View>
      );
  }
}

export function FilePreview({
  block,
  workerId,
  onClose,
}: {
  block: FileBlock | null;
  workerId: string;
  onClose: () => void;
}) {
  const c = usePalette();
  const insets = useSafeAreaInsets();
  const kind = useMemo(() => (block ? fileKind(block.mediaType) : 'other'), [block]);
  const [state, setState] = useState<{
    status: 'idle' | 'loading' | 'error';
    error?: string;
    uri?: string;
    text?: string;
    truncated?: boolean;
  }>({ status: 'idle' });

  useEffect(() => {
    if (!block) {
      setState({ status: 'idle' });
      return;
    }
    let alive = true;
    setState({ status: 'loading' });
    void (async () => {
      try {
        const f = await blobFile(workerId, block.blob, block.name, block.mediaType);
        let text: string | undefined;
        let truncated: boolean | undefined;
        if (kind === 'text' || kind === 'markdown') {
          const all = f.bytesSync();
          truncated = all.byteLength > TEXT_PREVIEW_MAX_BYTES;
          text = new TextDecoder().decode(all.subarray(0, TEXT_PREVIEW_MAX_BYTES));
        }
        if (alive) setState({ status: 'idle', uri: f.uri, text, truncated });
      } catch (e) {
        if (alive) setState({ status: 'error', error: errorText(e) });
      }
    })();
    return () => {
      alive = false;
    };
  }, [block, workerId, kind]);

  const share = useCallback(async () => {
    if (!block || !state.uri) return;
    try {
      if (!(await Sharing.isAvailableAsync())) {
        Alert.alert('无法分享', '此设备不支持系统分享');
        return;
      }
      await Sharing.shareAsync(state.uri, {
        dialogTitle: block.title || block.name,
        mimeType: block.mediaType,
      });
    } catch (e) {
      Alert.alert('分享失败', errorText(e));
    }
  }, [block, state.uri]);

  const loading = state.status === 'loading' || (state.status === 'idle' && !state.uri && !!block);
  return (
    <Modal visible={!!block} animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <View style={{ flex: 1, backgroundColor: c.bg, paddingTop: insets.top }}>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: c.sep,
          }}
        >
          <Text style={{ fontSize: 20 }}>{block ? FILE_ICONS[kind] : ''}</Text>
          <View style={{ flex: 1 }}>
            <Text numberOfLines={1} style={{ color: c.text, fontSize: 15, fontWeight: '600' }}>
              {block?.title || block?.name}
            </Text>
            <Text numberOfLines={1} style={{ color: c.sub, fontSize: 12 }}>
              {block ? `${block.title ? `${block.name} · ` : ''}${fmtBytes(block.size)}` : ''}
            </Text>
          </View>
          <Pressable
            onPress={() => void share()}
            disabled={!state.uri}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="分享或保存"
            style={{ paddingHorizontal: 8, paddingVertical: 6, opacity: state.uri ? 1 : 0.4 }}
          >
            <Text style={{ color: c.tint, fontSize: 14, fontWeight: '600' }}>分享</Text>
          </Pressable>
          <Pressable
            onPress={onClose}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="关闭"
            style={{
              width: 34,
              height: 34,
              borderRadius: 17,
              backgroundColor: c.elevated,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon name="x" size={18} color={c.text} />
          </Pressable>
        </View>
        <View style={{ flex: 1 }}>
          {state.status === 'error' ? (
            <View style={{ padding: 30 }}>
              <Text style={{ color: c.sub, textAlign: 'center' }}>文件加载失败：{state.error}</Text>
            </View>
          ) : loading || !block || !state.uri ? (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
              <ActivityIndicator color={c.sub} />
            </View>
          ) : (
            <Body
              kind={kind}
              title={block.title || block.name}
              uri={state.uri}
              {...(state.text !== undefined ? { text: state.text } : {})}
              {...(state.truncated ? { truncated: true } : {})}
            />
          )}
        </View>
      </View>
    </Modal>
  );
}

export interface WorkspaceFileRequest extends FileUrlTarget {
  workerId: string;
  sessionId: string;
}

export function WorkspaceFilePreview({
  request,
  onClose,
}: {
  request: WorkspaceFileRequest | null;
  onClose: () => void;
}) {
  const c = usePalette();
  const insets = useSafeAreaInsets();
  const [state, setState] = useState<{
    status: 'idle' | 'loading' | 'error';
    error?: string;
    uri?: string;
    kind: FileKind;
    mediaType?: string;
    size?: number;
    text?: string;
    truncated?: boolean;
  }>({ status: 'idle', kind: 'other' });

  useEffect(() => {
    if (!request) {
      setState({ status: 'idle', kind: 'other' });
      return;
    }
    let alive = true;
    setState({ status: 'loading', kind: inferWorkspaceFileKind(undefined, request.path) });
    void (async () => {
      try {
        const r = await engine.rpc(request.workerId, 'files.read', {
          sessionId: request.sessionId,
          path: request.path,
        });
        const kind = inferWorkspaceFileKind(r.mediaType, r.name || request.path, r.bytes);
        const fileName = safe(r.name || request.name);
        const f = new File(Paths.cache, `ws-${Date.now()}-${fileName}`);
        f.create({ overwrite: true });
        f.write(r.bytes);

        let text: string | undefined;
        let truncated: boolean | undefined;
        if (kind === 'text' || kind === 'markdown') {
          truncated = r.bytes.byteLength > TEXT_PREVIEW_MAX_BYTES;
          text = new TextDecoder().decode(r.bytes.subarray(0, TEXT_PREVIEW_MAX_BYTES));
        }
        if (alive) {
          setState({
            status: 'idle',
            uri: f.uri,
            kind,
            mediaType: r.mediaType,
            size: r.bytes.byteLength,
            text,
            truncated,
          });
        } else {
          try {
            f.delete();
          } catch {
            /* ignore */
          }
        }
      } catch (e) {
        if (alive) setState({ status: 'error', kind: 'other', error: errorText(e) });
      }
    })();
    return () => {
      alive = false;
    };
  }, [request]);

  const share = useCallback(async () => {
    if (!request || !state.uri) return;
    try {
      if (!(await Sharing.isAvailableAsync())) {
        Alert.alert('无法分享', '此设备不支持系统分享');
        return;
      }
      await Sharing.shareAsync(state.uri, {
        dialogTitle: request.name,
        ...(state.mediaType ? { mimeType: state.mediaType } : {}),
      });
    } catch (e) {
      Alert.alert('分享失败', errorText(e));
    }
  }, [request, state.uri, state.mediaType]);

  const loading = state.status === 'loading' || (state.status === 'idle' && !state.uri && !!request);
  const lineSuffix =
    request?.startLine !== undefined
      ? ` · L${request.startLine}${request.endLine && request.endLine !== request.startLine ? `–L${request.endLine}` : ''}`
      : '';

  return (
    <Modal
      visible={!!request}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View style={{ flex: 1, backgroundColor: c.bg, paddingTop: insets.top > 0 ? 6 : 12 }}>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: c.sep,
          }}
        >
          <Text style={{ fontSize: 20 }}>{FILE_ICONS[state.kind]}</Text>
          <View style={{ flex: 1 }}>
            <Text numberOfLines={1} style={{ color: c.text, fontSize: 15, fontWeight: '600' }}>
              {request?.name}
              {lineSuffix}
            </Text>
            <Text numberOfLines={1} style={{ color: c.sub, fontSize: 12 }}>
              {request ? shortPath(request.path, 48) : ''}
              {state.size !== undefined ? ` · ${fmtBytes(state.size)}` : ''}
            </Text>
          </View>
          <Pressable
            onPress={() => void share()}
            disabled={!state.uri}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="分享或保存"
            style={{ paddingHorizontal: 8, paddingVertical: 6, opacity: state.uri ? 1 : 0.4 }}
          >
            <Text style={{ color: c.tint, fontSize: 14, fontWeight: '600' }}>分享</Text>
          </Pressable>
          <Pressable
            onPress={onClose}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="关闭"
            style={{
              width: 34,
              height: 34,
              borderRadius: 17,
              backgroundColor: c.elevated,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon name="x" size={18} color={c.text} />
          </Pressable>
        </View>
        <View style={{ flex: 1 }}>
          {state.status === 'error' ? (
            <View style={{ padding: 30, gap: 6 }}>
              <Text style={{ color: c.danger, textAlign: 'center', fontWeight: '600' }}>无法读取远端文件</Text>
              <Text selectable style={{ color: c.sub, fontSize: 13, textAlign: 'center' }}>
                {request?.path}
              </Text>
              <Text style={{ color: c.sub, fontSize: 13, textAlign: 'center' }}>{state.error}</Text>
            </View>
          ) : loading || !request || !state.uri ? (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
              <ActivityIndicator color={c.sub} />
            </View>
          ) : (
            <Body
              kind={state.kind}
              title={request.name}
              uri={state.uri}
              startLine={request.startLine}
              endLine={request.endLine}
              {...(state.text !== undefined ? { text: state.text } : {})}
              {...(state.truncated ? { truncated: true } : {})}
            />
          )}
        </View>
      </View>
    </Modal>
  );
}
