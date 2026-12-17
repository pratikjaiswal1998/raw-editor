import { useEffect, useRef } from 'react'
import { useEditorStore } from '../state/editor-store'
import { triggerFileInput } from '../utils/file-io'
import { saveRecentFile } from '../utils/recent-files'
import { RecentDropdown } from './RecentDropdown'
import { SRGB_TO_LINEAR_LUT } from '../raw/dng-parser'
import type { WorkerResponse } from '../raw/raw-worker'

// Map EXIF orientation to rotation degrees
function exifOrientationToRotation(orientation: number): number {
  switch (orientation) {
    case 3: return 180
    case 6: return 90
    case 8: return 270
    default: return 0
  }
}

const ACCEPT_TYPES = [{ description: 'Image files', accept: { 'image/*': ['.dng', '.jpg', '.jpeg', '.png', '.tiff', '.tif', '.heic', '.heif', '.webp', '.avif', '.bmp', '.gif', '.svg'] as `.${string}`[] } }]
const ACCEPT_STRING = '.dng,.DNG,.jpg,.jpeg,.png,.tiff,.tif,.heic,.heif,.webp,.avif,.bmp,.gif,.svg'

// Module-level worker instance (reused across opens)
let rawWorker: Worker | null = null

function getRawWorker(): Worker {
  if (!rawWorker) {
    rawWorker = new Worker(new URL('../raw/raw-worker.ts', import.meta.url), { type: 'module' })
  }
  return rawWorker
}

const WORKER_TIMEOUT = 30_000 // 30s timeout

function processFileInWorker(file: File): Promise<{ data: Float32Array; width: number; height: number; orientation: number }> {
  return new Promise((resolve, reject) => {
    const worker = getRawWorker()
    // On timeout, kill the worker: otherwise it keeps decoding in the
    // background (burning CPU and holding hundreds of MB) while the
    // main-thread fallback runs, and its late reply could be mistaken for the
    // answer to the next open. A fresh worker is created on the next open.
    const discardWorker = () => {
      worker.terminate()
      if (rawWorker === worker) rawWorker = null
    }
    const timer = setTimeout(() => {
      discardWorker()
      reject(new Error('timeout'))
    }, WORKER_TIMEOUT)

    worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      clearTimeout(timer)
      if ('error' in e.data) {
        reject(new Error(e.data.error))
      } else {
        resolve(e.data)
      }
    }
    worker.onerror = (err) => {
      clearTimeout(timer)
      discardWorker()
      reject(new Error(err.message || 'Worker error'))
    }
    file.arrayBuffer().then((buffer) => {
      worker.postMessage({ buffer, fileName: file.name }, [buffer])
    }).catch((err) => { clearTimeout(timer); reject(err) })
  })
}

// Main-thread fallback for when the worker fails or times out
const MAX_PIXELS = 8_000_000
async function processFileOnMainThread(file: File): Promise<{ data: Float32Array; width: number; height: number; orientation: number }> {
  const blob = new Blob([await file.arrayBuffer()], { type: file.type })
  const bitmap = await createImageBitmap(blob)
  let w = bitmap.width
  let h = bitmap.height

  if (w * h > MAX_PIXELS) {
    const scale = Math.sqrt(MAX_PIXELS / (w * h))
    w = Math.round(w * scale)
    h = Math.round(h * scale)
  }

  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(bitmap, 0, 0, w, h)
  bitmap.close()
  const imgData = ctx.getImageData(0, 0, w, h)
  const pixels = imgData.data
  const lut = SRGB_TO_LINEAR_LUT

  const floats = new Float32Array(w * h * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    floats[i] = lut[pixels[i]]
    floats[i + 1] = lut[pixels[i + 1]]
    floats[i + 2] = lut[pixels[i + 2]]
    floats[i + 3] = 1.0
  }

  return { data: floats, width: w, height: h, orientation: 1 }
}

