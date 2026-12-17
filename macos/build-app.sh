#!/bin/bash
# Build "RAW Editor.app" (native macOS wrapper around the web app) and,
# with --install, copy it to /Applications.
#   ./macos/build-app.sh            # build into macos/build/
#   ./macos/build-app.sh --install  # build and install
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
OUT="$HERE/build"
APP="$OUT/RAW Editor.app"
VERSION="$(node -p "require('$ROOT/package.json').version")"

echo "==> Building web app"
(cd "$ROOT" && npm run build)

echo "==> Assembling bundle"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp -R "$ROOT/dist" "$APP/Contents/Resources/web"
# Service worker / PWA files are not used inside the app bundle
rm -f "$APP/Contents/Resources/web/sw.js" "$APP/Contents/Resources/web/registerSW.js" "$APP/Contents/Resources/web"/workbox-*.js
sed "s/__VERSION__/$VERSION/g" "$HERE/Info.plist" > "$APP/Contents/Info.plist"

echo "==> Compiling Swift wrapper (arm64)"
swiftc -O -target arm64-apple-macos14.0 \
  -framework AppKit -framework WebKit -framework UniformTypeIdentifiers \
  "$HERE/main.swift" -o "$APP/Contents/MacOS/RAWEditor"

echo "==> Icon"
ICONSET="$OUT/AppIcon.iconset"
rm -rf "$ICONSET" && mkdir -p "$ICONSET"
SRC="$OUT/AppIcon-1024.png"
swift "$HERE/make-icon.swift" "$SRC"
for s in 16 32 128 256 512; do
  sips -z $s $s "$SRC" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2)); sips -z $d $d "$SRC" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"
rm -rf "$ICONSET"

echo "==> Ad-hoc signing"
codesign --force --deep --sign - "$APP"

if [[ "${1:-}" == "--install" ]]; then
  echo "==> Installing to /Applications"
  rm -rf "/Applications/RAW Editor.app"
  cp -R "$APP" "/Applications/RAW Editor.app"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "/Applications/RAW Editor.app" || true
  # Make Finder/Dock pick up the new icon instead of a cached generic one
  touch "/Applications/RAW Editor.app"
  killall Dock 2>/dev/null || true
  echo "Installed: /Applications/RAW Editor.app"
else
  echo "Built: $APP"
fi
