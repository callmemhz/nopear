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
  const m = /^#?L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(hash.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  return Number.isFinite(start) && start > 0 ? [start, Math.max(start, end)] : null;
}

export interface MarkdownFileTarget {
  /** Decoded file path (absolute `/...`, `~/...`, `C:/...`, or workspace-relative `src/foo.ts`, `../bar.mp4`). */
  path: string;
  /** Basename of the file (e.g. `moto-draft-v2.mp4`). */
  name: string;
  /** Normalized `#L10` or `#L10-L20` line anchor when present (via `#L...` hash or `:line` suffix). */
  hash?: string;
  startLine?: number;
  endLine?: number;
}

const KNOWN_EXTENSIONLESS_BASENAMES = new Set([
  'dockerfile', 'makefile', 'justfile', 'podfile', 'gemfile', 'procfile', 'brewfile',
  'vagrantfile', 'rakefile', 'license', 'licence', 'readme', 'notice', 'authors',
  'changelog', 'owners', 'codeowners',
]);

const EXPLICIT_FS_ROOT_RE =
  /^(?:\/(?:Users|home|tmp|private|var|opt|etc|data|Volumes|mnt|srv|root)\/|~\/|\.\.?\/|[A-Za-z]:\/)/;

const BARE_DOMAIN_HOST_RE =
  /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\.(?:com|org|net|edu|gov|mil|io|co|uk|cn|jp|de|fr|au|ca)(?:\/|$)/i;

function applyLineSuffix(
  rawPath: string,
  rawHash?: string,
): { path: string; hash?: string; startLine?: number; endLine?: number } {
  let path = rawPath;
  const fromHash = parseFileLineRange(rawHash);
  if (fromHash) {
    const [startLine, endLine] = fromHash;
    return {
      path,
      hash: endLine > startLine ? `#L${startLine}-L${endLine}` : `#L${startLine}`,
      startLine,
      endLine,
    };
  }
  const colonMatch = /^(.+?):(\d+)(?:(?:-L?(\d+))|(?::\d+))?$/.exec(path);
  if (colonMatch?.[1] && !colonMatch[1].endsWith('/') && !/^[A-Za-z]$/.test(colonMatch[1])) {
    const s = Number(colonMatch[2]);
    const e = colonMatch[3] ? Number(colonMatch[3]) : s;
    if (Number.isInteger(s) && s >= 1) {
      const end = Number.isInteger(e) && e >= s ? e : s;
      path = colonMatch[1];
      return {
        path,
        hash: end > s ? `#L${s}-L${end}` : `#L${s}`,
        startLine: s,
        endLine: end,
      };
    }
  }
  return { path, ...(rawHash ? { hash: rawHash } : {}) };
}

/**
 * Parse Markdown file links emitted by Claude Code, Codex, Antigravity, or users:
 * - `file:///Users/foo/bar.mp4` and `file:///repo/a.ts#L10-L20` (rejecting non-localhost UNC/SMB hosts)
 * - Bare absolute paths: `/Users/zhaohe/makeplay/.../moto-draft-v2.mp4`, `~/Downloads/demo.mp4`, `C:/repo/a.ts`
 * - Workspace-relative paths: `apps/web/foo.ts`, `../moto-draft-v2.mp4`, `./README.md`, `packages/a.ts:111-125`
 * Returns `null` for external web/custom schemes, loopback URLs, session anchors, or placeholder route patterns.
 */
