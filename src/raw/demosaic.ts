// Bayer demosaicing using bilinear interpolation
// CFA Pattern mapping: 0=Red, 1=Green, 2=Blue
// iPhone typically uses RGGB pattern: [0,1,1,2]

// Interior pixels: how to reconstruct the two missing channels.
const MODE_RED = 0           // red site: G from 4-neighbours, B from diagonals
const MODE_BLUE = 1          // blue site: G from 4-neighbours, R from diagonals
const MODE_GREEN_RED_ROW = 2 // green site, red on the same row
const MODE_GREEN_RED_COL = 3 // green site, red on the same column

export function demosaic(
  raw: Float32Array,
  width: number,
  height: number,
  cfaPattern: number[],
): Float32Array {
  const output = new Float32Array(width * height * 4)

  // Determine which color each position in the 2x2 pattern represents
  // cfaPattern[0] = top-left, [1] = top-right, [2] = bottom-left, [3] = bottom-right
  const patternMap = new Uint8Array(4)
  for (let i = 0; i < 4; i++) {
    patternMap[i] = cfaPattern[i] || 0
  }

  function getColor(x: number, y: number): number {
    return patternMap[(y % 2) * 2 + (x % 2)]
  }

  function getRaw(x: number, y: number): number {
    x = Math.max(0, Math.min(width - 1, x))
    y = Math.max(0, Math.min(height - 1, y))
    return raw[y * width + x]
  }

  // Generic (clamped) path — used for the 1px border, where neighbours fall
  // outside the image. Identical to the original per-pixel implementation.
  function demosaicPixelClamped(x: number, y: number): void {
    const idx = (y * width + x) * 4
    const color = getColor(x, y)
    const value = getRaw(x, y)

    let r: number, g: number, b: number

    if (color === 0) {
      // Red pixel
      r = value
      // Green: average of 4 neighbors
      g = (getRaw(x - 1, y) + getRaw(x + 1, y) + getRaw(x, y - 1) + getRaw(x, y + 1)) / 4
      // Blue: average of 4 diagonal neighbors
      b = (getRaw(x - 1, y - 1) + getRaw(x + 1, y - 1) + getRaw(x - 1, y + 1) + getRaw(x + 1, y + 1)) / 4
    } else if (color === 2) {
      // Blue pixel
      b = value
      g = (getRaw(x - 1, y) + getRaw(x + 1, y) + getRaw(x, y - 1) + getRaw(x, y + 1)) / 4
      r = (getRaw(x - 1, y - 1) + getRaw(x + 1, y - 1) + getRaw(x - 1, y + 1) + getRaw(x + 1, y + 1)) / 4
    } else {
      // Green pixel
      g = value
      // Determine if we're in a red or blue row
      const leftColor = getColor(x - 1, y)
      const topColor = getColor(x, y - 1)

      if (leftColor === 0 || (x > 0 && getColor(x + 1, y) === 0)) {
        // Red is on the same row
        r = (getRaw(x - 1, y) + getRaw(x + 1, y)) / 2
        b = (getRaw(x, y - 1) + getRaw(x, y + 1)) / 2
      } else if (topColor === 0 || (y > 0 && getColor(x, y + 1) === 0)) {
        // Red is on the same column
        r = (getRaw(x, y - 1) + getRaw(x, y + 1)) / 2
        b = (getRaw(x - 1, y) + getRaw(x + 1, y)) / 2
      } else {
        r = (getRaw(x - 1, y) + getRaw(x + 1, y)) / 2
        b = (getRaw(x, y - 1) + getRaw(x, y + 1)) / 2
      }
    }

    output[idx] = Math.max(0, Math.min(1, r))
    output[idx + 1] = Math.max(0, Math.min(1, g))
    output[idx + 2] = Math.max(0, Math.min(1, b))
    output[idx + 3] = 1.0
  }

  // Tiny images: everything is border
  if (width < 3 || height < 3) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) demosaicPixelClamped(x, y)
    }
    return output
  }

  // Precompute the interior mode for each of the 4 CFA phases. For interior
  // pixels the clamped path's colour checks reduce to these (x-1 and x+1
  // share a phase, as do y-1 and y+1), so the hot loop does direct array
  // indexing with no clamping or closure calls. The arithmetic mirrors the
  // clamped path term-for-term, so results are bit-identical.
  const modes = new Uint8Array(4)
  for (let py = 0; py < 2; py++) {
    for (let px = 0; px < 2; px++) {
      const color = patternMap[py * 2 + px]
      let mode: number
      if (color === 0) mode = MODE_RED
      else if (color === 2) mode = MODE_BLUE
      else if (patternMap[py * 2 + (1 - px)] === 0) mode = MODE_GREEN_RED_ROW
      else if (patternMap[(1 - py) * 2 + px] === 0) mode = MODE_GREEN_RED_COL
      else mode = MODE_GREEN_RED_ROW
      modes[py * 2 + px] = mode
    }
  }

  // Border rows/columns
  for (let x = 0; x < width; x++) {
    demosaicPixelClamped(x, 0)
    demosaicPixelClamped(x, height - 1)
  }
  for (let y = 1; y < height - 1; y++) {
    demosaicPixelClamped(0, y)
    demosaicPixelClamped(width - 1, y)
  }

  // Interior fast path
  for (let y = 1; y < height - 1; y++) {
    const rowModes = (y % 2) * 2
    let i = y * width + 1
    let o = i * 4
    for (let x = 1; x < width - 1; x++, i++, o += 4) {
      const value = raw[i]
      const left = raw[i - 1]
      const right = raw[i + 1]
      const up = raw[i - width]
      const down = raw[i + width]

      let r: number, g: number, b: number
      switch (modes[rowModes + (x % 2)]) {
        case MODE_RED:
          r = value
          g = (left + right + up + down) / 4
          b = (raw[i - width - 1] + raw[i - width + 1] + raw[i + width - 1] + raw[i + width + 1]) / 4
          break
        case MODE_BLUE:
          b = value
          g = (left + right + up + down) / 4
          r = (raw[i - width - 1] + raw[i - width + 1] + raw[i + width - 1] + raw[i + width + 1]) / 4
          break
        case MODE_GREEN_RED_COL:
          g = value
          r = (up + down) / 2
          b = (left + right) / 2
          break
        default: // MODE_GREEN_RED_ROW
          g = value
          r = (left + right) / 2
          b = (up + down) / 2
      }

      output[o] = Math.max(0, Math.min(1, r))
      output[o + 1] = Math.max(0, Math.min(1, g))
      output[o + 2] = Math.max(0, Math.min(1, b))
      output[o + 3] = 1.0
    }
  }

  return output
}
