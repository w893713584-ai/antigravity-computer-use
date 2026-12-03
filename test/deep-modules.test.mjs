import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import vm from "node:vm";
import { FocusPolicyGuard } from "../src/focus-policy-guard.mjs";
import { AppSnapshotRegistry } from "../src/app-snapshot-registry.mjs";
import { BackgroundActionExecutor } from "../src/action-executor.mjs";
import { BRIDGE_JXA_SOURCE } from "../src/ax-bridge.mjs";
import { runJsonRpcStdioServer } from "../src/jsonrpc-stdio.mjs";
import { SidecarWebAdapter } from "../src/sidecar-web-adapter.mjs";
import { parseSnapshotMetadata } from "../src/background-policy.mjs";
import { AtomicActExecutor } from "../src/act-executor.mjs";
import { TakeoverController } from "../src/takeover-controller.mjs";

test("FocusPolicyGuard unifies Focus Steal reclamation, cross-app rapid attribution, epoch cancellation, and Window-Local Delivery Floor", async () => {
  let frontmost = { pid: 900, bundleId: "com.google.antigravity", displayName: "Antigravity" };
  const restores = [];
  const preventedEvents = [];

  const knownApps = new Map([
    [
      "lv",
      {
        pid: 10038,
        bundleId: "com.lemon.lvpro",
        appDisplayName: "剪映专业版",
      },
    ],
    [
      "te",
      {
        pid: 20022,
        bundleId: "com.apple.TextEdit",
        appDisplayName: "TextEdit",
      },
    ],
  ]);

  const lookupMeta = (app) => {
    if (/lvpro|剪映/iu.test(String(app))) return knownApps.get("lv");
    if (/textedit/iu.test(String(app))) return knownApps.get("te");
    return null;
  };

  const guard = new FocusPolicyGuard({
    focusController: {
      async getFrontmostApp() {
        return frontmost;
      },
      async restoreFrontmostApp(pid) {
        restores.push(pid);
        frontmost = { pid, bundleId: "com.google.antigravity", displayName: "Antigravity" };
        return true;
      },
      sweepDelaysMs: [40],
    },
    resolveTargetInfo: (app) => {
      const m = lookupMeta(app);
      return {
        appQuery: app,
        pid: m?.pid || null,
        bundleId: m?.bundleId || null,
        appDisplayName: m?.appDisplayName || null,
      };
    },
    onFocusStealPrevented: (evt) => {
      preventedEvents.push(evt);
    },
  });

  try {
    // 1. Unblocked app starts on sky_click / sky_key
    assert.deepEqual(guard.planClick({ app: "剪映专业版", x: 100, y: 80 }, ["剪映专业版", "com.lemon.lvpro"]), [
      "sky_click",
      "app_post",
    ]);

    // 2. Rapid <80ms delayed steal on 剪映 caught by subsequent TextEdit beginGuard
    const scope1 = await guard.beginGuard("剪映专业版");
    assert.equal(await scope1.enforce("click:sky_click"), false);
    scope1.finish("click:sky_click");

    // OS finishes activating 剪映 12ms later (before 250ms sweep fires), while AI queries TextEdit
    frontmost = { pid: 10038, bundleId: "com.lemon.lvpro", displayName: "剪映专业版" };
    const scope2 = await guard.beginGuard("com.apple.TextEdit");
    assert.equal(restores.length, 1);
    assert.equal(restores[0], 900);
    assert.equal(scope2.frontBefore?.pid, 900);
    assert.equal(preventedEvents.length, 1);
    assert.equal(preventedEvents[0].routeKey, "click:sky_click");
    assert.equal(preventedEvents[0].targetApp, "com.lemon.lvpro");

    // Intervening read-only scope2 (no finish()) MUST NOT cancel scope1's remaining sweep timer!
    frontmost = { pid: 10038, bundleId: "com.lemon.lvpro", displayName: "剪映专业版" };
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(restores.length, 2, "Remaining sweep wave must still reclaim secondary delayed steal");
    assert.equal(preventedEvents.length, 1, "Same route steal must not be double-recorded");

    // TextEdit must NOT be blamed; 剪映 (under both displayName & bundleId) isolates click vs keyboard steals!
    assert.deepEqual(guard.planClick({ app: "com.apple.TextEdit", x: 20, y: 20 }, ["com.apple.TextEdit"]), [
      "sky_click",
      "app_post",
    ]);
    assert.deepEqual(guard.planClick({ app: "com.lemon.lvpro", x: 100, y: 80 }, ["com.lemon.lvpro"]), [
      "window_post",
      "app_post",
    ]);
    assert.deepEqual(guard.planKey("press_key", { app: "剪映专业版", key: "space" }, ["剪映专业版"]), [
      "sky_key",
    ]);
    guard.tracker.record("剪映专业版", "press_key:sky_key");
    assert.deepEqual(guard.planKey("press_key", { app: "剪映专业版", key: "space" }, ["剪映专业版"]), [
      "window_key",
    ]);

    // 3. Window-Local Delivery Floor (ADR-0003): Focus Steal during click:window_post or bare window_post
    //    is reclaimed without EVER blacklisting window_post or poisoning hasPriorSteal
    guard.tracker.record("com.lemon.lvpro", "window_post");
    guard.tracker.record("com.lemon.lvpro", "window_key");
    assert.equal(guard.hasPriorSteal(["com.lemon.lvpro"], "window_post", "window_key"), false);

    const scope3 = await guard.beginGuard("com.lemon.lvpro");
    frontmost = { pid: 10038, bundleId: "com.lemon.lvpro", displayName: "剪映专业版" };
    const stolen3 = await scope3.enforce("click:window_post");
    scope3.finish("click:window_post", { alreadyRecorded: stolen3 });
    assert.equal(stolen3, true);
    assert.equal(restores.length, 3);
    assert.equal(preventedEvents.length, 2);
    assert.equal(guard.isMethodBlocked(["com.lemon.lvpro"], "click", "window_post"), false);
    assert.deepEqual(guard.planClick({ app: "com.lemon.lvpro", x: 100, y: 80 }, ["com.lemon.lvpro"]), [
      "window_post",
      "app_post",
    ]);

    // 4. Explicit user raise (`置顶`) bumps epoch and cancels in-flight guard scopes
    const scope4 = await guard.beginGuard("com.lemon.lvpro");
    guard.cancelForExplicitRaise();
    frontmost = { pid: 10038, bundleId: "com.lemon.lvpro", displayName: "剪映专业版" };
    assert.equal(await scope4.enforce("click:window_post"), false);
    assert.equal(restores.length, 3);
  } finally {
    guard.close();
  }
});

