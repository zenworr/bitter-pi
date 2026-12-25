import Foundation

private func posix(_ action: String) -> Failure {
    Failure("\(action): \(String(cString: strerror(errno)))")
}

private func prepare(_ fd: Int32) {
    _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
    _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
}

/// Listens on a private Unix socket until closed. The caller holds the lock that makes unlinking safe.
@MainActor final class Server {
    private let path: String
    private let source: DispatchSourceRead

    init(path: String, accepted: @escaping @MainActor (Int32) -> Void) throws {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let capacity = MemoryLayout.size(ofValue: address.sun_path)
        guard path.utf8.count < capacity else {
            throw Failure("The socket path is longer than \(capacity - 1) bytes: \(path)")
        }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw posix("Can’t create the socket") }
        prepare(fd)
        unlink(path)
        // The directory is private, so nobody can connect before chmod.
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bound == 0, chmod(path, 0o600) == 0, listen(fd, 128) == 0 else {
            let error = posix("Can’t listen on \(path)")
            Darwin.close(fd)
            if bound == 0 { unlink(path) }
            throw error
        }
        self.path = path
        source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        source.setEventHandler {
            MainActor.assumeIsolated {
                let peer = accept(fd, nil, nil)
                guard peer >= 0 else { return }
                prepare(peer)
                var on: Int32 = 1
                setsockopt(peer, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
                accepted(peer)
            }
        }
        source.setCancelHandler { Darwin.close(fd) }
        source.resume()
    }

    func close() {
        guard !source.isCancelled else { return }
        unlink(path)
        source.cancel()
    }
}

/// One connection. Its requests run concurrently and end with it.
@MainActor final class Client {
    static let unread = 64 * 1024 * 1024

    let lease: Lease
    private let monitor: Monitor?
    private(set) var usage: Usage?
    private let fd: Int32
    private let session: Session
    let check: @MainActor (Access.Check) throws -> Void
    private let left: @MainActor (Client) -> Void
    private var reader: DispatchSourceRead?
    private var writer: DispatchSourceWrite?
    private var input = Data()
    private var output: [Data] = []
    private var written = 0
    private var queued = 0
    private var tasks: [Int: (readID: Int?, operation: Int?, task: Task<Void, Never>)] = [:]
    private var sequence = 0
    private var active = true

    init(fd: Int32, session: Session, lease: Lease, monitor: Monitor? = nil,
         check: @escaping @MainActor (Access.Check) throws -> Void,
         left: @escaping @MainActor (Client) -> Void) {
        self.fd = fd
        self.session = session
        self.lease = lease
        self.monitor = monitor
        self.check = check
        self.left = left
        let reader = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        reader.setEventHandler { MainActor.assumeIsolated { self.read() } }
        reader.setCancelHandler { Darwin.close(fd) }
        self.reader = reader
        reader.resume()
    }

    func listening() {
        if active { usage?.listening(self, true) }
    }

    /// Send an event unless access has ended.
    func event(_ method: String, _ params: [String: Any]) {
        guard active, (try? lease.check()) != nil, (try? check(.all)) != nil else { return }
        do {
            send(try Client.encode(["method": method, "params": params]))
        } catch {
            NSLog("Can’t encode %@: %@", method, error.localizedDescription)
        }
    }

    /// Cancel this client's work, release what it holds and disconnect.
    func close() {
        leave()
        output = []
        disconnect()
    }

    private func read() {
        var chunk = [UInt8](repeating: 0, count: 256 * 1024)
        let count = Darwin.read(fd, &chunk, chunk.count)
        if count < 0, errno == EAGAIN || errno == EINTR { return }
        guard count > 0 else { return close() }
        // A rejected client stays only until its error is written. Discard the rest.
        guard active else { return }
        var start = 0
        while active, let end = chunk[start..<count].firstIndex(of: 10) {
            input.append(contentsOf: chunk[start..<end])
            start = end + 1
            let line = input
            input = Data()
            receive(line)
        }
        guard active else { return }
        input.append(contentsOf: chunk[start..<count])
    }

    private func receive(_ line: Data) {
        let request: Request
        do {
            request = try Request(line) { metadata in
                if usage == nil { usage = monitor?.join(metadata) }
            }
        } catch { return reject(error.localizedDescription) }
        // Cancel before tasks from earlier lines in this batch can start.
        if request.method == "cancel" {
            do {
                try lease.check()
                try check(.all)
                let cancelled = cancelRead(request.params["id"])
                send(try Client.encode(["id": request.id, "result": cancelled]))
            } catch { close() }
            return
        }
        sequence += 1
        let key = sequence
        let readID = request.method == "capture" || request.method == "ax.tree" ? request.id : nil
        tasks[key] = (readID, usage?.start(request), Task {
            await reply(to: request, key: key)
            let finished = tasks.removeValue(forKey: key)
            usage?.finish(finished?.operation)
        })
    }

