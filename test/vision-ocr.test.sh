#!/bin/sh
# Compile only the image recognizer. Never link a capture path or read the desktop.
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d "${TMPDIR:-/tmp}/cu-vision.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cat > "$work/main.swift" <<'SWIFT'
import CoreGraphics
import CoreText
import Foundation

let bounds = CGRect(x: -850, y: 135, width: 900, height: 500)
let ctx = CGContext(data: nil, width: 1800, height: 1000, bitsPerComponent: 8,
  bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
ctx.setFillColor(gray: 1, alpha: 1)
ctx.fill(CGRect(x: 0, y: 0, width: 1800, height: 1000))
ctx.scaleBy(x: 2, y: 2)

func label(_ text: String, font: String, x: CGFloat, y: CGFloat) {
  let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: [
    .init(kCTFontAttributeName as String): CTFontCreateWithName(font as CFString, 44, nil),
    .init(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1)
  ]))
  let rect = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
  ctx.textPosition = CGPoint(x: x - rect.midX, y: bounds.height - y - rect.midY)
  CTLineDraw(line, ctx)
}
label("HELLO", font: "Helvetica-Bold", x: 155, y: 85)
label("中文测试", font: "PingFangSC-Medium", x: 710, y: 390)
let image = ctx.makeImage()!

func checkPosition(_ match: VisionOcr.Match?, x: Double, y: Double) {
  guard let hit = match else { fatalError("Missing synthetic label") }
  let p = hit.windowPt
  precondition(abs(p.centerX - x) < 10 && abs(p.centerY - y) < 10)
  precondition(abs(p.x + p.w / 2 - p.centerX) < 0.001 && abs(p.y + p.h / 2 - p.centerY) < 0.001)
  precondition(abs(hit.screenPt.centerX - bounds.minX - p.centerX) < 0.001)
  precondition(abs(hit.screenPt.centerY - bounds.minY - p.centerY) < 0.001)
}
let all = try VisionOcr().recognize(image, windowBoundsPt: bounds)
checkPosition(all.first { $0.text == "HELLO" }, x: 155, y: 85)
checkPosition(all.first { $0.text == "中文测试" }, x: 710, y: 390)
print("Synthetic bilingual OCR and window/screen points: passed")

let part = try VisionOcr(query: "ELL").recognize(image, windowBoundsPt: bounds)
precondition(part.map(\.text) == ["HELLO"])
let miss = try VisionOcr(query: "ELL", exact: true).recognize(image, windowBoundsPt: bounds)
precondition(miss.isEmpty)
let crop = try VisionOcr(regionPt: .init(x: 513.2, y: 290.6, w: 410, h: 225))
  .recognize(image, windowBoundsPt: bounds)
precondition(crop.map(\.text) == ["中文测试"])
checkPosition(crop.first, x: 710, y: 390)
let one = try VisionOcr(limit: 1).recognize(image, windowBoundsPt: bounds)
precondition(one.count == 1 && VisionOcr().effectiveLimit == 60 && VisionOcr(limit: 201).effectiveLimit == 200)
let fast = try VisionOcr(query: "HELLO", exact: true, recognitionLevel: .fast, languages: ["en-US"])
  .recognize(image, windowBoundsPt: bounds)
precondition(fast.map(\.text) == ["HELLO"])
print("Substring, exact, clipped region, limit and fast mode: passed")

// Vision can return 1.0 for every glyph. Inject a deterministic confidence boundary.
func sample(_ options: VisionOcr, _ score: Double) -> VisionOcr.Match? {
  options.match(text: "HELLO", confidence: score,
    normalizedBox: CGRect(x: 0.125, y: 0.125, width: 0.25, height: 0.25),
    cropPt: CGRect(x: 100, y: 25, width: 400, height: 200), windowOrigin: bounds.origin)
}
precondition(sample(VisionOcr(), 0.299) == nil)
precondition(sample(VisionOcr(minConfidence: 0.8), 0.79) == nil)
checkPosition(sample(VisionOcr(minConfidence: 0.8), 0.8), x: 200, y: 175)
print("Confidence threshold and deterministic Vision Y flip: passed")

for json in [
  #"{"regionPt":{"x":900,"y":0,"w":10,"h":10}}"#,
  #"{"regionPt":{"x":1,"y":1,"w":0,"h":20}}"#,
  #"{"limit":0}"#, #"{"minConfidence":1.1}"#, #"{"languages":["xx-ZZ"]}"#
] {
  let options = try JSONDecoder().decode(VisionOcr.self, from: Data(json.utf8))
  do {
    _ = try options.recognize(image, windowBoundsPt: bounds)
    fatalError("Invalid OCR input must not fall back to full-window recognition")
  } catch is VisionOcr.InvalidOptions {}
}
print("Invalid regions, limit, confidence and unsupported language: 5/5")
SWIFT
/usr/bin/swiftc -module-cache-path "$work/modules" -framework Vision -framework CoreText \
  native/DesktopHelper/VisionOcr.swift "$work/main.swift" -o "$work/test"
"$work/test"
