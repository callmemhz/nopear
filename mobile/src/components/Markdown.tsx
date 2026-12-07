// Assistant markdown via react-native-marked's hook (returns plain elements — no nested FlatList inside our chat list).
import { Fragment, memo, useRef, useState, type ReactNode } from 'react';
import { Alert, Linking, Text, View, useColorScheme, type ImageStyle, type TextStyle } from 'react-native';
import { Renderer, useMarkdown } from 'react-native-marked';
import { parseLoopbackUrl, type LoopbackTarget } from '@nopear/core';
import { errorText, saasClient } from '../engine';
import { rendererPerText } from '../rendererPerText';
import { mono, usePalette } from '../theme';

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
 * Loopback links (`http://localhost:<port>/...`) route through NoPear's preview subdomain tunnel.
 */
class SafeRenderer extends Renderer {
  constructor(private readonly workerId?: string, private readonly linkColor?: string) {
    super();
  }
  override link(children: string | ReactNode[], href: string, styles?: TextStyle): ReactNode {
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

function MarkdownImpl({ text, workerId }: { text: string; workerId?: string }) {
  const c = usePalette();
  const scheme = useColorScheme();
  const optsRef = useRef({ workerId, tint: c.tint });
  optsRef.current = { workerId, tint: c.tint };
  // Fresh renderer per text, one getter per component instance (see rendererPerText for why).
  const [rendererFor] = useState(() => rendererPerText(() => new SafeRenderer(optsRef.current.workerId, optsRef.current.tint)));
  const renderer = rendererFor(`${workerId ?? ''}\0${c.tint}\0${text}`);
  const nodes = useMarkdown(text, {
    colorScheme: scheme,
    renderer,
    theme: { colors: { text: c.text, link: c.tint, code: c.code, border: c.sep } },
    styles: {
      text: { fontSize: 16, lineHeight: 23, color: c.text },
      paragraph: { paddingVertical: 3 },
      codespan: { ...mono, fontSize: 14, backgroundColor: c.code },
      code: { backgroundColor: c.code, borderRadius: 8, padding: 10, marginVertical: 6 },
      codeText: { ...mono, fontSize: 13, color: c.text },
      h1: { fontSize: 22, fontWeight: '700', color: c.text, marginVertical: 6 },
      h2: { fontSize: 19, fontWeight: '700', color: c.text, marginVertical: 5 },
      h3: { fontSize: 17, fontWeight: '700', color: c.text, marginVertical: 4 },
      blockquote: { borderLeftWidth: 3, borderLeftColor: c.sep, paddingLeft: 10, marginVertical: 4 },
      li: { fontSize: 16, lineHeight: 23, color: c.text },
    },
  });
  return <View>{nodes.map((n, i) => <Fragment key={i}>{n}</Fragment>)}</View>;
}

export const Markdown = memo(MarkdownImpl);
