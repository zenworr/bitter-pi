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

    func applicationDidFinishLaunching(_: Notification) {
        do {
            try start()
        } catch {
            let alert = NSAlert()
            alert.messageText = "Bitter Computer can’t start"
            alert.informativeText = error.localizedDescription
            NSApp.activate(ignoringOtherApps: true)
            alert.runModal()
            NSApp.terminate(nil)
        }
    }

    private func start() throws {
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
        guard lock >= 0, flock(lock, LOCK_EX | LOCK_NB) == 0 else {
            throw Failure("Another copy of Bitter Computer is already running. Click its menu bar icon, "
                + "choose Quit in its window, then open this copy again.")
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
        // The published value arrives before it is stored, so read it on the next turn.
        changes = access.objectWillChange.receive(on: DispatchQueue.main).sink { [weak self] in
            MainActor.assumeIsolated { self?.render() }
        }
        render()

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
        let status = "Bitter Computer: \(access.on ? "On" : access.status)"
        button.image = NSImage(named: access.on ? "on" : "off")
        button.toolTip = status
        button.setAccessibilityLabel(status)
    }

    /// The window has the switch even when the menu bar hides the icon.
    @objc private func show() {
        guard let access else { return }
        if window == nil {
            let window = NSWindow(contentViewController: NSHostingController(rootView: Panel(access: access)))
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
