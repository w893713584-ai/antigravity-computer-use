import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { BRIDGE_JXA_SOURCE, PersistentAxBridge } from "../src/ax-bridge.mjs";
import { AtomicActExecutor } from "../src/act-executor.mjs";
import { ComputerUseBrokerServer } from "../src/broker-sidecar.mjs";
import { BrokerRpcClient } from "../src/broker-client.mjs";
import { SCRIPT_RUNNER_BIN_PATH } from "../src/constants.mjs";
import {
  ActionMetricsRegistry,
  ACTION_METRIC_UNKNOWN_REASONS,
} from "../src/action-metrics.mjs";
import { TakeoverAbortedError, TakeoverController } from "../src/takeover-controller.mjs";
import {
  buildVerifyInternalError,
  evaluateObservationPredicates,
  extractVerificationDecisionSummary,
  isCanonicalVerifyBundleId,
  legacyExpectToPredicates,
  validateMcpVerifyStateArgs,
  verifyWindowState,
} from "../src/state-verifier.mjs";

function makeObserveWindowJxaHarness({
  trusted = true,
  pid = 5150,
  bundleId = "com.example.App",
  launchTs = 100.0,
  windows = [],
  failWindowsReadCode = 0,
  getRunningIdent = null,
  runningApplications = [],
} = {}) {
  const jxaSrc = BRIDGE_JXA_SOURCE.slice(0, BRIDGE_JXA_SOURCE.indexOf("var stdin = $.NSFileHandle"));
  const cfStrToken = { __cfType: "string" };
  let uptime = 10.0;

  const $ = {
    AXUIElementCreateSystemWide: () => ({ __kind: "sys" }),
    AXUIElementSetMessagingTimeout: () => {},
    AXUIElementCreateApplication: (reqPid) => ({ __kind: "app", pid: reqPid }),
    AXIsProcessTrusted: () => trusted,
    CGPreflightScreenCaptureAccess: () => true,
    CFStringGetTypeID: () => 7,
    CFArrayGetCount: (arr) => (Array.isArray(arr) ? arr.length : 0),
    CFArrayGetValueAtIndex: (arr, idx) => (Array.isArray(arr) ? arr[idx] : null),
    CFGetTypeID: () => cfStrToken.__typeId || 0,
    CFRelease: () => {},
    CFCopyDescription: (v) => String(v?.__desc || ""),
    _AXUIElementGetWindow: (el, outRef) => {
      if (el && Number(el.wid) > 0) {
        outRef[0] = Number(el.wid);
        return 0;
      }
      return -25205;
    },
    AXUIElementCopyAttributeValue: (el, attr, outRef) => {
      if (!el) return -25202;
      if (el.__kind === "app") {
        if (attr === "AXFocusedWindow" || attr === "AXMainWindow") {
          const w = windows.find((x) => x.wid === el.__focusedWid) || windows[0] || null;
          if (!w) return -25212;
          outRef[0] = w;
          return 0;
        }
        if (attr === "AXWindows") {
          if (failWindowsReadCode !== 0) return failWindowsReadCode;
          outRef[0] = windows;
          return 0;
        }
        return -25205;
      }
      if (el.failAttrs && el.failAttrs[attr] !== undefined) {
        return el.failAttrs[attr];
      }
      if (attr === "AXRole") {
        outRef[0] = el.role || "AXUnknown";
        return 0;
      }
      if (attr === "AXRoleDescription") {
        if (!el.roleDesc) return -25205;
        outRef[0] = el.roleDesc;
        return 0;
      }
      if (attr === "AXSubrole") {
        if (!el.subrole) return -25205;
        outRef[0] = el.subrole;
        return 0;
      }
      if (attr === "AXTitle") {
        if (el.title === undefined || el.title === null) return -25212;
        outRef[0] = el.title;
        return 0;
      }
      if (attr === "AXDescription") {
        if (!el.description) return -25205;
        outRef[0] = el.description;
        return 0;
      }
      if (attr === "AXHelp") {
        if (!el.help) return -25205;
        outRef[0] = el.help;
        return 0;
      }
      if (attr === "AXIdentifier" || attr === "AXDOMIdentifier") {
        if (!el.identifier) return -25205;
        outRef[0] = el.identifier;
        return 0;
      }
      if (attr === "AXEnabled") {
        if (el.enabled === undefined) return -25205;
        outRef[0] = el.enabled;
        return 0;
      }
      if (attr === "AXValue") {
        if (el.onReadValue) el.onReadValue();
        if (el.value === undefined) return -25212;
        outRef[0] = el.value;
        return 0;
      }
      if (attr === "AXChildren") {
        if (!el.children) return -25212;
        outRef[0] = el.children;
        return 0;
      }
      if (attr === "AXRows") {
        if (!el.rows) return -25205;
        outRef[0] = el.rows;
        return 0;
      }
      if (attr === "AXVisibleRows") {
        if (!el.visibleRows) return -25205;
        outRef[0] = el.visibleRows;
        return 0;
      }
      if (attr === "AXPosition") {
        if (!el.bounds) return -25205;
        outRef[0] = { __desc: `{x: ${el.bounds.x}, y: ${el.bounds.y}}` };
        return 0;
      }
      if (attr === "AXSize") {
        if (!el.bounds) return -25205;
        outRef[0] = { __desc: `{w: ${el.bounds.width}, h: ${el.bounds.height}}` };
        return 0;
      }
      return -25205;
    },
    NSProcessInfo: {
      processInfo: {
        get systemUptime() {
          uptime += 0.001;
          return uptime;
        },
      },
    },
    NSRunningApplication: {
      runningApplicationWithProcessIdentifier: (reqPid) => {
        if (typeof getRunningIdent === "function") {
          const custom = getRunningIdent(reqPid);
          if (custom === null) return null;
          if (custom && typeof custom === "object") {
            return {
              isNil: () => false,
              terminated: Boolean(custom.terminated),
              processIdentifier: custom.pid ?? reqPid,
              bundleIdentifier:
                custom.bundleId === null
                  ? { isNil: () => true }
                  : { isNil: () => false, __val: custom.bundleId },
              launchDate:
                custom.launchTs === null
                  ? { isNil: () => true }
                  : { isNil: () => false, timeIntervalSince1970: custom.launchTs },
              executableURL: { isNil: () => false, lastPathComponent: "Example" },
            };
          }
        }
        return reqPid === pid
          ? {
              isNil: () => false,
              terminated: false,
              processIdentifier: pid,
              bundleIdentifier: { isNil: () => false, __val: bundleId },
              launchDate: { isNil: () => false, timeIntervalSince1970: launchTs },
              executableURL: { isNil: () => false, lastPathComponent: "Example" },
            }
          : null;
      },
    },
    NSWorkspace: {
      sharedWorkspace: {
        get runningApplications() {
          return wrapArray(
            runningApplications.map((item) => ({
              isNil: () => false,
              terminated: Boolean(item.terminated),
              processIdentifier: item.pid,
              bundleIdentifier:
                item.bundleId === null
                  ? { isNil: () => true }
                  : { isNil: () => false, __val: item.bundleId },
              localizedName:
                item.displayName === null
                  ? { isNil: () => true }
                  : { isNil: () => false, __val: item.displayName },
              launchDate:
                item.launchTs === null
                  ? { isNil: () => true }
                  : { isNil: () => false, timeIntervalSince1970: item.launchTs },
            }))
          );
        },
      },
    },
    NSMutableArray: { array: { addObject() {} } },
    NSArray: { arrayWithArray: (a) => a },
    CGWindowListCopyWindowInfo: () => [],
  };

  function wrapArray(v) {
    if (Array.isArray(v)) {
      return Object.assign([...v], {
        count: v.length,
        objectAtIndex(i) {
          return wrapArray(this[i]);
        },
      });
    }
    return v;
  }

  for (const w of windows) {
    const stack = [w];
    while (stack.length) {
      const n = stack.pop();
      if (Array.isArray(n.children)) {
        for (const c of n.children) stack.push(c);
        n.children = wrapArray(n.children);
      }
      if (Array.isArray(n.rows)) n.rows = wrapArray(n.rows);
      if (Array.isArray(n.visibleRows)) n.visibleRows = wrapArray(n.visibleRows);
    }
  }
  const origCopy = $.AXUIElementCopyAttributeValue;
  $.AXUIElementCopyAttributeValue = (el, attr, outRef) => {
    const code = origCopy(el, attr, outRef);
    if (code === 0 && Array.isArray(outRef[0])) {
      outRef[0] = wrapArray(outRef[0]);
    }
    return code;
  };

  const sandbox = {
    $: new Proxy($, {
      get(target, prop) {
        return prop in target ? target[prop] : undefined;
      },
    }),
    ObjC: {
      import() {},
      bindFunction() {},
      castRefToObject: (x) => x,
      unwrap: (x) => (x && x.__val !== undefined ? x.__val : x),
      deepUnwrap: (x) => x,
    },
    Ref: () => [null],
    $: null,
  };
  sandbox.$ = $.AXUIElementCopyAttributeValue
    ? Object.assign((v) => v, $)
    : $;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(jxaSrc, ctx);
  return {
    ctx,
    callObserve: (params) => ctx.handleObserveWindow(params),
    callFindRunningApp: (params) => ctx.handleFindRunningApp(params),
    setRunningApplications: (nextList) => {
      runningApplications = Array.isArray(nextList) ? nextList : [];
    },
    advanceUptime: (sec) => {
      uptime += sec;
    },
  };
}

