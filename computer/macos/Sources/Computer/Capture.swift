import Foundation

@MainActor final class Capture {
    init(session: String) {}

    func capabilities() -> [String: Any] {
        ["available": false, "reason": "Not implemented", "sources": [Any]()]
    }

    func capture(_ params: [String: Any], lease: Lease) async throws -> [String: Any] {
        throw Failure("Not implemented")
    }
}
