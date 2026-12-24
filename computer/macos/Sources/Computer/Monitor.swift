import Combine
import Foundation

/// Live groups only. Wire IDs are untrusted hints, never handles for Disconnect.
@MainActor final class Monitor: ObservableObject {
    let objectWillChange = ObservableObjectPublisher()
    private(set) var rows: [Usage] = []
    var visible = false { didSet { changed() } }
    private var scheduled = false

    fileprivate func changed() {
        guard visible, !scheduled else { return }
        scheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(50)) { [weak self] in
            guard let self else { return }
            scheduled = false
            if visible { objectWillChange.send() }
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
    private var running: [Int: String] = [:]
    private var last = "Idle"
    private var updated = Date()
    private(set) var calls = 0
    var pending: Int { running.count }

    fileprivate init(_ monitor: Monitor, _ wire: UUID?, _ metadata: [String: Any]?) {
        func label(_ key: String, fallback: String = "") -> String {
            guard let value = metadata?[key] as? String else { return fallback }
            let unsafe = CharacterSet.controlCharacters.union(.newlines).union(CharacterSet(charactersIn: "/\\"))
            guard value.rangeOfCharacter(from: unsafe) == nil else { return fallback }
            let short = String(value.trimmingCharacters(in: .whitespaces).unicodeScalars.prefix(64))
            return short.isEmpty ? fallback : short
        }
        self.monitor = monitor
        self.wire = wire
        name = label("name", fallback: "Unknown client")
        project = label("project")
        host = label("host")
    }

    func start(_ request: Request) -> Int? {
        guard let action = request.action else { return nil }
        calls += 1
        running[calls] = action
        monitor?.changed()
        return calls
    }

    func finish(_ key: Int?) {
        guard let key, let action = running.removeValue(forKey: key) else { return }
        last = action
        updated = Date()
        monitor?.changed()
    }

    func activity(now: Date = Date()) -> (active: Bool, action: String, age: String) {
        if let key = running.keys.max(), let action = running[key] { return (true, action, "now") }
        let seconds = Int(now.timeIntervalSince(updated))
        if seconds < 2 { return (calls > 0, last, "now") }
        let age = seconds < 60 ? "\(seconds)s" : seconds < 3600 ? "\(seconds / 60)m" : "\(seconds / 3600)h"
        return (false, "Idle", age + " ago")
    }
}

private extension Request {
    var action: String? {
        switch method {
        case "ping", "capabilities", "cancel": return nil
        case "capture": return "Capturing screen"
        case "ax.subscribe": return "Listening"
        case _ where method.hasPrefix("ax.") || method.hasPrefix("AX"): return "Accessibility"
        case "input":
            var keyboard = false, pointer = false
            for event in params["events"] as? [[String: Any]] ?? [] {
                switch event["type"] as? String {
                case "key", "text": keyboard = true
                case "move", "button", "scroll": pointer = true
                case "wait": continue
                default: return "Desktop input"
                }
            }
            if keyboard != pointer { return keyboard ? "Keyboard input" : "Pointer input" }
            return "Desktop input"
        default: return "Desktop input"
        }
    }
}
