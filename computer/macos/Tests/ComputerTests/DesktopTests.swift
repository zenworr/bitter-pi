import AppKit
import XCTest
@testable import Computer

@MainActor private final class IdleSession: Session {
    func dispatch(_: Client, _: String, _: [String: Any]) async throws -> Any { NSNull() }
    func release(_: Client) {}
    func close() {}
}

/// Private notification centers, so nothing reaches other apps or depends on the Mac's real state.
@MainActor final class DesktopTests: XCTestCase {
    private static let locked = Notification.Name("com.apple.screenIsLocked")
    private static let unlocked = Notification.Name("com.apple.screenIsUnlocked")
    private static let sleep = NSWorkspace.willSleepNotification
    private static let wake = NSWorkspace.didWakeNotification
    private static let away = NSWorkspace.sessionDidResignActiveNotification
    private static let back = NSWorkspace.sessionDidBecomeActiveNotification
    /// On the console, without the undocumented lock key.
    private static let usable: [String: Any] = ["kCGSSessionOnConsoleKey": true]

    private var directory: URL!
    private var workspace: NotificationCenter!
    private var distributed: NotificationCenter!
    private var snapshot: [String: Any]?
    private var retries: [@MainActor @Sendable () -> Void] = []
    private var access: Access!
    private var desktop: Desktop!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString.prefix(8))
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        workspace = NotificationCenter()
        distributed = NotificationCenter()
        snapshot = Self.usable
        retries = []
        access = Access(
            socket: directory.appending(path: "s"), state: directory.appending(path: "grant"),
            system: System(identity: { "a" }, granted: { [.screen] }, blocked: { Desktop.blocked(self.snapshot) },
                           later: { self.retries.append($0) }),
            make: { IdleSession() })
        desktop = Desktop(access, workspace: workspace, distributed: distributed)
    }

    override func tearDown() async throws {
        access.stop("Off")
        // The outstanding blocks are shared, so end them all.
        for name in [Self.wake, Self.back, Self.unlocked] { post(name) }
        XCTAssertNil(Desktop.blocked(Self.usable))
        desktop = nil
        access = nil
        try FileManager.default.removeItem(at: directory)
    }

    private func post(_ name: Notification.Name) {
        let center: NotificationCenter = [Self.locked, Self.unlocked].contains(name) ? distributed : workspace
        center.post(name: name, object: nil)
    }

    private func assertPaused(_ reason: String, line: UInt = #line) {
        XCTAssertFalse(access.on, line: line)
        XCTAssertNotNil(access.grant, line: line)
        XCTAssertEqual(access.reason, reason, line: line)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appending(path: "s").path), line: line)
    }

    func testEachBlockEndsWithItsOwnNotification() {
        access.enable(until: nil)
        for (start, end, reason) in [(Self.locked, Self.unlocked, "Locked"), (Self.sleep, Self.wake, "Asleep"),
                                     (Self.away, Self.back, "Another user is active")] {
            XCTAssertTrue(access.on)
            post(start)
            assertPaused(reason)
            for other in [Self.unlocked, Self.wake, Self.back] where other != end {
                post(other)
                assertPaused(reason)
            }
            post(end)
            XCTAssertTrue(access.on, reason)
        }
    }

    func testWakeAndSwitchDoNotUndoALock() {
        for (start, end) in [(Self.sleep, Self.wake), (Self.away, Self.back)] {
            for order in [[Self.locked, start], [start, Self.locked]] {
                access.enable(until: nil)
                for name in order { post(name) }
                post(end)
                assertPaused("Locked")
                post(Self.unlocked)
                XCTAssertTrue(access.on)
                access.stop("Off")
            }
        }
    }

    func testUnlockDoesNotUndoSleepOrSwitch() {
        access.enable(until: nil)
        for name in [Self.locked, Self.away, Self.sleep, Self.unlocked] { post(name) }
        assertPaused("Another user is active")
        post(Self.back)
        assertPaused("Asleep")
        post(Self.wake)
        XCTAssertTrue(access.on)
    }

    func testRetryAndReconnectRespectAnOutstandingLock() {
        access.enable(until: nil)
        for name in [Self.locked, Self.sleep, Self.wake] { post(name) }
        XCTAssertEqual(retries.count, 1)
        retries.last?()
        assertPaused("Locked")
        access.open()
        assertPaused("Locked")
    }

    func testLockWithoutAGrantBlocksALaterOne() {
        post(Self.locked)
        XCTAssertNil(access.grant)
        access.enable(until: nil)
        assertPaused("Locked")
        post(Self.unlocked)
        XCTAssertTrue(access.on)
    }

    func testRepeatedLockEndsWithOneUnlock() {
        access.enable(until: nil)
        post(Self.locked)
        post(Self.locked)
        post(Self.unlocked)
        XCTAssertTrue(access.on)
    }

    func testUnlockDoesNotOverrideTheSnapshot() {
        access.enable(until: nil)
        post(Self.locked)
        snapshot = ["kCGSSessionOnConsoleKey": true, "CGSSessionScreenIsLocked": true]
        post(Self.unlocked)
        assertPaused("Locked")
        snapshot = Self.usable
        retries.last?()
        XCTAssertTrue(access.on)
        snapshot = nil
        XCTAssertThrowsError(try access.check())
        assertPaused("No desktop session")
    }

    func testAccessChecksReadOutstandingBlocks() {
        XCTAssertNil(Desktop.blocked(Self.usable))
        post(Self.locked)
        XCTAssertEqual(Desktop.blocked(Self.usable), "Locked")
        XCTAssertEqual(Desktop.blocked(["kCGSSessionOnConsoleKey": true, "CGSSessionScreenIsLocked": false]), "Locked")
        XCTAssertEqual(Desktop.blocked([:]), "Another user is active")
        XCTAssertEqual(Desktop.blocked(nil), "No desktop session")
    }
}
