import Foundation

/// What access depends on outside this process. Tests replace it.
struct System {
    /// Identifies the running code, or explains why macOS would not give this copy its own permissions.
    var identity: () throws -> String
    var granted: () -> Set<Permission>
    /// Why the desktop can't be used now, such as a locked screen.
    var blocked: () -> String?
    /// Runs its argument once, a second from now.
    var later: (@escaping @MainActor @Sendable () -> Void) -> Void = { body in
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { MainActor.assumeIsolated { body() } }
    }
}

struct Grant: Equatable {
    var until: Date?
    var code: String
    var permissions: Set<Permission> = []

    init(until: Date?, code: String) {
        self.until = until
        self.code = code
    }

    /// Every field is required. A damaged file must not become indefinite access.
    init?(_ data: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let until = object["until"], let code = object["code"] as? String,
              let names = object["permissions"] as? [String] else { return nil }
        if !(until is NSNull) {
            // Beyond any deadline the window offers, and safe to convert to a timespec.
            guard let seconds = until as? Double, seconds < 0x2_0000_0000 else { return nil }
            self.until = Date(timeIntervalSince1970: seconds)
        }
        self.code = code
        permissions = Set(names.compactMap(Permission.init))
        if permissions.count != names.count { return nil }
    }

    var data: Data {
        get throws {
            try JSONSerialization.data(withJSONObject: [
                "until": until.map { $0.timeIntervalSince1970 as Any } ?? NSNull(),
                "code": code,
                "permissions": permissions.map(\.rawValue).sorted(),
            ] as [String: Any])
        }
    }

    var expired: Bool { until.map { Date() >= $0 } ?? false }
}

/// The local grant, its deadline and the socket. The socket exists only while access is on.
/// A paused grant keeps its deadline but has no session, socket or clients.
@MainActor final class Access: ObservableObject {
    static let waiting = "Waiting for macOS permission"
    static let expired = "Time limit reached. Turn on Desktop access to share again."
    static let unreadable = "Couldn’t read the saved access setting. Turn on Desktop access to share again."
    private static let removed = "A macOS permission was removed. Check the permissions below, "
        + "then turn on Desktop access again."

    @Published private(set) var grant: Grant?
    @Published private(set) var reason = ""
    @Published private(set) var on = false

    private let socket: URL
    private let state: URL
    private let system: System
    private let make: @MainActor () -> Session
    private var lease: Lease?
    private var session: Session?
    private var server: Server?
    let monitor = Monitor()
    private var clients: [ObjectIdentifier: Client] = [:]
    private var timer: DispatchSourceTimer?
    private var watch: Timer?
    /// The pending retry after a resume. Any stop or newer resume invalidates it.
    private var retry: UUID?
    private var activity: NSObjectProtocol?

    init(socket: URL, state: URL, system: System, make: @escaping @MainActor () -> Session) {
        self.socket = socket
        self.state = state
        self.system = system
        self.make = make
        guard FileManager.default.fileExists(atPath: state.path) else { return }
        guard let data = try? Data(contentsOf: state), let saved = Grant(data) else {
            stop(Access.unreadable)
            return
        }
        guard !saved.expired else {
            stop(Access.expired)
            return
        }
        // macOS ties an ad hoc-signed app's permissions to its exact code. So does this grant.
        guard (try? system.identity()) == saved.code else {
            stop("Bitter Computer has changed. If a permission is missing, remove the old app entry in "
                + "System Settings → Privacy & Security and allow it again. Then turn on Desktop access.")
            return
        }
        grant = saved
        reason = "Not connected"
        arm()
    }

    /// Only the local window calls this.
    func enable(until: Date?) {
        guard grant == nil else { return }
        do {
            grant = Grant(until: until, code: try system.identity())
            try save()
        } catch {
            return stop(error.localizedDescription)
        }
        arm()
        open()
    }

