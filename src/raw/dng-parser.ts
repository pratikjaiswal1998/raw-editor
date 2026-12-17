import {
  type DngMetadata, type TiffIfd, type TiffEntry, type RawImage,
  TIFF_TAGS, TIFF_TYPE_SIZES,
} from './types'
import { demosaic } from './demosaic'
import { applyColorMatrix } from './color-matrix'

export async function parseDng(buffer: ArrayBuffer): Promise<RawImage> {
  const view = new DataView(buffer)
  const byteOrder = view.getUint16(0)
  const littleEndian = byteOrder === 0x4949 // 'II'

  const magic = view.getUint16(2, littleEndian)
  if (magic !== 42) throw new Error('Not a valid TIFF/DNG file')

  const firstIfdOffset = view.getUint32(4, littleEndian)
  const ifds = parseAllIfds(view, firstIfdOffset, littleEndian, buffer)

  // Find the full-resolution IFD (usually a SubIFD or the main IFD with largest dimensions)
  const rawIfd = findRawIfd(ifds)
  if (!rawIfd) throw new Error('Could not find raw image data in DNG')

  const metadata = extractMetadata(rawIfd, ifds[0])

  // Try to decode raw data
  let imageData: Float32Array
  const compression = metadata.compression

  if (compression === 1) {
    // Uncompressed
    imageData = readUncompressed(view, metadata, littleEndian)
  } else if (compression === 7 || compression === 34892) {
    // JPEG lossless or lossy - try lossless JPEG decode
    imageData = decodeLosslessJpeg(buffer, metadata)
  } else if (compression === 8 || compression === 32946) {
    // Deflate/zlib
    imageData = await readDeflateCompressed(buffer, metadata)
  } else {
    // Fallback: try to load embedded preview
    throw new Error(`Unsupported compression: ${compression}. Try loading as regular image.`)
  }

  // If mosaic (Bayer) data, demosaic it
  if (!metadata.isLinearDng && metadata.samplesPerPixel === 1) {
    imageData = demosaic(imageData, metadata.width, metadata.height, metadata.cfaPattern)
  }

  // Apply color matrix
  if (metadata.colorMatrix1.length > 0 || metadata.colorMatrix2.length > 0) {
    applyColorMatrix(imageData, metadata)
  }

  return {
    data: imageData,
    width: metadata.width,
    height: metadata.height,
    metadata,
  }
}

// Extract the embedded JPEG preview from a DNG file
export function extractEmbeddedJpeg(buffer: ArrayBuffer): Blob | null {
  // Fast path: walk the TIFF directory and take the largest baseline-JPEG
  // preview strip (Compression 6/7 + YCbCr/RGB, 3 samples). iPhone ProRAW
  // stores a full-size preview in IFD0. This avoids scanning the whole file
  // byte-by-byte and can't be fooled by FF D8 bytes inside other data
  // (JPEG XL tiles, gain maps, depth/semantic mattes).
  try {
    const fromIfd = findPreviewFromIfds(buffer)
    if (fromIfd) return fromIfd
  } catch {
    // Fall through to the byte scan
  }
  return scanForEmbeddedJpeg(buffer)
}

function findPreviewFromIfds(buffer: ArrayBuffer): Blob | null {
  const view = new DataView(buffer)
  const le = view.getUint16(0) === 0x4949
  if (view.getUint16(2, le) !== 42) return null
  const ifds = parseAllIfds(view, view.getUint32(4, le), le, buffer)

  let best: { offset: number; size: number; width: number; height: number } | null = null
  const consider = (ifd: TiffIfd) => {
    const e = ifd.entries
    const compression = getNumericValue(e.get(TIFF_TAGS.Compression), 0)
    const photometric = getNumericValue(e.get(TIFF_TAGS.PhotometricInterpretation), 0)
    const spp = getNumericValue(e.get(TIFF_TAGS.SamplesPerPixel), 0)
    if (compression !== 6 && compression !== 7) return
    if (photometric !== 6 && photometric !== 2) return // YCbCr or RGB only — not raw/mattes
    if (spp !== 3) return
    const offsets = getNumericValues(e.get(TIFF_TAGS.StripOffsets))
    const counts = getNumericValues(e.get(TIFF_TAGS.StripByteCounts))
    if (offsets.length !== 1 || counts.length !== 1) return
    const offset = offsets[0]
    const size = counts[0]
    if (offset + size > buffer.byteLength || size < 10240) return
    // Must actually start with a JPEG SOI marker
    if (view.getUint8(offset) !== 0xFF || view.getUint8(offset + 1) !== 0xD8) return
    const width = getNumericValue(e.get(TIFF_TAGS.ImageWidth), 0)
    const height = getNumericValue(e.get(TIFF_TAGS.ImageLength), 0)
    if (!best || width * height > best.width * best.height) {
      best = { offset, size, width, height }
    }
  }
  for (const ifd of ifds) {
    consider(ifd)
    for (const sub of ifd.subIfds) consider(sub)
  }
  if (!best) return null
  const { offset, size } = best
  return new Blob([new Uint8Array(buffer, offset, size)], { type: 'image/jpeg' })
}

