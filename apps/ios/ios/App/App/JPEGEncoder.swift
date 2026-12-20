import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A scan's texture as JPEG, no larger than 4096 pixels on its longest side.
enum JPEGEncoder {
    static func data(_ image: CGImage) -> Data? {
        var image = image
        let longest = max(image.width, image.height)
        if longest > 4096 {
            let k = 4096.0 / Double(longest)
            let w = Int(Double(image.width) * k), h = Int(Double(image.height) * k)
            guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
            ctx.interpolationQuality = .high
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
            guard let small = ctx.makeImage() else { return nil }
            image = small
        }
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        return CGImageDestinationFinalize(dest) ? data as Data : nil
    }
}
