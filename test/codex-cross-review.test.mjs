import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import vm from "node:vm";

import { ActionMetricsRegistry } from "../src/action-metrics.mjs";
import { BackgroundActionExecutor } from "../src/action-executor.mjs";
import { AppSnapshotRegistry, buildElementDescriptor } from "../src/app-snapshot-registry.mjs";
import { BRIDGE_JXA_SOURCE, PersistentAxBridge } from "../src/ax-bridge.mjs";
import {
  dispatchBackgroundPointClick,
  dispatchBackgroundPointClickDetailed,
  parseSnapshotMetadata,
} from "../src/background-policy.mjs";
import { BrokerRpcClient } from "../src/broker-client.mjs";
import { ComputerUseBrokerServer } from "../src/broker-sidecar.mjs";
import { PROJECT_ROOT, SCRIPT_RUNNER_BIN_PATH, UI_HTML_PATH, VIDEO_PACKET_TYPE } from "../src/constants.mjs";
import { encodeVideoPacket } from "../src/video-websocket.mjs";
import { FocusPolicyGuard } from "../src/focus-policy-guard.mjs";
import { verifySetValueObservation } from "../src/headless-engine.mjs";
import { runJsonRpcStdioServer } from "../src/jsonrpc-stdio.mjs";
import { NativeComputerUsePeer } from "../src/native-peer.mjs";
import { SidecarWebAdapter } from "../src/sidecar-web-adapter.mjs";
import { installCodexComputerUse, uninstallCodexComputerUse } from "../scripts/installer-lib.mjs";

test("Codex #8 & #12: dispatchBackgroundPointClick preserves boolean contract while Detailed reports accurate SkyLight vs app_post method", async () => {
  const badBool = await dispatchBackgroundPointClick(-1, 10, 10);
  assert.equal(badBool, false);
  assert.equal(typeof badBool, "boolean");

  const detailedNoFallback = await dispatchBackgroundPointClickDetailed(
    process.pid,
    20,
    30,
    {
      allowAppPostFallback: false,
      axBridge: {
        async postWindowClick(_pid, opts) {
          assert.equal(opts.allowAppPostFallback, false);
          return { delivered: false, method: null, reason: "skylight_unavailable" };
        },
      },
    }
  );
  assert.deepEqual(detailedNoFallback, { delivered: false, method: "window_post" });

  const detailedAppPost = await dispatchBackgroundPointClickDetailed(
    process.pid,
    20,
    30,
    {
      allowAppPostFallback: true,
      axBridge: {
        async postWindowClick() {
          return { delivered: true, method: "app_post" };
        },
      },
    }
  );
  assert.deepEqual(detailedAppPost, { delivered: true, method: "app_post" });
});

test("Codex #1 & #17: BrokerRpcClient never replays mutating call when disconnect precedes write callback, and tolerates non-object JSON frames", async () => {
  const sock = path.join(tmpdir(), `cua-codex-ambig-${process.pid}-${Date.now()}.sock`);
  let receivedClicks = 0;

  const server = net.createServer((conn) => {
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      if (chunk.includes('"click"')) {
        receivedClicks += 1;
        // Send non-object JSON noise + immediate RST/destroy
        conn.write("null\n42\n[]\n");
        conn.destroy();
      }
    });
  });
  await new Promise((r) => server.listen(sock, r));

  // Simulate delayed write callback so socket closes BEFORE conn.write callback runs
  const client = new BrokerRpcClient({ socketPath: sock, enableFallback: false });
  const origConnect = net.createConnection;
  net.createConnection = (...args) => {
    const rawSock = origConnect(...args);
    const origWrite = rawSock.write.bind(rawSock);
    rawSock.write = (data, cb) => {
      return origWrite(data, (err) => {
        setTimeout(() => cb?.(err), 60);
      });
    };
    return rawSock;
  };

  try {
    await assert.rejects(
      () =>
        client.request("tools/call", {
          name: "click",
          arguments: { app: "com.apple.finder", x: 10, y: 10 },
        }),
      /closed|ECONNRESET|EPIPE/i
    );
    assert.equal(
      receivedClicks,
      1,
      "Mutating click must NEVER be replayed when disconnect arrives before write callback"
    );
  } finally {
    net.createConnection = origConnect;
    await client.close();
    await new Promise((r) => server.close(r));
    rmSync(sock, { force: true });
  }
});

test("Codex #2, #3, #10, #11, #27: AppSnapshotRegistry & BackgroundActionExecutor enforce pinned snapshot isolation, fail-closed live AX, query window precedence, empty snapshot replacement, and fingerprint parity", async () => {
  // #27: Identifier-free fingerprint parity between get_app_state (`Value: "same text"`) and query (`"same text"`)
  const fromSnap = buildElementDescriptor({
    index: "4",
    role: "text field",
    primaryText: 'Value: "same text"',
  });
  const fromQuery = buildElementDescriptor({
    index: "4",
    role: "text field",
    primaryText: "same text",
    fallbackLabelToIdentifier: true,
    redactHelp: true,
    emptyRawTextAsNull: true,
  });
  assert.equal(fromSnap.fingerprint, fromQuery.fingerprint);

  // #2: s1:5 = Delete A, followed by partial query s2:5 = Delete B -> @s1:5 MUST be rejected as STALE_REF!
  let verifyMode = "ok";
  const boundIds = [];
  const registry = new AppSnapshotRegistry({
    axBridge: {
      enabled: true,
      async bindSnapshot(p) {
        boundIds.push(p.snapshotId);
        return { bound: true };
      },
      async verifyLiveRef({ snapshotId }) {
        if (verifyMode === "throw") {
          throw new Error("PersistentAxBridge timeout on verify_live_ref");
        }
        if (verifyMode === "evicted") {
          return { ok: false, skipped: "snapshot_not_retained", reason: "snapshot_not_retained" };
        }
        return { ok: true, snapshotId };
      },
    },
  });

  const s1Meta = parseSnapshotMetadata(
    [
      `App=com.example.App (pid ${process.pid})`,
      'Window: "Doc A", App: Demo.',
      "\t5 button Delete A",
      "\t9 button Keep Me",
    ].join("\n")
  );
  const mergedS1 = registry.recordMeta("com.example.App", s1Meta, {
    fromActionPeer: true,
    includeAx: true,
    includeScreenshot: true,
    actionDims: { width: 800, height: 600 },
  });
  assert.equal(mergedS1.snapshotId, "s1");

  // Query produces s2 on Doc A where #5 drifted to "Delete B"
  const mergedS2 = await registry.ingestQueryMatches("com.example.App", {
    window_title: "Doc A",
    matches: [{ index: 5, role: "button", title: "Delete B" }],
  });
  assert.equal(mergedS2.snapshotId, "s2");

  const driftCheck = await registry.validateTargetRef({
    app: "com.example.App",
    parsedRef: { ok: true, hasElementRef: true, snapshotId: "s1", rawIndex: "5", displayRef: "@s1:5" },
  });
  assert.equal(driftCheck.ok, false, "Overlapping query drift at #5 must fail @s1:5");
  assert.equal(driftCheck.errorCode, "STALE_REF");

  // Non-drifted @s1:9 must return validated snapshot s1 AND executor must pass s1 (NOT s2!) to windowClickFn!
  const validS1Ref = await registry.validateTargetRef({
    app: "com.example.App",
    parsedRef: { ok: true, hasElementRef: true, snapshotId: "s1", rawIndex: "9", displayRef: "@s1:9" },
  });
  assert.equal(validS1Ref.ok, true);
  assert.equal(validS1Ref.snapshot?.id, "s1");

  let clickSnapshotId = null;
  const executor = new BackgroundActionExecutor({
    actionPeer: { async callTool() { return { isError: false, content: [{ type: "text", text: "ok" }] }; } },
    focusPolicyGuard: new FocusPolicyGuard(),
    registry,
    windowClickFn: async (_pid, opts) => {
      clickSnapshotId = opts.snapshotId;
      return { delivered: true };
    },
  });
  await executor.dispatch({
    name: "click",
    app: "com.example.App",
    cleanArgs: { app: "com.example.App", element_index: "9", click_method: "window_post" },
    parsedRef: { ok: true, hasElementRef: true, snapshotId: "s1", rawIndex: "9", displayRef: "@s1:9" },
    validatedSnapshot: validS1Ref.snapshot,
    validatedElement: validS1Ref.element,
  });
  assert.equal(clickSnapshotId, "s1", "Executor must dispatch qualified @s1:9 against s1, not latest s2");

  // #3: Verifier timeout or evicted snapshot for qualified ref MUST fail closed!
  verifyMode = "throw";
  const timeoutCheck = await registry.validateTargetRef({
    app: "com.example.App",
    parsedRef: { ok: true, hasElementRef: true, snapshotId: "s1", rawIndex: "9", displayRef: "@s1:9" },
  });
  assert.equal(timeoutCheck.ok, false, "Thrown verifyLiveRef must fail closed instead of failing open");

  // #10: Query on a different window ("Doc B") must update windowTitle to "Doc B" rather than retaining cached "Doc A"
  verifyMode = "ok";
  const mergedDocB = await registry.ingestQueryMatches("com.example.App", {
    window_title: "Doc B",
    matches: [{ index: 1, role: "button", title: "Confirm B" }],
  });
  assert.equal(mergedDocB.windowTitle, "Doc B");

  // #11: Full empty AX snapshot must clear previous elements instead of resurrecting them
  const emptySnapMeta = parseSnapshotMetadata(
    [`App=com.example.App (pid ${process.pid})`, 'Window: "Doc B", App: Demo.'].join("\n")
  );
  const mergedEmpty = registry.recordMeta("com.example.App", emptySnapMeta, {
    fromActionPeer: true,
    includeAx: true,
    includeScreenshot: true,
  });
  assert.equal(mergedEmpty.elements.size, 0, "Empty full AX snapshot must not resurrect prior elements");
});

