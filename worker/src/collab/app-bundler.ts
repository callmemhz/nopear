// Worker-side local directory packer & `esbuild` `/api` bundler for `app_deploy`.
// When any Agent (`NoPear API`, `Claude Code`, `Codex`, `Antigravity`, `Grok`) calls `app_deploy` with
// `publicDir` (e.g. `"./dist"`) and/or `apiEntry` (e.g. `"./api/index.ts"`), resolves paths against
// the calling session's `cwd`, bundles `apiEntry` into a single self-contained CJS script, compresses
// static assets + compiled API into `bundleBase64`, and strips local path args before sending over tunnel.

import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

const MAX_STATIC_FILES = 500;
const MAX_STATIC_BYTES = 25 * 1024 * 1024;
const IGNORED_NAMES = new Set(['.git', 'node_modules', '.DS_Store', '.env', 'Thumbs.db']);

function resolveFromCwd(rawPath: string, baseCwd: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseCwd || process.cwd(), trimmed);
}

function collectDirectoryFiles(rootDir: string): Array<{ path: string; b64: string; bytes: number }> {
  if (!existsSync(rootDir)) {
    throw new Error(`publicDir does not exist: ${rootDir}`);
  }
  const rootStat = lstatSync(rootDir);
  if (!rootStat.isDirectory()) {
    throw new Error(`publicDir is not a directory: ${rootDir}`);
  }

  const files: Array<{ path: string; b64: string; bytes: number }> = [];
  let totalBytes = 0;

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (IGNORED_NAMES.has(entry) || entry.startsWith('.env.')) continue;
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue; // never follow symlinks outside publicDir
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (!st.isFile()) continue;

      if (files.length >= MAX_STATIC_FILES) {
        throw new Error(`publicDir exceeds ${MAX_STATIC_FILES} files limit`);
      }
      totalBytes += st.size;
      if (totalBytes > MAX_STATIC_BYTES) {
        throw new Error(`publicDir exceeds ${Math.round(MAX_STATIC_BYTES / (1024 * 1024))}MB size limit`);
      }

      const relNative = relative(rootDir, full);
      const relPosix = posix.normalize(relNative.split(sep).join('/'));
      const buf = readFileSync(full);
      files.push({
        path: relPosix,
        b64: buf.toString('base64'),
        bytes: buf.byteLength,
      });
    }
  };

  walk(rootDir);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function bundleApiEntryFile(entryPath: string): Promise<string> {
  if (!existsSync(entryPath)) {
    throw new Error(`apiEntry file does not exist: ${entryPath}`);
  }
  const st = lstatSync(entryPath);
  if (!st.isFile()) {
    throw new Error(`apiEntry is not a regular file: ${entryPath}`);
  }

  const esbuild = await import('esbuild');
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    target: 'es2022',
    logLevel: 'silent',
  });
  const out = result.outputFiles?.[0]?.text;
  if (!out) {
    throw new Error(`esbuild produced no output for ${entryPath}`);
  }
  return out;
}

export async function prepareLocalAppDeployArgs(
  args: Record<string, unknown>,
  baseCwd: string,
): Promise<Record<string, unknown>> {
  const rawPublicDir = typeof args.publicDir === 'string' && args.publicDir.trim() ? args.publicDir.trim() : null;
  const rawApiEntry = typeof args.apiEntry === 'string' && args.apiEntry.trim() ? args.apiEntry.trim() : null;

  if (!rawPublicDir && !rawApiEntry) {
    return args;
  }

  const files: Array<{ path: string; b64: string }> = [];
  if (rawPublicDir) {
    const absPublic = resolveFromCwd(rawPublicDir, baseCwd);
    for (const f of collectDirectoryFiles(absPublic)) {
      files.push({ path: f.path, b64: f.b64 });
    }
  }

  let bundledApiCode: string | undefined;
  if (rawApiEntry) {
    const absEntry = resolveFromCwd(rawApiEntry, baseCwd);
    bundledApiCode = await bundleApiEntryFile(absEntry);
  }

  const manifest = {
    v: 1 as const,
    files,
    ...(bundledApiCode ? { apiCode: bundledApiCode } : {}),
  };
  const bundleBase64 = gzipSync(Buffer.from(JSON.stringify(manifest), 'utf8')).toString('base64');

  const cleaned: Record<string, unknown> = { ...args, bundleBase64 };
  delete cleaned.publicDir;
  delete cleaned.apiEntry;
  return cleaned;
}
