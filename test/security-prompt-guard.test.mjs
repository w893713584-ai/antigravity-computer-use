import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import vm from "node:vm";

import { BRIDGE_JXA_SOURCE } from "../src/ax-bridge.mjs";
import { BackgroundActionExecutor } from "../src/action-executor.mjs";
import { ComputerUseBrokerServer } from "../src/broker-sidecar.mjs";
import { DesktopHelperClient } from "../src/desktop-helper-client.mjs";
import {
  FocusPolicyGuard,
  isValidOutboundDeliveryMode,
  normalizeIngressDeliveryMode,
} from "../src/focus-policy-guard.mjs";
import { getStaticFallbackTools } from "../src/mcp-server.mjs";
import { NativeComputerUsePeer } from "../src/native-peer.mjs";
import { buildBrokerToolCallForReplOp } from "../src/repl-schema.mjs";
import {
  DEFAULT_PROMPT_STATE_TTL_MS,
  SecurityPromptGuard,
  validateSecurityPromptState,
} from "../src/security-prompt-guard.mjs";
import { AppSnapshotRegistry } from "../src/app-snapshot-registry.mjs";

function makeCleanState(seq = 1, frontmostPid = 100, entries = []) {
  return { seq, status: "complete", reason: null, frontmostPid, entries };
}

test("an older probe reply cannot overwrite a newer invalidation", async () => {
  let finishProbe;
  const guard = new SecurityPromptGuard({ probeHelper: () => new Promise((resolve) => { finishProbe = resolve; }) });
  guard.updateHelperConnection({ connected: true, generation: 1, capabilities: { securityPromptVersion: 1 } });
  const pending = guard.prepareDispatchPermit({ pid: 200 });
  guard.onHelperPushState({ seq: 2, status: "unknown", reason: "invalidated", frontmostPid: null, entries: [] }, 1);
  finishProbe(makeCleanState(1));
  await assert.rejects(pending, (err) => err.code === "SECURITY_PROMPT_UNVERIFIED");
});

test("a timed out helper leaves time for the JXA fallback", async () => {
  const guard = new SecurityPromptGuard({
    probeHelper: (timeout) => new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), timeout)),
    probeJxa: async () => makeCleanState(1),
  });
  guard.updateHelperConnection({ connected: true, generation: 1, capabilities: { securityPromptVersion: 1 } });
  const permit = await guard.prepareDispatchPermit({ pid: 200 });
  assert.equal(permit.source, "jxa");
});

test("JXA fallback refuses a helper invalidation even if followed by a clean push", async () => {
  let finishProbe;
  const guard = new SecurityPromptGuard({
    probeHelper: async () => { throw new Error("offline"); },
    probeJxa: () => new Promise((resolve) => { finishProbe = resolve; }),
  });
  guard.updateHelperConnection({ connected: true, generation: 1, capabilities: { securityPromptVersion: 1 } });
  const pending = guard.prepareDispatchPermit({ pid: 200 });
  await new Promise((resolve) => setImmediate(resolve));
  guard.onHelperPushState({ seq: 2, status: "unknown", reason: "invalidated", frontmostPid: null, entries: [] }, 1);
  guard.onHelperPushState(makeCleanState(3), 1);
  finishProbe(makeCleanState(1));
  await assert.rejects(pending, (err) => err.code === "SECURITY_PROMPT_UNVERIFIED");
});

test("recent protected helper evidence survives a disconnect", async () => {
  let clock = 1000;
  const guard = new SecurityPromptGuard({ nowMs: () => clock, probeJxa: async () => makeCleanState(1) });
  guard.updateHelperConnection({ connected: true, generation: 1, capabilities: { securityPromptVersion: 1 } });
  guard.onHelperPushState(makeCleanState(1, 900, [{ pid: 900, processToken: "900:1", windowId: 90, kind: "tcc", boundsPt: { x: 10, y: 10, width: 100, height: 100 } }]), 1);
  guard.updateHelperConnection({ connected: false, generation: 1 });
  await assert.rejects(() => guard.prepareDispatchPermit({ pid: 200, pointPt: { x: 20, y: 20 } }), (err) => err.code === "SECURITY_PROMPT_PROTECTED");
  clock += 126;
  assert.equal((await guard.prepareDispatchPermit({ pid: 200, pointPt: { x: 20, y: 20 } })).source, "jxa");
});

test("recent locked state survives a helper disconnect", async () => {
  const guard = new SecurityPromptGuard({ probeJxa: async () => makeCleanState(1) });
  guard.updateHelperConnection({ connected: true, generation: 1, capabilities: { securityPromptVersion: 1 } });
  guard.onHelperPushState({ seq: 1, status: "unknown", reason: "locked", frontmostPid: null, entries: [] }, 1);
  guard.updateHelperConnection({ connected: false, generation: 1 });
  await assert.rejects(() => guard.prepareDispatchPermit({ pid: 200 }), (err) => err.code === "SECURITY_PROMPT_UNVERIFIED");
});

function makeFakeActionPeer(handler) {
  return {
    agentInstanceId: "fake-peer-m2",
    async callTool(name, args, _timeoutMs, opts = {}) {
      if (typeof opts.prepareDispatch === "function") {
        await opts.prepareDispatch();
      }
      opts.beforeWriteCheck?.();
      return handler(name, args, opts);
    },
    async listTools() {
      return {
        tools: [
          {
            name: "click",
            description: "click",
            inputSchema: {
              type: "object",
              properties: {
                click_method: {
                  type: "string",
                  enum: ["auto", "sky_click", "app_post", "accessibility", "global"],
                },
              },
            },
          },
          {
            name: "press_key",
            description: "press_key",
            inputSchema: {
              type: "object",
              properties: {
                key_method: {
                  type: "string",
                  enum: ["auto", "sky_key", "global"],
                },
              },
            },
          },
        ],
      };
    },
    close() {},
  };
}

test("pinned keyboard uses the verified window route and never sends sky_key", async () => {
  const registry = new AppSnapshotRegistry();
  registry.recordMeta("example", { bundleId: "example", pid: 7001, windowId: 41 }, {});
  let peerWrites = 0;
  let targetWindow = null;
  const executor = new BackgroundActionExecutor({
    registry,
    actionPeer: makeFakeActionPeer(() => { peerWrites += 1; return { isError: false }; }),
    focusPolicyGuard: new FocusPolicyGuard(),
    axBridge: { enabled: true, async checkPermissions() { return { accessibility: true }; } },
    windowKeyFn: async (_pid, _key, opts) => { targetWindow = opts.requiredWindowId; return { delivered: true }; },
    postActionDelayMs: 0,
  });
  const result = await executor.dispatch({
    name: "press_key", app: "example", cleanArgs: { app: "example", key: "a" },
    parsedRef: { ok: true, hasElementRef: false },
    windowDelivery: { pinned: true, windowId: 41, requiredWindowId: 41 },
  });
  assert.equal(result.result.isError, false);
  assert.equal(targetWindow, 41);
  assert.equal(peerWrites, 0);
});

test("act selected window cannot use a peer click without window binding", async () => {
  const registry = new AppSnapshotRegistry();
  const meta = { bundleId: "example", pid: 7001, windowId: 41, elements: new Map([["1", { origin: "query", windowId: 41 }]]) };
  let writes = 0;
  const executor = new BackgroundActionExecutor({
    registry,
    actionPeer: makeFakeActionPeer(() => { writes += 1; return { isError: false }; }),
    focusPolicyGuard: new FocusPolicyGuard(),
    axBridge: { enabled: true, async checkPermissions() { return { accessibility: false }; } },
    postActionDelayMs: 0,
  });
  const result = await executor.executeActClick({ app: "example", pid: 7001, meta, targetWindowId: 41, match: { index: 1, window_id: 41 } });
  assert.equal(result.delivered, false);
  assert.equal(writes, 0);
});