// Fallback: scan for JPEG SOI/EOI markers and take the largest blob.
function scanForEmbeddedJpeg(buffer: ArrayBuffer): Blob | null {
  const data = new Uint8Array(buffer)
  let bestStart = -1
  let bestEnd = -1
  const n = data.length - 1

  // indexOf on 0xFF is native and much faster than a JS byte loop
  let i = data.indexOf(0xFF)
  while (i !== -1 && i < n) {
    if (data[i + 1] === 0xD8) {
      // Found JPEG SOI - now find corresponding EOI
      let j = data.indexOf(0xFF, i + 2)
      while (j !== -1 && j < n && data[j + 1] !== 0xD9) j = data.indexOf(0xFF, j + 1)
      if (j === -1 || j >= n) break // no EOI after this SOI — nothing further can match either
      const end = j + 2
      if (end - i > bestEnd - bestStart) {
        bestStart = i
        bestEnd = end
      }
      i = data.indexOf(0xFF, end) // skip past this JPEG
    } else {
      i = data.indexOf(0xFF, i + 1)
    }
  }

  // Sanity check: JPEG should be at least 10KB to be a real preview
  if (bestStart < 0 || bestEnd - bestStart < 10240) return null
  return new Blob([data.subarray(bestStart, bestEnd)], { type: 'image/jpeg' })
}

export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

