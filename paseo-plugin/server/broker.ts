import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { buildPreviewScope, VALID_SCOPE_RE } from "../shared/link-parser";

export { buildPreviewScope };

const HOME = process.env.HOME || homedir();
const DEFAULT_SOCKET_PATH =
  process.env.AGY_CUA_BROKER_SOCK || path.join(HOME, ".config", "ocu", "agy-cua.sock");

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

export function resolveRuntimeDir(configuredDir = ""): string | null {
  const candidates = [
    configuredDir.trim(),
    path.join(HOME, ".gemini", "codex-style-computer-use"),
    ...getPluginCandidateParentDirs(),
  ].filter(Boolean);

  for (const dir of candidates) {
    const brokerEntry = path.join(dir, "src", "broker-sidecar.mjs");
    const mcpEntry = path.join(dir, "src", "mcp-server.mjs");
    if (existsSync(brokerEntry) && existsSync(mcpEntry)) {
      return dir;
    }
  }
  return null;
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
      finish(new Error(`Broker RPC ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    sock.once("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    sock.once("close", () => finish(new Error("Broker socket closed")));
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
        const msg = JSON.parse(line) as { result?: T; error?: { message?: string } };
        if (msg.error) {
          finish(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          finish(null, msg.result as T);
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 2500,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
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
  try {
    const res = await fetchWithTimeout(`http://127.0.0.1:${webPort}${urlPath}`, {
      ...init,
      headers: {
        ...(init?.headers || {}),
        ...(uiToken ? { "X-Sidecar-Token": uiToken } : {}),
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function getBrokerStatusSnapshot(options: {
  agentId?: string;
  configuredRuntimeDir?: string;
}) {
  const platform = process.platform;
  const supported = platform === "darwin";
  const runtimeDir = resolveRuntimeDir(options.configuredRuntimeDir || "");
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
      error: "Background Computer Use requires macOS 14 or later on the daemon host.",
    };
  }

  try {
    const info = await queryBrokerRpc<{
      webPort?: number;
      uiToken?: string;
      previewScope?: string;
    }>("sidecar/info", previewScope ? { previewScope } : {}, 2000);
    const webPort = Number(info?.webPort || 0);
    const uiToken = String(info?.uiToken || "");
    const returnedScope = typeof info?.previewScope === "string" ? info.previewScope : "";

    let scopeError: string | null = null;
    if (!previewScope) {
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
      webPort > 0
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
      error: scopeError,
    };
  } catch {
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

  const runtimeDir = resolveRuntimeDir(options.configuredRuntimeDir || "");
  if (!runtimeDir) {
    return {
      ok: false,
      liveViewUrl: null,
      message: "Runtime directory not found. Configure Runtime Directory in plugin settings.",
    };
  }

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
    const res = await fetchWithTimeout(`http://127.0.0.1:${webPort}/api/settings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(uiToken ? { "X-Sidecar-Token": uiToken } : {}),
      },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as { paused?: boolean; error?: string };
    if (!res.ok) {
      return {
        ok: false,
        paused: Boolean(json.paused),
        message: json.error || `Failed with HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      paused: Boolean(json.paused),
      message: json.paused ? "Paused background AI control." : "Resumed background AI control.",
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
