// Renders the app icon SVG into the macOS app icon, fork/resources/darwin/code.icns,
// which scripts/fork/sync.sh copies over upstream's.
//
// macOS icons keep a transparent margin around the artwork: on Apple's grid the
// tile is 824 of 1024 points, centred, with a soft shadow below it.
//
//   swift scripts/fork/make-mac-icon.swift [website/public/brand/icon.svg]
import AppKit

let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
let source = CommandLine.arguments.count > 1
	? URL(fileURLWithPath: CommandLine.arguments[1])
	: repo.appendingPathComponent("website/public/brand/icon.svg")
let output = repo.appendingPathComponent("fork/resources/darwin/code.icns")

guard let artwork = NSImage(contentsOf: source) else {
	fatalError("cannot read \(source.path)")
}

func render(_ pixels: Int) -> Data {
	let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
	let scale = CGFloat(pixels) / 1024
	NSGraphicsContext.saveGraphicsState()
	NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
	NSGraphicsContext.current?.imageInterpolation = .high
	let shadow = NSShadow()
	shadow.shadowColor = NSColor.black.withAlphaComponent(0.3)
	shadow.shadowBlurRadius = 20 * scale
	shadow.shadowOffset = NSSize(width: 0, height: -10 * scale)
	shadow.set()
	artwork.draw(in: NSRect(x: 100 * scale, y: 100 * scale, width: 824 * scale, height: 824 * scale))
	NSGraphicsContext.restoreGraphicsState()
	return bitmap.representation(using: .png, properties: [:])!
}

let iconset = FileManager.default.temporaryDirectory.appendingPathComponent("idra-\(ProcessInfo.processInfo.processIdentifier).iconset")
try? FileManager.default.removeItem(at: iconset)
try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)
for points in [16, 32, 128, 256, 512] {
	try render(points).write(to: iconset.appendingPathComponent("icon_\(points)x\(points).png"))
	try render(points * 2).write(to: iconset.appendingPathComponent("icon_\(points)x\(points)@2x.png"))
}

try FileManager.default.createDirectory(at: output.deletingLastPathComponent(), withIntermediateDirectories: true)
let iconutil = Process()
iconutil.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
iconutil.arguments = ["--convert", "icns", "--output", output.path, iconset.path]
try iconutil.run()
iconutil.waitUntilExit()
try? FileManager.default.removeItem(at: iconset)
guard iconutil.terminationStatus == 0 else {
	fatalError("iconutil failed")
}
print("wrote \(output.path)")
