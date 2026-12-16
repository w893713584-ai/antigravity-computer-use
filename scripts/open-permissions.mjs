#!/usr/bin/env node

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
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
  classifyHelperCapabilities,
  isValidMacOsBundleId,
  MACOS_PERMISSION_KINDS,
  MACOS_PERMISSION_SPECS,
  openMacOsPermissionSettings,
  resetMacOsPermissionEntry,
  revealPathInFinder,
} from "../src/macos-permissions.mjs";
import { inspectCodesign, inspectInfoPlist } from "../src/native-distribution.mjs";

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

function resolveSigningMode(signInfo) {
  if (["adhoc", "local_cert", "developer_id", "unknown"].includes(signInfo?.signingMode)) {
    return signInfo.signingMode;
  }
  if (signInfo?.adhoc) return "adhoc";
  if (signInfo?.teamId) return "developer_id";
  if (Array.isArray(signInfo?.authorities) && signInfo.authorities.length > 0) return "local_cert";
  return "unknown";
}

function buildUnreliableProbeResult({
  probeError,
  bundleId = null,
  viaLaunchServices = true,
  registerStatus = "skipped",
  registerError = null,
}) {
  return {
    ok: false,
    reliable: false,
    viaLaunchServices,
    registered: false,
    registerStatus,
    registerError,
    bundleId,
    probeError: probeError || "helper_unavailable",
    accessibility: null,
    screenRecording: null,
    inputMonitoring: null,
    capabilities: null,
    activeCapabilities: null,
    missing: [],
    unknownKinds: [...MACOS_PERMISSION_KINDS],
  };
}

export async function probeOrRegisterHelperPermissions({
  helperAppPath = null,
  helperBinPath,
  register = true,
  requestKind = "all",
  execFileAsyncFn = null,
  desktopHelperClientFactory = null,
  platform = process.platform,
} = {}) {
  const normalizedRequestKind = String(requestKind || "all").trim();
  if (normalizedRequestKind !== "all" && !MACOS_PERMISSION_SPECS[normalizedRequestKind]) {
    throw new Error(`不支持的权限类型: ${normalizedRequestKind}`);
  }
  if (!helperBinPath || !existsSync(helperBinPath)) {
    throw new Error(`未找到 CUADesktopHelper 可执行文件: ${helperBinPath || "(empty)"}`);
  }
  const resolvedAppPath =
    helperAppPath ||
    (helperBinPath.endsWith(path.join("Contents", "MacOS", "CUADesktopHelper"))
      ? path.resolve(helperBinPath, "..", "..", "..")
      : null);

  if (typeof execFileAsyncFn === "function") {
    const flag = register ? "--register-permissions" : "--check-permissions";
    const { stdout } = await execFileAsyncFn(helperBinPath, [flag], { timeout: 8000 });
    const parsed = JSON.parse(String(stdout || "").trim() || "{}");
    const reliable = parsed?.reliable !== false;
    const toVal = (k) => (reliable ? Boolean(parsed?.[k]) : parsed?.[k] ?? null);
    const accessibility = toVal("accessibility");
    const screenRecording = toVal("screenRecording");
    const inputMonitoring = toVal("inputMonitoring");
    const statusMap = { accessibility, screenRecording, inputMonitoring };
    return {
      ok: Boolean(parsed?.ok) && reliable,
      reliable,
      viaLaunchServices: false,
      registered: reliable && Boolean(parsed?.registered ?? register),
      registerStatus: parsed?.registerStatus || (register ? "ok" : "skipped"),
      registerError: parsed?.registerError || null,
      bundleId: parsed?.bundleId || null,
      probeError: parsed?.probeError || null,
      accessibility,
      screenRecording,
      inputMonitoring,
      capabilities: parsed?.capabilities || null,
      activeCapabilities: parsed?.activeCapabilities || null,
      missing: reliable
        ? Array.isArray(parsed?.missing)
          ? parsed.missing
          : MACOS_PERMISSION_KINDS.filter((k) => !statusMap[k])
        : [],
      unknownKinds: reliable
        ? []
        : Array.isArray(parsed?.unknownKinds)
          ? parsed.unknownKinds
          : [...MACOS_PERMISSION_KINDS],
    };
  }

  if (platform !== "darwin") {
    return buildUnreliableProbeResult({ probeError: "non_darwin", viaLaunchServices: false });
  }

  // On macOS, probe/register ONLY via LaunchServices (`DesktopHelperClient`) so TCC evaluates
  // `CUADesktopHelper.app`'s own bundle identity; never fall back to direct binary execution.
  if (!resolvedAppPath || !existsSync(resolvedAppPath)) {
    return buildUnreliableProbeResult({ probeError: "helper_app_bundle_missing" });
  }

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
    if (!diag?.available) {
      return buildUnreliableProbeResult({
        probeError: diag?.reason || "helper_unavailable",
        bundleId: diag?.bundleId || null,
      });
    }

    let registerStatus = "skipped";
    let registerError = null;
    if (register && typeof client.requestPermission === "function") {
      try {
        await client.requestPermission(normalizedRequestKind);
        registerStatus = "ok";
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        registerStatus = /timeout|timed out/iu.test(msg) ? "timeout" : "failed";
        registerError = msg;
      }
      diag = typeof client.getDiagnostics === "function" ? client.getDiagnostics() : diag;
      if (!diag?.available) {
        return buildUnreliableProbeResult({
          probeError: diag?.reason || registerError || "helper_unavailable",
          bundleId: diag?.bundleId || null,
          registerStatus,
          registerError,
        });
      }
    }

    const caps = diag?.capabilities || {};
    const classified = classifyHelperCapabilities(caps);
    const accessibility = Boolean(classified.preflight.accessibility);
    const screenRecording = Boolean(classified.preflight.screenRecording);
    const inputMonitoring = Boolean(classified.preflight.inputMonitoring);
    const statusMap = { accessibility, screenRecording, inputMonitoring };
    return {
      ok: true,
      reliable: true,
      viaLaunchServices: true,
      registered: registerStatus === "ok",
      registerStatus,
      registerError,
      bundleId: diag?.bundleId || null,
      probeError: null,
      accessibility,
      screenRecording,
      inputMonitoring,
      capabilities: { ...caps },
      activeCapabilities: classified.active,
      missing: MACOS_PERMISSION_KINDS.filter((k) => !statusMap[k]),
      unknownKinds: [],
    };
  } catch (err) {
    return buildUnreliableProbeResult({
      probeError: err instanceof Error ? err.message : String(err),
    });
  } finally {
    await client.close?.().catch(() => {});
  }
}

