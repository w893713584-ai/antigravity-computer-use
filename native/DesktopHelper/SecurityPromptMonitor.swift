import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

extension WindowRectPt: Equatable {
  static func == (lhs: WindowRectPt, rhs: WindowRectPt) -> Bool {
    lhs.x == rhs.x && lhs.y == rhs.y && lhs.width == rhs.width && lhs.height == rhs.height
  }
}

struct SecurityPromptEntry: Codable, Equatable {
  let pid: Int32
  let processToken: String?
  let windowId: Int64
  let kind: String
  let boundsPt: WindowRectPt
}

struct SecurityPromptStatePayload: Codable, Equatable {
  let seq: UInt64
  let status: String // "complete" | "unknown"
  let reason: String? // "invalidated" | "locked" | "inventory_unavailable" | "ax_unavailable" | "budget_exceeded" | nil
  let frontmostPid: Int32?
  let entries: [SecurityPromptEntry]
}

private struct SecurityPromptSnapshotSignature: Equatable {
  let status: String
  let reason: String?
  let frontmostPid: Int32?
  let entries: [SecurityPromptEntry]
}

private let kPromptMaxEntries = 32
private let kUserNotificationAxMaxNodes = 200
private let kUserNotificationAxBudgetNs: UInt64 = 150_000_000 // 150ms
private let kArmedRescanIntervalSec = 0.100 // 100ms

private let promptAxGetWindowSymbol: AXUIElementGetWindowFn? = {
  guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else {
    return nil
  }
  return unsafeBitCast(sym, to: AXUIElementGetWindowFn.self)
}()

private func normalizeConsentLabel(_ raw: String) -> String {
  let replaced = raw
    .replacingOccurrences(of: "\u{2019}", with: "'")
    .replacingOccurrences(of: "\u{2018}", with: "'")
    .replacingOccurrences(of: "\u{201C}", with: "\"")
    .replacingOccurrences(of: "\u{201D}", with: "\"")
  return replaced.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
}

private func isSessionLockedNow() -> Bool {
  guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
  if let val = dict["CGSSessionScreenIsLocked"] as? Bool {
    return val
  }
  if let num = dict["CGSSessionScreenIsLocked"] as? NSNumber {
    return num.boolValue
  }
  return false
}

private func executablePath(for pid: Int32) -> String? {
  guard pid > 0 else { return nil }
  let maxLen = Int(MAXPATHLEN) * 4
  var buffer = [CChar](repeating: 0, count: maxLen)
  let len = proc_pidpath(pid, &buffer, UInt32(maxLen))
  guard len > 0 else { return nil }
  return String(cString: buffer)
}

private func bundleIdFromExecutablePath(_ path: String) -> String? {
  var url = URL(fileURLWithPath: path)
  for _ in 0..<4 {
    url = url.deletingLastPathComponent()
    let ext = url.pathExtension.lowercased()
    if ext == "app" || ext == "bundle" || ext == "xpc" {
      if let bundle = Bundle(url: url), let bid = bundle.bundleIdentifier, !bid.isEmpty {
        return bid
      }
    }
    if url.path == "/" {
      break
    }
  }
  return nil
}

private func loadSystemConsentButtonLabels() -> Set<String> {
  var labels = Set<String>()

  let tccKeyPrefixes = [
    "REQUEST_ACCESS_ALLOW",
    "REQUEST_ACCESS_DENY",
    "REQUEST_ACCESS_DONT_ALLOW",
    "REQUEST_ACCESS_FULL_",
    "REQUEST_ACCESS_LIMITED_",
    "REQUEST_ACCESS_ADD_",
    "REQUEST_ACCESS_SESSION_",
    "NOTIFY_BUTTON_",
    "REQUEST_LIMITED_AUTHORIZATION_BUTTON_",
  ]
  let neExactKeys: Set<String> = [
    "ALLOW_BUTTON",
    "DONT_ALLOW_BUTTON",
  ]

  let sources: [(paths: [String], filter: (String) -> Bool)] = [
    (
      [
        "/System/Library/PrivateFrameworks/TCC.framework/Versions/A/Resources/Localizable.loctable",
        "/System/Library/PrivateFrameworks/TCC.framework/Resources/Localizable.loctable",
      ],
      { key in tccKeyPrefixes.contains(where: { key.hasPrefix($0) }) }
    ),
    (
      [
        "/System/Library/Frameworks/NetworkExtension.framework/Versions/A/Resources/Localizable.loctable",
        "/System/Library/Frameworks/NetworkExtension.framework/Resources/Localizable.loctable",
      ],
      { key in neExactKeys.contains(key) }
    ),
  ]

  for (paths, keyFilter) in sources {
    for path in paths {
      guard FileManager.default.fileExists(atPath: path),
            let data = FileManager.default.contents(atPath: path),
            let plist = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any] else {
        continue
      }
      for (_, rawLocaleDict) in plist {
        guard let localeDict = rawLocaleDict as? [String: Any] else { continue }
        for (key, rawVal) in localeDict {
          guard keyFilter(key), let val = rawVal as? String else { continue }
          if val.contains("%@") || val.contains("%ld") || val.contains("%d") { continue }
          let norm = normalizeConsentLabel(val)
          if !norm.isEmpty && norm.count <= 64 {
            labels.insert(norm)
          }
        }
      }
      break
    }
  }

  return labels
}

