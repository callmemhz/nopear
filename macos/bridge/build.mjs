import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const outFile = resolve(here, '../Sources/NoPearCoreMac/Resources/nopear-core-jsc.js');
mkdirSync(dirname(outFile), { recursive: true });

await build({
  entryPoints: [resolve(here, 'index.ts')],
  outfile: outFile,
  bundle: true,
  format: 'iife',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  target: ['es2022'],
  sourcemap: false,
  minify: false,
  logLevel: 'info',
});
