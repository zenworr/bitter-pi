import CoreGraphics
import XCTest
@testable import Computer

/// Events are recorded, never posted.
@MainActor
final class InputTests: XCTestCase {
    private final class Owner {}

    private let a = Owner(), b = Owner()
    private var displays = [Display]()
    private var reads = 0
    private var events = [CGEvent]()
    private var capture: Capture!
    private var input: Input!
    private var revalidate: @MainActor () throws -> Void = {}

    override func setUp() async throws {
        displays = [Display(id: 1, bounds: CGRect(x: 0, y: 0, width: 1000, height: 800), pixels: [2000, 1600], rotation: 0),
                    Display(id: 2, bounds: CGRect(x: -500, y: 100, width: 500, height: 400), pixels: [500, 400], rotation: 0)]
        events = []
        capture = Capture(session: "now") { [unowned self] in
            reads += 1
            return displays
        }
        input = Input(capture: capture)
        input.allowed = { true }
        input.post = { [unowned self] in events.append($0) }
        input.cursor = { CGPoint(x: 10, y: 20) }
    }

    private func view(source: Int = 2) -> [String: Any] {
        ["source": source, "geometry": capture.geometry, "logical": [100.0, 50.0, 200.0, 100.0], "pixels": [100, 50],
         "frame": [500, 400]]
    }

    @discardableResult
    private func run(_ batch: [[String: Any]], owner: Owner? = nil, view: [String: Any]? = nil,
                     check: @escaping () throws -> Void = {}) async throws -> Int? {
        var params: [String: Any] = ["events": batch]
        params["view"] = view
        // Pass through JSON, as real requests do.
        let data = try JSONSerialization.data(withJSONObject: params)
        let parsed = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        return try await input.dispatch(ObjectIdentifier(owner ?? a), parsed, revalidate: revalidate, check: check)["submitted"] as? Int
    }

    private var types: [CGEventType] { events.map(\.type) }

    func testImagePixelsMapToGlobalPoints() async throws {
        try await run([["type": "move", "x": 0, "y": 0], ["type": "move", "x": 99, "y": 49]], view: view())
        XCTAssertEqual(events.map(\.location), [CGPoint(x: -399, y: 151), CGPoint(x: -201, y: 249)])
        XCTAssertEqual(types, [.mouseMoved, .mouseMoved])
    }

    func testDragDoubleClickAndModifiers() async throws {
        let count = try await run([
            ["type": "button", "button": 0, "down": true], ["type": "move", "dx": 5, "dy": -2],
            ["type": "button", "button": 0, "down": false],
            ["type": "key", "keycode": 55, "down": true], ["type": "key", "keycode": 8], ["type": "key", "keycode": 55, "down": false],
            ["type": "button", "button": 1], ["type": "button", "button": 1],
        ])
        XCTAssertEqual(count, 8)
        XCTAssertEqual(Array(types.prefix(3)), [.leftMouseDown, .leftMouseDragged, .leftMouseUp])
        XCTAssertEqual(events[2].location, CGPoint(x: 15, y: 18))
        XCTAssertEqual(events[3...6].map { $0.flags.contains(.maskCommand) }, [true, true, true, false])
        XCTAssertEqual(events[7...10].map { $0.getIntegerValueField(.mouseEventClickState) }, [1, 1, 2, 2])
        XCTAssertEqual(Array(types[7...10]), [.rightMouseDown, .rightMouseUp, .rightMouseDown, .rightMouseUp])
    }

    func testTextAndScroll() async throws {
        try await run([["type": "text", "text": "é👩‍💻\r\n"], ["type": "scroll", "dx": 3, "dy": 40]])
        XCTAssertEqual(events.count, 7)
        var length = 0
        var units = [UniChar](repeating: 0, count: 20)
        events[2].keyboardGetUnicodeString(maxStringLength: 20, actualStringLength: &length, unicodeString: &units)
        XCTAssertEqual(String(utf16CodeUnits: units, count: length), "👩‍💻")
        XCTAssertEqual(events[4].getIntegerValueField(.keyboardEventKeycode), 36)
        XCTAssertEqual(events[6].getIntegerValueField(.scrollWheelEventPointDeltaAxis1), -40)
        XCTAssertEqual(events[6].getIntegerValueField(.scrollWheelEventPointDeltaAxis2), -3)
    }