export function Toolbar() {
  const fileName = useEditorStore((s) => s.fileName)
  const setImage = useEditorStore((s) => s.setImage)
  const setLoading = useEditorStore((s) => s.setLoading)
  const undo = useEditorStore((s) => s.undo)
  const redo = useEditorStore((s) => s.redo)
  const historyIndex = useEditorStore((s) => s.historyIndex)
  const historyLength = useEditorStore((s) => s.history.length)
  const toggleHistogram = useEditorStore((s) => s.toggleHistogram)
  const rotateImage = useEditorStore((s) => s.rotateImage)

  const loadFile = async (file: File, handle: FileSystemFileHandle | null) => {
    // Only show loading AFTER user has selected a file
    setLoading(true)

    const storeBefore = useEditorStore.getState()
    const isRestore = file.name === storeBefore.fileName && storeBefore.originalImage === null

    let result: { data: Float32Array; width: number; height: number; orientation: number }
    try {
      result = await processFileInWorker(file)
    } catch {
      // Worker failed or timed out — fall back to main thread
      result = await processFileOnMainThread(file)
    }
    setImage(result.data, result.width, result.height, file.name)

    let finalRotation = isRestore ? storeBefore.rotation : 0
    if (!isRestore) {
      const autoRotation = exifOrientationToRotation(result.orientation)
      if (autoRotation !== 0) {
        useEditorStore.setState({ rotation: autoRotation })
        finalRotation = autoRotation
      }
    }

    // Save/update recent entry
    const storeAfter = useEditorStore.getState()
    await saveRecentFile({
      fileName: file.name,
      openedAt: Date.now(),
      handle,
      adjustments: isRestore ? storeBefore.adjustments : storeAfter.adjustments,
      masks: isRestore ? storeBefore.masks : [],
      rotation: finalRotation,
    })
  }

  const handleOpen = async () => {
    try {
      let file: File
      let handle: FileSystemFileHandle | null = null

      if (window.showOpenFilePicker) {
        try {
          const [h] = await window.showOpenFilePicker({ types: ACCEPT_TYPES })
          handle = h
          file = await h.getFile()
        } catch (e) {
          if ((e as Error).name === 'AbortError') return
          throw e
        }
      } else {
        const f = await triggerFileInput(ACCEPT_STRING)
        if (!f) return
        file = f
      }

      await loadFile(file, handle)
    } catch (e) {
      alert(`Failed to load image: ${e instanceof Error ? e.message : e}`)
    } finally {
      setLoading(false)
    }
  }

  // Native Mac wrapper hook: when a file is opened from Finder ("Open With",
  // drag onto the Dock icon), the app hands the File over through this.
  // Absent in normal browsers — nothing calls it there.
  const loadFileRef = useRef(loadFile)
  loadFileRef.current = loadFile
  useEffect(() => {
    window.__rawEditorOpenFile = async (file: File) => {
      try {
        await loadFileRef.current(file, null)
      } catch (e) {
        alert(`Failed to load image: ${e instanceof Error ? e.message : e}`)
      } finally {
        useEditorStore.getState().setLoading(false)
      }
    }
    return () => { delete window.__rawEditorOpenFile }
  }, [])

  return (
    <div className="toolbar">
      <div className="toolbar-left">
        <button className="toolbar-btn toolbar-btn--primary" onClick={() => void handleOpen()} title="Open file">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <span className="toolbar-label">Open</span>
        </button>
        <RecentDropdown />
      </div>

      <div className="toolbar-center">
        {fileName && <span className="toolbar-filename">{fileName}</span>}
      </div>

      <div className="toolbar-right">
        <button
          className="toolbar-btn"
          onClick={undo}
          disabled={historyIndex < 0}
          title="Undo (Z)"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M3 7v6h6" /><path d="M3 13a9 9 0 1 0 3-7.7L3 7" />
          </svg>
        </button>
        <button
          className="toolbar-btn"
          onClick={redo}
          disabled={historyIndex >= historyLength - 1}
          title="Redo (X)"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ transform: 'scaleX(-1)' }}>
            <path d="M3 7v6h6" /><path d="M3 13a9 9 0 1 0 3-7.7L3 7" />
          </svg>
        </button>
        <button className="toolbar-btn" onClick={rotateImage} title="Rotate 90°">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M21 2v6h-6" /><path d="M21 8A9 9 0 0 0 6.67 5.27L3 9" /><path d="M3 22v-6h6" /><path d="M3 16a9 9 0 0 0 14.33 2.73L21 15" />
          </svg>
        </button>
        <button className="toolbar-btn" onClick={toggleHistogram} title="Toggle histogram">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="3" y="12" width="4" height="8" /><rect x="10" y="6" width="4" height="14" /><rect x="17" y="2" width="4" height="18" />
          </svg>
        </button>
      </div>
    </div>
  )
}
