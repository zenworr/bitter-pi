import AppKit
import Combine
import SwiftUI

@MainActor private final class App: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var lock: Int32 = -1
    private var access: Access?
    private var desktop: Desktop?
    private var window: NSWindow?
    private var item: NSStatusItem?
    private var timer: Timer?
    private var changes: AnyCancellable?
    private var signals: [DispatchSourceSignal] = []

    private let reopened = CommandLine.arguments.contains("--reopen")
    private var reopening = false

    func applicationDidFinishLaunching(_: Notification) {
        Task {
            do { try await start() }
            catch {
                let alert = NSAlert()
                alert.messageText = "Bitter Computer can’t start"
                alert.informativeText = error.localizedDescription
                NSApp.activate(ignoringOtherApps: true)
                alert.runModal()
                NSApp.terminate(nil)
            }
        }
    }

    private func start() async throws {
        umask(0o077)
        let files = FileManager.default
        let library = files.homeDirectoryForCurrentUser.appending(path: "Library")
        let runtime = library.appending(path: "Caches/bitter-computer")
        let state = library.appending(path: "Application Support/bitter-computer")
        for directory in [runtime, state] {
            try files.createDirectory(at: directory, withIntermediateDirectories: true)
            try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        }
        lock = Darwin.open(runtime.appending(path: "lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard lock >= 0 else { throw Failure("Couldn’t open the Bitter Computer lock file.") }
        // Launch Services starts the replacement before the old copy quits. Never read the
        // grant or bind the socket until that copy has released its exclusive lock.
        let deadline = ContinuousClock.now + .seconds(5)
        while flock(lock, LOCK_EX | LOCK_NB) != 0 {
            guard reopened, errno == EWOULDBLOCK, ContinuousClock.now < deadline else {
                throw Failure("Another copy of Bitter Computer is already running. Quit it before opening this copy.")
            }
            try await Task.sleep(for: .milliseconds(50))
        }

        let access = Access(
            socket: runtime.appending(path: "control.sock"), state: state.appending(path: "grant"),
            system: System(identity: codeIdentity, granted: { Permissions.granted }, blocked: { Desktop.blocked() }),
            make: { DesktopSession() })
        self.access = access
        desktop = Desktop(access)

        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.target = self
        item.button?.action = #selector(show)
        self.item = item
        // Follow grant and state changes, not the open panel’s countdown ticks.
        changes = access.$on.combineLatest(access.$grant, access.$reason)
            .receive(on: DispatchQueue.main).sink { [weak self] _ in
                MainActor.assumeIsolated { self?.render() }
            }

        for number in [SIGTERM, SIGINT, SIGHUP] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { MainActor.assumeIsolated { NSApp.terminate(nil) } }
            source.resume()
            signals.append(source)
        }
        access.open()
        show()
    }

    private func render() {
        guard let access, let button = item?.button else { return }
        let status = "Bitter Computer: \(access.menuStatus)"
        button.image = NSImage(named: access.on ? "on" : "off")
        button.toolTip = status
        button.setAccessibilityLabel(status)
    }

    /// A new process can see a grant that Core Graphics still reports as missing here.
    /// Never restart on a timer: this interrupts live connections and must be the owner's choice.
    private func reopen() {
        guard !reopening else { return }
        reopening = true
        Task {
            defer { reopening = false }
            if let window, let access, !access.monitor.rows.isEmpty {
                let alert = NSAlert()
                alert.messageText = "Reopen Bitter Computer?"
                alert.informativeText = "This disconnects the current agents. They can reconnect if access is still on."
                alert.addButton(withTitle: "Reopen")
                alert.addButton(withTitle: "Cancel")
                guard await alert.beginSheetModal(for: window) == .alertFirstButtonReturn else { return }
            }
            do {
                _ = try codeIdentity()
                let config = NSWorkspace.OpenConfiguration()
                config.createsNewApplicationInstance = true
                config.arguments = ["--reopen"]
                let app = try await NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: config)
                guard app.processIdentifier != getpid(), !app.isTerminated else {
                    throw Failure("Couldn’t reopen Bitter Computer. Quit and open it from Finder.")
                }
                NSApp.terminate(nil)
            } catch {
                NSAlert(error: error).runModal()
            }
        }
    }

    func applicationDidBecomeActive(_: Notification) { access?.refresh() }

    /// The window has the switch even when the menu bar hides the icon.
    @objc private func show() {
        guard let access else { return }
        if window == nil {
            let panel = Panel(access: access, reopened: reopened) { [weak self] in self?.reopen() }
            let window = NSWindow(contentViewController: NSHostingController(rootView: panel))
            window.title = "Bitter Computer"
            window.styleMask = [.titled, .closable]
            window.appearance = NSAppearance(named: .darkAqua)
            window.titlebarAppearsTransparent = true
            window.backgroundColor = NSColor(Palette.header)
            window.isReleasedWhenClosed = false
            window.delegate = self
            window.center()
            self.window = window
        }
        access.refresh()
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }

    /// Count down and look for permission changes only while somebody can see it.
    func windowDidChangeOcclusionState(_: Notification) {
        timer?.invalidate()
        timer = nil
        let visible = window?.occlusionState.contains(.visible) == true
        access?.monitor.visible = visible
        guard visible else { return }
        timer = .scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.access?.refresh(periodic: true) }
        }
    }

    func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows _: Bool) -> Bool {
        show()
        return false
    }

    func applicationWillTerminate(_: Notification) {
        access?.stop("Quit", keep: true)
    }
}

@MainActor public func runApp() {
    let app = NSApplication.shared
    let delegate = App()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    withExtendedLifetime(delegate) { app.run() }
}
