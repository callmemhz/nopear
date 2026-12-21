import { describe, expect, it } from 'vitest';
import type { HostedApp } from '@nopear/protocol';
import {
  deriveAppsBaseDomain,
  formatAllowedEmailsInput,
  formatSpaceDomainPattern,
  isValidSpaceSlug,
  parseAllowedEmailsInput,
  sortHostedApps,
} from './apps';

describe('Hosted Apps shared helpers (@nopear/core)', () => {
  it('validates spaceSlug rules (2-20 lowercase alphanumeric, no hyphens, non-reserved)', () => {
    expect(isValidSpaceSlug('zhaohe')).toBe(true);
    expect(isValidSpaceSlug('team01')).toBe(true);
    expect(isValidSpaceSlug('a')).toBe(false);
    expect(isValidSpaceSlug('bad-dash')).toBe(false);
    expect(isValidSpaceSlug('admin')).toBe(false);
  });

  it('parses and formats allowedEmails inputs cleanly', () => {
    const parsed = parseAllowedEmailsInput(' Alice@gmail.com, bob@company.com;\ncarol@x.dev  alice@gmail.com ');
    expect(parsed).toEqual(['alice@gmail.com', 'bob@company.com', 'carol@x.dev']);
    expect(formatAllowedEmailsInput(parsed)).toBe('alice@gmail.com, bob@company.com, carol@x.dev');
  });

  it('derives wildcard domain pattern vs localhost fallback URL pattern', () => {
    expect(deriveAppsBaseDomain('https://nopear.dev')).toBe('nopear.dev');
    expect(deriveAppsBaseDomain('http://localhost:8790')).toBeNull();
    expect(formatSpaceDomainPattern('https://nopear.dev', 'zhaohe')).toBe('https://<app>-zhaohe.nopear.dev');
    expect(formatSpaceDomainPattern('http://localhost:8790', 'zhaohe')).toBe('http://localhost:8790/_app/zhaohe/<app>/');
  });

  it('sorts hosted apps by updatedAt descending', () => {
    const mk = (id: string, slug: string, updatedAt: string): HostedApp => ({
      id,
      slug,
      spaceSlug: 'zhaohe',
      title: slug,
      description: '',
      url: `https://${slug}-zhaohe.nopear.dev`,
      visibility: 'owner',
      allowWorkspaceMembers: false,
      allowedEmails: [],
      secretKeys: [],
      enabled: true,
      activeVersionId: 'v1',
      hasApi: false,
      releases: [],
      storageBytes: 100,
      dbBytes: 0,
      createdAt: updatedAt,
      updatedAt,
    });
    const sorted = sortHostedApps({
      a1: mk('a1', 'alpha', '2026-12-20T10:00:00Z'),
      a2: mk('a2', 'beta', '2026-12-21T10:00:00Z'),
    });
    expect(sorted.map((x) => x.slug)).toEqual(['beta', 'alpha']);
  });
});