test("Codex #4, #12, #21, #22: JXA worker enforces bound target on sky_bypass focus gate, honors allowAppPostFallback, and readback verifies clear/secure fields accurately", async () => {
  // Evaluate JXA worker functions in an isolated VM mock to test handleVerifyEditableFocus & handleWindowClick directly
  const fakeFocusedEl = {
    role: "AXTextField",
    subrole: "",
    isEqual(other) {
      return other === fakeFocusedEl;
    },
  };
  const fakeOtherBoundEl = {
    role: "AXTextField",
    subrole: "",
    isEqual(other) {
      return other === fakeOtherBoundEl;
    },
  };
  let cgPostCount = 0;
  let cgWindows = [
    {
      kCGWindowNumber: 42,
      kCGWindowOwnerPID: 1234,
      kCGWindowLayer: 0,
      kCGWindowAlpha: 1,
      kCGWindowName: "Main",
      kCGWindowBounds: { X: 100, Y: 100, Width: 400, Height: 300 },
    },
  ];

  const sandbox = {
    ObjC: {
      import() {},
      bindFunction(fnName) {
        if (fnName === "SLEventPostToPid") {
          throw new Error("SkyLight symbol unavailable in sandbox");
        }
      },
      unwrap(v) {
        return v?.__val !== undefined ? v.__val : v;
      },
      deepUnwrap(v) {
        return v;
      },
      castRefToObject(r) {
        return r;
      },
    },
    Ref: () => [null],
    $: Object.assign((s) => ({ __val: s }), {
      CGWindowListCopyWindowInfo: () => cgWindows,
      AXUIElementCreateApplication: () => ({ role: "AXApplication", focused: fakeFocusedEl }),
      AXUIElementSetMessagingTimeout: () => 0,
      AXUIElementCopyAttributeValue: (el, attr, out) => {
        const key = attr?.__val || attr;
        if (key === "AXFocusedUIElement" && el.focused) {
          out[0] = el.focused;
          return 0;
        }
        if (key === "AXRole" && el.role) {
          out[0] = { __val: el.role };
          return 0;
        }
        if (key === "AXSubrole") {
          out[0] = { __val: el.subrole || "" };
          return 0;
        }
        return -25205;
      },
      AXIsProcessTrusted: () => true,
      NSRunningApplication: { runningApplicationWithProcessIdentifier: () => ({ isNil: () => false, launchDate: { isNil: () => false, timeIntervalSince1970: 1 } }) },
      NSFileHandle: {
        fileHandleWithStandardInput: { availableData: { length: 0 } },
        fileHandleWithStandardOutput: { writeData() {} },
      },
      NSProcessInfo: { processInfo: { systemUptime: 1 } },
      NSThread: { sleepForTimeInterval() {} },
      CGEventSourceCreate: () => ({}),
      CGEventCreateMouseEvent: () => ({}),
      CGEventSetTimestamp() {},
      CGEventSetIntegerValueField() {},
      CGEventSetDoubleValueField() {},
      CGEventPostToPid() {
        cgPostCount += 1;
      },
      CFRelease() {},
      kCGMouseEventClickState: 1,
      kCGMouseEventButtonNumber: 3,
    }),
  };
  vm.createContext(sandbox);
  vm.runInContext(BRIDGE_JXA_SOURCE, sandbox);

  // #4: Missing target binding when elementIndex is provided MUST return editable: false!
  const unboundFocus = sandbox.handleVerifyEditableFocus({
    pid: 1234,
    snapshotId: "s99",
    elementIndex: "5",
  });
  assert.equal(
    unboundFocus.editable,
    false,
    "sky_bypass focus gate must reject when target element handle is missing/unbound"
  );

  // Bound to a DIFFERENT element -> editable: false
  sandbox.retainedSnapshots.s1 = {
    pid: 1234,
    elements: { "5": { el: fakeOtherBoundEl } },
  };
  const wrongFocus = sandbox.handleVerifyEditableFocus({
    pid: 1234,
    snapshotId: "s1",
    elementIndex: "5",
  });
  assert.equal(wrongFocus.editable, false);

  // Bound to the ACTUAL focused element -> editable: true
  sandbox.retainedSnapshots.s1.elements["5"] = { el: fakeFocusedEl };
  const rightFocus = sandbox.handleVerifyEditableFocus({
    pid: 1234,
    snapshotId: "s1",
    elementIndex: "5",
  });
  assert.equal(rightFocus.editable, true);

  // #12: Without SkyLight symbol, handleWindowClick with default/false allowAppPostFallback MUST NOT post CGEventPostToPid!
  const noFallbackWin = sandbox.handleWindowClick({
    pid: 1234,
    screenCoords: true,
    x: 150,
    y: 150,
    wid: 42,
    windowBounds: { x: 100, y: 100, width: 400, height: 300 },
    allowAppPostFallback: false,
  });
  assert.equal(noFallbackWin.delivered, false);
  assert.equal(cgPostCount, 0);

  const yesFallbackWin = sandbox.handleWindowClick({
    pid: 1234,
    screenCoords: true,
    x: 150,
    y: 150,
    wid: 42,
    windowBounds: { x: 100, y: 100, width: 400, height: 300 },
    allowAppPostFallback: true,
  });
  assert.equal(yesFallbackWin.delivered, true);
  assert.equal(yesFallbackWin.method, "app_post");
  assert.equal(cgPostCount > 0, true);

  const postsBeforeMissing = cgPostCount;
  const missingWidWin = sandbox.handleWindowClick({
    pid: 1234,
    screenCoords: true,
    x: 150,
    y: 150,
    wid: 999,
    windowBounds: { x: 100, y: 100, width: 400, height: 300 },
    allowAppPostFallback: true,
  });
  assert.equal(missingWidWin.delivered, false);
  assert.equal(missingWidWin.reason, "window_not_found");
  assert.equal(cgPostCount, postsBeforeMissing);

  // #21: Clearing a nonempty field that stays nonempty MUST return verified: false!
  assert.equal(
    verifySetValueObservation({
      expectedValue: "",
      preElement: { rawText: 'Value: "still here"', isSecure: false },
      postElement: { rawText: 'Value: "still here"', isSecure: false },
    }).verified,
    false
  );
  assert.equal(
    verifySetValueObservation({
      expectedValue: "",
      preElement: { rawText: 'Value: "still here"', isSecure: false },
      postElement: { rawText: 'Value: ""', isSecure: false },
    }).verified,
    true
  );
  // Substring mismatch ("cat" vs "concatenate") MUST return verified: false!
  assert.equal(
    verifySetValueObservation({
      expectedValue: "cat",
      preElement: { rawText: 'Value: "old"', isSecure: false },
      postElement: { rawText: 'Value: "concatenate"', isSecure: false },
    }).verified,
    false
  );

  // #22: Unchanged secure field with directDeliveryVerified: false must remain delivered_unverified
  const reg = new AppSnapshotRegistry();
  const secMeta = parseSnapshotMetadata(
    [`App=com.example.Sec (pid ${process.pid})`, 'Window: "Login", App: Sec.', "\t2 AXSecureTextField ID: pwd"].join("\n")
  );
  reg.recordMeta("com.example.Sec", secMeta, { fromActionPeer: true, includeAx: true, includeScreenshot: false });
  const exec = new BackgroundActionExecutor({
    actionPeer: { async callTool() { return { isError: false, content: [] }; } },
    focusPolicyGuard: new FocusPolicyGuard(),
    registry: reg,
    postActionDelayMs: 0,
  });
  const secVerifyOut = await exec.verifyAndFormatReadBack({
    name: "set_value",
    cleanArgs: { app: "com.example.Sec", element_index: "2", value: "topsecret" },
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "2" },
    result: { isError: false, content: [{ type: "text", text: "ok" }] },
    actionRouteKey: "set_value:native",
    directDeliveryVerified: false,
    preAppKey: "com.example.Sec",
    preSnapshot: reg.getLatestSnapshot("com.example.Sec"),
    preElement: reg.getMeta("com.example.Sec").elements.get("2"),
    preFrameDigest: "same-digest",
    readBackStateFn: async () => ({
      isError: false,
      content: [
        {
          type: "text",
          text: [`App=com.example.Sec (pid ${process.pid})`, 'Window: "Login", App: Sec.', "\t2 AXSecureTextField ID: pwd"].join("\n"),
        },
      ],
    }),
  });
  assert.equal(secVerifyOut.deliveryStatus, "delivered_unverified");
  assert.equal(secVerifyOut.verified, false);
});

test("Codex #5, #6, #7, #9, #13, #14, #19: Broker redacts outbound secrets, blocks quit-app relaunch on pinned refs, reclaims focus on throw/rapid mutations, blocks RPC source spoofing, validates drag bounds, and protects live sockets", async () => {
  // #9: Two rapid mutations across App A and App B must retain BOTH delayed sweep guards!
  let currentFront = { pid: 100, bundleId: "com.google.antigravity", displayName: "Antigravity" };
  const restoredPids = [];
  const rapidGuard = new FocusPolicyGuard({
    focusController: {
      async getFrontmostApp() {
        return currentFront;
      },
      async restoreFrontmostApp(pid) {
        restoredPids.push(pid);
        currentFront = { pid, bundleId: "com.google.antigravity", displayName: "Antigravity" };
        return true;
      },
      sweepDelaysMs: [45],
    },
    resolveTargetInfo: (app) =>
      app === "com.app.A"
        ? { pid: 201, bundleId: "com.app.A", appDisplayName: "AppA", appQuery: app }
        : { pid: 202, bundleId: "com.app.B", appDisplayName: "AppB", appQuery: app },
  });

  const scopeA = await rapidGuard.beginGuard("com.app.A");
  scopeA.finish("click:sky_click");
  const scopeB = await rapidGuard.beginGuard("com.app.B");
  scopeB.finish("click:sky_click");

  // App A steals focus 15ms later -> scopeA's timer MUST still be alive and reclaim + blacklist App A's sky_click!
  currentFront = { pid: 201, bundleId: "com.app.A", displayName: "AppA" };
  await new Promise((r) => setTimeout(r, 75));
  assert.equal(restoredPids.includes(100), true, "App A's sweep guard must not be canceled by App B");
  assert.equal(rapidGuard.isMethodBlocked(["com.app.A"], "click", "sky_click"), true);
  rapidGuard.close();

  // End-to-end Broker test for #5, #6, #7, #13, #14, #19
  const sock = path.join(tmpdir(), `cua-codex-broker-${process.pid}-${Date.now()}.sock`);
  const vaultPid = 999999;
  let appRunning = true;
  let throwOnClick = false;
  let raiseDispatched = 0;
  let dragDispatched = 0;
  let frontApp = { pid: 900, bundleId: "com.google.antigravity", displayName: "Antigravity" };
  const frontRestores = [];

  const peer = {
    async listTools() {
      return { tools: [{ name: "list_apps" }, { name: "get_app_state" }, { name: "query" }, { name: "click" }] };
    },
    async callTool(name, args) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: appRunning
                ? `VaultApp — com.example.Vault [running]`
                : `Finder — com.apple.finder [running]`,
            },
          ],
        };
      }
      if (name === "get_app_state") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: [
                `App=com.example.Vault (pid ${vaultPid})`,
                'Window: "Vault", App: VaultApp.',
                '\t1 button Unlock',
                '\t2 secure text field Value: "SuperSecretCanary99" Help: SecretHint ID: vault_pwd',
              ].join("\n"),
            },
          ],
        };
      }
      if (name === "query") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                window_title: "Vault",
                matches: [
                  {
                    index: 2,
                    role: "AXSecureTextField",
                    title: "SuperSecretCanary99",
                    value: "SuperSecretCanary99",
                    description: "SuperSecretCanary99",
                    text: "SuperSecretCanary99",
                    help: "SuperSecretCanary99",
                    identifier: "vault_pwd",
                  },
                ],
              }),
            },
          ],
        };
      }
      if (name === "perform_secondary_action" && /raise/iu.test(String(args.action))) {
        raiseDispatched += 1;
      }
      if (name === "click" && throwOnClick) {
        frontApp = { pid: vaultPid, bundleId: "com.example.Vault", displayName: "VaultApp" };
        throw new Error("actionPeer pipe disconnected mid-click");
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "codex-tok",
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    pointDragFn: async () => {
      dragDispatched += 1;
      return true;
    },
    focusController: {
      async getFrontmostApp() {
        return frontApp;
      },
      async restoreFrontmostApp(pid) {
        frontRestores.push(pid);
        frontApp = { pid, bundleId: "com.google.antigravity", displayName: "Antigravity" };
        return true;
      },
      sweepDelaysMs: [],
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock, enableFallback: false });

  try {
    // #19: Competing broker on same live socketPath must fail without unlinking the live socket!
    const competing = new ComputerUseBrokerServer({
      webPort: 0,
      uiToken: "competing",
      socketPath: sock,
      actionPeer: peer,
      streamPeer: peer,
    });
    await assert.rejects(() => competing.start(), /already listening|in use/i);
    await competing.close();
    assert.equal(existsSync(sock), true, "Competing broker close() must not unlink live broker's socket");

    // #5: Outbound get_app_state & query responses must NEVER contain SuperSecretCanary99!
    const stateOut = await client.request("tools/call", {
      name: "get_app_state",
      arguments: { app: "com.example.Vault" },
    });
    const stateText = stateOut.content.map((c) => c.text || "").join("\n");
    assert.equal(stateText.includes("SuperSecretCanary99"), false, "get_app_state leaked password canary");

    const queryOut = await client.request("tools/call", {
      name: "query",
      arguments: { app: "com.example.Vault", role: "AXSecureTextField" },
    });
    const queryText = queryOut.content.map((c) => c.text || "").join("\n");
    assert.equal(queryText.includes("SuperSecretCanary99"), false, "query leaked password canary");

    // #13: Caller-supplied `source: "ui"` over RPC must NOT bypass Raise prohibition or paused state!
    const raiseRes = await client.request("tools/call", {
      name: "perform_secondary_action",
      arguments: { app: "com.example.Vault", element_index: "1", action: "Raise" },
      source: "ui",
    });
    assert.equal(raiseDispatched, 0, "RPC caller spoofing source:'ui' bypassed Raise prohibition");
    assert.match(raiseRes.content[0].text, /Skipped Raise/);

    // #14: Tiny Window Override drag must reject out-of-bounds endpoints!
    const meta = broker.registry.getMeta("com.example.Vault");
    meta.tinyWindowOverride = {
      wid: 55,
      bounds: { x: 100, y: 100, width: 200, height: 200 },
      imgWidth: 100,
      imgHeight: 100,
    };
    const badDrag = await client.request("tools/call", {
      name: "drag",
      arguments: { app: "com.example.Vault", from_x: -90, from_y: 10, to_x: 510, to_y: 50 },
    });
    assert.equal(badDrag.isError, true);
    assert.equal(dragDispatched, 0);
    meta.tinyWindowOverride = null;

    // #7: Thrown exception during dispatch MUST still reclaim stolen focus!
    throwOnClick = true;
    await assert.rejects(() =>
      client.request("tools/call", {
        name: "click",
        arguments: { app: "com.example.Vault", element_index: "1" },
      })
    );
    throwOnClick = false;
    assert.equal(frontRestores.includes(900), true, "Dispatch exception bypassed focus reclamation");

    // #6: App exits (`Cmd+Q`) -> stale pinned `@s1:1` MUST reject immediately with STALE_REF without relaunching!
    // Use a non-existent bundle query to verify launchAppInBackground isn't invoked or track state
    appRunning = false;
    const quitPinnedRes = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.example.Vault", element_index: "@s1:1" },
    });
    assert.equal(quitPinnedRes.isError, true);
    assert.match(quitPinnedRes.content[0].text, /ErrorCode:\s*STALE_REF/);
    assert.match(quitPinnedRes.content[0].text, /Delivery:\s*not_delivered/);
  } finally {
    await client.close();
    await broker.close();
  }
});

