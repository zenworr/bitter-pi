import ApplicationServices
import XCTest
@testable import Computer

/// Offline: no permission is needed and no other application is contacted.
final class AccessibilityTests: XCTestCase {
    /// Defaults to another process, because calls to this one are refused.
    private func element(_ pid: pid_t = getppid()) -> AXUIElement { AXUIElementCreateApplication(pid) }

    private func parse(_ json: String) throws -> Any {
        try JSONSerialization.jsonObject(with: Data(json.utf8), options: .fragmentsAllowed)
    }

    func testValuesSurviveBothDirections() throws {
        let handles = Handles()
        for json in [
            #""héllo""#, "true", "1", "1.5", "null", #"["a",[2]]"#, #"{"CGPoint":[1.5,-2]}"#, #"{"CGSize":[3,4]}"#,
            #"{"CGRect":[1,2,3,4]}"#, #"{"CFRange":[2,5]}"#, #"{"CFURL":"https://example.org/a"}"#,
            #"{"CFData":"AAEC"}"#, #"{"CFDate":12.5}"#, #"{"CFDictionary":{"a":true,"b":{"CGPoint":[0,0]}}}"#,
            #"{"CFAttributedString":[{"attributes":{"AXFont":{"CFDictionary":{"size":12}}},"string":"b"}]}"#,
        ] {
            let result = handles.encode(try handles.decode(try parse(json)))
            let data = try JSONSerialization.data(
                withJSONObject: result, options: [.fragmentsAllowed, .sortedKeys, .withoutEscapingSlashes])
            XCTAssertEqual(String(decoding: data, as: UTF8.self), json)
        }
        // A flag must not reach the application as the number 1.
        XCTAssertEqual(CFGetTypeID(try handles.decode(try parse("true"))), CFBooleanGetTypeID())
    }

    func testValuesJSONCannotCarry() throws {
        let handles = Handles()
        var point = CGPoint(x: CGFloat.nan, y: .infinity)
        var error = AXError.noValue
        for value in [AXValueCreate(.cgPoint, &point)!, NSNumber(value: Double.nan),
                      NSString(characters: [0xD800, 0x61], length: 2)] as [CFTypeRef] {
            let result = handles.encode(value)
            XCTAssertTrue(JSONSerialization.isValidJSONObject([result]))
            XCTAssertNoThrow(try JSONSerialization.data(withJSONObject: [result]))
        }
        let encoded = handles.encode(AXValueCreate(.axError, &error)!) as? [String: Int]
        XCTAssertEqual(encoded, ["AXError": Int(AXError.noValue.rawValue)])
    }

    func testRejectsBadValues() throws {
        let handles = Handles()
        for json in [#"{"CGPoint":[1]}"#, #"{"CGPoint":["a",1]}"#, #"{"CFRange":[1.5,2]}"#, #"{"CFData":"%"}"#,
                     #"{"CGPoint":[0,0],"CGSize":[0,0]}"#, "{}", #"{"AXUIElement":"nope:0"}"#, #"{"system":"rm"}"#] {
            XCTAssertThrowsError(try handles.decode(try parse(json)), json)
        }
    }

    func testRefsBelongToOneConnection() throws {
        let first = Handles(), second = Handles()
        let ref = first.ref(element())
        XCTAssertEqual(first.ref(element()), ref)
        XCTAssertNotEqual(first.ref(element(1)), ref)
        XCTAssertTrue(CFEqual(try first.element(ref), element()))
        _ = second.ref(element(1))
        XCTAssertThrowsError(try second.element(ref))
        for bad in [ref + "9", "0", 0, NSNull()] as [Any] { XCTAssertThrowsError(try first.element(bad)) }
        // Opaque values keep their type and can be passed back.
        let color = CGColor(gray: 0, alpha: 1)
        let encoded = try XCTUnwrap(first.encode(color) as? [String: String])
        XCTAssertTrue(CFEqual(try first.decode(encoded), color))
        XCTAssertThrowsError(try first.element(encoded.values.first))
        XCTAssertThrowsError(try first.decode(["AXUIElement": encoded.values.first!]))
    }

