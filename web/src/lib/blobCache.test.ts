import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { engine } from '../engine';
import { BLOB_CACHE_MAX_BYTES, BLOB_CACHE_MAX_ENTRIES, acquireBlobImage, clearBlobCache, peekBlobImage } from './blobCache';

const png = (n = 3) => ({ mediaType: 'image/png', bytes: new Uint8Array(n) });

describe('blobCache', () => {
  let rpc: ReturnType<typeof vi.fn>;
  let created = 0;
  const revoke = vi.fn();
  const orig = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
  beforeEach(() => {
    created = 0;
    revoke.mockReset();
    Object.assign(URL, { createObjectURL: () => `blob:${++created}`, revokeObjectURL: revoke });
    rpc = vi.spyOn(engine, 'rpc').mockImplementation(async () => png() as never) as never;
  });
  afterEach(() => {
    clearBlobCache();
    Object.assign(URL, orig);
    vi.restoreAllMocks();
  });

  it('fetches a blob once; later and concurrent requests reuse it', async () => {
    const a = acquireBlobImage('w1', 'h1', 'image/png');
    const b = acquireBlobImage('w1', 'h1', 'image/png');
    expect(await a.promise).toBe('blob:1');
    expect(await b.promise).toBe('blob:1');
    a.release(); b.release();
    expect(peekBlobImage('w1', 'h1', 'image/png')).toBe('blob:1');
    const c = acquireBlobImage('w1', 'h1', 'image/png');
    expect(await c.promise).toBe('blob:1');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();
  });

  it('keys by worker as well as hash', async () => {
    await acquireBlobImage('w1', 'h1', 'image/png').promise;
    await acquireBlobImage('w2', 'h1', 'image/png').promise;
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('non-image bytes resolve null (cached), and nothing is made into an object URL', async () => {
    rpc.mockResolvedValue({ mediaType: 'text/html', bytes: new Uint8Array(3) } as never);
    expect(await acquireBlobImage('w1', 'h1', 'image/png').promise).toBeNull();
    expect(peekBlobImage('w1', 'h1', 'image/png')).toBeNull();
    expect(created).toBe(0);
  });

  it('a failed fetch is not cached, so the next request retries', async () => {
    rpc.mockRejectedValueOnce(new Error('offline'));
    await expect(acquireBlobImage('w1', 'h1', 'image/png').promise).rejects.toThrow('offline');
    expect(peekBlobImage('w1', 'h1', 'image/png')).toBeUndefined();
    expect(await acquireBlobImage('w1', 'h1', 'image/png').promise).toBe('blob:1');
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('over budget, evicts the oldest unused entries (revoking their URL) but never ones in use', async () => {
    const big = Math.ceil(BLOB_CACHE_MAX_BYTES / 2) + 1;
    rpc.mockImplementation(async () => png(big) as never);
    const inUse = acquireBlobImage('w1', 'a', 'image/png');
    await inUse.promise; // blob:1, held
    const b = acquireBlobImage('w1', 'b', 'image/png');
    await b.promise; // blob:2
    b.release();
    await acquireBlobImage('w1', 'c', 'image/png').promise; // blob:3 → over budget: b goes, a is in use
    expect(peekBlobImage('w1', 'a', 'image/png')).toBe('blob:1');
    expect(peekBlobImage('w1', 'b', 'image/png')).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith('blob:2');
    expect(revoke).not.toHaveBeenCalledWith('blob:1');
    inUse.release(); // now a (oldest, unused) is evictable
    expect(peekBlobImage('w1', 'a', 'image/png')).toBeUndefined();
    expect(revoke).toHaveBeenCalledWith('blob:1');
  });

  it('caps the number of unused entries', async () => {
    for (let i = 0; i <= BLOB_CACHE_MAX_ENTRIES; i++) {
      const h = acquireBlobImage('w1', `h${i}`, 'image/png');
      await h.promise;
      h.release();
    }
    expect(peekBlobImage('w1', 'h0', 'image/png')).toBeUndefined();
    expect(peekBlobImage('w1', `h${BLOB_CACHE_MAX_ENTRIES}`, 'image/png')).toBeDefined();
  });
});
