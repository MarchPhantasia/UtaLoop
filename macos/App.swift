import AppKit
import WebKit

@main
@MainActor
final class UtaLoopApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private var window: NSWindow!
    private var browser: WKWebView?
    private var services: DesktopServices?
    private var startup: Task<Void, Never>?
    private var downloads: [ObjectIdentifier: PendingDownload] = [:]
    private let status = NSTextField(wrappingLabelWithString: "")
    private lazy var retry = NSButton(title: "重试", target: self, action: #selector(start))

    static func main() {
        let application = NSApplication.shared
        let delegate = UtaLoopApp()
        application.setActivationPolicy(.regular)
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenu()
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "UtaLoop"
        window.minSize = NSSize(width: 480, height: 560)
        window.isReleasedWhenClosed = false
        window.center()
        start()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ application: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) {
        shutdown()
    }

    @objc private func start() {
        shutdown()
        showStatus("正在打开 UtaLoop…")
        startup = Task {
            do {
                guard let resources = Bundle.main.resourceURL else { throw DesktopError("找不到 UtaLoop 应用资源。") }
                let services = try DesktopServices(resources: resources) { [weak self] error in self?.fail(error) }
                self.services = services
                try await services.start()
                try Task.checkCancellation()
                let configuration = WKWebViewConfiguration()
                configuration.websiteDataStore = .default()
                configuration.mediaTypesRequiringUserActionForPlayback = []
                let view = WKWebView(frame: .zero, configuration: configuration)
                view.navigationDelegate = self
                view.uiDelegate = self
                browser = view
                window.contentView = view
                view.load(URLRequest(url: DesktopServices.origin))
            } catch {
                if !Task.isCancelled { fail(error) }
            }
        }
    }

    private func fail(_ error: Error) {
        shutdown()
        showStatus(error.localizedDescription, retryable: true)
    }

    private func shutdown() {
        startup?.cancel()
        startup = nil
        browser?.navigationDelegate = nil
        browser?.uiDelegate = nil
        browser?.stopLoading()
        if browser != nil { window.contentView = NSView() }
        browser = nil
        services?.stop()
        services = nil
        for item in downloads.values { try? FileManager.default.removeItem(at: item.directory) }
        downloads.removeAll()
    }

    private func showStatus(_ message: String, retryable: Bool = false) {
        status.stringValue = message
        status.alignment = .center
        status.textColor = .secondaryLabelColor
        retry.bezelStyle = .rounded
        retry.isHidden = !retryable
        let view = NSView()
        let column = NSStackView(views: [status, retry])
        column.orientation = .vertical
        column.alignment = .centerX
        column.spacing = 14
        column.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(column)
        NSLayoutConstraint.activate([
            column.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            column.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            column.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, constant: -64)
        ])
        window.contentView = view
    }

    private func isAppURL(_ url: URL) -> Bool {
        let origin = DesktopServices.origin
        return url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port
            && url.user == nil && url.password == nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        let origin = action.sourceFrame.securityOrigin
        let fromApp = origin.protocol == "http" && origin.host == "127.0.0.1"
            && origin.port == DesktopServices.origin.port
        if action.shouldPerformDownload {
            let blobURL = url.scheme == "blob" ? URL(string: String(url.absoluteString.dropFirst(5))) : nil
            decisionHandler(fromApp && (isAppURL(url) || blobURL.map(isAppURL) == true) ? .download : .cancel)
        } else if isAppURL(url) {
            if action.targetFrame == nil {
                webView.load(action.request)
                decisionHandler(.cancel)
            } else {
                decisionHandler(.allow)
            }
        } else {
            if fromApp && action.navigationType == .linkActivated && ["http", "https"].contains(url.scheme ?? "") {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard webView === browser else { return }
        let nsError = error as NSError
        if (nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled)
            || (nsError.domain == "WebKitErrorDomain" && nsError.code == 102) { return }
        fail(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === browser { fail(DesktopError("练唱页面已停止。点击重试重新打开。")) }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
        guard let url = frame.request.url, isAppURL(url) else { completionHandler(nil); return }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { result in completionHandler(result == .OK ? panel.urls : nil) }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping @MainActor @Sendable (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        panel.nameFieldStringValue = (suggestedFilename as NSString).lastPathComponent
        panel.beginSheetModal(for: window) { [weak self] result in
            guard let self, result == .OK, let destination = panel.url else { completionHandler(nil); return }
            do {
                let files = FileManager.default
                let directory = try files.url(for: .itemReplacementDirectory, in: .userDomainMask,
                                              appropriateFor: destination.deletingLastPathComponent(), create: true)
                let item = PendingDownload(directory: directory, destination: destination,
                                           replaceExisting: files.fileExists(atPath: destination.path))
                self.downloads[ObjectIdentifier(download)] = item
                completionHandler(item.temporary)
            } catch {
                completionHandler(nil)
                self.showExportError(error)
            }
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let item = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        let files = FileManager.default
        defer { try? files.removeItem(at: item.directory) }
        do {
            if item.replaceExisting {
                _ = try files.replaceItemAt(item.destination, withItemAt: item.temporary)
            } else {
                try files.moveItem(at: item.temporary, to: item.destination)
            }
        } catch {
            showExportError(error)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard let item = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        try? FileManager.default.removeItem(at: item.directory)
        showExportError(error)
    }

    private func showExportError(_ error: Error) {
        let alert = NSAlert(error: error)
        alert.messageText = "导出失败"
        alert.beginSheetModal(for: window, completionHandler: nil)
    }

    private func installMenu() {
        let bar = NSMenu()
        let app = NSMenu(title: "UtaLoop")
        app.addItem(withTitle: "隐藏 UtaLoop", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(.separator())
        app.addItem(withTitle: "退出 UtaLoop", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = NSMenu(title: "编辑")
        for (title, command, key) in [
            ("撤销", "undo:", "z"), ("剪切", "cut:", "x"), ("复制", "copy:", "c"),
            ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a")
        ] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(command), keyEquivalent: key)
        }
        let windows = NSMenu(title: "窗口")
        windows.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        for menu in [app, edit, windows] {
            let item = NSMenuItem()
            item.submenu = menu
            bar.addItem(item)
        }
        NSApp.mainMenu = bar
        NSApp.windowsMenu = windows
    }
}

private struct PendingDownload {
    let directory: URL
    let destination: URL
    let replaceExisting: Bool
    var temporary: URL { directory.appendingPathComponent("download") }
}
