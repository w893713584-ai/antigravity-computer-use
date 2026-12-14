import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { buildPreviewScope, VALID_SCOPE_RE } from "../shared/link-parser";

export { buildPreviewScope };

const HOME = process.env.HOME || homedir();
const DEFAULT_SOCKET_PATH =
  process.env.AGY_CUA_BROKER_SOCK || path.join(HOME, ".config", "ocu", "agy-cua.sock");

const RUNTIME_FINGERPRINT_FILES = [
  "src/broker-sidecar.mjs",
  "src/action-executor.mjs",
  "src/act-executor.mjs",
  "src/state-verifier.mjs",
  "src/action-metrics.mjs",
  "src/constants.mjs",
  "src/sidecar-web-adapter.mjs",
  "src/ui/index.html",
] as const;

export type RuntimeDriftCode =
  | "OK"
  | "SOURCE_INSTALL_DRIFT"
  | "RUNTIME_DIR_MISMATCH"
  | "BROKER_RESTART_REQUIRED"
  | "LEGACY_BROKER"
  | "BROKER_OFFLINE"
  | "HELPER_SIGNATURE_INVALID"
  | "UNKNOWN";

export interface RuntimeDriftInfo {
  code: RuntimeDriftCode;
  message: string | null;
}

const EXPECTED_IDENTITY_TTL_MS = 30_000;
interface CachedRuntimeIdentity {
  measuredAt: number;
  bootId: string | undefined;
  metadata: string;
  dir: string;
  version: string | null;
  fingerprint: string | null;
}

let cachedExpectedIdentity: CachedRuntimeIdentity | null = null;

export function invalidateExpectedRuntimeIdentityCache(): void {
  cachedExpectedIdentity = null;
}

function getExpectedRuntimeIdentity(runtimeDir: string | null, bootId?: string): CachedRuntimeIdentity | null {
  const canon = canonicalizeDir(runtimeDir);
  if (!canon) return null;
  // stat is cheap compared with hashing the whole runtime on every status poll.
  // Keep a TTL even on filesystems that can retain stale/coarse timestamps.
  const now = Date.now();
  const metadata = ["package.json", ...RUNTIME_FINGERPRINT_FILES].map((file) => {
    try {
      const s = statSync(path.join(canon, file));
      return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":");
    } catch {
      return "missing";
    }
  }).join("|");
  if (
    cachedExpectedIdentity?.dir === canon &&
    cachedExpectedIdentity.bootId === bootId &&
    cachedExpectedIdentity.metadata === metadata &&
    now >= cachedExpectedIdentity.measuredAt &&
    now - cachedExpectedIdentity.measuredAt < EXPECTED_IDENTITY_TTL_MS
  ) {
    return cachedExpectedIdentity;
  }
  const next: CachedRuntimeIdentity = {
    metadata,
    measuredAt: now,
    bootId,
    dir: canon,
    version: readPackageVersion(canon),
    fingerprint: computeRuntimeFingerprint(canon),
  };
  cachedExpectedIdentity = next;
  return next;
}

function canonicalizeDir(dirPath: string | null | undefined): string | null {
  if (typeof dirPath !== "string" || !dirPath.trim()) return null;
  const trimmed = dirPath.trim();
  try {
    return realpathSync(trimmed);
  } catch {
    return path.resolve(trimmed);
  }
}

