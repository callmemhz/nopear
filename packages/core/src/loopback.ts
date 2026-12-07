export interface LoopbackTarget {
  protocol: 'http' | 'https';
  host: string;
  port: number;
  /** Path + search + hash, always starting with '/'. */
  path: string;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1']);

/**
 * Parse a loopback URL such as `http://localhost:5173/app?a=1#top` or `http://127.0.0.1:3000`.
 * Returns null for non-HTTP(S) URLs, non-loopback hosts, or invalid ports.
 */
export function parseLoopbackUrl(raw: string | undefined | null): LoopbackTarget | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  const proto = u.protocol === 'https:' ? 'https' : u.protocol === 'http:' ? 'http' : null;
  if (!proto) return null;
  const host = u.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) return null;
  const port = u.port ? Number(u.port) : (proto === 'https' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const path = `${u.pathname || '/'}${u.search}${u.hash}`;
  return { protocol: proto, host, port, path };
}