test("act selected window passes its identity to the protected window click", async () => {
  const registry = new AppSnapshotRegistry();
  const meta = { bundleId: "example", pid: 7001, windowId: 41, windowBounds: { x: 0, y: 0, w: 400, h: 300 }, elements: new Map() };
  let requiredWindowId;
  const executor = new BackgroundActionExecutor({
    registry,
    actionPeer: makeFakeActionPeer(() => { throw new Error("unexpected peer click"); }),
    focusPolicyGuard: new FocusPolicyGuard(),
    axBridge: { enabled: true, async checkPermissions() { return { accessibility: true }; } },
    windowClickFn: async (_pid, options) => { requiredWindowId = options.requiredWindowId; return { delivered: true, method: "window_post" }; },
    postActionDelayMs: 0,
  });
  const result = await executor.executeActClick({ app: "example", pid: 7001, meta, targetWindowId: 41, match: { index: 1, window_id: 41, bounds: { x: 10, y: 10, w: 40, h: 20 } } });
  assert.equal(result.delivered, true);
  assert.equal(requiredWindowId, 41);
});

test("peer prompt check compares screen points with prompt bounds", async () => {
  const registry = new AppSnapshotRegistry();
  registry.recordMeta("example", { bundleId: "example", pid: 7001, windowId: 41, windowBounds: { x: 400, y: 200, w: 400, h: 300 }, windowCount: 1, singleWindowProven: true }, { fromActionPeer: true, includeAx: true, includeScreenshot: true, actionDims: { width: 800, height: 600 } });
  let seenTarget;
  const executor = new BackgroundActionExecutor({
    registry,
    actionPeer: makeFakeActionPeer(() => ({ isError: false })),
    focusPolicyGuard: new FocusPolicyGuard(),
    securityPromptGuard: { async prepareDispatchPermit(target) { seenTarget = target; return {}; }, assertPermitValidSync() {} },
    axBridge: { enabled: true, async checkPermissions() { return { accessibility: false }; } },
    postActionDelayMs: 0,
  });
  await executor.dispatch({ name: "click", app: "example", cleanArgs: { app: "example", x: 100, y: 100, click_method: "sky_click" }, parsedRef: { ok: true, hasElementRef: false } });
  assert.deepEqual(seenTarget?.pointPt, { x: 450, y: 250 });
  seenTarget = null;
  const pinned = await executor.dispatch({
    name: "click", app: "example", cleanArgs: { app: "example", x: 100, y: 100, click_method: "sky_click" },
    parsedRef: { ok: true, hasElementRef: false },
    windowDelivery: { route: "ocu_pixel", pinned: true, windowId: 41, requiredWindowId: 41 },
  });
  assert.equal(pinned.result.isError, true);
  assert.equal(seenTarget, null);
});

test("M2 SecurityPromptGuard: validation, 125ms TTL, Helper->JXA fallback, unidirectional safety latch, and fail-closed verification", async () => {
  assert.equal(validateSecurityPromptState(null), null);
  assert.equal(validateSecurityPromptState({ seq: 1, status: "complete", reason: "invalidated", entries: [] }), null);
  assert.equal(
    validateSecurityPromptState({
      seq: 1,
      status: "complete",
      reason: null,
      frontmostPid: 10,
      entries: [{ pid: 99, windowId: 12, kind: "bogus", boundsPt: { x: 0, y: 0, width: 100, height: 100 } }],
    }),
    null
  );
  assert.equal(
    validateSecurityPromptState({
      seq: 1,
      status: "complete",
      reason: null,
      frontmostPid: 10,
      entries: Array.from({ length: 33 }, (_, i) => ({
        pid: 100 + i,
        processToken: null,
        windowId: 1000 + i,
        kind: "security_agent",
        boundsPt: { x: 10, y: 10, width: 50, height: 50 },
      })),
    }),
    null
  );

  // 1. TTL expiry & sync assertPermitValidSync refusal
  let clock = 1000;
  let helperCalls = 0;
  let jxaCalls = 0;
  const guard = new SecurityPromptGuard({
    nowMs: () => clock,
    ttlMs: DEFAULT_PROMPT_STATE_TTL_MS,
    probeHelper: async () => {
      helperCalls += 1;
      return makeCleanState(helperCalls);
    },
    probeJxa: async () => {
      jxaCalls += 1;
      return makeCleanState(jxaCalls);
    },
  });
  guard.updateHelperConnection({
    connected: true,
    generation: 1,
    capabilities: { securityPromptVersion: 1 },
  });

  const permit = await guard.prepareDispatchPermit({ pid: 200, windowId: 50 });
  assert.equal(permit.source, "desktop_helper");
  assert.equal(helperCalls, 1);
  assert.equal(jxaCalls, 0);
  guard.assertPermitValidSync(permit);

  clock += 126;
  assert.throws(
    () => guard.assertPermitValidSync(permit),
    (err) => err?.code === "SECURITY_PROMPT_UNVERIFIED" && err?.fatal === true && err?.deliveryState === "not_sent"
  );

  // 2. Slow Helper probe exceeding 125ms budget is rejected even if status === complete
  const slowGuard = new SecurityPromptGuard({
    nowMs: () => clock,
    ttlMs: 125,
    probeHelper: async () => {
      clock += 140;
      return makeCleanState(1);
    },
    probeJxa: async () => makeCleanState(1),
  });
  slowGuard.updateHelperConnection({
    connected: true,
    generation: 1,
    capabilities: { securityPromptVersion: 1 },
  });
  await assert.rejects(
    () => slowGuard.prepareDispatchPermit({ pid: 200 }),
    (err) => err?.code === "SECURITY_PROMPT_UNVERIFIED" && err?.deliveryState === "not_sent"
  );

  // 3. Helper disconnected/incapable -> falls back once to JXA probe cleanly
  const fallbackGuard = new SecurityPromptGuard({
    nowMs: () => clock,
    probeHelper: async () => {
      throw new Error("helper_down");
    },
    probeJxa: async () => {
      jxaCalls += 1;
      return makeCleanState(10);
    },
  });
  fallbackGuard.updateHelperConnection({ connected: false, generation: 1, capabilities: null });
  const jxaPermit = await fallbackGuard.prepareDispatchPermit({ pid: 200, windowId: 50 });
  assert.equal(jxaPermit.source, "jxa");

  // 4. Both Helper and JXA fail/unknown -> fail closed with SECURITY_PROMPT_UNVERIFIED
  const unverifiedGuard = new SecurityPromptGuard({
    nowMs: () => clock,
    probeHelper: async () => ({ seq: 1, status: "unknown", reason: "budget_exceeded", frontmostPid: null, entries: [] }),
    probeJxa: async () => ({ seq: 1, status: "unknown", reason: "inventory_unavailable", frontmostPid: null, entries: [] }),
  });
  unverifiedGuard.updateHelperConnection({
    connected: true,
    generation: 1,
    capabilities: { securityPromptVersion: 1 },
  });
  await assert.rejects(
    () => unverifiedGuard.prepareDispatchPermit({ pid: 200 }),
    (err) => err?.code === "SECURITY_PROMPT_UNVERIFIED" && err?.deliveryState === "not_sent"
  );

  // 5. Unidirectional safety rule: JXA hit cannot be cleared by subsequent clean Helper probe within TTL
  const uniGuard = new SecurityPromptGuard({
    nowMs: () => clock,
    probeHelper: async () => ({ seq: 2, status: "unknown", reason: "ax_unavailable", frontmostPid: 888, entries: [] }),
    probeJxa: async () => ({
      seq: 1,
      status: "complete",
      reason: null,
      frontmostPid: 888,
      entries: [
        {
          pid: 888,
          processToken: "888:1",
          windowId: 777,
          kind: "tcc",
          boundsPt: { x: 300, y: 200, width: 320, height: 180 },
        },
      ],
    }),
  });
  uniGuard.updateHelperConnection({
    connected: true,
    generation: 1,
    capabilities: { securityPromptVersion: 1 },
  });
  await assert.rejects(
    () => uniGuard.prepareDispatchPermit({ pid: 200, pointPt: { x: 350, y: 250 } }),
    (err) => err?.code === "SECURITY_PROMPT_PROTECTED" && err?.deliveryState === "not_sent"
  );
  // Switch Helper probe to report 0 entries; unidirectional latch within TTL MUST still refuse!
  uniGuard.setProbeHandlers({
    probeHelper: async () => makeCleanState(3, 200, []),
  });
  await assert.rejects(
    () => uniGuard.prepareDispatchPermit({ pid: 200, pointPt: { x: 350, y: 250 } }),
    (err) => err?.code === "SECURITY_PROMPT_PROTECTED" && err?.deliveryState === "not_sent"
  );

  // 6. Push invalidation clears prior valid permit synchronously
  const pushGuard = new SecurityPromptGuard({
    nowMs: () => clock,
    probeHelper: async () => makeCleanState(1, 200, []),
  });
  pushGuard.updateHelperConnection({
    connected: true,
    generation: 5,
    capabilities: { securityPromptVersion: 1 },
  });
  const livePermit = await pushGuard.prepareDispatchPermit({ pid: 200, pointPt: { x: 40, y: 40 } });
  pushGuard.onHelperPushState({ seq: 2, status: "unknown", reason: "invalidated", frontmostPid: null, entries: [] }, 5);
  assert.throws(
    () => pushGuard.assertPermitValidSync(livePermit),
    (err) => err?.code === "SECURITY_PROMPT_UNVERIFIED" && err?.deliveryState === "not_sent"
  );
});

