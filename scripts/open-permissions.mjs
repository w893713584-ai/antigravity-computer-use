#!/usr/bin/env node

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BrokerRpcClient } from "../src/broker-client.mjs";
import {
  BROKER_SOCKET_PATH,
  PROJECT_ROOT,
  RUNTIME_FINGERPRINT_FILES,
  canonicalizeRuntimePath,
  computeRuntimeFingerprint,
  detectBrokerHostContext,
  isMainModule,
  readPackageVersion,
} from "../src/constants.mjs";
import { DesktopHelperClient } from "../src/desktop-helper-client.mjs";
import {
  MACOS_PERMISSION_KINDS,
  MACOS_PERMISSION_SPECS,
  openMacOsPermissionSettings,
} from "../src/macos-permissions.mjs";
import { inspectCodesign } from "../src/native-distribution.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = PROJECT_ROOT || path.resolve(__dirname, "..");

export const DOCTOR_CODE_PRIORITY = Object.freeze([
  "HELPER_SIGNATURE_INVALID",
  "LEGACY_BROKER",
  "RUNTIME_DIR_MISMATCH",
  "BROKER_RESTART_REQUIRED",
  "SOURCE_INSTALL_DRIFT",
  "BROKER_OFFLINE",
  "UNKNOWN",
  "OK",
]);

const CLI_LABELS_ZH = Object.freeze({
  accessibility: "辅助功能 / 设备控制和数据访问 (Accessibility)",
  screenRecording: "录屏与系统录音 (Screen Recording)",
  inputMonitoring: "输入监控 (Input Monitoring)",
});

export function resolveDesktopHelperAppPath({
  homeDir = process.env.HOME || homedir(),
  repoRoot = defaultRepoRoot,
} = {}) {
  const installedApp = path.join(
    homeDir,
    ".gemini",
    "codex-style-computer-use",
    "native-runtime",
    "CUADesktopHelper.app"
  );
  const installedBin = path.join(installedApp, "Contents", "MacOS", "CUADesktopHelper");
  if (existsSync(installedBin)) {
    return installedApp;
  }
  const repoApp = path.join(repoRoot, "native-runtime", "CUADesktopHelper.app");
  return repoApp;
}

export async function probeOrRegisterHelperPermissions({
  helperAppPath = null,
  helperBinPath,
  register = true,
  execFileAsyncFn = null,
  desktopHelperClientFactory = null,
} = {}) {
  if (!helperBinPath || !existsSync(helperBinPath)) {
    throw new Error(`未找到 CUADesktopHelper 可执行文件: ${helperBinPath || "(empty)"}`);
  }
  const resolvedAppPath =
    helperAppPath ||
    (helperBinPath.endsWith(path.join("Contents", "MacOS", "CUADesktopHelper"))
      ? path.resolve(helperBinPath, "..", "..", "..")
      : null);

  // On macOS, probe/register via LaunchServices (`DesktopHelperClient`) so TCC evaluates
  // `CUADesktopHelper.app`'s own bundle identity rather than inheriting the calling shell/host.
  if (!execFileAsyncFn && process.platform === "darwin" && resolvedAppPath && existsSync(resolvedAppPath)) {
    const client =
      typeof desktopHelperClientFactory === "function"
        ? desktopHelperClientFactory({ appPath: resolvedAppPath, binPath: helperBinPath })
        : new DesktopHelperClient({
            appPath: resolvedAppPath,
            binPath: helperBinPath,
            autoRestart: false,
          });
    try {
      let diag = await client.start();
      if (diag?.available) {
        if (register && typeof client.requestPermission === "function") {
          try {
            await client.requestPermission("all");
          } catch {}
          diag = client.getDiagnostics();
        }
        const caps = diag?.capabilities || {};
        const accessibility = Boolean(caps.accessibilityTrusted);
        const screenRecording = Boolean(caps.screenRecordingPreflight);
        const inputMonitoring = Boolean(
          caps.inputMonitoringPreflight || caps.mouseTapActive || caps.keyTapActive
        );
        const statusMap = { accessibility, screenRecording, inputMonitoring };
        return {
          ok: true,
          registered: Boolean(register),
          viaLaunchServices: true,
          accessibility,
          screenRecording,
          inputMonitoring,
          missing: MACOS_PERMISSION_KINDS.filter((k) => !statusMap[k]),
        };
      }
    } catch {
      // Fall back to direct binary invocation if LaunchServices handshake fails
    } finally {
      await client.close().catch(() => {});
    }
  }

  const execFn = execFileAsyncFn || execFileAsync;
  const flag = register ? "--register-permissions" : "--check-permissions";
  const { stdout } = await execFn(helperBinPath, [flag], { timeout: 8000 });
  const parsed = JSON.parse(String(stdout || "").trim() || "{}");
  return {
    ok: Boolean(parsed?.ok),
    registered: Boolean(parsed?.registered),
    accessibility: Boolean(parsed?.accessibility),
    screenRecording: Boolean(parsed?.screenRecording),
    inputMonitoring: Boolean(parsed?.inputMonitoring),
    missing: Array.isArray(parsed?.missing)
      ? parsed.missing
      : MACOS_PERMISSION_KINDS.filter((k) => !parsed?.[k]),
  };
}

