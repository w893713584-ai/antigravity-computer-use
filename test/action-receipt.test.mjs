import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildActionReceipt,
  extractReusableQueryTerm,
  validateActionReceipt,
} from "../src/action-receipt.mjs";
import { buildActToolResult } from "../src/act-executor.mjs";
import { BackgroundActionExecutor, attachDeliveryReceipt } from "../src/action-executor.mjs";
import { AppSnapshotRegistry } from "../src/app-snapshot-registry.mjs";
import { ComputerUseBrokerServer } from "../src/broker-sidecar.mjs";
import { BrokerRpcClient } from "../src/broker-client.mjs";
import { REPL_MAX_RESULT_BYTES, SCRIPT_RUNNER_BIN_PATH } from "../src/constants.mjs";
import { FocusPolicyGuard } from "../src/focus-policy-guard.mjs";
import { parseSnapshotMetadata } from "../src/background-policy.mjs";
import { truncateMcpResultTo256KiB } from "../src/repl-schema.mjs";
import { TakeoverController } from "../src/takeover-controller.mjs";

test("M3 ActionReceipt invariants: schema, not_sent/sent_unknown rules, safe next_call, and attachDeliveryReceipt", () => {
  const target = {
    bundleId: "com.example.App",
    pid: 1234,
    processToken: "1234:500.000000",
    windowId: 88,
  };

  // 1. sent_unknown always forces effect: not_checked, code: WRITE_OUTCOME_UNKNOWN, safeToRetry: false
  const unk = buildActionReceipt({
    dispatch: "sent_unknown",
    effect: "verified", // must be overridden!
    code: "OTHER_CODE", // must be overridden!
    route: "click:window_post",
    target,
    queryTerm: "Export",
  });
  validateActionReceipt(unk);
  assert.equal(unk.v, 1);
  assert.equal(unk.effect, "not_checked");
  assert.equal(unk.code, "WRITE_OUTCOME_UNKNOWN");
  assert.equal(unk.safeToRetry, false);
  assert.equal(unk.next_call?.tool, "query");
  assert.equal(unk.next_call?.arguments.window_id, 88);
  assert.equal(unk.next_call?.arguments.allow_launch, false);
  assert.equal(unk.next_call?.arguments.allow_renderer_wake, false);

  // 2. SECURITY_PROMPT_* never generates next_call
  const sec = buildActionReceipt({
    dispatch: "not_sent",
    code: "SECURITY_PROMPT_PROTECTED",
    route: "type_text:window_key",
    target,
    queryTerm: "Allow",
  });
  assert.equal(sec.effect, "not_checked");
  assert.equal(sec.next_call, undefined);
  assert.match(sec.hint || "", /弹窗/);

  // 3. extractReusableQueryTerm NEVER leaks typed text / set_value secrets
  assert.equal(
    extractReusableQueryTerm({
      toolName: "set_value",
      cleanArgs: { value: "MySecretPassword!" },
      preElement: { title: "Password" },
      isSecure: true,
    }),
    ""
  );
  assert.equal(
    extractReusableQueryTerm({
      toolName: "type_text",
      cleanArgs: { text: "secret-api-key" },
    }),
    ""
  );
  assert.equal(
    extractReusableQueryTerm({
      toolName: "act",
      cleanArgs: { target: { text: "Continue" } },
    }),
    "Continue"
  );

  // 4. attachDeliveryReceipt creates enumerable structuredContent + non-enumerable _deliveryReceipt
  const res = attachDeliveryReceipt({ isError: false, content: [{ type: "text", text: "ok" }] }, unk);
  assert.equal(Object.prototype.propertyIsEnumerable.call(res, "structuredContent"), true);
  assert.equal(Object.prototype.propertyIsEnumerable.call(res, "_deliveryReceipt"), false);
  assert.equal(res.structuredContent.dispatch, "sent_unknown");
  assert.equal(res._deliveryReceipt.delivery, "sent_unknown");
  assert.deepEqual(res._deliveryReceipt.target, target);
});