    func testBulkResultsKeepErrorsApartFromMissingAttributes() {
        func failure(_ error: AXError) -> CFTypeRef {
            var error = error
            return AXValueCreate(.axError, &error)!
        }
        var node = AXNode()
        node.fill(["AXRole", "AXTitle", "AXValue", "AXHelp", "AXChildren"],
                  ["AXButton" as NSString, failure(.noValue), failure(.cannotComplete), NSNull(),
                   [element(), element(1)] as NSArray], expand: true)
        XCTAssertEqual(node.attributes.keys.sorted(), ["AXRole"])
        XCTAssertEqual(node.errors, ["AXValue": "kAXErrorCannotComplete (-25204)"])
        XCTAssertEqual(node.childCount, 2)
        // Requested as an attribute, children are ordinary values.
        node = AXNode()
        node.fill(["AXChildren"], [[element()] as NSArray], expand: false)
        XCTAssertNil(node.childCount)
        XCTAssertEqual(node.attributes.count, 1)
    }

    /// Pids stand in for elements: 1 has children 2 and 5, 2 has 3 and 4, and 5 points back to 1.
    private func tree(_ handles: Handles, _ lease: Lease, read: ((pid_t) -> Void)? = nil) -> AXTree {
        let children: [pid_t: [pid_t]] = [1: [2, 5], 2: [3, 4], 5: [1]]
        return AXTree(targets: Targets(), handles: handles, lease: lease) { element, expand, _ in
            let pid = Targets.pid(element)
            read?(pid)
            var node = AXNode()
            node.attributes = ["AXTitle": "\(pid)" as NSString]
            node.childCount = children[pid]?.count ?? 0
            if expand { node.children = (children[pid] ?? []).map { AXUIElementCreateApplication($0) } }
            return node
        }
    }

    private func titles(_ nodes: [[String: Any]]) -> [String?] {
        nodes.map { ($0["attributes"] as? [String: Any])?["AXTitle"] as? String }
    }

    func testTreeOrderDepthAndCycles() async throws {
        let handles = Handles()
        let tree = tree(handles, Lease())
        let nodes = try await tree.nodes(element(1), depth: nil)
        XCTAssertEqual(titles(nodes), ["1", "2", "3", "4", "5", "1"])
        XCTAssertTrue(nodes[0]["parent"] is NSNull)
        XCTAssertEqual(nodes[2]["parent"] as? String, handles.ref(element(2)))
        XCTAssertEqual(nodes[5]["childCount"] as? Int, 2)
        XCTAssertTrue(JSONSerialization.isValidJSONObject(nodes))
        let shallow = try await tree.nodes(element(1), depth: 1)
        XCTAssertEqual(titles(shallow), ["1", "2", "5"])
        XCTAssertEqual(shallow[1]["childCount"] as? Int, 2)
        let root = try await tree.nodes(element(1), depth: 0)
        XCTAssertEqual(root.count, 1)
    }

    func testTreeRecoversAfterATransientFailure() async throws {
        // Every element belongs to one application. Only the second read fails.
        let app = element()
        var reads = 0
        let tree = AXTree(targets: Targets(), handles: Handles(), lease: Lease()) { _, _, _ in
            reads += 1
            var node = AXNode()
            if reads == 2 {
                node.errors = ["AXUIElementCopyMultipleAttributeValues": describe(.cannotComplete)]
                return node
            }
            node.attributes = ["AXTitle": "\(reads)" as NSString]
            if reads == 1 { node.children = [app, app, app] }
            return node
        }
        let nodes = try await tree.nodes(app, depth: nil)
        XCTAssertEqual(reads, 4)
        XCTAssertEqual(titles(nodes), ["1", nil, "3", "4"])
        XCTAssertEqual(nodes[1]["errors"] as? [String: String],
                       ["AXUIElementCopyMultipleAttributeValues": "kAXErrorCannotComplete (-25204)"])
        for index in [0, 2, 3] { XCTAssertNil(nodes[index]["errors"]) }
    }

    func testCancellingTreeStopsBetweenCallsWithoutClosingConnection() async throws {
        let lease = Lease(), started = expectation(description: "reading")
        let gate = DispatchSemaphore(value: 0)
        let tree = AXTree(targets: Targets(), handles: Handles(), lease: lease) { _, _, walk in
            started.fulfill()
            _ = gate.wait(timeout: .now() + 5)
            try walk.check()
            XCTFail("Started another AX call after cancellation")
            return AXNode()
        }
        let root = element()
        let task = Task { try await tree.nodes(root, depth: nil) }
        await fulfillment(of: [started], timeout: 5)
        task.cancel()
        gate.signal()
        do {
            _ = try await task.value
            XCTFail("Returned a cancelled tree")
        } catch is CancellationError {}
        try lease.check()
    }

