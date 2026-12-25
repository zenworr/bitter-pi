import AppKit
import CoreGraphics
import Foundation

/// Ordered pointer and keyboard batches through Core Graphics events.
@MainActor
final class Input {
    enum Event: Equatable {
        case moveTo(display: CGDirectDisplayID, x: Double, y: Double)
        case moveBy(dx: Double, dy: Double)
        case button(Int, down: Bool?)
        case key(CGKeyCode, down: Bool?)
        case text(String)
        case scroll(dx: Int32, dy: Int32)
        case wait(milliseconds: Double)
    }

    private enum Held: Hashable {
        case button(Int)
        case key(CGKeyCode)
    }

    private static let modifiers: [CGKeyCode: CGEventFlags] = [
        56: .maskShift, 60: .maskShift, 59: .maskControl, 62: .maskControl,
        58: .maskAlternate, 61: .maskAlternate, 55: .maskCommand, 54: .maskCommand, 63: .maskSecondaryFn,
    ]

    private let capture: Capture
    private let source = CGEventSource(stateID: .privateState)
    private var held: [ObjectIdentifier: [Held]] = [:]
    private var busy = false
    private var queue: [(id: UUID, turn: CheckedContinuation<Void, Error>)] = []
    /// The pointer position after this batch's own moves, which the system may not report yet.
    private var position: CGPoint?
    private var click = (button: -1, count: 0, time: 0.0, point: CGPoint.zero)
    /// Replaced by tests. The permission check never prompts.
    var allowed: () -> Bool = { CGPreflightPostEventAccess() }
    var post: (CGEvent) -> Void = { $0.post(tap: .cghidEventTap) }
    var cursor: () -> CGPoint = { CGEvent(source: nil)?.location ?? .zero }

    init(capture: Capture) {
        self.capture = capture
    }

    func capabilities() -> [String: Any] {
        allowed()
            ? ["available": true, "devices": ["pointer", "keyboard"]]
            : ["available": false, "reason": "macOS does not allow control"]
    }

    func dispatch(_ client: Client, _ params: [String: Any]) async throws -> [String: Any] {
        let owner = ObjectIdentifier(client), lease = client.lease
        // A completed click leaves an empty list.
        defer { client.usage?.holding(client, held[owner]?.isEmpty == false) }
        return try await dispatch(owner, params, revalidate: { try client.check(.desktop) }) { try lease.check() }
    }

    func dispatch(_ owner: ObjectIdentifier, _ params: [String: Any],
                  revalidate: @MainActor () throws -> Void, check: @escaping () throws -> Void) async throws -> [String: Any] {
        try await waitForTurn()
        defer { finishTurn() }
        return ["submitted": try await run(params, owner: owner, revalidate: revalidate, check: check)]
    }

