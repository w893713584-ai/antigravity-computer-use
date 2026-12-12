import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { BRIDGE_JXA_SOURCE } from "../src/ax-bridge.mjs";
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
  evaluateObservationPredicates,
  extractVerificationDecisionSummary,
  legacyExpectToPredicates,
  verifyWindowState,
} from "../src/state-verifier.mjs";

function makeObserveWindowJxaHarness({
  trusted = true,
  pid = 5150,
  bundleId = "com.example.App",
  launchTs = 100.0,
  windows = [],
  failWindowsReadCode = 0,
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
      runningApplicationWithProcessIdentifier: (reqPid) =>
        reqPid === pid
          ? {
              isNil: () => false,
              terminated: false,
              processIdentifier: pid,
              bundleIdentifier: { isNil: () => false, __val: bundleId },
              launchDate: { isNil: () => false, timeIntervalSince1970: launchTs },
              executableURL: { isNil: () => false, lastPathComponent: "Example" },
            }
          : null,
    },
    NSWorkspace: { sharedWorkspace: { runningApplications: [] } },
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
    advanceUptime: (sec) => {
      uptime += sec;
    },
  };
}

test("M3 observe_window: WID lock, secure redaction, AXWebArea/AXReadError/node_limit, and empty complete observation", () => {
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

  // 6. Process token drift -> process_changed
  const resTokenDrift = h.callObserve({ pid: 5150, processToken: "5150:555.000000", wid: 801 });
  assert.equal(resTokenDrift.walk_complete, false);
  assert.ok(resTokenDrift.incompleteReasons.includes("process_changed"));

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
      return {
        target: { ...target, pid, windowId: wid },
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
    runningAppIdentityFn: async () => ({
      alive: true,
      pid: target.pid,
      bundleId: target.bundleId,
      processToken: target.processToken,
    }),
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