test("Codex #15, #16, #17, #18, #20, #28: Worker/stdin/JSON-RPC/HTTP boundary hardening & UI view-generation fencing", async () => {
  // #16: NativeComputerUsePeer attaches stdin 'error' listener so EPIPE cannot crash process
  const peer = new NativeComputerUsePeer({
    name: "epipe-test-peer",
    command: process.execPath,
    args: [
      "-e",
      `process.stdin.on("data", (d) => {
        const m = JSON.parse(String(d).trim());
        if (m.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");
        } else {
          process.exit(1);
        }
      });`,
    ],
  });
  await peer.ensureStarted();
  assert.equal(peer.child.stdin.listenerCount("error") > 0, true, "child.stdin must have an error listener");
  // Emitting EPIPE directly on child.stdin must NOT throw uncaughtException
  peer.child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  peer.close();

  // #17: runJsonRpcStdioServer responds -32600 Invalid Request to `null\n`, `[]\n`, and `{"id":7,"method":123}\n`
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  let outBuf = "";
  output.setEncoding("utf8");
  output.on("data", (c) => {
    outBuf += c;
    let nl;
    while ((nl = outBuf.indexOf("\n")) >= 0) {
      const l = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (l) lines.push(JSON.parse(l));
    }
  });
  runJsonRpcStdioServer({
    serverInfo: { name: "test", version: "1.0.0" },
    onListTools: async () => ({ tools: [] }),
    onCallTool: async () => ({ content: [] }),
    input,
    output,
    registerSignals: false,
  });
  input.write('null\n[]\n{"jsonrpc":"2.0","id":7,"method":123}\n{"jsonrpc":"2.0","id":8,"method":"initialize","params":null}\n');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(lines[0].error.code, -32600);
  assert.equal(lines[1].error.code, -32600);
  assert.equal(lines[2].id, 7);
  assert.equal(lines[2].error.code, -32600);
  assert.equal(lines[3].id, 8);
  assert.ok(lines[3].result.protocolVersion);

  // #18: SidecarWebAdapter returns HTTP 400 on malformed target `//[/` without unhandledRejection
  let unhandled = null;
  const onUnhandled = (err) => {
    unhandled = err;
  };
  process.on("unhandledRejection", onUnhandled);
  const web = new SidecarWebAdapter({
    webPort: 0,
    uiToken: "secret-tok",
    state: { permissions: {}, runningApps: [], recentActions: [], headlessStats: {} },
    brokerBootId: "boot-1",
    onInteract: async (app, data) => ({ ok: true, app, data }),
  });
  const port = await web.start();
  try {
    const statusCode = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
        sock.write("GET //[/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
      });
      let raw = "";
      sock.setEncoding("utf8");
      sock.on("data", (d) => {
        raw += d;
      });
      sock.on("end", () => {
        const m = /^HTTP\/1\.[01]\s+(\d+)/.exec(raw);
        resolve(m ? Number(m[1]) : 0);
      });
      sock.on("error", reject);
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled, null, "Malformed HTTP URL must not cause unhandledRejection");
    assert.equal(statusCode === 400 || statusCode === 401, true);

    // #20: Server rejects stale brokerBootId on /api/interact
    const staleBootRes = await fetch(`http://127.0.0.1:${port}/api/interact`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Sidecar-Token": "secret-tok" },
      body: JSON.stringify({
        app: "com.example.AppA",
        brokerBootId: "old-boot-id",
        kind: "click",
        normX: 0.5,
        normY: 0.5,
      }),
    });
    assert.equal(staleBootRes.status, 409);
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
    await web.close();
  }

    // #20 & #28: Verify UI HTML fences loadFrame/singleClickTimer by viewGeneration and renders unified winMeta
  const uiHtml = readFileSync(UI_HTML_PATH, "utf8");
  assert.match(uiHtml, /viewGeneration/);
  assert.match(uiHtml, /renderWinMeta/);

  // #15: PersistentAxBridge fences worker close/stdout callbacks by generation so a stale worker's delayed close cannot reject Worker 2's pending requests!
  const spawnedWorkers = [];
  const bridge = new PersistentAxBridge({
    enabled: true,
    spawnFn() {
      const workerIdx = spawnedWorkers.length + 1;
      const proc = new EventEmitter();
      proc.exitCode = null;
      proc.killed = false;
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new Writable({
        write(chunk, _enc, cb) {
          const msg = JSON.parse(String(chunk).trim());
          if (msg.method === "ping") {
            proc.stdout.write(`${JSON.stringify({ id: msg.id, ok: true, result: { pong: true } })}\n`);
          } else if (workerIdx === 2 && msg.method === "frontmost_app") {
            setTimeout(() => {
              proc.stdout.write(
                `${JSON.stringify({ id: msg.id, ok: true, result: { pid: 777, bundleId: "com.test.w2" } })}\n`
              );
            }, 35);
          }
          // Worker 1 hangs on non-ping requests to trigger timeout recycling!
          cb();
        },
      });
      proc.kill = () => {};
      spawnedWorkers.push(proc);
      return proc;
    },
  });

  // 1) Worker 1 starts and times out on a 25ms request -> recycled
  await assert.rejects(
    () => bridge.request("frontmost_app", {}, { timeoutMs: 25 }),
    /timeout/i
  );
  assert.equal(spawnedWorkers.length, 1);

  // 2) Worker 2 starts and sends an in-flight request; while in flight, Worker 1 emits delayed `close`!
  const w2Promise = bridge.request("frontmost_app", {}, { timeoutMs: 500 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(spawnedWorkers.length, 2);
  spawnedWorkers[0].emit("close", 0, "SIGKILL");

  const w2Result = await w2Promise;
  assert.equal(w2Result.pid, 777, "Delayed close from Worker 1 must not abort Worker 2's pending request");
  bridge.close();
});