final class SecurityPromptMonitor {
  private let monitorQueue = DispatchQueue(label: "io.codexstyle.cua.desktophelper.securityprompt")
  private let onStateChanged: (SecurityPromptStatePayload) -> Void
  private let consentButtonLabels: Set<String>

  private var started = false
  private var armedCount = 0
  private var rescanTimer: DispatchSourceTimer?
  private var workspaceObservers: [NSObjectProtocol] = []
  private var distributedObservers: [NSObjectProtocol] = []

  private var seq: UInt64 = 0
  private var lastPushedSignature: SecurityPromptSnapshotSignature?
  private var lastPushedState: SecurityPromptStatePayload?

  init(onStateChanged: @escaping (SecurityPromptStatePayload) -> Void) {
    self.onStateChanged = onStateChanged
    self.consentButtonLabels = loadSystemConsentButtonLabels()
  }

  func start() {
    monitorQueue.async { [weak self] in
      guard let self, !self.started else { return }
      self.started = true
      self.installObservers()
      self.evaluateAndPushLocked(forceInvalidationBeforeScan: false)
    }
  }

  func stop() {
    monitorQueue.sync {
      guard started else { return }
      started = false
      rescanTimer?.cancel()
      rescanTimer = nil
      for obs in workspaceObservers {
        NSWorkspace.shared.notificationCenter.removeObserver(obs)
      }
      workspaceObservers.removeAll()
      for obs in distributedObservers {
        DistributedNotificationCenter.default().removeObserver(obs)
      }
      distributedObservers.removeAll()
    }
  }

  func setArmedTargetCount(_ count: Int) {
    let clamped = max(0, count)
    monitorQueue.async { [weak self] in
      guard let self else { return }
      let prev = self.armedCount
      self.armedCount = clamped
      if clamped > 0 {
        self.ensureTimerLocked()
        if prev == 0 {
          self.evaluateAndPushLocked(forceInvalidationBeforeScan: false)
        }
      } else {
        self.rescanTimer?.cancel()
        self.rescanTimer = nil
      }
    }
  }

  func probe(record: Bool = true) -> SecurityPromptStatePayload {
    return monitorQueue.sync {
      // A private OCR check must not consume the next takeover notification.
      let state = scanLocked(advanceSequence: record)
      if record { updatePushedStateSilentlyLocked(state) }
      return state
    }
  }

  private func ensureTimerLocked() {
    guard started, armedCount > 0, rescanTimer == nil else { return }
    let timer = DispatchSource.makeTimerSource(queue: monitorQueue)
    timer.schedule(deadline: .now() + kArmedRescanIntervalSec, repeating: kArmedRescanIntervalSec)
    timer.setEventHandler { [weak self] in
      self?.evaluateAndPushLocked(forceInvalidationBeforeScan: false)
    }
    timer.resume()
    rescanTimer = timer
  }

  private func installObservers() {
    let wsNc = NSWorkspace.shared.notificationCenter
    let wsNames: [NSNotification.Name] = [
      NSWorkspace.didActivateApplicationNotification,
      NSWorkspace.didLaunchApplicationNotification,
      NSWorkspace.didTerminateApplicationNotification,
    ]
    for name in wsNames {
      let obs = wsNc.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
        self?.handleInvalidatingEvent()
      }
      workspaceObservers.append(obs)
    }