test("M3 observe_window: WID lock, secure redaction, AXWebArea/AXReadError/node_limit, and empty complete observation", async () => {
  let secureValueReadCount = 0;
  const h = makeObserveWindowJxaHarness({
    pid: 5150,
    bundleId: "com.example.Notes",
    launchTs: 1234.5,
    windows: [
      {
        wid: 801,
        role: "AXWindow",
        title: "Secret Note",
        children: [
          { role: "AXStaticText", title: "Ready to Export" },
          {
            role: "AXSecureTextField",
            title: "Master Password",
            value: "SuperSecret999",
            onReadValue: () => {
              secureValueReadCount += 1;
            },
          },
          {
            role: "AXButton",
            title: "Submit",
            identifier: "btn-submit",
            enabled: true,
            bounds: { x: 10, y: 20, width: 80, height: 30 },
          },
        ],
      },
      {
        wid: 802,
        role: "AXWindow",
        title: "Web Drawer",
        children: [
          {
            role: "AXWebArea",
            title: "DOM",
            children: [{ role: "AXStaticText", title: "Rendered Item" }],
          },
        ],
      },
      {
        wid: 803,
        role: "AXWindow",
        title: "Empty Window",
        children: [],
      },
      {
        wid: 804,
        role: "AXWindow",
        title: "Broken Tree",
        children: [
          { role: "AXStaticText", title: "Visible Header" },
          { role: "AXGroup", failAttrs: { AXChildren: -25204 } },
        ],
      },
    ],
  });

  // 1. Complete clean window: secure value never read/returned, observations complete
  const res1 = h.callObserve({ pid: 5150, processToken: "5150:1234.500000", wid: 801 });
  assert.equal(res1.sourceTrusted, true);
  assert.equal(res1.walk_complete, true);
  assert.equal(res1.elements_complete, true);
  assert.equal(res1.observations_truncated, false);
  assert.deepEqual([...res1.incompleteReasons], []);
  assert.equal(res1.target.windowId, 801);
  assert.equal(secureValueReadCount, 0, "Secure field AXValue must never be read");
  const joined = JSON.stringify(res1);
  assert.equal(joined.includes("SuperSecret999"), false);
  assert.ok(res1.observations.some((r) => r.redacted === true));
  assert.ok(res1.observations.some((r) => r.text === "Ready to Export"));

  // 2. Empty window returns observations: [] (present), walk_complete: true
  const resEmpty = h.callObserve({ pid: 5150, wid: 803 });
  assert.equal(resEmpty.walk_complete, true);
  assert.equal(resEmpty.elements_complete, true);
  assert.deepEqual([...resEmpty.observations], []);

  // 3. AXWebArea marks unrealized_content (positive hits work, absence becomes unknown)
  const resWeb = h.callObserve({ pid: 5150, wid: 802 });
  assert.equal(resWeb.walk_complete, true);
  assert.equal(resWeb.elements_complete, false);
  assert.ok(resWeb.incompleteReasons.includes("unrealized_content"));
  assert.ok(resWeb.observations.some((r) => r.text === "Rendered Item"));

  // 4. AX read error (-25204) marks ax_read_error & walk_complete: false
  const resBroken = h.callObserve({ pid: 5150, wid: 804 });
  assert.equal(resBroken.walk_complete, false);
  assert.ok(resBroken.incompleteReasons.includes("ax_read_error"));

  // 5. Wrong WID -> window_mismatch and observations omitted
  const resMismatch = h.callObserve({ pid: 5150, wid: 9999 });
  assert.equal(resMismatch.walk_complete, false);
  assert.equal(resMismatch.observations, undefined);
  assert.ok(resMismatch.incompleteReasons.includes("window_mismatch"));

  // 6. Process token drift -> process_changed (and outTarget keeps REAL identity, never caller expectedToken/bundleId)
  const resTokenDrift = h.callObserve({
    pid: 5150,
    bundleId: "com.spoofed.Bundle",
    processToken: "5150:555.000000",
    wid: 801,
  });
  assert.equal(resTokenDrift.walk_complete, false);
  assert.ok(resTokenDrift.incompleteReasons.includes("process_changed"));
  assert.equal(resTokenDrift.target.bundleId, "com.example.Notes");
  assert.equal(resTokenDrift.target.processToken, "5150:1234.500000");
  assert.equal(resTokenDrift.target.windowId, null);

  // Dead PID never backfills caller expectedToken/bundleId
  const resDeadPid = h.callObserve({
    pid: 999999,
    bundleId: "com.spoofed.Bundle",
    processToken: "999999:1.0",
    wid: 801,
  });
  assert.equal(resDeadPid.walk_complete, false);
  assert.ok(resDeadPid.incompleteReasons.includes("process_changed"));
  assert.equal(resDeadPid.target.pid, null);
  assert.equal(resDeadPid.target.processToken, null);
  assert.equal(resDeadPid.target.bundleId, null);
  assert.equal(resDeadPid.target.windowId, null);

  // 7. node_limit truncation
  const resNodeCap = h.callObserve({ pid: 5150, wid: 801, maxNodes: 2 });
  assert.equal(resNodeCap.walk_complete, false);
  assert.ok(resNodeCap.incompleteReasons.includes("node_limit"));

  // 8. Untrusted AX
  const untrusted = makeObserveWindowJxaHarness({ trusted: false, pid: 5150, windows: [] });
  const resUntrusted = untrusted.callObserve({ pid: 5150, wid: 801 });
  assert.equal(resUntrusted.sourceTrusted, false);
  assert.equal(resUntrusted.observations, undefined);
  assert.deepEqual([...resUntrusted.incompleteReasons], ["untrusted_source"]);

  // 9. S7: PersistentAxBridge.observeWindow fail-closed branches never leak caller identity
  const disabledBridge = new PersistentAxBridge({ enabled: false });
  const disabledObs = await disabledBridge.observeWindow({
    pid: 5150,
    bundleId: "com.spoofed.Bundle",
    processToken: "5150:1",
    wid: 801,
  });
  assert.equal(disabledObs.sourceTrusted, false);
  assert.deepEqual(disabledObs.incompleteReasons, ["untrusted_source"]);
  assert.deepEqual(disabledObs.target, {
    bundleId: null,
    pid: null,
    processToken: null,
    windowId: null,
  });
  assert.equal(disabledObs.observations, undefined);

  const enabledBridge = new PersistentAxBridge({ enabled: true });
  for (const badPid of [0, -1, 1.5, Infinity]) {
    const badPidObs = await enabledBridge.observeWindow({
      pid: badPid,
      bundleId: "com.spoofed.Bundle",
      processToken: "5150:1",
      wid: 801,
    });
    assert.equal(badPidObs.sourceTrusted, false);
    assert.deepEqual(badPidObs.incompleteReasons, ["process_changed"]);
    assert.deepEqual(badPidObs.target, {
      bundleId: null,
      pid: null,
      processToken: null,
      windowId: null,
    });
  }
});

