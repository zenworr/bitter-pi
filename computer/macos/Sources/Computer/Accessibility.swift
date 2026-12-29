import AppKit
import ApplicationServices

private let names: [AXError: String] = [
    .failure: "kAXErrorFailure", .illegalArgument: "kAXErrorIllegalArgument",
    .invalidUIElement: "kAXErrorInvalidUIElement", .invalidUIElementObserver: "kAXErrorInvalidUIElementObserver",
    .cannotComplete: "kAXErrorCannotComplete", .attributeUnsupported: "kAXErrorAttributeUnsupported",
    .actionUnsupported: "kAXErrorActionUnsupported", .notificationUnsupported: "kAXErrorNotificationUnsupported",
    .notImplemented: "kAXErrorNotImplemented",
    .notificationAlreadyRegistered: "kAXErrorNotificationAlreadyRegistered",
    .notificationNotRegistered: "kAXErrorNotificationNotRegistered", .apiDisabled: "kAXErrorAPIDisabled",
    .noValue: "kAXErrorNoValue", .parameterizedAttributeUnsupported: "kAXErrorParameterizedAttributeUnsupported",
    .notEnoughPrecision: "kAXErrorNotEnoughPrecision",
]

func describe(_ error: AXError) -> String { "\(names[error] ?? "AXError") (\(error.rawValue))" }

private func json(_ value: Any?) -> Any { value ?? NSNull() }

private func verify(_ error: AXError, acts: Bool = false) throws {
    if error != .success { throw failure(error, acts: acts) }
}

private func failure(_ error: AXError, acts: Bool = false) -> Failure {
    var data: [String: Any] = ["code": Int(error.rawValue)]
    data["name"] = names[error]
    // The application may have acted without answering in time.
    if acts, error == .cannotComplete { data["uncertain"] = true }
    return Failure(describe(error), data)
}

private let axTimeout = 5

// A fast cannotComplete can be local to one element. At the native deadline,
// end this bulk request rather than spending another timeout on every sibling.
private func bulkCall(_ call: () -> AXError) throws -> AXError {
    let start = ContinuousClock.now
    let error = call()
    if error == .cannotComplete, start.duration(to: .now) >= .seconds(axTimeout) { throw failure(error) }
    return error
}

/// AX calls block until the application answers. Each application has its own serial queue, so an
/// unresponsive one delays only itself and never the main thread.
///
/// Calls to this process are refused. macOS answers them on the calling thread, where AppKit and SwiftUI
/// can deadlock with the main thread, and the messaging timeout doesn't apply.
final class Targets: @unchecked Sendable {
    private let lock = NSLock()
    private var queues: [pid_t: DispatchQueue] = [:]

    static func pid(_ element: AXUIElement) -> pid_t {
        var pid: pid_t = 0
        return AXUIElementGetPid(element, &pid) == .success ? pid : 0
    }

    static let own = Failure("Bitter Computer can’t use accessibility on itself")

    /// The process that will answer for `element`. A system-wide element has none, and macOS could choose this one.
    static func answering(_ element: AXUIElement) throws -> pid_t {
        let pid = Targets.pid(element)
        if pid == getpid() { throw own }
        guard pid > 0 else { throw failure(.invalidUIElement) }
        return pid
    }

    /// Run `body` once this application's earlier calls finish, unless access ends first.
    func run<T>(_ element: AXUIElement, _ lease: Lease, _ body: @escaping () throws -> T) async throws -> T {
        let pid = try Targets.answering(element)
        let queue = lock.withLock {
            if let queue = queues[pid] { return queue }
            let queue = DispatchQueue(label: "ax.\(pid)", qos: .userInitiated)
            queues[pid] = queue
            return queue
        }
        return try await withCheckedThrowingContinuation { continuation in
            queue.async {
                continuation.resume(with: Result {
                    try lease.check()
                    let result = try body()
                    // Access may have ended while the application was answering.
                    try lease.check()
                    return result
                })
            }
        }
    }
}