async function defaultReadPlistBundleId(appPath) {
  const plist = await inspectInfoPlist(appPath);
  return typeof plist?.CFBundleIdentifier === "string" ? plist.CFBundleIdentifier.trim() : null;
}

export async function verifyHelperIdentityForReset({
  helperAppPath,
  probedBundleId = null,
  requireProbedBundleId = false,
  inspectCodesignFn = inspectCodesign,
  readPlistBundleIdFn = null,
} = {}) {
  const canonicalAppPath = canonicalizeRuntimePath(helperAppPath);
  if (!canonicalAppPath || !canonicalAppPath.endsWith(".app") || !existsSync(canonicalAppPath)) {
    return { ok: false, reason: "invalid_helper_bundle_path", bundleId: null, appPath: canonicalAppPath };
  }
  const helperBinPath = path.join(canonicalAppPath, "Contents", "MacOS", "CUADesktopHelper");
  if (!existsSync(helperBinPath)) {
    return { ok: false, reason: "helper_binary_missing", bundleId: null, appPath: canonicalAppPath };
  }
  const readPlist =
    typeof readPlistBundleIdFn === "function" ? readPlistBundleIdFn : defaultReadPlistBundleId;
  const rawPlistId = await readPlist(canonicalAppPath);
  const plistBundleId = typeof rawPlistId === "string" ? rawPlistId.trim() : "";
  if (!isValidMacOsBundleId(plistBundleId)) {
    return { ok: false, reason: "invalid_plist_bundle_id", bundleId: null, appPath: canonicalAppPath };
  }
  const signInfo = await inspectCodesignFn(canonicalAppPath);
  if (!signInfo?.valid) {
    return {
      ok: false,
      reason: "invalid_codesign",
      bundleId: plistBundleId,
      appPath: canonicalAppPath,
      error: signInfo?.error || "codesign_verify_failed",
    };
  }
  const signedId = typeof signInfo.identifier === "string" ? signInfo.identifier.trim() : "";
  if (!signedId || signedId !== plistBundleId) {
    return {
      ok: false,
      reason: "codesign_identifier_mismatch",
      bundleId: plistBundleId,
      signedIdentifier: signedId || null,
      appPath: canonicalAppPath,
    };
  }
  const cleanProbed = typeof probedBundleId === "string" ? probedBundleId.trim() : "";
  if (requireProbedBundleId && !cleanProbed) {
    return {
      ok: false,
      reason: "missing_probed_bundle_id",
      bundleId: plistBundleId,
      appPath: canonicalAppPath,
    };
  }
  if (cleanProbed && cleanProbed !== plistBundleId) {
    return {
      ok: false,
      reason: "probed_bundle_id_mismatch",
      bundleId: plistBundleId,
      probedBundleId: cleanProbed,
      appPath: canonicalAppPath,
    };
  }
  return {
    ok: true,
    bundleId: plistBundleId,
    appPath: canonicalAppPath,
    signingMode: resolveSigningMode(signInfo),
  };
}

function formatPermissionStatusLine(kind, value) {
  const icon = value === true ? "✅" : value === false ? "❌" : "⚠️";
  const text = value === true ? "已授权" : value === false ? "未授权" : "无法可靠判断";
  return `  ${icon} ${CLI_LABELS_ZH[kind]}: ${text}`;
}

function printStatusBlock(title, status, helperAppPath, signingLabel, log) {
  log(title);
  log(`  Helper 路径: ${helperAppPath}`);
  log(`  签名模式: ${signingLabel}`);
  for (const k of MACOS_PERMISSION_KINDS) {
    log(formatPermissionStatusLine(k, status?.[k]));
  }
  if (!status?.reliable) {
    log(
      `  ⚠️ 探测状态不可靠 (${status?.probeError || "helper_unavailable"})：已禁用自动清理，请排查应用路径/签名后重试。`
    );
  }
}

function normalizeItemAction(raw) {
  if (typeof raw === "boolean") return raw ? "enter" : "q";
  if (raw === null || raw === undefined) return "q";
  const clean = String(raw).trim().toLowerCase();
  if (clean === "" || clean === "enter" || clean === "retry" || clean === "recheck") return "enter";
  if (clean === "r" || clean === "reset" || clean === "repair") return "r";
  if (clean === "f" || clean === "finder") return "f";
  if (clean === "s" || clean === "skip") return "s";
  if (clean === "q" || clean === "quit" || clean === "exit") return "q";
  return "invalid";
}

function normalizeResetConfirm(raw) {
  if (raw === true) return true;
  if (typeof raw !== "string") return false;
  const clean = raw.trim().toLowerCase();
  return clean === "y" || clean === "yes";
}