test("M3 StateVerifier: shared observation, incomplete negative -> unknown, stableSamples, and invalid args", async () => {
  const baseTarget = {
    bundleId: "com.example.App",
    pid: 200,
    processToken: "200:1",
    windowId: 55,
  };

  // 1. Complete observation satisfies mixed predicates on one shared sample
  const completeObs = {
    target: baseTarget,
    title: "Confirm Export",
    source: "native_ax",
    sourceTrusted: true,
    walk_complete: true,
    elements_complete: true,
    observations_truncated: false,
    observations: [{ kind: "text", role: "AXStaticText", text: "File Saved Successfully" }],
    elements: [{ role: "AXButton", title: "Done" }],
    incompleteReasons: [],
  };
  const evalOk = evaluateObservationPredicates(
    completeObs,
    [
      { kind: "window_title", match: "contains", text: "Export" },
      { kind: "text", match: "contains", text: "Saved", present: true },
      { kind: "any_text", match: "equals", texts: ["Missing", "File Saved Successfully"] },
      { kind: "element", role: "AXButton", name: "Done", present: true },
      { kind: "text", match: "contains", text: "Blocking Spinner", present: false },
    ],
    { expectedTarget: baseTarget }
  );
  assert.equal(evalOk.status, "satisfied");

  // 2. Incomplete / virtualized area: positive hit -> satisfied, missing -> unknown (never false satisfied/unsatisfied)
  const webIncompleteObs = {
    ...completeObs,
    elements_complete: false,
    incompleteReasons: ["unrealized_content"],
  };
  const evalWebPos = evaluateObservationPredicates(
    webIncompleteObs,
    [{ kind: "text", match: "contains", text: "Saved", present: true }],
    { expectedTarget: baseTarget }
  );
  assert.equal(evalWebPos.status, "satisfied");

  const evalWebNeg = evaluateObservationPredicates(
    webIncompleteObs,
    [{ kind: "text", match: "contains", text: "Blocking Spinner", present: false }],
    { expectedTarget: baseTarget }
  );
  assert.equal(evalWebNeg.status, "unknown");
  assert.equal(evalWebNeg.checks[0].reason, "unrealized_content");

  // 3. Mismatched windowId/processToken rejects even positive hit as unknown
  const evalWrongWid = evaluateObservationPredicates(
    { ...completeObs, target: { ...baseTarget, windowId: 99 } },
    [{ kind: "text", match: "contains", text: "Saved", present: true }],
    { expectedTarget: baseTarget }
  );
  assert.equal(evalWrongWid.status, "unknown");
  assert.equal(evalWrongWid.checks[0].reason, "window_mismatch");

  // 4. stableSamples defaults to 2 on present: false and catches transient flicker
  let sampleIdx = 0;
  let nowMs = 1000;
  const flickerSamples = [
    { ...completeObs, observations: [] }, // absent once
    { ...completeObs, observations: [{ kind: "text", role: "AXStaticText", text: "Loading..." }] }, // flickers back!
    { ...completeObs, observations: [] }, // absent again
    { ...completeObs, observations: [] }, // absent twice consecutively -> satisfied!
  ];
  const verifyFlicker = await verifyWindowState({
    expectedTarget: baseTarget,
    predicates: [{ kind: "text", match: "contains", text: "Loading", present: false }],
    timeoutMs: 2000,
    nowFn: () => nowMs,
    sleepFn: async (ms) => {
      nowMs += ms;
    },
    readObservation: async () => flickerSamples[Math.min(sampleIdx++, flickerSamples.length - 1)],
  });
  assert.equal(verifyFlicker.status, "satisfied");
  assert.equal(verifyFlicker.samples, 4);

  // 5. Expiry after only 1 positive sample when stableSamples=2 -> status: "unknown"
  sampleIdx = 0;
  nowMs = 1000;
  const verifyUnstableTimeout = await verifyWindowState({
    expectedTarget: baseTarget,
    predicates: [{ kind: "text", match: "contains", text: "Loading", present: false }],
    timeoutMs: 100,
    pollGapsMs: [120],
    nowFn: () => nowMs,
    sleepFn: async (ms) => {
      nowMs += ms;
    },
    readObservation: async () => ({ ...completeObs, observations: [] }),
  });
  assert.equal(verifyUnstableTimeout.status, "unknown");
  assert.equal(verifyUnstableTimeout.checks[0].reason, "insufficient_stable_samples");

  // 6. Invalid args enforcement
  await assert.rejects(
    verifyWindowState({
      readObservation: async () => completeObs,
      predicates: [{ kind: "text", match: "contains", text: "x", present: false }],
      timeoutMs: 0,
      stableSamples: 2,
    }),
    /INVALID_ARGS/
  );
  await assert.rejects(
    verifyWindowState({
      readObservation: async () => completeObs,
      windowId: 10,
      expectedTarget: baseTarget, // windowId 55
      predicates: [{ kind: "text", match: "contains", text: "x", present: true }],
    }),
    /INVALID_ARGS/
  );

  // 7. legacyExpectToPredicates rejects >8 predicates or >8 any_text BEFORE clicking in act
  const overAny = legacyExpectToPredicates({ any_text: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] });
  assert.equal(overAny.ok, false);
  let actClicks = 0;
  const actExec = new AtomicActExecutor({
    getActionPeer: () => ({ callTool: async () => ({ isError: false, content: [] }) }),
    registry: { getMeta: () => null },
    actionExecutor: {
      executeActClick: async () => {
        actClicks += 1;
        return { delivered: true, clicksSent: 1 };
      },
    },
    takeoverController: new TakeoverController(),
    checkAppRunning: async () => ({ running: true }),
    safeGetAppState: async () => ({ isError: false, content: [] }),
    processQueryResult: () => ({}),
  });
  const tooManyRes = await actExec.execute({
    app: "com.example.App",
    target: { text: "Export" },
    expect: {
      all_text: ["a", "b", "c", "d", "e", "f", "g", "h", "i"],
    },
  });
  assert.equal(tooManyRes.isError, true);
  assert.equal(tooManyRes.code, "INVALID_ACT_ARGS");
  assert.equal(tooManyRes.structuredContent?.dispatch, "not_sent");
  assert.equal(actClicks, 0);
});

test("M3 CUAScriptRunner REPL app.verifyState runs in-sandbox and releases Broker queue between samples", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("CUAScriptRunner sandbox test requires macOS");
    return;
  }
  const sock = path.join(tmpdir(), `cua-verify-repl-${process.pid}-${Date.now()}.sock`);
  let observeCalls = 0;
  const target = {
    bundleId: "com.example.Editor",
    pid: process.pid,
    processToken: `${process.pid}:10.000000`,
    windowId: 303,
  };
  const peer = {
    async listTools() {
      return { tools: [{ name: "list_apps" }, { name: "get_app_state" }, { name: "query" }] };
    },
    async callTool(name) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: `Editor — com.example.Editor (pid ${process.pid}) [running]` }],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };
  let forceShiftOnSecond = false;
  const bridge = {
    enabled: true,
    async checkPermissions() {
      return { accessibility: true, screenRecording: true };
    },
    async getProcessInfo(pid) {
      return { alive: true, guiApp: true, pid, bundleId: target.bundleId, processToken: target.processToken };
    },
    async findRunningApp() {
      return { alive: true, pid: target.pid, bundleId: target.bundleId, processToken: target.processToken };
    },
    async getFocusedWindowInfo() {
      return { wid: 303, title: "Doc", windowIds: [303], windowBounds: { x: 0, y: 0, width: 900, height: 600 } };
    },
    async observeWindow({ pid, wid }) {
      observeCalls += 1;
      const effectiveWid = forceShiftOnSecond && observeCalls >= 2 ? 404 : wid;
      return {
        target: { ...target, pid, windowId: effectiveWid },
        title: "Doc - Exported",
        source: "native_ax",
        sourceTrusted: true,
        walk_complete: true,
        elements_complete: true,
        observations_truncated: false,
        observations:
          observeCalls >= 2
            ? [{ kind: "text", role: "AXStaticText", text: "Export Finished" }]
            : [{ kind: "text", role: "AXStaticText", text: "Exporting..." }],
        elements: [{ role: "AXButton", title: "Close" }],
        incompleteReasons: [],
      };
    },
    async dropSnapshots() {
      return { ok: true };
    },
    async close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    socketPath: sock,
    infoPath: null,
    actionPeer: peer,
    streamPeer: peer,
    axBridge: bridge,
    launchHelperOnStart: false,
    scriptRunnerBinPath: SCRIPT_RUNNER_BIN_PATH,
    permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
    runningAppIdentityFn: async (appQuery) => {
      if (appQuery === "Safari") {
        return {
          alive: true,
          pid: process.pid + 5,
          bundleId: "com.apple.Safari",
          processToken: `${process.pid + 5}:safari`,
        };
      }
      if (appQuery === "UnresolvableApp") {
        return null;
      }
      if (appQuery === "EditorAlias" || appQuery === target.bundleId) {
        return {
          alive: true,
          pid: target.pid,
          bundleId: target.bundleId,
          processToken: target.processToken,
        };
      }
      return null;
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock, enableFallback: false });

  try {
    const out = await client.request("repl/run", {
      code: `
        var app = await cua.getApp("com.example.Editor", { initialState: false });
        var st = await app.verifyState({
          expectedTarget: {
            bundleId: "com.example.Editor",
            pid: ${process.pid},
            processToken: ${JSON.stringify(target.processToken)},
            windowId: 303
          },
          predicates: [
            { kind: "window_title", match: "contains", text: "Exported" },
            { kind: "text", match: "contains", text: "Export Finished", present: true },
            { kind: "text", match: "contains", text: "Exporting...", present: false }
          ],
          timeoutMs: 2500,
          stableSamples: 2
        });
        nodeRepl.write(JSON.stringify(st));
      `,
    });
    assert.equal(out.isError, false, `REPL verifyState failed: ${out.content?.[0]?.text}`);
    const parsed = JSON.parse(out.content.find((c) => c.text.startsWith("{")).text);
    assert.equal(parsed.status, "satisfied");
    assert.equal(parsed.target.windowId, 303);
    assert.ok(parsed.samples >= 3, `Expected at least 3 samples across transition + 2 stable, got ${parsed.samples}`);
    const snap = broker.actionMetrics.snapshot();
    assert.equal(snap.verifyBySource.repl.calls, 1);
    assert.equal(snap.verifyBySource.repl.firstSampleHit, 0);
    assert.equal(snap.verifyBySource.repl.unknown, 0);

    // P1-1: REPL app.verifyState without expectedTarget locks pinnedTarget on sample 1 and catches window shift
    observeCalls = 0;
    forceShiftOnSecond = true;
    const shiftOut = await client.request("repl/run", {
      code: `
        var stShift = await app.verifyState({
          predicates: [{ kind: "text", match: "contains", text: "Missing", present: false }],
          timeoutMs: 600,
          stableSamples: 2
        });
        nodeRepl.write(JSON.stringify(stShift));
      `,
    });
    assert.equal(shiftOut.isError, false, `REPL shift verify failed: ${shiftOut.content?.[0]?.text}`);
    const parsedShift = JSON.parse(shiftOut.content.find((c) => c.text.startsWith("{")).text);
    assert.equal(parsedShift.status, "unknown");
    assert.equal(parsedShift.checks[0].reason, "window_mismatch");
    assert.deepEqual(parsedShift.target, target);

    // S6: REPL ownership check with initialState: false covers alias, conflict, and unprovable app
    forceShiftOnSecond = false;
    observeCalls = 0;
    const aliasOut = await client.request("repl/run", {
      code: `
        var aliasApp = await cua.getApp("EditorAlias", { initialState: false });
        var aliasOk = await aliasApp.verifyState({
          expectedTarget: ${JSON.stringify(target)},
          predicates: [{ kind: "text", match: "contains", text: "Export Finished", present: true }],
          timeoutMs: 300
        });
        var unprovableApp = await cua.getApp("UnresolvableApp", { initialState: false });
        var unprovableOut = await unprovableApp.verifyState({
          expectedTarget: ${JSON.stringify(target)},
          predicates: [{ kind: "text", match: "contains", text: "Export Finished", present: true }],
          timeoutMs: 0
        });
        nodeRepl.write(JSON.stringify({ aliasOk, unprovableOut }));
      `,
    });
    assert.equal(aliasOut.isError, false, `REPL alias check failed: ${aliasOut.content?.[0]?.text}`);
    const parsedAlias = JSON.parse(aliasOut.content.find((c) => c.text.startsWith("{")).text);
    assert.equal(parsedAlias.aliasOk.status, "satisfied");
    assert.deepEqual(parsedAlias.aliasOk.target, target);
    assert.equal(parsedAlias.unprovableOut.status, "unknown");
    assert.equal(parsedAlias.unprovableOut.samples, 0);
    assert.equal(parsedAlias.unprovableOut.target, undefined);
    assert.equal(parsedAlias.unprovableOut.checks[0].reason, "observation_unavailable");

    const callsBeforeConflict = observeCalls;
    const conflictOut = await client.request("repl/run", {
      code: `
        var safariApp = await cua.getApp("Safari", { initialState: false });
        await safariApp.verifyState({
          expectedTarget: ${JSON.stringify(target)},
          predicates: [{ kind: "text", match: "contains", text: "Export Finished", present: true }],
          timeoutMs: 0
        });
      `,
    });
    assert.equal(conflictOut.isError, true);
    assert.match(conflictOut.content.map((c) => c.text).join("\n"), /INVALID_ARGS/);
    assert.equal(observeCalls, callsBeforeConflict);
  } finally {
    await client.close();
    await broker.close();
  }
});