test("AppSnapshotRegistry unifies get_app_state & query element fingerprints/redaction and serializes bindSnapshot before verifyLiveRef", async () => {
  const callOrder = [];
  let moveCheckCount = 0;

  const fakeAxBridge = {
    enabled: true,
    async bindSnapshot({ snapshotId }) {
      await new Promise((r) => setTimeout(r, 15));
      callOrder.push(`bind:${snapshotId}`);
      return { bound: 2 };
    },
    async verifyLiveRef({ snapshotId, elementIndex }) {
      callOrder.push(`verify:${snapshotId}:${elementIndex}`);
      moveCheckCount += 1;
      if (moveCheckCount === 1) {
        return { ok: false, moved: true, reason: "element_moved", message: "Button shifted" };
      }
      return { ok: false, moved: false, reason: "element_destroyed", message: "Node gone" };
    },
    async dropSnapshots() {
      return { ok: true };
    },
  };

  let issuedCount = 0;
  const registry = new AppSnapshotRegistry({
    axBridge: fakeAxBridge,
    processIdentityFn: async (pid) => ({ alive: true, guiApp: true, pid, processToken: `${pid}:tok1` }),
    rendererAccessibilityFn: async () => ({ supported: true, changed: false, enabled: true }),
    onSnapshotIssued: () => {
      issuedCount += 1;
    },
  });

  // 1. Fingerprint & secure-field parity between get_app_state text and query JSON
  const snapMeta = parseSnapshotMetadata(
    [
      "App=com.example.vault (pid 4242)",
      'Window: "Login", App: Vault.',
      "\t1 AXSecureTextField supersecret Help: Enter password ID: login_pwd",
      "\t2 按钮 提交 ID: submit_btn",
    ].join("\n")
  );
  const recorded = registry.recordMeta("Vault", snapMeta, {
    fromActionPeer: true,
    includeAx: true,
    includeScreenshot: true,
    actionDims: { width: 1280, height: 800 },
    processToken: "4242:tok1",
  });
  registry.bindSnapshotHandles(recorded);

  assert.equal(issuedCount, 1);
  assert.equal(recorded.elements.get("1").rawText, "[redacted]");
  assert.equal(recorded.elements.get("1").help, "Enter password");

  const queryMerged = await registry.ingestQueryMatches(
    "Vault",
    {
      window_title: "Login",
      matches: [
        { index: 1, role: "AXSecureTextField", value: "leaked!", help: "secret help", identifier: "login_pwd" },
        { index: 2, role: "按钮", title: "提交", identifier: "submit_btn" },
      ],
    },
    { queryPid: 4242, queryToken: "4242:tok1" }
  );
  registry.bindSnapshotHandles(queryMerged);

  assert.equal(queryMerged.elements.get("1").rawText, "[redacted]");
  assert.equal(queryMerged.elements.get("1").help, null);
  assert.equal(
    queryMerged.elements.get("1").fingerprint,
    recorded.elements.get("1").fingerprint,
    "Secure element fingerprint must match identically across get_app_state and query"
  );
  assert.equal(
    queryMerged.elements.get("2").fingerprint,
    recorded.elements.get("2").fingerprint,
    "Identified button fingerprint must match identically across get_app_state and query"
  );

  // 2. Unpinned ref with liveCheck.moved === true waits for pending bindSnapshot, refreshes state, and recovers
  const unpinnedCheck = await registry.validateTargetRef({
    app: "com.example.vault",
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "2", snapshotId: null, displayRef: "2" },
    refreshActionState: async () => {
      const refreshed = registry.recordMeta("com.example.vault", snapMeta, {
        fromActionPeer: true,
        includeAx: true,
        includeScreenshot: true,
        actionDims: { width: 1280, height: 800 },
        processToken: "4242:tok1",
      });
      registry.bindSnapshotHandles(refreshed);
      return { isError: false };
    },
  });
  assert.equal(unpinnedCheck.ok, true);
  assert.equal(unpinnedCheck.element?.identifier, "submit_btn");
  assert.deepEqual(callOrder.slice(0, 3), ["bind:s1", "bind:s2", "verify:s2:2"]);

  // 3. Pinned @s3:2 with destroyed live node fails closed with STALE_REF
  const pinnedCheck = await registry.validateTargetRef({
    app: "Vault",
    parsedRef: {
      ok: true,
      hasElementRef: true,
      rawIndex: "2",
      snapshotId: "s3",
      displayRef: "@s3:2",
    },
    refreshActionState: async () => ({ isError: false }),
  });
  assert.equal(pinnedCheck.ok, false);
  assert.equal(pinnedCheck.errorCode, "STALE_REF");

  // 4. Concurrent bindSnapshotHandles() queued while flushPendingBinds() is awaiting MUST also complete
  const snap4 = registry.recordMeta("Vault", snapMeta, {
    fromActionPeer: true,
    includeAx: true,
    includeScreenshot: false,
    processToken: "4242:tok1",
  });
  registry.bindSnapshotHandles(snap4);
  const flushPromise = registry.flushPendingBinds();
  setTimeout(() => {
    const snap5 = registry.recordMeta("Vault", snapMeta, {
      fromActionPeer: true,
      includeAx: true,
      includeScreenshot: false,
      processToken: "4242:tok1",
    });
    registry.bindSnapshotHandles(snap5);
  }, 5);
  await flushPromise;
  assert.equal(callOrder.includes(`bind:${snap4.snapshotId}`), true);
  assert.equal(callOrder.includes("bind:s5"), true);
});