// Pre-computed LUT for sRGB byte (0-255) → linear float — avoids Math.pow per pixel
const SRGB_TO_LINEAR_LUT = new Float32Array(256)
for (let i = 0; i < 256; i++) {
  const c = i / 255
  SRGB_TO_LINEAR_LUT[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}
export { SRGB_TO_LINEAR_LUT }

export function createDefaultMetadata(width: number, height: number): DngMetadata {
  return {
    width, height,
    bitsPerSample: 8,
    samplesPerPixel: 3,
    compression: 1,
    photometricInterpretation: 2,
    orientation: 1,
    blackLevel: [0],
    whiteLevel: [255],
    asShotNeutral: [1, 1, 1],
    colorMatrix1: [],
    colorMatrix2: [],
    cfaPattern: [0, 1, 1, 2],
    activeArea: [0, 0, height, width],
    defaultCropOrigin: [0, 0],
    defaultCropSize: [width, height],
    stripOffsets: [],
    stripByteCounts: [],
    tileOffsets: [],
    tileByteCounts: [],
    tileWidth: 0,
    tileLength: 0,
    rowsPerStrip: height,
    dngVersion: [1, 4, 0, 0],
    isLinearDng: true,
  }
}

function parseAllIfds(view: DataView, offset: number, le: boolean, buffer: ArrayBuffer): TiffIfd[] {
  const ifds: TiffIfd[] = []
  let currentOffset = offset

  while (currentOffset > 0 && currentOffset < view.byteLength - 2) {
    const ifd = parseIfd(view, currentOffset, le, buffer)
    ifds.push(ifd)
    currentOffset = ifd.nextIfdOffset
  }

  return ifds
}

function parseIfd(view: DataView, offset: number, le: boolean, buffer: ArrayBuffer): TiffIfd {
  const entryCount = view.getUint16(offset, le)
  const entries = new Map<number, TiffEntry>()
  let pos = offset + 2

  for (let i = 0; i < entryCount; i++) {
    if (pos + 12 > view.byteLength) break
    const tag = view.getUint16(pos, le)
    const type = view.getUint16(pos + 2, le)
    const count = view.getUint32(pos + 4, le)
    const typeSize = TIFF_TYPE_SIZES[type] || 1
    const totalSize = count * typeSize
    let valueOffset: number

    if (totalSize <= 4) {
      valueOffset = pos + 8
    } else {
      valueOffset = view.getUint32(pos + 8, le)
    }

    const values = readTagValues(view, valueOffset, type, count, le)
    entries.set(tag, { tag, type, count, valueOffset, values })
    pos += 12
  }

  const nextIfdOffset = pos < view.byteLength - 4 ? view.getUint32(pos, le) : 0

  // Parse SubIFDs if present
  const subIfds: TiffIfd[] = []
  const subIfdEntry = entries.get(TIFF_TAGS.SubIFDs)
  if (subIfdEntry && Array.isArray(subIfdEntry.values)) {
    for (const subOffset of subIfdEntry.values) {
      if (subOffset > 0 && subOffset < view.byteLength) {
        subIfds.push(parseIfd(view, subOffset, le, buffer))
      }
    }
  }

  return { entries, nextIfdOffset, subIfds }
}

const MAX_BYTE_TAG_VALUES = 4096

function readTagValues(view: DataView, offset: number, type: number, count: number, le: boolean): number[] | string {
  if (type === 2) {
    // ASCII
    const bytes: number[] = []
    for (let i = 0; i < count - 1; i++) {
      if (offset + i < view.byteLength) bytes.push(view.getUint8(offset + i))
    }
    return String.fromCharCode(...bytes)
  }

  // Large opaque byte blobs (MakerNote, ProfileGainTableMap, opcode lists,
  // XMP…) are never read as numbers — skip materialising them as a JS array
  // of hundreds of thousands of boxed numbers.
  if ((type === 1 || type === 6 || type === 7) && count > MAX_BYTE_TAG_VALUES) return []

  const values: number[] = []
  const typeSize = TIFF_TYPE_SIZES[type] || 1

  for (let i = 0; i < count; i++) {
    const pos = offset + i * typeSize
    if (pos + typeSize > view.byteLength) break

    switch (type) {
      case 1: case 7: // BYTE, UNDEFINED
        values.push(view.getUint8(pos))
        break
      case 3: // SHORT
        values.push(view.getUint16(pos, le))
        break
      case 4: case 13: // LONG, IFD
        values.push(view.getUint32(pos, le))
        break
      case 5: // RATIONAL
        values.push(view.getUint32(pos, le) / view.getUint32(pos + 4, le))
        break
      case 6: // SBYTE
        values.push(view.getInt8(pos))
        break
      case 8: // SSHORT
        values.push(view.getInt16(pos, le))
        break
      case 9: // SLONG
        values.push(view.getInt32(pos, le))
        break
      case 10: // SRATIONAL
        values.push(view.getInt32(pos, le) / view.getInt32(pos + 4, le))
        break
      case 11: // FLOAT
        values.push(view.getFloat32(pos, le))
        break
      case 12: // DOUBLE
        values.push(view.getFloat64(pos, le))
        break
      default:
        values.push(view.getUint8(pos))
    }
  }
  return values
}

function getNumericValues(entry: TiffEntry | undefined): number[] {
  if (!entry) return []
  return Array.isArray(entry.values) ? entry.values : []
}

function getNumericValue(entry: TiffEntry | undefined, defaultVal: number): number {
  const vals = getNumericValues(entry)
  return vals.length > 0 ? vals[0] : defaultVal
}

function findRawIfd(ifds: TiffIfd[]): TiffIfd | null {
  // Check SubIFDs first - they usually contain full-res raw data
  for (const ifd of ifds) {
    for (const sub of ifd.subIfds) {
      const newSubType = getNumericValue(sub.entries.get(TIFF_TAGS.NewSubfileType), -1)
      if (newSubType === 0) return sub // Full-resolution image
    }
  }

  // Check SubIFDs for largest image
  let best: TiffIfd | null = null
  let bestPixels = 0

  for (const ifd of ifds) {
    for (const sub of ifd.subIfds) {
      const w = getNumericValue(sub.entries.get(TIFF_TAGS.ImageWidth), 0)
      const h = getNumericValue(sub.entries.get(TIFF_TAGS.ImageLength), 0)
      if (w * h > bestPixels) {
        bestPixels = w * h
        best = sub
      }
    }
  }

  if (best) return best

  // Fallback: use IFD0
  return ifds.length > 0 ? ifds[0] : null
}

function extractMetadata(rawIfd: TiffIfd, mainIfd: TiffIfd): DngMetadata {
  const e = rawIfd.entries
  const m = mainIfd.entries

  const width = getNumericValue(e.get(TIFF_TAGS.ImageWidth), 0)
  const height = getNumericValue(e.get(TIFF_TAGS.ImageLength), 0)
  const bitsPerSample = getNumericValue(e.get(TIFF_TAGS.BitsPerSample), 16)
  const samplesPerPixel = getNumericValue(e.get(TIFF_TAGS.SamplesPerPixel), 1)
  const compression = getNumericValue(e.get(TIFF_TAGS.Compression), 1)
  const photoInterp = getNumericValue(e.get(TIFF_TAGS.PhotometricInterpretation), 32803)
  const orientation = getNumericValue(m.get(TIFF_TAGS.Orientation), 1)

  const isLinearDng = photoInterp === 34892 || samplesPerPixel === 3

  const blackLevel = getNumericValues(e.get(TIFF_TAGS.BlackLevel))
  const whiteLevel = getNumericValues(e.get(TIFF_TAGS.WhiteLevel))
  const asShotNeutral = getNumericValues(m.get(TIFF_TAGS.AsShotNeutral))
  const colorMatrix1 = getNumericValues(m.get(TIFF_TAGS.ColorMatrix1))
  const colorMatrix2 = getNumericValues(m.get(TIFF_TAGS.ColorMatrix2))
  const cfaPattern = getNumericValues(e.get(TIFF_TAGS.CFAPattern2))

  const activeArea = getNumericValues(e.get(TIFF_TAGS.ActiveArea))
  const cropOrigin = getNumericValues(e.get(TIFF_TAGS.DefaultCropOrigin))
  const cropSize = getNumericValues(e.get(TIFF_TAGS.DefaultCropSize))

  return {
    width, height, bitsPerSample, samplesPerPixel, compression,
    photometricInterpretation: photoInterp,
    orientation,
    blackLevel: blackLevel.length ? blackLevel : [0],
    whiteLevel: whiteLevel.length ? whiteLevel : [(1 << bitsPerSample) - 1],
    asShotNeutral: asShotNeutral.length ? asShotNeutral : [1, 1, 1],
    colorMatrix1, colorMatrix2,
    cfaPattern: cfaPattern.length >= 4 ? cfaPattern : [0, 1, 1, 2],
    activeArea: activeArea.length >= 4
      ? [activeArea[0], activeArea[1], activeArea[2], activeArea[3]]
      : [0, 0, height, width],
    defaultCropOrigin: cropOrigin.length >= 2 ? [cropOrigin[0], cropOrigin[1]] : [0, 0],
    defaultCropSize: cropSize.length >= 2 ? [cropSize[0], cropSize[1]] : [width, height],
    stripOffsets: getNumericValues(e.get(TIFF_TAGS.StripOffsets)),
    stripByteCounts: getNumericValues(e.get(TIFF_TAGS.StripByteCounts)),
    tileOffsets: getNumericValues(e.get(TIFF_TAGS.TileOffsets)),
    tileByteCounts: getNumericValues(e.get(TIFF_TAGS.TileByteCounts)),
    tileWidth: getNumericValue(e.get(TIFF_TAGS.TileWidth), 0),
    tileLength: getNumericValue(e.get(TIFF_TAGS.TileLength), 0),
    rowsPerStrip: getNumericValue(e.get(TIFF_TAGS.RowsPerStrip), height),
    dngVersion: getNumericValues(m.get(TIFF_TAGS.DNGVersion)),
    isLinearDng,
  }
}

function readUncompressed(view: DataView, meta: DngMetadata, le: boolean): Float32Array {
  const { width, height, bitsPerSample, samplesPerPixel } = meta
  const blackLevel = meta.blackLevel[0] || 0
  const whiteLevel = meta.whiteLevel[0] || ((1 << bitsPerSample) - 1)
  const range = whiteLevel - blackLevel

  const pixelCount = width * height
  const channels = samplesPerPixel === 1 ? 1 : 3

  const offsets = meta.stripOffsets.length ? meta.stripOffsets : meta.tileOffsets
  if (offsets.length === 0) throw new Error('No strip or tile offsets found')

  let srcOffset = offsets[0]
  const bytesPerSample = Math.ceil(bitsPerSample / 8)

  if (channels === 1) {
    // Single-channel Bayer mosaic — will go through demosaic()
    const output = new Float32Array(pixelCount)
    for (let i = 0; i < pixelCount; i++) {
      let value: number
      if (bytesPerSample === 1) {
        value = view.getUint8(srcOffset)
      } else if (bytesPerSample === 2) {
        value = view.getUint16(srcOffset, le)
      } else {
        value = view.getUint32(srcOffset, le)
      }
      srcOffset += bytesPerSample
      output[i] = Math.max(0, Math.min(1, (value - blackLevel) / range))
    }
    return output
  }

  // 3-channel linear DNG — output as RGBA
  const output = new Float32Array(pixelCount * 4)
  for (let i = 0; i < pixelCount; i++) {
    for (let c = 0; c < 3; c++) {
      let value: number
      if (bytesPerSample === 1) {
        value = view.getUint8(srcOffset)
      } else if (bytesPerSample === 2) {
        value = view.getUint16(srcOffset, le)
      } else {
        value = view.getUint32(srcOffset, le)
      }
      srcOffset += bytesPerSample
      output[i * 4 + c] = Math.max(0, Math.min(1, (value - blackLevel) / range))
    }
    output[i * 4 + 3] = 1.0
  }
  return output
}

// Lossless JPEG decoder for DNG (ITU-T T.81 Annex H)
function decodeLosslessJpeg(buffer: ArrayBuffer, meta: DngMetadata): Float32Array {
  const offsets = meta.stripOffsets.length ? meta.stripOffsets : meta.tileOffsets
  const counts = meta.stripByteCounts.length ? meta.stripByteCounts : meta.tileByteCounts

  if (offsets.length === 0) throw new Error('No data offsets for JPEG decode')

  const { width, height, samplesPerPixel } = meta
  const channels = samplesPerPixel === 1 ? 1 : 3
  const blackLevel = meta.blackLevel[0] || 0
  const whiteLevel = meta.whiteLevel[0] || ((1 << meta.bitsPerSample) - 1)
  const range = whiteLevel - blackLevel

  if (channels === 1) {
    // Single-channel Bayer mosaic — will go through demosaic()
    const output = new Float32Array(width * height)

    if (meta.tileWidth > 0 && meta.tileLength > 0) {
      const tilesX = Math.ceil(width / meta.tileWidth)
      for (let t = 0; t < offsets.length; t++) {
        const tileX = (t % tilesX) * meta.tileWidth
        const tileY = Math.floor(t / tilesX) * meta.tileLength
        const tileData = new Uint8Array(buffer, offsets[t], counts[t])
        const decoded = decodeLosslessJpegData(tileData, meta.tileWidth, meta.tileLength, 1)
        for (let y = 0; y < meta.tileLength && tileY + y < height; y++) {
          for (let x = 0; x < meta.tileWidth && tileX + x < width; x++) {
            const si = y * meta.tileWidth + x
            const di = (tileY + y) * width + (tileX + x)
            output[di] = Math.max(0, Math.min(1, (decoded[si] - blackLevel) / range))
          }
        }
      }
    } else {
      let row = 0
      for (let s = 0; s < offsets.length; s++) {
        const stripRows = Math.min(meta.rowsPerStrip, height - row)
        const stripData = new Uint8Array(buffer, offsets[s], counts[s])
        const decoded = decodeLosslessJpegData(stripData, width, stripRows, 1)
        for (let i = 0; i < decoded.length; i++) {
          const outIdx = row * width + i
          if (outIdx < output.length) {
            output[outIdx] = Math.max(0, Math.min(1, (decoded[i] - blackLevel) / range))
          }
        }
        row += stripRows
      }
    }

    return output
  }

  // 3-channel linear DNG — output as RGBA
  const output = new Float32Array(width * height * 4)

  if (meta.tileWidth > 0 && meta.tileLength > 0) {
    const tilesX = Math.ceil(width / meta.tileWidth)
    for (let t = 0; t < offsets.length; t++) {
      const tileX = (t % tilesX) * meta.tileWidth
      const tileY = Math.floor(t / tilesX) * meta.tileLength
      const tileData = new Uint8Array(buffer, offsets[t], counts[t])
      const decoded = decodeLosslessJpegData(tileData, meta.tileWidth, meta.tileLength, 3)
      for (let y = 0; y < meta.tileLength && tileY + y < height; y++) {
        for (let x = 0; x < meta.tileWidth && tileX + x < width; x++) {
          const si = (y * meta.tileWidth + x) * 3
          const di = ((tileY + y) * width + (tileX + x)) * 4
          output[di] = Math.max(0, Math.min(1, (decoded[si] - blackLevel) / range))
          output[di + 1] = Math.max(0, Math.min(1, (decoded[si + 1] - blackLevel) / range))
          output[di + 2] = Math.max(0, Math.min(1, (decoded[si + 2] - blackLevel) / range))
          output[di + 3] = 1.0
        }
      }
    }
  } else {
    let row = 0
    for (let s = 0; s < offsets.length; s++) {
      const stripRows = Math.min(meta.rowsPerStrip, height - row)
      const stripData = new Uint8Array(buffer, offsets[s], counts[s])
      const decoded = decodeLosslessJpegData(stripData, width, stripRows, 3)
      const pixelsInStrip = decoded.length / 3
      for (let i = 0; i < pixelsInStrip; i++) {
        const outIdx = (row * width + i) * 4
        if (outIdx + 3 < output.length) {
          output[outIdx] = Math.max(0, Math.min(1, (decoded[i * 3] - blackLevel) / range))
          output[outIdx + 1] = Math.max(0, Math.min(1, (decoded[i * 3 + 1] - blackLevel) / range))
          output[outIdx + 2] = Math.max(0, Math.min(1, (decoded[i * 3 + 2] - blackLevel) / range))
          output[outIdx + 3] = 1.0
        }
      }
      row += stripRows
    }
  }

  return output
}

interface HuffmanTable {
  maxCode: Int32Array
  valPtr: Int32Array
  values: Uint8Array
  minCode: Int32Array
}

function buildHuffmanTable(bits: Uint8Array, values: Uint8Array): HuffmanTable {
  const maxCode = new Int32Array(17)
  const valPtr = new Int32Array(17)
  const minCode = new Int32Array(17)

  let code = 0
  let ptr = 0
  for (let i = 1; i <= 16; i++) {
    minCode[i] = code
    valPtr[i] = ptr
    for (let j = 0; j < bits[i]; j++) {
      code++
      ptr++
    }
    maxCode[i] = code - 1
    code <<= 1
  }

  return { maxCode, valPtr, values, minCode }
}

function decodeLosslessJpegData(
  data: Uint8Array,
  _width: number,
  _height: number,
  _components: number,
): Int32Array {
  let pos = 0
  let precision = 16
  let frameWidth = _width
  let frameHeight = _height
  let frameComponents = _components
  const huffTables: HuffmanTable[] = []
  let predictor = 1
  let pointTransform = 0

  // Parse JPEG markers
  while (pos < data.length - 1) {
    if (data[pos] !== 0xFF) { pos++; continue }
    const marker = data[pos + 1]
    pos += 2

    if (marker === 0xD8) continue // SOI
    if (marker === 0xD9) break // EOI

    if (marker === 0xC3) {
      // SOF3 - lossless
      const len = (data[pos] << 8) | data[pos + 1]
      precision = data[pos + 2]
      frameHeight = (data[pos + 3] << 8) | data[pos + 4]
      frameWidth = (data[pos + 5] << 8) | data[pos + 6]
      frameComponents = data[pos + 7]
      pos += len
    } else if (marker === 0xC4) {
      // DHT
      const len = (data[pos] << 8) | data[pos + 1]
      let dhtPos = pos + 2
      const endPos = pos + len
      while (dhtPos < endPos) {
        const tableInfo = data[dhtPos++]
        const tableId = tableInfo & 0x0F
        const bits = new Uint8Array(17)
        let totalSymbols = 0
        for (let i = 1; i <= 16; i++) {
          bits[i] = data[dhtPos++]
          totalSymbols += bits[i]
        }
        const values = data.slice(dhtPos, dhtPos + totalSymbols)
        dhtPos += totalSymbols
        huffTables[tableId] = buildHuffmanTable(bits, values)
      }
      pos += len
    } else if (marker === 0xDA) {
      // SOS
      const len = (data[pos] << 8) | data[pos + 1]
      const compCount = data[pos + 2]
      // Skip component selectors
      const sosEnd = pos + 3 + compCount * 2
      predictor = data[sosEnd]
      pointTransform = data[sosEnd + 2]
      pos += len

      // Now decode the scan data
      return decodeScanData(
        data, pos, frameWidth, frameHeight, frameComponents,
        precision, predictor, pointTransform, huffTables,
      )
    } else {
      // Skip unknown marker
      if (pos + 1 < data.length) {
        const len = (data[pos] << 8) | data[pos + 1]
        pos += len
      }
    }
  }

  // Fallback - return zeros
  return new Int32Array(frameWidth * frameHeight * frameComponents)
}

// Huffman lookup: for every 16-bit window, the code length (high byte) and
// symbol (low byte) that the canonical bit-by-bit decode would produce.
// Entries of 0 mean "no code matched within 16 bits". Built by running the
// reference loop once per window, so decoding is exactly equivalent — just
// one table read per symbol instead of up to 16 single-bit reads.
const huffLutCache = new Map<string, Uint16Array>()

function getHuffmanLut(table: HuffmanTable): Uint16Array {
  const key = `${table.maxCode.join(',')}|${table.minCode.join(',')}|${table.valPtr.join(',')}|${table.values.join(',')}`
  let lut = huffLutCache.get(key)
  if (lut) return lut
  lut = new Uint16Array(65536)
  const { maxCode, valPtr, minCode, values } = table
  for (let w = 0; w < 65536; w++) {
    let code = 0
    for (let len = 1; len <= 16; len++) {
      code = (code << 1) | ((w >> (16 - len)) & 1)
      if (code <= maxCode[len]) {
        const sym = values[valPtr[len] + (code - minCode[len])] ?? 0
        lut[w] = (len << 8) | sym
        break
      }
    }
  }
  if (huffLutCache.size > 32) huffLutCache.clear()
  huffLutCache.set(key, lut)
  return lut
}

function decodeScanData(
  data: Uint8Array, startPos: number,
  width: number, height: number, components: number,
  precision: number, predictor: number, pointTransform: number,
  huffTables: HuffmanTable[],
): Int32Array {
  const output = new Int32Array(width * height * components)
  const dataLen = data.length
  let pos = startPos

  // Bit accumulator: the low `accBits` bits of `acc` are unread, MSB first.
  // Bytes are pulled with the same 0xFF 0x00 un-stuffing rule as before;
  // past the end of data we feed zeros (the old reader returned 0 bits).
  let acc = 0
  let accBits = 0

  const fill = (): void => {
    while (accBits <= 24) {
      let byte = 0
      if (pos < dataLen) {
        byte = data[pos++]
        if (byte === 0xFF && pos < dataLen && data[pos] === 0x00) pos++ // skip stuff byte
      }
      acc = ((acc << 8) | byte) >>> 0
      accBits += 8
    }
  }

  const readBits = (n: number): number => {
    if (n === 0) return 0
    if (n > 16) {
      // Only reachable with malformed tables; mirror the old bit-at-a-time math
      let value = 0
      for (let i = 0; i < n; i++) value = (value << 1) | readBits(1)
      return value
    }
    if (accBits < n) fill()
    accBits -= n
    return (acc >>> accBits) & ((1 << n) - 1)
  }

  // Per-component Huffman LUTs (same table choice as before: min(c, last))
  const luts: (Uint16Array | null)[] = []
  for (let c = 0; c < components; c++) {
    const table = huffTables[Math.min(c, huffTables.length - 1)]
    luts.push(table ? getHuffmanLut(table) : null)
  }

  const decodeDifference = (lut: Uint16Array): number => {
    if (accBits < 16) fill()
    const entry = lut[(acc >>> (accBits - 16)) & 0xFFFF]
    let category: number
    if (entry === 0) {
      accBits -= 16 // no code within 16 bits: old decoder consumed 16 bits, returned 0
      category = 0
    } else {
      accBits -= entry >> 8
      category = entry & 0xFF
    }
    if (category === 0) return 0
    const bits = readBits(category)
    // Sign extend
    if (bits < (1 << (category - 1))) {
      return bits - (1 << category) + 1
    }
    return bits
  }

  const initialPredictor = 1 << (precision - pointTransform - 1)
  const mask = (1 << precision) - 1
  const rowStride = width * components

  for (let y = 0; y < height; y++) {
    const rowBase = y * rowStride
    for (let x = 0; x < width; x++) {
      const pixBase = rowBase + x * components
      for (let c = 0; c < components; c++) {
        const idx = pixBase + c
        const lut = luts[c]
        if (!lut) {
          output[idx] = 0
          continue
        }

        const diff = decodeDifference(lut)
        let pred: number

        if (x === 0 && y === 0) {
          pred = initialPredictor
        } else if (y === 0) {
          pred = output[idx - components]
        } else if (x === 0) {
          pred = output[idx - rowStride]
        } else {
          const ra = output[idx - components] // left
          const rb = output[idx - rowStride] // above
          const rc = output[idx - rowStride - components] // upper-left

          switch (predictor) {
            case 1: pred = ra; break
            case 2: pred = rb; break
            case 3: pred = rc; break
            case 4: pred = ra + rb - rc; break
            case 5: pred = ra + ((rb - rc) >> 1); break
            case 6: pred = rb + ((ra - rc) >> 1); break
            case 7: pred = (ra + rb) >> 1; break
            default: pred = ra
          }
        }

        output[idx] = (pred + diff) & mask
      }
    }
  }

  return output
}

async function readDeflateCompressed(buffer: ArrayBuffer, meta: DngMetadata): Promise<Float32Array> {
  const offsets = meta.stripOffsets.length ? meta.stripOffsets : meta.tileOffsets
  const counts = meta.stripByteCounts.length ? meta.stripByteCounts : meta.tileByteCounts
  const { width, height, samplesPerPixel, bitsPerSample } = meta
  const channels = samplesPerPixel === 1 ? 1 : 3
  const blackLevel = meta.blackLevel[0] || 0
  const whiteLevel = meta.whiteLevel[0] || ((1 << bitsPerSample) - 1)
  const range = whiteLevel - blackLevel

  // Decompress all strips/tiles first
  const allDecompressed: Uint8Array[] = []
  for (let s = 0; s < offsets.length; s++) {
    const compressed = new Uint8Array(buffer, offsets[s], counts[s])
    const ds = new DecompressionStream('deflate')
    const writer = ds.writable.getWriter()
    writer.write(compressed)
    writer.close()
    const reader = ds.readable.getReader()
    const chunks: Uint8Array[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }
    const decompressed = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0))
    let offset = 0
    for (const chunk of chunks) {
      decompressed.set(chunk, offset)
      offset += chunk.length
    }
    allDecompressed.push(decompressed)
  }

  const bytesPerSample = Math.ceil(bitsPerSample / 8)

  if (channels === 1) {
    // Single-channel Bayer mosaic
    const output = new Float32Array(width * height)
    let outIdx = 0
    for (const decompressed of allDecompressed) {
      const dv = new DataView(decompressed.buffer)
      for (let i = 0; i < decompressed.length; i += bytesPerSample) {
        const value = bytesPerSample === 1 ? dv.getUint8(i) : dv.getUint16(i, true)
        if (outIdx < output.length) {
          output[outIdx++] = Math.max(0, Math.min(1, (value - blackLevel) / range))
        }
      }
    }
    return output
  }

  // 3-channel linear DNG — output as RGBA
  const output = new Float32Array(width * height * 4)
  let pixelIdx = 0
  let channelInPixel = 0
  for (const decompressed of allDecompressed) {
    const dv = new DataView(decompressed.buffer)
    for (let i = 0; i < decompressed.length; i += bytesPerSample) {
      const value = bytesPerSample === 1 ? dv.getUint8(i) : dv.getUint16(i, true)
      const outIdx = pixelIdx * 4 + channelInPixel
      if (outIdx < output.length) {
        output[outIdx] = Math.max(0, Math.min(1, (value - blackLevel) / range))
      }
      channelInPixel++
      if (channelInPixel === 3) {
        output[pixelIdx * 4 + 3] = 1.0
        channelInPixel = 0
        pixelIdx++
      }
    }
  }
  // Fill alpha for any remaining pixel
  if (channelInPixel > 0) {
    output[pixelIdx * 4 + 3] = 1.0
  }

  return output
}
