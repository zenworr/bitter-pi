import AppKit
import ApplicationServices
import Security

enum Permission: String, CaseIterable {
    case screen, input, accessibility

    /// What it lets clients use, as shown in the window.
    var use: String {
        switch self {
        case .screen: "screen capture"
        case .input: "mouse and keyboard"
        case .accessibility: "accessibility"
        }
    }
}

/// macOS permission state for this app. Reading it never prompts.
enum Permissions {
    static var screen: Bool { CGPreflightScreenCaptureAccess() }
    static var input: Bool { CGPreflightPostEventAccess() }
    static var accessibility: Bool { AXIsProcessTrusted() }

    static var granted: Set<Permission> {
        var granted: Set<Permission> = []
        if screen { granted.insert(.screen) }
        if input { granted.insert(.input) }
        if accessibility { granted.insert(.accessibility) }
        return granted
    }

    /// The name of the System Settings pane that covers input and accessibility.
    static var control: String {
        let renamed = OperatingSystemVersion(majorVersion: 27, minorVersion: 3, patchVersion: 0)
        return ProcessInfo.processInfo.isOperatingSystemAtLeast(renamed)
            ? "System & App Protection Override" : "Accessibility"
    }

    /// Ask macOS, then open System Settings, because macOS shows its own request only once.
    static func requestScreen() {
        if !CGRequestScreenCaptureAccess() { settings("Privacy_ScreenCapture") }
    }

    static let controlSettings = URL(string:
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")!

    static func controlAllowed(_ granted: Set<Permission>) -> Bool {
        granted.contains(.accessibility) && granted.contains(.input)
    }

    static func requestControl() {
        requestControl(granted: granted, requestAX: {
            let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
        }, requestInput: { _ = CGRequestPostEventAccess() })
    }

    /// AX prompts asynchronously. Its immediate answer must not short-circuit the input request.
    /// Keep the Settings link available independently: macOS may suppress repeat prompts.
    static func requestControl(granted: Set<Permission>, requestAX: () -> Void, requestInput: () -> Void) {
        if !granted.contains(.accessibility) { requestAX() }
        if !granted.contains(.input) { requestInput() }
    }

    private static func settings(_ pane: String) {
        NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")!)
    }
}

/// Lock, sleep and user switching. macOS has no public API for the lock state, so this reads the session
/// dictionary and listens for the notifications macOS posts. Either one can block access. Only the matching
/// notification ends a block that a notification began, so waking up doesn't undo a lock.
@MainActor final class Desktop {
    /// Blocks that began and haven't ended, oldest first. Shared because every access check reads them.
    private static var outstanding: [String] = []

    private let access: Access
    private var observers: [(NotificationCenter, NSObjectProtocol)] = []

    /// Tests replace the notification centers.
    init(_ access: Access, workspace: NotificationCenter = NSWorkspace.shared.notificationCenter,
         distributed: NotificationCenter = DistributedNotificationCenter.default()) {
        self.access = access
        let locked = Notification.Name("com.apple.screenIsLocked")
        let unlocked = Notification.Name("com.apple.screenIsUnlocked")
        observe(workspace, "Asleep", from: NSWorkspace.willSleepNotification, to: NSWorkspace.didWakeNotification)
        observe(workspace, "Another user is active", from: NSWorkspace.sessionDidResignActiveNotification,
                to: NSWorkspace.sessionDidBecomeActiveNotification)
        observe(distributed, "Locked", from: locked, to: unlocked)
    }

    static func blocked() -> String? {
        blocked(CGSessionCopyCurrentDictionary() as? [String: Any])
    }

    static func blocked(_ session: [String: Any]?) -> String? {
        guard let session else { return "No desktop session" }
        if session["kCGSSessionOnConsoleKey"] as? Bool != true { return "Another user is active" }
        // Present only while locked.
        if let locked = session["CGSSessionScreenIsLocked"], locked as? Bool != false { return "Locked" }
        return outstanding.first
    }

    private func observe(_ center: NotificationCenter, _ reason: String,
                         from start: Notification.Name, to end: Notification.Name) {
        observe(center, start) { access in
            // Even without a grant, since the window can turn access on before the block ends.
            if !Desktop.outstanding.contains(reason) { Desktop.outstanding.append(reason) }
            if access.grant != nil { access.stop(reason, keep: true) }
        }
        observe(center, end) { access in
            Desktop.outstanding.removeAll { $0 == reason }
            access.resume()
        }
    }

    private func observe(_ center: NotificationCenter, _ name: Notification.Name,
                         _ body: @escaping @MainActor (Access) -> Void) {
        let access = access
        // Delivered on the main queue, before macOS finishes going to sleep.
        observers.append((center, center.addObserver(forName: name, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { body(access) }
        }))
    }
}

/// Hash of the running code. macOS records an ad hoc-signed app's permissions against it.
func codeIdentity() throws -> String {
    if Bundle.main.bundlePath.contains("/AppTranslocation/") {
        throw Failure("Quit Bitter Computer. In Finder, move it to the Applications folder, then open it again.")
    }
    // A process started from a shell uses the permissions of the terminal.
    guard getppid() == 1 else {
        throw Failure("Quit Bitter Computer, then open it from Finder. If a terminal starts it, "
            + "macOS uses the terminal’s permissions instead.")
    }
    var code: SecCode?
    var file: SecStaticCode?
    var info: CFDictionary?
    guard SecCodeCopySelf([], &code) == errSecSuccess, let code,
          SecCodeCheckValidity(code, [], nil) == errSecSuccess,
          SecCodeCopyStaticCode(code, [], &file) == errSecSuccess, let file,
          SecCodeCopySigningInformation(file, [], &info) == errSecSuccess,
          let info = info as? [String: Any],
          let identifier = info[kSecCodeInfoIdentifier as String] as? String,
          identifier == Bundle.main.bundleIdentifier,
          let hash = info[kSecCodeInfoUnique as String] as? Data else {
        throw Failure("macOS can’t verify this copy of Bitter Computer. Quit it, move it to the Trash in Finder, "
            + "then install Bitter Computer again.")
    }
    return hash.map { String(format: "%02x", $0) }.joined()
}
