#!/bin/sh
# Only serialize synthetic timestamps. Do not look up real processes or windows.
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d "${TMPDIR:-/tmp}/cu-process.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cat > "$work/main.swift" <<'SWIFT'
let stamps: [Double?] = [1700000000.123456, 1700000000.123457, 1700000000.0078125, 1700000000.9999998, nil, .nan]
let actual = stamps.map { WindowInventory.processToken(pid: 701, launchSeconds: $0) }
precondition(actual == ["701:1700000000.123456", "701:1700000000.123457", "701:1700000000.007813", "701:1700000001.000000", nil, nil])
print("WindowInventory synthetic generation vectors: 6/6")
SWIFT
/usr/bin/swiftc -module-cache-path "$work/modules" native/DesktopHelper/WindowInventory.swift "$work/main.swift" -o "$work/test"
"$work/test"
