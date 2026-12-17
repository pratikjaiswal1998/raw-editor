import { useRef, useEffect, useCallback } from 'react'
import { RenderPipeline } from '../engine/pipeline'
import { useEditorStore } from '../state/editor-store'
import { MaskOverlay } from './MaskOverlay'
import type { MaskAdjustments, MaskShape } from '../masks/types'

let pipeline: RenderPipeline | null = null

export function getPipeline(): RenderPipeline | null {
  return pipeline
}

// Module-level mask worker
const maskWorker = new Worker(new URL('../masks/mask-worker.ts', import.meta.url), { type: 'module' })

// Zoom change for one wheel event.
// A mouse wheel sends one event per notch: keep the original 10% step for
// those (legacy wheelDelta is a multiple of 120, or deltaMode is lines/pages).
// Trackpads, Magic Mouse and smooth-scrolling utilities instead send dozens of
// small pixel deltas per gesture plus momentum; a fixed 10% per event shot the
// zoom straight to its 0.1×/10× limits, so scale those by distance travelled.
// ctrlKey + wheel is a trackpad pinch in Chromium/Firefox.
function wheelZoomFactor(e: WheelEvent): number {
  if (e.deltaY === 0) return 1 // horizontal-only scroll: no zoom
  const legacyDelta = (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY
  const isNotch = e.deltaMode !== 0 ||
    (typeof legacyDelta === 'number' && legacyDelta !== 0 && legacyDelta % 120 === 0)
  if (isNotch && !e.ctrlKey) return e.deltaY > 0 ? 0.9 : 1.1
  const px = Math.max(-100, Math.min(100, e.deltaY))
  return Math.exp(-px * (e.ctrlKey ? 0.01 : 0.0015))
}

interface MaskPayload {
  masks: { shape: MaskShape; inverted: boolean }[]
  width: number
  height: number
}

export function Canvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const rafRef = useRef<number>(0)

  // Coalesce mask-worker calls: at most one message in-flight at any time.
  // While the worker is busy, incoming shape updates overwrite `pending`
  // so the worker always processes the *latest* shape on its next cycle
  // instead of serving a stale backlog. This is what makes mask drags
  // feel snappy on large (8MP+) images.
  const workerBusyRef = useRef(false)
  const pendingPayloadRef = useRef<MaskPayload | null>(null)
  // Geometry signature of the last rasterized mask set. Mask *adjustment*
  // edits (exposure, HSL… on a mask) also replace the `masks` array, but they
  // don't change any raster — skip re-rasterizing and re-uploading then.
  const maskGeometryKeyRef = useRef<string | null>(null)

  const originalImage = useEditorStore((s) => s.originalImage)
  const fileName = useEditorStore((s) => s.fileName)
  const imageWidth = useEditorStore((s) => s.imageWidth)
  const imageHeight = useEditorStore((s) => s.imageHeight)
  const masks = useEditorStore((s) => s.masks)
  const showBeforeAfter = useEditorStore((s) => s.showBeforeAfter)
  const zoom = useEditorStore((s) => s.zoom)
  const panX = useEditorStore((s) => s.panX)
  const panY = useEditorStore((s) => s.panY)

  // Initialize pipeline
  useEffect(() => {
    if (!canvasRef.current) return
    pipeline = new RenderPipeline(canvasRef.current)
    return () => {
      pipeline?.destroy()
      pipeline = null
    }
  }, [])

  // Upload image when it changes
  useEffect(() => {
    if (!pipeline || !originalImage) return
    pipeline.uploadImage(originalImage, imageWidth, imageHeight)
    // uploadImage drops all mask layers, so the mask effect below (which runs
    // after this one) must rasterize again even if the geometry is unchanged.
    maskGeometryKeyRef.current = null
  }, [originalImage, imageWidth, imageHeight])

  // Helper: send a payload to the worker, coalescing if one is already in flight
  const postMaskPayload = useCallback((payload: MaskPayload) => {
    if (workerBusyRef.current) {
      // Overwrite any pending payload — we only ever care about the latest shape
      pendingPayloadRef.current = payload
      return
    }
    workerBusyRef.current = true
    maskWorker.postMessage(payload)
  }, [])

  // Register the worker response handler exactly once; it drains the
  // pending payload ref if any updates came in while it was busy.
  useEffect(() => {
    maskWorker.onmessage = (e: MessageEvent) => {
      if (pipeline) {
        const data = e.data as { rasters: (Uint8Array | ArrayBuffer)[] }
        const rasters = data.rasters.map((r) =>
          r instanceof ArrayBuffer ? new Uint8Array(r) : (r as Uint8Array),
        )
        pipeline.updateMaskLayers(rasters)
        cancelAnimationFrame(rafRef.current)
        rafRef.current = requestAnimationFrame(render)
      }

      // Drain pending: if drags happened while we were rasterizing, send the
      // most recent one now. Otherwise clear the busy flag.
      if (pendingPayloadRef.current) {
        const next = pendingPayloadRef.current
        pendingPayloadRef.current = null
        // workerBusyRef stays true — we're immediately posting again
        maskWorker.postMessage(next)
      } else {
        workerBusyRef.current = false
      }
    }
    return () => { maskWorker.onmessage = null }
  }, [])

  // Trigger mask rasterization when masks change — via the coalescing queue
  useEffect(() => {
    if (!pipeline || !originalImage) return

    const enabledMasks = masks.filter((m) => m.enabled)

    if (enabledMasks.length === 0) {
      // Clear any in-flight/pending work, then immediately drop mask layers
      pendingPayloadRef.current = null
      maskGeometryKeyRef.current = null
      pipeline.updateMaskLayers([])
      return
    }

    const payload: MaskPayload = {
      masks: enabledMasks.map((m) => ({ shape: m.shape, inverted: m.inverted })),
      width: imageWidth,
      height: imageHeight,
    }
    const key = JSON.stringify(payload)
    if (key === maskGeometryKeyRef.current) return
    maskGeometryKeyRef.current = key

    postMaskPayload(payload)
  }, [masks, imageWidth, imageHeight, originalImage, postMaskPayload])

  // Render loop — reads from store directly to avoid closure dependencies
  const render = useCallback(() => {
    if (!pipeline || !containerRef.current) return

    // Read current state directly from store (no closure dependency)
    const state = useEditorStore.getState()
    if (!state.originalImage) return

    const container = containerRef.current
    const dpr = window.devicePixelRatio || 1
    const { imageWidth, imageHeight, rotation, zoom, masks, adjustments, showBeforeAfter } = state

    const isRotated = rotation === 90 || rotation === 270
    const effectiveW = isRotated ? imageHeight : imageWidth
    const effectiveH = isRotated ? imageWidth : imageHeight
    const containerW = container.clientWidth
    const containerH = container.clientHeight
    const aspectRatio = effectiveW / effectiveH
    let displayW: number, displayH: number

    if (containerW / containerH > aspectRatio) {
      displayH = containerH
      displayW = containerH * aspectRatio
    } else {
      displayW = containerW
      displayH = containerW / aspectRatio
    }

    let canvasW = Math.round(displayW * dpr * zoom)
    let canvasH = Math.round(displayH * dpr * zoom)

    // Cap the backing store: pixels beyond the image's native resolution (or
    // 4096px) add no detail, and an uncapped dpr×zoom allocation can exhaust
    // GPU memory and lose the WebGL context on phones.
    const maxW = Math.min(effectiveW, 4096)
    const maxH = Math.min(effectiveH, 4096)
    const cap = Math.min(1, maxW / canvasW, maxH / canvasH)
    if (cap < 1) {
      canvasW = Math.round(canvasW * cap)
      canvasH = Math.round(canvasH * cap)
    }

    // Each enabled mask gets its own composite pass with its own adjustments
    const enabledMasks = masks.filter((m) => m.enabled)
    const maskLayerAdjustments: MaskAdjustments[] = enabledMasks.map((m) => m.adjustments)

    pipeline.render(adjustments, maskLayerAdjustments, canvasW, canvasH, showBeforeAfter, rotation)
  }, []) // Empty deps — reads from store directly

  // Subscribe to store changes and re-render
  useEffect(() => {
    // Render once immediately
    const frame = requestAnimationFrame(render)

    // Re-render only when something the GPU pass reads changes — not on
    // UI-only updates (active tab, loading flag, history, histogram toggle,
    // active mask selection, pan which is a CSS transform).
    const unsub = useEditorStore.subscribe((s, prev) => {
      if (
        s.originalImage === prev.originalImage &&
        s.imageWidth === prev.imageWidth &&
        s.imageHeight === prev.imageHeight &&
        s.adjustments === prev.adjustments &&
        s.masks === prev.masks &&
        s.rotation === prev.rotation &&
        s.zoom === prev.zoom &&
        s.showBeforeAfter === prev.showBeforeAfter
      ) return
      cancelAnimationFrame(rafRef.current)
      rafRef.current = requestAnimationFrame(render)
    })

    return () => {
      cancelAnimationFrame(frame)
      cancelAnimationFrame(rafRef.current)
      unsub()
    }
  }, [render])

  // Re-render when the container resizes (bottom-sheet drag, orientation
  // change, URL bar show/hide) — store subscriptions can't see layout changes,
  // so without this the backing resolution goes stale until the next edit.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = requestAnimationFrame(render)
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [render])

  // Touch/mouse pan and zoom
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    let lastTouchDist = 0
    let lastTouchX = 0
    let lastTouchY = 0
    let isPanning = false

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault()
      const store = useEditorStore.getState()
      store.setZoom(store.zoom * wheelZoomFactor(e))
    }

    // Trackpad pinch in Safari / WKWebView arrives as WebKit gesture events
    // (scale is relative to the start of the pinch). On iOS the same pinch
    // also fires touch events, which already zoom — skip gestures while
    // fingers are down so the zoom isn't applied twice.
    let touchesDown = 0
    let gestureStartZoom = 1
    const handleGestureStart = (e: Event) => {
      if (touchesDown > 0) return
      e.preventDefault()
      gestureStartZoom = useEditorStore.getState().zoom
    }
    const handleGestureChange = (e: Event) => {
      if (touchesDown > 0) return
      e.preventDefault()
      const scale = (e as Event & { scale?: number }).scale
      if (typeof scale === 'number' && scale > 0) {
        useEditorStore.getState().setZoom(gestureStartZoom * scale)
      }
    }

    const handleTouchStart = (e: TouchEvent) => {
      touchesDown = e.touches.length
      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX
        const dy = e.touches[0].clientY - e.touches[1].clientY
        lastTouchDist = Math.sqrt(dx * dx + dy * dy)
      } else if (e.touches.length === 1) {
        isPanning = true
        lastTouchX = e.touches[0].clientX
        lastTouchY = e.touches[0].clientY
      }
    }

    const handleTouchMove = (e: TouchEvent) => {
      e.preventDefault()
      const store = useEditorStore.getState()

      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX
        const dy = e.touches[0].clientY - e.touches[1].clientY
        const dist = Math.sqrt(dx * dx + dy * dy)
        if (lastTouchDist > 0) {
          store.setZoom(store.zoom * (dist / lastTouchDist))
        }
        lastTouchDist = dist
      } else if (e.touches.length === 1 && isPanning && store.zoom > 1) {
        const dx = e.touches[0].clientX - lastTouchX
        const dy = e.touches[0].clientY - lastTouchY
        store.setPan(store.panX + dx, store.panY + dy)
        lastTouchX = e.touches[0].clientX
        lastTouchY = e.touches[0].clientY
      }
    }

    const handleTouchEnd = (e: TouchEvent) => {
      touchesDown = e.touches.length
      lastTouchDist = 0
      isPanning = false
    }

    canvas.addEventListener('wheel', handleWheel, { passive: false })
    canvas.addEventListener('gesturestart', handleGestureStart, { passive: false })
    canvas.addEventListener('gesturechange', handleGestureChange, { passive: false })
    canvas.addEventListener('touchstart', handleTouchStart, { passive: true })
    canvas.addEventListener('touchmove', handleTouchMove, { passive: false })
    canvas.addEventListener('touchend', handleTouchEnd, { passive: true })
    canvas.addEventListener('touchcancel', handleTouchEnd, { passive: true })

    return () => {
      canvas.removeEventListener('wheel', handleWheel)
      canvas.removeEventListener('gesturestart', handleGestureStart)
      canvas.removeEventListener('gesturechange', handleGestureChange)
      canvas.removeEventListener('touchstart', handleTouchStart)
      canvas.removeEventListener('touchmove', handleTouchMove)
      canvas.removeEventListener('touchend', handleTouchEnd)
      canvas.removeEventListener('touchcancel', handleTouchEnd)
    }
  }, [])

  // Zoom commands for the native Mac app's View menu (⌘+ / ⌘− / ⌘0).
  useEffect(() => {
    window.__rawEditorZoom = (action) => {
      const store = useEditorStore.getState()
      if (action === 'fit') {
        store.setZoom(1)
        store.setPan(0, 0)
      } else {
        store.setZoom(store.zoom * (action === 'in' ? 1.25 : 0.8))
      }
    }
    return () => { delete window.__rawEditorZoom }
  }, [])

  // Long press for before/after
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    let pressTimer: ReturnType<typeof setTimeout>

    const handleDown = () => {
      pressTimer = setTimeout(() => {
        useEditorStore.getState().setShowBeforeAfter(true)
      }, 300)
    }

    const handleUp = () => {
      clearTimeout(pressTimer)
      useEditorStore.getState().setShowBeforeAfter(false)
    }

    canvas.addEventListener('mousedown', handleDown)
    canvas.addEventListener('mouseup', handleUp)
    canvas.addEventListener('mouseleave', handleUp)

    return () => {
      canvas.removeEventListener('mousedown', handleDown)
      canvas.removeEventListener('mouseup', handleUp)
      canvas.removeEventListener('mouseleave', handleUp)
    }
  }, [])

  return (
    <div
      ref={containerRef}
      className="canvas-container"
      style={{
        flex: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
        background: 'var(--bg-canvas)',
        touchAction: 'none',
        position: 'relative',
      }}
    >
      <canvas
        ref={canvasRef}
        style={{
          maxWidth: '100%',
          maxHeight: '100%',
          objectFit: 'contain',
          transform: `scale(${zoom}) translate(${panX}px, ${panY}px)`,
          transformOrigin: 'center',
          imageRendering: zoom > 2 ? 'pixelated' : 'auto',
        }}
      />
      <MaskOverlay containerRef={containerRef} />
      {!originalImage && (
        <div className="canvas-empty-state">
          <svg className="canvas-empty-icon" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
            <circle cx="8.5" cy="8.5" r="1.5"/>
            <polyline points="21 15 16 10 5 21"/>
          </svg>
          {fileName ? (
            <>
              <span className="canvas-empty-text">Re-open <strong>{fileName}</strong> to restore your edits</span>
              <span className="canvas-empty-subtext">Your adjustments are saved — the image is never stored for privacy</span>
            </>
          ) : (
            <span className="canvas-empty-text">Open a RAW or JPEG file to begin</span>
          )}
        </div>
      )}
      {showBeforeAfter && (
        <div className="canvas-badge">ORIGINAL</div>
      )}
    </div>
  )
}