function logManualRemovalInstructions(helperAppPath, log, detail = "") {
  if (detail) log(`  ⚠️ ${detail}`);
  log("  请改为手动处理：");
  log("    1) 在系统设置该权限列表选中旧的 CUADesktopHelper，点击左下角「−」移出；");
  log(`    2) 按 F 在 Finder 定位（或点「+」后按 ⌘⇧G 粘贴路径 ${helperAppPath}）拖入重新添加并勾选。`);
}

async function handleExplicitRepairAction({
  currentKind,
  label,
  spec,
  helperAppPath,
  initialBundleId,
  latestStatus,
  register,
  open,
  runProbe,
  askAction,
  openSettingsFn,
  resetPermissionFn,
  inspectCodesignFn,
  readPlistBundleIdFn,
  openedKinds,
  repairedKinds,
  log,
}) {
  if (!latestStatus.reliable) {
    log("  ⚠️ 当前探测状态不可靠，已禁止执行 tccutil reset，请先按 Enter 重试或按 F 定位排查。");
    return { status: latestStatus, grantedNow: false };
  }
  const recheck = await runProbe({ register: false });
  if (!recheck.reliable || recheck[currentKind] === null) {
    log("  ⚠️ 复检状态不可靠，已取消清理旧授权，请按 Enter 重试或按 F 定位。");
    return { status: recheck, grantedNow: false };
  }
  if (recheck[currentKind] === true) {
    log(`  ✅ 检测到「${label}」已经生效，已自动取消 reset！`);
    return { status: recheck, grantedNow: true };
  }

  const identity = await verifyHelperIdentityForReset({
    helperAppPath,
    probedBundleId: recheck.bundleId || initialBundleId,
    requireProbedBundleId: Boolean(recheck.viaLaunchServices),
    inspectCodesignFn,
    readPlistBundleIdFn,
  });
  if (!identity.ok) {
    logManualRemovalInstructions(
      helperAppPath,
      log,
      `Helper 身份或签名校验未通过 (${identity.reason})，已禁止自动重置。`
    );
    return { status: recheck, grantedNow: false };
  }

  const confirmed = normalizeResetConfirm(
    await askAction({
      phase: "confirm_reset",
      kind: currentKind,
      label,
      tccService: spec.tccService,
      bundleId: identity.bundleId,
      helperAppPath,
      status: recheck,
    })
  );
  if (!confirmed) {
    log(`  已取消清理「${label}」旧授权，保留当前状态。`);
    return { status: recheck, grantedNow: false };
  }

  // Re-probe right after confirmation so granting the switch during y/N cannot be wiped by reset.
  const postConfirmCheck = await runProbe({ register: false });
  if (!postConfirmCheck.reliable || postConfirmCheck[currentKind] === null) {
    log("  ⚠️ 确认后复检状态不可靠，已取消清理旧授权，请按 Enter 重试或按 F 定位。");
    return { status: postConfirmCheck, grantedNow: false };
  }
  if (postConfirmCheck[currentKind] === true) {
    log(`  ✅ 检测到「${label}」在确认期间已经生效，已自动取消 reset！`);
    return { status: postConfirmCheck, grantedNow: true };
  }
  if (postConfirmCheck.bundleId && postConfirmCheck.bundleId !== identity.bundleId) {
    logManualRemovalInstructions(
      helperAppPath,
      log,
      `Helper Bundle ID 在确认期间发生变化 (${postConfirmCheck.bundleId})，已禁止自动重置。`
    );
    return { status: postConfirmCheck, grantedNow: false };
  }

  const resetRes = await resetPermissionFn(currentKind, identity.bundleId);
  if (!resetRes?.ok) {
    logManualRemovalInstructions(
      helperAppPath,
      log,
      `tccutil reset 执行失败 (${resetRes?.error || "unknown"})。`
    );
    return { status: recheck, grantedNow: false };
  }

  repairedKinds.push(currentKind);
  log(
    `  ✅ 已清理「${label}」旧授权记录 (${spec.tccService} / ${identity.bundleId})，正在重新登记并打开设置页...`
  );
  let nextStatus = recheck;
  if (register) {
    nextStatus = await runProbe({ register: true, requestKind: currentKind });
  }
  if (open) {
    const reopenRes = await openSettingsFn(currentKind);
    if (reopenRes?.ok) {
      openedKinds.push(currentKind);
    }
  }
  return { status: nextStatus, grantedNow: nextStatus[currentKind] === true };
}