extension Targets {
    /// Register one notification at a time, so none follows the end of access. Returns those that failed.
    @MainActor
    func register(_ notifications: [String], _ element: AXUIElement, _ lease: Lease,
                  registered: () -> Void = {}, add: @escaping (String) -> AXError) async throws -> [(String, AXError)] {
        var failures: [(String, AXError)] = []
        var confirmed: [String] = []
        func partial(_ error: Failure) -> Failure {
            var data = error.data
            data["notifications"] = confirmed
            data["errors"] = Dictionary(failures.map { ($0.0, describe($0.1)) }, uniquingKeysWith: { first, _ in first })
            data["unconfirmed"] = failures.filter { $0.1 == .cannotComplete }.map(\.0)
            data["notAttempted"] = Array(notifications.dropFirst(confirmed.count + failures.count))
            return Failure(error.message, data)
        }
        for name in notifications {
            do {
                let error = try await run(element, lease) { try bulkCall { add(name) } }
                if error == .success || error == .notificationAlreadyRegistered {
                    confirmed.append(name)
                    registered()
                } else { failures.append((name, error)) }
            } catch let error as Failure {
                // A native deadline interrupted add; a rejected target never reached it.
                if error.data["code"] as? Int == Int(AXError.cannotComplete.rawValue) {
                    failures.append((name, .cannotComplete))
                }
                throw partial(error)
            }
        }
        if confirmed.isEmpty, let first = failures.first { throw partial(failure(first.1)) }
        return failures
    }
}

/// One AXUIElement function: its input parameters after the element, and the call.
struct AXCall {
    typealias Body = (AXUIElement, [Any], Handles, Lease) throws -> Any
    let parameters: [String]
    let body: Body

    init(_ parameters: String..., body: @escaping (AXUIElement, [Any], Handles) throws -> Any) {
        self.parameters = parameters
        self.body = { element, args, handles, _ in try body(element, args, handles) }
    }

    /// For a call that must check the lease itself.
    init(leased parameters: String..., body: @escaping Body) {
        self.parameters = parameters
        self.body = body
    }

    static let all: [String: AXCall] = [
        "AXUIElementCopyAttributeNames": AXCall { element, _, handles in
            var names: CFArray?
            try verify(AXUIElementCopyAttributeNames(element, &names))
            return handles.encode(names ?? [] as CFArray)
        },
        "AXUIElementCopyAttributeValue": AXCall("attribute") { element, args, handles in
            var value: CFTypeRef?
            try verify(AXUIElementCopyAttributeValue(element, try string(args[0]), &value))
            return handles.encode(value ?? NSNull())
        },
        "AXUIElementCopyAttributeValues": AXCall("attribute", "index", "maxValues") { element, args, handles in
            var values: CFArray?
            try verify(AXUIElementCopyAttributeValues(
                element, try string(args[0]), try integer(args[1]), try integer(args[2]), &values))
            return handles.encode(values ?? [] as CFArray)
        },
        "AXUIElementGetAttributeValueCount": AXCall("attribute") { element, args, _ in
            var count: CFIndex = 0
            try verify(AXUIElementGetAttributeValueCount(element, try string(args[0]), &count))
            return count
        },
        "AXUIElementCopyMultipleAttributeValues": AXCall("attributes") { element, args, handles in
            var values: CFArray?
            try verify(AXUIElementCopyMultipleAttributeValues(element, try strings(args[0]) as CFArray, [], &values))
            return handles.encode(values ?? [] as CFArray)
        },
        "AXUIElementIsAttributeSettable": AXCall("attribute") { element, args, _ in
            var settable = DarwinBoolean(false)
            try verify(AXUIElementIsAttributeSettable(element, try string(args[0]), &settable))
            return settable.boolValue
        },
        "AXUIElementSetAttributeValue": AXCall(leased: "attribute", "value") { element, args, handles, lease in
            let attribute = try string(args[0]), value = try handles.decode(args[1])
            // Access may have ended while a large value was decoded.
            try lease.check()
            try verify(AXUIElementSetAttributeValue(element, attribute, value), acts: true)
            return NSNull()
        },
        "AXUIElementCopyParameterizedAttributeNames": AXCall { element, _, handles in
            var names: CFArray?
            try verify(AXUIElementCopyParameterizedAttributeNames(element, &names))
            return handles.encode(names ?? [] as CFArray)
        },
        "AXUIElementCopyParameterizedAttributeValue": AXCall("attribute", "parameter") { element, args, handles in
            let parameter = try handles.decode(args[1])
            var value: CFTypeRef?
            try verify(AXUIElementCopyParameterizedAttributeValue(element, try string(args[0]), parameter, &value))
            return handles.encode(value ?? NSNull())
        },
        "AXUIElementCopyActionNames": AXCall { element, _, handles in
            var names: CFArray?
            try verify(AXUIElementCopyActionNames(element, &names))
            return handles.encode(names ?? [] as CFArray)
        },
        "AXUIElementCopyActionDescription": AXCall("action") { element, args, handles in
            var description: CFString?
            try verify(AXUIElementCopyActionDescription(element, try string(args[0]), &description))
            return json(description as String?)
        },
        "AXUIElementPerformAction": AXCall("action") { element, args, _ in
            try verify(AXUIElementPerformAction(element, try string(args[0])), acts: true)
            return NSNull()
        },
        "AXUIElementCopyElementAtPosition": AXCall("x", "y") { element, args, handles in
            guard let x = args[0] as? Double, let y = args[1] as? Double else { throw Failure("Expected two numbers") }
            var found: AXUIElement?
            try verify(AXUIElementCopyElementAtPosition(element, Float(x), Float(y), &found))
            return found.map(handles.encode) ?? NSNull()
        },
        "AXUIElementGetPid": AXCall { element, _, _ in
            var pid: pid_t = 0
            try verify(AXUIElementGetPid(element, &pid))
            return Int(pid)
        },
    ]

