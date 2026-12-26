import Foundation

/// Permission to act, checked from any thread. A client's lease ends with its connection or the session.
final class Lease: @unchecked Sendable {
    private let lock = NSLock()
    private let until: Date?
    private let parent: Lease?
    private var open = true

    init(until: Date? = nil, parent: Lease? = nil) {
        self.until = until
        self.parent = parent
    }

    /// Client leases inherit the sharing session’s deadline. JSON null means no deadline.
    var accessRemainingMs: Any {
        if let until { return max(0, Int(until.timeIntervalSinceNow * 1000)) }
        return parent?.accessRemainingMs ?? NSNull()
    }

    func close() {
        lock.withLock { open = false }
    }

    /// Throws CancellationError once access or the connection has ended. Call before every OS side effect.
    func check() throws {
        try Task.checkCancellation()
        try parent?.check()
        let valid = lock.withLock { open }
        if !valid || until.map({ Date() >= $0 }) == true { throw CancellationError() }
    }
}