    func testNothingRunsAfterTheConnectionEnds() async throws {
        let lease = Lease()
        var asked: [pid_t] = []
        let tree = tree(Handles(), lease, read: {
            asked.append($0)
            if $0 == 2 { lease.close() }
        })
        do {
            _ = try await tree.nodes(element(1), depth: nil)
            XCTFail("The read outlived its connection")
        } catch is CancellationError {}
        XCTAssertEqual(asked, [1, 2])

        // Queued behind a slow call when access ends.
        let targets = Targets(), queued = Lease(), started = expectation(description: "started")
        let gate = DispatchSemaphore(value: 0)
        async let slow: Void = targets.run(element(), Lease()) {
            started.fulfill()
            _ = gate.wait(timeout: .now() + 5)
        }
        await fulfillment(of: [started], timeout: 5)
        let acted = expectation(description: "acted")
        acted.isInverted = true
        async let late: Void = targets.run(element(), queued) { acted.fulfill() }
        queued.close()
        gate.signal()
        try await slow
        do {
            try await late
            XCTFail("The call outlived its connection")
        } catch is CancellationError {}
        await fulfillment(of: [acted], timeout: 0.1)
    }

    func testNoNotificationIsAddedAfterTheConnectionEnds() async throws {
        let lease = Lease()
        var added: [String] = []
        do {
            _ = try await Targets().register(["a", "b", "c"], element(), lease) {
                added.append($0)
                lease.close()
                return .success
            }
            XCTFail("Subscribed after the connection ended")
        } catch is CancellationError {}
        XCTAssertEqual(added, ["a"])
    }

    func testNotificationFailures() async throws {
        let failures = try await Targets().register(["a", "b", "c"], element(), Lease()) {
            $0 == "a" ? .notificationUnsupported : $0 == "b" ? .notificationAlreadyRegistered : .success
        }
        XCTAssertEqual(failures.map(\.0), ["a"])
    }

    func testNotificationsRecoverAfterATransientFailure() async throws {
        var asked: [String] = []
        let failures = try await Targets().register(["a", "b", "c"], element(), Lease()) {
            asked.append($0)
            switch $0 {
            case "a":
                Thread.sleep(forTimeInterval: 1.1) // A slow failure says nothing about the next call.
                return .cannotComplete
            case "b": return .success
            default: return .notificationUnsupported
            }
        }
        XCTAssertEqual(asked, ["a", "b", "c"])
        XCTAssertEqual(failures.map(\.0), ["a", "c"])
        XCTAssertEqual(failures.map(\.1), [.cannotComplete, .notificationUnsupported])
    }

    func testAllNotificationFailuresKeepTheFirstErrorAndTheOtherOutcomes() async throws {
        do {
            _ = try await Targets().register(["a", "b"], element(), Lease()) {
                $0 == "a" ? .notificationUnsupported : .cannotComplete
            }
            XCTFail("Expected the native error")
        } catch let error as Failure {
            XCTAssertEqual(error.message, describe(.notificationUnsupported))
            XCTAssertEqual(error.data["notifications"] as? [String], [])
            XCTAssertEqual(error.data["errors"] as? [String: String],
                           ["a": describe(.notificationUnsupported), "b": describe(.cannotComplete)])
            XCTAssertEqual(error.data["unconfirmed"] as? [String], ["b"])
            XCTAssertEqual(error.data["notAttempted"] as? [String], [])
            XCTAssertTrue(JSONSerialization.isValidJSONObject(error.data))
        }
    }

    func testNativeDeadlineStopsTheBulkOperation() async throws {
        var asked: [String] = []
        do {
            _ = try await Targets().register(["a", "b", "c", "d"], element(), Lease()) {
                asked.append($0)
                if $0 == "a" { return .notificationAlreadyRegistered }
                if $0 == "b" { return .notificationUnsupported }
                Thread.sleep(forTimeInterval: 5.1)
                return .cannotComplete
            }
            XCTFail("Expected the native error")
        } catch let error as Failure {
            XCTAssertEqual(error.data["name"] as? String, "kAXErrorCannotComplete")
            XCTAssertEqual(error.data["notifications"] as? [String], ["a"])
            XCTAssertEqual(error.data["errors"] as? [String: String],
                           ["b": describe(.notificationUnsupported), "c": describe(.cannotComplete)])
            XCTAssertEqual(error.data["unconfirmed"] as? [String], ["c"])
            XCTAssertEqual(error.data["notAttempted"] as? [String], ["d"])
            XCTAssertTrue(JSONSerialization.isValidJSONObject(error.data))
        }
        XCTAssertEqual(asked, ["a", "b", "c"])
    }

