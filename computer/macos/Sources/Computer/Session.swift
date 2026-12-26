import Foundation

/// An error for the client. Extra fields join `message` in the reply.
struct Failure: LocalizedError {
    let message: String
    let data: [String: Any]

    init(_ message: String, _ data: [String: Any] = [:]) {
        self.message = message
        self.data = data
    }

    var errorDescription: String? { message }
}

/// What clients can reach while access is on. A new one is made each time access opens.
@MainActor protocol Session: AnyObject {
    func dispatch(_ client: Client, _ method: String, _ params: [String: Any]) async throws -> Any
    func release(_ client: Client)
    func close()
}

@MainActor final class DesktopSession: Session {
    private let capture = Capture(session: UUID().uuidString)
    private let accessibility = Accessibility()
    private lazy var input = Input(capture: capture)

    func dispatch(_ client: Client, _ method: String, _ params: [String: Any]) async throws -> Any {
        switch method {
        case "ping":
            return "connected"
        case "capabilities":
            let system = ProcessInfo.processInfo.operatingSystemVersion
            return [
                "platform": "macos",
                "desktop": "macOS \(system.majorVersion).\(system.minorVersion).\(system.patchVersion)",
                "version": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "development",
                "capture": capture.capabilities(),
                "input": input.capabilities(),
                "accessibility": accessibility.capabilities(),
                "accessRemainingMs": client.lease.accessRemainingMs,
            ] as [String: Any]
        case "capture":
            return try await capture.capture(params, lease: client.lease)
        case "input":
            return try await input.dispatch(client, params)
        case _ where method.hasPrefix("AX") || method.hasPrefix("ax."):
            return try await accessibility.dispatch(client, method, params)
        default:
            throw Failure("Unknown method: \(method)")
        }
    }

    func release(_ client: Client) {
        input.release(client)
        accessibility.release(client)
    }

    func close() {
        accessibility.close()
    }
}