export async function runPermissionGuide({
  kind = "all",
  register = true,
  open = true,
  helperAppPath = resolveDesktopHelperAppPath(),
  execFileAsyncFn = null,
  desktopHelperClientFactory = null,
  openSettingsFn = openMacOsPermissionSettings,
  promptNextFn = null,
  promptActionFn = null,
  resetPermissionFn = resetMacOsPermissionEntry,
  revealFinderFn = revealPathInFinder,
  inspectCodesignFn = inspectCodesign,
  readPlistBundleIdFn = null,
  probeBrokerFn = null,
  socketPath = BROKER_SOCKET_PATH,
  expectedRuntimeDir = null,
  installDir = path.join(process.env.HOME || homedir(), ".gemini", "codex-style-computer-use"),
  isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  inputStream = process.stdin,
  outputStream = process.stdout,
  log = console.log,
  platform = process.platform,
  env = process.env,
  paseoInstalled = existsSync("/Applications/Paseo.app"),
} = {}) {
  if (platform !== "darwin") {
    log("[permissions] 当前系统不是 macOS，无需配置 TCC 权限。");
    return {
      ok: false,
      reason: "non_darwin",
      helperAppPath,
      openedKinds: [],
      repairedKinds: [],
      skippedKinds: [],
      abortedByUser: false,
      brokerReport: null,
    };
  }
  const normalizedKind = String(kind || "all").trim();
  if (normalizedKind !== "all" && !MACOS_PERMISSION_SPECS[normalizedKind]) {
    throw new Error(`不支持的权限类型: ${normalizedKind}`);
  }

  const helperBinPath = path.join(helperAppPath, "Contents", "MacOS", "CUADesktopHelper");
  const runProbe = ({ register: reg = false, requestKind = "all" } = {}) =>
    probeOrRegisterHelperPermissions({
      helperAppPath,
      helperBinPath,
      register: reg,
      requestKind,
      execFileAsyncFn,
      desktopHelperClientFactory,
      platform,
    });

  let signingLabel = "missing";
  if (existsSync(helperAppPath)) {
    try {
      const signInfo = await inspectCodesignFn(helperAppPath);
      const mode = resolveSigningMode(signInfo);
      signingLabel = signInfo?.valid ? mode : `invalid (${mode})`;
    } catch {
      signingLabel = "unknown";
    }
  }

  const initialStatus = await runProbe({ register: false });
  let latestStatus = initialStatus;

  printStatusBlock("\n[macOS 权限检测结果]", initialStatus, helperAppPath, signingLabel, log);

  const hostCtx = detectBrokerHostContext(env);
  if (hostCtx.host === "paseo" || paseoInstalled) {
    log("\n[Paseo 独立运行权限提醒]");
    log("  • 仅打开 Paseo（未打开 Antigravity 桌面端）时，独立拉起的 Broker / JXA 桥继承 Paseo.app 的 macOS TCC 权限。");
    log("  • 请在「系统设置 → 隐私与安全性」的「辅助功能」与「录屏与系统录音」中同时勾选 Paseo.app（以及 Open Computer Use.app、CUADesktopHelper.app）。");
  }

  const targetKinds =
    normalizedKind === "all"
      ? MACOS_PERMISSION_KINDS.filter((k) => initialStatus[k] !== true)
      : [normalizedKind];

  const openedKinds = [];
  const repairedKinds = [];
  const skippedKinds = [];
  const registeredKinds = new Set();
  let abortedByUser = false;
  let didMutateOrOpen = false;

  let rl = null;
  let rlClosed = false;
  let rlAbort = null;
  const closeRl = () => {
    if (!rl) return;
    try {
      rl.close();
    } catch {}
    rl = null;
  };
  const askAction = async (ctx) => {
    if (typeof promptActionFn === "function") {
      return promptActionFn(ctx);
    }
    if (typeof promptNextFn === "function") {
      if (ctx.phase === "confirm_reset") return false;
      const cont = await promptNextFn(ctx.kind, ctx.label, ctx);
      return cont ? "enter" : "q";
    }
    if (!rl && !rlClosed) {
      rl = readline.createInterface({ input: inputStream, output: outputStream });
      rl.once("close", () => {
        rlClosed = true;
        rlAbort?.abort();
      });
      rl.once("SIGINT", () => {
        rlClosed = true;
        rlAbort?.abort();
        closeRl();
      });
    }
    if (rlClosed || rl?.closed || !rl) {
      return ctx.phase === "confirm_reset" ? "n" : "q";
    }
    const ac = new AbortController();
    rlAbort = ac;
    try {
      const promptText =
        ctx.phase === "confirm_reset"
          ? `\n⚠️ 将仅清理「${ctx.label}」旧授权记录 (tccutil reset ${ctx.tccService} ${ctx.bundleId})，随后需重新勾选。确认继续？(y/N): `
          : `\n请勾选「${ctx.label}」后按 Enter 复检（R=清理该项旧授权修复 / F=在Finder定位拖入 / S=跳过 / Q=退出）: `;
      return await rl.question(promptText, { signal: ac.signal });
    } catch {
      return ctx.phase === "confirm_reset" ? "n" : "q";
    } finally {
      if (rlAbort === ac) rlAbort = null;
    }
  };

  try {
    if (targetKinds.length > 0) {
      if (!open) {
        if (register && latestStatus.reliable !== false) {
          for (const k of targetKinds) {
            if (latestStatus[k] !== true) {
              latestStatus = await runProbe({ register: true, requestKind: k });
              didMutateOrOpen = true;
            }
          }
        }
        const pendingRem = targetKinds.filter((k) => latestStatus[k] !== true);
        if (pendingRem.length > 0) {
          log("\n[其余待开启权限页面]");
          for (const rem of pendingRem) {
            log(`  • ${CLI_LABELS_ZH[rem]} -> npm run permissions:guide -- --kind ${rem}`);
          }
        }
      } else if (!isTty) {
        const first = targetKinds[0];
        if (register && latestStatus.reliable !== false && latestStatus[first] !== true) {
          latestStatus = await runProbe({ register: true, requestKind: first });
          didMutateOrOpen = true;
        }
        const firstRes = await openSettingsFn(first);
        didMutateOrOpen = true;
        if (firstRes?.ok) {
          openedKinds.push(first);
          log(`\n[已打开系统设置] ${CLI_LABELS_ZH[first]}`);
        } else {
          log(`\n[打开设置失败] ${CLI_LABELS_ZH[first]}: ${firstRes?.error || "unknown"}`);
        }
        const remaining = targetKinds.slice(1);
        if (remaining.length > 0) {
          log("\n[其余待开启权限页面]");
          for (const rem of remaining) {
            log(`  • ${CLI_LABELS_ZH[rem]} -> npm run permissions:guide -- --kind ${rem}`);
          }
        }
      } else {
        for (const currentKind of targetKinds) {
          if (abortedByUser) break;
          const label = CLI_LABELS_ZH[currentKind];
          const spec = MACOS_PERMISSION_SPECS[currentKind];

          if (register && latestStatus.reliable !== false && latestStatus[currentKind] !== true) {
            registeredKinds.add(currentKind);
            latestStatus = await runProbe({ register: true, requestKind: currentKind });
            didMutateOrOpen = true;
            if (latestStatus.registerStatus === "timeout" || latestStatus.registerStatus === "failed") {
              log(
                `\n[提示] 请求系统登记「${label}」未即时返回 (${latestStatus.registerStatus})，这不代表拒绝；请在设置页确认开关后按 Enter 复检。`
              );
            }
          }

          const openRes = await openSettingsFn(currentKind);
          didMutateOrOpen = true;
          if (openRes?.ok) {
            openedKinds.push(currentKind);
            log(`\n[已打开系统设置] ${label}`);
            log(`  提示：如列表未出现开关，可按 F 在 Finder 定位后拖入 (${helperAppPath})`);
          } else {
            log(`\n[打开设置失败] ${label}: ${openRes?.error || "unknown"}`);
          }

          if (latestStatus[currentKind] === true) {
            log(`  ✅ ${label} 已授权`);
            continue;
          }

          while (latestStatus[currentKind] !== true) {
            const action = normalizeItemAction(
              await askAction({
                phase: "item",
                kind: currentKind,
                label,
                tccService: spec.tccService,
                helperAppPath,
                status: latestStatus,
              })
            );

            if (action === "invalid") {
              log("  无效输入，请直接按 Enter 复检，或输入 R / F / S / Q。");
              continue;
            }
            if (action === "s") {
              skippedKinds.push(currentKind);
              log(`  ⏭️ 已跳过「${label}」，将在最终汇总中标记为未完成。`);
              break;
            }
            if (action === "q") {
              abortedByUser = true;
              log("\n[退出] 已提前结束交互引导，正在执行最终三项复检...");
              break;
            }
            if (action === "f") {
              const rev = await revealFinderFn(helperAppPath);
              if (rev?.ok) {
                log(
                  `  已在 Finder 定位: ${rev.path}\n  请直接将选中的 CUADesktopHelper.app 拖进设置列表并打开开关，然后按 Enter 复检。`
                );
              } else {
                log(
                  `  无法在 Finder 定位 (${rev?.error || "unknown"})，请在设置页点「+」后按 ⌘⇧G 粘贴路径: ${helperAppPath}`
                );
              }
              continue;
            }
            if (action === "enter") {
              latestStatus = await runProbe({ register: false });
              didMutateOrOpen = true;
              if (latestStatus[currentKind] === true) {
                log(`  ✅ ${label} 已生效！`);
                break;
              }
              if (
                register &&
                latestStatus.reliable &&
                latestStatus[currentKind] === false &&
                !registeredKinds.has(currentKind)
              ) {
                registeredKinds.add(currentKind);
                latestStatus = await runProbe({ register: true, requestKind: currentKind });
                if (latestStatus[currentKind] === true) {
                  log(`  ✅ ${label} 已生效！`);
                  break;
                }
              }
              if (!latestStatus.reliable) {
                log(
                  `  ⚠️ 复检未能可靠连接 Helper (${latestStatus.probeError || "helper_unavailable"})，请按 Enter 重试或按 F 定位。`
                );
              } else {
                log(
                  `  ❌ ${label} 仍未生效。请核对开关对应的是当前目录下的 CUADesktopHelper.app；若开关看似已开可按 R 清理旧授权，找不到开关可按 F 拖入。`
                );
              }
              continue;
            }
            if (action === "r") {
              const repairOut = await handleExplicitRepairAction({
                currentKind,
                label,
                spec,
                helperAppPath,
                initialBundleId: initialStatus.bundleId,
                latestStatus,
                register,
                open,
                runProbe,
                askAction,
                openSettingsFn,
                resetPermissionFn,
                inspectCodesignFn,
                readPlistBundleIdFn,
                openedKinds,
                repairedKinds,
                log,
              });
              latestStatus = repairOut.status;
              didMutateOrOpen = true;
              if (repairOut.grantedNow) break;
              if (rlClosed) {
                abortedByUser = true;
                log("\n[退出] 输入流已结束，正在执行最终三项复检...");
                break;
              }
            }
          }
        }
      }
    }
  } finally {
    closeRl();
  }

  const finalStatus = didMutateOrOpen ? await runProbe({ register: false }) : initialStatus;
  const brokerReport = await probeBrokerRuntimeStatus({
    finalStatus,
    helperAppPath,
    socketPath,
    expectedRuntimeDir,
    installDir,
    probeBrokerFn,
    env,
  });
  printMultiSubjectFinalReport({
    finalStatus,
    helperAppPath,
    signingLabel,
    brokerReport,
    abortedByUser,
    log,
  });

  const ok = Boolean(finalStatus.reliable && finalStatus.missing.length === 0 && !abortedByUser);

  return {
    ok,
    helperAppPath,
    initialStatus,
    finalStatus,
    status: finalStatus,
    targetKinds,
    openedKinds,
    repairedKinds,
    skippedKinds,
    abortedByUser,
    brokerReport,
  };
}

