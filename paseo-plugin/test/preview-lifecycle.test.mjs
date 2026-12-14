import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const ts = require(path.join(PLUGIN_ROOT, "node_modules", "typescript"));

function loadTsModule(relPath, mocks = {}) {
  const cache = new Map();

  function resolveLocal(fromFile, spec) {
    const base = path.resolve(path.dirname(fromFile), spec);
    for (const candidate of [`${base}.ts`, `${base}.tsx`, base]) {
      try {
        readFileSync(candidate, "utf8");
        return candidate;
      } catch {}
    }
    throw new Error(`Cannot resolve ${spec} from ${fromFile}`);
  }

  function loadFile(absPath) {
    if (cache.has(absPath)) return cache.get(absPath).exports;
    const src = readFileSync(absPath, "utf8");
    const { outputText } = ts.transpileModule(src, {
      fileName: absPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    const mod = { exports: {} };
    cache.set(absPath, mod);
    const localRequire = (spec) => {
      if (Object.prototype.hasOwnProperty.call(mocks, spec)) {
        return mocks[spec];
      }
      if (spec.startsWith(".")) {
        return loadFile(resolveLocal(absPath, spec));
      }
      return require(spec);
    };
    const fn = new Function("exports", "require", "module", "__filename", "__dirname", outputText);
    fn(mod.exports, localRequire, mod, absPath, path.dirname(absPath));
    return mod.exports;
  }

  return loadFile(path.join(PLUGIN_ROOT, relPath));
}

test("server/broker.ts enforces scoped preview fail-closed checks and prevents duplicate broker spawn", async () => {
  const fetchCalls = [];
  const spawnCalls = [];
  const fakeSockListeners = new Map();
  let rpcResponder = () => ({ webPort: 61111, uiToken: "tok-1", previewScope: "paseo:a1" });
  let stateResponder = () => ({ scopeId: "paseo:a1", activeApp: "com.apple.finder", windowTitle: "Win" });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    if (String(url).includes("/api/state")) {
      return {
        ok: true,
        async json() {
          return stateResponder(String(url));
        },
      };
    }
    if (String(url).includes("/api/permissions")) {
      return {
        ok: true,
        async json() {
          return {
            accessibility: true,
            screenRecording: true,
            takeoverMode: "enhanced",
            components: { jxa: { hostAppName: "Paseo.app" }, desktopHelper: { preflight: {} } },
          };
        },
      };
    }
    return { ok: false, async json() { return {}; } };
  };

  try {
    const fakeNet = {
      createConnection() {
        const listeners = new Map();
        const sock = {
          setEncoding() {},
          destroy() {},
          once(ev, cb) {
            listeners.set(ev, cb);
            if (ev === "connect") queueMicrotask(() => cb());
          },
          on(ev, cb) {
            listeners.set(ev, cb);
          },
          write(raw) {
            const req = JSON.parse(raw.trim());
            const result = rpcResponder(req);
            queueMicrotask(() => {
              listeners.get("data")?.(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
            });
          },
        };
        return sock;
      },
    };
    const brokerMod = loadTsModule("server/broker.ts", {
      "node:net": fakeNet,
      "node:child_process": {
        spawn(bin, args) {
          spawnCalls.push({ bin, args });
          return { on() {}, unref() {} };
        },
      },
      "@getpaseo/plugin/server": { execCommand: async () => ({ stdout: "", stderr: "" }) },
    });

    assert.equal(brokerMod.buildLiveViewUrl(61111, "tok", null), null);
    assert.equal(brokerMod.buildLiveViewUrl(61111, "tok", ""), null);
    assert.equal(brokerMod.buildLiveViewUrl(61111, "tok", "default"), null);
    assert.equal(brokerMod.buildLiveViewUrl(61111, "tok", "bad/scope"), null);
    assert.equal(
      brokerMod.buildLiveViewUrl(61111, "tok", "paseo:a1"),
      "http://127.0.0.1:61111/?token=tok&scope=paseo%3Aa1",
    );

    // 1. Missing/invalid agentId -> never calls /api/state, returns liveViewUrl: null & explicit error
    fetchCalls.length = 0;
    const missingSnap = await brokerMod.getBrokerStatusSnapshot({ agentId: "" });
    assert.equal(missingSnap.liveViewUrl, null);
    assert.equal(missingSnap.activeApp, null);
    assert.ok(missingSnap.error);
    assert.equal(fetchCalls.some((u) => u.includes("/api/state")), false);

    // 2. Mismatched previewScope from sidecar/info -> never calls /api/state, liveViewUrl: null
    fetchCalls.length = 0;
    rpcResponder = () => ({ webPort: 61111, uiToken: "tok-1", previewScope: "paseo:other" });
    const mismatchInfoSnap = await brokerMod.getBrokerStatusSnapshot({ agentId: "a1" });
    assert.equal(mismatchInfoSnap.brokerRunning, true);
    assert.equal(mismatchInfoSnap.liveViewUrl, null);
    assert.match(mismatchInfoSnap.error, /mismatch/i);
    assert.equal(fetchCalls.some((u) => u.includes("/api/state")), false);

    // 3. Legacy broker omitting previewScope or returning mismatched scopeId -> fail closed
    rpcResponder = () => ({ webPort: 61111, uiToken: "tok-1" });
    const legacySnap = await brokerMod.getBrokerStatusSnapshot({ agentId: "a1" });
    assert.equal(legacySnap.liveViewUrl, null);
    assert.match(legacySnap.error, /scoped preview/i);

    rpcResponder = () => ({ webPort: 61111, uiToken: "tok-1", previewScope: "paseo:a1" });
    stateResponder = () => ({ scopeId: "paseo:wrong", activeApp: "com.evil.leak" });
    const mismatchStateSnap = await brokerMod.getBrokerStatusSnapshot({ agentId: "a1" });
    assert.equal(mismatchStateSnap.liveViewUrl, null);
    assert.equal(mismatchStateSnap.activeApp, null);
    assert.match(mismatchStateSnap.error, /scopeId mismatch/i);

    // 4. startBrokerIfNeeded when broker IS running with invalid scope -> refuses without spawning a 2nd broker
    const startInvalid = await brokerMod.startBrokerIfNeeded({ agentId: "a1" });
    assert.equal(startInvalid.ok, false);
    assert.equal(startInvalid.liveViewUrl, null);
    assert.equal(spawnCalls.length, 0);

    const startMissingAgent = await brokerMod.startBrokerIfNeeded({ agentId: "bad/id" });
    assert.equal(startMissingAgent.ok, false);
    assert.equal(spawnCalls.length, 0);

    // 5. Valid scope matching both sidecar/info and /api/state succeeds
    stateResponder = () => ({
      scopeId: "paseo:a1",
      activeApp: "com.apple.TextEdit",
      windowTitle: "Doc.txt",
    });
    const okSnap = await brokerMod.getBrokerStatusSnapshot({ agentId: "a1" });
    assert.equal(okSnap.error, null);
    assert.equal(okSnap.liveViewUrl, "http://127.0.0.1:61111/?token=tok-1&scope=paseo%3Aa1");
    assert.equal(okSnap.activeApp, "com.apple.TextEdit");
  } finally {
    globalThis.fetch = originalFetch;
    fakeSockListeners.clear();
  }
});

test("toggleBrokerPause requires a timely, explicit acknowledgement and never replays writes", async (t) => {
  const info = { webPort: 61111, uiToken: "test-only-token" };
  const { toggleBrokerPause } = loadTsModule("server/broker.ts", {
    "@getpaseo/plugin/server": {},
    "node:child_process": {},
    "node:net": {
      createConnection() {
        const socket = new EventEmitter();
        socket.setEncoding = socket.destroy = () => {};
        socket.write = (raw) => {
          const { id, method } = JSON.parse(raw);
          assert.equal(method, "sidecar/info");
          socket.emit("data", JSON.stringify({ jsonrpc: "2.0", id, result: info }) + "\n");
        };
        queueMicrotask(() => socket.emit("connect"));
        return socket;
      },
    },
  });

  function mockHttp(t, ...responses) {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      calls.push({ path: new URL(url).pathname, method: init.method ?? "GET", ...init });
      return responses.shift();
    });
    return calls;
  }

  for (const [label, body, requested, observed] of [
    ["non-JSON", "not JSON", false, true],
    ["missing paused", "{}", false, false],
    ["string paused", '{"paused":"false"}', true, false],
    ["opposite paused", '{"paused":true}', false, false],
  ]) {
    await t.test(label, async (t) => {
      const calls = mockHttp(t, new Response(body), Response.json({ paused: observed }));
      const result = await toggleBrokerPause(requested, 7);
      assert.equal(result.ok, false);
      assert.equal(result.paused, observed);
      assert.match(result.message, /not confirmed|unconfirmed|unknown/i);
      assert.deepEqual(calls.map(({ method, path }) => [method, path]), [
        ["POST", "/api/settings"],
        ["GET", "/api/state"],
      ]);
      assert.equal(calls[1].body, undefined);
      for (const call of calls) assert.equal(call.headers["X-Sidecar-Token"], info.uiToken);
    });
  }

  await t.test("stalled write and status bodies both time out even if json ignores abort", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stalled = { ok: true, status: 200, json: () => new Promise(() => {}) };
    const calls = mockHttp(t, stalled, stalled);
    const pending = toggleBrokerPause(false, 7);
    for (let i = 0; i < 2; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls.length, i + 1);
      t.mock.timers.tick(2499);
      assert.equal(calls[i].signal.aborted, false);
      t.mock.timers.tick(1);
      assert.equal(calls[i].signal.aborted, true);
    }
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(typeof result.paused, "boolean");
    assert.match(result.message, /unknown/i);
    assert.deepEqual(calls.map((call) => call.method), ["POST", "GET"]);
  });

  await t.test("JSON finishing past the deadline before the timer runs cannot confirm success", async (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const late = { ok: true, status: 200, async json() { now += 2501; return { paused: true }; } };
    const calls = mockHttp(t, late, Response.json({ paused: false }));
    const result = await toggleBrokerPause(true);
    assert.equal(result.ok, false);
    assert.equal(result.paused, false);
    assert.deepEqual(calls.map((call) => call.method), ["POST", "GET"]);
  });

  await t.test("matching pause and resume keep the epoch contract without a recheck", async (t) => {
    const calls = mockHttp(t, Response.json({ paused: true }), Response.json({ paused: false }));
    const pause = await toggleBrokerPause(true, 6);
    const resume = await toggleBrokerPause(false, 7);
    assert.deepEqual([pause.ok, pause.paused, resume.ok, resume.paused], [true, true, true, false]);
    assert.deepEqual(calls.map((call) => JSON.parse(call.body)), [
      { paused: true },
      { paused: false, expectedPauseEpoch: 7 },
    ]);
  });

  await t.test("stale epoch rejection is not retried or turned into a successful resume", async (t) => {
    const conflict = Response.json({ error: "stale epoch", state: { paused: true } }, { status: 409 });
    const calls = mockHttp(t, conflict);
    const result = await toggleBrokerPause(false, 6);
    assert.deepEqual(result, { ok: false, paused: true, message: "stale epoch" });
    assert.equal(calls.length, 1);
  });
});

