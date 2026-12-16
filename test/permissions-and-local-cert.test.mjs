import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { promisify } from "node:util";
import { BrokerRpcClient } from "../src/broker-client.mjs";
import { ComputerUseBrokerServer } from "../src/broker-sidecar.mjs";
import {
  DESKTOP_HELPER_BIN_PATH,
  PROJECT_ROOT,
  RUNTIME_FINGERPRINT_FILES,
  computeRuntimeFingerprint,
} from "../src/constants.mjs";
import {
  MACOS_PERMISSION_KINDS,
  MACOS_PERMISSION_SPECS,
  classifyHelperCapabilities,
  collectMissingPermissions,
  getPermissionSettingsUrl,
  isValidMacOsBundleId,
  openMacOsPermissionSettings,
  resetMacOsPermissionEntry,
  revealPathInFinder,
} from "../src/macos-permissions.mjs";
import {
  DEFAULT_LOCAL_CODESIGN_IDENTITY,
  classifyCodesignIdentity,
  parseCodesignIdentities,
  parseCodesignOutput,
  resolveCodesignIdentity,
  verifyNativeAppBundle,
} from "../src/native-distribution.mjs";
import {
  parseCliArgs,
  probeOrRegisterHelperPermissions,
  runDoctor,
  runPermissionGuide,
  verifyHelperIdentityForReset,
} from "../scripts/open-permissions.mjs";
import { runInstallPostPermissionStep } from "../scripts/install-agy.mjs";
import {
  generateLocalCodesignArtifacts,
  setupLocalCodesignCertificate,
} from "../scripts/setup-local-codesign-cert.mjs";

const execFileAsync = promisify(execFile);

