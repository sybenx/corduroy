import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Reads what the phone needs from a photo file: the camera that took it, and a small JPEG for the
/// map. Plain ImageIO, so it is tested on the Mac.
enum PreviewMaker {
    /// The TIFF/EXIF Make and Model, if the file has them (a camera writes them; chats, the web
    /// and screen grabs usually don't).
    static func cameraDetails(imageData: Data) -> (make: String?, model: String?) {
        guard let src = CGImageSourceCreateWithData(imageData as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] else { return (nil, nil) }
        let tiff = props[kCGImagePropertyTIFFDictionary] as? [CFString: Any]
        return (tiff?[kCGImagePropertyTIFFMake] as? String, tiff?[kCGImagePropertyTIFFModel] as? String)
    }

    /// A JPEG no bigger than `maxSide` on its longest side, turned upright, without the file's
    /// metadata (the position goes up separately).
    static func jpeg(fromImageData data: Data, maxSide: Int, quality: Double = 0.8) -> Data? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxSide,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { return nil }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return out as Data
    }
}
