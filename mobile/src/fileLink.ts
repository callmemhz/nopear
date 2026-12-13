// Parse `file:///...` links emitted in assistant markdown (including `#L10-L20` line anchors)
// and classify workspace files for in-app preview.
import { fileKind, type FileKind } from '@nopear/core';

export interface FileUrlTarget {
  path: string;
  name: string;
  startLine?: number;
  endLine?: number;
}

const TEXT_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts',
  'json', 'jsonc', 'jsonl', 'py', 'rs', 'go', 'java', 'kt', 'kts',
  'swift', 'c', 'cc', 'cpp', 'h', 'hpp', 'm', 'mm', 'cs', 'rb', 'php', 'lua',
  'sh', 'zsh', 'bash', 'fish', 'ps1', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf',
  'env', 'sql', 'graphql', 'gql', 'prisma', 'proto', 'css', 'scss', 'less',
  'xml', 'plist', 'podspec', 'gradle', 'txt', 'log', 'csv', 'tsv', 'diff', 'patch',
  'lock', 'gitignore', 'gitattributes', 'editorconfig', 'npmrc', 'nvmrc',
]);

const TEXT_BASENAMES = new Set([
  'dockerfile', 'makefile', 'podfile', 'gemfile', 'procfile', 'justfile', 'license', 'readme', 'agents.md', 'claude.md',
]);

function basenameOf(p: string): string {
  const clean = p.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return (idx >= 0 ? clean.slice(idx + 1) : clean) || 'file';
}

export function parseFileUrl(href: string): FileUrlTarget | null {
  const trimmed = (href ?? '').trim();
  if (!/^file:\/\//i.test(trimmed)) return null;

  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol.toLowerCase() !== 'file:') return null;
  if (u.hostname && u.hostname.toLowerCase() !== 'localhost') return null;

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(u.pathname);
  } catch {
    decodedPath = u.pathname;
  }
  if (!decodedPath) return null;

  // Normalize Windows `file:///C:/foo/bar.ts` → `C:/foo/bar.ts`
  if (/^\/[A-Za-z]:\//.test(decodedPath)) {
    decodedPath = decodedPath.slice(1);
  }

  let startLine: number | undefined;
  let endLine: number | undefined;

  const hashMatch = /^#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(u.hash);
  if (hashMatch) {
    const s = Number(hashMatch[1]);
    const e = hashMatch[2] ? Number(hashMatch[2]) : s;
    if (Number.isInteger(s) && s >= 1) {
      startLine = s;
      endLine = Number.isInteger(e) && e >= s ? e : s;
    }
  } else {
    // Also support trailing `:line` or `:line:col` when no `#L` hash was used.
    const colonMatch = /^(.*\.[A-Za-z0-9_-]+):(\d+)(?::\d+)?$/.exec(decodedPath);
    if (colonMatch && colonMatch[1]) {
      const s = Number(colonMatch[2]);
      decodedPath = colonMatch[1];
      if (Number.isInteger(s) && s >= 1) {
        startLine = s;
        endLine = s;
      }
    }
  }

  return {
    path: decodedPath,
    name: basenameOf(decodedPath),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

export function inferWorkspaceFileKind(
  mediaType: string | undefined,
  pathOrName: string,
  sampleBytes?: Uint8Array,
): FileKind {
  const fromMime = mediaType ? fileKind(mediaType) : 'other';
  if (fromMime !== 'other') return fromMime;

  const base = basenameOf(pathOrName).toLowerCase();
  if (TEXT_BASENAMES.has(base)) return base.endsWith('.md') ? 'markdown' : 'text';

  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot + 1) : '';
  if (ext === 'md' || ext === 'mdx' || ext === 'markdown') return 'markdown';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'heic'].includes(ext)) return 'image';
  if (ext === 'svg') return 'svg';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (['mp4', 'mov', 'webm', 'm4v'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'].includes(ext)) return 'audio';
  if (TEXT_EXTENSIONS.has(ext)) return 'text';

  if (sampleBytes && sampleBytes.byteLength > 0) {
    const checkLen = Math.min(4096, sampleBytes.byteLength);
    let hasNull = false;
    for (let i = 0; i < checkLen; i++) {
      if (sampleBytes[i] === 0) {
        hasNull = true;
        break;
      }
    }
    if (!hasNull) return 'text';
  }
  return 'other';
}
