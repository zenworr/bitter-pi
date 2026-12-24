import ApplicationServices

/// Values JSON can't carry, kept for one connection. Refs start with a random prefix, so one from
/// another connection never selects something else.
final class Handles: @unchecked Sendable {
    private struct Key: Hashable {
        let value: CFTypeRef
        static func == (a: Key, b: Key) -> Bool { CFEqual(a.value, b.value) }
        func hash(into hasher: inout Hasher) { hasher.combine(CFHash(value)) }
    }

    private let prefix = String(UInt32.random(in: .min ... .max), radix: 36) + ":"
    private let lock = NSLock()
    private var values: [CFTypeRef] = []
    private var numbers: [Key: Int] = [:]

    func ref(_ value: CFTypeRef) -> String {
        lock.withLock {
            let key = Key(value: value)
            if let number = numbers[key] { return prefix + String(number) }
            numbers[key] = values.count
            values.append(value)
            return prefix + String(values.count - 1)
        }
    }

    func value(_ ref: Any?) throws -> CFTypeRef {
        guard let ref = ref as? String else { throw Failure("Expected a ref") }
        let found: CFTypeRef? = lock.withLock {
            guard ref.hasPrefix(prefix), let number = Int(ref.dropFirst(prefix.count)),
                  values.indices.contains(number) else { return nil }
            return values[number]
        }
        guard let found else { throw Failure("Unknown ref: \(ref). Refs are valid only on the connection that returned them.") }
        return found
    }

    func element(_ ref: Any?) throws -> AXUIElement {
        let value = try value(ref)
        guard CFGetTypeID(value) == AXUIElementGetTypeID() else { throw Failure("Expected an AXUIElement ref") }
        return value as! AXUIElement
    }
}

/// Native values as JSON. Anything without a JSON equivalent becomes one key naming its type.
extension Handles {
    func encode(_ value: CFTypeRef) -> Any {
        switch CFGetTypeID(value) {
        case CFStringGetTypeID():
            return text(value as! String)
        case CFBooleanGetTypeID():
            return (value as! NSNumber).boolValue
        case CFNumberGetTypeID():
            let number = value as! NSNumber
            return number.doubleValue.isFinite ? number : ["CFNumber": number.stringValue]
        case CFNullGetTypeID():
            return NSNull()
        case CFArrayGetTypeID():
            return (value as! NSArray).map { encode($0 as CFTypeRef) }
        case CFDictionaryGetTypeID():
            return ["CFDictionary": object(value as! NSDictionary)]
        case CFAttributedStringGetTypeID():
            let string = value as! NSAttributedString
            var runs: [[String: Any]] = []
            string.enumerateAttributes(in: NSRange(location: 0, length: string.length)) { attributes, range, _ in
                runs.append(["string": text((string.string as NSString).substring(with: range)),
                             "attributes": object(attributes as NSDictionary)])
            }
            return ["CFAttributedString": runs]
        case CFURLGetTypeID():
            return ["CFURL": (value as! URL).absoluteString]
        case CFDataGetTypeID():
            return ["CFData": (value as! Data).base64EncodedString()]
        case CFDateGetTypeID():
            return ["CFDate": (value as! Date).timeIntervalSince1970]
        case AXUIElementGetTypeID():
            return ["AXUIElement": ref(value)]
        case AXValueGetTypeID():
            return structure(value as! AXValue) ?? opaque(value)
        default:
            return opaque(value)
        }
    }