test("M3 truncateMcpResultTo256KiB preserves structuredContent and critical error text under oversized stdout+image", () => {
  const unkReceipt = buildActionReceipt({
    dispatch: "sent_unknown",
    route: "click:window_post",
    target: {
      bundleId: "com.example.App",
      pid: 4321,
      processToken: "4321:1.0",
      windowId: 77,
    },
    queryTerm: "Publish",
  });
  const bigStdout = { type: "text", text: "X".repeat(290_000) };
  const bigImg = {
    type: "image",
    mimeType: "image/png",
    data: Buffer.alloc(120_000, 0x42).toString("base64"),
  };
  const errItem = {
    type: "text",
    text: "Error: [WRITE_OUTCOME_UNKNOWN] 写入结果未知（观察原窗口，勿重发）",
  };
  const pill = {
    type: "text",
    text: "Side-pane live view: http://127.0.0.1:45678/?token=abc",
  };

  const out = truncateMcpResultTo256KiB(
    {
      isError: true,
      structuredContent: unkReceipt,
      content: [bigStdout, bigImg, errItem],
    },
    REPL_MAX_RESULT_BYTES,
    { pinnedTailItems: [pill] }
  );
  const bytes = Buffer.byteLength(JSON.stringify(out), "utf8");
  assert.ok(bytes <= REPL_MAX_RESULT_BYTES, `Expected <= ${REPL_MAX_RESULT_BYTES}, got ${bytes}`);
  assert.deepEqual(out.structuredContent, unkReceipt, "structuredContent must survive 256 KiB truncation");
  const allText = out.content.map((c) => c.text || "").join("\n");
  assert.match(allText, /WRITE_OUTCOME_UNKNOWN/);
  assert.match(allText, /观察原窗口，勿重发/);
  assert.match(allText, /结果已截断/);
});