test("BackgroundActionExecutor routes Window-Local Delivery Floor, enforces set_value sky_bypass safety gate, sanitizes single-line newlines, and formats closed-loop readback", async () => {
  const peerCalls = [];
  const windowKeyLog = [];
  const windowTextLog = [];
  const pointClicks = [];
  let editableState = { editable: false, singleLine: true };

  const registry = new AppSnapshotRegistry();
  const focusGuard = new FocusPolicyGuard({
    resolveTargetInfo: (app) => ({
      appQuery: app,
      pid: 7788,
      bundleId: "com.lemon.lvpro",
      appDisplayName: "剪映专业版",
    }),
  });

  // Seed snapshot metadata for 剪映专业版
  const snapMeta = parseSnapshotMetadata(
    [
      "App=com.lemon.lvpro (pid 7788)",
      'Window: "剪映专业版", App: 剪映专业版.',
      '\t5 text field Value: "旧标题" ID: title_input',
    ].join("\n")
  );
  registry.recordMeta("com.lemon.lvpro", snapMeta, {
    fromActionPeer: true,
    includeAx: true,
    includeScreenshot: true,
    actionDims: { width: 1000, height: 500 },
    imageDigest: "digest-before",
    tinyWindowOverride: {
      wid: 30442,
      bounds: { x: 100, y: 200, width: 1000, height: 500 },
      imgWidth: 1000,
      imgHeight: 500,
    },
  });

  const executor = new BackgroundActionExecutor({
    actionPeer: {
      async callTool(name, args) {
        peerCalls.push({ name, args });
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      },
    },
    focusPolicyGuard: focusGuard,
    registry,
    postActionDelayMs: 0,
    windowTransitionRetryDelayMs: 0,
    pointClickFn: async (pid, sx, sy, opts) => {
      pointClicks.push({ pid, sx, sy, wid: opts.wid });
      return { delivered: true, method: "window_post" };
    },
    windowClickFn: async () => ({ delivered: true }),
    windowKeyFn: async (_pid, key) => {
      windowKeyLog.push(key);
      return { delivered: true };
    },
    windowTextFn: async (_pid, text) => {
      windowTextLog.push(text);
      return { delivered: true };
    },
    editableFocusFn: async () => editableState,
    selectedTextInsertFn: async () => ({ delivered: false }),
  });

  // 1. Out-of-bounds tinyWindowOverride point click fails closed without dispatching
  const oob = await executor.dispatch({
    name: "click",
    app: "com.lemon.lvpro",
    cleanArgs: { app: "com.lemon.lvpro", x: 1200, y: 250 },
    parsedRef: { ok: true, hasElementRef: false },
    shouldFollow: true,
    eventSource: "ai",
  });
  assert.equal(oob.result.isError, true);
  assert.equal(pointClicks.length, 0);

  // 2. Valid tinyWindowOverride point click maps screenshot coords -> screen bounds
  const mappedClick = await executor.dispatch({
    name: "click",
    app: "com.lemon.lvpro",
    cleanArgs: { app: "com.lemon.lvpro", x: 500, y: 250 },
    parsedRef: { ok: true, hasElementRef: false },
    shouldFollow: true,
    eventSource: "ai",
  });
  assert.equal(mappedClick.result.isError, false);
  assert.equal(mappedClick.actionRouteKey, "click:window_post");
  assert.deepEqual(pointClicks[0], { pid: 7788, sx: 600, sy: 450, wid: 30442 });

  // 3. Record prior native set_value & sky_click steals -> sky_bypass triggers,
  //    but editableFocusFn = false MUST abort BEFORE cmd+a / BackSpace!
  focusGuard.recordSteal("com.lemon.lvpro", "set_value:native");
  focusGuard.recordSteal("com.lemon.lvpro", "click:sky_click");
  focusGuard.recordSteal("com.lemon.lvpro", "press_key:sky_key");
  focusGuard.recordSteal("com.lemon.lvpro", "type_text:sky_key");

  const unsafeBypass = await executor.dispatch({
    name: "set_value",
    app: "com.lemon.lvpro",
    cleanArgs: { app: "com.lemon.lvpro", element_index: "5", value: "新标题\n第二行" },
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "5" },
    shouldFollow: true,
    eventSource: "ai",
  });
  assert.equal(
    windowKeyLog.length,
    0,
    "Safety gate must never press cmd+a or BackSpace when focused element is not editable!"
  );
  assert.equal(unsafeBypass.actionRouteKey, "set_value:native");

  // 4. Now editableFocusFn = { editable: true, singleLine: true } -> sky_bypass uses window_post/window_key floor and sanitizes \n -> space
  editableState = { editable: true, singleLine: true };
  const safeBypass = await executor.dispatch({
    name: "set_value",
    app: "com.lemon.lvpro",
    cleanArgs: { app: "com.lemon.lvpro", element_index: "5", value: "新标题\r\n副标题" },
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "5" },
    shouldFollow: true,
    eventSource: "ai",
  });
  assert.equal(safeBypass.result.isError, false);
  assert.equal(safeBypass.actionRouteKey, "set_value:sky_bypass");
  assert.deepEqual(windowKeyLog, ["cmd+a", "BackSpace"]);
  assert.deepEqual(windowTextLog, ["新标题 副标题"]);

  // 5. Post-action readback verifies new value and appends Delivery footer
  const postMeta = parseSnapshotMetadata(
    [
      "App=com.lemon.lvpro (pid 7788)",
      'Window: "剪映专业版", App: 剪映专业版.',
      '\t5 text field Value: "新标题 副标题" ID: title_input',
    ].join("\n")
  );
  const verifiedReadback = await executor.verifyAndFormatReadBack({
    name: "set_value",
    cleanArgs: { app: "com.lemon.lvpro", element_index: "5", value: "新标题 副标题" },
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "5" },
    ...safeBypass,
    checkAppRunningFn: async () => ({ running: true }),
    readBackStateFn: async () => {
      registry.recordMeta("com.lemon.lvpro", postMeta, {
        fromActionPeer: true,
        includeAx: true,
        includeScreenshot: false,
      });
      return {
        isError: false,
        content: [{ type: "text", text: 'Window: "剪映专业版"\n\t5 text field Value: "新标题 副标题"' }],
      };
    },
  });
  assert.equal(verifiedReadback.verified, true);
  assert.match(
    verifiedReadback.result.content[0].text,
    /\[Delivery: delivered_verified \| Route: set_value:sky_bypass\]/
  );
});

