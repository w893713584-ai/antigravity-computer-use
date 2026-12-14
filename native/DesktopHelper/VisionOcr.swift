import CoreGraphics
import Foundation
import Vision

/// Pure image-in, matches-out recognizer. No desktop, stream or snapshot state.
struct VisionOcr: Decodable {
  enum Level: String, Decodable { case accurate, fast }
  struct Region: Decodable { let x, y, w, h: Double }
  struct Box: Encodable {
    let x, y, w, h, centerX, centerY: Double
    init(_ rect: CGRect) {
      (x, y, w, h) = (rect.minX, rect.minY, rect.width, rect.height)
      (centerX, centerY) = (rect.midX, rect.midY)
    }
  }
  struct Match: Encodable {
    let text: String
    let confidence: Double
    let windowPt, screenPt: Box
  }
  struct InvalidOptions: Error {}

  var query: String?
  var exact: Bool?
  var recognitionLevel: Level?
  var languages: [String]?
  var minConfidence: Double?
  var limit: Int?
  var regionPt: Region?
  var effectiveLimit: Int { min(200, limit ?? 60) }

  func validate() throws {
    guard (query?.utf16.count ?? 0) <= 1000, (0...1).contains(minConfidence ?? 0.3),
          effectiveLimit > 0 else { throw InvalidOptions() }
    if let r = regionPt {
      guard r.x >= 0, r.y >= 0, r.w > 0, r.h > 0,
            (r.x + r.w).isFinite, (r.y + r.h).isFinite else { throw InvalidOptions() }
    }
    if let languages {
      guard (1...16).contains(languages.count),
            Set(languages.map { $0.lowercased() }).count == languages.count,
            languages.allSatisfy({ $0.utf8.count <= 64 &&
              $0.range(of: #"^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*\z"#, options: .regularExpression) != nil
            }) else { throw InvalidOptions() }
    }
  }

  func recognize(_ image: CGImage, windowBoundsPt bounds: CGRect) throws -> [Match] {
    try validate()
    guard bounds.size.width > 0, bounds.size.height > 0, bounds.maxX.isFinite,
          bounds.maxY.isFinite else { throw InvalidOptions() }
    let frame = CGRect(origin: .zero, size: bounds.size)
    var cropPt = frame
    var input = image
    if let r = regionPt {
      let clipped = frame.intersection(CGRect(x: r.x, y: r.y, width: r.w, height: r.h))
      guard !clipped.isEmpty else { throw InvalidOptions() }
      // CGImage crops use top-left pixels. Round inward so no adjacent text
      // enters the request; map back using the *actual* crop, not a nominal DPI.
      let sx = CGFloat(image.width) / frame.width, sy = CGFloat(image.height) / frame.height
      let x = ceil(clipped.minX * sx), y = ceil(clipped.minY * sy)
      let w = floor(clipped.maxX * sx) - x, h = floor(clipped.maxY * sy) - y
      guard w > 0, h > 0, let crop = image.cropping(to: CGRect(x: x, y: y, width: w, height: h)) else {
        throw InvalidOptions()
      }
      input = crop
      cropPt = CGRect(x: x / sx, y: y / sy, width: CGFloat(crop.width) / sx, height: CGFloat(crop.height) / sy)
    }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = recognitionLevel == .fast ? .fast : .accurate
    request.usesLanguageCorrection = true
    // Fast Vision on some macOS releases supports Latin languages only.
    // Intersect defaults, but never silently drop an explicit language.
    let supported = try request.supportedRecognitionLanguages()
    let desired = languages ?? ["zh-Hans", "zh-Hant", "en-US"]
    let selected = desired.compactMap { language in
      supported.first { $0.caseInsensitiveCompare(language) == .orderedSame }
    }
    guard !selected.isEmpty, languages == nil || selected.count == desired.count else { throw InvalidOptions() }
    request.recognitionLanguages = selected
    try VNImageRequestHandler(cgImage: input, options: [:]).perform([request])
    var matches: [Match] = []
    for observation in request.results ?? [] {
      guard let candidate = observation.topCandidates(1).first,
            let hit = match(text: candidate.string, confidence: Double(candidate.confidence),
                            normalizedBox: observation.boundingBox, cropPt: cropPt, windowOrigin: bounds.origin)
      else { continue }
      matches.append(hit)
      if matches.count == effectiveLimit { break }
    }
    return matches
  }

  func match(text: String, confidence: Double, normalizedBox box: CGRect,
             cropPt: CGRect, windowOrigin: CGPoint) -> Match? {
    guard confidence >= (minConfidence ?? 0.3), !text.isEmpty else { return nil }
    if let query, !query.isEmpty {
      let matches = exact == true ? text.caseInsensitiveCompare(query) == .orderedSame
                                  : text.range(of: query, options: .caseInsensitive) != nil
      guard matches else { return nil }
    }
    // ADR-0006: Vision's lower-left normalized Y is the box's bottom,
    // so the window-local top edge is (1 - maxY), not (1 - minY).
    let local = CGRect(x: cropPt.minX + box.minX * cropPt.width,
                       y: cropPt.minY + (1 - box.maxY) * cropPt.height,
                       width: box.width * cropPt.width, height: box.height * cropPt.height)
      .intersection(cropPt)
    guard !local.isEmpty else { return nil }
    return Match(text: text, confidence: confidence, windowPt: Box(local),
                 screenPt: Box(local.offsetBy(dx: windowOrigin.x, dy: windowOrigin.y)))
  }
}
