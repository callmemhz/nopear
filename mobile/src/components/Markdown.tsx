// Assistant markdown via react-native-marked's hook (returns plain elements — no nested FlatList inside our chat list).
// Supports:
// - `file:///...` links (including `#L10-L20`): opens an in-app preview Sheet via `files.read` RPC instead of failing with `Linking.openURL('file://...')` on iOS.
// - `http://localhost:<port>/...` loopback links: routed through NoPear's preview subdomain tunnel.
import { Fragment, memo, useRef, useState, type ReactNode } from 'react';
import { Alert, Linking, StyleSheet, Text, View, useColorScheme, type ImageStyle, type TextStyle } from 'react-native';
import { Renderer, useMarkdown } from 'react-native-marked';
import { parseLoopbackUrl, type LoopbackTarget } from '@nopear/core';
import { errorText, saasClient } from '../engine';
import { parseFileUrl, type FileUrlTarget } from '../fileLink';
import { rendererPerText } from '../rendererPerText';
import { mono, usePalette } from '../theme';
import { WorkspaceFilePreview, type WorkspaceFileRequest } from './FilePreview';

async function openRemotePreview(workerId: string, target: LoopbackTarget): Promise<void> {
  try {
    const res = await saasClient().createPreview(workerId, target.port, target.path);
    await Linking.openURL(res.url);
  } catch (err) {
    Alert.alert('无法打开远程预览', `localhost:${target.port}：${errorText(err)}`);
  }
}

/**
 * Never auto-load remote images from model output (an <img> URL is an exfiltration channel).
 * Images render as a tappable link instead; opening it is an explicit user action.
 * `file://` links open the remote workspace file in-app via `files.read`.
 * Loopback links (`http://localhost:<port>/...`) route through NoPear's preview subdomain tunnel.
 */
class SafeRenderer extends Renderer {
  constructor(
    private readonly workerId?: string,
    private readonly linkColor?: string,
    private readonly onOpenFile?: (target: FileUrlTarget) => void,
  ) {
    super();
  }
  override link(children: string | ReactNode[], href: string, styles?: TextStyle): ReactNode {
    const fileTarget = parseFileUrl(href);
    if (fileTarget) {
      return (
        <Text
          key={this.getKey()}
          accessibilityRole="link"
          style={[styles, this.linkColor ? { color: this.linkColor } : null, { textDecorationLine: 'underline' }]}
          onPress={() => this.onOpenFile?.(fileTarget)}
        >
          {children}
        </Text>
      );
    }

    const loopback = this.workerId ? parseLoopbackUrl(href) : null;
    if (!loopback) return super.link(children, href, styles);
    const wid = this.workerId!;
    return (
      <Text
        key={this.getKey()}
        accessibilityRole="link"
        style={[styles, this.linkColor ? { color: this.linkColor } : null, { textDecorationLine: 'underline' }]}
        onPress={() => void openRemotePreview(wid, loopback)}
      >
        {children}
      </Text>
    );
  }
  override image(uri: string, alt?: string, _style?: ImageStyle, title?: string): ReactNode {
    return this.link(`🖼 ${alt || title || '图片'}（点此打开）`, uri);
  }
  override linkImage(href: string, _imageUrl: string, alt?: string, _style?: ImageStyle, title?: string): ReactNode {
    return this.link(`🖼 ${alt || title || '图片链接'}`, href);
  }
}

function MarkdownImpl({
  text,
  workerId,
  sessionId,
}: {
  text: string;
  workerId?: string;
  sessionId?: string;
}) {
  const c = usePalette();
  const scheme = useColorScheme();
  const [fileReq, setFileReq] = useState<WorkspaceFileRequest | null>(null);

  const optsRef = useRef({ workerId, sessionId, tint: c.tint });
  optsRef.current = { workerId, sessionId, tint: c.tint };

  const handleOpenFile = (target: FileUrlTarget) => {
    const { workerId: wid, sessionId: sid } = optsRef.current;
    if (wid && sid) {
      setFileReq({ ...target, workerId: wid, sessionId: sid });
    } else {
      Alert.alert(target.name, target.path);
    }
  };

  // Fresh renderer per text, one getter per component instance (see rendererPerText for why).
  const [rendererFor] = useState(() =>
    rendererPerText(
      () => new SafeRenderer(optsRef.current.workerId, optsRef.current.tint, handleOpenFile),
    ),
  );
  const renderer = rendererFor(`${workerId ?? ''}\0${sessionId ?? ''}\0${c.tint}\0${text}`);
  const nodes = useMarkdown(text, {
    colorScheme: scheme,
    renderer,
    theme: { colors: { text: c.text, link: c.tint, code: c.code, border: c.sep } },
    styles: {
      text: { fontSize: 15.5, lineHeight: 24, color: c.text },
      strong: { fontWeight: '600', color: c.text },
      paragraph: { paddingVertical: 4 },
      hr: {
        backgroundColor: c.sep,
        height: StyleSheet.hairlineWidth,
        marginVertical: 14,
        opacity: 0.65,
      },
      codespan: { ...mono, fontSize: 13.5, backgroundColor: c.code, paddingHorizontal: 4, borderRadius: 4 },
      code: { backgroundColor: c.code, borderRadius: 10, padding: 11, marginVertical: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: c.sep },
      codeText: { ...mono, fontSize: 13, lineHeight: 20, color: c.text },
      h1: { fontSize: 20, lineHeight: 27, fontWeight: '700', color: c.text, marginTop: 12, marginBottom: 6 },
      h2: { fontSize: 17.5, lineHeight: 24, fontWeight: '600', color: c.text, marginTop: 10, marginBottom: 5 },
      h3: { fontSize: 16, lineHeight: 22, fontWeight: '600', color: c.text, marginTop: 8, marginBottom: 4 },
      h4: { fontSize: 15, lineHeight: 21, fontWeight: '600', color: c.sub, marginTop: 6, marginBottom: 3 },
      blockquote: { borderLeftWidth: 3, borderLeftColor: c.tint, paddingLeft: 11, paddingVertical: 3, marginVertical: 6 },
      li: { fontSize: 15.5, lineHeight: 23.5, color: c.text },
      table: { borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: c.sep, marginVertical: 8 },
    },
  });
  return (
    <View>
      {nodes.map((n, i) => (
        <Fragment key={i}>{n}</Fragment>
      ))}
      {fileReq ? <WorkspaceFilePreview request={fileReq} onClose={() => setFileReq(null)} /> : null}
    </View>
  );
}

export const Markdown = memo(MarkdownImpl);
