import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

/// One active display, in Core Graphics global points with a top-left origin.
struct Display: Equatable {
    var id: CGDirectDisplayID
    var bounds: CGRect
    var pixels: [Int]
    var rotation: Double

    static func active() -> [Display] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
        return ids.prefix(Int(count)).map { id in
            let mode = CGDisplayCopyDisplayMode(id)
            return Display(id: id, bounds: CGDisplayBounds(id), pixels: [mode?.pixelWidth ?? 0, mode?.pixelHeight ?? 0],
                           rotation: CGDisplayRotation(id))
        }
    }
}

/// The part of a frame to capture. `rect` is in points relative to the display.
struct Area: Equatable {
    var rect: CGRect
    var pixels: [Int]
    var frame: [Int]

    init(points: CGSize, scale: Double, region: Any?, size: Any?) throws {
        let width = Int((points.width * scale).rounded()), height = Int((points.height * scale).rounded())
        guard width > 0, height > 0 else { throw Failure("The display has no pixels") }
        let crop = try region.map { try JSON.integers($0, "region", count: 4) } ?? [0, 0, width, height]
        let (x, y, w, h) = (crop[0], crop[1], crop[2], crop[3])
        guard x >= 0, y >= 0, w > 0, h > 0, x + w <= width, y + h <= height else {
            throw Failure("region is outside the \(width)×\(height) frame")
        }
        pixels = try size.map { try JSON.integers($0, "size", count: 2) } ?? [w, h]
        guard pixels.allSatisfy({ $0 > 0 }) else { throw Failure("size must be positive") }
        frame = [width, height]
        let horizontal = points.width / Double(width), vertical = points.height / Double(height)
        rect = CGRect(x: Double(x) * horizontal, y: Double(y) * vertical,
                      width: Double(w) * horizontal, height: Double(h) * vertical)
    }
}

@MainActor
final class Capture {
    private let session: String
    private let read: () -> [Display]

    /// Replaced by tests. Never prompts.
    var allowed: () -> Bool = { CGPreflightScreenCaptureAccess() }

    init(session: String, displays: @escaping () -> [Display] = Display.active) {
        self.session = session
        read = displays
    }

    var displays: [Display] { read() }

    /// Read from live state, so a view cannot match a layout that has since changed.
    var geometry: String { geometry(of: displays) }

    func geometry(of displays: [Display]) -> String {
        ([session] + displays.map {
            "\($0.id):\($0.bounds.minX),\($0.bounds.minY),\($0.bounds.width),\($0.bounds.height)"
                + ":\($0.pixels[0])x\($0.pixels[1]):\($0.rotation)"
        }).joined(separator: "/")
    }

    func capabilities() -> [String: Any] {
        guard allowed() else {
            return ["available": false, "reason": "Screen Recording is not allowed"]
        }
        return ["available": true, "sources": displays.map {
            ["source": Int($0.id), "size": [Double($0.bounds.width), Double($0.bounds.height)],
             "position": [Double($0.bounds.minX), Double($0.bounds.minY)]] as [String: Any]
        }]
    }

    func capture(_ params: [String: Any], lease: Lease) async throws -> [String: Any] {
        try JSON.fields(params, ["source", "region", "size", "format"])
        let format = try params["format"].map { value -> String in
            guard let name = value as? String, ["png", "jpeg"].contains(name) else {
                throw Failure("format must be png or jpeg")
            }
            return name
        } ?? "png"
        let before = displays
        let id: Int
        if let source = params["source"] {
            id = try JSON.integer(source, "source")
        } else if before.count == 1 {
            id = Int(before[0].id)
        } else {
            throw Failure("Expected a source from capabilities: \(before.map(\.id))")
        }
        guard before.contains(where: { Int($0.id) == id }) else {
            throw Failure("Expected a source from capabilities: \(before.map(\.id))")
        }
        // Without permission, asking ScreenCaptureKit for content would prompt on the desktop.
        guard allowed() else { throw Failure("Screen Recording is not allowed") }
        try lease.check()
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        try lease.check()
        guard let display = content.displays.first(where: { Int($0.displayID) == id }) else {
            throw Failure("macOS did not offer this display for capture")
        }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let area = try Area(points: filter.contentRect.size, scale: Double(filter.pointPixelScale),
                            region: params["region"], size: params["size"])
        let configuration = SCStreamConfiguration()
        configuration.sourceRect = area.rect
        configuration.width = area.pixels[0]
        configuration.height = area.pixels[1]
        configuration.scalesToFit = true
        configuration.preservesAspectRatio = false
        configuration.captureResolution = .best
        configuration.colorSpaceName = CGColorSpace.sRGB
        configuration.showsCursor = true
        try lease.check()
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        let data = try await encodedFrame(image, format: format)
        try lease.check()
        guard displays == before else { throw Failure("The display layout changed during capture. Capture again.") }
        return ["data": data, "mimeType": "image/\(format)", "view": [
            "source": id, "geometry": geometry(of: before),
            "logical": [area.rect.minX, area.rect.minY, area.rect.width, area.rect.height].map { Double($0) },
            "pixels": [image.width, image.height], "frame": area.frame,
        ] as [String: Any]]
    }
}

// Off the main actor, but still in the request task so cancellation reaches both stages.
private func encodedFrame(_ image: CGImage, format: String) async throws -> String {
    try Task.checkCancellation()
    let data = try encode(image, format: format)
    try Task.checkCancellation()
    return data.base64EncodedString()
}

func encode(_ image: CGImage, format: String) throws -> Data {
    let data = NSMutableData()
    let type = format == "png" ? UTType.png : UTType.jpeg
    guard let destination = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil) else {
        throw Failure("macOS could not encode \(format)")
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { throw Failure("macOS could not encode \(format)") }
    return data as Data
}

/// Strict readers for values from JSONSerialization, where true and 1 are both NSNumber.
enum JSON {
    static func fields(_ object: [String: Any], _ allowed: Set<String>) throws {
        if let extra = object.keys.filter({ !allowed.contains($0) }).min() { throw Failure("Unknown field: \(extra)") }
    }

    static func number(_ value: Any?, _ name: String) throws -> Double {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite else { throw Failure("\(name) must be a finite number") }
        return number.doubleValue
    }

    static func integer(_ value: Any?, _ name: String) throws -> Int {
        guard let number = try? self.number(value, name), number == number.rounded(), abs(number) <= Double(UInt32.max) else {
            throw Failure("\(name) must be a 32-bit integer")
        }
        return Int(number)
    }

    static func numbers(_ value: Any?, _ name: String, count: Int) throws -> [Double] {
        guard let array = value as? [Any], array.count == count else { throw Failure("\(name) must have \(count) numbers") }
        return try array.map { try number($0, name) }
    }

    static func integers(_ value: Any?, _ name: String, count: Int) throws -> [Int] {
        guard let array = value as? [Any], array.count == count else { throw Failure("\(name) must have \(count) integers") }
        return try array.map { try integer($0, name) }
    }

    static func boolean(_ value: Any?, _ name: String) throws -> Bool? {
        guard let value else { return nil }
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
            throw Failure("\(name) must be a boolean")
        }
        return number.boolValue
    }
}