    func testMalformedBatchesPostNothing() async throws {
        let cases: [([String: Any], [String: Any]?)] = [
            (["type": "tap"], nil), (["type": "move", "x": 100, "y": 0], view()), (["type": "move", "x": 1, "y": 1], nil),
            (["type": "move", "x": 1, "dy": 1], view()), (["type": "button", "button": 272], nil),
            (["type": "button", "button": 0, "down": 1], nil), (["type": "button", "button": true], nil),
            (["type": "key", "keysym": "Return"], nil), (["type": "key"], nil), (["type": "text", "text": "\u{1b}"], nil),
            (["type": "scroll", "steps": [1, 0]], nil), (["type": "wait", "ms": -1], nil),
        ]
        for (event, view) in cases {
            do {
                try await run([["type": "button", "button": 0], event], view: view)
                XCTFail("Accepted \(event)")
            } catch let error as Failure {
                XCTAssertTrue(error.message.hasPrefix("events[1]: "), error.message)
            }
        }
        XCTAssertEqual(events.count, 0)
    }

    func testValidationReadsDisplaysOnce() async throws {
        let current = view()
        reads = 0
        do {
            try await run([["type": "move", "x": 1, "y": 1], ["type": "move", "x": 2, "y": 2], ["type": "tap"]],
                          view: current)
            XCTFail("Accepted a malformed batch")
        } catch let error as Failure {
            XCTAssertTrue(error.message.hasPrefix("events[2]: "), error.message)
        }
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(events.count, 0)
    }

    func testOutdatedViewRejectsClicksAndReleasesHeldInput() async throws {
        var stale = view()
        stale["geometry"] = "old"
        for view in [stale, view(source: 9), [:]] {
            events = []
            try await run([["type": "key", "keycode": 56, "down": true]])
            do {
                try await run([["type": "button", "button": 0]], view: view)
                XCTFail("Clicked with an outdated view")
            } catch let error as Failure {
                XCTAssertEqual(error.data["submitted"] as? Int, 0)
                XCTAssertEqual(error.data["uncertain"] as? Bool, false)
            }
            XCTAssertEqual(events.map { $0.getIntegerValueField(.keyboardEventKeycode) }, [56, 56])
            XCTAssertFalse(events[1].flags.contains(.maskShift))
        }
    }

    func testLayoutChangeStopsABatchAndReleases() async throws {
        input.post = { [unowned self] in
            events.append($0)
            displays[1].bounds.origin.x -= 10
        }
        do {
            try await run([["type": "button", "button": 0, "down": true], ["type": "move", "x": 1, "y": 1]], view: view())
            XCTFail("Moved with an old view")
        } catch let error as Failure {
            XCTAssertEqual(error.data["submitted"] as? Int, 1)
            XCTAssertEqual(error.data["uncertain"] as? Bool, false)
        }
        XCTAssertEqual(types, [.leftMouseDown, .leftMouseUp])
    }

    func testLayoutChangeAfterAMoveStopsTheClick() async throws {
        input.post = { [unowned self] in
            events.append($0)
            displays[1].bounds.origin.x -= 10
        }
        do {
            try await run([["type": "move", "x": 1, "y": 1], ["type": "wait", "ms": 1], ["type": "button", "button": 0]],
                          view: view())
            XCTFail("Clicked a point from the old layout")
        } catch let error as Failure {
            XCTAssertEqual(error.data["submitted"] as? Int, 1)
            XCTAssertEqual(error.data["uncertain"] as? Bool, false)
        }
        XCTAssertEqual(types, [.mouseMoved])
    }

    func testMissingPermissionIsAnErrorNotSubmission() async throws {
        input.allowed = { false }
        do {
            try await run([["type": "button", "button": 0]])
            XCTFail("Reported an event macOS would drop")
        } catch let error as Failure {
            XCTAssertEqual(error.data["submitted"] as? Int, 0)
        }
        XCTAssertEqual(events.count, 0)
        XCTAssertEqual(input.capabilities()["available"] as? Bool, false)
    }