test("index.server.ts injects AGY_CUA_PREVIEW_SCOPE only for valid agentId", async () => {
  let registeredHook = null;
  const serverMod = loadTsModule("index.server.ts", {
    "@getpaseo/plugin/server": { execCommand: async () => ({ stdout: "", stderr: "" }) },
  });
  const runtimeDir = path.resolve(PLUGIN_ROOT, "..");
  const mockServer = {
    registerSettings() {
      return {
        async read() {
          return {
            status: "ready",
            values: {
              autoInjectMcp: true,
              enableJsRepl: true,
              enabledProviders: "codex",
              mcpServerPrefix: "bg-cua",
              runtimeDir,
            },
          };
        },
      };
    },
    handle() {},
    addHook(name, fn) {
      if (name === "agent.open.before") registeredHook = fn;
      return () => {};
    },
  };
  serverMod.default(mockServer);
  assert.ok(registeredHook);

  const validReq = {
    purpose: "interactive",
    background: false,
    provider: "codex",
    agentId: "agent-99",
    mcpServers: {},
    appendSystemPrompt: [],
  };
  const outValid = await registeredHook({ request: validReq });
  assert.equal(outValid.mcpServers["bg-cua"].env.AGY_CUA_PREVIEW_SCOPE, "paseo:agent-99");
  assert.equal(outValid.mcpServers["bg-cua-js"].env.AGY_CUA_PREVIEW_SCOPE, "paseo:agent-99");

  const invalidOut = await registeredHook({
    request: { ...validReq, agentId: "bad/agent" },
  });
  assert.equal("AGY_CUA_PREVIEW_SCOPE" in invalidOut.mcpServers["bg-cua"].env, false);

  const missingOut = await registeredHook({
    request: { ...validReq, agentId: undefined },
  });
  assert.equal("AGY_CUA_PREVIEW_SCOPE" in missingOut.mcpServers["bg-cua"].env, false);
});

