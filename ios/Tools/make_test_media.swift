// Makes made-up test media for Tools/sim_media_test.py:
//     xcrun swift Tools/make_test_media.swift <out folder> early   (before START)
//     xcrun swift Tools/make_test_media.swift <out folder> now     (after START)
//
//   early: photo-early.jpg    taken two hours ago, so it must never be uploaded
//   now:   photo-inside.jpg   taken now with "this phone" (an iPhone camera), position inside the
//                             made-up resort (30.0005 N, 140.0005 W)
//          photo-saved.jpg    taken now, no camera details (like a save from a chat): never uploaded
//          photo-parking.jpg  taken now with the camera, but 5 km outside the resort: never uploaded
//          clip.mov           a 2-second video taken now with the camera, no position
//
// Pixels are noise so the files are big enough to need several upload chunks.
import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ".", isDirectory: true)
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

func noiseImage(width w: Int, height h: Int, seed: UInt32) -> CGImage {
    let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let px = ctx.data!.bindMemory(to: UInt8.self, capacity: w * h * 4)
    var x = seed
    for i in 0..<(w * h) {
        x = x &* 1_664_525 &+ 1_013_904_223
        let col = i % w, row = i / w
        px[i * 4] = UInt8((col * 255 / w + Int(x >> 27)) & 0xFF)
        px[i * 4 + 1] = UInt8((row * 255 / h + Int((x >> 19) & 0x1F)) & 0xFF)
        px[i * 4 + 2] = UInt8(Int(x >> 24) & 0xFF)
        px[i * 4 + 3] = 255
    }
    return ctx.makeImage()!
}

let cameraMake = "Apple"
let cameraModel = "iPhone 17"

func writeJPEG(_ name: String, takenAt date: Date, lat: Double?, lon: Double?, seed: UInt32, camera: Bool = true) {
    let url = out.appendingPathComponent(name)
    try? FileManager.default.removeItem(at: url)
    let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil)!
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = .current
    f.dateFormat = "yyyy:MM:dd HH:mm:ss"
    let secs = TimeZone.current.secondsFromGMT(for: date)
    let offset = String(format: "%@%02d:%02d", secs < 0 ? "-" : "+", abs(secs) / 3600, abs(secs) % 3600 / 60)
    var props: [CFString: Any] = [
        kCGImageDestinationLossyCompressionQuality: 0.92,
        kCGImagePropertyExifDictionary: [
            kCGImagePropertyExifDateTimeOriginal: f.string(from: date),
            kCGImagePropertyExifDateTimeDigitized: f.string(from: date),
            kCGImagePropertyExifOffsetTimeOriginal: offset,
            kCGImagePropertyExifOffsetTimeDigitized: offset,
        ] as [CFString: Any],
        kCGImagePropertyTIFFDictionary: (camera
            ? [kCGImagePropertyTIFFDateTime: f.string(from: date), kCGImagePropertyTIFFMake: cameraMake,
               kCGImagePropertyTIFFModel: cameraModel]
            : [kCGImagePropertyTIFFDateTime: f.string(from: date)]) as [CFString: Any],
    ]
    if let lat, let lon {
        props[kCGImagePropertyGPSDictionary] = [
            kCGImagePropertyGPSLatitude: abs(lat), kCGImagePropertyGPSLatitudeRef: lat >= 0 ? "N" : "S",
            kCGImagePropertyGPSLongitude: abs(lon), kCGImagePropertyGPSLongitudeRef: lon >= 0 ? "E" : "W",
        ] as [CFString: Any]
    }
    CGImageDestinationAddImage(dest, noiseImage(width: 1600, height: 1200, seed: seed), props as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { fatalError("could not write \(name)") }
}

func writeMovie(_ name: String, seconds: Int) throws {
    let url = out.appendingPathComponent(name)
    try? FileManager.default.removeItem(at: url)
    let w = 640, h = 360, fps: Int32 = 30
    let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: w, AVVideoHeightKey: h,
    ])
    input.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB,
        kCVPixelBufferWidthKey as String: w, kCVPixelBufferHeightKey as String: h,
    ])
    writer.add(input)
    let created = AVMutableMetadataItem()
    created.keySpace = .quickTimeMetadata
    created.key = AVMetadataKey.quickTimeMetadataKeyCreationDate as NSString
    created.value = ISO8601DateFormatter().string(from: Date()) as NSString
    let make = AVMutableMetadataItem()
    make.identifier = .quickTimeMetadataMake
    make.value = cameraMake as NSString
    let model = AVMutableMetadataItem()
    model.identifier = .quickTimeMetadataModel
    model.value = cameraModel as NSString
    writer.metadata = [created, make, model]
    guard writer.startWriting() else { throw writer.error ?? NSError(domain: "movie", code: 1) }
    writer.startSession(atSourceTime: .zero)
    var x: UInt32 = 7
    for i in 0..<(seconds * Int(fps)) {
        while !input.isReadyForMoreMediaData { usleep(2000) }
        var buffer: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &buffer)
        guard let pb = buffer else { fatalError("no pixel buffer") }
        CVPixelBufferLockBaseAddress(pb, [])
        let base = CVPixelBufferGetBaseAddress(pb)!.bindMemory(to: UInt8.self, capacity: CVPixelBufferGetDataSize(pb))
        let stride = CVPixelBufferGetBytesPerRow(pb)
        for row in 0..<h {
            for col in 0..<w {
                x = x &* 1_664_525 &+ 1_013_904_223
                let o = row * stride + col * 4
                base[o] = 255
                base[o + 1] = UInt8((col + i * 8) & 0xFF)
                base[o + 2] = UInt8((row + Int(x >> 29)) & 0xFF)
                base[o + 3] = UInt8((i * 4 + Int(x >> 28)) & 0xFF)
            }
        }
        CVPixelBufferUnlockBaseAddress(pb, [])
        adaptor.append(pb, withPresentationTime: CMTime(value: CMTimeValue(i), timescale: fps))
    }
    input.markAsFinished()
    let done = DispatchSemaphore(value: 0)
    writer.finishWriting { done.signal() }
    done.wait()
    guard writer.status == .completed else { throw writer.error ?? NSError(domain: "movie", code: 2) }
}

let mode = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : "now"
var made: [String] = []
if mode == "early" {
    writeJPEG("photo-early.jpg", takenAt: Date().addingTimeInterval(-2 * 3600), lat: 30.0005, lon: -140.0005, seed: 23)
    made = ["photo-early.jpg"]
} else {
    writeJPEG("photo-inside.jpg", takenAt: Date(), lat: 30.0005, lon: -140.0005, seed: 11)
    writeJPEG("photo-saved.jpg", takenAt: Date(), lat: 30.0005, lon: -140.0005, seed: 31, camera: false)
    writeJPEG("photo-parking.jpg", takenAt: Date(), lat: 30.05, lon: -140.0, seed: 41)
    try writeMovie("clip.mov", seconds: 2)
    made = ["photo-inside.jpg", "photo-saved.jpg", "photo-parking.jpg", "clip.mov"]
}
for name in made {
    let size = (try? FileManager.default.attributesOfItem(atPath: out.appendingPathComponent(name).path)[.size] as? Int) ?? 0
    print("\(name) \(size) bytes")
}
