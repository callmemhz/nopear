import { describe, expect, it } from 'vitest';
import {
  FILE_ICONS,
  fileBaseName,
  fileBlobType,
  fileKind,
  inferFileKindAndMime,
  parseFileLineRange,
  parseMarkdownFileHref,
  resolveAgainstBaseDir,
} from './fileKind';

describe('fileKind', () => {
  it('classifies media types', () => {
    const cases: Record<string, string> = {
      'video/mp4': 'video', 'video/quicktime': 'video', 'audio/mpeg': 'audio', 'image/png': 'image', 'image/webp': 'image',
      'image/svg+xml': 'svg', 'image/heic': 'other', 'text/html': 'html', 'TEXT/HTML; charset=utf-8': 'html', 'application/pdf': 'pdf',
      'text/markdown': 'markdown', 'text/plain': 'text', 'text/csv': 'text', 'application/json': 'text', 'application/zip': 'other',
      'application/octet-stream': 'other', '': 'other',
    };
    for (const [t, k] of Object.entries(cases)) expect(fileKind(t), t).toBe(k);
  });
  it('blob types never let active content escape its sandbox', () => {
    expect(fileBlobType('video', 'video/mp4')).toBe('video/mp4');
    expect(fileBlobType('pdf', 'application/pdf')).toBe('application/pdf');
    expect(fileBlobType('html', 'text/html')).toBe('text/html');
    expect(fileBlobType('svg', 'image/svg+xml')).toBe('image/svg+xml');
    expect(fileBlobType('text', 'application/json')).toBe('text/plain;charset=utf-8');
    expect(fileBlobType('markdown', 'text/markdown')).toBe('text/plain;charset=utf-8');
    expect(fileBlobType('other', 'application/x-evil')).toBe('application/octet-stream');
    expect(Object.keys(FILE_ICONS)).toHaveLength(9);
  });

  it('infers rich preview kinds from path extensions and byte sniffing', () => {
    expect(inferFileKindAndMime({ path: '/repo/README.md', mediaType: 'text/plain' })).toEqual({
      kind: 'markdown',
      mime: 'text/markdown',
    });
    expect(inferFileKindAndMime({ path: '/docs/spec.pdf', mediaType: 'application/octet-stream' })).toEqual({
      kind: 'pdf',
      mime: 'application/pdf',
    });
    expect(inferFileKindAndMime({ path: '/clips/demo.mp4' })).toEqual({
      kind: 'video',
      mime: 'video/mp4',
    });
    expect(inferFileKindAndMime({ path: '/clips/screen.mov' })).toEqual({
      kind: 'video',
      mime: 'video/quicktime',
    });
    expect(inferFileKindAndMime({ path: '/src/app.tsx' })).toEqual({
      kind: 'text',
      mime: 'text/plain',
    });
    expect(inferFileKindAndMime({ path: '/bin/archive.bin', bytes: new Uint8Array([0x89, 0x50, 0x00, 0x01]) }).kind).toBe('other');
    expect(inferFileKindAndMime({ path: '/notes/CHANGELOG', bytes: new TextEncoder().encode('hello') }).kind).toBe('text');
    expect(fileBaseName('/Users/zhaohe/src/nopear/AGENTS.md')).toBe('AGENTS.md');
    expect(parseFileLineRange('#L12-L34')).toEqual([12, 34]);
    expect(parseFileLineRange('L9')).toEqual([9, 9]);
    expect(parseFileLineRange('#section')).toBeNull();
  });

  it('parses file://, bare absolute, and workspace-relative Markdown file hrefs while rejecting external/route URLs', () => {
    expect(parseMarkdownFileHref('/Users/zhaohe/makeplay/x-ip/race-film/moto-draft-v2.mp4')).toEqual({
      path: '/Users/zhaohe/makeplay/x-ip/race-film/moto-draft-v2.mp4',
      name: 'moto-draft-v2.mp4',
    });
    expect(parseMarkdownFileHref('file:///Users/zhaohe/src/nopear/web/src/components/Markdown.test.tsx#L10-L25')).toEqual({
      path: '/Users/zhaohe/src/nopear/web/src/components/Markdown.test.tsx',
      name: 'Markdown.test.tsx',
      hash: '#L10-L25',
      startLine: 10,
      endLine: 25,
    });
    expect(parseMarkdownFileHref('packages/contracts/src/llm.ts:111')).toEqual({
      path: 'packages/contracts/src/llm.ts',
      name: 'llm.ts',
      hash: '#L111',
      startLine: 111,
      endLine: 111,
    });
    expect(parseMarkdownFileHref('src/health/health.go:52-68')).toEqual({
      path: 'src/health/health.go',
      name: 'health.go',
      hash: '#L52-L68',
      startLine: 52,
      endLine: 68,
    });
    expect(parseMarkdownFileHref('README.md:15')).toEqual({
      path: 'README.md',
      name: 'README.md',
      hash: '#L15',
      startLine: 15,
      endLine: 15,
    });
    expect(parseMarkdownFileHref('%E5%8A%9F%E8%83%BD/%E5%91%BD%E4%BB%A4%E8%A1%8C.md')).toEqual({
      path: '功能/命令行.md',
      name: '命令行.md',
    });
    expect(parseMarkdownFileHref('../src/routes/channels/[id]/+page.svelte')).toEqual({
      path: '../src/routes/channels/[id]/+page.svelte',
      name: '+page.svelte',
    });
    expect(parseMarkdownFileHref('~/Downloads/demo.v2.mp4')).toEqual({
      path: '~/Downloads/demo.v2.mp4',
      name: 'demo.v2.mp4',
    });
    expect(parseMarkdownFileHref('Makefile')).toEqual({
      path: 'Makefile',
      name: 'Makefile',
    });

    // Rejects external URLs, remote SMB file:// hosts, anchors, and route placeholders
    expect(parseMarkdownFileHref('https://github.com/callmemhz/nopear/pull/1')).toBeNull();
    expect(parseMarkdownFileHref('http://localhost:5173/app')).toBeNull();
    expect(parseMarkdownFileHref('mailto:dev@nopear.dev')).toBeNull();
    expect(parseMarkdownFileHref('conversation://0e3cd425-ac91-4c71-ba18-e8af483e5026')).toBeNull();
    expect(parseMarkdownFileHref('#nopear-session:w_1/cli_1')).toBeNull();
    expect(parseMarkdownFileHref('#nopear-browser')).toBeNull();
    expect(parseMarkdownFileHref('file://evil.example/share/secret.txt')).toBeNull();
    expect(parseMarkdownFileHref('github.com/callmemhz/nopear')).toBeNull();
    expect(parseMarkdownFileHref('/api/files/<fileId>')).toBeNull();
    expect(parseMarkdownFileHref('/api/files')).toBeNull();
    expect(parseMarkdownFileHref('/zh/events/naming')).toBeNull();

    expect(resolveAgainstBaseDir('/Users/zhaohe/makeplay/x-ip/race-film/moto2', '../moto-draft-v2.mp4')).toBe(
      '/Users/zhaohe/makeplay/x-ip/race-film/moto-draft-v2.mp4',
    );
    expect(resolveAgainstBaseDir('/Users/zhaohe/makeplay', 'apps/web/lib/flags.ts')).toBe(
      '/Users/zhaohe/makeplay/apps/web/lib/flags.ts',
    );
    expect(resolveAgainstBaseDir('/Users/zhaohe/makeplay', '/Users/zhaohe/other.mp4')).toBe(
      '/Users/zhaohe/other.mp4',
    );
  });
});