export async function runPermissionGuide({
  kind = "all",
  register = true,
  open = true,
  helperAppPath = resolveDesktopHelperAppPath(),
  execFileAsyncFn = null,
  openSettingsFn = openMacOsPermissionSettings,
  promptNextFn = null,
  isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  log = console.log,
  platform = process.platform,
  env = process.env,
  paseoInstalled = existsSync("/Applications/Paseo.app"),
} = {}) {
  if (platform !== "darwin") {
    log("[permissions] 当前系统不是 macOS，无需配置 TCC 权限。");
    return { ok: false, reason: "non_darwin", openedKinds: [] };
  }
  const normalizedKind = String(kind || "all").trim();
  if (normalizedKind !== "all" && !MACOS_PERMISSION_SPECS[normalizedKind]) {
    throw new Error(`不支持的权限类型: ${normalizedKind}`);
  }

  const helperBinPath = path.join(helperAppPath, "Contents", "MacOS", "CUADesktopHelper");
  const status = await probeOrRegisterHelperPermissions({
    helperAppPath,
    helperBinPath,
    register,
    execFileAsyncFn,
  });

  log("\n[macOS 权限检测结果]");
  log(`  Helper 路径: ${helperAppPath}`);
  for (const k of MACOS_PERMISSION_KINDS) {
    const ok = Boolean(status[k]);
    log(`  ${ok ? "✅" : "❌"} ${CLI_LABELS_ZH[k]}: ${ok ? "已授权" : "未授权"}`);
  }
  const hostCtx = detectBrokerHostContext(env);
  if (hostCtx.host === "paseo" || paseoInstalled) {
    log("\n[Paseo 独立运行权限提醒]");
    log("  • 仅打开 Paseo（未打开 Antigravity 桌面端）时，独立拉起的 Broker / JXA 桥继承 Paseo.app 的 macOS TCC 权限。");
    log("  • 请在「系统设置 → 隐私与安全性」的「辅助功能」与「录屏与系统录音」中同时勾选 Paseo.app（以及 Open Computer Use.app、CUADesktopHelper.app）。");
  }

  const targetKinds =
    normalizedKind === "all"
      ? MACOS_PERMISSION_KINDS.filter((k) => !status[k])
      : [normalizedKind];

  const openedKinds = [];
  if (open && targetKinds.length > 0) {
    const first = targetKinds[0];
    const firstRes = await openSettingsFn(first);
    if (firstRes?.ok) {
      openedKinds.push(first);
      log(`\n[已打开系统设置] ${CLI_LABELS_ZH[first]}`);
    } else {
      log(`\n[打开设置失败] ${CLI_LABELS_ZH[first]}: ${firstRes?.error || "unknown"}`);
    }

    const remaining = targetKinds.slice(1);
    if (remaining.length > 0) {
      if (isTty && typeof promptNextFn === "function") {
        for (const nextKind of remaining) {
          const shouldContinue = await promptNextFn(nextKind, CLI_LABELS_ZH[nextKind]);
          if (!shouldContinue) break;
          const res = await openSettingsFn(nextKind);
          if (res?.ok) {
            openedKinds.push(nextKind);
            log(`[已打开系统设置] ${CLI_LABELS_ZH[nextKind]}`);
          }
        }
      } else {
        log("\n[其余待开启权限页面]");
        for (const rem of remaining) {
          log(`  • ${CLI_LABELS_ZH[rem]} -> npm run permissions:guide -- --kind ${rem}`);
        }
      }
    }
  } else if (targetKinds.length === 0) {
    log("\n[完成] 三项系统权限均已生效！");
  }

  return {
    ok: true,
    helperAppPath,
    status,
    targetKinds,
    openedKinds,
  };
}

