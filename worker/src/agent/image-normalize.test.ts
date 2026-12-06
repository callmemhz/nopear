import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { normalizeImageBlocks, toWebp } from './image-normalize';

/** A smooth illustration-like picture: lossless WebP stays large on it, lossy shrinks it several times. */
async function picture(w: number, h: number, format: 'png' | 'jpeg' | 'webp', lossless = false): Promise<string> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs><radialGradient id="g"><stop offset="0" stop-color="#fc6"/><stop offset="1" stop-color="#36a"/></radialGradient></defs>
    <rect width="100%" height="100%" fill="url(#g)"/>
    <circle cx="${w / 3}" cy="${h / 2}" r="${h / 3}" fill="#e44" fill-opacity="0.6"/></svg>`;
  const img = sharp(Buffer.from(svg));
  const out = format === 'webp' ? img.webp({ lossless }) : format === 'jpeg' ? img.jpeg({ quality: 95 }) : img.png();
  return (await out.toBuffer()).toString('base64');
}

/** Lossy WebP carries a `VP8 ` chunk (behind a `VP8X` header when there is alpha); lossless carries `VP8L`. */
const isLossyWebp = (b64: string) => { const s = Buffer.from(b64, 'base64').toString('latin1'); return s.includes('VP8 ') && !s.includes('VP8L'); };

test('PNG becomes lossy WebP with the long side capped', async () => {
  const r = await toWebp(await picture(2400, 900, 'png'), 'image/png');
  assert.equal(r?.mimeType, 'image/webp');
  assert.ok(isLossyWebp(r!.data));
  const meta = await sharp(Buffer.from(r!.data, 'base64')).metadata();
  assert.deepEqual([meta.width, meta.height], [1568, 588]);
});

test('JPEG within bounds is still converted to WebP', async () => {
  const r = await toWebp(await picture(600, 400, 'jpeg'), 'image/jpeg');
  assert.equal(r?.mimeType, 'image/webp');
});

test('lossless WebP is re-encoded lossy; a small lossy WebP is left alone', async () => {
  const lossless = await picture(800, 600, 'webp', true);
  const r = await toWebp(lossless, 'image/webp');
  assert.ok(r && isLossyWebp(r.data) && r.data.length < lossless.length);
  assert.equal(await toWebp(r.data, 'image/webp'), null);
});

test('GIF and undecodable data pass through', async () => {
  assert.equal(await toWebp('R0lGODlhAQABAAAAACw=', 'image/gif'), null);
  assert.equal(await toWebp(Buffer.from('not an image').toString('base64'), 'image/png'), null);
  const blocks = [{ type: 'text', text: 'x' }];
  assert.equal(await normalizeImageBlocks(blocks), blocks);
});
