import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type ParsedDeepLink =
  | { kind: 'auth'; token: string }
  | { kind: 'auth-error'; error: 'not_allowed' | 'access_pending' | string }
  | { kind: 'claim'; workerId: string; token: string }
  | { kind: 'session'; workerId: string; sessionId: string };

export function parseNoPearDeepLink(rawUrl: string): ParsedDeepLink | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== 'nopear:') return null;

  const target = (u.hostname || u.pathname.replace(/^\/+/, '')).toLowerCase();

  if (target === 'auth' || u.pathname.toLowerCase().includes('/auth')) {
    const hashParams = new URLSearchParams(u.hash.replace(/^#/, ''));
    const token = hashParams.get('token') ?? u.searchParams.get('token');
    if (token && token.trim()) {
      return { kind: 'auth', token: token.trim() };
    }
    const err = hashParams.get('error') ?? u.searchParams.get('error');
    if (err) {
      return { kind: 'auth-error', error: err };
    }
    return null;
  }

  if (target === 'claim' || u.pathname.toLowerCase().endsWith('/claim')) {
    const w = (u.searchParams.get('w') ?? '').trim();
    const t = (u.searchParams.get('t') ?? '').trim();
    if (w && t) {
      return { kind: 'claim', workerId: w, token: t };
    }
  }

  if (target === 's') {
    const parts = u.pathname.replace(/^\/+/, '').split('/').filter(Boolean);
    const workerId = decodeURIComponent(parts[0] ?? '').trim();
    const sessionId = decodeURIComponent(parts[1] ?? '').trim();
    if (workerId && sessionId) {
      return { kind: 'session', workerId, sessionId };
    }
  }

  return null;
}

export interface BootstrapSeed {
  defaultSaasUrl: string;
  migratedStorage: Record<string, string>;
}

function readJsonRecord(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Reads any pre-existing credentials/preferences from the previous native macOS app
 * (`~/Library/Application Support/NoPear/{kv.json,credentials.json}`) and `~/.nopear/identity.json`
 * so the user's SaaS URL, login token, and X25519 E2EE keypair carry over seamlessly on first launch.
 */
export function readBootstrapSeed(opts?: {
  appSupportDir?: string;
  nopearHomeDir?: string;
}): BootstrapSeed {
  const home = homedir();
  const appSupportDir = opts?.appSupportDir ?? join(home, 'Library', 'Application Support', 'NoPear');
  const nopearHomeDir = opts?.nopearHomeDir ?? join(home, '.nopear');

  const plain = readJsonRecord(join(appSupportDir, 'kv.json'));
  const secure = readJsonRecord(join(appSupportDir, 'credentials.json'));
  const migratedStorage: Record<string, string> = {};

  for (const [k, v] of Object.entries(plain)) {
    migratedStorage[k] = v;
  }
  // In web/src/platform.ts, `secureStorage` uses `localKV('nopear.secure.')`!
  for (const [k, v] of Object.entries(secure)) {
    const targetKey = k.startsWith('nopear.secure.') ? k : `nopear.secure.${k}`;
    migratedStorage[targetKey] = v;
  }

  let identitySaasUrl = '';
  const idPath = join(nopearHomeDir, 'identity.json');
  if (existsSync(idPath)) {
    try {
      const idObj = JSON.parse(readFileSync(idPath, 'utf8')) as { saasUrl?: unknown };
      if (typeof idObj.saasUrl === 'string' && /^https?:\/\//i.test(idObj.saasUrl)) {
        identitySaasUrl = idObj.saasUrl.replace(/\/+$/, '');
      }
    } catch {
      // Ignore malformed identity.json
    }
  }

  const defaultSaasUrl =
    (plain['nopear.saasUrl'] && /^https?:\/\//i.test(plain['nopear.saasUrl'])
      ? plain['nopear.saasUrl'].replace(/\/+$/, '')
      : '') ||
    identitySaasUrl ||
    'https://nopear.dev';

  if (!migratedStorage['nopear.saasUrl']) {
    migratedStorage['nopear.saasUrl'] = defaultSaasUrl;
  }

  return { defaultSaasUrl, migratedStorage };
}
