// Shared NoPear Hosted Apps derivation & validation helpers (used across Web, macOS, Chrome Extension, and Mobile).
import type { AppVisibility, HostedApp } from '@nopear/protocol';

export const APP_VISIBILITY_LABEL: Record<AppVisibility, string> = {
  owner: '仅自己可见',
  restricted: '指定成员 / 邮箱',
  public: '公开访问',
};

export const APP_VISIBILITY_SHORT: Record<AppVisibility, string> = {
  owner: '仅自己',
  restricted: '指定成员',
  public: '公开',
};

export const APP_VISIBILITY_HINT: Record<AppVisibility, string> = {
  owner: '仅你的账号通过 Google 登录后可访问',
  restricted: '仅勾选的团队白名单成员或以下指定 Google 邮箱登录后可访问（外部访客不会获得工作台或机器权限）',
  public: '任何人打开链接即可直接访问（小程序仍可通过 /__nopear/me 识别主动登录的访客身份）',
};

const RESERVED_SPACE_SLUGS = new Set(['www', 'api', 'auth', 'admin', 'app', 'apps', 'mail', 'static', 'cdn', 'mcp']);

export function isValidSpaceSlug(raw: string): boolean {
  const clean = raw.trim().toLowerCase();
  return /^[a-z0-9]{2,20}$/.test(clean) && !RESERVED_SPACE_SLUGS.has(clean);
}

export function sortHostedApps(apps: Record<string, HostedApp>): HostedApp[] {
  return Object.values(apps).sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
    return a.slug.localeCompare(b.slug);
  });
}

export function parseAllowedEmailsInput(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(/[\s,;]+/)) {
    const clean = part.trim().toLowerCase();
    if (!clean) continue;
    seen.add(clean);
  }
  return [...seen];
}

export function formatAllowedEmailsInput(emails: readonly string[]): string {
  return emails.join(', ');
}

export function deriveAppsBaseDomain(saasUrl: string): string | null {
  try {
    const host = new URL(saasUrl).hostname.toLowerCase();
    if (!host || host === 'localhost' || host.includes(':') || /^\d+(?:\.\d+){3}$/.test(host)) return null;
    const parts = host.split('.').filter(Boolean);
    if (parts.length < 2) return null;
    return parts.length === 2 ? host : parts.slice(-2).join('.');
  } catch {
    return null;
  }
}

export function formatSpaceDomainPattern(saasUrl: string, spaceSlug?: string): string {
  const sp = spaceSlug?.trim() || 'yourspace';
  const baseDomain = deriveAppsBaseDomain(saasUrl);
  if (baseDomain) {
    const scheme = saasUrl.startsWith('https://') ? 'https' : 'http';
    return `${scheme}://<app>-${sp}.${baseDomain}`;
  }
  return `${saasUrl.replace(/\/+$/, '')}/_app/${sp}/<app>/`;
}
