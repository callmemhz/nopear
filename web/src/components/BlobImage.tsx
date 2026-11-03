import { useEffect, useState } from 'react';
import { acquireBlobImage, peekBlobImage } from '../lib/blobCache';
import { ViewableImage } from './ImageViewer';

// Images are E2E: fetch bytes via the encrypted blobs.get RPC and show them as an object URL.
// Cached per (worker, hash) in memory, so reopening a session / task transcript doesn't pull them again.
export function BlobImage({ workerId, hash, mediaType }: { workerId: string; hash: string; mediaType: string }) {
  const cached = peekBlobImage(workerId, hash, mediaType);
  const [url, setUrl] = useState<string | null>(cached ?? null);
  const [err, setErr] = useState(false);
  const [unsupported, setUnsupported] = useState(cached === null);
  useEffect(() => {
    let alive = true;
    const now = peekBlobImage(workerId, hash, mediaType);
    setUrl(now ?? null);
    setUnsupported(now === null);
    setErr(false);
    const { promise, release } = acquireBlobImage(workerId, hash, mediaType);
    promise.then((u) => {
      if (!alive) return;
      if (u) { setUrl(u); setUnsupported(false); } else setUnsupported(true); // never render or link non-image bytes
    }, () => alive && setErr(true));
    return () => { alive = false; release(); };
  }, [workerId, hash, mediaType]);
  if (unsupported) return <div className="muted rounded border border-dashed p-3 text-xs panel">附件（不支持预览）</div>;
  if (err) return <div className="muted rounded border border-dashed p-3 text-xs panel">图片加载失败</div>;
  if (!url) return <div className="h-32 w-48 animate-pulse rounded-md bg-zinc-100 dark:bg-zinc-800" />;
  // Click opens the in-page lightbox (which keeps an 「在新标签页打开」 link to this object URL).
  return <ViewableImage src={url} className="max-h-80 max-w-full rounded-md border panel" />;
}