    func testElementReadStopsWithTheConnection() {
        let lease = Lease()
        lease.close()
        for expand in [true, false] {
            XCTAssertThrowsError(try AXNode.read(element(), [], actions: true, expand: expand, lease: lease)) {
                XCTAssertTrue($0 is CancellationError)
            }
        }
    }

    /// Screen access without accessibility permission must not reveal running applications.
    @MainActor func testEveryMethodNeedsPermission() async throws {
        final class NoSession: Session {
            func dispatch(_: Client, _: String, _: [String: Any]) async throws -> Any { NSNull() }
            func release(_: Client) {}
            func close() {}
        }
        var sockets: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets), 0)
        let client = Client(fd: sockets[0], session: NoSession(), lease: Lease(), check: { _ in }, left: { _ in })
        defer {
            client.close()
            Darwin.close(sockets[1])
        }
        let accessibility = Accessibility(trusted: { false })
        XCTAssertEqual(accessibility.capabilities()["available"] as? Bool, false)
        for method in ["ax.applications", "ax.tree", "ax.subscribe", "AXUIElementGetPid"] {
            do {
                _ = try await accessibility.dispatch(client, method, [:])
                XCTFail("\(method) ran without permission")
            } catch let error as Failure {
                XCTAssertEqual(error.data["name"] as? String, "kAXErrorAPIDisabled", method)
            }
        }
    }

    func testAnswerAfterAccessEndsIsDropped() async throws {
        let lease = Lease()
        do {
            _ = try await Targets().run(element(), lease) { () -> String in
                lease.close()
                return "private"
            }
            XCTFail("Returned content after access ended")
        } catch is CancellationError {}
    }

    func testSetterStopsWhenAccessEndsWhileDecoding() throws {
        /// Ends access when `decode` reads it.
        final class ClosingArray: NSArray {
            var lease: Lease?
            override var count: Int {
                lease?.close()
                return 0
            }
            override func object(at index: Int) -> Any { NSNull() }
        }
        let lease = Lease(), value = ClosingArray()
        value.lease = lease
        try lease.check()
        // No process has this pid, so a missing check fails with an AXError instead of changing anything.
        let set = try XCTUnwrap(AXCall.all["AXUIElementSetAttributeValue"])
        XCTAssertThrowsError(try set.body(element(.max), ["AXValue", value], Handles(), lease)) {
            XCTAssertTrue($0 is CancellationError, "\($0)")
        }
    }

    func testUnresponsiveApplicationDelaysOnlyItself() async throws {
        let targets = Targets(), gate = DispatchSemaphore(value: 0)
        async let hung = targets.run(element(1), Lease()) { gate.wait(timeout: .now() + 5) }
        let value = try await targets.run(element(2), Lease()) { 7 }
        XCTAssertEqual(value, 7)
        gate.signal()
        // The second call finished while the first was still waiting.
        let result = try await hung
        XCTAssertEqual(result, .success)
    }

    func testCallsToThisProcessAreRefused() async throws {
        let targets = Targets(), own = element(getpid())
        do {
            try await targets.run(own, Lease()) { XCTFail("Called this process") }
            XCTFail("Accepted a call to this process")
        } catch let error as Failure {
            XCTAssertEqual(error.localizedDescription, Targets.own.localizedDescription)
        }
        do {
            _ = try await targets.register(["a"], own, Lease()) { _ in
                XCTFail("Subscribed to this process")
                return .success
            }
            XCTFail("Accepted a subscription to this process")
        } catch is Failure {}
        let tree = AXTree(targets: targets, handles: Handles(), lease: Lease()) { _, _, _ in
            XCTFail("Read this process")
            return AXNode()
        }
        do {
            _ = try await tree.nodes(own, depth: nil)
            XCTFail("Accepted a tree of this process")
        } catch is Failure {}
    }

    func testTreeSkipsElementsOfThisProcess() async throws {
        let own = element(getpid()), root = element(), last = element(1)
        var asked: [pid_t] = []
        let tree = AXTree(targets: Targets(), handles: Handles(), lease: Lease()) { element, _, _ in
            asked.append(Targets.pid(element))
            var node = AXNode()
            if asked.count == 1 { node.children = [own, last] }
            return node
        }
        let nodes = try await tree.nodes(root, depth: 1)
        XCTAssertEqual(asked, [getppid(), 1])
        XCTAssertEqual(nodes.count, 3)
        XCTAssertEqual(nodes[1]["errors"] as? [String: String], ["AXUIElement": Targets.own.localizedDescription])
        XCTAssertTrue(JSONSerialization.isValidJSONObject(nodes))
    }

    @MainActor func testCallsWithoutARefAskOneChosenApplication() async throws {
        let handles = Handles(), other = getppid()
        var asked: [String] = []
        var system = SystemWide(targets: Targets(), handles: handles, lease: Lease())
        system.frontmost = { other }
        system.owner = { x, y in x == 1 && y == 2 ? other : nil }
        system.ask = { method, element, args, _, _ in
            XCTAssertFalse(Thread.isMainThread, "The application may not answer")
            XCTAssertEqual(Targets.pid(element), other)
            asked.append(method)
            return "found"
        }
        let app = try await system.call("AXUIElementCopyAttributeValue", ["AXFocusedApplication"])
        XCTAssertEqual(app as? [String: String], ["AXUIElement": handles.ref(element(other))])
        let focused = try await system.call("AXUIElementCopyAttributeValue", ["AXFocusedUIElement"])
        XCTAssertEqual(focused as? String, "found")
        let hit = try await system.call("AXUIElementCopyElementAtPosition", [1.0, 2.0])
        XCTAssertEqual(hit as? String, "found")
        XCTAssertEqual(asked, ["AXUIElementCopyAttributeValue", "AXUIElementCopyElementAtPosition"])
        for (method, args) in [
            ("AXUIElementCopyMultipleAttributeValues", [["AXRole", "AXFocusedUIElement"]]),
            ("AXUIElementCopyElementAtPosition", [5.0, 5.0]), ("AXUIElementPerformAction", ["AXPress"]),
            ("AXUIElementSetAttributeValue", ["AXFocusedUIElement", 1]), ("AXUIElementCopyAttributeValue", ["AXTitle"]),
        ] as [(String, [Any])] {
            do {
                _ = try await system.call(method, args)
                XCTFail("\(method) was accepted")
            } catch is Failure {}
        }
        XCTAssertEqual(asked.count, 2)
    }

    @MainActor func testCallsWithoutARefNeverAskThisProcess() async throws {
        var system = SystemWide(targets: Targets(), handles: Handles(), lease: Lease())
        system.frontmost = { getpid() }
        system.owner = { _, _ in getpid() }
        system.ask = { method, _, _, _, _ in
            XCTFail("\(method) asked this process")
            return NSNull()
        }
        for (method, args) in [
            ("AXUIElementCopyAttributeValue", ["AXFocusedUIElement"]),
            ("AXUIElementCopyElementAtPosition", [1.0, 2.0]),
        ] as [(String, [Any])] {
            do {
                _ = try await system.call(method, args)
                XCTFail("\(method) was accepted")
            } catch let error as Failure {
                XCTAssertTrue(error.message.hasPrefix(Targets.own.message), error.message)
            }
        }
    }

    func testSystemWideElementIsNotAnApplication() async throws {
        do {
            try await Targets().run(AXUIElementCreateSystemWide(), Lease()) { XCTFail("Let macOS choose a process") }
            XCTFail("Accepted a system-wide element")
        } catch let error as Failure {
            XCTAssertEqual(error.data["name"] as? String, "kAXErrorInvalidUIElement")
        }
    }

    func testArgumentsAreCheckedBeforeTheCall() {
        let handles = Handles(), target = element()
        for (method, args) in [
            ("CopyAttributeValue", [1]), ("SetAttributeValue", ["AXValue", ["CGPoint": [1]]]),
            ("CopyMultipleAttributeValues", ["AXRole"]), ("CopyAttributeValues", ["AXChildren", 0.5, 1]),
            ("CopyElementAtPosition", ["1", 2]),
        ] as [(String, [Any])] {
            XCTAssertThrowsError(try AXCall.all["AXUIElement" + method]!.body(target, args, handles, Lease()), method) {
                XCTAssertNil(($0 as? Failure)?.data["code"], "\(method) reached macOS")
            }
        }
        XCTAssertNil(AXCall.all["AXUIElementPostKeyboardEvent"])
        XCTAssertNil(AXCall.all["AXUIElementSetMessagingTimeout"])
    }
}
