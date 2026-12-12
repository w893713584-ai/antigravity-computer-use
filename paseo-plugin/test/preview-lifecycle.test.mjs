import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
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