test("M2 NativeComputerUsePeer runs prepareDispatch after ensureStarted and writes 0 bytes when beforeWriteCheck fails", async () => {
  const childStdin = new PassThrough();
  const childStdout = new PassThrough();
  const childStderr = new PassThrough();
  const writtenLines = [];
  childStdin.on("data", (buf) => {
    writtenLines.push(buf.toString("utf8"));
  });

  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 44551,
    stdin: childStdin,
    stdout: childStdout,
    stderr: childStderr,
    exitCode: null,
    killed: false,
    kill() {
      this.killed = true;
      this.exitCode = 0;
    },
    unref() {},
  });

  // Intercept first initialize call on stdin and reply
  const origWrite = childStdin.write.bind(childStdin);
  childStdin.write = (chunk, ...rest) => {
    const str = String(chunk);
    for (const line of str.split("\n").filter(Boolean)) {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        queueMicrotask(() => {
          childStdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } })}\n`);
        });
      }
      if (msg.method === "notifications/initialized") {
        // notification
      }
    }
    return origWrite(chunk, ...rest);
  };

  const peer = new NativeComputerUsePeer({
    command: "/bin/echo",
    spawnFn: () => fakeChild,
  });

  const events = [];
  const guard = new SecurityPromptGuard({
    probeHelper: async () => {
      events.push("prepare_probe");
      return makeCleanState(1);
    },
  });
  guard.updateHelperConnection({
    connected: true,
    generation: 1,
    capabilities: { securityPromptVersion: 1 },
  });

  let permit = null;
  await assert.rejects(
    () =>
      peer.callTool(
        "click",
        { app: "com.example.App", x: 100, y: 100 },
        1000,
        {
          prepareDispatch: async () => {
            events.push("prepareDispatch");
            permit = await guard.prepareDispatchPermit({ pid: 200, pointPt: { x: 100, y: 100 } });
            // Simulate prompt push arriving between probe and stdin write!
            guard.onHelperPushState(
              makeCleanState(2, 999, [
                {
                  pid: 999,
                  processToken: "999:1",
                  windowId: 88,
                  kind: "security_agent",
                  boundsPt: { x: 50, y: 50, width: 200, height: 150 },
                },
              ]),
              1
            );
          },
          beforeWriteCheck: () => {
            events.push("beforeWriteCheck");
            if (permit) guard.assertPermitValidSync(permit);
          },
        }
      ),
    (err) => err?.code === "SECURITY_PROMPT_PROTECTED" && err?.deliveryState === "not_sent"
  );

  assert.ok(events.includes("prepareDispatch"));
  assert.ok(events.includes("beforeWriteCheck"));
  const allWritten = writtenLines.join("");
  assert.equal(allWritten.includes("tools/call"), false, "Must write 0 tool bytes after prompt refusal");
  peer.close();
});

test("M2 DesktopHelperClient parses capabilities.securityPromptVersion, securityPromptProbe, securityPromptState pushes, and clears state on disconnect", async () => {
  const client = new DesktopHelperClient({
    brokerBootId: "boot-m2-test",
    autoRestart: false,
    launchFn: async ({ controlSocket }) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const sock = net.createConnection(controlSocket);
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const req = JSON.parse(line);
          if (req.op === "heartbeat") {
            sock.write(`${JSON.stringify({ v: 1, type: "reply", id: req.id, ok: true, result: { pong: true } })}\n`);
          } else if (req.op === "securityPromptProbe") {
            sock.write(
              `${JSON.stringify({
                v: 1,
                type: "reply",
                id: req.id,
                ok: true,
                result: makeCleanState(7, 300, []),
              })}\n`
            );
          }
        }
      });
      // Read rendezvous token via tmp? Instead let launchFn read config from disk:
    },
  });
  // Actually let's test via real rendezvousFile parsed from launchFn!
  const fs = await import("node:fs");
  let serverSocket = null;
  const pushedStates = [];
  const helper = new DesktopHelperClient({
    brokerBootId: "boot-m2-test",
    autoRestart: false,
    onSecurityPromptState: (state, gen) => {
      pushedStates.push({ state, gen });
    },
    launchFn: async ({ rendezvousPath }) => {
      const cfg = JSON.parse(fs.readFileSync(rendezvousPath, "utf8"));
      const sock = net.createConnection(cfg.controlSocket);
      serverSocket = sock;
      sock.setEncoding("utf8");
      sock.write(
        `${JSON.stringify({
          v: 1,
          type: "hello",
          authToken: cfg.authToken,
          brokerBootId: cfg.brokerBootId,
          pid: 55667,
          bundleId: "io.codexstyle.cua.desktop-helper.dev",
          capabilities: {
            accessibilityTrusted: true,
            mouseTapActive: true,
            keyTapActive: true,
            securityPromptVersion: 1,
          },
        })}\n`
      );
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const req = JSON.parse(line);
          if (req.op === "heartbeat") {
            sock.write(`${JSON.stringify({ v: 1, type: "reply", id: req.id, ok: true, result: { pong: true } })}\n`);
          } else if (req.op === "securityPromptProbe") {
            sock.write(
              `${JSON.stringify({
                v: 1,
                type: "reply",
                id: req.id,
                ok: true,
                result: makeCleanState(3, 123, []),
              })}\n`
            );
          }
        }
      });
    },
  });

  const diag = await helper.start();
  assert.equal(diag.available, true);
  assert.equal(diag.connectionGeneration, 1);
  assert.equal(diag.capabilities.securityPromptVersion, 1);

  const probeRes = await helper.probeSecurityPrompts(150);
  assert.equal(probeRes.seq, 3);
  assert.equal(probeRes.status, "complete");

  serverSocket.write(
    `${JSON.stringify({
      v: 1,
      type: "securityPromptState",
      state: makeCleanState(4, 900, [
        {
          pid: 900,
          processToken: "900:1",
          windowId: 901,
          kind: "tcc",
          boundsPt: { x: 100, y: 100, width: 200, height: 120 },
        },
      ]),
    })}\n`
  );
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(helper.securityPromptState.seq, 4);
  assert.equal(helper.securityPromptState.entries[0].kind, "tcc");

  serverSocket.destroy();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(helper.securityPromptState, null);
  assert.equal(pushedStates[pushedStates.length - 1].state, null);
  await helper.close();
  void client;
});

function createM2JxaBox({
  cgWindows = [],
  locked = false,
  axTrusted = true,
  frontPid = 200,
  pids = {},
  axAppState = {},
  axWinNodes = {},
  loctableData = null,
} = {}) {
  const postedEvents = [];
  const axActions = [];
  const activateCalls = [];
  const box = {
    ObjC: {
      import() {},
      bindFunction() {},
      unwrap: (v) => (v && typeof v === "object" && typeof v.isNil === "function" && typeof v.valueOf === "function" ? v.valueOf() : v),
      deepUnwrap: (v) => v,
      castRefToObject: (v) => v,
    },
    Ref: () => [null],
    __postedEvents: postedEvents,
    __axActions: axActions,
    __activateCalls: activateCalls,
  };
  const wrapStrOrNull = (s) =>
    s ? { isNil: () => false, toString: () => String(s), valueOf: () => String(s) } : null;

  box.$ = Object.assign(
    (s) => {
      if (typeof s === "string") {
        const boxed = new String(s);
        boxed.dataUsingEncoding = () => ({ isNil: () => false, bytes: {} });
        boxed.isNil = () => false;
        return boxed;
      }
      return s;
    },
    {
    AXIsProcessTrusted: () => axTrusted,
    CGPreflightScreenCaptureAccess: () => true,
    CGSessionCopyCurrentDictionary: () => ({ CGSSessionScreenIsLocked: locked }),
    CGWindowListCopyWindowInfo: () => cgWindows,
    _AXUIElementGetWindow: (el, out) => {
      if (el && el.wid > 0) {
        out[0] = el.wid;
        return 0;
      }
      return -25204;
    },
    AXUIElementCreateApplication: (pid) => ({ kind: "app", pid }),
    AXUIElementCreateSystemWide: () => ({ kind: "sys" }),
    AXUIElementSetMessagingTimeout() {},
    AXUIElementCopyAttributeValue: (el, attr, out) => {
      const a = String(attr);
      if (el.kind === "app") {
        const appInfo = axAppState[el.pid] || {};
        if (a === "AXWindows" && Array.isArray(appInfo.windows)) {
          out[0] = Object.assign([...appInfo.windows], {
            count: appInfo.windows.length,
            objectAtIndex: (i) => appInfo.windows[i],
          });
          return 0;
        }
        if (a === "AXFocusedWindow" && appInfo.focusedWindow) {
          out[0] = appInfo.focusedWindow;
          return 0;
        }
        if (a === "AXMainWindow" && appInfo.mainWindow) {
          out[0] = appInfo.mainWindow;
          return 0;
        }
        if (a === "AXFocusedUIElement" && appInfo.focusedElement) {
          out[0] = appInfo.focusedElement;
          return 0;
        }
        return -25212;
      }
      if (el && el.nodeId && axWinNodes[el.nodeId]) {
        const node = axWinNodes[el.nodeId];
        if (a === "AXRole" && node.role) {
          out[0] = node.role;
          return 0;
        }
        if (a === "AXSubrole" && node.subrole) {
          out[0] = node.subrole;
          return 0;
        }
        if (a === "AXTitle" && node.title !== undefined) {
          out[0] = node.title;
          return 0;
        }
        if (a === "AXDescription" && node.description !== undefined) {
          out[0] = node.description;
          return 0;
        }
        if (a === "AXChildren" && Array.isArray(node.children)) {
          const ch = node.children.map((cid) => axWinNodes[cid]);
          out[0] = Object.assign(ch, { count: ch.length, objectAtIndex: (i) => ch[i] });
          return 0;
        }
        return -25212;
      }
      if (el && typeof el === "object") {
        if (a === "AXMinimized") {
          out[0] = Boolean(el.minimized);
          return 0;
        }
        if (a === "AXModal") {
          out[0] = Boolean(el.modal);
          return 0;
        }
        if (a === "AXSubrole" && el.subrole) {
          out[0] = el.subrole;
          return 0;
        }
        if (a === "AXRole" && el.role) {
          out[0] = el.role;
          return 0;
        }
        if (a === "AXTitle" && el.title !== undefined) {
          out[0] = el.title;
          return 0;
        }
        if (a === "AXWindow" && el.ownerWin) {
          out[0] = el.ownerWin;
          return 0;
        }
        if (a === "AXPosition" && el.pos) {
          out[0] = el.pos;
          return 0;
        }
        if (a === "AXSize" && el.size) {
          out[0] = el.size;
          return 0;
        }
      }
      return -25212;
    },
    AXUIElementPerformAction: (el, action) => {
      axActions.push({ el, action: String(action) });
      return 0;
    },
    CGEventSourceCreate: () => ({ kind: "src" }),
    CGEventCreateKeyboardEvent: (_s, keyCode, keyDown) => ({ kind: "key", keyCode, keyDown }),
    CGEventCreateMouseEvent: (_s, evType, pt, btn) => ({ kind: "mouse", evType, pt, btn }),
    CGEventSetTimestamp() {},
    CGEventSetFlags() {},
    CGEventSetIntegerValueField() {},
    CGEventKeyboardSetUnicodeString(_ev, _len, _bytes) {},
    CGEventSetWindowLocation() {},
    SLEventSetIntegerValueField() {},
    SLEventPostToPid: (pid, ev) => postedEvents.push({ type: "sl", pid, ev }),
    CGEventPostToPid: (pid, ev) => postedEvents.push({ type: "cg", pid, ev }),
    CFRelease() {},
    NSThread: { sleepForTimeInterval() {} },
    NSProcessInfo: { processInfo: { systemUptime: 100 } },
    NSWorkspace: {
      sharedWorkspace: {
        frontmostApplication: frontPid ? { isNil: () => false, processIdentifier: frontPid } : null,
      },
    },
    NSRunningApplication: {
      runningApplicationWithProcessIdentifier: (pid) => {
        const info = pids[pid];
        if (!info) return { isNil: () => true };
        return {
          isNil: () => false,
          terminated: false,
          processIdentifier: pid,
          bundleIdentifier: wrapStrOrNull(info.bundleId),
          executableURL: info.execName ? { isNil: () => false, lastPathComponent: wrapStrOrNull(info.execName) } : null,
          launchDate: info.launchTs ? { isNil: () => false, timeIntervalSince1970: info.launchTs } : null,
          activateWithOptions: (opt) => {
            activateCalls.push({ pid, opt });
            return true;
          },
        };
      },
    },
    NSData: {
      dataWithContentsOfFile: (p) => (loctableData?.[p] ? { raw: loctableData[p] } : null),
    },
    NSPropertyListSerialization: {
      propertyListWithDataOptionsFormatError: (d) => {
        if (!d || !d.raw) return null;
        const makeDict = (obj) => {
          const keys = Object.keys(obj);
          return {
            allKeys: Object.assign(keys, { count: keys.length, objectAtIndex: (i) => keys[i] }),
            objectForKey: (k) => {
              const v = obj[k];
              return v && typeof v === "object" ? makeDict(v) : v;
            },
          };
        };
        return makeDict(d.raw);
      },
    },
    NSBundle: { bundleWithPath: () => ({ load: false }) },
    NSFileHandle: { fileHandleWithStandardInput: {}, fileHandleWithStandardOutput: {} },
  });
  // Enable unicode fn + skylight for full dispatch coverage
  vm.createContext(box);
  vm.runInContext(BRIDGE_JXA_SOURCE, box);
  vm.runInContext("hasUnicodeKeyboardFn = true; hasSkyLightWindowPost = true;", box);
  return box;
}

test("click stops after its first event when a security prompt appears", () => {
  const box = createM2JxaBox({
    pids: { 200: { bundleId: "com.example.App", execName: "App", launchTs: 50 } },
    cgWindows: [{ kCGWindowOwnerPID: 200, kCGWindowNumber: 2001, kCGWindowBounds: { X: 0, Y: 0, Width: 900, Height: 600 } }],
    axAppState: { 200: { windows: [{ wid: 2001, role: "AXWindow" }] } },
  });
  box.$.CGEventSetDoubleValueField = () => {};
  let checks = 0;
  box.evaluateJxaSecurityPromptGuard = () => ++checks === 1
    ? { ok: true }
    : { ok: false, code: "SECURITY_PROMPT_PROTECTED", reason: "prompt" };
  const result = box.handleWindowClick({ pid: 200, wid: 2001, requiredWindowId: 2001, localPoint: { x: 20, y: 20 } });
  assert.equal(result.deliveryState, "sent_unknown");
  assert.equal(box.__postedEvents.length, 1);
});

test("window click refuses a stale target process generation", () => {
  const box = createM2JxaBox({
    pids: { 200: { bundleId: "com.example.App", execName: "App", launchTs: 50 } },
    cgWindows: [{ kCGWindowOwnerPID: 200, kCGWindowNumber: 2001, kCGWindowBounds: { X: 0, Y: 0, Width: 900, Height: 600 } }],
  });
  box.$.CGEventSetDoubleValueField = () => {};
  const result = box.handleWindowClick({ pid: 200, wid: 2001, requiredWindowId: 2001, expectedProcessToken: "200:1.000000", localPoint: { x: 20, y: 20 } });
  assert.equal(result.deliveryState, "not_sent");
  assert.equal(result.reason, "PROCESS_TOKEN_MISMATCH");
  assert.equal(box.__postedEvents.length, 0);
});

test("scroll stops after its first event when a security prompt appears", () => {
  const box = createM2JxaBox({
    pids: { 200: { bundleId: "com.example.App", execName: "App", launchTs: 50 } },
    cgWindows: [{ kCGWindowOwnerPID: 200, kCGWindowNumber: 2001, kCGWindowBounds: { X: 0, Y: 0, Width: 900, Height: 600 } }],
  });
  box.$.CGEventCreateScrollWheelEvent2 = () => ({ kind: "wheel" });
  vm.runInContext("hasScrollWheel2Fn = true", box);
  let checks = 0;
  box.evaluateJxaSecurityPromptGuard = () => ++checks === 1
    ? { ok: true }
    : { ok: false, code: "SECURITY_PROMPT_PROTECTED", reason: "prompt" };
  const result = box.handleWindowScroll({ pid: 200, wid: 2001, requiredWindowId: 2001, localPoint: { x: 20, y: 20 } });
  assert.equal(result.deliveryState, "sent_unknown");
  assert.equal(box.__postedEvents.length, 1);
});

test("key release stops when a security prompt appears after key down", () => {
  const win = { wid: 2001, role: "AXWindow" };
  const box = createM2JxaBox({
    pids: { 200: { bundleId: "com.example.App", execName: "App", launchTs: 50 } },
    cgWindows: [{ kCGWindowOwnerPID: 200, kCGWindowNumber: 2001, kCGWindowBounds: { X: 0, Y: 0, Width: 900, Height: 600 } }],
    axAppState: { 200: { windows: [win], focusedWindow: win } },
  });
  let checks = 0;
  box.evaluateJxaSecurityPromptGuard = () => ++checks === 1
    ? { ok: true }
    : { ok: false, code: "SECURITY_PROMPT_PROTECTED", reason: "prompt" };
  const result = box.handleWindowKey({ pid: 200, key: "return", wid: 2001, requiredWindowId: 2001, expectedProcessToken: "200:50.000000" });
  assert.equal(result.deliveryState, "sent_unknown");
  assert.equal(box.__postedEvents.length, 1);
});

test("M2 JXA security_prompt_probe & Calibration #2 window_key / window_text provenance and partial sent_unknown", () => {
  const tccPath = "/System/Library/PrivateFrameworks/TCC.framework/Versions/A/Resources/Localizable.loctable";
  const loctableData = {
    [tccPath]: {
      en: { REQUEST_ACCESS_ALLOW: "Allow", REQUEST_ACCESS_DENY: "Don’t Allow" },
      zh_CN: { REQUEST_ACCESS_ALLOW: "允许", REQUEST_ACCESS_DENY: "不允许" },
    },
  };

  // 1. UserNotificationCenter: TCC localized buttons -> blocked (tcc), ordinary buttons -> allowed
  const uncTccBox = createM2JxaBox({
    loctableData,
    pids: {
      500: { bundleId: "com.apple.UserNotificationCenter", execName: "UserNotificationCenter", launchTs: 10 },
      200: { bundleId: "com.example.App", execName: "App", launchTs: 10 },
    },
    cgWindows: [
      { kCGWindowOwnerPID: 500, kCGWindowNumber: 5001, kCGWindowLayer: 1000, kCGWindowAlpha: 1, kCGWindowIsOnscreen: true, kCGWindowBounds: { X: 100, Y: 100, Width: 300, Height: 160 } },
      { kCGWindowOwnerPID: 200, kCGWindowNumber: 2001, kCGWindowLayer: 0, kCGWindowAlpha: 1, kCGWindowIsOnscreen: true, kCGWindowBounds: { X: 0, Y: 0, Width: 1000, Height: 700 } },
    ],
    axAppState: {
      500: {
        windows: [{ nodeId: "win5001", wid: 5001, role: "AXWindow", children: ["b1", "b2"] }],
      },
      200: {
        windows: [{ wid: 2001, role: "AXWindow" }],
        focusedWindow: { wid: 2001, role: "AXWindow" },
      },
    },
    axWinNodes: {
      win5001: { nodeId: "win5001", role: "AXWindow", children: ["b1", "b2"] },
      b1: { nodeId: "b1", role: "AXButton", title: "允许" },
      b2: { nodeId: "b2", role: "AXButton", title: "不允许" },
    },
  });
  const tccProbe = JSON.parse(JSON.stringify(uncTccBox.handleSecurityPromptProbe()));
  assert.equal(tccProbe.status, "complete");
  assert.equal(tccProbe.entries.length, 1);
  assert.equal(tccProbe.entries[0].kind, "tcc");
  // Clicking over Security/TCC window coords blocked at JXA terminal with 0 events!
  const blockedClick = JSON.parse(
    JSON.stringify(
      uncTccBox.handleWindowClick({
        pid: 200,
        wid: 2001,
        requiredWindowId: 2001,
        localPoint: { x: 150, y: 120 },
      })
    )
  );
  assert.equal(blockedClick.delivered, false);
  assert.equal(blockedClick.code, "SECURITY_PROMPT_PROTECTED");
  assert.equal(blockedClick.deliveryState, "not_sent");
  assert.equal(uncTccBox.__postedEvents.length, 0);

  // Ordinary UserNotificationCenter (Close / View only) -> NOT classified as security prompt!
  const ordBox = createM2JxaBox({
    loctableData,
    pids: {
      500: { bundleId: "com.apple.UserNotificationCenter", execName: "UserNotificationCenter", launchTs: 10 },
    },
    cgWindows: [
      { kCGWindowOwnerPID: 500, kCGWindowNumber: 5002, kCGWindowLayer: 1000, kCGWindowAlpha: 1, kCGWindowIsOnscreen: true, kCGWindowBounds: { X: 100, Y: 100, Width: 300, Height: 120 } },
    ],
    axAppState: { 500: { windows: [{ nodeId: "w", wid: 5002, role: "AXWindow", children: ["c1"] }] } },
    axWinNodes: {
      w: { nodeId: "w", role: "AXWindow", children: ["c1"] },
      c1: { nodeId: "c1", role: "AXButton", title: "Close" },
    },
  });
  const ordProbe = JSON.parse(JSON.stringify(ordBox.handleSecurityPromptProbe()));
  assert.equal(ordProbe.status, "complete");
  assert.equal(ordProbe.entries.length, 0);

  const incompleteBox = createM2JxaBox({
    loctableData,
    pids: { 500: { bundleId: "com.apple.UserNotificationCenter", execName: "UserNotificationCenter" } },
    cgWindows: [{ kCGWindowOwnerPID: 500, kCGWindowNumber: 5002, kCGWindowBounds: { X: 100, Y: 100, Width: 300, Height: 120 } }],
    axAppState: { 500: { windows: [{ nodeId: "w", wid: 5002 }] } },
    axWinNodes: {
      w: { nodeId: "w", role: "AXWindow", children: ["close", "unreadable"] },
      close: { nodeId: "close", role: "AXButton", title: "Close" },
      unreadable: { nodeId: "unreadable" },
    },
  });
  assert.equal(incompleteBox.handleSecurityPromptProbe().entries[0]?.kind, "unknown_consent");

  // Missing button table -> UserNotificationCenter conservatively treated as unknown_consent (fail-closed)
  const missingTableBox = createM2JxaBox({
    loctableData: {},
    pids: { 500: { bundleId: "com.apple.UserNotificationCenter", execName: "UserNotificationCenter" } },
    cgWindows: [
      { kCGWindowOwnerPID: 500, kCGWindowNumber: 5003, kCGWindowLayer: 1000, kCGWindowAlpha: 1, kCGWindowIsOnscreen: true, kCGWindowBounds: { X: 100, Y: 100, Width: 300, Height: 120 } },
    ],
    axAppState: { 500: { windows: [{ nodeId: "w", wid: 5003, role: "AXWindow", children: ["c1"] }] } },
    axWinNodes: {
      w: { nodeId: "w", role: "AXWindow", children: ["c1"] },
      c1: { nodeId: "c1", role: "AXButton", title: "Close" },
    },
  });
  const missingTableProbe = JSON.parse(JSON.stringify(missingTableBox.handleSecurityPromptProbe()));
  assert.equal(missingTableProbe.entries[0].kind, "unknown_consent");

  // 2. Calibration Revision #2: window_key / window_text provenance
  // 2a: FocusedWindow == requiredWindowId -> passes with deliveryScope: "pid_proven_window"
  const win2001 = { wid: 2001, role: "AXWindow" };
  const focusedWinBox = createM2JxaBox({
    loctableData,
    pids: { 200: { bundleId: "com.example.App", execName: "App", launchTs: 50 } },
    cgWindows: [
      { kCGWindowOwnerPID: 200, kCGWindowNumber: 2001, kCGWindowLayer: 0, kCGWindowAlpha: 1, kCGWindowIsOnscreen: true, kCGWindowBounds: { X: 0, Y: 0, Width: 900, Height: 600 } },
    ],
    axAppState: { 200: { windows: [win2001], focusedWindow: win2001 } },
  });
  const okKey = JSON.parse(
    JSON.stringify(
      focusedWinBox.handleWindowKey({
        pid: 200,
        key: "return",
        wid: 2001,
        requiredWindowId: 2001,
        expectedProcessToken: "200:50.000000",
      })
    )
  );
  assert.equal(okKey.delivered, true);
  assert.equal(okKey.deliveryScope, "pid_proven_window");

  // 2b: AXFocusedWindow unavailable + AXMainWindow only (NO AXFocusedUIElement proof) -> REFUSED WINDOW_ROUTE_UNPROVEN
  const mainOnlyBox = createM2JxaBox({
    loctableData,
    pids: { 200: { bundleId: "com.example.App", execName: "App", launchTs: 50 } },
    cgWindows: [
      { kCGWindowOwnerPID: 200, kCGWindowNumber: 2001, kCGWindowLayer: 0, kCGWindowAlpha: 1, kCGWindowIsOnscreen: true, kCGWindowBounds: { X: 0, Y: 0, Width: 900, Height: 600 } },
    ],
    axAppState: { 200: { windows: [win2001], mainWindow: win2001 } },
  });
  const mainOnlyRefused = JSON.parse(
    JSON.stringify(mainOnlyBox.handleWindowText({ pid: 200, text: "abc", wid: 2001, requiredWindowId: 2001 }))
  );
  assert.equal(mainOnlyRefused.delivered, false);
  assert.equal(mainOnlyRefused.deliveryState, "not_sent");
  assert.equal(mainOnlyRefused.reason, "WINDOW_ROUTE_UNPROVEN");
  assert.equal(mainOnlyBox.__postedEvents.length, 0);

  // 2c: AXFocusedWindow unavailable + complete single window + AXFocusedUIElement owned by 2001 -> passes with pid_proven_window
  const focusedElBox = createM2JxaBox({
    loctableData,
    pids: { 200: { bundleId: "com.example.App", execName: "App", launchTs: 50 } },
    cgWindows: [
      { kCGWindowOwnerPID: 200, kCGWindowNumber: 2001, kCGWindowLayer: 0, kCGWindowAlpha: 1, kCGWindowIsOnscreen: true, kCGWindowBounds: { X: 0, Y: 0, Width: 900, Height: 600 } },
    ],
    axAppState: {
      200: { windows: [win2001], focusedElement: { role: "AXTextField", ownerWin: win2001 } },
    },
  });
  const focusedElRes = JSON.parse(
    JSON.stringify(focusedElBox.handleWindowText({ pid: 200, text: "abc", wid: 2001, requiredWindowId: 2001 }))
  );
  assert.equal(focusedElRes.delivered, true);
  assert.equal(focusedElRes.deliveryScope, "pid_proven_window");

  // 2d: Conflicting sibling visible window -> REFUSED WINDOW_ROUTE_UNPROVEN
  const multiWinBox = createM2JxaBox({
    loctableData,
    pids: { 200: { bundleId: "com.example.App", execName: "App", launchTs: 50 } },
    cgWindows: [
      { kCGWindowOwnerPID: 200, kCGWindowNumber: 2001, kCGWindowLayer: 0, kCGWindowAlpha: 1, kCGWindowIsOnscreen: true, kCGWindowBounds: { X: 0, Y: 0, Width: 900, Height: 600 } },
      { kCGWindowOwnerPID: 200, kCGWindowNumber: 2002, kCGWindowLayer: 0, kCGWindowAlpha: 1, kCGWindowIsOnscreen: true, kCGWindowBounds: { X: 50, Y: 50, Width: 400, Height: 300 } },
    ],
    axAppState: {
      200: { windows: [win2001, { wid: 2002, role: "AXWindow" }], focusedElement: { role: "AXTextField", ownerWin: win2001 } },
    },
  });
  const multiWinRefused = JSON.parse(
    JSON.stringify(multiWinBox.handleWindowKey({ pid: 200, key: "space", wid: 2001, requiredWindowId: 2001 }))
  );
  assert.equal(multiWinRefused.delivered, false);
  assert.equal(multiWinRefused.deliveryState, "not_sent");
  assert.equal(multiWinRefused.reason, "WINDOW_ROUTE_UNPROVEN");

  // 2e: Multi-chord key post where security prompt appears before chord #2 -> sent_unknown (NEVER not_sent)
  let chordNum = 0;
  const origCopy = focusedWinBox.$.CGWindowListCopyWindowInfo;
  const onPost = (pid, ev) => {
    focusedWinBox.__postedEvents.push({ type: "post", pid, ev });
    if (ev.keyDown === false) chordNum += 1;
  };
  focusedWinBox.$.CGEventPostToPid = onPost;
  focusedWinBox.$.SLEventPostToPid = onPost;
  focusedWinBox.$.CGWindowListCopyWindowInfo = () => {
    if (chordNum >= 1) {
      focusedWinBox.$.NSWorkspace.sharedWorkspace.frontmostApplication = {
        isNil: () => false,
        processIdentifier: 999,
      };
      return [
        ...origCopy(),
        {
          kCGWindowOwnerPID: 999,
          kCGWindowNumber: 9991,
          kCGWindowLayer: 25,
          kCGWindowAlpha: 1,
          kCGWindowIsOnscreen: true,
          kCGWindowBounds: { X: 0, Y: 0, Width: 400, Height: 300 },
        },
      ];
    }
    return origCopy();
  };
  focusedWinBox.$.NSRunningApplication.runningApplicationWithProcessIdentifier = (pid) => {
    const s = (v) => ({ isNil: () => false, toString: () => v, valueOf: () => v });
    if (pid === 999) {
      return { isNil: () => false, bundleIdentifier: s("com.apple.SecurityAgent"), executableURL: { isNil: () => false, lastPathComponent: s("SecurityAgent") } };
    }
    return { isNil: () => false, bundleIdentifier: s("com.example.App"), executableURL: { isNil: () => false, lastPathComponent: s("App") }, launchDate: { isNil: () => false, timeIntervalSince1970: 50 } };
  };
  const midSequenceFail = JSON.parse(
    JSON.stringify(focusedWinBox.handleWindowKey({ pid: 200, key: "cmd+a return", wid: 2001, requiredWindowId: 2001 }))
  );
  assert.equal(midSequenceFail.delivered, false);
  assert.equal(midSequenceFail.partial, true);
  assert.equal(midSequenceFail.deliveryState, "sent_unknown");
  assert.equal(midSequenceFail.code, "SECURITY_PROMPT_PROTECTED");
});

test("M2 schemas & Broker integration: global removed from static/dynamic schemas, ingress normalizes global->auto, outbound global/unknown refused, and pinned unproven sky_click skipped", async () => {
  // 1. Static MCP tools schema check
  const staticTools = getStaticFallbackTools();
  const staticClick = staticTools.find((t) => t.name === "click");
  const staticPress = staticTools.find((t) => t.name === "press_key");
  const staticType = staticTools.find((t) => t.name === "type_text");
  assert.equal(staticClick.inputSchema.properties.click_method.enum.includes("global"), false);
  assert.equal(staticPress.inputSchema.properties.key_method.enum.includes("global"), false);
  assert.equal(staticType.inputSchema.properties.key_method.enum.includes("global"), false);

  // 2. REPL schema check (global -> auto alias; unknown rejected)
  const replClickGlobal = buildBrokerToolCallForReplOp("app.click", { x: 10, y: 10, click_method: "global" }, "com.example.App");
  assert.equal(replClickGlobal.toolArgs.click_method, "auto");
  const replKeyGlobal = buildBrokerToolCallForReplOp("app.pressKey", { key: "return", key_method: "global" }, "com.example.App");
  assert.equal(replKeyGlobal.toolArgs.key_method, "auto");
  assert.throws(() => buildBrokerToolCallForReplOp("app.click", { click_method: "unknown_hid" }, "com.example.App"), /Invalid click_method/);

  // 3. Ingress/outbound delivery mode helpers
  assert.deepEqual(normalizeIngressDeliveryMode("global", { kind: "click" }), {
    ok: true,
    value: "auto",
    normalizedFromGlobal: true,
  });
  assert.equal(normalizeIngressDeliveryMode("bogus_mode", { kind: "click" }).ok, false);
  assert.equal(isValidOutboundDeliveryMode("global", { kind: "click" }), false);
  assert.equal(isValidOutboundDeliveryMode("bogus_mode", { kind: "key" }), false);

  // 4. Broker getToolsList strips "global" from upstream OCU schema & enforces SecurityPromptGuard end-to-end
  const sock = path.join(tmpdir(), `cua-m2-broker-${process.pid}-${Date.now()}.sock`);
  let peerClicks = 0;
  let promptEntries = [];
  const fakePeer = makeFakeActionPeer(async (name, args) => {
    if (name === "list_apps") {
      return { isError: false, content: [{ type: "text", text: "App — com.example.Multi [running]" }] };
    }
    if (name === "get_app_state") {
      return {
        isError: false,
        content: [
          {
            type: "text",
            text: `App=com.example.Multi (pid ${process.pid})\nWindow: "Main", App: App.\n\t0\tAXButton\t"OK" ID: ok`,
          },
        ],
      };
    }
    peerClicks += 1;
    return { isError: false, content: [{ type: "text", text: `clicked ${args.click_method || "auto"}` }] };
  });

  const broker = new ComputerUseBrokerServer({
    webPort: 0,
    socketPath: sock,
    infoPath: null,
    actionPeer: fakePeer,
    streamPeer: fakePeer,
    axBridge: {
      enabled: true,
      setSyntheticEventTag() {},
      async checkPermissions() {
        return { accessibility: true, screenRecording: true };
      },
      async probeSecurityPrompts() {
        return makeCleanState(1, promptEntries.length > 0 ? promptEntries[0].pid : 200, promptEntries);
      },
      async getFrontmostApp() {
        return { pid: 100, bundleId: "com.google.antigravity", processToken: "100:1" };
      },
      async restoreFrontmostAppDetailed() {
        return { ok: true, definitive: true };
      },
      async findRunningApp() {
        return { alive: true, pid: process.pid, bundleId: "com.example.Multi", processToken: `${process.pid}:1` };
      },
      async getFocusedWindowInfo() {
        return { wid: 41, title: "Main", windowBounds: { x: 0, y: 0, w: 800, h: 600 }, windowIds: [41] };
      },
      async close() {},
    },
    desktopHelperClient: {
      available: false,
      connectionGeneration: 0,
      getDiagnostics() {
        return { available: false, connectionGeneration: 0, capabilities: { securityPromptVersion: 0 } };
      },
      async setTakeoverTargets() {
        return { ok: true };
      },
      async close() {},
    },
    permissionsFn: async () => ({ platform: "darwin", accessibility: true, screenRecording: true }),
    runningAppIdentityFn: async () => ({ pid: process.pid, bundleId: "com.example.Multi", processToken: `${process.pid}:1` }),
  });
  await broker.start();

  try {
    const { tools } = await broker.getToolsList();
    const clickTool = tools.find((t) => t.name === "click");
    const keyTool = tools.find((t) => t.name === "press_key");
    assert.equal(clickTool.inputSchema.properties.click_method.enum.includes("global"), false);
    assert.equal(keyTool.inputSchema.properties.key_method.enum.includes("global"), false);

    // Unknown delivery mode refused before peer call
    const badMode = await broker.executeToolCall(
      "click",
      { app: "com.example.Multi", x: 10, y: 10, click_method: "bogus_hid" },
      { source: "ai" }
    );
    assert.equal(badMode.isError, true);
    assert.equal(badMode.code, "UNSUPPORTED_DELIVERY_MODE");
    assert.equal(peerClicks, 0);

    // Pinned unproven coordinate sky_click skipped & refused with WINDOW_ROUTE_UNPROVEN (0 peer clicks!)
    const registry = new AppSnapshotRegistry();
    registry.recordMeta(
      "com.example.Multi",
      {
        bundleId: "com.example.Multi",
        pid: 7001,
        windowId: 41,
        windowIds: [41, 42],
        windowTitle: "Main",
        actionHasScreenshot: true,
        actionFrameWidth: 800,
        actionFrameHeight: 600,
        actionScreenshotMeta: {
          windowId: 41,
          windowIdProven: false,
          peerInstanceId: "fake-peer-m2",
          windowBounds: { x: 0, y: 0, width: 800, height: 600 },
        },
      },
      {
        fromActionPeer: true,
        includeScreenshot: true,
        includeAx: true,
        actionDims: { width: 800, height: 600 },
        peerInstanceId: "fake-peer-m2",
      }
    );
    let fallbackClicks = 0;
    const pinnedExec = new BackgroundActionExecutor({
      actionPeer: fakePeer,
      axBridge: { enabled: true, async checkPermissions() { return { accessibility: true }; } },
      focusPolicyGuard: new FocusPolicyGuard(),
      registry,
      windowClickFn: async () => {
        fallbackClicks += 1;
        return { delivered: true, method: "window_post" };
      },
      postActionDelayMs: 0,
    });
    const pinnedRes = await pinnedExec.dispatch({
      name: "click",
      app: "com.example.Multi",
      cleanArgs: { app: "com.example.Multi", x: 50, y: 50, click_method: "sky_click" },
      parsedRef: { ok: true, hasElementRef: false },
      windowDelivery: { route: "ocu_pixel", pinned: true, windowId: 41, requiredWindowId: 41 },
    });
    assert.equal(pinnedRes.result.isError, true);
    assert.equal(pinnedRes.result.code, "WINDOW_ROUTE_UNPROVEN");
    assert.equal(peerClicks, 0);
    assert.equal(fallbackClicks, 0);

    // Same pinned unproven window with click_method: "auto" skips sky_click and routes to window_post
    const pinnedAutoRes = await pinnedExec.dispatch({
      name: "click",
      app: "com.example.Multi",
      cleanArgs: { app: "com.example.Multi", x: 50, y: 50, click_method: "auto" },
      parsedRef: { ok: true, hasElementRef: false },
      windowDelivery: { route: "window_post", pinned: true, windowId: 41, requiredWindowId: 41, localPoint: { x: 50, y: 50 } },
    });
    assert.equal(pinnedAutoRes.result.isError, false);
    assert.equal(peerClicks, 0);
    assert.equal(fallbackClicks, 1);

    // Active TCC security prompt blocks broker executeToolCall with SECURITY_PROMPT_PROTECTED and terminates fallbacks
    await broker.executeToolCall("get_app_state", { app: "com.example.Multi" }, { source: "ai" });
    promptEntries = [
      {
        pid: 901,
        processToken: "901:1",
        windowId: 41,
        kind: "tcc",
        boundsPt: { x: 0, y: 0, width: 300, height: 200 },
      },
    ];
    const promptBlocked = await broker.executeToolCall(
      "click",
      { app: "com.example.Multi", element_index: "0", click_method: "sky_click" },
      { source: "ai" }
    );
    assert.equal(promptBlocked.isError, true);
    assert.equal(promptBlocked.fatal, true);
    assert.equal(promptBlocked.code, "SECURITY_PROMPT_PROTECTED");
    assert.equal(promptBlocked.deliveryState, "not_sent");
    assert.equal(peerClicks, 0);

    // Also test global-keyboard security prompt when frontmostPid === security prompt pid
    const keyBlocked = await broker.executeToolCall(
      "press_key",
      { app: "com.example.Multi", key: "return", key_method: "sky_key" },
      { source: "ai" }
    );
    assert.equal(keyBlocked.isError, true);
    assert.equal(keyBlocked.fatal, true);
    assert.equal(keyBlocked.code, "SECURITY_PROMPT_PROTECTED");
    assert.equal(keyBlocked.deliveryState, "not_sent");
    assert.equal(peerClicks, 0);

    // Within the 125ms TTL window after a JXA TCC hit, unidirectional latch still rejects as SECURITY_PROMPT_PROTECTED
    let savedProbe = broker.axBridge.probeSecurityPrompts;
    broker.axBridge.probeSecurityPrompts = async () => ({
      seq: 2,
      status: "unknown",
      reason: "locked",
      frontmostPid: null,
      entries: [],
    });
    const latchedLock = await broker.executeToolCall(
      "press_key",
      { app: "com.example.Multi", key: "return", key_method: "sky_key" },
      { source: "ai" }
    );
    assert.equal(latchedLock.isError, true);
    assert.equal(latchedLock.code, "SECURITY_PROMPT_PROTECTED");

    // Outside TTL (>125ms), fresh locked probe rejects fail-closed with SECURITY_PROMPT_UNVERIFIED / not_sent
    await new Promise((r) => setTimeout(r, 140));
    const lockBlocked = await broker.executeToolCall(
      "press_key",
      { app: "com.example.Multi", key: "return", key_method: "sky_key" },
      { source: "ai" }
    );
    broker.axBridge.probeSecurityPrompts = savedProbe;
    assert.equal(lockBlocked.isError, true);
    assert.equal(lockBlocked.fatal, true);
    assert.equal(lockBlocked.code, "SECURITY_PROMPT_UNVERIFIED");
    assert.equal(lockBlocked.deliveryState, "not_sent");
    assert.equal(peerClicks, 0);

    // Push { status: "unknown", reason: "locked" } cancels FocusPolicyGuard watches and pauses TakeoverController
    const scope = broker.focusPolicyGuard.createScope("com.example.Multi", { pid: 100, bundleId: "com.google.antigravity" });
    assert.equal(scope.watchState, "armed");
    broker.securityPromptGuard.updateHelperConnection({
      connected: true,
      generation: 1,
      capabilities: { securityPromptVersion: 1 },
    });
    broker.securityPromptGuard.onHelperPushState(
      { seq: 9, status: "unknown", reason: "locked", frontmostPid: null, entries: [] },
      1
    );
    assert.equal(scope.watchState, "left");
    assert.equal(scope.leftReason, "security_prompt");
    assert.equal(broker.takeoverController.publicState().paused, true);
    broker.securityPromptGuard.updateHelperConnection({ connected: false, generation: 2, capabilities: null });
  } finally {
    await broker.close();
  }
});
