// Image normalization for everything that reaches the model: re-encode to WebP and cap the long
// side. Two reasons, and the second is the important one:
//  - WebP is smaller on the wire and in the session file than PNG;
//  - providers bill images by pixel area (~width×height/750 tokens for Claude), while pi's context estimate charges a
//    flat ~1200 tokens per image. A retina screenshot (2880×1800 → ~6900 tokens) is therefore mis-reported by ~5.7×,
//    and a session of screenshots can overflow the window while the reported usage still looks comfortable.
//    Shrinking to 1568px keeps the real cost close to the estimate instead of 6× above it.
import type { ImageContent } from '@earendil-works/pi-ai';

/** Anthropic's own long-side cap for vision input; above it the provider downscales anyway (so it is wasted bytes). */
export const IMAGE_MAX_SIDE = 1568;
/** WebP quality. Screenshots/UI stay legible; photographic content is far smaller than PNG. */
export const WEBP_QUALITY = 82;
const DEFAULTS = { maxSide: IMAGE_MAX_SIDE };

type Sharp = typeof import('sharp');
let sharpPromise: Promise<Sharp | null> | null = null;
/**
 * sharp (libvips) is the encoder. Photon was used before, but its `get_bytes_webp` only writes *lossless* WebP and
 * ignores quality — a 1568×896 screenshot came out at ~2.1 MB instead of ~280 KB, and a few of them pushed requests
 * past the provider's byte limit. Loaded once per process and `null` when the native binary is unavailable — callers
 * then pass images through untouched.
 */
function sharp(): Promise<Sharp | null> {
  if (!sharpPromise) sharpPromise = import('sharp').then((m) => m.default, () => null);
  return sharpPromise;
}

export interface NormalizeOptions {
  /** Long-side cap; ≤0 disables resizing (still converts to WebP). */
  maxSide?: number;
}

/** Walks the RIFF chunks: lossy WebP has a `VP8 ` image chunk, lossless a `VP8L` one (both may follow a `VP8X` header). */
function isLossyWebp(b: Buffer): boolean {
  for (let off = 12; off + 8 <= b.length; off += 8 + b.readUInt32LE(off + 4) + (b.readUInt32LE(off + 4) & 1)) {
    const tag = b.toString('latin1', off, off + 4);
    if (tag === 'VP8 ') return true;
    if (tag === 'VP8L') return false;
  }
  return false;
}

/**
 * Convert one base64 image to lossy WebP with the long side capped. Returns `null` when nothing should change — GIF
 * (converting would flatten the animation), a lossy WebP already within the cap, or an image the backend cannot
 * decode. Every other format is always converted, so the model only ever sees WebP (or GIF).
 */
export async function toWebp(dataBase64: string, mediaType: string, opts: NormalizeOptions = {}): Promise<{ data: string; mimeType: string } | null> {
  const mime = mediaType.split(';')[0]!.trim().toLowerCase();
  if (mime === 'image/gif') return null; // keep animation
  const maxSide = opts.maxSide ?? DEFAULTS.maxSide;
  const s = await sharp();
  if (!s) return null;
  try {
    const input = Buffer.from(dataBase64, 'base64');
    if (mime === 'image/webp' && isLossyWebp(input)) {
      const { width = 0, height = 0 } = await s(input).metadata();
      if (maxSide <= 0 || Math.max(width, height) <= maxSide) return null; // already what we want; re-encoding only adds loss
    }
    let img = s(input, { failOn: 'none' }).rotate(); // rotate() bakes EXIF orientation in before it is stripped
    if (maxSide > 0) img = img.resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true });
    const bytes = await img.webp({ quality: WEBP_QUALITY }).toBuffer();
    if (!bytes.length) return null;
    return { data: bytes.toString('base64'), mimeType: 'image/webp' };
  } catch {
    return null; // undecodable (e.g. a .heic renamed to .png): pass the original through
  }
}

/** Normalize image blocks of one tool result / user message; non-image blocks pass through unchanged. */
export async function normalizeImageBlocks<T extends { type: string; data?: string; mimeType?: string }>(
  blocks: readonly T[], opts: NormalizeOptions = {},
): Promise<T[]> {
  let changed = false;
  const out: T[] = [];
  for (const b of blocks) {
    if (b.type !== 'image' || typeof b.data !== 'string' || typeof b.mimeType !== 'string') { out.push(b); continue; }
    const conv = await toWebp(b.data, b.mimeType, opts);
    if (!conv) { out.push(b); continue; }
    changed = true;
    out.push({ ...b, data: conv.data, mimeType: conv.mimeType });
  }
  return changed ? out : (blocks as T[]);
}

/** Convenience for pi `ImageContent[]`. */
export async function normalizeImages(images: ImageContent[], opts: NormalizeOptions = {}): Promise<ImageContent[]> {
  return normalizeImageBlocks(images, opts);
}