    /// The reverse of `encode`, except for AXError and non-finite CFNumber.
    func decode(_ json: Any) throws -> CFTypeRef {
        if json is NSNull || json is String || json is NSNumber { return json as CFTypeRef }
        if let list = json as? [Any] { return try list.map(decode) as NSArray }
        guard let object = json as? [String: Any], object.count == 1, let (type, value) = object.first else {
            throw Failure("Expected a JSON value or one type name, such as {\"CGPoint\": [0, 0]}")
        }
        func numbers(_ count: Int) throws -> [Double] {
            guard let list = value as? [Double], list.count == count else {
                throw Failure("\(type): expected \(count) numbers")
            }
            return list
        }
        func string() throws -> String {
            guard let value = value as? String else { throw Failure("\(type): expected a string") }
            return value
        }
        switch type {
        case "CGPoint":
            let n = try numbers(2)
            var point = CGPoint(x: n[0], y: n[1])
            return AXValueCreate(.cgPoint, &point)!
        case "CGSize":
            let n = try numbers(2)
            var size = CGSize(width: n[0], height: n[1])
            return AXValueCreate(.cgSize, &size)!
        case "CGRect":
            let n = try numbers(4)
            var rect = CGRect(x: n[0], y: n[1], width: n[2], height: n[3])
            return AXValueCreate(.cgRect, &rect)!
        case "CFRange":
            guard let list = value as? [Int], list.count == 2 else { throw Failure("CFRange: expected 2 integers") }
            var range = CFRange(location: list[0], length: list[1])
            return AXValueCreate(.cfRange, &range)!
        case "CFURL":
            guard let url = URL(string: try string()) else { throw Failure("CFURL: invalid URL") }
            return url as NSURL
        case "CFData":
            guard let data = Data(base64Encoded: try string()) else { throw Failure("CFData: invalid base64") }
            return data as NSData
        case "CFDate":
            guard let seconds = value as? Double else { throw Failure("CFDate: expected seconds") }
            return Date(timeIntervalSince1970: seconds) as NSDate
        case "CFDictionary":
            guard let fields = value as? [String: Any] else { throw Failure("CFDictionary: expected an object") }
            return try fields.mapValues(decode) as NSDictionary
        case "CFAttributedString":
            guard let runs = value as? [[String: Any]] else { throw Failure("CFAttributedString: expected an array of runs") }
            let result = NSMutableAttributedString()
            for run in runs {
                guard let string = run["string"] as? String, let attributes = (run["attributes"] ?? [:]) as? [String: Any]
                else { throw Failure("CFAttributedString: expected {string, attributes?}") }
                let pairs = try attributes.map { (NSAttributedString.Key($0), try decode($1) as Any) }
                result.append(NSAttributedString(string: string, attributes: Dictionary(uniqueKeysWithValues: pairs)))
            }
            return result
        default:
            let found = try self.value(value)
            guard typeName(found) == type else { throw Failure("Expected a \(typeName(found)) ref, not \(type)") }
            return found
        }
    }

    private func object(_ dictionary: NSDictionary) -> [String: Any] {
        var fields: [String: Any] = [:]
        for (key, value) in dictionary {
            fields[text(key as? String ?? String(describing: key))] = encode(value as CFTypeRef)
        }
        return fields
    }

    private func structure(_ value: AXValue) -> [String: Any]? {
        switch AXValueGetType(value) {
        case .cgPoint:
            var point = CGPoint.zero
            AXValueGetValue(value, .cgPoint, &point)
            return ["CGPoint": [number(point.x), number(point.y)]]
        case .cgSize:
            var size = CGSize.zero
            AXValueGetValue(value, .cgSize, &size)
            return ["CGSize": [number(size.width), number(size.height)]]
        case .cgRect:
            var rect = CGRect.zero
            AXValueGetValue(value, .cgRect, &rect)
            return ["CGRect": [rect.origin.x, rect.origin.y, rect.size.width, rect.size.height].map(number)]
        case .cfRange:
            var range = CFRange()
            AXValueGetValue(value, .cfRange, &range)
            return ["CFRange": [range.location, range.length]]
        case .axError:
            return axError(value).map { ["AXError": Int($0.rawValue)] }
        default:
            return nil
        }
    }

    private func opaque(_ value: CFTypeRef) -> [String: Any] { [typeName(value): ref(value)] }

    private func number(_ value: CGFloat) -> Any {
        value.isFinite ? Double(value) : ["CFNumber": "\(value)"]
    }

    /// Applications can return unpaired surrogates, which JSON encoding rejects.
    private func text(_ string: String) -> String { String(decoding: Array(string.utf16), as: UTF16.self) }
}

private func typeName(_ value: CFTypeRef) -> String {
    let type = CFGetTypeID(value)
    if type == AXUIElementGetTypeID() { return "AXUIElement" }
    return CFCopyTypeIDDescription(type) as String? ?? "CFType\(type)"
}

/// The error a bulk read returns in place of one attribute.
func axError(_ value: CFTypeRef) -> AXError? {
    guard CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    var error = AXError.success
    return AXValueGetValue(value as! AXValue, .axError, &error) ? error : nil
}