test("P0-2 decision metrics: firstSampleHit, verifyBySource, unknownReasons fixed priority, unavailable obs, and no secret leak", async () => {
  const secretNeedle = "SUPER_SECRET_PREDICATE_VALUE_991";
  const secretTitle = "Confidential Title XYZ";

  // 1. Fixed priority order in extractVerificationDecisionSummary
  assert.equal(
    extractVerificationDecisionSummary({
      status: "unknown",
      checks: [{ index: 0, status: "unknown", reason: "ax_read_error" }],
      incompleteReasons: ["byte_limit", "node_limit", "unrealized_content"],
    }).unknownReason,
    "unrealized_content"
  );
  assert.equal(
    extractVerificationDecisionSummary({
      status: "unknown",
      incompleteReasons: ["byte_limit", "node_limit"],
    }).unknownReason,
    "node_limit"
  );
  assert.equal(
    extractVerificationDecisionSummary({
      status: "unknown",
      incompleteReasons: ["process_changed", "ax_read_error"],
    }).unknownReason,
    "ax_read_error"
  );
  assert.equal(
    extractVerificationDecisionSummary({
      status: "unknown",
      checks: [{ index: 0, status: "unknown", reason: "window_mismatch" }],
    }).unknownReason,
    "target_mismatch"
  );
  assert.equal(
    extractVerificationDecisionSummary({
      status: "unknown",
      checks: [{ index: 0, status: "unknown", reason: "process_changed" }],
    }).unknownReason,
    "target_mismatch"
  );
  assert.equal(
    extractVerificationDecisionSummary({
      status: "unknown",
      checks: [{ index: 0, status: "unknown", reason: "unsupported_predicate" }],
    }).unknownReason,
    "other"
  );
  const customReasonSummary = extractVerificationDecisionSummary({
    status: "unknown",
    checks: [
      { index: 0, status: "unknown", reason: "window_title_mismatch" },
      { index: 1, status: "unknown", reason: `SECRET_WINDOW_TITLE/${secretTitle}` },
    ],
  });
  assert.equal(customReasonSummary.checks[0].reason, "window_title_mismatch");
  assert.equal(customReasonSummary.checks[1].reason, "other");
  assert.equal(JSON.stringify(customReasonSummary).includes(secretTitle), false);
  assert.equal(JSON.stringify(customReasonSummary).includes("SECRET_WINDOW_TITLE"), false);

  // 2. ActionMetricsRegistry wiring inside verifyWindowState
  const metrics = new ActionMetricsRegistry();
  const baseTarget = {
    bundleId: "com.example.App",
    pid: 310,
    processToken: "310:1",
    windowId: 77,
  };
  const completeObs = {
    sourceTrusted: true,
    target: baseTarget,
    title: secretTitle,
    walk_complete: true,
    elements_complete: true,
    observations_truncated: false,
    observations: [{ kind: "text", role: "AXStaticText", text: secretNeedle }],
    elements: [],
    incompleteReasons: [],
  };

  // (a) Single-sample satisfied via verify_state increments firstSampleHit + verifyBySource.verify_state
  const resFast = await verifyWindowState({
    expectedTarget: baseTarget,
    predicates: [{ kind: "text", match: "equals", text: secretNeedle, present: true }],
    timeoutMs: 0,
    source: "verify_state",
    actionMetrics: metrics,
    readObservation: async () => completeObs,
  });
  assert.equal(resFast.status, "satisfied");
  assert.equal(resFast.samples, 1);

  // (b) 2-sample satisfied via repl does NOT increment firstSampleHit
  let sIdx = 0;
  let clock = 100;
  const resTwoSamples = await verifyWindowState({
    expectedTarget: baseTarget,
    predicates: [{ kind: "text", match: "equals", text: secretNeedle, present: false }],
    timeoutMs: 500,
    pollGapsMs: [50],
    nowFn: () => clock,
    sleepFn: async (ms) => {
      clock += ms;
    },
    source: "repl",
    actionMetrics: metrics,
    readObservation: async () => {
      sIdx += 1;
      return { ...completeObs, observations: [] };
    },
  });
  assert.equal(resTwoSamples.status, "satisfied");
  assert.equal(resTwoSamples.samples, 2);
  assert.equal(sIdx, 2);

  // (c) Unavailable null observation records coverage=unavailable & unknownReason=observation_unavailable
  const resNull = await verifyWindowState({
    expectedTarget: baseTarget,
    predicates: [{ kind: "text", match: "equals", text: secretNeedle, present: true }],
    timeoutMs: 0,
    source: "verify_state",
    actionMetrics: metrics,
    readObservation: async () => null,
  });
  assert.equal(resNull.status, "unknown");
  assert.equal(resNull.checks[0].reason, "observation_unavailable");

  // (d) Insufficient stable samples records unknownReason=insufficient_stable_samples
  let clock2 = 200;
  const resUnstable = await verifyWindowState({
    expectedTarget: baseTarget,
    predicates: [{ kind: "text", match: "equals", text: secretNeedle, present: false }],
    timeoutMs: 50,
    pollGapsMs: [80],
    nowFn: () => clock2,
    sleepFn: async (ms) => {
      clock2 += ms;
    },
    source: "repl",
    actionMetrics: metrics,
    readObservation: async () => ({ ...completeObs, observations: [] }),
  });
  assert.equal(resUnstable.status, "unknown");

  // (e) Pre-aborted verify records unknownReason=aborted
  const ac = new AbortController();
  ac.abort();
  const resAborted = await verifyWindowState({
    expectedTarget: baseTarget,
    predicates: [{ kind: "text", match: "equals", text: secretNeedle, present: true }],
    timeoutMs: 100,
    signal: ac.signal,
    source: "verify_state",
    actionMetrics: metrics,
    readObservation: async () => completeObs,
  });
  assert.equal(resAborted.status, "unknown");
  assert.equal(resAborted.checks[0].reason, "aborted");

  // (f) Mid-read abort returning null must classify as aborted, NOT observation_unavailable / unavailable
  const acMid = new AbortController();
  const resMidAbort = await verifyWindowState({
    expectedTarget: baseTarget,
    predicates: [{ kind: "text", match: "equals", text: secretNeedle, present: true }],
    timeoutMs: 200,
    signal: acMid.signal,
    source: "verify_state",
    actionMetrics: metrics,
    readObservation: async () => {
      acMid.abort();
      return null;
    },
  });
  assert.equal(resMidAbort.status, "unknown");
  assert.equal(resMidAbort.checks[0].reason, "aborted");

  // (g) Throwing TakeoverAbortedError & generic Error inside readObservation both record telemetry
  await assert.rejects(
    verifyWindowState({
      expectedTarget: baseTarget,
      predicates: [{ kind: "text", match: "equals", text: secretNeedle, present: true }],
      timeoutMs: 100,
      source: "repl",
      actionMetrics: metrics,
      readObservation: async () => {
        throw new TakeoverAbortedError("paused mid-read", { code: "PAUSED" });
      },
    }),
    /paused mid-read/
  );
  await assert.rejects(
    verifyWindowState({
      expectedTarget: baseTarget,
      predicates: [{ kind: "text", match: "equals", text: secretNeedle, present: true }],
      timeoutMs: 100,
      source: "verify_state",
      actionMetrics: metrics,
      readObservation: async () => {
        throw new Error("ax_ipc_boom");
      },
    }),
    /ax_ipc_boom/
  );

  const snap = metrics.snapshot();
  assert.equal(snap.firstSampleHit, 1);
  assert.deepEqual(snap.verifyBySource.verify_state, { calls: 5, firstSampleHit: 1, unknown: 3 });
  assert.deepEqual(snap.verifyBySource.repl, { calls: 3, firstSampleHit: 0, unknown: 2 });
  assert.deepEqual(snap.verifyBySource.act, { calls: 0, firstSampleHit: 0, unknown: 0 });
  assert.equal(snap.verifyOutcomeCounts.error, 1);
  assert.equal(snap.rendererCoverageCounts.unavailable, 1);
  assert.equal(snap.unknownReasons.observation_unavailable, 1);
  assert.equal(snap.unknownReasons.insufficient_stable_samples, 1);
  assert.equal(snap.unknownReasons.aborted, 3);
  assert.equal(Object.keys(snap.unknownReasons).length, ACTION_METRIC_UNKNOWN_REASONS.length);

  const json = JSON.stringify(snap);
  assert.equal(json.includes(secretNeedle), false);
  assert.equal(json.includes(secretTitle), false);
});