    func testLockSnapshotAfterWaitStopsInputAndReleasesButton() async throws {
        var snapshots = 0
        revalidate = {
            snapshots += 1
            if snapshots > 1 { throw Failure("Locked") }
        }
        do {
            try await run([["type": "button", "button": 0, "down": true], ["type": "wait", "ms": 1],
                           ["type": "text", "text": "a"]])
            XCTFail("Typed on a locked desktop")
        } catch let error as Failure {
            XCTAssertEqual(error.message, "Locked")
            XCTAssertEqual(error.data["submitted"] as? Int, 2)
            XCTAssertEqual(error.data["uncertain"] as? Bool, false)
        }
        XCTAssertEqual(types, [.leftMouseDown, .leftMouseUp])
        XCTAssertEqual(snapshots, 2)
    }

    func testLockSnapshotBeforeFirstPostAndDuringLongText() async throws {
        var snapshots = 0
        revalidate = {
            snapshots += 1
            if snapshots > 1 { throw Failure("Locked") }
        }
        for _ in 0..<2 {
            do {
                try await run([["type": "text", "text": String(repeating: "a", count: 100)]])
                XCTFail("Typed on a locked desktop")
            } catch let error as Failure {
                XCTAssertEqual(error.message, "Locked")
                XCTAssertEqual(error.data["submitted"] as? Int, 0)
                XCTAssertEqual(error.data["uncertain"] as? Bool, !events.isEmpty)
            }
            if snapshots == 2 {
                XCTAssertGreaterThan(events.count, 0)
                XCTAssertLessThanOrEqual(events.count, 64)
            } else {
                XCTAssertEqual(events.count, 0)
            }
            events = []
        }
        XCTAssertEqual(snapshots, 3)
    }

    func testPermissionRemovedDuringTextStopsTypingAndReleases() async throws {
        var permitted = true
        input.allowed = { permitted }
        input.post = { [unowned self] in
            events.append($0)
            if events.count == 3 { permitted = false } // Shift, then the first character.
        }
        do {
            try await run([["type": "key", "keycode": 56, "down": true],
                           ["type": "text", "text": String(repeating: "a", count: 200)], ["type": "key", "keycode": 36]])
            XCTFail("Reported text macOS would drop")
        } catch let error as Failure {
            XCTAssertEqual(error.message, "macOS does not allow control")
            XCTAssertEqual(error.data["submitted"] as? Int, 1)
            XCTAssertEqual(error.data["uncertain"] as? Bool, true)
        }
        // At most 32 characters, between the Shift press and its release.
        XCTAssertLessThanOrEqual(events.count, 2 + 2 * 32)
        XCTAssertEqual(events.last?.getIntegerValueField(.keyboardEventKeycode), 56)
        XCTAssertFalse(events.last!.flags.contains(.maskShift))

        // The rest is not typed once permission returns.
        permitted = true
        events = []
        input.post = { [unowned self] in events.append($0) }
        try await run([["type": "key", "keycode": 8]])
        XCTAssertEqual(events.map { $0.getIntegerValueField(.keyboardEventKeycode) }, [8, 8])
    }

    func testLongTextDoesNotCheckPermissionForEveryCharacter() async throws {
        var checks = 0
        input.allowed = {
            checks += 1
            return true
        }
        try await run([["type": "text", "text": String(repeating: "a", count: 320)]])
        XCTAssertEqual(events.count, 640)
        XCTAssertEqual(checks, 11) // Once for the event and once per 32 posts.
    }

    func testPermissionRemovedDuringAWaitStopsTheNextEvent() async throws {
        var checks = 0
        input.allowed = {
            checks += 1
            return checks <= 2 // The press and the wait.
        }
        do {
            try await run([["type": "button", "button": 0, "down": true], ["type": "wait", "ms": 1],
                           ["type": "text", "text": "a"]])
            XCTFail("Typed without permission")
        } catch let error as Failure {
            XCTAssertEqual(error.data["submitted"] as? Int, 2)
            XCTAssertEqual(error.data["uncertain"] as? Bool, false)
        }
        XCTAssertEqual(types, [.leftMouseDown, .leftMouseUp])
    }

