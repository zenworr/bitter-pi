import CoreGraphics
import ImageIO
import XCTest
@testable import Computer

/// Geometry and encoding only. No screen is read.
final class CaptureTests: XCTestCase {
    private let points = CGSize(width: 1512, height: 982)

    func testRetinaRegionMapsToPoints() throws {
        let full = try Area(points: points, scale: 2, region: nil, size: nil)
        XCTAssertEqual(full.frame, [3024, 1964])
        XCTAssertEqual(full.pixels, [3024, 1964])
        XCTAssertEqual(full.rect, CGRect(origin: .zero, size: points))
        let crop = try Area(points: points, scale: 2, region: [101, 200, 300, 401], size: [150, 100])
        XCTAssertEqual(crop.pixels, [150, 100])
        XCTAssertEqual(crop.rect, CGRect(x: 50.5, y: 100, width: 150, height: 200.5))
    }

    func testRefusesAreasItWouldHaveToAdjust() {
        let regions: [Any] = [[0, 0, 3025, 1], [0, 0, 0, 1], [-1, 0, 1, 1], [0.5, 0, 1, 1], [0, 0, 1], [true, 0, 1, 1], "all"]
        for region in regions {
            XCTAssertThrowsError(try Area(points: points, scale: 2, region: region, size: nil), "\(region)")
        }
        for size in [[0, 1], [1], [1.5, 2]] as [Any] {
            XCTAssertThrowsError(try Area(points: points, scale: 2, region: nil, size: size), "\(size)")
        }
    }

    @MainActor func testGeometryChangesWithSessionAndLayout() {
        var display = Display(id: 1, bounds: CGRect(origin: .zero, size: points), pixels: [3024, 1964], rotation: 0)
        let capture = Capture(session: "a") { [display] }
        let original = capture.geometry
        XCTAssertEqual(capture.geometry, original)
        XCTAssertNotEqual(Capture(session: "b") { [display] }.geometry, original)
        display.pixels = [1512, 982]
        XCTAssertNotEqual(capture.geometry, original)
        XCTAssertTrue(JSONSerialization.isValidJSONObject(capture.capabilities()))
    }

    @MainActor func testMissingPermissionStopsBeforeScreenCaptureKit() async {
        let capture = Capture(session: "a") {
            [Display(id: 1, bounds: CGRect(x: 0, y: 0, width: 10, height: 10), pixels: [10, 10], rotation: 0)]
        }
        capture.allowed = { false }
        XCTAssertEqual(capture.capabilities()["available"] as? Bool, false)
        do {
            _ = try await capture.capture([:], lease: Lease())
            XCTFail("Captured without permission")
        } catch {
            XCTAssertEqual((error as? Failure)?.message, "Screen Recording is not allowed")
        }
    }

    func testEncodesBothFormats() throws {
        let context = try XCTUnwrap(CGContext(data: nil, width: 7, height: 5, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: 7, height: 5))
        let image = try XCTUnwrap(context.makeImage())
        for (format, type) in [("png", "public.png"), ("jpeg", "public.jpeg")] {
            let source = try XCTUnwrap(CGImageSourceCreateWithData(try encode(image, format: format) as CFData, nil))
            XCTAssertEqual(CGImageSourceGetType(source) as String?, type)
            let decoded = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
            XCTAssertEqual([decoded.width, decoded.height], [7, 5])
        }
    }
}