test("M3 readback removes app-level AX diff upgrade, locks set_value to same window/control, and #checkAppRunning null is not exited", async () => {
  const reg = new AppSnapshotRegistry();
  const focusGuard = new FocusPolicyGuard({ focusController: null });
  const peer = { async callTool() { return { isError: false, content: [] }; } };
  const executor = new BackgroundActionExecutor({
    actionPeer: peer,
    registry: reg,
    focusPolicyGuard: focusGuard,
    takeoverController: new TakeoverController(),
    axBridge: { enabled: true },
  });

  reg.recordMeta(
    "com.example.Dual",
    {
      bundleId: "com.example.Dual",
      pid: 9001,
      windowId: 101,
      windowTitle: "Left Window",
      elements: new Map([
        ["1", { index: "1", role: "AXButton", rawText: "Save", fingerprint: "AXButton|Save|" }],
        [
          "2",
          {
            index: "2",
            role: "AXTextField",
            identifier: "name-field",
            rawText: 'Value: "old"',
            fingerprint: "AXTextField|name-field|",
          },
        ],
      ]),
    },
    { fromActionPeer: true, includeAx: true, includeScreenshot: false, processToken: "9001:10.000000" }
  );
  const preSnap = reg.getLatestSnapshot("com.example.Dual");

  // 1. Click with post-snapshot belonging to DIFFERENT window & different AX elements MUST stay delivered_unverified
  const clickOut = await executor.verifyAndFormatReadBack({
    name: "click",
    cleanArgs: { app: "com.example.Dual", element_index: "1" },
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "1" },
    result: { isError: false, deliveryScope: "window", content: [{ type: "text", text: "ok" }] },
    actionRouteKey: "click:window_post",
    directDeliveryVerified: false,
    dispatchTarget: {
      bundleId: "com.example.Dual",
      pid: 9001,
      processToken: "9001:10.000000",
      windowId: 101,
    },
    preAppKey: "com.example.Dual",
    preSnapshot: preSnap,
    preElement: preSnap.elements.get("1"),
    readBackStateFn: async () => {
      reg.recordMeta(
        "com.example.Dual",
        {
          bundleId: "com.example.Dual",
          pid: 9001,
          windowId: 202,
          windowTitle: "Sibling Window",
          elements: new Map([
            ["1", { index: "1", role: "AXStaticText", rawText: "Changed!" }],
            ["2", { index: "2", role: "AXButton", rawText: "Extra1" }],
            ["3", { index: "3", role: "AXButton", rawText: "Extra2" }],
          ]),
        },
        { fromActionPeer: true, includeAx: true, includeScreenshot: false, processToken: "9001:10.000000" }
      );
      return { isError: false, content: [{ type: "text", text: "App=com.example.Dual" }] };
    },
  });
  assert.equal(clickOut.verified, false);
  assert.equal(clickOut.deliveryStatus, "delivered_unverified");
  assert.equal(clickOut.structuredContent.dispatch, "sent");
  assert.equal(clickOut.structuredContent.effect, "unconfirmed");
  assert.equal(clickOut.structuredContent.target.windowId, 101);

  // 2. set_value verifies ONLY via same-window observation of the original control
  const setOut = await executor.verifyAndFormatReadBack({
    name: "set_value",
    cleanArgs: { app: "com.example.Dual", element_index: "2", value: "UpdatedValue" },
    parsedRef: { ok: true, hasElementRef: true, rawIndex: "2" },
    result: { isError: false, content: [{ type: "text", text: "ok" }] },
    actionRouteKey: "set_value:native",
    directDeliveryVerified: false,
    dispatchTarget: {
      bundleId: "com.example.Dual",
      pid: 9001,
      processToken: "9001:10.000000",
      windowId: 101,
    },
    preAppKey: "com.example.Dual",
    preSnapshot: preSnap,
    preElement: preSnap.elements.get("2"),
    readWindowObservationFn: async (target) => ({
      target,
      title: "Left Window",
      source: "native_ax",
      sourceTrusted: true,
      walk_complete: true,
      elements_complete: true,
      observations_truncated: false,
      observations: [],
      elements: [{ role: "AXTextField", identifier: "name-field", value: "UpdatedValue" }],
      incompleteReasons: [],
    }),
    readBackStateFn: async () => ({
      isError: false,
      content: [{ type: "text", text: "App=com.example.Dual" }],
    }),
  });
  assert.equal(setOut.verified, true);
  assert.equal(setOut.structuredContent.effect, "verified");

  // 3. Broker #checkAppRunning().running === null must NOT falsely report target app exited
  const sock = path.join(tmpdir(), `cua-null-running-${process.pid}-${Date.now()}.sock`);
  let listAppMode = "running";
  const nullPeer = {
    async listTools() {
      return { tools: [{ name: "list_apps" }, { name: "get_app_state" }, { name: "press_key" }] };
    },
    async callTool(name) {
      if (name === "list_apps") {
        if (listAppMode === "running") {
          return {
            isError: false,
            content: [{ type: "text", text: "NullApp — com.example.NullApp [running]" }],
          };
        }
        throw new Error("temporary list_apps IPC glitch");
      }
      if (name === "get_app_state") {
        const txt = `App=com.example.NullApp (pid ${process.pid})\nWindow: "W1", App: NullApp.\n\t1 button "OK"`;
        return { isError: false, content: [{ type: "text", text: txt }] };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };
  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    socketPath: sock,
    infoPath: null,
    actionPeer: nullPeer,
    streamPeer: nullPeer,
    axBridge: null,
    launchHelperOnStart: false,
    permissionsFn: async () => ({ platform: "darwin", accessibility: false, screenRecording: false }),
    runningAppIdentityFn: async () =>
      listAppMode === "running"
        ? { alive: true, pid: process.pid, bundleId: "com.example.NullApp", processToken: `${process.pid}:1.0` }
        : null,
  });
  await broker.start();
  try {
    await broker.executeToolCall("get_app_state", { app: "com.example.NullApp" }, { source: "ai" });
    // Force postCheck to miss cache and hit list_apps throw -> running: null (unknown)
    const m = broker.registry.getMeta("com.example.NullApp");
    m.pid = 999_999; // dead cached pid -> falls through to list_apps
    listAppMode = "throw";
    const keyRes = await broker.executeToolCall(
      "press_key",
      { app: "com.example.NullApp", key: "return" },
      { source: "ai" }
    );
    const keyText = keyRes.content.map((c) => c.text || "").join("\n");
    assert.equal(keyText.includes("target app exited"), false, "running: null must NOT report app exited");
  } finally {
    await broker.close();
  }
  focusGuard.close();
});