    func testPermissionIsCheckedAfterReadingDisplays() async throws {
        var permitted = true, reads = 0
        input = Input(capture: Capture(session: "now") { [unowned self] in
            reads += 1
            if reads == 2 { permitted = false } // Validation reads them first, then the event.
            return displays
        })
        input.allowed = { permitted }
        input.post = { [unowned self] in events.append($0) }
        do {
            try await run([["type": "key", "keycode": 8]])
            XCTFail("Posted without permission")
        } catch let error as Failure {
            XCTAssertEqual(error.data["submitted"] as? Int, 0)
            XCTAssertEqual(error.data["uncertain"] as? Bool, false)
        }
        XCTAssertEqual(reads, 2)
        XCTAssertEqual(events.count, 0)
    }

    func testHeldInputLastsUntilItsConnectionReleases() async throws {
        try await run([["type": "button", "button": 0, "down": true], ["type": "key", "keycode": 56, "down": true]])
        try await run([["type": "move", "dx": 1, "dy": 1]], owner: b)
        input.release(ObjectIdentifier(b))
        XCTAssertEqual(types.last, .leftMouseDragged)
        XCTAssertTrue(events.last!.flags.contains(.maskShift))
        input.release(ObjectIdentifier(a))
        input.release(ObjectIdentifier(a))
        XCTAssertEqual(events.count, 5)
        XCTAssertEqual(events[3].getIntegerValueField(.keyboardEventKeycode), 56)
        XCTAssertFalse(events[3].flags.contains(.maskShift))
        XCTAssertEqual(types[4], .leftMouseUp)
    }

    private func assertConflict(_ batch: [[String: Any]], at index: Int, line: UInt = #line) async throws {
        let count = events.count
        do {
            try await run(batch, owner: b)
            XCTFail("Used another connection's button or key", line: line)
        } catch let error as Failure {
            XCTAssertEqual(error.message, "events[\(index)]: Another connection holds this button or key", line: line)
            XCTAssertEqual(error.data["submitted"] as? Int, 0, line: line)
            XCTAssertEqual(error.data["uncertain"] as? Bool, false, line: line)
        }
        XCTAssertEqual(events.count, count, line: line)
    }

    func testAnotherConnectionCannotUseAHeldButtonOrKey() async throws {
        let items: [[String: Any]] = [["type": "button", "button": 0], ["type": "key", "keycode": 0],
                                      ["type": "key", "keycode": 56]]
        for item in items {
            events = []
            let down = item.merging(["down": true]) { $1 }, up = item.merging(["down": false]) { $1 }
            try await run([down])
            for event in [item, down, up] {
                // The earlier move is not posted either.
                try await assertConflict([["type": "move", "dx": 1, "dy": 1], event], at: 1)
            }
            // The owner still holds it and can press it again and release it.
            try await run([["type": "move", "dx": 1, "dy": 1], down, up])
            XCTAssertEqual(events.count, 4)
            input.release(ObjectIdentifier(a))
            XCTAssertEqual(events.count, 4)
            // Once released, the other connection can use it.
            try await run([item], owner: b)
            XCTAssertEqual(events.count, 6)
        }
    }

    func testAConflictReleasesOnlyTheRejectedConnection() async throws {
        try await run([["type": "button", "button": 0, "down": true]])
        try await run([["type": "button", "button": 1, "down": true]], owner: b)
        do {
            try await run([["type": "button", "button": 0]], owner: b)
            XCTFail("Used another connection's button")
        } catch is Failure {}
        XCTAssertEqual(types, [.leftMouseDown, .rightMouseDown, .rightMouseUp])
        try await run([["type": "move", "dx": 1, "dy": 1]])
        XCTAssertEqual(types.last, .leftMouseDragged)
    }

