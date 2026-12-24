import ApplicationServices
import XCTest
@testable import Computer

/// Offline: no permission is needed and no other application is contacted.
final class AccessibilityTests: XCTestCase {
    private func element(_ pid: pid_t = getpid()) -> AXUIElement { AXUIElementCreateApplication(pid) }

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
    private func tree(_ handles: Handles, _ lease: Lease, read: ((pid_t) -> Void)? = nil,
                      hung: Set<pid_t> = []) -> AXTree {
        let children: [pid_t: [pid_t]] = [1: [2, 5], 2: [3, 4], 5: [1]]
        return AXTree(targets: Targets(), handles: handles, lease: lease) { element, expand in
            let pid = Targets.pid(element)
            read?(pid)
            var node = AXNode()
            if hung.contains(pid) {
                node.errors = ["AXUIElementCopyMultipleAttributeValues": describe(.cannotComplete)]
                node.unresponsive = true
                return node
            }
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

    func testUnresponsiveApplicationIsAskedOnceAndReported() async throws {
        var asked: [pid_t] = []
        let tree = tree(Handles(), Lease(), read: { asked.append($0) }, hung: [2])
        let nodes = try await tree.nodes(element(1), depth: nil)
        XCTAssertEqual(titles(nodes), ["1", nil, "5", "1"])
        XCTAssertNotNil(nodes[1]["errors"])
        XCTAssertEqual(asked, [1, 2, 5, 1])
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

    func testArgumentsAreCheckedBeforeTheCall() {
        let handles = Handles(), target = element()
        for (method, args) in [
            ("CopyAttributeValue", [1]), ("SetAttributeValue", ["AXValue", ["CGPoint": [1]]]),
            ("CopyMultipleAttributeValues", ["AXRole"]), ("CopyAttributeValues", ["AXChildren", 0.5, 1]),
            ("CopyElementAtPosition", ["1", 2]),
        ] as [(String, [Any])] {
            XCTAssertThrowsError(try AXCall.all["AXUIElement" + method]!.body(target, args, handles), method) {
                XCTAssertNil(($0 as? Failure)?.data["code"], "\(method) reached macOS")
            }
        }
        XCTAssertNil(AXCall.all["AXUIElementPostKeyboardEvent"])
        XCTAssertNil(AXCall.all["AXUIElementSetMessagingTimeout"])
    }
}