function redactToken(text, token) {
  let str = String(text ?? "");
  if (typeof token === "string" && token.length >= 4 && str.includes(token)) {
    str = str.split(token).join("[REDACTED]");
  }
  str = str
    .replace(/([?&]token=)[^&\s'"}\]]+/giu, "$1[REDACTED]")
    .replace(
      /(\b(?:uiToken|ui_token|sidecar[_-]?token|x-sidecar-token|token)\s*[:=]\s*["']?)[^\s&'",;}\]]+/giu,
      "$1[REDACTED]"
    )
    .replace(/(\bAuthorization\s*:\s*Bearer\s+)[^\s'",;}\]]+/giu, "$1[REDACTED]");
  return str;
}

function redactDiagnosticValue(val, token) {
  if (typeof val === "string") return redactToken(val, token);
  if (Array.isArray(val)) return val.map((item) => redactDiagnosticValue(item, token));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = redactDiagnosticValue(v, token);
    }
    return out;
  }
  return val;
}

function classifySafeRpcErrorCode(err) {
  const code = typeof err?.code === "string" ? err.code.trim() : "";
  if (code && /^[A-Z0-9_]{1,40}$/u.test(code)) {
    return code;
  }
  if (Number.isInteger(err?.rpcCode)) {
    return `RPC_${err.rpcCode}`;
  }
  return "RPC_ERROR";
}

function inspectRuntimeDirectory(dirPath) {
  const dir = canonicalizeRuntimePath(dirPath);
  if (!dir || !existsSync(dir)) {
    return { dir, exists: false, version: null, fingerprint: null, missingCoreFiles: [] };
  }
  const missingCoreFiles = RUNTIME_FINGERPRINT_FILES.filter(
    (relPath) => !existsSync(path.join(dir, relPath))
  );
  return {
    dir,
    exists: true,
    version: readPackageVersion(dir),
    fingerprint: computeRuntimeFingerprint(dir),
    missingCoreFiles,
  };
}

export async function runDoctor({
  homeDir = process.env.HOME || homedir(),
  repoRoot = defaultRepoRoot,
  installDir = path.join(homeDir, ".gemini", "codex-style-computer-use"),
  expectedRuntimeDir = null,
  socketPath = BROKER_SOCKET_PATH,
  platform = process.platform,
  helperAppPath = null,
  querySidecarInfoFn = null,
  inspectCodesignFn = inspectCodesign,
  log = console.log,
} = {}) {
  const issues = [];
  const sourceState = inspectRuntimeDirectory(repoRoot);
  const installState = inspectRuntimeDirectory(installDir);
  const resolvedExpectedRuntimeDir = expectedRuntimeDir
    ? canonicalizeRuntimePath(expectedRuntimeDir)
    : installState.exists
      ? installState.dir
      : sourceState.dir;

  if (
    installState.exists &&
    sourceState.dir &&
    installState.dir &&
    sourceState.dir !== installState.dir
  ) {
    if (
      installState.missingCoreFiles.length > 0 ||
      !existsSync(path.join(installState.dir, "package.json"))
    ) {
      issues.push({
        code: "SOURCE_INSTALL_DRIFT",
        message: `安装目录 (${installState.dir}) 缺少核心运行文件，与源码目录 (${sourceState.dir}) 不一致。`,
      });
    } else if (!sourceState.fingerprint || !installState.fingerprint) {
      issues.push({
        code: "UNKNOWN",
        message: "无法读取源码或安装目录核心文件以计算运行时指纹。",
      });
    } else if (sourceState.version !== installState.version) {
      issues.push({
        code: "SOURCE_INSTALL_DRIFT",
        message: `源码版本 (${sourceState.version || "unknown"}) 与安装目录版本 (${installState.version || "unknown"}) 不一致。`,
      });
    } else if (sourceState.fingerprint !== installState.fingerprint) {
      issues.push({
        code: "SOURCE_INSTALL_DRIFT",
        message: `源码与安装目录同版本 (${sourceState.version || "unknown"}) 但核心文件内容已漂移。`,
      });
    }
  }

  let rawInfo = null;
  let queryError = null;
  if (typeof querySidecarInfoFn === "function") {
    try {
      rawInfo = await querySidecarInfoFn({ socketPath });
    } catch (err) {
      queryError = err;
    }
  } else {
    const client = new BrokerRpcClient({
      socketPath,
      autoSpawn: false,
      enableFallback: false,
      previewScope: "doctor-probe",
    });
    try {
      rawInfo = await client.request("sidecar/info", {}, 2000);
    } catch (err) {
      queryError = err;
    } finally {
      await client.close().catch(() => {});
    }
  }

  const secretToken = typeof rawInfo?.uiToken === "string" ? rawInfo.uiToken : "";
  const brokerState = {
    online: false,
    socketPath,
    pid: null,
    bootId: null,
    runtimeDir: null,
    packageVersion: null,
    runtimeFingerprint: null,
    helperPath: null,
    helperConnected: false,
    legacy: false,
  };

  if (queryError) {
    const rawErrMsg = queryError instanceof Error ? queryError.message : String(queryError);
    const errSig = `${queryError?.code || ""} ${rawErrMsg}`;
    if (
      queryError?.code === "BROKER_UNAVAILABLE" ||
      queryError?.code === "ENOENT" ||
      queryError?.code === "ECONNREFUSED" ||
      queryError?.code === "ENOTSOCK" ||
      /ENOENT|ECONNREFUSED|ENOTSOCK|BROKER_UNAVAILABLE/iu.test(errSig)
    ) {
      issues.push({
        code: "BROKER_OFFLINE",
        message: `Broker 未运行 (${redactToken(socketPath, secretToken)})。`,
      });
    } else if (
      queryError?.rpcCode === -32601 ||
      /Unknown broker method|Method not found/iu.test(rawErrMsg)
    ) {
      brokerState.online = true;
      brokerState.legacy = true;
      issues.push({
        code: "LEGACY_BROKER",
        message: "运行中的 Broker 为旧版本（不支持 sidecar/info），需要重启 Broker。",
      });
    } else if (
      queryError?.code === "ETIMEDOUT" ||
      queryError?.code === "BROKER_RPC_TIMEOUT" ||
      /timed out|timeout/iu.test(rawErrMsg)
    ) {
      issues.push({
        code: "UNKNOWN",
        message: "探测 Broker sidecar/info 超时（可能正忙或无响应）。",
      });
    } else if (queryError?.code === "EACCES" || queryError?.code === "EPERM") {
      issues.push({
        code: "UNKNOWN",
        message: `访问 Broker socket 权限不足 (${queryError.code})。`,
      });
    } else {
      issues.push({
        code: "UNKNOWN",
        message: `探测 Broker sidecar/info 失败（代码: ${classifySafeRpcErrorCode(queryError)}）。`,
      });
    }
  } else if (!rawInfo || typeof rawInfo !== "object" || Array.isArray(rawInfo)) {
    issues.push({
      code: "UNKNOWN",
      message: "Broker 返回了无效的 sidecar/info 响应。",
    });
  } else {
    brokerState.online = true;
    brokerState.pid =
      Number.isInteger(rawInfo.brokerPid) && rawInfo.brokerPid > 0 ? rawInfo.brokerPid : null;
    brokerState.bootId = typeof rawInfo.brokerBootId === "string" ? rawInfo.brokerBootId : null;
    brokerState.helperPath =
      typeof rawInfo.helperPath === "string" && rawInfo.helperPath.trim()
        ? rawInfo.helperPath.trim()
        : null;
    brokerState.helperConnected = Boolean(rawInfo.helperConnected);

    const hasRuntimeDir = typeof rawInfo.runtimeDir === "string" && rawInfo.runtimeDir.trim().length > 0;
    const hasPkgVersion = Object.prototype.hasOwnProperty.call(rawInfo, "packageVersion");
    const hasFingerprint = Object.prototype.hasOwnProperty.call(rawInfo, "runtimeFingerprint");

    if (!hasRuntimeDir || !hasPkgVersion || !hasFingerprint) {
      brokerState.legacy = true;
      issues.push({
        code: "LEGACY_BROKER",
        message: "运行中的 Broker 缺少 runtimeDir / packageVersion / runtimeFingerprint 字段，需要重启 Broker。",
      });
    } else {
      const brokerRuntimeCanon = canonicalizeRuntimePath(rawInfo.runtimeDir);
      brokerState.runtimeDir = brokerRuntimeCanon;
      brokerState.packageVersion =
        typeof rawInfo.packageVersion === "string" ? rawInfo.packageVersion : null;
      brokerState.runtimeFingerprint =
        typeof rawInfo.runtimeFingerprint === "string" ? rawInfo.runtimeFingerprint : null;

      if (resolvedExpectedRuntimeDir && brokerRuntimeCanon !== resolvedExpectedRuntimeDir) {
        issues.push({
          code: "RUNTIME_DIR_MISMATCH",
          message: `运行中的 Broker 目录 (${brokerRuntimeCanon}) 与期望运行目录 (${resolvedExpectedRuntimeDir}) 不一致。`,
        });
      }

      const brokerDisk = inspectRuntimeDirectory(brokerRuntimeCanon);
      if (brokerState.runtimeFingerprint === null || brokerDisk.fingerprint === null) {
        issues.push({
          code: "UNKNOWN",
          message: `无法核对运行中 Broker (${brokerRuntimeCanon}) 的核心源码指纹。`,
        });
      } else if (
        brokerState.runtimeFingerprint !== brokerDisk.fingerprint ||
        brokerState.packageVersion !== brokerDisk.version
      ) {
        issues.push({
          code: "BROKER_RESTART_REQUIRED",
          message: `运行中 Broker 所在目录 (${brokerRuntimeCanon}) 的源码或版本在启动后已变更，需要重启 Broker。`,
        });
      }
    }
  }

  const targetHelperAppPath =
    helperAppPath ||
    brokerState.helperPath ||
    resolveDesktopHelperAppPath({ homeDir, repoRoot: sourceState.dir || repoRoot });

  let helperSignature;
  if (platform === "darwin") {
    const targetHelperBinPath = targetHelperAppPath
      ? path.join(targetHelperAppPath, "Contents", "MacOS", "CUADesktopHelper")
      : null;
    if (
      !targetHelperAppPath ||
      !existsSync(targetHelperAppPath) ||
      !targetHelperBinPath ||
      !existsSync(targetHelperBinPath)
    ) {
      helperSignature = {
        checked: true,
        appPath: targetHelperAppPath || null,
        valid: false,
        signingMode: "unknown",
        identifier: null,
        teamId: null,
        authorities: [],
        cdhash: null,
        error: "helper_bundle_missing",
      };
      issues.push({
        code: "HELPER_SIGNATURE_INVALID",
        message: `未找到 CUADesktopHelper.app (${targetHelperAppPath || "empty"})。`,
      });
    } else {
      const signInfo = await inspectCodesignFn(targetHelperAppPath);
      let signingMode = signInfo?.signingMode;
      if (!["adhoc", "local_cert", "developer_id", "unknown"].includes(signingMode)) {
        if (signInfo?.adhoc) {
          signingMode = "adhoc";
        } else if (signInfo?.teamId) {
          signingMode = "developer_id";
        } else if (Array.isArray(signInfo?.authorities) && signInfo.authorities.length > 0) {
          signingMode = "local_cert";
        } else {
          signingMode = "unknown";
        }
      }
      helperSignature = {
        checked: true,
        appPath: canonicalizeRuntimePath(targetHelperAppPath) || targetHelperAppPath,
        valid: Boolean(signInfo?.valid),
        signingMode,
        identifier: signInfo?.identifier || null,
        teamId: signInfo?.teamId || null,
        authorities: Array.isArray(signInfo?.authorities) ? [...signInfo.authorities] : [],
        cdhash: signInfo?.cdhash || null,
        error: signInfo?.valid
          ? null
          : redactToken(signInfo?.error || "codesign_verify_failed", secretToken),
      };
      if (!helperSignature.valid) {
        issues.push({
          code: "HELPER_SIGNATURE_INVALID",
          message: `CUADesktopHelper.app 签名校验失败 (${helperSignature.error})。`,
        });
      } else if (signingMode === "unknown") {
        issues.push({
          code: "UNKNOWN",
          message: "CUADesktopHelper.app 签名校验通过但签名类型无法识别 (unknown)。",
        });
      }
    }
  } else {
    helperSignature = {
      checked: false,
      appPath: targetHelperAppPath || null,
      valid: null,
      signingMode: "unknown",
      identifier: null,
      teamId: null,
      authorities: [],
      cdhash: null,
      error: "non_darwin",
    };
  }

  const sanitizedIssues = issues
    .map((issue) => ({
      code: DOCTOR_CODE_PRIORITY.includes(issue.code) ? issue.code : "UNKNOWN",
      message: redactToken(issue.message, secretToken),
    }))
    .sort((a, b) => DOCTOR_CODE_PRIORITY.indexOf(a.code) - DOCTOR_CODE_PRIORITY.indexOf(b.code));

  const codes =
    sanitizedIssues.length > 0
      ? Array.from(new Set(sanitizedIssues.map((item) => item.code)))
      : ["OK"];
  const status = codes[0];

  const safeSource = redactDiagnosticValue(sourceState, secretToken);
  const safeInstall = redactDiagnosticValue(installState, secretToken);
  const safeExpectedDir = redactDiagnosticValue(resolvedExpectedRuntimeDir, secretToken);
  const safeBroker = redactDiagnosticValue(brokerState, secretToken);
  const safeHelper = redactDiagnosticValue(helperSignature, secretToken);

  const fmtFp = (fp) => (typeof fp === "string" && fp ? fp.slice(0, 12) : "null");

  log("[doctor] 只读运行态与源码漂移体检（零启动、零注册、零弹窗）");
  log(`  总状态: ${status}`);
  log(
    `  源码目录: ${safeSource.dir || "(missing)"} · v${safeSource.version || "unknown"} · fp=${fmtFp(safeSource.fingerprint)}`
  );
  log(
    `  安装目录: ${safeInstall.exists ? `${safeInstall.dir} · v${safeInstall.version || "unknown"} · fp=${fmtFp(safeInstall.fingerprint)}` : `${safeInstall.dir || "(unset)"} (未安装)`}`
  );
  log(
    `  运行 Broker: ${safeBroker.online ? `在线 (pid=${safeBroker.pid ?? "unknown"}, dir=${safeBroker.runtimeDir || "unknown"}, v=${safeBroker.packageVersion || "unknown"}, fp=${fmtFp(safeBroker.runtimeFingerprint)}, helperConnected=${safeBroker.helperConnected})` : `离线 (${safeBroker.socketPath})`}`
  );
  log(
    `  Helper 签名: ${safeHelper.checked ? `${safeHelper.valid ? "有效" : "无效"} · mode=${safeHelper.signingMode} · ${safeHelper.appPath || "unknown"}` : "非 macOS 已跳过"}`
  );
  if (sanitizedIssues.length === 0) {
    log("  - [OK] 源码、安装副本、运行态 Broker 与 Helper 签名全部一致。");
  } else {
    for (const issue of sanitizedIssues) {
      log(`  - [${issue.code}] ${issue.message}`);
    }
  }

  return {
    ok: status === "OK",
    status,
    codes,
    issues: sanitizedIssues,
    source: safeSource,
    install: safeInstall,
    expectedRuntimeDir: safeExpectedDir,
    broker: safeBroker,
    helper: safeHelper,
  };
}

export function parseCliArgs(argv) {
  let kind = "all";
  let register = true;
  let open = true;
  let doctor = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--doctor") {
      doctor = true;
    } else if (arg === "--check-only") {
      register = false;
      open = false;
    } else if (arg === "--no-register") {
      register = false;
    } else if (arg === "--no-open") {
      open = false;
    } else if (arg === "--kind" && i + 1 < argv.length) {
      kind = argv[++i];
    }
  }
  return { kind, register, open, doctor };
}

if (isMainModule(import.meta.url)) {
  const { kind, register, open, doctor } = parseCliArgs(process.argv.slice(2));
  if (doctor) {
    runDoctor().catch((err) => {
      console.error(`[doctor] 失败（代码: ${classifySafeRpcErrorCode(err)}）`);
      process.exit(1);
    });
  } else {
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const promptNextFn = interactive
      ? async (_nextKind, label) => {
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          try {
            const answer = await rl.question(`\n勾选完成后按 Enter 跳转下一项「${label}」（输入 q 退出）: `);
            return answer.trim().toLowerCase() !== "q";
          } finally {
            rl.close();
          }
        }
      : null;

    runPermissionGuide({
      kind,
      register,
      open,
      isTty: interactive,
      promptNextFn,
    }).catch((err) => {
      console.error(`[permissions] 失败: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
  }
}