test("M3 cross-REPL sent_unknown recovery preserves receipt target & verifies cleanly in fresh session", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("CUAScriptRunner sandbox test requires macOS");
    return;
  }
  const sock = path.join(tmpdir(), `cua-repl-unknown-rec-${process.pid}-${Date.now()}.sock`);
  const target = {
    bundleId: "com.example.Recover",
    pid: process.pid,
    processToken: `${process.pid}:42.000000`,
    windowId: 606,
  };
  const peer = {
    async listTools() {
      return { tools: [{ name: "list_apps" }, { name: "get_app_state" }, { name: "query" }, { name: "click" }] };
    },
    async callTool(name) {
      if (name === "list_apps") {
        return {
          isError: false,
          content: [{ type: "text", text: "Recover — com.example.Recover [running]" }],
        };
      }
      if (name === "get_app_state") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: `App=com.example.Recover (pid ${process.pid})\nWindow: "Main", App: Recover.\n\t1 button "Save" ID: save-btn`,
            },
          ],
        };
      }
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
    close() {},
  };

  let clickCount = 0;
  let observeAfterSave = false;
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
      return { wid: 606, title: "Main", windowIds: [606], windowBounds: { x: 0, y: 0, width: 900, height: 600 } };
    },
    async bindSnapshot() {
      return { bound: true, windowBound: true, boundCount: 1 };
    },
    async verifyLiveRef() {
      return { ok: true };
    },
    async postWindowClick() {
      clickCount += 1;
      observeAfterSave = true;
      return { delivered: false, deliveryState: "sent_unknown", reason: "ax_bridge_timeout" };
    },
    async observeWindow({ pid, wid }) {
      return {
        target: { ...target, pid, windowId: wid },
        title: "Main",
        source: "native_ax",
        sourceTrusted: true,
        walk_complete: true,
        elements_complete: true,
        observations_truncated: false,
        observations: observeAfterSave
          ? [{ kind: "text", role: "AXStaticText", text: "Saved" }]
          : [],
        elements: [{ role: "AXButton", title: "Save", identifier: "save-btn" }],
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
    // 1. Run 1: click -> sent_unknown -> session wiped, outer response preserves receipt.target + hint
    const r1 = await client.request("repl/run", {
      code: `
        var app = await cua.getApp("com.example.Recover");
        session.marker = "must-wipe";
        await app.click("1", { click_method: "window_post" });
      `,
    });
    assert.equal(r1.isError, true);
    assert.equal(r1.deliveryState, "sent_unknown");
    assert.equal(r1.structuredContent?.v, 1);
    assert.equal(r1.structuredContent?.dispatch, "sent_unknown");
    assert.equal(r1.structuredContent?.effect, "not_checked");
    assert.equal(r1.structuredContent?.code, "WRITE_OUTCOME_UNKNOWN");
    assert.equal(r1.structuredContent?.safeToRetry, false);
    assert.deepEqual(r1.structuredContent?.target, target);
    assert.equal(r1.structuredContent?.next_call?.tool, "query");
    assert.equal(r1.structuredContent?.next_call?.arguments.window_id, 606);
    assert.match(r1.content.map((c) => c.text || "").join("\n"), /观察原窗口，勿重发/);
    assert.equal(clickCount, 1);

    // 2. Run 2: fresh session verifies session was wiped AND recovers via expectedTarget without re-clicking
    const r2 = await client.request("repl/run", {
      code: `
        var wiped = (typeof app === "undefined") && (session.marker === undefined);
        var recTarget = ${JSON.stringify(r1.structuredContent.target)};
        var recApp = await cua.getApp(recTarget.bundleId, { initialState: false });
        var v = await recApp.verifyState({
          expectedTarget: recTarget,
          predicates: [{ kind: "text", match: "contains", text: "Saved", present: true }],
          timeoutMs: 0
        });
        nodeRepl.write(JSON.stringify({ wiped, v }));
      `,
    });
    assert.equal(r2.isError, false, `Recovery verifyState failed: ${r2.content?.[0]?.text}`);
    const parsed2 = JSON.parse(r2.content.find((c) => c.text.startsWith("{")).text);
    assert.equal(parsed2.wiped, true);
    assert.equal(parsed2.v.status, "satisfied");
    assert.equal(parsed2.v.target.windowId, 606);
    assert.equal(clickCount, 1, "Must NEVER replay click during recovery");
  } finally {
    await client.close();
    await broker.close();
  }
});