test("S5 mid-verify abort priority: valid sample abort, unsatisfied wait abort, and partial stable wait abort record once as unknown/aborted", async () => {
  const baseTarget = {
    bundleId: "com.example.App",
    pid: 311,
    processToken: "311:1",
    windowId: 78,
  };
  const completeObs = {
    sourceTrusted: true,
    target: baseTarget,
    title: "Main",
    walk_complete: true,
    elements_complete: true,
    observations_truncated: false,
    observations: [{ kind: "text", role: "AXStaticText", text: "Done" }],
    elements: [],
    incompleteReasons: [],
  };
  const metrics = new ActionMetricsRegistry();

  // 1. Valid satisfied sample returned when signal already aborted during readObservation
  const acValid = new AbortController();
  const rValid = await verifyWindowState({
    expectedTarget: baseTarget,
    predicates: [{ kind: "text", match: "equals", text: "Done", present: true }],
    timeoutMs: 200,
    signal: acValid.signal,
    source: "verify_state",
    actionMetrics: metrics,
    readObservation: async () => {
      acValid.abort();
      return completeObs;
    },
  });
  assert.equal(rValid.status, "unknown");
  assert.equal(rValid.checks[0].reason, "aborted");
  assert.equal(rValid.target, undefined);
  assert.equal(rValid.samples, 1);

  // 2. Unsatisfied sample followed by abort during sleepFn -> aborted, not unsatisfied
  const acUnsat = new AbortController();
  let clock = 0;
  const rUnsat = await verifyWindowState({
    predicates: [{ kind: "text", match: "equals", text: "Missing", present: true }],
    timeoutMs: 500,
    pollGapsMs: [100],
    nowFn: () => clock,
    sleepFn: async (ms) => {
      clock += ms;
      acUnsat.abort();
    },
    signal: acUnsat.signal,
    source: "verify_state",
    actionMetrics: metrics,
    readObservation: async () => completeObs,
  });
  assert.equal(rUnsat.status, "unknown");
  assert.equal(rUnsat.checks[0].reason, "aborted");
  assert.deepEqual(rUnsat.target, baseTarget);

  // 3. Partial stable_samples=2 satisfied once, then abort during sleepFn -> aborted, not insufficient_stable_samples
  const acPartial = new AbortController();
  let clock2 = 0;
  const rPartial = await verifyWindowState({
    predicates: [{ kind: "text", match: "equals", text: "Done", present: true }],
    timeoutMs: 500,
    stableSamples: 2,
    pollGapsMs: [100],
    nowFn: () => clock2,
    sleepFn: async (ms) => {
      clock2 += ms;
      acPartial.abort();
    },
    signal: acPartial.signal,
    source: "verify_state",
    actionMetrics: metrics,
    readObservation: async () => completeObs,
  });
  assert.equal(rPartial.status, "unknown");
  assert.equal(rPartial.checks[0].reason, "aborted");
  assert.deepEqual(rPartial.target, baseTarget);

  const snap = metrics.snapshot();
  assert.equal(snap.verifyOutcomeCounts.unknown, 3);
  assert.equal(snap.verifyOutcomeCounts.satisfied, 0);
  assert.equal(snap.verifyOutcomeCounts.unsatisfied, 0);
  assert.equal(snap.unknownReasons.aborted, 3);
  assert.equal(snap.unknownReasons.insufficient_stable_samples, 0);
  assert.equal(snap.rendererCoverageCounts.complete, 2);
});

