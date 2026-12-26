import CoreGraphics
import XCTest
@testable import Computer

@MainActor private final class FakeSession: Session {
    var released = 0
    var closed = false
    var cancelled: XCTestExpectation?
    var started: XCTestExpectation?
    var left: XCTestExpectation?
    var held: [CheckedContinuation<Void, Never>] = []
    var stopped: [String] = []
    var input: Input?

    func dispatch(_ client: Client, _ method: String, _ params: [String: Any]) async throws -> Any {
        if method == "input", let input { return try await input.dispatch(client, params) }
        switch method {
        case "ping": return "connected"
        case "echo": return params
        case "nan": return Double.nan
        case "large": return String(repeating: "/", count: 8 * 1024 * 1024)
        case "event":
            self.client = client
            client.event("test.event", params)
            return NSNull()
        case "fail": throw Failure("Refused", ["submitted": 2, "uncertain": true])
        case "capture", "ax.tree", "input", "ax.subscribe":
            await withCheckedContinuation { continuation in
                held.append(continuation)
                started?.fulfill()
            }
            if Task.isCancelled {
                stopped.append(method)
                if method == "ax.tree" { throw CancellationError() }
            }
            if method == "ax.subscribe", !Task.isCancelled { client.listening() }
            return method
        case "cancelled": throw CancellationError()
        case "ax.hang":
            started?.fulfill()
            do {
                try await Task.sleep(for: .seconds(60))
            } catch {
                cancelled?.fulfill()
                throw error
            }
            return NSNull()
        default: throw Failure("Unknown method: \(method)")
        }
    }

    var client: Client?

    func release(_ client: Client) {
        XCTAssertThrowsError(try client.lease.check())
        input?.release(client)
        released += 1
        left?.fulfill()
    }

    func close() { closed = true }
}

/// A blocking client, used away from the main thread that serves it.
private final class Peer: @unchecked Sendable {
    private let fd: Int32
    private var buffer = Data()

    init(_ path: String) throws {
        fd = socket(AF_UNIX, SOCK_STREAM, 0)
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard result == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno)!) }
        var timeout = timeval(tv_sec: 10, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    }

    deinit { close(fd) }

    func send(_ text: String) async {
        let data = Data(text.utf8)
        await Task.detached { [fd] in
            _ = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress!, data.count) }
        }.value
    }

    func ping(client: String = "null") async throws {
        await send(#"{"id":1,"method":"ping","client":\#(client)}"# + "\n")
        let reply = try await next()
        XCTAssertEqual(reply?["result"] as? String, "connected")
    }

    /// Wait until something can be read, without reading it.
    func ready() async throws {
        try await Task.detached { [fd] in
            var byte: UInt8 = 0
            let count = Darwin.recv(fd, &byte, 1, MSG_PEEK)
            guard count > 0 else { throw POSIXError(count == 0 ? .ECONNRESET : POSIXErrorCode(rawValue: errno)!) }
        }.value
    }

    /// The next message, or nil once disconnected.
    func next() async throws -> [String: Any]? {
        let line: Data? = try await Task.detached { [self] in
            var scanned = 0
            var chunk = [UInt8](repeating: 0, count: 1024 * 1024)
            while true {
                if let end = buffer[scanned...].firstIndex(of: 10) {
                    let line = Data(buffer[..<end])
                    buffer = Data(buffer[(end + 1)...])
                    return line
                }
                let count = Darwin.read(fd, &chunk, chunk.count)
                if count == 0 || count < 0 && errno == ECONNRESET { return nil }
                guard count > 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno)!) }
                scanned = buffer.count
                buffer.append(contentsOf: chunk[..<count])
            }
        }.value
        return try line.map { try JSONSerialization.jsonObject(with: $0) as! [String: Any] }
    }
}