    private static func string(_ value: Any) throws -> CFString {
        guard let value = value as? String else { throw Failure("Expected a string") }
        return value as CFString
    }

    private static func strings(_ value: Any) throws -> [String] {
        guard let value = value as? [String] else { throw Failure("Expected an array of strings") }
        return value
    }

    private static func integer(_ value: Any) throws -> Int {
        guard let value = value as? Int else { throw Failure("Expected an integer") }
        return value
    }
}

/// What a tree read gets from one element.
struct AXNode {
    var attributes: [String: CFTypeRef] = [:]
    var actions: [String]?
    var children: [AXUIElement] = []
    var childCount: Int?
    var errors: [String: String] = [:]

    static let defaults = ["AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXEnabled", "AXFocused"]
    private static let children = "AXChildren"

    /// One message for the attributes and children, plus one for the actions if requested.
    /// Each can block, so `lease` is checked before every one.
    static func read(_ element: AXUIElement, _ attributes: [String], actions: Bool, expand: Bool,
                     lease: Lease) throws -> AXNode {
        var node = AXNode()
        let names = attributes + (expand ? [children] : [])
        if !names.isEmpty {
            var values: CFArray?
            try lease.check()
            let error = try bulkCall { AXUIElementCopyMultipleAttributeValues(element, names as CFArray, [], &values) }
            if error == .success {
                node.fill(names, (values as NSArray? ?? []).map { $0 as CFTypeRef }, expand: expand)
            } else {
                node.errors["AXUIElementCopyMultipleAttributeValues"] = describe(error)
            }
        }
        if !expand {
            var count: CFIndex = 0
            try lease.check()
            let error = try bulkCall { AXUIElementGetAttributeValueCount(element, children as CFString, &count) }
            switch error {
            case .success: node.childCount = count
            case .noValue, .attributeUnsupported: node.childCount = 0
            default: node.errors[children] = describe(error)
            }
        }
        if actions {
            var names: CFArray?
            try lease.check()
            let error = try bulkCall { AXUIElementCopyActionNames(element, &names) }
            if error == .success {
                node.actions = names as? [String] ?? []
            } else {
                node.errors["AXUIElementCopyActionNames"] = describe(error)
            }
        }
        return node
    }