test("client/web.ts validates postMessage origin/source/generation, avoids 4s remounts, handles soft timeouts & late recovery, and cleans up", async () => {
  const windowListeners = new Set();
  const createdIframes = [];

  function makeParent() {
    const children = [];
    return {
      children,
      appendChild(el) {
        children.push(el);
      },
    };
  }

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, "iframe");
      const listeners = new Map();
      const el = {
        src: "",
        title: "",
        contentWindow: { id: createdIframes.length + 1 },
        style: {},
        attrs: {},
        removed: false,
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        removeAttribute(k) {
          delete this.attrs[k];
        },
        addEventListener(type, fn) {
          listeners.set(type, fn);
        },
        removeEventListener(type, fn) {
          if (listeners.get(type) === fn) listeners.delete(type);
        },
        dispatch(type) {
          listeners.get(type)?.();
        },
        remove() {
          this.removed = true;
        },
        listenerCount() {
          return listeners.size;
        },
      };
      createdIframes.push(el);
      return el;
    },
  };
  globalThis.window = {
    addEventListener(type, fn) {
      if (type === "message") windowListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "message") windowListeners.delete(fn);
    },
  };
  const dispatchWindowMessage = (ev) => {
    for (const fn of Array.from(windowListeners)) {
      fn(ev);
    }
  };

  try {
    const webMod = loadTsModule("client/web.ts", {
      "react-native": { Platform: { OS: "web" } },
    });

    const hardErrors = [];
    const parent = makeParent();
    const validUrl = "http://127.0.0.1:61234/?token=tok1&scope=paseo%3Aa1";

    // 1. Cross-session or missing scope URL rejected before mounting
    assert.equal(
      webMod.mountLivePreviewIframe(parent, validUrl, "#000", "paseo:a2", {
        onError: (m) => hardErrors.push(m),
      }),
      null,
    );
    assert.equal(
      webMod.mountLivePreviewIframe(
        parent,
        "http://127.0.0.1:61234/?token=tok1",
        "#000",
        "paseo:a1",
        { onError: (m) => hardErrors.push(m) },
      ),
      null,
    );
    assert.equal(hardErrors.length, 2);
    assert.equal(createdIframes.length, 0);

    // 2. Mount valid URL with fast test timeouts; verify 4s same-URL poll does NOT remount
    const diags = [];
    const handle = webMod.mountLivePreviewIframe(parent, validUrl, "#111", "paseo:a1", {
      onError: (m) => hardErrors.push(m),
      onDiagnostic: (d) => diags.push(d),
      timeoutsMs: { readyMs: 40, stateMs: 40, frameMs: 40 },
    });
    assert.ok(handle);
    assert.equal("setUrl" in handle, false);
    assert.equal(webMod.isValidLiveViewUrl, undefined);
    assert.equal(createdIframes.length, 1);
    const firstIframe = createdIframes[0];
    assert.equal(firstIframe.attrs.sandbox, "allow-scripts allow-same-origin");
    assert.equal(firstIframe.attrs.referrerpolicy, "no-referrer");

    handle.setBackground("#222");
    assert.equal(createdIframes.length, 1, "setBackground must not recreate iframe");

    // 3. Ready timeout triggers non-destructive diagnostic (iframe stays mounted), then late ready clears it
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(diags.at(-1)?.kind, "ready_timeout");
    assert.equal(firstIframe.removed, false, "Soft timeout must NOT unmount live iframe");

    // Forged origin & forged source are ignored
    dispatchWindowMessage({
      origin: "http://evil.example",
      source: firstIframe.contentWindow,
      data: { type: "cua:preview-status", phase: "ready", hidden: false },
    });
    dispatchWindowMessage({
      origin: "http://127.0.0.1:61234",
      source: { fake: true },
      data: { type: "cua:preview-status", phase: "ready", hidden: false },
    });
    assert.equal(diags.at(-1)?.kind, "ready_timeout");

    // Authentic late ready clears diagnostic and waits for state
    dispatchWindowMessage({
      origin: "http://127.0.0.1:61234",
      source: firstIframe.contentWindow,
      data: { type: "cua:preview-status", phase: "ready", hidden: false },
    });
    assert.equal(diags.at(-1), null);

    // Standby (!hasTarget), paused, and hidden states do NOT false-alarm frame_timeout
    dispatchWindowMessage({
      origin: "http://127.0.0.1:61234",
      source: firstIframe.contentWindow,
      data: {
        type: "cua:preview-status",
        phase: "state",
        hasTarget: false,
        paused: false,
        streamPaused: false,
        hidden: false,
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(diags.at(-1), null, "Standby without target must not trigger frame timeout");

    // Active unpaused visible target -> triggers frame_timeout after 40ms, then late frame auto-clears!
    dispatchWindowMessage({
      origin: "http://127.0.0.1:61234",
      source: firstIframe.contentWindow,
      data: {
        type: "cua:preview-status",
        phase: "state",
        hasTarget: true,
        paused: false,
        streamPaused: false,
        hidden: false,
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(diags.at(-1)?.kind, "frame_timeout");
    assert.equal(firstIframe.removed, false);

    dispatchWindowMessage({
      origin: "http://127.0.0.1:61234",
      source: firstIframe.contentWindow,
      data: { type: "cua:preview-status", phase: "frame", transport: "jpeg" },
    });
    assert.equal(diags.at(-1), null);

    // Target A -> Target B transition resets frameReceived and ignores stale Target A frames
    dispatchWindowMessage({
      origin: "http://127.0.0.1:61234",
      source: firstIframe.contentWindow,
      data: {
        type: "cua:preview-status",
        phase: "state",
        hasTarget: true,
        paused: false,
        streamPaused: false,
        hidden: false,
        targetGeneration: 1,
      },
    });
    dispatchWindowMessage({
      origin: "http://127.0.0.1:61234",
      source: firstIframe.contentWindow,
      data: { type: "cua:preview-status", phase: "frame", transport: "h264", targetGeneration: 1 },
    });
    assert.equal(diags.at(-1), null);

    // Switch to Target B (targetGeneration=2) and send stale Target A frame (targetGeneration=1)
    dispatchWindowMessage({
      origin: "http://127.0.0.1:61234",
      source: firstIframe.contentWindow,
      data: {
        type: "cua:preview-status",
        phase: "state",
        hasTarget: true,
        paused: false,
        streamPaused: false,
        hidden: false,
        targetGeneration: 2,
      },
    });
    dispatchWindowMessage({
      origin: "http://127.0.0.1:61234",
      source: firstIframe.contentWindow,
      data: { type: "cua:preview-status", phase: "frame", transport: "h264", targetGeneration: 1 },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(diags.at(-1)?.kind, "frame_timeout");
    assert.equal(firstIframe.removed, false);

    // Authentic Target B frame clears the diagnostic
    dispatchWindowMessage({
      origin: "http://127.0.0.1:61234",
      source: firstIframe.contentWindow,
      data: { type: "cua:preview-status", phase: "frame", transport: "h264", targetGeneration: 2 },
    });
    assert.equal(diags.at(-1), null);

    // 4. URL change unmounts/remounts iframe and ignores stale messages from previous iframe.contentWindow
    const nextUrl = "http://127.0.0.1:61235/?token=tok2&scope=paseo%3Aa1";
    handle.destroy();
    assert.equal(firstIframe.removed, true);
    const handle2 = webMod.mountLivePreviewIframe(parent, nextUrl, "#111", "paseo:a1", {
      onError: (m) => hardErrors.push(m),
      onDiagnostic: (d) => diags.push(d),
      timeoutsMs: { readyMs: 40, stateMs: 40, frameMs: 40 },
    });
    assert.ok(handle2);
    assert.equal(createdIframes.length, 2);
    const secondIframe = createdIframes[1];

    // Send late message from firstIframe.contentWindow -> MUST be discarded!
    dispatchWindowMessage({
      origin: "http://127.0.0.1:61234",
      source: firstIframe.contentWindow,
      data: { type: "cua:preview-status", phase: "frame" },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(diags.at(-1)?.kind, "ready_timeout");

    // 5. destroy() removes all listeners and stops timers cleanly
    handle2.destroy();
    const countAfterDestroy = diags.length;
    assert.equal(secondIframe.removed, true);
    assert.equal(secondIframe.listenerCount(), 0);
    assert.equal(windowListeners.size, 0);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(diags.length, countAfterDestroy);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test("P1-3 Paseo drift detection: compares runtimeDir/fingerprint without child processes, validates contracts, and renders 1-line drift notice only on anomaly", async (t) => {
  const work = mkdtempSync(path.join(tmpdir(), "paseo-p13-"));
  const fakeHome = path.join(work, "home");
  const rtDir = path.join(work, "runtime");
  const linkRtDir = path.join(work, "runtime-link");
  const otherDir = path.join(work, "other-runtime");
  const installedDir = path.join(fakeHome, ".gemini", "codex-style-computer-use");
  const coreFiles = [
    "src/broker-sidecar.mjs",
    "src/action-executor.mjs",
    "src/act-executor.mjs",
    "src/state-verifier.mjs",
    "src/action-metrics.mjs",
    "src/constants.mjs",
    "src/sidecar-web-adapter.mjs",
    "src/ui/index.html",
  ];
  const seedRuntime = (dir, version = "1.1.6", marker = "base") => {
    mkdirSync(path.join(dir, "src", "ui"), { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "cua", version }));
    for (const rel of coreFiles) {
      writeFileSync(path.join(dir, rel), `// ${rel} ${marker}\n`);
    }
    writeFileSync(path.join(dir, "src", "mcp-server.mjs"), "// mcp\n");
  };

  seedRuntime(rtDir, "1.1.6", "v1");
  seedRuntime(otherDir, "1.1.6", "other");
  seedRuntime(installedDir, "1.1.6", "drifted-from-repo");
  symlinkSync(rtDir, linkRtDir);

  const secretToken = "paseo-secret-ui-tok-1234";
  const prevHome = process.env.HOME;
  const prevFetch = globalThis.fetch;
  const execCalls = [];
  const spawnCalls = [];
  const readPaths = [];
  let offlineMode = false;
  let rpcMode = "normal";
  let rpcInfoOverride = {};
  const realFs = require("node:fs");

  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/state")) {
      return {
        ok: true,
        async json() {
          return { scopeId: "paseo:a1", activeApp: "com.apple.TextEdit", windowTitle: "Doc" };
        },
      };
    }
    if (String(url).includes("/api/permissions")) {
      return {
        ok: true,
        async json() {
          return {
            accessibility: true,
            screenRecording: true,
            takeoverMode: "enhanced",
            components: { jxa: { hostAppName: "Paseo.app" }, desktopHelper: { preflight: {} } },
          };
        },
      };
    }
    return { ok: false, async json() { return {}; } };
  };

  try {
    process.env.HOME = fakeHome;
    const fakeNet = {
      createConnection() {
        const listeners = new Map();
        return {
          setEncoding() {},
          destroy() {},
          once(ev, cb) {
            listeners.set(ev, cb);
            if (offlineMode) {
              if (ev === "error") {
                const err = new Error("connect ECONNREFUSED");
                err.code = "ECONNREFUSED";
                queueMicrotask(() => cb(err));
              }
              return;
            }
            if (rpcMode === "eacces") {
              if (ev === "error") {
                const err = new Error("permission denied");
                err.code = "EACCES";
                queueMicrotask(() => cb(err));
              }
              return;
            }
            if (rpcMode === "socket_close") {
              if (ev === "close") queueMicrotask(() => cb());
              return;
            }
            if (rpcMode === "timeout") {
              return;
            }
            if (ev === "connect") queueMicrotask(() => cb());
          },
          on(ev, cb) {
            listeners.set(ev, cb);
          },
          write(raw) {
            const req = JSON.parse(raw.trim());
            queueMicrotask(() => {
              if (rpcMode === "unknown_method") {
                listeners.get("data")?.(
                  `${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Unknown broker method: sidecar/info" } })}\n`,
                );
                return;
              }
              listeners.get("data")?.(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    webPort: 61234,
                    uiToken: secretToken,
                    previewScope: "paseo:a1",
                    brokerPid: process.pid,
                    brokerBootId: "boot-paseo",
                    runtimeDir: rtDir,
                    packageVersion: "1.1.6",
                    ...rpcInfoOverride,
                  },
                })}\n`,
              );
            });
          },
        };
      },
    };

    const brokerMod = loadTsModule("server/broker.ts", {
      "node:net": fakeNet,
      "node:fs": {
        ...realFs,
        readFileSync(p, ...rest) {
          readPaths.push(String(p));
          return realFs.readFileSync(p, ...rest);
        },
      },
      "node:child_process": {
        spawn(bin, args) {
          spawnCalls.push({ bin, args });
          return { on() {}, unref() {} };
        },
      },
      "@getpaseo/plugin/server": {
        execCommand: async (cmd, args) => {
          execCalls.push({ cmd, args });
          return { stdout: "", stderr: "" };
        },
      },
    });
    const contractsMod = loadTsModule("shared/contracts.ts", {});
    const expectedFp = brokerMod.computeRuntimeFingerprint(rtDir);
    assert.ok(expectedFp);
    readPaths.length = 0;

    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    // 1. Symlinked configuredRuntimeDir + matching identity -> OK, schema parses, zero child processes
    //    and zero repeated core source reads across consecutive 4s polls
    rpcInfoOverride = { runtimeDir: linkRtDir, runtimeFingerprint: expectedFp };
    const firstOkSnap = await brokerMod.getBrokerStatusSnapshot({
      agentId: "a1",
      configuredRuntimeDir: linkRtDir,
    });
    assert.equal(firstOkSnap.drift.code, "OK");
    assert.equal(firstOkSnap.drift.message, null);
    contractsMod.cuaStatusRpc.output.parse(firstOkSnap);
    const readsAfterFirstPoll = readPaths.length;
    assert.ok(readsAfterFirstPoll > 0, "First poll populates cached expected identity");

    for (let i = 0; i < 4; i += 1) {
      const okSnap = await brokerMod.getBrokerStatusSnapshot({
        agentId: "a1",
        configuredRuntimeDir: linkRtDir,
      });
      assert.equal(okSnap.drift.code, "OK");
      assert.equal(okSnap.drift.message, null);
      contractsMod.cuaStatusRpc.output.parse(okSnap);
    }
    assert.equal(
      readPaths.length,
      readsAfterFirstPoll,
      "Consecutive polls must NOT re-read core source files or recompute SHA-256",
    );
    assert.equal(execCalls.length, 0);
    assert.equal(spawnCalls.length, 0);

    // 2. Runtime dir mismatch -> RUNTIME_DIR_MISMATCH (no uiToken)
    rpcInfoOverride = { runtimeDir: otherDir, runtimeFingerprint: brokerMod.computeRuntimeFingerprint(otherDir) };
    const mismatchSnap = await brokerMod.getBrokerStatusSnapshot({
      agentId: "a1",
      configuredRuntimeDir: rtDir,
    });
    assert.equal(mismatchSnap.drift.code, "RUNTIME_DIR_MISMATCH");
    assert.equal(mismatchSnap.drift.message.includes(secretToken), false);
    contractsMod.cuaStatusRpc.output.parse(mismatchSnap);

    // 3. Stale broker fingerprint vs cached expected identity (or refreshed after runtime dir switch) -> BROKER_RESTART_REQUIRED
    writeFileSync(path.join(rtDir, "src", "constants.mjs"), "// modified on disk\n");
    now += 4_000; // R2-030: an in-place upgrade, no explicit cache clear.
    rpcInfoOverride = { runtimeDir: rtDir, runtimeFingerprint: expectedFp };
    const restartSnap = await brokerMod.getBrokerStatusSnapshot({
      agentId: "a1",
      configuredRuntimeDir: rtDir,
    });
    assert.equal(restartSnap.drift.code, "BROKER_RESTART_REQUIRED");
    contractsMod.cuaStatusRpc.output.parse(restartSnap);

    await t.test("R2-030 external restart recovers; unchanged metadata expires on bounded TTL", async () => {
      const poll = () => brokerMod.getBrokerStatusSnapshot({ agentId: "a1", configuredRuntimeDir: rtDir });
      rpcInfoOverride = {
        runtimeDir: rtDir, brokerBootId: "external-restart",
        runtimeFingerprint: brokerMod.computeRuntimeFingerprint(rtDir),
      };
      const beforeBoot = readPaths.length;
      assert.equal((await poll()).drift.code, "OK");
      assert.ok(readPaths.length > beforeBoot);
      const beforeTtl = readPaths.length;
      now += 4_000;
      assert.equal((await poll()).drift.code, "OK");
      assert.equal(readPaths.length, beforeTtl);
      now += 30_000;
      assert.equal((await poll()).drift.code, "OK");
      assert.ok(readPaths.length > beforeTtl);
      assert.equal(spawnCalls.length, 0);
    });

    // 4. Null fingerprint -> UNKNOWN
    rpcInfoOverride = { runtimeDir: rtDir, runtimeFingerprint: null };
    const unknownSnap = await brokerMod.getBrokerStatusSnapshot({
      agentId: "a1",
      configuredRuntimeDir: rtDir,
    });
    assert.equal(unknownSnap.drift.code, "UNKNOWN");

    // 5. Legacy broker missing fields & -32601 -> LEGACY_BROKER; startBrokerIfNeeded MUST NOT spawn duplicate broker
    rpcInfoOverride = { runtimeDir: undefined, packageVersion: undefined, runtimeFingerprint: undefined };
    const legacyFieldsSnap = await brokerMod.getBrokerStatusSnapshot({
      agentId: "a1",
      configuredRuntimeDir: rtDir,
    });
    assert.equal(legacyFieldsSnap.drift.code, "LEGACY_BROKER");

    rpcMode = "unknown_method";
    const legacyMethodSnap = await brokerMod.getBrokerStatusSnapshot({
      agentId: "a1",
      configuredRuntimeDir: rtDir,
    });
    assert.equal(legacyMethodSnap.drift.code, "LEGACY_BROKER");
    const legacyStartRes = await brokerMod.startBrokerIfNeeded({
      agentId: "a1",
      configuredRuntimeDir: rtDir,
    });
    assert.equal(legacyStartRes.ok, false);
    assert.equal(spawnCalls.length, 0, "Legacy broker (-32601) must never trigger spawning a second broker");

    // 5b. Non-offline probe failures (EACCES, socket close) -> UNKNOWN and MUST NOT spawn duplicate broker
    rpcMode = "eacces";
    const eaccesSnap = await brokerMod.getBrokerStatusSnapshot({
      agentId: "a1",
      configuredRuntimeDir: rtDir,
    });
    assert.equal(eaccesSnap.drift.code, "UNKNOWN");
    const eaccesStartRes = await brokerMod.startBrokerIfNeeded({
      agentId: "a1",
      configuredRuntimeDir: rtDir,
    });
    assert.equal(eaccesStartRes.ok, false);
    assert.equal(spawnCalls.length, 0);

    rpcMode = "socket_close";
    const closedStartRes = await brokerMod.startBrokerIfNeeded({
      agentId: "a1",
      configuredRuntimeDir: rtDir,
    });
    assert.equal(closedStartRes.ok, false);
    assert.equal(spawnCalls.length, 0);
    rpcMode = "normal";

    // 6. Auto-detected ~/.gemini/codex-style-computer-use matching running broker -> OK without deep repo diff in polling,
    //    while explicit invalid configuredRuntimeDir MUST NOT silently fall back and return OK
    const installedFp = brokerMod.computeRuntimeFingerprint(installedDir);
    readPaths.length = 0;
    rpcInfoOverride = { runtimeDir: installedDir, runtimeFingerprint: installedFp };
    const autoSnap1 = await brokerMod.getBrokerStatusSnapshot({
      agentId: "a1",
      configuredRuntimeDir: "",
    });
    assert.equal(autoSnap1.drift.code, "OK");
    const readsAfterAuto1 = readPaths.length;
    const autoSnap2 = await brokerMod.getBrokerStatusSnapshot({
      agentId: "a1",
      configuredRuntimeDir: "",
    });
    assert.equal(autoSnap2.drift.code, "OK");
    assert.equal(readPaths.length, readsAfterAuto1, "Auto-detected runtime poll must stay cached with zero re-reads");

    const invalidConfiguredDir = path.join(work, "missing-custom-runtime");
    mkdirSync(invalidConfiguredDir, { recursive: true });
    const invalidCfgSnap = await brokerMod.getBrokerStatusSnapshot({
      agentId: "a1",
      configuredRuntimeDir: invalidConfiguredDir,
    });
    assert.equal(invalidCfgSnap.drift.code, "RUNTIME_DIR_MISMATCH");
    assert.ok(invalidCfgSnap.drift.message);
    assert.equal(invalidCfgSnap.runtimeFound, false);
    assert.equal(invalidCfgSnap.liveViewUrl, null);
    contractsMod.cuaStatusRpc.output.parse(invalidCfgSnap);

    // 6b. RPC timeout -> UNKNOWN and startBrokerIfNeeded MUST NOT spawn duplicate broker
    rpcMode = "timeout";
    const timeoutStartRes = await brokerMod.startBrokerIfNeeded({
      agentId: "a1",
      configuredRuntimeDir: rtDir,
    });
    assert.equal(timeoutStartRes.ok, false);
    assert.match(timeoutStartRes.message, /timed out/i);
    assert.equal(spawnCalls.length, 0);
    rpcMode = "normal";

    // 7. Offline broker (ECONNREFUSED) -> BROKER_OFFLINE without spawning during status poll
    offlineMode = true;
    const offlineSnap = await brokerMod.getBrokerStatusSnapshot({
      agentId: "a1",
      configuredRuntimeDir: rtDir,
    });
    assert.equal(offlineSnap.brokerRunning, false);
    assert.equal(offlineSnap.drift.code, "BROKER_OFFLINE");
    assert.equal(execCalls.length, 0);
    assert.equal(spawnCalls.length, 0);

    // 8. panel.tsx renders single-line cua-drift-notice ONLY on drift/anomaly (never on OK or BROKER_OFFLINE)
    let currentMockStatus = null;
    const el = (type, props, ...children) => ({ type, props: { ...(props || {}), children } });
    const panelMod = loadTsModule("client/panel.tsx", {
      "@getpaseo/plugin/client": { useRpc: () => async () => currentMockStatus },
      "@getpaseo/plugin/client/ui": {
        Icon: (p) => el("Icon", p),
        Loading: (p) => el("Loading", p),
        ScrollView: (p) => el("ScrollView", p),
        useToast: () => ({ show() {}, error() {} }),
      },
      "@tanstack/react-query": {
        useQuery: () => ({ data: currentMockStatus, isLoading: false, refetch: async () => {} }),
        useMutation: () => ({ isPending: false, mutate() {} }),
        useQueryClient: () => ({ invalidateQueries: async () => {} }),
      },
      react: {
        useEffect() {},
        useLayoutEffect() {},
        useMemo: (fn) => fn(),
        useRef: (v) => ({ current: v }),
        useState: (v) => [typeof v === "function" ? v() : v, () => {}],
      },
      "react-native": {
        Platform: { OS: "web" },
        Pressable: (p) => el("Pressable", p),
        Text: (p) => el("Text", p),
        View: (p) => el("View", p),
      },
      "react/jsx-runtime": {
        jsx: (type, props) => el(type, props, props?.children),
        jsxs: (type, props) => el(type, props, ...(Array.isArray(props?.children) ? props.children : [props?.children])),
      },
    });
    const collectTestIds = (node, out = []) => {
      if (!node || typeof node !== "object") return out;
      if (Array.isArray(node)) {
        for (const item of node) collectTestIds(item, out);
        return out;
      }
      if (node.props?.testID) out.push(node);
      collectTestIds(node.props?.children, out);
      return out;
    };
    const renderPanel = (snap) => {
      currentMockStatus = snap;
      return panelMod.ComputerUsePanel({
        theme: {
          colors: {
            surface0: "#000",
            surface1: "#111",
            surface2: "#222",
            border: "#333",
            foreground: "#fff",
            foregroundMuted: "#999",
            accent: "#09f",
            accentForeground: "#fff",
            statusSuccess: "#0f0",
            statusWarning: "#fa0",
            statusDanger: "#f00",
          },
        },
        layout: { compact: false },
        host: { id: "h1" },
        params: { agentId: "a1" },
      });
    };

    const baseSnap = {
      platform: "darwin",
      supported: true,
      runtimeDir: rtDir,
      runtimeFound: true,
      brokerRunning: true,
      webPort: 61234,
      liveViewUrl: `http://127.0.0.1:61234/?token=${secretToken}&scope=paseo%3Aa1`,
      previewScope: "paseo:a1",
      activeApp: "com.apple.TextEdit",
      windowTitle: "Doc",
      paused: false,
      pauseEpoch: 0,
      takeoverMode: "enhanced",
      permissions: {
        accessibility: true,
        screenRecording: true,
        helperAccessibility: true,
        helperScreenRecording: true,
        helperInputMonitoring: true,
        hostAppName: "Paseo.app",
      },
      error: null,
    };

    const okTree = renderPanel({ ...baseSnap, drift: { code: "OK", message: null } });
    assert.equal(
      collectTestIds(okTree).some((n) => n.props.testID === "cua-drift-notice"),
      false,
    );

    const offlineTree = renderPanel({
      ...baseSnap,
      brokerRunning: false,
      liveViewUrl: null,
      drift: { code: "BROKER_OFFLINE", message: "Local Computer Use broker is offline." },
    });
    assert.equal(
      collectTestIds(offlineTree).some((n) => n.props.testID === "cua-drift-notice"),
      false,
    );

    const driftTree = renderPanel({
      ...baseSnap,
      drift: { code: "BROKER_RESTART_REQUIRED", message: "Runtime changed; restart broker." },
    });
    const driftNodes = collectTestIds(driftTree).filter((n) => n.props.testID === "cua-drift-notice");
    assert.equal(driftNodes.length, 1);
    assert.equal(JSON.stringify(driftNodes[0]).includes(secretToken), false);

    const cardDriftTree = renderPanel({
      ...baseSnap,
      liveViewUrl: null,
      drift: { code: "LEGACY_BROKER", message: "Legacy broker; restart to upgrade." },
    });
    const cardDriftNodes = collectTestIds(cardDriftTree).filter((n) => n.props.testID === "cua-drift-notice");
    assert.equal(cardDriftNodes.length, 1);
    assert.equal(cardDriftNodes[0].props.numberOfLines, 1);
    assert.equal(JSON.stringify(cardDriftNodes[0]).includes(secretToken), false);
  } finally {
    process.env.HOME = prevHome;
    globalThis.fetch = prevFetch;
    rmSync(work, { recursive: true, force: true });
  }
});

test("R2-015 explicit runtime is authoritative for hook and manual start; only blank allows discovery", async (t) => {
  const prevHome = process.env.HOME;
  const home = mkdtempSync(path.join(tmpdir(), "paseo-runtime-"));
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  const fallback = path.join(home, ".gemini", "codex-style-computer-use");
  const explicit = path.join(home, "custom");
  for (const dir of [fallback, explicit]) {
    mkdirSync(path.join(dir, "src"), { recursive: true });
    for (const entry of ["mcp-server.mjs", "broker-sidecar.mjs"]) {
      writeFileSync(path.join(dir, "src", entry), "// fixture");
    }
  }
  let runtimeDir = "~/missing";
  let hook;
  let probes = 0;
  const mocks = {
    "@getpaseo/plugin/server": {},
    "node:child_process": { spawn: () => assert.fail("must not spawn") },
    "node:net": { createConnection() { probes++; throw new Error("unexpected probe"); } },
  };
  const broker = loadTsModule("server/broker.ts", mocks);
  loadTsModule("index.server.ts", mocks).default({
    handle() {},
    registerSettings: () => ({ read: async () => ({
      status: "ready", values: { autoInjectMcp: true, enabledProviders: "codex", mcpServerPrefix: "test", runtimeDir },
    }) }),
    addHook(name, fn) { hook = fn; return () => {}; },
  });
  const request = { purpose: "interactive", provider: "codex", agentId: "test", mcpServers: {} };
  assert.equal(await hook({ request }), undefined);
  assert.equal(broker.resolveRuntimeDir(runtimeDir), null);
  assert.equal((await broker.startBrokerIfNeeded({ agentId: "test", configuredRuntimeDir: runtimeDir })).ok, false);
  assert.equal(probes, 0);
  for (const [configured, expected] of [["  ~/custom  ", explicit], [explicit, explicit], [" ", fallback]]) {
    runtimeDir = configured;
    assert.equal(broker.resolveRuntimeDir(configured), expected);
    assert.equal((await hook({ request })).mcpServers.test.args[0], path.join(expected, "src", "mcp-server.mjs"));
  }
});