function isOfflineBrokerError(err) {
  const rawErrMsg = err instanceof Error ? err.message : String(err || "");
  const errSig = `${err?.code || ""} ${rawErrMsg}`;
  return Boolean(
    err?.code === "BROKER_UNAVAILABLE" ||
      err?.code === "ENOENT" ||
      err?.code === "ECONNREFUSED" ||
      err?.code === "ENOTSOCK" ||
      /ENOENT|ECONNREFUSED|ENOTSOCK|BROKER_UNAVAILABLE/iu.test(errSig)
  );
}

function isLegacyMethodError(err) {
  const rawErrMsg = err instanceof Error ? err.message : String(err || "");
  return Boolean(
    err?.rpcCode === -32601 || /Unknown broker method|Method not found/iu.test(rawErrMsg)
  );
}

async function querySidecarInfo({
  socketPath = BROKER_SOCKET_PATH,
  probePermissions = false,
  timeoutMs = 2000,
  previewScope = "doctor-probe",
  querySidecarInfoFn = null,
} = {}) {
  if (typeof querySidecarInfoFn === "function") {
    try {
      const rawInfo = await querySidecarInfoFn(
        probePermissions ? { socketPath, probePermissions: true } : { socketPath }
      );
      return { rawInfo, queryError: null };
    } catch (err) {
      return { rawInfo: null, queryError: err };
    }
  }
  const client = new BrokerRpcClient({
    socketPath,
    autoSpawn: false,
    enableFallback: false,
    previewScope,
  });
  try {
    const rawInfo = await client.request(
      "sidecar/info",
      probePermissions ? { probePermissions: true } : {},
      timeoutMs
    );
    return { rawInfo, queryError: null };
  } catch (err) {
    return { rawInfo: null, queryError: err };
  } finally {
    await client.close().catch(() => {});
  }
}