test("Codex #23, #24, #25, #26: Installer preserves 0600 mcp_config permissions, backs up mixed-ownership entries, preserves post-install user replacements, and aborts cleanup on corrupt mcp_config", async () => {
  const fakeHome = mkdtempSync(path.join(tmpdir(), "cua-codex-inst-"));
  const configDir = path.join(fakeHome, ".gemini", "config");
  const installDir = path.join(fakeHome, ".gemini", "codex-style-computer-use");
  mkdirSync(configDir, { recursive: true });

  const fakeOcuAppBin = path.join(
    configDir,
    "computer-use-1.1.3/node_modules/open-computer-use/dist/Open Computer Use.app/Contents/MacOS"
  );
  const fakeOcuReplDir = path.join(
    configDir,
    "computer-use-1.1.3/node_modules/open-computer-use/scripts/node-repl"
  );
  mkdirSync(fakeOcuAppBin, { recursive: true });
  mkdirSync(fakeOcuReplDir, { recursive: true });
  writeFileSync(path.join(fakeOcuAppBin, "OpenComputerUse"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(path.join(fakeOcuReplDir, "open-computer-use-repl.mjs"), "export {};\n");

  const mcpPath = path.join(configDir, "mcp_config.json");
  const foreignReplEntry = { command: "/foreign/repl-server", args: ["--stdio"] };

  try {
    // #23 & #26: Mixed ownership (`computer-use` already ours, `computer-use-js` foreign) + mode 0600
    writeFileSync(
      mcpPath,
      JSON.stringify(
        {
          mcpServers: {
            "computer-use": {
              command: "/custom/bin/node",
              args: [path.join(installDir, "src", "mcp-server.mjs")],
            },
            "computer-use-js": foreignReplEntry,
          },
        },
        null,
        2
      ),
      { mode: 0o600 }
    );

    await installCodexComputerUse({
      sourceRoot: PROJECT_ROOT,
      homeDir: fakeHome,
      installDir,
      nodeExecPath: "/custom/bin/node",
      skipDoctor: true,
      skipProcessKill: true,
      liveRpcFn: async () => false,
    });

    assert.equal(
      statSync(mcpPath).mode & 0o777,
      0o600,
      "mcp_config.json mode 0600 must be preserved across install"
    );

    // #24: User manually replaces `computer-use` after installation (even pointing to a separate checkout named `codex-style-computer-use`!)
    // -> uninstall must NOT overwrite user's replacement, while `computer-use-js` (still ours) must restore `foreignReplEntry`!
    const userReplacement = {
      command: "/user/node",
      args: ["/Users/dev/separate-fork/codex-style-computer-use/src/mcp-server.mjs"],
    };
    const afterInstallMcp = JSON.parse(readFileSync(mcpPath, "utf8"));
    afterInstallMcp.mcpServers["computer-use"] = userReplacement;
    writeFileSync(mcpPath, JSON.stringify(afterInstallMcp, null, 2), { mode: 0o600 });

    // #25: Corrupt mcp_config.json -> uninstall must fail BEFORE deleting installDir or recovery data!
    writeFileSync(mcpPath, "{ broken json", { mode: 0o600 });
    await assert.rejects(() =>
      uninstallCodexComputerUse({
        homeDir: fakeHome,
        installDir,
        skipProcessKill: true,
        liveRpcFn: async () => false,
      })
    );
    assert.equal(existsSync(installDir), true, "installDir must not be deleted when mcp_config restoration fails");

    // Fix mcp_config.json and run uninstall -> user's `computer-use` replacement stays, `computer-use-js` restores foreignReplEntry, mode stays 0600!
    writeFileSync(mcpPath, JSON.stringify(afterInstallMcp, null, 2), { mode: 0o600 });
    await uninstallCodexComputerUse({
      homeDir: fakeHome,
      installDir,
      skipProcessKill: true,
      liveRpcFn: async () => false,
    });

    assert.equal(statSync(mcpPath).mode & 0o777, 0o600);
    const finalMcp = JSON.parse(readFileSync(mcpPath, "utf8"));
    assert.deepEqual(finalMcp.mcpServers["computer-use"], userReplacement);
    assert.deepEqual(finalMcp.mcpServers["computer-use-js"], foreignReplEntry);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Codex pass-2 verification: pinned Raise never relaunches quit app, early STALE_REF finalizes focus sweeps, missing postElement & unrelated frame changes never falsely verify set_value, and UI clears canvas on app switch", async () => {
  // #21 pass-2: Missing postElement must NOT match Value: "cat" from an unrelated field in readBackText
  const missingTargetObs = verifySetValueObservation({
    expectedValue: "cat",
    postElement: null,
    readBackText: '\t9 text field Value: "cat" ID: unrelated_field',
    isSecure: false,
  });
  assert.equal(missingTargetObs.verified, null);

  // #22 pass-2: Unrelated frame digest change (e.g. blinking caret/clock) must NOT verify secure field when directDeliveryVerified is false
  const reg = new AppSnapshotRegistry();
  const secMeta = parseSnapshotMetadata(
    [`App=com.example.Sec2 (pid ${process.pid})`, 'Window: "Login", App: Sec2.', "\t2 AXSecureTextField ID: pwd"].join("\n")
  );
  reg.recordMeta("com.example.Sec2", secMeta, { fromActionPeer: true, includeAx: true, includeScreenshot: true });
  const exec = new BackgroundActionExecutor({
    actionPeer: { async callTool() { return { isError: false, content: [] }; } },
    focusPolicyGuard: new FocusPolicyGuard(),
    registry: reg,
    postActionDelayMs: 0,
  });
  const secFrameChangedOut = await exec.verifyAndFormatReadBack({
    name: "set_value",
    cleanArgs: { app: "com.example.Sec2", element_index: "2", value: "topsecret" },
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "2" },
    result: { isError: false, content: [{ type: "text", text: "ok" }] },
    actionRouteKey: "set_value:native",
    directDeliveryVerified: false,
    preAppKey: "com.example.Sec2",
    preSnapshot: reg.getLatestSnapshot("com.example.Sec2"),
    preElement: reg.getMeta("com.example.Sec2").elements.get("2"),
    preFrameDigest: "digest-before",
    readBackStateFn: async () => ({
      isError: false,
      content: [
        {
          type: "text",
          text: [`App=com.example.Sec2 (pid ${process.pid})`, 'Window: "Login", App: Sec2.', "\t2 AXSecureTextField ID: pwd"].join("\n"),
        },
        {
          type: "image",
          mimeType: "image/jpeg",
          data: Buffer.from("different-clock-pixels").toString("base64"),
        },
      ],
    }),
  });
  assert.equal(secFrameChangedOut.deliveryStatus, "delivered_unverified");
  assert.equal(secFrameChangedOut.verified, false);

  // #20 pass-2: UI clears displayedFrameApp on app switch and requires displayedFrameApp === currentAppIdentity() for canvas clicks
  const uiHtml = readFileSync(UI_HTML_PATH, "utf8");
  assert.match(uiHtml, /clearDisplayedCanvas/);
  assert.match(uiHtml, /requireRenderedFrame:\s*true/);

  // #6 & #7 pass-2:
  // 1) Pinned Raise (`@s1:1`) on an exited app returns STALE_REF without calling get_app_state or relaunching
  // 2) Stale click (`@s99:1`) that warms app state and returns early STALE_REF STILL finalizes focus sweep and reclaims delayed activation!
  const sock = path.join(tmpdir(), `cua-pass2-verify-${process.pid}-${Date.now()}.sock`);
  let appRunning = false;
  let stateCallsWhileQuit = 0;
  let frontApp = { pid: 901, bundleId: "com.google.antigravity", displayName: "Antigravity" };
  const restored = [];

  const peer = {
    async listTools() {
      return { tools: [{ name: "list_apps" }, { name: "get_app_state" }, { name: "click" }, { name: "perform_secondary_action" }] };
    },
    async callTool(name) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: appRunning
                ? `TargetApp — com.example.Pass2 [running]`
                : `Finder — com.apple.finder [running]`,
            },
          ],
        };
      }
      if (name === "get_app_state") {
        if (!appRunning) stateCallsWhileQuit += 1;
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: [`App=com.example.Pass2 (pid ${process.pid})`, 'Window: "Main", App: TargetApp.', "\t1 button Go"].join("\n"),
            },
          ],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "tok",
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    focusController: {
      async getFrontmostApp() {
        return frontApp;
      },
      async restoreFrontmostApp(pid) {
        restored.push(pid);
        frontApp = { pid, bundleId: "com.google.antigravity", displayName: "Antigravity" };
        return true;
      },
      sweepDelaysMs: [35],
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock, enableFallback: false });

  try {
    const pinnedRaiseOnQuit = await client.request("tools/call", {
      name: "perform_secondary_action",
      arguments: { app: "com.example.Pass2", element_index: "@s1:1", action: "Raise" },
    });
    assert.equal(pinnedRaiseOnQuit.isError, true);
    assert.match(pinnedRaiseOnQuit.content[0].text, /STALE_REF/);
    assert.equal(stateCallsWhileQuit, 0, "Pinned Raise on exited app must not warm/launch app");

    // Now app is running with cold cache; stale click `@s99:1` warms state and returns STALE_REF early,
    // then target app activates 15ms later -> sweep MUST reclaim focus!
    appRunning = true;
    const staleEarly = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.example.Pass2", element_index: "@s99:1" },
    });
    assert.equal(staleEarly.isError, true);
    assert.match(staleEarly.content[0].text, /STALE_REF/);

    frontApp = { pid: process.pid, bundleId: "com.example.Pass2", displayName: "TargetApp" };
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(restored.includes(901), true, "Early STALE_REF return after warm_state must finalize focus sweep");
  } finally {
    await client.close();
    await broker.close();
  }
});

test("M4 invoke_menu end-to-end broker routing, security/focused refusals, sent_unknown, and actionMetricsV1 telemetry", async () => {
  const sock = `/tmp/agy-cua-m4-menu-${process.pid}.sock`;
  let invokeBehavior = "ok";
  let securityProtected = false;
  let callCount = 0;

  const peer = {
    agentInstanceId: "peer-m4-menu",
    async listTools() {
      return {
        tools: [
          { name: "list_apps", description: "list", inputSchema: { type: "object", properties: {} } },
          { name: "get_app_state", description: "state", inputSchema: { type: "object", properties: { app: { type: "string" } } } },
        ],
      };
    },
    async callTool(name) {
      if (name === "list_apps") {
        return { isError: false, content: [{ type: "text", text: "TextEdit — com.apple.TextEdit [running]" }] };
      }
      return {
        isError: false,
        content: [{ type: "text", text: `App=com.apple.TextEdit (pid ${process.pid})\nWindow: "Untitled", App: TextEdit.\n` }],
      };
    },
    close() {},
  };

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    uiToken: "menu-tok",
    socketPath: sock,
    actionPeer: peer,
    streamPeer: peer,
    launchHelperOnStart: false,
    runningAppIdentityFn: async () => ({
      pid: process.pid,
      bundleId: "com.apple.TextEdit",
      displayName: "TextEdit",
      processToken: `${process.pid}:menu1`,
    }),
    processIdentityFn: async (pid) => ({ pid, processToken: `${pid}:menu1` }),
    axBridge: {
      enabled: true,
      async checkPermissions() {
        return { accessibility: true, screenRecording: true };
      },
      async probeSecurityPrompts() {
        return {
          status: "complete",
          seq: 1,
          frontmostPid: 9999,
          entries: securityProtected
            ? [{ pid: process.pid, windowId: 777, kind: "security_agent", boundsPt: { x: 0, y: 0, width: 100, height: 100 } }]
            : [],
        };
      },
      async invokeMenu(_pid, opts) {
        callCount += 1;
        assert.equal(opts.windowId, 777);
        if (invokeBehavior === "ambiguous") {
          return { delivered: false, deliveryState: "not_sent", code: "MENU_PATH_AMBIGUOUS", reason: "ambiguous_sibling_match" };
        }
        if (invokeBehavior === "sent_unknown") {
          const err = new Error("PersistentAxBridge partial invoke_menu delivery (ax_cannot_complete)");
          err.code = "WRITE_OUTCOME_UNKNOWN";
          err.deliveryState = "sent_unknown";
          err.dispatched = true;
          throw err;
        }
        return { delivered: true, verified: false, deliveryState: "delivered", route: "invoke_menu:ax_press" };
      },
      async close() {},
    },
    focusController: {
      async getFrontmostApp() {
        return { pid: 100, bundleId: "com.google.antigravity", displayName: "Antigravity" };
      },
      async restoreFrontmostApp() {
        return true;
      },
      sweepDelaysMs: [],
    },
  });

  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock, enableFallback: false });

  try {
    const toolsList = await client.request("tools/list", {});
    assert.equal(toolsList.tools.some((t) => t.name === "invoke_menu"), true);

    // 1. Happy path returns sent + unconfirmed receipt
    const okRes = await client.request("tools/call", {
      name: "invoke_menu",
      arguments: { app: "com.apple.TextEdit", window_id: 777, path: ["File", "Save..."] },
      source: "ai",
    });
    assert.equal(Boolean(okRes.isError), false);
    assert.equal(okRes.structuredContent.dispatch, "sent");
    assert.equal(okRes.structuredContent.effect, "unconfirmed");
    assert.equal(okRes.structuredContent.route, "invoke_menu:ax_press");
    assert.equal(callCount, 1);

    // 2. Ambiguous refusal forwards exact code & receipt
    invokeBehavior = "ambiguous";
    const ambRes = await client.request("tools/call", {
      name: "invoke_menu",
      arguments: { app: "com.apple.TextEdit", window_id: 777, path: ["File", "Duplicate"] },
      source: "ai",
    });
    assert.equal(ambRes.isError, true);
    assert.equal(ambRes.code, "MENU_PATH_AMBIGUOUS");
    assert.equal(ambRes.structuredContent.dispatch, "not_sent");

    // 3. sent_unknown returns WRITE_OUTCOME_UNKNOWN & safe_to_retry=false
    securityProtected = false;
    invokeBehavior = "sent_unknown";
    const unkRes = await client.request("tools/call", {
      name: "invoke_menu",
      arguments: { app: "com.apple.TextEdit", window_id: 777, path: ["File", "Save..."] },
      source: "ai",
    });
    assert.equal(unkRes.isError, true);
    assert.equal(unkRes.deliveryState, "sent_unknown");
    assert.equal(unkRes.structuredContent.safeToRetry, false);

    // 4. Security prompt protected blocks before calling axBridge.invokeMenu (keeps unidirectional latch strict)
    securityProtected = true;
    invokeBehavior = "ok";
    const secRes = await client.request("tools/call", {
      name: "invoke_menu",
      arguments: { app: "com.apple.TextEdit", window_id: 777, path: ["File", "Save..."] },
      source: "ai",
    });
    assert.equal(secRes.isError, true);
    assert.equal(secRes.code, "SECURITY_PROMPT_PROTECTED");
    assert.equal(callCount, 3, "SecurityPromptGuard must block invoke_menu before AXPress");

    // 5. state/get exposes headlessStats.actionMetricsV1 accurately (plus click:window_post hits unidirectional latch)
    securityProtected = false; // Even if probe clears immediately, unidirectional latch stays active within 125ms
    let winClickCalled = 0;
    broker.actionExecutor.windowClickFn = async () => {
      winClickCalled += 1;
      return { delivered: true, method: "window_post", wid: 777 };
    };
    broker.registry.recordMeta(
      "com.apple.TextEdit",
      {
        bundleId: "com.apple.TextEdit",
        pid: process.pid,
        windowId: 777,
        windowTitle: "Untitled",
        elementsText: "1 AXButton Save [10,10 80x24]",
      },
      { fromActionPeer: true, includeAx: true, includeScreenshot: true, actionDims: { width: 800, height: 600 }, processToken: `${process.pid}:menu1` }
    );
    const localBlockedClick = await client.request("tools/call", {
      name: "click",
      arguments: { app: "com.apple.TextEdit", element_index: "1", click_method: "window_post" },
      source: "ai",
    });
    assert.equal(localBlockedClick.isError, true);
    assert.equal(localBlockedClick.code, "SECURITY_PROMPT_PROTECTED");
    assert.equal(winClickCalled, 0, "SecurityPromptGuard unidirectional latch must block local window_post click");

    const state = await client.request("state/get", {});
    const metrics = state.headlessStats?.actionMetricsV1;
    assert.ok(metrics);
    assert.equal(metrics.mutationAttempts, 5);
    assert.equal(metrics.promptRefusals, 2);
    assert.equal(metrics.dispatchUnknown, 1);
  } finally {
    await client.close();
    await broker.close();
    rmSync(sock, { force: true });
  }
});

