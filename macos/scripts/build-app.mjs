import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const macosDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(macosDir, '..');
const require = createRequire(import.meta.url);

console.log('==> [1/4] Building @nopear/web production bundle...');
execFileSync('npm', ['run', 'build', '-w', '@nopear/web'], { cwd: repoRoot, stdio: 'inherit' });

console.log('==> [2/4] Bundling Electron main & preload...');
execFileSync('node', [resolve(macosDir, 'scripts/build-main.mjs')], { cwd: macosDir, stdio: 'inherit' });

console.log('==> [3/4] Assembling NoPear.app from Electron.app...');
const electronBinPath = require('electron');
// electronBinPath = `.../Electron.app/Contents/MacOS/Electron`
const electronAppDir = resolve(electronBinPath, '..', '..', '..');
const outBuildDir = resolve(macosDir, 'build');
const outAppDir = join(outBuildDir, 'NoPear.app');

rmSync(outAppDir, { recursive: true, force: true });
mkdirSync(outBuildDir, { recursive: true });
// Use `ditto` on macOS so `.framework/Versions/Current` symlinks inside Electron Framework stay intact!
execFileSync('ditto', [electronAppDir, outAppDir]);

const resourcesDir = join(outAppDir, 'Contents', 'Resources');
const appPayloadDir = join(resourcesDir, 'app');
rmSync(join(resourcesDir, 'default_app.asar'), { force: true });
mkdirSync(appPayloadDir, { recursive: true });

writeFileSync(
  join(appPayloadDir, 'package.json'),
  JSON.stringify(
    {
      name: 'nopear-desktop',
      productName: 'NoPear',
      version: '3.2.0',
      main: 'dist/main.cjs',
    },
    null,
    2,
  ),
);
cpSync(resolve(macosDir, 'dist'), join(appPayloadDir, 'dist'), { recursive: true });
cpSync(resolve(repoRoot, 'web/dist'), join(appPayloadDir, 'web-dist'), { recursive: true });

// Bundle prebuilt sherpa-onnx-node native addon so offline SenseVoice Small ASR works inside standalone NoPear.app
const appNodeModulesDir = join(appPayloadDir, 'node_modules');
mkdirSync(appNodeModulesDir, { recursive: true });
for (const pkgName of ['sherpa-onnx-node', `sherpa-onnx-darwin-${process.arch}`]) {
  const srcPkg = resolve(repoRoot, 'node_modules', pkgName);
  if (existsSync(srcPkg)) {
    cpSync(srcPkg, join(appNodeModulesDir, pkgName), { recursive: true });
  }
}

// Generate macOS AppIcon.icns from mobile/assets/icon.png
const srcIcon = resolve(repoRoot, 'mobile/assets/icon.png');
if (existsSync(srcIcon)) {
  const iconTmp = mkdtempSync(join(tmpdir(), 'nopear-icns-'));
  const iconset = join(iconTmp, 'AppIcon.iconset');
  mkdirSync(iconset, { recursive: true });
  const sizes = [
    [16, 'icon_16x16.png'],
    [32, 'icon_16x16@2x.png'],
    [32, 'icon_32x32.png'],
    [64, 'icon_32x32@2x.png'],
    [128, 'icon_128x128.png'],
    [256, 'icon_128x128@2x.png'],
    [256, 'icon_256x256.png'],
    [512, 'icon_256x256@2x.png'],
    [512, 'icon_512x512.png'],
    [1024, 'icon_512x512@2x.png'],
  ];
  for (const [px, name] of sizes) {
    execFileSync('sips', ['-z', String(px), String(px), srcIcon, '--out', join(iconset, String(name))], {
      stdio: 'ignore',
    });
  }
  const icnsOut = join(resourcesDir, 'AppIcon.icns');
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', icnsOut]);
  cpSync(icnsOut, join(resourcesDir, 'electron.icns'));
  rmSync(iconTmp, { recursive: true, force: true });
}

// Patch Info.plist metadata & register `nopear://` custom URL scheme
const plist = join(outAppDir, 'Contents', 'Info.plist');
const buddy = (cmd) => {
  try {
    execFileSync('/usr/libexec/PlistBuddy', ['-c', cmd, plist], { stdio: 'ignore' });
  } catch {
    // Key may already exist or not exist
  }
};
buddy('Set :CFBundleDisplayName NoPear');
buddy('Set :CFBundleName NoPear');
buddy('Set :CFBundleIdentifier com.nopear.macos');
buddy('Set :CFBundleShortVersionString 3.2.0');
buddy('Set :CFBundleVersion 320');
buddy('Set :CFBundleIconFile AppIcon.icns');
buddy('Delete :CFBundleURLTypes');
buddy('Add :CFBundleURLTypes array');
buddy('Add :CFBundleURLTypes:0 dict');
buddy('Add :CFBundleURLTypes:0:CFBundleTypeRole string Editor');
buddy('Add :CFBundleURLTypes:0:CFBundleURLName string com.nopear.macos.deeplink');
buddy('Add :CFBundleURLTypes:0:CFBundleURLSchemes array');
buddy('Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string nopear');
buddy('Delete :NSMicrophoneUsageDescription');
buddy('Add :NSMicrophoneUsageDescription string NoPear 需要访问麦克风以使用本地 SenseVoice 语音输入。');

console.log('==> [4/4] Ad-hoc code signing NoPear.app...');
execFileSync('codesign', ['--force', '--deep', '--sign', '-', outAppDir], { stdio: 'inherit' });
console.log(`==> Built Electron app at ${outAppDir}`);
