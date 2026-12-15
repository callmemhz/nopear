import { describe, expect, it } from 'vitest';
import {
  FILE_ICONS,
  fileBaseName,
  fileBlobType,
  fileKind,
  inferFileKindAndMime,
  parseFileLineRange,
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
});