test("executeInvokeMenu preserves canonical 'window' deliveryScope and target across not_sent and sent paths", async () => {
  const reg = new AppSnapshotRegistry();
  const focusGuard = new FocusPolicyGuard({ focusController: null });
  const takeover = new TakeoverController();

  // 1. Missing PID/processToken fail-closed path still preserves deliveryScope="window"
  const uninitExec = new BackgroundActionExecutor({
    actionPeer: { async callTool() { return { isError: false, content: [] }; } },
    registry: reg,
    focusPolicyGuard: focusGuard,
    takeoverController: takeover,
    axBridge: { enabled: true },
  });
  const uninitRes = await uninitExec.executeInvokeMenu({
    app: "com.example.MenuApp",
    window_id: 42,
    path: ["File", "Save"],
  });
  assert.equal(uninitRes.isError, true);
  assert.equal(uninitRes.code, "MENU_CONTEXT_UNPROVEN");
  assert.equal(uninitRes.structuredContent?.deliveryScope, "window");
  assert.equal(uninitRes._deliveryReceipt?.deliveryScope, "window");

  // 2. Dispatched sent path preserves deliveryScope="window" and target.windowId
  const sentExec = new BackgroundActionExecutor({
    actionPeer: { async callTool() { return { isError: false, content: [] }; } },
    registry: reg,
    focusPolicyGuard: focusGuard,
    takeoverController: takeover,
    axBridge: {
      enabled: true,
      checkPermissions: async () => ({ accessibility: true }),
      invokeMenu: async () => ({ delivered: true }),
    },
  });
  const sentRes = await sentExec.executeInvokeMenu(
    {
      app: "com.example.MenuApp",
      window_id: 42,
      path: ["File", "Save"],
    },
    {
      pid: 9001,
      bundleId: "com.example.MenuApp",
      processToken: "9001:10.000000",
    }
  );
  assert.equal(sentRes.isError, false);
  assert.equal(sentRes.structuredContent?.dispatch, "sent");
  assert.equal(sentRes.structuredContent?.deliveryScope, "window");
  assert.equal(sentRes._deliveryReceipt?.deliveryScope, "window");
  assert.equal(sentRes.structuredContent?.target?.windowId, 42);
});