    private func cancelRead(_ target: Any?) -> Bool {
        guard let id = Request.identifier(target),
              let pending = tasks.first(where: { $0.value.readID == id }) else { return false }
        // Only an explicit cancel suppresses a reply. Other calls can throw CancellationError.
        tasks[pending.key] = nil
        usage?.finish(pending.value.operation)
        pending.value.task.cancel()
        return true
    }

    private func reply(to request: Request, key: Int) async {
        var data: Data?
        do {
            try lease.check()
            try check(.all)
            let result = try await session.dispatch(self, request.method, request.params)
            guard tasks[key] != nil else { return }
            data = try await Client.encoded(["id": request.id, "result": result])
            // Permission, deadline or lock state may have changed during the request.
            try check(.all)
        } catch {
            // The failure may be the first sign of a removed permission. If so, end access instead of replying.
            guard active, tasks[key] != nil, (try? check(.all)) != nil else { return }
            var fields = (error as? Failure)?.data ?? [:]
            fields["message"] = error is CancellationError ? "Cancelled" : error.localizedDescription
            data = (try? Client.encode(["id": request.id, "error": fields]))
                ?? (try? Client.encode(["id": request.id, "error": ["message": fields["message"]!]]))
        }
        if let data, tasks[key] != nil { send(data) }
    }

    /// Images and trees can be large, so encode them off the main thread.
    private nonisolated static func encoded(_ message: [String: Any]) async throws -> Data {
        try Task.checkCancellation()
        return try encode(message)
    }

    private nonisolated static func encode(_ message: [String: Any]) throws -> Data {
        // JSONSerialization raises an Objective-C exception for values such as NaN.
        guard JSONSerialization.isValidJSONObject(message) else {
            throw Failure("The result contains a value that JSON cannot represent")
        }
        return try JSONSerialization.data(withJSONObject: message, options: .withoutEscapingSlashes) + [10]
    }

    private func reject(_ message: String) {
        leave()
        if let data = try? Client.encode(["error": ["message": message]]) { output.append(data) }
        flush()
    }

    private func leave() {
        guard active else { return }
        active = false
        lease.close()
        for pending in tasks.values {
            pending.task.cancel()
            usage?.finish(pending.operation)
        }
        tasks.removeAll()
        session.release(self)
        usage?.listening(self, false)
    }

    private func send(_ data: Data) {
        guard active else { return }
        // A client that stops reading must not grow the helper without bound.
        if queued > Client.unread { return close() }
        output.append(data)
        queued += data.count
        if writer == nil { flush() }
    }

    private func flush() {
        while let data = output.first {
            let count = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress! + written, data.count - written) }
            if count < 0 {
                if errno == EINTR { continue }
                guard errno == EAGAIN else { return close() }
                return wait()
            }
            written += count
            if written == data.count {
                output.removeFirst()
                queued -= written
                written = 0
            }
        }
        writer?.cancel()
        writer = nil
        if !active { disconnect() }
    }

    private func wait() {
        guard writer == nil else { return }
        // Each source closes its own descriptor, only after its cancellation.
        let copy = dup(fd)
        guard copy >= 0 else { return close() }
        _ = fcntl(copy, F_SETFD, FD_CLOEXEC)
        let writer = DispatchSource.makeWriteSource(fileDescriptor: copy, queue: .main)
        writer.setEventHandler { MainActor.assumeIsolated { self.flush() } }
        writer.setCancelHandler { Darwin.close(copy) }
        self.writer = writer
        writer.resume()
    }

    private func disconnect() {
        guard let reader else { return }
        self.reader = nil
        shutdown(fd, SHUT_RDWR)
        writer?.cancel()
        writer = nil
        reader.cancel()
        // Only now: a rejected client can still have replies to write, which Off must be able to discard.
        if let usage { monitor?.leave(usage) }
        usage = nil
        left(self)
    }
}

struct Request {
    let id: Int
    let method: String
    let params: [String: Any]

    static func identifier(_ value: Any?) -> Int? {
        guard let id = value as? NSNumber, CFGetTypeID(id) == CFNumberGetTypeID(),
              !CFNumberIsFloatType(id), abs(id.doubleValue) < 9_007_199_254_740_992 else { return nil }
        return id.intValue
    }

    init(_ line: Data, identify: ([String: Any]?) -> Void) throws {
        guard let object = try? JSONSerialization.jsonObject(with: line) else { throw Failure("Invalid JSON") }
        guard let object = object as? [String: Any] else { throw Failure("Expected a JSON object") }
        guard let id = Request.identifier(object["id"]), let method = object["method"] as? String else {
            throw Failure("Expected a safe integer id and a method string")
        }
        let params = object["params"] ?? [String: Any]()
        guard let params = params as? [String: Any] else { throw Failure("Expected params to be an object") }
        identify(object["client"] as? [String: Any])
        self.id = id
        self.method = method
        self.params = params
    }
}