test("runJsonRpcStdioServer serializes async requests, attaches Sidecar pill hint exactly once on first non-error call, and guards oversized lines", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const responses = [];
  output.setEncoding("utf8");
  let outBuf = "";
  output.on("data", (chunk) => {
    outBuf += chunk;
    let nl;
    while ((nl = outBuf.indexOf("\n")) >= 0) {
      const line = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  let closed = false;
  runJsonRpcStdioServer({
    input,
    output,
    registerSignals: false,
    maxLineBufferBytes: 512,
    serverInfo: { name: "test-mcp", version: "1.0.0" },
    instructions: "Test instructions",
    onListTools: async () => ({ tools: [{ name: "ping_tool" }] }),
    onCallTool: async (params, _req, { attachPillHint }) => {
      if (params.name === "slow_error") {
        await new Promise((r) => setTimeout(r, 20));
        return attachPillHint({
          isError: true,
          content: [{ type: "text", text: "failed" }],
        });
      }
      return attachPillHint({
        isError: false,
        content: [{ type: "text", text: `ok:${params.name}` }],
      });
    },
    onClose: async () => {
      closed = true;
    },
  });

  input.write(
    [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow_error" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "first_ok" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "second_ok" } }),
    ].join("\n") + "\n"
  );

  // Oversized chunk triggers -32600 without crashing server
  input.write("x".repeat(700) + "\n");
  input.end();

  await new Promise((r) => setTimeout(r, 60));

  assert.equal(closed, true);
  assert.deepEqual(
    responses.map((r) => r.id),
    [1, 2, 3, 4, null],
    "Responses must preserve strict request serialization order"
  );
  // Error response #2 did NOT consume the one-time pill hint
  assert.equal(responses[1].result.content.length, 1);
  // First non-error response #3 received the Sidecar pill hint
  assert.equal(responses[2].result.content.length, 2);
  assert.match(responses[2].result.content[1].text, /sidecar:\/\/computer-use-preview\//);
  // Second non-error response #4 did NOT duplicate the pill hint
  assert.equal(responses[3].result.content.length, 1);
  // Oversized request rejected with -32600
  assert.equal(responses[4].error.code, -32600);
});

test("SidecarWebAdapter enforces token auth (exempting /healthz & /preload.js), deduplicates frame broadcasts, and serves /api/frame.jpg", async () => {
  const state = {
    activeApp: "com.apple.TextEdit",
    appDisplayName: "TextEdit",
    bundleId: "com.apple.TextEdit",
    pid: process.pid,
    windowTitle: "Untitled",
    occludedNote: false,
    activeSnapshotId: "s1",
    followAi: true,
    paused: false,
    aiStatus: "idle",
    lastAction: null,
    actionSeq: 0,
    frameSeq: 0,
    frameWidth: 0,
    frameHeight: 0,
    frameLatencyMs: 0,
    lastActivityAt: 0,
    recentActions: [],
    runningApps: [],
    permissions: { platform: "darwin", accessibility: true, screenRecording: true },
    headlessStats: {
      snapshotsIssued: 1,
      staleRefsBlocked: 0,
      focusStealsPrevented: 0,
      verifiedMutations: 0,
      totalMutations: 0,
    },
  };

  // Minimal 1x1 PNG base64
  const onePxPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  const web = new SidecarWebAdapter({
    webPort: 0,
    uiToken: "secret-test-token",
    brokerBootId: "boot-test-1",
    state,
    getActiveActionCount: () => 0,
    isScreenLockedBackoff: () => false,
    refreshPermissionsQuietly: async () => {},
    refreshAppsList: async () => ({ apps: [] }),
    runSerializedAction: async (fn) => fn(),
    onSelectApp: async () => ({}),
    onBringToFront: async () => {},
    onInteract: async () => ({ ok: true }),
    captureStreamTick: async () => {},
  });

  const port = await web.start();
  const prevAgentApiExe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const tmpBinDir = mkdtempSync(path.join(tmpdir(), "agy-cua-agentapi-"));
  try {
    // Read-only static shell GET endpoints work without token (host readiness probe & script tag loads)
    for (const pubPath of ["/", "/index.html", "/preload.js", "/preview-video.js", "/healthz"]) {
      const res = await fetch(`http://127.0.0.1:${port}${pubPath}`);
      assert.equal(res.status, 200, `Expected GET ${pubPath} to succeed without token`);
    }

    // POST on static shell paths and all /api/* + /_sidecar/* routes still enforce token auth (401)
    const postRootUnauth = await fetch(`http://127.0.0.1:${port}/`, { method: "POST" });
    assert.equal(postRootUnauth.status, 401);
    for (const apiPath of ["/api/state", "/api/frame.jpg", "/api/events", "/api/windows", "/api/permissions"]) {
      const unauth = await fetch(`http://127.0.0.1:${port}${apiPath}`);
      assert.equal(unauth.status, 401, `Expected GET ${apiPath} without token to return 401`);
    }
    const postSettingsUnauth = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ followAi: true }),
    });
    assert.equal(postSettingsUnauth.status, 401);
    const postMetaUnauth = await fetch(`http://127.0.0.1:${port}/_sidecar/get-conversation-metadata`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "conv-123" }),
    });
    assert.equal(postMetaUnauth.status, 401);

    // /_sidecar/get-conversation-metadata passes ["get-conversation-metadata", convId] without "--"
    const fakeAgentApi = path.join(tmpBinDir, "fake-agentapi.mjs");
    writeFileSync(
      fakeAgentApi,
      `#!${process.execPath}\nconsole.log(JSON.stringify({ argv: process.argv.slice(2) }));\n`,
      { mode: 0o755 }
    );
    chmodSync(fakeAgentApi, 0o755);
    process.env.ANTIGRAVITY_AGENTAPI_EXE = fakeAgentApi;
    const metaRes = await fetch(`http://127.0.0.1:${port}/_sidecar/get-conversation-metadata`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sidecar-Token": "secret-test-token",
      },
      body: JSON.stringify({ conversationId: "conv-abc-123" }),
    });
    assert.equal(metaRes.status, 200);
    const metaBody = await metaRes.json();
    assert.deepEqual(metaBody.argv, ["agentapi", "get-conversation-metadata", "conv-abc-123"]);

    // Frame deduplication increments frameSeq once for identical bytes
    web.updateFrameFromImageItem({ data: onePxPngBase64, mimeType: "image/png" }, 12);
    web.updateFrameFromImageItem({ data: onePxPngBase64, mimeType: "image/png" }, 9);
    assert.equal(state.frameSeq, 1);
    assert.equal(state.frameWidth, 1);
    assert.equal(state.frameHeight, 1);

    const frameRes = await fetch(`http://127.0.0.1:${port}/api/frame.jpg?token=secret-test-token`);
    assert.equal(frameRes.status, 200);
    assert.equal(frameRes.headers.get("content-type"), "image/png");
  } finally {
    if (prevAgentApiExe === undefined) {
      delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
    } else {
      process.env.ANTIGRAVITY_AGENTAPI_EXE = prevAgentApiExe;
    }
    rmSync(tmpBinDir, { recursive: true, force: true });
    await web.close();
  }
});