    /// Sort bulk results. Attributes the element lacks are left out; other failures are reported.
    mutating func fill(_ names: [String], _ values: [CFTypeRef], expand: Bool) {
        for (index, (name, value)) in zip(names, values).enumerated() {
            let isChildren = expand && index == names.count - 1
            let error = axError(value)
            if error == .noValue || error == .attributeUnsupported || CFGetTypeID(value) == CFNullGetTypeID() {
                if isChildren { childCount = 0 }
            } else if let error {
                errors[name] = describe(error)
            } else if isChildren {
                children = (value as? [CFTypeRef] ?? []).filter { CFGetTypeID($0) == AXUIElementGetTypeID() }
                    .map { $0 as! AXUIElement }
                childCount = children.count
            } else {
                attributes[name] = value
            }
        }
    }
}

/// Reads a subtree one element at a time, so other work on the same application can run in between.
struct AXTree {
    let targets: Targets
    let handles: Handles
    let lease: Lease
    var read: (AXUIElement, _ expand: Bool, Lease) throws -> AXNode

    func nodes(_ root: AXUIElement, depth: Int?) async throws -> [[String: Any]] {
        // Dispatch queues don't inherit task cancellation. Stop only this walk between AX calls.
        let walk = Lease(parent: lease)
        return try await withTaskCancellationHandler {
            try await nodes(root, depth: depth, lease: walk)
        } onCancel: { walk.close() }
    }

    private func nodes(_ root: AXUIElement, depth: Int?, lease: Lease) async throws -> [[String: Any]] {
        var result: [[String: Any]] = []
        var stack: [(element: AXUIElement, parent: String?, left: Int?)] = [(root, nil, depth)]
        var seen: Set<String> = []
        while let (element, parent, left) = stack.popLast() {
            try lease.check()
            let ref = handles.ref(element)
            var fields: [String: Any] = ["ref": ref, "parent": json(parent)]
            // An element that can't be asked, inside another application's tree, must not discard the rest.
            if parent != nil {
                do { _ = try Targets.answering(element) } catch {
                    fields["attributes"] = [String: Any]()
                    fields["errors"] = ["AXUIElement": error.localizedDescription]
                    result.append(fields)
                    continue
                }
            }
            let expand = left != 0 && seen.insert(ref).inserted
            let (node, attributes) = try await targets.run(element, lease) {
                let node = try read(element, expand, lease)
                try lease.check()
                return (node, node.attributes.mapValues(handles.encode))
            }
            fields["attributes"] = attributes
            if let count = node.childCount { fields["childCount"] = count }
            if let actions = node.actions { fields["actions"] = actions }
            if !node.errors.isEmpty { fields["errors"] = node.errors }
            result.append(fields)
            for child in node.children.reversed() { stack.append((child, ref, left.map { $0 - 1 })) }
        }
        return result
    }
}

/// Notifications from one application to one client, delivered on the main run loop.
@MainActor private final class Observation {
    let observer: AXObserver
    private weak var client: Client?
    private let handles: Handles

    init(_ pid: pid_t, _ client: Client, _ handles: Handles) throws {
        var observer: AXObserver?
        try verify(AXObserverCreateWithInfoCallback(pid, { _, element, notification, info, context in
            guard let context else { return }
            // Declared non-null, but an absent dictionary must not crash the helper.
            let info = unsafeBitCast(info, to: UnsafeRawPointer?.self)
                .map { Unmanaged<CFDictionary>.fromOpaque($0).takeUnretainedValue() }
            let observation = Unmanaged<Observation>.fromOpaque(context).takeUnretainedValue()
            MainActor.assumeIsolated { observation.receive(element, notification as String, info) }
        }, &observer))
        guard let observer else { throw Failure("Can’t create an accessibility observer") }
        self.observer = observer
        self.client = client
        self.handles = handles
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
    }

    /// After this returns, no callback can use this object.
    func close() {
        CFRunLoopSourceInvalidate(AXObserverGetRunLoopSource(observer))
    }

    private func receive(_ element: AXUIElement, _ notification: String, _ info: CFDictionary?) {
        var params: [String: Any] = ["notification": notification, "ref": handles.ref(element)]
        if let info, CFDictionaryGetCount(info) > 0 { params["info"] = handles.encode(info) }
        client?.event("ax.event", params)
    }
}

