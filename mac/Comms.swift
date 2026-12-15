// The Mac app and browsers share the same per-user service. A preview never starts it.
import AppKit
import WebKit

private struct Service: Decodable {
    let running: Bool
    let workspace: String?
    let state: String
    let pending: Int
    let login: Bool

    var label: String {
        let labels = ["online": "Connected", "offline": "Reconnecting", "starting": "Connecting",
                      "stopped": "Service stopped", "hub-stopped": "Hub stopped", "no-workspace": "Set up comms",
                      "signed-out": "Sign in again"]
        let text = labels[state] ?? "Check connection"
        return running && workspace != nil ? workspace! + " · " + text : text
    }
}

private struct Launch: Decodable { let url: String }
private enum ManagerError: Error { case failed }

@MainActor
private final class Comms: NSObject, NSApplicationDelegate, WKNavigationDelegate, NSMenuDelegate {
    private var item: NSStatusItem!
    private var window: NSWindow!
    private var web: WKWebView!
    private var localURL: URL?
    private var preview = false
    private var generation = 0
    private var checking = false
    private var current: Service?
    private var poll: Timer?
    private let resources = Bundle.main.resourceURL!
    private var sample: URL { resources.appendingPathComponent("preview.html") }
    private var binary: URL { resources.appendingPathComponent("comms") }
    private let heading = NSMenuItem()
    private let pending = NSMenuItem()
    private let startup = NSMenuItem()
    private let service = NSMenuItem()

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        heading.title = "comms"
        heading.isEnabled = false
        menu.addItem(heading)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Open in browser", action: #selector(browser), keyEquivalent: "1").target = self
        menu.addItem(withTitle: "Open in app", action: #selector(show), keyEquivalent: "2").target = self
        pending.title = "Review routing"
        pending.target = self
        pending.action = #selector(routing)
        menu.addItem(pending)
        menu.addItem(.separator())
        startup.title = "Start at login"
        startup.target = self
        startup.action = #selector(toggleLogin)
        menu.addItem(startup)
        service.title = "Start service"
        service.target = self
        service.action = #selector(toggleService)
        menu.addItem(service)
        menu.addItem(withTitle: "Explore sample workspace", action: #selector(explore), keyEquivalent: "3").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit menu bar app", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q").target = NSApp
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.image = NSImage(systemSymbolName: "waveform", accessibilityDescription: "comms")
        item.button?.imagePosition = .imageLeading
        item.button?.toolTip = "comms"
        item.menu = menu
        let main = NSMenu()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Open in browser", action: #selector(browser), keyEquivalent: "1").target = self
        appMenu.addItem(withTitle: "Open in app", action: #selector(show), keyEquivalent: "2").target = self
        appMenu.addItem(withTitle: "Explore sample workspace", action: #selector(explore), keyEquivalent: "3").target = self
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit menu bar app", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        main.addItem(withTitle: "comms", action: nil, keyEquivalent: "").submenu = appMenu
        let edit = NSMenu(title: "Edit")
        for (label, action, key) in [("Undo","undo:","z"), ("Cut","cut:","x"), ("Copy","copy:","c"),
                                      ("Paste","paste:","v"), ("Select All","selectAll:","a")] {
            edit.addItem(withTitle: label, action: Selector(action), keyEquivalent: key)
        }
        main.addItem(withTitle: "Edit", action: nil, keyEquivalent: "").submenu = edit
        let windows = NSMenu(title: "Window")
        windows.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        main.addItem(withTitle: "Window", action: nil, keyEquivalent: "").submenu = windows
        NSApp.mainMenu = main

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1190, height: 795),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.contentMinSize = NSSize(width: 490, height: 490)
        window.contentView = web
        window.isReleasedWhenClosed = false
        window.center()

        if CommandLine.arguments.contains("--preview") { explore(); return }
        if CommandLine.arguments.contains("--background") { run(["start"]); return }
        if CommandLine.arguments.contains("--window") { show() } else { browser() }
    }

    // Only the bundled executable can handle an action. No shell, no PATH discovery
    // of comms, and no credential in process arguments or persistent web data.
    private func command(_ args: [String]) async throws -> Data {
        let path = binary
        return try await Task.detached {
            let process = Process()
            process.executableURL = path
            process.arguments = ["service"] + args + ["--json"]
            process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
            var env = ProcessInfo.processInfo.environment
            let home = NSHomeDirectory()
            env["PATH"] = ["/usr/bin", "/bin", "/usr/sbin", "/opt/homebrew/bin", "/usr/local/bin",
                           home + "/.local/bin", home + "/.npm-global/bin", env["PATH"] ?? ""]
                .filter { !$0.isEmpty }.joined(separator: ":")
            process.environment = env
            let pipe = Pipe()
            process.standardOutput = pipe
            process.standardInput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            try process.run()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            if process.terminationStatus != 0 { throw ManagerError.failed }
            return data
        }.value
    }

    private func present(_ title: String) {
        NSApp.setActivationPolicy(.regular)
        window.title = title
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func explore() {
        generation += 1
        preview = true
        poll?.invalidate()
        poll = nil
        current = nil
        startup.isHidden = true
        service.isHidden = true
        pending.isHidden = true
        heading.title = "Sample workspace"
        item.button?.title = ""
        item.button?.toolTip = heading.title
        present("comms · Sample workspace")
        web.loadFileURL(sample, allowingReadAccessTo: sample)
    }

    private func watch() {
        if poll != nil { return }
        poll = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refresh() }
        }
    }

    func menuWillOpen(_ menu: NSMenu) { if poll != nil { refresh() } }

    private func refresh() {
        guard !checking, poll != nil else { return }
        checking = true
        Task {
            defer { checking = false }
            do {
                let info = try JSONDecoder().decode(Service.self, from: await command(["status"]))
                guard poll != nil else { return }
                current = info
                heading.title = info.label
                item.button?.toolTip = info.label
                item.button?.title = info.pending > 0 ? " \(info.pending)" : ""
                pending.title = info.pending > 0 ? "Review routing (\(info.pending))" : "Review routing"
                pending.isHidden = !info.running
                startup.isHidden = false
                startup.state = info.login ? .on : .off
                service.isHidden = false
                service.title = info.running ? "Stop service" : "Start service"
            } catch {
                if poll != nil { heading.title = "Service unavailable" }
            }
        }
    }

    private func run(_ args: [String]) {
        watch()
        Task {
            do { _ = try await command(args) }
            catch { failure("Check your local settings and try again.") }
            refresh()
        }
    }

    @objc private func toggleService() {
        guard let info = current else { return }
        if !info.running { run(["start"]); return }
        let alert = NSAlert()
        alert.messageText = "Stop the background service?"
        alert.informativeText = "Local controls will disconnect. Your hosted hubs will keep running."
        alert.addButton(withTitle: "Stop service")
        alert.addButton(withTitle: "Cancel")
        if alert.runModal() == .alertFirstButtonReturn { run(["stop"]) }
    }
    @objc private func toggleLogin() {
        if let info = current { run(["login", info.login ? "off" : "on"]) }
    }
    // The CLI passes a private forwarding file to the system browser.
    @objc private func browser() { run(["open"]) }
    @objc private func routing() { run(["open", "--routing"]) }

    @objc private func show() {
        generation += 1
        let request = generation
        watch()
        Task {
            do {
                let data = try await command(["open", "--no-open"])
                let launch = try JSONDecoder().decode(Launch.self, from: data)
                guard request == generation else { return }
                guard let url = URL(string: launch.url),
                      url.scheme == "http", url.host == "127.0.0.1", url.port != nil,
                      url.user == nil, url.password == nil, url.path == "/", url.fragment?.hasPrefix("launch=") == true
                else { throw ManagerError.failed }
                preview = false
                present("comms · This computer")
                localURL = url
                // Loading only a changed fragment can reuse a stale document.
                web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
                refresh()
            } catch {
                failure("Could not open the local controls. Run comms service status for details.")
            }
        }
    }

    private func failure(_ message: String) {
        let alert = NSAlert()
        alert.messageText = "comms could not complete the action"
        alert.informativeText = message
        alert.runModal()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if preview && url.isFileURL && url.path == sample.path {
            decisionHandler(.allow)
        } else if !preview, let local = localURL, url.scheme == "http",
                  url.host == local.host && url.port == local.port && url.path == "/" {
            decisionHandler(.allow)
        } else {
            if !preview && action.navigationType == .linkActivated && ["http","https"].contains(url.scheme) {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            if preview { present("comms · Sample workspace") } else { browser() }
        }
        return true
    }
}

@main
struct LauncherMain {
    @MainActor static func main() {
        let application = NSApplication.shared
        let delegate = Comms()
        application.setActivationPolicy(.accessory)
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
    }
}
