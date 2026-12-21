// NoPear Hosted Apps Manager & Wildcard Subdomain Auth/Sandbox Gateway (`https://<app>-<space>.<appsDomain>`).
// Provides Vercel + Cloudflare Workers/D1-style hosting:
// - Single-level wildcard subdomain routing (`<app>-<space>.nopear.dev`) + `/_app/<space>/<app>/*` localhost fallback
// - 3-tier Google OAuth visitor access control (`owner` / `restricted` / `public`) with app-scoped HttpOnly cookies
// - Zero-idle-memory `/api/*` sandbox execution + per-app isolated `data.sqlite`
// - Atomic versioned static deployments & 1-click instant rollbacks without losing SQLite data

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, posix, resolve, sep } from 'node:path';
import { Script } from 'node:vm';
import { gunzipSync, gzipSync } from 'node:zlib';
import { randomId } from '@nopear/core/crypto';
import {
  APP_LOG_LEVELS,
  APP_VISIBILITIES,
  type AppLogLevel,
  type AppVisibility,
  type HostedApp,
  type HostedAppDeployInput,
  type HostedAppLogEntry,
  type HostedAppPatch,
  type HostedAppRelease,
} from '@nopear/protocol';
import { isValidEmail, normalizeEmail } from './allowlist';
import { runAppApiSandbox } from './apps-sandbox';
import { CollabError } from './collab';
import type { HostedAppRow, SaasStore, UserRow } from './store';

const APP_COOKIE_NAME = '__nopear_app_sess';
const APP_COOKIE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const APP_TICKET_TTL_MS = 60_000;
const APP_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_STATIC_BUNDLE_BYTES = 25 * 1024 * 1024;
const MAX_STATIC_FILE_COUNT = 500;
const MAX_API_BODY_BYTES = 10 * 1024 * 1024;
const MAX_RELEASES_KEPT = 15;
const MAX_LOGS_KEPT = 200;

const RESERVED_APP_SLUGS = new Set(['p', 'www', 'api', 'auth', 'admin', 'mcp', 'mail', 'static']);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

export interface PackedBundleManifest {
  v: 1;
  files: Array<{ path: string; b64: string }>;
  apiCode?: string;
}

export function packHostedAppBundle(input: {
  files: Array<{ path: string; data: Uint8Array | string }>;
  apiCode?: string;
}): string {
  const payload: PackedBundleManifest = {
    v: 1,
    files: input.files.map((f) => ({
      path: f.path,
      b64: (typeof f.data === 'string' ? Buffer.from(f.data, 'utf8') : Buffer.from(f.data)).toString('base64'),
    })),
    ...(input.apiCode ? { apiCode: input.apiCode } : {}),
  };
  return gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')).toString('base64');
}

export function validateAppSlug(raw: unknown): string {
  if (typeof raw !== 'string') throw new CollabError('bad_request', 'slug is required');
  const slug = raw.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/.test(slug) || slug.includes('--') || RESERVED_APP_SLUGS.has(slug)) {
    throw new CollabError(
      'bad_request',
      'slug must be 1-30 lowercase letters, digits, or single hyphens (e.g. "dinner-signup"), and not a reserved prefix',
    );
  }
  return slug;
}

function sanitizeBundleRelPath(rawPath: string): string {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new CollabError('bad_request', `Invalid file path in bundle: ${String(rawPath)}`);
  }
  const trimmed = rawPath.replace(/^\.\/+/, '').replace(/^\/+/, '');
  const norm = posix.normalize(trimmed);
  if (!norm || norm === '.' || norm.startsWith('..') || norm.includes('/../') || norm.startsWith('/')) {
    throw new CollabError('bad_request', `Unsafe relative path in bundle: ${rawPath}`);
  }
  const segments = norm.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg === '.git' || seg === '.env' || seg.startsWith('.env.')) {
      throw new CollabError('bad_request', `Forbidden path segment "${seg}" in bundle`);
    }
  }
  return norm;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse `Host: <appSlug>-<spaceSlug>.<appsDomain>[:port]`.
 * Since `spaceSlug` never contains hyphens (`[a-z0-9]{2,20}`), splitting at the LAST hyphen
 * unambiguously extracts `appSlug` (which may contain hyphens) and `spaceSlug`.
 * Never matches `p-<id>.<appsDomain>` (reserved for `PreviewGateway`).
 */
export function parseHostedAppHost(
  hostHeader: string | undefined,
  appsDomain: string | null | undefined,
): { appSlug: string; spaceSlug: string } | null {
  if (!hostHeader || !appsDomain) return null;
  const host = hostHeader.trim().toLowerCase().replace(/:\d+$/, '');
  const re = new RegExp(`^([a-z0-9][a-z0-9-]{1,52})\\.${escapeRegExp(appsDomain.toLowerCase())}$`);
  const m = re.exec(host);
  if (!m) return null;
  const label = m[1]!;
  if (label.startsWith('p-')) return null; // PreviewGateway subdomain
  const lastDash = label.lastIndexOf('-');
  if (lastDash <= 0 || lastDash >= label.length - 1) return null;
  const appSlug = label.slice(0, lastDash);
  const spaceSlug = label.slice(lastDash + 1);
  if (!/^[a-z0-9]{2,20}$/.test(spaceSlug)) return null;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/.test(appSlug) || RESERVED_APP_SLUGS.has(appSlug)) return null;
  return { appSlug, spaceSlug };
}

