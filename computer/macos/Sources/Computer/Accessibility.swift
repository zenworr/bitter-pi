import Foundation

final class Accessibility {
    func capabilities() -> [String: Any] {
        ["available": false, "reason": "Not implemented", "api": "ax"]
    }

    func dispatch(_ client: Client, _ method: String, _ params: [String: Any]) async throws -> Any {
        throw Failure("Not implemented")
    }

    @MainActor func release(_ client: Client) {}

    @MainActor func close() {}
}