test("SidecarWebAdapter enforces maxSseClients FIFO eviction with event: superseded while keeping / and /api/state responsive", async () => {
  const state = {
    activeApp: null,
    appDisplayName: null,
    bundleId: null,
    pid: null,
    windowTitle: null,
    occludedNote: false,
    activeSnapshotId: null,
    followAi: true,
    paused: false,
    aiStatus: "idle",
    lastAction: null,
    actionSeq: 0,
    frameSeq: 0,
    frameWidth: 0,
    frameHeight: 0,
    frameLatencyMs: 0,
    recentActions: [],
    runningApps: [],
    permissions: { platform: "darwin", accessibility: true, screenRecording: true },
    headlessStats: { snapshotsIssued: 0, staleRefsBlocked: 0, focusStealsPrevented: 0 },
  };
  const web = new SidecarWebAdapter({
    webPort: 0,
    uiToken: "sse-cap-token",
    brokerBootId: "boot-sse-cap",
    state,
    maxSseClients: 2,
  });

  const openSse = (port) =>
    new Promise((resolve, reject) => {
      let body = "";
      let closed = false;
      let settled = false;
      const req = http.get(
        `http://127.0.0.1:${port}/api/events?token=sse-cap-token`,
        { agent: false },
        (res) => {
          res.setEncoding("utf8");
          const closePromise = new Promise((resClose) => {
            res.on("end", () => {
              closed = true;
              resClose();
            });
            res.on("close", () => {
              closed = true;
              resClose();
            });
          });
          res.on("data", (chunk) => {
            body += chunk;
            if (!settled && body.includes("event: state\n")) {
              settled = true;
              resolve({
                req,
                res,
                getBody: () => body,
                isClosed: () => closed,
                waitClosed: () => closePromise,
              });
            }
          });
        }
      );
      req.on("error", (err) => {
        if (!settled) reject(err);
      });
    });

  const port = await web.start();
  const opened = [];
  try {
    const c1 = await openSse(port);
    opened.push(c1);
    const c2 = await openSse(port);
    opened.push(c2);
    assert.equal(web.sseClients.size, 2);

    const c3 = await openSse(port);
    opened.push(c3);
    await Promise.race([
      c1.waitClosed(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for oldest SSE eviction")), 1500)),
    ]);

    assert.equal(web.sseClients.size, 2);
    assert.equal(c1.isClosed(), true);
    assert.match(c1.getBody(), /event: superseded\ndata: \{"reason":"max_clients"\}/);
    assert.equal(c2.isClosed(), false);
    assert.equal(c3.isClosed(), false);

    const [rootRes, stateRes] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/`),
      fetch(`http://127.0.0.1:${port}/api/state?token=sse-cap-token`),
    ]);
    assert.equal(rootRes.status, 200);
    assert.equal(stateRes.status, 200);
  } finally {
    for (const c of opened) {
      try {
        c.req.destroy();
      } catch {}
    }
    await web.close();
  }
});