    /// Open the socket for an existing grant if the desktop and macOS permissions allow it.
    func open() {
        guard let current = grant, !on else { return }
        if current.expired { return stop(Access.expired) }
        if let blocked = system.blocked() { return stop(blocked, keep: true) }
        let granted = system.granted()
        guard granted.isSuperset(of: current.permissions) else { return stop(Access.removed) }
        guard !granted.isEmpty else {
            reason = Access.waiting
            return
        }
        let session = make()
        let lease = Lease(until: current.until)
        do {
            if granted != current.permissions {
                grant?.permissions = granted
                try save()
            }
            server = try Server(path: socket.path) { [weak self] fd in
                self?.accept(fd, session, lease)
            }
        } catch {
            session.close()
            return stop(error.localizedDescription, keep: true)
        }
        self.session = session
        self.lease = lease
        activity = ProcessInfo.processInfo.beginActivity(
            options: .userInitiatedAllowingIdleSystemSleep, reason: "Desktop access is on")
        reason = ""
        on = true
        // macOS doesn't announce a removed permission, and clients can stay idle or hold a key down.
        let watch = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { try? self?.check() }
        }
        watch.tolerance = 0.5
        // Keep checking even while AppKit tracks a menu or a drag.
        RunLoop.main.add(watch, forMode: .common)
        self.watch = watch
    }

    /// Open after an unlock, wake or user switch. The session dictionary can still say locked when the
    /// notification arrives, so try once more, unless something stops access first.
    func resume() {
        retry = nil
        open()
        guard grant != nil, !on else { return }
        let id = UUID()
        retry = id
        system.later { [weak self] in
            guard let self, self.retry == id else { return }
            self.retry = nil
            self.open()
        }
    }

    enum Check { case all, desktop }

    /// Input already checks posting permission. Avoid asking about unrelated permissions after every yield.
    func check(_ scope: Check = .all) throws {
        guard on, let current = grant else { throw CancellationError() }
        if current.expired {
            stop(Access.expired)
        } else if let blocked = system.blocked() {
            stop(blocked, keep: true)
        } else if scope == .all {
            let granted = system.granted()
            if !granted.isSuperset(of: current.permissions) {
                stop(Access.removed)
            } else if granted != current.permissions {
                grant?.permissions = granted
                do { try save() } catch { stop(error.localizedDescription) }
            }
        }
        if !on { throw CancellationError() }
    }

    /// While On, the rows and detail describe the same checked grant.
    var panelPermissions: Set<Permission> {
        if on, let grant { return grant.permissions }
        return system.granted()
    }

    /// Check immediately on show. While On, the watchdog already checks every second.
    func refresh(periodic: Bool = false) {
        if on && !periodic {
            try? check()
        } else if reason == Access.waiting {
            open()
        }
        objectWillChange.send()
    }

    func stop(_ reason: String, keep: Bool = false) {
        on = false
        retry = nil
        watch?.invalidate()
        watch = nil
        // First, so no thread can start another action.
        lease?.close()
        lease = nil
        server?.close()
        server = nil
        for client in clients.values { client.close() }
        clients = [:]
        session?.close()
        session = nil
        if let activity { ProcessInfo.processInfo.endActivity(activity) }
        activity = nil
        self.reason = reason
        if keep, grant != nil { return }
        timer?.cancel()
        timer = nil
        grant = nil
        do {
            try FileManager.default.removeItem(at: state)
        } catch CocoaError.fileNoSuchFile {
        } catch {
            self.reason = "Can’t delete the saved access file at \(state.path). "
                + "Delete it before reopening Bitter Computer, or access may turn back on."
        }
    }

    func disconnect(_ id: UUID) {
        for client in clients.values where client.usage?.id == id { client.close() }
    }

    private func accept(_ fd: Int32, _ session: Session, _ parent: Lease) {
        let client = Client(
            fd: fd, session: session, lease: Lease(parent: parent), monitor: monitor,
            check: { [weak self] scope in
                guard let self else { throw CancellationError() }
                try self.check(scope)
            },
            left: { [weak self] in self?.clients[ObjectIdentifier($0)] = nil })
        clients[ObjectIdentifier(client)] = client
    }

    private func save() throws {
        try grant?.data.write(to: state, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: state.path)
    }

    /// Wall-clock deadlines follow clock changes and count time asleep.
    private func arm() {
        timer?.cancel()
        timer = nil
        guard let until = grant?.until else { return }
        let seconds = until.timeIntervalSince1970
        let deadline = timespec(tv_sec: Int(seconds.rounded(.down)),
                                tv_nsec: Int(seconds.truncatingRemainder(dividingBy: 1) * 1e9))
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: .main)
        timer.schedule(wallDeadline: DispatchWallTime(timespec: deadline))
        timer.setEventHandler { [weak self] in
            MainActor.assumeIsolated {
                guard let self, let grant = self.grant else { return }
                if grant.expired { self.stop(Access.expired) } else { self.arm() }
            }
        }
        self.timer = timer
        timer.resume()
    }
}