test("P1-2 ActionReceipt stays query-only while buildActToolResult attaches sanitized summary and gated suggestedTool", () => {
  const fullTarget = {
    bundleId: "com.example.App",
    pid: 1234,
    processToken: "1234:1.0",
    windowId: 88,
  };

  // 1. validateActionReceipt rejects non-query next_call tools
  assert.throws(
    () =>
      validateActionReceipt({
        v: 1,
        dispatch: "sent",
        effect: "unconfirmed",
        safeToRetry: false,
        target: fullTarget,
        next_call: {
          tool: "verify_state",
          arguments: {
            app: "com.example.App",
            window_id: 88,
            text: "Done",
            allow_launch: false,
            allow_renderer_wake: false,
          },
        },
      }),
    /Invalid read-only next_call/
  );

  // 2. POSTCONDITION_FAILED with sent:true + full target emits suggestedTool while keeping receipt.next_call query-only
  const secretValue = "SECRET_PREDICATE_NEEDLE_918";
  const rawChecks = Array.from({ length: 12 }, (_v, idx) => ({
    index: idx,
    status: "unknown",
    reason: idx === 0 ? `unlisted_reason_${secretValue}` : "node_limit",
    extraSecret: secretValue,
  }));
  const failedRes = buildActToolResult({
    isError: true,
    status: "postcondition_failed",
    code: "POSTCONDITION_FAILED",
    message: "点击已发送，但语义 expect 后置条件在超时前未成立。",
    sent: true,
    verified: false,
    clicksSent: 1,
    steps: 0,
    matchCount: 1,
    route: "click:window_post",
    dispatchTarget: fullTarget,
    queryTerm: "Export",
    verifySummary: {
      verifyStatus: "unknown",
      verifyReason: "incomplete_observation",
      incompleteReasons: ["node_limit", `bogus_${secretValue}`],
      checks: rawChecks,
      samples: 2,
    },
  });
  assert.equal(failedRes.isError, true);
  assert.equal(failedRes.structuredContent?.next_call?.tool, "query");
  const failedPayload = JSON.parse(failedRes.content[0].text.replace(/^\[POSTCONDITION_FAILED\]\s*/u, ""));
  assert.equal(failedPayload.suggestedTool, "verify_state");
  assert.equal(failedPayload.verifyStatus, "unknown");
  assert.equal(failedPayload.verifyReason, "incomplete_observation");
  assert.deepEqual(failedPayload.incompleteReasons, ["node_limit"]);
  assert.equal(failedPayload.checks.length, 8);
  assert.equal(failedPayload.checks[0].reason, "other");
  assert.equal(failedPayload.samples, 2);
  assert.equal(JSON.stringify(failedRes).includes(secretValue), false);

  // 3. No suggestedTool on sent_unknown, security prompts, CANCELLED, PAUSED, TIMEOUT, incomplete target, or verified success
  for (const blockedCase of [
    {
      isError: true,
      status: "cancelled",
      code: "WRITE_OUTCOME_UNKNOWN",
      deliveryState: "sent_unknown",
      sent: true,
      dispatchTarget: fullTarget,
    },
    {
      isError: true,
      status: "cancelled",
      code: "SECURITY_PROMPT_PROTECTED",
      sent: true,
      dispatchTarget: fullTarget,
    },
    {
      isError: true,
      status: "cancelled",
      code: "SECURITY_PROMPT_UNVERIFIED",
      sent: true,
      dispatchTarget: fullTarget,
    },
    {
      isError: true,
      status: "cancelled",
      code: "CANCELLED",
      sent: true,
      dispatchTarget: fullTarget,
    },
    {
      isError: true,
      status: "cancelled",
      code: "PAUSED",
      sent: true,
      dispatchTarget: fullTarget,
    },
    {
      isError: true,
      status: "cancelled",
      code: "TIMEOUT",
      sent: true,
      dispatchTarget: fullTarget,
    },
    {
      isError: true,
      status: "postcondition_failed",
      code: "POSTCONDITION_FAILED",
      sent: true,
      verified: false,
      dispatchTarget: { bundleId: "com.example.App", pid: 1234, windowId: 88 },
    },
    {
      isError: false,
      status: "ok",
      sent: true,
      verified: true,
      dispatchTarget: fullTarget,
    },
  ]) {
    const built = buildActToolResult(blockedCase);
    const raw = built.content[0].text;
    const payload = JSON.parse(raw.slice(raw.indexOf("{")));
    assert.equal(payload.suggestedTool, undefined, `Must omit suggestedTool for ${JSON.stringify(blockedCase)}`);
  }
});

test("R2-012 successful and denied text actions expose length only; fake peer receives original text", async () => {
  const text = "PLACEHOLDER_私密_1234567890";
  for (const name of ["type_text", "select_text"]) {
    for (const denied of [false, true]) {
      const writes = [];
      const executor = new BackgroundActionExecutor({
        registry: new AppSnapshotRegistry(),
        axBridge: { enabled: false },
        focusPolicyGuard: { planKey: () => ["sky_key"] },
        actionPeer: { async callTool(tool, args) {
          writes.push([tool, args.text]);
          return { isError: denied, fatal: denied, content: [] };
        } },
      });
      const { actionEvent, result } = await executor.dispatch({
        name, app: "com.example.Fixture", cleanArgs: { text },
      });
      assert.deepEqual(writes, [[name, text]]);
      assert.equal(result.isError, denied);
      assert.equal(JSON.stringify(actionEvent).includes("PLACEHOLDER"), false);
      assert.equal(actionEvent.label, (name === "type_text" ? "输入" : "选中文本") + "（" + text.length + " 字符）");
    }
  }
});