test("AtomicActExecutor seam handles INVALID_ACT_ARGS, AMBIGUOUS_TARGET, SCROLL_NO_PROGRESS, and verified success", async () => {
  let mode = "empty";
  let clicksSentCount = 0;
  let mutations = 0;
  let verifiedMutations = 0;
  const meta = {
    pid: 4321,
    bundleId: "com.test.App",
    appDisplayName: "TestApp",
    processToken: "4321:1",
    windowId: 77,
    windowTitle: "Main",
    windowBounds: { x: 0, y: 0, width: 800, height: 600 },
  };
  const takeover = new TakeoverController();

  const makeExecutor = () =>
    new AtomicActExecutor({
      getActionPeer: () => ({
        async callTool(name, args = {}) {
          if (name === "query") {
            if (mode === "ambiguous") {
              return {
                isError: false,
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      window_id: 77,
                      window_title: "Main",
                      matches: [
                        { index: 1, title: "Export", bounds: { x: 10, y: 10, w: 60, h: 30 }, window_id: 77 },
                        { index: 2, title: "Export", bounds: { x: 220, y: 10, w: 60, h: 30 }, window_id: 77 },
                      ],
                    }),
                  },
                ],
              };
            }
            if (mode === "single") {
              const hitTitle = args?.text === "Export Completed" ? "Export Completed" : "Export";
              return {
                isError: false,
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      window_id: 77,
                      window_title: "Main",
                      matches: [
                        { index: 1, title: hitTitle, bounds: { x: 10, y: 10, w: 60, h: 30 }, window_id: 77 },
                      ],
                    }),
                  },
                ],
              };
            }
            return {
              isError: false,
              content: [{ type: "text", text: JSON.stringify({ window_id: 77, window_title: "Main", matches: [] }) }],
            };
          }
          return { isError: false, content: [{ type: "text", text: "ok" }] };
        },
      }),
      registry: {
        getMeta: () => meta,
        ensureRendererAxAwake: async () => ({ changed: false }),
        getLatestSnapshot: () => ({ id: "snap-1", elements: new Map() }),
      },
      actionExecutor: {
        async executeActScroll() {
          return { delivered: true, route: "scroll:ax" };
        },
        async executeActClick() {
          clicksSentCount += 1;
          return {
            aborted: false,
            delivered: true,
            clicksSent: 1,
            routeKey: "click:window_post",
            localPoint: { x: 40, y: 25 },
          };
        },
      },
      takeoverController: takeover,
      getRunningAppIdentityFn: async () => ({ pid: 4321, bundleId: "com.test.App", processToken: "4321:1" }),
      isBrokerPaused: () => false,
      checkAppRunning: async () => ({ running: true, apps: [{ bundleId: "com.test.App", pid: 4321 }] }),
      safeGetAppState: async () => ({
        isError: false,
        content: [
          {
            type: "text",
            text:
              mode === "single"
                ? "App=TestApp (com.test.App) pid=4321\nWindow=Main (wid=77)\nExport Completed"
                : "App=TestApp (com.test.App) pid=4321\nWindow=Main (wid=77)\nStatic List Body",
          },
        ],
      }),
      processQueryResult: (_app, rawRes) => {
        const parsed = JSON.parse(rawRes.content[0].text);
        return {
          parsed,
          merged: { snapshotId: "snap-1", snapshot: { elements: new Map() } },
          windowId: 77,
          windowTitle: "Main",
        };
      },
      onMutationRecorded: () => {
        mutations += 1;
      },
      onVerifiedMutationRecorded: () => {
        verifiedMutations += 1;
      },
    });

  const parseJsonPayload = (res) => {
    const raw = res.content[0].text;
    const idx = raw.indexOf("{");
    return JSON.parse(raw.slice(idx));
  };

  const executor = makeExecutor();

  // 1. INVALID_ACT_ARGS when expect is missing
  const invalidRes = await executor.execute({ app: "com.test.App", target: { text: "Export" } });
  assert.equal(invalidRes.isError, true);
  assert.equal(parseJsonPayload(invalidRes).code, "INVALID_ACT_ARGS");

  // 2. AMBIGUOUS_TARGET when 2 distinct matches exist
  mode = "ambiguous";
  const ambRes = await executor.execute({
    app: "com.test.App",
    target: { text: "Export" },
    expect: { all_text: ["Export Completed"] },
  });
  assert.equal(ambRes.isError, true);
  assert.equal(parseJsonPayload(ambRes).code, "AMBIGUOUS_TARGET");
  assert.equal(clicksSentCount, 0);

  // 3. SCROLL_NO_PROGRESS after 2 identical viewport signatures
  mode = "empty";
  const noProgRes = await executor.execute({
    app: "com.test.App",
    target: { text: "MissingItem" },
    reveal: { max_scroll_steps: 4, direction: "down" },
    expect: { all_text: ["Export Completed"] },
  });
  assert.equal(noProgRes.isError, true);
  const noProgPayload = parseJsonPayload(noProgRes);
  assert.equal(noProgPayload.code, "SCROLL_NO_PROGRESS");
  assert.equal(noProgPayload.steps, 2);
  assert.equal(clicksSentCount, 0);

  // 4. Verified success on unique visible target + postcondition match
  mode = "single";
  const okRes = await executor.execute({
    app: "com.test.App",
    target: { text: "Export" },
    expect: { all_text: ["Export Completed"] },
  });
  assert.equal(okRes.isError, false);
  const okPayload = parseJsonPayload(okRes);
  assert.equal(okPayload.status, "ok");
  assert.equal(okPayload.verified, true);
  assert.equal(okPayload.clicksSent, 1);
  assert.equal(mutations, 1);
  assert.equal(verifiedMutations, 1);
});