test("Post-review fixes (#1-#4, #6, #8): bypass unknown, act fallback permit refresh/metrics, channel consistency, UI metadata, tight vanish budget", async () => {
  const { ActionMetricsRegistry } = await import("../src/action-metrics.mjs");
  const {
    SecurityPromptGuard,
    createSecurityPromptError,
    hasActiveSecurityPromptChannel,
  } = await import("../src/security-prompt-guard.mjs");
  const { TakeoverController } = await import("../src/takeover-controller.mjs");

  // #1: set_value bypass blocking after cmd+a + BackSpace must report WRITE_OUTCOME_UNKNOWN / sent_unknown
  {
    const metrics = new ActionMetricsRegistry();
    const registry = new AppSnapshotRegistry();
    const noteEl = {
      index: "1",
      role: "AXTextField",
      rawText: "NoteBody",
      isSecure: false,
      bounds: { x: 20, y: 20, w: 300, h: 40 },
    };
    registry.recordMeta(
      "com.apple.Notes",
      {
        bundleId: "com.apple.Notes",
        pid: process.pid,
        windowId: 501,
        windowTitle: "Notes",
        windowBounds: { x: 0, y: 0, w: 800, h: 600 },
        windowCount: 1,
        singleWindowProven: true,
        elements: new Map([["1", noteEl]]),
      },
      { fromActionPeer: true, includeAx: true, includeScreenshot: true, actionDims: { width: 800, height: 600 }, processToken: `${process.pid}:bypass1` }
    );
    const fpg = new FocusPolicyGuard();
    fpg.recordSteal("com.apple.Notes", "set_value:native");
    let promptActive = false;
    let insertCalls = 0;
    const guard = new SecurityPromptGuard({
      probeJxa: async () => ({
        status: "complete",
        seq: promptActive ? 2 : 1,
        frontmostPid: 9999,
        entries: promptActive
          ? [{ pid: process.pid, windowId: 501, kind: "tcc", boundsPt: { x: 0, y: 0, width: 100, height: 100 } }]
          : [],
      }),
    });
    const exec = new BackgroundActionExecutor({
      registry,
      actionPeer: { agentInstanceId: "p1", async callTool() { throw new Error("unexpected peer"); } },
      focusPolicyGuard: fpg,
      takeoverController: new TakeoverController(),
      securityPromptGuard: guard,
      explicitSecurityPromptGuard: true,
      actionMetrics: metrics,
      axBridge: { enabled: true, async checkPermissions() { return { accessibility: true }; }, async pressActionTarget() { return { delivered: true, method: "accessibility" }; } },
      windowClickFn: async () => ({ delivered: true, method: "window_post" }),
      editableFocusFn: async () => ({ editable: true, role: "AXTextField" }),
      windowKeyFn: async (_pid, key) => {
        if (key === "BackSpace") {
          promptActive = true;
          await new Promise((r) => setTimeout(r, 140));
        }
        return { delivered: true, method: "window_key" };
      },
      selectedTextInsertFn: async () => {
        insertCalls += 1;
        return { delivered: true, method: "ax_selected_text" };
      },
      postActionDelayMs: 0,
    });
    const out = await exec.dispatch({
      name: "set_value",
      app: "com.apple.Notes",
      cleanArgs: { app: "com.apple.Notes", window_id: 501, element_index: "1", value: "测试中文" },
      parsedRef: { ok: true, hasElementRef: true, rawIndex: "1", qualified: false },
      validatedElement: noteEl,
      windowDelivery: { pinned: true, windowId: 501, requiredWindowId: 501 },
    });
    assert.equal(out.result.isError, true);
    assert.equal(out.result.code, "WRITE_OUTCOME_UNKNOWN");
    assert.equal(out.result.deliveryState, "sent_unknown");
    assert.equal(out.result.structuredContent?.dispatch, "sent_unknown");
    assert.equal(insertCalls, 0);
  }

  // #2 & #3 & #8: act >125ms AX->window_post fallback refreshes permit; sync SecurityPromptError returns actResultV1 & counts 1x; tight vanish budget passes on 1 sample
  {
    const sock = path.join(tmpdir(), `cua-act-postrev-${process.pid}-${Date.now()}.sock`);
    let probeCalls = 0;
    let promptBlocked = false;
    let throwInBeforeWrite = false;
    let pressDelayMs = 145;
    let pressReturn = { delivered: false, reason: "ax_press_unavailable" };

    const peer = {
      agentInstanceId: "p-act",
      async listTools() { return { tools: [] }; },
      async callTool(name) {
        if (name === "list_apps") {
          return { isError: false, content: [{ type: "text", text: "Google Chrome — com.google.Chrome [running]" }] };
        }
        if (name === "query") {
          return {
            isError: false,
            content: [{
              type: "text",
              text: JSON.stringify({
                app: "com.google.Chrome",
                window_id: 602,
                window_title: "Doc",
                matches: [{ index: "1", role: "AXButton", text: "Submit", window_id: 602, bounds: { x: 20, y: 20, w: 80, h: 24 } }],
              }),
            }],
          };
        }
        if (name === "get_app_state") {
          return {
            isError: false,
            content: [{ type: "text", text: `App=com.google.Chrome (pid ${process.pid})\nWindow: "Doc", App: Google Chrome.\n1 AXButton Submit [20,20 80x24]` }],
          };
        }
        return { isError: true, content: [{ type: "text", text: "peer_click_blocked" }] };
      },
      close() {},
    };
    const axBridge = {
      enabled: true,
      async checkPermissions() {
        return { accessibility: true, screenRecording: true };
      },
      async findRunningApp() {
        return { alive: true, pid: process.pid, bundleId: "com.google.Chrome", processToken: `${process.pid}:act1` };
      },
      async getProcessInfo(pid) {
        return { alive: true, guiApp: true, pid, bundleId: "com.google.Chrome", processToken: `${pid}:act1` };
      },
      async probeSecurityPrompts() {
        probeCalls += 1;
        return {
          status: "complete",
          seq: probeCalls,
          frontmostPid: 9999,
          entries: promptBlocked
            ? [{ pid: process.pid, windowId: 602, kind: "security_agent", boundsPt: { x: 0, y: 0, width: 80, height: 80 } }]
            : [],
        };
      },
      async resolveActionTarget(_pid, opts) {
        return {
          resolved: true,
          wid: opts?.wid || 602,
          windowBounds: { x: 0, y: 0, w: 800, h: 600 },
          role: "AXButton",
          hasAxPress: true,
          hops: 0,
          localBounds: { x: 20, y: 20, w: 80, h: 24 },
          centerLocalPoint: { x: 60, y: 32 },
        };
      },
      async pressActionTarget() {
        if (pressDelayMs > 0) await new Promise((r) => setTimeout(r, pressDelayMs));
        if (throwInBeforeWrite) {
          throw createSecurityPromptError("SECURITY_PROMPT_PROTECTED", "latched during write");
        }
        return pressReturn;
      },
      async observeWindow() {
        return {
          target: { bundleId: "com.google.Chrome", pid: process.pid, processToken: `${process.pid}:act1`, windowId: 602 },
          title: "Doc",
          source: "native_ax",
          sourceTrusted: true,
          walk_complete: true,
          elements_complete: true,
          observations_truncated: false,
          observations: [{ kind: "text", role: "AXButton", text: "Done" }],
          elements: [buildElementDescriptor({ role: "AXButton", title: "Done" })],
          incompleteReasons: [],
        };
      },
      async close() {},
    };
    const broker = new ComputerUseBrokerServer({
      webPort: 0,
      socketPath: sock,
      infoPath: null,
      actionPeer: peer,
      streamPeer: peer,
      launchHelperOnStart: false,
      axBridge,
      permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
      runningAppIdentityFn: async () => ({ pid: process.pid, bundleId: "com.google.Chrome", displayName: "Google Chrome", processToken: `${process.pid}:act1` }),
      processIdentityFn: async (pid) => ({ pid, processToken: `${pid}:act1` }),
      focusController: {
        async getFrontmostApp() { return { pid: 100, bundleId: "com.google.antigravity" }; },
        async restoreFrontmostApp() { return true; },
        sweepDelaysMs: [],
      },
    });
    await broker.start();
    try {
      broker.registry.recordMeta(
        "com.google.Chrome",
        {
          bundleId: "com.google.Chrome",
          pid: process.pid,
          windowId: 602,
          windowTitle: "Doc",
          windowBounds: { x: 0, y: 0, w: 800, h: 600 },
          windowCount: 1,
          singleWindowProven: true,
          elementsText: "1 AXButton Submit [20,20 80x24]",
        },
        { fromActionPeer: true, includeAx: true, includeScreenshot: true, actionDims: { width: 800, height: 600 }, processToken: `${process.pid}:act1` }
      );
      broker.actionExecutor.windowClickFn = async (_pid, opts) => {
        opts.beforeWriteCheck?.();
        return { delivered: true, method: "window_post", wid: 602 };
      };

      // #2: Fallback after >145ms AX attempt obtains fresh permit instead of permit_expired
      const okFallback = await broker.executeToolCall(
        "act",
        { app: "com.google.Chrome", window_id: 602, target: { text: "Submit" }, reveal: { max_scroll_steps: 0 }, expect: { text_disappears: ["Modal"] }, timeout_ms: 600 },
        { source: "ai" }
      );
      assert.equal(okFallback.isError, false, `Expected fallback act success, got: ${okFallback.content?.[0]?.text}`);
      const okPayload = JSON.parse(okFallback.content[0].text);
      assert.equal(okPayload.status, "ok");
      assert.equal(okFallback.structuredContent?.effect, "verified");
      assert.ok(probeCalls >= 2, "Expected fresh probe for window_post fallback after >125ms AX failure");

      // #8: Tight 80ms vanish budget passes cleanly on 1 stable observation
      pressDelayMs = 0;
      pressReturn = { delivered: true, method: "accessibility" };
      const tightVanish = await broker.executeToolCall(
        "act",
        { app: "com.google.Chrome", window_id: 602, target: { text: "Submit" }, reveal: { max_scroll_steps: 0 }, expect: { text_disappears: ["Modal"] }, timeout_ms: 80 },
        { source: "ai" }
      );
      assert.equal(tightVanish.isError, false, `Expected tight vanish budget to pass: ${tightVanish.content?.[0]?.text}`);
      assert.equal(JSON.parse(tightVanish.content[0].text).verified, true);
      assert.equal(tightVanish.structuredContent?.effect, "verified");

      // #3: Gate refusal in act counts promptRefusals exactly once
      const beforeGate = broker.actionMetrics.snapshot().promptRefusals;
      promptBlocked = true;
      const gateBlocked = await broker.executeToolCall(
        "act",
        { app: "com.google.Chrome", window_id: 602, target: { text: "Submit" }, reveal: { max_scroll_steps: 0 }, expect: { text_disappears: ["Modal"] }, timeout_ms: 500 },
        { source: "ai" }
      );
      assert.equal(gateBlocked.isError, true);
      assert.equal(gateBlocked.code, "SECURITY_PROMPT_PROTECTED");
      assert.equal(broker.actionMetrics.snapshot().promptRefusals - beforeGate, 1);

      // #2 + #3: Sync SecurityPromptError thrown inside write counts 1x and returns structured actResultV1 without throwing
      await new Promise((r) => setTimeout(r, 140));
      promptBlocked = false;
      throwInBeforeWrite = true;
      const beforeSync = broker.actionMetrics.snapshot().promptRefusals;
      const syncBlocked = await broker.executeToolCall(
        "act",
        { app: "com.google.Chrome", window_id: 602, target: { text: "Submit" }, reveal: { max_scroll_steps: 0 }, expect: { text_disappears: ["Modal"] }, timeout_ms: 500 },
        { source: "ai" }
      );
      assert.equal(syncBlocked.isError, true);
      assert.equal(syncBlocked.code, "SECURITY_PROMPT_PROTECTED");
      const syncPayload = JSON.parse(syncBlocked.content[0].text.replace(/^\[[A-Z0-9_]+\]\s*/u, ""));
      assert.equal(syncPayload.status, "cancelled");
      assert.equal(syncBlocked.structuredContent?.code, "SECURITY_PROMPT_PROTECTED");
      assert.equal(broker.actionMetrics.snapshot().promptRefusals - beforeSync, 1);
    } finally {
      await broker.close();
      rmSync(sock, { force: true });
    }
  }

  // #4: Consistent active-channel rule (disabled test AxBridge skips both local & peer; closed enabled AxBridge fails closed)
  {
    const disabledAx = new PersistentAxBridge({ enabled: false });
    const closedEnabledAx = new PersistentAxBridge({ enabled: true, spawnFn: () => { throw new Error("no spawn"); } });
    await closedEnabledAx.close();
    assert.equal(hasActiveSecurityPromptChannel({ axBridge: disabledAx }), false);
    assert.equal(hasActiveSecurityPromptChannel({ axBridge: closedEnabledAx }), true);

    const guard = new SecurityPromptGuard({ probeHelper: async () => undefined, probeJxa: async () => undefined });
    const reg = new AppSnapshotRegistry();
    reg.recordMeta("com.apple.TextEdit", { bundleId: "com.apple.TextEdit", pid: process.pid, windowId: 700, windowCount: 1, singleWindowProven: true }, { fromActionPeer: true, processToken: `${process.pid}:c1` });

    // Local + peer agree when channel disabled (test setup)
    const testExec = new BackgroundActionExecutor({
      registry: reg,
      actionPeer: { agentInstanceId: "p-ch", async callTool(_n, _a, _t, opts) { await opts?.prepareDispatch?.(); return { isError: false, content: [{ type: "text", text: "ok" }] }; } },
      focusPolicyGuard: new FocusPolicyGuard(),
      securityPromptGuard: guard,
      explicitSecurityPromptGuard: false,
      axBridge: disabledAx,
      postActionDelayMs: 0,
    });
    const peerRes = await testExec.dispatch({
      name: "press_key",
      app: "com.apple.TextEdit",
      cleanArgs: { app: "com.apple.TextEdit", key: "Return", key_method: "sky_key" },
      parsedRef: { ok: true, hasElementRef: false },
    });
    assert.equal(peerRes.result.isError, false);

    // Closed enabled PersistentAxBridge must STILL enforce fail-closed SecurityPromptGuard on local point click
    const closedExec = new BackgroundActionExecutor({
      registry: reg,
      actionPeer: { agentInstanceId: "p-ch", async callTool() { throw new Error("unexpected peer"); } },
      focusPolicyGuard: new FocusPolicyGuard(),
      securityPromptGuard: guard,
      explicitSecurityPromptGuard: false,
      axBridge: closedEnabledAx,
      pointClickFn: async () => ({ delivered: true, method: "window_post" }),
      postActionDelayMs: 0,
    });
    reg.recordMeta(
      "com.apple.TextEdit",
      {
        bundleId: "com.apple.TextEdit",
        pid: process.pid,
        windowId: 700,
        windowBounds: { x: 0, y: 0, w: 400, h: 300 },
        windowCount: 1,
        singleWindowProven: true,
      },
      {
        fromActionPeer: true,
        includeAx: true,
        includeScreenshot: true,
        actionDims: { width: 400, height: 300 },
        processToken: `${process.pid}:c1`,
        peerInstanceId: "p-ch",
        tinyWindowOverride: {
          wid: 700,
          bounds: { x: 0, y: 0, width: 400, height: 300 },
          imgWidth: 400,
          imgHeight: 300,
          peerInstanceId: "p-ch",
        },
      }
    );
    const closedClick = await closedExec.dispatch({
      name: "click",
      app: "com.apple.TextEdit",
      cleanArgs: { app: "com.apple.TextEdit", x: 100, y: 100 },
      parsedRef: { ok: true, hasElementRef: false },
    });
    assert.equal(closedClick.result.isError, true);
    assert.equal(closedClick.result.code, "SECURITY_PROMPT_UNVERIFIED");
    assert.equal(closedClick.result.deliveryState, "not_sent");
  }

  // #6: #handleInteract forwards code/fatal/deliveryState across scroll/type_text/press_key consistently
  {
    const sock = path.join(tmpdir(), `cua-ui-fwd-${process.pid}-${Date.now()}.sock`);
    const peer = {
      agentInstanceId: "peer-ui-fwd",
      async listTools() { return { tools: [] }; },
      async callTool(name, _args, _timeout, opts) {
        if (name === "list_apps") {
          return { isError: false, content: [{ type: "text", text: "TextEdit — com.apple.TextEdit [running]" }] };
        }
        if (name === "get_app_state") {
          return { isError: false, content: [{ type: "text", text: `App=com.apple.TextEdit (pid ${process.pid})\n` }] };
        }
        await opts?.prepareDispatch?.();
        opts?.beforeWriteCheck?.();
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      },
      close() {},
    };
    const broker = new ComputerUseBrokerServer({
      webPort: 0,
      uiToken: "ui-tok",
      socketPath: sock,
      actionPeer: peer,
      streamPeer: peer,
      launchHelperOnStart: false,
      runningAppIdentityFn: async () => ({ pid: process.pid, bundleId: "com.apple.TextEdit", displayName: "TextEdit", processToken: `${process.pid}:ui1` }),
      processIdentityFn: async (pid) => ({ pid, processToken: `${pid}:ui1` }),
      axBridge: {
        enabled: true,
        async checkPermissions() { return { accessibility: true }; },
        async probeSecurityPrompts() {
          return {
            status: "complete",
            seq: 1,
            frontmostPid: 9999,
            entries: [{ pid: process.pid, windowId: 800, kind: "tcc", boundsPt: { x: 0, y: 0, width: 100, height: 100 } }],
          };
        },
        async close() {},
      },
      focusController: {
        async getFrontmostApp() { return { pid: 100, bundleId: "com.google.antigravity" }; },
        async restoreFrontmostApp() { return true; },
        sweepDelaysMs: [],
      },
    });
    await broker.start();
    try {
      const uiPort = broker.webAdapter.webPort;
      for (const kind of ["scroll", "type_text", "press_key"]) {
        const resp = await fetch(`http://127.0.0.1:${uiPort}/api/interact`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Sidecar-Token": "ui-tok" },
          body: JSON.stringify({
            app: "com.apple.TextEdit",
            brokerBootId: broker.brokerBootId,
            kind,
            ...(kind === "scroll" ? { direction: "down", pages: 0.3 } : kind === "type_text" ? { text: "hi" } : { key: "Return" }),
          }),
        });
        const body = await resp.json();
        assert.equal(body.ok, false);
        assert.equal(body.code, "SECURITY_PROMPT_PROTECTED");
        assert.equal(body.fatal, true);
        assert.equal(body.deliveryState, "not_sent");
      }
    } finally {
      await broker.close();
      rmSync(sock, { force: true });
    }
  }
});