function readPackageVersion(runtimeDir: string | null): string | null {
  const base = canonicalizeDir(runtimeDir);
  if (!base) return null;
  try {
    const parsed = JSON.parse(readFileSync(path.join(base, "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof parsed?.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : null;
  } catch {
    return null;
  }
}

export function computeRuntimeFingerprint(runtimeDir: string | null): string | null {
  const base = canonicalizeDir(runtimeDir);
  if (!base) return null;
  try {
    const hash = crypto.createHash("sha256");
    for (const relPath of RUNTIME_FINGERPRINT_FILES) {
      const content = readFileSync(path.join(base, relPath));
      hash.update(relPath);
      hash.update("\0");
      hash.update(String(content.length));
      hash.update("\0");
      hash.update(content);
      hash.update("\0");
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
}

function redactSecret(text: string, secret: string): string {
  if (secret.length >= 4 && text.includes(secret)) {
    return text.split(secret).join("[REDACTED]");
  }
  return text;
}

const PERMISSION_URLS = {
  accessibility:
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screenRecording:
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  inputMonitoring:
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent",
} as const;

export type PermissionKind = keyof typeof PERMISSION_URLS;

export function resolveStableNodeExecPath(): string {
  const candidates = [
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    process.execPath,
  ];
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    try {
      const real = realpathSync(candidate);
      if (real.includes("node") || path.basename(candidate) === "node") {
        return candidate;
      }
    } catch {
      return candidate;
    }
  }
  return "node";
}

function getPluginCandidateParentDirs(): string[] {
  const dirs: string[] = [];
  if (typeof __dirname === "string" && __dirname) {
    dirs.push(
      path.resolve(__dirname, ".."),
      path.resolve(__dirname, "..", ".."),
    );
  }
  try {
    const cwd = process.cwd();
    if (cwd) {
      dirs.push(cwd, path.resolve(cwd, ".."));
    }
  } catch {}
  return dirs;
}

function hasRuntimeEntryFiles(dir: string): boolean {
  if (!dir) return false;
  const brokerEntry = path.join(dir, "src", "broker-sidecar.mjs");
  const mcpEntry = path.join(dir, "src", "mcp-server.mjs");
  try {
    return statSync(brokerEntry).isFile() && statSync(mcpEntry).isFile();
  } catch {
    return false;
  }
}

function normalizeRuntimeDir(configuredDir: string): string {
  const dir = configuredDir.trim();
  if (!dir) return "";
  return dir.startsWith("~/") ? path.join(process.env.HOME || homedir(), dir.slice(2)) : path.resolve(dir);
}

export function resolveRuntimeDir(configuredDir = ""): string | null {
  const explicit = normalizeRuntimeDir(configuredDir);
  if (explicit) return hasRuntimeEntryFiles(explicit) ? explicit : null;
  const currentHome = process.env.HOME || homedir();
  const candidates = [
    path.join(currentHome, ".gemini", "codex-style-computer-use"),
    ...getPluginCandidateParentDirs(),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (hasRuntimeEntryFiles(dir)) {
      return dir;
    }
  }
  return null;
}

interface ResolvedRuntimeDirDetails {
  configuredDir: string;
  configuredCanon: string | null;
  configuredInvalid: boolean;
  resolvedDir: string | null;
}

function resolveRuntimeDirDetails(configuredDir = ""): ResolvedRuntimeDirDetails {
  const explicit = normalizeRuntimeDir(configuredDir);
  const resolvedDir = resolveRuntimeDir(explicit);
  return {
    configuredDir: explicit,
    configuredCanon: explicit ? canonicalizeDir(explicit) : null,
    configuredInvalid: Boolean(explicit && !resolvedDir),
    resolvedDir,
  };
}

function isDefiniteBrokerOfflineError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTSOCK") {
    return true;
  }
  if (code !== undefined) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /^(?:ENOENT|ECONNREFUSED|ENOTSOCK)\b/u.test(msg.trim()) ||
    /connect\s+(?:ENOENT|ECONNREFUSED)\b/u.test(msg)
  );
}

interface SidecarInfoPayload {
  webPort?: number;
  uiToken?: string;
  previewScope?: string;
  brokerPid?: number;
  brokerBootId?: string;
  runtimeDir?: string | null;
  packageVersion?: string | null;
  runtimeFingerprint?: string | null;
  helperPath?: string | null;
  helperConnected?: boolean;
}

function evaluateBrokerDrift(params: {
  runtimeDetails: ResolvedRuntimeDirDetails;
  info?: SidecarInfoPayload | null;
  rpcError?: unknown;
  uiToken?: string;
}): RuntimeDriftInfo {
  const token = String(params.uiToken || "");
  const clean = (msg: string): string => redactSecret(msg, token);

  if (params.rpcError) {
    const rpcCode = (params.rpcError as { rpcCode?: unknown })?.rpcCode;
    const errCode = (params.rpcError as { code?: unknown })?.code;
    const errText =
      params.rpcError instanceof Error ? params.rpcError.message : String(params.rpcError);
    if (rpcCode === -32601 || /Unknown broker method|Method not found/iu.test(errText)) {
      return {
        code: "LEGACY_BROKER",
        message: clean("Running broker is an older build; restart the broker to upgrade."),
      };
    }
    if (isDefiniteBrokerOfflineError(params.rpcError)) {
      return {
        code: "BROKER_OFFLINE",
        message: "Local Computer Use broker is offline.",
      };
    }
    if (errCode === "BROKER_RPC_TIMEOUT") {
      return {
        code: "UNKNOWN",
        message: "Local Computer Use broker probe timed out; it may be busy or unresponsive.",
      };
    }
    return {
      code: "UNKNOWN",
      message: "Unable to verify local Computer Use broker status.",
    };
  }

  const info = params.info;
  if (!info || typeof info !== "object") {
    return {
      code: "UNKNOWN",
      message: "Unable to read broker runtime identity.",
    };
  }

  const hasRuntimeDir = typeof info.runtimeDir === "string" && info.runtimeDir.trim().length > 0;
  const hasPkgVer = Object.prototype.hasOwnProperty.call(info, "packageVersion");
  const hasFingerprint = Object.prototype.hasOwnProperty.call(info, "runtimeFingerprint");
  if (!hasRuntimeDir || !hasPkgVer || !hasFingerprint) {
    return {
      code: "LEGACY_BROKER",
      message: "Running broker lacks runtime identity; restart the broker to upgrade.",
    };
  }

  const brokerCanon = canonicalizeDir(info.runtimeDir);
  const { configuredDir, configuredCanon, configuredInvalid, resolvedDir } = params.runtimeDetails;
  if (configuredInvalid) {
    if (configuredCanon && brokerCanon && configuredCanon !== brokerCanon) {
      return {
        code: "RUNTIME_DIR_MISMATCH",
        message: clean(
          `Configured runtimeDir (${configuredCanon}) is missing required runtime files; broker is running from (${brokerCanon}).`,
        ),
      };
    }
    return {
      code: "UNKNOWN",
      message: clean(
        `Configured runtimeDir (${configuredCanon || configuredDir}) is missing required runtime files.`,
      ),
    };
  }

  const expectedCanon = canonicalizeDir(resolvedDir);
  if (expectedCanon && brokerCanon && expectedCanon !== brokerCanon) {
    return {
      code: "RUNTIME_DIR_MISMATCH",
      message: clean(
        `Broker runtimeDir (${brokerCanon}) differs from expected (${expectedCanon}); restart the broker.`,
      ),
    };
  }

  const targetDir = expectedCanon || brokerCanon;
  const expectedIdentity = getExpectedRuntimeIdentity(targetDir, info.brokerBootId);
  if (
    typeof info.runtimeFingerprint !== "string" ||
    !info.runtimeFingerprint ||
    !expectedIdentity ||
    expectedIdentity.fingerprint === null
  ) {
    return {
      code: "UNKNOWN",
      message: "Unable to verify broker runtime fingerprint against expected runtime identity.",
    };
  }
  if (
    info.runtimeFingerprint !== expectedIdentity.fingerprint ||
    (info.packageVersion ?? null) !== expectedIdentity.version
  ) {
    return {
      code: "BROKER_RESTART_REQUIRED",
      message: "Runtime files or version differ from running broker; restart the broker.",
    };
  }

  return { code: "OK", message: null };
}

export function buildLiveViewUrl(
  webPort: number,
  uiToken: string,
  previewScope: string | null,
): string | null {
  const token = String(uiToken || "").trim();
  const scope = typeof previewScope === "string" ? previewScope : "";
  if (
    !Number.isInteger(webPort) ||
    webPort < 1 ||
    webPort > 65535 ||
    !token ||
    !scope ||
    scope === "default" ||
    !VALID_SCOPE_RE.test(scope)
  ) {
    return null;
  }
  const params = new URLSearchParams();
  params.set("token", token);
  params.set("scope", scope);
  return `http://127.0.0.1:${webPort}/?${params.toString()}`;
}

export async function queryBrokerRpc<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 2500,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let buf = "";
    const sock = net.createConnection(DEFAULT_SOCKET_PATH);
    sock.setEncoding("utf8");

    const finish = (err: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {}
      if (err) reject(err);
      else resolve(value as T);
    };

    const timer = setTimeout(() => {
      const timeoutErr = new Error(
        `Broker RPC ${method} timed out after ${timeoutMs}ms`,
      ) as Error & { code?: string };
      timeoutErr.code = "BROKER_RPC_TIMEOUT";
      finish(timeoutErr);
    }, timeoutMs);
    timer.unref?.();

    sock.once("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    sock.once("close", () => {
      const closeErr = new Error("Broker socket closed") as Error & { code?: string };
      closeErr.code = "BROKER_SOCKET_CLOSED";
      finish(closeErr);
    });
    sock.once("connect", () => {
      try {
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl).trim();
      if (!line) return;
      try {
        const msg = JSON.parse(line) as {
          result?: T;
          error?: { code?: number; message?: string };
        };
        if (msg.error) {
          const rpcErr = new Error(msg.error.message || JSON.stringify(msg.error)) as Error & {
            code?: string;
            rpcCode?: number;
          };
          rpcErr.code = "BROKER_RPC_ERROR";
          if (typeof msg.error.code === "number") {
            rpcErr.rpcCode = msg.error.code;
          }
          finish(rpcErr);
        } else {
          finish(null, msg.result as T);
        }
      } catch (err) {
        const parseErr = (err instanceof Error ? err : new Error(String(err))) as Error & {
          code?: string;
        };
        parseErr.code = "BROKER_BAD_RESPONSE";
        finish(parseErr);
      }
    });
  });
}

