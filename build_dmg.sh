#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# build_dmg.sh - Automated Build & DMG Packaging Script for macOS
# Unified Cross-Server MCP, Skills & Memory Sync Tool + macOS Management App
# ==============================================================================

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIST_DIR="${PROJECT_ROOT}/dist"
APP_NAME="AgentHub"
APP_BUNDLE="${DIST_DIR}/${APP_NAME}.app"
DMG_PATH="${DIST_DIR}/${APP_NAME}.dmg"
STAGING_DIR="${PROJECT_ROOT}/build_dmg_staging"
MIN_MACOS="13.0"
BUILD_TMP="$(mktemp -d "${TMPDIR:-/tmp}/agenthub-build.XXXXXX")"

# Always clean up the staging directory and temporary build artifacts, even on failure.
trap 'rm -rf "${STAGING_DIR}" "${BUILD_TMP}"' EXIT

echo "======================================================================"
echo " Building ${APP_NAME} macOS Application & Distribution DMG"
echo "======================================================================"

# Step 1: Verify prerequisites
command -v swiftc >/dev/null 2>&1 || { echo "Error: swiftc compiler not found."; exit 1; }
command -v hdiutil >/dev/null 2>&1 || { echo "Error: hdiutil tool not found."; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "Error: npm not found."; exit 1; }
command -v node >/dev/null 2>&1 || { echo "Error: node not found."; exit 1; }

mkdir -p "${DIST_DIR}"
rm -rf "${APP_BUNDLE}" "${STAGING_DIR}" "${DMG_PATH}"

# Step 2: Build Node CLI & Sync Daemon
echo "[1/5] Compiling TypeScript Backend Daemon & CLI..."
cd "${PROJECT_ROOT}"
npm run build

# Step 3: Compile Swift/SwiftUI Native macOS App
echo "[2/5] Compiling Native macOS SwiftUI App (${APP_NAME})..."
mkdir -p "${APP_BUNDLE}/Contents/MacOS"
mkdir -p "${APP_BUNDLE}/Contents/Resources"

# Compile a thin binary for one architecture. Returns non-zero on failure so the
# caller can fall back gracefully when an SDK slice is unavailable.
compile_swift() {
  local arch="$1"
  local out="$2"
  swiftc -O \
    -target "${arch}-apple-macos${MIN_MACOS}" \
    -framework SwiftUI \
    -framework AppKit \
    "${PROJECT_ROOT}/macos/AgentHub/"*.swift \
    -o "${out}"
}

ARM_BIN="${BUILD_TMP}/${APP_NAME}-arm64"
X86_BIN="${BUILD_TMP}/${APP_NAME}-x86_64"
ARM_OK=0
X86_OK=0

if compile_swift arm64 "${ARM_BIN}"; then
  ARM_OK=1
else
  echo "Warning: arm64 compilation failed; continuing without arm64 slice."
fi

if compile_swift x86_64 "${X86_BIN}"; then
  X86_OK=1
else
  echo "Warning: x86_64 compilation failed (SDK slice may be unavailable); continuing without x86_64 slice."
fi

# Produce a Universal binary when both slices are available, otherwise fall back
# to whichever architecture compiled successfully.
if [ "${ARM_OK}" -eq 1 ] && [ "${X86_OK}" -eq 1 ]; then
  echo "Creating Universal binary (arm64 + x86_64)..."
  lipo -create "${ARM_BIN}" "${X86_BIN}" -output "${APP_BUNDLE}/Contents/MacOS/${APP_NAME}"
elif [ "${ARM_OK}" -eq 1 ]; then
  echo "Warning: falling back to arm64-only binary."
  cp "${ARM_BIN}" "${APP_BUNDLE}/Contents/MacOS/${APP_NAME}"
elif [ "${X86_OK}" -eq 1 ]; then
  echo "Warning: falling back to x86_64-only binary."
  cp "${X86_BIN}" "${APP_BUNDLE}/Contents/MacOS/${APP_NAME}"
else
  echo "Error: failed to compile the Swift app for any architecture."
  exit 1
fi

chmod +x "${APP_BUNDLE}/Contents/MacOS/${APP_NAME}"

# Step 4: Write Info.plist & Metadata
echo "[3/5] Setting Bundle Metadata & Info.plist..."
cat << 'EOF' > "${APP_BUNDLE}/Contents/Info.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>AgentHub</string>
    <key>CFBundleIdentifier</key>
    <string>com.agenthub.macos</string>
    <key>CFBundleName</key>
    <string>AgentHub</string>
    <key>CFBundleDisplayName</key>
    <string>AgentHub</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>1.0.0</string>
    <key>CFBundleVersion</key>
    <string>1</string>
    <key>LSMinimumSystemVersion</key>
    <string>13.0</string>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSPrincipalClass</key>
    <string>NSApplication</string>
    <key>NSAppTransportSecurity</key>
    <dict>
        <key>NSAllowsLocalNetworking</key>
        <true/>
    </dict>
</dict>
</plist>
EOF