test("R2-009: takeover during an ordinary post-read never rewrites or replays the delivered action", async () => {
  const app = "com.example.Receipt";
  const target = { bundleId: app, pid: process.pid, processToken: `${process.pid}:1.000001`, windowId: 101 };
  const calls = [];
  const peer = {
    async callTool(name) {
      calls.push(name);
      if (name === "get_app_state") throw Object.assign(new Error("read paused"), { code: "PAUSED", deliveryState: "not_sent" });
      assert.equal(name, "press_key");
      return { isError: false, content: [{ type: "text", text: "ok" }] };
    },
  };
  // No .start(), socket, helper or external process.
  const broker = new ComputerUseBrokerServer({
    socketPath: path.join(tmpdir(), "receipt-unused.sock"), infoPath: null,
    actionPeer: peer, streamPeer: peer, axBridge: null, desktopHelperClient: null, launchHelperOnStart: false,
    processIdentityFn: async () => ({ ...target, alive: true }),
    runningAppIdentityFn: async () => ({ ...target, alive: true }),
    focusController: { getFrontmostApp: async () => null, sweepDelaysMs: [] },
    permissionsFn: async () => ({ accessibility: true, screenRecording: true }),
  });
  broker.state.permissions.accessibility = true;
  broker.actionExecutor.postActionDelayMs = 0;
  broker.registry.recordMeta(app, target, { fromActionPeer: true, includeAx: true, includeScreenshot: false, processToken: target.processToken });
  const result = await broker.executeToolCall("press_key", { app, key: "space", key_method: "sky_key" });
  assert.deepEqual(calls, ["press_key", "get_app_state"]);
  const r = result.structuredContent;
  validateActionReceipt(r);
  assert.equal(r.dispatch, "sent");
  assert.equal(r.effect, "unconfirmed");
  assert.equal(r.route, "press_key:sky_key");
  assert.deepEqual(r.target, target);
  assert.equal(r.safeToRetry, false);
  assert.equal(result.deliveryState, "sent");
  assert.match(r.hint, /勿重发/);
});

test("R2-009: a returned cancellation is terminal for readback; no retries or inferred delivery change", async () => {
  const executor = new BackgroundActionExecutor({ postActionDelayMs: 0 });
  const target = { bundleId: "com.example.Receipt", pid: 701, processToken: "701:1.000001", windowId: 42 };
  for (const failure of [{ reason: "CANCELLED" }, { structuredContent: { code: "PAUSED" } }]) {
    let observed = 0;
    let cleaned = 0;
    const out = await executor.verifyAndFormatReadBack({
      name: "click", cleanArgs: { x: 10, y: 20 },
      result: { isError: false, content: [{ type: "text", text: "ok" }] },
      actionRouteKey: "click:window_post", requestedRoute: "click:sky_click", dispatchTarget: target,
      readBackStateFn: async () => { observed++; return { isError: true, deliveryState: "not_sent", ...failure }; },
      checkAppRunningFn: async () => assert.fail("do not retry an interrupted observation"),
      onAfterReadBackFn: () => { cleaned++; },
    });
    assert.equal(observed, 1);
    assert.equal(cleaned, 1);
    assert.equal(out.structuredContent.dispatch, "sent");
    assert.equal(out.structuredContent.effect, "unconfirmed");
    assert.deepEqual(out.structuredContent.target, target);
    assert.equal(out.structuredContent.route, "click:window_post");
    assert.equal(out.structuredContent.requestedRoute, "click:sky_click");
    assert.equal(out.structuredContent.code, failure.reason || failure.structuredContent.code);
    assert.equal(out.structuredContent.safeToRetry, false);
  }
});