test("P1-1 StateVerifier: strict boundaries, explicit windowId first-frame constraint, no identity backfill, and cross-sample pinnedTarget locking", async () => {
  const baseTarget = {
    bundleId: "com.example.App",
    pid: 410,
    processToken: "410:1",
    windowId: 88,
  };
  const makeObs = (overrides = {}) => ({
    target: { ...baseTarget, ...(overrides.target || {}) },
    title: "Main",
    source: "native_ax",
    sourceTrusted: true,
    walk_complete: true,
    elements_complete: true,
    observations_truncated: false,
    observations: [{ kind: "text", role: "AXStaticText", text: "Ready" }],
    elements: [],
    incompleteReasons: [],
    ...overrides,
  });

  // 1. Missing observed processToken/bundleId/windowId must NOT pass via expectedTarget backfill
  for (const partialTarget of [
    { bundleId: "com.example.App", pid: 410, windowId: 88 },
    { pid: 410, processToken: "410:1", windowId: 88 },
    { bundleId: "com.example.App", processToken: "410:1", windowId: 88 },
    { bundleId: "com.example.App", pid: 410, processToken: "410:1" },
  ]) {
    const res = evaluateObservationPredicates(
      { ...makeObs(), target: partialTarget },
      [{ kind: "text", match: "equals", text: "Ready", present: true }],
      { expectedTarget: baseTarget }
    );
    assert.equal(res.status, "unknown", `Expected unknown for partial target ${JSON.stringify(partialTarget)}`);
  }

  // 1b. S1: app-only verifyWindowState without expectedTarget requires full 4-tuple on sample
  for (const [partialTarget, expectedReason] of [
    [{ bundleId: "com.example.App", pid: 410, windowId: 88 }, "process_changed"],
    [{ pid: 410, processToken: "410:1", windowId: 88 }, "window_mismatch"],
    [{ bundleId: "com.example.App", processToken: "410:1", windowId: 88 }, "process_changed"],
    [{ bundleId: "com.example.App", pid: 410, processToken: "410:1" }, "window_mismatch"],
  ]) {
    const partialRes = await verifyWindowState({
      predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
      timeoutMs: 0,
      readObservation: async () => ({ ...makeObs(), target: partialTarget }),
    });
    assert.equal(partialRes.status, "unknown");
    assert.equal(partialRes.checks[0].reason, expectedReason);
    assert.equal(partialRes.target, undefined);
  }

  // 1c. S2: incomplete identity (missing processToken) must not pin; subsequent complete frames lock & satisfy stableSamples=2
  let s2Idx = 0;
  let s2Now = 0;
  const s2PinnedSeen = [];
  const s2Res = await verifyWindowState({
    predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
    timeoutMs: 500,
    stableSamples: 2,
    pollGapsMs: [50],
    nowFn: () => s2Now,
    sleepFn: async (ms) => {
      s2Now += ms;
    },
    readObservation: async ({ pinnedTarget }) => {
      s2PinnedSeen.push(pinnedTarget);
      s2Idx += 1;
      if (s2Idx === 1) {
        return {
          ...makeObs(),
          target: { bundleId: "com.example.App", pid: 410, windowId: 88 },
        };
      }
      return makeObs();
    },
  });
  assert.equal(s2Res.status, "satisfied");
  assert.equal(s2Res.samples, 3);
  assert.deepEqual(s2Res.target, baseTarget);
  assert.deepEqual(s2PinnedSeen, [null, null, baseTarget]);

  // 2. Explicit windowId (without expectedTarget) enforces WID on very first frame
  const wrongFirstFrame = await verifyWindowState({
    windowId: 88,
    predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
    timeoutMs: 0,
    readObservation: async () => makeObs({ target: { ...baseTarget, windowId: 99 } }),
  });
  assert.equal(wrongFirstFrame.status, "unknown");
  assert.equal(wrongFirstFrame.checks[0].reason, "window_mismatch");
  assert.equal(wrongFirstFrame.target, undefined);

  // 3. Cross-sample pinnedTarget locking (without initial expectedTarget):
  // (a) Window switches between sample 1 and sample 2 -> unknown(window_mismatch), keeps original pinnedTarget
  let sIdx = 0;
  let now = 0;
  const seenPinned = [];
  const winShift = await verifyWindowState({
    predicates: [{ kind: "text", match: "equals", text: "Missing", present: false }],
    timeoutMs: 500,
    stableSamples: 2,
    pollGapsMs: [50],
    nowFn: () => now,
    sleepFn: async (ms) => {
      now += ms;
    },
    readObservation: async ({ pinnedTarget }) => {
      seenPinned.push(pinnedTarget);
      sIdx += 1;
      return sIdx === 1
        ? makeObs({ observations: [] })
        : makeObs({ target: { ...baseTarget, windowId: 89 }, observations: [] });
    },
  });
  assert.equal(seenPinned[0], null);
  assert.deepEqual(seenPinned[1], baseTarget);
  assert.equal(winShift.status, "unknown");
  assert.equal(winShift.samples, 2);
  assert.equal(winShift.checks[0].reason, "window_mismatch");
  assert.deepEqual(winShift.target, baseTarget);

  // (b) Process restarts (processToken changes) between sample 1 and sample 2 -> unknown(process_changed), keeps original pinnedTarget
  sIdx = 0;
  now = 0;
  const procRestart = await verifyWindowState({
    predicates: [{ kind: "text", match: "equals", text: "Missing", present: false }],
    timeoutMs: 500,
    stableSamples: 2,
    pollGapsMs: [50],
    nowFn: () => now,
    sleepFn: async (ms) => {
      now += ms;
    },
    readObservation: async () => {
      sIdx += 1;
      return sIdx === 1
        ? makeObs({ observations: [] })
        : makeObs({ target: { ...baseTarget, processToken: "410:999" }, observations: [] });
    },
  });
  assert.equal(procRestart.status, "unknown");
  assert.equal(procRestart.samples, 2);
  assert.equal(procRestart.checks[0].reason, "process_changed");
  assert.deepEqual(procRestart.target, baseTarget);

  // 4. validateMcpVerifyStateArgs strict boundaries & conflicts
  assert.throws(
    () => validateMcpVerifyStateArgs({ predicates: [{ kind: "text", match: "contains", text: "a", present: true }] }),
    /INVALID_ARGS/
  );
  assert.throws(
    () =>
      validateMcpVerifyStateArgs({
        app: "com.example.A",
        expected_target: { ...baseTarget, bundleId: "com.example.B" },
        predicates: [{ kind: "text", match: "contains", text: "a", present: true }],
      }),
    /INVALID_ARGS/
  );
  assert.throws(
    () =>
      validateMcpVerifyStateArgs({
        window_id: 99,
        expected_target: baseTarget,
        predicates: [{ kind: "text", match: "contains", text: "a", present: true }],
      }),
    /INVALID_ARGS/
  );
  assert.throws(
    () =>
      validateMcpVerifyStateArgs({
        app: "Notes",
        window_id: "88",
        predicates: [{ kind: "text", match: "contains", text: "a", present: true }],
      }),
    /INVALID_ARGS/
  );
  assert.throws(
    () =>
      validateMcpVerifyStateArgs({
        expected_target: { ...baseTarget, pid: "410" },
        predicates: [{ kind: "text", match: "contains", text: "a", present: true }],
      }),
    /INVALID_ARGS/
  );
  assert.throws(
    () =>
      validateMcpVerifyStateArgs({
        app: "Notes",
        timeout_ms: 100.5,
        predicates: [{ kind: "text", match: "contains", text: "a", present: true }],
      }),
    /INVALID_ARGS/
  );
  assert.throws(
    () =>
      validateMcpVerifyStateArgs({
        app: "Notes",
        timeout_ms: 0,
        stable_samples: 2,
        predicates: [{ kind: "text", match: "contains", text: "a", present: true }],
      }),
    /INVALID_ARGS/
  );
  assert.throws(
    () =>
      validateMcpVerifyStateArgs({
        app: "Notes",
        predicates: [{ kind: "window_title", match: "contains", text: "Doc", present: false }],
      }),
    /INVALID_ARGS/
  );
  assert.throws(
    () =>
      validateMcpVerifyStateArgs({
        app: "Notes",
        extraFlag: true,
        predicates: [{ kind: "text", match: "contains", text: "a", present: true }],
      }),
    /INVALID_ARGS/
  );
  const validMcp = validateMcpVerifyStateArgs({
    expected_target: baseTarget,
    predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
    timeout_ms: 0,
  });
  assert.deepEqual(validMcp.expectedTarget, baseTarget);
  assert.equal(validMcp.windowId, 88);
  assert.equal(validMcp.stableSamples, 1);

  // S4: MCP rejects explicit null on every field while internal verifyWindowState preserves null defaults
  for (const [nullKey, baseInput] of [
    ["app", { app: null, expected_target: baseTarget }],
    ["window_id", { app: "Notes", window_id: null }],
    ["expected_target", { app: "Notes", expected_target: null }],
    ["timeout_ms", { app: "Notes", timeout_ms: null }],
    ["stable_samples", { app: "Notes", stable_samples: null }],
    ["predicates", { app: "Notes", predicates: null }],
  ]) {
    assert.throws(
      () =>
        validateMcpVerifyStateArgs({
          predicates: [{ kind: "text", match: "contains", text: "a", present: true }],
          ...baseInput,
        }),
      /INVALID_ARGS/,
      `Expected INVALID_ARGS for explicit ${nullKey}: null`
    );
  }
  const dottedAppAllowedSync = validateMcpVerifyStateArgs({
    app: "Node.js",
    expected_target: baseTarget,
    predicates: [{ kind: "text", match: "contains", text: "a", present: true }],
  });
  assert.equal(dottedAppAllowedSync.app, "Node.js");
  const dotAppAllowedSync = validateMcpVerifyStateArgs({
    app: "Safari.app",
    expected_target: baseTarget,
    predicates: [{ kind: "text", match: "contains", text: "a", present: true }],
  });
  assert.equal(dotAppAllowedSync.app, "Safari.app");
  const internalNullCompat = await verifyWindowState({
    windowId: null,
    expectedTarget: null,
    timeoutMs: null,
    stableSamples: null,
    predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
    readObservation: async () => makeObs(),
  });
  assert.equal(internalNullCompat.status, "satisfied");
});

