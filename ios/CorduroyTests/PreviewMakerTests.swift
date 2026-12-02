import ImageIO
import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

final class PreviewMakerTests: XCTestCase {
    private func photo(width: Int, height: Int, make: String?, model: String?) throws -> Data {
        let ctx = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                          space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        ctx.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.8, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let image = try XCTUnwrap(ctx.makeImage())
        let out = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(out as CFMutableData, "public.jpeg" as CFString, 1, nil))
        var props: [CFString: Any] = [:]
        if let make, let model {
            props[kCGImagePropertyTIFFDictionary] = [kCGImagePropertyTIFFMake: make, kCGImagePropertyTIFFModel: model] as [CFString: Any]
        }
        CGImageDestinationAddImage(dest, image, props as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        return out as Data
    }

    func testCameraDetails() throws {
        let camera = try photo(width: 64, height: 48, make: "Apple", model: "iPhone 17")
        XCTAssertEqual(PreviewMaker.cameraDetails(imageData: camera).make, "Apple")
        XCTAssertEqual(PreviewMaker.cameraDetails(imageData: camera).model, "iPhone 17")
        let saved = try photo(width: 64, height: 48, make: nil, model: nil)
        XCTAssertNil(PreviewMaker.cameraDetails(imageData: saved).model, "a chat save has no camera details")
        XCTAssertNil(PreviewMaker.cameraDetails(imageData: Data("not an image".utf8)).make)
    }

    func testPreviewIsSmallUprightAndBare() throws {
        let big = try photo(width: 3000, height: 2000, make: "Apple", model: "iPhone 17")
        let jpeg = try XCTUnwrap(PreviewMaker.jpeg(fromImageData: big, maxSide: 1280))
        let src = try XCTUnwrap(CGImageSourceCreateWithData(jpeg as CFData, nil))
        let props = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any])
        XCTAssertEqual(props[kCGImagePropertyPixelWidth] as? Int, 1280)
        XCTAssertEqual(props[kCGImagePropertyPixelHeight] as? Int, 853)
        XCTAssertNil(PreviewMaker.cameraDetails(imageData: jpeg).model, "the preview carries no camera details")
        XCTAssertLessThan(jpeg.count, big.count)
    }
}
