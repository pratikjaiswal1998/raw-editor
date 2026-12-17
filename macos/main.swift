// RAW Editor — native macOS wrapper.
// Hosts the built web app (dist/) in a WKWebView, served from inside the app
// bundle through a custom URL scheme so module workers, IndexedDB and
// sessionStorage get a stable origin. Adds what a browser tab would give:
// file open panel, downloads (Save panel), alert/confirm, and "Open With"
// from Finder for DNG/JPEG/etc.

import AppKit
import UniformTypeIdentifiers
import WebKit

let appScheme = "rawedit"
let appHost = "app"
let basePath = "/raw-editor/"  // must match vite `base`

// MARK: - Scheme handler (serves dist/ and files handed over from Finder)

final class BundleSchemeHandler: NSObject, WKURLSchemeHandler {
    let root: URL
    private let lock = NSLock()
    private var externalFiles: [String: URL] = [:]

    init(root: URL) { self.root = root }

    func registerExternal(_ url: URL) -> String {
        let token = UUID().uuidString
        lock.lock(); externalFiles[token] = url; lock.unlock()
        return token
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        let path = url.path

        var fileURL: URL?
        if path.hasPrefix("/__external/") {
            let token = String(path.dropFirst("/__external/".count))
            lock.lock(); fileURL = externalFiles.removeValue(forKey: token); lock.unlock()
        } else {
            var rel = path.hasPrefix(basePath) ? String(path.dropFirst(basePath.count)) : String(path.drop(while: { $0 == "/" }))
            if rel.isEmpty || rel.hasSuffix("/") { rel += "index.html" }
            let candidate = root.appendingPathComponent(rel).standardizedFileURL
            if candidate.path.hasPrefix(root.standardizedFileURL.path) { fileURL = candidate }
        }

        guard let fileURL, let data = try? Data(contentsOf: fileURL, options: .mappedIfSafe) else {
            let resp = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: [:])!
            task.didReceive(resp)
            task.didFinish()
            return
        }
        let mime = UTType(filenameExtension: fileURL.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        let jsMime = ["js", "mjs"].contains(fileURL.pathExtension) ? "text/javascript" : mime
        let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
            "Content-Type": jsMime,
            "Content-Length": "\(data.count)",
            "Cache-Control": "no-cache",
        ])!
        task.didReceive(resp)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

// MARK: - Window controller

final class EditorWindowController: NSWindowController, WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate {
    let webView: WKWebView
    let schemeHandler: BundleSchemeHandler
    private var pageLoaded = false
    private var pendingOpens: [URL] = []

