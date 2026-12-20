import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const extDir = resolve(__dirname, '..');
const repoRoot = resolve(extDir, '..');
const webDir = resolve(repoRoot, 'web');
const distDir = resolve(extDir, 'dist');
const distWebDir = resolve(distDir, 'web');
const distIconsDir = resolve(distDir, 'icons');
const buildDir = resolve(extDir, 'build');

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distWebDir, { recursive: true });
mkdirSync(distIconsDir, { recursive: true });
mkdirSync(buildDir, { recursive: true });

console.log('[ext:build] 1/4 Building @nopear/web for Chrome Side Panel...');
const viteBin = resolve(repoRoot, 'node_modules/.bin/vite');
execFileSync(viteBin, ['build', '--outDir', distWebDir, '--emptyOutDir'], {
  cwd: webDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    NOPEAR_BUILD_TARGET: 'extension',
  },
});

console.log('[ext:build] 2/4 Bundling MV3 background service worker...');
await esbuild({
  entryPoints: [resolve(extDir, 'src/background.ts')],
  outfile: resolve(distDir, 'background.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome120'],
  sourcemap: false,
  logLevel: 'info',
});

console.log('[ext:build] 3/4 Generating extension PNG icons (16/32/48/128)...');
const masterIcon = resolve(webDir, 'public/apple-touch-icon.png');
const fallback32 = resolve(webDir, 'public/favicon-32.png');

for (const size of [16, 32, 48, 128]) {
  const outIcon = resolve(distIconsDir, `icon-${size}.png`);
  if (process.platform === 'darwin' && existsSync('/usr/bin/sips')) {
    execFileSync('/usr/bin/sips', ['-z', String(size), String(size), masterIcon, '--out', outIcon], {
      stdio: 'ignore',
    });
  } else {
    copyFileSync(size <= 32 && existsSync(fallback32) ? fallback32 : masterIcon, outIcon);
  }
}

console.log('[ext:build] 4/4 Writing manifest.json & zip bundle...');
copyFileSync(resolve(extDir, 'manifest.json'), resolve(distDir, 'manifest.json'));

const zipPath = resolve(buildDir, 'nopear-chrome-extension.zip');
rmSync(zipPath, { force: true });
if (process.platform === 'darwin' && existsSync('/usr/bin/ditto')) {
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', distDir, zipPath], { stdio: 'ignore' });
}

console.log(`[ext:build] Ready! Load unpacked extension in chrome://extensions from:\n  ${distDir}`);