test("macos-permissions maps all 3 TCC panes, validates bundle IDs, resets single entries, reveals Finder, and collects missing items", async () => {
  assert.deepEqual(MACOS_PERMISSION_KINDS, [
    "accessibility",
    "screenRecording",
    "inputMonitoring",
  ]);
  assert.equal(MACOS_PERMISSION_SPECS.accessibility.tccService, "Accessibility");
  assert.equal(MACOS_PERMISSION_SPECS.screenRecording.tccService, "ScreenCapture");
  assert.equal(MACOS_PERMISSION_SPECS.inputMonitoring.tccService, "ListenEvent");
  assert.equal(
    getPermissionSettingsUrl("accessibility"),
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
  );
  assert.equal(
    getPermissionSettingsUrl("screenRecording"),
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
  );
  assert.equal(
    getPermissionSettingsUrl("inputMonitoring"),
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"
  );
  assert.equal(getPermissionSettingsUrl("unknown"), null);

  // Strict reverse-DNS bundle ID validation
  assert.equal(isValidMacOsBundleId("io.codexstyle.cua.desktop-helper.dev"), true);
  assert.equal(isValidMacOsBundleId("com.example.app"), true);
  for (const badId of ["", "  ", "io.codexstyle.*", "com.example.app ", "com.example..app", "single", "com.example/app", "com.example_app"]) {
    assert.equal(isValidMacOsBundleId(badId), false, `Expected invalid bundle ID: ${JSON.stringify(badId)}`);
  }

  // resetMacOsPermissionEntry guards & single-entry invocation
  assert.equal((await resetMacOsPermissionEntry("accessibility", "com.example.app", { platform: "linux" })).error, "non_darwin");
  assert.equal((await resetMacOsPermissionEntry("all", "com.example.app", { platform: "darwin" })).error, "unsupported_permission_kind");
  assert.equal((await resetMacOsPermissionEntry("accessibility", "com.example.*", { platform: "darwin" })).error, "invalid_bundle_id");

  const resetCalls = [];
  const resetOk = await resetMacOsPermissionEntry("inputMonitoring", "io.codexstyle.cua.desktop-helper.dev", {
    platform: "darwin",
    execFileFn: async (bin, args, opts) => {
      resetCalls.push({ bin, args, opts });
    },
  });
  assert.equal(resetOk.ok, true);
  assert.equal(resetOk.tccService, "ListenEvent");
  assert.deepEqual(resetCalls.map((c) => [c.bin, ...c.args]), [
    ["/usr/bin/tccutil", "reset", "ListenEvent", "io.codexstyle.cua.desktop-helper.dev"],
  ]);

  const resetFail = await resetMacOsPermissionEntry("screenRecording", "io.codexstyle.cua.desktop-helper.dev", {
    platform: "darwin",
    execFileFn: async () => {
      const e = new Error("cmd failed");
      e.stderr = "tccutil: No such bundle identifier";
      throw e;
    },
  });
  assert.equal(resetFail.ok, false);
  assert.match(resetFail.error, /No such bundle identifier/);

  // revealPathInFinder
  assert.equal((await revealPathInFinder("/tmp/a", { platform: "linux" })).error, "non_darwin");
  assert.equal((await revealPathInFinder("   ", { platform: "darwin" })).error, "invalid_path");
  const revealCalls = [];
  const revealOk = await revealPathInFinder("/tmp/CUADesktopHelper.app", {
    platform: "darwin",
    execFileFn: async (bin, args, opts) => {
      revealCalls.push({ bin, args, opts });
    },
  });
  assert.equal(revealOk.ok, true);
  assert.deepEqual(revealCalls.map((c) => [c.bin, ...c.args]), [
    ["/usr/bin/open", "-R", path.resolve("/tmp/CUADesktopHelper.app")],
  ]);

  // classifyHelperCapabilities separates preflight from active taps
  const classified = classifyHelperCapabilities({
    accessibilityTrusted: true,
    screenRecordingPreflight: true,
    inputMonitoringPreflight: false,
    mouseTapActive: true,
    keyTapActive: false,
    hotkeyActive: true,
  });
  assert.deepEqual(classified, {
    preflight: { accessibility: true, screenRecording: true, inputMonitoring: false },
    active: { mouseTapActive: true, keyTapActive: false, hotkeyActive: true },
  });

  const nonDarwin = await openMacOsPermissionSettings("accessibility", { platform: "linux" });
  assert.equal(nonDarwin.ok, false);
  assert.equal(nonDarwin.error, "non_darwin");

  const invalidKind = await openMacOsPermissionSettings("camera", { platform: "darwin" });
  assert.equal(invalidKind.ok, false);
  assert.equal(invalidKind.error, "unsupported_permission_kind");

  const calls = [];
  for (const kind of MACOS_PERMISSION_KINDS) {
    const res = await openMacOsPermissionSettings(kind, {
      platform: "darwin",
      execFileFn: async (bin, args, opts) => {
        calls.push({ bin, args, opts });
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.kind, kind);
    assert.equal(res.settingsUrl, getPermissionSettingsUrl(kind));
  }
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((c) => [c.bin, c.args[0]]),
    [
      ["/usr/bin/open", getPermissionSettingsUrl("accessibility")],
      ["/usr/bin/open", getPermissionSettingsUrl("screenRecording")],
      ["/usr/bin/open", getPermissionSettingsUrl("inputMonitoring")],
    ]
  );

  assert.deepEqual(
    collectMissingPermissions(
      { platform: "darwin", accessibility: false, screenRecording: true },
      {
        desktopHelper: {
          status: "baseline",
          capabilities: {
            accessibilityTrusted: true,
            screenRecordingPreflight: true,
            inputMonitoringPreflight: false,
            mouseTapActive: false,
            keyTapActive: false,
          },
        },
      }
    ),
    ["accessibility", "inputMonitoring"]
  );

  assert.deepEqual(
    collectMissingPermissions(
      { platform: "darwin", accessibility: true, screenRecording: false },
      {
        ocuStream: { status: "verified" },
        desktopHelper: {
          status: "enhanced",
          capabilities: {
            accessibilityTrusted: true,
            screenRecordingPreflight: true,
            inputMonitoringPreflight: true,
            mouseTapActive: true,
            keyTapActive: true,
          },
        },
      }
    ),
    []
  );
});

test("native-distribution parses identities, classifies local_cert vs adhoc vs developer_id, and enforces bundle rules", async () => {
  const sampleFindIdentity = `
  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Codex CUA Local Code Signing"
  2) FEDCBA9876543210FEDCBA9876543210FEDCBA98 "Developer ID Application: Example Corp (TEAM123456)"
  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Codex CUA Local Code Signing"
     2 valid identities found
`;
  const parsed = parseCodesignIdentities(sampleFindIdentity);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].name, DEFAULT_LOCAL_CODESIGN_IDENTITY);

  assert.equal(classifyCodesignIdentity("-"), "adhoc");
  assert.equal(classifyCodesignIdentity("Codex CUA Local Code Signing"), "local_cert");
  assert.equal(
    classifyCodesignIdentity("Developer ID Application: Example Corp (TEAM123456)"),
    "developer_id"
  );

  assert.deepEqual(
    resolveCodesignIdentity({
      platform: "darwin",
      env: { AGY_CUA_CODESIGN_IDENTITY: "My Custom Cert" },
      findIdentitiesFn: () => sampleFindIdentity,
    }),
    { identity: "My Custom Cert", signingMode: "local_cert", source: "env" }
  );

  assert.deepEqual(
    resolveCodesignIdentity({
      platform: "darwin",
      env: {},
      findIdentitiesFn: () => sampleFindIdentity,
    }),
    {
      identity: DEFAULT_LOCAL_CODESIGN_IDENTITY,
      signingMode: "local_cert",
      source: "auto_keychain",
      certHash: "0123456789ABCDEF0123456789ABCDEF01234567",
    }
  );

  assert.deepEqual(
    resolveCodesignIdentity({
      platform: "darwin",
      env: { AGY_CUA_ALLOW_AUTO_LOCAL_CERT: "0" },
      findIdentitiesFn: () => sampleFindIdentity,
    }),
    { identity: "-", signingMode: "adhoc", source: "default" }
  );

  assert.deepEqual(
    resolveCodesignIdentity({
      platform: "darwin",
      env: {},
      findIdentitiesFn: () => "0 valid identities found",
    }),
    { identity: "-", signingMode: "adhoc", source: "default" }
  );

  const adhocInfo = parseCodesignOutput(
    "Identifier=io.codexstyle.cua.desktop-helper.dev\nSignature=adhoc\nTeamIdentifier=not set\nCDHash=aaaa1111"
  );
  assert.equal(adhocInfo.adhoc, true);
  assert.equal(adhocInfo.signingMode, "adhoc");

  const localCertInfo = parseCodesignOutput(
    "Identifier=io.codexstyle.cua.desktop-helper.dev\nAuthority=Codex CUA Local Code Signing\nTeamIdentifier=not set\nCDHash=bbbb2222"
  );
  assert.equal(localCertInfo.adhoc, false);
  assert.equal(localCertInfo.signingMode, "local_cert");
  assert.deepEqual(localCertInfo.authorities, ["Codex CUA Local Code Signing"]);

  const devIdInfo = parseCodesignOutput(
    "Identifier=io.codexstyle.cua.desktop-helper\nAuthority=Developer ID Application: Example\nTeamIdentifier=TEAM123456\nCDHash=cccc3333"
  );
  assert.equal(devIdInfo.adhoc, false);
  assert.equal(devIdInfo.signingMode, "developer_id");
  assert.equal(devIdInfo.teamId, "TEAM123456");

  // verifyNativeAppBundle checks using synthetic dummy bundle + injected inspectCodesignFn
  const tmpAppRoot = mkdtempSync(path.join(tmpdir(), "cua-verify-bundle-"));
  const devApp = path.join(tmpAppRoot, "Dev.app");
  const prodApp = path.join(tmpAppRoot, "Prod.app");
  for (const [appDir, bundleId] of [
    [devApp, "io.codexstyle.cua.desktop-helper.dev"],
    [prodApp, "io.codexstyle.cua.desktop-helper"],
  ]) {
    mkdirSync(path.join(appDir, "Contents", "MacOS"), { recursive: true });
    writeFileSync(path.join(appDir, "Contents", "MacOS", "CUADesktopHelper"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    writeFileSync(
      path.join(appDir, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${bundleId}</string>
  <key>CFBundleExecutable</key><string>CUADesktopHelper</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>`
    );
  }

  try {
    const okLocal = await verifyNativeAppBundle(devApp, {
      role: "desktopHelper",
      signingMode: "local_cert",
      skipSelfTest: true,
      inspectCodesignFn: async () => ({
        valid: true,
        adhoc: false,
        signingMode: "local_cert",
        identifier: "io.codexstyle.cua.desktop-helper.dev",
        teamId: null,
        authorities: [DEFAULT_LOCAL_CODESIGN_IDENTITY],
        cdhash: "bbbb2222",
      }),
    });
    assert.equal(okLocal.ok, true);
    assert.equal(okLocal.signingMode, "local_cert");

    const rejectedProd = await verifyNativeAppBundle(prodApp, {
      role: "desktopHelper",
      signingMode: "local_cert",
      skipSelfTest: true,
      inspectCodesignFn: async () => ({
        valid: true,
        adhoc: false,
        signingMode: "local_cert",
        identifier: "io.codexstyle.cua.desktop-helper",
        teamId: null,
        authorities: [DEFAULT_LOCAL_CODESIGN_IDENTITY],
        cdhash: "bbbb2222",
      }),
    });
    assert.equal(rejectedProd.ok, false);
    assert.equal(rejectedProd.reason, "local_cert_must_not_use_prod_bundle_id");

    const rejectedDevId = await verifyNativeAppBundle(devApp, {
      role: "desktopHelper",
      signingMode: "developer_id",
      skipSelfTest: true,
      inspectCodesignFn: async () => ({
        valid: true,
        adhoc: false,
        signingMode: "local_cert",
        identifier: "io.codexstyle.cua.desktop-helper.dev",
        teamId: null,
        authorities: [DEFAULT_LOCAL_CODESIGN_IDENTITY],
        cdhash: "bbbb2222",
      }),
    });
    assert.equal(rejectedDevId.ok, false);
    assert.equal(rejectedDevId.reason, "expected_developer_id_not_local_cert");
  } finally {
    rmSync(tmpAppRoot, { recursive: true, force: true });
  }
});

test("setup-local-codesign-cert generates valid Code Signing X.509/PKCS12 in /tmp and handles idempotent keychain flow", () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "cua-openssl-test-"));
  try {
    const passphrase = "test-passphrase-123";
    const artifacts = generateLocalCodesignArtifacts({
      certName: DEFAULT_LOCAL_CODESIGN_IDENTITY,
      workDir,
      passphrase,
    });
    const x509Text = execFileSync(
      "/usr/bin/openssl",
      ["x509", "-in", artifacts.certPath, "-text", "-noout"],
      { encoding: "utf8" }
    );
    assert.match(x509Text, /CN\s*=\s*Codex CUA Local Code Signing/);
    assert.match(x509Text, /Digital Signature/);
    assert.match(x509Text, /Code Signing/);

    const pkcs12Check = execFileSync(
      "/usr/bin/openssl",
      ["pkcs12", "-in", artifacts.p12Path, "-nokeys", "-passin", "env:CUA_P12_PASS"],
      {
        env: { ...process.env, CUA_P12_PASS: passphrase },
        encoding: "utf8",
      }
    );
    assert.match(pkcs12Check, /BEGIN CERTIFICATE/);

    // 1. Existing identity -> skips creation cleanly without touching security import
    const skippedCalls = [];
    const skipRes = setupLocalCodesignCertificate({
      platform: "darwin",
      log: () => {},
      execFileSyncFn: (bin, args) => {
        skippedCalls.push([bin, ...args]);
        return `  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "${DEFAULT_LOCAL_CODESIGN_IDENTITY}"\n`;
      },
    });
    assert.equal(skipRes.ok, true);
    assert.equal(skipRes.alreadyExists, true);
    assert.equal(skippedCalls.length, 1);

    // 2. Absent identity -> creates cert/p12, imports into target keychain, and trusts for codeSign
    let findCalls = 0;
    const securityCmds = [];
    const createRes = setupLocalCodesignCertificate({
      platform: "darwin",
      keychainPath: "/tmp/fake-login.keychain-db",
      log: () => {},
      execFileSyncFn: (bin, args, opts) => {
        if (bin === "/usr/bin/openssl") {
          return execFileSync(bin, args, opts);
        }
        securityCmds.push([bin, ...args]);
        if (args[0] === "find-identity") {
          findCalls += 1;
          return findCalls === 1
            ? "     0 valid identities found\n"
            : `  1) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "${DEFAULT_LOCAL_CODESIGN_IDENTITY}"\n`;
        }
        return "";
      },
    });
    assert.equal(createRes.ok, true);
    assert.equal(createRes.alreadyExists, false);
    assert.equal(securityCmds.some((c) => c[1] === "import" && c.includes("/tmp/fake-login.keychain-db")), true);
    assert.equal(
      securityCmds.some((c) => c[1] === "add-trusted-cert" && c.includes("codeSign")),
      true
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

function createSyntheticHelperBundle(rootDir, {
  bundleId = "io.codexstyle.cua.desktop-helper.dev",
  name = "CUADesktopHelper.app",
} = {}) {
  const helperAppPath = path.join(rootDir, name);
  const helperBin = path.join(helperAppPath, "Contents", "MacOS", "CUADesktopHelper");
  mkdirSync(path.dirname(helperBin), { recursive: true });
  writeFileSync(helperBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  if (bundleId !== null) {
    writeFileSync(
      path.join(helperAppPath, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${bundleId}</string>
  <key>CFBundleExecutable</key><string>CUADesktopHelper</string>
</dict></plist>`
    );
  }
  return { helperAppPath, helperBin };
}

function makeFakeHelperClientFactory({
  getState,
  onRequest = null,
  available = true,
  reason = null,
  bundleId = "io.codexstyle.cua.desktop-helper.dev",
  throwOnStart = null,
} = {}) {
  return () => {
    let diagCapabilities = null;
    const buildDiag = () => {
      const s = typeof getState === "function" ? getState() : {};
      diagCapabilities = {
        accessibilityTrusted: Boolean(s.accessibility),
        screenRecordingPreflight: Boolean(s.screenRecording),
        inputMonitoringPreflight: Boolean(s.inputMonitoring),
        mouseTapActive: Boolean(s.mouseTapActive),
        keyTapActive: Boolean(s.keyTapActive),
        hotkeyActive: Boolean(s.hotkeyActive),
      };
      return {
        available,
        reason,
        bundleId,
        capabilities: diagCapabilities,
      };
    };
    return {
      async start() {
        if (throwOnStart) throw throwOnStart;
        return buildDiag();
      },
      getDiagnostics() {
        return buildDiag();
      },
      async requestPermission(reqKind) {
        if (onRequest) await onRequest(reqKind);
        return { granted: false, kind: reqKind, capabilities: diagCapabilities };
      },
      async close() {},
    };
  };
}

test("open-permissions CLI helper probes via LaunchServices without bare binary fallback and runs closed-loop TTY verification", async (t) => {
  const fakeAppRoot = mkdtempSync(path.join(tmpdir(), "cua-open-perm-"));
  const { helperAppPath, helperBin } = createSyntheticHelperBundle(fakeAppRoot);
  const validSign = async () => ({
    valid: true,
    adhoc: false,
    signingMode: "local_cert",
    identifier: "io.codexstyle.cua.desktop-helper.dev",
    teamId: null,
    authorities: [DEFAULT_LOCAL_CODESIGN_IDENTITY],
    cdhash: "abcd1234",
  });

  try {
    await t.test("01: all 3 granted runs 0 register, 0 open, 0 reset", async () => {
      const allGreenReqs = [];
      const allGreenOpened = [];
      const resAllGreen = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: true,
        open: true,
        isTty: true,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({ accessibility: true, screenRecording: true, inputMonitoring: true }),
          onRequest: (k) => allGreenReqs.push(k),
        }),
        openSettingsFn: async (k) => {
          allGreenOpened.push(k);
          return { ok: true, kind: k };
        },
        promptActionFn: async () => {
          throw new Error("Should not prompt when all 3 are already granted");
        },
      });
      assert.equal(resAllGreen.ok, true);
      assert.deepEqual(allGreenReqs, []);
      assert.deepEqual(allGreenOpened, []);
      assert.deepEqual(resAllGreen.targetKinds, []);
    });

    await t.test("02: only the last permission missing waits for Enter recheck before finishing", async () => {
      let lastItemState = { accessibility: true, screenRecording: true, inputMonitoring: false };
      const lastItemReqs = [];
      const lastItemPrompts = [];
      const resLastOnly = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: true,
        open: true,
        isTty: true,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => lastItemState,
          onRequest: (k) => lastItemReqs.push(k),
        }),
        openSettingsFn: async (k) => ({ ok: true, kind: k }),
        promptActionFn: async (ctx) => {
          lastItemPrompts.push(ctx);
          lastItemState = { ...lastItemState, inputMonitoring: true };
          return "";
        },
      });
      assert.equal(resLastOnly.ok, true);
      assert.deepEqual(lastItemReqs, ["inputMonitoring"]);
      assert.equal(lastItemPrompts.length, 1);
      assert.equal(lastItemPrompts[0].kind, "inputMonitoring");
      assert.equal(resLastOnly.finalStatus.inputMonitoring, true);
    });

    await t.test("03+04: missing permissions register individually, stay on item if still false, and run final check", async () => {
      let fullState = {
        accessibility: false,
        screenRecording: false,
        inputMonitoring: false,
        mouseTapActive: true, // active tap must NOT mask inputMonitoringPreflight === false
      };
      const fullReqs = [];
      const fullOpened = [];
      const promptLog = [];
      let axAttempts = 0;
      let probeCalls = 0;
      const resAllMissing = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: true,
        open: true,
        isTty: true,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: () => {
          probeCalls += 1;
          return makeFakeHelperClientFactory({
            getState: () => fullState,
            onRequest: (k) => fullReqs.push(k),
          })();
        },
        openSettingsFn: async (k) => {
          fullOpened.push(k);
          return { ok: true, kind: k };
        },
        promptActionFn: async (ctx) => {
          promptLog.push(ctx.kind);
          if (ctx.kind === "accessibility") {
            axAttempts += 1;
            if (axAttempts === 1) return "";
            fullState = { ...fullState, accessibility: true };
            return "";
          }
          if (ctx.kind === "screenRecording") {
            fullState = { ...fullState, screenRecording: true };
            return "";
          }
          if (ctx.kind === "inputMonitoring") {
            fullState = { ...fullState, inputMonitoring: true };
            return "";
          }
          return "";
        },
      });
      assert.equal(resAllMissing.ok, true);
      assert.deepEqual(fullReqs, ["accessibility", "screenRecording", "inputMonitoring"]);
      assert.deepEqual(fullOpened, ["accessibility", "screenRecording", "inputMonitoring"]);
      assert.deepEqual(promptLog, ["accessibility", "accessibility", "screenRecording", "inputMonitoring"]);
      assert.equal(probeCalls >= 9, true);
    });

    await t.test("05: [S] skip and [Q] quit preserve ok=false and never claim completion", async () => {
      const skipLogs = [];
      const resSkip = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: false,
        open: true,
        isTty: true,
        log: (l) => skipLogs.push(String(l)),
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({ accessibility: false, screenRecording: true, inputMonitoring: false }),
        }),
        openSettingsFn: async (k) => ({ ok: true, kind: k }),
        promptActionFn: async (ctx) => (ctx.kind === "accessibility" ? "s" : "q"),
      });
      assert.equal(resSkip.ok, false);
      assert.deepEqual(resSkip.skippedKinds, ["accessibility"]);
      assert.equal(resSkip.abortedByUser, true);
      assert.equal(skipLogs.join("\n").includes("三项系统权限均已生效"), false);
    });

    await t.test("M1: default readline handles normal Enter and EOF/close abort without skipping final recheck", async () => {
      // 1) Normal Enter via PassThrough inputStream -> completes cleanly
      let rlEnterState = { accessibility: true, screenRecording: true, inputMonitoring: false };
      const inOk = new PassThrough();
      const outOk = new PassThrough();
      let enterProbes = 0;
      const resRlOk = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: false,
        open: true,
        isTty: true,
        inputStream: inOk,
        outputStream: outOk,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: () => {
          enterProbes += 1;
          return makeFakeHelperClientFactory({ getState: () => rlEnterState })();
        },
        openSettingsFn: async (k) => {
          setImmediate(() => {
            rlEnterState = { ...rlEnterState, inputMonitoring: true };
            inOk.write("\n");
          });
          return { ok: true, kind: k };
        },
      });
      assert.equal(resRlOk.ok, true);
      assert.equal(resRlOk.abortedByUser, false);
      assert.equal(enterProbes >= 3, true);

      // 2) Immediate EOF (like Ctrl-D / empty piped stdin) -> aborts cleanly and STILL runs final recheck
      const inEof = new PassThrough();
      const outEof = new PassThrough();
      const eofLogs = [];
      let eofProbes = 0;
      const resEof = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: false,
        open: true,
        isTty: true,
        inputStream: inEof,
        outputStream: outEof,
        log: (l) => eofLogs.push(String(l)),
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: () => {
          eofProbes += 1;
          return makeFakeHelperClientFactory({
            getState: () => ({ accessibility: false, screenRecording: true, inputMonitoring: true }),
          })();
        },
        openSettingsFn: async (k) => {
          setImmediate(() => inEof.end());
          return { ok: true, kind: k };
        },
      });
      assert.equal(resEof.ok, false);
      assert.equal(resEof.abortedByUser, true);
      assert.equal(eofProbes, 2, "Must run both initial check and mandatory final check on EOF");
      assert.match(eofLogs.join("\n"), /最终权限复检结果/);
    });

    await t.test("06: [F] reveals bundle in Finder and stays on current item", async () => {
      let finderState = { accessibility: true, screenRecording: false, inputMonitoring: true };
      const revealed = [];
      let finderPrompts = 0;
      const resFinder = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: false,
        open: true,
        isTty: true,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => finderState,
        }),
        openSettingsFn: async (k) => ({ ok: true, kind: k }),
        revealFinderFn: async (p) => {
          revealed.push(p);
          return { ok: true, path: p };
        },
        promptActionFn: async () => {
          finderPrompts += 1;
          if (finderPrompts === 1) return "f";
          finderState = { ...finderState, screenRecording: true };
          return "";
        },
      });
      assert.equal(resFinder.ok, true);
      assert.deepEqual(revealed, [helperAppPath]);
      assert.equal(finderPrompts, 2);
    });

    await t.test("07+07b+08+L1: [R] explicit single-item repair, decline confirm, auto-cancel before and after confirm", async () => {
      // 07: Full confirmed repair
      let repairState = { accessibility: true, screenRecording: false, inputMonitoring: true };
      const repairReqs = [];
      const repairOpened = [];
      const resetCalls = [];
      let repairStep = 0;
      const resRepair = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: true,
        open: true,
        isTty: true,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => repairState,
          onRequest: (k) => repairReqs.push(k),
        }),
        openSettingsFn: async (k) => {
          repairOpened.push(k);
          return { ok: true, kind: k };
        },
        resetPermissionFn: async (k, bId) => {
          resetCalls.push([k, bId]);
          return { ok: true, kind: k, tccService: "ScreenCapture", bundleId: bId };
        },
        promptActionFn: async (ctx) => {
          if (ctx.phase === "confirm_reset") return "y";
          repairStep += 1;
          if (repairStep === 1) return "r";
          repairState = { ...repairState, screenRecording: true };
          return "";
        },
      });
      assert.equal(resRepair.ok, true);
      assert.deepEqual(resetCalls, [["screenRecording", "io.codexstyle.cua.desktop-helper.dev"]]);
      assert.deepEqual(repairReqs, ["screenRecording", "screenRecording"]);
      assert.deepEqual(repairOpened, ["screenRecording", "screenRecording"]);
      assert.deepEqual(resRepair.repairedKinds, ["screenRecording"]);

      // 07b: Declining confirm_reset ("") must NOT call resetPermissionFn
      let declinePrompts = 0;
      const declinedResets = [];
      let declineState = { accessibility: true, screenRecording: false, inputMonitoring: true };
      const resDecline = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        kind: "screenRecording",
        register: false,
        open: true,
        isTty: true,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => declineState,
        }),
        openSettingsFn: async (k) => ({ ok: true, kind: k }),
        resetPermissionFn: async (k, bId) => {
          declinedResets.push([k, bId]);
          return { ok: true };
        },
        promptActionFn: async (ctx) => {
          if (ctx.phase === "confirm_reset") return "";
          declinePrompts += 1;
          if (declinePrompts === 1) return "r";
          declineState = { ...declineState, screenRecording: true };
          return "";
        },
      });
      assert.equal(resDecline.ok, true);
      assert.deepEqual(declinedResets, []);

      // 08: Pressing [R] when pre-confirm recheck already became true auto-cancels reset
      let autoGrantedOnRecheck = false;
      const cancelledResets = [];
      const resCancelReset = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: false,
        open: true,
        isTty: true,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({
            accessibility: true,
            screenRecording: true,
            inputMonitoring: autoGrantedOnRecheck,
          }),
        }),
        openSettingsFn: async (k) => ({ ok: true, kind: k }),
        resetPermissionFn: async (k, bId) => {
          cancelledResets.push([k, bId]);
          return { ok: true };
        },
        promptActionFn: async (ctx) => {
          if (ctx.phase === "confirm_reset") {
            throw new Error("Should not prompt confirm_reset when recheck already granted");
          }
          autoGrantedOnRecheck = true;
          return "r";
        },
      });
      assert.equal(resCancelReset.ok, true);
      assert.deepEqual(cancelledResets, []);

      // L1: Granted DURING confirm_reset prompt -> post-confirm recheck cancels reset
      let grantedDuringConfirm = false;
      const postConfirmCancelledResets = [];
      const resPostConfirmCancel = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        kind: "inputMonitoring",
        register: false,
        open: true,
        isTty: true,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({
            accessibility: true,
            screenRecording: true,
            inputMonitoring: grantedDuringConfirm,
          }),
        }),
        openSettingsFn: async (k) => ({ ok: true, kind: k }),
        resetPermissionFn: async (k, bId) => {
          postConfirmCancelledResets.push([k, bId]);
          return { ok: true };
        },
        promptActionFn: async (ctx) => {
          if (ctx.phase === "confirm_reset") {
            grantedDuringConfirm = true;
            return "y";
          }
          return "r";
        },
      });
      assert.equal(resPostConfirmCancel.ok, true);
      assert.deepEqual(postConfirmCancelledResets, []);
    });

    await t.test("09+L4: LaunchServices failure returns reliable=false, blocks [R], and recovery re-registers single item", async () => {
      const lsFailProbe = await probeOrRegisterHelperPermissions({
        platform: "darwin",
        helperAppPath,
        helperBinPath: helperBin,
        register: true,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          available: false,
          reason: "helper_handshake_timeout",
        }),
      });
      assert.equal(lsFailProbe.ok, false);
      assert.equal(lsFailProbe.reliable, false);
      assert.equal(lsFailProbe.viaLaunchServices, true);
      assert.equal(lsFailProbe.accessibility, null);
      assert.deepEqual(lsFailProbe.unknownKinds, MACOS_PERMISSION_KINDS);

      const lsFailLogs = [];
      const lsFailResetAttempted = [];
      let lsPromptCount = 0;
      const resLsFail = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        kind: "accessibility",
        register: true,
        open: true,
        isTty: true,
        log: (l) => lsFailLogs.push(String(l)),
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          available: false,
          reason: "helper_handshake_timeout",
        }),
        openSettingsFn: async (k) => ({ ok: true, kind: k }),
        resetPermissionFn: async (k, bId) => {
          lsFailResetAttempted.push([k, bId]);
          return { ok: true };
        },
        promptActionFn: async () => {
          lsPromptCount += 1;
          return lsPromptCount === 1 ? "r" : "q";
        },
      });
      assert.equal(resLsFail.ok, false);
      assert.equal(resLsFail.finalStatus.reliable, false);
      assert.deepEqual(lsFailResetAttempted, []);
      assert.match(lsFailLogs.join("\n"), /无法可靠判断/);

      // L4: Initial reliable=false recovers on Enter to reliable=true & false -> registers that item once
      let recoveredAvailable = false;
      let recoveredGranted = false;
      const recoveryReqs = [];
      let recoveryStep = 0;
      const resRecovery = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        kind: "accessibility",
        register: true,
        open: true,
        isTty: true,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: () =>
          makeFakeHelperClientFactory({
            available: recoveredAvailable,
            reason: recoveredAvailable ? null : "helper_handshake_timeout",
            getState: () => ({
              accessibility: recoveredGranted,
              screenRecording: true,
              inputMonitoring: true,
            }),
            onRequest: (k) => recoveryReqs.push(k),
          })(),
        openSettingsFn: async (k) => ({ ok: true, kind: k }),
        promptActionFn: async () => {
          recoveryStep += 1;
          if (recoveryStep === 1) {
            recoveredAvailable = true;
            return "";
          }
          recoveredGranted = true;
          return "";
        },
      });
      assert.equal(resRecovery.ok, true);
      assert.deepEqual(recoveryReqs, ["accessibility"]);

      // requestPermission timeout keeps reliable=true and records registerStatus="timeout"
      const timeoutProbe = await probeOrRegisterHelperPermissions({
        platform: "darwin",
        helperAppPath,
        helperBinPath: helperBin,
        register: true,
        requestKind: "accessibility",
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({ accessibility: false, screenRecording: true, inputMonitoring: true }),
          onRequest: async () => {
            throw new Error("DesktopHelper op requestPermission timed out after 5000ms");
          },
        }),
      });
      assert.equal(timeoutProbe.reliable, true);
      assert.equal(timeoutProbe.registerStatus, "timeout");
      assert.equal(timeoutProbe.registered, false);
    });

    await t.test("10+11+L6: identity/codesign/missing-probed-id guards and tccutil failure degradation", async () => {
      const badSigVerify = await verifyHelperIdentityForReset({
        helperAppPath,
        probedBundleId: "io.codexstyle.cua.desktop-helper.dev",
        inspectCodesignFn: async () => ({ valid: false, error: "code object is not signed at all" }),
      });
      assert.equal(badSigVerify.ok, false);
      assert.equal(badSigVerify.reason, "invalid_codesign");

      const mismatchVerify = await verifyHelperIdentityForReset({
        helperAppPath,
        probedBundleId: "com.other.bundle",
        inspectCodesignFn: validSign,
      });
      assert.equal(mismatchVerify.ok, false);
      assert.equal(mismatchVerify.reason, "probed_bundle_id_mismatch");

      const missingProbedVerify = await verifyHelperIdentityForReset({
        helperAppPath,
        probedBundleId: null,
        requireProbedBundleId: true,
        inspectCodesignFn: validSign,
      });
      assert.equal(missingProbedVerify.ok, false);
      assert.equal(missingProbedVerify.reason, "missing_probed_bundle_id");

      const blockedMismatchResets = [];
      const mismatchLogs = [];
      let mismatchStep = 0;
      await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        kind: "accessibility",
        register: false,
        open: true,
        isTty: true,
        log: (l) => mismatchLogs.push(String(l)),
        inspectCodesignFn: async () => ({
          valid: true,
          signingMode: "local_cert",
          identifier: "com.tampered.identifier",
        }),
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({ accessibility: false, screenRecording: true, inputMonitoring: true }),
        }),
        openSettingsFn: async (k) => ({ ok: true, kind: k }),
        resetPermissionFn: async (k, bId) => {
          blockedMismatchResets.push([k, bId]);
          return { ok: true };
        },
        promptActionFn: async () => {
          mismatchStep += 1;
          return mismatchStep === 1 ? "r" : "q";
        },
      });
      assert.deepEqual(blockedMismatchResets, []);
      assert.match(mismatchLogs.join("\n"), /手动处理/);

      const failedResetLogs = [];
      let failResetStep = 0;
      const resResetFail = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        kind: "screenRecording",
        register: false,
        open: true,
        isTty: true,
        log: (l) => failedResetLogs.push(String(l)),
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({ accessibility: true, screenRecording: false, inputMonitoring: true }),
        }),
        openSettingsFn: async (k) => ({ ok: true, kind: k }),
        resetPermissionFn: async () => ({ ok: false, error: "No such bundle identifier" }),
        promptActionFn: async (ctx) => {
          if (ctx.phase === "confirm_reset") return "y";
          failResetStep += 1;
          return failResetStep === 1 ? "r" : "q";
        },
      });
      assert.equal(resResetFail.ok, false);
      assert.deepEqual(resResetFail.repairedKinds, []);
      assert.match(failedResetLogs.join("\n"), /tccutil reset 执行失败/);
      assert.match(failedResetLogs.join("\n"), /「−」移出/);
    });

    await t.test("12+15-installer: non-TTY, --no-open, --check-only, install-agy, and launcher", async () => {
      const execCalls = [];
      const openedNonTty = [];
      const resNonTty = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: true,
        open: true,
        isTty: false,
        log: () => {},
        inspectCodesignFn: validSign,
        execFileAsyncFn: async (bin, args) => {
          execCalls.push([bin, ...args]);
          return {
            stdout: JSON.stringify({
              ok: true,
              registered: args[0] === "--register-permissions",
              accessibility: false,
              screenRecording: true,
              inputMonitoring: false,
              missing: ["accessibility", "inputMonitoring"],
            }),
          };
        },
        openSettingsFn: async (k) => {
          openedNonTty.push(k);
          return { ok: true, kind: k };
        },
      });
      assert.equal(resNonTty.ok, false);
      assert.deepEqual(execCalls, [
        [helperBin, "--check-permissions"],
        [helperBin, "--register-permissions"],
        [helperBin, "--check-permissions"],
      ]);
      assert.deepEqual(resNonTty.targetKinds, ["accessibility", "inputMonitoring"]);
      assert.deepEqual(openedNonTty, ["accessibility"]);

      const openedNoOpen = [];
      const checkOnlyCalls = [];
      const resCheckOnly = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: false,
        open: false,
        log: () => {},
        inspectCodesignFn: validSign,
        execFileAsyncFn: async (bin, args) => {
          checkOnlyCalls.push([bin, ...args]);
          return {
            stdout: JSON.stringify({
              ok: true,
              accessibility: false,
              screenRecording: false,
              inputMonitoring: false,
            }),
          };
        },
        openSettingsFn: async (k) => {
          openedNoOpen.push(k);
          return { ok: true, kind: k };
        },
      });
      assert.equal(resCheckOnly.ok, false);
      assert.deepEqual(openedNoOpen, []);
      assert.deepEqual(checkOnlyCalls, [[helperBin, "--check-permissions"]]);

      const openedSpecific = [];
      await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        kind: "screenRecording",
        register: true,
        open: true,
        log: () => {},
        inspectCodesignFn: validSign,
        execFileAsyncFn: async () => ({
          stdout: JSON.stringify({
            ok: true,
            accessibility: true,
            screenRecording: true,
            inputMonitoring: true,
          }),
        }),
        openSettingsFn: async (k) => {
          openedSpecific.push(k);
          return { ok: true, kind: k };
        },
      });
      assert.deepEqual(openedSpecific, ["screenRecording"]);

      const fakeInstallDir = path.join(fakeAppRoot, "inst");
      createSyntheticHelperBundle(path.join(fakeInstallDir, "native-runtime"));
      const installCalls = [];
      await runInstallPostPermissionStep({
        sourceRoot: fakeAppRoot,
        installDir: fakeInstallDir,
        openPermissions: true,
        platform: "darwin",
        runPermissionGuideFn: async (opts) => {
          installCalls.push(opts);
          return { ok: true };
        },
        log: () => {},
      });
      assert.equal(installCalls.length, 1);
      assert.equal(installCalls[0].register, true);
      assert.equal(installCalls[0].open, true);

      const shareInstallLogs = [];
      await runInstallPostPermissionStep({
        sourceRoot: fakeAppRoot,
        installDir: fakeInstallDir,
        openPermissions: false,
        platform: "darwin",
        probeFn: async () => ({ reliable: false, probeError: "helper_unavailable", missing: [] }),
        log: (l) => shareInstallLogs.push(String(l)),
      });
      assert.match(shareInstallLogs.join("\n"), /无法可靠判断/);
      assert.equal(shareInstallLogs.join("\n").includes("setup:local-cert"), false);

      const repoInstallLogs = [];
      mkdirSync(path.join(fakeAppRoot, "native"), { recursive: true });
      await runInstallPostPermissionStep({
        sourceRoot: fakeAppRoot,
        installDir: fakeInstallDir,
        openPermissions: false,
        platform: "darwin",
        probeFn: async () => ({ reliable: true, missing: [] }),
        log: (l) => repoInstallLogs.push(String(l)),
      });
      assert.match(repoInstallLogs.join("\n"), /setup:local-cert/);

      const launcherShell = readFileSync(path.join(PROJECT_ROOT, "双击安装.command"), "utf8");
      assert.match(launcherShell, /\[ -t 0 \] && \[ -t 1 \]/u);
      assert.match(launcherShell, /install-agy\.mjs" --open-permissions/u);
    });
  } finally {
    rmSync(fakeAppRoot, { recursive: true, force: true });
  }
});