    init(distRoot: URL) {
        schemeHandler = BundleSchemeHandler(root: distRoot)
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(schemeHandler, forURLScheme: appScheme)
        config.websiteDataStore = .default()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        webView = WKWebView(frame: .zero, configuration: config)
        webView.isInspectable = true

        // A real title bar (not full-size content): the traffic lights get their
        // own strip instead of sitting on top of the web toolbar's Open button,
        // and the window can be dragged / double-click-zoomed by it. It's
        // transparent over a background matching the toolbar (--bg-secondary),
        // so it reads as one dark header.
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 800),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "RAW Editor"
        window.titlebarAppearsTransparent = true
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(srgbRed: 0x1E / 255, green: 0x1E / 255, blue: 0x21 / 255, alpha: 1)
        window.minSize = NSSize(width: 800, height: 560)
        window.contentView = webView
        window.collectionBehavior.insert(.fullScreenPrimary)
        super.init(window: window)
        placeWindow(window)

        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        webView.load(URLRequest(url: URL(string: "\(appScheme)://\(appHost)\(basePath)index.html")!))
    }

    required init?(coder: NSCoder) { fatalError() }

    // First launch: 85% of the screen's usable area (menu bar and Dock
    // excluded), centred — so it suits both a laptop and a big external
    // display. Later launches restore the last frame, clamped back on screen
    // in case the display it was on is gone or smaller.
    private func placeWindow(_ window: NSWindow) {
        let autosaveName = "RAWEditorWindow"
        window.setFrameAutosaveName(autosaveName)
        let restored = window.setFrameUsingName(autosaveName)
        guard let visible = (window.screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
        var frame = window.frame
        if !restored {
            frame.size = NSSize(width: (visible.width * 0.85).rounded(), height: (visible.height * 0.85).rounded())
            frame.origin = NSPoint(x: visible.midX - frame.width / 2, y: visible.midY - frame.height / 2)
        }
        frame.size.width = min(max(frame.width, window.minSize.width), visible.width)
        frame.size.height = min(max(frame.height, window.minSize.height), visible.height)
        frame.origin.x = min(max(frame.minX, visible.minX), visible.maxX - frame.width)
        frame.origin.y = min(max(frame.minY, visible.minY), visible.maxY - frame.height)
        window.setFrame(frame, display: false)
    }

    func zoomImage(_ action: String) {
        webView.evaluateJavaScript("window.__rawEditorZoom && window.__rawEditorZoom('\(action)')", completionHandler: nil)
    }

    // Open a file from Finder: serve it through the scheme handler and let the
    // page fetch it into a File, then run the normal open pipeline.
    func open(_ url: URL) {
        guard pageLoaded else { pendingOpens.append(url); return }
        let token = schemeHandler.registerExternal(url)
        let name = url.lastPathComponent
        let nameJSON = String(data: try! JSONSerialization.data(withJSONObject: [name]), encoding: .utf8)!
        let js = """
        (async () => {
          const [name] = \(nameJSON);
          for (let i = 0; i < 100 && !window.__rawEditorOpenFile; i++) await new Promise(r => setTimeout(r, 50));
          const blob = await (await fetch('/__external/\(token)')).blob();
          await window.__rawEditorOpenFile(new File([blob], name));
        })()
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: WKNavigationDelegate
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageLoaded = true
        let queued = pendingOpens
        pendingOpens.removeAll()
        queued.forEach(open)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload { decisionHandler(.download); return }
        if let url = action.request.url, let scheme = url.scheme, ["http", "https", "mailto"].contains(scheme),
           action.navigationType == .linkActivated {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    // MARK: WKDownloadDelegate — ask where to save exports
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        panel.directoryURL = FileManager.default.urls(for: .picturesDirectory, in: .userDomainMask).first
        panel.canCreateDirectories = true
        guard let window else { completionHandler(nil); return }
        panel.beginSheetModal(for: window) { result in
            guard result == .OK, let url = panel.url else { completionHandler(nil); return }
            try? FileManager.default.removeItem(at: url)  // user already confirmed overwrite
            completionHandler(url)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        NSLog("Download failed: \(error.localizedDescription)")
    }

    // MARK: WKUIDelegate — file picker and JS dialogs
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        // Test hook: `--pick <file>` (or `--pick CANCEL`) answers the page's
        // file picker after `--pick-delay` seconds (default 0.5) instead of
        // showing the panel, so the web Open button path can be tested.
        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--pick"), i + 1 < args.count {
            let delay = args.firstIndex(of: "--pick-delay").flatMap { $0 + 1 < args.count ? Double(args[$0 + 1]) : nil } ?? 0.5
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                completionHandler(args[i + 1] == "CANCEL" ? nil : [URL(fileURLWithPath: args[i + 1])])
            }
            return
        }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        guard let window else { completionHandler(nil); return }
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = "RAW Editor"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        guard let window else { alert.runModal(); completionHandler(); return }
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "RAW Editor"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        guard let window else { completionHandler(alert.runModal() == .alertFirstButtonReturn); return }
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // Big images can exhaust the web process; reload instead of showing a blank window.
        pageLoaded = false
        webView.reload()
    }
}

// MARK: - App delegate

final class AppDelegate: NSObject, NSApplicationDelegate {
    var controller: EditorWindowController?
    private var launchOpens: [URL] = []

    func applicationWillFinishLaunching(_ notification: Notification) {
        buildMenu()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let dist = Bundle.main.resourceURL?.appendingPathComponent("web") else { fatalError("missing web resources") }
        controller = EditorWindowController(distRoot: dist)
        controller?.showWindow(nil)
        launchOpens.forEach { controller?.open($0) }
        launchOpens.removeAll()
        // Test hook: `RAW Editor --open <file>`
        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--open"), i + 1 < args.count {
            controller?.open(URL(fileURLWithPath: args[i + 1]))
        }
        // Test hook: `--snapshot <out.png>` writes a window snapshot plus a
        // JSON status file (<out>.json) after 25 s (`--snapshot-delay <s>`), then quits.
        if let i = args.firstIndex(of: "--snapshot"), i + 1 < args.count, let controller {
            let out = URL(fileURLWithPath: args[i + 1])
            func seconds(_ flag: String, _ fallback: Double) -> Double {
                args.firstIndex(of: flag).flatMap { $0 + 1 < args.count ? Double(args[$0 + 1]) : nil } ?? fallback
            }
            // Optional `--eval <js>`: run in the page after 20 s (`--eval-delay <s>`)
            if let e = args.firstIndex(of: "--eval"), e + 1 < args.count {
                DispatchQueue.main.asyncAfter(deadline: .now() + seconds("--eval-delay", 20)) {
                    controller.webView.evaluateJavaScript(args[e + 1], completionHandler: nil)
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds("--snapshot-delay", 25)) {
                let js = """
                JSON.stringify({
                  openButton: (() => { const b = document.querySelector('.toolbar-btn--primary')?.getBoundingClientRect(); return b ? [b.left, b.top, b.width, b.height] : null })(),
                  viewport: [innerWidth, innerHeight],
                  zoomTransform: document.querySelector('.canvas-container canvas')?.style.transform ?? null,
                  evalResult: window.__evalResult ?? null,
                  fileName: document.querySelector('.toolbar-filename')?.textContent ?? null,
                  loading: !!document.querySelector('.loading-overlay'),
                  canvas: (() => { const c = document.querySelector('.canvas-container canvas'); return c ? [c.width, c.height] : null })(),
                  empty: !!document.querySelector('.canvas-empty-state'),
                })
                """
                controller.webView.evaluateJavaScript(js) { result, error in
                    var status = (result as? String) ?? "error: \(String(describing: error))"
                    if let window = controller.window {
                        // Window geometry (points, window coords, origin bottom-left)
                        func r(_ v: NSRect?) -> String { v.map { "[\(Int($0.minX)),\(Int($0.minY)),\(Int($0.width)),\(Int($0.height))]" } ?? "null" }
                        let close = window.standardWindowButton(.closeButton)
                        let zoom = window.standardWindowButton(.zoomButton)
                        let closeRect = close.flatMap { $0.superview?.convert($0.frame, to: nil) }
                        let zoomRect = zoom.flatMap { $0.superview?.convert($0.frame, to: nil) }
                        let webRect = controller.webView.convert(controller.webView.bounds, to: nil)
                        status += "\n{\"window\":\(r(window.frame)),\"screenVisible\":\(r(window.screen?.visibleFrame)),\"web\":\(r(webRect)),\"close\":\(r(closeRect)),\"zoomBtn\":\(r(zoomRect)),\"movable\":\(window.isMovable)}"
                        // Title bar strip as an image (the web content is drawn out of process, so it shows blank here)
                        if let frameView = window.contentView?.superview,
                           let rep = frameView.bitmapImageRepForCachingDisplay(in: frameView.bounds) {
                            frameView.cacheDisplay(in: frameView.bounds, to: rep)
                            try? rep.representation(using: .png, properties: [:])?.write(to: out.deletingPathExtension().appendingPathExtension("frame.png"))
                        }
                    }
                    try? status.write(to: out.appendingPathExtension("json"), atomically: true, encoding: .utf8)
                    controller.webView.takeSnapshot(with: nil) { image, _ in
                        if let tiff = image?.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                           let png = rep.representation(using: .png, properties: [:]) {
                            try? png.write(to: out)
                        }
                        NSApp.terminate(nil)
                    }
                }
            }
        }
        NSApp.activate()
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        if let controller { urls.forEach(controller.open) } else { launchOpens.append(contentsOf: urls) }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    @objc func openDocument(_ sender: Any?) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = false
        panel.allowedContentTypes = ["dng", "jpg", "jpeg", "png", "tif", "tiff", "heic", "heif", "webp", "avif", "bmp", "gif"]
            .compactMap { UTType(filenameExtension: $0) }
        if panel.runModal() == .OK, let url = panel.url { controller?.open(url) }
    }

    @objc func reloadPage(_ sender: Any?) { controller?.webView.reload() }
    @objc func zoomInImage(_ sender: Any?) { controller?.zoomImage("in") }
    @objc func zoomOutImage(_ sender: Any?) { controller?.zoomImage("out") }
    @objc func zoomToFit(_ sender: Any?) { controller?.zoomImage("fit") }

    private func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About RAW Editor", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide RAW Editor", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit RAW Editor", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        let fileItem = NSMenuItem()
        let fileMenu = NSMenu(title: "File")
        fileMenu.addItem(withTitle: "Open…", action: #selector(openDocument(_:)), keyEquivalent: "o")
        fileMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileItem.submenu = fileMenu
        main.addItem(fileItem)

        // Edit menu so copy/paste work in text fields (undo/redo stay with the app's own Z/X keys)
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        main.addItem(editItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        viewMenu.addItem(withTitle: "Zoom In", action: #selector(zoomInImage(_:)), keyEquivalent: "+")
        // ⌘= (no Shift) should zoom in too, like every other Mac app
        let zoomInAlt = viewMenu.addItem(withTitle: "Zoom In", action: #selector(zoomInImage(_:)), keyEquivalent: "=")
        zoomInAlt.isHidden = true
        zoomInAlt.allowsKeyEquivalentWhenHidden = true
        viewMenu.addItem(withTitle: "Zoom Out", action: #selector(zoomOutImage(_:)), keyEquivalent: "-")
        viewMenu.addItem(withTitle: "Fit in Window", action: #selector(zoomToFit(_:)), keyEquivalent: "0")
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "Reload", action: #selector(reloadPage(_:)), keyEquivalent: "r")
        viewMenu.items.last?.keyEquivalentModifierMask = [.command, .shift]
        viewMenu.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        viewMenu.items.last?.keyEquivalentModifierMask = [.command, .control]
        viewItem.submenu = viewMenu
        main.addItem(viewItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowItem.submenu = windowMenu
        main.addItem(windowItem)
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = main
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
