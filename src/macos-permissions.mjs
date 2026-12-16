import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u;

export const MACOS_PERMISSION_KINDS = Object.freeze([
  "accessibility",
  "screenRecording",
  "inputMonitoring",
]);

export const MACOS_PERMISSION_SPECS = Object.freeze({
  accessibility: Object.freeze({
    kind: "accessibility",
    tccService: "Accessibility",
    labelZh: "辅助功能 / 设备控制",
    labelEn: "Accessibility",
    settingsUrl: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  }),
  screenRecording: Object.freeze({
    kind: "screenRecording",
    tccService: "ScreenCapture",
    labelZh: "录屏与系统录音",
    labelEn: "Screen Recording",
    settingsUrl: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  }),
  inputMonitoring: Object.freeze({
    kind: "inputMonitoring",
    tccService: "ListenEvent",
    labelZh: "输入监控",
    labelEn: "Input Monitoring",
    settingsUrl: "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent",
  }),
});

/**
 * Look up metadata and deep-link URL for a macOS TCC permission kind.
 */
export function getPermissionSpec(kind) {
  if (typeof kind !== "string") return null;
  return MACOS_PERMISSION_SPECS[kind.trim()] || null;
}

export function getPermissionSettingsUrl(kind) {
  return getPermissionSpec(kind)?.settingsUrl || null;
}

/**
 * Open the matching macOS System Settings Privacy pane for one permission kind.
 */
export async function openMacOsPermissionSettings(
  kind,
  { execFileFn = execFileAsync, platform = process.platform } = {}
) {
  if (platform !== "darwin") {
    return { ok: false, error: "non_darwin" };
  }
  const spec = getPermissionSpec(kind);
  if (!spec) {
    return { ok: false, error: "unsupported_permission_kind" };
  }
  try {
    await execFileFn("/usr/bin/open", [spec.settingsUrl], { timeout: 5000 });
    return {
      ok: true,
      kind: spec.kind,
      labelZh: spec.labelZh,
      labelEn: spec.labelEn,
      settingsUrl: spec.settingsUrl,
    };
  } catch (err) {
    return {
      ok: false,
      kind: spec.kind,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Validate a strict reverse-DNS macOS bundle identifier before passing it to tccutil.
 */
export function isValidMacOsBundleId(bundleId) {
  if (typeof bundleId !== "string") return false;
  const trimmed = bundleId.trim();
  if (!trimmed || trimmed !== bundleId || trimmed.length > 255) return false;
  return BUNDLE_ID_RE.test(trimmed);
}

/**
 * Separate helper TCC preflight booleans from active event-tap / hotkey runtime capabilities.
 */
export function classifyHelperCapabilities(capabilities) {
  if (!capabilities || typeof capabilities !== "object") {
    return {
      preflight: { accessibility: null, screenRecording: null, inputMonitoring: null },
      active: { mouseTapActive: false, keyTapActive: false, hotkeyActive: false },
    };
  }
  return {
    preflight: {
      accessibility:
        typeof capabilities.accessibilityTrusted === "boolean"
          ? capabilities.accessibilityTrusted
          : null,
      screenRecording:
        typeof capabilities.screenRecordingPreflight === "boolean"
          ? capabilities.screenRecordingPreflight
          : null,
      inputMonitoring:
        typeof capabilities.inputMonitoringPreflight === "boolean"
          ? capabilities.inputMonitoringPreflight
          : null,
    },
    active: {
      mouseTapActive: Boolean(capabilities.mouseTapActive),
      keyTapActive: Boolean(capabilities.keyTapActive),
      hotkeyActive: Boolean(capabilities.hotkeyActive),
    },
  };
}

/**
 * Reset a single macOS TCC permission entry for one verified bundle identifier (never All, never sudo).
 */
export async function resetMacOsPermissionEntry(
  kind,
  bundleId,
  { execFileFn = execFileAsync, platform = process.platform } = {}
) {
  const cleanKind = typeof kind === "string" ? kind.trim() : "";
  const spec = getPermissionSpec(cleanKind);
  if (platform !== "darwin") {
    return {
      ok: false,
      kind: spec?.kind || cleanKind || null,
      tccService: spec?.tccService || null,
      bundleId: typeof bundleId === "string" ? bundleId : null,
      error: "non_darwin",
    };
  }
  if (!spec) {
    return {
      ok: false,
      kind: cleanKind || null,
      tccService: null,
      bundleId: typeof bundleId === "string" ? bundleId : null,
      error: "unsupported_permission_kind",
    };
  }
  if (!isValidMacOsBundleId(bundleId)) {
    return {
      ok: false,
      kind: spec.kind,
      tccService: spec.tccService,
      bundleId: typeof bundleId === "string" ? bundleId : null,
      error: "invalid_bundle_id",
    };
  }
  try {
    await execFileFn("/usr/bin/tccutil", ["reset", spec.tccService, bundleId], {
      timeout: 8000,
    });
    return {
      ok: true,
      kind: spec.kind,
      tccService: spec.tccService,
      bundleId,
    };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || err).trim();
    return {
      ok: false,
      kind: spec.kind,
      tccService: spec.tccService,
      bundleId,
      error: msg || "tccutil_reset_failed",
    };
  }
}

/**
 * Reveal a file or bundle path in Finder (`open -R`) so hidden `.gemini` paths can be dragged into System Settings.
 */
export async function revealPathInFinder(
  targetPath,
  { execFileFn = execFileAsync, platform = process.platform } = {}
) {
  if (platform !== "darwin") {
    return { ok: false, error: "non_darwin" };
  }
  const cleanPath = typeof targetPath === "string" ? targetPath.trim() : "";
  if (!cleanPath) {
    return { ok: false, error: "invalid_path" };
  }
  const resolvedPath = path.resolve(cleanPath);
  try {
    await execFileFn("/usr/bin/open", ["-R", resolvedPath], { timeout: 5000 });
    return { ok: true, path: resolvedPath };
  } catch (err) {
    return {
      ok: false,
      path: resolvedPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Compute currently missing macOS permissions from broker state and helper diagnostics.
 */
export function collectMissingPermissions(permissions, permissionComponents = null) {
  if (!permissions || permissions.platform !== "darwin") {
    return [];
  }
  const helperComp = permissionComponents?.desktopHelper || null;
  const helperCaps = helperComp?.capabilities || null;
  const helperStatus = helperComp?.status || "unavailable";
  const helperAvail = Boolean(helperStatus && helperStatus !== "unavailable");
  const ocuStreamVerified = permissionComponents?.ocuStream?.status === "verified";
  const classified = classifyHelperCapabilities(helperCaps);

  const missing = [];
  if (
    permissions.accessibility === false ||
    (helperAvail && classified.preflight.accessibility === false)
  ) {
    missing.push("accessibility");
  }

  const missingScreenRecording =
    helperAvail && classified.preflight.screenRecording !== null
      ? !classified.preflight.screenRecording
      : permissions.screenRecording === false && !ocuStreamVerified;
  if (missingScreenRecording) {
    missing.push("screenRecording");
  }

  const missingInputMonitoring = Boolean(
    helperAvail &&
      helperCaps &&
      (classified.preflight.inputMonitoring === false ||
        (!classified.active.mouseTapActive && !classified.active.keyTapActive))
  );
  if (missingInputMonitoring) {
    missing.push("inputMonitoring");
  }

  return missing;
}
