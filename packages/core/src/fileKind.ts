// Preview classification for `file` blocks (send_file), shared by web and mobile.
import { VISION_MEDIA_TYPES } from '@nopear/protocol';

export type FileKind = 'video' | 'audio' | 'image' | 'svg' | 'html' | 'pdf' | 'markdown' | 'text' | 'other';

export const FILE_ICONS: Record<FileKind, string> = {
  video: '🎬', audio: '🎵', image: '🖼️', svg: '🖼️', html: '🌐', pdf: '📕', markdown: '📝', text: '📄', other: '📦',
};

export function fileKind(mediaType: string): FileKind {
  const t = (mediaType.split(';')[0] ?? '').trim().toLowerCase();
  if (t === 'image/svg+xml') return 'svg';
  if ((VISION_MEDIA_TYPES as readonly string[]).includes(t)) return 'image';
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('audio/')) return 'audio';
  if (t === 'text/html') return 'html';
  if (t === 'application/pdf') return 'pdf';
  if (t === 'text/markdown') return 'markdown';
  if (t.startsWith('text/') || t === 'application/json' || t === 'application/xml') return 'text';
  return 'other';
}

const EXT_MIME: Record<string, { kind: FileKind; mime: string }> = {
  md: { kind: 'markdown', mime: 'text/markdown' },
  markdown: { kind: 'markdown', mime: 'text/markdown' },
  mdx: { kind: 'markdown', mime: 'text/markdown' },
  pdf: { kind: 'pdf', mime: 'application/pdf' },
  mp4: { kind: 'video', mime: 'video/mp4' },
  m4v: { kind: 'video', mime: 'video/mp4' },
  mov: { kind: 'video', mime: 'video/quicktime' },
  webm: { kind: 'video', mime: 'video/webm' },
  ogv: { kind: 'video', mime: 'video/ogg' },
  mp3: { kind: 'audio', mime: 'audio/mpeg' },
  wav: { kind: 'audio', mime: 'audio/wav' },
  m4a: { kind: 'audio', mime: 'audio/mp4' },
  aac: { kind: 'audio', mime: 'audio/aac' },
  ogg: { kind: 'audio', mime: 'audio/ogg' },
  opus: { kind: 'audio', mime: 'audio/ogg' },
  flac: { kind: 'audio', mime: 'audio/flac' },
  png: { kind: 'image', mime: 'image/png' },
  jpg: { kind: 'image', mime: 'image/jpeg' },
  jpeg: { kind: 'image', mime: 'image/jpeg' },
  gif: { kind: 'image', mime: 'image/gif' },
  webp: { kind: 'image', mime: 'image/webp' },
  svg: { kind: 'svg', mime: 'image/svg+xml' },
  html: { kind: 'html', mime: 'text/html' },
  htm: { kind: 'html', mime: 'text/html' },
};

const TEXT_EXTS = new Set([
  'txt', 'log', 'csv', 'tsv',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'jsonl',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'cc', 'cpp', 'h', 'hpp', 'm', 'mm',
  'sh', 'bash', 'zsh', 'fish', 'sql', 'graphql', 'gql',
  'xml', 'plist', 'css', 'scss', 'less', 'vue', 'svelte',
  'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'dockerfile', 'makefile', 'gitignore', 'lock',
]);

export function fileBaseName(pathOrName: string): string {
  const clean = pathOrName.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return (idx >= 0 ? clean.slice(idx + 1) : clean) || pathOrName;
}

export function fileExtOf(pathOrName: string): string {
  const base = fileBaseName(pathOrName);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : base.toLowerCase();
}

export function parseFileLineRange(hash?: string): [number, number] | null {
  if (!hash) return null;
  const m = /^#?L(\d+)(?:-L?(\d+))?$/i.exec(hash.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  return Number.isFinite(start) && start > 0 ? [start, Math.max(start, end)] : null;
}

/**
 * Resolve preview `FileKind` and safe MIME type from any combination of file path/name, declared mediaType, and raw bytes.
 * Upgrades generic `text/plain` or `application/octet-stream` using known file extensions (`.md`, `.pdf`, `.mp4`, `.html`, etc.).
 */
export function inferFileKindAndMime(opts: {
  path?: string;
  mediaType?: string;
  bytes?: Uint8Array;
}): { kind: FileKind; mime: string } {
  const rawMime = (opts.mediaType?.split(';')[0] ?? '').trim().toLowerCase();
  const byMime = rawMime ? fileKind(rawMime) : 'other';
  const ext = opts.path ? fileExtOf(opts.path) : '';
  const extRich = ext ? EXT_MIME[ext] : undefined;

  if (byMime !== 'other' && byMime !== 'text') {
    return { kind: byMime, mime: rawMime };
  }
  if (extRich) {
    return extRich;
  }
  if (byMime === 'text') {
    return { kind: 'text', mime: rawMime || 'text/plain' };
  }
  if (ext && TEXT_EXTS.has(ext)) {
    return { kind: 'text', mime: 'text/plain' };
  }
  if (opts.bytes) {
    const sample = opts.bytes.subarray(0, Math.min(opts.bytes.length, 4096));
    let hasNul = false;
    for (let i = 0; i < sample.length; i++) {
      if (sample[i] === 0) {
        hasNul = true;
        break;
      }
    }
    if (!hasNul) return { kind: 'text', mime: 'text/plain' };
  }
  return { kind: 'other', mime: rawMime || 'application/octet-stream' };
}

/** Blob type for the object URL: text is always served as text/plain, unknown bytes as octet-stream, so a blob URL
 *  opened in a tab can never run as an active document of the app's origin. html/svg keep their type: callers must
 *  only show them sandboxed (html: iframe without allow-same-origin; svg: <img>) and never offer "open in new tab". */
export function fileBlobType(kind: FileKind, mediaType: string): string {
  switch (kind) {
    case 'video': case 'audio': case 'image': case 'pdf': return (mediaType.split(';')[0] ?? '').trim().toLowerCase();
    case 'html': return 'text/html';
    case 'svg': return 'image/svg+xml';
    case 'markdown': case 'text': return 'text/plain;charset=utf-8';
    default: return 'application/octet-stream';
  }
}