test("P0-2 metrics separation & coverage: 55ms/220ms waits, error/throw readback, act single E2E, structured same-window rejects, and live-stream invariant", async () => {
  // 1. Readback separation: distinct 55ms vs 220ms buckets, 0ms no-fake-sleep, throw still timed
  {
    const metrics = new ActionMetricsRegistry();
    const registry = new AppSnapshotRegistry();
    registry.recordMeta(
      "com.example.App",
      { bundleId: "com.example.App", pid: 701, windowId: 10, elementsText: "" },
      { fromActionPeer: true, includeAx: true, includeScreenshot: false, processToken: "701:a" }
    );
    const executor = new BackgroundActionExecutor({
      actionPeer: null,
      axBridge: null,
      registry,
      actionMetrics: metrics,
      postActionDelayMs: 18,
      windowTransitionRetryDelayMs: 28,
    });

    // Retry path succeeding on new dialog window
    let readCall = 0;
    const okOut = await executor.verifyAndFormatReadBack({
      name: "click",
      cleanArgs: { app: "com.example.App" },
      parsedRef: null,
      result: { isError: false, content: [{ type: "text", text: "ok" }] },
      actionRouteKey: "click:ax_press",
      preAppKey: "com.example.App",
      preSnapshot: { id: "s1", windowId: 10 },
      preElement: null,
      preFrameDigest: null,
      checkAppRunningFn: async () => ({ running: true }),
      readBackStateFn: async () => {
        readCall += 1;
        if (readCall === 1) return { isError: true, content: [{ type: "text", text: "dialog" }] };
        registry.recordMeta(
          "com.example.App",
          { bundleId: "com.example.App", pid: 701, windowId: 11, elementsText: "" },
          { fromActionPeer: true, includeAx: true, includeScreenshot: false, processToken: "701:a" }
        );
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      },
    });
    assert.equal(okOut.result.isError, false);
    assert.equal(okOut.structuredContent.dispatch, "sent");
    let snap = metrics.snapshot();
    assert.equal(snap.postActionWaitMs.count, 1);
    assert.equal(snap.readbackFirstMs.count, 1);
    assert.equal(snap.transitionRetrySleepMs.count, 1);
    assert.equal(snap.readbackRetryReadMs.count, 1);
    assert.equal(snap.transitionRetryCount, 1);
    assert.equal(snap.transitionRetryWaitMs.count, 1);
    assert.equal(snap.nativeDialogTransitionCount, 1);
    assert.ok(snap.transitionRetryWaitMs.maxMs >= snap.transitionRetrySleepMs.maxMs);

    // Zero-delay executor must NOT fabricate sleep samples, AND must still time throwing reads
    const zeroMetrics = new ActionMetricsRegistry();
    const zeroExecutor = new BackgroundActionExecutor({
      actionPeer: null,
      axBridge: null,
      registry,
      actionMetrics: zeroMetrics,
      postActionDelayMs: 0,
      windowTransitionRetryDelayMs: 0,
    });
    await assert.rejects(
      zeroExecutor.verifyAndFormatReadBack({
        name: "click",
        cleanArgs: { app: "com.example.App" },
        parsedRef: null,
        result: { isError: false, content: [{ type: "text", text: "ok" }] },
        actionRouteKey: "click:ax_press",
        preAppKey: "com.example.App",
        preSnapshot: { id: "s1", windowId: 10 },
        preElement: null,
        preFrameDigest: null,
        readBackStateFn: async () => {
          throw new Error("boom_first_read");
        },
      }),
      /boom_first_read/
    );
    let zeroRetryCall = 0;
    await assert.rejects(
      zeroExecutor.verifyAndFormatReadBack({
        name: "click",
        cleanArgs: { app: "com.example.App" },
        parsedRef: null,
        result: { isError: false, content: [{ type: "text", text: "ok" }] },
        actionRouteKey: "click:ax_press",
        preAppKey: "com.example.App",
        preSnapshot: { id: "s1", windowId: 10 },
        preElement: null,
        preFrameDigest: null,
        checkAppRunningFn: async () => ({ running: true }),
        readBackStateFn: async () => {
          zeroRetryCall += 1;
          if (zeroRetryCall === 1) return { isError: true, content: [{ type: "text", text: "retry" }] };
          throw new Error("boom_retry_read");
        },
      }),
      /boom_retry_read/
    );
    snap = zeroMetrics.snapshot();
    assert.equal(snap.postActionWaitMs.count, 0, "0ms postActionDelay must not emit fake sample");
    assert.equal(snap.transitionRetrySleepMs.count, 0, "0ms retry delay must not emit fake sample");
    assert.equal(snap.readbackFirstMs.count, 2);
    assert.equal(snap.readbackRetryReadMs.count, 1);
    assert.equal(snap.transitionRetryCount, 1);
  }

  // 2. End-to-end Broker P0-2 counters: E2E (act=1, read/UI=0), structured-only sameWindowReject, liveStream invariant
  {
    const sock = path.join(tmpdir(), `cua-p02-broker-${process.pid}-${Date.now()}.sock`);
    let plainTextErrorWithMention = false;
    const peer = {
      agentInstanceId: "peer-p02",
      async listTools() {
        return { tools: [] };
      },
      async callTool(toolName, args, _timeout, opts) {
        if (toolName === "list_apps") {
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: `com.apple.TextEdit (TextEdit) pid:${process.pid} [running]\ncom.example.NoWid (NoWid) pid:${process.pid} [running]`,
              },
            ],
          };
        }
        if (toolName === "query") {
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  app: "com.apple.TextEdit",
                  window_id: 710,
                  window_title: "SecretDoc",
                  matches: [
                    {
                      index: "1",
                      role: "AXButton",
                      text: "Submit",
                      window_id: 710,
                      bounds: { x: 20, y: 20, w: 80, h: 30 },
                    },
                  ],
                }),
              },
            ],
          };
        }
        if (toolName === "get_app_state") {
          const reqApp = args?.app || "com.apple.TextEdit";
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: `App=${reqApp} (pid ${process.pid})\nWindow: "SecretDoc", App: ${reqApp}.\n1 AXButton Title: "Submit" Frame: x=20, y=20, w=80, h=30`,
              },
            ],
          };
        }
        await opts?.prepareDispatch?.();
        opts?.beforeWriteCheck?.();
        if (plainTextErrorWithMention) {
          return {
            isError: true,
            deliveryState: "not_sent",
            fatal: true,
            reason: "generic_peer_failure",
            content: [{ type: "text", text: "error text mentions unproven_same_window only in prose" }],
          };
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      },
      close() {},
    };
    const broker = new ComputerUseBrokerServer({
      webPort: 0,
      uiToken: "p02-tok",
      socketPath: sock,
      actionPeer: peer,
      streamPeer: peer,
      launchHelperOnStart: false,
      securityPromptGuard: null,
      permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
      runningAppIdentityFn: async () => ({
        pid: process.pid,
        bundleId: "com.apple.TextEdit",
        displayName: "TextEdit",
        processToken: `${process.pid}:p02`,
      }),
      processIdentityFn: async (pid) => ({ pid, processToken: `${pid}:p02` }),
      axBridge: {
        enabled: true,
        async checkPermissions() {
          return { accessibility: true };
        },
        async resolveActionTarget(_pid, opts) {
          return {
            resolved: true,
            pressTargetId: "hot-1",
            hasAxPress: true,
            role: "AXButton",
            wid: opts?.wid || 710,
            windowBounds: { x: 0, y: 0, w: 800, h: 600 },
            localBounds: { x: 20, y: 20, w: 80, h: 30 },
            centerLocalPoint: { x: 60, y: 35 },
          };
        },
        async pressActionTarget() {
          return { delivered: true, wid: 710 };
        },
        async postWindowClick(_pid, opts) {
          return { delivered: true, method: "window_post", wid: opts?.wid || 710 };
        },
        async observeWindow() {
          return {
            target: {
              bundleId: "com.apple.TextEdit",
              pid: process.pid,
              processToken: `${process.pid}:p02`,
              windowId: 710,
            },
            title: "SecretDoc",
            source: "native_ax",
            sourceTrusted: true,
            walk_complete: true,
            elements_complete: true,
            observations_truncated: false,
            observations: [{ kind: "control", role: "AXButton", text: "Done" }],
            elements: [{ role: "AXButton", title: "Done" }],
            incompleteReasons: [],
          };
        },
        async close() {},
      },
      focusController: {
        async getFrontmostApp() {
          return { pid: 99, bundleId: "com.google.antigravity" };
        },
        async restoreFrontmostApp() {
          return true;
        },
        sweepDelaysMs: [],
      },
    });
    await broker.start();
    try {
      // Seed snapshot meta & verify read-only list_apps / get_app_state do NOT record E2E
      const readRes = await broker.executeToolCall(
        "get_app_state",
        { app: "com.apple.TextEdit" },
        { source: "ai" }
      );
      assert.equal(readRes.isError, false);
      assert.equal(broker.actionMetrics.snapshot().actionE2eMs.count, 0);
      assert.equal(broker.actionMetrics.snapshot().mutationAttempts, 0);

      // Register proven meta & simulate active live stream on WID=710 without calling capture
      broker.registry.recordMeta(
        "com.apple.TextEdit",
        {
          bundleId: "com.apple.TextEdit",
          pid: process.pid,
          windowId: 710,
          windowTitle: "SecretDoc",
          elementsText: "1 AXButton Submit [20,20 80x30]",
        },
        {
          fromActionPeer: true,
          includeAx: true,
          includeScreenshot: true,
          actionDims: { width: 800, height: 600 },
          processToken: `${process.pid}:p02`,
        }
      );

      // UI call must NOT increment actionE2eMs
      const uiRes = await broker.executeToolCall(
        "click",
        { app: "com.apple.TextEdit", element_index: "1" },
        { source: "ui" }
      );
      assert.equal(uiRes.isError, false);
      assert.equal(broker.actionMetrics.snapshot().actionE2eMs.count, 0);
      assert.equal(broker.actionMetrics.snapshot().mutationAttempts, 1);
      assert.equal(broker.actionMetrics.snapshot().noLiveStreamAtDispatch, 1);

      // Prose-only error must NOT increment sameWindowRejectCount; AI dispatch increments actionE2eMs once
      plainTextErrorWithMention = true;
      const proseErr = await broker.executeToolCall(
        "click",
        { app: "com.apple.TextEdit", element_index: "1" },
        { source: "ai" }
      );
      assert.equal(proseErr.isError, true);
      assert.equal(broker.actionMetrics.snapshot().sameWindowRejectCount, 0);
      assert.equal(broker.actionMetrics.snapshot().actionE2eMs.count, 1);
      plainTextErrorWithMention = false;

      // Unproven coordinate click (screenshot captured by a different peer instance) fails with structured unproven_same_window -> increments sameWindowRejectCount
      broker.registry.recordMeta(
        "com.apple.TextEdit",
        {
          bundleId: "com.apple.TextEdit",
          pid: process.pid,
          windowId: 710,
          windowTitle: "SecretDoc",
          peerInstanceId: "stale-other-peer",
          elementsText: "1 AXButton Submit [20,20 80x30]",
        },
        {
          fromActionPeer: true,
          includeAx: true,
          includeScreenshot: true,
          actionDims: { width: 800, height: 600 },
          processToken: `${process.pid}:p02`,
        }
      );
      const unpCoord = await broker.executeToolCall(
        "click",
        { app: "com.apple.TextEdit", x: 30, y: 30 },
        { source: "ai" }
      );
      assert.equal(unpCoord.isError, true);
      assert.equal(unpCoord.reason, "unproven_same_window");
      assert.equal(broker.actionMetrics.snapshot().sameWindowRejectCount, 1);
      assert.equal(broker.actionMetrics.snapshot().actionE2eMs.count, 2);

      // Pinned wrong snapshot -> increments staleRefsBlocked & projects into staleRefCount
      const staleClick = await broker.executeToolCall(
        "click",
        { app: "com.apple.TextEdit", element_index: "@s99999:1" },
        { source: "ai" }
      );
      assert.equal(staleClick.isError, true);
      assert.match(staleClick.content?.[0]?.text || "", /STALE_REF/);
      assert.equal(broker.actionMetrics.snapshot().staleRefCount, 1);
      assert.equal(broker.actionMetrics.snapshot().actionE2eMs.count, 3);
      const stateViaRpc = await (
        await fetch(`http://127.0.0.1:${broker.webAdapter.webPort}/api/state?token=p02-tok`)
      ).json();
      assert.equal(
        stateViaRpc.headlessStats.actionMetricsV1.staleRefCount,
        stateViaRpc.headlessStats.staleRefsBlocked
      );
      assert.equal(stateViaRpc.headlessStats.actionMetricsV1.brokerBootId, broker.brokerBootId);

      // Restore matching peerInstanceId & act with single expect sample counts 1 E2E total
      broker.registry.recordMeta(
        "com.apple.TextEdit",
        {
          bundleId: "com.apple.TextEdit",
          pid: process.pid,
          windowId: 710,
          windowTitle: "SecretDoc",
          peerInstanceId: "peer-p02",
          elementsText: '1 AXButton Title: "Submit" Frame: x=20, y=20, w=80, h=30',
        },
        {
          fromActionPeer: true,
          includeAx: true,
          includeScreenshot: true,
          actionDims: { width: 800, height: 600 },
          processToken: `${process.pid}:p02`,
        }
      );
      const actRes = await broker.executeToolCall(
        "act",
        {
          app: "com.apple.TextEdit",
          target: { text: "Submit", role: "AXButton" },
          expect: { all_text: "Done", timeout_ms: 400 },
        },
        { source: "ai" }
      );
      assert.equal(actRes.isError, false, actRes.content?.[0]?.text);

      // Simulate active H.264 stream on WID=710 (pure read-only matching -> liveStreamAtDispatch=1)
      broker.previewStreamManager.desktopHelperClient = {
        getDiagnostics: () => ({
          available: true,
          videoAvailable: true,
          capabilities: { screenRecordingPreflight: true },
        }),
        startStream: async () => ({ streamId: 88 }),
        stopStream: async () => {},
        captureWindowJpeg: async () => {
          throw new Error("live-stream dispatch check must not capture JPEG");
        },
      };
      const liveGeom = broker.previewStreamManager.syncActiveGeometry({
        pid: process.pid,
        processToken: `${process.pid}:p02`,
        windowId: 710,
        windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
        previewContentRectPt: { x: 0, y: 0, width: 800, height: 600 },
        previewPixelSize: { width: 800, height: 600 },
        jxaTrusted: true,
      });
      const liveSub = await broker.previewStreamManager.subscribe({ viewId: "v-p02", targetKey: liveGeom.targetKey });
      assert.equal(
        broker.previewStreamManager.hasLiveStreamForTarget({
          pid: process.pid,
          processToken: `${process.pid}:p02`,
          windowId: 710,
        }),
        false
      );
      const sps = Buffer.from([0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xec, 0x04, 0x40]);
      const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
      const avcC = Buffer.concat([
        Buffer.from([1, sps[1], sps[2], sps[3], 0xff, 0xe1, (sps.length >> 8) & 0xff, sps.length & 0xff]),
        sps,
        Buffer.from([1, (pps.length >> 8) & 0xff, pps.length & 0xff]),
        pps,
      ]);
      const cfg = Buffer.from(
        JSON.stringify({
          codec: "avc1.42c01f",
          codedWidth: 800,
          codedHeight: 600,
          avcC: avcC.toString("base64"),
          targetKey: liveGeom.targetKey,
          geometryRev: liveGeom.geometryRev,
        })
      );
      broker.previewStreamManager.handleVideoPacket({
        type: VIDEO_PACKET_TYPE.CONFIG,
        flags: 0,
        streamId: 88,
        generation: 1,
        seq: 0,
        ptsUs: 100n,
        durationUs: 0,
        payload: cfg,
        rawPacket: encodeVideoPacket({
          type: VIDEO_PACKET_TYPE.CONFIG,
          streamId: 88,
          generation: 1,
          ptsUs: 100n,
          payload: cfg,
        }),
      });
      await broker.previewStreamManager.handleControl({
        viewId: "v-p02",
        brokerBootId: broker.brokerBootId,
        action: "rendered",
        streamId: 88,
        subscriptionId: liveSub.subscriptionId,
        generation: 1,
        seq: 1,
      });

      const liveClick = await broker.executeToolCall(
        "click",
        { app: "com.apple.TextEdit", element_index: "1" },
        { source: "ai" }
      );
      assert.equal(liveClick.isError, false);

      // Same PID, DIFFERENT WID (711 vs streaming 710) must NOT count as liveStreamAtDispatch
      broker.registry.recordMeta(
        "com.apple.TextEdit",
        {
          bundleId: "com.apple.TextEdit",
          pid: process.pid,
          windowId: 711,
          windowTitle: "OtherWin",
          elementsText: "1 AXButton Submit [20,20 80x30]",
        },
        {
          fromActionPeer: true,
          includeAx: true,
          includeScreenshot: true,
          actionDims: { width: 800, height: 600 },
          processToken: `${process.pid}:p02`,
        }
      );
      const diffWidClick = await broker.executeToolCall(
        "click",
        { app: "com.apple.TextEdit", element_index: "1" },
        { source: "ai" }
      );
      assert.equal(diffWidClick.isError, false);
      await broker.previewStreamManager.unsubscribeView("v-p02");

      // invoke_menu once counts 1 E2E and tracks coverage cleanly
      broker.axBridge.invokeMenu = async () => ({ delivered: true, wid: 711 });
      const menuRes = await broker.executeToolCall(
        "invoke_menu",
        { app: "com.apple.TextEdit", window_id: 711, path: ["File", "Save"] },
        { source: "ai" }
      );
      assert.equal(menuRes.isError, false);

      const finalSnap = broker.actionMetrics.snapshot();
      assert.equal(finalSnap.actionE2eMs.count, 7);
      assert.equal(finalSnap.liveStreamAtDispatch, 1);
      assert.equal(finalSnap.firstSampleHit, 1);
      assert.deepEqual(finalSnap.verifyBySource.act, { calls: 1, firstSampleHit: 1, unknown: 0 });
      assert.equal(
        finalSnap.liveStreamAtDispatch + finalSnap.noLiveStreamAtDispatch,
        finalSnap.mutationAttempts
      );
      assert.equal(finalSnap.brokerBootId, broker.brokerBootId);

      // HTTP /api/interact pre-queue 409 UNPROVEN_SAME_WINDOW on readOnly preview must increment sameWindowRejectCount
      broker.previewStreamManager.syncActiveGeometry({
        pid: process.pid,
        processToken: `${process.pid}:p02`,
        windowId: 711,
        windowBoundsPt: { x: 0, y: 0, width: 800, height: 600 },
        previewContentRectPt: { x: 0, y: 0, width: 800, height: 600 },
        previewPixelSize: { width: 800, height: 600 },
        readOnlyOverride: true,
        readOnlyReasonOverride: "unproven_same_window",
      });
      const roInteractRes = await fetch(`http://127.0.0.1:${broker.webAdapter.webPort}/api/interact`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Sidecar-Token": "p02-tok" },
        body: JSON.stringify({
          app: "com.apple.TextEdit",
          brokerBootId: broker.brokerBootId,
          kind: "click",
          normX: 0.5,
          normY: 0.5,
        }),
      });
      assert.equal(roInteractRes.status, 409);
      const roInteractBody = await roInteractRes.json();
      assert.equal(roInteractBody.code, "UNPROVEN_SAME_WINDOW");
      assert.equal(broker.actionMetrics.snapshot().sameWindowRejectCount, 2);

      // act incomplete expect & mid-expect abort record verifyBySource.act.unknown and unknownReasons
      broker.axBridge.observeWindow = async (opts) => ({
        target: {
          bundleId: "com.apple.TextEdit",
          pid: process.pid,
          processToken: `${process.pid}:p02`,
          windowId: opts?.wid || 710,
        },
        title: "SecretDoc",
        source: "native_ax",
        sourceTrusted: true,
        walk_complete: true,
        elements_complete: false,
        observations_truncated: false,
        observations: [],
        elements: [],
        incompleteReasons: ["unrealized_content"],
      });
      const actIncomplete = await broker.executeToolCall(
        "act",
        {
          app: "com.apple.TextEdit",
          target: { text: "Submit", role: "AXButton" },
          expect: { text_disappears: "Spinner" },
          timeout_ms: 80,
        },
        { source: "ai" }
      );
      assert.equal(actIncomplete.isError, true);
      assert.equal(actIncomplete.code, "POSTCONDITION_FAILED");
      const actIncPayload = JSON.parse(
        actIncomplete.content[0].text.replace(/^\[POSTCONDITION_FAILED\]\s*/u, "")
      );
      assert.equal(actIncPayload.verifyStatus, "unknown");
      assert.equal(actIncPayload.verifyReason, "incomplete_observation");
      assert.deepEqual(actIncPayload.incompleteReasons, ["unrealized_content"]);
      assert.ok(Array.isArray(actIncPayload.checks) && actIncPayload.checks.length === 1);
      assert.ok(actIncPayload.samples >= 1);
      assert.equal(actIncPayload.suggestedTool, "verify_state");

      const actAbortCtrl = new AbortController();
      broker.axBridge.observeWindow = async () => {
        actAbortCtrl.abort();
        return null;
      };
      const actAborted = await broker.executeToolCall(
        "act",
        {
          app: "com.apple.TextEdit",
          target: { text: "Submit", role: "AXButton" },
          expect: { all_text: "Done" },
          timeout_ms: 200,
        },
        { source: "ai", signal: actAbortCtrl.signal }
      );
      assert.equal(actAborted.isError, true);
      assert.equal(actAborted.code, "CANCELLED");
      const actAbrPayload = JSON.parse(actAborted.content[0].text.replace(/^\[CANCELLED\]\s*/u, ""));
      assert.equal(actAbrPayload.sent, true);
      assert.equal(actAbrPayload.clicksSent, 1);
      assert.equal(actAbrPayload.suggestedTool, undefined);
      assert.equal(actAborted.structuredContent?.dispatch, "sent");
      assert.equal(actAborted.structuredContent?.effect, "unconfirmed");

      const actUnknownSnap = broker.actionMetrics.snapshot();
      assert.deepEqual(actUnknownSnap.verifyBySource.act, { calls: 3, firstSampleHit: 1, unknown: 2 });
      assert.equal(actUnknownSnap.unknownReasons.unrealized_content, 1);
      assert.equal(actUnknownSnap.unknownReasons.aborted, 1);

      // Missing target identity (no windowId) increments dispatchTargetUnknown cleanly without background launch
      await broker.executeToolCall("click", { app: "com.example.NoWid", element_index: "1" }, { source: "ai" });
      const unknownSnap = broker.actionMetrics.snapshot();
      assert.equal(unknownSnap.dispatchTargetUnknown, 1);
      assert.equal(
        unknownSnap.liveStreamAtDispatch + unknownSnap.noLiveStreamAtDispatch,
        unknownSnap.mutationAttempts
      );
    } finally {
      await broker.close();
      rmSync(sock, { force: true });
    }
  }
});