/// Calls without a ref. macOS can resolve a system-wide element to this process, whatever was in front when
/// the call began. For focus and hit tests, choose the application first and ask only that one.
@MainActor struct SystemWide {
    let targets: Targets
    let handles: Handles
    let lease: Lease
    var frontmost: @MainActor () -> pid_t? = { NSWorkspace.shared.frontmostApplication?.processIdentifier }
    var owner: @MainActor (Double, Double) -> pid_t? = windowOwner
    var ask: (_ method: String, AXUIElement, [Any], Handles, Lease) throws -> Any = { method, element, args, handles, lease in
        guard let call = AXCall.all[method] else { throw Failure("Unknown method: \(method)") }
        return try call.body(element, args, handles, lease)
    }

    func call(_ method: String, _ args: [Any]) async throws -> Any {
        try lease.check()
        switch method {
        case "AXUIElementCopyAttributeNames", "AXUIElementCopyActionNames":
            return try await metadata(method, args)
        case "AXUIElementCopyAttributeValue":
            guard let name = args[0] as? String else { throw Failure("Expected a string") }
            switch name {
            case "AXRole", "AXRoleDescription":
                return try await metadata(method, args)
            case "AXFocusedApplication":
                guard let pid = frontmost(), pid > 0 else { throw failure(.noValue) }
                return handles.encode(AXUIElementCreateApplication(pid))
            case "AXFocusedUIElement":
                return try await choose(frontmost(), method, args, "it is the frontmost application")
            default:
                throw failure(.attributeUnsupported)
            }
        case "AXUIElementCopyElementAtPosition":
            guard let x = args[0] as? Double, let y = args[1] as? Double else { throw Failure("Expected two numbers") }
            return try await choose(owner(x, y), method, args, "its window is at that point")
        default:
            throw Failure("\(method) needs a ref. Use an application or element from ax.applications or ax.tree.")
        }
    }

    /// Only metadata of the system-wide element itself. Never ask it to look up another element.
    private nonisolated func metadata(_ method: String, _ args: [Any]) async throws -> Any {
        try lease.check()
        return try AXCall.all[method]!.body(AXUIElementCreateSystemWide(), args, handles, lease)
    }

    private func choose(_ pid: pid_t?, _ method: String, _ args: [Any], _ reason: String) async throws -> Any {
        guard let pid, pid > 0 else { throw failure(.noValue) }
        if pid == getpid() {
            throw Failure("\(Targets.own.message), and \(reason). Use another application’s ref.")
        }
        let element = AXUIElementCreateApplication(pid), ask = self.ask, handles = self.handles, lease = self.lease
        return try await targets.run(element, lease) { try ask(method, element, args, handles, lease) }
    }
}

/// The process owning the frontmost window at a point measured from the top left of the main display.
@MainActor private func windowOwner(_ x: Double, _ y: Double) -> pid_t? {
    guard let top = NSScreen.screens.first?.frame.maxY else { return nil }
    let number = NSWindow.windowNumber(at: NSPoint(x: x, y: top - y), belowWindowWithWindowNumber: 0)
    guard number > 0, let id = CGWindowID(exactly: number),
          let windows = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]] else { return nil }
    return (windows.first?[kCGWindowOwnerPID as String] as? Int).flatMap { pid_t(exactly: $0) }
}

/// Native accessibility for clients. Refs and subscriptions belong to one connection.
@MainActor final class Accessibility {
    private final class Connection {
        let handles = Handles()
        var observations: [pid_t: Observation] = [:]
    }

    private let targets = Targets()
    private var connections: [ObjectIdentifier: Connection] = [:]

    private let trusted: () -> Bool