@MainActor final class AccessTests: XCTestCase {
    private var directory: URL!
    private var socket: URL { directory.appending(path: "s") }
    private var state: URL { directory.appending(path: "grant") }
    private var granted: Set<Permission> = [.screen, .input, .accessibility]
    private var blocked: String?
    private var code = "a"
    private var sessions: [FakeSession] = []
    /// Scheduled retries, run by the test instead of a clock.
    private var retries: [@MainActor @Sendable () -> Void] = []

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString.prefix(8))
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try FileManager.default.removeItem(at: directory)
    }

    private func makeAccess() -> Access {
        Access(socket: socket, state: state,
               system: System(identity: { self.code }, granted: { self.granted }, blocked: { self.blocked },
                              later: { self.retries.append($0) }),
               make: {
                   self.sessions.append(FakeSession())
                   return self.sessions.last!
               })
    }

    private func exists(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path) }

    func testMenuShowsFixedLocalDeadlineOnlyWhileOn() {
        let access = makeAccess()
        defer { access.stop("Off") }
        let tomorrow = Calendar.current.date(byAdding: .day, value: 1, to: Date())!
        access.enable(until: tomorrow)
        XCTAssertEqual(access.menuStatus, "On until \(tomorrow.formatted(date: .abbreviated, time: .standard))")
        XCTAssertTrue(access.status.hasSuffix(" left"))
        access.stop("Screen locked", keep: true)
        XCTAssertEqual(access.menuStatus, "Paused · Screen locked")
        access.stop("Off")
        XCTAssertEqual(access.menuStatus, "Off")
        access.enable(until: nil)
        XCTAssertEqual(access.menuStatus, "On until you turn it off")
    }

    func testOffHasNoSocketOrState() {
        let access = makeAccess()
        access.open()
        XCTAssertFalse(access.on)
        XCTAssertFalse(exists(socket))
        XCTAssertFalse(exists(state))
        XCTAssertEqual(access.status, "Off")
    }

    func testLockOrRemovedPermissionNoticedDuringInputStopsEveryClient() async throws {
        for removed in [false, true] {
            let access = makeAccess()
            access.enable(until: nil)
            defer { access.stop("Off") }
            let session = try XCTUnwrap(sessions.last)
            let input = Input(capture: Capture(session: "now") { [] })
            input.allowed = { [unowned self] in self.granted.contains(.input) }
            input.cursor = { .zero }
            var events: [CGEventType] = []
            input.post = { [unowned self] event in
                events.append(event.type)
                guard event.type == .rightMouseDown else { return }
                // Neither sends a notification.
                if removed { self.granted.remove(.input) } else { self.blocked = "Locked" }
            }
            session.input = input
            let first = try Peer(socket.path), second = try Peer(socket.path)
            await first.send(#"{"id":1,"method":"input","params":{"events":[{"type":"button","button":0,"down":true}]}}"# + "\n")
            let held = try await first.next()
            XCTAssertNotNil(held?["result"])
            await second.send(#"{"id":1,"method":"input","params":{"events":[{"type":"button","button":1,"down":true},{"type":"wait","ms":1},{"type":"key","keycode":8}]}}"# + "\n")
            let reply = try await second.next()
            XCTAssertNil(reply)
            // Restored before the watchdog could notice. Access must already be off.
            blocked = nil
            granted.insert(.input)
            XCTAssertFalse(access.on)
            let idle = try await first.next()
            XCTAssertNil(idle)
            XCTAssertFalse(exists(socket))
            XCTAssertTrue(session.closed)
            XCTAssertEqual(session.released, 2)
            XCTAssertEqual(access.grant == nil, removed) // A lock only pauses access.
            XCTAssertTrue(access.reason.hasPrefix(removed ? "A macOS permission was removed." : "Locked"))
            XCTAssertEqual(events.count, 4)
            XCTAssertTrue(events.contains(.leftMouseUp))
            XCTAssertTrue(events.contains(.rightMouseUp))
        }
    }

    func testRepliesErrorsAndEvents() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        defer { access.stop("Off") }
        XCTAssertTrue(access.on)
        for file in [socket, state] {
            let mode = try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? Int
            XCTAssertEqual(mode, 0o600)
        }
        let peer = try Peer(socket.path)
        await peer.send(#"{"id":1,"method":"pi"#)
        await peer.send("ng\"}\n")
        var reply = try await peer.next()
        XCTAssertEqual(reply?["result"] as? String, "connected")
        await peer.send(#"{"id":2,"method":"fail"}"# + "\n")
        reply = try await peer.next()
        let error = try XCTUnwrap(reply?["error"] as? [String: Any])
        XCTAssertEqual(error["message"] as? String, "Refused")
        XCTAssertEqual(error["submitted"] as? Int, 2)
        await peer.send(#"{"id":3,"method":"nan"}"# + "\n")
        reply = try await peer.next()
        XCTAssertEqual(reply?["id"] as? Int, 3)
        XCTAssertNotNil(reply?["error"])
        await peer.send(#"{"id":4,"method":"event","params":{"a":[true,1]}}"# + "\n")
        reply = try await peer.next()
        XCTAssertEqual(reply?["method"] as? String, "test.event")
        XCTAssertNil(reply?["id"])
        _ = try await peer.next()
        await peer.send(#"{"id":5,"method":"large"}"# + "\n")
        reply = try await peer.next()
        XCTAssertEqual((reply?["result"] as? String)?.utf8.count, 8 * 1024 * 1024)
    }

    func testLargeFragmentedAndCoalescedRequests() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        defer { access.stop("Off") }
        let peer = try Peer(socket.path)
        let text = String(repeating: "x", count: 1024 * 1024)
        await peer.send(#"{"id":1,"method":"echo","params":{"text":""# + text)
        await peer.send(text)
        // The end of one request, a whole one and the start of a third arrive together.
        await peer.send("\"}}\n" + #"{"id":2,"method":"ping"}"# + "\n" + #"{"id":3,"method":"pi"#)
        await peer.send("ng\"}\n")
        var replies: [Int: Any] = [:]
        for _ in 0..<3 {
            let reply = try await peer.next()
            let id = try XCTUnwrap(reply?["id"] as? Int)
            replies[id] = reply?["result"]
        }
        XCTAssertEqual((replies[1] as? [String: Any])?["text"] as? String, text + text)
        XCTAssertEqual(replies[2] as? String, "connected")
        XCTAssertEqual(replies[3] as? String, "connected")
    }

    func testMalformedRequestsDisconnect() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        defer { access.stop("Off") }
        for line in ["{", "[]", #"{"id":true,"method":"ping"}"#, #"{"id":1.5,"method":"ping"}"#,
                     #"{"id":9007199254740992,"method":"ping"}"#, #"{"id":1}"#,
                     #"{"id":1,"method":"ping","params":null}"#] {
            let peer = try Peer(socket.path)
            await peer.send(line + "\n")
            let reply = try await peer.next()
            XCTAssertNotNil(reply?["error"], line.prefix(40).description)
            XCTAssertNil(reply?["id"])
            let end = try await peer.next()
            XCTAssertNil(end)
        }
        XCTAssertTrue(access.on)
    }

    func testOffDiscardsRepliesToARejectedClient() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        defer { access.stop("Off") }
        let session = sessions[0]
        session.left = expectation(description: "rejected")
        let peer = try Peer(socket.path)
        await peer.send(#"{"id":1,"method":"large"}"# + "\n")
        // The reply has started and is larger than the socket buffer, so the rest of it is waiting.
        try await peer.ready()
        await peer.send("{\n")
        await fulfillment(of: [session.left!], timeout: 10)
        access.stop("Off")
        let end = try await peer.next()
        XCTAssertNil(end)
    }

    func testDisconnectCancelsOnlyThatClient() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        defer { access.stop("Off") }
        let session = sessions[0]
        session.started = expectation(description: "started")
        session.cancelled = expectation(description: "cancelled")
        let other = try Peer(socket.path)
        var peer: Peer? = try Peer(socket.path)
        await peer?.send(#"{"id":1,"method":"ax.hang"}"# + "\n")
        await fulfillment(of: [session.started!], timeout: 10)
        peer = nil
        await fulfillment(of: [session.cancelled!], timeout: 10)
        XCTAssertEqual(session.released, 1)
        await other.send(#"{"id":1,"method":"ping"}"# + "\n")
        let reply = try await other.next()
        XCTAssertEqual(reply?["result"] as? String, "connected")
    }

    func testMonitorGroupsChannelsAndDisconnectsOnlyTheSelectedRun() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        defer { access.stop("Off") }
        let session = sessions[0], monitor = access.monitor
        let client = #"{"id":"ae21189b-3114-45f1-b924-6944cc2a285c","name":"Worker","project":"demo","host":"dev"}"#
        let first = try Peer(socket.path), second = try Peer(socket.path), other = try Peer(socket.path)
        try await first.ping(client: client)
        let run = try XCTUnwrap(monitor.rows.first)
        XCTAssertEqual(monitor.rows.count, 1) // Unidentified sockets aren't agents.
        XCTAssertEqual([run.name, run.project, run.host], ["Worker", "demo", "dev"])
        try await second.ping(client: client)
        await other.send(#"{"id":1,"method":"ping"}"# + "\n") // Legacy client.
        _ = try await other.next()
        try await other.ping(client: client) // A subsequent request can't move it into this run.
        XCTAssertEqual(monitor.rows.map(\.name), ["Worker", "Unknown client"])
        XCTAssertEqual(run.calls, 0)

        session.started = expectation(description: "pending on both channels")
        session.started!.expectedFulfillmentCount = 2
        for peer in [first, second] { await peer.send(#"{"id":2,"method":"ax.hang"}"# + "\n") }
        await fulfillment(of: [session.started!], timeout: 10)
        XCTAssertEqual(run.pending, 2)
        session.cancelled = expectation(description: "cancelled both requests")
        session.cancelled!.expectedFulfillmentCount = 2
        access.disconnect(run.id)
        await fulfillment(of: [session.cancelled!], timeout: 10)
        for peer in [first, second] {
            let end = try await peer.next()
            XCTAssertNil(end)
        }
        XCTAssertEqual(session.released, 2)
        XCTAssertFalse(session.closed)
        XCTAssertTrue(access.on)
        XCTAssertEqual(monitor.rows.map(\.name), ["Unknown client"])
        let replacement = try Peer(socket.path)
        try await replacement.ping(client: client)
        let fresh = try XCTUnwrap(monitor.rows.last)
        XCTAssertNotEqual(fresh.id, run.id)
        XCTAssertEqual(fresh.calls, 0)
        access.disconnect(run.id)
        try await replacement.ping()
        try await other.ping()
        access.stop("Off")
        XCTAssertTrue(monitor.rows.isEmpty)
    }

    func testMonitorPreservesPendingActionAcrossErrorsAndPartialDisconnect() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        defer { access.stop("Off") }
        let session = sessions[0], peer = try Peer(socket.path)
        var second: Peer? = try Peer(socket.path)
        let client = #"{"id":"ae21189b-3114-45f1-b924-6944cc2a285c","session":"ffffffff","name":"Worker","project":"demo","host":"dev"}"#
        try await peer.ping(client: client)
        try await second?.ping(client: client)
        let run = try XCTUnwrap(access.monitor.rows.first)
        session.started = expectation(description: "input batch")
        let events = #"[{"type":"text","text":"private"},{"type":"wait","ms":1},{"type":"key","keycode":3}]"#
        await peer.send(#"{"id":2,"method":"input","params":{"events":\#(events)}}"# + "\n")
        await fulfillment(of: [session.started!], timeout: 10)
        for method in ["capabilities", "private.method", "ax.private"] {
            await second?.send(#"{"id":3,"method":"\#(method)"}"# + "\n")
            let reply = try await second?.next()
            XCTAssertNotNil(reply?["error"])
        }
        session.started = expectation(description: "second channel busy")
        await second?.send(#"{"id":4,"method":"capture"}"# + "\n")
        await fulfillment(of: [session.started!], timeout: 10)
        XCTAssertEqual(run.pending, 2)
        session.left = expectation(description: "one channel left")
        second = nil
        await fulfillment(of: [session.left!], timeout: 10)
        session.left = nil
        XCTAssertEqual(access.monitor.rows.map(\.id), [run.id])
        XCTAssertEqual(run.calls, 3)
        XCTAssertEqual(run.tooltip, "Worker · demo · dev\nSession ffffffff · Run ae21189b\n1 capture · 1 input · 1 accessibility call")
        XCTAssertEqual(run.pending, 1)
        let active = run.activity(now: .now + .seconds(60))
        XCTAssertTrue(active.active)
        XCTAssertEqual(active.action, "Keyboard input")
        XCTAssertEqual(active.age, "now")
        for held in session.held { held.resume() }
        _ = try await peer.next()
        XCTAssertEqual(run.pending, 0)
        let idle = run.activity(now: .now + .seconds(125))
        XCTAssertFalse(idle.active)
        XCTAssertEqual(idle.action, "Idle")
        XCTAssertEqual(idle.age, "2m ago")
    }

    func testListeningAndHeldInputFollowTheirConnections() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        defer { access.stop("Off") }
        let session = sessions[0], peer = try Peer(socket.path)
        var subscriber: Peer? = try Peer(socket.path)
        let client = #"{"id":"ae21189b-3114-45f1-b924-6944cc2a285c"}"#
        try await peer.ping(client: client)
        try await subscriber?.ping(client: client)
        session.started = expectation(description: "subscribe")
        await subscriber?.send(#"{"id":2,"method":"ax.subscribe"}"# + "\n")
        await fulfillment(of: [session.started!], timeout: 10)
        for held in session.held { held.resume() }
        let reply = try await subscriber?.next()
        XCTAssertEqual(reply?["result"] as? String, "ax.subscribe")
        let run = try XCTUnwrap(access.monitor.rows.first)
        let later = ContinuousClock.now + .seconds(60)
        XCTAssertFalse(run.activity(now: later).active)
        XCTAssertEqual(run.activity(now: later).action, "Listening")

        // Exercise real ownership through the socket, but never post desktop events.
        let input = Input(capture: Capture(session: "now") { [] })
        input.allowed = { true }
        input.post = { _ in }
        input.cursor = { .zero }
        session.input = input
        func send(_ connection: Peer?, _ event: String, fails: Bool = false) async throws {
            let channel = try XCTUnwrap(connection)
            await channel.send(#"{"id":3,"method":"input","params":{"events":[\#(event)]}}"# + "\n")
            let response = try await channel.next()
            XCTAssertNotNil(response?[fails ? "error" : "result"])
        }
        try await send(peer, #"{"type":"button","button":0}"#)
        XCTAssertEqual(run.activity(now: later).action, "Listening") // A tap leaves an empty list.
        let button = #"{"type":"button","button":0,"down":true}"#
        try await send(peer, button)
        XCTAssertEqual(run.activity().action, "Pointer input")
        let held = run.activity(now: later)
        XCTAssertTrue(held.active)
        XCTAssertEqual([held.action, held.age], ["Key or button held", "now"])
        try await send(peer, #"{"type":"bad"}"#, fails: true)
        XCTAssertEqual(run.activity(now: later).action, "Listening")
        try await send(peer, button)
        try await send(subscriber, #"{"type":"key","keycode":55,"down":true}"#)
        try await send(peer, #"{"type":"button","button":0,"down":false}"#)
        XCTAssertEqual(run.activity(now: later).action, "Key or button held")

        session.left = expectation(description: "subscriber left")
        subscriber = nil
        await fulfillment(of: [session.left!], timeout: 10)
        session.left = nil
        try await peer.ping()
        XCTAssertEqual(access.monitor.rows.map(\.id), [run.id])
        XCTAssertEqual(run.activity(now: later).action, "Idle")
    }

    func testMonitorRejectsUnsafeIdentityAndKeepsUnknownClientsSeparate() {
        let monitor = Monitor()
        let id = "ae21189b-3114-45f1-b924-6944cc2a285c"
        for invalid in [id.uppercased(), id.replacingOccurrences(of: "45f1", with: "35f1"), "", "bad"] {
            for _ in 0..<2 {
                let row = monitor.join(["id": invalid, "name": "Pi", "project": "demo", "host": "dev"])
                XCTAssertEqual([row.name, row.project, row.host], ["Unknown client", "", ""])
            }
        }
        XCTAssertEqual(Set(monitor.rows.map(\.id)).count, 8)
        for alias in ["FFFFFFFA", "fffffff", "fffffffff", "abcdefg0"] {
            let run = monitor.join(["id": id, "session": alias, "name": "Worker"])
            XCTAssertTrue(run.tooltip.hasPrefix("Worker\nRun ae21189b\n"))
            monitor.leave(run)
        }
        let row = monitor.join(["id": id, "name": "fake\u{202e}name", "project": "/home/demo", "host": "a\nb"])
        XCTAssertEqual([row.name, row.project, row.host], ["Unknown client", "", ""])
        monitor.leave(row)
        let long = monitor.join(["id": id, "name": "  " + String(repeating: "🟢", count: 70), "host": 42])
        XCTAssertEqual(long.name, String(repeating: "🟢", count: 64))
        XCTAssertEqual(long.host, "")
    }

    func testMonitorUsesOnlyCoarseActionLabels() throws {
        let monitor = Monitor()
        let row = monitor.join(["session": "ffffffff"])
        for (method, events, label) in [
            ("capture", [], "Capturing screen"),
            ("ax.subscribe", [], "Listening"),
            ("ax.tree", [], "Accessibility"),
            ("AXPrivate", [], "Accessibility"),
            ("input", ["move", "scroll"], "Pointer input"),
            ("input", ["button", "text"], "Desktop input"),
            ("input", Array(repeating: "key", count: 1000), "Desktop input"),
        ] as [(String, [String], String)] {
            let params = ["events": events.map { ["type": $0] }]
            let data = try JSONSerialization.data(withJSONObject: ["id": 1, "method": method, "params": params])
            let request = try Request(data) { _ in }
            let key = try XCTUnwrap(row.start(request))
            XCTAssertEqual(row.activity().action, label)
            row.finish(key)
            XCTAssertEqual(row.activity().action, label)
        }
        let unknown = try Request(Data(#"{"id":1,"method":"private.method"}"#.utf8)) { _ in }
        XCTAssertNil(row.start(unknown))
        XCTAssertEqual(row.tooltip, "Unknown client\n1 capture · 3 inputs · 3 accessibility calls")
    }

    func testMonitorKeepsConnectionOrderDuringChurn() {
        let monitor = Monitor()
        let rows = (0..<110).map { _ in monitor.join(["id": UUID().uuidString.lowercased()]) }
        XCTAssertEqual(monitor.rows.map(\.id), rows.map(\.id))
        for row in rows.reversed() {
            monitor.leave(row)
            monitor.leave(monitor.join(nil))
        }
        XCTAssertTrue(monitor.rows.isEmpty)
    }

    func testCancelOnlyStopsThisClientsPendingReads() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        defer { access.stop("Off") }
        let session = sessions[0], peer = try Peer(socket.path), other = try Peer(socket.path)
        session.started = expectation(description: "pending")
        session.started!.expectedFulfillmentCount = 5
        for (index, method) in ["capture", "ax.tree", "input", "ax.subscribe"].enumerated() {
            await peer.send(#"{"id":\#(index + 1),"method":"\#(method)"}"# + "\n")
        }
        await other.send(#"{"id":1,"method":"capture"}"# + "\n")
        await fulfillment(of: [session.started!], timeout: 10)
        XCTAssertEqual(access.monitor.rows.map(\.pending).sorted(), [1, 4])
        for (index, target) in ["true", "1.0", "null", #""1""#, "99", "3", "4", "1", "2"].enumerated() {
            await peer.send(#"{"id":\#(10 + index),"method":"cancel","params":{"id":\#(target)}}"# + "\n")
            let reply = try await peer.next()
            XCTAssertEqual(reply?["id"] as? Int, 10 + index)
            XCTAssertEqual(reply?["result"] as? Bool, target == "1" || target == "2")
        }
        XCTAssertEqual(access.monitor.rows.map(\.calls).sorted(), [1, 4])
        XCTAssertEqual(access.monitor.rows.map(\.pending).sorted(), [1, 2])
        for held in session.held { held.resume() }
        let unaffected = try await other.next()
        XCTAssertEqual(unaffected?["result"] as? String, "capture")
        await peer.send(#"{"id":20,"method":"ping"}"# + "\n")
        await peer.send(#"{"id":21,"method":"cancelled"}"# + "\n")
        var replies: [Int: String] = [:]
        for _ in 0..<4 {
            let reply = try await peer.next()
            let id = try XCTUnwrap(reply?["id"] as? Int)
            replies[id] = reply?["result"] as? String ?? (reply?["error"] as? [String: String])?["message"]
        }
        XCTAssertEqual(replies, [3: "input", 4: "ax.subscribe", 20: "connected", 21: "Cancelled"])
        XCTAssertEqual(session.stopped.sorted(), ["ax.tree", "capture"])
        XCTAssertEqual(session.released, 0)
    }

    func testOffDisconnectsAndClears() async throws {
        let access = makeAccess()
        access.enable(until: Date(timeIntervalSinceNow: 60))
        let peer = try Peer(socket.path)
        await peer.send(#"{"id":1,"method":"ping"}"# + "\n")
        _ = try await peer.next()
        access.stop("Off")
        XCTAssertFalse(exists(socket))
        XCTAssertFalse(exists(state))
        XCTAssertTrue(sessions[0].closed)
        XCTAssertEqual(sessions[0].released, 1)
        let end = try await peer.next()
        XCTAssertNil(end)
    }

    func testClientReportsSessionDeadline() throws {
        let until = Date(timeIntervalSinceNow: 60)
        let client = Lease(parent: Lease(until: until))
        let before = Int(until.timeIntervalSinceNow * 1000)
        let remaining = try XCTUnwrap(client.accessRemainingMs as? Int)
        XCTAssertLessThanOrEqual(remaining, before)
        XCTAssertGreaterThanOrEqual(remaining, Int(until.timeIntervalSinceNow * 1000))
        XCTAssertTrue(Lease(parent: Lease()).accessRemainingMs is NSNull)
    }

    func testExpiryWithoutTraffic() async throws {
        let access = makeAccess()
        access.enable(until: Date(timeIntervalSinceNow: 1))
        let peer = try Peer(socket.path)
        try await peer.ping()
        XCTAssertEqual(access.monitor.rows.count, 1)
        let end = try await peer.next()
        XCTAssertNil(end)
        XCTAssertNil(access.grant)
        XCTAssertEqual(access.reason, "Time limit reached. Turn on Desktop access to share again.")
        XCTAssertTrue(access.monitor.rows.isEmpty)
        XCTAssertFalse(exists(state))
    }

    func testPausedAccessExpires() async throws {
        let access = makeAccess()
        access.enable(until: Date(timeIntervalSinceNow: 0.3))
        access.stop("Locked", keep: true)
        XCTAssertNotNil(access.grant)
        for _ in 0..<200 where access.grant != nil { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertNil(access.grant)
        XCTAssertEqual(access.reason, "Time limit reached. Turn on Desktop access to share again.")
        XCTAssertFalse(exists(state))
    }

    func testLockIsCheckedBeforeDispatch() async throws {
        let access = makeAccess()
        let until = Date(timeIntervalSinceNow: 60)
        access.enable(until: until)
        let peer = try Peer(socket.path)
        blocked = "Locked"
        await peer.send(#"{"id":1,"method":"ping"}"# + "\n")
        let end = try await peer.next()
        XCTAssertNil(end)
        XCTAssertFalse(access.on)
        XCTAssertFalse(exists(socket))
        access.open()
        XCTAssertFalse(access.on)
        blocked = nil
        access.open()
        XCTAssertTrue(access.on)
        XCTAssertEqual(access.grant?.until, until)
        XCTAssertEqual(sessions.count, 2)
        access.stop("Off")
    }

    /// Paused, then resumed while the session dictionary still says locked.
    private func resumeTooEarly() -> Access {
        let access = makeAccess()
        access.enable(until: nil)
        access.stop("Locked", keep: true)
        blocked = "Locked"
        access.resume()
        XCTAssertFalse(access.on)
        XCTAssertEqual(retries.count, 1)
        blocked = nil
        return access
    }

    func testResumeRetriesOnceWhenTheUnlockShowsLate() {
        let access = resumeTooEarly()
        defer { access.stop("Off") }
        retries[0]()
        XCTAssertTrue(access.on)
        XCTAssertEqual(sessions.count, 2)
        XCTAssertEqual(retries.count, 1)
    }

    func testFailedRetryDoesNotRepeat() {
        let access = resumeTooEarly()
        defer { access.stop("Off") }
        blocked = "Locked"
        retries[0]()
        blocked = nil
        retries[0]()
        XCTAssertFalse(access.on)
        XCTAssertEqual(retries.count, 1)
    }

    func testResumeThatOpensSchedulesNoRetry() {
        let access = makeAccess()
        access.resume()
        access.enable(until: nil)
        defer { access.stop("Off") }
        access.stop("Asleep", keep: true)
        access.resume()
        XCTAssertTrue(access.on)
        XCTAssertTrue(retries.isEmpty)
    }

    func testStopInvalidatesTheRetry() {
        // The desktop looks usable each time, as it does just before sleep or when the lock shows late.
        for (reason, keep) in [("Asleep", true), ("Locked", true), ("Quit", true), ("Off", false)] {
            retries = []
            let access = resumeTooEarly()
            access.stop(reason, keep: keep)
            retries[0]()
            XCTAssertFalse(access.on, reason)
            XCTAssertFalse(exists(socket), reason)
            XCTAssertEqual(access.reason, reason)
            access.stop("Off")
        }
    }

    func testRetryDoesNotApplyToALaterGrant() {
        let access = resumeTooEarly()
        defer { access.stop("Off") }
        access.stop("Off")
        blocked = "Locked"
        access.enable(until: nil)
        blocked = nil
        retries[0]()
        XCTAssertNotNil(access.grant)
        XCTAssertFalse(access.on)
    }

    func testNewerResumeReplacesTheRetry() {
        let access = resumeTooEarly()
        defer { access.stop("Off") }
        blocked = "Locked"
        access.resume()
        XCTAssertEqual(retries.count, 2)
        blocked = nil
        retries[0]()
        XCTAssertFalse(access.on)
        retries[1]()
        XCTAssertTrue(access.on)
    }

    func testRevokedPermissionClears() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        let peer = try Peer(socket.path)
        granted = [.input, .accessibility]
        await peer.send(#"{"id":1,"method":"ping"}"# + "\n")
        let end = try await peer.next()
        XCTAssertNil(end)
        XCTAssertNil(access.grant)
        XCTAssertFalse(exists(state))
    }

    func testRevokedPermissionStopsAnIdleClient() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        let peer = try Peer(socket.path)
        await peer.send(#"{"id":1,"method":"ping"}"# + "\n")
        _ = try await peer.next()
        granted = [.input, .accessibility]
        let end = try await peer.next()
        XCTAssertNil(end)
        XCTAssertNil(access.grant)
    }

    func testRevokedPermissionStopsEvents() async throws {
        let access = makeAccess()
        access.enable(until: nil)
        let peer = try Peer(socket.path)
        await peer.send(#"{"id":1,"method":"event"}"# + "\n")
        _ = try await peer.next()
        _ = try await peer.next()
        granted = [.input, .accessibility]
        sessions[0].client?.event("test.event", [:])
        XCTAssertNil(access.grant)
        let end = try await peer.next()
        XCTAssertNil(end)
    }

    func testRecoveryLinksOnlyForMissingPermissions() {
        XCTAssertEqual(PermissionPane.screen.url.absoluteString,
                       "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        XCTAssertEqual(PermissionPane.control.url.absoluteString,
                       "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        let cases: [(Set<Permission>, [PermissionPane])] = [
            ([], [.screen, .control]),
            ([.input], [.screen, .control]),
            ([.accessibility], [.screen, .control]),
            ([.input, .accessibility], [.screen]),
            ([.screen], [.control]),
            ([.screen, .input], [.control]),
            ([.screen, .accessibility], [.control]),
            ([.screen, .input, .accessibility], []),
        ]
        for (permissions, panes) in cases {
            granted = permissions
            let access = makeAccess()
            XCTAssertEqual(PermissionRows(access.panelPermissions, reopened: false).helpLinks, panes)
            access.enable(until: nil)
            XCTAssertEqual(access.on, !permissions.isEmpty)
            XCTAssertEqual(PermissionRows(access.panelPermissions, reopened: false).helpLinks, panes)
            access.stop("Off")
        }
    }

    func testControlRequestsOnlyMissingPermissions() {
        let cases: [Set<Permission>] = [[], [.screen], [.input], [.accessibility], [.input, .accessibility]]
        for granted in cases {
            var requested: [Permission] = []
            Permissions.requestControl(granted: granted, requestAX: { requested.append(.accessibility) },
                                       requestInput: { requested.append(.input) })
            let missing = [Permission.accessibility, .input].filter { !granted.contains($0) }
            XCTAssertEqual(requested, missing)
            XCTAssertEqual(PermissionRows(granted, reopened: false).helpLinks.contains(.control), !missing.isEmpty)
        }
    }

    func testRecheckingControlWhileOffDoesNotGrantAccess() {
        granted = []
        let access = makeAccess()
        let cases: [Set<Permission>] = [[], [.accessibility], [.accessibility, .input]]
        for permissions in cases {
            granted = permissions
            access.refresh()
            XCTAssertEqual(access.panelPermissions, granted)
            XCTAssertNil(access.grant)
            XCTAssertFalse(access.on)
            XCTAssertFalse(exists(socket))
            XCTAssertFalse(exists(state))
        }
        XCTAssertTrue(sessions.isEmpty)
    }

    func testChangedBuildStillOffersRecoveryWhileWaiting() throws {
        granted = [] // Settings can still list an earlier approved build.
        let previous = makeAccess()
        previous.enable(until: nil)
        XCTAssertEqual(previous.status, Access.waiting)
        previous.stop("Quit", keep: true)
        code = "b"
        let access = makeAccess()
        defer { access.stop("Off") }
        access.open() // Startup must not resume the old indefinite wait.
        XCTAssertEqual(access.status, "Off")
        XCTAssertFalse(exists(socket))
        XCTAssertTrue(access.reason.hasPrefix("Bitter Computer has changed."))
        XCTAssertNil(access.grant)
        XCTAssertFalse(exists(state))

        let until = Date(timeIntervalSinceNow: 60)
        access.enable(until: until)
        access.refresh()
        XCTAssertEqual(access.status, Access.waiting)
        XCTAssertEqual(PermissionRows(access.panelPermissions, reopened: false).helpLinks, [.screen, .control])
        XCTAssertFalse(access.on)
        XCTAssertFalse(exists(socket))

        granted = [.input, .accessibility]
        access.refresh()
        XCTAssertTrue(access.on)
        XCTAssertTrue(exists(socket))
        XCTAssertEqual(PermissionRows(access.panelPermissions, reopened: false).helpLinks, [.screen])
        granted.insert(.screen)
        access.refresh()
        XCTAssertTrue(PermissionRows(access.panelPermissions, reopened: false).helpLinks.isEmpty)
        XCTAssertEqual(access.grant?.until, until)
        let saved = try XCTUnwrap(Grant(Data(contentsOf: state)))
        XCTAssertEqual(saved.code, code)
        XCTAssertEqual(saved.permissions, granted)
    }

    func testWaitsForPermission() {
        granted = []
        let access = makeAccess()
        let until = Date(timeIntervalSinceNow: 60)
        access.enable(until: until)
        XCTAssertFalse(access.on)
        XCTAssertFalse(exists(socket))
        XCTAssertEqual(access.status, Access.waiting)
        granted = [.screen]
        access.refresh(periodic: true)
        XCTAssertTrue(access.on)
        granted = [.screen, .input]
        access.refresh()
        XCTAssertEqual(access.grant?.permissions, [.screen, .input])
        XCTAssertEqual(access.grant?.until, until)
        access.stop("Off")
    }

    func testVisibleCountdownReusesCheckedPermissionsUntilNextCheck() throws {
        granted = [.input]
        let access = makeAccess()
        XCTAssertEqual(access.panelPermissions, granted)
        access.enable(until: nil)
        granted.insert(.screen)
        access.refresh(periodic: true)
        XCTAssertEqual(access.panelPermissions, [.input])
        XCTAssertEqual(PermissionRows(access.panelPermissions, reopened: false).input, .allowed)
        try access.check() // Active watchdog, including while hidden.
        XCTAssertEqual(access.panelPermissions, granted)
        granted.remove(.input)
        access.refresh() // Showing the window checks immediately.
        XCTAssertFalse(access.on)
        XCTAssertEqual(access.panelPermissions, [.screen])
    }

    func testAccessibilityRowAlwaysReflectsAXAndInputOnlySplitsWhenDifferent() {
        for screen: Set<Permission> in [[], [.screen]] {
            for reopened in [false, true] {
                let neither = PermissionRows(screen, reopened: reopened)
                XCTAssertEqual(neither.accessibility, .request)
                XCTAssertNil(neither.input)
                let input = PermissionRows(screen.union([.input]), reopened: reopened)
                XCTAssertEqual(input.accessibility, .request)
                XCTAssertEqual(input.input, .allowed)
                let ax = PermissionRows(screen.union([.accessibility]), reopened: reopened)
                XCTAssertEqual(ax.accessibility, .allowed)
                XCTAssertEqual(ax.input, reopened ? .request : .reopen)
                let both = PermissionRows(screen.union([.accessibility, .input]), reopened: reopened)
                XCTAssertEqual(both.accessibility, .allowed)
                XCTAssertNil(both.input)
            }
        }
    }

    func testSuppressedPromptsLeadToSettingsWithoutHidingRealGrants() {
        let asked: Set<PermissionPane> = [.screen, .control]
        let denied = PermissionRows([], reopened: false, requested: asked)
        XCTAssertEqual(denied.screen, .settings)
        XCTAssertEqual(denied.accessibility, .settings)
        XCTAssertNil(denied.input)
        XCTAssertTrue(denied.helpLinks.isEmpty)
        XCTAssertFalse(denied.complete)
        let split = PermissionRows([.screen, .accessibility], reopened: false, requested: asked)
        XCTAssertEqual(split.screen, .allowed)
        XCTAssertEqual(split.accessibility, .allowed)
        XCTAssertEqual(split.input, .reopen)
        XCTAssertEqual(split.helpLinks, [.control])
        let retry = PermissionRows([.screen, .accessibility], reopened: true, requested: asked)
        XCTAssertEqual(retry.accessibility, .allowed)
        XCTAssertEqual(retry.input, .settings)
        XCTAssertFalse(retry.complete)
        XCTAssertTrue(retry.helpLinks.isEmpty)
        XCTAssertTrue(PermissionRows([.screen, .accessibility, .input], reopened: true, requested: asked).complete)
    }

    func testNewAXGrantWithStaleInputReopensWithoutChangingAccessOrDeadline() throws {
        for sharing in [false, true] {
            granted = [.screen]
            let first = makeAccess()
            let until = Date(timeIntervalSinceNow: 300)
            if sharing { first.enable(until: until) }
            granted.insert(.accessibility)
            first.refresh() // Return from Settings; posting can still be denied in this process.
            let split = PermissionRows(first.panelPermissions, reopened: false)
            XCTAssertEqual(split.accessibility, .allowed)
            XCTAssertEqual(split.input, .reopen)
            XCTAssertFalse(first.panelPermissions.contains(.input))
            first.stop("Quit", keep: true)
            XCTAssertFalse(exists(socket))
            granted.insert(.input)
            let second = makeAccess()
            second.open()
            XCTAssertEqual(PermissionRows(second.panelPermissions, reopened: true).accessibility, .allowed)
            XCTAssertNil(PermissionRows(second.panelPermissions, reopened: true).input)
            XCTAssertEqual(second.on, sharing)
            XCTAssertEqual(exists(socket), sharing)
            XCTAssertEqual(exists(state), sharing)
            if sharing {
                let deadline = try XCTUnwrap(second.grant?.until)
                XCTAssertEqual(deadline.timeIntervalSince1970, until.timeIntervalSince1970, accuracy: 0.001)
            }
            second.stop("Off")
        }
    }

    func testRelaunchKeepsDeadline() {
        let until = Date(timeIntervalSinceNow: 60)
        let first = makeAccess()
        first.enable(until: until)
        first.stop("Quit", keep: true)
        let second = makeAccess()
        XCTAssertFalse(second.on)
        second.open()
        XCTAssertTrue(second.on)
        XCTAssertEqual(second.grant!.until!.timeIntervalSince1970, until.timeIntervalSince1970, accuracy: 0.001)
        second.stop("Off")
    }

    func testRelaunchClearsChangedAppAndLostPermission() {
        makeAccess().enable(until: nil)
        code = "b"
        XCTAssertNil(makeAccess().grant)
        XCTAssertFalse(exists(state))
        makeAccess().enable(until: nil)
        granted = [.screen]
        let access = makeAccess()
        access.open()
        XCTAssertNil(access.grant)
        XCTAssertFalse(exists(state))
    }

    func testDamagedGrantIsNotAccess() throws {
        for text in ["", "{}", #"{"code":"a","permissions":[]}"#, #"{"until":"x","code":"a","permissions":[]}"#,
                     #"{"until":null,"code":"a","permissions":["other"]}"#,
                     #"{"until":1e100,"code":"a","permissions":[]}"#] {
            try Data(text.utf8).write(to: state)
            let access = makeAccess()
            XCTAssertNil(access.grant, text)
            XCTAssertEqual(access.reason,
                           "Couldn’t read the saved access setting. Turn on Desktop access to share again.", text)
            XCTAssertFalse(exists(state), text)
        }
    }

    func testUnreadableGrantIsNotAccess() throws {
        // Reading a directory as a file fails, even for root.
        try FileManager.default.createDirectory(at: state, withIntermediateDirectories: false)
        let access = makeAccess()
        XCTAssertNil(access.grant)
        XCTAssertEqual(access.reason,
                       "Couldn’t read the saved access setting. Turn on Desktop access to share again.")
        XCTAssertFalse(exists(state))
    }

    func testExpiredSavedGrantIsNotAccess() throws {
        try Data(#"{"until":1,"code":"a","permissions":[]}"#.utf8).write(to: state)
        let access = makeAccess()
        XCTAssertNil(access.grant)
        XCTAssertEqual(access.reason, "Time limit reached. Turn on Desktop access to share again.")
        XCTAssertFalse(exists(state))
    }

    func testDesktopState() {
        XCTAssertEqual(Desktop.blocked(nil), "No desktop session")
        XCTAssertEqual(Desktop.blocked([:]), "Another user is active")
        XCTAssertNil(Desktop.blocked(["kCGSSessionOnConsoleKey": true]))
        XCTAssertEqual(Desktop.blocked(["kCGSSessionOnConsoleKey": true, "CGSSessionScreenIsLocked": true]), "Locked")
        XCTAssertNil(Desktop.blocked(["kCGSSessionOnConsoleKey": true, "CGSSessionScreenIsLocked": false]))
    }

    func testRemaining() {
        let now = Date()
        XCTAssertEqual(remaining(until: now + 45, now: now), "45s")
        XCTAssertEqual(remaining(until: now + 900, now: now), "15m")
        XCTAssertEqual(remaining(until: now + 5400, now: now), "1h 30m")
        XCTAssertEqual(remaining(until: now - 1, now: now), "0s")
    }
}
