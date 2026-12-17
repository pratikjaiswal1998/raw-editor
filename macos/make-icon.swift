// Draws the 1024×1024 app icon (macOS icon grid: 824 px body, 100 px margin).
// Usage: swift make-icon.swift out.png
import AppKit

let size: CGFloat = 1024
let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "AppIcon-1024.png"
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size), pixelsHigh: Int(size),
                           bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                           colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let ctx = NSGraphicsContext.current!.cgContext
let cs = CGColorSpaceCreateDeviceRGB()
func c(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) -> CGColor { CGColor(red: r/255, green: g/255, blue: b/255, alpha: a) }

// Body with drop shadow
let body = CGRect(x: 100, y: 100, width: 824, height: 824)
let bodyPath = CGPath(roundedRect: body, cornerWidth: 185, cornerHeight: 185, transform: nil)
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -12), blur: 28, color: c(0, 0, 0, 0.45))
ctx.addPath(bodyPath); ctx.setFillColor(c(24, 24, 28)); ctx.fillPath()
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(bodyPath); ctx.clip()
let bg = CGGradient(colorsSpace: cs, colors: [c(46, 48, 56), c(16, 16, 20)] as CFArray, locations: [0, 1])!
ctx.drawLinearGradient(bg, start: CGPoint(x: 512, y: 924), end: CGPoint(x: 512, y: 100), options: [])

// Lens barrel
let center = CGPoint(x: 512, y: 540)
func circle(_ r: CGFloat) -> CGRect { CGRect(x: center.x - r, y: center.y - r, width: 2 * r, height: 2 * r) }
let ring = CGGradient(colorsSpace: cs, colors: [c(90, 92, 102), c(30, 30, 36)] as CFArray, locations: [0, 1])!
ctx.saveGState(); ctx.addEllipse(in: circle(300)); ctx.clip()
ctx.drawLinearGradient(ring, start: CGPoint(x: 512, y: 840), end: CGPoint(x: 512, y: 240), options: [])
ctx.restoreGState()
ctx.setFillColor(c(12, 12, 16)); ctx.fillEllipse(in: circle(262))

// Glass: warm-to-cool sweep (sunset → sky), like a photo through the lens
ctx.saveGState(); ctx.addEllipse(in: circle(240)); ctx.clip()
let glass = CGGradient(colorsSpace: cs, colors: [c(255, 159, 67), c(238, 82, 120), c(120, 86, 220), c(40, 150, 240)] as CFArray,
                       locations: [0, 0.35, 0.7, 1])!
ctx.drawLinearGradient(glass, start: CGPoint(x: 300, y: 330), end: CGPoint(x: 724, y: 750), options: [])

// Aperture blades (hexagonal opening)
ctx.setFillColor(c(14, 14, 18, 0.92))
let blades = 6
for i in 0..<blades {
    let a0 = CGFloat(i) * 2 * .pi / CGFloat(blades)
    let a1 = a0 + 2 * .pi / CGFloat(blades)
    let inner: CGFloat = 96, outer: CGFloat = 260
    let p = CGMutablePath()
    p.move(to: CGPoint(x: center.x + inner * cos(a0), y: center.y + inner * sin(a0)))
    p.addLine(to: CGPoint(x: center.x + outer * cos(a0 + 0.55), y: center.y + outer * sin(a0 + 0.55)))
    p.addLine(to: CGPoint(x: center.x + outer * cos(a1 + 0.55), y: center.y + outer * sin(a1 + 0.55)))
    p.addLine(to: CGPoint(x: center.x + inner * cos(a1), y: center.y + inner * sin(a1)))
    p.closeSubpath()
    ctx.addPath(p); ctx.fillPath()
    ctx.setStrokeColor(c(255, 255, 255, 0.10)); ctx.setLineWidth(3)
    ctx.move(to: CGPoint(x: center.x + inner * cos(a0), y: center.y + inner * sin(a0)))
    ctx.addLine(to: CGPoint(x: center.x + outer * cos(a0 + 0.55), y: center.y + outer * sin(a0 + 0.55)))
    ctx.strokePath()
}
// Highlight glint
let glint = CGGradient(colorsSpace: cs, colors: [c(255, 255, 255, 0.55), c(255, 255, 255, 0)] as CFArray, locations: [0, 1])!
ctx.drawRadialGradient(glint, startCenter: CGPoint(x: 440, y: 640), startRadius: 0,
                       endCenter: CGPoint(x: 440, y: 640), endRadius: 90, options: [])
ctx.restoreGState()

// "RAW" label
let para = NSMutableParagraphStyle(); para.alignment = .center
let attrs: [NSAttributedString.Key: Any] = [
    .font: NSFont.systemFont(ofSize: 92, weight: .heavy),
    .foregroundColor: NSColor(white: 0.93, alpha: 1),
    .kern: 14,
    .paragraphStyle: para,
]
("RAW" as NSString).draw(in: CGRect(x: 100, y: 128, width: 824, height: 110), withAttributes: attrs)
ctx.restoreGState()

NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
