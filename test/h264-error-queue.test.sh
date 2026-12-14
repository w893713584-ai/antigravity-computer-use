#!/bin/sh
# Exercise the real private callback path without configuring a VT session or capturing anything.
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d "${TMPDIR:-/tmp}/h264-errors.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
src=native/DesktopHelper/H264Encoder.swift
for code in vt_encode_submit_error vt_encode_callback_error vt_missing_avcc; do
  grep -Fq "reportErrorOffQueue(\"$code\"" "$src"
done
cat "$src" > "$work/main.swift"
cat >> "$work/main.swift" <<'SWIFT'

extension H264HardwareEncoder {
  func inject(_ code: String) {
    encodeQueue.async { self.reportErrorOffQueue(code, "test") }
  }
}
let codes = ["vt_encode_submit_error", "vt_encode_callback_error", "vt_missing_avcc"]
let done = DispatchSemaphore(value: 0)
let lock = NSLock()
var received: [String] = []
var encoder: H264HardwareEncoder!
encoder = H264HardwareEncoder(
  streamId: 1, onConfig: { _,_,_ in }, onAccessUnit: { _,_,_,_,_,_ in },
  onError: { code, message in
    precondition(encoder.currentGeneration == 0 && message == "test")
    lock.lock(); received.append(code); lock.unlock()
    done.signal()
  })
for code in codes {
  encoder.inject(code)
  precondition(done.wait(timeout: .now() + 2) == .success)
  precondition(!encoder.isBusy)
}
lock.lock(); precondition(received == codes); lock.unlock()
print("H264 error callbacks: 3/3; queue remains responsive")
SWIFT
/usr/bin/swiftc -module-cache-path "$work/modules" "$work/main.swift" -o "$work/test"
"$work/test"