async function fetchBrokerResponse<T>(
  webPort: number,
  uiToken: string,
  urlPath: string,
  init?: RequestInit,
  timeoutMs = 2500,
): Promise<{ ok: boolean; status: number; json: T | null } | null> {
  const controller = new AbortController();
  const deadline = performance.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Broker response timed out."));
    }, timeoutMs);
  });
  try {
    const request = fetch(`http://127.0.0.1:${webPort}${urlPath}`, {
      ...init,
      headers: {
        ...(init?.headers || {}),
        ...(uiToken ? { "X-Sidecar-Token": uiToken } : {}),
      },
      redirect: "error",
      signal: controller.signal,
    });
    // One deadline for headers and the body, even if the reader ignores abort.
    const res = await Promise.race([request, timeout]);
    const json = await Promise.race([res.json().catch(() => null), timeout]);
    // Synchronous JSON parsing can finish before an overdue timer gets to run.
    if (performance.now() >= deadline) return null;
    return { ok: res.ok, status: res.status, json: json as T | null };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBrokerJson<T>(
  webPort: number,
  uiToken: string,
  urlPath: string,
  init?: RequestInit,
): Promise<T | null> {
  const res = await fetchBrokerResponse<T>(webPort, uiToken, urlPath, init);
  return res?.ok ? res.json : null;
}

export async function getBrokerStatusSnapshot(options: {
  agentId?: string;
  configuredRuntimeDir?: string;
}) {
  const platform = process.platform;
  const supported = platform === "darwin";
  const runtimeDetails = resolveRuntimeDirDetails(options.configuredRuntimeDir || "");
  const runtimeDir = runtimeDetails.resolvedDir;
  const previewScope = buildPreviewScope(options.agentId);
  const emptyPermissions = {
    accessibility: null,
    screenRecording: null,
    helperAccessibility: null,
    helperScreenRecording: null,
    helperInputMonitoring: null,
    hostAppName: null,
  };

  if (!supported) {
    return {
      platform,
      supported: false,
      runtimeDir,
      runtimeFound: Boolean(runtimeDir),
      brokerRunning: false,
      webPort: null,
      liveViewUrl: null,
      previewScope,
      activeApp: null,
      windowTitle: null,
      paused: false,
      pauseEpoch: 0,
      takeoverMode: "unsupported",
      permissions: emptyPermissions,
      drift: { code: "UNKNOWN" as const, message: null },
      error: "Background Computer Use requires macOS 14 or later on the daemon host.",
    };
  }

  try {
    const info = await queryBrokerRpc<SidecarInfoPayload>(
      "sidecar/info",
      previewScope ? { previewScope } : {},
      2000,
    );
    const webPort = Number(info?.webPort || 0);
    const uiToken = String(info?.uiToken || "");
    const returnedScope = typeof info?.previewScope === "string" ? info.previewScope : "";
    const drift = evaluateBrokerDrift({
      runtimeDetails,
      info,
      uiToken,
    });

    let scopeError: string | null = null;
    if (runtimeDetails.configuredInvalid) {
      scopeError = "Configured runtime directory is missing required runtime files.";
    } else if (!previewScope) {
      scopeError = "Missing or invalid Paseo agent session scope; isolated live preview is disabled.";
    } else if (returnedScope !== previewScope) {
      scopeError = returnedScope
        ? "Broker returned a mismatched preview scope for this agent session."
        : "Running broker did not confirm scoped preview (restart the broker to upgrade).";
    }

    const [stateJson, permJson] = await Promise.all([
      webPort > 0 && previewScope && !scopeError
        ? fetchBrokerJson<Record<string, unknown>>(
            webPort,
            uiToken,
            `/api/state?scope=${encodeURIComponent(previewScope)}`,
          )
        : Promise.resolve(null),
      webPort > 0 && !runtimeDetails.configuredInvalid
        ? fetchBrokerJson<Record<string, unknown>>(webPort, uiToken, "/api/permissions")
        : Promise.resolve(null),
    ]);

    if (!scopeError && previewScope) {
      if (!(webPort > 0) || !uiToken.trim()) {
        scopeError = "Broker web endpoint or UI token is unavailable.";
      } else if (!stateJson || stateJson.scopeId !== previewScope) {
        scopeError = "Broker scoped state verification failed (scopeId mismatch).";
      }
    }

    const liveViewUrl = !scopeError && previewScope
      ? buildLiveViewUrl(webPort, uiToken, previewScope)
      : null;
    const effectiveScope = !scopeError ? previewScope : null;

    const comps = (permJson?.components || stateJson?.permissionComponents || {}) as Record<
      string,
      Record<string, unknown>
    >;
    const jxa = (comps.jxa || {}) as Record<string, unknown>;
    const helper = (comps.desktopHelper || {}) as Record<string, unknown>;
    const helperPreflight = (helper.preflight || {}) as Record<string, unknown>;

    return {
      platform,
      supported: true,
      runtimeDir,
      runtimeFound: Boolean(runtimeDir),
      brokerRunning: true,
      webPort: webPort > 0 ? webPort : null,
      liveViewUrl,
      previewScope: effectiveScope,
      activeApp:
        !scopeError && typeof stateJson?.activeApp === "string" ? stateJson.activeApp : null,
      windowTitle:
        !scopeError && typeof stateJson?.windowTitle === "string" ? stateJson.windowTitle : null,
      paused: !scopeError ? Boolean(stateJson?.paused) : false,
      pauseEpoch: !scopeError ? Number(stateJson?.pauseEpoch || 0) : 0,
      takeoverMode: String(permJson?.takeoverMode || stateJson?.takeoverMode || "baseline"),
      permissions: {
        accessibility:
          typeof permJson?.accessibility === "boolean" ? permJson.accessibility : null,
        screenRecording:
          typeof permJson?.screenRecording === "boolean" ? permJson.screenRecording : null,
        helperAccessibility:
          typeof helperPreflight.accessibility === "boolean"
            ? helperPreflight.accessibility
            : null,
        helperScreenRecording:
          typeof helperPreflight.screenRecording === "boolean"
            ? helperPreflight.screenRecording
            : null,
        helperInputMonitoring:
          typeof helperPreflight.inputMonitoring === "boolean"
            ? helperPreflight.inputMonitoring
            : null,
        hostAppName: typeof jxa.hostAppName === "string" ? jxa.hostAppName : null,
      },
      drift,
      error: scopeError,
    };
  } catch (err) {
    const drift = evaluateBrokerDrift({
      runtimeDetails,
      rpcError: err,
    });
    return {
      platform,
      supported: true,
      runtimeDir,
      runtimeFound: Boolean(runtimeDir),
      brokerRunning: false,
      webPort: null,
      liveViewUrl: null,
      previewScope,
      activeApp: null,
      windowTitle: null,
      paused: false,
      pauseEpoch: 0,
      takeoverMode: "stopped",
      permissions: emptyPermissions,
      drift,
      error: !runtimeDir
        ? "Could not locate codex-style-computer-use runtime directory. Set Runtime Directory in plugin settings."
        : !previewScope
          ? "Missing or invalid Paseo agent session scope; isolated live preview is unavailable."
          : null,
    };
  }
}

export async function startBrokerIfNeeded(options: {
  agentId?: string;
  configuredRuntimeDir?: string;
}) {
  if (process.platform !== "darwin") {
    return {
      ok: false,
      liveViewUrl: null,
      message: "Background Computer Use requires macOS 14 or later.",
    };
  }

  const previewScope = buildPreviewScope(options.agentId);
  if (!previewScope) {
    return {
      ok: false,
      liveViewUrl: null,
      message: "Missing or invalid Paseo agent session scope; cannot start isolated preview.",
    };
  }

  const runtimeDetails = resolveRuntimeDirDetails(options.configuredRuntimeDir || "");
  if (runtimeDetails.configuredInvalid) {
    return {
      ok: false,
      liveViewUrl: null,
      message: `Configured runtime directory (${runtimeDetails.configuredCanon || runtimeDetails.configuredDir}) is missing required runtime files.`,
    };
  }
  const existing = await getBrokerStatusSnapshot(options);
  if (existing.brokerRunning) {
    if (existing.liveViewUrl) {
      return {
        ok: true,
        liveViewUrl: existing.liveViewUrl,
        message: "Broker is already running.",
      };
    }
    return {
      ok: false,
      liveViewUrl: null,
      message:
        existing.error || "Broker is already running, but scoped live preview verification failed.",
    };
  }
  if (existing.drift.code !== "BROKER_OFFLINE") {
    return {
      ok: false,
      liveViewUrl: null,
      message:
        existing.drift.message ||
        existing.error ||
        "Broker probe did not confirm offline status; refusing to start a duplicate broker.",
    };
  }

  const runtimeDir = runtimeDetails.resolvedDir;
  if (!runtimeDir) {
    return {
      ok: false,
      liveViewUrl: null,
      message: "Runtime directory not found. Configure Runtime Directory in plugin settings.",
    };
  }

  invalidateExpectedRuntimeIdentityCache();

  const brokerScript = path.join(runtimeDir, "src", "broker-sidecar.mjs");
  const nodeBin = resolveStableNodeExecPath();
  const child = spawn(nodeBin, [brokerScript], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env },
  });
  child.on("error", () => {});
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    const snap = await getBrokerStatusSnapshot(options);
    if (snap.brokerRunning) {
      if (snap.liveViewUrl) {
        return {
          ok: true,
          liveViewUrl: snap.liveViewUrl,
          message: "Started local Computer Use broker.",
        };
      }
      if (snap.error) {
        return {
          ok: false,
          liveViewUrl: null,
          message: snap.error,
        };
      }
    }
  }

  return {
    ok: false,
    liveViewUrl: null,
    message: "Timed out waiting for local Computer Use broker to listen.",
  };
}

