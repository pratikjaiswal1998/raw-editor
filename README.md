# RAW Editor

A browser-based RAW photo editor inspired by Adobe Lightroom Classic, built with React, TypeScript, and WebGL 2.

**[Open App](https://pratikjaiswal1998.github.io/raw-editor/)**

## Features

- Open DNG, JPEG, PNG, TIFF, HEIC, WebP, AVIF, BMP, GIF, and SVG files
- Non-destructive editing with full undo/redo history
- WebGL 2 GPU-accelerated processing pipeline
- Works offline as a PWA — installable on mobile and desktop

### Adjustments

- Exposure, Contrast, Highlights, Shadows, Whites, Blacks
- White Balance (Temperature & Tint)
- Vibrance & Saturation
- HSL (Hue, Saturation, Luminance) per 8 color channels
- Color Grading with shadow/midtone/highlight color wheels
- Sharpening

### Masks

- Rectangle, Ellipse, Linear Gradient, Radial Gradient shapes
- Per-mask local adjustments (exposure, contrast, color, etc.)
- Mask inversion, feathering, rotation
- Interactive drag handles for positioning and resizing

### Other

- Live histogram
- Image rotation
- Before/after comparison (long press)
- JPEG export with quality control and mobile share sheet
- Recent files with saved edit settings
- Responsive: desktop sidebar layout + mobile tab bar

## Privacy

Everything runs 100% in your browser. No images are uploaded anywhere. The app never stores your photos — only edit settings are saved locally.

## Tech Stack

- React 19 + TypeScript + Vite
- WebGL 2 with GLSL shaders (2-pass rendering pipeline)
- Zustand for state management
- Web Workers for off-thread image decoding and mask rasterization
- PWA with offline support

## macOS app

`macos/` wraps the built web app in a small native Swift/WKWebView app
(Apple Silicon, macOS 14+): native Open/Save panels, export downloads,
"Open With" from Finder for DNG/JPEG/HEIC and friends, arrow keys to step
through the photo's folder, trackpad pinch zoom, and ⌘+ / ⌘− / ⌘0 to zoom
the photo or fit it to the window. Changes are listed in
[macos/CHANGELOG.md](macos/CHANGELOG.md).

**Install:** download `RAW-Editor-<version>.dmg` from the
[Mac releases](https://github.com/pratikjaiswal1998/raw-editor/releases)
(tagged `macos-v…`), open it and drag RAW Editor to Applications. The app
isn't notarized by Apple yet, so the first launch is blocked: open
System Settings › Privacy & Security and click **Open Anyway** next to
RAW Editor.

**Build:**

```bash
./macos/build-app.sh --install   # builds dist/, the app bundle and icon, installs to /Applications
./macos/build-app.sh --dmg       # also packages macos/build/RAW-Editor-<version>.dmg for a release
```

The Mac app's version (`MAC_VERSION`, `MAC_BUILD`) lives in
`macos/build-app.sh`, separate from the web app's `package.json`.
