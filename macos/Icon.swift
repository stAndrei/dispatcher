// Draw every native size from vector paths. No external image or font dependencies.
import AppKit

let iconset = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)

func color(_ rgb: Int, alpha: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
            blue: CGFloat(rgb & 255) / 255, alpha: alpha)
}

func render(_ pixels: Int, _ url: URL) throws {
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    let ctx = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8,
                        bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let scale = CGFloat(pixels) / 1024
    ctx.scaleBy(x: scale, y: scale)
    func card(_ rect: CGRect, _ radius: CGFloat, _ top: Int, _ bottom: Int, _ depth: CGFloat) {
        let path = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -depth * scale),
                      blur: 1.8 * depth * scale, color: color(0x021B19, alpha: 0.35))
        ctx.addPath(path)
        ctx.setFillColor(color(bottom))
        ctx.fillPath()
        ctx.restoreGState()
        ctx.saveGState()
        ctx.addPath(path)
        ctx.clip()
        let gradient = CGGradient(colorsSpace: space, colors: [color(top),color(bottom)] as CFArray,
                                  locations: [0,1])!
        ctx.drawLinearGradient(gradient, start: CGPoint(x:rect.minX,y:rect.maxY),
                              end: CGPoint(x:rect.maxX,y:rect.minY), options: [])
        ctx.addPath(path)
        ctx.setStrokeColor(color(0xFFFFFF, alpha: 0.24))
        ctx.setLineWidth(5)
        ctx.strokePath()
        ctx.restoreGState()
    }

    card(CGRect(x:100, y:100, width:824, height:824), 188, 0x18876F, 0x073532, 16)
    if pixels > 24 {
        ctx.saveGState()
        ctx.translateBy(x:512, y:530)
        ctx.rotate(by: 0.14)
        card(CGRect(x:-264, y:-220, width:480, height:520), 63, 0x99EACA, 0x22B29B, 10)
        ctx.restoreGState()
    }
    card(CGRect(x:286, y:246, width:474, height:524), 61, 0xFFFFFF, 0xDBEEE7, 18)
    let compact = pixels <= 32
    ctx.setLineCap(.round)
    for i in 0..<(compact ? 2 : 3) {
        let y = CGFloat(646 - i * (compact ? 131 : 111))
        ctx.setStrokeColor(color(0x07554D))
        ctx.setLineWidth(compact ? 54 : 39)
        ctx.move(to: CGPoint(x:compact ? 386 : 459, y:y))
        ctx.addLine(to: CGPoint(x:i == 0 ? 653 : i == 1 ? 567 : 479, y:y))
        ctx.strokePath()
        if !compact {
            ctx.setFillColor(color(0x12A687))
            ctx.fillEllipse(in:CGRect(x:357, y:y-24, width:48, height:48))
        }
    }
    card(CGRect(x:528, y:167, width:320, height:320), 160, 0xFFDF7F, 0xFFA23A, 12)
    ctx.setLineJoin(.round)
    ctx.setStrokeColor(color(0x083F38))
    ctx.setLineWidth(compact ? 57 : 44)
    ctx.move(to: CGPoint(x:609, y:326))
    ctx.addLine(to: CGPoint(x:665, y:269))
    ctx.addLine(to: CGPoint(x:771, y:390))
    ctx.strokePath()
    let image = NSBitmapImageRep(cgImage: ctx.makeImage()!)
    try image.representation(using:.png, properties:[:])!.write(to:url)
}

for size in [16,32,128,256,512] {
    for factor in [1,2] {
        let file = "icon_\(size)x\(size)" + (factor == 2 ? "@2x" : "") + ".png"
        try render(size * factor, iconset.appendingPathComponent(file))
    }
}