async function probeBrokerRuntimeStatus({
  finalStatus,
  helperAppPath,
  socketPath = BROKER_SOCKET_PATH,
  expectedRuntimeDir = null,
  installDir = null,
  probeBrokerFn = null,
  env = process.env,
}) {
  const effectiveSocketPath =
    socketPath !== BROKER_SOCKET_PATH
      ? socketPath
      : env?.AGY_CUA_BROKER_SOCK || process.env.AGY_CUA_BROKER_SOCK || BROKER_SOCKET_PATH;
  const shouldQueryBroker =
    typeof probeBrokerFn === "function" ||
    effectiveSocketPath !== BROKER_SOCKET_PATH ||
    Boolean(env?.AGY_CUA_BROKER_SOCK || process.env.AGY_CUA_BROKER_SOCK) ||
    (!process.env.NODE_TEST_CONTEXT && !env?.NODE_TEST_CONTEXT);

  if (!shouldQueryBroker) {
    return {
      online: false,
      offline: true,
      legacy: false,
      state: "offline",
      restartRecommended: false,
      driftDetected: false,
      errorCode: "BROKER_OFFLINE",
      skippedInTestContext: true,
      pid: null,
      runtimeDir: null,
      helperPath: null,
      helperConnected: false,
      residentCapabilities: null,
      components: null,
    };
  }

  const { rawInfo, queryError } = await querySidecarInfo({
    socketPath: effectiveSocketPath,
    probePermissions: true,
    timeoutMs: 4500,
    previewScope: "permissions-check",
    querySidecarInfoFn: probeBrokerFn,
  });

  const secretToken = typeof rawInfo?.uiToken === "string" ? rawInfo.uiToken : "";
  if (queryError) {
    if (isOfflineBrokerError(queryError)) {
      return {
        online: false,
        offline: true,
        legacy: false,
        state: "offline",
        restartRecommended: false,
        driftDetected: false,
        errorCode: "BROKER_OFFLINE",
        pid: null,
        runtimeDir: null,
        helperPath: null,
        helperConnected: false,
        residentCapabilities: null,
        components: null,
      };
    }
    const legacy = isLegacyMethodError(queryError);
    return {
      online: legacy,
      offline: false,
      legacy,
      state: legacy ? "legacy_broker" : "probe_error",
      restartRecommended: legacy,
      driftDetected: false,
      errorCode: legacy ? "LEGACY_BROKER" : classifySafeRpcErrorCode(queryError),
      errorMessage: redactToken(
        queryError instanceof Error ? queryError.message : String(queryError),
        secretToken
      ),
      pid: null,
      runtimeDir: null,
      helperPath: null,
      helperConnected: false,
      residentCapabilities: null,
      components: null,
    };
  }

  if (!rawInfo || typeof rawInfo !== "object" || Array.isArray(rawInfo)) {
    return {
      online: false,
      offline: false,
      legacy: false,
      state: "probe_error",
      restartRecommended: false,
      driftDetected: false,
      errorCode: "INVALID_RESPONSE",
      pid: null,
      runtimeDir: null,
      helperPath: null,
      helperConnected: false,
      residentCapabilities: null,
      components: null,
    };
  }

  const brokerRuntimeCanon = canonicalizeRuntimePath(rawInfo.runtimeDir);
  const brokerHelperCanon = canonicalizeRuntimePath(rawInfo.helperPath);
  const helperAppCanon = canonicalizeRuntimePath(helperAppPath);
  const resolvedInstallCanon = installDir ? canonicalizeRuntimePath(installDir) : null;
  const expectedDirCanon = expectedRuntimeDir
    ? canonicalizeRuntimePath(expectedRuntimeDir)
    : resolvedInstallCanon &&
        existsSync(resolvedInstallCanon) &&
        helperAppCanon?.startsWith(`${resolvedInstallCanon}${path.sep}`)
      ? resolvedInstallCanon
      : null;

  const runtimeDirMismatch = Boolean(
    expectedDirCanon && brokerRuntimeCanon && brokerRuntimeCanon !== expectedDirCanon
  );
  const helperPathMismatch = Boolean(
    brokerHelperCanon && helperAppCanon && brokerHelperCanon !== helperAppCanon
  );
  const brokerDisk = brokerRuntimeCanon ? inspectRuntimeDirectory(brokerRuntimeCanon) : null;
  const fingerprintDrift = Boolean(
    brokerDisk?.exists &&
      brokerDisk.fingerprint &&
      rawInfo.runtimeFingerprint &&
      (rawInfo.runtimeFingerprint !== brokerDisk.fingerprint ||
        (rawInfo.packageVersion && rawInfo.packageVersion !== brokerDisk.version))
  );
  const driftDetected = runtimeDirMismatch || helperPathMismatch || fingerprintDrift;

  const permissionsReport =
    rawInfo.permissionsReport && typeof rawInfo.permissionsReport === "object"
      ? redactDiagnosticValue(rawInfo.permissionsReport, secretToken)
      : null;

  if (!permissionsReport) {
    return {
      online: true,
      offline: false,
      legacy: true,
      state: "legacy_broker",
      restartRecommended: true,
      driftDetected,
      errorCode: "LEGACY_BROKER",
      pid: Number.isInteger(rawInfo.brokerPid) ? rawInfo.brokerPid : null,
      runtimeDir: brokerRuntimeCanon,
      helperPath: brokerHelperCanon,
      helperConnected: Boolean(rawInfo.helperConnected),
      residentCapabilities: null,
      components: null,
    };
  }

  const components = permissionsReport.components || {};
  const helperComp = components.desktopHelper || null;
  const residentConnected = Boolean(
    rawInfo.helperConnected && helperComp && helperComp.status !== "unavailable"
  );
  const rawHelperCaps =
    helperComp?.capabilities ||
    (helperComp?.preflight || helperComp?.activeCapabilities
      ? {
          accessibilityTrusted: helperComp?.preflight?.accessibility,
          screenRecordingPreflight: helperComp?.preflight?.screenRecording,
          inputMonitoringPreflight: helperComp?.preflight?.inputMonitoring,
          mouseTapActive: helperComp?.activeCapabilities?.mouseTapActive,
          keyTapActive: helperComp?.activeCapabilities?.keyTapActive,
          hotkeyActive: helperComp?.activeCapabilities?.hotkeyActive,
        }
      : null);
  const residentCaps = classifyHelperCapabilities(rawHelperCaps);
  const residentPreflightOk = Boolean(
    residentConnected &&
      residentCaps.preflight.accessibility === true &&
      residentCaps.preflight.screenRecording === true &&
      residentCaps.preflight.inputMonitoring === true
  );
  const residentTapActive = Boolean(
    residentCaps.active.mouseTapActive && residentCaps.active.keyTapActive
  );
  const freshAllGranted = Boolean(finalStatus?.reliable && finalStatus?.missing?.length === 0);

  let state;
  let restartRecommended = false;
  if (freshAllGranted) {
    if (!residentPreflightOk) {
      state = "restart_required";
      restartRecommended = true;
    } else if (!residentTapActive) {
      state = "tap_inactive";
      restartRecommended = true;
    } else {
      state = "synced_enhanced";
    }
  } else {
    state = residentConnected ? "incomplete" : "helper_disconnected";
  }

  return redactDiagnosticValue(
    {
      online: true,
      offline: false,
      legacy: false,
      state,
      restartRecommended,
      driftDetected,
      driftReasons: {
        runtimeDirMismatch,
        helperPathMismatch,
        fingerprintDrift,
      },
      pid: Number.isInteger(rawInfo.brokerPid) ? rawInfo.brokerPid : null,
      runtimeDir: brokerRuntimeCanon,
      packageVersion: typeof rawInfo.packageVersion === "string" ? rawInfo.packageVersion : null,
      runtimeFingerprint:
        typeof rawInfo.runtimeFingerprint === "string" ? rawInfo.runtimeFingerprint : null,
      helperPath: brokerHelperCanon,
      helperConnected: residentConnected,
      helperStatus: helperComp?.status || "unavailable",
      residentCapabilities: residentCaps,
      components,
      hostContext: permissionsReport.hostContext || null,
    },
    secretToken
  );
}