export async function toggleBrokerPause(paused: boolean, expectedPauseEpoch?: number) {
  try {
    const info = await queryBrokerRpc<{ webPort?: number; uiToken?: string }>(
      "sidecar/info",
      {},
      2000,
    );
    const webPort = Number(info?.webPort || 0);
    const uiToken = String(info?.uiToken || "");
    if (!(webPort > 0)) {
      return { ok: false, paused, message: "Broker web endpoint is unavailable." };
    }
    const body = paused
      ? { paused: true }
      : { paused: false, expectedPauseEpoch: expectedPauseEpoch ?? 0 };
    const res = await fetchBrokerResponse<{
      paused?: unknown;
      state?: { paused?: unknown };
      error?: unknown;
    }>(webPort, uiToken, "/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = res?.json;
    if (res && !res.ok) {
      const observed = typeof json?.paused === "boolean" ? json.paused : json?.state?.paused;
      return {
        ok: false,
        paused: typeof observed === "boolean" ? observed : !paused,
        message: typeof json?.error === "string" && json.error
          ? json.error
          : `Failed with HTTP ${res.status}`,
      };
    }
    if (typeof json?.paused !== "boolean" || json.paused !== paused) {
      // The POST may already have taken effect. Read once; never replay it or
      // treat a later observation as acknowledgement of this particular write.
      const state = await fetchBrokerJson<{ paused?: unknown }>(webPort, uiToken, "/api/state");
      const observed = state?.paused;
      return {
        ok: false,
        paused: typeof observed === "boolean" ? observed : !paused,
        message: typeof observed === "boolean"
          ? `Pause change was not confirmed. Broker now reports ${observed ? "paused" : "running"}.`
          : "Pause change was not confirmed. Current broker state is unknown. Refresh status.",
      };
    }
    return {
      ok: true,
      paused,
      message: paused ? "Paused background AI control." : "Resumed background AI control.",
    };
  } catch (err) {
    return {
      ok: false,
      paused,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function openPermissionPane(kind: PermissionKind) {
  if (process.platform !== "darwin") {
    return { ok: false, message: "macOS Privacy & Security settings are only available on macOS." };
  }
  const url = PERMISSION_URLS[kind];
  try {
    await execCommand("/usr/bin/open", [url], { timeout: 5000 });
    return { ok: true, message: `Opened macOS System Settings (${kind}).` };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : `Failed to open System Settings (${kind}).`,
    };
  }
}