    /// Batches run in arrival order. A cancelled one leaves the queue without waiting for those ahead.
    private func waitForTurn() async throws {
        try Task.checkCancellation()
        guard busy else {
            busy = true
            return
        }
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (turn: CheckedContinuation<Void, Error>) in
                if Task.isCancelled {
                    turn.resume(throwing: CancellationError())
                } else {
                    queue.append((id, turn))
                }
            }
        } onCancel: {
            Task { @MainActor in self.leaveQueue(id) }
        }
    }

    private func leaveQueue(_ id: UUID) {
        // Absent if its turn came first. The batch then stops at its first check.
        guard let index = queue.firstIndex(where: { $0.id == id }) else { return }
        queue.remove(at: index).turn.resume(throwing: CancellationError())
    }

    private func finishTurn() {
        if queue.isEmpty {
            busy = false
        } else {
            queue.removeFirst().turn.resume()
        }
    }

    /// Post releases for everything this connection holds. Needs no access, because it runs after access ends.
    func release(_ client: Client) {
        release(ObjectIdentifier(client))
        client.usage?.holding(client, false)
    }

    func release(_ owner: ObjectIdentifier) {
        while let item = held[owner]?.last {
            try? press(item, down: false, owner: owner)
        }
        held[owner] = nil
    }

    private func run(_ params: [String: Any], owner: ObjectIdentifier,
                     revalidate: @MainActor () throws -> Void, check: () throws -> Void) async throws -> Int {
        position = nil
        defer { position = nil }
        var submitted = 0, uncertain = false, posts = 0
        var needsSnapshot = false

        /// Let the app handle Off between posts. Task.yield alone can starve the AppKit run loop.
        /// Returns whether it slept.
        @discardableResult
        func pause() async throws -> Bool {
            posts += 1
            let sleeps = posts % 32 == 0
            if sleeps { try await Task.sleep(nanoseconds: 1_000_000) }
            try Task.checkCancellation()
            try check()
            // Only a live lease may recheck shared access. If the desktop locked without a
            // notification, stop every client, including those still holding keys or buttons.
            if sleeps || needsSnapshot {
                try revalidate()
                needsSnapshot = false
            }
            return sleeps
        }

        do {
            try await pause()
            // Reject a malformed or outdated batch before posting any of it.
            try JSON.fields(params, ["events", "view"])
            let before = capture.displays
            let events = try parse(params["events"], view: params["view"], displays: before)
            try rejectConflicts(events, owner: owner)
            let geometry = capture.geometry(of: before)
            needsSnapshot = true // The batch may have waited in the queue or taken time to validate.
            for event in events {
                try await pause()
                let displays = capture.displays
                if capture.geometry(of: displays) != geometry, params["view"] != nil || position != nil {
                    // A point from the old layout may be over something else now.
                    position = nil
                    throw Failure("The display layout changed. Capture again.")
                }
                // Last, so nothing slow comes between this and posting.
                // Posting reports nothing back, so a missing permission would look like success.
                guard allowed() else { throw Failure("macOS does not allow control") }
                switch event {
                case let .moveTo(display, x, y):
                    guard let bounds = displays.first(where: { $0.id == display })?.bounds else {
                        throw Failure("The view is out of date. Capture again.")
                    }
                    try move(to: CGPoint(x: bounds.minX + x, y: bounds.minY + y))
                case let .moveBy(dx, dy):
                    let start = position ?? cursor()
                    try move(to: clamp(CGPoint(x: start.x + dx, y: start.y + dy), from: start, on: displays))
                case let .button(number, down):
                    // A press and its release are posted without suspending, so nothing can split them.
                    uncertain = true
                    if down != false { try press(.button(number), down: true, owner: owner) }
                    if down != true { try press(.button(number), down: false, owner: owner) }
                case let .key(code, down):
                    uncertain = true
                    if down != false { try press(.key(code), down: true, owner: owner) }
                    if down != true { try press(.key(code), down: false, owner: owner) }
                case let .text(text):
                    for character in text {
                        // Long text can outlast the permission. Checking after each sleep limits what macOS could
                        // drop unnoticed without asking for every character.
                        if try await pause(), !allowed() { throw Failure("macOS does not allow control") }
                        uncertain = true
                        try type(character, owner: owner)
                    }
                case let .scroll(dx, dy):
                    // Core Graphics counts up and left as positive.
                    guard let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                              wheel1: -dy, wheel2: -dx, wheel3: 0) else { throw refused }
                    if let position { event.location = position }
                    send(event)
                case let .wait(milliseconds):
                    try await Task.sleep(nanoseconds: UInt64(milliseconds * 1_000_000))
                    needsSnapshot = true
                }
                submitted += 1
                uncertain = false
            }
        } catch {
            release(owner)
            if error is CancellationError { throw error }
            let message = (error as? Failure)?.message ?? error.localizedDescription
            throw Failure(message, ["submitted": submitted, "uncertain": uncertain])
        }
        return submitted
    }

    // MARK: Validation

    /// Another connection's button or key must not be pressed again or released here.
    /// Batches run one at a time, so nothing new can be held before this one ends.
    private func rejectConflicts(_ events: [Event], owner: ObjectIdentifier) throws {
        var others: Set<Held> = []
        for (other, items) in held where other != owner { others.formUnion(items) }
        if others.isEmpty { return }
        // Text can be long, so read it only if one of its keys is held.
        let typing = Self.textKeys.contains { others.contains(.key($0)) }
        for (index, event) in events.enumerated() {
            let conflict = switch event {
            case let .button(number, _): others.contains(.button(number))
            case let .key(code, _): others.contains(.key(code))
            case let .text(text): typing && text.contains { others.contains(.key(Self.textKey($0))) }
            case .moveTo, .moveBy, .scroll, .wait: false
            }
            if conflict { throw Failure("events[\(index)]: Another connection holds this button or key") }
        }
    }

    private func parse(_ events: Any?, view: Any?, displays: [Display]) throws -> [Event] {
        guard let events = events as? [Any] else { throw Failure("events must be an array") }
        var seen: (view: [String: Any], display: Display)?
        if let view {
            // A click that follows a look at an old layout is as wrong as a move.
            guard let view = view as? [String: Any] else { throw Failure("view must be the object returned by capture") }
            let id = try JSON.integer(view["source"], "view.source")
            guard view["geometry"] as? String == capture.geometry(of: displays),
                  let display = displays.first(where: { Int($0.id) == id }) else {
                throw Failure("The view is out of date. Capture again.")
            }
            seen = (view, display)
        }
        return try events.enumerated().map { index, event in
            do {
                guard let event = event as? [String: Any] else { throw Failure("Expected an object") }
                return try parse(event, seen: seen)
            } catch let error as Failure {
                throw Failure("events[\(index)]: \(error.message)")
            }
        }
    }

    private func parse(_ event: [String: Any], seen: (view: [String: Any], display: Display)?) throws -> Event {
        switch event["type"] as? String {
        case "move":
            if event["dx"] != nil || event["dy"] != nil {
                try JSON.fields(event, ["type", "dx", "dy"])
                return .moveBy(dx: try JSON.number(event["dx"], "dx"), dy: try JSON.number(event["dy"], "dy"))
            }
            try JSON.fields(event, ["type", "x", "y"])
            return try target(x: JSON.number(event["x"], "x"), y: JSON.number(event["y"], "y"), seen: seen)
        case "button":
            try JSON.fields(event, ["type", "button", "down"])
            let button = try JSON.integer(event["button"], "button")
            guard 0..<32 ~= button else { throw Failure("button must be a macOS button number from 0 to 31") }
            return .button(button, down: try JSON.boolean(event["down"], "down"))
        case "key":
            guard event["keysym"] == nil else {
                throw Failure("keysym is for Linux. Use a macOS virtual keycode, or text for characters.")
            }
            try JSON.fields(event, ["type", "keycode", "down"])
            let code = try JSON.integer(event["keycode"], "keycode")
            guard 0..<128 ~= code else { throw Failure("keycode must be a macOS virtual key code from 0 to 127") }
            return .key(CGKeyCode(code), down: try JSON.boolean(event["down"], "down"))
        case "text":
            try JSON.fields(event, ["type", "text"])
            guard let text = event["text"] as? String else { throw Failure("text must be a string") }
            if let control = text.unicodeScalars.first(where: {
                ($0.value < 32 || $0.value == 127) && !["\n", "\r", "\t"].contains($0)
            }) { throw Failure("No key for control character U+\(String(control.value, radix: 16))") }
            return .text(text)
        case "scroll":
            try JSON.fields(event, ["type", "dx", "dy"])
            return .scroll(dx: try wheel(JSON.number(event["dx"], "dx")), dy: try wheel(JSON.number(event["dy"], "dy")))
        case "wait":
            try JSON.fields(event, ["type", "ms"])
            let milliseconds = try JSON.number(event["ms"], "ms")
            guard 0...1e12 ~= milliseconds else { throw Failure("ms is out of range") }
            return .wait(milliseconds: milliseconds)
        default:
            throw Failure("Unknown type: \(event["type"] ?? "none")")
        }
    }

    private func wheel(_ value: Double) throws -> Int32 {
        guard abs(value) < Double(Int32.max) else { throw Failure("Scroll distance is out of range") }
        return Int32(value.rounded())
    }

    /// Convert a pixel in the captured image to points relative to its display.
    private func target(x: Double, y: Double, seen: (view: [String: Any], display: Display)?) throws -> Event {
        guard let (view, display) = seen else { throw Failure("x and y need the view returned by capture") }
        let logical = try JSON.numbers(view["logical"], "view.logical", count: 4)
        let pixels = try JSON.integers(view["pixels"], "view.pixels", count: 2).map(Double.init)
        guard 0...max(0, pixels[0] - 1) ~= x, 0...max(0, pixels[1] - 1) ~= y, pixels[0] > 0, pixels[1] > 0 else {
            throw Failure("x or y is outside the \(Int(pixels[0]))×\(Int(pixels[1])) view")
        }
        let point = CGPoint(x: logical[0] + (x + 0.5) * logical[2] / pixels[0],
                            y: logical[1] + (y + 0.5) * logical[3] / pixels[1])
        guard CGRect(origin: .zero, size: display.bounds.size).contains(point) else {
            throw Failure("x or y is outside the source")
        }
        return .moveTo(display: display.id, x: point.x, y: point.y)
    }

    // MARK: Events

    private var refused: Failure { Failure("macOS did not create the input event") }

    private func send(_ event: CGEvent) {
        // Keep flags macOS sets itself, for example the keypad flag on arrow keys.
        var flags = event.flags.subtracting([.maskShift, .maskControl, .maskAlternate, .maskCommand])
        for case let .key(code) in held.values.joined() {
            if let flag = Self.modifiers[code] { flags.formUnion(flag) }
        }
        event.flags = flags
        post(event)
    }

    private func press(_ item: Held, down: Bool, owner: ObjectIdentifier) throws {
        // Record a press before posting it and forget it before posting its release.
        held[owner, default: []].removeAll { $0 == item }
        if down { held[owner, default: []].append(item) }
        switch item {
        case let .key(code):
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { throw refused }
            send(event)
        case let .button(number):
            let point = position ?? cursor()
            let type: CGEventType = switch number {
            case 0: down ? .leftMouseDown : .leftMouseUp
            case 1: down ? .rightMouseDown : .rightMouseUp
            default: down ? .otherMouseDown : .otherMouseUp
            }
            let event = try mouse(type, at: point, button: number)
            if down {
                let now = ProcessInfo.processInfo.systemUptime
                let again = click.button == number && now - click.time <= NSEvent.doubleClickInterval
                    && hypot(point.x - click.point.x, point.y - click.point.y) <= 4
                click = (number, again ? click.count + 1 : 1, now, point)
            }
            // Apps recognize double clicks from this count, not from timing.
            event.setIntegerValueField(.mouseEventClickState, value: Int64(click.button == number ? click.count : 1))
            send(event)
        }
    }

    /// Every key code `textKey` can return.
    private static let textKeys: [CGKeyCode] = [0, 36, 48]

    /// The virtual key that types a character. Key 0 carries the character itself.
    private static func textKey(_ character: Character) -> CGKeyCode {
        switch character {
        case "\n", "\r", "\r\n": 36
        case "\t": 48
        default: 0
        }
    }

    private func type(_ character: Character, owner: ObjectIdentifier) throws {
        let code = Self.textKey(character)
        let units = Array(character.utf16)
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { throw refused }
            // A text tap posts a key-up too, even if this connection held that key before typing.
            if !down { held[owner]?.removeAll { $0 == .key(code) } }
            if code == 0 { event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units) }
            send(event)
        }
    }

    private func move(to point: CGPoint) throws {
        let start = position ?? cursor()
        // Apps only follow a drag if moves are posted as dragged events for the held button.
        let button = held.values.joined().compactMap { item -> Int? in
            if case let .button(number) = item { return number }
            return nil
        }.min()
        let type: CGEventType = switch button {
        case nil: .mouseMoved
        case 0: .leftMouseDragged
        case 1: .rightMouseDragged
        default: .otherMouseDragged
        }
        let event = try mouse(type, at: point, button: button ?? 0)
        event.setIntegerValueField(.mouseEventDeltaX, value: Int64((point.x - start.x).rounded()))
        event.setIntegerValueField(.mouseEventDeltaY, value: Int64((point.y - start.y).rounded()))
        send(event)
        position = point
    }

    private func mouse(_ type: CGEventType, at point: CGPoint, button: Int) throws -> CGEvent {
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point,
                                  mouseButton: button == 0 ? .left : button == 1 ? .right : .center) else { throw refused }
        event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button))
        return event
    }

    /// Keep a relative move on a display, as the system does for a physical pointer.
    private func clamp(_ point: CGPoint, from start: CGPoint, on displays: [Display]) -> CGPoint {
        let bounds = displays.map(\.bounds)
        if bounds.contains(where: { $0.contains(point) }) { return point }
        guard let edge = bounds.first(where: { $0.contains(start) }) ?? bounds.first else { return point }
        return CGPoint(x: min(max(point.x, edge.minX), edge.maxX - 1), y: min(max(point.y, edge.minY), edge.maxY - 1))
    }
}