    init(trusted: @escaping () -> Bool = { Permissions.accessibility }) {
        self.trusted = trusted
        // On the system-wide element this applies to the whole process.
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), Float(axTimeout))
    }

    func capabilities() -> [String: Any] {
        let trusted = trusted()
        var result: [String: Any] = ["available": trusted, "api": "ax"]
        if !trusted { result["reason"] = "macOS permission is missing" }
        return result
    }

    func dispatch(_ client: Client, _ method: String, _ params: [String: Any]) async throws -> Any {
        // Screen or input permission alone must not list applications.
        guard trusted() else { throw failure(.apiDisabled) }
        let id = ObjectIdentifier(client)
        let connection = connections[id] ?? Connection()
        connections[id] = connection
        let handles = connection.handles
        switch method {
        case "ax.applications":
            try allow(method, params, [])
            return applications(handles)
        case "ax.tree":
            try allow(method, params, ["ref", "depth", "attributes", "actions"])
            let element = try handles.element(params["ref"])
            guard let attributes = (params["attributes"] ?? AXNode.defaults) as? [String],
                  let actions = (params["actions"] ?? false) as? Bool,
                  let depth = (params["depth"] ?? Int.max) as? Int, depth >= 0 else {
                throw Failure("ax.tree: expected {ref, depth?: integer, attributes?: [string], actions?: boolean}")
            }
            let tree = AXTree(targets: targets, handles: handles, lease: client.lease) {
                try AXNode.read($0, attributes, actions: actions, expand: $1, lease: $2)
            }
            return try await tree.nodes(element, depth: depth)
        case "ax.subscribe":
            try allow(method, params, ["ref", "notifications"])
            let element = try handles.element(params["ref"])
            guard let notifications = params["notifications"] as? [String], !notifications.isEmpty else {
                throw Failure("ax.subscribe: expected {ref, notifications: [string]}")
            }
            return try await subscribe(client, connection, element, notifications)
        default:
            guard let call = AXCall.all[method] else { throw Failure("Unknown method: \(method)") }
            try allow(method, params, ["ref", "args"])
            let element = try params["ref"].map { try handles.element($0) }
            guard let args = (params["args"] ?? []) as? [Any], args.count == call.parameters.count else {
                throw Failure("\(method): expected args [\(call.parameters.joined(separator: ", "))]")
            }
            let lease = client.lease
            if method == "AXUIElementGetPid" {
                // Read from the ref itself, without asking any application.
                try lease.check()
                return try call.body(element ?? AXUIElementCreateSystemWide(), args, handles, lease)
            }
            guard let element else {
                return try await SystemWide(targets: targets, handles: handles, lease: lease).call(method, args)
            }
            return try await targets.run(element, lease) { try call.body(element, args, handles, lease) }
        }
    }

    func release(_ client: Client) {
        guard let connection = connections.removeValue(forKey: ObjectIdentifier(client)) else { return }
        for observation in connection.observations.values { observation.close() }
    }

    func close() {
        for connection in connections.values {
            for observation in connection.observations.values { observation.close() }
        }
        connections = [:]
    }

    private func allow(_ method: String, _ params: [String: Any], _ known: Set<String>) throws {
        if let name = params.keys.first(where: { !known.contains($0) }) {
            throw Failure("\(method): unknown parameter \(name)")
        }
    }

    private func applications(_ handles: Handles) -> [[String: Any]] {
        NSWorkspace.shared.runningApplications.filter { $0.processIdentifier > 0 }.map { app in
            let policy = switch app.activationPolicy {
            case .regular: "regular"
            case .accessory: "accessory"
            default: "prohibited"
            }
            return [
                "ref": handles.ref(AXUIElementCreateApplication(app.processIdentifier)),
                "pid": Int(app.processIdentifier),
                "name": json(app.localizedName),
                "bundleIdentifier": json(app.bundleIdentifier),
                "active": app.isActive, "hidden": app.isHidden, "policy": policy,
            ] as [String: Any]
        }
    }

    private func subscribe(_ client: Client, _ connection: Connection, _ element: AXUIElement,
                           _ notifications: [String]) async throws -> [String: Any] {
        let pid = try Targets.answering(element)
        let observation = try connection.observations[pid] ?? Observation(pid, client, connection.handles)
        connection.observations[pid] = observation
        let observer = observation.observer
        // Unretained: closing the observation on the main thread ends its callbacks first.
        let context = Unmanaged.passUnretained(observation).toOpaque()
        let failures = try await targets.register(notifications, element, client.lease, registered: client.listening) {
            AXObserverAddNotification(observer, element, $0 as CFString, context)
        }
        let failed = Dictionary(failures.map { ($0.0, describe($0.1)) }, uniquingKeysWith: { first, _ in first })
        var result: [String: Any] = ["notifications": notifications.filter { failed[$0] == nil }]
        if !failed.isEmpty { result["errors"] = failed }
        return result
    }
}
