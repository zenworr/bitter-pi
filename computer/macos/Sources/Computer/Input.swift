import Foundation

@MainActor final class Input {
    init(capture: Capture) {}

    func capabilities() -> [String: Any] {
        ["available": false, "reason": "Not implemented", "devices": [Any]()]
    }

    func dispatch(_ client: Client, _ params: [String: Any]) async throws -> [String: Any] {
        throw Failure("Not implemented")
    }

    func release(_ client: Client) {}
}
