import { describe, expect, it } from 'vitest';
import { parseLoopbackUrl } from './loopback';

describe('parseLoopbackUrl', () => {
  it('parses localhost, 127.0.0.1, 0.0.0.0 and IPv6 loopback URLs', () => {
    expect(parseLoopbackUrl('http://localhost:5173')).toEqual({
      protocol: 'http', host: 'localhost', port: 5173, path: '/',
    });
    expect(parseLoopbackUrl('http://127.0.0.1:3000/dashboard?tab=1#top')).toEqual({
      protocol: 'http', host: '127.0.0.1', port: 3000, path: '/dashboard?tab=1#top',
    });
    expect(parseLoopbackUrl('http://0.0.0.0:8080/api/health')).toEqual({
      protocol: 'http', host: '0.0.0.0', port: 8080, path: '/api/health',
    });
    expect(parseLoopbackUrl('http://[::1]:4000/')).toEqual({
      protocol: 'http', host: '[::1]', port: 4000, path: '/',
    });
    expect(parseLoopbackUrl('https://localhost:8443/app')).toEqual({
      protocol: 'https', host: 'localhost', port: 8443, path: '/app',
    });
    expect(parseLoopbackUrl('http://localhost/foo')).toEqual({
      protocol: 'http', host: 'localhost', port: 80, path: '/foo',
    });
  });

  it('rejects non-loopback hosts, non-http schemes, and invalid inputs', () => {
    expect(parseLoopbackUrl('https://nopear.dev')).toBeNull();
    expect(parseLoopbackUrl('https://localhost.evil.com:3000')).toBeNull();
    expect(parseLoopbackUrl('ws://localhost:5173')).toBeNull();
    expect(parseLoopbackUrl('ftp://127.0.0.1:21')).toBeNull();
    expect(parseLoopbackUrl('localhost:3000')).toBeNull();
    expect(parseLoopbackUrl('')).toBeNull();
    expect(parseLoopbackUrl(null)).toBeNull();
    expect(parseLoopbackUrl(undefined)).toBeNull();
  });
});
