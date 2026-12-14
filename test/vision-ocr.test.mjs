import assert from "node:assert/strict";
import test from "node:test";
import { ComputerUseBrokerServer } from "../src/broker-sidecar.mjs";
import { isStrictlyReadOnlyToolCall } from "../src/constants.mjs";
import { DesktopHelperClient } from "../src/desktop-helper-client.mjs";
import { getStaticFallbackTools } from "../src/mcp-server.mjs";
import { getReplToolDefinitions } from "../src/repl-schema.mjs";
import { TakeoverController } from "../src/takeover-controller.mjs";
import { requestOcr } from "../src/vision-ocr.mjs";

const app = "com.example.Ocr";
const pid = 6123;
const processToken = "6123:1730000000.012345";
const windowId = 105;
const target = { pid, processToken, windowId };
const boundsPt = { x: -200, y: 400, width: 800, height: 600 };
const windowPt = { x: 4, y: 8, w: 80, h: 20, centerX: 44, centerY: 18 };
const screenPt = { ...windowPt, x: -196, y: 408, centerX: -156, centerY: 418 };
const matches = [{ text: "private OCR", confidence: 0.98, windowPt, screenPt }];
const globalPrompt = { status: "complete", entries: [{ pid: 1234, windowId: 22, kind: "tcc", boundsPt }] };

// No start(), real peers, IPC, screen, permissions, live PID or ScriptRunner.
function fixture(t) {
  const forbidden = () => { throw new Error("unexpected native call"); };
  const peer = {
    agentInstanceId: "mock-only", close() {},
    async listTools() { return { tools: [{ name: "ocr_window", description: "obsolete" }, { name: "query" }] }; },
    callTool: forbidden,
  };
  const f = {
    calls: [],
    identity: { pid, alive: true, processToken, bundleId: app },
    windows: [{ ...target, bundleId: app, onScreen: true, layer: 0, boundsPt }],
    caps: { screenRecordingPreflight: true, sessionLocked: false, secureInputActive: false, securityPromptVersion: 1 },
    prompt: { status: "complete", entries: [] },
    reply: { ...target, boundsPt, matches },
  };
  let seq = 0;
  f.helper = {
    available: true, connectionGeneration: 1,
    getDiagnostics() { return { available: this.available, capabilities: { ...f.caps } }; },
    async probeOcrSafety() { return { capabilities: { ...f.caps }, securityPromptState: { seq: ++seq, ...f.prompt } }; },
    async listWindows(id) { assert.equal(id, pid); return f.windows; },
    async getFocusedWindow() { return f.focused ? { wid: f.focused } : null; },
    async ocrWindow(options) {
      f.calls.push(options);
      f.onOcr?.();
      return f.reply;
    },
  };
  f.broker = new ComputerUseBrokerServer({
    actionPeer: peer, streamPeer: peer, axBridge: null, desktopHelperClient: f.helper,
    infoPath: null, socketPath: "unused-ocr-test.sock", launchHelperOnStart: false,
    takeoverController: new TakeoverController(),
    runningAppIdentityFn: async (name, options) => {
      assert.equal(name, app);
      assert.equal(options.requireUnique, true);
      return f.identity;
    },
    processIdentityFn: async () => f.identity,
    focusController: { getFrontmostApp: forbidden, restoreFrontmostApp: forbidden },
    rendererAccessibilityFn: forbidden, mainWindowFallbackFn: forbidden, permissionsFn: forbidden,
  });
  t.after(() => f.broker.close());
  f.read = (args = {}, options = {}) => f.broker.executeToolCall("ocr_window", { app, ...args }, options);
  return f;
}

test("OCR is a single read-only MCP and standalone REPL tool, preserving existing tools", async t => {
  const { broker } = fixture(t);
  const mcp = getStaticFallbackTools().find(x => x.name === "ocr_window");
  assert.equal(mcp?.annotations?.readOnlyHint, true);
  assert.deepEqual(mcp.inputSchema.required, ["app"]);
  assert.equal(mcp.inputSchema.additionalProperties, false);
  assert.equal(mcp.inputSchema.properties.limit.maximum, 200);
  assert.equal(mcp.inputSchema.properties.min_confidence.default, 0.3);
  assert.equal(isStrictlyReadOnlyToolCall("ocr_window", { app }), true);
  const dynamic = (await broker.getToolsList()).tools;
  assert.deepEqual(dynamic.filter(x => x.name === "ocr_window"), [mcp]);
  assert.ok(dynamic.some(x => x.name === "query"));
  const repl = getReplToolDefinitions();
  assert.deepEqual(repl.map(x => x.name), ["js", "js_reset", "ocr"]);
  assert.deepEqual(repl.find(x => x.name === "ocr"), { ...mcp, name: "ocr" });
  assert.deepEqual(broker.replManager.getToolDefinitions().tools, repl);
});