test("M1: terminal CJK type_text/set_value routing, AXSelectedText AXError matrix, and set_value compound invariant", async () => {
  // 1. JXA handleInsertSelectedText AXError classification & pre-write checks
  const makeInsertJxaBox = ({
    bundleId = "com.apple.TextEdit",
    terminated = false,
    launchTs = 100.0,
    focusedWid = 401,
    hasGetWindow = true,
    beforeVal = "hello",
    afterVal = "hello你好",
    setErr = 0,
    canSetErr = 0,
    settable = true,
    subrole = "",
  } = {}) => {
    const box = {
      ObjC: { import() {}, bindFunction() {}, unwrap: (v) => v, deepUnwrap: (v) => v, castRefToObject: (v) => v },
      Ref: () => [null],
    };
    const appObj = {
      isNil: () => false,
      terminated,
      bundleIdentifier: bundleId ? { isNil: () => false } : null,
      launchDate: { isNil: () => false, timeIntervalSince1970: launchTs },
      processIdentifier: 4321,
    };
    if (bundleId) {
      box.ObjC.unwrap = (v) => {
        if (v === appObj.bundleIdentifier) return bundleId;
        return v;
      };
    }
    box.$ = Object.assign((s) => s, {
      AXIsProcessTrusted: () => true,
      CGPreflightScreenCaptureAccess: () => true,
      CGWindowListCopyWindowInfo: () => [],
      NSWorkspace: { sharedWorkspace: { frontmostApplication: null } },
      AXUIElementCreateSystemWide: () => ({}),
      AXUIElementSetMessagingTimeout() {},
      AXUIElementCreateApplication: () => ({ kind: "app" }),
      AXUIElementIsAttributeSettable: (_el, _attr, out) => {
        out[0] = settable;
        return canSetErr;
      },
      AXUIElementSetAttributeValue: () => setErr,
      AXUIElementCopyAttributeValue: (el, attr, out) => {
        if (el.kind === "app" && String(attr) === "AXFocusedUIElement") {
          out[0] = { kind: "el" };
          return 0;
        }
        if (el.kind === "el" && String(attr) === "AXRole") {
          out[0] = "AXTextField";
          return 0;
        }
        if (el.kind === "el" && String(attr) === "AXSubrole") {
          out[0] = subrole;
          return 0;
        }
        if (el.kind === "el" && String(attr) === "AXValue") {
          out[0] = writeCount > 0 ? afterVal : beforeVal;
          return 0;
        }
        return -25212;
      },
      NSRunningApplication: {
        runningApplicationWithProcessIdentifier: () => appObj,
      },
      NSBundle: { bundleWithPath: () => ({ load: false }) },
      NSFileHandle: { fileHandleWithStandardInput: {}, fileHandleWithStandardOutput: {} },
    });
    let writeCount = 0;
    const origSet = box.$.AXUIElementSetAttributeValue;
    box.$.AXUIElementSetAttributeValue = (...args) => {
      writeCount += 1;
      return origSet(...args);
    };
    if (hasGetWindow) {
      box.$._AXUIElementGetWindow = (_el, out) => {
        out[0] = focusedWid;
        return 0;
      };
    }
    vm.createContext(box);
    vm.runInContext(BRIDGE_JXA_SOURCE, box);
    return box;
  };

  // Terminal rejected by PID bundleId lookup
  const termBox = makeInsertJxaBox({ bundleId: "com.apple.Terminal" });
  const termIns = JSON.parse(JSON.stringify(termBox.handleInsertSelectedText({ pid: 4321, text: "你好" })));
  assert.deepEqual(termIns, {
    delivered: false,
    verified: false,
    deliveryState: "not_sent",
    reason: "terminal_app",
    bundleId: "com.apple.Terminal",
  });

  // Existing text already containing input text with NO change -> delivered: true, verified: false
  const noChangeBox = makeInsertJxaBox({ beforeVal: "你好", afterVal: "你好", setErr: 0 });
  const noChangeRes = JSON.parse(JSON.stringify(noChangeBox.handleInsertSelectedText({ pid: 4321, text: "你好", wid: 401 })));
  assert.deepEqual(noChangeRes, {
    delivered: true,
    verified: false,
    deliveryState: "delivered",
    reason: "unverified",
  });

  // Explicit WID mismatch or unproven
  const widMismatchBox = makeInsertJxaBox({ focusedWid: 999 });
  assert.equal(widMismatchBox.handleInsertSelectedText({ pid: 4321, text: "你好", wid: 401 }).reason, "focused_window_mismatch");
  const widUnprovenBox = makeInsertJxaBox({ hasGetWindow: false });
  assert.equal(widUnprovenBox.handleInsertSelectedText({ pid: 4321, text: "你好", wid: 401 }).reason, "focused_window_unproven");

  // AXError matrix in JXA
  const runInsertErr = (setErr) =>
    JSON.parse(JSON.stringify(makeInsertJxaBox({ setErr }).handleInsertSelectedText({ pid: 4321, text: "你好" })));
  assert.deepEqual(
    runInsertErr(-25205),
    { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_attribute_unsupported", code: -25205, role: "AXTextField" }
  );
  assert.deepEqual(
    runInsertErr(-25208),
    { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_not_implemented", code: -25208, role: "AXTextField" }
  );
  assert.deepEqual(
    runInsertErr(-25201),
    { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_illegal_argument", code: -25201, role: "AXTextField" }
  );
  assert.deepEqual(
    runInsertErr(-25202),
    { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_invalid_ui_element", code: -25202, role: "AXTextField" }
  );
  assert.deepEqual(
    runInsertErr(-25211),
    { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_api_disabled", code: -25211, role: "AXTextField" }
  );
  assert.deepEqual(
    runInsertErr(-25200),
    { delivered: false, verified: false, deliveryState: "sent_unknown", reason: "ax_failure", code: -25200, role: "AXTextField" }
  );
  assert.deepEqual(
    runInsertErr(-25204),
    { delivered: false, verified: false, deliveryState: "sent_unknown", reason: "ax_cannot_complete", code: -25204, role: "AXTextField" }
  );

  // 2. BackgroundActionExecutor: terminal CJK type_text skips AXSelectedText and stays unverified; set_value sky_bypass blocks cmd+a
  const reg = new AppSnapshotRegistry();
  reg.recordMeta(
    "com.mitchellh.ghostty",
    {
      bundleId: "com.mitchellh.ghostty",
      pid: 5511,
      processToken: "5511:1",
      windowId: 801,
      windowTitle: "ghostty",
      elements: new Map([
        ["1", { index: "1", role: "AXTextArea", identifier: "term_view", isSecure: false }],
      ]),
    },
    { fromActionPeer: true, includeAx: true, includeScreenshot: false, processToken: "5511:1" }
  );
  const guard = new FocusPolicyGuard();
  let selectedTextCalls = 0;
  let keyDispatchCalls = [];
  const takeover = new TakeoverController();
  let nextInsertOutcome = { delivered: true, verified: true, deliveryState: "delivered", reason: "ok" };
  let rejectFocusClick = false;

  const exec = new BackgroundActionExecutor({
    actionPeer: {
      async callTool(name, args) {
        keyDispatchCalls.push({ name, args });
        if (rejectFocusClick && name === "click") {
          return { isError: true, fatal: true, code: "SECURITY_PROMPT_PROTECTED", deliveryState: "not_sent", content: [{ type: "text", text: "protected" }] };
        }
        return { isError: false, content: [{ type: "text", text: "ok" }] };
      },
    },
    axBridge: { enabled: true, async checkPermissions() { return { accessibility: true, screenRecording: true }; } },
    focusPolicyGuard: guard,
    registry: reg,
    takeoverController: takeover,
    postActionDelayMs: 0,
    windowTransitionRetryDelayMs: 0,
    editableFocusFn: async () => ({ editable: true, role: "AXTextField", singleLine: true }),
    selectedTextInsertFn: async () => {
      selectedTextCalls += 1;
      return nextInsertOutcome;
    },
    windowClickFn: async () => ({ delivered: true, method: "window_post" }),
    windowKeyFn: async (_pid, key) => {
      keyDispatchCalls.push({ name: "window_key", key });
      return { delivered: true };
    },
    windowTextFn: async (_pid, text) => {
      keyDispatchCalls.push({ name: "window_text", text });
      return { delivered: true };
    },
  });

  const termType = await exec.dispatch({
    name: "type_text",
    app: "com.mitchellh.ghostty",
    cleanArgs: { app: "com.mitchellh.ghostty", text: "你好世界" },
    parsedRef: { ok: true, hasElementRef: false },
  });
  assert.equal(termType.result.isError, false);
  assert.equal(selectedTextCalls, 0, "Terminal CJK type_text must skip AXSelectedText");
  assert.equal(keyDispatchCalls.length, 1);
  assert.equal(keyDispatchCalls[0].name, "type_text");

  // Terminal readback stays delivered_unverified even when AX tree mutates
  const termRb = await exec.verifyAndFormatReadBack({
    name: "type_text",
    cleanArgs: { app: "com.mitchellh.ghostty", text: "你好世界" },
    parsedRef: { ok: true, hasElementRef: false },
    ...termType,
    readBackStateFn: async () => {
      reg.recordMeta(
        "com.mitchellh.ghostty",
        {
          bundleId: "com.mitchellh.ghostty",
          pid: 5511,
          windowId: 801,
          windowTitle: "ghostty",
          elements: new Map([
            ["1", { index: "1", role: "AXTextArea", rawText: "你好世界", identifier: "term_view" }],
          ]),
        },
        { fromActionPeer: true, includeAx: true, includeScreenshot: false, processToken: "5511:1" }
      );
      return { isError: false, content: [{ type: "text", text: "你好世界" }] };
    },
  });
  assert.equal(termRb.deliveryStatus, "delivered_unverified");

  // Terminal set_value sky_bypass refuses before cmd+a/BackSpace
  guard.recordSteal("com.mitchellh.ghostty", "set_value:native");
  keyDispatchCalls = [];
  const termSetVal = await exec.dispatch({
    name: "set_value",
    app: "com.mitchellh.ghostty",
    cleanArgs: { app: "com.mitchellh.ghostty", element_index: "1", value: "ls" },
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "1" },
  });
  assert.equal(termSetVal.result.isError, true);
  assert.equal(termSetVal.result.deliveryState, "not_sent");
  assert.equal(termSetVal.result.reason, "terminal_app");
  assert.equal(keyDispatchCalls.length, 0, "Must never send cmd+a/BackSpace to terminal");

  // Non-terminal TextEdit: AXSelectedText matrix on type_text
  reg.recordMeta(
    "com.apple.TextEdit",
    {
      bundleId: "com.apple.TextEdit",
      pid: 6611,
      processToken: "6611:1",
      windowId: 901,
      windowTitle: "Untitled",
      elements: new Map([["1", { index: "1", role: "AXTextField", identifier: "edt", isSecure: false }]]),
    },
    { fromActionPeer: true, includeAx: true, includeScreenshot: false, processToken: "6611:1" }
  );

  // -25200 / sent_unknown -> 0 keystroke fallback calls!
  keyDispatchCalls = [];
  nextInsertOutcome = { delivered: false, verified: false, deliveryState: "sent_unknown", reason: "ax_failure" };
  const unkType = await exec.dispatch({
    name: "type_text",
    app: "com.apple.TextEdit",
    cleanArgs: { app: "com.apple.TextEdit", text: "你好" },
    parsedRef: { ok: true, hasElementRef: false },
  });
  assert.equal(unkType.result.deliveryState, "sent_unknown");
  assert.equal(keyDispatchCalls.length, 0, "sent_unknown must forbid keystroke fallback");

  // -25201 / terminal not_sent -> 0 keystroke fallback calls!
  keyDispatchCalls = [];
  nextInsertOutcome = { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_illegal_argument" };
  const illegalType = await exec.dispatch({
    name: "type_text",
    app: "com.apple.TextEdit",
    cleanArgs: { app: "com.apple.TextEdit", text: "你好" },
    parsedRef: { ok: true, hasElementRef: false },
  });
  assert.equal(illegalType.result.deliveryState, "not_sent");
  assert.equal(illegalType.result.reason, "ax_illegal_argument");
  assert.equal(keyDispatchCalls.length, 0, "Terminal AXError not_sent must forbid keystroke fallback");

  // -25205 / AttributeUnsupported -> allows fallback to keystroke path
  keyDispatchCalls = [];
  nextInsertOutcome = { delivered: false, verified: false, deliveryState: "not_sent", reason: "ax_attribute_unsupported" };
  const unsuppType = await exec.dispatch({
    name: "type_text",
    app: "com.apple.TextEdit",
    cleanArgs: { app: "com.apple.TextEdit", text: "你好" },
    parsedRef: { ok: true, hasElementRef: false },
  });
  assert.equal(unsuppType.result.isError, false);
  assert.equal(keyDispatchCalls.length, 1);

  // kAXErrorSuccess (delivered: true, verified: false) -> 0 keystroke fallback calls!
  keyDispatchCalls = [];
  nextInsertOutcome = { delivered: true, verified: false, deliveryState: "delivered", reason: "unverified" };
  const delivUnver = await exec.dispatch({
    name: "type_text",
    app: "com.apple.TextEdit",
    cleanArgs: { app: "com.apple.TextEdit", text: "你好" },
    parsedRef: { ok: true, hasElementRef: false },
  });
  assert.equal(delivUnver.result.isError, false);
  assert.equal(keyDispatchCalls.length, 0, "Confirmed AXSelectedText delivery must never repeat keystrokes");

  // Compound set_value sky_bypass invariant: after BackSpace clears field, terminal AXSelectedText refusal -> sent_unknown (never not_sent)
  guard.recordSteal("com.apple.TextEdit", "set_value:native");
  keyDispatchCalls = [];
  nextInsertOutcome = { delivered: false, verified: false, deliveryState: "not_sent", reason: "secure_field" };
  const postClearRefusal = await exec.dispatch({
    name: "set_value",
    app: "com.apple.TextEdit",
    cleanArgs: { app: "com.apple.TextEdit", element_index: "1", value: "你好" },
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "1" },
  });
  assert.equal(postClearRefusal.result.isError, true);
  assert.equal(postClearRefusal.result.deliveryState, "sent_unknown");
  assert.equal(postClearRefusal.result.code, "WRITE_OUTCOME_UNKNOWN");

  keyDispatchCalls = [];
  nextInsertOutcome = { delivered: false, deliveryState: "not_sent", fatal: true, code: "SECURITY_PROMPT_PROTECTED", reason: "target_pid" };
  const promptAfterClear = await exec.dispatch({
    name: "set_value", app: "com.apple.TextEdit",
    cleanArgs: { app: "com.apple.TextEdit", element_index: "1", value: "你好" },
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "1" },
  });
  assert.equal(promptAfterClear.result.deliveryState, "sent_unknown");
  assert.equal(keyDispatchCalls.some((call) => call.name === "type_text" || call.name === "window_text"), false);

  keyDispatchCalls = [];
  rejectFocusClick = true;
  const promptAtFocus = await exec.dispatch({
    name: "set_value", app: "com.apple.TextEdit",
    cleanArgs: { app: "com.apple.TextEdit", element_index: "1", value: "你好" },
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "1" },
  });
  assert.equal(promptAtFocus.result.code, "SECURITY_PROMPT_PROTECTED");
  assert.equal(keyDispatchCalls.some((call) => call.name === "set_value"), false);
});