test("P1-1: B1 incomplete AX traversal pins proven identity and B2 appIdentity enforces first-frame ownership", async () => {
  const baseTarget = {
    bundleId: "com.example.App",
    pid: 410,
    processToken: "410:1",
    windowId: 88,
  };
  const makeObs = (overrides = {}) => ({
    target: { ...baseTarget, ...(overrides.target || {}) },
    title: "Main",
    source: "native_ax",
    sourceTrusted: true,
    walk_complete: true,
    elements_complete: true,
    observations_truncated: false,
    observations: [{ kind: "text", role: "AXStaticText", text: "Ready" }],
    elements: [],
    incompleteReasons: [],
    ...overrides,
  });

  // 1. P1-1: trusted incomplete AX positive hits pin and satisfy (node_limit / time_limit / unrealized_content)
  for (const incompleteReason of ["node_limit", "time_limit", "unrealized_content"]) {
    const res = await verifyWindowState({
      predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
      timeoutMs: 0,
      readObservation: async () =>
        makeObs({
          walk_complete: incompleteReason === "unrealized_content",
          elements_complete: false,
          incompleteReasons: [incompleteReason],
        }),
    });
    assert.equal(res.status, "satisfied", `Expected satisfied for ${incompleteReason}`);
    assert.equal(res.samples, 1);
    assert.deepEqual(res.target, baseTarget);
  }

  // 2. P1-1: incomplete AX misses pin identity and return unknown (positive miss & negative absent)
  for (const incompleteReason of ["node_limit", "time_limit", "unrealized_content"]) {
    const posMiss = await verifyWindowState({
      predicates: [{ kind: "text", match: "equals", text: "Missing", present: true }],
      timeoutMs: 0,
      readObservation: async () =>
        makeObs({
          walk_complete: incompleteReason === "unrealized_content",
          elements_complete: false,
          incompleteReasons: [incompleteReason],
        }),
    });
    assert.equal(posMiss.status, "unknown");
    assert.equal(posMiss.checks[0].reason, incompleteReason);
    assert.deepEqual(posMiss.target, baseTarget);

    const negMiss = await verifyWindowState({
      predicates: [{ kind: "text", match: "equals", text: "Spinner", present: false }],
      timeoutMs: 0,
      readObservation: async () =>
        makeObs({
          walk_complete: incompleteReason === "unrealized_content",
          elements_complete: false,
          incompleteReasons: [incompleteReason],
        }),
    });
    assert.equal(negMiss.status, "unknown");
    assert.equal(negMiss.checks[0].reason, incompleteReason);
    assert.deepEqual(negMiss.target, baseTarget);
  }

  // 3. P1-1: incomplete AX first frame pins before retry
  {
    let idx = 0;
    let now = 0;
    const seenPinned = [];
    const res = await verifyWindowState({
      predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
      timeoutMs: 500,
      pollGapsMs: [50],
      nowFn: () => now,
      sleepFn: async (ms) => {
        now += ms;
      },
      readObservation: async ({ pinnedTarget }) => {
        seenPinned.push(pinnedTarget);
        idx += 1;
        return idx === 1
          ? makeObs({
              walk_complete: false,
              elements_complete: false,
              observations: [],
              incompleteReasons: ["node_limit"],
            })
          : makeObs();
      },
    });
    assert.equal(res.status, "satisfied");
    assert.equal(res.samples, 2);
    assert.deepEqual(res.target, baseTarget);
    assert.deepEqual(seenPinned, [null, baseTarget]);
  }

  // 4. P1-1: incomplete AX cannot drift to another window or process
  for (const [driftTarget, expectedReason] of [
    [{ ...baseTarget, windowId: 99 }, "window_mismatch"],
    [{ ...baseTarget, processToken: "410:999" }, "process_changed"],
  ]) {
    let idx = 0;
    let now = 0;
    const res = await verifyWindowState({
      predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
      timeoutMs: 500,
      pollGapsMs: [50],
      nowFn: () => now,
      sleepFn: async (ms) => {
        now += ms;
      },
      readObservation: async () => {
        idx += 1;
        return idx === 1
          ? makeObs({
              walk_complete: false,
              elements_complete: false,
              observations: [],
              incompleteReasons: ["node_limit"],
            })
          : makeObs({ target: driftTarget });
      },
    });
    assert.equal(res.status, "unknown");
    assert.equal(res.checks[0].reason, expectedReason);
    assert.deepEqual(res.target, baseTarget);
  }

  // 5. P1-1: app identity blocks wrong first-frame bundle, PID, and processToken
  const appIdentity = { bundleId: baseTarget.bundleId, pid: baseTarget.pid, processToken: baseTarget.processToken };
  for (const [wrongTarget, expectedReason] of [
    [{ ...baseTarget, bundleId: "com.test.Other" }, "window_mismatch"],
    [{ ...baseTarget, pid: 999 }, "process_changed"],
    [{ ...baseTarget, processToken: "410:wrong" }, "process_changed"],
  ]) {
    const res = await verifyWindowState({
      predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
      timeoutMs: 0,
      checkOwnership: async () => ({ ok: true, appIdentity }),
      readObservation: async () => makeObs({ target: wrongTarget }),
    });
    assert.equal(res.status, "unknown");
    assert.equal(res.checks[0].reason, expectedReason);
    assert.equal(res.target, undefined);
  }

  // 6. P1-1: app identity cannot backfill missing observed fields
  for (const [partialTarget, expectedReason] of [
    [{ pid: baseTarget.pid, processToken: baseTarget.processToken, windowId: baseTarget.windowId }, "window_mismatch"],
    [{ bundleId: baseTarget.bundleId, processToken: baseTarget.processToken, windowId: baseTarget.windowId }, "process_changed"],
    [{ bundleId: baseTarget.bundleId, pid: baseTarget.pid, windowId: baseTarget.windowId }, "process_changed"],
    [{ bundleId: baseTarget.bundleId, pid: baseTarget.pid, processToken: baseTarget.processToken }, "window_mismatch"],
  ]) {
    const res = await verifyWindowState({
      predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
      timeoutMs: 0,
      checkOwnership: async () => ({ ok: true, appIdentity }),
      readObservation: async () => makeObs({ target: partialTarget }),
    });
    assert.equal(res.status, "unknown");
    assert.equal(res.checks[0].reason, expectedReason);
    assert.equal(res.target, undefined);
  }

  // 7. P1-1: canonical verify bundle classification + sanitized internal error shape
  for (const [appInput, expected] of [
    ["com.apple.Notes", true],
    ["com.example.My_App", true],
    ["Notes", false],
    ["Notes.app", false],
    ["Node.js", false],
    ["other.short", false],
    ["Foo.Bar.app", false],
    ["-com.example.App", false],
  ]) {
    assert.equal(isCanonicalVerifyBundleId(appInput), expected, `Expected ${appInput} -> ${expected}`);
  }
  const intErr = buildVerifyInternalError();
  assert.equal(intErr.isError, true);
  assert.equal(intErr.code, "INTERNAL_ERROR");
  assert.equal(intErr.structuredContent, undefined);
});

test("P1-1 JXA VM: observe_window bundle guards and strict running app uniqueness", () => {
  let childReads = 0;
  let identState = { pid: 5150, bundleId: "com.example.Notes", launchTs: 1234.5, terminated: false };
  const h = makeObserveWindowJxaHarness({
    pid: 5150,
    bundleId: "com.example.Notes",
    launchTs: 1234.5,
    getRunningIdent: () => identState,
    windows: [
      {
        wid: 801,
        role: "AXWindow",
        title: "Main",
        children: [
          {
            role: "AXStaticText",
            title: "Body",
            value: "Secret",
            onReadValue: () => {
              childReads += 1;
              identState = { ...identState, bundleId: null };
            },
          },
        ],
      },
    ],
  });

  // 1. Wrong expected bundle rejected BEFORE AX walk and never backfills target
  const preReject = h.callObserve({
    pid: 5150,
    processToken: "5150:1234.500000",
    bundleId: "com.spoofed.Wrong",
    wid: 801,
  });
  assert.equal(childReads, 0);
  assert.equal(preReject.walk_complete, false);
  assert.equal(preReject.observations, undefined);
  assert.ok(preReject.incompleteReasons.includes("window_mismatch"));
  assert.equal(preReject.target.bundleId, "com.example.Notes");

  // Token + bundle conflict together preserves process_changed
  const bothConflict = h.callObserve({
    pid: 5150,
    processToken: "5150:999.000000",
    bundleId: "com.spoofed.Wrong",
    wid: 801,
  });
  assert.equal(childReads, 0);
  assert.ok(bothConflict.incompleteReasons.includes("process_changed"));

  // 2. Post-walk bundle drift (bundle disappears mid-walk) -> window_mismatch without preIdent backfill
  const postDrift = h.callObserve({
    pid: 5150,
    processToken: "5150:1234.500000",
    bundleId: "com.example.Notes",
    wid: 801,
  });
  assert.equal(childReads, 1);
  assert.equal(postDrift.walk_complete, false);
  assert.ok(postDrift.incompleteReasons.includes("window_mismatch"));
  assert.equal(postDrift.target.bundleId, null);

  // 3. Strict running app lookup rejects ambiguous matches regardless of enumeration order
  const appA = { pid: 101, bundleId: "com.apple.Notes", displayName: "Notes", launchTs: 10 };
  const appB = { pid: 102, bundleId: "com.other.Notes", displayName: "Notes", launchTs: 20 };
  for (const list of [
    [appA, appB],
    [appB, appA],
  ]) {
    h.setRunningApplications(list);
    const nonStrict = h.callFindRunningApp({ appQuery: "Notes" });
    assert.equal(nonStrict.pid, list[0].pid);
    const strict = h.callFindRunningApp({ appQuery: "Notes", requireUnique: true });
    assert.ok(!strict || strict.alive === false || strict.ambiguous === true);
    assert.equal(strict?.pid ?? null, null);
  }

  // Same bundleId with multiple PIDs & canonical bundle spoofing via localizedName
  const sameBid1 = { pid: 201, bundleId: "com.apple.Notes", displayName: "Notes", launchTs: 10 };
  const sameBid2 = { pid: 202, bundleId: "com.apple.Notes", displayName: "Notes", launchTs: 20 };
  h.setRunningApplications([sameBid1, sameBid2]);
  const strictSameBid = h.callFindRunningApp({ appQuery: "com.apple.Notes", requireUnique: true });
  assert.equal(strictSameBid?.pid ?? null, null);

  const spoofApp = { pid: 301, bundleId: "com.evil.Spoof", displayName: "com.apple.Notes", launchTs: 30 };
  h.setRunningApplications([spoofApp]);
  const strictSpoof = h.callFindRunningApp({ appQuery: "com.apple.Notes", requireUnique: true });
  assert.equal(strictSpoof, null);
});