test("Broker HTTP permission routes handle accessibility, all, openSettings, and disconnected helper fallback", async () => {
  const sock = path.join(tmpdir(), `cua-perm-routes-${process.pid}-${Date.now()}.sock`);
  const token = "perm-route-test-token";
  let helperConnected = true;
  const helperRequests = [];
  const settingsOpened = [];

  const fakeHelper = {
    get available() {
      return helperConnected;
    },
    async start() {
      return this.getDiagnostics();
    },
    getDiagnostics() {
      return {
        available: helperConnected,
        videoAvailable: helperConnected,
        authenticated: helperConnected,
        pid: helperConnected ? 12345 : null,
        bundleId: "io.codexstyle.cua.desktop-helper.dev",
        reason: helperConnected ? null : "helper_disconnected",
        capabilities: {
          screenRecordingPreflight: false,
          inputMonitoringPreflight: false,
          accessibilityTrusted: false,
          mouseTapActive: false,
          keyTapActive: false,
          hotkeyActive: false,
          fallbackReason: "input_monitoring_not_granted",
        },
      };
    },
    async setTakeoverTargets() {
      return true;
    },
    async resetTakeoverLatch() {
      return true;
    },
    async requestPermission(kind) {
      helperRequests.push(kind);
      return { granted: false, kind, capabilities: this.getDiagnostics().capabilities };
    },
    async close() {},
  };

  const fakePeer = {
    child: null,
    isConnected: false,
    async callTool() {
      return { content: [{ type: "text", text: "[]" }] };
    },
    async close() {},
  };
  const fakeAxBridge = {
    pid: null,
    async checkPermissions() {
      return { platform: "darwin", accessibility: false, screenRecording: false };
    },
    async close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: token,
    socketPath: sock,
    actionPeer: fakePeer,
    streamPeer: fakePeer,
    axBridge: fakeAxBridge,
    desktopHelperClient: fakeHelper,
    permissionsFn: async () => ({ platform: "darwin", accessibility: false, screenRecording: false }),
    openPermissionSettingsFn: async (kind) => {
      settingsOpened.push(kind);
      return {
        ok: true,
        kind,
        labelZh: kind,
        settingsUrl: getPermissionSettingsUrl(kind),
      };
    },
    focusController: {
      async getFrontmostApp() {
        return null;
      },
      async restoreFrontmostApp() {
        return true;
      },
      sweepDelaysMs: [],
    },
  });

  const { webPort } = await broker.start();
  const postJson = async (pathname, body) => {
    const res = await fetch(`http://127.0.0.1:${webPort}${pathname}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sidecar-Token": token,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    const rAx = await postJson("/api/permissions/request", {
      kind: "accessibility",
      openSettings: true,
    });
    assert.equal(rAx.status, 200);
    assert.equal(rAx.data.ok, true);
    assert.equal(rAx.data.openedSettings?.kind, "accessibility");

    const rAll = await postJson("/api/permissions/request", {
      kind: "all",
      openSettings: true,
    });
    assert.equal(rAll.status, 200);
    assert.equal(rAll.data.ok, true);
    assert.equal(rAll.data.openedSettings?.kind, "accessibility");
    assert.deepEqual(helperRequests, ["accessibility", "all"]);

    const rDirect = await postJson("/api/permissions/open-settings", {
      kind: "inputMonitoring",
    });
    assert.equal(rDirect.status, 200);
    assert.equal(rDirect.data.ok, true);
    assert.equal(rDirect.data.kind, "inputMonitoring");

    const rBad = await postJson("/api/permissions/open-settings", {
      kind: "microphone",
    });
    assert.equal(rBad.status, 400);
    assert.equal(rBad.data.ok, false);

    // Disconnected helper flow
    helperConnected = false;
    const rDisconnectedNoOpen = await postJson("/api/permissions/request", {
      kind: "all",
      openSettings: false,
    });
    assert.equal(rDisconnectedNoOpen.status, 400);
    assert.equal(rDisconnectedNoOpen.data.ok, false);

    const rDisconnectedOpen = await postJson("/api/permissions/request", {
      kind: "all",
      openSettings: true,
    });
    assert.equal(rDisconnectedOpen.status, 200);
    assert.equal(rDisconnectedOpen.data.ok, true);
    assert.equal(rDisconnectedOpen.data.openedSettings?.kind, "accessibility");

    const rDisconnectedDirect = await postJson("/api/permissions/open-settings", {
      kind: "screenRecording",
    });
    assert.equal(rDisconnectedDirect.status, 200);
    assert.equal(rDisconnectedDirect.data.ok, true);
    assert.equal(rDisconnectedDirect.data.kind, "screenRecording");

    assert.deepEqual(settingsOpened, [
      "accessibility",
      "accessibility",
      "inputMonitoring",
      "accessibility",
      "screenRecording",
    ]);
  } finally {
    await broker.close();
  }
});

test("CUADesktopHelper --check-permissions emits structured JSON without prompting", async () => {
  if (process.platform !== "darwin") return;
  const binPath = DESKTOP_HELPER_BIN_PATH;
  const { stdout } = await execFileAsync(binPath, ["--check-permissions"], { timeout: 5000 });
  const parsed = JSON.parse(String(stdout || "").trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.registered, false);
  assert.equal(typeof parsed.accessibility, "boolean");
  assert.equal(typeof parsed.screenRecording, "boolean");
  assert.equal(typeof parsed.inputMonitoring, "boolean");
  assert.equal(Array.isArray(parsed.missing), true);
  assert.equal(readFileSync(path.join(PROJECT_ROOT, "src", "ui", "index.html"), "utf8").includes(".innerHTML"), false);
});

function createFakeRuntimeTree(rootDir, { version = "1.1.6", marker = "v1" } = {}) {
  mkdirSync(path.join(rootDir, "src", "ui"), { recursive: true });
  mkdirSync(path.join(rootDir, "native-runtime", "CUADesktopHelper.app", "Contents", "MacOS"), {
    recursive: true,
  });
  writeFileSync(path.join(rootDir, "package.json"), JSON.stringify({ name: "cua-test", version }, null, 2));
  for (const rel of RUNTIME_FINGERPRINT_FILES) {
    writeFileSync(path.join(rootDir, rel), `// ${rel} :: ${marker}\n`);
  }
  writeFileSync(
    path.join(rootDir, "native-runtime", "CUADesktopHelper.app", "Contents", "MacOS", "CUADesktopHelper"),
    "#!/bin/sh\nexit 0\n",
    { mode: 0o755 }
  );
  return rootDir;
}

test("P1-3: parseCodesignOutput reports unknown on empty/unparseable metadata and runDoctor checks all drift/signing states without side effects", async () => {
  // 1. Unknown codesign classification must NEVER misreport local_cert
  const emptyParsed = parseCodesignOutput("");
  assert.equal(emptyParsed.signingMode, "unknown");
  assert.equal(emptyParsed.adhoc, false);
  assert.deepEqual(emptyParsed.authorities, []);

  const garbageParsed = parseCodesignOutput("Executable=/tmp/foo\nFormat=app bundle\n");
  assert.equal(garbageParsed.signingMode, "unknown");

  // 2. CLI arg parsing keeps --check-only intact and routes --doctor separately
  assert.deepEqual(parseCliArgs(["--check-only"]), {
    kind: "all",
    register: false,
    open: false,
    doctor: false,
  });
  assert.deepEqual(parseCliArgs(["--doctor"]), {
    kind: "all",
    register: true,
    open: true,
    doctor: true,
  });

  const work = mkdtempSync(path.join("/tmp", "cua-p13-doc-"));
  try {
    const sourceDir = createFakeRuntimeTree(path.join(work, "source"), { version: "1.1.6", marker: "same" });
    const installDir = createFakeRuntimeTree(path.join(work, "install"), { version: "1.1.6", marker: "same" });
    const thirdDir = createFakeRuntimeTree(path.join(work, "third"), { version: "1.1.6", marker: "third" });
    const linkSource = path.join(work, "link-source");
    const linkInstall = path.join(work, "link-install");
    symlinkSync(sourceDir, linkSource);
    symlinkSync(installDir, linkInstall);

    const expectedFp = computeRuntimeFingerprint(installDir);
    assert.ok(expectedFp);
    const secretToken = "SECRET_UI_TOKEN_P13_DO_NOT_LEAK";
    const validSign = async () => ({
      valid: true,
      adhoc: false,
      signingMode: "local_cert",
      identifier: "io.codexstyle.cua.desktop-helper.dev",
      teamId: null,
      authorities: [DEFAULT_LOCAL_CODESIGN_IDENTITY],
      cdhash: "abcd1234",
    });

    // 3. Symlinked paths with matching content & identity -> OK (no false mismatch/drift)
    const okLogs = [];
    const okRes = await runDoctor({
      platform: "darwin",
      repoRoot: linkSource,
      installDir: linkInstall,
      socketPath: path.join(work, "unused.sock"),
      querySidecarInfoFn: async () => ({
        webPort: 61234,
        uiToken: secretToken,
        brokerPid: 4242,
        brokerBootId: "boot-ok",
        runtimeDir: linkInstall,
        packageVersion: "1.1.6",
        runtimeFingerprint: expectedFp,
        helperPath: path.join(linkInstall, "native-runtime", "CUADesktopHelper.app"),
        helperConnected: true,
      }),
      inspectCodesignFn: validSign,
      log: (line) => okLogs.push(String(line)),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, "OK");
    assert.deepEqual(okRes.codes, ["OK"]);
    assert.equal(okLogs.join("\n").includes(secretToken), false);
    assert.equal(JSON.stringify(okRes).includes(secretToken), false);

    // 4. Same version + different core file content -> SOURCE_INSTALL_DRIFT
    writeFileSync(path.join(sourceDir, "src", "constants.mjs"), "// modified same version\n");
    const sameVerDrift = await runDoctor({
      platform: "darwin",
      repoRoot: sourceDir,
      installDir,
      querySidecarInfoFn: async () => ({
        webPort: 61234,
        uiToken: secretToken,
        brokerPid: 4242,
        brokerBootId: "boot-1",
        runtimeDir: installDir,
        packageVersion: "1.1.6",
        runtimeFingerprint: expectedFp,
        helperPath: path.join(installDir, "native-runtime", "CUADesktopHelper.app"),
        helperConnected: true,
      }),
      inspectCodesignFn: validSign,
      log: () => {},
    });
    assert.equal(sameVerDrift.status, "SOURCE_INSTALL_DRIFT");

    // 5. Different version + 3 distinct paths + multi-issue printing
    writeFileSync(path.join(sourceDir, "package.json"), JSON.stringify({ name: "cua-test", version: "1.2.0" }));
    const multiLogs = [];
    const multiRes = await runDoctor({
      platform: "darwin",
      repoRoot: sourceDir,
      installDir,
      querySidecarInfoFn: async () => ({
        webPort: 61234,
        uiToken: secretToken,
        brokerPid: 4242,
        brokerBootId: "boot-3path",
        runtimeDir: thirdDir,
        packageVersion: "1.1.6",
        runtimeFingerprint: computeRuntimeFingerprint(thirdDir),
        helperPath: path.join(thirdDir, "native-runtime", "CUADesktopHelper.app"),
        helperConnected: true,
      }),
      inspectCodesignFn: validSign,
      log: (line) => multiLogs.push(String(line)),
    });
    assert.equal(multiRes.codes.includes("RUNTIME_DIR_MISMATCH"), true);
    assert.equal(multiRes.codes.includes("SOURCE_INSTALL_DRIFT"), true);
    assert.match(multiLogs.join("\n"), /RUNTIME_DIR_MISMATCH/);
    assert.match(multiLogs.join("\n"), /SOURCE_INSTALL_DRIFT/);
    assert.equal(multiLogs.join("\n").includes(secretToken), false);

    // 6. Post-start file replacement on broker runtimeDir -> BROKER_RESTART_REQUIRED
    writeFileSync(path.join(thirdDir, "src", "state-verifier.mjs"), "// replaced after startup\n");
    const staleRestartRes = await runDoctor({
      platform: "darwin",
      repoRoot: sourceDir,
      installDir: sourceDir,
      expectedRuntimeDir: thirdDir,
      querySidecarInfoFn: async () => ({
        webPort: 61234,
        uiToken: secretToken,
        brokerPid: 4242,
        brokerBootId: "boot-stale",
        runtimeDir: thirdDir,
        packageVersion: "1.1.6",
        runtimeFingerprint: "0".repeat(64),
        helperPath: path.join(thirdDir, "native-runtime", "CUADesktopHelper.app"),
        helperConnected: true,
      }),
      inspectCodesignFn: validSign,
      log: () => {},
    });
    assert.equal(staleRestartRes.status, "BROKER_RESTART_REQUIRED");

    // 7. Legacy broker missing runtime identity fields -> LEGACY_BROKER
    const legacyRes = await runDoctor({
      platform: "darwin",
      repoRoot: sourceDir,
      installDir: sourceDir,
      querySidecarInfoFn: async () => ({ webPort: 61234, uiToken: secretToken, brokerBootId: "old" }),
      inspectCodesignFn: validSign,
      log: () => {},
    });
    assert.equal(legacyRes.status, "LEGACY_BROKER");

    // 8. Signing modes: adhoc, developer_id, unknown, and invalid
    for (const [mode, signPayload, expectedStatus] of [
      ["adhoc", { valid: true, adhoc: true, signingMode: "adhoc", authorities: [], teamId: null }, "OK"],
      ["developer_id", { valid: true, adhoc: false, signingMode: "developer_id", teamId: "TEAM123", authorities: ["Developer ID Application: Test"] }, "OK"],
      ["unknown", { valid: true, adhoc: false, authorities: [], teamId: null }, "UNKNOWN"],
      ["invalid", { valid: false, error: `bad sig ${secretToken}` }, "HELPER_SIGNATURE_INVALID"],
    ]) {
      const signRes = await runDoctor({
        platform: "darwin",
        repoRoot: sourceDir,
        installDir: sourceDir,
        querySidecarInfoFn: async () => ({
          webPort: 61234,
          uiToken: secretToken,
          brokerPid: 4242,
          brokerBootId: "boot-sign",
          runtimeDir: sourceDir,
          packageVersion: "1.2.0",
          runtimeFingerprint: computeRuntimeFingerprint(sourceDir),
          helperPath: path.join(sourceDir, "native-runtime", "CUADesktopHelper.app"),
          helperConnected: true,
        }),
        inspectCodesignFn: async () => signPayload,
        log: () => {},
      });
      assert.equal(signRes.status, expectedStatus, `Expected ${expectedStatus} for mode ${mode}`);
      assert.equal(JSON.stringify(signRes).includes(secretToken), false);
      if (mode === "unknown") {
        assert.equal(signRes.helper.signingMode, "unknown");
      }
    }

    // 9. Broker offline via real BrokerRpcClient (autoSpawn: false, enableFallback: false) & CLI --doctor subprocess
    const offlineSock = path.join(work, "missing-broker.sock");
    const offlineLogs = [];
    const offlineRes = await runDoctor({
      platform: "darwin",
      repoRoot: sourceDir,
      installDir: sourceDir,
      socketPath: offlineSock,
      inspectCodesignFn: validSign,
      log: (line) => offlineLogs.push(String(line)),
    });
    assert.equal(offlineRes.status, "BROKER_OFFLINE");
    assert.equal(offlineRes.broker.online, false);

    const { stdout: cliOut } = await execFileAsync(
      process.execPath,
      [path.join(PROJECT_ROOT, "scripts", "open-permissions.mjs"), "--doctor"],
      {
        env: {
          ...process.env,
          HOME: path.join(work, "isolated-home"),
          AGY_CUA_BROKER_SOCK: offlineSock,
        },
        timeout: 8000,
      }
    );
    assert.match(cliOut, /BROKER_OFFLINE/);
    assert.equal(cliOut.includes("uiToken"), false);

    // 10. RPC exception path containing token=DEMO_FAKE_TOKEN must never leak secret in logs or returned issues
    const leakLogs = [];
    const leakRes = await runDoctor({
      platform: "darwin",
      repoRoot: sourceDir,
      installDir: sourceDir,
      socketPath: offlineSock,
      querySidecarInfoFn: async () => {
        const err = new Error("RPC failed at http://127.0.0.1:9999/?token=DEMO_FAKE_TOKEN&x=1");
        err.code = "EPROTO";
        throw err;
      },
      inspectCodesignFn: async () => ({
        valid: false,
        adhoc: false,
        signingMode: "unknown",
        error: "codesign failed uiToken=DEMO_FAKE_TOKEN_2",
      }),
      log: (line) => leakLogs.push(String(line)),
    });
    assert.equal(leakLogs.join("\n").includes("DEMO_FAKE_TOKEN"), false);
    assert.equal(JSON.stringify(leakRes).includes("DEMO_FAKE_TOKEN"), false);
    assert.ok(leakRes.issues.some((i) => i.code === "UNKNOWN" && i.message.includes("EPROTO")));

    // 10b. Token embedded in dynamic broker fields (e.g. runtimeFingerprint / helperPath) is redacted before log truncation & in return object
    const fieldLeakLogs = [];
    const fieldSecret = "SUPERSECRETTOKEN9999";
    const fieldLeakRes = await runDoctor({
      platform: "darwin",
      repoRoot: sourceDir,
      installDir: sourceDir,
      socketPath: offlineSock,
      querySidecarInfoFn: async () => ({
        brokerPid: 999,
        brokerBootId: `boot-${fieldSecret}`,
        uiToken: fieldSecret,
        runtimeDir: sourceDir,
        packageVersion: "1.1.6",
        runtimeFingerprint: `${fieldSecret}abcdef`,
        helperPath: `/tmp/${fieldSecret}/CUADesktopHelper.app`,
        helperConnected: true,
      }),
      inspectCodesignFn: validSign,
      log: (line) => fieldLeakLogs.push(String(line)),
    });
    assert.equal(fieldLeakLogs.join("\n").includes("SUPERSECRET"), false);
    assert.equal(JSON.stringify(fieldLeakRes).includes(fieldSecret), false);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Block 2 (P1): sidecar/info probePermissions triggers resident probe on demand and runPermissionGuide prints multi-subject final report", async (t) => {
  const work = mkdtempSync(path.join("/tmp", "cua-p1-perm-b2-"));
  const helperRoot = path.join(work, "runtime");
  const { helperAppPath } = createSyntheticHelperBundle(path.join(helperRoot, "native-runtime"));
  const validSign = async () => ({
    valid: true,
    adhoc: false,
    signingMode: "local_cert",
    identifier: "io.codexstyle.cua.desktop-helper.dev",
    teamId: null,
    authorities: [DEFAULT_LOCAL_CODESIGN_IDENTITY],
    cdhash: "abcd1234",
  });

  try {
    await t.test("13+14: live Broker sidecar/info({ probePermissions: true }) calls helper.probe() while default sidecar/info skips it, and distinguishes fresh vs resident capabilities", async () => {
      const sock = path.join(work, "b2-live.sock");
      let probeCalls = 0;
      let residentCaps = {
        screenRecordingPreflight: false,
        inputMonitoringPreflight: false,
        accessibilityTrusted: false,
        mouseTapActive: false,
        keyTapActive: false,
        hotkeyActive: false,
        fallbackReason: "input_monitoring_not_granted",
      };
      let helperAvailable = true;
      let probeShouldThrow = false;
      const fakeHelper = {
        appPath: helperAppPath,
        get available() {
          return helperAvailable;
        },
        async start() {
          return this.getDiagnostics();
        },
        getDiagnostics() {
          return {
            available: helperAvailable,
            videoAvailable: helperAvailable && residentCaps.screenRecordingPreflight,
            authenticated: helperAvailable,
            pid: helperAvailable ? 54321 : null,
            appPath: helperAppPath,
            bundleId: "io.codexstyle.cua.desktop-helper.dev",
            reason: helperAvailable ? null : "helper_disconnected",
            capabilities: { ...residentCaps },
          };
        },
        async probe() {
          probeCalls += 1;
          if (probeShouldThrow) {
            throw new Error("probe_timed_out");
          }
          return this.getDiagnostics();
        },
        async setTakeoverTargets() {
          return true;
        },
        async resetTakeoverLatch() {
          return true;
        },
        async close() {},
      };
      const fakePeer = {
        child: null,
        isConnected: false,
        async callTool() {
          return { content: [{ type: "text", text: "[]" }] };
        },
        async close() {},
      };
      const broker = new ComputerUseBrokerServer({
        webPort: 0,
        uiToken: "SECRET_B2_TOKEN_DO_NOT_LEAK",
        socketPath: sock,
        actionPeer: fakePeer,
        streamPeer: fakePeer,
        axBridge: {
          pid: null,
          async checkPermissions() {
            return { platform: "darwin", accessibility: true, screenRecording: true };
          },
          async close() {},
        },
        desktopHelperClient: fakeHelper,
        permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
        focusController: {
          async getFrontmostApp() {
            return null;
          },
          async restoreFrontmostApp() {
            return true;
          },
          sweepDelaysMs: [],
        },
      });
      await broker.start();

      const client = new BrokerRpcClient({ socketPath: sock, autoSpawn: false, enableFallback: false });
      try {
        // Default sidecar/info must NOT invoke helper.probe() or attach permissionsReport
        const defaultInfo = await client.request("sidecar/info", {});
        assert.equal(probeCalls, 0);
        assert.equal(defaultInfo.permissionsReport, undefined);

        // Explicit probePermissions: true invokes helper.probe() once and attaches permissionsReport
        const probedInfo = await client.request("sidecar/info", { probePermissions: true });
        assert.equal(probeCalls, 1);
        assert.equal(probedInfo.permissionsReport.version, 2);
        assert.equal(probedInfo.permissionsReport.components.desktopHelper.status, "baseline");

        // 14a: Fresh Helper ✅ vs Resident Helper ❌ -> restartRecommended=true, warns to restart, never kills Broker
        const staleLogs = [];
        const resStale = await runPermissionGuide({
          platform: "darwin",
          helperAppPath,
          socketPath: sock,
          register: false,
          open: false,
          log: (l) => staleLogs.push(String(l)),
          inspectCodesignFn: validSign,
          desktopHelperClientFactory: makeFakeHelperClientFactory({
            getState: () => ({ accessibility: true, screenRecording: true, inputMonitoring: true }),
          }),
        });
        assert.equal(resStale.ok, true);
        assert.equal(probeCalls, 2);
        assert.equal(resStale.brokerReport.online, true);
        assert.equal(resStale.brokerReport.state, "restart_required");
        assert.equal(resStale.brokerReport.restartRecommended, true);
        const staleText = staleLogs.join("\n");
        assert.match(staleText, /尚未刷新缓存|重启 Broker/);
        assert.match(staleText, /Open Computer Use\.app/);
        assert.match(staleText, /当前宿主/);
        assert.equal(staleText.includes("SECRET_B2_TOKEN_DO_NOT_LEAK"), false);
        assert.equal(JSON.stringify(resStale).includes("SECRET_B2_TOKEN_DO_NOT_LEAK"), false);

        // 14b: Resident preflight ✅ but mouseTap/keyTap inactive -> state="tap_inactive", warns
        residentCaps = {
          screenRecordingPreflight: true,
          inputMonitoringPreflight: true,
          accessibilityTrusted: true,
          mouseTapActive: false,
          keyTapActive: false,
          hotkeyActive: false,
          fallbackReason: "event_tap_failed",
        };
        const tapLogs = [];
        const resTapInactive = await runPermissionGuide({
          platform: "darwin",
          helperAppPath,
          socketPath: sock,
          register: false,
          open: false,
          log: (l) => tapLogs.push(String(l)),
          inspectCodesignFn: validSign,
          desktopHelperClientFactory: makeFakeHelperClientFactory({
            getState: () => ({ accessibility: true, screenRecording: true, inputMonitoring: true }),
          }),
        });
        assert.equal(resTapInactive.brokerReport.state, "tap_inactive");
        assert.equal(resTapInactive.brokerReport.restartRecommended, true);
        assert.match(tapLogs.join("\n"), /事件监听未就绪/);

        // 14c: Resident preflight ✅ & taps active -> synced_enhanced, no restart needed
        residentCaps = {
          screenRecordingPreflight: true,
          inputMonitoringPreflight: true,
          accessibilityTrusted: true,
          mouseTapActive: true,
          keyTapActive: true,
          hotkeyActive: true,
          fallbackReason: null,
        };
        const syncedLogs = [];
        const resSynced = await runPermissionGuide({
          platform: "darwin",
          helperAppPath,
          socketPath: sock,
          register: false,
          open: false,
          log: (l) => syncedLogs.push(String(l)),
          inspectCodesignFn: validSign,
          desktopHelperClientFactory: makeFakeHelperClientFactory({
            getState: () => ({ accessibility: true, screenRecording: true, inputMonitoring: true }),
          }),
        });
        assert.equal(resSynced.brokerReport.state, "synced_enhanced");
        assert.equal(resSynced.brokerReport.restartRecommended, false);
        assert.match(syncedLogs.join("\n"), /无需重启/);

        // 13b: sidecar/info({ probePermissions: true }) degrades safely when helper.probe() throws or helper is unavailable
        probeShouldThrow = true;
        const throwProbeInfo = await client.request("sidecar/info", { probePermissions: true });
        assert.equal(throwProbeInfo.permissionsReport.version, 2);
        assert.equal(throwProbeInfo.permissionsReport.components.desktopHelper.status, "enhanced");
        probeShouldThrow = false;

        helperAvailable = false;
        const callsBeforeUnavailable = probeCalls;
        const unavailProbeInfo = await client.request("sidecar/info", { probePermissions: true });
        assert.equal(probeCalls, callsBeforeUnavailable, "Unavailable helper must not invoke probe()");
        assert.equal(unavailProbeInfo.permissionsReport.components.desktopHelper.status, "unavailable");
      } finally {
        await client.close();
        await broker.close();
      }
    });

    await t.test("14d+15: Broker offline never spawns, legacy broker & drift & host/OCU degraded report honestly", async () => {
      // 15a: Default socket under NODE_TEST_CONTEXT skips querying developer's live Broker
      const resTestCtxSkip = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: false,
        open: false,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({ accessibility: true, screenRecording: true, inputMonitoring: true }),
        }),
      });
      assert.equal(resTestCtxSkip.brokerReport.offline, true);
      assert.equal(resTestCtxSkip.brokerReport.skippedInTestContext, true);

      // 15b: Offline socket via real BrokerRpcClient (autoSpawn: false) & via env.AGY_CUA_BROKER_SOCK -> offline without spawning
      const offlineSock = path.join(work, "nonexistent-b2.sock");
      const offlineLogs = [];
      const resOffline = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        socketPath: offlineSock,
        register: false,
        open: false,
        log: (l) => offlineLogs.push(String(l)),
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({ accessibility: true, screenRecording: true, inputMonitoring: true }),
        }),
      });
      assert.equal(resOffline.ok, true);
      assert.equal(resOffline.brokerReport.online, false);
      assert.equal(resOffline.brokerReport.offline, true);
      assert.equal(resOffline.brokerReport.skippedInTestContext, undefined);
      assert.equal(resOffline.brokerReport.state, "offline");
      assert.match(offlineLogs.join("\n"), /Broker 当前离线（未自动拉起）/);

      const resEnvSock = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        env: { AGY_CUA_BROKER_SOCK: offlineSock },
        register: false,
        open: false,
        log: () => {},
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({ accessibility: true, screenRecording: true, inputMonitoring: true }),
        }),
      });
      assert.equal(resEnvSock.brokerReport.offline, true);
      assert.equal(resEnvSock.brokerReport.skippedInTestContext, undefined);

      // Drift + degraded host/OCU via injected probeBrokerFn
      const driftDir = createFakeRuntimeTree(path.join(work, "drift-runtime"), { version: "1.1.6", marker: "old" });
      const driftedLogs = [];
      const resDrift = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        expectedRuntimeDir: helperRoot,
        register: false,
        open: false,
        log: (l) => driftedLogs.push(String(l)),
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({ accessibility: true, screenRecording: true, inputMonitoring: true }),
        }),
        probeBrokerFn: async ({ probePermissions }) => {
          assert.equal(probePermissions, true);
          return {
            brokerPid: 8888,
            uiToken: "SECRET_DRIFT_TOK",
            runtimeDir: driftDir,
            packageVersion: "1.1.6",
            runtimeFingerprint: "deadbeef".repeat(8),
            helperPath: path.join(driftDir, "native-runtime", "CUADesktopHelper.app"),
            helperConnected: true,
            permissionsReport: {
              version: 2,
              hostContext: { host: "paseo", hostAppName: "Paseo.app", standalone: true },
              components: {
                ocuAction: { status: "degraded", lastError: "ax_denied" },
                ocuStream: { status: "unprobed" },
                jxa: { host: "paseo", hostAppName: "Paseo.app", accessibility: false, screenRecording: false },
                desktopHelper: {
                  status: "enhanced",
                  capabilities: {
                    accessibilityTrusted: true,
                    screenRecordingPreflight: true,
                    inputMonitoringPreflight: true,
                    mouseTapActive: true,
                    keyTapActive: true,
                    hotkeyActive: true,
                  },
                },
              },
            },
          };
        },
      });
      assert.equal(resDrift.brokerReport.driftDetected, true);
      assert.equal(resDrift.brokerReport.driftReasons.runtimeDirMismatch, true);
      assert.equal(resDrift.brokerReport.driftReasons.helperPathMismatch, true);
      assert.equal(resDrift.brokerReport.driftReasons.fingerprintDrift, true);
      const driftOut = driftedLogs.join("\n");
      assert.match(driftOut, /存在路径或源码漂移/);
      assert.match(driftOut, /Paseo\.app/);
      assert.match(driftOut, /❌ 异常 \(ax_denied\)/);
      assert.equal(driftOut.includes("SECRET_DRIFT_TOK"), false);

      // Legacy broker lacking permissionsReport
      const legacyLogs = [];
      const resLegacy = await runPermissionGuide({
        platform: "darwin",
        helperAppPath,
        register: false,
        open: false,
        log: (l) => legacyLogs.push(String(l)),
        inspectCodesignFn: validSign,
        desktopHelperClientFactory: makeFakeHelperClientFactory({
          getState: () => ({ accessibility: true, screenRecording: true, inputMonitoring: true }),
        }),
        probeBrokerFn: async () => ({
          brokerPid: 7777,
          runtimeDir: helperRoot,
          helperConnected: true,
        }),
      });
      assert.equal(resLegacy.brokerReport.legacy, true);
      assert.equal(resLegacy.brokerReport.restartRecommended, true);
      assert.match(legacyLogs.join("\n"), /旧版本/);
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