    func testTextCannotUseAnotherConnectionsHeldKey() async throws {
        for (code, conflicts, allowed) in [
            (0, ["a", "\n\té"], "\r\n\t"), (36, ["\n", "a\r", "a\r\n"], "a\t"), (48, ["\t", "a\t"], "a\n"),
            (56, [], "a\n\t"),
        ] as [(Int, [String], String)] {
            events = []
            try await run([["type": "key", "keycode": code, "down": true]])
            for text in conflicts { try await assertConflict([["type": "text", "text": text]], at: 0) }
            try await run([["type": "text", "text": allowed]], owner: b)
            XCTAssertEqual(events.count, 1 + 2 * allowed.count)
            // The same connection may still type while it holds the key.
            try await run([["type": "text", "text": "a\n\t"]])
            XCTAssertEqual(events.count, 7 + 2 * allowed.count)
            // Its text posted key-ups for 0, Return and Tab, but not Shift.
            if code != 56 { try await run([["type": "key", "keycode": code]], owner: b) }
            let beforeRelease = events.count
            input.release(ObjectIdentifier(a))
            XCTAssertEqual(events.count - beforeRelease, code == 56 ? 1 : 0)
        }
    }

    func testOnlyWhatIsStillHeldConflicts() async throws {
        let button: [String: Any] = ["type": "button", "button": 0], key: [String: Any] = ["type": "key", "keycode": 0]
        try await run([button.merging(["down": true]) { $1 }, key.merging(["down": true]) { $1 }])
        // Button 0 and key 0 are different. So are other buttons and keys.
        try await run([["type": "button", "button": 1], ["type": "key", "keycode": 1]], owner: b)
        XCTAssertEqual(events.count, 6)
        try await run([key.merging(["down": false]) { $1 }])
        try await run([key, ["type": "text", "text": "a"]], owner: b)
        XCTAssertEqual(events.count, 11)
        try await assertConflict([button], at: 0)
        input.release(ObjectIdentifier(a))
        try await run([button], owner: b)
        XCTAssertEqual(events.count, 14)
        XCTAssertEqual(Array(types.suffix(3)), [.leftMouseUp, .leftMouseDown, .leftMouseUp])
    }

    func testCancellationReleasesAndLetsTheNextBatchRun() async throws {
        let first = Task { try await run([["type": "button", "button": 0, "down": true], ["type": "wait", "ms": 60000],
                                          ["type": "move", "dx": 9, "dy": 9]]) }
        defer { first.cancel() }
        for _ in 0..<2000 where events.isEmpty { try await Task.sleep(nanoseconds: 1_000_000) }
        XCTAssertEqual(types, [.leftMouseDown])
        let second = Task { try await run([["type": "move", "dx": 1, "dy": 1]], owner: b) }
        try await Task.sleep(nanoseconds: 5_000_000)
        XCTAssertEqual(events.count, 1)
        first.cancel()
        _ = try await second.value
        do {
            _ = try await first.value
            XCTFail("Finished after cancellation")
        } catch is CancellationError {}
        XCTAssertEqual(types, [.leftMouseDown, .leftMouseUp, .mouseMoved])
    }

    func testCancelledQueuedBatchLeavesWithoutLettingTheNextOneOvertake() async throws {
        let first = Task { try await run([["type": "button", "button": 0, "down": true], ["type": "wait", "ms": 60000]]) }
        defer { first.cancel() }
        for _ in 0..<2000 where events.isEmpty { try await Task.sleep(nanoseconds: 1_000_000) }
        let second = Task { try await run([["type": "button", "button": 1]], owner: b) }
        try await Task.sleep(nanoseconds: 5_000_000)
        let third = Task { try await run([["type": "move", "dx": 1, "dy": 1]], owner: b) }
        try await Task.sleep(nanoseconds: 5_000_000)
        second.cancel()
        // Returns while the first batch still waits.
        do {
            _ = try await second.value
            XCTFail("Finished after cancellation")
        } catch is CancellationError {}
        try await Task.sleep(nanoseconds: 5_000_000)
        XCTAssertEqual(types, [.leftMouseDown])
        first.cancel()
        _ = try await third.value
        XCTAssertEqual(types, [.leftMouseDown, .leftMouseUp, .mouseMoved])
    }

    func testEndedAccessStopsBetweenCharacters() async throws {
        do {
            try await run([["type": "text", "text": "abc"]]) { [unowned self] in
                if events.count >= 2 { throw CancellationError() }
            }
            XCTFail("Typed after access ended")
        } catch is CancellationError {}
        XCTAssertEqual(events.count, 2)
    }
}