test("P1-1 REPL app-only verifyState rejects wrong application", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("CUAScriptRunner sandbox test requires macOS");
    return;
  }
  const sock = path.join(tmpdir(), `cua-p11-repl-own-${process.pid}-${Date.now()}.sock`);
  const peerCalls = [];
  const target = {
    bundleId: "com.example.Editor",
    pid: process.pid,
    processToken: `${process.pid}:10.000000`,
    windowId: 303,
  };
  const peer = {
    async listTools() {
      return { tools: [{ name: "list_apps" }, { name: "get_app_state" }, { name: "query" }] };
    },
    async callTool(name) {
      peerCalls.push(name);
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };
  const bridge = {
    enabled: true,
    async checkPermissions() {
      return { accessibility: true, screenRecording: true };
    },
    async findRunningApp(q) {
      if (q === target.bundleId || q === "EditorAlias" || q === "Editor.app") {
        return { alive: true, pid: target.pid, bundleId: target.bundleId, processToken: target.processToken };
      }
      return null;
    },
    async getFocusedWindowInfo() {
      return { wid: 303, title: "Wrong App Window", windowIds: [303] };
    },
    async observeWindow({ pid, wid }) {
      return {
        target: {
          bundleId: "com.example.WrongApp",
          pid,
          processToken: target.processToken,
          windowId: wid || 303,
        },
        title: "Wrong App Window",
        source: "native_ax",
        sourceTrusted: true,
        walk_complete: true,
        elements_complete: true,
        observations_truncated: false,
        observations: [{ kind: "text", role: "AXStaticText", text: "Export Finished" }],
        elements: [{ role: "AXButton", title: "Close" }],
        incompleteReasons: [],
      };
    },
    async dropSnapshots() {
      return { ok: true };
    },
    async close() {},
  };
  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    socketPath: sock,
    infoPath: null,
    actionPeer: peer,
    streamPeer: peer,
    axBridge: bridge,
    launchHelperOnStart: false,
    scriptRunnerBinPath: SCRIPT_RUNNER_BIN_PATH,
    permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
    runningAppIdentityFn: async (appQuery) => {
      if (appQuery === target.bundleId || appQuery === "EditorAlias" || appQuery === "Editor.app") {
        return { alive: true, pid: target.pid, bundleId: target.bundleId, processToken: target.processToken };
      }
      return null;
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock, enableFallback: false });
  try {
    const beforeMetrics = broker.actionMetrics.snapshot();
    const out = await client.request("repl/run", {
      code: `
        var out = {};
        for (const q of ["com.example.Editor", "EditorAlias", "Editor.app"]) {
          var app = await cua.getApp(q, { initialState: false });
          out[q] = await app.verifyState({
            predicates: [{ kind: "text", match: "equals", text: "Export Finished", present: true }],
            timeoutMs: 0
          });
        }
        nodeRepl.write(JSON.stringify(out));
      `,
    });
    assert.equal(out.isError, false, `REPL app-only verifyState failed: ${out.content?.[0]?.text}`);
    const parsed = JSON.parse(out.content.find((c) => c.text.startsWith("{")).text);
    for (const q of ["com.example.Editor", "EditorAlias", "Editor.app"]) {
      assert.equal(parsed[q].status, "unknown", `Expected unknown for ${q}`);
      assert.equal(parsed[q].target, undefined, `Expected no target for ${q}`);
      assert.equal(parsed[q].checks[0].reason, "window_mismatch");
    }
    const afterMetrics = broker.actionMetrics.snapshot();
    assert.equal(afterMetrics.verifyBySource.repl.calls, beforeMetrics.verifyBySource.repl.calls + 3);
    assert.equal(afterMetrics.verifyBySource.repl.unknown, beforeMetrics.verifyBySource.repl.unknown + 3);
    assert.deepEqual(peerCalls, []);
  } finally {
    await client.close();
    await broker.close();
  }
});

test("verifyWindowState strictly enforces positive timeoutMs deadline across ownership, queue wait, and sampling while keeping timeoutMs=0 single-sample", async () => {
  const target = {
    bundleId: "com.example.Budget",
    pid: 4444,
    processToken: "4444:b1",
    windowId: 88,
  };
  const satisfiedObs = {
    target,
    title: "Budget",
    source: "native_ax",
    sourceTrusted: true,
    walk_complete: true,
    elements_complete: true,
    observations_truncated: false,
    observations: [{ kind: "text", role: "AXStaticText", text: "Ready" }],
    elements: [],
    incompleteReasons: [],
  };

  // 1. checkOwnership exceeds timeoutMs=10 (takes 150ms) -> unknown/time_limit with 0 samples
  let clock = 1000;
  let readCalls = 0;
  const ownOverrun = await verifyWindowState({
    expectedTarget: target,
    predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
    timeoutMs: 10,
    nowFn: () => clock,
    checkOwnership: async () => {
      clock += 150;
      return { ok: true, appIdentity: target };
    },
    readObservation: async () => {
      readCalls += 1;
      return satisfiedObs;
    },
  });
  assert.equal(ownOverrun.status, "unknown");
  assert.equal(ownOverrun.samples, 0);
  assert.equal(ownOverrun.checks[0].reason, "time_limit");
  assert.equal(readCalls, 0);

  // 1b. checkOwnership fails with process_changed AFTER exhausting timeoutMs=10 -> still unknown/time_limit
  clock = 1500;
  const ownFailOverrun = await verifyWindowState({
    expectedTarget: target,
    predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
    timeoutMs: 10,
    nowFn: () => clock,
    checkOwnership: async () => {
      clock += 150;
      return { ok: false, reason: "process_changed" };
    },
    readObservation: async () => satisfiedObs,
  });
  assert.equal(ownFailOverrun.status, "unknown");
  assert.equal(ownFailOverrun.checks[0].reason, "time_limit");

  // 2. readObservation overruns deadline -> unknown/time_limit (never satisfied)
  clock = 2000;
  let seenBudget = null;
  const sampleOverrun = await verifyWindowState({
    expectedTarget: target,
    predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
    timeoutMs: 10,
    nowFn: () => clock,
    readObservation: async ({ remainingBudgetMs }) => {
      seenBudget = remainingBudgetMs;
      clock += 25;
      return satisfiedObs;
    },
  });
  assert.equal(seenBudget, 10);
  assert.equal(sampleOverrun.status, "unknown");
  assert.equal(sampleOverrun.checks[0].reason, "time_limit");

  // 3. timeoutMs=0 preserves single-sample semantics even when ownership/sample takes 150ms
  clock = 3000;
  const zeroTimeout = await verifyWindowState({
    expectedTarget: target,
    predicates: [{ kind: "text", match: "equals", text: "Ready", present: true }],
    timeoutMs: 0,
    nowFn: () => clock,
    checkOwnership: async () => {
      clock += 150;
      return { ok: true, appIdentity: target };
    },
    readObservation: async () => {
      clock += 50;
      return satisfiedObs;
    },
  });
  assert.equal(zeroTimeout.status, "satisfied");
  assert.equal(zeroTimeout.samples, 1);

  // 4. Broker sampleWindowObservation checks deadline after entering serial queue
  const dir = mkdtempSync(path.join(tmpdir(), "cua-verify-deadline-"));
  const sock = path.join(dir, "b.sock");
  let axObserveCalls = 0;
  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    socketPath: sock,
    infoPath: null,
    launchHelperOnStart: false,
    permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
    actionPeer: { async listTools() { return { tools: [] }; }, async callTool() { return { isError: false, content: [] }; }, close() {} },
    axBridge: {
      enabled: true,
      async observeWindow() {
        axObserveCalls += 1;
        return satisfiedObs;
      },
      async close() {},
    },
  });
  try {
    const expiredObs = await broker.sampleWindowObservation({
      expectedTarget: target,
      deadlineAt: 5000,
      nowFn: () => 5050,
    });
    assert.equal(expiredObs.sourceTrusted, false);
    assert.deepEqual(expiredObs.incompleteReasons, ["time_limit"]);
    assert.equal(axObserveCalls, 0);
  } finally {
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
