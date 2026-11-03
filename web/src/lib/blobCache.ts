// In-memory cache of image blobs fetched over the E2E `blobs.get` RPC, as object URLs.
// Blobs are content-addressed (sha256), so an entry never goes stale: re-opening a session or a background task's
// transcript reuses the bytes instead of pulling them through the relay again. Concurrent requests share one fetch.
// Bounded: entries no component is showing are evicted oldest-first (and their object URL revoked) once over budget.
import { engine } from '../engine';
import { previewableType } from '../components/blobPolicy';

/** Bytes kept for images no component currently shows. Images in use are never evicted. */
export const BLOB_CACHE_MAX_BYTES = 96 * 1024 * 1024;
export const BLOB_CACHE_MAX_ENTRIES = 300;

interface Entry {
  promise: Promise<string | null>;
  /** undefined while loading; null = bytes are not a previewable image. */
  url: string | null | undefined;
  size: number;
  refs: number;
}

const entries = new Map<string, Entry>();
let total = 0;

const keyOf = (workerId: string, hash: string, mediaType: string) => `${workerId}\n${hash}\n${mediaType}`;

function trim() {
  for (const [key, e] of entries) {
    if (total <= BLOB_CACHE_MAX_BYTES && entries.size <= BLOB_CACHE_MAX_ENTRIES) return;
    if (e.refs > 0 || e.url === undefined) continue; // in use, or still loading
    entries.delete(key);
    total -= e.size;
    if (e.url) URL.revokeObjectURL(e.url);
  }
}

/** The cached object URL if already loaded (null = not previewable), undefined when it still has to be fetched. */
export function peekBlobImage(workerId: string, hash: string, mediaType: string): string | null | undefined {
  return entries.get(keyOf(workerId, hash, mediaType))?.url;
}

/**
 * Get (fetching at most once) the object URL for an image blob; resolves null when the bytes must not be rendered.
 * Call `release` when the image is no longer shown so the entry becomes evictable. Failed fetches are not cached.
 */
export function acquireBlobImage(workerId: string, hash: string, mediaType: string): { promise: Promise<string | null>; release: () => void } {
  const key = keyOf(workerId, hash, mediaType);
  let e = entries.get(key);
  if (e) {
    entries.delete(key); // move to the newest end (LRU order)
    entries.set(key, e);
  } else {
    const entry: Entry = { url: undefined, size: 0, refs: 0, promise: null as never };
    entry.promise = engine.rpc(workerId, 'blobs.get', { hash }).then((r) => {
      const type = previewableType(r.mediaType, mediaType);
      const url = type ? URL.createObjectURL(new Blob([r.bytes as BlobPart], { type })) : null;
      entry.url = url;
      if (entries.get(key) === entry) {
        entry.size = url ? r.bytes.byteLength : 0;
        total += entry.size;
        trim();
      }
      return url;
    }, (err: unknown) => {
      if (entries.get(key) === entry) entries.delete(key);
      throw err;
    });
    entries.set(key, entry);
    e = entry;
  }
  const held = e;
  held.refs++;
  let released = false;
  return {
    promise: held.promise,
    release: () => {
      if (released) return;
      released = true;
      held.refs--;
      trim();
    },
  };
}

/** Test hook: drop everything (revoking object URLs). */
export function clearBlobCache() {
  for (const e of entries.values()) if (e.url) URL.revokeObjectURL(e.url);
  entries.clear();
  total = 0;
}