export function parseMarkdownFileHref(rawHref?: string): MarkdownFileTarget | null {
  const trimmed = (rawHref ?? '').trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('?')) {
    return null;
  }
  if (/[\x00-\x1f<>|]/.test(trimmed)) return null;

  // 1) Explicit `file://` URL
  if (/^file:\/\//i.test(trimmed)) {
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      return null;
    }
    if (u.protocol.toLowerCase() !== 'file:') return null;
    if (u.hostname && u.hostname.toLowerCase() !== 'localhost') return null;
    if (u.search) return null;
    let decodedPath = u.pathname;
    try {
      decodedPath = decodeURIComponent(u.pathname);
    } catch {
      // keep raw pathname
    }
    if (/^\/[A-Za-z]:\//.test(decodedPath)) {
      decodedPath = decodedPath.slice(1);
    }
    if (!decodedPath || decodedPath.endsWith('/')) return null;
    const resolved = applyLineSuffix(decodedPath, u.hash || undefined);
    if (!resolved.path || resolved.path.endsWith('/')) return null;
    return {
      ...resolved,
      name: fileBaseName(resolved.path),
    };
  }

  // 2) Reject URI schemes (`https:`, `mailto:`, `conversation:`, `nopear:`, `javascript:`, etc.)
  // while allowing Windows drive letters (`C:/...`, `C:\...`) and single-file `:line` suffixes (`README.md:15`).
  const isWinDrive = /^[A-Za-z]:[/\\]/.test(trimmed);
  if (!isWinDrive) {
    const firstColon = trimmed.indexOf(':');
    const firstSlash = trimmed.indexOf('/');
    if (firstColon >= 0 && (firstSlash < 0 || firstColon < firstSlash)) {
      const beforeColon = trimmed.slice(0, firstColon);
      const afterColon = trimmed.slice(firstColon + 1);
      const isSingleFileLineRef =
        (
          /\.[A-Za-z0-9]{1,16}$/.test(beforeColon) ||
          KNOWN_EXTENSIONLESS_BASENAMES.has(beforeColon.toLowerCase())
        ) &&
        /^\d+(?:(?:-L?\d+)|(?::\d+))?(?:#.*)?$/.test(afterColon);
      if (!isSingleFileLineRef) return null;
    }
  }

  const hashIdx = trimmed.indexOf('#');
  const rawPathPart = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawHash = hashIdx >= 0 ? trimmed.slice(hashIdx) : undefined;
  if (!rawPathPart || rawPathPart.includes('?')) return null;

  let decodedPath = rawPathPart;
  try {
    decodedPath = decodeURIComponent(rawPathPart);
  } catch {
    // keep raw path
  }
  if (isWinDrive) {
    decodedPath = decodedPath.replace(/\\/g, '/');
  }
  if (/[\x00-\x1f<>|?]/.test(decodedPath)) return null;

  const resolved = applyLineSuffix(decodedPath, rawHash);
  const p = resolved.path;
  if (!p || p === '.' || p === '..' || p.endsWith('/')) return null;

  // Exclude bare domain-like links without scheme (e.g. `github.com/org/repo` or `nopear.dev`)
  if (!p.startsWith('/') && !p.startsWith('./') && !p.startsWith('../') && !p.startsWith('~/') && !isWinDrive) {
    if (BARE_DOMAIN_HOST_RE.test(p)) return null;
  }

  const base = fileBaseName(p);
  if (!base || base === '.' || base === '..') return null;

  const hasFileExt = /^[^\s/]+\.[A-Za-z0-9]{1,16}$/.test(base) || /^\.[A-Za-z0-9._-]{2,24}$/.test(base);
  const isKnownBasename = KNOWN_EXTENSIONLESS_BASENAMES.has(base.toLowerCase());
  const isExplicitFsPath =
    EXPLICIT_FS_ROOT_RE.test(p) && !/[$^*()]/.test(base);

  if (!hasFileExt && !isKnownBasename && !isExplicitFsPath) {
    return null;
  }

  return {
    ...resolved,
    name: base,
  };
}

/**
 * Resolve a workspace-relative POSIX file path against an absolute `baseDir` (such as `session.cwd` or a parent
 * Markdown file's directory). Leaves already-absolute paths (`/Users/...`, `C:/...`) and `~/...` untouched.
 */
export function resolveAgainstBaseDir(baseDir: string | undefined, targetPath: string): string {
  if (!targetPath) return targetPath;
  if (
    targetPath.startsWith('/') ||
    targetPath.startsWith('~/') ||
    targetPath === '~' ||
    /^[A-Za-z]:\//.test(targetPath)
  ) {
    return targetPath;
  }
  if (!baseDir || !baseDir.startsWith('/')) return targetPath;
  const combined = `${baseDir.replace(/\/+$/, '')}/${targetPath}`;
  const parts = combined.split('/');
  const stack: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return `/${stack.join('/')}`;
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