# Generate AppIcon.icns from the website SVG (best effort; never fail the build).
ICON_SRC="${PROJECT_ROOT}/site/assets/icon.svg"
ICON_PNG="${BUILD_TMP}/AppIcon-1024.png"
ICONSET="${BUILD_TMP}/AppIcon.iconset"
if [ -f "${ICON_SRC}" ]; then
  if sips -s format png "${ICON_SRC}" --out "${ICON_PNG}" >/dev/null 2>&1 && [ -s "${ICON_PNG}" ]; then
    # sips may rasterize the SVG at 512px; upscale to the 1024px master icon size.
    if sips -z 1024 1024 "${ICON_PNG}" --out "${BUILD_TMP}/AppIcon-1024-scaled.png" >/dev/null 2>&1; then
      mv "${BUILD_TMP}/AppIcon-1024-scaled.png" "${ICON_PNG}"
    fi
  elif command -v qlmanage >/dev/null 2>&1; then
    qlmanage -t -s 1024 -o "${BUILD_TMP}" "${ICON_SRC}" >/dev/null 2>&1 || true
    if [ -f "${BUILD_TMP}/icon.svg.png" ]; then
      cp "${BUILD_TMP}/icon.svg.png" "${ICON_PNG}"
    fi
  fi

  if [ -s "${ICON_PNG}" ]; then
    mkdir -p "${ICONSET}"
    for size in 16 32 128 256 512; do
      sips -z "${size}" "${size}" "${ICON_PNG}" --out "${ICONSET}/icon_${size}x${size}.png" >/dev/null 2>&1
      sips -z "$((size * 2))" "$((size * 2))" "${ICON_PNG}" --out "${ICONSET}/icon_${size}x${size}@2x.png" >/dev/null 2>&1
    done
    if iconutil -c icns "${ICONSET}" -o "${APP_BUNDLE}/Contents/Resources/AppIcon.icns" >/dev/null 2>&1; then
      echo "Generated AppIcon.icns from site/assets/icon.svg"
    else
      echo "Warning: iconutil failed; skipping app icon."
    fi
  else
    echo "Warning: could not rasterize site/assets/icon.svg; skipping app icon."
  fi
else
  echo "Warning: site/assets/icon.svg not found; skipping app icon."
fi

# Copy self-contained CLI bundle into Resources (exclude .app/.dmg artifacts and source maps)
echo "Bundling embedded backend into App Resources..."
mkdir -p "${APP_BUNDLE}/Contents/Resources/dist"
find "${DIST_DIR}" -maxdepth 1 -type f \( -name "*.js" -o -name "*.mjs" \) -exec cp {} "${APP_BUNDLE}/Contents/Resources/dist/" \;
echo '{"type":"module"}' > "${APP_BUNDLE}/Contents/Resources/dist/package.json"

# Post-copy smoke test: the bundled CLI must be runnable from inside the app.
echo "Running bundled CLI smoke test..."
if ! node "${APP_BUNDLE}/Contents/Resources/dist/bin.js" --version >/dev/null 2>&1; then
  echo "Error: bundled CLI smoke test failed (dist/bin.js --version)."
  exit 1
fi
echo "Smoke test passed: $(node "${APP_BUNDLE}/Contents/Resources/dist/bin.js" --version)"

# Step 5: Ad-hoc code signing (no Developer ID certificate available)
echo "Ad-hoc signing app bundle..."
xattr -cr "${APP_BUNDLE}"
if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "${APP_BUNDLE}"
  if codesign --verify --deep --strict "${APP_BUNDLE}" >/dev/null 2>&1; then
    echo "Ad-hoc signature verified."
  else
    echo "Warning: ad-hoc signature verification failed."
  fi
else
  echo "Warning: codesign not found; skipping ad-hoc signing."
fi

# Step 6: Stage DMG Layout
echo "[4/5] Staging DMG Volume Layout with /Applications Symlink..."
mkdir -p "${STAGING_DIR}"
cp -R "${APP_BUNDLE}" "${STAGING_DIR}/"
ln -s /Applications "${STAGING_DIR}/Applications"

# Step 7: Generate Production DMG with hdiutil
echo "[5/5] Generating compressed DMG image (${DMG_PATH})..."
hdiutil create \
  -volname "AgentHub" \
  -srcfolder "${STAGING_DIR}" \
  -ov \
  -format UDZO \
  "${DMG_PATH}"

# Verify the DMG and ad-hoc sign it when possible.
hdiutil verify "${DMG_PATH}"
if command -v codesign >/dev/null 2>&1; then
  if codesign --force --sign - "${DMG_PATH}" >/dev/null 2>&1; then
    echo "Ad-hoc signed DMG."
  else
    echo "Warning: could not ad-hoc sign the DMG; continuing."
  fi
fi

# Clean staging directory (the EXIT trap also covers failure paths)
rm -rf "${STAGING_DIR}"

echo "======================================================================"
echo "✔ DMG Build Complete: ${DMG_PATH}"
echo "======================================================================"
ls -lh "${DMG_PATH}"