    let dNc = DistributedNotificationCenter.default()
    let dNames: [NSNotification.Name] = [
      NSNotification.Name("com.apple.screenIsLocked"),
      NSNotification.Name("com.apple.screenIsUnlocked"),
    ]
    for name in dNames {
      let obs = dNc.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
        self?.handleInvalidatingEvent()
      }
      distributedObservers.append(obs)
    }
  }

  private func handleInvalidatingEvent() {
    monitorQueue.async { [weak self] in
      guard let self, self.started else { return }
      self.evaluateAndPushLocked(forceInvalidationBeforeScan: true)
    }
  }

  private func signature(for state: SecurityPromptStatePayload) -> SecurityPromptSnapshotSignature {
    SecurityPromptSnapshotSignature(
      status: state.status,
      reason: state.reason,
      frontmostPid: state.frontmostPid,
      entries: state.entries
    )
  }

  private func emitStateLocked(_ state: SecurityPromptStatePayload) {
    lastPushedState = state
    lastPushedSignature = signature(for: state)
    onStateChanged(state)
  }

  private func updatePushedStateSilentlyLocked(_ state: SecurityPromptStatePayload) {
    let sig = signature(for: state)
    if sig != lastPushedSignature {
      lastPushedState = state
      lastPushedSignature = sig
    }
  }

  private func evaluateAndPushLocked(forceInvalidationBeforeScan: Bool) {
    if forceInvalidationBeforeScan, lastPushedState?.status == "complete" {
      seq &+= 1
      let invalidated = SecurityPromptStatePayload(
        seq: seq,
        status: "unknown",
        reason: "invalidated",
        frontmostPid: nil,
        entries: []
      )
      emitStateLocked(invalidated)
    }

    let nextState = scanLocked()
    let nextSig = signature(for: nextState)
    if nextSig != lastPushedSignature {
      emitStateLocked(nextState)
    } else {
      // Keep seq consistent even when unchanged; avoid noisy duplicate pushes.
    }
  }

  private func scanLocked(advanceSequence: Bool = true) -> SecurityPromptStatePayload {
    if advanceSequence { seq &+= 1 }
    let currentSeq = seq
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier

    if isSessionLockedNow() {
      return SecurityPromptStatePayload(
        seq: currentSeq,
        status: "unknown",
        reason: "locked",
        frontmostPid: frontPid,
        entries: []
      )
    }

    guard let rawWindows = WindowInventory.rawOnScreenWindows() else {
      return SecurityPromptStatePayload(
        seq: currentSeq,
        status: "unknown",
        reason: "inventory_unavailable",
        frontmostPid: frontPid,
        entries: []
      )
    }

    var identityCache: [Int32: (bundleId: String?, execName: String?, token: String?)] = [:]
    var entries: [SecurityPromptEntry] = []

    for entry in rawWindows {
      guard let pidNum = entry[kCGWindowOwnerPID as String] as? NSNumber,
            let widNum = entry[kCGWindowNumber as String] as? NSNumber,
            let bounds = WindowInventory.parseBounds(entry[kCGWindowBounds as String]) else {
        continue
      }
      if bounds.width < 1 || bounds.height < 1 { continue }
      let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
      if alpha <= 0.01 { continue }
      if let onScreenNum = entry[kCGWindowIsOnscreen as String] as? NSNumber, !onScreenNum.boolValue {
        continue
      }

      let pid = pidNum.int32Value
      let wid = widNum.int64Value
      guard pid > 0, wid > 0 else { continue }

      let identity: (bundleId: String?, execName: String?, token: String?)
      if let cached = identityCache[pid] {
        identity = cached
      } else {
        let app = NSRunningApplication(processIdentifier: pid)
        var bundleId = app?.bundleIdentifier
        var execName = app?.executableURL?.lastPathComponent
        if bundleId == nil || execName == nil {
          if let path = executablePath(for: pid) {
            if execName == nil {
              execName = URL(fileURLWithPath: path).lastPathComponent
            }
            if bundleId == nil {
              bundleId = bundleIdFromExecutablePath(path)
            }
          }
        }
        let resolved = (
          bundleId: bundleId,
          execName: execName,
          token: WindowInventory.processToken(for: pid)
        )
        identityCache[pid] = resolved
        identity = resolved
      }

      guard let kind = classifyWindowKind(
        pid: pid,
        windowId: wid,
        bundleId: identity.bundleId,
        execName: identity.execName
      ) else {
        continue
      }

      if entries.count >= kPromptMaxEntries {
        return SecurityPromptStatePayload(
          seq: currentSeq,
          status: "unknown",
          reason: "budget_exceeded",
          frontmostPid: frontPid,
          entries: []
        )
      }

      entries.append(
        SecurityPromptEntry(
          pid: pid,
          processToken: identity.token,
          windowId: wid,
          kind: kind,
          boundsPt: bounds
        )
      )
    }

    return SecurityPromptStatePayload(
      seq: currentSeq,
      status: "complete",
      reason: nil,
      frontmostPid: frontPid,
      entries: entries
    )
  }

  private func classifyWindowKind(
    pid: Int32,
    windowId: Int64,
    bundleId: String?,
    execName: String?
  ) -> String? {
    if bundleId == "com.apple.SecurityAgent" || execName == "SecurityAgent" {
      return "security_agent"
    }
    if bundleId == "com.apple.accessibility.universalAccessAuthWarn" || execName == "universalAccessAuthWarn" {
      return "accessibility_consent"
    }
    if bundleId == "com.apple.LocalAuthentication.UIAgent" || execName == "coreautha" {
      return "local_authentication"
    }
    if bundleId == "com.apple.coreservices.uiagent" || execName == "CoreServicesUIAgent" {
      return "gatekeeper"
    }
    if bundleId == "com.apple.CoreLocationAgent" || execName == "CoreLocationAgent" {
      return "location_consent"
    }
    if bundleId == "com.apple.UserNotificationCenter" || execName == "UserNotificationCenter" {
      return inspectUserNotificationCenterWindow(pid: pid, windowId: windowId)
    }
    return nil
  }

  private func inspectUserNotificationCenterWindow(pid: Int32, windowId: Int64) -> String? {
    guard AXIsProcessTrusted(), let getWin = promptAxGetWindowSymbol else {
      return "unknown_consent"
    }

    let appEl = AXUIElementCreateApplication(pid)
    var winsRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef) == .success,
          let windows = winsRef as? [AXUIElement] else {
      return "unknown_consent"
    }

    var targetWin: AXUIElement?
    for win in windows {
      var cgWid: CGWindowID = 0
      if getWin(win, &cgWid) == .success, Int64(cgWid) == windowId {
        targetWin = win
        break
      }
    }
    guard let root = targetWin else {
      return "unknown_consent"
    }

    let startNs = DispatchTime.now().uptimeNanoseconds
    var queue: [AXUIElement] = [root]
    var visited = 0
    var buttonCount = 0
    var allButtonsReadable = true
    var matchedConsentButton = false

    while !queue.isEmpty {
      if DispatchTime.now().uptimeNanoseconds - startNs > kUserNotificationAxBudgetNs {
        return "unknown_consent"
      }
      if visited >= kUserNotificationAxMaxNodes {
        return "unknown_consent"
      }
      let node = queue.removeFirst()
      visited += 1

      var roleRef: CFTypeRef?
      guard AXUIElementCopyAttributeValue(node, kAXRoleAttribute as CFString, &roleRef) == .success,
            let role = roleRef as? String, !role.isEmpty else {
        return "unknown_consent"
      }
      do {
        if role == kAXSecureTextFieldSubrole || role == "AXSecureTextField" {
          return "tcc"
        }
        var subroleRef: CFTypeRef?
        let subroleResult = AXUIElementCopyAttributeValue(node, kAXSubroleAttribute as CFString, &subroleRef)
        if subroleResult != .success && subroleResult != .attributeUnsupported && subroleResult != .noValue {
          return "unknown_consent"
        }
        if subroleResult == .success,
           let subrole = subroleRef as? String,
           subrole == kAXSecureTextFieldSubrole {
          return "tcc"
        }
        if role == (kAXButtonRole as String) {
          buttonCount += 1
          var titleRef: CFTypeRef?
          var buttonLabel: String?
          if AXUIElementCopyAttributeValue(node, kAXTitleAttribute as CFString, &titleRef) == .success,
             let t = titleRef as? String,
             !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            buttonLabel = t
          } else {
            var descRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(node, kAXDescriptionAttribute as CFString, &descRef) == .success,
               let d = descRef as? String,
               !d.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
              buttonLabel = d
            }
          }
          if let label = buttonLabel {
            let norm = normalizeConsentLabel(label)
            if consentButtonLabels.contains(norm) {
              matchedConsentButton = true
            }
          } else {
            allButtonsReadable = false
          }
        }
      }

      var childrenRef: CFTypeRef?
      let childrenResult = AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &childrenRef)
      if childrenResult == .success {
        guard let children = childrenRef as? [AXUIElement] else { return "unknown_consent" }
        queue.append(contentsOf: children)
      } else if childrenResult != .attributeUnsupported && childrenResult != .noValue {
        return "unknown_consent"
      }
    }

    if matchedConsentButton {
      return "tcc"
    }
    guard !consentButtonLabels.isEmpty, allButtonsReadable, buttonCount > 0 else {
      return "unknown_consent"
    }
    // Complete readable button set with no consent keywords: ordinary system notification.
    return nil
  }
}