test("P1-2 REPL app.act preserves POSTCONDITION_FAILED verifySummary and suggestedTool without altering REPL error contract", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("CUAScriptRunner sandbox test requires macOS");
    return;
  }
  const sock = path.join(tmpdir(), `cua-p12-repl-act-${process.pid}-${Date.now()}.sock`);
  const target = {
    bundleId: "com.apple.TextEdit",
    pid: process.pid,
    processToken: `${process.pid}:p12repl`,
    windowId: 722,
  };
  const peer = {
    async listTools() {
      return { tools: [{ name: "list_apps" }, { name: "get_app_state" }, { name: "query" }, { name: "click" }] };
    },
    async callTool(name, args) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: `TextEdit — ${target.bundleId} (pid ${target.pid}) [running]` }],
        };
      }
      if (name === "get_app_state") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: `App=${target.bundleId} (pid ${target.pid})\nWindow: "Doc", App: TextEdit.\n\t1 AXButton "Submit" [20,20 80x30]`,
            },
          ],
        };
      }
      if (name === "query") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                window_id: target.windowId,
                window_title: "Doc",
                matches:
                  args?.text === "Submit"
                    ? [{ index: 1, role: "AXButton", title: "Submit", bounds: { x: 20, y: 20, w: 80, h: 30 }, window_id: target.windowId }]
                    : [],
              }),
            },
          ],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };
  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    socketPath: sock,
    infoPath: null,
    actionPeer: peer,
    streamPeer: peer,
    launchHelperOnStart: false,
    scriptRunnerBinPath: SCRIPT_RUNNER_BIN_PATH,
    permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
    processIdentityFn: async (pid) => ({ pid, processToken: target.processToken }),
    runningAppIdentityFn: async () => ({
      alive: true,
      pid: target.pid,
      bundleId: target.bundleId,
      processToken: target.processToken,
    }),
    axBridge: {
      enabled: true,
      async checkPermissions() {
        return { accessibility: true, screenRecording: true };
      },
      async findRunningApp() {
        return { alive: true, pid: target.pid, bundleId: target.bundleId, processToken: target.processToken };
      },
      async getProcessInfo(pid) {
        return { alive: true, guiApp: true, pid, bundleId: target.bundleId, processToken: target.processToken };
      },
      async resolveActionTarget(_pid, opts) {
        return {
          resolved: true,
          wid: opts?.wid || target.windowId,
          windowBounds: { x: 0, y: 0, w: 800, h: 600 },
          centerLocalPoint: { x: 60, y: 35 },
        };
      },
      async postWindowClick(_pid, opts) {
        return { delivered: true, method: "window_post", wid: opts?.wid || target.windowId };
      },
      async observeWindow(opts) {
        return {
          target: { ...target, windowId: opts?.wid || target.windowId },
          title: "Doc",
          source: "native_ax",
          sourceTrusted: true,
          walk_complete: true,
          elements_complete: true,
          observations_truncated: false,
          observations: [{ kind: "text", role: "AXStaticText", text: "Still Open" }],
          elements: [],
          incompleteReasons: [],
        };
      },
      async close() {},
    },
    focusController: {
      async getFrontmostApp() {
        return { pid: 99, bundleId: "com.google.antigravity" };
      },
      async restoreFrontmostApp() {
        return true;
      },
      sweepDelaysMs: [],
    },
  });
  await broker.start();
  const client = new BrokerRpcClient({ socketPath: sock, enableFallback: false });
  try {
    const out = await client.request("repl/run", {
      code: `
        var app = await cua.getApp("com.apple.TextEdit", { initialState: false });
        try {
          await app.act({
            window_id: ${target.windowId},
            target: { text: "Submit", role: "AXButton" },
            reveal: { max_scroll_steps: 0 },
            expect: { all_text: ["NeverShown"] },
            timeout_ms: 800
          });
          nodeRepl.write("unexpected_ok");
        } catch (err) {
          nodeRepl.write(JSON.stringify({ code: err.code || null, message: String(err.message || err) }));
        }
      `,
    });
    assert.equal(out.isError, false, `REPL script itself failed: ${out.content?.[0]?.text}`);
    const resObj = JSON.parse(out.content.find((c) => c.text.startsWith("{")).text);
    assert.equal(resObj.code, "POSTCONDITION_FAILED");
    assert.match(resObj.message, /^\[POSTCONDITION_FAILED\]\s*\{/);
    const inner = JSON.parse(resObj.message.replace(/^\[POSTCONDITION_FAILED\]\s*/u, ""));
    assert.equal(inner.verifyStatus, "unsatisfied");
    assert.equal(inner.verifyReason, "predicate_unsatisfied");
    assert.deepEqual(inner.incompleteReasons, []);
    assert.ok(Array.isArray(inner.checks) && inner.checks.length === 1);
    assert.ok(inner.samples >= 1);
    assert.equal(inner.suggestedTool, "verify_state");
  } finally {
    await client.close();
    await broker.close();
    rmSync(sock, { force: true });
  }
});
