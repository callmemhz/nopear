#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MACOS_DIR="$ROOT_DIR/macos"
CONFIG="${1:-release}"
if [[ "$CONFIG" == "--debug" ]]; then
  CONFIG="debug"
fi

echo "==> [1/4] Building @nopear/core JavaScriptCore bundle..."
cd "$ROOT_DIR"
npx tsc -p macos/bridge/tsconfig.json
node macos/bridge/build.mjs

echo "==> [2/4] Building native SwiftUI binary ($CONFIG)..."
cd "$MACOS_DIR"
swift build -c "$CONFIG"
BIN_DIR="$(swift build -c "$CONFIG" --show-bin-path)"

APP_DIR="$MACOS_DIR/build/NoPear.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_BIN_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_BIN_DIR" "$RESOURCES_DIR"

cp "$BIN_DIR/NoPearMac" "$MACOS_BIN_DIR/NoPearMac"
cp "$MACOS_DIR/Sources/NoPearCoreMac/Resources/nopear-core-jsc.js" "$RESOURCES_DIR/nopear-core-jsc.js"
if [[ -d "$BIN_DIR/NoPearMac_NoPearCoreMac.bundle" ]]; then
  cp -R "$BIN_DIR/NoPearMac_NoPearCoreMac.bundle" "$RESOURCES_DIR/"
fi

echo "==> [3/4] Generating macOS AppIcon.icns..."
SRC_ICON="$ROOT_DIR/mobile/assets/icon.png"
if [[ -f "$SRC_ICON" ]] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  ICONSET_DIR="$(mktemp -d)/AppIcon.iconset"
  mkdir -p "$ICONSET_DIR"
  sips -z 16 16     "$SRC_ICON" --out "$ICONSET_DIR/icon_16x16.png" >/dev/null
  sips -z 32 32     "$SRC_ICON" --out "$ICONSET_DIR/icon_16x16@2x.png" >/dev/null
  sips -z 32 32     "$SRC_ICON" --out "$ICONSET_DIR/icon_32x32.png" >/dev/null
  sips -z 64 64     "$SRC_ICON" --out "$ICONSET_DIR/icon_32x32@2x.png" >/dev/null
  sips -z 128 128   "$SRC_ICON" --out "$ICONSET_DIR/icon_128x128.png" >/dev/null
  sips -z 256 256   "$SRC_ICON" --out "$ICONSET_DIR/icon_128x128@2x.png" >/dev/null
  sips -z 256 256   "$SRC_ICON" --out "$ICONSET_DIR/icon_256x256.png" >/dev/null
  sips -z 512 512   "$SRC_ICON" --out "$ICONSET_DIR/icon_256x256@2x.png" >/dev/null
  sips -z 512 512   "$SRC_ICON" --out "$ICONSET_DIR/icon_512x512.png" >/dev/null
  sips -z 1024 1024 "$SRC_ICON" --out "$ICONSET_DIR/icon_512x512@2x.png" >/dev/null
  iconutil -c icns "$ICONSET_DIR" -o "$RESOURCES_DIR/AppIcon.icns"
  rm -rf "$(dirname "$ICONSET_DIR")"
fi

cat > "$CONTENTS_DIR/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>NoPear</string>
  <key>CFBundleExecutable</key>
  <string>NoPearMac</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.nopear.macos</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>NoPear</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>3.2.0</string>
  <key>CFBundleVersion</key>
  <string>320</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <true/>
  </dict>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeRole</key>
      <string>Editor</string>
      <key>CFBundleURLName</key>
      <string>com.nopear.macos.deeplink</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>nopear</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
PLIST

echo "==> [4/4] Ad-hoc signing NoPear.app..."
codesign --force --deep --sign - "$APP_DIR"

APP_SIZE="$(du -sh "$APP_DIR" | awk '{print $1}')"
echo "==> Built $APP_DIR ($APP_SIZE)"
