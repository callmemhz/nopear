import { build } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const macosDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(macosDir, '..');

await Promise.all([
  build({
    entryPoints: [resolve(macosDir, 'src/main.ts')],
    outfile: resolve(macosDir, 'dist/main.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    external: ['electron', 'sherpa-onnx-node'],
    define: {
      __NOPEAR_DEV_REPO_ROOT__: JSON.stringify(repoRoot),
    },
  }),
  build({
    entryPoints: [resolve(macosDir, 'src/preload.ts')],
    outfile: resolve(macosDir, 'dist/preload.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    external: ['electron'],
  }),
]);

console.log('==> Built Electron main & preload bundles (macos/dist/{main,preload}.cjs)');