function formatOcuComponentStatus(comp) {
  const status = comp?.status || "unprobed";
  if (status === "verified") return "✅ 已验证";
  if (status === "degraded") {
    return `❌ 异常${comp?.lastError ? ` (${comp.lastError})` : ""}`;
  }
  return `⏳ 待实际调用验证 (${status})`;
}

function formatTriBool(val) {
  if (val === true) return "✅ 已授权";
  if (val === false) return "❌ 未授权";
  return "⚠️ 未确认";
}

function printMultiSubjectFinalReport({
  finalStatus,
  helperAppPath,
  signingLabel,
  brokerReport,
  abortedByUser,
  log,
}) {
  printStatusBlock(
    "\n[最终权限复检结果 · ① CUADesktopHelper.app（新进程实测）]",
    finalStatus,
    helperAppPath,
    signingLabel,
    log
  );

  log("\n[② 在线 Broker 常驻运行态]");
  if (!brokerReport || brokerReport.offline) {
    log("  ⏳ Broker 当前离线（未自动拉起），运行态待实际使用时验证。");
  } else if (brokerReport.legacy) {
    log(
      `  ⚠️ Broker 在线 (pid=${brokerReport.pid ?? "unknown"}) 但为旧版本（不支持实时能力探针），请重启 Broker 或宿主（Paseo / Antigravity）。`
    );
  } else if (!brokerReport.online) {
    log(`  ⚠️ 无法探测运行中 Broker (${brokerReport.errorCode || "RPC_ERROR"})。`);
  } else {
    const tap = brokerReport.residentCapabilities?.active || {};
    if (brokerReport.state === "restart_required") {
      log(
        `  ⚠️ 新授权已生效，但后台常驻 Helper 尚未刷新缓存 (pid=${brokerReport.pid ?? "unknown"}, status=${brokerReport.helperStatus})；请重启 Broker 或重启宿主（Paseo / Antigravity）。`
      );
    } else if (brokerReport.state === "tap_inactive") {
      log(
        `  ⚠️ 常驻 Helper 预检已通过，但事件监听未就绪 (mouseTap=${Boolean(tap.mouseTapActive)}, keyTap=${Boolean(tap.keyTapActive)})，建议检查/重启 Helper 或 Broker。`
      );
    } else if (brokerReport.state === "synced_enhanced") {
      log(
        `  ✅ 常驻 Helper 已同步并激活监听 (pid=${brokerReport.pid ?? "unknown"}, mouseTap=${Boolean(tap.mouseTapActive)}, keyTap=${Boolean(tap.keyTapActive)})，无需重启。`
      );
    } else {
      log(
        `  • 状态=${brokerReport.helperStatus} · connected=${brokerReport.helperConnected} · mouseTap=${Boolean(tap.mouseTapActive)} · keyTap=${Boolean(tap.keyTapActive)}`
      );
    }
    if (brokerReport.driftDetected) {
      log(
        "  ⚠️ 检测到运行中 Broker 存在路径或源码漂移，建议运行 npm run permissions:guide -- --doctor 查看详情。"
      );
    }
  }

  const comps = brokerReport?.components || null;
  log("\n[③ Open Computer Use.app]");
  if (!comps) {
    log("  ⏳ Broker 离线或为旧版，未返回组件报告，状态待实际运行时验证。");
  } else {
    log(`  • 动作执行 (ocuAction): ${formatOcuComponentStatus(comps.ocuAction)}`);
    log(`  • 屏幕流 (ocuStream): ${formatOcuComponentStatus(comps.ocuStream)}`);
  }

  log("\n[④ 当前宿主（JXA）]");
  if (!comps?.jxa) {
    log("  ⏳ Broker 离线或为旧版，未返回宿主报告，宿主权限待运行时验证。");
  } else {
    const jxa = comps.jxa;
    log(
      `  • 宿主进程: ${jxa.hostAppName || jxa.host || "unknown"} · 辅助功能=${formatTriBool(jxa.accessibility)} · 录屏=${formatTriBool(jxa.screenRecording)}`
    );
  }

  const ocuDegraded =
    comps?.ocuAction?.status === "degraded" || comps?.ocuStream?.status === "degraded";
  const ocuUnprobed =
    comps &&
    (comps.ocuAction?.status === "unprobed" || comps.ocuStream?.status === "unprobed");
  const jxaDenied = comps?.jxa?.accessibility === false;

  if (!finalStatus.reliable) {
    log("\n[未完成] 无法可靠确认 CUADesktopHelper 权限状态，请排查后重跑 npm run permissions:guide。");
  } else if (abortedByUser) {
    log(
      `\n[未完成] 用户已提前退出${finalStatus.missing.length > 0 ? `，仍有未授权项: ${finalStatus.missing.join(", ")}` : ""}。`
    );
  } else if (finalStatus.missing.length > 0) {
    log(`\n[未完成] CUADesktopHelper 仍有未授权项: ${finalStatus.missing.join(", ")}`);
    log("  • 重新进入闭环引导: npm run permissions:guide");
  } else if (brokerReport?.restartRecommended || brokerReport?.driftDetected) {
    log(
      "\n[完成（需重启刷新常驻运行态）] CUADesktopHelper 新进程三项系统权限已生效；请按上方提示重启 Broker 或宿主后再使用。"
    );
  } else if (brokerReport?.offline) {
    log(
      "\n[完成（运行态待验证）] CUADesktopHelper 新进程三项系统权限已生效；Broker 当前离线，将在下次使用时自动启用。"
    );
  } else if (!brokerReport?.online) {
    log(
      "\n[完成（运行态未确认）] CUADesktopHelper 新进程三项系统权限已生效；在线 Broker 探测异常，建议运行 npm run permissions:guide -- --doctor。"
    );
  } else if (jxaDenied || ocuDegraded) {
    log(
      "\n[部分未就绪] CUADesktopHelper 三项系统权限已生效，但宿主或 Open Computer Use.app 仍存在未就绪/异常项，请按上方明细处理。"
    );
  } else {
    log(
      `\n[完成] CUADesktopHelper 新进程与在线 Broker 常驻能力均已就绪！${ocuUnprobed ? "（Open Computer Use.app 状态将在首次实际调用时验证）" : ""}`
    );
  }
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

  const { rawInfo, queryError } = await querySidecarInfo({
    socketPath,
    probePermissions: false,
    timeoutMs: 2000,
    previewScope: "doctor-probe",
    querySidecarInfoFn,
  });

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
    if (isOfflineBrokerError(queryError)) {
      issues.push({
        code: "BROKER_OFFLINE",
        message: `Broker 未运行 (${redactToken(socketPath, secretToken)})。`,
      });
    } else if (isLegacyMethodError(queryError)) {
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
      const signingMode = resolveSigningMode(signInfo);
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
    runPermissionGuide({
      kind,
      register,
      open,
      isTty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    }).catch((err) => {
      console.error(`[permissions] 失败: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
  }
}