/** Localhost / non-wildcard fallback URL prefix: `/_app/<spaceSlug>/<appSlug>(/.*)?`. */
export function parseHostedAppPathPrefix(
  rawUrl: string | undefined,
): { spaceSlug: string; appSlug: string; innerPath: string; prefix: string } | null {
  if (!rawUrl || !rawUrl.startsWith('/_app/')) return null;
  const qIdx = rawUrl.indexOf('?');
  const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const query = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
  const m = /^\/_app\/([a-z0-9]{2,20})\/([a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?)(\/.*)?$/.exec(pathname);
  if (!m) return null;
  const spaceSlug = m[1]!;
  const appSlug = m[2]!;
  if (RESERVED_APP_SLUGS.has(appSlug)) return null;
  const rest = m[3] || '/';
  return {
    spaceSlug,
    appSlug,
    prefix: `/_app/${spaceSlug}/${appSlug}`,
    innerPath: `${rest}${query}`,
  };
}

function sanitizeNextPath(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return '/';
  const s = raw.trim();
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\r') || s.includes('\n')) return '/';
  return s;
}

function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function compileApiCodeToCjs(rawCode: string): Promise<string> {
  let compiled: string;
  try {
    const esbuild = await import('esbuild');
    const out = await esbuild.transform(rawCode, {
      loader: 'ts',
      format: 'cjs',
      target: 'es2022',
      platform: 'neutral',
    });
    compiled = out.code;
  } catch (err) {
    throw new CollabError(
      'bad_request',
      `Failed to compile /api handler: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    // Syntax check before accepting deployment
    new Script(compiled, { filename: 'api-handler.js' });
  } catch (err) {
    throw new CollabError(
      'bad_request',
      `Invalid /api handler syntax: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return compiled;
}

export interface AppOAuthStatePayload {
  kind: 'app_visitor';
  appId: string;
  spaceSlug: string;
  appSlug: string;
  next: string;
  exp: number;
}

export class HostedAppsManager {
  private readonly store: SaasStore;
  private readonly appsRootDir: string;
  private readonly publicUrl: string;
  readonly appsDomain: string | null;
  private readonly sessionSecret: string;
  private readonly secretsKey: Buffer;
  private readonly allowLoopbackFetchForTests: boolean;

  constructor(opts: {
    store: SaasStore;
    dataDir: string;
    publicUrl: string;
    appsDomain: string | null;
    sessionSecret: string;
    allowLoopbackFetchForTests?: boolean;
  }) {
    this.store = opts.store;
    this.appsRootDir = join(opts.dataDir, 'apps');
    mkdirSync(this.appsRootDir, { recursive: true, mode: 0o700 });
    this.publicUrl = opts.publicUrl.replace(/\/+$/, '');
    this.appsDomain = opts.appsDomain;
    this.sessionSecret = opts.sessionSecret;
    this.secretsKey = Buffer.from(
      hkdfSync('sha256', Buffer.from(opts.sessionSecret, 'utf8'), 'nopear-hosted-apps', 'secrets-aes256gcm-v1', 32),
    );
    this.allowLoopbackFetchForTests = Boolean(opts.allowLoopbackFetchForTests);
  }

  private appDir(userId: string, appId: string): string {
    return join(this.appsRootDir, userId, appId);
  }

  private releaseDir(userId: string, appId: string, versionId: string): string {
    return join(this.appDir(userId, appId), 'releases', versionId);
  }

  private dbPath(userId: string, appId: string): string {
    return join(this.appDir(userId, appId), 'data.sqlite');
  }

  private logsPath(userId: string, appId: string): string {
    return join(this.appDir(userId, appId), 'logs.jsonl');
  }

  private dbSizeBytes(userId: string, appId: string): number {
    const base = this.dbPath(userId, appId);
    let total = 0;
    for (const suffix of ['', '-wal', '-shm']) {
      const p = base + suffix;
      if (existsSync(p)) {
        try {
          total += statSync(p).size;
        } catch {
          /* ignore */
        }
      }
    }
    return total;
  }

  appBaseUrl(spaceSlug: string, appSlug: string): string {
    if (this.appsDomain) {
      const scheme = this.publicUrl.startsWith('https://') ? 'https' : 'http';
      return `${scheme}://${appSlug}-${spaceSlug}.${this.appsDomain}`;
    }
    return `${this.publicUrl}/_app/${spaceSlug}/${appSlug}`;
  }

  private encryptSecrets(secrets: Record<string, string>): string {
    const keys = Object.keys(secrets);
    if (keys.length === 0) return '';
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.secretsKey, iv);
    const plain = Buffer.from(JSON.stringify(secrets), 'utf8');
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64url')}.${tag.toString('base64url')}.${enc.toString('base64url')}`;
  }

  private decryptSecrets(secretsEnc: string): Record<string, string> {
    if (!secretsEnc) return {};
    const parts = secretsEnc.split('.');
    if (parts.length !== 3) return {};
    try {
      const iv = Buffer.from(parts[0]!, 'base64url');
      const tag = Buffer.from(parts[1]!, 'base64url');
      const enc = Buffer.from(parts[2]!, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', this.secretsKey, iv);
      decipher.setAuthTag(tag);
      const raw = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  private mergeSecrets(existingEnc: string, patch?: Record<string, string | null>): string {
    if (!patch) return existingEnc;
    const cur = this.decryptSecrets(existingEnc);
    for (const [rawKey, val] of Object.entries(patch)) {
      const k = rawKey.trim();
      if (!k) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) {
        throw new CollabError('bad_request', `Invalid secret variable name: "${k}"`);
      }
      if (val === null || val === '') {
        delete cur[k];
      } else if (typeof val === 'string') {
        if (val.length > 32 * 1024) throw new CollabError('too_large', `Secret "${k}" exceeds 32KB`);
        cur[k] = val;
      }
    }
    return this.encryptSecrets(cur);
  }

  private normalizeAllowedEmails(list?: string[]): string[] {
    if (!list) return [];
    const seen = new Set<string>();
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const e = normalizeEmail(raw);
      if (!e) continue;
      if (!isValidEmail(e)) throw new CollabError('bad_request', `Invalid email in allowedEmails: "${raw}"`);
      seen.add(e);
    }
    return [...seen].sort();
  }

  toHostedAppView(row: HostedAppRow, spaceSlug: string): HostedApp {
    const secrets = this.decryptSecrets(row.secretsEnc);
    const baseUrl = this.appBaseUrl(spaceSlug, row.slug);
    return {
      id: row.id,
      slug: row.slug,
      spaceSlug,
      title: row.title,
      description: row.description,
      url: this.appsDomain ? baseUrl : `${baseUrl}/`,
      visibility: row.visibility,
      allowWorkspaceMembers: row.allowWorkspaceMembers,
      allowedEmails: row.allowedEmails,
      secretKeys: Object.keys(secrets).sort(),
      enabled: row.enabled,
      activeVersionId: row.activeVersionId,
      hasApi: row.hasApi,
      releases: row.releases,
      storageBytes: row.storageBytes,
      dbBytes: this.dbSizeBytes(row.userId, row.id),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async listApps(userId: string): Promise<{ spaceSlug: string; apps: HostedApp[] }> {
    const spaceSlug = await this.store.apps.ensureSpaceSlug(userId);
    const rows = await this.store.apps.listByUser(userId);
    return {
      spaceSlug,
      apps: rows.map((r) => this.toHostedAppView(r, spaceSlug)),
    };
  }

  async getAppByIdOrSlug(userId: string, idOrSlug: string): Promise<{ row: HostedAppRow; spaceSlug: string }> {
    const spaceSlug = await this.store.apps.ensureSpaceSlug(userId);
    const byId = idOrSlug.startsWith('app_') ? await this.store.apps.getById(userId, idOrSlug) : null;
    const row = byId ?? (await this.store.apps.getBySlug(userId, idOrSlug));
    if (!row) throw new CollabError('not_found', `Hosted app "${idOrSlug}" not found`);
    return { row, spaceSlug };
  }

  async deployApp(userId: string, input: HostedAppDeployInput): Promise<HostedApp> {
    const slug = validateAppSlug(input.slug);
    const spaceSlug = await this.store.apps.ensureSpaceSlug(userId);
    const existing = await this.store.apps.getBySlug(userId, slug);

    if (input.visibility !== undefined && !APP_VISIBILITIES.includes(input.visibility)) {
      throw new CollabError('bad_request', `Invalid visibility: ${String(input.visibility)}`);
    }

    // 1) Collect static files + optional apiCode from bundleBase64, files, or indexHtml
    const fileMap = new Map<string, Buffer>();
    let rawApiCode: string | undefined = typeof input.apiCode === 'string' && input.apiCode.trim() ? input.apiCode : undefined;

    if (typeof input.bundleBase64 === 'string' && input.bundleBase64.trim()) {
      let unzipped: Buffer;
      try {
        unzipped = gunzipSync(Buffer.from(input.bundleBase64.trim(), 'base64'), {
          maxOutputLength: 36 * 1024 * 1024,
        });
      } catch {
        throw new CollabError('bad_request', 'Invalid or oversized bundleBase64 archive');
      }
      let parsed: PackedBundleManifest;
      try {
        parsed = JSON.parse(unzipped.toString('utf8')) as PackedBundleManifest;
      } catch {
        throw new CollabError('bad_request', 'Malformed bundleBase64 manifest JSON');
      }
      if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.files)) {
        throw new CollabError('bad_request', 'Unsupported bundleBase64 manifest version');
      }
      for (const entry of parsed.files) {
        const rel = sanitizeBundleRelPath(entry.path);
        const buf = Buffer.from(String(entry.b64 || ''), 'base64');
        fileMap.set(rel, buf);
      }
      if (!rawApiCode && typeof parsed.apiCode === 'string' && parsed.apiCode.trim()) {
        rawApiCode = parsed.apiCode;
      }
    }

    if (input.files && typeof input.files === 'object') {
      for (const [p, content] of Object.entries(input.files)) {
        if (typeof content !== 'string') continue;
        const rel = sanitizeBundleRelPath(p);
        fileMap.set(rel, Buffer.from(content, 'utf8'));
      }
    }

    if (typeof input.indexHtml === 'string' && input.indexHtml.trim()) {
      fileMap.set('index.html', Buffer.from(input.indexHtml, 'utf8'));
    }

    if (fileMap.size === 0 && !rawApiCode) {
      throw new CollabError(
        'bad_request',
        'Deployment requires at least one of: publicDir, indexHtml, files, apiEntry, or apiCode',
      );
    }

    if (fileMap.size > MAX_STATIC_FILE_COUNT) {
      throw new CollabError('too_large', `Static bundle exceeds ${MAX_STATIC_FILE_COUNT} files limit`);
    }

    // Auto-generate a clean default landing page if an API-only app didn't supply index.html
    if (fileMap.size === 0 && rawApiCode) {
      const displayTitle = escapeHtml((input.title || existing?.title || slug).trim());
      fileMap.set(
        'index.html',
        Buffer.from(
          `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${displayTitle}</title></head><body style="font-family:system-ui,sans-serif;padding:2rem;color:#27272a"><h1>${displayTitle}</h1><p>NoPear Hosted API service is running at <code>/api/*</code>.</p></body></html>`,
          'utf8',
        ),
      );
    }

    let releaseBytes = 0;
    for (const buf of fileMap.values()) releaseBytes += buf.byteLength;

    let compiledCjs: string | null = null;
    if (rawApiCode) {
      compiledCjs = await compileApiCodeToCjs(rawApiCode);
      releaseBytes += Buffer.byteLength(compiledCjs, 'utf8');
    }

    if (releaseBytes > MAX_STATIC_BUNDLE_BYTES) {
      throw new CollabError('too_large', `Deployment bundle exceeds ${Math.round(MAX_STATIC_BUNDLE_BYTES / (1024 * 1024))}MB limit`);
    }

    const visibility: AppVisibility = input.visibility ?? existing?.visibility ?? 'owner';
    const allowWorkspaceMembers = input.allowWorkspaceMembers ?? existing?.allowWorkspaceMembers ?? false;
    const allowedEmails =
      input.allowedEmails !== undefined
        ? this.normalizeAllowedEmails(input.allowedEmails)
        : (existing?.allowedEmails ?? []);
    const secretsEnc = this.mergeSecrets(existing?.secretsEnc ?? '', input.secrets);
    const title = (input.title?.trim() || existing?.title || slug).slice(0, 120);
    const description = (input.description !== undefined ? input.description.trim() : (existing?.description ?? '')).slice(0, 500);

    // Ensure row exists first so we have a stable `app.id` directory
    const baseRow =
      existing ??
      (await this.store.apps.upsert(userId, {
        slug,
        title,
        description,
        visibility,
        allowWorkspaceMembers,
        allowedEmails,
        secretsEnc,
        enabled: true,
        activeVersionId: null,
        hasApi: false,
        releases: [],
        storageBytes: 0,
      }));

    const versionId = `v${(existing?.releases.length ? Number(existing.releases[0]?.versionId.replace(/^v(\d+).*/, '$1') || existing.releases.length) : 0) + 1}_${randomId(4).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`;
    const relDir = this.releaseDir(userId, baseRow.id, versionId);
    const pubDir = join(relDir, 'public');
    mkdirSync(pubDir, { recursive: true, mode: 0o700 });

    for (const [relPath, buf] of fileMap.entries()) {
      const dest = resolve(pubDir, relPath);
      if (!dest.startsWith(pubDir + sep)) {
        throw new CollabError('bad_request', `Resolved file escaped release directory: ${relPath}`);
      }
      mkdirSync(resolve(dest, '..'), { recursive: true, mode: 0o700 });
      writeFileSync(dest, buf);
    }

    if (compiledCjs) {
      writeFileSync(join(relDir, 'api.cjs'), compiledCjs, 'utf8');
    }

    const newRelease: HostedAppRelease = {
      versionId,
      hasApi: Boolean(compiledCjs),
      fileCount: fileMap.size,
      sizeBytes: releaseBytes,
      ...(input.note?.trim() ? { note: input.note.trim().slice(0, 200) } : {}),
      createdAt: new Date().toISOString(),
    };

    const allReleases = [newRelease, ...baseRow.releases];
    const keptReleases = allReleases.slice(0, MAX_RELEASES_KEPT);
    const prunedReleases = allReleases.slice(MAX_RELEASES_KEPT);
    for (const old of prunedReleases) {
      rmSync(this.releaseDir(userId, baseRow.id, old.versionId), { recursive: true, force: true });
    }

    const totalStorageBytes = keptReleases.reduce((sum, r) => sum + r.sizeBytes, 0);
    const updated = await this.store.apps.upsert(userId, {
      slug,
      title,
      description,
      visibility,
      allowWorkspaceMembers,
      allowedEmails,
      secretsEnc,
      enabled: baseRow.enabled,
      activeVersionId: versionId,
      hasApi: Boolean(compiledCjs),
      releases: keptReleases,
      storageBytes: totalStorageBytes,
    });

    this.appendLog(userId, updated.id, {
      level: 'info',
      message: `Deployed release ${versionId} (${fileMap.size} static files${compiledCjs ? ' + /api handler' : ''}, ${Math.max(1, Math.round(releaseBytes / 1024))} KB)`,
    });

    return this.toHostedAppView(updated, spaceSlug);
  }

  async updateApp(userId: string, idOrSlug: string, patch: HostedAppPatch): Promise<HostedApp> {
    const { row, spaceSlug } = await this.getAppByIdOrSlug(userId, idOrSlug);

    if (patch.visibility !== undefined && !APP_VISIBILITIES.includes(patch.visibility)) {
      throw new CollabError('bad_request', `Invalid visibility: ${String(patch.visibility)}`);
    }

    let nextActiveVersion = row.activeVersionId;
    let nextHasApi = row.hasApi;
    if (patch.rollbackToVersion !== undefined) {
      const target = row.releases.find((r) => r.versionId === patch.rollbackToVersion);
      if (!target) {
        throw new CollabError('not_found', `Release version "${patch.rollbackToVersion}" not found on app "${row.slug}"`);
      }
      if (!existsSync(this.releaseDir(userId, row.id, target.versionId))) {
        throw new CollabError('not_found', `Release files for "${patch.rollbackToVersion}" are no longer on disk`);
      }
      nextActiveVersion = target.versionId;
      nextHasApi = target.hasApi;
    }

    const updated = await this.store.apps.update(userId, row.id, {
      ...(patch.title !== undefined ? { title: patch.title.trim().slice(0, 120) || row.title } : {}),
      ...(patch.description !== undefined ? { description: patch.description.trim().slice(0, 500) } : {}),
      ...(patch.visibility !== undefined ? { visibility: patch.visibility } : {}),
      ...(patch.allowWorkspaceMembers !== undefined ? { allowWorkspaceMembers: Boolean(patch.allowWorkspaceMembers) } : {}),
      ...(patch.allowedEmails !== undefined ? { allowedEmails: this.normalizeAllowedEmails(patch.allowedEmails) } : {}),
      ...(patch.secrets !== undefined ? { secretsEnc: this.mergeSecrets(row.secretsEnc, patch.secrets) } : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      activeVersionId: nextActiveVersion,
      hasApi: nextHasApi,
    });
    if (!updated) throw new CollabError('not_found', `Hosted app "${idOrSlug}" not found`);

    if (patch.rollbackToVersion) {
      this.appendLog(userId, updated.id, {
        level: 'info',
        message: `Rolled back active version to ${patch.rollbackToVersion}`,
      });
    }

    return this.toHostedAppView(updated, spaceSlug);
  }

  async deleteApp(userId: string, idOrSlug: string): Promise<{ deleted: true; id: string; slug: string }> {
    const { row } = await this.getAppByIdOrSlug(userId, idOrSlug);
    await this.store.apps.delete(userId, row.id);
    rmSync(this.appDir(userId, row.id), { recursive: true, force: true });
    return { deleted: true, id: row.id, slug: row.slug };
  }

  // ---------- Logging ----------
  appendLog(
    userId: string,
    appId: string,
    entry: Omit<HostedAppLogEntry, 'id' | 'ts'> & { ts?: string },
  ): void {
    try {
      const dir = this.appDir(userId, appId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = this.logsPath(userId, appId);
      const record: HostedAppLogEntry = {
        id: randomId(8),
        ts: entry.ts ?? new Date().toISOString(),
        level: entry.level,
        ...(entry.method ? { method: entry.method } : {}),
        ...(entry.path ? { path: entry.path } : {}),
        ...(entry.status !== undefined ? { status: entry.status } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        ...(entry.userEmail !== undefined ? { userEmail: entry.userEmail } : {}),
        message: entry.message.slice(0, 2000),
      };
      appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
      if (lines.length > MAX_LOGS_KEPT + 40) {
        writeFileSync(file, lines.slice(-MAX_LOGS_KEPT).join('\n') + '\n', 'utf8');
      }
    } catch {
      /* non-fatal */
    }
  }

  async readLogs(
    userId: string,
    idOrSlug: string,
    opts?: { limit?: number; level?: AppLogLevel },
  ): Promise<{ slug: string; logs: HostedAppLogEntry[] }> {
    const { row } = await this.getAppByIdOrSlug(userId, idOrSlug);
    if (opts?.level !== undefined && !APP_LOG_LEVELS.includes(opts.level)) {
      throw new CollabError('bad_request', `Invalid log level: ${String(opts.level)}`);
    }
    const file = this.logsPath(userId, row.id);
    if (!existsSync(file)) return { slug: row.slug, logs: [] };
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const parsed: HostedAppLogEntry[] = [];
    for (const l of lines) {
      try {
        const item = JSON.parse(l) as HostedAppLogEntry;
        if (opts?.level && item.level !== opts.level) continue;
        parsed.push(item);
      } catch {
        /* skip malformed line */
      }
    }
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    return { slug: row.slug, logs: parsed.slice(-limit).reverse() };
  }

  // ---------- App Visitor OAuth, Launch Tickets & Session Cookies ----------
  private signToken(namespace: string, payload: Record<string, unknown>): string {
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const mac = createHmac('sha256', `${namespace}:${this.sessionSecret}`).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  private verifyToken<T extends { exp?: number }>(namespace: string, token: string, nowMs: number): T | null {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, mac] = parts as [string, string];
    const expected = createHmac('sha256', `${namespace}:${this.sessionSecret}`).update(body).digest();
    let got: Buffer;
    try {
      got = Buffer.from(mac, 'base64url');
    } catch {
      return null;
    }
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T;
      if (typeof parsed.exp !== 'number' || parsed.exp < nowMs) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  signVisitorOAuthState(input: { appId: string; spaceSlug: string; appSlug: string; next: string }): string {
    const payload: AppOAuthStatePayload = {
      kind: 'app_visitor',
      appId: input.appId,
      spaceSlug: input.spaceSlug,
      appSlug: input.appSlug,
      next: sanitizeNextPath(input.next),
      exp: Date.now() + APP_OAUTH_STATE_TTL_MS,
    };
    return this.signToken('app-oauth-state', payload as unknown as Record<string, unknown>);
  }

  verifyVisitorOAuthState(stateToken: string, nowMs = Date.now()): AppOAuthStatePayload | null {
    const p = this.verifyToken<AppOAuthStatePayload>('app-oauth-state', stateToken, nowMs);
    if (!p || p.kind !== 'app_visitor' || typeof p.appId !== 'string') return null;
    return p;
  }

  mintVisitorLaunchUrl(input: {
    appId: string;
    spaceSlug: string;
    appSlug: string;
    email: string;
    next?: string;
  }): string {
    const ticket = this.signToken('app-launch-ticket', {
      appId: input.appId,
      email: normalizeEmail(input.email),
      next: sanitizeNextPath(input.next),
      exp: Date.now() + APP_TICKET_TTL_MS,
    });
    const base = this.appBaseUrl(input.spaceSlug, input.appSlug);
    return `${base}/__nopear/auth?ticket=${encodeURIComponent(ticket)}`;
  }

  async resolvePublicAppTarget(spaceSlug: string, appSlug: string): Promise<{ owner: UserRow; app: HostedAppRow } | null> {
    const owner = await this.store.apps.findUserBySpaceSlug(spaceSlug);
    if (!owner || owner.disabledAt) return null;
    const app = await this.store.apps.getBySlug(owner.id, appSlug);
    if (!app) return null;
    return { owner, app };
  }

  private async isEmailPermitted(app: HostedAppRow, owner: UserRow, visitorEmail: string): Promise<boolean> {
    const normVisitor = normalizeEmail(visitorEmail);
    const normOwner = normalizeEmail(owner.email);
    if (!normVisitor) return false;
    if (app.visibility === 'public') return true;
    if (normVisitor === normOwner) return true;
    if (app.visibility === 'owner') return false;

    // visibility === 'restricted'
    if (app.allowedEmails.includes(normVisitor)) return true;
    if (app.allowWorkspaceMembers) {
      const allowlistEntry = await this.store.allowlist.get(normVisitor);
      if (allowlistEntry) return true;
      // In open-mode workspaces (allowlist count === 0), also admit active registered workspace accounts
      if ((await this.store.allowlist.count()) === 0) {
        const users = await this.store.users.list();
        if (users.some((u) => !u.disabledAt && normalizeEmail(u.email) === normVisitor)) {
          return true;
        }
      }
    }
    return false;
  }

  private loginStartUrl(spaceSlug: string, appSlug: string, nextPath: string): string {
    const q = new URLSearchParams({
      space: spaceSlug,
      app: appSlug,
      next: sanitizeNextPath(nextPath),
    });
    return `${this.publicUrl}/api/auth/app/start?${q.toString()}`;
  }

  // ---------- HTTP Gateway Handler (`<app>-<space>.nopear.dev` & `/_app/<space>/<app>/*`) ----------
  async handleGatewayHttp(
    req: IncomingMessage,
    res: ServerResponse,
    target: { spaceSlug: string; appSlug: string; pathPrefix?: string; innerUrl?: string },
  ): Promise<void> {
    const rawUrl = target.innerUrl ?? req.url ?? '/';
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const search = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
    const cookiePath = target.pathPrefix || '/';
    const isSecure = this.publicUrl.startsWith('https://');

    const sendJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}) => {
      const buf = Buffer.from(JSON.stringify(body), 'utf8');
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(buf.byteLength),
        'cache-control': 'no-store',
        ...extraHeaders,
      });
      res.end(buf);
    };

    const sendHtml = (status: number, title: string, heading: string, detailHtml: string) => {
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${escapeHtml(title)}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#faf9f5;color:#18181b}@media(prefers-color-scheme:dark){body{background:#18181b;color:#f4f4f5}.card{background:#27272a!important;border-color:#3f3f46!important}}.card{max-width:420px;padding:28px;border-radius:14px;background:#fff;border:1px solid #e4e4e7;box-shadow:0 4px 20px rgba(0,0,0,.05)}h1{margin:0 0 10px;font-size:18px}p{margin:0 0 16px;font-size:14px;line-height:1.6;color:#71717a}a.btn{display:inline-block;padding:8px 16px;border-radius:8px;background:#18181b;color:#fff;text-decoration:none;font-size:13px;font-weight:500}@media(prefers-color-scheme:dark){a.btn{background:#f4f4f5;color:#18181b}}</style></head><body><div class="card"><h1>${escapeHtml(heading)}</h1>${detailHtml}</div></body></html>`;
      const buf = Buffer.from(html, 'utf8');
      res.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(buf.byteLength),
        'cache-control': 'no-store',
      });
      res.end(buf);
    };

    const resolved = await this.resolvePublicAppTarget(target.spaceSlug, target.appSlug);
    if (!resolved) {
      if (pathname.startsWith('/api/')) {
        sendJson(404, { error: { code: 'app_not_found', message: 'Hosted app not found' } });
      } else {
        sendHtml(404, '404 · 应用不存在', '未找到该应用', `<p>找不到 <code>${escapeHtml(target.appSlug)}-${escapeHtml(target.spaceSlug)}</code>，它可能尚未部署或已被下线。</p>`);
      }
      return;
    }

    const { owner, app } = resolved;

    if (!app.enabled) {
      if (pathname.startsWith('/api/')) {
        sendJson(503, { error: { code: 'app_disabled', message: 'This hosted app is currently paused by its owner' } });
      } else {
        sendHtml(503, '应用已暂停', `${app.title} 已暂停访问`, '<p>应用所有者已临时停用此应用。</p>');
      }
      return;
    }

    // 1) Ticket exchange endpoint: `/__nopear/auth?ticket=...`
    if (pathname === '/__nopear/auth') {
      const sp = new URLSearchParams(search);
      const ticketRaw = sp.get('ticket') || '';
      const verified = this.verifyToken<{ appId: string; email: string; next: string; exp: number }>(
        'app-launch-ticket',
        ticketRaw,
        Date.now(),
      );
      if (!verified || verified.appId !== app.id || !verified.email) {
        sendHtml(400, '登录凭证无效', '登录链接已过期或无效', `<p>请重新发起登录。</p><a class="btn" href="${escapeHtml(`${target.pathPrefix || ''}/`)}">返回首页</a>`);
        return;
      }
      const sessCookie = this.signToken('app-session-cookie', {
        appId: app.id,
        email: verified.email,
        exp: Date.now() + APP_COOKIE_TTL_MS,
      });
      const maxAge = Math.floor(APP_COOKIE_TTL_MS / 1000);
      const cookieAttrs = [
        `${APP_COOKIE_NAME}=${sessCookie}`,
        `Path=${cookiePath}`,
        `Max-Age=${maxAge}`,
        'HttpOnly',
        'SameSite=Lax',
        ...(isSecure ? ['Secure'] : []),
      ].join('; ');
      const dest = `${target.pathPrefix || ''}${sanitizeNextPath(verified.next)}`;
      res.writeHead(302, {
        'set-cookie': cookieAttrs,
        location: dest,
        'cache-control': 'no-store',
      });
      res.end();
      return;
    }

    // 2) Explicit logout endpoint: `/__nopear/logout`
    if (pathname === '/__nopear/logout') {
      const clearAttrs = [
        `${APP_COOKIE_NAME}=`,
        `Path=${cookiePath}`,
        'Max-Age=0',
        'HttpOnly',
        'SameSite=Lax',
        ...(isSecure ? ['Secure'] : []),
      ].join('; ');
      res.writeHead(302, {
        'set-cookie': clearAttrs,
        location: `${target.pathPrefix || ''}/`,
        'cache-control': 'no-store',
      });
      res.end();
      return;
    }

    // 3) Explicit login trigger (useful for `public` apps with optional Google sign-in): `/__nopear/login?next=...`
    if (pathname === '/__nopear/login') {
      const sp = new URLSearchParams(search);
      const nextPath = sanitizeNextPath(sp.get('next') ?? '/');
      res.writeHead(302, {
        location: this.loginStartUrl(target.spaceSlug, target.appSlug, nextPath),
        'cache-control': 'no-store',
      });
      res.end();
      return;
    }

    // 4) Read current visitor cookie if present
    let visitorEmail: string | null = null;
    const rawCookie = readCookie(req.headers.cookie, APP_COOKIE_NAME);
    if (rawCookie) {
      const parsed = this.verifyToken<{ appId: string; email: string; exp: number }>(
        'app-session-cookie',
        rawCookie,
        Date.now(),
      );
      if (parsed && parsed.appId === app.id && typeof parsed.email === 'string') {
        visitorEmail = normalizeEmail(parsed.email);
      }
    }

    const isOwner = visitorEmail !== null && visitorEmail === normalizeEmail(owner.email);

    // 5) Enforce 3-tier access control (`owner` / `restricted` / `public`)
    if (app.visibility !== 'public') {
      if (!visitorEmail) {
        const loginUrl = this.loginStartUrl(target.spaceSlug, target.appSlug, `${pathname}${search}`);
        if (pathname.startsWith('/api/') || pathname === '/__nopear/me') {
          sendJson(401, { error: { code: 'unauthorized', message: 'Google sign-in required', loginUrl } });
        } else {
          res.writeHead(302, { location: loginUrl, 'cache-control': 'no-store' });
          res.end();
        }
        return;
      }

      const permitted = await this.isEmailPermitted(app, owner, visitorEmail);
      if (!permitted) {
        const switchAccountUrl = this.loginStartUrl(target.spaceSlug, target.appSlug, `${pathname}${search}`);
        if (pathname.startsWith('/api/') || pathname === '/__nopear/me') {
          sendJson(403, { error: { code: 'forbidden', message: `Account ${visitorEmail} does not have access to this app` } });
        } else {
          sendHtml(
            403,
            '403 · 无访问权限',
            '无权访问此应用',
            `<p>当前登录账号 <strong>${escapeHtml(visitorEmail)}</strong> 不在「${escapeHtml(app.title)}」的授权名单中。</p><a class="btn" href="${escapeHtml(switchAccountUrl)}">切换 Google 账号重试</a>`,
          );
        }
        return;
      }
    }

    // 6) Built-in identity endpoint: `GET /__nopear/me`
    if (pathname === '/__nopear/me') {
      sendJson(200, {
        authenticated: visitorEmail !== null,
        user: visitorEmail ? { email: visitorEmail, isOwner } : null,
        app: {
          slug: app.slug,
          spaceSlug: target.spaceSlug,
          title: app.title,
          visibility: app.visibility,
        },
        loginUrl: `${target.pathPrefix || ''}/__nopear/login`,
        logoutUrl: `${target.pathPrefix || ''}/__nopear/logout`,
      });
      return;
    }

    if (!app.activeVersionId) {
      sendHtml(404, '尚未发布内容', app.title, '<p>该应用尚未上传任何发布版本。</p>');
      return;
    }

    const relDir = this.releaseDir(owner.id, app.id, app.activeVersionId);

    // 7) Dynamic `/api/*` Sandbox execution
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      const apiFile = join(relDir, 'api.cjs');
      if (!existsSync(apiFile)) {
        sendJson(404, { error: { code: 'no_api_handler', message: 'This app does not define an /api handler' } });
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const method = (req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        for await (const chunk of req) {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += b.byteLength;
          if (totalBytes > MAX_API_BODY_BYTES) {
            sendJson(413, { error: { code: 'too_large', message: 'Request body exceeds 10MB limit' } });
            return;
          }
          chunks.push(b);
        }
      }

      // Sanitize request headers: strip internal cookies & spoofable `x-nopear-*` headers before injecting real identity
      const forwardHeaders: [string, string][] = [];
      for (const [k, rawVal] of Object.entries(req.headers)) {
        const lk = k.toLowerCase();
        if (lk.startsWith('x-nopear-')) continue;
        if (lk === 'cookie') {
          const cleanedCookie = String(rawVal || '')
            .split(';')
            .filter((part) => !part.trim().startsWith(`${APP_COOKIE_NAME}=`))
            .join('; ')
            .trim();
          if (cleanedCookie) forwardHeaders.push(['cookie', cleanedCookie]);
          continue;
        }
        if (typeof rawVal === 'string') forwardHeaders.push([lk, rawVal]);
        else if (Array.isArray(rawVal)) forwardHeaders.push([lk, rawVal.join(', ')]);
      }
      if (visitorEmail) {
        forwardHeaders.push(['x-nopear-user-email', visitorEmail]);
        forwardHeaders.push(['x-nopear-user-owner', isOwner ? '1' : '0']);
      }

      const externalBase = this.appBaseUrl(target.spaceSlug, target.appSlug);
      const sandboxReqUrl = `${this.appsDomain ? externalBase : this.publicUrl}${pathname}${search}`;
      const compiledCjsCode = readFileSync(apiFile, 'utf8');
      const secrets = this.decryptSecrets(app.secretsEnc);
      const t0 = Date.now();

      const outcome = await runAppApiSandbox({
        compiledCjsCode,
        dbPath: this.dbPath(owner.id, app.id),
        request: {
          url: sandboxReqUrl,
          method,
          headers: forwardHeaders,
          body: chunks.length > 0 ? Buffer.concat(chunks) : null,
        },
        user: visitorEmail ? { email: visitorEmail, isOwner } : null,
        secrets,
        allowLoopbackForTests: this.allowLoopbackFetchForTests,
      });

      const durationMs = Date.now() - t0;
      for (const cLog of outcome.logs) {
        this.appendLog(owner.id, app.id, {
          level: cLog.level,
          ts: cLog.ts,
          method,
          path: pathname,
          userEmail: visitorEmail,
          message: cLog.message,
        });
      }
      this.appendLog(owner.id, app.id, {
        level: outcome.status >= 500 ? 'error' : outcome.status >= 400 ? 'warn' : 'info',
        method,
        path: pathname,
        status: outcome.status,
        durationMs,
        userEmail: visitorEmail,
        message: `${method} ${pathname} → ${outcome.status} (${durationMs}ms)${outcome.runtimeError ? ` · ${outcome.runtimeError}` : ''}`,
      });

      const outHeaders: Record<string, string | string[]> = {};
      for (const [hk, hv] of outcome.headers) {
        const lk = hk.toLowerCase();
        if (lk === 'transfer-encoding' || lk === 'content-length' || lk === 'connection') continue;
        const existingHeader = outHeaders[lk];
        if (existingHeader === undefined) outHeaders[lk] = hv;
        else if (Array.isArray(existingHeader)) existingHeader.push(hv);
        else outHeaders[lk] = [existingHeader, hv];
      }
      outHeaders['content-length'] = String(outcome.body.byteLength);
      res.writeHead(outcome.status, outHeaders);
      res.end(outcome.body);
      return;
    }

    // 8) Static Asset Serving + SPA `index.html` Fallback
    const pubDir = join(relDir, 'public');
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      sendHtml(400, '400 · Bad Request', '无效路径', '<p>URL 包含非法编码。</p>');
      return;
    }
    if (decodedPath.includes('\0')) {
      sendHtml(400, '400 · Bad Request', '无效路径', '<p>URL 包含非法字符。</p>');
      return;
    }

    const relCandidate = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    let targetFile = resolve(pubDir, relCandidate);
    if (!targetFile.startsWith(pubDir + sep) && targetFile !== pubDir) {
      sendHtml(403, '403 · Forbidden', '非法路径访问', '<p>禁止越界读取目录。</p>');
      return;
    }

    if (existsSync(targetFile) && statSync(targetFile).isDirectory()) {
      targetFile = join(targetFile, 'index.html');
    }

    // SPA fallback: extensionless routes fall back to root `index.html`
    if (!existsSync(targetFile) && !extname(decodedPath)) {
      const spaIndex = join(pubDir, 'index.html');
      if (existsSync(spaIndex)) targetFile = spaIndex;
    }

    if (!existsSync(targetFile) || !statSync(targetFile).isFile()) {
      sendHtml(404, '404 · 页面不存在', '404 Not Found', `<p>未找到静态资源 <code>${escapeHtml(pathname)}</code>。</p>`);
      return;
    }

    const st = statSync(targetFile);
    const ext = extname(targetFile).toLowerCase();
    const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
    const cacheControl = ext === '.html' ? 'no-cache' : 'public, max-age=300';

    res.writeHead(200, {
      'content-type': contentType,
      'content-length': String(st.size),
      'cache-control': cacheControl,
      'x-content-type-options': 'nosniff',
    });
    if ((req.method || 'GET').toUpperCase() === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(targetFile).pipe(res);
  }
}