test("paused OCR returns JSON only to the caller, without a preview, AX wake or snapshot", async t => {
  const f = fixture(t);
  await f.broker.takeoverController.requestPause({ reason: "user" });
  assert.equal(f.broker.takeoverController.paused, true);
  const before = structuredClone(f.broker.state);
  const region = { x: 0, y: 0, w: 100, h: 100 };
  const result = await f.read({
    text: "private query", exact: true, region, window_id: windowId, recognition_level: "fast",
    languages: ["en-US"], min_confidence: 0.9, limit: 4,
  }, { previewScope: "scope-A" });
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.content[0].text), f.reply);
  assert.deepEqual(f.calls, [{
    ...target, query: "private query", exact: true, regionPt: region, recognitionLevel: "fast",
    languages: ["en-US"], minConfidence: 0.9, limit: 4,
  }]);
  assert.deepEqual(await f.broker.replManager.ocr({ app }), result);
  assert.deepEqual(f.calls[1], target);
  assert.deepEqual(f.broker.state, before);
  assert.equal(f.broker.registry.getMeta(app), null);
  assert.equal(f.broker.takeoverController.activeTarget, null);
});

test("OCR frontends use state/ocr and fail closed without replaying on an older Broker", async t => {
  const f = fixture(t);
  const requests = [];
  const client = {
    async request(method, params, options) {
      requests.push([method, params.source]);
      if (params.source === "ai-repl") return f.broker.replManager.ocr(params.arguments, options);
      throw Object.assign(new Error("private data"), { rpcCode: -32601 });
    },
  };
  const args = { app };
  const legacy = await requestOcr(client, args);
  assert.equal(legacy.code, "LEGACY_BROKER");
  assert.doesNotMatch(JSON.stringify(legacy), /private/);
  const repl = await requestOcr(client, args, { source: "ai-repl" });
  assert.deepEqual(JSON.parse(repl.content[0].text), f.reply);
  assert.deepEqual(requests, [["state/ocr", "ai"], ["state/ocr", "ai-repl"]]);
  f.reply.matches = [{ ...matches[0], text: "x".repeat(256 * 1024) }];
  assert.equal((await f.broker.replManager.ocr(args)).code, "OCR_RESULT_TOO_LARGE");
  assert.equal((await f.read()).code, "OCR_RESULT_TOO_LARGE");
});

test("OCR emits only documented fields and rejects malformed geometry or confidence", async t => {
  const f = fixture(t);
  f.reply.image = "image payload";
  f.reply.matches = [{ ...matches[0], raw: "private diagnostic", windowPt: { ...windowPt, extra: 9 } }];
  const result = await f.read();
  assert.deepEqual(JSON.parse(result.content[0].text), { ...target, boundsPt, matches });
  for (const invalid of [
    { text: 42 }, { confidence: -1 }, { confidence: Infinity }, { windowPt: null },
    { windowPt: { ...windowPt, w: 0 } }, { screenPt: { ...screenPt, centerY: NaN } },
  ]) {
    f.reply.matches = [{ ...matches[0], ...invalid }];
    assert.equal((await f.read()).code, "OCR_FAILED");
  }
  f.reply.matches = [];
  assert.deepEqual(JSON.parse((await f.read()).content[0].text).matches, []);
});

test("OCR rejects malformed scopes/options before calling the helper", async t => {
  const f = fixture(t);
  for (const args of [
    { app: " " }, { window_id: 0 }, { text: 1 }, { exact: "true" }, { limit: 201 },
    { min_confidence: NaN }, { min_confidence: -1 }, { languages: [] }, { languages: ["zh-Hans", "zh-hans"] },
    { recognition_level: "best" }, { region: { x: 0, y: 2, w: 0, h: 3 } },
    { region: { x: 0, y: 2, w: 1, h: 3, extra: 5 } }, { allow_launch: true },
    { allow_renderer_wake: true }, { processToken }, { snapshot_id: "s1" },
  ]) assert.equal((await f.read(args)).code, "INVALID_ARGS", JSON.stringify(args));
  assert.equal(f.calls.length, 0);
});

