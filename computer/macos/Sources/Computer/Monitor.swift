import Combine
import Foundation

/// Live groups only. Wire IDs are untrusted hints, never handles for Disconnect.
@MainActor final class Monitor: ObservableObject {
    @Published private var revision = 0
    private(set) var rows: [Usage] = []
    var visible = false { didSet { changed() } }
    private var scheduled = false

    fileprivate func changed() {
        guard visible, !scheduled else { return }
        scheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(50)) { [weak self] in
            guard let self else { return }
            scheduled = false
            if visible { revision &+= 1 }
        }
    }

    func join(_ metadata: [String: Any]?) -> Usage {
        let wire = Self.identifier(metadata?["id"])
        if let wire, let row = rows.first(where: { $0.wire == wire }) {
            row.connections += 1
            return row
        }
        let row = Usage(self, wire, wire == nil ? nil : metadata)
        rows.append(row)
        changed()
        return row
    }

    func leave(_ row: Usage) {
        row.connections -= 1
        if row.connections == 0 {
            rows.removeAll { $0 === row }
            changed()
        }
    }

    private static func identifier(_ value: Any?) -> UUID? {
        guard let text = value as? String, text.utf8.count == 36,
              let id = UUID(uuidString: text), id.uuidString.lowercased() == text,
              id.uuid.6 >> 4 == 4, id.uuid.8 >> 6 == 2 else { return nil }
        return id
    }
}

@MainActor final class Usage: Identifiable {
    let id = UUID()
    let name, project, host: String
    fileprivate let wire: UUID?
    fileprivate var connections = 1
    private weak var monitor: Monitor?
    private let identifiers: String
    private var listeners: Set<ObjectIdentifier> = [], holders: Set<ObjectIdentifier> = []
    private var captures = 0, inputs = 0
    private var running: [Int: String] = [:]
    private var last = "Idle"
    private var updated = ContinuousClock.now
    private(set) var calls = 0
    var pending: Int { running.count }

    fileprivate init(_ monitor: Monitor, _ wire: UUID?, _ metadata: [String: Any]?) {
        func label(_ key: String, fallback: String = "") -> String {
            guard let value = metadata?[key] as? String, value.utf16.prefix(1025).count <= 1024 else { return fallback }
            let unsafe = CharacterSet.controlCharacters.union(.newlines).union(CharacterSet(charactersIn: "/\\"))
            guard value.rangeOfCharacter(from: unsafe) == nil else { return fallback }
            let trimmed = value.trimmingCharacters(in: .whitespaces)
            let short = String(trimmed.unicodeScalars.prefix(64)).trimmingCharacters(in: .whitespaces)
            return short.isEmpty ? fallback : short
        }
        self.monitor = monitor
        self.wire = wire
        name = label("name", fallback: "Unknown client")
        project = label("project")
        host = label("host")
        let session = metadata?["session"] as? String ?? ""
        let valid = session.utf8.count == 8 && session.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
        let run = wire.map { "Run \($0.uuidString.lowercased().prefix(8))" } ?? ""
        identifiers = valid ? "Session \(session) · \(run)" : run
    }

    var tooltip: String {
        func count(_ n: Int, _ unit: String) -> String { "\(n) \(unit)" + (n == 1 ? "" : "s") }
        let who = [name, project, host].filter { !$0.isEmpty }.joined(separator: " · ")
        let counts = [count(captures, "capture"), count(inputs, "input"),
                      count(calls - captures - inputs, "accessibility call")].joined(separator: " · ")
        return [who, identifiers, counts].filter { !$0.isEmpty }.joined(separator: "\n")
    }

    func listening(_ client: Client, _ enabled: Bool) {
        if enabled { listeners.insert(ObjectIdentifier(client)) }
        else { listeners.remove(ObjectIdentifier(client)) }
        monitor?.changed()
    }

    /// Finishing the request or leaving redraws the row.
    func holding(_ client: Client, _ held: Bool) {
        if held { holders.insert(ObjectIdentifier(client)) }
        else { holders.remove(ObjectIdentifier(client)) }
    }

    func start(_ request: Request) -> Int? {
        let action: String
        switch request.method {
        case "capture":
            captures += 1
            action = "Capturing screen"
        case "ax.subscribe": action = "Listening"
        case let method where method.hasPrefix("ax.") || method.hasPrefix("AX"): action = "Accessibility"
        case "input":
            inputs += 1
            action = request.inputAction
        default: return nil
        }
        calls += 1
        running[calls] = action
        monitor?.changed()
        return calls
    }

    func finish(_ key: Int?) {
        guard let key, let action = running.removeValue(forKey: key) else { return }
        last = action
        updated = .now
        monitor?.changed()
    }

    func activity(now: ContinuousClock.Instant = .now) -> (active: Bool, action: String, age: String) {
        if let key = running.keys.max(), let action = running[key] { return (true, action, "now") }
        let seconds = updated.duration(to: now).components.seconds
        if seconds < 2 { return (calls > 0, last, "now") }
        if !holders.isEmpty { return (true, "Key or button held", "now") }
        let age = seconds < 60 ? "\(seconds)s" : seconds < 3600 ? "\(seconds / 60)m" : "\(seconds / 3600)h"
        return (false, listeners.isEmpty ? "Idle" : "Listening", age + " ago")
    }
}

private extension Request {
    var inputAction: String {
        // Bound work before casting individual events in a potentially large batch.
        guard let events = params["events"] as? [Any], events.count <= 64 else { return "Desktop input" }
        var keyboard = false, pointer = false
        for event in events {
            switch (event as? [String: Any])?["type"] as? String {
            case "key", "text": keyboard = true
            case "move", "button", "scroll": pointer = true
            case "wait": continue
            default: return "Desktop input"
            }
        }
        if keyboard == pointer { return "Desktop input" }
        return keyboard ? "Keyboard input" : "Pointer input"
    }
}
