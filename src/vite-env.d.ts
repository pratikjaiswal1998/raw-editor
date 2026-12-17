/// <reference types="vite/client" />

declare module '*.glsl?raw' {
  const content: string
  export default content
}

// File System Access API — expose showOpenFilePicker as optional on window
// (TS DOM lib declares it as a global function, not as an optional Window property)
interface Window {
  showOpenFilePicker?: typeof showOpenFilePicker
}

// Set by the Toolbar; called by the native macOS wrapper to open a file
// handed over from Finder.
interface Window {
  __rawEditorOpenFile?: (file: File) => Promise<void>
}

// Set by Canvas; called by the native macOS wrapper's View menu.
interface Window {
  __rawEditorZoom?: (action: 'in' | 'out' | 'fit') => void
}