test("OCR refuses a stopped, ambiguous, mismatched or restarted target and requires a proven window", async t => {
  const f = fixture(t);
  const valid = f.identity;
  for (const identity of [null, { ...valid, alive: false }, { ...valid, ambiguous: true },
    { ...valid, processToken: null }, { ...valid, bundleId: "com.example.Other" }]) {
    f.identity = identity;
    assert.equal((await f.read()).isError, true);
  }
  f.identity = valid;
  assert.equal((await f.read({ window_id: 106 })).isError, true);
  const first = f.windows[0];
  for (const token of [null, "6123:1730000001.000001"]) {
    f.windows = [{ ...first, processToken: token }];
    assert.equal((await f.read()).isError, true);
  }
  f.windows = [first, { ...first, windowId: 106 }];
  assert.equal((await f.read()).isError, true);
  assert.equal(f.calls.length, 0);
  f.focused = 105;
  assert.equal((await f.read()).isError, false);
  f.reply = { ...f.reply, processToken: null };
  assert.equal((await f.read()).isError, true);
  f.reply = { ...f.reply, processToken, windowId: 106 };
  assert.equal((await f.read()).isError, true);
  f.reply = { ...f.reply, windowId };
  f.onOcr = () => { f.identity = { ...valid, processToken: "6123:1730000002.000001" }; };
  const changed = await f.read();
  assert.equal(changed.isError, true);
  assert.doesNotMatch(JSON.stringify(changed), /private OCR/);
});

test("OCR fails closed on lock, secure input, missing permission, global prompt or inconclusive probe", async t => {
  const f = fixture(t);
  const caps = f.caps;
  for (const changes of [
    { sessionLocked: true }, { secureInputActive: true }, { secureInputActive: undefined },
    { screenRecordingPreflight: false },
  ]) {
    f.caps = { ...caps, ...changes };
    assert.equal((await f.read()).isError, true);
  }
  f.caps = caps;
  f.prompt = { status: "unknown", reason: "inventory_unavailable", entries: [] };
  assert.equal((await f.read()).isError, true);
  f.prompt = globalPrompt;
  assert.equal((await f.read()).isError, true);
  assert.equal(f.calls.length, 0);
});

test("OCR rechecks safety and connection at release; cancelled reads never return text", async t => {
  const f = fixture(t);
  const controller = new AbortController();
  for (const change of [
    () => controller.abort(),
    () => { f.helper.connectionGeneration++; },
    () => { f.caps.secureInputActive = true; },
    () => { f.prompt = globalPrompt; },
  ]) {
    f.onOcr = change;
    const result = await f.read({}, controller.signal.aborted ? {} : { signal: controller.signal });
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private OCR/);
    f.caps.secureInputActive = false;
    f.helper.connectionGeneration = 1;
  }
  assert.equal(f.calls.length, 4);
});

test("OCR failures do not fall back or leak queries; helper RPC is bounded", async t => {
  const f = fixture(t);
  f.helper.available = false;
  assert.equal((await f.read()).code, "HELPER_UNAVAILABLE");
  assert.equal(f.calls.length, 0);
  f.helper.available = true;
  f.onOcr = () => { throw new Error("private query echoed by a broken helper"); };
  const result = await f.read({ text: "private query" });
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /private/);

  const client = new DesktopHelperClient({ autoRestart: false });
  assert.equal(await client.ocrWindow(target), null);
  Object.defineProperty(client, "available", { value: true });
  client.request = async (op, params) => {
    assert.equal(op, "probe");
    assert.deepEqual(params, { ocrSafety: true });
    return {};
  };
  assert.deepEqual(await client.probeOcrSafety(), {});
  client.request = async (op, params, timeout) => {
    assert.equal(op, "ocrWindow");
    assert.deepEqual(params, target);
    assert.ok(timeout > 0 && timeout <= 15_000);
    return f.reply;
  };
  assert.deepEqual(await client.ocrWindow(target), f.reply);
});

test("R2-002: OCR neither borrows nor rebinds another connection's screenshot proof", async t => {
  const { broker, read } = fixture(t);
  const owner = {}, reader = {};
  const meta = broker.registry.recordMeta(app, {
    bundleId: app, pid, windowId: 99, peerInstanceId: "mock-only",
  }, { fromActionPeer: true, actionDims: { width: 800, height: 600 }, processToken });
  Object.assign(broker.state, { pid, activeApp: app, activeSnapshotId: meta.snapshotId, windowId: 99 });
  broker.registry.bindCoordinateFrame(owner, broker.state, meta);
  const proof = session => broker.registry.coordinateFrame(session, broker.state, app, { peerId: "mock-only" });
  const original = proof(owner);
  assert.equal(original.shot.windowId, 99);
  assert.equal((await read({ window_id: windowId }, { coordinateSession: reader })).isError, false);
  assert.equal(proof(reader), null);
  assert.deepEqual(proof(owner), original);
  assert.equal(broker.registry.getMeta(app), meta);
  assert.equal(broker.state.activeSnapshotId, meta.snapshotId);
});
